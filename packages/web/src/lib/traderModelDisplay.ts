import { AI_MANAGED_PRESET_MODEL, isAiNative, type TraderMode } from '@aq/shared';

export interface TraderModelRef {
  mode: TraderMode;
  aiModelId: number | null | undefined;
  aiNativeUsePresetModel?: boolean;
  aiManagedUsePresetModel?: boolean;
}

export interface AiModelSummaryRef {
  id: number;
  label: string;
  model: string;
  provider: string;
}

export interface TraderModelDisplay {
  kind: 'none' | 'preset' | 'custom' | 'loading' | 'missing';
  /** 主展示名（如 `deepseek-v4.1-flash`、`minimax-m4`、`0 Token`）。 */
  name: string;
  /** 次级来源/提示（如 `系统预设`、`magpie 预设`、`workbuddy`、`纯量化引擎`）。 */
  sub: string;
  /** 悬停完整说明（含完整 `provider/model` 标识）。 */
  title: string;
  /** 用于列表搜索框匹配的小写拼接文本。 */
  searchText: string;
}

function splitModelId(raw: string): { channel: string; leaf: string } {
  const trimmed = raw.trim();
  const slashIdx = trimmed.lastIndexOf('/');
  if (slashIdx <= 0 || slashIdx >= trimmed.length - 1) {
    return { channel: '', leaf: trimmed };
  }
  return {
    channel: trimmed.slice(0, slashIdx),
    leaf: trimmed.slice(slashIdx + 1),
  };
}

/**
 * 解析机器人列表页展示的模型名称与来源提示，与详情页 `TraderPage` 保持同一口径：
 * - `quant`：纯量化零 LLM（`0 Token` / `纯量化引擎`）；
 * - `ai_managed`：系统预设模型（`AI_MANAGED_PRESET_MODEL`）；
 * - `ai_native` 且 `aiNativeUsePresetModel === true`（或模型已缺失回落）：系统预设模型；
 * - 其余显式绑定模型：展示短模型名 + 通道前缀（悬停显示完整 `label · model`）。
 */
export function resolveTraderModelDisplay(
  trader: TraderModelRef,
  models: ReadonlyArray<AiModelSummaryRef> | null | undefined,
): TraderModelDisplay {
  if (trader.mode === 'quant') {
    return {
      kind: 'none',
      name: '0 Token',
      sub: '纯量化引擎',
      title: '纯量化模式不调用任何 AI 模型（0 Token 零延迟）',
      searchText: '0 token 纯量化 无模型 quant',
    };
  }

  const presetParts = splitModelId(AI_MANAGED_PRESET_MODEL);
  if (trader.mode === 'ai_managed' && trader.aiManagedUsePresetModel !== false) {
    return {
      kind: 'preset',
      name: presetParts.leaf,
      sub: 'magpie 预设',
      title: `智能托管预设模型：${AI_MANAGED_PRESET_MODEL}`,
      searchText: `${AI_MANAGED_PRESET_MODEL} ${presetParts.leaf} magpie 预设`.toLowerCase(),
    };
  }

  if (isAiNative(trader.mode) && trader.aiNativeUsePresetModel === true) {
    return {
      kind: 'preset',
      name: presetParts.leaf,
      sub: '系统预设',
      title: `系统默认预设模型：${AI_MANAGED_PRESET_MODEL}（可在配置中切换其他模型赛马）`,
      searchText: `${AI_MANAGED_PRESET_MODEL} ${presetParts.leaf} 系统预设`.toLowerCase(),
    };
  }

  if (models == null) {
    return {
      kind: 'loading',
      name: '—',
      sub: '',
      title: '正在加载模型信息…',
      searchText: '',
    };
  }

  const matched =
    typeof trader.aiModelId === 'number' && Number.isFinite(trader.aiModelId)
      ? models.find((m) => m.id === trader.aiModelId)
      : undefined;

  if (matched) {
    const parts = splitModelId(matched.model);
    const label = matched.label.trim();
    const sub = parts.channel || (label && label !== parts.leaf ? label : matched.provider);
    const title =
      label && !label.includes(matched.model) && label !== matched.model
        ? `${label} · ${matched.model}`
        : matched.model;
    return {
      kind: 'custom',
      name: parts.leaf || label || matched.provider,
      sub,
      title,
      searchText: `${matched.model} ${parts.leaf} ${parts.channel} ${label} ${matched.provider}`.toLowerCase(),
    };
  }

  if (isAiNative(trader.mode) || trader.mode === 'ai_managed') {
    return {
      kind: 'preset',
      name: presetParts.leaf,
      sub: trader.mode === 'ai_managed' ? 'magpie 预设' : '系统预设',
      title: `系统默认预设模型：${AI_MANAGED_PRESET_MODEL}（未绑定自定义模型，自动回落系统预设）`,
      searchText: `${AI_MANAGED_PRESET_MODEL} ${presetParts.leaf} 系统预设 magpie 预设`.toLowerCase(),
    };
  }

  return {
    kind: 'missing',
    name: '未绑定',
    sub: '',
    title: '未找到对应的 AI 模型配置',
    searchText: '',
  };
}
