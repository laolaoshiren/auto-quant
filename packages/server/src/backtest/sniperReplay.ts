/**
 * 动量狙击（`momentum_sniper` · v2.0）严格零前视 15m 多宇宙离线回测与消融验证引擎
 * (`packages/server/src/backtest/sniperReplay.ts`)
 *
 * 设计铁律：
 *   1. **严格零前视（Zero-Lookahead）**：逐根已收盘 15m K 线向前推进，t 时刻仅可见
 *      `closeTime <= t` 的 15m K 线与由其增量因果聚合出的 `1h / 4h / 1d` K 线、以及
 *      `fundingTime <= t` 的真实历史资金费；任意截断时刻 `T` 前后的逐根信号/成交/净值差恒为 `0`。
 *   2. **零影子公式**：直接复用生产纯函数 `evaluateSniperStage1`、`evaluateSniperStage2`、
 *      `buildSniperBtcContext`、`evaluateSniperMicrostructurePure`、`computeAlignedReturnCorrelation`、
 *      `auditSniperTicket`、`reconcileSniperCooldownFromTrades`、`computeSniperPositionActiveHeatUsd`。
 *   3. **保守撮合与真实成本闭环**：同根 15m K 线既穿 SL 又穿 TP 时强制先判止损；精确扣双边手续费
 *      （支持对比 Taker 5bp vs 原生 Maker GTX TP1/TP2 2bp）、入场滑点（默认 3bp）与实盘止损滑点（默认 12bp），
 *      并按 8h 结算点精确计提资金费现金流。
 */

import {
  MOMENTUM_SNIPER_PROFILES,
  normalizeSymbol,
  type Kline,
  type ManagedRiskProfileId,
  type MomentumSniperProfileSpec,
  type PositionSide,
  type SniperPositionStage,
} from '@aq/shared';
import { netPnlOf } from '../binance/income.js';
import {
  SNIPER_EXCLUDED_SYMBOLS,
  auditSniperTicket,
  buildSniperBtcContext,
  computeAlignedReturnCorrelation,
  computeSniperPositionActiveHeatUsd,
  evaluateSniperMicrostructurePure,
  evaluateSniperStalePositionDecay,
  evaluateSniperStage1,
  evaluateSniperStage2,
  radarThresholdsFromProfile,
  reconcileSniperCooldownFromTrades,
  roundToStep,
  sniperAtrPct,
  sniperEfficiency,
  type SniperBtcContext,
  type SniperMicrostructureGateOptions,
  type SniperRadarFeatureOptions,
  type SniperRadarHit,
} from '../sniper/index.js';

export interface SniperReplayFundingPoint {
  fundingTime: number;
  fundingRate: number;
}

export interface SniperReplaySymbolSeries {
  symbol: string;
  /** 按 `openTime` 升序排列的已收盘 15m K 线。 */
  klines15m: readonly Kline[];
  /** 可选：真实 8h 资金费率历史序列（按 `fundingTime` 升序）。 */
  fundingSeries?: readonly SniperReplayFundingPoint[];
  /** 仅作为 BTC 宏观基准（不参与开仓，用于纯山寨未见宇宙 OOS 测试）。 */
  benchmarkOnly?: boolean;
  tickSize?: number;
  stepSize?: number;
  minQty?: number;
  minNotional?: number;
  maxLeverage?: number;
}

export interface SniperReplayDataset {
  label: string;
  symbols: readonly SniperReplaySymbolSeries[];
}

export type SniperReplayRegime = 'trend' | 'chop' | 'crash_vol';

export interface SniperReplayConfig {
  id: string;
  name: string;
  profileId?: ManagedRiskProfileId;
  initialEquity?: number;
  /** 默认 3 bps 入场滑点。 */
  entrySlippageBps?: number;
  /** 默认 12 bps 止损滑点（对齐 #313 模拟盘/实盘统计）。 */
  stopSlippageBps?: number;
  /** 默认 5 bps Taker 费率。 */
  takerFeeRate?: number;
  /** 默认 2 bps Maker 费率。 */
  makerFeeRate?: number;
  /** 是否模拟原生 `LIMIT GTX` Maker TP1（2bp 费率）。 */
  makerTp1?: boolean;
  /** 是否模拟原生 `LIMIT` Maker TP2（2bp 费率）。 */
  makerTp2?: boolean;
  /** 同币平仓后冷却分钟数（默认 45m，与生产 `buildMomentumSniperDefaultConfig` 一致）。 */
  reentryCooldownMinutes?: number;
  /** 预热根数（默认 400 根 15m = ~4.2 天，足够 4H EMA21 + 1H ATR14 充分预热）。 */
  warmupBars15m?: number;
  /** 可选：评测起点时间戳（ms，严格截断之前仅预热不开仓）。 */
  evaluationStartMs?: number;
  /** 可选：评测截止时间戳（ms，严格不读取未来数据）。 */
  evaluationEndMs?: number;
  /** 可选：雷达阈值覆盖（如 `minEff1h` / `minVol24hM`）。 */
  minVol24hMOverride?: number;
  minEff1hOverride?: number;
  /** H1 消融开关（直接透传至生产 `evaluateSniperStage1/2`）。 */
  radarOptions?: SniperRadarFeatureOptions;
  /** H2 消融开关（直接透传至生产 `evaluateSniperMicrostructurePure`）。 */
  microGates?: Omit<SniperMicrostructureGateOptions, 'k1d' | 'estSlPct'>;
  /** H2：BTC 低效震荡（`bias4h === 'M'` 且 `|eff4h| < btcChopEffThreshold`）时最大并发持仓上限（0=不限）。 */
  btcChopMaxPositions?: number;
  btcChopEffThreshold?: number;
  /** H2：同向已持仓 48×15m 相关性去重阈值（例如 `0.80`；0=关闭）。 */
  maxSameDirCorrelation?: number;
  /** H3：TP1 R 倍数覆盖（例如 `1.15 / 1.28 / 1.40`）。 */
  tp1ROverride?: number;
  /** H3：TP2 R 倍数覆盖（默认沿用 profile `3.18`）。 */
  tp2ROverride?: number;
  /** H3：长横盘时间衰减保护（小时，0=关闭；仅对仍处 INITIAL 且最高 MFE < timeDecayMinMfeR 生效）。 */
  timeDecayHours?: number;
  timeDecayMinMfeR?: number;
  timeDecayAction?: 'tighten_sl' | 'reduce_half' | 'close';
  /** `timeDecayAction === 'tighten_sl'` 时收紧至距离入场多少 R（默认 0.50R）。 */
  timeDecaySlR?: number;
  /** 是否保留逐根净值曲线（用于单测验证，批跑消融默认关闭以省内存）。 */
  recordEquityCurve?: boolean;
}

