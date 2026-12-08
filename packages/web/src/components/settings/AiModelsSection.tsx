/**
 * AI 模型厂商中心（`ai_providers` 1 ── N `ai_models`）。
 *
 * 设计要点：
 * 1. 一个厂商填一次 API Key / 基础 URL / 协议，并多选勾选要启用的模型；
 * 2. 支持同厂商多实例（如“OpenAI 主号”“OpenAI 备用”“Magpie 网关”“本地 Ollama”）；
 * 3. 密钥永不还原成明文（只渲染掩码，编辑框留空即保留原密钥）；
 * 4. 任何被机器人占用的模型自动锁定，防止误删或误取消影响在跑策略；
 * 5. 全局默认 ⭐ 模型取代硬编码网关预设，新建机器人直接「① 选厂商 → ② 选模型」。
 */
import { useCallback, useMemo, useState } from 'react';
import {
  Check,
  Lock,
  Pencil,
  Play,
  Plus,
  Search,
  Server,
  Star,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { protocolLabel } from '@aq/shared';
import {
  api,
  type AiModelRow,
  type AiProviderRow,
  type DiscoverModelsResult,
  type ModelTestResult,
} from '../../lib/api';
import { useApp } from '../../lib/store';
import { usePolled } from '../../lib/hooks';
import { isFreeModelId, splitModelLeaf } from '../../lib/modelCascade';
import { fmtInt, fmtLatency, fmtTime } from '../../lib/format';
import {
  Badge,
  Button,
  Empty,
  ErrorNote,
  Modal,
  Panel,
  Spinner,
  Spinner3,
  TextInput,
  cn,
} from '../ui';
import { healthToResult, SecretChip, type ModelTestSnapshot } from './AiModelRow';
import {
  AiProviderModal,
  emptyProviderDraft,
  providerRowToDraft,
  type ProviderDraft,
} from './AiProviderModal';

function fmtContextTag(tokens: number): string {
  if (!(tokens > 0)) return '';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

export function AiModelsSection() {
  const catalog = useApp((s) => s.catalog);
  const query = usePolled((signal) => api.aiProviders(signal), { intervalMs: 30_000 });
  const reload = query.reload;

  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<AiProviderRow | null>(null);
  const [draft, setDraft] = useState<ProviderDraft>(() => emptyProviderDraft());
  const [busy, setBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<AiProviderRow | null>(null);
  const [removingId, setRemovingId] = useState<number | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const [testResult, setTestResult] = useState<Record<number, ModelTestSnapshot>>({});
  const [testingId, setTestingId] = useState<number | null>(null);
  const [testingProviderId, setTestingProviderId] = useState<number | null>(null);
  const [batch, setBatch] = useState<{ done: number; total: number } | null>(null);
  const [batchSummary, setBatchSummary] = useState<string | null>(null);

  const [discovery, setDiscovery] = useState<DiscoverModelsResult | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [draftTest, setDraftTest] = useState<(ModelTestResult & { testedModel?: string }) | null>(null);
  const [testingDraft, setTestingDraft] = useState(false);

  const [filter, setFilter] = useState('');
  const [defaultIdOverride, setDefaultIdOverride] = useState<number | null>(null);

  const providerRows = useMemo(() => query.data ?? [], [query.data]);
  const presets = useMemo(() => catalog?.providers ?? [], [catalog]);
  const models = useMemo<AiModelRow[]>(
    () => providerRows.flatMap((p) => p.models),
    [providerRows],
  );

  const activeDefaultId = useMemo(() => {
    if (defaultIdOverride !== null && models.some((m) => m.id === defaultIdOverride)) {
      return defaultIdOverride;
    }
    const flagged = models.find((m) => m.isDefault);
    if (flagged) return flagged.id;
    const catId = catalog?.defaultAiModelId ?? null;
    if (catId !== null && models.some((m) => m.id === catId)) return catId;
    return models[0]?.id ?? null;
  }, [defaultIdOverride, models, catalog]);

  const activeDefaultEntry = useMemo(() => {
    if (activeDefaultId === null) return null;
    for (const p of providerRows) {
      const m = p.models.find((item) => item.id === activeDefaultId);
      if (m) return { provider: p, model: m };
    }
    return null;
  }, [providerRows, activeDefaultId]);

  const filteredProviders = useMemo(() => {
    const term = filter.trim().toLowerCase();
    if (!term) return providerRows;
    return providerRows
      .map((p) => {
        const headerHit = [p.name, p.baseUrl, p.presetId, protocolLabel(p.protocol)].some((f) =>
          f.toLowerCase().includes(term),
        );
        if (headerHit) return p;
        const matchedModels = p.models.filter((m) =>
          [
            m.model,
            m.label,
            ...(m.usedByTraders ?? []).map((u) => u.name),
          ].some((f) => f.toLowerCase().includes(term)),
        );
        return matchedModels.length > 0 ? { ...p, models: matchedModels } : null;
      })
      .filter((x): x is AiProviderRow => x !== null);
  }, [providerRows, filter]);

  const resolvedResults = useMemo(() => {
    const map: Record<number, ModelTestSnapshot | undefined> = {};
    for (const row of models) {
      map[row.id] = testResult[row.id] ?? healthToResult(row.health);
    }
    return map;
  }, [models, testResult]);

  const testedRows = useMemo(
    () => models.filter((row) => resolvedResults[row.id] !== undefined),
    [models, resolvedResults],
  );
  const testedOk = useMemo(
    () => testedRows.filter((row) => resolvedResults[row.id]?.ok).length,
    [testedRows, resolvedResults],
  );

  /* --- modal handlers ---------------------------------------------------- */

  const openCreate = useCallback(() => {
    const defaultPreset = presets.find((p) => p.id === 'custom') ?? presets[0];
    setDraft(emptyProviderDraft(defaultPreset));
    setEditing(null);
    setSubmitError(null);
    setError(null);
    setDiscovery(null);
    setDraftTest(null);
    setCreating(true);
  }, [presets]);

  const openEdit = useCallback((provider: AiProviderRow) => {
    setDraft(providerRowToDraft(provider));
    setEditing(provider);
    setCreating(false);
    setSubmitError(null);
    setError(null);
    setDiscovery(null);
    setDraftTest(null);
  }, []);

  const closeModal = () => {
    setCreating(false);
    setEditing(null);
    setSubmitError(null);
    setDiscovery(null);
    setDraftTest(null);
  };

  /* --- discovery & draft probe ------------------------------------------ */

  const runDiscover = async () => {
    setDiscovering(true);
    setSubmitError(null);
    try {
      const result = await api.discoverModels({
        provider: draft.presetId,
        protocol: draft.protocol,
        baseUrl: draft.baseUrl.trim(),
        apiKey: draft.apiKey,
        ...(editing ? { providerId: editing.id } : {}),
      });
      setDiscovery(result);
    } catch (err) {
      setDiscovery({
        ok: false,
        models: [],
        source: 'fallback',
        message: (err as Error).message,
      });
    } finally {
      setDiscovering(false);
    }
  };

  const runDraftTest = async (modelId: string) => {
    const trimmedModel = modelId.trim();
    if (!trimmedModel) {
      setDraftTest({ ok: false, message: '请先勾选或添加至少 1 个模型后再测试。', latencyMs: 0 });
      return;
    }
    setTestingDraft(true);
    setDraftTest(null);
    try {
      const res = await api.testAiModelDraft({
        provider: draft.presetId,
        protocol: draft.protocol,
        label: draft.name.trim() || trimmedModel,
        model: trimmedModel,
        baseUrl: draft.baseUrl.trim(),
        apiKey: draft.apiKey,
        ...(editing ? { providerId: editing.id } : {}),
      });
      setDraftTest({ ...res, testedModel: trimmedModel });
    } catch (err) {
      const payload = (err as Error & { payload?: ModelTestResult }).payload;
      setDraftTest({
        ok: false,
        message: payload?.message ?? (err as Error).message,
        latencyMs: payload?.latencyMs ?? 0,
        testedModel: trimmedModel,
      });
    } finally {
      setTestingDraft(false);
    }
  };

  /* --- create / edit / delete / default --------------------------------- */

  const submit = async () => {
    setBusy(true);
    setSubmitError(null);
    setError(null);
    setNotice(null);
    try {
      const name = draft.name.trim();
      const baseUrl = draft.baseUrl.trim();
      if (!name) throw new Error('请填写厂商名称（如“OpenAI 主号”“Magpie 网关”）。');
      if (!baseUrl) throw new Error('请填写基础 URL。');
      if (draft.selectedModels.length === 0) throw new Error('请至少勾选或输入 1 个可用模型。');

      const modelPayload = draft.selectedModels.map((m) => ({
        id: m.id,
        ...(m.inputTokenLimit && m.inputTokenLimit > 0 ? { inputTokenLimit: m.inputTokenLimit } : {}),
      }));

      if (editing) {
        const res = await api.updateAiProvider(editing.id, {
          name,
          presetId: draft.presetId,
          protocol: draft.protocol,
          baseUrl,
          ...(draft.apiKey.length > 0 ? { apiKey: draft.apiKey } : {}),
          models: modelPayload,
        });
        if (res.runningAffectedTraders && res.runningAffectedTraders.length > 0) {
          setNotice(
            `已更新厂商「${name}」的连接配置；正在运行的 ${res.runningAffectedTraders.map((n) => `「${n}」`).join('、')} 将在下次重启后生效。`,
          );
        }
      } else {
        const res = await api.createAiProvider({
          name,
          presetId: draft.presetId,
          protocol: draft.protocol,
          baseUrl,
          apiKey: draft.apiKey,
          models: modelPayload,
        });
        if (res.autoSetDefaultModelId) {
          setDefaultIdOverride(res.autoSetDefaultModelId);
        }
        setNotice(`已添加厂商「${name}」（启用 ${draft.selectedModels.length} 个模型）。`);
      }

      closeModal();
      reload();
      void useApp.getState().loadCatalog();
    } catch (err) {
      setSubmitError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const confirmRemove = useCallback(async () => {
    if (!deleteTarget) return;
    setRemovingId(deleteTarget.id);
    setDeleteError(null);
    setError(null);
    try {
      await api.deleteAiProvider(deleteTarget.id);
      setNotice(`已删除厂商「${deleteTarget.name}」。`);
      setDeleteTarget(null);
      reload();
      void useApp.getState().loadCatalog();
    } catch (err) {
      setDeleteError((err as Error).message);
    } finally {
      setRemovingId(null);
    }
  }, [deleteTarget, reload]);

  const setDefault = useCallback(async (row: AiModelRow) => {
    setError(null);
    try {
      await api.setDefaultAiModel(row.id);
      setDefaultIdOverride(row.id);
      void useApp.getState().loadCatalog();
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  }, [reload]);

  /* --- single & batch connectivity tests -------------------------------- */

  const recordTestResult = useCallback((id: number, result: ModelTestResult) => {
    setTestResult((current) => ({ ...current, [id]: { ...result, at: Date.now() } }));
  }, []);

  const testSingle = useCallback(
    async (row: AiModelRow) => {
      setTestingId(row.id);
      setError(null);
      try {
        const result = await api.testAiModel(row.id);
        recordTestResult(row.id, result);
      } catch (err) {
        const payload = (err as Error & { payload?: ModelTestResult }).payload;
        recordTestResult(row.id, {
          ok: false,
          message: payload?.message ?? (err as Error).message,
          latencyMs: payload?.latencyMs ?? 0,
        });
      } finally {
        setTestingId(null);
      }
    },
    [recordTestResult],
  );

  /** 单厂商一键测活（走后端并发 4 批量探测接口并写回 `llm_health`）。 */
  const testProvider = useCallback(
    async (provider: AiProviderRow) => {
      if (provider.models.length === 0) return;
      setTestingProviderId(provider.id);
      setError(null);
      setBatchSummary(null);
      try {
        const summary = await api.testAiProvider(provider.id);
        for (const item of summary.results) {
          recordTestResult(item.id, {
            ok: item.ok,
            message: item.message,
            latencyMs: item.latencyMs,
            ...(item.modelEcho ? { modelEcho: item.modelEcho } : {}),
          });
        }
        setBatchSummary(
          summary.failed === 0
            ? `「${provider.name}」${summary.passed} 个模型全部通过`
            : `「${provider.name}」${summary.passed} 个通过 · ${summary.failed} 个失败`,
        );
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setTestingProviderId(null);
      }
    },
    [recordTestResult],
  );

  /** 一键测试全部模型（并发 4，带进度与汇总；单个失败不中断整批）。 */
  const testAll = useCallback(async () => {
    const targets = models.map((m) => m.id);
    if (targets.length === 0) return;
    setError(null);
    setBatchSummary(null);
    setBatch({ done: 0, total: targets.length });
    let cursor = 0;
    let passed = 0;
    let failed = 0;

    const worker = async () => {
      while (cursor < targets.length) {
        const id = targets[cursor]!;
        cursor += 1;
        try {
          const result = await api.testAiModel(id);
          recordTestResult(id, result);
          if (result.ok) passed += 1;
          else failed += 1;
        } catch (err) {
          const payload = (err as Error & { payload?: ModelTestResult }).payload;
          recordTestResult(id, {
            ok: false,
            message: payload?.message ?? (err as Error).message,
            latencyMs: payload?.latencyMs ?? 0,
          });
          failed += 1;
        } finally {
          setBatch((current) => (current ? { ...current, done: current.done + 1 } : null));
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(4, targets.length) }, () => worker()));
    setBatch(null);
    setBatchSummary(
      failed === 0
        ? `${passed} 个模型全部通过`
        : `${passed} 个通过 · ${failed} 个失败`,
    );
  }, [models, recordTestResult]);

  /* --- render ----------------------------------------------------------- */

  const occupiedProviderTraders = (provider: AiProviderRow) => {
    const seen = new Map<number, { name: string; dryRun: boolean; isRunning: boolean }>();
    for (const m of provider.models) {
      for (const u of m.usedByTraders ?? []) {
        seen.set(u.id, { name: u.name, dryRun: u.dryRun, isRunning: u.isRunning });
      }
    }
    return [...seen.values()];
  };

  return (
    <div className="space-y-4">
      {/* 顶部摘要 + 操作栏 */}
      <Panel
        title="AI 模型厂商"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={batch !== null || models.length === 0}
              busy={batch !== null}
              onClick={() => void testAll()}
            >
              {batch ? `测试中 ${batch.done}/${batch.total}` : '一键测试全部'}
            </Button>
            <Button variant="primary" size="sm" onClick={openCreate}>
              <Plus aria-hidden className="h-3.5 w-3.5" />
              添加厂商
            </Button>
          </div>
        }
      >
        <p className="mb-3 text-xs text-ink-lo">
          支持添加任意模型厂商与多账号实例：填一次密钥并多选启用模型，新建或编辑机器人时直接两步联动选用。
        </p>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <div className="rounded-md border border-base-800 bg-base-850/45 px-3 py-2">
            <div className="text-[11px] text-ink-faint">已添加厂商</div>
            <div className="num mt-0.5 text-lg font-semibold text-ink-hi">
              {fmtInt(providerRows.length)}
            </div>
          </div>
          <div className="rounded-md border border-base-800 bg-base-850/45 px-3 py-2">
            <div className="text-[11px] text-ink-faint">已启用模型</div>
            <div className="num mt-0.5 text-lg font-semibold text-ink-hi">
              {fmtInt(models.length)}
            </div>
          </div>
          <div className="rounded-md border border-base-800 bg-base-850/45 px-3 py-2">
            <div className="flex items-center gap-1 text-[11px] text-ink-faint">
              <Star aria-hidden className="h-3 w-3 text-accent" />
              全局默认模型
            </div>
            <div
              className="num mt-0.5 truncate text-sm font-semibold text-accent"
              title={
                activeDefaultEntry
                  ? `${activeDefaultEntry.provider.name} · ${activeDefaultEntry.model.model}`
                  : undefined
              }
            >
              {activeDefaultEntry
                ? splitModelLeaf(activeDefaultEntry.model.model).leaf
                : '未设置'}
            </div>
            {activeDefaultEntry && (
              <div className="truncate text-[10.5px] text-ink-faint">
                {activeDefaultEntry.provider.name}
              </div>
            )}
          </div>
          <div className="rounded-md border border-base-800 bg-base-850/45 px-3 py-2">
            <div className="text-[11px] text-ink-faint">最近连通性</div>
            <div className="num mt-0.5 text-lg font-semibold text-ink-hi">
              {testedRows.length > 0 ? (
                <>
                  <span className="text-up">{testedOk}</span>
                  <span className="text-sm font-normal text-ink-faint">
                    /{testedRows.length}
                  </span>
                </>
              ) : (
                <span className="text-sm font-normal text-ink-faint">未测试</span>
              )}
            </div>
          </div>
        </div>

        {(providerRows.length > 0 || batchSummary || notice) && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="relative w-full sm:max-w-xs">
              <Search
                aria-hidden
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint"
              />
              <TextInput
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="搜索厂商、URL、模型或机器人…"
                className="h-8 pl-8 text-xs"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {batchSummary && (
                <Badge tone={batchSummary.includes('失败') ? 'warn' : 'up'}>
                  {batchSummary}
                </Badge>
              )}
              {notice && (
                <span className="text-up">{notice}</span>
              )}
            </div>
          </div>
        )}

        {error && (
          <div className="mt-3">
            <ErrorNote>{error}</ErrorNote>
          </div>
        )}
      </Panel>

      {/* 厂商卡片列表 */}
      {query.loading && !query.data ? (
        <div className="flex items-center justify-center py-12 text-ink-lo">
          <Spinner3 />
        </div>
      ) : query.error ? (
        <ErrorNote>加载 AI 厂商失败：{query.error}</ErrorNote>
      ) : providerRows.length === 0 ? (
        <Panel>
          <Empty
            message="还没有添加任何 AI 模型厂商"
            hint="支持 OpenAI 兼容、Anthropic 原生、Gemini 原生及本地 Ollama 等任意端点；添加一个厂商并勾选模型即可启用全部 AI 模式。"
            action={
              <Button variant="primary" size="sm" onClick={openCreate}>
                <Plus aria-hidden className="h-3.5 w-3.5" />
                添加第一个厂商
              </Button>
            }
          />
        </Panel>
      ) : filteredProviders.length === 0 ? (
        <Panel>
          <Empty
            message="没有匹配的厂商或模型"
            hint={`未找到包含「${filter.trim()}」的厂商、端点或模型。`}
            action={
              <Button size="sm" onClick={() => setFilter('')}>
                清空搜索
              </Button>
            }
          />
        </Panel>
      ) : (
        <div className="space-y-3">
          {filteredProviders.map((provider) => {
            const owners = occupiedProviderTraders(provider);
            const isLocked = owners.length > 0;
            const providerTesting = testingProviderId === provider.id;

            return (
              <div
                key={provider.id}
                className="overflow-hidden rounded-lg border border-base-750 bg-base-900/75 transition-colors hover:border-base-700"
              >
                {/* 厂商头 */}
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-base-800 bg-base-850/45 px-4 py-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-base-700 bg-base-900 text-accent">
                        <Server aria-hidden className="h-3.5 w-3.5" />
                      </span>
                      <h3 className="truncate text-sm font-semibold text-ink-hi">
                        {provider.name}
                      </h3>
                      <Badge tone="muted">{protocolLabel(provider.protocol)}</Badge>
                      <Badge tone="accent" className="num">
                        {provider.models.length} 个模型
                      </Badge>
                      <SecretChip hasKey={provider.hasKey} masked={provider.apiKeyMasked} />
                    </div>
                    <div
                      className="num truncate text-xs text-ink-faint"
                      title={provider.baseUrl}
                    >
                      {provider.baseUrl || '（未设置基础 URL）'}
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      busy={providerTesting}
                      disabled={providerTesting || batch !== null || provider.models.length === 0}
                      onClick={() => void testProvider(provider)}
                      title="并发测试该厂商下全部已启用模型"
                    >
                      <Play aria-hidden className="h-3 w-3" />
                      {providerTesting ? '测活中…' : '测活全部'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => openEdit(provider)}
                      title="修改密钥/地址或增减勾选模型"
                    >
                      <Pencil aria-hidden className="h-3 w-3" />
                      编辑 / 选模型
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={isLocked}
                      onClick={() => {
                        setDeleteError(null);
                        setDeleteTarget(provider);
                      }}
                      title={
                        isLocked
                          ? `正被 ${owners.map((o) => `「${o.name}」`).join('、')} 使用，无法删除`
                          : `删除厂商「${provider.name}」及其下所有模型`
                      }
                      className={cn(
                        isLocked ? 'opacity-50' : 'text-down hover:bg-down/10 hover:text-down',
                      )}
                    >
                      {isLocked ? (
                        <Lock aria-hidden className="h-3 w-3" />
                      ) : (
                        <Trash2 aria-hidden className="h-3 w-3" />
                      )}
                      删除
                    </Button>
                  </div>
                </div>

                {/* 已启用模型行 */}
                <div className="divide-y divide-base-850">
                  {provider.models.map((row) => {
                    const { channel, leaf } = splitModelLeaf(row.model);
                    const isDefault = row.id === activeDefaultId;
                    const free = isFreeModelId(row.model);
                    const ctxTag = fmtContextTag(row.inputTokenLimit);
                    const usedBy = row.usedByTraders ?? [];
                    const result = resolvedResults[row.id];
                    const rowTesting = testingId === row.id || providerTesting;

                    return (
                      <div
                        key={row.id}
                        className={cn(
                          'flex flex-wrap items-center justify-between gap-2.5 px-4 py-2.5 text-xs transition-colors hover:bg-base-850/35',
                          isDefault && 'bg-accent/[0.03]',
                        )}
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className="num font-semibold text-ink-hi"
                              title={row.model}
                            >
                              {leaf || row.label}
                            </span>
                            {channel && (
                              <span className="num text-[11px] text-ink-faint">
                                {channel}
                              </span>
                            )}
                            {free && <Badge tone="up">免费</Badge>}
                            {ctxTag && (
                              <span className="num rounded border border-base-800 bg-base-850 px-1.5 py-px text-[10px] text-ink-faint">
                                {ctxTag}
                              </span>
                            )}
                            {isDefault && (
                              <Badge tone="accent">
                                <Star aria-hidden className="h-2.5 w-2.5 fill-current" />
                                全局默认
                              </Badge>
                            )}
                          </div>

                          {/* 占用机器人标签（无 #数字 编号） */}
                          {usedBy.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="inline-flex items-center gap-0.5 text-[11px] text-ink-faint">
                                <Lock aria-hidden className="h-2.5 w-2.5" />
                                使用中：
                              </span>
                              {usedBy.map((u) => (
                                <span
                                  key={u.id}
                                  className={cn(
                                    'inline-flex items-center gap-1 rounded border px-1.5 py-px text-[11px]',
                                    !u.dryRun
                                      ? 'border-warn/45 bg-warn/10 text-warn'
                                      : 'border-base-750 bg-base-850 text-ink-mid',
                                  )}
                                  title={`${u.name}（${u.dryRun ? '模拟盘' : '实盘'} · ${u.isRunning ? '运行中' : '已停止'}）`}
                                >
                                  {!u.dryRun && <Zap aria-hidden className="h-2.5 w-2.5" />}
                                  {u.isRunning && (
                                    <span className="h-1.5 w-1.5 rounded-full bg-up" />
                                  )}
                                  <span>{u.name}</span>
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        {/* 健康状态 + 操作 */}
                        <div className="flex shrink-0 flex-wrap items-center gap-2">
                          <div className="min-w-[8.5rem] text-right">
                            {rowTesting ? (
                              <span className="inline-flex items-center gap-1 text-accent">
                                <Spinner />
                                测试中…
                              </span>
                            ) : !result ? (
                              <span className="text-ink-faint">从未测试</span>
                            ) : result.ok ? (
                              <div className="inline-flex items-center gap-1.5">
                                <Badge tone="up">
                                  <Check aria-hidden className="h-3 w-3" />
                                  正常
                                </Badge>
                                <span className="num text-[11px] text-ink-lo">
                                  {fmtLatency(result.latencyMs)}
                                </span>
                                <span className="num text-[10.5px] text-ink-faint">
                                  {fmtTime(result.at)}
                                </span>
                              </div>
                            ) : (
                              <div
                                className="inline-flex max-w-[14rem] items-center gap-1 text-down"
                                title={result.message}
                              >
                                <Badge tone="down">
                                  <X aria-hidden className="h-3 w-3" />
                                  失败
                                </Badge>
                                <span className="truncate text-[11px]">
                                  {result.message || '连接失败'}
                                </span>
                              </div>
                            )}
                          </div>

                          {!isDefault && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => void setDefault(row)}
                              title="设为全局默认模型（新建机器人与跟随默认的托管/原生机器人将使用它）"
                            >
                              <Star aria-hidden className="h-3 w-3" />
                              设为默认
                            </Button>
                          )}

                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={rowTesting || batch !== null}
                            onClick={() => void testSingle(row)}
                          >
                            测试
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 添加 / 编辑厂商多选弹窗 */}
      <AiProviderModal
        open={creating || editing !== null}
        editing={editing}
        draft={draft}
        presets={presets}
        discovery={discovery}
        discovering={discovering}
        draftTest={draftTest}
        testingDraft={testingDraft}
        busy={busy}
        submitError={submitError}
        onClose={closeModal}
        onChangeDraft={setDraft}
        onClearDiscoveryAndTest={() => {
          setDiscovery(null);
          setDraftTest(null);
        }}
        onClearDraftTest={() => setDraftTest(null)}
        onDiscover={() => void runDiscover()}
        onTestDraft={(modelId) => void runDraftTest(modelId)}
        onSubmit={() => void submit()}
      />

      {/* 删除厂商确认框 */}
      <Modal
        open={deleteTarget !== null}
        onClose={() => {
          setDeleteTarget(null);
          setDeleteError(null);
        }}
        title={deleteTarget ? `删除厂商「${deleteTarget.name}」` : '删除厂商'}
        description="将同时移除该厂商下所有已勾选的模型及加密存储的 API Key，此操作不可撤销。"
        footer={
          <>
            <Button
              onClick={() => {
                setDeleteTarget(null);
                setDeleteError(null);
              }}
            >
              取消
            </Button>
            <Button
              variant="danger"
              busy={removingId !== null}
              onClick={() => void confirmRemove()}
            >
              确认删除
            </Button>
          </>
        }
      >
        {deleteTarget && (
          <div className="space-y-2 text-xs text-ink-lo">
            <p>
              厂商地址：<span className="num text-ink-mid">{deleteTarget.baseUrl}</span>
            </p>
            <p>
              包含模型（{deleteTarget.models.length} 个）：
              <span className="num text-ink-mid">
                {deleteTarget.models.map((m) => splitModelLeaf(m.model).leaf).join('、')}
              </span>
            </p>
            {deleteError && <ErrorNote>{deleteError}</ErrorNote>}
          </div>
        )}
      </Modal>
    </div>
  );
}
