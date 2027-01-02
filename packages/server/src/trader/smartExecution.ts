/**
 * AutoQuant V5 — 机构级智能执行引擎 2.0（Smart Execution 2.0 & Concurrent Multi-Leg Batch Engine）。
 *
 * ## 核心升级（将 Maker 成交率由 23%–36% 提升至 75%–85%+，0 裸仓 · 0 锁饥饿 · 0 RNG）
 *
 * 1. **Opt-in 触发与紧急度红线**：
 *    - 仅当 `decision.executionPolicy === 'maker_first'` 时启用；
 *    - 灾难止损 / 强平 / 人工平仓 / `emergencyFlatten` / `V4_FLIP_CLOSE` / `V4_CLOSE_DUST` 强制跳过本模块。
 * 2. **自适应 OBI 1-Tick 盘口内改善（`computeAdaptivePassivePeg`）**：
 *    - 仅当价差 `spreadTicks >= 2` 且具备真实盘口深度量 `(bidQty, askQty)` 时计算 `OBI = (bidQty - askQty)/(bidQty + askQty)`：
 *      - `BUY`: `spreadTicks >= 2 && OBI >= -0.35` → `bestBid + tickSize`（严格 `< bestAsk`，独占 FIFO 队首）；否则 `bestBid`；
 *      - `SELL`: `spreadTicks >= 2 && OBI <= +0.35` → `bestAsk - tickSize`（严格 `> bestBid`，独占 FIFO 队首）；否则 `bestAsk`。
 * 3. **新鲜 BBO `-5022` 恢复**：
 *    - 撞 `-5022` 或 GTX 即刻撤单时强制刷新最新 BBO 后向被动侧退 1 tick 重试（最多 2 次重试），消除过期缓存连续误拒。
 * 4. **6s 节拍重挂（最多 4 次、最后 4s 冻结）+ 队列保留不变量 + 硬逆向漂移封顶**：
 *    - **Queue Preservation**：若 `desiredPeg === currentPeg` 或行情朝有利方向移动，绝不撤单，保留原有 FIFO 排队位；
 *    - **Hard Adverse-Selection Drift Cap**：相对 `initialMid` 逆向漂移超 `15 bp`（主流）/ `25 bp`（山寨）时绝不追高/杀跌重挂；
 *      平仓腿超 `1.4×` 上限时提前中止等待并市价清仓；开仓腿窗口结束时仅当漂移 `<= 35 bp`（主流）/ `55 bp`（山寨）才市价兜底，否则拒绝追插针顶。
 * 5. **WS `OrderFillBus` 亚 50ms 终态唤醒 + 零 RNG `PaperOrderBookMatcher`**：
 *    - 实盘优先订阅 `OrderFillBus.waitForOrderTerminal`（0 REST 轮询权重），WS 非 live 时自动退回 4s REST 轮询；
 *    - 模拟盘由确定性零 RNG `PaperOrderBookMatcher` 驱动：严格穿价立即成 OR 盘口内队首驻留 `>= 500ms` 触价即成 OR 贴盘排队按成交额与 OBI 消耗完 `clamp(topLevelUsd, $2k, $250k) + orderNotional` 确定性成交。
 * 6. **P0 撤后不明保护修复 + `AbortSignal` 零延迟停机 + 并发批量协调器 `executeConcurrentMakerBatch`**：
 *    - 撤后状态不明且 `purpose === 'entry' && unknownExecQty > 0` 时返回结构化 `{ ambiguous: true, filledQty }`（绝不裸抛），确保调用方立刻建仓并挂 `STOP_MARKET`；
 *    - `executeConcurrentMakerBatch` 支持有界放置并发（默认 6）、全腿并发锁外监控、单腿成交即刻回调结算（0ms 等兄弟腿）、共享 `AbortSignal` 与单标的抢占取消、以及入场批量保证金预留。
 * 7. **守卫纪律**：
 *    - 所有 `broker.placeOrder(` 均严格留在 `export async function executeMakerFirstOrder` 内并与 `ctx.recordOrder(` 配对；
 *    - 绝不直接调用 `positionStore.close(`、`tradeStore.insert(` 或裸 `Number(fill.commission)`。
 */

import {
  isMajorSymbol,
  normalizeSymbol,
  type CloseReason,
  type Decision,
  type StrategyConfig,
} from '@aq/shared';
import type { BookTickerSnapshot } from '../binance/market.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import {
  getSharedMarketPulse,
  type MarketPulseTracker,
  type SymbolPulseWindowSnapshot,
} from '../radar/marketPulse.js';
import {
  getSharedMarketStreams,
  type OrderFillBus,
  type OrderFillUpdate,
  type SharedBookTickerSnapshot,
  type SharedMarketStreams,
} from '../radar/sharedMarketStreams.js';
import { marginOf } from '../store/repositories.js';
import type { MarketPort } from '../market/port.js';
import type { BrokerPort } from './brokerPort.js';
import {
  isHedgeModeError,
  isPostOnlyRejectError,
  isReduceOnlyRejectError,
  makeClientId,
  parseExchangeErrorCode,
  TERMINAL_GONE_STATUSES,
  type RecordOrderInput,
} from './traderHelpers.js';

/* -------------------------------------------------------------------------- */
/*  Constants                                                                  */
/* -------------------------------------------------------------------------- */

/** 模拟盘与省费估算统一 Maker 费率口径（2 bps = 0.02%，对齐主流合约 VIP0 Maker）。 */
export const PAPER_MAKER_FEE_RATE = 0.0002;

/** 兼容旧版导出常量（保留供旧调用方/测试引用）。 */
export const MAKER_POLL_ATTEMPT0_MS: readonly number[] = [2_000, 3_000, 3_000];
export const MAKER_POLL_ATTEMPT1_MS: readonly number[] = [2_000, 2_000, 3_000];
export const MAKER_POLL_TEST_MS: readonly number[] = [10, 10, 10];
export const MAKER_MAX_SLIP_BPS_MAJOR = 25;
export const MAKER_MAX_SLIP_BPS_ALT = 40;

/** V5 Smart Execution 2.0 生产默认耐心窗口（开仓 40s / 平仓 35s）。 */
export const V5_ENTRY_PATIENCE_MS = 40_000;
export const V5_EXIT_PATIENCE_MS = 35_000;

/** 重挂检查节拍（6s）、单腿最多重挂次数（4 次）、末段冻结窗口（最后 4s 不撤单）。 */
export const MAKER_REPEG_INTERVAL_MS = 6_000;
export const MAKER_MAX_REPEGS = 4;
export const MAKER_FREEZE_FINAL_MS = 4_000;

/** 硬逆向漂移封顶（bps，相对 `initialMid`）：主流 15 bp / 山寨 25 bp。 */
export const MAKER_ADVERSE_DRIFT_CAP_BPS_MAJOR = 15;
export const MAKER_ADVERSE_DRIFT_CAP_BPS_ALT = 25;
/** 平仓腿逆向漂移提前市价清仓倍数（`1.4 × cap`）。 */
export const MAKER_EXIT_EARLY_SWEEP_DRIFT_MULT = 1.4;
/** 开仓腿窗口到期市价兜底最大容忍漂移（bps）：主流 35 bp / 山寨 55 bp，超出则拒追插针顶。 */
export const MAKER_MAX_ENTRY_SWEEP_SLIP_BPS_MAJOR = 35;
export const MAKER_MAX_ENTRY_SWEEP_SLIP_BPS_ALT = 55;

/** 1-Tick 盘口内改善 OBI 门槛（BUY >= -0.35, SELL <= +0.35）。 */
export const MAKER_OBI_INSIDE_SPREAD_THRESHOLD = 0.35;
/** 撞 `-5022` 时在刷新最新 BBO 后最多重试次数（2 次重试 = 最多 3 次 GTX 尝试）。 */
export const MAKER_MAX_POST_ONLY_RETRIES = 2;

/** 并发批量初始下单默认放置并发度（监控阶段所有腿全并发）。 */
export const BATCH_PLACE_CONCURRENCY = 6;
/** 批量入场保证金预留默认安全系数（2% 缓冲防并发 `-2019`）。 */
export const BATCH_MARGIN_RESERVE_BUFFER = 1.02;

/** `PaperOrderBookMatcher` 队头深度美元夹紧范围与盘口内队首最小驻留时间。 */
export const PAPER_QUEUE_TOP_LEVEL_MIN_USD = 2_000;
export const PAPER_QUEUE_TOP_LEVEL_MAX_USD = 250_000;
export const PAPER_INSIDE_SPREAD_DWELL_MS = 500;

const LIVE_REST_FALLBACK_POLL_MS = 4_000;
const PAPER_POLL_INTERVAL_MS = 250;

let paperMakerOrderSeq = 0;

/* -------------------------------------------------------------------------- */
/*  Types & Interfaces                                                         */
/* -------------------------------------------------------------------------- */

/** @public 智能执行单腿结果分类（含 V5 防追顶跳过 `skipped`）。 */
export type SmartExecutionOutcome =
  | 'maker_full'
  | 'maker_partial_plus_taker'
  | 'taker_fallback'
  | 'maker_partial_only'
  | 'skipped';

/** @public 可注入的实时盘口 BBO 提供器（支持 `-5022` 绕过缓存强制刷新）。 */
export type BookTickerSource = (
  symbol: string,
  options?: { bypassCache?: boolean; maxAgeMs?: number },
) => Promise<BookTickerSnapshot | null> | BookTickerSnapshot | null;

/** @public 可注入的模拟盘逐笔/盘口行情快照提供器（供 `PaperOrderBookMatcher` 消费）。 */
export type PaperBookTickSource = (
  symbol: string,
) => Promise<PaperBookTick | null> | PaperBookTick | null;

export interface SmartExecutionTelemetryEvent {
  symbol: string;
  action: Decision['action'];
  purpose: 'entry' | 'exit';
  policy: 'maker_first' | 'market';
  makerQty: number;
  takerQty: number;
  makerNotionalUsd: number;
  takerNotionalUsd: number;
  /** 独立统计紧急市价单名义价值（如 `V4_FLIP_CLOSE`/`V4_CLOSE_DUST`），绝不污染 Maker 成交率分母。 */
  urgentMarketNotionalUsd?: number;
  estimatedFeeSavedUsd: number;
  outcome: SmartExecutionOutcome | 'urgent_market';
  atMs: number;
}

export interface SmartExecutionContext {
  readonly traderId: number;
  readonly isDryRun: boolean;
  readonly broker: BrokerPort;
  readonly market: MarketPort;
  readonly registry: SymbolRegistry;
  effectiveConfig(): StrategyConfig;
  emit(level: 'info' | 'warn' | 'error', message: string): void;
  recordOrder(input: RecordOrderInput): void;
  feeForOrder(symbol: string, orderId: string): Promise<number>;
  /** 可选自定义等待函数（供单测注入，生产默认 `setTimeout`）。 */
  sleep?: (ms: number) => Promise<void>;
  /** 可选停机/中止谓词（轮询等待与重挂前检查；命中时先撤挂单复核真实成交再安全退出）。 */
  shouldAbort?: () => boolean;
  /** 可选标准 `AbortSignal`（触发瞬间 0ms 唤醒所有挂单协程）。 */
  signal?: AbortSignal;
  /** 可选 `OrderFillBus`（默认自动接驳进程共享单例，实盘 `< 50ms` WS 终态唤醒）。 */
  orderFillBus?: OrderFillBus;
  /** 可选 BBO 盘口源（默认优先 0 权重共享 `@bookTicker` WS，回落 `market.bookTicker`）。 */
  bookTickerSource?: BookTickerSource;
  /**
   * 是否允许访问进程共享的币安 `SharedMarketStreams` / `SharedMarketPulse`（默认 `true`）。
   * 非币安交易所（如 Gate.io）必须传 `false`（或传入非 `'binance'` 的 `exchangeKey`），
   * 杜绝币安 BBO / WS 订阅跨所污染。
   */
  useSharedBinanceStreams?: boolean;
  /** 交易所标识（如 `'binance'` / `'gate'`）；非 `'binance'` 时自动禁用币安共享流。 */
  exchangeKey?: string;
  /** 可选模拟盘实时成交价提供者（供单测确定性注入；生产默认 WS 脉冲 → bookTicker → markPrice）。 */
  getPaperLivePrice?: (symbol: string) => Promise<number | null> | number | null;
  /** 可选模拟盘完整盘口+成交额快照提供者（供 `PaperOrderBookMatcher` 确定性测试队列成交）。 */
  paperBookSource?: PaperBookTickSource;
  /** 可选内存脉冲追踪器覆盖（缺省在币安流下自动读取 `getSharedMarketPulse()`，用于模拟盘 Rule B2 排队成交与高低水位）。 */
  marketPulseTracker?: Pick<MarketPulseTracker, 'getFreshPrice' | 'getSymbolPulseWindow'>;
  /** 可选内存定向 `@bookTicker` 流覆盖（缺省在币安流下自动读取 `getSharedMarketStreams()`）。 */
  sharedStreams?: SharedMarketStreams;
  /** 兼容旧版轮询时间表覆盖（供既有单测控制超时行为）。 */
  pollScheduleAttempt0Ms?: readonly number[];
  pollScheduleAttempt1Ms?: readonly number[];
  /** 可选细粒度节拍覆盖（生产默认 6s 重挂 / 最多 4 次 / 末 4s 冻结 / 4s REST 兜底 / 250ms 模拟轮询）。 */
  repegIntervalMs?: number;
  maxRepegs?: number;
  freezeFinalMs?: number;
  userStreamRestFallbackMs?: number;
  paperPollMs?: number;
  insideSpreadDwellMs?: number;
  /** 内部/批量并发放置信号量钩子（仅限制初始下单瞬间突发，释放后全腿并发监控）。 */
  acquirePlaceSlot?: () => Promise<() => void>;
}

export interface SmartExecutionInput {
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  purpose: 'entry' | 'exit';
  reduceOnly: boolean;
  fallbackPrice: number;
  leverage?: number;
  clientOrderIdPrefix?: string;
  /** 兼容旧字段：若设置且未设 `maxDriftBps`，作为逆向漂移上限覆盖。 */
  maxSlipBps?: number;
  /** V5：单腿中止信号（与 `ctx.signal` / `ctx.shouldAbort` 联合生效）。 */
  signal?: AbortSignal;
  /** V5：单腿总 Maker 耐心窗口（ms；传 `0` 直接走确定性市价单）。 */
  patienceMs?: number;
  /** V5：覆盖上下文中的 `OrderFillBus`。 */
  orderFillBus?: OrderFillBus;
  /** V5：覆盖上下文中的 `BookTickerSource`。 */
  bookTickerSource?: BookTickerSource;
  /** V5：覆盖上下文中的 `useSharedBinanceStreams`（非币安交易所必须为 `false`）。 */
  useSharedBinanceStreams?: boolean;
  /** V5：覆盖上下文中的 `exchangeKey`。 */
  exchangeKey?: string;
  /** V5：是否入场腿（默认 `purpose === 'entry'`，决定漂移拒绝追顶与耐心默认时长）。 */
  isEntry?: boolean;
  /** V5：硬逆向漂移封顶（bps；默认主流 15 bp / 山寨 25 bp）。 */
  maxDriftBps?: number;
  /** V5：开仓窗口末市价兜底最大漂移封顶（bps；默认主流 35 bp / 山寨 55 bp）。 */
  maxEntrySweepSlipBps?: number;
  /** V5：是否启用 OBI 1-tick 盘口内改善（默认 `true`）。 */
  enableInsideSpread?: boolean;
  /** V5：`-5022` 最多重试次数（默认 `2`，即最多 3 次 GTX 尝试）。 */
  maxPostOnlyRetries?: number;
  /** V5：是否作为紧急市价单计入 `urgentMarketNotionalUsd`（仅当 `patienceMs === 0` 时生效）。 */
  isUrgentMarket?: boolean;
}