export interface SniperReplayTrade {
  id: number;
  symbol: string;
  side: PositionSide;
  openedAtMs: number;
  closedAtMs: number;
  holdHours: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  leverage: number;
  grossPnl: number;
  fee: number;
  fundingFee: number;
  netPnl: number;
  closeReason: 'stop_loss' | 'take_profit' | 'manual_partial' | 'time_stop' | 'end_of_data';
  stageAtClose: SniperPositionStage;
  initialRiskUsd: number;
  peakMfeR: number;
  worstMaeR: number;
  regime: SniperReplayRegime;
}

export interface SniperReplayRegimeBreakdown {
  regime: SniperReplayRegime;
  roundTrips: number;
  wins: number;
  winRatePct: number;
  netPnlUsd: number;
  profitFactor: number;
  avgR: number;
}

export interface SniperReplayResult {
  configId: string;
  configName: string;
  datasetLabel: string;
  initialEquity: number;
  finalEquity: number;
  netReturnPct: number;
  netPnlUsd: number;
  grossPnlUsd: number;
  totalFeesUsd: number;
  totalFundingUsd: number;
  feeDragPct: number;
  maxDrawdownPct: number;
  sharpeRatio: number;
  roundTrips: number;
  winRatePct: number;
  profitFactor: number;
  payoffRatio: number;
  avgWinUsd: number;
  avgLossUsd: number;
  expectancyR: number;
  tp1HitCount: number;
  tp1ConversionPct: number;
  shelf2HitCount: number;
  tp2GrandSlamCount: number;
  cooldownEntries: number;
  totalRadarHits: number;
  microRejected: number;
  corrRejected: number;
  auditRejected: number;
  avgHoldHours: number;
  regimeBreakdown: SniperReplayRegimeBreakdown[];
  trades: SniperReplayTrade[];
  equityCurve?: Array<{ timeMs: number; equity: number }>;
}

const HOUR_MS = 3_600_000;
const FOUR_HOUR_MS = 4 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;

/** O(1) 严格因果多周期聚合缓冲（每推入一根 15m 已收盘 K 线，零前视维护 1h/4h/1d 尾部序列）。 */
class CausalTfAggregator {
  private readonly closed: Kline[] = [];
  private forming: Kline | null = null;
  private readonly maxClosed: number;

  constructor(
    private readonly tfMs: number,
    maxClosed = 70,
  ) {
    this.maxClosed = maxClosed;
  }

  push(bar15m: Kline): void {
    const bucketOpen = Math.floor(bar15m.openTime / this.tfMs) * this.tfMs;
    if (this.forming && this.forming.openTime === bucketOpen) {
      if (bar15m.high > this.forming.high) this.forming.high = bar15m.high;
      if (bar15m.low < this.forming.low) this.forming.low = bar15m.low;
      this.forming.close = bar15m.close;
      this.forming.closeTime = bar15m.closeTime;
      this.forming.volume += bar15m.volume;
      this.forming.quoteVolume += bar15m.quoteVolume;
      this.forming.trades += bar15m.trades;
      this.forming.takerBuyBase += bar15m.takerBuyBase;
      this.forming.takerBuyQuote += bar15m.takerBuyQuote;
      return;
    }
    if (this.forming) {
      this.closed.push(this.forming);
      if (this.closed.length > this.maxClosed) {
        this.closed.splice(0, this.closed.length - this.maxClosed);
      }
    }
    this.forming = {
      openTime: bucketOpen,
      closeTime: bar15m.closeTime,
      open: bar15m.open,
      high: bar15m.high,
      low: bar15m.low,
      close: bar15m.close,
      volume: bar15m.volume,
      quoteVolume: bar15m.quoteVolume,
      trades: bar15m.trades,
      takerBuyBase: bar15m.takerBuyBase,
      takerBuyQuote: bar15m.takerBuyQuote,
    };
  }

  snapshot(): Kline[] {
    if (!this.forming) return [];
    const out = this.closed.slice(-64);
    out.push({ ...this.forming });
    return out;
  }
}

interface SymbolRuntime {
  spec: SniperReplaySymbolSeries;
  symbol: string;
  barMap: Map<number, Kline>;
  k15mWindow: Kline[];
  agg1h: CausalTfAggregator;
  agg4h: CausalTfAggregator;
  agg1d: CausalTfAggregator;
  fundingSeries: readonly SniperReplayFundingPoint[];
  fundingIdx: number;
  lastFundingRate: number;
  rollingVol96: number;
  volQueue: number[];
  lastClose: number;
}

interface OpenSimPosition {
  symbol: string;
  side: PositionSide;
  stage: SniperPositionStage;
  entryPrice: number;
  initialQty: number;
  currentQty: number;
  tp1Qty: number;
  leverage: number;
  initialSl: number;
  currentSl: number;
  bePlusSl: number;
  tp1Price: number;
  shelf2Trigger: number;
  tp2Price: number;
  initialRiskUsd: number;
  entryFeeAllocatedRemaining: number;
  openedAtMs: number;
  accruedFundingUsd: number;
  peakMfeR: number;
  worstMaeR: number;
  timeDecayed: boolean;
  regime: SniperReplayRegime;
}

