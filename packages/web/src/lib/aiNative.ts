/**
 * 「AI 原生（实验）」模式纯展示与表单校验辅助函数。
 *
 * 保持零 React / DOM 强依赖，以便 `node:test` 在无 jsdom 环境下直接覆盖核心边界。
 */
import {
  AI_NATIVE_SAFETY_BOUNDS,
  AiNativePlaybookLabels,
  buildAiNativeDefaultConfig,
  clampAiNativeConfig,
  isAiNative,
  normalizeAiNativePlaybook,
  StrategyConfigSchema,
  type AiNativePlaybookRuleStatus,
  type AiNativePlaybookTag,
  type AiSkippedOutcomeVerdict,
  type TraderMode,
} from '@aq/shared';
import { fmtPriceUsd } from './format';

/** 新建 `ai_native` 纯模拟盘的默认起始本金（USDT，与纯量化基准 1:1 公平赛马）。 */
export const AI_NATIVE_DEFAULT_PAPER_BALANCE = 100;

/** 绑定真实交易所账户运行 `ai_native` 时必须由操作员手动勾选的确认文案。 */
export const AI_NATIVE_LIVE_ACK_TEXT =
  '我已知悉「AI 原生」为实验模式，放开 6 仓/5% 风险/可选无固定止盈，确认以子账号运行实盘';

/** 无固定止盈时的悬停提示文案。 */
export const TRAILING_TP_TITLE = '无固定止盈 · 依靠硬止损与追踪管理';

/** `ai_native` 配置抽屉里锁定的不可绕过物理安全带徽章清单。 */
export const AI_NATIVE_LOCKED_SEATBELTS: ReadonlyArray<{ label: string; title: string }> = [
  { label: '强制硬止损 ON', title: '每笔开仓均在交易所实挂 STOP_MARKET 硬止损，禁止无止损裸奔' },
  {
    label: `强平距 >= ${AI_NATIVE_SAFETY_BOUNDS.minLiqToSlMultiple}×SL`,
    title: '逐仓模式下强平价距入场价至少为止损距离的 2.5 倍，防止插针先爆仓',
  },
  { label: '止盈可选', title: '允许 takeProfit 为空，依靠硬止损与 AI 追踪止损捕获趋势' },
  {
    label: `总风险 <= ${AI_NATIVE_SAFETY_BOUNDS.maxTotalRiskPct}%`,
    title: '全部持仓与挂单合计初始止损风险硬顶 20% 权益',
  },
];

export interface AiNativeEditableBounds {
  maxPositions: number;
  maxLeverage: number;
  maxSingleTradeRiskPct: number;
  minQuoteVolume24hUsd: number;
  maxDailyLossPercent: number;
  maxTotalDrawdownPercent: number;
}

/**
 * 将 `trades.playbook` / `decision.playbook` 安全映射为中文短标；未知或空返回 `null`。
 */
export function formatPlaybookLabel(raw: string | null | undefined): string | null {
  const tag: AiNativePlaybookTag | null = normalizeAiNativePlaybook(raw);
  return tag ? AiNativePlaybookLabels[tag] : null;
}

export interface TakeProfitDisplay {
  kind: 'price' | 'trailing' | 'pending' | 'foreign';
  text: string;
  title?: string;
}

/**
 * 统一格式化持仓/决策的止盈显示：
 * - 有效正数 → 省略末尾零的价格文本（`fmtPriceUsd`）；
 * - 他机/手动持仓缺失 → `—`；
 * - 保护单挂载中 → `挂单中`；
 * - `null` / `undefined` / `<= 0` → `追踪`（无固定止盈，依靠硬止损与追踪管理）。
 */
export function formatTakeProfitDisplay(
  takeProfit: number | null | undefined,
  options?: { isForeign?: boolean; protectionPending?: boolean },
): TakeProfitDisplay {
  if (typeof takeProfit === 'number' && Number.isFinite(takeProfit) && takeProfit > 0) {
    return { kind: 'price', text: fmtPriceUsd(takeProfit) };
  }
  if (options?.isForeign) {
    return { kind: 'foreign', text: '—' };
  }
  if (options?.protectionPending) {
    return { kind: 'pending', text: '挂单中' };
  }
  return {
    kind: 'trailing',
    text: '追踪',
    title: TRAILING_TP_TITLE,
  };
}