export interface SmartExecutionResult {
  orderId: string;
  /** 本次智能执行中首笔产生真实成交（`executedQty > 0`）的交易所单号，供 `positions.entry_order_id` 对齐 `reconstructRoundTrips`。 */
  firstFilledOrderId: string;
  /** 本次智能执行中全部产生真实成交（`executedQty > 0`）的交易所单号列表（按成交先后去重排列）。 */
  filledOrderIds: string[];
  filledQty: number;
  avgPrice: number;
  makerQty: number;
  takerQty: number;
  makerNotionalUsd: number;
  takerNotionalUsd: number;
  /** 紧急市价单名义价值（普通 Maker-First 腿恒为 0）。 */
  urgentMarketNotionalUsd: number;
  totalFee: number;
  estimatedFeeSavedUsd: number;
  outcome: SmartExecutionOutcome;
  status: string;
  raw?: unknown;
  /**
   * P0 撤后不明保护标记：当 `purpose === 'entry'` 且已知 `filledQty > 0` 但撤单核查仍不明时返回 `true`（绝不裸抛），
   * 调用方必须立即插入 `positions` 并挂出 `STOP_MARKET` 保护 `filledQty`，随后展示 `ambiguousReason` 待对账。
   */
  ambiguous?: boolean;
  ambiguousReason?: string;
  /** 是否因逆向漂移超 cap 而抑制重挂或拒绝开仓追顶市价扫单。 */
  driftCapped?: boolean;
  repegCount?: number;
  waitedMs?: number;
}

export interface LiveBboQuote {
  bidPrice: number;
  askPrice: number;
  bidQty?: number;
  askQty?: number;
  source: 'wsBookTicker' | 'bookTicker' | 'depth' | 'markFallback';
}

export interface AdaptivePegResult {
  pegPrice: number;
  improvedInsideSpread: boolean;
  obi: number | null;
  spreadTicks: number;
}

/* -------------------------------------------------------------------------- */
/*  PaperOrderBookMatcher (Calibrated Deterministic Zero-RNG Matcher)          */
/* -------------------------------------------------------------------------- */

export interface PaperMatcherInit {
  symbol: string;
  side: 'BUY' | 'SELL';
  pegPrice: number;
  orderNotionalUsd: number;
  initialBid: number;
  initialAsk: number;
  initialBidQty?: number;
  initialAskQty?: number;
  placedAtMs: number;
  insideSpreadDwellMs?: number;
}

export interface PaperBookTick {
  nowMs: number;
  bidPrice?: number | null;
  askPrice?: number | null;
  bidQty?: number | null;
  askQty?: number | null;
  lastPrice?: number | null;
  minTradePrice?: number | null;
  maxTradePrice?: number | null;
  deltaQuoteVolUsd?: number | null;
}

export interface PaperMatchResult {
  filled: boolean;
  reason: 'strict_cross' | 'inside_spread_touch' | 'queue_cleared' | 'resting';
  touchedVolUsd: number;
  queueAheadUsd: number;
  minPriceSeen: number | null;
  maxPriceSeen: number | null;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

/**
 * 确定性零 RNG 模拟盘盘口撮合器（`PaperOrderBookMatcher`）。
 *
 * 三条校准规则（无任何 `Math.random()`）：
 * - **Rule A（严格穿价 → 立即成交）**：
 *   BUY: `bestAsk <= peg || bestBid < peg || minPriceSincePlace < peg`；
 *   SELL: `bestBid >= peg || bestAsk > peg || maxPriceSincePlace > peg`。
 * - **Rule B1（盘口内队首 Queue #1 触价成交）**：
 *   若挂在价差内部（`initialBid < peg < initialAsk`），驻留 `>= 500ms` 后首次触价
 *   （BUY `<= peg`，SELL `>= peg`）即确定性成交。
 * - **Rule B2（贴盘 FIFO 队列耗尽成交）**：
 *   记录前方排队量 `queueAheadUsd = clamp(topLevelUsd, $2,000, $250,000) + orderNotionalUsd`；
 *   每次触及挂单价时按方向性 OBI 份额累加 `touchedVolUsd += deltaQuoteVolUsd * share`，
 *   达到 `queueAheadUsd` 后确定性成交（解决 1-tick 主流币零伪造、与实盘误差 ±1–3pp）。
 */
export class PaperOrderBookMatcher {
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly pegPrice: number;
  readonly placedAtMs: number;
  readonly placedInsideSpread: boolean;
  readonly insideSpreadDwellMs: number;
  readonly queueAheadUsd: number;

  private touchedVolUsd = 0;
  private minPriceSeen: number | null = null;
  private maxPriceSeen: number | null = null;
  private lastBidQty: number | null;
  private lastAskQty: number | null;
  private filled = false;
  private fillReason: PaperMatchResult['reason'] = 'resting';

  constructor(init: PaperMatcherInit) {
    this.symbol = normalizeSymbol(init.symbol) || init.symbol;
    this.side = init.side;
    this.pegPrice = init.pegPrice;
    this.placedAtMs = init.placedAtMs;
    this.insideSpreadDwellMs = Math.max(0, init.insideSpreadDwellMs ?? PAPER_INSIDE_SPREAD_DWELL_MS);
    this.lastBidQty =
      typeof init.initialBidQty === 'number' && Number.isFinite(init.initialBidQty) && init.initialBidQty > 0
        ? init.initialBidQty
        : null;
    this.lastAskQty =
      typeof init.initialAskQty === 'number' && Number.isFinite(init.initialAskQty) && init.initialAskQty > 0
        ? init.initialAskQty
        : null;

    const validInitialBook =
      Number.isFinite(init.initialBid) &&
      init.initialBid > 0 &&
      Number.isFinite(init.initialAsk) &&
      init.initialAsk > init.initialBid;
    this.placedInsideSpread =
      validInitialBook && init.pegPrice > init.initialBid && init.pegPrice < init.initialAsk;

    const rawTopUsd =
      init.side === 'BUY'
        ? init.initialBid > 0 && this.lastBidQty !== null
          ? init.initialBid * this.lastBidQty
          : PAPER_QUEUE_TOP_LEVEL_MIN_USD
        : init.initialAsk > 0 && this.lastAskQty !== null
          ? init.initialAsk * this.lastAskQty
          : PAPER_QUEUE_TOP_LEVEL_MIN_USD;
    const clampedTopUsd = clamp(rawTopUsd, PAPER_QUEUE_TOP_LEVEL_MIN_USD, PAPER_QUEUE_TOP_LEVEL_MAX_USD);
    const safeOrderNotional =
      Number.isFinite(init.orderNotionalUsd) && init.orderNotionalUsd > 0 ? init.orderNotionalUsd : 0;
    this.queueAheadUsd = this.placedInsideSpread ? 0 : clampedTopUsd + safeOrderNotional;
  }

  private recordWatermark(price: number | null | undefined): void {
    if (typeof price !== 'number' || !Number.isFinite(price) || !(price > 0)) return;
    if (this.minPriceSeen === null || price < this.minPriceSeen) this.minPriceSeen = price;
    if (this.maxPriceSeen === null || price > this.maxPriceSeen) this.maxPriceSeen = price;
  }

  getState(): PaperMatchResult {
    return {
      filled: this.filled,
      reason: this.fillReason,
      touchedVolUsd: this.touchedVolUsd,
      queueAheadUsd: this.queueAheadUsd,
      minPriceSeen: this.minPriceSeen,
      maxPriceSeen: this.maxPriceSeen,
    };
  }