function classifyBtcRegimeAtBar(
  btcContext: SniperBtcContext | null,
  btc1h: readonly Kline[],
  btc4h: readonly Kline[],
): SniperReplayRegime {
  if (!btcContext) return 'chop';
  const atr1h = btc1h.length >= 15 ? sniperAtrPct(btc1h, 14) : 0;
  let chg24h = 0;
  if (btc1h.length >= 25) {
    const ref = btc1h[btc1h.length - 25]!.close;
    if (ref > 0 && btcContext.price > 0) chg24h = ((btcContext.price - ref) / ref) * 100;
  }
  if (atr1h >= 1.25 || Math.abs(chg24h) >= 4.0) return 'crash_vol';
  const eff4h = btc4h.length >= 4 ? Math.abs(sniperEfficiency(btc4h, 12)) : 0;
  if (btcContext.bias4h !== 'M' && eff4h >= 0.3) return 'trend';
  return 'chop';
}

function applySlippage(price: number, side: 'BUY' | 'SELL', bps: number): number {
  const factor = bps / 10_000;
  return side === 'BUY' ? price * (1 + factor) : price * (1 - factor);
}

/**
 * 运行一次严格零前视 15m 多宇宙动量狙击离线回测。
 */
export function runSniperReplay(
  dataset: SniperReplayDataset,
  config: SniperReplayConfig,
): SniperReplayResult {
  const baseProfile = MOMENTUM_SNIPER_PROFILES[config.profileId ?? 'balanced'];
  const profile: MomentumSniperProfileSpec = {
    ...baseProfile,
    ...(config.minVol24hMOverride !== undefined ? { minVol24hM: config.minVol24hMOverride } : {}),
    ...(config.minEff1hOverride !== undefined ? { minEff1h: config.minEff1hOverride } : {}),
    ...(config.tp1ROverride !== undefined ? { tp1R: config.tp1ROverride } : {}),
    ...(config.tp2ROverride !== undefined ? { tp2R: config.tp2ROverride } : {}),
  };

  const initialEquity = config.initialEquity ?? 300;
  const entrySlipBps = config.entrySlippageBps ?? 3;
  const stopSlipBps = config.stopSlippageBps ?? 12;
  const takerFee = config.takerFeeRate ?? 0.0005;
  const makerFee = config.makerFeeRate ?? 0.0002;
  const tp1FeeRate = config.makerTp1 ? makerFee : takerFee;
  const tp2FeeRate = config.makerTp2 ? makerFee : takerFee;
  const reentryCooldownMs = (config.reentryCooldownMinutes ?? 45) * 60_000;
  const warmupBars = config.warmupBars15m ?? 400;
  const thresholds = radarThresholdsFromProfile(profile);

  // 1. 构建全宇宙唯一时间轴（严格截断在 evaluationEndMs 之前）
  const timeSet = new Set<number>();
  const runtimes = new Map<string, SymbolRuntime>();
  for (const s of dataset.symbols) {
    const sym = normalizeSymbol(s.symbol);
    if (!sym) continue;
    const barMap = new Map<number, Kline>();
    for (const k of s.klines15m) {
      if (config.evaluationEndMs !== undefined && k.closeTime > config.evaluationEndMs) break;
      barMap.set(k.openTime, k);
      timeSet.add(k.openTime);
    }
    const sortedFunding = [...(s.fundingSeries ?? [])].sort((a, b) => a.fundingTime - b.fundingTime);
    runtimes.set(sym, {
      spec: s,
      symbol: sym,
      barMap,
      k15mWindow: [],
      agg1h: new CausalTfAggregator(HOUR_MS, 70),
      agg4h: new CausalTfAggregator(FOUR_HOUR_MS, 70),
      agg1d: new CausalTfAggregator(DAY_MS, 35),
      fundingSeries: sortedFunding,
      fundingIdx: 0,
      lastFundingRate: 0,
      rollingVol96: 0,
      volQueue: [],
      lastClose: 0,
    });
  }

  const timeline = [...timeSet].sort((a, b) => a - b);
  let walletBalance = initialEquity;
  const openPositions = new Map<string, OpenSimPosition>();
  const cooldownUntilBySymbol = new Map<string, number>();
  const closedTrades: SniperReplayTrade[] = [];
  const tradeHistoryForRecon: Array<{
    symbol: string;
    openedAt: string;
    closedAt: string;
    netPnl: number;
    closeReason: string;
    entryPrice: number;
    quantity: number;
  }> = [];

  let tradeIdSeq = 1;
  let tp1HitCount = 0;
  let shelf2HitCount = 0;
  let tp2GrandSlamCount = 0;
  let cooldownEntries = 0;
  let totalRadarHits = 0;
  let microRejected = 0;
  let corrRejected = 0;
  let auditRejected = 0;

  let peakEquity = initialEquity;
  let maxDrawdownPct = 0;
  const dailyEquities: number[] = [initialEquity];
  let lastEquityDay = -1;
  const equityCurve: Array<{ timeMs: number; equity: number }> = [];
  let prevCloseTimeMs = 0;

  const computeCurrentEquity = (): number => {
    let uPnl = 0;
    let accruedFunding = 0;
    for (const pos of openPositions.values()) {
      const rt = runtimes.get(pos.symbol);
      const px = rt && rt.lastClose > 0 ? rt.lastClose : pos.entryPrice;
      uPnl += (pos.side === 'long' ? px - pos.entryPrice : pos.entryPrice - px) * pos.currentQty;
      accruedFunding += pos.accruedFundingUsd;
    }
    return walletBalance + uPnl + accruedFunding;
  };

  const bookTradeLeg = (
    pos: OpenSimPosition,
    qty: number,
    exitPrice: number,
    exitFeeRate: number,
    closeReason: SniperReplayTrade['closeReason'],
    closedAtMs: number,
    isFinal: boolean,
  ): void => {
    const ratio = pos.currentQty > 0 ? Math.min(1, qty / pos.currentQty) : 1;
    const allocEntryFee = isFinal
      ? pos.entryFeeAllocatedRemaining
      : pos.entryFeeAllocatedRemaining * ratio;
    pos.entryFeeAllocatedRemaining = Math.max(0, pos.entryFeeAllocatedRemaining - allocEntryFee);
    const exitFee = qty * exitPrice * exitFeeRate;
    const totalFee = allocEntryFee + exitFee;
    const grossPnl =
      (pos.side === 'long' ? exitPrice - pos.entryPrice : pos.entryPrice - exitPrice) * qty;
    const fundingShare = isFinal ? pos.accruedFundingUsd : 0;
    if (isFinal) pos.accruedFundingUsd = 0;
    const netPnl = netPnlOf({ grossPnl, fee: totalFee, fundingFee: fundingShare });

    // walletBalance tracks realized cash (entryFee was deducted on open or booked cleanly on close;
    // here we track walletBalance purely as initialEquity + sum(realized netPnl) so invariant is exact!)
    walletBalance += netPnl;

    const trade: SniperReplayTrade = {
      id: tradeIdSeq++,
      symbol: pos.symbol,
      side: pos.side,
      openedAtMs: pos.openedAtMs,
      closedAtMs,
      holdHours: Number(((closedAtMs - pos.openedAtMs) / HOUR_MS).toFixed(2)),
      entryPrice: pos.entryPrice,
      exitPrice,
      quantity: qty,
      leverage: pos.leverage,
      grossPnl,
      fee: totalFee,
      fundingFee: fundingShare,
      netPnl,
      closeReason,
      stageAtClose: pos.stage,
      initialRiskUsd: pos.initialRiskUsd,
      peakMfeR: Number(pos.peakMfeR.toFixed(2)),
      worstMaeR: Number(pos.worstMaeR.toFixed(2)),
      regime: pos.regime,
    };
    closedTrades.push(trade);
    tradeHistoryForRecon.push({
      symbol: pos.symbol,
      openedAt: new Date(pos.openedAtMs).toISOString(),
      closedAt: new Date(closedAtMs).toISOString(),
      netPnl,
      closeReason,
      entryPrice: pos.entryPrice,
      quantity: qty,
    });
  };

  for (let barIdx = 0; barIdx < timeline.length; barIdx += 1) {
    const openTime = timeline[barIdx]!;
    let barCloseTime = openTime + 15 * 60_000 - 1;

    // A. 推进全部标的最新一根 15m K 线，并收集跨过 (prevCloseTimeMs, barCloseTime] 的真实资金费
    const fundingCrossedBySymbol = new Map<string, number>();
    for (const rt of runtimes.values()) {
      const k = rt.barMap.get(openTime);
      if (!k) continue;
      if (k.closeTime > barCloseTime) barCloseTime = k.closeTime;
      rt.lastClose = k.close;
      rt.k15mWindow.push(k);
      if (rt.k15mWindow.length > 100) rt.k15mWindow.shift();
      rt.agg1h.push(k);
      rt.agg4h.push(k);
      rt.agg1d.push(k);

      rt.volQueue.push(k.quoteVolume);
      rt.rollingVol96 += k.quoteVolume;
      if (rt.volQueue.length > 96) {
        rt.rollingVol96 -= rt.volQueue.shift()!;
      }

      while (
        rt.fundingIdx < rt.fundingSeries.length &&
        rt.fundingSeries[rt.fundingIdx]!.fundingTime <= k.closeTime
      ) {
        const fp = rt.fundingSeries[rt.fundingIdx]!;
        rt.lastFundingRate = fp.fundingRate;
        if (prevCloseTimeMs > 0 && fp.fundingTime > prevCloseTimeMs) {
          fundingCrossedBySymbol.set(
            rt.symbol,
            (fundingCrossedBySymbol.get(rt.symbol) ?? 0) + fp.fundingRate,
          );
        }
        rt.fundingIdx += 1;
      }
    }

    // B. 持仓盘中撮合（保守顺序：先资金费 → 先止损 SL → TP1 45% + BE+ → Shelf2 锁 TP1 → TP2 → H3 时间衰减）
    for (const [sym, pos] of [...openPositions.entries()]) {
      const rt = runtimes.get(sym);
      const k = rt?.barMap.get(openTime);
      if (!k) continue;
      const isLong = pos.side === 'long';

      const crossedRate = fundingCrossedBySymbol.get(sym);
      if (crossedRate !== undefined && crossedRate !== 0) {
        const notionalNow = pos.currentQty * k.open;
        // 多头在正费率付息（负现金流），空头收息（正现金流）
        pos.accruedFundingUsd += isLong ? -notionalNow * crossedRate : notionalNow * crossedRate;
      }

      const slDistAbs = Math.abs(pos.entryPrice - pos.initialSl);
      if (slDistAbs > 0) {
        const fav = isLong ? k.high - pos.entryPrice : pos.entryPrice - k.low;
        const adv = isLong ? pos.entryPrice - k.low : k.high - pos.entryPrice;
        if (fav / slDistAbs > pos.peakMfeR) pos.peakMfeR = fav / slDistAbs;
        if (adv / slDistAbs > pos.worstMaeR) pos.worstMaeR = adv / slDistAbs;
      }

      // 1. 最保守先判止损
      const hitSl = isLong ? k.low <= pos.currentSl : k.high >= pos.currentSl;
      if (hitSl) {
        const exitPx = applySlippage(pos.currentSl, isLong ? 'SELL' : 'BUY', stopSlipBps);
        bookTradeLeg(pos, pos.currentQty, exitPx, takerFee, 'stop_loss', k.closeTime, true);
        openPositions.delete(sym);
        cooldownUntilBySymbol.set(sym, k.closeTime + reentryCooldownMs);
        continue;
      }

      // 2. Stage 1: INITIAL -> 触达 TP1 落袋 45% 转 BE+
      if (pos.stage === 'INITIAL') {
        const hitTp1 = isLong ? k.high >= pos.tp1Price : k.low <= pos.tp1Price;
        if (hitTp1) {
          if (pos.tp1Qty > 0 && pos.tp1Qty < pos.currentQty) {
            bookTradeLeg(pos, pos.tp1Qty, pos.tp1Price, tp1FeeRate, 'manual_partial', k.closeTime, false);
            pos.currentQty -= pos.tp1Qty;
          }
          pos.currentSl = pos.bePlusSl;
          pos.stage = 'TP1_BANKED_BE';
          tp1HitCount += 1;
        }
      }

      // 3. Stage 2: TP1_BANKED_BE -> 触达 Shelf2 锁 SL 至 TP1
      if (pos.stage === 'TP1_BANKED_BE') {
        const hitShelf2 = isLong ? k.high >= pos.shelf2Trigger : k.low <= pos.shelf2Trigger;
        if (hitShelf2) {
          pos.currentSl = pos.tp1Price;
          pos.stage = 'SHELF2_LOCKED_TP1';
          shelf2HitCount += 1;
        }
      }

      // 4. TP2 终极止盈
      const hitTp2 = isLong ? k.high >= pos.tp2Price : k.low <= pos.tp2Price;
      if (hitTp2) {
        bookTradeLeg(pos, pos.currentQty, pos.tp2Price, tp2FeeRate, 'take_profit', k.closeTime, true);
        tp2GrandSlamCount += 1;
        openPositions.delete(sym);
        cooldownUntilBySymbol.set(sym, k.closeTime + reentryCooldownMs);
        continue;
      }

      // 5. 可选 H3 长横盘时间衰减保护（直接调用生产纯函数 `evaluateSniperStalePositionDecay`，零影子公式）
      if (config.timeDecayHours && config.timeDecayHours > 0) {
        const decay = evaluateSniperStalePositionDecay({
          stage: pos.stage,
          side: pos.side,
          openedAtMs: pos.openedAtMs,
          nowMs: k.closeTime,
          peakMfeR: pos.peakMfeR,
          entryPrice: pos.entryPrice,
          initialSl: pos.initialSl,
          currentSl: pos.currentSl,
          markPrice: k.close,
          alreadyDecayed: pos.timeDecayed,
          maxHours: config.timeDecayHours,
          minMfeR: config.timeDecayMinMfeR ?? 0.8,
          action: config.timeDecayAction ?? 'tighten_sl',
          tightenSlR: config.timeDecaySlR ?? 0.5,
        });
        if (decay.triggered) {
          pos.timeDecayed = true;
          if (decay.action === 'close') {
            const exitPx = applySlippage(k.close, isLong ? 'SELL' : 'BUY', entrySlipBps);
            bookTradeLeg(pos, pos.currentQty, exitPx, takerFee, 'time_stop', k.closeTime, true);
            openPositions.delete(sym);
            cooldownUntilBySymbol.set(sym, k.closeTime + reentryCooldownMs);
            continue;
          } else if (decay.action === 'reduce_half' && pos.currentQty > 0) {
            const cutQty = pos.currentQty * 0.5;
            const exitPx = applySlippage(k.close, isLong ? 'SELL' : 'BUY', entrySlipBps);
            bookTradeLeg(pos, cutQty, exitPx, takerFee, 'manual_partial', k.closeTime, false);
            pos.currentQty -= cutQty;
            pos.tp1Qty = Math.min(pos.tp1Qty, pos.currentQty * 0.45);
          } else if (decay.action === 'tighten_sl' && decay.newStopLoss !== null) {
            pos.currentSl = decay.newStopLoss;
          }
        }
      }
    }

    // C. 净值与回撤记录
    const curEquity = computeCurrentEquity();
    if (curEquity > peakEquity) peakEquity = curEquity;
    if (peakEquity > 0) {
      const dd = ((peakEquity - curEquity) / peakEquity) * 100;
      if (dd > maxDrawdownPct) maxDrawdownPct = dd;
    }
    const dayBucket = Math.floor(barCloseTime / DAY_MS);
    if (dayBucket !== lastEquityDay) {
      if (lastEquityDay !== -1) dailyEquities.push(curEquity);
      lastEquityDay = dayBucket;
    }
    if (config.recordEquityCurve) {
      equityCurve.push({ timeMs: barCloseTime, equity: Number(curEquity.toFixed(4)) });
    }

    prevCloseTimeMs = barCloseTime;

    // 预热期或尚未到评测起点，不开新仓
    if (barIdx < warmupBars) continue;
    if (config.evaluationStartMs !== undefined && barCloseTime < config.evaluationStartMs) continue;

    // D. 构建 BTC 实时因果上下文 & 评估组合热力/冷却态
    const btcRt = runtimes.get('BTCUSDT');
    const btc1h = btcRt ? btcRt.agg1h.snapshot() : [];
    const btc4h = btcRt ? btcRt.agg4h.snapshot() : [];
    const btc15m = btcRt ? btcRt.k15mWindow : [];
    const btcContext =
      btc1h.length >= 22 && btc15m.length >= 22
        ? buildSniperBtcContext(btc1h, btc15m, btc4h)
        : null;
    const regimeNow = classifyBtcRegimeAtBar(btcContext, btc1h, btc4h);

    const recon = reconcileSniperCooldownFromTrades(
      tradeHistoryForRecon,
      curEquity,
      profile.targetRiskPct,
      profile.cooldownRiskPct,
    );
    const cooldownActive = recon.cooldownActive;
    let maxPositions = cooldownActive ? profile.cooldownMaxPositions : profile.maxPositions;
    if (
      config.btcChopMaxPositions &&
      config.btcChopMaxPositions > 0 &&
      btcContext &&
      btcContext.bias4h === 'M' &&
      Math.abs(btcContext.eff4h ?? 0) < (config.btcChopEffThreshold ?? 0.25)
    ) {
      maxPositions = Math.min(maxPositions, config.btcChopMaxPositions);
    }
    const maxHeatPct = cooldownActive ? profile.cooldownHeatPct : profile.maxHeatPct;
    const maxHeatUsd = curEquity * (maxHeatPct / 100);

    let openHeatUsd = 0;
    let openNotionalUsd = 0;
    let openMarginUsd = 0;
    let freeRolledCount = 0;
    let longRisk = 0;
    let shortRisk = 0;
    for (const pos of openPositions.values()) {
      const heat = computeSniperPositionActiveHeatUsd({
        side: pos.side,
        entryPrice: pos.entryPrice,
        quantity: pos.currentQty,
        stopLoss: pos.currentSl,
        plan: {
          symbol: pos.symbol,
          side: pos.side,
          stage: pos.stage,
          entryPrice: pos.entryPrice,
          initialQty: pos.initialQty,
          tp1Qty: pos.tp1Qty,
          leverage: pos.leverage,
          initialSl: pos.initialSl,
          bePlusSl: pos.bePlusSl,
          tp1Price: pos.tp1Price,
          shelf2Trigger: pos.shelf2Trigger,
          tp2Price: pos.tp2Price,
          initialRiskUsd: pos.initialRiskUsd,
          radarScore: 0,
          atr1hPct: 0,
          basisPct: null,
          top20Imb: null,
          openedAtMs: pos.openedAtMs,
          lastGuardAtMs: barCloseTime,
          tp1FilledAtMs: null,
          shelf2TrailedAtMs: null,
        },
      });
      if (heat <= 1e-6) freeRolledCount += 1;
      else if (pos.side === 'long') longRisk += 1;
      else shortRisk += 1;
      openHeatUsd += heat;
      const notional = pos.entryPrice * pos.currentQty;
      openNotionalUsd += notional;
      openMarginUsd += notional / Math.max(1, pos.leverage);
    }

    const activeRiskSlots = Math.max(0, openPositions.size - freeRolledCount);
    if (
      activeRiskSlots >= maxPositions ||
      openPositions.size >= maxPositions + 1 ||
      openHeatUsd >= maxHeatUsd - curEquity * 0.01
    ) {
      continue;
    }

    // E. 全市场两段式 A+ 雷达扫描（直接调生产 evaluateSniperStage1 + evaluateSniperStage2）
    const hits: SniperRadarHit[] = [];
    for (const rt of runtimes.values()) {
      if (rt.spec.benchmarkOnly) continue;
      if (SNIPER_EXCLUDED_SYMBOLS.has(rt.symbol)) continue;
      if (openPositions.has(rt.symbol)) continue;
      const cdUntil = cooldownUntilBySymbol.get(rt.symbol) ?? 0;
      if (cdUntil > barCloseTime) continue;
      if (!rt.barMap.has(openTime) || rt.k15mWindow.length < 25) continue;

      const k1h = rt.agg1h.snapshot();
      if (k1h.length < 25) continue;
      const vol24hM = rt.rollingVol96 / 1_000_000;
      const ref24 = rt.k15mWindow.length >= 96 ? rt.k15mWindow[rt.k15mWindow.length - 96]!.open : rt.k15mWindow[0]!.open;
      const chg24hPct = ref24 > 0 ? ((rt.lastClose - ref24) / ref24) * 100 : 0;

      const s1 = evaluateSniperStage1({
        symbol: rt.symbol,
        k1h,
        fundingRateDecimal: rt.lastFundingRate,
        markPrice: rt.lastClose,
        indexPrice: rt.lastClose,
        vol24hM,
        chg24hPct,
        thresholds,
        options: config.radarOptions,
      });
      if (!s1) continue;

      const k4h = rt.agg4h.snapshot();
      const s2 = evaluateSniperStage2({
        stage1: s1,
        k4h,
        k15m: rt.k15mWindow,
        thresholds,
        options: config.radarOptions,
      });
      if (s2) hits.push(s2);
    }

    if (hits.length === 0) continue;
    hits.sort((a, b) => b.score - a.score);
    totalRadarHits += hits.length;

    let entriesThisBar = 0;
    let rollingHeat = openHeatUsd;
    let rollingNotional = openNotionalUsd;
    let rollingMargin = openMarginUsd;
    let rollingAvail = Math.max(0, curEquity - openMarginUsd);
    let rollingSlots = activeRiskSlots;
    let rollingLong = longRisk;
    let rollingShort = shortRisk;

    for (const hit of hits.slice(0, 6)) {
      if (entriesThisBar >= 2 || rollingSlots >= maxPositions) break;
      if ((hit.side === 'long' && rollingLong >= 2) || (hit.side === 'short' && rollingShort >= 2)) {
        continue;
      }
      if (rollingHeat >= maxHeatUsd - curEquity * 0.01) break;

      const rt = runtimes.get(hit.symbol)!;
      const k1d = rt.agg1d.snapshot();

      // F. 6 点微观门禁 + 可选 H2 结构增强（直接调生产 evaluateSniperMicrostructurePure）
      const micro = evaluateSniperMicrostructurePure({
        hit,
        btcContext,
        depth: null,
        gates: config.microGates ? { ...config.microGates, k1d } : undefined,
      });
      if (!micro.approved) {
        microRejected += 1;
        continue;
      }

      // 可选 H2：同向高相关去重
      if (config.maxSameDirCorrelation && config.maxSameDirCorrelation > 0 && openPositions.size > 0) {
        let tooCorrelated = false;
        for (const peer of openPositions.values()) {
          if (peer.side !== hit.side) continue;
          const peerRt = runtimes.get(peer.symbol);
          if (!peerRt) continue;
          const corr = computeAlignedReturnCorrelation(rt.k15mWindow, peerRt.k15mWindow, 48);
          if (corr !== null && corr >= config.maxSameDirCorrelation) {
            tooCorrelated = true;
            break;
          }
        }
        if (tooCorrelated) {
          corrRejected += 1;
          continue;
        }
      }

      // G. 确定性 solo_tools 风控审计（直接调生产 auditSniperTicket）
      const rawEntry = applySlippage(hit.lastPrice, hit.side === 'long' ? 'BUY' : 'SELL', entrySlipBps);
      const tickSize = rt.spec.tickSize ?? hit.lastPrice * 1e-4;
      const stepSize = rt.spec.stepSize ?? Math.max(1e-4, Number((5 / Math.max(1, hit.lastPrice) / 100).toPrecision(1)));
      const audit = auditSniperTicket({
        symbol: hit.symbol,
        side: hit.side,
        entryPrice: rawEntry,
        k1h: hit.k1h,
        k15m: hit.k15m,
        atr1hPct: hit.atr1hPct,
        vol24hM: hit.vol24hM,
        equity: curEquity,
        availableBalance: rollingAvail,
        openHeatUsd: rollingHeat,
        openNotionalUsd: rollingNotional,
        openMarginUsd: rollingMargin,
        cooldownActive,
        profile,
        spec: {
          symbol: hit.symbol,
          tickSize,
          stepSize,
          minQty: rt.spec.minQty ?? stepSize,
          minNotional: rt.spec.minNotional ?? 5,
          maxLeverage: rt.spec.maxLeverage ?? 20,
        },
      });
      if (!audit.approved) {
        auditRejected += 1;
        continue;
      }

      const entryFee = audit.qty * audit.entry * takerFee;
      const pos: OpenSimPosition = {
        symbol: hit.symbol,
        side: hit.side,
        stage: 'INITIAL',
        entryPrice: audit.entry,
        initialQty: audit.qty,
        currentQty: audit.qty,
        tp1Qty: audit.tp1Qty,
        leverage: audit.leverage,
        initialSl: audit.sl,
        currentSl: audit.sl,
        bePlusSl: roundToStep(
          hit.side === 'long'
            ? audit.entry * (1 + profile.bePlusBufferPct / 100)
            : audit.entry * (1 - profile.bePlusBufferPct / 100),
          tickSize,
          hit.side === 'long' ? 'ceil' : 'floor',
        ),
        tp1Price: audit.tp1,
        shelf2Trigger: audit.shelf2Trigger,
        tp2Price: audit.tp2,
        initialRiskUsd: audit.worstRiskUsd,
        entryFeeAllocatedRemaining: entryFee,
        openedAtMs: barCloseTime,
        accruedFundingUsd: 0,
        peakMfeR: 0,
        worstMaeR: 0,
        timeDecayed: false,
        regime: regimeNow,
      };
      openPositions.set(hit.symbol, pos);
      entriesThisBar += 1;
      if (cooldownActive) cooldownEntries += 1;
      rollingHeat += audit.worstRiskUsd;
      rollingNotional += audit.notionalUsd;
      rollingMargin += audit.initialMarginUsd;
      rollingAvail = Math.max(0, rollingAvail - audit.initialMarginUsd);
      rollingSlots += 1;
      if (hit.side === 'long') rollingLong += 1;
      else rollingShort += 1;
    }
  }

  // H. 数据末尾按最后收盘价平掉残留持仓以闭合账目
  const finalTimeMs = prevCloseTimeMs || Date.now();
  for (const [sym, pos] of [...openPositions.entries()]) {
    const rt = runtimes.get(sym);
    const exitPx = rt && rt.lastClose > 0 ? rt.lastClose : pos.entryPrice;
    bookTradeLeg(pos, pos.currentQty, exitPx, takerFee, 'end_of_data', finalTimeMs, true);
    openPositions.delete(sym);
  }

  // I. 聚合整轮持仓统计（按 symbol + openedAtMs 合并 partial TP1 与最终平仓）
  interface RtAgg {
    regime: SniperReplayRegime;
    netPnl: number;
    initialRiskUsd: number;
    holdHours: number;
  }
  const rtMap = new Map<string, RtAgg>();
  let totalGross = 0;
  let totalFees = 0;
  let totalFunding = 0;
  for (const t of closedTrades) {
    totalGross += t.grossPnl;
    totalFees += t.fee;
    totalFunding += t.fundingFee;
    const key = `${t.symbol}:${t.openedAtMs}`;
    const prev = rtMap.get(key);
    if (prev) {
      prev.netPnl += t.netPnl;
      if (t.holdHours > prev.holdHours) prev.holdHours = t.holdHours;
    } else {
      rtMap.set(key, {
        regime: t.regime,
        netPnl: t.netPnl,
        initialRiskUsd: t.initialRiskUsd,
        holdHours: t.holdHours,
      });
    }
  }

  const trips = [...rtMap.values()];
  const roundTrips = trips.length;
  const winTrips = trips.filter((x) => x.netPnl > 0);
  const lossTrips = trips.filter((x) => x.netPnl <= 0);
  const sumWin = winTrips.reduce((s, x) => s + x.netPnl, 0);
  const sumLossAbs = Math.abs(lossTrips.reduce((s, x) => s + x.netPnl, 0));
  const avgWinUsd = winTrips.length > 0 ? sumWin / winTrips.length : 0;
  const avgLossUsd = lossTrips.length > 0 ? sumLossAbs / lossTrips.length : 0;
  const payoffRatio = avgLossUsd > 1e-9 ? avgWinUsd / avgLossUsd : sumWin > 0 ? 99 : 0;
  const profitFactor = sumLossAbs > 1e-9 ? sumWin / sumLossAbs : sumWin > 0 ? 99 : 0;
  const expectancyR =
    roundTrips > 0
      ? trips.reduce((s, x) => s + (x.initialRiskUsd > 0 ? x.netPnl / x.initialRiskUsd : 0), 0) /
        roundTrips
      : 0;
  const avgHoldHours =
    roundTrips > 0 ? trips.reduce((s, x) => s + x.holdHours, 0) / roundTrips : 0;

  // 日收益年化 Sharpe（365 天）
  dailyEquities.push(walletBalance);
  const dailyRets: number[] = [];
  for (let i = 1; i < dailyEquities.length; i += 1) {
    const prev = dailyEquities[i - 1]!;
    if (prev > 0) dailyRets.push((dailyEquities[i]! - prev) / prev);
  }
  let sharpeRatio = 0;
  if (dailyRets.length >= 2) {
    const mean = dailyRets.reduce((s, r) => s + r, 0) / dailyRets.length;
    const variance =
      dailyRets.reduce((s, r) => s + (r - mean) ** 2, 0) / (dailyRets.length - 1);
    const sd = Math.sqrt(variance);
    if (sd > 1e-12) sharpeRatio = (mean / sd) * Math.sqrt(365);
  }

  const regimeBreakdown: SniperReplayRegimeBreakdown[] = (['trend', 'chop', 'crash_vol'] as const).map(
    (reg) => {
      const sub = trips.filter((x) => x.regime === reg);
      const w = sub.filter((x) => x.netPnl > 0);
      const l = sub.filter((x) => x.netPnl <= 0);
      const sw = w.reduce((s, x) => s + x.netPnl, 0);
      const sl = Math.abs(l.reduce((s, x) => s + x.netPnl, 0));
      return {
        regime: reg,
        roundTrips: sub.length,
        wins: w.length,
        winRatePct: sub.length > 0 ? Number(((w.length / sub.length) * 100).toFixed(1)) : 0,
        netPnlUsd: Number(sub.reduce((s, x) => s + x.netPnl, 0).toFixed(2)),
        profitFactor: Number((sl > 1e-9 ? sw / sl : sw > 0 ? 99 : 0).toFixed(2)),
        avgR:
          sub.length > 0
            ? Number(
                (
                  sub.reduce((s, x) => s + (x.initialRiskUsd > 0 ? x.netPnl / x.initialRiskUsd : 0), 0) /
                  sub.length
                ).toFixed(3),
              )
            : 0,
      };
    },
  );

  const netPnlUsd = walletBalance - initialEquity;
  const feeDragPct = Math.abs(totalGross) > 1e-6 ? (totalFees / Math.abs(totalGross)) * 100 : 0;

  return {
    configId: config.id,
    configName: config.name,
    datasetLabel: dataset.label,
    initialEquity,
    finalEquity: Number(walletBalance.toFixed(4)),
    netReturnPct: Number(((netPnlUsd / initialEquity) * 100).toFixed(2)),
    netPnlUsd: Number(netPnlUsd.toFixed(2)),
    grossPnlUsd: Number(totalGross.toFixed(2)),
    totalFeesUsd: Number(totalFees.toFixed(2)),
    totalFundingUsd: Number(totalFunding.toFixed(2)),
    feeDragPct: Number(feeDragPct.toFixed(1)),
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    sharpeRatio: Number(sharpeRatio.toFixed(2)),
    roundTrips,
    winRatePct: roundTrips > 0 ? Number(((winTrips.length / roundTrips) * 100).toFixed(1)) : 0,
    profitFactor: Number(profitFactor.toFixed(2)),
    payoffRatio: Number(payoffRatio.toFixed(2)),
    avgWinUsd: Number(avgWinUsd.toFixed(2)),
    avgLossUsd: Number(avgLossUsd.toFixed(2)),
    expectancyR: Number(expectancyR.toFixed(3)),
    tp1HitCount,
    tp1ConversionPct: roundTrips > 0 ? Number(((tp1HitCount / roundTrips) * 100).toFixed(1)) : 0,
    shelf2HitCount,
    tp2GrandSlamCount,
    cooldownEntries,
    totalRadarHits,
    microRejected,
    corrRejected,
    auditRejected,
    avgHoldHours: Number(avgHoldHours.toFixed(2)),
    regimeBreakdown,
    trades: closedTrades,
    ...(config.recordEquityCurve ? { equityCurve } : {}),
  };
}

