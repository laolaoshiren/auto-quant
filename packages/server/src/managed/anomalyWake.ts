/**
 * 智能托管 2.0 轻量异动雷达提前唤醒（`packages/server/src/managed/anomalyWake.ts`）
 *
 * 设计目标：
 *   - 常规周期默认 15 分钟（对齐 15m K 线收盘），但后台每 3 分钟跑一次纯数学轻量扫描（零 LLM 成本）；
 *   - 仅在捕捉到三类高价值重大异动时提前唤醒 LLM 决策：
 *       1. **当前持仓剧烈异动**（最新 15m K 线实体位移或振幅 ≥ 2.0×ATR15m 且达最低幅度底线）
 *       2. **大盘 BTC 剧烈异动**（最新 15m K 线实体位移或振幅 ≥ 2.0×ATR15m 且 ≥ 1.2%）
 *       3. **全市场新突发起爆机会**（未持仓、未挂单、非冷却标的，AI500 评分 ≥ 80 且带 `早期放量起爆`，或 ≥ 84 且 15m 量比 ≥ 1.8x，剔除高波动/反砸/追单/OI背离）
 *   - 内置四道防刷屏护栏：距上轮完成 ≥ 3m、全局唤醒冷却 ≥ 5m、原定周期 ≤ 90s 时不重复唤醒、同标的 35m 冷却。
 */

import {
  CORE_MAJOR_SYMBOL_SET,
  inferManagedRiskProfile,
  isNonCryptoAsset,
  isStableBaseAsset,
  MANAGED_RISK_PROFILES,
  normalizeSymbol,
  type Kline,
  type StrategyConfig,
} from '@aq/shared';

import { RANGE_CHOP_LOW_ER_THRESHOLD } from '../backtest/managedReplay.js';
import { createLogger } from '../logger.js';
import { atr, last } from '../market/indicators.js';
import type { MarketPort } from '../market/port.js';
import type { MarketDataService } from '../market/service.js';
import {
  AI500_DEFAULTS,
  computeReturnPct,
  filterRadarUniverse,
  selectPrescreenSymbols,
  type Ai500Candidate,
  type Ai500Weights,
} from '../radar/ai500.js';
import { getSharedMarketPulse } from '../radar/marketPulse.js';
import { computeVolumeProfile, type VolumeProfileResult } from '../radar/volumeProfile.js';
import {
  ALT_SCAN_MIN_OI_USD,
  ALT_SCAN_MIN_QUOTE_VOLUME_24H,
  PULSE_MIN_OI_USD,
  PULSE_MIN_QUOTE_VOLUME_24H,
  scoreAi500WithVolumeProfile,
  toAi500DerivativesFlow,
} from './cycle.js';
import { getSharedDerivativesFlow, type SymbolDerivativesFlow } from '../radar/derivativesFlow.js';
import { classifyBtcMacroRegime } from './eventGate.js';
import type { ManagedNote } from './notes.js';
import {
  evaluateNotePriceTriggers,
  extractNoteWatchedSymbolsWithTriggers,
  isNoteTriggerCandidateEligible,
  NOTE_TRIGGER_MIN_AI500_SCORE,
  type NoteTriggerMatch,
  type NoteTriggerPriceSnapshot,
} from './noteTrigger.js';

const log = createLogger('managed:anomaly');

/* -------------------------------------------------------------------------- */
/*  Constants                                                                  */
/* -------------------------------------------------------------------------- */

export const ANOMALY_WATCH_DEFAULT_SECONDS = 180;
export const ANOMALY_MIN_SINCE_CYCLE_MS = 3 * 60_000;
export const ANOMALY_GLOBAL_COOLDOWN_MS = 5 * 60_000;
export const ANOMALY_SYMBOL_COOLDOWN_MS = 35 * 60_000;
export const ANOMALY_SKIP_IF_NEXT_CYCLE_WITHIN_MS = 90_000;
export const ANOMALY_ENTRY_GLOBAL_COOLDOWN_MS = 5 * 60_000;
export const ANOMALY_ENTRY_SKIP_IF_NEXT_CYCLE_WITHIN_MS = 90_000;
export const ANOMALY_WAKE_DELAY_MS = 5_000;

export const ANOMALY_BREAKOUT_MIN_SCORE = 80;
export const ANOMALY_STRONG_BREAKOUT_MIN_SCORE = 84;
export const ANOMALY_STRONG_BREAKOUT_MIN_VOL_RATIO = 1.8;
/** 观察笔记价位触发唤醒最低 AI500 总分门禁（与 RiskEngine `score >= 65` 1:1 对齐，防 <65 偏弱/僵尸盘空耗 LLM 唤醒）。 */
export const ANOMALY_NOTE_TRIGGER_MIN_SCORE = NOTE_TRIGGER_MIN_AI500_SCORE;
const ANOMALY_EARLY_IGNITION_TAGS = ['早期放量起爆', '蓄势放量突破', '突破回踩确认'] as const;
const ANOMALY_DISQUALIFYING_WARNING_RE =
  /高波动警示|日内透支警示|放量反砸警惕|追单风险|OI背离|贴墙无空间|逆势诱多|逆势诱空/;

export const ANOMALY_SHOCK_ATR_MULTIPLE = 2.0;
/** 同一根 15m K 线已唤醒后，仅当盘中冲击烈度继续扩大 ≥ +1.0×ATR 才允许二次紧急唤醒（防同 K 线每 6 分钟重复轰炸）。 */
export const ANOMALY_SHOCK_ESCALATION_DELTA = 1.0;
export const ANOMALY_BTC_MIN_SHOCK_PCT = 1.2;
export const ANOMALY_ALT_MIN_SHOCK_PCT = 2.0;

const ANOMALY_PRESCREEN_LIMIT = 12;
const ANOMALY_CONCURRENCY = 4;

/* -------------------------------------------------------------------------- */
/*  Types                                                                      */
/* -------------------------------------------------------------------------- */

export interface BarShockResult {
  shocked: boolean;
  multiple: number;
  movePct: number;
  rangePct: number;
  direction: 'up' | 'down';
  /** 触发该冲击读数的 15m K 线开盘时间戳（ms），用于按 K 线去重防同根 K 线重复唤醒。 */
  barOpenTime?: number;
}

export interface ShockWakeRecord {
  barOpenTime: number;
  multiple: number;
}

export interface LiveBarShockContext {
  /** 可选：交易所未收盘最新 15m K 线（如 `market.klines(sym, '15m', 2)` 末根，实时反映盘中脉冲高低点）。 */
  liveBar?: Kline | null;
  /** 可选：实时 ticker 现价（如 `row.price`），用于在缺少未收盘 K 线时以末根收盘价为锚合成盘中实时脉冲。 */
  livePrice?: number | null;
}