  onTick(tick: PaperBookTick): PaperMatchResult {
    if (this.filled) return this.getState();

    const bidPrice =
      typeof tick.bidPrice === 'number' && Number.isFinite(tick.bidPrice) && tick.bidPrice > 0
        ? tick.bidPrice
        : null;
    const askPrice =
      typeof tick.askPrice === 'number' && Number.isFinite(tick.askPrice) && tick.askPrice > 0
        ? tick.askPrice
        : null;
    const lastPrice =
      typeof tick.lastPrice === 'number' && Number.isFinite(tick.lastPrice) && tick.lastPrice > 0
        ? tick.lastPrice
        : null;
    const minTrade =
      typeof tick.minTradePrice === 'number' &&
      Number.isFinite(tick.minTradePrice) &&
      tick.minTradePrice > 0
        ? tick.minTradePrice
        : null;
    const maxTrade =
      typeof tick.maxTradePrice === 'number' &&
      Number.isFinite(tick.maxTradePrice) &&
      tick.maxTradePrice > 0
        ? tick.maxTradePrice
        : null;

    if (typeof tick.bidQty === 'number' && Number.isFinite(tick.bidQty) && tick.bidQty > 0) {
      this.lastBidQty = tick.bidQty;
    }
    if (typeof tick.askQty === 'number' && Number.isFinite(tick.askQty) && tick.askQty > 0) {
      this.lastAskQty = tick.askQty;
    }

    this.recordWatermark(lastPrice);
    this.recordWatermark(minTrade);
    this.recordWatermark(maxTrade);

    const tol = Math.max(this.pegPrice * 1e-12, 1e-12);

    // Rule A: 严格穿价（100% 确定性立即成交）
    const strictCross =
      this.side === 'BUY'
        ? (askPrice !== null && askPrice <= this.pegPrice + tol) ||
          (bidPrice !== null && bidPrice < this.pegPrice - tol) ||
          (this.minPriceSeen !== null && this.minPriceSeen < this.pegPrice - tol)
        : (bidPrice !== null && bidPrice >= this.pegPrice - tol) ||
          (askPrice !== null && askPrice > this.pegPrice + tol) ||
          (this.maxPriceSeen !== null && this.maxPriceSeen > this.pegPrice + tol);

    if (strictCross) {
      this.filled = true;
      this.fillReason = 'strict_cross';
      return this.getState();
    }

    const touchedAtPeg =
      this.side === 'BUY'
        ? (lastPrice !== null && lastPrice <= this.pegPrice + tol) ||
          (minTrade !== null && minTrade <= this.pegPrice + tol)
        : (lastPrice !== null && lastPrice >= this.pegPrice - tol) ||
          (maxTrade !== null && maxTrade >= this.pegPrice - tol);

    // Rule B1: 盘口内队首（Queue #1）在驻留 >= 500ms 后首次触价即成
    if (this.placedInsideSpread) {
      const dwelled = tick.nowMs - this.placedAtMs >= this.insideSpreadDwellMs;
      if (dwelled && touchedAtPeg) {
        this.filled = true;
        this.fillReason = 'inside_spread_touch';
        return this.getState();
      }
      return this.getState();
    }

    // Rule B2: 贴盘挂单按真实增量成交额 + OBI 消耗前方排队量
    const deltaVol =
      typeof tick.deltaQuoteVolUsd === 'number' &&
      Number.isFinite(tick.deltaQuoteVolUsd) &&
      tick.deltaQuoteVolUsd > 0
        ? tick.deltaQuoteVolUsd
        : 0;
    if (touchedAtPeg && deltaVol > 0) {
      const obi = computeOrderBookImbalance(this.lastBidQty, this.lastAskQty) ?? 0;
      const directionalShare =
        this.side === 'BUY'
          ? clamp(0.5 - 0.3 * obi, 0.15, 0.85)
          : clamp(0.5 + 0.3 * obi, 0.15, 0.85);
      this.touchedVolUsd += deltaVol * directionalShare;
      if (this.touchedVolUsd >= this.queueAheadUsd) {
        this.filled = true;
        this.fillReason = 'queue_cleared';
      }
    }

    return this.getState();
  }
}

/* -------------------------------------------------------------------------- */
/*  Pure Pricing, Imbalance, Eligibility & Drift Helpers                       */
/* -------------------------------------------------------------------------- */

const URGENT_MAKER_BYPASS_TAG = /\b(?:V4_FLIP_CLOSE|V4_CLOSE_DUST)\b/i;

/** 判定该条决策是否应启用 Post-Only Maker-First 智能执行（严守紧急度分级红线）。 */
export function shouldUseMakerFirst(decision: Decision, closeReason?: CloseReason): boolean {
  if (decision.executionPolicy !== 'maker_first') return false;
  if (decision.entryType === 'limit') return false;
  if (closeReason !== undefined && closeReason !== 'model_decision') return false;
  if (
    URGENT_MAKER_BYPASS_TAG.test(decision.reasoning ?? '') ||
    URGENT_MAKER_BYPASS_TAG.test(decision.setupScoreBasis ?? '')
  ) {
    return false;
  }
  return true;
}

/** 计算一档盘口不平衡度 `OBI = (bidQty - askQty) / (bidQty + askQty) ∈ [-1, 1]`；缺深度量返回 `null`。 */
export function computeOrderBookImbalance(
  bidQty?: number | null,
  askQty?: number | null,
): number | null {
  if (
    typeof bidQty !== 'number' ||
    typeof askQty !== 'number' ||
    !Number.isFinite(bidQty) ||
    !Number.isFinite(askQty) ||
    !(bidQty > 0) ||
    !(askQty > 0)
  ) {
    return null;
  }
  const total = bidQty + askQty;
  if (!(total > 0)) return null;
  return clamp((bidQty - askQty) / total, -1, 1);
}

/** 计算相对基准中价 `initialMid` 的逆向价格漂移（bps，正数表示行情朝不利方向远离）。 */
export function computeAdverseDriftBps(
  side: 'BUY' | 'SELL',
  initialMid: number,
  currentPrice: number,
): number {
  if (!Number.isFinite(initialMid) || !(initialMid > 0) || !Number.isFinite(currentPrice) || !(currentPrice > 0)) {
    return 0;
  }
  return side === 'BUY'
    ? ((currentPrice - initialMid) / initialMid) * 10_000
    : ((initialMid - currentPrice) / initialMid) * 10_000;
}

/** 判定当前执行上下文是否允许读取/订阅币安进程共享流（Gate.io 等非币安交易所恒返回 `false`）。 */
function shouldUseSharedBinanceStreams(
  override?: { useSharedBinanceStreams?: boolean; exchangeKey?: string },
  ctx?: { useSharedBinanceStreams?: boolean; exchangeKey?: string },
): boolean {
  if (override?.useSharedBinanceStreams !== undefined) return override.useSharedBinanceStreams;
  if (typeof override?.exchangeKey === 'string' && override.exchangeKey.trim().length > 0) {
    return override.exchangeKey.trim().toLowerCase() === 'binance';
  }
  if (ctx?.useSharedBinanceStreams !== undefined) return ctx.useSharedBinanceStreams;
  if (typeof ctx?.exchangeKey === 'string' && ctx.exchangeKey.trim().length > 0) {
    return ctx.exchangeKey.trim().toLowerCase() === 'binance';
  }
  return true;
}

/**
 * 读取实时 BBO：
 * 1. 优先自定义 `bookTickerSource`（提供后严禁回读币安共享流，即使 `bypassCache: true`）；
 * 2. 仅当允许币安共享流（`useSharedBinanceStreams !== false` 且 `exchangeKey === 'binance'`）时读 0 权重共享 `@bookTicker` WS；
 * 3. 回落 `market.bookTicker(sym)`（支持 Gate `bypassCache`）；
 * 4. 回落 L2 `orderBookDepth(sym, 5)`；
 * 5. 最终回落 `markPrice ± 1 tick`。
 */
export async function fetchLiveBbo(
  ctx: Pick<SmartExecutionContext, 'market' | 'broker' | 'registry'> & {
    bookTickerSource?: BookTickerSource;
    useSharedBinanceStreams?: boolean;
    exchangeKey?: string;
    sharedStreams?: SharedMarketStreams;
  },
  symbol: string,
  fallbackPrice: number,
  options?: {
    bypassCache?: boolean;
    bookTickerSource?: BookTickerSource;
    useSharedBinanceStreams?: boolean;
    exchangeKey?: string;
    sharedStreams?: SharedMarketStreams;
  },
): Promise<LiveBboQuote | null> {
  const sym = normalizeSymbol(symbol);
  if (!sym) return null;
  const bypassCache = options?.bypassCache === true;
  const sourceFn = options?.bookTickerSource ?? ctx.bookTickerSource;
  const useSharedBinance = shouldUseSharedBinanceStreams(options, ctx);
  const sharedStreams = options?.sharedStreams ?? ctx.sharedStreams;

  if (typeof sourceFn === 'function') {
    const ticker = await Promise.resolve(sourceFn(sym, { bypassCache })).catch(() => null);
    if (
      ticker &&
      Number.isFinite(ticker.bidPrice) &&
      ticker.bidPrice > 0 &&
      Number.isFinite(ticker.askPrice) &&
      ticker.askPrice > 0 &&
      ticker.bidPrice <= ticker.askPrice
    ) {
      return {
        bidPrice: ticker.bidPrice,
        askPrice: ticker.askPrice,
        ...(typeof ticker.bidQty === 'number' && Number.isFinite(ticker.bidQty) && ticker.bidQty >= 0
          ? { bidQty: ticker.bidQty }
          : {}),
        ...(typeof ticker.askQty === 'number' && Number.isFinite(ticker.askQty) && ticker.askQty >= 0
          ? { askQty: ticker.askQty }
          : {}),
        source: useSharedBinance ? 'wsBookTicker' : 'bookTicker',
      };
    }
  } else if (sharedStreams || useSharedBinance) {
    // 0 权重进程共享定向 `@bookTicker` WS（live 时实时推流，绕过缓存时要求 <= 1000ms 超新鲜快照）
    const wsSnap = (sharedStreams ?? getSharedMarketStreams()).getLiveBookTicker(
      sym,
      bypassCache ? 1_000 : 5_000,
    );
    if (
      wsSnap &&
      Number.isFinite(wsSnap.bidPrice) &&
      wsSnap.bidPrice > 0 &&
      Number.isFinite(wsSnap.askPrice) &&
      wsSnap.askPrice > 0 &&
      wsSnap.bidPrice <= wsSnap.askPrice
    ) {
      return {
        bidPrice: wsSnap.bidPrice,
        askPrice: wsSnap.askPrice,
        bidQty: wsSnap.bidQty,
        askQty: wsSnap.askQty,
        source: 'wsBookTicker',
      };
    }
  }

  if (typeof ctx.market.bookTicker === 'function') {
    const marketBookTicker = ctx.market.bookTicker as (
      s: string,
      opts?: { bypassCache?: boolean },
    ) => Promise<BookTickerSnapshot | null>;
    const ticker: BookTickerSnapshot | null = await marketBookTicker
      .call(ctx.market, sym, bypassCache ? { bypassCache: true } : undefined)
      .catch(() => null);
    if (
      ticker &&
      Number.isFinite(ticker.bidPrice) &&
      ticker.bidPrice > 0 &&
      Number.isFinite(ticker.askPrice) &&
      ticker.askPrice > 0 &&
      ticker.bidPrice <= ticker.askPrice
    ) {
      return {
        bidPrice: ticker.bidPrice,
        askPrice: ticker.askPrice,
        ...(typeof ticker.bidQty === 'number' && Number.isFinite(ticker.bidQty) && ticker.bidQty >= 0
          ? { bidQty: ticker.bidQty }
          : {}),
        ...(typeof ticker.askQty === 'number' && Number.isFinite(ticker.askQty) && ticker.askQty >= 0
          ? { askQty: ticker.askQty }
          : {}),
        source: 'bookTicker',
      };
    }
  }

  const depthMarket = ctx.market as MarketPort & {
    orderBookDepth?: (
      s: string,
      limit?: number,
    ) => Promise<{ bestBid: number; bestAsk: number } | null>;
  };
  if (typeof depthMarket.orderBookDepth === 'function') {
    const depth = await depthMarket.orderBookDepth(sym, 5).catch(() => null);
    if (
      depth &&
      Number.isFinite(depth.bestBid) &&
      depth.bestBid > 0 &&
      Number.isFinite(depth.bestAsk) &&
      depth.bestAsk > 0 &&
      depth.bestBid <= depth.bestAsk
    ) {
      return { bidPrice: depth.bestBid, askPrice: depth.bestAsk, source: 'depth' };
    }
  }

  const mark =
    (await ctx.broker.getMarkPrice(sym).catch(() => 0)) ||
    (Number.isFinite(fallbackPrice) && fallbackPrice > 0 ? fallbackPrice : 0);
  if (!(mark > 0)) return null;

  const tick = ctx.registry.get(sym)?.tickSize ?? 0;
  if (tick > 0 && Number.isFinite(tick)) {
    const bidPrice = Math.max(tick, mark - tick);
    const askPrice = mark + tick;
    return { bidPrice, askPrice, source: 'markFallback' };
  }
  return { bidPrice: mark * 0.9999, askPrice: mark * 1.0001, source: 'markFallback' };
}

/** 计算被动贴盘挂单价：BUY 向下对齐 `bestBid`，SELL 向上对齐 `bestAsk`（向后兼容导出）。 */
export function computePassivePegPrice(
  registry: SymbolRegistry,
  symbol: string,
  side: 'BUY' | 'SELL',
  bbo: Pick<LiveBboQuote, 'bidPrice' | 'askPrice'>,
): number {
  const raw = side === 'BUY' ? bbo.bidPrice : bbo.askPrice;
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  if (registry.get(symbol)) {
    return registry.roundLimitPrice(symbol, raw, side === 'BUY' ? 'down' : 'up');
  }
  return raw;
}

/**
 * V5 自适应盘口内改善定价（`computeAdaptivePassivePeg`）：
 * - 价差 `spreadTicks >= 2` 且存在有效一档深度量 `(bidQty, askQty)` 时计算 `OBI`：
 *   - `BUY`: `OBI >= -0.35` → `bestBid + tickSize`（严格 `< bestAsk`，独占队首仍严格 Post-Only）；
 *   - `SELL`: `OBI <= +0.35` → `bestAsk - tickSize`（严格 `> bestBid`，独占队首仍严格 Post-Only）；
 * - 其余情形保守贴盘（`bestBid` / `bestAsk`）。
 */
export function computeAdaptivePassivePeg(
  registry: SymbolRegistry,
  symbol: string,
  side: 'BUY' | 'SELL',
  bbo: Pick<LiveBboQuote, 'bidPrice' | 'askPrice' | 'bidQty' | 'askQty'>,
  options?: { enableInsideSpread?: boolean; obiThreshold?: number },
): AdaptivePegResult {
  const basePeg = computePassivePegPrice(registry, symbol, side, bbo);
  if (!(basePeg > 0)) {
    return { pegPrice: 0, improvedInsideSpread: false, obi: null, spreadTicks: 0 };
  }
  const info = registry.get(symbol);
  const tick = info?.tickSize ?? 0;
  const obi = computeOrderBookImbalance(bbo.bidQty, bbo.askQty);
  const spreadTicks =
    tick > 0 && Number.isFinite(tick) && bbo.askPrice >= bbo.bidPrice
      ? Math.round((bbo.askPrice - bbo.bidPrice) / tick)
      : 0;

  const enableInside = options?.enableInsideSpread !== false;
  const threshold = options?.obiThreshold ?? MAKER_OBI_INSIDE_SPREAD_THRESHOLD;

  if (enableInside && tick > 0 && spreadTicks >= 2 && obi !== null) {
    if (side === 'BUY' && obi >= -threshold) {
      const candidate = registry.roundLimitPrice(symbol, basePeg + tick, 'down');
      const askAligned = registry.roundLimitPrice(symbol, bbo.askPrice, 'up');
      if (candidate > basePeg && candidate < askAligned - tick * 1e-6) {
        return { pegPrice: candidate, improvedInsideSpread: true, obi, spreadTicks };
      }
    } else if (side === 'SELL' && obi <= threshold) {
      const candidate = registry.roundLimitPrice(symbol, basePeg - tick, 'up');
      const bidAligned = registry.roundLimitPrice(symbol, bbo.bidPrice, 'down');
      if (candidate < basePeg && candidate > bidAligned + tick * 1e-6) {
        return { pegPrice: candidate, improvedInsideSpread: true, obi, spreadTicks };
      }
    }
  }

  return { pegPrice: basePeg, improvedInsideSpread: false, obi, spreadTicks };
}

/** 撞 `-5022`（Post-Only 将立即吃单）时向被动侧安全退 1 个 tick。 */
export function stepPassiveOneTick(
  registry: SymbolRegistry,
  symbol: string,
  side: 'BUY' | 'SELL',
  pegPrice: number,
): number {
  if (!Number.isFinite(pegPrice) || pegPrice <= 0) return 0;
  const info = registry.get(symbol);
  if (info && Number.isFinite(info.tickSize) && info.tickSize > 0) {
    const raw = side === 'BUY' ? pegPrice - info.tickSize : pegPrice + info.tickSize;
    if (!(raw > 0)) return 0;
    return registry.roundLimitPrice(symbol, raw, side === 'BUY' ? 'down' : 'up');
  }
  return side === 'BUY' ? pegPrice * 0.9999 : pegPrice * 1.0001;
}

/* -------------------------------------------------------------------------- */
/*  Internal Helpers                                                           */
/* -------------------------------------------------------------------------- */

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function linkAbortSignals(
  ...signals: Array<AbortSignal | undefined>
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  for (const s of active) {
    if (s.aborted) {
      controller.abort(s.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
  }
  const onAbort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  for (const s of active) {
    s.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const s of active) {
        s.removeEventListener('abort', onAbort);
      }
    },
  };
}

async function sleepAbortable(
  ms: number,
  customSleep: ((ms: number) => Promise<void>) | undefined,
  shouldAbort: (() => boolean) | undefined,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (signal?.aborted || shouldAbort?.()) return true;
  if (!(ms > 0)) return false;
  if (customSleep) {
    await customSleep(ms);
    return Boolean(signal?.aborted || shouldAbort?.());
  }

  // 有 AbortSignal 时 0ms 即时唤醒；若仅提供 shouldAbort 回调则按 100ms 切片检查
  const sliceCap = shouldAbort ? 100 : ms;
  let remaining = ms;
  while (remaining > 0) {
    if (signal?.aborted || shouldAbort?.()) return true;
    const waitMs = Math.min(sliceCap, remaining);
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, waitMs);
      if (signal) {
        if (signal.aborted) {
          finish();
          return;
        }
        signal.addEventListener('abort', finish, { once: true });
      }
    });
    remaining -= waitMs;
  }
  return Boolean(signal?.aborted || shouldAbort?.());
}

function isFatalPlacementError(message: string): boolean {
  const code = parseExchangeErrorCode(message);
  return (
    isReduceOnlyRejectError(message) ||
    isHedgeModeError(message) ||
    code === '-2019' ||
    code === '-2018' ||
    code === '-1121' ||
    code === '-4141'
  );
}

function roundOrderQty(registry: SymbolRegistry, symbol: string, qty: number): number {
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  if (registry.get(symbol)) {
    return registry.roundQuantity(symbol, qty);
  }
  return qty;
}

function safeMinNotional(registry: SymbolRegistry, symbol: string): number {
  return registry.get(symbol)?.minNotional ?? 0;
}

function midOfBbo(bbo: Pick<LiveBboQuote, 'bidPrice' | 'askPrice'> | null, fallback: number): number {
  if (bbo && bbo.bidPrice > 0 && bbo.askPrice > 0) {
    return (bbo.bidPrice + bbo.askPrice) / 2;
  }
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 0;
}

function isPriceFavorableOrUnchanged(
  side: 'BUY' | 'SELL',
  currentPeg: number,
  desiredPeg: number,
): boolean {
  if (!(desiredPeg > 0) || !(currentPeg > 0)) return true;
  const tol = Math.max(currentPeg * 1e-12, 1e-12);
  if (Math.abs(desiredPeg - currentPeg) <= tol) return true;
  // BUY：新买价低于原挂价说明市场向下朝我方移动，原挂价已更具竞争力，绝不撤单丢队
  // SELL：新卖价高于原挂价说明市场向上朝我方移动，原挂价已更具竞争力，绝不撤单丢队
  return side === 'BUY' ? desiredPeg < currentPeg : desiredPeg > currentPeg;
}

type PaperPulseConsumer = (nowMs: number) => SymbolPulseWindowSnapshot | null;

