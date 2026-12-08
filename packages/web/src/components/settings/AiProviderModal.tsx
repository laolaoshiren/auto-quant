import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Lock,
  Plus,
  RefreshCw,
  Search,
  TriangleAlert,
  X,
} from 'lucide-react';
import {
  defaultProtocolForPreset,
  protocolLabel,
  type AiProviderModelUsage,
  type LlmProtocol,
} from '@aq/shared';
import type {
  AiProviderRow,
  Catalog,
  DiscoveredModel,
  DiscoverModelsResult,
  ModelTestResult,
} from '../../lib/api';
import { splitModelLeaf } from '../../lib/modelCascade';
import { fmtInt, fmtLatency } from '../../lib/format';
import { Badge, Button, ErrorNote, Field, Modal, Select, TextInput, cn } from '../ui';
import { SecretChip } from './AiModelRow';

export interface ProviderDraft {
  name: string;
  presetId: string;
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  selectedModels: Array<{ id: string; inputTokenLimit?: number }>;
}

const CHECKLIST_LIMIT = 250;

const PROTOCOLS: ReadonlyArray<{ value: LlmProtocol; label: string; hint: string }> = [
  { value: 'openai', label: 'OpenAI 兼容', hint: 'Bearer 鉴权 · /chat/completions 与 /models（绝大多数中转/聚合/本地网关）' },
  { value: 'anthropic', label: 'Anthropic 原生', hint: 'x-api-key 鉴权 · /messages 与 /models' },
  { value: 'gemini', label: 'Gemini 原生', hint: 'Query Key 鉴权 · generateContent 与 /models' },
];

type ProviderPreset = Catalog['providers'][number];

export function emptyProviderDraft(preset?: ProviderPreset): ProviderDraft {
  const presetId = preset?.id ?? 'custom';
  return {
    name: preset && preset.id !== 'custom' ? preset.label : '',
    presetId,
    protocol: defaultProtocolForPreset(presetId),
    baseUrl: preset?.baseUrl ?? '',
    apiKey: '',
    selectedModels: preset?.models[0] ? [{ id: preset.models[0] }] : [],
  };
}

export function providerRowToDraft(row: AiProviderRow): ProviderDraft {
  return {
    name: row.name,
    presetId: row.presetId,
    protocol: row.protocol,
    baseUrl: row.baseUrl,
    apiKey: '',
    selectedModels: row.models.map((m) => ({
      id: m.model,
      ...(m.inputTokenLimit > 0 ? { inputTokenLimit: m.inputTokenLimit } : {}),
    })),
  };
}