export type ManagedAnomalyKind =
  | 'position_shock'
  | 'btc_shock'
  | 'note_price_trigger'
  | 'breakout_ignition';

export interface ManagedAnomalyTrigger {
  kind: ManagedAnomalyKind;
  symbol: string;
  reason: string;
  score?: number;
  bias?: Ai500Candidate['bias'];
  /** 仅 `position_shock` / `btc_shock` 携带：对应的 15m K 线开盘时间戳与 ATR 倍数，供运行期按 K 线去重。 */
  shockBarOpenTime?: number;
  shockMultiple?: number;
}

export interface ManagedAnomalyScanGateInput {
  mode: string;
  running: boolean;
  cycleInFlight: boolean;
  scanInFlight: boolean;
  nowMs: number;
  lastCycleFinishedAtMs: number;
  lastAnomalyWakeAtMs: number;
  nextCycleAtMs: number | null;
}

export interface ManagedAnomalyScanInput {
  config: StrategyConfig;
  marketData: MarketDataService;
  /** 可选：用于对进入候补 Top 6 的高分标的补拉 1 次真实 OI 变化，消除缺 OI 双向畸变（漏真起爆 + 误唤醒空心背离盘）。 */
  market?: MarketPort;
  heldSymbols: readonly string[];
  pendingSymbols: readonly string[];
  cooldownUntilBySymbol: ReadonlyMap<string, number>;
  /** 可选：已触发过 `position_shock`/`btc_shock` 唤醒的 15m K 线记录（按标的去重，防同一根 K 线每 6 分钟连环重复唤醒）。 */
  handledShockBySymbol?: ReadonlyMap<string, ShockWakeRecord>;
  /** 可选：平仓后再入场冷却截止时间（仅屏蔽新开仓类唤醒 note_price_trigger / breakout_ignition，不影响持仓与 BTC 急变保护）。 */
  reentryCooldownUntilBySymbol?: ReadonlyMap<string, number>;
  /** 可选活跃观察笔记：用于提取结构价位条件并在 3 分钟扫描中零 Token 触发直连唤醒。 */
  activeNotes?: readonly ManagedNote[];
  calibration?: {
    weights?: Partial<Ai500Weights>;
    strongThreshold?: number;
    watchThreshold?: number;
  };
  /** 可选：同方向连续止损 2h 冷却中的方向集合（仅屏蔽该方向的新开仓类唤醒 note_price_trigger / breakout_ignition，不影响反向与持仓/BTC 急变保护）。 */
  cooledDirections?: ReadonlySet<'long' | 'short'>;
  /** 可选：非紧急开仓类唤醒（note_price_trigger / breakout_ignition）上次触发时间戳（ms），用于 5 分钟节流防空转。 */
  lastEntryWakeAtMs?: number;
  /** 可选：下次常规 15m 决策周期时间戳（ms），距今 ≤ 90 秒时抑制非紧急开仓类唤醒。 */
  nextCycleAtMs?: number | null;
  /** 可选：当前止损已移至保本/盈利侧的持仓数（供进取档保本解锁第 3 奖励槽判定）。 */
  freeRolledCount?: number;
  nowMs?: number;
}

/* -------------------------------------------------------------------------- */
/*  Pure Gate & Detection Logic                                                */
/* -------------------------------------------------------------------------- */

/**
 * 扫描前轻量闸门（零网络调用）：满足防刷屏护栏才去拉行情，避免浪费权重或连环唤醒。
 */
export function shouldRunAnomalyScan(
  input: ManagedAnomalyScanGateInput,
): { run: boolean; reason: string } {
  if (!input.running) return { run: false, reason: '机器人未在运行' };
  if (input.mode !== 'ai_managed' && input.mode !== 'ai_native') {
    return { run: false, reason: '仅智能托管 2.0 与 AI 原生模式启用异动雷达唤醒' };
  }
  if (input.cycleInFlight) return { run: false, reason: '常规决策轮次正在执行' };
  if (input.scanInFlight) return { run: false, reason: '上一次异动扫描尚未结束' };

  if (
    input.lastCycleFinishedAtMs > 0 &&
    input.nowMs - input.lastCycleFinishedAtMs < ANOMALY_MIN_SINCE_CYCLE_MS
  ) {
    return { run: false, reason: '距上一轮决策刚结束不足 3 分钟' };
  }

  if (
    input.lastAnomalyWakeAtMs > 0 &&
    input.nowMs - input.lastAnomalyWakeAtMs < ANOMALY_GLOBAL_COOLDOWN_MS
  ) {
    return { run: false, reason: '距上次异动唤醒不足 5 分钟全局冷却' };
  }

  if (
    input.nextCycleAtMs !== null &&
    input.nextCycleAtMs - input.nowMs <= ANOMALY_SKIP_IF_NEXT_CYCLE_WITHIN_MS
  ) {
    return { run: false, reason: '原定常规轮次将在 90 秒内自动运行' };
  }

  return { run: true, reason: 'ok' };
}

/**
 * 检测最新一根 15m K 线（优先评估实时未收盘盘中脉冲，其次回退最新已收盘 15m K 线）是否出现突发急拉/急砸。
 * 以**之前**至少 14 根已收盘 K 线的 Wilder ATR 为基准，防当根异动拉高分母掩盖自身。
 */
function evaluateSingleBarShock(
  prior: readonly Kline[],
  current: Kline,
  symbol: string,
): BarShockResult | null {
  if (prior.length < 15) return null;
  if (
    !Number.isFinite(current.open) ||
    current.open <= 0 ||
    !Number.isFinite(current.close) ||
    current.close <= 0 ||
    !Number.isFinite(current.high) ||
    !Number.isFinite(current.low)
  ) {
    return null;
  }

  const atrVal = last(atr([...prior], 14));
  if (atrVal === null || !Number.isFinite(atrVal) || atrVal <= 0) return null;

  const atrPct = (atrVal / current.open) * 100;
  const movePct = ((current.close - current.open) / current.open) * 100;
  const absMovePct = Math.abs(movePct);
  const rangePct = ((current.high - current.low) / current.open) * 100;
  const effectivePct = Math.max(absMovePct, rangePct * 0.85);
  const multiple = atrPct > 0 ? effectivePct / atrPct : 0;

  const isMajor = symbol === 'BTCUSDT' || symbol === 'ETHUSDT';
  const minPctFloor = isMajor ? ANOMALY_BTC_MIN_SHOCK_PCT : ANOMALY_ALT_MIN_SHOCK_PCT;
  const shocked = multiple >= ANOMALY_SHOCK_ATR_MULTIPLE && effectivePct >= minPctFloor;

  return {
    shocked,
    multiple: Math.round(multiple * 100) / 100,
    movePct: Math.round(movePct * 100) / 100,
    rangePct: Math.round(rangePct * 100) / 100,
    direction: movePct >= 0 ? 'up' : 'down',
    barOpenTime: current.openTime,
  };
}