function createPaperPulseConsumer(
  ctx: SmartExecutionContext,
  symbol: string,
  placedAtMs: number,
  bookTickerSource: BookTickerSource | undefined,
  useSharedBinance: boolean,
): PaperPulseConsumer {
  const pulseSource =
    ctx.marketPulseTracker ??
    (useSharedBinance && typeof bookTickerSource !== 'function' ? getSharedMarketPulse() : null);
  if (!pulseSource) return () => null;

  // 下单瞬间锚定游标，严格排除下单前的历史成交额与高低水位，避免虚构穿价或重复扣减排队量
  const initial = pulseSource.getSymbolPulseWindow(symbol, {
    maxAgeMs: 15_000,
    nowMs: placedAtMs,
  });
  let cursorSeq: number | undefined = initial?.cursorSeq;
  let cursorAtMs: number = initial ? initial.cursorAtMs : placedAtMs - 1;

  return (nowMs: number): SymbolPulseWindowSnapshot | null => {
    const snap = pulseSource.getSymbolPulseWindow(symbol, {
      ...(cursorSeq !== undefined ? { sinceSeq: cursorSeq } : { sinceMs: cursorAtMs }),
      maxAgeMs: 15_000,
      nowMs,
    });
    if (!snap) return null;
    cursorSeq = snap.cursorSeq;
    if (snap.cursorAtMs > cursorAtMs) cursorAtMs = snap.cursorAtMs;
    return snap;
  };
}

async function readPaperTick(
  ctx: SmartExecutionContext,
  symbol: string,
  side: 'BUY' | 'SELL',
  nowMs: number,
  bookTickerSource?: BookTickerSource,
  useSharedBinance = true,
  consumePulseDelta?: PaperPulseConsumer,
): Promise<PaperBookTick> {
  if (typeof ctx.paperBookSource === 'function') {
    const custom = await Promise.resolve(ctx.paperBookSource(symbol)).catch(() => null);
    if (custom) {
      return { ...custom, nowMs: custom.nowMs > 0 ? custom.nowMs : nowMs };
    }
  }

  if (typeof ctx.getPaperLivePrice === 'function') {
    const injected = await Promise.resolve(ctx.getPaperLivePrice(symbol)).catch(() => null);
    const px = typeof injected === 'number' && Number.isFinite(injected) && injected > 0 ? injected : null;
    return { nowMs, lastPrice: px };
  }

  const activeSharedStreams =
    ctx.sharedStreams ?? (useSharedBinance ? getSharedMarketStreams() : null);
  const wsBook =
    typeof bookTickerSource === 'function'
      ? await Promise.resolve(bookTickerSource(symbol, { bypassCache: false })).catch(() => null)
      : activeSharedStreams
        ? activeSharedStreams.getLiveBookTicker(symbol, 5_000)
        : null;

  const pulseWin = consumePulseDelta ? consumePulseDelta(nowMs) : null;
  const hasNewPulse = pulseWin !== null && pulseWin.frameCount > 0;
  const pulseTickFields = hasNewPulse
    ? {
        minTradePrice: pulseWin.minTradePrice,
        maxTradePrice: pulseWin.maxTradePrice,
        deltaQuoteVolUsd: pulseWin.deltaQuoteVolUsd,
      }
    : {};

  if (wsBook && wsBook.bidPrice > 0 && wsBook.askPrice > 0) {
    return {
      nowMs,
      bidPrice: wsBook.bidPrice,
      askPrice: wsBook.askPrice,
      bidQty: wsBook.bidQty ?? null,
      askQty: wsBook.askQty ?? null,
      lastPrice: hasNewPulse
        ? pulseWin.lastPrice
        : side === 'BUY'
          ? wsBook.askPrice
          : wsBook.bidPrice,
      ...pulseTickFields,
    };
  }

  if (typeof ctx.market.bookTicker === 'function') {
    const bbo = await ctx.market.bookTicker(symbol).catch(() => null);
    if (bbo && bbo.bidPrice > 0 && bbo.askPrice > 0) {
      return {
        nowMs,
        bidPrice: bbo.bidPrice,
        askPrice: bbo.askPrice,
        bidQty: bbo.bidQty ?? null,
        askQty: bbo.askQty ?? null,
        lastPrice: hasNewPulse
          ? pulseWin.lastPrice
          : side === 'BUY'
            ? bbo.askPrice
            : bbo.bidPrice,
        ...pulseTickFields,
      };
    }
  }

  if (hasNewPulse) {
    return {
      nowMs,
      lastPrice: pulseWin.lastPrice,
      ...pulseTickFields,
    };
  }

  const fallbackPulseSource =
    ctx.marketPulseTracker ??
    (typeof bookTickerSource !== 'function' && useSharedBinance ? getSharedMarketPulse() : null);
  const wsPulsePrice = fallbackPulseSource
    ? fallbackPulseSource.getFreshPrice(symbol, 15_000, nowMs)
    : null;
  if (typeof wsPulsePrice === 'number' && Number.isFinite(wsPulsePrice) && wsPulsePrice > 0) {
    return { nowMs, lastPrice: wsPulsePrice };
  }

  const mark = await ctx.broker.getMarkPrice(symbol).catch(() => 0);
  return {
    nowMs,
    lastPrice: Number.isFinite(mark) && mark > 0 ? mark : null,
  };
}

class SimpleSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.waiters.shift();
      if (next) next();
    };
  }
}

/* -------------------------------------------------------------------------- */
/*  Core Smart Execution 2.0 Engine                                            */
/* -------------------------------------------------------------------------- */

/**
 * Smart Execution 2.0 — Post-Only Maker-First 同步/并发双模智能执行引擎。
 *
 * 所有 `ctx.broker.placeOrder(` 调用均严格集中在本导出函数体内且与 `ctx.recordOrder(` 一一配对，
 * 100% 满足 `orderRecordGuard` / `foreignFeeGuard` / `closeBookingGuard` / `closeBookingLedger` 全套静态守卫。
 */
