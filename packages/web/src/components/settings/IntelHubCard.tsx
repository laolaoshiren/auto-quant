/**
 * 实时情报中枢（Intel Hub）配置与健康状态卡片。
 *
 * - 展示各数据源健康徽章、最近拉取时间与条数；
 * - 展示 Alternative.me 恐慌贪婪指数与 DefiLlama 稳定币资金流快照；
 * - 支持手动「立即刷新」、编辑自定义 RSS 订阅列表与可选付费源插槽（CryptoPanic / Coinglass / Webhook）；
 * - 严禁回显任何明文密钥，仅展示已配置掩码状态。
 */
import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Coins,
  Gauge,
  Globe,
  KeyRound,
  RefreshCw,
  Rss,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import {
  fmtBeijingTime,
  type IntelHubPaidProviderSlot,
  type IntelHubSettings,
  type IntelHubSnapshot,
} from '@aq/shared';
import {
  ApiError,
  api,
  type IntelHubPaidProviderId,
  type IntelHubProviderPatch,
} from '../../lib/api';
import { parseCustomRssLines } from '../../lib/aiNative';
import { fmtCompact, fmtPercent, fmtSigned, pnlColor, timeAgo } from '../../lib/format';
import { Badge, Button, ErrorNote, Panel, Spinner3, TextArea, TextInput, Toggle, cn } from '../ui';

const SOURCE_LABELS: Record<string, string> = {
  event_radar: '事件排雷雷达',
  fear_greed: '恐慌贪婪指数',
  defillama: 'DefiLlama 资金流',
  defillama_stablecoins: 'DefiLlama 稳定币',
  defillama_chains: 'DefiLlama 公链 TVL',
  extra_news_rss: '行业 RSS 快讯',
  custom_rss: '自定义 RSS',
  decrypt_rss: 'Decrypt RSS',
  theblock_rss: 'The Block RSS',
  blockbeats_rss: 'BlockBeats RSS',
  cryptopanic: 'CryptoPanic',
  coinglass: 'Coinglass',
  webhook: 'Webhook 情报',
};

const PAID_PROVIDERS: ReadonlyArray<{
  id: IntelHubPaidProviderId;
  label: string;
  desc: string;
  supportsEndpoint?: boolean;
  endpointPlaceholder?: string;
}> = [
  {
    id: 'cryptopanic',
    label: 'CryptoPanic',
    desc: '可选加密新闻聚合 API 密钥（服务端 Vault 加密）',
  },
  {
    id: 'coinglass',
    label: 'Coinglass',
    desc: '可选合约爆仓与资金流数据 API 密钥',
  },
  {
    id: 'webhook',
    label: 'Webhook',
    desc: '可选外部 JSON 情报拉取端点与 Bearer 密钥',
    supportsEndpoint: true,
    endpointPlaceholder: 'https://example.com/intel-feed',
  },
];

interface ProviderDraft {
  enabled: boolean;
  hasApiKey: boolean;
  apiKeyInput: string;
  clearApiKey: boolean;
  endpoint: string;
}

function draftFromSlot(slot?: IntelHubPaidProviderSlot): ProviderDraft {
  return {
    enabled: slot?.enabled === true,
    hasApiKey: slot?.hasApiKey === true,
    apiKeyInput: '',
    clearApiKey: false,
    endpoint: slot?.endpointUrl ?? '',
  };
}

function buildProviderDrafts(settings: IntelHubSettings): Record<IntelHubPaidProviderId, ProviderDraft> {
  return {
    cryptopanic: draftFromSlot(settings.paidProviders?.cryptopanic),
    coinglass: draftFromSlot(settings.paidProviders?.coinglass),
    webhook: draftFromSlot(settings.paidProviders?.webhook),
  };
}

function fearGreedToneClass(value: number): string {
  if (value <= 25) return 'text-down';
  if (value <= 45) return 'text-warn';
  if (value >= 75) return 'text-up';
  return 'text-accent';
}