function extendBarWithLivePrice(bar: Kline, livePrice?: number | null): Kline {
  if (livePrice === undefined || livePrice === null || !Number.isFinite(livePrice) || livePrice <= 0) {
    return bar;
  }
  return {
    ...bar,
    high: Math.max(bar.high, livePrice),
    low: Math.min(bar.low, livePrice),
    close: livePrice,
  };
}

export function detectBarShock(
  klines15m: readonly Kline[],
  symbol: string,
  liveContext?: LiveBarShockContext,
): BarShockResult | null {
  if (klines15m.length < 15) return null;

  const lastClosed = klines15m[klines15m.length - 1]!;
  const closedShock =
    klines15m.length >= 16
      ? evaluateSingleBarShock(klines15m.slice(0, -1), lastClosed, symbol)
      : null;

  let liveShock: BarShockResult | null = null;
  const rawLiveBar = liveContext?.liveBar ?? null;
  const livePrice = liveContext?.livePrice ?? null;

  if (
    rawLiveBar &&
    Number.isFinite(rawLiveBar.open) &&
    rawLiveBar.open > 0 &&
    Number.isFinite(rawLiveBar.close) &&
    rawLiveBar.close > 0
  ) {
    const liveBar = extendBarWithLivePrice(rawLiveBar, livePrice);
    if (liveBar.openTime > lastClosed.openTime) {
      // 未收盘 K 线严格晚于全部已收盘 K 线，用全部已收盘 K 线作 ATR 基准，零污染
      liveShock = evaluateSingleBarShock(klines15m, liveBar, symbol);
    } else if (liveBar.openTime === lastClosed.openTime && klines15m.length >= 16) {
      liveShock = evaluateSingleBarShock(klines15m.slice(0, -1), liveBar, symbol);
    }
  } else if (
    livePrice !== null &&
    Number.isFinite(livePrice) &&
    livePrice > 0 &&
    Number.isFinite(lastClosed.close) &&
    lastClosed.close > 0 &&
    livePrice !== lastClosed.close
  ) {
    // 无未收盘 K 线接口或调用降级时，以末根已收盘 K 线收盘价为盘中开盘锚实时感知现价急拉/急砸
    const syntheticLive: Kline = {
      ...lastClosed,
      openTime: lastClosed.openTime + 15 * 60_000,
      closeTime: lastClosed.closeTime + 15 * 60_000,
      open: lastClosed.close,
      high: Math.max(lastClosed.close, livePrice),
      low: Math.min(lastClosed.close, livePrice),
      close: livePrice,
    };
    liveShock = evaluateSingleBarShock(klines15m, syntheticLive, symbol);
  }

  if (liveShock?.shocked) return liveShock;
  if (closedShock?.shocked) return closedShock;
  return liveShock ?? closedShock;
}

/**
 * 按严格优先级评估本轮轻量扫描结果：
 *   `position_shock > btc_shock > note_price_trigger > breakout_ignition`
 * （且 `breakout_ignition` 剔除 `wallBlocked === true` 的顺向贴墙标的）。
 */