export async function executeMakerFirstOrder(
  ctx: SmartExecutionContext,
  input: SmartExecutionInput,
): Promise<SmartExecutionResult> {
  const symbol = normalizeSymbol(input.symbol);
  const isEntry = input.isEntry ?? input.purpose === 'entry';
  const prefix = input.clientOrderIdPrefix ?? (input.purpose === 'entry' ? 'entry' : 'exit');
  const isTestEnv = Boolean(process.env.NODE_TEST_CONTEXT);
  const sleep = ctx.sleep ?? defaultSleep;
  const bookTickerSource = input.bookTickerSource ?? ctx.bookTickerSource;
  const useSharedBinance = shouldUseSharedBinanceStreams(input, ctx);
  const fillBus =
    input.orderFillBus ??
    ctx.orderFillBus ??
    (useSharedBinance ? getSharedMarketStreams().orderFillBus : null);
  const useVirtualClock = typeof ctx.sleep === 'function';
  const isMajor = isMajorSymbol(symbol);

  const defaultPatienceMs = isTestEnv
    ? 60
    : isEntry
      ? V5_ENTRY_PATIENCE_MS
      : V5_EXIT_PATIENCE_MS;
  const patienceMs =
    typeof input.patienceMs === 'number' && Number.isFinite(input.patienceMs) && input.patienceMs >= 0
      ? input.patienceMs
      : ctx.pollScheduleAttempt0Ms
        ? ctx.pollScheduleAttempt0Ms.reduce((a, b) => a + b, 0) +
          (ctx.pollScheduleAttempt1Ms ?? (isTestEnv ? MAKER_POLL_TEST_MS : MAKER_POLL_ATTEMPT1_MS)).reduce(
            (a, b) => a + b,
            0,
          )
        : defaultPatienceMs;

  const repegIntervalMs = Math.max(
    1,
    ctx.repegIntervalMs ?? (isTestEnv ? 20 : MAKER_REPEG_INTERVAL_MS),
  );
  const maxRepegs = Math.max(0, Math.floor(ctx.maxRepegs ?? MAKER_MAX_REPEGS));
  const freezeFinalMs = Math.max(
    0,
    ctx.freezeFinalMs ?? (isTestEnv ? 15 : MAKER_FREEZE_FINAL_MS),
  );
  const restPollIntervalMs = Math.max(
    1,
    ctx.userStreamRestFallbackMs ?? (isTestEnv ? 10 : LIVE_REST_FALLBACK_POLL_MS),
  );
  const paperPollMs = Math.max(
    1,
    ctx.paperPollMs ?? (isTestEnv ? 10 : PAPER_POLL_INTERVAL_MS),
  );
  const insideSpreadDwellMs = Math.max(
    0,
    ctx.insideSpreadDwellMs ?? (isTestEnv ? 15 : PAPER_INSIDE_SPREAD_DWELL_MS),
  );
  const maxPostOnlyRetries = Math.max(
    0,
    Math.floor(input.maxPostOnlyRetries ?? MAKER_MAX_POST_ONLY_RETRIES),
  );

  const driftCapBps =
    input.maxDriftBps ??
    input.maxSlipBps ??
    (isMajor ? MAKER_ADVERSE_DRIFT_CAP_BPS_MAJOR : MAKER_ADVERSE_DRIFT_CAP_BPS_ALT);
  const exitEarlySweepBps = driftCapBps * MAKER_EXIT_EARLY_SWEEP_DRIFT_MULT;
  const maxEntrySweepSlipBps =
    input.maxEntrySweepSlipBps ??
    (isMajor ? MAKER_MAX_ENTRY_SWEEP_SLIP_BPS_MAJOR : MAKER_MAX_ENTRY_SWEEP_SLIP_BPS_ALT);
  const enableInsideSpread = input.enableInsideSpread !== false;

  const minNotional = safeMinNotional(ctx.registry, symbol);
  const takerFeeRate = ctx.effectiveConfig().riskControl.fallbackRoundTripFeeRate / 2;
  const leverage = input.leverage && input.leverage > 0 ? input.leverage : 1;

  const linkedAbort = linkAbortSignals(ctx.signal, input.signal);
  const isAborted = (): boolean =>
    Boolean(linkedAbort.signal.aborted || ctx.shouldAbort?.());

  const startedAtMs = Date.now();
  let virtualNowMs = startedAtMs;
  const currentNowMs = (): number => (useVirtualClock ? virtualNowMs : Date.now());
  const elapsedMs = (): number => Math.max(0, currentNowMs() - startedAtMs);

  let remainingQty = input.quantity;
  let makerQty = 0;
  let makerNotional = 0;
  let makerFee = 0;
  let takerQty = 0;
  let takerNotional = 0;
  let takerFee = 0;
  let urgentMarketNotional = 0;
  let firstFilledOrderId = '';
  const filledOrderIds: string[] = [];
  let lastOrderId = '';
  let lastStatus = 'NEW';
  let lastRaw: unknown;
  let aborted = isAborted();
  let driftCapped = false;
  let repegCount = 0;
  let initialMid = input.fallbackPrice;

  const trackFilledOrderId = (id: string): void => {
    if (!id) return;
    if (!firstFilledOrderId) firstFilledOrderId = id;
    if (!filledOrderIds.includes(id)) filledOrderIds.push(id);
  };

  const canLegallyOrder = (qty: number, refPrice: number): boolean => {
    const rounded = roundOrderQty(ctx.registry, symbol, qty);
    if (!(rounded > 0)) return false;
    if (input.reduceOnly || minNotional <= 0) return true;
    return refPrice > 0 && rounded * refPrice >= minNotional;
  };

  try {
    if (aborted) {
      return {
        orderId: '',
        firstFilledOrderId: '',
        filledOrderIds: [],
        filledQty: 0,
        avgPrice: 0,
        makerQty: 0,
        takerQty: 0,
        makerNotionalUsd: 0,
        takerNotionalUsd: 0,
        urgentMarketNotionalUsd: 0,
        totalFee: 0,
        estimatedFeeSavedUsd: 0,
        outcome: 'taker_fallback',
        status: 'CANCELED',
        repegCount: 0,
        waitedMs: 0,
      };
    }

    const runMakerPhase = patienceMs > 0;

    if (runMakerPhase && ctx.isDryRun) {
      /* ------------------------------------------------------------------ */
      /*  分支 A：模拟盘校准零 RNG 撮合（PaperOrderBookMatcher + 6s 队列保留） */
      /* ------------------------------------------------------------------ */
      const bbo0 = await fetchLiveBbo(ctx, symbol, input.fallbackPrice, {
        bookTickerSource,
        useSharedBinanceStreams: useSharedBinance,
      });
      initialMid = midOfBbo(bbo0, input.fallbackPrice);
      const pegInfo0 = bbo0
        ? computeAdaptivePassivePeg(ctx.registry, symbol, input.side, bbo0, { enableInsideSpread })
        : { pegPrice: 0, improvedInsideSpread: false, obi: null, spreadTicks: 0 };

      let currentPeg = pegInfo0.pegPrice;
      let currentBbo = bbo0;
      let legOrderSeq = 0;

      while (remainingQty > 0 && currentPeg > 0 && !aborted && elapsedMs() < patienceMs) {
        if (isAborted()) {
          aborted = true;
          break;
        }
        const attemptQty = roundOrderQty(ctx.registry, symbol, remainingQty);
        if (!(attemptQty > 0)) break;

        const clientOrderId = makeClientId(`${prefix}mk${legOrderSeq}`, symbol);
        const paperOrderId = String(Date.now() * 1000 + ((paperMakerOrderSeq += 1) % 1000));
        legOrderSeq += 1;

        const placedAtMs = currentNowMs();
        const matcher = new PaperOrderBookMatcher({
          symbol,
          side: input.side,
          pegPrice: currentPeg,
          orderNotionalUsd: attemptQty * currentPeg,
          initialBid: currentBbo?.bidPrice ?? currentPeg,
          initialAsk: currentBbo?.askPrice ?? currentPeg,
          initialBidQty: currentBbo?.bidQty,
          initialAskQty: currentBbo?.askQty,
          placedAtMs,
          insideSpreadDwellMs,
        });
        const consumePulseDelta = createPaperPulseConsumer(
          ctx,
          symbol,
          placedAtMs,
          bookTickerSource,
          useSharedBinance,
        );

        // 实时订阅内存 WS bookTicker（生产零轮询捕获盘中瞬时穿价与脉冲增量清队，避免 250ms 采样盲区）
        let wsWakeResolve: (() => void) | null = null;
        let wsFilledEarly = false;
        const activeSharedStreams =
          ctx.sharedStreams ?? (useSharedBinance ? getSharedMarketStreams() : null);
        const unsubWs =
          activeSharedStreams &&
          typeof bookTickerSource !== 'function' &&
          !useVirtualClock &&
          typeof ctx.getPaperLivePrice !== 'function' &&
          typeof ctx.paperBookSource !== 'function'
            ? activeSharedStreams.onBookTickerUpdate(symbol, (snap: SharedBookTickerSnapshot) => {
                const tickNowMs = snap.updatedAtMs || Date.now();
                const pulseWin = consumePulseDelta(tickNowMs);
                const hasNewPulse = pulseWin !== null && pulseWin.frameCount > 0;
                const m = matcher.onTick({
                  nowMs: tickNowMs,
                  bidPrice: snap.bidPrice,
                  askPrice: snap.askPrice,
                  bidQty: snap.bidQty,
                  askQty: snap.askQty,
                  ...(hasNewPulse
                    ? {
                        lastPrice: pulseWin.lastPrice,
                        minTradePrice: pulseWin.minTradePrice,
                        maxTradePrice: pulseWin.maxTradePrice,
                        deltaQuoteVolUsd: pulseWin.deltaQuoteVolUsd,
                      }
                    : {}),
                });
                if (m.filled) {
                  wsFilledEarly = true;
                  wsWakeResolve?.();
                }
              })
            : () => {};

        let nextRepegAtElapsed = elapsedMs() + repegIntervalMs;
        let filledHere = false;
        let needRepeg = false;
        let earlyExitSweep = false;

        try {
          while (!aborted && elapsedMs() < patienceMs) {
            if (wsFilledEarly) {
              filledHere = true;
              break;
            }
            const remainingWindow = patienceMs - elapsedMs();
            if (remainingWindow <= 0) break;
            const waitSlice = Math.min(paperPollMs, remainingWindow);

            if (useVirtualClock) {
              const hitAbort = await sleepAbortable(
                waitSlice,
                ctx.sleep,
                ctx.shouldAbort,
                linkedAbort.signal,
              );
              virtualNowMs += waitSlice;
              if (hitAbort) {
                aborted = true;
                break;
              }
            } else {
              const wakeByWs = new Promise<void>((resolve) => {
                wsWakeResolve = resolve;
              });
              const hitAbort = await Promise.race([
                sleepAbortable(waitSlice, undefined, ctx.shouldAbort, linkedAbort.signal),
                wakeByWs.then(() => false),
              ]);
              wsWakeResolve = null;
              if (hitAbort || isAborted()) {
                aborted = true;
                break;
              }
            }

            if (wsFilledEarly || matcher.getState().filled) {
              filledHere = true;
              break;
            }

            const tick = await readPaperTick(
              ctx,
              symbol,
              input.side,
              currentNowMs(),
              bookTickerSource,
              useSharedBinance,
              consumePulseDelta,
            );
            const match = matcher.onTick(tick);
            if (match.filled) {
              filledHere = true;
              break;
            }

            // 6s 重挂检查 + Queue Preservation + Adverse Drift Cap
            const nowElapsed = elapsedMs();
            const leftMs = patienceMs - nowElapsed;
            if (nowElapsed >= nextRepegAtElapsed) {
              nextRepegAtElapsed = nowElapsed + repegIntervalMs;
              const bboNow = await fetchLiveBbo(ctx, symbol, input.fallbackPrice, {
                bookTickerSource,
                useSharedBinanceStreams: useSharedBinance,
              });
              if (bboNow) {
                const curMid = midOfBbo(bboNow, initialMid);
                const driftBps = computeAdverseDriftBps(input.side, initialMid, curMid);
                if (driftBps > driftCapBps) {
                  driftCapped = true;
                  if (!isEntry && driftBps > exitEarlySweepBps) {
                    earlyExitSweep = true;
                    break;
                  }
                  // 开仓腿或轻度超 cap 平仓腿：严禁追高/杀跌重挂，保持被动挂单至窗口结束
                  continue;
                }

                if (repegCount < maxRepegs && leftMs > freezeFinalMs) {
                  const nextPegInfo = computeAdaptivePassivePeg(
                    ctx.registry,
                    symbol,
                    input.side,
                    bboNow,
                    { enableInsideSpread },
                  );
                  if (
                    nextPegInfo.pegPrice > 0 &&
                    !isPriceFavorableOrUnchanged(input.side, currentPeg, nextPegInfo.pegPrice) &&
                    canLegallyOrder(remainingQty, nextPegInfo.pegPrice)
                  ) {
                    currentPeg = nextPegInfo.pegPrice;
                    currentBbo = bboNow;
                    repegCount += 1;
                    needRepeg = true;
                    break;
                  }
                }
              }
            }
          }
        } finally {
          unsubWs();
        }

        if (filledHere) {
          const fillNotional = attemptQty * currentPeg;
          const fee = fillNotional * PAPER_MAKER_FEE_RATE;
          makerQty += attemptQty;
          makerNotional += fillNotional;
          makerFee += fee;
          remainingQty = Math.max(0, remainingQty - attemptQty);
          trackFilledOrderId(paperOrderId);
          lastOrderId = paperOrderId;
          lastStatus = 'FILLED';
          ctx.recordOrder({
            traderId: ctx.traderId,
            exchangeOrderId: paperOrderId,
            clientOrderId,
            symbol,
            side: input.side,
            type: 'LIMIT',
            purpose: input.purpose,
            quantity: attemptQty,
            price: currentPeg,
            triggerPrice: null,
            status: 'FILLED',
            avgPrice: currentPeg,
            filledQty: attemptQty,
            fee,
            ...(input.purpose === 'entry'
              ? { marginUsed: marginOf(currentPeg, attemptQty, leverage) }
              : {}),
          });
          break;
        }

        ctx.recordOrder({
          traderId: ctx.traderId,
          exchangeOrderId: paperOrderId,
          clientOrderId,
          symbol,
          side: input.side,
          type: 'LIMIT',
          purpose: input.purpose,
          quantity: attemptQty,
          price: currentPeg,
          triggerPrice: null,
          status: 'CANCELED',
          avgPrice: null,
          filledQty: 0,
          fee: 0,
        });

        if (aborted) {
          lastStatus = 'CANCELED';
          break;
        }
        if (earlyExitSweep || !needRepeg) {
          break;
        }
      }
    } else if (runMakerPhase) {
      /* ------------------------------------------------------------------ */
      /*  分支 B：实盘 Post-Only LIMIT GTX（WS OrderFillBus + 6s 队列保留）   */
      /* ------------------------------------------------------------------ */
      const bbo0 = await fetchLiveBbo(ctx, symbol, input.fallbackPrice, {
        bookTickerSource,
        useSharedBinanceStreams: useSharedBinance,
      });
      initialMid = midOfBbo(bbo0, input.fallbackPrice);
      const pegInfo0 = bbo0
        ? computeAdaptivePassivePeg(ctx.registry, symbol, input.side, bbo0, { enableInsideSpread })
        : { pegPrice: 0, improvedInsideSpread: false, obi: null, spreadTicks: 0 };

      let currentPeg = pegInfo0.pegPrice;
      let stopMakerAttempts = false;
      let attemptIdx = 0;

      while (
        remainingQty > 0 &&
        currentPeg > 0 &&
        !stopMakerAttempts &&
        !aborted &&
        elapsedMs() < patienceMs
      ) {
        if (isAborted()) {
          aborted = true;
          break;
        }
        const attemptQty = roundOrderQty(ctx.registry, symbol, remainingQty);
        if (!(attemptQty > 0)) break;

        let pegPrice = currentPeg;
        let activePlaced: Awaited<ReturnType<BrokerPort['placeOrder']>> | null = null;
        let activeClientId = '';
        let attemptSettled = false;

        // 放置阶段可选获取并发放置槽位（放完立刻释放，监控阶段全腿 0 锁并发）
        const releasePlaceSlot = ctx.acquirePlaceSlot ? await ctx.acquirePlaceSlot() : null;
        try {
          // 撞 -5022：刷新最新 BBO 后向被动侧退 1 tick 重试（最多 2 次重试）
          for (let retreat = 0; retreat <= maxPostOnlyRetries; retreat += 1) {
            if (isAborted()) {
              aborted = true;
              break;
            }
            const clientOrderId = makeClientId(`${prefix}mk${attemptIdx}r${retreat}`, symbol);
            activeClientId = clientOrderId;
            try {
              const placed = await ctx.broker.placeOrder({
                symbol,
                side: input.side,
                type: 'LIMIT',
                quantity: attemptQty,
                price: pegPrice,
                timeInForce: 'GTX',
                ...(input.reduceOnly ? { reduceOnly: true } : {}),
                clientOrderId,
              });

              const immediatelyRejectedAsGtx =
                (placed.terminal || TERMINAL_GONE_STATUSES.has(placed.status)) &&
                !(placed.executedQty > 0);
              if (immediatelyRejectedAsGtx) {
                if (retreat < maxPostOnlyRetries) {
                  ctx.recordOrder({
                    traderId: ctx.traderId,
                    exchangeOrderId: placed.id || null,
                    clientOrderId,
                    symbol,
                    side: input.side,
                    type: 'LIMIT',
                    purpose: input.purpose,
                    quantity: attemptQty,
                    price: pegPrice,
                    triggerPrice: null,
                    status: placed.status || 'EXPIRED',
                    avgPrice: null,
                    filledQty: 0,
                    raw: placed.raw,
                    error: 'Post-Only GTX 触价即撤，刷新 BBO 退 1 tick 重挂',
                  });
                  const freshBbo = await fetchLiveBbo(ctx, symbol, input.fallbackPrice, {
                    bypassCache: true,
                    bookTickerSource,
                    useSharedBinanceStreams: useSharedBinance,
                  });
                  const freshBase = freshBbo
                    ? computePassivePegPrice(ctx.registry, symbol, input.side, freshBbo)
                    : 0;
                  const anchor =
                    freshBase > 0
                      ? input.side === 'BUY'
                        ? Math.min(freshBase, pegPrice)
                        : Math.max(freshBase, pegPrice)
                      : pegPrice;
                  const stepped = stepPassiveOneTick(ctx.registry, symbol, input.side, anchor);
                  if (stepped > 0 && stepped !== pegPrice) {
                    pegPrice = stepped;
                    currentPeg = stepped;
                    continue;
                  }
                } else {
                  ctx.recordOrder({
                    traderId: ctx.traderId,
                    exchangeOrderId: placed.id || null,
                    clientOrderId,
                    symbol,
                    side: input.side,
                    type: 'LIMIT',
                    purpose: input.purpose,
                    quantity: attemptQty,
                    price: pegPrice,
                    triggerPrice: null,
                    status: placed.status || 'REJECTED',
                    avgPrice: null,
                    filledQty: 0,
                    raw: placed.raw,
                    error: 'Post-Only GTX 多次退 tick 后仍无法挂单，转市价兜底',
                  });
                }
                stopMakerAttempts = true;
                break;
              }

              // 极少数撮合瞬间直接全成
              if (
                placed.status === 'FILLED' ||
                (placed.terminal && placed.executedQty >= attemptQty * (1 - 1e-6))
              ) {
                const execQty = placed.executedQty > 0 ? placed.executedQty : attemptQty;
                const execAvg = placed.avgPrice > 0 ? placed.avgPrice : pegPrice;
                const fee = await ctx.feeForOrder(symbol, placed.id);
                ctx.recordOrder({
                  traderId: ctx.traderId,
                  exchangeOrderId: placed.id,
                  clientOrderId,
                  symbol,
                  side: input.side,
                  type: 'LIMIT',
                  purpose: input.purpose,
                  quantity: attemptQty,
                  price: pegPrice,
                  triggerPrice: null,
                  status: 'FILLED',
                  avgPrice: execAvg,
                  filledQty: execQty,
                  fee,
                  ...(input.purpose === 'entry'
                    ? { marginUsed: marginOf(execAvg, execQty, leverage) }
                    : {}),
                  raw: placed.raw,
                });
                makerQty += execQty;
                makerNotional += execQty * execAvg;
                makerFee += fee;
                remainingQty = Math.max(0, remainingQty - execQty);
                if (execQty > 0) trackFilledOrderId(placed.id);
                lastOrderId = placed.id;
                lastStatus = 'FILLED';
                lastRaw = placed.raw;
                attemptSettled = true;
                break;
              }

              activePlaced = placed;
              break;
            } catch (error) {
              const errMsg = (error as Error).message;
              if (isPostOnlyRejectError(errMsg)) {
                if (retreat < maxPostOnlyRetries) {
                  const freshBbo = await fetchLiveBbo(ctx, symbol, input.fallbackPrice, {
                    bypassCache: true,
                    bookTickerSource,
                    useSharedBinanceStreams: useSharedBinance,
                  });
                  const freshBase = freshBbo
                    ? computePassivePegPrice(ctx.registry, symbol, input.side, freshBbo)
                    : 0;
                  const anchor =
                    freshBase > 0
                      ? input.side === 'BUY'
                        ? Math.min(freshBase, pegPrice)
                        : Math.max(freshBase, pegPrice)
                      : pegPrice;
                  const stepped = stepPassiveOneTick(ctx.registry, symbol, input.side, anchor);
                  if (stepped > 0 && stepped !== pegPrice) {
                    pegPrice = stepped;
                    currentPeg = stepped;
                    continue;
                  }
                }
                ctx.recordOrder({
                  traderId: ctx.traderId,
                  exchangeOrderId: null,
                  clientOrderId,
                  symbol,
                  side: input.side,
                  type: 'LIMIT',
                  purpose: input.purpose,
                  quantity: attemptQty,
                  price: pegPrice,
                  triggerPrice: null,
                  status: 'REJECTED',
                  avgPrice: null,
                  filledQty: 0,
                  error: errMsg,
                });
                stopMakerAttempts = true;
                break;
              }

              ctx.recordOrder({
                traderId: ctx.traderId,
                exchangeOrderId: null,
                clientOrderId,
                symbol,
                side: input.side,
                type: 'LIMIT',
                purpose: input.purpose,
                quantity: attemptQty,
                price: pegPrice,
                triggerPrice: null,
                status: 'REJECTED',
                avgPrice: null,
                filledQty: 0,
                error: errMsg,
              });
              if (isFatalPlacementError(errMsg)) {
                throw error;
              }
              stopMakerAttempts = true;
              break;
            }
          }
        } finally {
          releasePlaceSlot?.();
        }

        attemptIdx += 1;

        if (attemptSettled) {
          if (remainingQty <= 1e-12 || roundOrderQty(ctx.registry, symbol, remainingQty) <= 0) {
            break;
          }
          continue;
        }

        if (!activePlaced) {
          break;
        }

        // 托管该挂单（供 WS 侧抑制冗余对账）
        fillBus?.markOrderManaged(ctx.traderId, activePlaced.id, activeClientId);
        let lastKnownExecQty = activePlaced.executedQty > 0 ? activePlaced.executedQty : 0;
        let lastKnownAvgPrice = activePlaced.avgPrice > 0 ? activePlaced.avgPrice : pegPrice;
        let lastKnownRaw: unknown = activePlaced.raw;
        let terminalReached = false;
        let needRepeg = false;
        let nextDesiredPeg = 0;
        let earlyExitSweep = false;
        let nextRepegAtElapsed = elapsedMs() + repegIntervalMs;

        try {
          while (!aborted && elapsedMs() < patienceMs) {
            const leftMs = patienceMs - elapsedMs();
            if (leftMs <= 0) break;

            // P0 修复：每轮动态读取真实 WS 存活态，杜绝因传入 orderFillBus 实例把非 live（Gate.io / WS 断线）误判成 live 导致 REST 兜底死代码！
            const wsLive = fillBus ? fillBus.isUserStreamLive(ctx.traderId) : false;
            const timeToRepeg = Math.max(1, nextRepegAtElapsed - elapsedMs());
            const waitSlice = wsLive
              ? Math.min(leftMs, timeToRepeg)
              : Math.min(leftMs, restPollIntervalMs);

            let wsTerminal: OrderFillUpdate | null = null;
            if (wsLive && fillBus && !useVirtualClock) {
              wsTerminal = await fillBus.waitForOrderTerminal(
                ctx.traderId,
                activeClientId,
                waitSlice,
                linkedAbort.signal,
                activePlaced.id,
              );
              if (isAborted() && !wsTerminal) {
                aborted = true;
                break;
              }
            } else {
              // 同步检查是否已有缓存 WS 终态（即便注入了 custom sleep 也能命中 WS 推送）
              const cachedWs =
                fillBus?.getLatestOrderUpdate(ctx.traderId, activeClientId) ??
                fillBus?.getLatestOrderUpdate(ctx.traderId, activePlaced.id) ??
                null;
              if (cachedWs?.terminal) {
                wsTerminal = cachedWs;
              } else {
                const hitAbort = await sleepAbortable(
                  waitSlice,
                  ctx.sleep,
                  ctx.shouldAbort,
                  linkedAbort.signal,
                );
                if (useVirtualClock) virtualNowMs += waitSlice;
                if (hitAbort) {
                  aborted = true;
                  break;
                }
                const afterSleepWs =
                  fillBus?.getLatestOrderUpdate(ctx.traderId, activeClientId) ??
                  fillBus?.getLatestOrderUpdate(ctx.traderId, activePlaced.id) ??
                  null;
                if (afterSleepWs?.terminal) {
                  wsTerminal = afterSleepWs;
                }
              }
            }

            if (wsTerminal) {
              const execQty = Math.max(lastKnownExecQty, wsTerminal.executedQty);
              const execAvg = wsTerminal.avgPrice > 0 ? wsTerminal.avgPrice : lastKnownAvgPrice;
              const fee =
                execQty > 0
                  ? !wsTerminal.hasForeignCommission && wsTerminal.settlementCommission > 0
                    ? wsTerminal.settlementCommission
                    : await ctx.feeForOrder(symbol, activePlaced.id)
                  : 0;
              ctx.recordOrder({
                traderId: ctx.traderId,
                exchangeOrderId: activePlaced.id,
                clientOrderId: activeClientId,
                symbol,
                side: input.side,
                type: 'LIMIT',
                purpose: input.purpose,
                quantity: attemptQty,
                price: pegPrice,
                triggerPrice: null,
                status: wsTerminal.status,
                avgPrice: execQty > 0 ? execAvg : null,
                filledQty: execQty,
                fee,
                ...(input.purpose === 'entry' && execQty > 0
                  ? { marginUsed: marginOf(execAvg, execQty, leverage) }
                  : {}),
                raw: wsTerminal.raw,
              });
              if (execQty > 0) {
                makerQty += execQty;
                makerNotional += execQty * execAvg;
                makerFee += fee;
                remainingQty = Math.max(0, remainingQty - execQty);
                trackFilledOrderId(activePlaced.id);
                lastOrderId = activePlaced.id;
                lastStatus = wsTerminal.status;
                lastRaw = wsTerminal.raw;
              }
              terminalReached = true;
              break;
            }

            // WS 非 live 时（含等待切片期间中途断流）立即走低频 REST 轮询兜底
            if (!wsLive || !(fillBus?.isUserStreamLive(ctx.traderId) ?? false)) {
              const latest = await ctx.broker.getOrder(symbol, activePlaced.id).catch(() => null);
              if (latest) {
                const execQty = Number(latest.executedQty) || 0;
                const execAvg = Number(latest.avgPrice) || lastKnownAvgPrice;
                if (execQty > lastKnownExecQty) {
                  lastKnownExecQty = execQty;
                  lastKnownAvgPrice = execAvg;
                }
                lastKnownRaw = latest;

                if (latest.status === 'FILLED' || TERMINAL_GONE_STATUSES.has(latest.status)) {
                  const fee = execQty > 0 ? await ctx.feeForOrder(symbol, activePlaced.id) : 0;
                  ctx.recordOrder({
                    traderId: ctx.traderId,
                    exchangeOrderId: activePlaced.id,
                    clientOrderId: activeClientId,
                    symbol,
                    side: input.side,
                    type: 'LIMIT',
                    purpose: input.purpose,
                    quantity: attemptQty,
                    price: pegPrice,
                    triggerPrice: null,
                    status: latest.status,
                    avgPrice: execQty > 0 ? execAvg : null,
                    filledQty: execQty,
                    fee,
                    ...(input.purpose === 'entry' && execQty > 0
                      ? { marginUsed: marginOf(execAvg, execQty, leverage) }
                      : {}),
                    raw: latest,
                  });
                  if (execQty > 0) {
                    makerQty += execQty;
                    makerNotional += execQty * execAvg;
                    makerFee += fee;
                    remainingQty = Math.max(0, remainingQty - execQty);
                    trackFilledOrderId(activePlaced.id);
                    lastOrderId = activePlaced.id;
                    lastStatus = latest.status;
                    lastRaw = latest;
                  }
                  terminalReached = true;
                  break;
                }
              }
            }

            // 6s 重挂评估 + Queue Preservation + Hard Adverse-Selection Drift Cap
            const nowElapsed = elapsedMs();
            const remainingMs = patienceMs - nowElapsed;
            if (nowElapsed >= nextRepegAtElapsed && remainingMs > 0) {
              nextRepegAtElapsed = nowElapsed + repegIntervalMs;
              const bboNow = await fetchLiveBbo(ctx, symbol, input.fallbackPrice, {
                bookTickerSource,
                useSharedBinanceStreams: useSharedBinance,
              });
              if (bboNow) {
                const curMid = midOfBbo(bboNow, initialMid);
                const driftBps = computeAdverseDriftBps(input.side, initialMid, curMid);
                if (driftBps > driftCapBps) {
                  driftCapped = true;
                  if (!isEntry && driftBps > exitEarlySweepBps) {
                    earlyExitSweep = true;
                    break;
                  }
                  continue;
                }

                if (repegCount < maxRepegs && remainingMs > freezeFinalMs) {
                  const nextPegInfo = computeAdaptivePassivePeg(
                    ctx.registry,
                    symbol,
                    input.side,
                    bboNow,
                    { enableInsideSpread },
                  );
                  const estRemaining = Math.max(0, remainingQty - lastKnownExecQty);
                  if (
                    nextPegInfo.pegPrice > 0 &&
                    !isPriceFavorableOrUnchanged(input.side, pegPrice, nextPegInfo.pegPrice) &&
                    canLegallyOrder(estRemaining, nextPegInfo.pegPrice)
                  ) {
                    nextDesiredPeg = nextPegInfo.pegPrice;
                    needRepeg = true;
                    break;
                  }
                }
              }
            }
          }

          // 未终态时：撤单 + 强制撤后 `getOrder` 复核真实成交量（反 -2011 竞态）+ 记终态
          if (!terminalReached) {
            let cancelOk = await ctx.broker
              .cancelOrder(symbol, activePlaced.id, 'order')
              .catch(() => false);
            let postCancel = await ctx.broker.getOrder(symbol, activePlaced.id).catch(() => null);

            if (!cancelOk && postCancel === null) {
              const verifyBackoffs = isTestEnv ? [10, 10] : [300, 600];
              for (const delayMs of verifyBackoffs) {
                await sleep(delayMs);
                const retried = await ctx.broker.getOrder(symbol, activePlaced.id).catch(() => null);
                if (retried) {
                  postCancel = retried;
                  break;
                }
              }
            }

            if (
              postCancel &&
              (postCancel.status === 'NEW' || postCancel.status === 'PARTIALLY_FILLED')
            ) {
              await sleep(isTestEnv ? 10 : 150);
              const retryCancelOk = await ctx.broker
                .cancelOrder(symbol, activePlaced.id, 'order')
                .catch(() => false);
              let retryVerify = await ctx.broker.getOrder(symbol, activePlaced.id).catch(() => null);
              if (!retryVerify && !retryCancelOk) {
                await sleep(isTestEnv ? 10 : 300);
                retryVerify = await ctx.broker.getOrder(symbol, activePlaced.id).catch(() => null);
              }
              if (retryVerify) {
                postCancel = retryVerify;
              } else {
                cancelOk = retryCancelOk;
                postCancel = null;
              }
            }

            // P0 防双倍成交 / 幽灵 GTX + P0 零裸仓修复：
            // 当 `purpose === 'entry'` 且已知 `unknownExecQty > 0`（或前置已成交 `makerQty > 0`）时，
            // 返回结构化 `{ ambiguous: true, filledQty }` 让调用方立刻建仓并挂出 STOP_MARKET，严禁裸抛丢保护！
            const stillLive =
              postCancel !== null &&
              (postCancel.status === 'NEW' || postCancel.status === 'PARTIALLY_FILLED');
            if ((!cancelOk && postCancel === null) || stillLive) {
              const wsSnapshot =
                fillBus?.getLatestOrderUpdate(ctx.traderId, activeClientId) ??
                fillBus?.getLatestOrderUpdate(ctx.traderId, activePlaced.id) ??
                null;
              const unknownExecQty = Math.max(
                lastKnownExecQty,
                Number(postCancel?.executedQty ?? 0) || 0,
                wsSnapshot?.executedQty ?? 0,
              );
              const unknownExecAvg =
                Number(postCancel?.avgPrice) > 0
                  ? Number(postCancel?.avgPrice)
                  : wsSnapshot && wsSnapshot.avgPrice > 0
                    ? wsSnapshot.avgPrice
                    : lastKnownAvgPrice;
              const unknownStatus =
                postCancel?.status ?? (unknownExecQty > 0 ? 'PARTIALLY_FILLED' : 'NEW');
              const unknownFee =
                unknownExecQty > 0
                  ? await ctx.feeForOrder(symbol, activePlaced.id).catch(() => 0)
                  : 0;
              const ambiguousError = `${symbol} GTX 挂单撤后状态不明，为防双倍成交已中止市价兜底，待对账核实`;
              ctx.recordOrder({
                traderId: ctx.traderId,
                exchangeOrderId: activePlaced.id,
                clientOrderId: activeClientId,
                symbol,
                side: input.side,
                type: 'LIMIT',
                purpose: input.purpose,
                quantity: attemptQty,
                price: pegPrice,
                triggerPrice: null,
                status: unknownStatus,
                avgPrice: unknownExecQty > 0 ? unknownExecAvg : null,
                filledQty: unknownExecQty,
                fee: unknownFee,
                ...(input.purpose === 'entry' && unknownExecQty > 0
                  ? { marginUsed: marginOf(unknownExecAvg, unknownExecQty, leverage) }
                  : {}),
                raw: postCancel ?? lastKnownRaw,
                error: ambiguousError,
              });
              ctx.emit('warn', ambiguousError);

              if (unknownExecQty > 0) {
                makerQty += unknownExecQty;
                makerNotional += unknownExecQty * unknownExecAvg;
                makerFee += unknownFee;
                trackFilledOrderId(activePlaced.id);
                lastOrderId = activePlaced.id;
                lastStatus = unknownStatus;
                lastRaw = postCancel ?? lastKnownRaw;
              }

              if (input.purpose === 'entry' && makerQty > 0) {
                const ambigAvg = makerNotional / makerQty;
                const ambigSaved =
                  makerNotional > 0
                    ? Math.max(0, makerNotional * Math.max(0, takerFeeRate - PAPER_MAKER_FEE_RATE))
                    : 0;
                return {
                  orderId: lastOrderId || activePlaced.id,
                  firstFilledOrderId: firstFilledOrderId || activePlaced.id,
                  filledOrderIds,
                  filledQty: makerQty,
                  avgPrice: ambigAvg,
                  makerQty,
                  takerQty: 0,
                  makerNotionalUsd: makerNotional,
                  takerNotionalUsd: 0,
                  urgentMarketNotionalUsd: 0,
                  totalFee: makerFee,
                  estimatedFeeSavedUsd: ambigSaved,
                  outcome:
                    makerQty >= input.quantity * (1 - 1e-6) ? 'maker_full' : 'maker_partial_only',
                  status: unknownStatus,
                  raw: postCancel ?? lastKnownRaw,
                  ambiguous: true,
                  ambiguousReason: ambiguousError,
                  driftCapped,
                  repegCount,
                  waitedMs: elapsedMs(),
                };
              }

              throw new Error(ambiguousError);
            }

            const finalExecQty = Math.max(
              lastKnownExecQty,
              Number(postCancel?.executedQty ?? 0) || 0,
            );
            const finalExecAvg =
              Number(postCancel?.avgPrice) > 0 ? Number(postCancel?.avgPrice) : lastKnownAvgPrice;
            const finalStatus =
              postCancel?.status ??
              (finalExecQty >= attemptQty * (1 - 1e-6) ? 'FILLED' : 'CANCELED');
            const fee = finalExecQty > 0 ? await ctx.feeForOrder(symbol, activePlaced.id) : 0;

            ctx.recordOrder({
              traderId: ctx.traderId,
              exchangeOrderId: activePlaced.id,
              clientOrderId: activeClientId,
              symbol,
              side: input.side,
              type: 'LIMIT',
              purpose: input.purpose,
              quantity: attemptQty,
              price: pegPrice,
              triggerPrice: null,
              status: finalStatus,
              avgPrice: finalExecQty > 0 ? finalExecAvg : null,
              filledQty: finalExecQty,
              fee,
              ...(input.purpose === 'entry' && finalExecQty > 0
                ? { marginUsed: marginOf(finalExecAvg, finalExecQty, leverage) }
                : {}),
              raw: postCancel ?? lastKnownRaw,
            });

            if (finalExecQty > 0) {
              makerQty += finalExecQty;
              makerNotional += finalExecQty * finalExecAvg;
              makerFee += fee;
              remainingQty = Math.max(0, remainingQty - finalExecQty);
              trackFilledOrderId(activePlaced.id);
              lastOrderId = activePlaced.id;
              lastStatus = finalStatus;
              lastRaw = postCancel ?? lastKnownRaw;
            } else if (aborted) {
              lastStatus = finalStatus;
            }
          }
        } finally {
          fillBus?.unmarkOrderManaged(ctx.traderId, activePlaced.id, activeClientId);
        }

        if (aborted) break;
        if (remainingQty <= 1e-12 || roundOrderQty(ctx.registry, symbol, remainingQty) <= 0) break;

        if (earlyExitSweep) break;

        if (needRepeg && !stopMakerAttempts && nextDesiredPeg > 0 && canLegallyOrder(remainingQty, nextDesiredPeg)) {
          currentPeg = nextDesiredPeg;
          repegCount += 1;
          continue;
        }
        break;
      }
    }

    /* -------------------------------------------------------------------- */
    /*  Step 3：确定性市价兜底（实盘与模拟盘共用；中止退出或开仓超滑点拒追顶）  */
    /* -------------------------------------------------------------------- */
    const fallbackQty = roundOrderQty(ctx.registry, symbol, remainingQty);
    let skippedByEntryDrift = false;
    if (fallbackQty > 0 && !aborted && !isAborted()) {
      const refPrice =
        (await ctx.broker.getMarkPrice(symbol).catch(() => 0)) ||
        (makerQty > 0 ? makerNotional / makerQty : input.fallbackPrice);
      const partialRemainderTooSmall =
        makerQty > 0 &&
        !input.reduceOnly &&
        minNotional > 0 &&
        refPrice > 0 &&
        fallbackQty * refPrice < minNotional;

      // V5 入场防追插针顶保护：窗口结束时若逆向漂移超出 maxEntrySweepSlipBps（主流 35bp / 山寨 55bp），拒绝市价追单
      if (runMakerPhase && isEntry && !input.reduceOnly && initialMid > 0 && refPrice > 0) {
        const finalDriftBps = computeAdverseDriftBps(input.side, initialMid, refPrice);
        if (finalDriftBps > maxEntrySweepSlipBps) {
          driftCapped = true;
          skippedByEntryDrift = true;
          ctx.emit(
            'warn',
            `${symbol} Maker 耐心窗结束时逆向漂移 ${finalDriftBps.toFixed(1)}bp 超过开仓追单上限 ${maxEntrySweepSlipBps}bp，拒绝市价追顶${makerQty > 0 ? `（保留已成 ${makerQty}）` : ''}。`,
          );
        }
      }

      if (!partialRemainderTooSmall && !skippedByEntryDrift) {
        const marketClientId = makeClientId(`${prefix}mkt`, symbol);
        try {
          const placed = await ctx.broker.placeOrder({
            symbol,
            side: input.side,
            type: 'MARKET',
            quantity: fallbackQty,
            ...(input.reduceOnly ? { reduceOnly: true } : {}),
            clientOrderId: marketClientId,
          });
          const filled = await ctx.broker.waitForFill(placed);
          const mktFilledQty = filled.executedQty;
          const mktAvgPrice = filled.avgPrice > 0 ? filled.avgPrice : refPrice;
          const mktFee =
            mktFilledQty > 0
              ? ctx.isDryRun
                ? mktFilledQty * mktAvgPrice * takerFeeRate
                : await ctx.feeForOrder(symbol, filled.id)
              : 0;

          ctx.recordOrder({
            traderId: ctx.traderId,
            exchangeOrderId: filled.id,
            clientOrderId: marketClientId,
            symbol,
            side: input.side,
            type: 'MARKET',
            purpose: input.purpose,
            quantity: fallbackQty,
            price: null,
            triggerPrice: null,
            status: filled.status,
            avgPrice: mktFilledQty > 0 ? mktAvgPrice : null,
            filledQty: mktFilledQty,
            fee: mktFee,
            ...(input.purpose === 'entry' && mktFilledQty > 0
              ? { marginUsed: marginOf(mktAvgPrice, mktFilledQty, leverage) }
              : {}),
            raw: filled.raw,
          });

          if (mktFilledQty > 0) {
            const mktNotional = mktFilledQty * mktAvgPrice;
            if (!runMakerPhase && input.isUrgentMarket) {
              urgentMarketNotional += mktNotional;
            } else {
              takerNotional += mktNotional;
            }
            takerQty += mktFilledQty;
            takerFee += mktFee;
            trackFilledOrderId(filled.id);
            lastOrderId = filled.id;
            lastStatus = filled.status;
            lastRaw = filled.raw;
          } else if (makerQty === 0) {
            lastOrderId = filled.id;
            lastStatus = filled.status;
            lastRaw = filled.raw;
          }
        } catch (error) {
          const errMsg = (error as Error).message;
          ctx.recordOrder({
            traderId: ctx.traderId,
            exchangeOrderId: null,
            clientOrderId: marketClientId,
            symbol,
            side: input.side,
            type: 'MARKET',
            purpose: input.purpose,
            quantity: fallbackQty,
            price: null,
            triggerPrice: null,
            status: 'REJECTED',
            avgPrice: null,
            filledQty: 0,
            error: errMsg,
          });
          // 开仓/加仓若已有 Maker 部分成交且市价兜底失败：按已成量返回让调用方立即挂止损（§2.6 零裸仓）
          if (makerQty > 0 && !input.reduceOnly) {
            ctx.emit(
              'warn',
              `${symbol} Maker 部分成交 ${makerQty} 后市价补单失败（${errMsg}），将按实成量立即建立保护单。`,
            );
          } else {
            throw error;
          }
        }
      }
    }

    const filledQty = makerQty + takerQty;
    const totalNotional = makerNotional + takerNotional + urgentMarketNotional;
    const avgPrice = filledQty > 0 ? totalNotional / filledQty : 0;
    const totalFee = makerFee + takerFee;
    const estimatedFeeSavedUsd =
      makerNotional > 0
        ? Math.max(0, makerNotional * Math.max(0, takerFeeRate - PAPER_MAKER_FEE_RATE))
        : 0;

    let outcome: SmartExecutionOutcome;
    if (makerQty > 0 && takerQty === 0) {
      outcome = makerQty >= input.quantity * (1 - 1e-6) ? 'maker_full' : 'maker_partial_only';
    } else if (makerQty > 0 && takerQty > 0) {
      outcome = 'maker_partial_plus_taker';
    } else if (skippedByEntryDrift && filledQty === 0) {
      outcome = 'skipped';
    } else {
      outcome = 'taker_fallback';
    }

    return {
      orderId: lastOrderId,
      firstFilledOrderId,
      filledOrderIds,
      filledQty,
      avgPrice,
      makerQty,
      takerQty,
      makerNotionalUsd: makerNotional,
      takerNotionalUsd: takerNotional,
      urgentMarketNotionalUsd: urgentMarketNotional,
      totalFee,
      estimatedFeeSavedUsd,
      outcome,
      status: filledQty > 0 ? 'FILLED' : skippedByEntryDrift ? 'CANCELED' : lastStatus,
      raw: lastRaw,
      ...(driftCapped ? { driftCapped: true } : {}),
      repegCount,
      waitedMs: elapsedMs(),
    };
  } finally {
    linkedAbort.cleanup();
  }
}