/** 格式化多变体消融对比 Markdown 表格。 */
export function formatSniperReplayTable(results: readonly SniperReplayResult[]): string {
  const header =
    '| 变体 | 收益率 | MaxDD | Sharpe | 笔数(胜率) | PF | Payoff | Exp(R) | TP1率 | 满贯 | 费/\\|毛\\| | 趋势/震荡/高波(U) |';
  const sep =
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |';
  const rows = results.map((r) => {
    const regMap = new Map(r.regimeBreakdown.map((b) => [b.regime, b.netPnlUsd]));
    const regText = `${(regMap.get('trend') ?? 0) >= 0 ? '+' : ''}${(regMap.get('trend') ?? 0).toFixed(0)}/${(regMap.get('chop') ?? 0) >= 0 ? '+' : ''}${(regMap.get('chop') ?? 0).toFixed(0)}/${(regMap.get('crash_vol') ?? 0) >= 0 ? '+' : ''}${(regMap.get('crash_vol') ?? 0).toFixed(0)}`;
    return (
      `| ${r.configName} | ${r.netReturnPct >= 0 ? '+' : ''}${r.netReturnPct.toFixed(1)}% ` +
      `| ${r.maxDrawdownPct.toFixed(1)}% | ${r.sharpeRatio.toFixed(2)} ` +
      `| ${r.roundTrips} (${r.winRatePct.toFixed(0)}%) | ${r.profitFactor.toFixed(2)} ` +
      `| ${r.payoffRatio.toFixed(2)} | ${r.expectancyR >= 0 ? '+' : ''}${r.expectancyR.toFixed(2)}R ` +
      `| ${r.tp1ConversionPct.toFixed(0)}% | ${r.tp2GrandSlamCount} | ${r.feeDragPct.toFixed(1)}% | ${regText} |`
    );
  });
  return [header, sep, ...rows].join('\n');
}