export function evaluateAnomalyCandidates(input: {
  candidates: readonly Ai500Candidate[];
  shockBySymbol: ReadonlyMap<string, BarShockResult>;
  noteMatches?: readonly NoteTriggerMatch[];
  heldSymbols: ReadonlySet<string>;
  pendingSymbols: ReadonlySet<string>;
  cooldownUntilBySymbol: ReadonlyMap<string, number>;
  /** 可选：已触发过 `position_shock`/`btc_shock` 的 15m K 线去重记录。 */
  handledShockBySymbol?: ReadonlyMap<string, ShockWakeRecord>;
  /** 可选：平仓后再入场冷却截止时间（仅作用于新开仓类唤醒，不拦截持仓/BTC 急变保护）。 */
  reentryCooldownUntilBySymbol?: ReadonlyMap<string, number>;
  /** 可选：仓位槽已满（持仓 + 挂单 >= maxPositions），此时仅保留持仓/BTC 急变保护，跳过新开仓类唤醒。 */
  slotsFull?: boolean;
  /** 可选：非紧急开仓类唤醒（note_price_trigger / breakout_ignition）受 5m 冷却或临近常规周期抑制。 */
  entryWakeSuppressed?: boolean;
  /** 可选：严格要求 note_price_trigger 必须命中有效实时 candidate，缺行情时绝不旁路 AI500/贴墙/逆宏观门禁。 */
  requireCandidateForNoteMatch?: boolean;
  /** 可选：强关注准入红线（默认 `AI500_DEFAULTS.strongThreshold` = 75），配合 `requireTradableNote` 与 RiskEngine Switch B 1:1 对齐。 */
  strongThreshold?: number;
  /** 可选：严格要求 note_price_trigger 与 RiskEngine Switch B 1:1 对齐（`qualified` 或 `score >= strongThreshold`），杜绝 `<strongThreshold` 未达标笔记误唤醒 LLM 空转。 */
  requireTradableNote?: boolean;
  /** 可选：同方向连亏 2h 冷却中的方向集合（仅拦截同向新开仓唤醒，绝不拦截持仓/BTC 急变保护或反向机会）。 */
  cooledDirections?: ReadonlySet<'long' | 'short'>;
  nowMs: number;
}): ManagedAnomalyTrigger | null {
  const isCooling = (symbol: string): boolean => {
    const until = input.cooldownUntilBySymbol.get(symbol);
    return until !== undefined && until > input.nowMs;
  };
  const isEntryCooling = (symbol: string): boolean => {
    if (isCooling(symbol)) return true;
    const reentryUntil = input.reentryCooldownUntilBySymbol?.get(symbol);
    return reentryUntil !== undefined && reentryUntil > input.nowMs;
  };

  const isShockAlreadyHandled = (symbol: string, shock: BarShockResult): boolean => {
    if (shock.barOpenTime === undefined || !input.handledShockBySymbol) return false;
    const prev = input.handledShockBySymbol.get(symbol);
    if (!prev) return false;
    if (shock.barOpenTime < prev.barOpenTime) return true;
    if (shock.barOpenTime === prev.barOpenTime) {
      return shock.multiple < prev.multiple + ANOMALY_SHOCK_ESCALATION_DELTA;
    }
    return false;
  };

  // 1) 最高优先级：当前持仓标的突发急拉/急砸（第一时间锁利或风控止损）
  // 紧急保护解耦 35m 新开仓冷却 ANOMALY_SYMBOL_COOLDOWN_MS：即使刚唤醒开仓，盘中急跌/急拉仍必须立刻护盘；
  // 但同一根 15m K 线已唤醒过的除非烈度再扩大 ≥ +1.0×ATR，否则绝不重复轰炸 LLM。
  for (const sym of input.heldSymbols) {
    const shock = input.shockBySymbol.get(sym);
    if (shock?.shocked && !isShockAlreadyHandled(sym, shock)) {
      const dirCn = shock.direction === 'up' ? '急拉' : '急砸';
      return {
        kind: 'position_shock',
        symbol: sym,
        reason: `持仓 ${sym} 15m 突发${dirCn} ${shock.movePct >= 0 ? '+' : ''}${shock.movePct.toFixed(2)}%（振幅 ${shock.rangePct.toFixed(2)}%，达 ${shock.multiple.toFixed(1)}×ATR）`,
        ...(shock.barOpenTime !== undefined ? { shockBarOpenTime: shock.barOpenTime } : {}),
        shockMultiple: shock.multiple,
      };
    }
  }

  // 2) 次优先级：大盘 BTC 突发剧烈异动（同样作为全局急变保护解耦 35m 标的入场冷却，按 K 线去重）
  const btcShock = input.shockBySymbol.get('BTCUSDT');
  if (btcShock?.shocked && !isShockAlreadyHandled('BTCUSDT', btcShock)) {
    const dirCn = btcShock.direction === 'up' ? '急拉' : '急砸';
    return {
      kind: 'btc_shock',
      symbol: 'BTCUSDT',
      reason: `大盘 BTCUSDT 15m 突发${dirCn} ${btcShock.movePct >= 0 ? '+' : ''}${btcShock.movePct.toFixed(2)}%（振幅 ${btcShock.rangePct.toFixed(2)}%，达 ${btcShock.multiple.toFixed(1)}×ATR）`,
      ...(btcShock.barOpenTime !== undefined ? { shockBarOpenTime: btcShock.barOpenTime } : {}),
      shockMultiple: btcShock.multiple,
    };
  }

  // 满仓/节流保护：持仓+挂单已满或非紧急开仓类唤醒处于冷却/临近常规周期时，仅保留持仓与 BTC 急变保护
  if (input.slotsFull === true || input.entryWakeSuppressed === true) {
    return null;
  }

  // 3) 第三优先级：LLM 观察笔记结构价位直连触达（零 Token 守株待兔，高于常规全市场新起爆）
  //    与 RiskEngine Switch B 准入硬门禁 1:1 对齐：拦截未达标低分盘、贴墙 wallBlocked、
  //    逆宏观 counterMacro、方向冷却与方向已反转的过时笔记，避免空耗 LLM 唤醒并防不可交易笔记抢占全局冷却。
  const strongThr = input.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
  const candidateBySymbol = new Map<string, Ai500Candidate>();
  for (const c of input.candidates) {
    candidateBySymbol.set(normalizeSymbol(c.symbol), c);
  }
  for (const match of input.noteMatches ?? []) {
    const sym = normalizeSymbol(match.note.symbol);
    if (!sym) continue;
    if (input.heldSymbols.has(sym) || input.pendingSymbols.has(sym)) continue;
    if (isNonCryptoAsset(sym) || isStableBaseAsset(sym)) continue;
    if (isEntryCooling(sym)) continue;
    const cand = candidateBySymbol.get(sym);
    const effectiveDir =
      cand?.bias && cand.bias !== 'neutral' ? cand.bias : match.note.bias;
    if (
      (effectiveDir === 'long' || effectiveDir === 'short') &&
      input.cooledDirections?.has(effectiveDir) === true
    ) {
      continue;
    }
    if (!cand) {
      if (input.requireCandidateForNoteMatch === true) continue;
    } else if (
      !isNoteTriggerCandidateEligible(cand, match.note.bias, {
        strongThreshold: strongThr,
        requireTradable: input.requireTradableNote === true,
      })
    ) {
      continue;
    }
    return {
      kind: 'note_price_trigger',
      symbol: sym,
      ...(cand ? { score: cand.score } : {}),
      bias: match.note.bias,
      reason: cand ? `${match.reason}（AI500 ${cand.score}分）` : match.reason,
    };
  }

  // 4) 全市场新突发起爆机会（剔除持仓/挂单/冷却/方向冷却/非加密/贴墙 wallBlocked/逆宏观 counterMacro/高危透支警示标的）
  let best: Ai500Candidate | null = null;
  for (const c of input.candidates) {
    if (input.heldSymbols.has(c.symbol) || input.pendingSymbols.has(c.symbol)) continue;
    if (isNonCryptoAsset(c.symbol) || isStableBaseAsset(c.symbol)) continue;
    if (isEntryCooling(c.symbol)) continue;
    if (c.bias === 'neutral') continue;
    if (input.cooledDirections?.has(c.bias) === true) continue;
    if (c.wallBlocked === true) continue;
    if (c.counterMacro === true) continue;
    // 上游同步：纯蓄势预警(compression)已被风控硬拦截，禁止白白唤醒 LLM 空转；强关注 ≥80/84 主趋势(含 none)允许唤醒
    if (c.archetype === 'compression') continue;
    if (c.tags.some((t) => ANOMALY_DISQUALIFYING_WARNING_RE.test(t))) continue;
    const isEarlyIgnition =
      c.score >= ANOMALY_BREAKOUT_MIN_SCORE &&
      ANOMALY_EARLY_IGNITION_TAGS.some((tag) => c.tags.includes(tag));
    const isUltraStrongBreakout =
      c.score >= ANOMALY_STRONG_BREAKOUT_MIN_SCORE &&
      c.metrics.volRatio15m >= ANOMALY_STRONG_BREAKOUT_MIN_VOL_RATIO;
    if (!isEarlyIgnition && !isUltraStrongBreakout) continue;
    if (!best || c.score > best.score) {
      best = c;
    }
  }

  if (best) {
    const dirCn = best.bias === 'long' ? '多' : '空';
    const tagSummary = best.tags.slice(0, 3).join(' / ') || '强突破';
    return {
      kind: 'breakout_ignition',
      symbol: best.symbol,
      score: best.score,
      bias: best.bias,
      reason: `发现新起爆标的 ${best.symbol}（AI500 ${best.score}分·${dirCn}，15m量比 ${best.metrics.volRatio15m}x，${tagSummary}）`,
    };
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/*  Lightweight Network Scanner (Zero LLM Cost)                                */
/* -------------------------------------------------------------------------- */

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const current = idx;
      idx += 1;
      out[current] = await worker(items[current]!);
    }
  });
  await Promise.all(runners);
  return out;
}

/**
 * 执行一次纯数学轻量异动扫描（只拉 Top 12 活跃标的 + BTC + 当前持仓的 15m/4h K 线，零 LLM 调用）。
 */