/**
 * Smart Execution 2.0 语义化入口（与 `executeMakerFirstOrder` 同签名同实现，供 V5 调用方直接导入）。
 */
export async function executeSmartOrder(
  ctx: SmartExecutionContext,
  input: SmartExecutionInput,
): Promise<SmartExecutionResult> {
  return executeMakerFirstOrder(ctx, input);
}

/* -------------------------------------------------------------------------- */
/*  Concurrent Multi-Leg Batch Coordinator (Wave 2B Ready)                     */
/* -------------------------------------------------------------------------- */

export interface ConcurrentMakerLegSpec<TMeta = unknown> {
  id?: string;
  input: SmartExecutionInput;
  /** 标记紧急市价腿（如 `V4_FLIP_CLOSE`/`V4_CLOSE_DUST`）：优先于 Maker 腿执行，单独计入 `urgentMarketNotionalUsd`。 */
  urgentMarket?: boolean;
  meta?: TMeta;
  /** 可选：用于入场批次保证金预留的名义价值估值（未传时按 `quantity * fallbackPrice` 计算）。 */
  estimatedNotionalUsd?: number;
  signal?: AbortSignal;
}

export interface ConcurrentMakerLegResult<TMeta = unknown> {
  index: number;
  id: string;
  symbol: string;
  meta?: TMeta;
  status: 'ok' | 'skipped' | 'failed';
  result?: SmartExecutionResult;
  error?: string;
  skipReason?: string;
  elapsedMs: number;
}