/**
 * 新建 `ai_native` 机器人时，是否必须要求操作员显式勾选实盘风险确认框。
 *
 * - 纯模拟盘（`exchangeAccountId === null`）无需确认；
 * - 绑定测试网凭证（`accountTestnet === true`）无需确认；
 * - 绑定真实交易所主网账户（`exchangeAccountId !== null && accountTestnet !== true`）一律要求确认。
 */
export function needsExperimentalLiveAck(input: {
  mode: TraderMode;
  exchangeAccountId: number | null;
  accountTestnet?: boolean;
}): boolean {
  if (!isAiNative(input.mode)) return false;
  if (input.exchangeAccountId === null) return false;
  if (input.accountTestnet === true) return false;
  return true;
}

/**
 * 编辑 `ai_native` 机器人时，是否正在从模拟盘切换为真实资金实盘（需强制 `experimentalLiveAck: true`）。
 */
export function needsPatchExperimentalLiveAck(input: {
  mode: TraderMode;
  wasLive: boolean;
  nextDryRun: boolean;
  nextExchangeAccountId: number | null;
  accountTestnet?: boolean;
}): boolean {
  if (!isAiNative(input.mode)) return false;
  if (input.wasLive) return false;
  if (input.nextDryRun) return false;
  if (input.nextExchangeAccountId === null) return false;
  if (input.accountTestnet === true) return false;
  return true;
}

/**
 * 根据是否需要确认及勾选状态，决定提交按钮是否应放行以及请求体是否附带 `experimentalLiveAck: true`。
 */
export function resolveExperimentalLiveAckGate(
  required: boolean,
  checked: boolean,
): { canSubmit: boolean; payloadField: { experimentalLiveAck: true } | Record<string, never> } {
  if (!required) {
    return { canSubmit: true, payloadField: {} };
  }
  if (!checked) {
    return { canSubmit: false, payloadField: {} };
  }
  return { canSubmit: true, payloadField: { experimentalLiveAck: true } };
}

/**
 * 计算配置抽屉打开时 AI 模型下拉框的初始值。
 *
 * `ai_native` 使用系统默认预设模型时，数据库 `aiModelId` 仅存放外键占位 ID，
 * 必须初始化为空串 `''`（`系统默认预设模型`），避免界面误选某个无关模型。
 */
export function initialAiNativeModelSelection(trader: {
  mode: TraderMode;
  aiModelId: number | null | undefined;
  aiNativeUsePresetModel?: boolean;
  aiManagedUsePresetModel?: boolean;
}): number | '' {
  if (isAiNative(trader.mode) && trader.aiNativeUsePresetModel === true) {
    return '';
  }
  if (trader.mode === 'ai_managed' && trader.aiManagedUsePresetModel !== false) {
    return '';
  }
  if (typeof trader.aiModelId === 'number' && Number.isFinite(trader.aiModelId) && trader.aiModelId > 0) {
    return trader.aiModelId;
  }
  return '';
}

/**
 * 解析 `ai_native` 机器人保存配置时应发送的 `aiModelId` 补丁字段：
 * - preset → preset：省略（不发 `aiModelId`）；
 * - preset → 显式模型（即使 ID 与占位 `currentAiModelId` 相同）：必发 `{ aiModelId: number }`；
 * - explicit → preset（选空 `''`）：显式发 `{ aiModelId: null }`；
 * - explicit → 同一个显式模型：省略；
 * - explicit → 另一个显式模型：发 `{ aiModelId: number }`。
 */
export function resolveAiNativeModelPatch(input: {
  wasPreset: boolean;
  currentAiModelId: number | null | undefined;
  selectedAiModelId: number | '';
}): { aiModelId: number | null } | Record<string, never> {
  if (input.selectedAiModelId === '') {
    return input.wasPreset ? {} : { aiModelId: null };
  }
  const nextId = Number(input.selectedAiModelId);
  if (input.wasPreset) {
    return { aiModelId: nextId };
  }
  return nextId !== input.currentAiModelId ? { aiModelId: nextId } : {};
}

/** 从 `trader.agentConfigJson` 解析 `ai_native` 可调安全带参数，缺省回落并钳制到 `AI_NATIVE_SAFETY_BOUNDS`。 */
export function parseAiNativeEditableBounds(agentConfigJson: string | null | undefined): AiNativeEditableBounds {
  let cfg = buildAiNativeDefaultConfig();
  if (agentConfigJson && agentConfigJson.trim()) {
    try {
      const parsed = StrategyConfigSchema.safeParse(JSON.parse(agentConfigJson));
      if (parsed.success) cfg = clampAiNativeConfig(parsed.data);
    } catch {
      /* ignore malformed JSON — fall back to safe defaults */
    }
  }
  return {
    maxPositions: cfg.riskControl.maxPositions,
    maxLeverage: Math.min(cfg.riskControl.btcEthMaxLeverage, cfg.riskControl.altcoinMaxLeverage),
    maxSingleTradeRiskPct: Math.max(0.5, cfg.riskControl.riskPerTradePercent),
    minQuoteVolume24hUsd: cfg.coinSource.minQuoteVolume24h,
    maxDailyLossPercent: Math.max(1, cfg.circuitBreaker.maxDailyLossPercent),
    maxTotalDrawdownPercent: Math.max(1, cfg.circuitBreaker.maxTotalDrawdownPercent),
  };
}