export function IntelHubCard() {
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [snapshot, setSnapshot] = useState<IntelHubSnapshot | null>(null);
  const [customRssText, setCustomRssText] = useState('');
  const [providers, setProviders] = useState<Record<IntelHubPaidProviderId, ProviderDraft>>({
    cryptopanic: draftFromSlot(),
    coinglass: draftFromSlot(),
    webhook: draftFromSlot(),
  });
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);

  const applySettings = useCallback((settings: IntelHubSettings) => {
    setCustomRssText((settings.customRssUrls ?? []).join('\n'));
    setProviders(buildProviderDrafts(settings));
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    setUnavailable(false);
    setError(null);
    api
      .intelHub(ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return;
        setSnapshot(res.snapshot);
        applySettings(res.settings ?? res.snapshot.settings);
      })
      .catch((err) => {
        if (ac.signal.aborted || (err as { name?: string }).name === 'AbortError') return;
        if (err instanceof ApiError && err.status === 404) {
          setUnavailable(true);
          return;
        }
        setError((err as Error).message || '无法读取实时情报中枢状态');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [applySettings]);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setError(null);
    setSaveMsg(null);
    try {
      const res = await api.refreshIntelHub();
      setSnapshot(res.snapshot);
      setSaveMsg(`已完成刷新，当前缓存情报 ${res.snapshot.items.length} 条。`);
    } catch (err) {
      setError((err as Error).message || '刷新失败');
    } finally {
      setRefreshing(false);
    }
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setSaveMsg(null);
    try {
      const customRssUrls = parseCustomRssLines(customRssText);
      const providerPatch: Partial<Record<IntelHubPaidProviderId, IntelHubProviderPatch>> = {};
      for (const meta of PAID_PROVIDERS) {
        const draft = providers[meta.id];
        const next: IntelHubProviderPatch = { enabled: draft.enabled };
        const trimmedKey = draft.apiKeyInput.trim();
        if (draft.clearApiKey) {
          next.clearApiKey = true;
        } else if (trimmedKey) {
          next.apiKey = trimmedKey;
        }
        if (meta.supportsEndpoint) {
          next.endpoint = draft.endpoint.trim();
        }
        providerPatch[meta.id] = next;
      }

      const res = await api.updateIntelHubSettings({
        customRssUrls,
        providers: providerPatch,
      });
      applySettings(res.settings);
      setSnapshot((prev) => (prev ? { ...prev, settings: res.settings } : prev));
      setSaveMsg('实时情报中枢配置已保存（密钥已加密存储，界面不回显明文）。');
    } catch (err) {
      setError((err as Error).message || '保存配置失败');
    } finally {
      setSaving(false);
    }
  };

  const parsedRssCount = parseCustomRssLines(customRssText).length;
  const fg = snapshot?.fearGreed ?? null;
  const defi = snapshot?.defiFlows ?? null;
  const sources = snapshot?.sources ?? [];

  return (
    <Panel
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          <Globe aria-hidden className="h-4 w-4 text-violet-300 [[data-skin='light']_&]:text-violet-700" />
          <span>实时情报中枢 (Intel Hub)</span>
          <Badge tone="muted">旁路 0ms 读取 · AI 原生</Badge>
        </span>
      }
      actions={
        <Button
          variant="ghost"
          size="sm"
          onClick={() => void handleRefresh()}
          busy={refreshing}
          disabled={loading || unavailable}
        >
          <RefreshCw aria-hidden className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
          立即刷新
        </Button>
      }
    >
      {loading ? (
        <Spinner3 label="正在加载实时情报中枢" />
      ) : unavailable ? (
        <p className="text-xs text-ink-lo">
          当前后端尚未启用实时情报中枢接口（<code>/api/intel/hub</code>），待服务升级后自动可用。
        </p>
      ) : (
        <div className="space-y-4">
          <p className="text-xs leading-relaxed text-ink-lo">
            为「AI 原生」等模式提供异步旁路情报聚合：整合事件雷达、恐慌贪婪指数、DefiLlama 稳定币与公链 TVL、行业 RSS 及可选外部数据源；任意单源超时或失败自动降级，绝不阻塞交易周期。
          </p>

          {/* 宏观情绪 & 稳定币资金流快照 */}
          <div className="grid gap-3 md:grid-cols-2">
            <div className="rounded-lg border border-base-800 bg-base-950/55 p-3">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-medium text-ink-hi">
                  <Gauge aria-hidden className="h-3.5 w-3.5 text-accent" />
                  <span>Fear &amp; Greed 情绪指数</span>
                </span>
                {fg?.updatedAt && (
                  <span className="num text-[10.5px] text-ink-faint">
                    {fmtBeijingTime(fg.updatedAt, 'mdhm')}
                  </span>
                )}
              </div>
              {fg ? (
                <div className="mt-2 flex flex-wrap items-baseline gap-2.5">
                  <span className={cn('num text-2xl font-bold leading-none', fearGreedToneClass(fg.value))}>
                    {Math.round(fg.value)}
                  </span>
                  <Badge tone="muted">{fg.classification}</Badge>
                  <span className="num ml-auto text-[11px] text-ink-lo">
                    1d {fg.delta1d !== null ? fmtSigned(fg.delta1d, 0) : '—'} · 7d{' '}
                    {fg.delta7d !== null ? fmtSigned(fg.delta7d, 0) : '—'}
                  </span>
                </div>
              ) : (
                <p className="mt-2 text-[11px] text-ink-faint">暂无情绪指数快照，可点击右上角「立即刷新」。</p>
              )}
            </div>

            <div className="rounded-lg border border-base-800 bg-base-950/55 p-3">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-medium text-ink-hi">
                  <Coins aria-hidden className="h-3.5 w-3.5 text-up" />
                  <span>DefiLlama 稳定币资金流</span>
                </span>
                {defi?.updatedAt && (
                  <span className="num text-[10.5px] text-ink-faint">
                    {fmtBeijingTime(defi.updatedAt, 'mdhm')}
                  </span>
                )}
              </div>
              {defi ? (
                <div className="mt-2 space-y-1.5">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="num text-xl font-bold leading-none text-ink-strong">
                      ${fmtCompact(defi.stablecoinTotalUsd, 2)}
                    </span>
                    <span className={cn('num text-[11px]', pnlColor(defi.stablecoinChange1dPct))}>
                      1d {fmtPercent(defi.stablecoinChange1dPct, 2)}
                    </span>
                    <span className={cn('num text-[11px]', pnlColor(defi.stablecoinChange7dPct))}>
                      7d {fmtPercent(defi.stablecoinChange7dPct, 2)}
                    </span>
                  </div>
                  {defi.topStablecoins.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
                      {defi.topStablecoins.slice(0, 3).map((coin) => (
                        <span
                          key={coin.symbol}
                          className="num rounded border border-base-800 bg-base-900/70 px-1.5 py-0.5 text-ink-mid"
                        >
                          {coin.symbol} ${fmtCompact(coin.circulatingUsd, 2)}
                          {coin.change7dPct !== null && (
                            <span className={cn('ml-1', pnlColor(coin.change7dPct))}>
                              ({fmtPercent(coin.change7dPct, 2)})
                            </span>
                          )}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <p className="mt-2 text-[11px] text-ink-faint">暂无稳定币资金流快照。</p>
              )}
            </div>
          </div>

          {/* 数据源健康状态 */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-ink-hi">数据源健康状态</span>
              <span className="num text-[11px] text-ink-faint">
                缓存情报 {snapshot?.items.length ?? 0} 条 · 最近同步{' '}
                {snapshot?.updatedAt ? fmtBeijingTime(snapshot.updatedAt, 'mdhm') : '尚未同步'}
              </span>
            </div>
            {sources.length === 0 ? (
              <p className="rounded-lg border border-base-800 bg-base-950/40 px-3 py-2 text-[11px] text-ink-faint">
                暂无数据源运行记录。
              </p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {sources.map((src) => {
                  const lastTs = src.lastSuccessAt ?? src.lastAttemptAt;
                  const label = SOURCE_LABELS[src.source] ?? src.source;
                  return (
                    <div
                      key={src.source}
                      title={
                        src.lastError
                          ? `最近错误：${src.lastError}`
                          : lastTs
                            ? `最近拉取：${fmtBeijingTime(lastTs, 'full')}`
                            : '尚未拉取'
                      }
                      className="flex items-center justify-between gap-2 rounded-lg border border-base-800 bg-base-950/50 px-2.5 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-ink-hi">{label}</div>
                        <div className="num mt-0.5 truncate text-[10.5px] text-ink-faint">
                          {lastTs ? timeAgo(lastTs) : '未拉取'} · {src.itemCount} 条
                        </div>
                      </div>
                      <Badge tone={src.ok ? 'up' : src.lastAttemptAt ? 'down' : 'muted'} className="shrink-0">
                        {src.ok ? '正常' : src.lastAttemptAt ? '异常' : '待拉取'}
                      </Badge>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 自定义 RSS 列表 */}
          <div className="space-y-1.5 rounded-lg border border-base-800 bg-base-950/45 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-ink-hi">
                <Rss aria-hidden className="h-3.5 w-3.5 text-warn" />
                <span>自定义 RSS 订阅 URL</span>
              </span>
              <Badge tone="muted" className="num">
                {parsedRssCount} 条
              </Badge>
            </div>
            <TextArea
              rows={3}
              value={customRssText}
              onChange={(e) => setCustomRssText(e.target.value)}
              placeholder={'每行一个公开 HTTPS RSS 地址，例如：\nhttps://example.com/rss.xml'}
              aria-label="自定义 RSS 订阅 URL"
              className="font-mono text-xs"
            />
            <p className="text-[11px] text-ink-faint">
              每行一条，保存时自动去重并经出网安全校验（拒绝内网/保留地址）。
            </p>
          </div>

          {/* 可选付费/外部情报源插槽 */}
          <div className="space-y-2 rounded-lg border border-base-800 bg-base-950/45 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-ink-hi">
                <KeyRound aria-hidden className="h-3.5 w-3.5 text-accent" />
                <span>可选付费 / 外部情报源插槽</span>
              </span>
              <span className="text-[10.5px] text-ink-faint">密钥加密落库 · 永不回显明文</span>
            </div>

            <div className="space-y-2.5">
              {PAID_PROVIDERS.map((meta) => {
                const draft = providers[meta.id];
                const updateDraft = (patch: Partial<ProviderDraft>) =>
                  setProviders((prev) => ({
                    ...prev,
                    [meta.id]: { ...prev[meta.id], ...patch },
                  }));

                return (
                  <div
                    key={meta.id}
                    className="space-y-2 rounded-md border border-base-800 bg-base-900/65 px-3 py-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-ink-hi">
                          <span>{meta.label}</span>
                          {draft.clearApiKey ? (
                            <Badge tone="warn">保存后清除密钥</Badge>
                          ) : draft.hasApiKey ? (
                            <Badge tone="up">已配置 ••••</Badge>
                          ) : (
                            <Badge tone="muted">未配置</Badge>
                          )}
                        </div>
                        <div className="mt-0.5 text-[11px] text-ink-lo">{meta.desc}</div>
                      </div>
                      <Toggle
                        checked={draft.enabled}
                        onChange={(checked) => updateDraft({ enabled: checked })}
                        aria-label={`启用 ${meta.label}`}
                      />
                    </div>

                    <div className={cn('grid gap-2', meta.supportsEndpoint ? 'sm:grid-cols-2' : 'sm:grid-cols-1')}>
                      <div className="flex items-center gap-1.5">
                        <TextInput
                          type="password"
                          autoComplete="new-password"
                          value={draft.apiKeyInput}
                          disabled={draft.clearApiKey}
                          onChange={(e) => updateDraft({ apiKeyInput: e.target.value, clearApiKey: false })}
                          placeholder={
                            draft.clearApiKey
                              ? '已标记清除（点击右侧撤销）'
                              : draft.hasApiKey
                                ? '已配置密钥 · 留空保持不变，输入则替换'
                                : `输入 ${meta.label} API Key（可选）`
                          }
                          aria-label={`${meta.label} API Key`}
                          className="h-8 text-xs"
                        />
                        {draft.hasApiKey && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              updateDraft({
                                clearApiKey: !draft.clearApiKey,
                                apiKeyInput: '',
                              })
                            }
                            title={draft.clearApiKey ? '撤销清除密钥' : '保存时清除已存密钥'}
                            className="h-8 shrink-0 px-2 text-[11px]"
                          >
                            <Trash2 aria-hidden className="h-3 w-3" />
                            {draft.clearApiKey ? '撤销' : '清除'}
                          </Button>
                        )}
                      </div>

                      {meta.supportsEndpoint && (
                        <TextInput
                          type="url"
                          value={draft.endpoint}
                          onChange={(e) => updateDraft({ endpoint: e.target.value })}
                          placeholder={meta.endpointPlaceholder}
                          aria-label={`${meta.label} 端点地址`}
                          className="h-8 font-mono text-xs"
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {sources.some((s) => !s.ok && s.lastError) && (
            <div className="flex items-start gap-1.5 text-[11px] text-warn">
              <TriangleAlert aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>部分数据源最近一次拉取异常（悬停上方健康卡片可查看错误详情，已自动 Fail-Open 降级）。</span>
            </div>
          )}

          {error && <ErrorNote>{error}</ErrorNote>}
          {saveMsg && (
            <div className="flex items-center gap-2 rounded-lg border border-up/40 bg-up/10 px-3 py-2 text-xs text-up">
              <CheckCircle2 aria-hidden className="h-4 w-4 shrink-0" />
              <span>{saveMsg}</span>
            </div>
          )}

          <div>
            <Button variant="primary" size="sm" onClick={() => void handleSave()} busy={saving}>
              保存情报中枢设置
            </Button>
          </div>
        </div>
      )}
    </Panel>
  );
}