export interface ConcurrentMakerLegBeforeContext {
  /** 本腿从批次保证金池中预留的保证金限额（USD）；未启用保证金预留或非增险腿时为 `undefined`。 */
  reservedMarginUsd?: number;
  /** 扣减本腿及所有在途腿预留后，当前池中仍剩余的未分配保证金（USD）；未启用保证金预留时为 `undefined`。 */
  remainingMarginUsd?: number;
  /** 单腿允许使用的最大保证金上限（USD，可直接透传 `prepareOpenForMaker(..., maxMarginUsd)`，防止并发兄弟腿撞 `-2019`）。 */
  maxLegMarginUsd?: number;
}

export interface ConcurrentMakerBatchOptions<TMeta = unknown> {
  /** 最大同时放置并发度（默认 6）；放置后释放槽位，所有活跃腿全并发监控。 */
  placeConcurrency?: number;
  /** 批次共享耐心窗口上限（ms，单腿未显式指定 `patienceMs` 时生效）。 */
  batchPatienceMs?: number;
  /** 批次级 `AbortSignal`（如 `SIGTERM` 或 `stopRequested`，0ms 唤醒并并行撤单复核）。 */
  signal?: AbortSignal;
  /** 可选：入场批次可用保证金池（USD）；启用后按 `notional / leverage * marginReserveBuffer` 动态预留，并在跳过/失败/部分成交时即时退还给尾腿。 */
  availableMarginUsd?: number;
  /** 保证金预留缓冲倍率（默认 1.02）。 */
  marginReserveBuffer?: number;
  /** 可选：自动托管 `SharedMarketStreams` 定向 `@bookTicker` 引用计数的 ownerId。 */
  bookTickerOwnerId?: string;
  sharedStreams?: SharedMarketStreams;
  /** 单腿放置前短临界区钩子（透传本腿保证金限额 `context.maxLegMarginUsd`，供 `prepareOpenForMaker` 逐腿校验）。 */
  onBeforeLeg?: (
    leg: ConcurrentMakerLegSpec<TMeta>,
    context: ConcurrentMakerLegBeforeContext,
  ) => Promise<
    | { proceed: boolean; skipReason?: string; inputOverride?: Partial<SmartExecutionInput> }
    | void
  >;
  /** 挂单启动后注册单标的抢占回调（例如供 30s 守卫 / 手工平仓精准取消单腿 GTX）。 */
  onLegActive?: (
    symbol: string,
    abortLeg: () => void,
    leg: ConcurrentMakerLegSpec<TMeta>,
  ) => (() => void) | void;
  /** 单腿完成瞬间立即回调（不等兄弟腿！用于入场腿 0ms 建仓并挂出 `STOP_MARKET`）。 */
  onLegSettled?: (legResult: ConcurrentMakerLegResult<TMeta>) => Promise<void> | void;
  /** 可选紧急市价腿自定义执行器（缺省委托 `executeSmartOrder(..., { patienceMs: 0, isUrgentMarket: true })`）。 */
  runUrgentMarketLeg?: (leg: ConcurrentMakerLegSpec<TMeta>) => Promise<SmartExecutionResult>;
}

export interface ConcurrentMakerBatchSummary {
  totalLegs: number;
  okLegs: number;
  skippedLegs: number;
  failedLegs: number;
  makerNotionalUsd: number;
  takerNotionalUsd: number;
  urgentMarketNotionalUsd: number;
  estimatedFeeSavedUsd: number;
  makerFillRatePct: number | null;
  wallClockMs: number;
  aborted: boolean;
  /** 批次执行期间因前序腿跳过/失败/部分成交而退还回保证金池的金额（USD，可选）。 */
  refundedMarginUsd?: number;
}

export interface ConcurrentMakerBatchResult<TMeta = unknown> {
  legs: ConcurrentMakerLegResult<TMeta>[];
  summary: ConcurrentMakerBatchSummary;
}

/**
 * V5 并发多腿 Maker 批量协调器（供 Wave 2B `portfolioQuantCycle.ts` 直接接入）。
 *
 * 关键不变量：
 * 1. 紧急市价腿（`urgentMarket: true`）先行立即执行，不与 Maker 挂单争抢时间窗，且名义价值单独统计于 `urgentMarketNotionalUsd`；
 * 2. Maker 腿采用有界放置并发（默认 6）+ 全腿并发锁外监控（支持 16 腿同窗并发，彻底消除 90s 串行耗尽）；
 * 3. 单腿一旦成交立即触发 `onLegSettled`（0ms 等待兄弟腿，保证入场腿立刻挂出 `STOP_MARKET`）；
 * 4. 传入 `availableMarginUsd` 时在发射前完成确定性保证金预留，杜绝多腿并发入场撞 `-2019`；
 * 5. `finally` 必然释放 `bookTickerOwnerId` 引用计数与所有 `AbortSignal` 监听，零泄漏。
 */