/** 校验 `ai_native` 可调参数；合法返回 `null`，越界返回中文错误提示。 */
export function validateAiNativeEditableBounds(bounds: AiNativeEditableBounds): string | null {
  const limit = AI_NATIVE_SAFETY_BOUNDS;
  if (!Number.isInteger(bounds.maxPositions) || bounds.maxPositions < 1 || bounds.maxPositions > limit.maxPositions) {
    return `最大持仓数必须为 1 至 ${limit.maxPositions} 的整数。`;
  }
  if (!Number.isInteger(bounds.maxLeverage) || bounds.maxLeverage < 1 || bounds.maxLeverage > limit.maxLeverage) {
    return `最大杠杆倍数必须为 1 至 ${limit.maxLeverage} 的整数。`;
  }
  if (
    !Number.isFinite(bounds.maxSingleTradeRiskPct) ||
    bounds.maxSingleTradeRiskPct < 0.5 ||
    bounds.maxSingleTradeRiskPct > limit.maxSingleTradeRiskPct
  ) {
    return `单笔最大风险必须在 0.5% 至 ${limit.maxSingleTradeRiskPct}% 之间。`;
  }
  if (!Number.isFinite(bounds.minQuoteVolume24hUsd) || bounds.minQuoteVolume24hUsd < limit.minQuoteVolume24hUsd) {
    return `24h 最低成交额不得低于 ${(limit.minQuoteVolume24hUsd / 1_000_000).toFixed(0)}M USDT（${limit.minQuoteVolume24hUsd.toLocaleString('en-US')}）。`;
  }
  if (
    !Number.isFinite(bounds.maxDailyLossPercent) ||
    bounds.maxDailyLossPercent < 1 ||
    bounds.maxDailyLossPercent > limit.defaultDailyLossPct
  ) {
    return `日亏熔断必须开启且在 1% 至 ${limit.defaultDailyLossPct}% 之间。`;
  }
  if (
    !Number.isFinite(bounds.maxTotalDrawdownPercent) ||
    bounds.maxTotalDrawdownPercent < 1 ||
    bounds.maxTotalDrawdownPercent > limit.defaultTotalDrawdownPct
  ) {
    return `总回撤熔断必须开启且在 1% 至 ${limit.defaultTotalDrawdownPct}% 之间。`;
  }
  return null;
}

/** 策略手册规则状态展示元数据。 */
export const PLAYBOOK_RULE_STATUS_META: Record<
  AiNativePlaybookRuleStatus,
  { label: string; tone: 'up' | 'muted' | 'warn' }
> = {
  active: { label: '生效中', tone: 'up' },
  disabled: { label: '已停用', tone: 'muted' },
  retired: { label: '已退休', tone: 'warn' },
};

/** 放弃机会反事实裁决展示元数据。 */
export const SKIPPED_VERDICT_META: Record<
  AiSkippedOutcomeVerdict | 'pending',
  { label: string; tone: 'up' | 'down' | 'muted' | 'accent' }
> = {
  dodged_loss: { label: '躲坑', tone: 'up' },
  missed_winner: { label: '踏空', tone: 'down' },
  neutral: { label: '中性', tone: 'muted' },
  pending: { label: '待回验', tone: 'accent' },
};

/**
 * 兼容 `0..1` 比率与 `0..100` 百分比两种 `winRate` 口径，稳定渲染为 2 位小数百分比。
 */
export function formatPlaybookWinRate(winRate: number, wins: number, trades: number): string {
  if (!Number.isFinite(trades) || trades <= 0) return '0.00%';
  if (!Number.isFinite(winRate)) return `${((wins / trades) * 100).toFixed(2)}%`;
  if (winRate > 1) return `${winRate.toFixed(2)}%`;
  const expectedPct = (wins / trades) * 100;
  const asRatioPct = winRate * 100;
  const pct = Math.abs(asRatioPct - expectedPct) <= Math.abs(winRate - expectedPct) ? asRatioPct : winRate;
  return `${pct.toFixed(2)}%`;
}