function fmtContextShort(tokens: number | undefined): string {
  if (!tokens || tokens <= 0) return '';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

export function AiProviderModal({
  open,
  editing,
  draft,
  presets,
  discovery,
  discovering,
  draftTest,
  testingDraft,
  busy,
  submitError,
  onClose,
  onChangeDraft,
  onClearDiscoveryAndTest,
  onClearDraftTest,
  onDiscover,
  onTestDraft,
  onSubmit,
}: {
  open: boolean;
  editing: AiProviderRow | null;
  draft: ProviderDraft;
  presets: readonly ProviderPreset[];
  discovery: DiscoverModelsResult | null;
  discovering: boolean;
  draftTest: (ModelTestResult & { testedModel?: string }) | null;
  testingDraft: boolean;
  busy: boolean;
  submitError?: string | null;
  onClose: () => void;
  onChangeDraft: (updater: (current: ProviderDraft) => ProviderDraft) => void;
  onClearDiscoveryAndTest: () => void;
  onClearDraftTest: () => void;
  onDiscover: () => void;
  onTestDraft: (modelId: string) => void;
  onSubmit: () => void;
}) {
  const [search, setSearch] = useState('');
  const [manualModel, setManualModel] = useState('');
  const [probeModelId, setProbeModelId] = useState('');

  useEffect(() => {
    if (!open) return;
    setSearch('');
    setManualModel('');
    setProbeModelId(draft.selectedModels[0]?.id ?? '');
  }, [open, editing?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (draft.selectedModels.length === 0) {
      setProbeModelId('');
      return;
    }
    if (!draft.selectedModels.some((m) => m.id === probeModelId)) {
      setProbeModelId(draft.selectedModels[0]!.id);
    }
  }, [draft.selectedModels, probeModelId]);

  const preset = useMemo(
    () => presets.find((p) => p.id === draft.presetId),
    [presets, draft.presetId],
  );

  /** Map `modelId → occupying traders[]` for locked checkboxes in edit mode. */
  const lockedByModel = useMemo(() => {
    const map = new Map<string, AiProviderModelUsage[]>();
    if (!editing) return map;
    for (const m of editing.models) {
      if (m.usedByTraders && m.usedByTraders.length > 0) {
        map.set(m.model, m.usedByTraders);
      }
    }
    return map;
  }, [editing]);

  /** Names of running traders that will be notified if URL/Key/Protocol changed. */
  const runningTraderNames = useMemo(() => {
    if (!editing) return [];
    const seen = new Set<string>();
    for (const m of editing.models) {
      for (const u of m.usedByTraders ?? []) {
        if (u.isRunning) seen.add(u.name);
      }
    }
    return [...seen];
  }, [editing]);

  const connectionDirty = useMemo(() => {
    if (!editing) return false;
    return (
      draft.baseUrl.trim() !== editing.baseUrl.trim() ||
      draft.protocol !== editing.protocol ||
      draft.apiKey.trim().length > 0
    );
  }, [editing, draft.baseUrl, draft.protocol, draft.apiKey]);

  const selectedSet = useMemo(
    () => new Set(draft.selectedModels.map((m) => m.id)),
    [draft.selectedModels],
  );

  /** Unified candidate pool: already selected + discovered live + preset suggestions. */
  const catalogEntries = useMemo<DiscoveredModel[]>(() => {
    const map = new Map<string, DiscoveredModel>();
    for (const item of discovery?.models ?? []) {
      map.set(item.id, item);
    }
    if (!discovery || discovery.source !== 'live') {
      for (const id of preset?.models ?? []) {
        if (!map.has(id)) map.set(id, { id, discovered: false });
      }
    }
    for (const sel of draft.selectedModels) {
      if (!map.has(sel.id)) {
        map.set(sel.id, {
          id: sel.id,
          ...(sel.inputTokenLimit ? { contextLength: sel.inputTokenLimit } : {}),
          discovered: false,
        });
      }
    }
    const list = [...map.values()];
    // Put locked / currently selected models first only when no search term is typed.
    if (!search.trim()) {
      list.sort((a, b) => {
        const la = lockedByModel.has(a.id) ? 0 : selectedSet.has(a.id) ? 1 : 2;
        const lb = lockedByModel.has(b.id) ? 0 : selectedSet.has(b.id) ? 1 : 2;
        if (la !== lb) return la - lb;
        return a.id.localeCompare(b.id);
      });
    }
    return list;
  }, [discovery, preset, draft.selectedModels, lockedByModel, selectedSet, search]);

  const filteredEntries = useMemo(() => {
    const term = search.trim().toLowerCase();
    const list = term
      ? catalogEntries.filter(
          (m) =>
            m.id.toLowerCase().includes(term) ||
            (m.label ?? '').toLowerCase().includes(term),
        )
      : catalogEntries;
    return list;
  }, [catalogEntries, search]);

  const shownEntries = filteredEntries.slice(0, CHECKLIST_LIMIT);
  const protocolMeta = PROTOCOLS.find((p) => p.value === draft.protocol) ?? PROTOCOLS[0]!;

  const applyPreset = (nextPreset: ProviderPreset) => {
    onChangeDraft((current) => {
      const isDefaultName =
        current.name.trim() === '' ||
        presets.some((p) => p.label === current.name.trim());
      const nextProtocol = defaultProtocolForPreset(nextPreset.id);
      return {
        ...current,
        presetId: nextPreset.id,
        protocol: nextProtocol,
        name: isDefaultName
          ? nextPreset.id === 'custom'
            ? ''
            : nextPreset.label
          : current.name,
        baseUrl: nextPreset.id === 'custom' ? current.baseUrl : nextPreset.baseUrl,
        ...(editing
          ? {}
          : {
              selectedModels:
                nextPreset.models[0] ? [{ id: nextPreset.models[0] }] : [],
            }),
      };
    });
    onClearDiscoveryAndTest();
  };

  const toggleModel = (entry: { id: string; contextLength?: number }) => {
    if (lockedByModel.has(entry.id)) return;
    onChangeDraft((current) => {
      const exists = current.selectedModels.some((m) => m.id === entry.id);
      if (exists) {
        return {
          ...current,
          selectedModels: current.selectedModels.filter((m) => m.id !== entry.id),
        };
      }
      return {
        ...current,
        selectedModels: [
          ...current.selectedModels,
          {
            id: entry.id,
            ...(entry.contextLength && entry.contextLength > 0
              ? { inputTokenLimit: entry.contextLength }
              : {}),
          },
        ],
      };
    });
    onClearDraftTest();
  };

  const addManualModel = () => {
    const raw = manualModel.trim();
    if (!raw) return;
    // Allow pasting comma/space/newline separated model IDs in one go.
    const tokens = raw
      .split(/[\s,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.length === 0) return;
    onChangeDraft((current) => {
      const next = [...current.selectedModels];
      for (const token of tokens) {
        if (!next.some((m) => m.id === token)) {
          next.push({ id: token });
        }
      }
      return { ...current, selectedModels: next };
    });
    setManualModel('');
    onClearDraftTest();
  };

  const selectAllVisible = () => {
    onChangeDraft((current) => {
      const next = [...current.selectedModels];
      const existing = new Set(next.map((m) => m.id));
      for (const entry of shownEntries) {
        if (!existing.has(entry.id) && next.length < 128) {
          existing.add(entry.id);
          next.push({
            id: entry.id,
            ...(entry.contextLength && entry.contextLength > 0
              ? { inputTokenLimit: entry.contextLength }
              : {}),
          });
        }
      }
      return { ...current, selectedModels: next };
    });
  };

  const clearUnlocked = () => {
    onChangeDraft((current) => ({
      ...current,
      selectedModels: current.selectedModels.filter((m) => lockedByModel.has(m.id)),
    }));
  };

  const unlockedSelectedCount = draft.selectedModels.filter(
    (m) => !lockedByModel.has(m.id),
  ).length;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing ? `编辑厂商「${editing.name}」` : '添加 AI 模型厂商'}
      description="一个厂商填一次密钥与地址，并勾选要启用的模型；新建或修改机器人时直接两步选用。"
      width="max-w-3xl"
      footer={
        <div className="flex w-full flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              busy={testingDraft}
              disabled={!probeModelId}
              onClick={() => probeModelId && onTestDraft(probeModelId)}
              title="使用当前表单配置探测选中模型"
            >
              测试连接
            </Button>
            {draft.selectedModels.length > 1 && (
              <Select
                aria-label="选择测试模型"
                value={probeModelId}
                onChange={(e) => setProbeModelId(e.target.value)}
                className="h-8 max-w-[11rem] text-xs"
              >
                {draft.selectedModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {splitModelLeaf(m.id).leaf}
                  </option>
                ))}
              </Select>
            )}
          </div>
          <span className="mr-auto text-xs text-ink-faint">
            已勾选 <span className="num font-medium text-ink-mid">{draft.selectedModels.length}</span> 个模型
          </span>
          <Button onClick={onClose}>取消</Button>
          <Button
            variant="primary"
            busy={busy}
            disabled={draft.selectedModels.length === 0}
            onClick={onSubmit}
          >
            {editing ? '保存厂商配置' : '添加厂商'}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {/* ① 快速模板（仅预填 URL / 协议，不限制添加任意多实例） */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-ink-mid">快速模板（可选 · 支持添加任意自定义厂商与多账号实例）</span>
            {preset?.docsUrl && (
              <a
                href={preset.docsUrl}
                target="_blank"
                rel="noreferrer"
                className="text-accent hover:underline"
              >
                {preset.label} 文档 ↗
              </a>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {presets.map((p) => {
              const active = draft.presetId === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => applyPreset(p)}
                  className={cn(
                    'rounded-md border px-2 py-1 text-xs font-medium transition-colors',
                    active
                      ? 'border-accent bg-accent/15 text-accent'
                      : 'border-base-750 bg-base-850/60 text-ink-lo hover:border-base-600 hover:text-ink-hi',
                  )}
                >
                  {p.id === 'custom' ? '自定义端点' : p.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* ② 基础连接信息 */}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <Field
            label="厂商名称"
            hint="自定义便于区分的名称，如“OpenAI 主号”“Magpie 网关”“本地 Ollama”。"
          >
            <TextInput
              value={draft.name}
              onChange={(e) => onChangeDraft((c) => ({ ...c, name: e.target.value }))}
              placeholder={preset && preset.id !== 'custom' ? preset.label : '例如：中转网关 A'}
            />
          </Field>

          <Field label="接口协议" hint={protocolMeta.hint}>
            <Select
              value={draft.protocol}
              onChange={(e) => {
                onChangeDraft((c) => ({ ...c, protocol: e.target.value as LlmProtocol }));
                onClearDiscoveryAndTest();
              }}
            >
              {PROTOCOLS.map((proto) => (
                <option key={proto.value} value={proto.value}>
                  {proto.label}
                </option>
              ))}
            </Select>
          </Field>

          <Field
            label="基础 URL"
            hint="必填；系统自动拼接对话与 /models 路径。"
          >
            <TextInput
              className="num"
              value={draft.baseUrl}
              onChange={(e) => {
                onChangeDraft((c) => ({ ...c, baseUrl: e.target.value }));
                onClearDiscoveryAndTest();
              }}
              placeholder="https://api.example.com/v1"
              spellCheck={false}
            />
          </Field>

          <Field
            label="API Key"
            hint={
              editing
                ? '留空即保留已存储密钥；明文永不回显。'
                : 'AES-256 加密存储；本地免鉴权端点（如 Ollama）可留空。'
            }
          >
            <TextInput
              type="password"
              className="num"
              value={draft.apiKey}
              onChange={(e) => {
                onChangeDraft((c) => ({ ...c, apiKey: e.target.value }));
                onClearDiscoveryAndTest();
              }}
              placeholder={editing ? editing.apiKeyMasked || '留空保留原密钥' : 'sk-…'}
              autoComplete="new-password"
              spellCheck={false}
            />
          </Field>
        </div>

        {editing && (
          <div className="-mt-1 flex flex-wrap items-center gap-2 text-xs text-ink-lo">
            <span>当前密钥：</span>
            <SecretChip hasKey={editing.hasKey} masked={editing.apiKeyMasked} />
            <span className="text-ink-faint">· 协议 {protocolLabel(draft.protocol)}</span>
          </div>
        )}

        {connectionDirty && runningTraderNames.length > 0 && (
          <div className="flex items-start gap-2 rounded-md border border-warn/45 bg-warn/10 px-3 py-2 text-xs text-warn">
            <TriangleAlert aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              你修改了密钥、地址或协议：保存后会统一同步到该厂商下所有模型。正在运行的机器人
              <strong className="mx-1 font-semibold">
                {runningTraderNames.map((n) => `「${n}」`).join('、')}
              </strong>
              会在下次重启时加载新配置。
            </span>
          </div>
        )}

        {/* ③ 多选启用模型 */}
        <div className="space-y-2.5 rounded-lg border border-base-750 bg-base-850/35 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-ink-hi">勾选要启用的模型</span>
              <Badge tone={draft.selectedModels.length > 0 ? 'accent' : 'warn'} className="num">
                已选 {draft.selectedModels.length}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="ghost"
                busy={discovering}
                onClick={onDiscover}
                title="调用该厂商 /models 接口拉取可用模型列表"
              >
                <RefreshCw aria-hidden className="h-3 w-3" />
                获取可用模型
              </Button>
              {shownEntries.length > 0 && (
                <Button size="sm" variant="ghost" onClick={selectAllVisible}>
                  全选当前
                </Button>
              )}
              {unlockedSelectedCount > 0 && (
                <Button size="sm" variant="ghost" onClick={clearUnlocked}>
                  清空未占用
                </Button>
              )}
            </div>
          </div>

          {/* 已选模型 Chips */}
          {draft.selectedModels.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {draft.selectedModels.map((item) => {
                const owners = lockedByModel.get(item.id);
                const locked = Boolean(owners && owners.length > 0);
                const leaf = splitModelLeaf(item.id).leaf;
                return (
                  <span
                    key={item.id}
                    title={
                      locked
                        ? `${item.id}（正被 ${owners!.map((o) => `「${o.name}」`).join('、')} 使用，已锁定）`
                        : item.id
                    }
                    className={cn(
                      'num inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs',
                      locked
                        ? 'border-warn/40 bg-warn/10 text-ink-hi'
                        : 'border-accent/40 bg-accent/10 text-accent',
                    )}
                  >
                    {locked && <Lock aria-hidden className="h-2.5 w-2.5 text-warn" />}
                    <span className="max-w-[14rem] truncate">{leaf}</span>
                    {!locked && (
                      <button
                        type="button"
                        aria-label={`移除模型 ${item.id}`}
                        onClick={() => toggleModel({ id: item.id })}
                        className="ml-0.5 rounded p-0.5 hover:bg-accent/20"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    )}
                  </span>
                );
              })}
            </div>
          )}

          {/* 手动输入自定义模型 ID（兼容禁用了 /models 的中转站） */}
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative flex-1">
              <Search
                aria-hidden
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint"
              />
              <TextInput
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={
                  catalogEntries.length > 0
                    ? `搜索 ${fmtInt(catalogEntries.length)} 个候选模型…`
                    : '点右上角「获取可用模型」或在右侧手动输入'
                }
                className="h-8 pl-8 text-xs"
                spellCheck={false}
              />
            </div>
            <div className="flex flex-1 items-center gap-1.5">
              <TextInput
                value={manualModel}
                onChange={(e) => setManualModel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addManualModel();
                  }
                }}
                placeholder="手动添加模型 ID（逗号分隔批量）"
                className="num h-8 text-xs"
                spellCheck={false}
              />
              <Button
                size="sm"
                variant="ghost"
                disabled={!manualModel.trim()}
                onClick={addManualModel}
              >
                <Plus aria-hidden className="h-3.5 w-3.5" />
                添加
              </Button>
            </div>
          </div>

          {discovery && (
            <p
              className={cn(
                'text-xs',
                discovery.ok ? 'text-up' : 'text-warn',
              )}
            >
              {discovery.message}
              {!discovery.ok && '（也可在右侧输入框手动添加模型 ID）'}
            </p>
          )}

          {/* 多选清单 */}
          {shownEntries.length > 0 ? (
            <div className="max-h-56 overflow-y-auto rounded-md border border-base-800 bg-base-900/70 divide-y divide-base-850">
              {shownEntries.map((entry) => {
                const checked = selectedSet.has(entry.id);
                const owners = lockedByModel.get(entry.id);
                const locked = Boolean(owners && owners.length > 0);
                const ctxTag = fmtContextShort(entry.contextLength);
                return (
                  <label
                    key={entry.id}
                    className={cn(
                      'flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs transition-colors',
                      locked
                        ? 'cursor-not-allowed bg-base-850/45 opacity-85'
                        : 'cursor-pointer hover:bg-base-850/70',
                      checked && !locked && 'bg-accent/5',
                    )}
                    title={
                      locked
                        ? `正被 ${owners!.map((o) => `「${o.name}」`).join('、')} 使用，请先更换机器人模型后再取消`
                        : entry.id
                    }
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={locked}
                        onChange={() => toggleModel(entry)}
                        className="h-3.5 w-3.5 rounded border-base-600 accent-[var(--accent)]"
                      />
                      <span className="num truncate text-ink-hi">{entry.id}</span>
                      {ctxTag && (
                        <span className="num shrink-0 rounded border border-base-750 bg-base-850 px-1 py-px text-[10px] text-ink-faint">
                          {ctxTag}
                        </span>
                      )}
                      {entry.discovered && (
                        <span className="shrink-0 text-[10px] text-up/80">在线</span>
                      )}
                    </span>
                    {locked && (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded border border-warn/40 bg-warn/10 px-1.5 py-px text-[10px] text-warn">
                        <Lock aria-hidden className="h-2.5 w-2.5" />
                        {owners!.map((o) => o.name).join('、')}
                      </span>
                    )}
                  </label>
                );
              })}
              {filteredEntries.length > CHECKLIST_LIMIT && (
                <div className="px-3 py-1.5 text-center text-[11px] text-ink-faint">
                  仅显示前 {CHECKLIST_LIMIT} 个（共 {fmtInt(filteredEntries.length)} 个），请输入关键词缩小范围
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-md border border-dashed border-base-750 px-3 py-4 text-center text-xs text-ink-faint">
              {search.trim()
                ? '没有匹配的候选模型，可在上方手动添加该模型 ID。'
                : '填好地址与密钥后点「获取可用模型」一键多选，或直接在右上角手动输入模型 ID。'}
            </div>
          )}
        </div>

        {/* ④ 草稿探针反馈 */}
        {draftTest && (
          <div
            role="status"
            className={cn(
              'rounded-md border px-3 py-2 text-xs',
              draftTest.ok ? 'border-up/50 bg-up/10' : 'border-down/50 bg-down/10',
            )}
          >
            {draftTest.ok ? (
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="up">
                  <Check aria-hidden className="h-3 w-3" />
                  连接成功
                </Badge>
                {draftTest.testedModel && (
                  <span className="num text-ink-hi">{draftTest.testedModel}</span>
                )}
                <span className="num text-ink-mid">延迟 {fmtLatency(draftTest.latencyMs)}</span>
                {draftTest.modelEcho && (
                  <span className="num text-ink-lo">回显 {draftTest.modelEcho}</span>
                )}
              </div>
            ) : (
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Badge tone="down">
                    <X aria-hidden className="h-3 w-3" />
                    连接失败
                  </Badge>
                  {draftTest.testedModel && (
                    <span className="num text-ink-lo">{draftTest.testedModel}</span>
                  )}
                </div>
                <p className="break-words leading-relaxed text-down">{draftTest.message}</p>
              </div>
            )}
          </div>
        )}

        {submitError && <ErrorNote>{submitError}</ErrorNote>}
      </div>
    </Modal>
  );
}