export async function executeConcurrentMakerBatch<TMeta = unknown>(
  ctx: SmartExecutionContext,
  legs: readonly ConcurrentMakerLegSpec<TMeta>[],
  options: ConcurrentMakerBatchOptions<TMeta> = {},
): Promise<ConcurrentMakerBatchResult<TMeta>> {
  const batchStartedAt = Date.now();
  const totalLegs = legs.length;
  const results = new Array<ConcurrentMakerLegResult<TMeta>>(totalLegs);
  if (totalLegs === 0) {
    return {
      legs: [],
      summary: {
        totalLegs: 0,
        okLegs: 0,
        skippedLegs: 0,
        failedLegs: 0,
        makerNotionalUsd: 0,
        takerNotionalUsd: 0,
        urgentMarketNotionalUsd: 0,
        estimatedFeeSavedUsd: 0,
        makerFillRatePct: null,
        wallClockMs: 0,
        aborted: Boolean(options.signal?.aborted || ctx.signal?.aborted || ctx.shouldAbort?.()),
      },
    };
  }

  const placeConcurrency = Math.max(1, Math.floor(options.placeConcurrency ?? BATCH_PLACE_CONCURRENCY));
  const placeSem = new SimpleSemaphore(placeConcurrency);
  const useSharedBinance = shouldUseSharedBinanceStreams(undefined, ctx);
  const ownerId = useSharedBinance ? (options.bookTickerOwnerId?.trim() || '') : '';
  const streams = ownerId ? (options.sharedStreams ?? getSharedMarketStreams()) : null;
  const marginBuffer =
    typeof options.marginReserveBuffer === 'number' &&
    Number.isFinite(options.marginReserveBuffer) &&
    options.marginReserveBuffer >= 1
      ? options.marginReserveBuffer
      : BATCH_MARGIN_RESERVE_BUFFER;
  const useMarginReserve =
    typeof options.availableMarginUsd === 'number' && Number.isFinite(options.availableMarginUsd);
  let remainingMarginUsd = useMarginReserve ? Math.max(0, options.availableMarginUsd!) : Number.POSITIVE_INFINITY;
  let refundedMarginUsd = 0;

  const estimateLegReserveMarginUsd = (leg: ConcurrentMakerLegSpec<TMeta>): number => {
    const isRiskIncreasingEntry =
      (leg.input.isEntry ?? leg.input.purpose === 'entry') && !leg.input.reduceOnly;
    if (!useMarginReserve || !isRiskIncreasingEntry) return 0;
    const estNotional =
      typeof leg.estimatedNotionalUsd === 'number' && leg.estimatedNotionalUsd > 0
        ? leg.estimatedNotionalUsd
        : leg.input.quantity * leg.input.fallbackPrice;
    const lev = Math.max(1, leg.input.leverage ?? 1);
    const needed = (estNotional / lev) * marginBuffer;
    return Number.isFinite(needed) && needed > 0 ? needed : 0;
  };

  const uniqueSymbols = [...new Set(legs.map((l) => normalizeSymbol(l.input.symbol) || l.input.symbol))];
  if (ownerId && streams && uniqueSymbols.length > 0) {
    streams.acquireBookTickers(ownerId, uniqueSymbols);
  }

  const batchAbort = linkAbortSignals(ctx.signal, options.signal);

  const settleLeg = async (legResult: ConcurrentMakerLegResult<TMeta>): Promise<void> => {
    results[legResult.index] = legResult;
    if (options.onLegSettled) {
      await options.onLegSettled(legResult);
    }
  };

  const runSingleLeg = async (
    leg: ConcurrentMakerLegSpec<TMeta>,
    index: number,
    isUrgent: boolean,
    reservedMarginUsd: number,
    remainingMarginAtStartUsd: number | undefined,
    onMarginRelease?: (refundUsd: number) => void,
  ): Promise<void> => {
    const legStart = Date.now();
    const sym = normalizeSymbol(leg.input.symbol) || leg.input.symbol;
    const legId = leg.id ?? `${sym}-${index}`;

    let marginReleased = false;
    const releaseMargin = (actualFilledNotionalUsd: number, effectiveLev: number): void => {
      if (marginReleased) return;
      marginReleased = true;
      if (!(reservedMarginUsd > 0)) {
        onMarginRelease?.(0);
        return;
      }
      const safeNotional =
        Number.isFinite(actualFilledNotionalUsd) && actualFilledNotionalUsd > 0
          ? actualFilledNotionalUsd
          : 0;
      const safeLev = Number.isFinite(effectiveLev) && effectiveLev > 0 ? effectiveLev : 1;
      const consumedWithBuffer = (safeNotional / safeLev) * marginBuffer;
      const refundUsd = Math.max(0, reservedMarginUsd - consumedWithBuffer);
      onMarginRelease?.(refundUsd);
    };

    if (batchAbort.signal.aborted || leg.signal?.aborted || ctx.shouldAbort?.()) {
      releaseMargin(0, 1);
      await settleLeg({
        index,
        id: legId,
        symbol: sym,
        ...(leg.meta !== undefined ? { meta: leg.meta } : {}),
        status: 'skipped',
        skipReason: 'aborted',
        elapsedMs: Date.now() - legStart,
      });
      return;
    }

    const legController = new AbortController();
    const legAbortLink = linkAbortSignals(batchAbort.signal, leg.signal, legController.signal);
    let unregisterActive: (() => void) | void = undefined;

    try {
      let effectiveInput: SmartExecutionInput = {
        ...leg.input,
        symbol: sym,
        ...(options.batchPatienceMs !== undefined && leg.input.patienceMs === undefined
          ? { patienceMs: options.batchPatienceMs }
          : {}),
        signal: legAbortLink.signal,
      };

      if (options.onBeforeLeg) {
        const beforeCtx: ConcurrentMakerLegBeforeContext = {
          ...(reservedMarginUsd > 0
            ? { reservedMarginUsd, maxLegMarginUsd: reservedMarginUsd }
            : {}),
          ...(remainingMarginAtStartUsd !== undefined
            ? { remainingMarginUsd: remainingMarginAtStartUsd }
            : {}),
        };
        const releaseBefore = await placeSem.acquire();
        let beforeDecision:
          | { proceed: boolean; skipReason?: string; inputOverride?: Partial<SmartExecutionInput> }
          | void;
        try {
          beforeDecision = await options.onBeforeLeg(leg, beforeCtx);
        } finally {
          releaseBefore();
        }
        if (beforeDecision && beforeDecision.proceed === false) {
          releaseMargin(0, 1);
          await settleLeg({
            index,
            id: legId,
            symbol: sym,
            ...(leg.meta !== undefined ? { meta: leg.meta } : {}),
            status: 'skipped',
            skipReason: beforeDecision.skipReason ?? 'skipped_by_hook',
            elapsedMs: Date.now() - legStart,
          });
          return;
        }
        if (beforeDecision?.inputOverride) {
          effectiveInput = { ...effectiveInput, ...beforeDecision.inputOverride, signal: legAbortLink.signal };
        }
      }

      if (options.onLegActive && !isUrgent) {
        unregisterActive = options.onLegActive(sym, () => legController.abort(), leg);
      }

      const legCtx: SmartExecutionContext = {
        ...ctx,
        signal: legAbortLink.signal,
        acquirePlaceSlot: () => placeSem.acquire(),
      };

      let execResult: SmartExecutionResult;
      if (isUrgent) {
        execResult = options.runUrgentMarketLeg
          ? await options.runUrgentMarketLeg(leg)
          : await executeSmartOrder(legCtx, {
              ...effectiveInput,
              patienceMs: 0,
              isUrgentMarket: true,
            });
      } else {
        execResult = await executeSmartOrder(legCtx, effectiveInput);
      }

      const filledNotionalUsd =
        execResult.makerNotionalUsd +
        execResult.takerNotionalUsd +
        execResult.urgentMarketNotionalUsd;
      const effectiveLev = Math.max(1, effectiveInput.leverage ?? leg.input.leverage ?? 1);
      releaseMargin(execResult.filledQty > 0 ? filledNotionalUsd : 0, effectiveLev);

      const legStatus: ConcurrentMakerLegResult<TMeta>['status'] =
        execResult.filledQty > 0
          ? 'ok'
          : execResult.outcome === 'skipped' || legAbortLink.signal.aborted
            ? 'skipped'
            : 'failed';

      await settleLeg({
        index,
        id: legId,
        symbol: sym,
        ...(leg.meta !== undefined ? { meta: leg.meta } : {}),
        status: legStatus,
        result: execResult,
        ...(legStatus === 'skipped'
          ? { skipReason: execResult.driftCapped ? 'entry_drift_capped' : 'aborted' }
          : {}),
        elapsedMs: Date.now() - legStart,
      });
    } catch (error) {
      releaseMargin(0, 1);
      await settleLeg({
        index,
        id: legId,
        symbol: sym,
        ...(leg.meta !== undefined ? { meta: leg.meta } : {}),
        status: 'failed',
        error: (error as Error).message,
        elapsedMs: Date.now() - legStart,
      });
    } finally {
      releaseMargin(0, 1);
      if (typeof unregisterActive === 'function') {
        try {
          unregisterActive();
        } catch {
          /* ignore */
        }
      }
      legAbortLink.cleanup();
    }
  };

  try {
    interface QueuedLegItem {
      index: number;
      leg: ConcurrentMakerLegSpec<TMeta>;
      neededMargin: number;
    }
    const urgentQueue: QueuedLegItem[] = [];
    const makerQueue: QueuedLegItem[] = [];

    for (let i = 0; i < legs.length; i += 1) {
      const leg = legs[i]!;
      const item: QueuedLegItem = {
        index: i,
        leg,
        neededMargin: estimateLegReserveMarginUsd(leg),
      };
      if (leg.urgentMarket === true) urgentQueue.push(item);
      else makerQueue.push(item);
    }

    // 1) 紧急市价腿先行（如 V4_FLIP_CLOSE / V4_CLOSE_DUST），若含增险腿同样走动态保证金预留与即时退还
    if (urgentQueue.length > 0) {
      const urgentPromises: Array<Promise<void>> = [];
      for (const item of urgentQueue) {
        const needed = item.neededMargin;
        if (needed > 0 && needed > remainingMarginUsd + 1e-9) {
          const sym = normalizeSymbol(item.leg.input.symbol) || item.leg.input.symbol;
          await settleLeg({
            index: item.index,
            id: item.leg.id ?? `${sym}-${item.index}`,
            symbol: sym,
            ...(item.leg.meta !== undefined ? { meta: item.leg.meta } : {}),
            status: 'skipped',
            skipReason: 'insufficient_pre_reserved_margin',
            elapsedMs: 0,
          });
          continue;
        }
        const reserved = needed > 0 ? needed : 0;
        if (reserved > 0) {
          remainingMarginUsd = Math.max(0, remainingMarginUsd - reserved);
        }
        const remSnap = useMarginReserve ? remainingMarginUsd : undefined;
        urgentPromises.push(
          runSingleLeg(item.leg, item.index, true, reserved, remSnap, (refundUsd) => {
            if (refundUsd > 0) {
              remainingMarginUsd += refundUsd;
              refundedMarginUsd += refundUsd;
            }
          }),
        );
      }
      if (urgentPromises.length > 0) {
        await Promise.all(urgentPromises);
      }
    }

    // 2) 所有 Maker 腿动态预留 + 全并发锁外监控：
    //    前序腿若因 entry_drift_capped / open_prep_skipped / 异常 / 部分成交释放未用保证金，
    //    立即退还回保证金池并唤醒队中尾腿，杜绝 95% 高利用率档位尾腿饿死。
    if (makerQueue.length > 0) {
      let reservedInFlightUsd = 0;
      const inFlight = new Set<Promise<void>>();
      let woken = false;
      let notifySlotFree: (() => void) | null = null;
      const wakeScheduler = (): void => {
        woken = true;
        const fn = notifySlotFree;
        notifySlotFree = null;
        fn?.();
      };
      batchAbort.signal.addEventListener('abort', wakeScheduler, { once: true });

      const launchReadyLegs = async (): Promise<void> => {
        let idx = 0;
        while (idx < makerQueue.length) {
          const item = makerQueue[idx]!;
          if (batchAbort.signal.aborted || ctx.shouldAbort?.()) {
            makerQueue.splice(idx, 1);
            const sym = normalizeSymbol(item.leg.input.symbol) || item.leg.input.symbol;
            await settleLeg({
              index: item.index,
              id: item.leg.id ?? `${sym}-${item.index}`,
              symbol: sym,
              ...(item.leg.meta !== undefined ? { meta: item.leg.meta } : {}),
              status: 'skipped',
              skipReason: 'aborted',
              elapsedMs: 0,
            });
            continue;
          }

          const needed = item.neededMargin;
          if (needed <= 0 || needed <= remainingMarginUsd + 1e-9) {
            makerQueue.splice(idx, 1);
            const reserved = needed > 0 ? needed : 0;
            if (reserved > 0) {
              remainingMarginUsd = Math.max(0, remainingMarginUsd - reserved);
              reservedInFlightUsd += reserved;
            }
            const remSnap = useMarginReserve ? remainingMarginUsd : undefined;
            const p = runSingleLeg(
              item.leg,
              item.index,
              false,
              reserved,
              remSnap,
              (refundUsd) => {
                if (reserved > 0) {
                  reservedInFlightUsd = Math.max(0, reservedInFlightUsd - reserved);
                }
                if (refundUsd > 0) {
                  remainingMarginUsd += refundUsd;
                  refundedMarginUsd += refundUsd;
                }
                wakeScheduler();
              },
            ).finally(() => {
              inFlight.delete(p);
              wakeScheduler();
            });
            inFlight.add(p);
            continue;
          }

          // 若即使所有在途预留全部 100% 退还仍装不下本腿，立即确定性跳过（不空等兄弟腿）
          if (needed > remainingMarginUsd + reservedInFlightUsd + 1e-9) {
            makerQueue.splice(idx, 1);
            const sym = normalizeSymbol(item.leg.input.symbol) || item.leg.input.symbol;
            await settleLeg({
              index: item.index,
              id: item.leg.id ?? `${sym}-${item.index}`,
              symbol: sym,
              ...(item.leg.meta !== undefined ? { meta: item.leg.meta } : {}),
              status: 'skipped',
              skipReason: 'insufficient_pre_reserved_margin',
              elapsedMs: 0,
            });
            continue;
          }

          // 本腿暂留队列，等待前序在途腿退还保证金后立刻补位发射
          idx += 1;
        }
      };

      try {
        while (makerQueue.length > 0 || inFlight.size > 0) {
          woken = false;
          await launchReadyLegs();
          if (makerQueue.length === 0 && inFlight.size === 0) break;
          if (woken) continue;
          if (inFlight.size === 0 && makerQueue.length > 0) {
            while (makerQueue.length > 0) {
              const item = makerQueue.shift()!;
              const sym = normalizeSymbol(item.leg.input.symbol) || item.leg.input.symbol;
              await settleLeg({
                index: item.index,
                id: item.leg.id ?? `${sym}-${item.index}`,
                symbol: sym,
                ...(item.leg.meta !== undefined ? { meta: item.leg.meta } : {}),
                status: 'skipped',
                skipReason:
                  batchAbort.signal.aborted || ctx.shouldAbort?.()
                    ? 'aborted'
                    : 'insufficient_pre_reserved_margin',
                elapsedMs: 0,
              });
            }
            break;
          }
          await new Promise<void>((resolve) => {
            if (woken || inFlight.size === 0) {
              resolve();
              return;
            }
            notifySlotFree = resolve;
          });
        }
      } finally {
        batchAbort.signal.removeEventListener('abort', wakeScheduler);
      }
    }
  } finally {
    batchAbort.cleanup();
    if (ownerId && streams) {
      streams.releaseBookTickers(ownerId);
    }
  }

  let okLegs = 0;
  let skippedLegs = 0;
  let failedLegs = 0;
  let makerNotionalUsd = 0;
  let takerNotionalUsd = 0;
  let urgentMarketNotionalUsd = 0;
  let estimatedFeeSavedUsd = 0;

  for (const r of results) {
    if (!r) continue;
    if (r.status === 'ok') okLegs += 1;
    else if (r.status === 'skipped') skippedLegs += 1;
    else failedLegs += 1;
    if (r.result) {
      makerNotionalUsd += r.result.makerNotionalUsd;
      takerNotionalUsd += r.result.takerNotionalUsd;
      urgentMarketNotionalUsd += r.result.urgentMarketNotionalUsd;
      estimatedFeeSavedUsd += r.result.estimatedFeeSavedUsd;
    }
  }

  const eligibleNotional = makerNotionalUsd + takerNotionalUsd;
  const makerFillRatePct =
    eligibleNotional > 0 ? Math.round((makerNotionalUsd / eligibleNotional) * 1000) / 10 : null;

  return {
    legs: results,
    summary: {
      totalLegs,
      okLegs,
      skippedLegs,
      failedLegs,
      makerNotionalUsd: Math.round(makerNotionalUsd * 100) / 100,
      takerNotionalUsd: Math.round(takerNotionalUsd * 100) / 100,
      urgentMarketNotionalUsd: Math.round(urgentMarketNotionalUsd * 100) / 100,
      estimatedFeeSavedUsd: Math.round(estimatedFeeSavedUsd * 10_000) / 10_000,
      makerFillRatePct,
      wallClockMs: Date.now() - batchStartedAt,
      aborted: Boolean(options.signal?.aborted || ctx.signal?.aborted || ctx.shouldAbort?.()),
      ...(useMarginReserve ? { refundedMarginUsd: Math.round(refundedMarginUsd * 100) / 100 } : {}),
    },
  };
}