/** 触发浏览器下载受鉴权拉取回来的 Blob，并在释放事件循环后清理 ObjectURL。 */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 将多行自定义 RSS 文本规范化为去重后的非空 URL 列表。 */
export function parseCustomRssLines(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/*  AI 原生工具调用轨迹拉取计划（稳定 primitive 依赖键 + 仅在成功后提交缓存）     */
/* -------------------------------------------------------------------------- */

export interface VisibleDecisionRef {
  id: number;
  cycleNumber: number;
}

/** 将可见决策列表编码为稳定的 primitive 字符串键，避免 React effect 因新数组引用误 abort。 */
export function buildVisibleRecordKey(records: ReadonlyArray<VisibleDecisionRef>): string {
  const parts: string[] = [];
  for (const rec of records) {
    if (rec.id > 0) parts.push(`${rec.id}:${rec.cycleNumber}`);
  }
  return parts.join(',');
}

/** 从 `buildVisibleRecordKey` 产出的字符串还原 `{ id, cycleNumber }[]`。 */
export function parseVisibleRecordKey(key: string): VisibleDecisionRef[] {
  if (!key) return [];
  const out: VisibleDecisionRef[] = [];
  for (const token of key.split(',')) {
    const sep = token.indexOf(':');
    if (sep <= 0) continue;
    const id = Number(token.slice(0, sep));
    const cycleNumber = Number(token.slice(sep + 1));
    if (Number.isInteger(id) && id > 0) {
      out.push({ id, cycleNumber: Number.isFinite(cycleNumber) ? cycleNumber : 0 });
    }
  }
  return out;
}

export interface TrajectoryFetchPlan {
  batchKey: string;
  headId: number;
  headCycle: number;
  needHeadBatch: boolean;
  headIds: number[];
  singleIds: number[];
}

/**
 * 基于**已成功提交**的 `committedBatchKey` / `committedRecordIds` 计算本轮需要拉取的轨迹任务。
 *
 * 调用方必须在请求真正 `fulfilled` 且未被 abort 后才提交 key/id，
 * 这样 React StrictMode 双挂载、新周期抢占 abort 或瞬时 5xx 错误都不会造成永久跳过。
 */
export function planAiNativeTrajectoryFetch(input: {
  traderId: number;
  visible: ReadonlyArray<VisibleDecisionRef>;
  committedBatchKey: string | null;
  committedRecordIds: ReadonlySet<number>;
  pageSize: number;
}): TrajectoryFetchPlan | null {
  const first = input.visible[0];
  if (!first || !(first.id > 0)) return null;

  const batchKey = `${input.traderId}:${first.id}`;
  const needHeadBatch = input.committedBatchKey !== batchKey;
  const headIds = needHeadBatch ? input.visible.slice(0, input.pageSize).map((item) => item.id) : [];
  const candidates = needHeadBatch ? input.visible.slice(input.pageSize) : input.visible;
  const singleIds = candidates
    .map((item) => item.id)
    .filter((id) => !input.committedRecordIds.has(id))
    .slice(0, input.pageSize);

  if (!needHeadBatch && singleIds.length === 0) return null;

  return {
    batchKey,
    headId: first.id,
    headCycle: first.cycleNumber,
    needHeadBatch,
    headIds,
    singleIds,
  };
}

/** 判断一批已返回轨迹里是否已包含最新周期（优先 `decisionRecordId`，兜底 `cycleNumber`）。 */
export function hasTrajectoryMatch(
  items: ReadonlyArray<{ decisionRecordId?: number | null; cycleNumber?: number | null }>,
  headId: number,
  headCycle: number,
): boolean {
  for (const item of items) {
    if (typeof item.decisionRecordId === 'number' && item.decisionRecordId === headId) {
      return true;
    }
    if (headCycle > 0 && typeof item.cycleNumber === 'number' && item.cycleNumber === headCycle) {
      return true;
    }
  }
  return false;
}

/** 新周期 WS 推送略早于 `ai_trajectories` 落库时，对每个 `batchKey` 最多安排 1 次短延迟补拉。 */
export const AI_NATIVE_HEAD_RETRY_DELAY_MS = 1_500;

export function shouldScheduleTrajectoryHeadRetry(input: {
  matchedHead: boolean;
  alreadyRetried: boolean;
}): boolean {
  return !input.matchedHead && !input.alreadyRetried;
}