export async function scanManagedAnomaly(
  input: ManagedAnomalyScanInput,
): Promise<ManagedAnomalyTrigger | null> {
  if (
    input.config.coinSource.sourceType === 'static' ||
    typeof (input.marketData as { getUniverseOverview?: unknown }).getUniverseOverview !== 'function'
  ) {
    return null;
  }

  const nowMs = input.nowMs ?? Date.now();
  const heldSet = new Set(input.heldSymbols);
  const pendingSet = new Set(input.pendingSymbols);
  const alwaysSet = new Set<string>(['BTCUSDT', ...input.heldSymbols]);
  const occupiedSlots = new Set([...heldSet, ...pendingSet]).size;
  const maxPositions = input.config.riskControl.maxPositions;
  const bonusCap = MANAGED_RISK_PROFILES[inferManagedRiskProfile(input.config)].freeRollBonusSlots;
  const effectiveMax =
    maxPositions + Math.min(bonusCap, Math.max(0, Math.floor(input.freeRolledCount ?? 0)));
  const slotsFull =
    Number.isFinite(effectiveMax) && effectiveMax > 0 && occupiedSlots >= effectiveMax;
  const entryWakeCooling =
    input.lastEntryWakeAtMs !== undefined &&
    input.lastEntryWakeAtMs > 0 &&
    nowMs - input.lastEntryWakeAtMs < ANOMALY_ENTRY_GLOBAL_COOLDOWN_MS;
  const entryWakeNearCycle =
    input.nextCycleAtMs !== undefined &&
    input.nextCycleAtMs !== null &&
    input.nextCycleAtMs > nowMs &&
    input.nextCycleAtMs - nowMs <= ANOMALY_ENTRY_SKIP_IF_NEXT_CYCLE_WITHIN_MS;
  const suppressEntryWakes = slotsFull || entryWakeCooling || entryWakeNearCycle;

  const readLiveBar = async (sym: string): Promise<Kline | null> => {
    if (typeof input.market?.klines !== 'function') return null;
    const raw = await input.market.klines(sym, '15m', 2).catch(() => [] as Kline[]);
    return raw.length > 0 ? (raw[raw.length - 1] ?? null) : null;
  };
  const readLivePrice = async (sym: string): Promise<number | null> => {
    const getPriceFn = (input.marketData as { getPrice?: (s: string) => Promise<number | null> }).getPrice;
    if (typeof getPriceFn !== 'function') return null;
    try {
      const p = await getPriceFn.call(input.marketData, sym);
      return typeof p === 'number' && Number.isFinite(p) && p > 0 ? p : null;
    } catch {
      return null;
    }
  };

  // 满仓/节流短路优化：持仓+挂单已满、开仓类唤醒 5m 节流中、或距下次常规周期 ≤ 90s 时，
  // 只查持仓与 BTC 的 15m 急变保护（含实时未收盘脉冲），跳过全市场快照、山寨初筛、观察笔记补拉与 OI 查询。
  if (suppressEntryWakes) {
    const shockBySymbol = new Map<string, BarShockResult>();
    await mapConcurrent([...alwaysSet], ANOMALY_CONCURRENCY, async (sym) => {
      const [k15, liveBar] = await Promise.all([
        input.marketData.getKlines(sym, '15m', 96).catch(() => [] as Kline[]),
        readLiveBar(sym),
      ]);
      if (k15.length === 0) return;
      const livePrice = liveBar ? liveBar.close : await readLivePrice(sym);
      const shock = detectBarShock(k15, sym, { liveBar, livePrice });
      if (shock) shockBySymbol.set(sym, shock);
    });
    return evaluateAnomalyCandidates({
      candidates: [],
      shockBySymbol,
      heldSymbols: heldSet,
      pendingSymbols: pendingSet,
      cooldownUntilBySymbol: input.cooldownUntilBySymbol,
      handledShockBySymbol: input.handledShockBySymbol,
      reentryCooldownUntilBySymbol: input.reentryCooldownUntilBySymbol,
      slotsFull,
      entryWakeSuppressed: suppressEntryWakes,
      nowMs,
    });
  }

  const universeRows = await input.marketData.getUniverseOverview().catch((err) => {
    log.debug(`异动雷达全市场快照拉取跳过：${(err as Error).message}`);
    return [];
  });
  if (universeRows.length === 0) return null;

  // 统一使用与 cycle.ts 一致的双轨流动性门槛（彻底脱离旧 config.coinSource.minQuoteVolume24h 100M）：
  //   · 常规扫描：Vol24h ≥ $20M 且 OI ≥ $8M + 过滤稳定币与非加密资产
  //   · WS 脉冲通道：Vol24h ≥ $15M 且 OI ≥ $5M + 过滤稳定币与非加密资产
  const excludeStables = input.config.coinSource.excludeStablecoins ?? true;
  const rawRowBySym = new Map(universeRows.map((r) => [r.symbol, r]));
  const rawPulseSymbols = getSharedMarketPulse().getHotSymbols({
    limit: 4,
    minQuoteVolume24h: PULSE_MIN_QUOTE_VOLUME_24H,
    nowMs,
  });
  const pulseEligibleSet = new Set<string>();
  const pulseSymbols: string[] = [];
  for (const sym of rawPulseSymbols) {
    const row = rawRowBySym.get(sym);
    if (!row || !Number.isFinite(row.price) || row.price <= 0) continue;
    if (excludeStables && isStableBaseAsset(sym)) continue;
    if (isNonCryptoAsset(sym)) continue;
    if (!Number.isFinite(row.quoteVolume24h) || row.quoteVolume24h < PULSE_MIN_QUOTE_VOLUME_24H) continue;
    if (
      row.openInterestUsd !== undefined &&
      row.openInterestUsd !== null &&
      Number.isFinite(row.openInterestUsd) &&
      row.openInterestUsd < PULSE_MIN_OI_USD
    ) {
      continue;
    }
    pulseEligibleSet.add(sym);
    pulseSymbols.push(sym);
  }

  const liquid = filterRadarUniverse(universeRows, {
    minQuoteVolume24h: ALT_SCAN_MIN_QUOTE_VOLUME_24H,
    minOpenInterestUsd: ALT_SCAN_MIN_OI_USD,
    excludeStablecoins: excludeStables,
    excludeNonCrypto: true,
    alwaysInclude: new Set([...alwaysSet, ...pulseEligibleSet]),
  });
  const prescreened = selectPrescreenSymbols(liquid, {
    limit: ANOMALY_PRESCREEN_LIMIT,
    alwaysInclude: alwaysSet,
    pulseSymbols,
  });
  const rowBySym = new Map(liquid.map((r) => [r.symbol, r]));

  const fetched = new Map<
    string,
    {
      row: (typeof liquid)[number];
      klines15m: Kline[];
      klines4h: Kline[];
      liveBar: Kline | null;
    }
  >();

  await mapConcurrent(prescreened, ANOMALY_CONCURRENCY, async (sym) => {
    const row = rowBySym.get(sym);
    if (!row) return;
    const isWatchShock = alwaysSet.has(sym);
    const [k15, k4h, liveBar] = await Promise.all([
      input.marketData.getKlines(sym, '15m', 96).catch(() => [] as Kline[]),
      input.marketData.getKlines(sym, '4h', 60).catch(() => [] as Kline[]),
      isWatchShock ? readLiveBar(sym) : Promise.resolve(null),
    ]);
    if (k15.length === 0) return;
    fetched.set(sym, { row, klines15m: k15, klines4h: k4h, liveBar });
  });

  const shockBySymbol = new Map<string, BarShockResult>();
  for (const sym of alwaysSet) {
    const item = fetched.get(sym);
    if (!item) continue;
    const shock = detectBarShock(item.klines15m, sym, {
      liveBar: item.liveBar,
      livePrice: item.row.price,
    });
    if (shock) shockBySymbol.set(sym, shock);
  }

  // 最高优先级立即短路：一旦命中「持仓异动」或「BTC 极端急跌/急拉保护」，零延迟立刻唤醒，不再等待笔记补拉或山寨打分
  const urgentProtection = evaluateAnomalyCandidates({
    candidates: [],
    shockBySymbol,
    heldSymbols: heldSet,
    pendingSymbols: pendingSet,
    cooldownUntilBySymbol: input.cooldownUntilBySymbol,
    handledShockBySymbol: input.handledShockBySymbol,
    nowMs,
  });
  if (urgentProtection) {
    return urgentProtection;
  }

  const btcEntry = fetched.get('BTCUSDT');
  const btcReturn1hPct = btcEntry ? computeReturnPct(btcEntry.klines15m, 4) : null;
  const btcReturn4hPct = btcEntry
    ? btcEntry.klines15m.length >= 17
      ? computeReturnPct(btcEntry.klines15m, 16)
      : computeReturnPct(btcEntry.klines4h, 1)
    : null;
  const btcMacroRegime =
    btcEntry && btcEntry.klines4h.length > 0
      ? classifyBtcMacroRegime(btcEntry.klines4h, { nowMs })
      : null;

  // 低效震荡刹车（与 RiskEngine / autoTrader 1:1 对齐）：仅当所属档位 chopLowErMaxPositions < maxPositions 时收紧并发
  // （稳健/平衡限 1 仓防震荡；进取档保留 2 仓并发以免单笔慢仓锁死爆发主浪）。
  const wakeProfileSpec = MANAGED_RISK_PROFILES[inferManagedRiskProfile(input.config)];
  if (
    occupiedSlots >= wakeProfileSpec.chopLowErMaxPositions &&
    wakeProfileSpec.chopLowErMaxPositions < input.config.riskControl.maxPositions &&
    btcMacroRegime !== null &&
    btcMacroRegime.regime === 'range_chop' &&
    Number.isFinite(btcMacroRegime.efficiencyRatio) &&
    btcMacroRegime.efficiencyRatio < RANGE_CHOP_LOW_ER_THRESHOLD
  ) {
    log.debug(
      `BTC 4h 低效震荡(range_chop · ER=${btcMacroRegime.efficiencyRatio.toFixed(2)}<${RANGE_CHOP_LOW_ER_THRESHOLD})已临时限 ${wakeProfileSpec.chopLowErMaxPositions} 仓且已占 ${occupiedSlots} 槽，跳过新开仓类异动唤醒`,
    );
    return null;
  }

  const strongThr = input.calibration?.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
  const scoreOpts = {
    strongThreshold: input.calibration?.strongThreshold,
    watchThreshold: input.calibration?.watchThreshold,
    weights: input.calibration?.weights,
  };

  const sharedFlow = getSharedDerivativesFlow();
  const readCachedFlow = async (sym: string): Promise<SymbolDerivativesFlow | null> => {
    try {
      return await sharedFlow.getSymbolFlow(sym, nowMs, { skipRest: true });
    } catch {
      return null;
    }
  };
  const isEntryCooling = (sym: string): boolean => {
    const until = input.cooldownUntilBySymbol.get(sym);
    if (until !== undefined && until > nowMs) return true;
    const reentryUntil = input.reentryCooldownUntilBySymbol?.get(sym);
    return reentryUntil !== undefined && reentryUntil > nowMs;
  };

  // 第三优先级：观察笔记价位直连触发（高于全市场新起爆，仅为未入初筛的笔记标的补拉 15m K 线，
  // 且对真正触价的笔记标的执行与 RiskEngine 同口径的 AI500 >= 65 / 非贴墙 / 非逆宏观 / 同向准入校验，
  // 杜绝 <65 弱/僵尸盘或贴墙笔记反复空唤醒 LLM）
  const activeNotes = input.activeNotes ?? [];
  const noteWatchedSymbols = extractNoteWatchedSymbolsWithTriggers(activeNotes, nowMs);
  if (activeNotes.length > 0 && noteWatchedSymbols.size > 0) {
    const isLiquidNoteSymbol = (sym: string): boolean => {
      if (CORE_MAJOR_SYMBOL_SET.has(sym) || pulseEligibleSet.has(sym)) return true;
      const row = rawRowBySym.get(sym);
      if (!row || !Number.isFinite(row.price) || row.price <= 0) return false;
      if (!Number.isFinite(row.quoteVolume24h) || row.quoteVolume24h < ALT_SCAN_MIN_QUOTE_VOLUME_24H) {
        return false;
      }
      if (
        row.openInterestUsd !== undefined &&
        row.openInterestUsd !== null &&
        Number.isFinite(row.openInterestUsd) &&
        row.openInterestUsd < ALT_SCAN_MIN_OI_USD
      ) {
        return false;
      }
      return true;
    };
    const extraNoteSymbols: string[] = [];
    for (const sym of noteWatchedSymbols) {
      if (fetched.has(sym)) continue;
      if (heldSet.has(sym) || pendingSet.has(sym)) continue;
      if (isNonCryptoAsset(sym) || isStableBaseAsset(sym)) continue;
      if (!isLiquidNoteSymbol(sym)) continue;
      if (isEntryCooling(sym)) continue;
      extraNoteSymbols.push(sym);
    }

    const extraNoteKlines = new Map<string, Kline[]>();
    if (extraNoteSymbols.length > 0) {
      await mapConcurrent(extraNoteSymbols, ANOMALY_CONCURRENCY, async (sym) => {
        const k15 = await input.marketData.getKlines(sym, '15m', 16).catch(() => [] as Kline[]);
        if (k15.length > 0) extraNoteKlines.set(sym, k15);
      });
    }

    const priceBySymbol = new Map<string, NoteTriggerPriceSnapshot>();
    for (const [sym, item] of fetched) {
      const last15 = item.klines15m[item.klines15m.length - 1];
      const price =
        Number.isFinite(item.row.price) && item.row.price > 0
          ? item.row.price
          : (last15?.close ?? 0);
      if (price > 0) {
        priceBySymbol.set(sym, {
          price,
          barHigh: last15?.high,
          barLow: last15?.low,
        });
      }
    }
    for (const sym of extraNoteSymbols) {
      const k15 = extraNoteKlines.get(sym);
      const last15 = k15?.[k15.length - 1];
      const row = rawRowBySym.get(sym);
      const price =
        row && Number.isFinite(row.price) && row.price > 0
          ? row.price
          : (last15?.close ?? 0);
      if (price > 0) {
        priceBySymbol.set(sym, {
          price,
          barHigh: last15?.high,
          barLow: last15?.low,
        });
      }
    }

    const mergedNoteCooldowns = new Map<string, number>(input.cooldownUntilBySymbol);
    if (input.reentryCooldownUntilBySymbol) {
      for (const [sym, until] of input.reentryCooldownUntilBySymbol) {
        const prev = mergedNoteCooldowns.get(sym) ?? 0;
        if (until > prev) mergedNoteCooldowns.set(sym, until);
      }
    }
    const noteMatches = evaluateNotePriceTriggers({
      notes: activeNotes,
      priceBySymbol,
      heldSymbols: heldSet,
      pendingSymbols: pendingSet,
      cooldownUntilBySymbol: mergedNoteCooldowns,
      nowMs,
    });
    if (noteMatches.length > 0) {
      const matchedSyms = [...new Set(noteMatches.map((m) => normalizeSymbol(m.note.symbol)).filter(Boolean))];
      const noteCandidates: Ai500Candidate[] = [];
      const scoredNoteSymSet = new Set<string>();
      await mapConcurrent(matchedSyms, ANOMALY_CONCURRENCY, async (sym) => {
        const fetchedItem = fetched.get(sym);
        const row = fetchedItem?.row ?? rawRowBySym.get(sym);
        if (!row || !Number.isFinite(row.price) || row.price <= 0) return;
        let klines15m = fetchedItem?.klines15m ?? extraNoteKlines.get(sym) ?? [];
        let klines4h = fetchedItem?.klines4h ?? [];
        if (!fetchedItem) {
          const [full15, full4h] = await Promise.all([
            input.marketData.getKlines(sym, '15m', 96).catch(() => klines15m),
            input.marketData.getKlines(sym, '4h', 60).catch(() => [] as Kline[]),
          ]);
          if (full15.length > 0) klines15m = full15;
          if (full4h.length > 0) klines4h = full4h;
        }
        if (klines15m.length === 0) return;
        const vpKlines = klines15m.length >= 3 ? klines15m : klines4h;
        const volumeProfile = computeVolumeProfile(vpKlines, row.price);
        const flow = await readCachedFlow(sym);
        const ai500Flow = toAi500DerivativesFlow(flow);
        let cand = scoreAi500WithVolumeProfile(
          {
            symbol: sym,
            price: row.price,
            quoteVolume24h: row.quoteVolume24h,
            changePercent24h: row.changePercent24h,
            fundingRate: row.fundingRate,
            klines15m,
            klines4h,
            openInterestUsd: row.openInterestUsd ?? null,
            oiChange1hPct: null,
            oiChange4hPct: null,
            btcReturn1hPct,
            btcReturn4hPct,
            btcRegime: btcMacroRegime?.regime ?? null,
            derivativesFlow: ai500Flow,
            volumeProfile,
          },
          scoreOpts,
        );
        // 仅在尚未凭原型达标、未方向冷却且初筛分处于 strongThr 临界带（[strongThr - 8, strongThr + 6]）时补拉 1 次真实 OI 历史，
        // 既防空心减仓盘凭中性 OI 虚高踩线误唤醒，也防真增仓临界标的因中性 OI 7.5/15 漏唤醒；
        // 已凭原型达标（qualified）、明显高分（> strongThr + 6）与明显低分（< strongThr - 8 且未达标）均零 OI 请求极速短路。
        const noteDirCooled =
          cand.bias !== 'neutral' && input.cooledDirections?.has(cand.bias) === true;
        if (
          typeof input.market?.openInterestHist === 'function' &&
          !noteDirCooled &&
          cand.wallBlocked !== true &&
          cand.counterMacro !== true &&
          !(cand.qualified === true && cand.archetype !== 'compression') &&
          cand.score >= strongThr - 8 &&
          cand.score <= strongThr + 6
        ) {
          try {
            const hist = await input.market.openInterestHist(sym, '1h', 6).catch(() => []);
            const vals = hist
              .map((h) => Number(h.sumOpenInterest))
              .filter((v) => Number.isFinite(v) && v > 0);
            if (vals.length >= 2) {
              const latest = vals[vals.length - 1]!;
              const prev1 = vals[vals.length - 2]!;
              const ch1h = ((latest - prev1) / prev1) * 100;
              const ch4h = vals.length >= 5 ? ((latest - vals[vals.length - 5]!) / vals[vals.length - 5]!) * 100 : null;
              cand = scoreAi500WithVolumeProfile(
                {
                  symbol: sym,
                  price: row.price,
                  quoteVolume24h: row.quoteVolume24h,
                  changePercent24h: row.changePercent24h,
                  fundingRate: row.fundingRate,
                  klines15m,
                  klines4h,
                  openInterestUsd: row.openInterestUsd ?? null,
                  oiChange1hPct: ch1h,
                  oiChange4hPct: ch4h,
                  btcReturn1hPct,
                  btcReturn4hPct,
                  btcRegime: btcMacroRegime?.regime ?? null,
                  derivativesFlow: ai500Flow,
                  volumeProfile,
                },
                scoreOpts,
              );
            }
          } catch {
            /* 忽略 OI 补拉异常，沿用初筛分 */
          }
        }
        scoredNoteSymSet.add(sym);
        noteCandidates.push(cand);
      });

      const scoredNoteMatches = noteMatches.filter((m) =>
        scoredNoteSymSet.has(normalizeSymbol(m.note.symbol)),
      );
      const noteTrigger = evaluateAnomalyCandidates({
        candidates: noteCandidates,
        shockBySymbol: new Map(),
        noteMatches: scoredNoteMatches,
        heldSymbols: heldSet,
        pendingSymbols: pendingSet,
        cooldownUntilBySymbol: input.cooldownUntilBySymbol,
        handledShockBySymbol: input.handledShockBySymbol,
        reentryCooldownUntilBySymbol: input.reentryCooldownUntilBySymbol,
        requireCandidateForNoteMatch: true,
        strongThreshold: strongThr,
        requireTradableNote: true,
        cooledDirections: input.cooledDirections,
        nowMs,
      });
      if (noteTrigger) {
        return noteTrigger;
      }
      log.debug(
        `观察笔记触价标的均未通过 Switch B 准入门禁（≥${strongThr}分或可执行原型达标/非贴墙/同向/未方向冷却），跳过无效唤醒：${noteCandidates.map((c) => `${c.symbol}=${c.score}分(${c.bias}${c.qualified ? ',达标' : ''}${c.wallBlocked ? ',贴墙' : ''})`).join(', ')}`,
      );
    }
  }

  const vpBySym = new Map<string, VolumeProfileResult | null>();
  const flowBySym = new Map<string, ReturnType<typeof toAi500DerivativesFlow>>();
  const candidates: Ai500Candidate[] = [];
  for (const [sym, item] of fetched) {
    if (!heldSet.has(sym) && !CORE_MAJOR_SYMBOL_SET.has(sym)) {
      if (isNonCryptoAsset(sym)) continue;
      const requiredOi = pulseEligibleSet.has(sym) ? PULSE_MIN_OI_USD : ALT_SCAN_MIN_OI_USD;
      if (
        item.row.openInterestUsd !== undefined &&
        item.row.openInterestUsd !== null &&
        Number.isFinite(item.row.openInterestUsd) &&
        item.row.openInterestUsd < requiredOi
      ) {
        continue;
      }
    }
    const vpKlines = item.klines15m.length >= 3 ? item.klines15m : item.klines4h;
    const volumeProfile = computeVolumeProfile(vpKlines, item.row.price);
    vpBySym.set(sym, volumeProfile);
    const ai500Flow = toAi500DerivativesFlow(await readCachedFlow(sym));
    flowBySym.set(sym, ai500Flow);
    candidates.push(
      scoreAi500WithVolumeProfile(
        {
          symbol: sym,
          price: item.row.price,
          quoteVolume24h: item.row.quoteVolume24h,
          changePercent24h: item.row.changePercent24h,
          fundingRate: item.row.fundingRate,
          klines15m: item.klines15m,
          klines4h: item.klines4h,
          openInterestUsd: item.row.openInterestUsd ?? null,
          oiChange1hPct: null,
          oiChange4hPct: null,
          btcReturn1hPct,
          btcReturn4hPct,
          btcRegime: btcMacroRegime?.regime ?? null,
          derivativesFlow: ai500Flow,
          volumeProfile,
        },
        scoreOpts,
      ),
    );
  }

  /*
   * BUG-9 修复：对初筛分数可能触发异动唤醒的 Top 6 候补标的补拉 1 次真实 OI 历史，
   * 用真实 oiChange1hPct / oiChange4hPct 重算分数，同时消除：
   *  1) 真增仓起爆被中性 7.5/15 少算 4.5~7.5 分导致漏唤醒；
   *  2) OI 背离空心波动被中性 7.5/15 虚高 +3~5 分导致误唤醒。
   * 仅保留实际有资格在 Step 4 触发新开仓唤醒的候补，避免持仓/挂单/冷却/逆宏观/compression/高危警示占用 6 个 OI 配额。
   */
  if (typeof input.market?.openInterestHist === 'function') {
    const provisionalFloor = Math.max(66, strongThr - 10);
    const topNeedsOi = [...candidates]
      .filter(
        (c) =>
          c.symbol !== 'BTCUSDT' &&
          !heldSet.has(c.symbol) &&
          !pendingSet.has(c.symbol) &&
          !isNonCryptoAsset(c.symbol) &&
          !isStableBaseAsset(c.symbol) &&
          !isEntryCooling(c.symbol) &&
          c.bias !== 'neutral' &&
          input.cooledDirections?.has(c.bias) !== true &&
          c.wallBlocked !== true &&
          c.counterMacro !== true &&
          c.archetype !== 'compression' &&
          !c.tags.some((t) => ANOMALY_DISQUALIFYING_WARNING_RE.test(t)) &&
          c.score >= provisionalFloor,
      )
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);

    if (topNeedsOi.length > 0) {
      const oiBySym = new Map<string, { ch1h: number | null; ch4h: number | null }>();
      await mapConcurrent(topNeedsOi, ANOMALY_CONCURRENCY, async (c) => {
        try {
          const hist = await input.market!.openInterestHist(c.symbol, '1h', 6).catch(() => []);
          const vals = hist
            .map((h) => Number(h.sumOpenInterest))
            .filter((v) => Number.isFinite(v) && v > 0);
          let ch1h: number | null = null;
          let ch4h: number | null = null;
          if (vals.length >= 2) {
            const latest = vals[vals.length - 1]!;
            const prev1 = vals[vals.length - 2]!;
            ch1h = ((latest - prev1) / prev1) * 100;
            if (vals.length >= 5) {
              const prev4 = vals[vals.length - 5]!;
              ch4h = ((latest - prev4) / prev4) * 100;
            }
          }
          oiBySym.set(c.symbol, { ch1h, ch4h });
        } catch {
          /* OI 拉取失败回退原初筛分 */
        }
      });

      for (let i = 0; i < candidates.length; i++) {
        const cur = candidates[i]!;
        const oi = oiBySym.get(cur.symbol);
        const item = fetched.get(cur.symbol);
        if (!oi || !item || (oi.ch1h === null && oi.ch4h === null)) continue;
        candidates[i] = scoreAi500WithVolumeProfile(
          {
            symbol: cur.symbol,
            price: item.row.price,
            quoteVolume24h: item.row.quoteVolume24h,
            changePercent24h: item.row.changePercent24h,
            fundingRate: item.row.fundingRate,
            klines15m: item.klines15m,
            klines4h: item.klines4h,
            openInterestUsd: item.row.openInterestUsd ?? null,
            oiChange1hPct: oi.ch1h,
            oiChange4hPct: oi.ch4h,
            btcReturn1hPct,
            btcReturn4hPct,
            btcRegime: btcMacroRegime?.regime ?? null,
            derivativesFlow: flowBySym.get(cur.symbol) ?? null,
            volumeProfile: vpBySym.get(cur.symbol) ?? null,
          },
          scoreOpts,
        );
      }
    }
  }

  return evaluateAnomalyCandidates({
    candidates,
    shockBySymbol,
    heldSymbols: heldSet,
    pendingSymbols: pendingSet,
    cooldownUntilBySymbol: input.cooldownUntilBySymbol,
    handledShockBySymbol: input.handledShockBySymbol,
    reentryCooldownUntilBySymbol: input.reentryCooldownUntilBySymbol,
    strongThreshold: strongThr,
    requireTradableNote: true,
    cooledDirections: input.cooledDirections,
    nowMs,
  });
}
