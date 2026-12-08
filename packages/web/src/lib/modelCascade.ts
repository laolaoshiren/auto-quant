import { protocolLabel, type LlmProtocol } from '@aq/shared';

export interface CascadeModelItem {
  id: number;
  providerId?: number | null;
  providerName?: string;
  provider: string;
  protocol?: LlmProtocol;
  label: string;
  model: string;
  baseUrl?: string;
  hasKey?: boolean;
  isDefault?: boolean;
}

export interface CascadeProviderItem {
  id: number;
  name: string;
  presetId: string;
  protocol: LlmProtocol;
  baseUrl: string;
  hasKey: boolean;
  models: CascadeModelItem[];
}

export interface CascadeProviderGroup {
  /** Stable option key (`p:<id>` for `ai_providers` row, `legacy:<provider>|<baseUrl>` fallback). */
  key: string;
  providerId: number | null;
  name: string;
  protocol: LlmProtocol;
  protocolText: string;
  models: CascadeModelItem[];
}

export function splitModelLeaf(raw: string): { channel: string; leaf: string } {
  const trimmed = raw.trim();
  const slash = trimmed.lastIndexOf('/');
  if (slash <= 0 || slash >= trimmed.length - 1) {
    return { channel: '', leaf: trimmed };
  }
  return {
    channel: trimmed.slice(0, slash),
    leaf: trimmed.slice(slash + 1),
  };
}

export function isFreeModelId(modelId: string): boolean {
  return /(?:^|[-/])free(?:$|[-/])/i.test(modelId.trim());
}

/**
 * Format a model option inside the second-level dropdown cleanly:
 * shows short leaf (with channel hint when needed), free marker, and default star.
 */
export function formatCascadeModelOption(
  item: Pick<CascadeModelItem, 'id' | 'model' | 'label'>,
  defaultAiModelId?: number | null,
): string {
  const { channel, leaf } = splitModelLeaf(item.model);
  const parts: string[] = [leaf || item.label || item.model];
  if (channel) parts.push(`(${channel})`);
  if (isFreeModelId(item.model)) parts.push('· 免费');
  if (defaultAiModelId != null && item.id === defaultAiModelId) parts.push('· 默认');
  return parts.join(' ');
}

/**
 * Normalise either `AiProviderRow[]` or flat `AiModelRow[]` into ordered provider groups
 * for the 2-step `① 厂商 → ② 模型` cascade picker.
 */
export function buildCascadeGroups(input: {
  providers?: ReadonlyArray<CascadeProviderItem> | null;
  models?: ReadonlyArray<CascadeModelItem> | null;
}): CascadeProviderGroup[] {
  if (input.providers && input.providers.length > 0) {
    return input.providers
      .filter((p) => p.models.length > 0)
      .map((p) => ({
        key: `p:${p.id}`,
        providerId: p.id,
        name: p.name,
        protocol: p.protocol,
        protocolText: protocolLabel(p.protocol),
        models: p.models,
      }));
  }

  const models = input.models ?? [];
  if (models.length === 0) return [];

  const groups = new Map<string, CascadeProviderGroup>();
  for (const m of models) {
    const hasPid = typeof m.providerId === 'number' && m.providerId > 0;
    const key = hasPid
      ? `p:${m.providerId}`
      : `legacy:${m.provider}|${(m.baseUrl ?? '').trim().replace(/\/+$/, '').toLowerCase()}`;
    const existing = groups.get(key);
    if (existing) {
      existing.models.push(m);
      continue;
    }
    const proto: LlmProtocol =
      m.protocol === 'anthropic' || m.protocol === 'gemini' || m.protocol === 'openai'
        ? m.protocol
        : m.provider === 'anthropic'
          ? 'anthropic'
          : m.provider === 'gemini'
            ? 'gemini'
            : 'openai';
    const fallbackName =
      m.providerName?.trim() ||
      (m.provider === 'custom' ? inferHostOrLabel(m.baseUrl, m.label) : m.provider);
    groups.set(key, {
      key,
      providerId: hasPid ? m.providerId! : null,
      name: fallbackName,
      protocol: proto,
      protocolText: protocolLabel(proto),
      models: [m],
    });
  }
  return [...groups.values()];
}

function inferHostOrLabel(baseUrl: string | undefined, label: string): string {
  const raw = (baseUrl ?? '').trim();
  if (/^https?:\/\/(127\.0\.0\.1|localhost):3425(\/|$)/i.test(raw)) return 'Magpie 网关';
  if (raw) {
    try {
      const host = new URL(raw).host;
      if (host) return host;
    } catch {
      /* ignore invalid URL */
    }
  }
  return label.trim() || '自定义厂商';
}

/** Find the provider group key owning `modelId`, or `''` when not matched. */
export function findProviderKeyForModel(
  groups: ReadonlyArray<CascadeProviderGroup>,
  modelId: number | '' | null | undefined,
): string {
  if (typeof modelId !== 'number' || !Number.isFinite(modelId)) return '';
  const hit = groups.find((g) => g.models.some((m) => m.id === modelId));
  return hit?.key ?? '';
}

/**
 * Pick the best model automatically when a user switches to `group`:
 * prefers the global default model if it lives inside `group`, otherwise first model.
 */
export function pickDefaultModelInGroup(
  group: CascadeProviderGroup | undefined,
  defaultAiModelId?: number | null,
): number | '' {
  if (!group || group.models.length === 0) return '';
  if (typeof defaultAiModelId === 'number') {
    const def = group.models.find((m) => m.id === defaultAiModelId);
    if (def) return def.id;
  }
  return group.models[0]!.id;
}

/** Resolve the single global default model descriptor from groups. */
export function findDefaultCascadeModel(
  groups: ReadonlyArray<CascadeProviderGroup>,
  defaultAiModelId?: number | null,
): { group: CascadeProviderGroup; model: CascadeModelItem } | null {
  if (typeof defaultAiModelId === 'number') {
    for (const g of groups) {
      const m = g.models.find((item) => item.id === defaultAiModelId);
      if (m) return { group: g, model: m };
    }
  }
  for (const g of groups) {
    const starred = g.models.find((item) => item.isDefault);
    if (starred) return { group: g, model: starred };
  }
  const firstGroup = groups[0];
  if (firstGroup && firstGroup.models[0]) {
    return { group: firstGroup, model: firstGroup.models[0] };
  }
  return null;
}

/** Pick an initial required model selection (used by strategy mode & StrategyCheckModal). */
export function resolveRequiredModelId(
  groups: ReadonlyArray<CascadeProviderGroup>,
  defaultAiModelId?: number | null,
): number | '' {
  return findDefaultCascadeModel(groups, defaultAiModelId)?.model.id ?? '';
}
