/**
 * 动量狙击（`momentum_sniper` · v2.0）Solo Commander V2 完整多周期情报简报构建器
 * (`packages/server/src/sniper/briefing.ts`)
 *
 * 1:1 复刻原版实盘工作流中 AI 指挥官在下单前通过 `deep_analyze.mjs` + `microstructure.mjs` + `binance_api.mjs status`
 * 审阅的全部真实市场证据（全部经 `MarketPort` 共享限流通道获取，零裸 fetch）：
 *   - 候选标的完整五周期 K 线：1D（近 10 根）+ 4H（近 10 根）+ 1H（近 12 根）+ 15m（近 12 根）+ 1m（近 10 根），
 *     逐根标注涨跌幅、成交额、主动买盘占比与上下影线占比（`Wk: up/lo`）；
 *   - 多周期 EMA9 / EMA21 / EMA50 / RSI14 / ATR% 与 4H/1H/15m 真实结构波段高低点（Swing Pivots）；
 *   - 实时 L2 盘口深度（Top-5 / Top-20 / Top-50、买卖失衡、点差 bps、前排最大挂单墙位置与距现价百分比）；
 *   - 衍生品状态（8h 资金费率、永续相对指数基差、1H OI 趋势、15m 主动买卖比）；
 *   - BTC 实时四周期行情（4H / 1H / 15m / 1m 近期 K 线与节拍状态）；
 *   - 当前账户风险态势（权益、可用保证金、正常/冷却档、在途持仓/限价挂单、剩余热力、上次 WAIT 观察备忘与参考审计底单）。
 */

import type { Kline, MomentumSniperProfileSpec, PositionSide } from '@aq/shared';
import type { OrderBookDepthSnapshot } from '../binance/market.js';
import type { MarketPort } from '../market/port.js';
import type { SniperAuditResult } from './auditor.js';
import type { SniperMicrostructureVerdict } from './microstructure.js';
import {
  sniperAtrPct,
  sniperBias,
  sniperEma,
  sniperRsi,
  type SniperBtcContext,
  type SniperRadarHit,
} from './radar.js';
import type {
  PersistedSniperPendingPlan,
  PersistedSniperPositionPlan,
  PersistedSniperWatchNote,
} from './stateStore.js';

export interface SniperBtcFullTape {
  context: SniperBtcContext | null;
  k4h: Kline[];
  k1h: Kline[];
  k15m: Kline[];
  k1m: Kline[];
}

export interface SniperOrderbookWall {
  price: number;
  usd: number;
  distPct: number;
}

export interface SniperBriefingPacket {
  symbol: string;
  side: PositionSide;
  fetchedAtIso: string;
  k1d: Kline[];
  k4h: Kline[];
  k1h: Kline[];
  k15m: Kline[];
  k1m: Kline[];
  depth: OrderBookDepthSnapshot | null;
  top5BidUsd: number | null;
  top5AskUsd: number | null;
  top5ImbPct: number | null;
  top20BidUsd: number | null;
  top20AskUsd: number | null;
  top50TotalUsd: number | null;
  largestBidWalls: SniperOrderbookWall[];
  largestAskWalls: SniperOrderbookWall[];
  oiCurve1h: string | null;
  takerRatio15m: string | null;
  promptText: string;
}

function fmtPx(price: number): string {
  if (!Number.isFinite(price) || price === 0) return '0';
  const abs = Math.abs(price);
  const dec = abs >= 1000 ? 2 : abs >= 10 ? 3 : abs >= 1 ? 4 : abs >= 0.05 ? 5 : 6;
  return price.toFixed(dec).replace(/\.?0+$/, '');
}

function fmtTimeUtc8(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '--';
  const d = new Date(ms + 8 * 3_600_000);
  return d.toISOString().slice(5, 16).replace('T', ' ');
}

function fmtUsdCompact(usd: number | null): string {
  if (usd === null || !Number.isFinite(usd)) return 'N/A';
  const abs = Math.abs(usd);
  if (abs >= 1e9) return `$${(usd / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `$${(usd / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `$${(usd / 1e3).toFixed(1)}k`;
  return `$${usd.toFixed(0)}`;
}

function findSwingPivots(
  candles: readonly Kline[],
  left = 2,
  right = 2,
): { highs: Array<{ t: string; p: number }>; lows: Array<{ t: string; p: number }> } {
  const closed = candles.length > 1 ? candles.slice(0, -1) : candles;
  const highs: Array<{ t: string; p: number }> = [];
  const lows: Array<{ t: string; p: number }> = [];
  for (let i = left; i < closed.length - right; i += 1) {
    const cur = closed[i]!;
    let isH = true;
    let isL = true;
    for (let j = i - left; j <= i + right; j += 1) {
      if (j === i) continue;
      if (closed[j]!.high >= cur.high) isH = false;
      if (closed[j]!.low <= cur.low) isL = false;
    }
    if (isH) highs.push({ t: fmtTimeUtc8(cur.openTime), p: cur.high });
    if (isL) lows.push({ t: fmtTimeUtc8(cur.openTime), p: cur.low });
  }
  return { highs: highs.slice(-5), lows: lows.slice(-5) };
}

function formatCandleRows(candles: readonly Kline[], count: number): string {
  if (candles.length === 0) return '  (无数据)';
  return candles
    .slice(-count)
    .map((k, idx, arr) => {
      const chg = k.open > 0 ? ((k.close - k.open) / k.open) * 100 : 0;
      const range = k.high - k.low;
      const upWk = range > 0 ? ((k.high - Math.max(k.open, k.close)) / range) * 100 : 0;
      const loWk = range > 0 ? ((Math.min(k.open, k.close) - k.low) / range) * 100 : 0;
      const qv = k.quoteVolume && k.quoteVolume > 0 ? k.quoteVolume : k.volume * k.close;
      const liveTag = idx === arr.length - 1 ? '*' : ' ';
      return (
        `  ${fmtTimeUtc8(k.openTime)}${liveTag}| O:${fmtPx(k.open)} H:${fmtPx(k.high)} L:${fmtPx(k.low)} C:${fmtPx(k.close)} ` +
        `(${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%) | QV:${fmtUsdCompact(qv)} Wk:${Math.round(upWk)}/${Math.round(loWk)}`
      );
    })
    .join('\n');
}

function summarizeTimeframeLine(label: string, candles: readonly Kline[]): string {
  if (candles.length < 10) return `  ${label.padEnd(3)}: 数据不足`;
  const closes = candles.map((k) => k.close);
  const last = closes[closes.length - 1]!;
  const e9 = sniperEma(closes.slice(-60), 9);
  const e21 = sniperEma(closes.slice(-80), 21);
  const e50 = closes.length >= 50 ? sniperEma(closes.slice(-100), 50) : null;
  const rsi = sniperRsi(closes, 14);
  const atr = sniperAtrPct(candles, 14);
  const bias = sniperBias(candles);
  const dE9 = e9 > 0 ? ((last - e9) / e9) * 100 : 0;
  return (
    `  ${label.padEnd(3)}: Bias=${bias} | EMA9=${fmtPx(e9)}(${dE9 >= 0 ? '+' : ''}${dE9.toFixed(2)}%) ` +
    `EMA21=${fmtPx(e21)}${e50 ? ` EMA50=${fmtPx(e50)}` : ''} | RSI14=${rsi.toFixed(1)} ATR%=${atr.toFixed(2)}%`
  );
}

function extractTopWalls(
  levels: ReadonlyArray<[number, number]>,
  mid: number,
  topN = 3,
): SniperOrderbookWall[] {
  if (!(mid > 0) || levels.length === 0) return [];
  return levels
    .slice(0, 50)
    .map(([price, qty]) => ({
      price,
      usd: price * qty,
      distPct: ((price - mid) / mid) * 100,
    }))
    .filter((w) => Number.isFinite(w.usd) && w.usd > 0)
    .sort((a, b) => b.usd - a.usd)
    .slice(0, topN);
}

function sumDepth(levels: ReadonlyArray<[number, number]>, count: number): number {
  let sum = 0;
  const n = Math.min(levels.length, count);
  for (let i = 0; i < n; i += 1) {
    const [p, q] = levels[i]!;
    if (Number.isFinite(p) && Number.isFinite(q) && p > 0 && q > 0) sum += p * q;
  }
  return sum;
}

/** 获取 BTC 四周期完整行情（每轮周期只拉一次，供该周期所有候选共享）。 */
export async function fetchSniperBtcFullTape(
  market: MarketPort,
  btcContext: SniperBtcContext | null,
): Promise<SniperBtcFullTape> {
  const [k4h, k1h, k15m, k1m] = await Promise.all([
    market.klines('BTCUSDT', '4h', 30).catch(() => [] as Kline[]),
    market.klines('BTCUSDT', '1h', 30).catch(() => [] as Kline[]),
    market.klines('BTCUSDT', '15m', 30).catch(() => [] as Kline[]),
    market.klines('BTCUSDT', '1m', 15).catch(() => [] as Kline[]),
  ]);
  return { context: btcContext, k4h, k1h, k15m, k1m };
}

/**
 * 为单个通过基础流动性门禁的 A+ 雷达命中构建完整 Solo Commander V2 简报包。
 */
export async function buildSniperCommanderBriefing(input: {
  market: MarketPort;
  hit: SniperRadarHit;
  micro: SniperMicrostructureVerdict;
  depth: OrderBookDepthSnapshot | null;
  refAudit: SniperAuditResult;
  btcTape: SniperBtcFullTape;
  profile: MomentumSniperProfileSpec;
  account: {
    equity: number;
    availableBalance: number;
    cooldownActive: boolean;
    consecutiveLosses: number;
    openHeatUsd: number;
    maxHeatPct: number;
    activeRiskSlots: number;
    maxPositions: number;
    freeRolledCount: number;
    openPositions: ReadonlyArray<PersistedSniperPositionPlan>;
    pendingPlans: ReadonlyArray<PersistedSniperPendingPlan>;
  };
  previousWatchNote?: PersistedSniperWatchNote | null;
  nowMs?: number;
}): Promise<SniperBriefingPacket> {
  const {
    market,
    hit,
    micro,
    depth,
    refAudit,
    btcTape,
    profile,
    account,
    previousWatchNote,
    nowMs = Date.now(),
  } = input;

  // 拉取雷达未自带的 1D（大结构/历史压力支撑）、1m（当前瞬时盘面转折与尖刺检测）以及可选 OI / Taker 曲线
  const [k1d, k1m, oiHist, takerHist] = await Promise.all([
    market.klines(hit.symbol, '1d', 30).catch(() => [] as Kline[]),
    market.klines(hit.symbol, '1m', 15).catch(() => [] as Kline[]),
    market.openInterestHist(hit.symbol, '1h', 8).catch(() => []),
    market.takerBuySellVolume(hit.symbol, '15m', 8).catch(() => []),
  ]);

  let top5BidUsd: number | null = null;
  let top5AskUsd: number | null = null;
  let top5ImbPct: number | null = null;
  let top20BidUsd: number | null = null;
  let top20AskUsd: number | null = null;
  let top50TotalUsd: number | null = null;
  let largestBidWalls: SniperOrderbookWall[] = [];
  let largestAskWalls: SniperOrderbookWall[] = [];

  if (depth && depth.bids.length > 0 && depth.asks.length > 0) {
    const mid = (depth.bestBid + depth.bestAsk) / 2;
    top5BidUsd = sumDepth(depth.bids, 5);
    top5AskUsd = sumDepth(depth.asks, 5);
    const t5 = top5BidUsd + top5AskUsd;
    top5ImbPct = t5 > 0 ? ((top5BidUsd - top5AskUsd) / t5) * 100 : 0;
    top20BidUsd = sumDepth(depth.bids, 20);
    top20AskUsd = sumDepth(depth.asks, 20);
    top50TotalUsd = sumDepth(depth.bids, 50) + sumDepth(depth.asks, 50);
    largestBidWalls = extractTopWalls(depth.bids, mid, 3);
    largestAskWalls = extractTopWalls(depth.asks, mid, 3);
  }

  const oiCurve1h =
    oiHist.length > 0
      ? oiHist
          .slice(-6)
          .map((x) => `${fmtTimeUtc8(x.timestamp).slice(6)}:${fmtUsdCompact(Number(x.sumOpenInterestValue))}`)
          .join(' -> ')
      : null;

  const takerRatio15m =
    takerHist.length > 0
      ? takerHist
          .slice(-6)
          .map((x) => {
            const ratio = x.sellVol > 0 ? x.buyVol / x.sellVol : x.buyVol > 0 ? 9.99 : 1;
            return `${fmtTimeUtc8(x.timestamp).slice(6)}:${ratio.toFixed(2)}`;
          })
          .join(' -> ')
      : null;

  const piv4h = findSwingPivots(hit.k4h, 2, 2);
  const piv1h = findSwingPivots(hit.k1h, 2, 2);
  const piv15m = findSwingPivots(hit.k15m, 2, 2);

  const lines: string[] = [];
  lines.push(
    `=== 候选雷达信号: ${hit.symbol} ${hit.side.toUpperCase()} (${hit.dir}) | 评分 ${micro.adjustedScore} ===`,
  );
  lines.push(
    `现价=${fmtPx(hit.lastPrice)} | Mark=${fmtPx(hit.markPrice)} | 24h=${hit.chg24hPct >= 0 ? '+' : ''}${hit.chg24hPct}% | 24h成交额=$${hit.vol24hM}M`,
  );
  lines.push(
    `动量: eff1H=${hit.eff1h} eff15m=${hit.eff15m} | ATR1H=${hit.atr1hPct}% | RSI1H=${hit.rsi1h} RSI15m=${hit.rsi15m} | dEMA9_15m=${hit.distEma9Pct >= 0 ? '+' : ''}${hit.distEma9Pct}%`,
  );
  lines.push(
    `衍生品: 8h资金费=${hit.fundingPct >= 0 ? '+' : ''}${hit.fundingPct.toFixed(4)}% | 永续基差(Mark-Index)=${hit.basisPct !== null ? `${hit.basisPct >= 0 ? '+' : ''}${hit.basisPct.toFixed(4)}%` : 'N/A'}`,
  );
  if (oiCurve1h) lines.push(`1H 持仓量(OI): ${oiCurve1h}`);
  if (takerRatio15m) lines.push(`15m 主动买卖比(Taker B/S): ${takerRatio15m}`);

  lines.push('');
  lines.push('--- 实时盘口与挂单墙 (L2 Orderbook) ---');
  if (depth) {
    lines.push(
      `Bid1=${fmtPx(depth.bestBid)} | Ask1=${fmtPx(depth.bestAsk)} | Spread=${depth.spreadBps.toFixed(2)} bps`,
    );
    lines.push(
      `Top5: Bid ${fmtUsdCompact(top5BidUsd)} / Ask ${fmtUsdCompact(top5AskUsd)} (Imb ${top5ImbPct !== null ? `${top5ImbPct >= 0 ? '+' : ''}${top5ImbPct.toFixed(1)}%` : 'N/A'})`,
    );
    lines.push(
      `Top20: Bid ${fmtUsdCompact(top20BidUsd)} / Ask ${fmtUsdCompact(top20AskUsd)} (Imb ${micro.top20Imb !== null ? `${micro.top20Imb >= 0 ? '+' : ''}${(micro.top20Imb * 100).toFixed(1)}%` : 'N/A'}) | Top50总深 ${fmtUsdCompact(top50TotalUsd)}`,
    );
    if (largestBidWalls.length > 0) {
      lines.push(
        `最大买墙(Bid): ${largestBidWalls.map((w) => `${fmtPx(w.price)}(${w.distPct.toFixed(2)}%, ${fmtUsdCompact(w.usd)})`).join(' | ')}`,
      );
    }
    if (largestAskWalls.length > 0) {
      lines.push(
        `最大卖墙(Ask): ${largestAskWalls.map((w) => `${fmtPx(w.price)}(+${w.distPct.toFixed(2)}%, ${fmtUsdCompact(w.usd)})`).join(' | ')}`,
      );
    }
  } else {
    lines.push('盘口深度暂缺（参考 24h 成交额与 K 线结构判断）。');
  }
  const microWarnChecks = micro.checks.filter((c) => !c.pass);
  if (microWarnChecks.length > 0) {
    lines.push(
      `⚠️ 盘口/结构警示项: ${microWarnChecks.map((c) => `${c.name}(${c.detail})`).join('；')}`,
    );
  } else {
    lines.push('✓ 6 点微观盘口预检全绿。');
  }

  lines.push('');
  lines.push('--- 多周期指标概览 ---');
  if (k1d.length >= 10) lines.push(summarizeTimeframeLine('1D', k1d));
  lines.push(summarizeTimeframeLine('4H', hit.k4h));
  lines.push(summarizeTimeframeLine('1H', hit.k1h));
  lines.push(summarizeTimeframeLine('15m', hit.k15m));

  lines.push('');
  lines.push('--- 真实结构波段拐点 (Swing Pivots，用于放置防插针 SL 与识别压力支撑) ---');
  lines.push(
    `  4H 高点: ${piv4h.highs.map((p) => `${fmtPx(p.p)}@${p.t}`).join(' | ') || '无'}`,
  );
  lines.push(
    `  4H 低点: ${piv4h.lows.map((p) => `${fmtPx(p.p)}@${p.t}`).join(' | ') || '无'}`,
  );
  lines.push(
    `  1H 高点: ${piv1h.highs.map((p) => `${fmtPx(p.p)}@${p.t}`).join(' | ') || '无'}`,
  );
  lines.push(
    `  1H 低点: ${piv1h.lows.map((p) => `${fmtPx(p.p)}@${p.t}`).join(' | ') || '无'}`,
  );
  lines.push(
    `  15m 高点: ${piv15m.highs.map((p) => `${fmtPx(p.p)}@${p.t}`).join(' | ') || '无'}`,
  );
  lines.push(
    `  15m 低点: ${piv15m.lows.map((p) => `${fmtPx(p.p)}@${p.t}`).join(' | ') || '无'}`,
  );

  lines.push('');
  lines.push('--- 候选 K 线价格行为（末尾带 * 为当前未收盘 K 线，Wk=上影%/下影%）---');
  if (k1d.length > 0) {
    lines.push('[1D 近 8 根]');
    lines.push(formatCandleRows(k1d, 8));
  }
  lines.push('[4H 近 8 根]');
  lines.push(formatCandleRows(hit.k4h, 8));
  lines.push('[1H 近 10 根]');
  lines.push(formatCandleRows(hit.k1h, 10));
  lines.push('[15m 近 10 根]');
  lines.push(formatCandleRows(hit.k15m, 10));
  if (k1m.length > 0) {
    lines.push('[1m 近 8 根（瞬时盘口/是否正在拉飞或砸盘）]');
    lines.push(formatCandleRows(k1m, 8));
  }

  lines.push('');
  lines.push('--- BTC 大盘节拍 ---');
  if (btcTape.context) {
    lines.push(
      `BTC 现价=${fmtPx(btcTape.context.price)} | 4H=${btcTape.context.bias4h} 1H=${btcTape.context.bias1h}(${btcTape.context.chg1hPct >= 0 ? '+' : ''}${btcTape.context.chg1hPct.toFixed(2)}%) 15m=${btcTape.context.bias15m}(${btcTape.context.chg15mPct >= 0 ? '+' : ''}${btcTape.context.chg15mPct.toFixed(2)}%) | 警报=${btcTape.context.tapeAlert}`,
    );
  }
  if (btcTape.k1h.length > 0) {
    lines.push('[BTC 1H 近 5 根]');
    lines.push(formatCandleRows(btcTape.k1h, 5));
  }
  if (btcTape.k15m.length > 0) {
    lines.push('[BTC 15m 近 6 根]');
    lines.push(formatCandleRows(btcTape.k15m, 6));
  }
  if (btcTape.k1m.length > 0) {
    lines.push('[BTC 1m 近 5 根]');
    lines.push(formatCandleRows(btcTape.k1m, 5));
  }

  lines.push('');
  lines.push('--- 账户风险与当前组合 ---');
  const openHeatPct = account.equity > 0 ? (account.openHeatUsd / account.equity) * 100 : 0;
  lines.push(
    `权益=${account.equity.toFixed(2)} U | 可用=${account.availableBalance.toFixed(2)} U | 风险档=${account.cooldownActive ? `冷却降档(${profile.cooldownRiskPct}%)` : `标准档(${profile.targetRiskPct}%)`} | 连亏=${account.consecutiveLosses}`,
  );
  lines.push(
    `槽位=${account.activeRiskSlots}/${account.maxPositions}（免费奔跑 ${account.freeRolledCount}）| 热力=${openHeatPct.toFixed(1)}%/${account.maxHeatPct.toFixed(1)}%（已占 ${account.openHeatUsd.toFixed(2)} U）`,
  );
  if (account.openPositions.length > 0) {
    lines.push(
      `在途持仓: ${account.openPositions.map((p) => `${p.symbol} ${p.side.toUpperCase()}@${fmtPx(p.entryPrice)} [${p.stage}] SL=${fmtPx(p.initialSl)}`).join('；')}`,
    );
  } else {
    lines.push('在途持仓: 空仓');
  }
  if (account.pendingPlans.length > 0) {
    lines.push(
      `待成交限价挂单: ${account.pendingPlans.map((p) => `${p.symbol} ${p.side.toUpperCase()}@${fmtPx(p.limitPrice)} SL=${fmtPx(p.initialSl)}`).join('；')}`,
    );
  }

  lines.push('');
  lines.push('--- 确定性 solo_tools 参考底单（供参考，你可亲自指定更精准的结构 SL / 限价入场位 / 杠杆）---');
  lines.push(
    `参考入场=${fmtPx(refAudit.entry)} | 参考SL=${fmtPx(refAudit.sl)}(-${refAudit.dSlPct}%) | TP1(+${profile.tp1R}R)=${fmtPx(refAudit.tp1)}(+${refAudit.dTp1Pct}%) | TP2(+${profile.tp2R}R)=${fmtPx(refAudit.tp2)}(+${refAudit.dTp2Pct}%) | ${refAudit.leverage}x逐仓(Liq=${fmtPx(refAudit.estLiqPrice)}, ${refAudit.liqToSlRatio}x SL) | NetRR=${refAudit.netRrTaker}:1 | Risk=${refAudit.worstRiskPct}% (${refAudit.worstRiskUsd.toFixed(2)}U) | 底单审计=${refAudit.approved ? 'PASS' : `FAIL(${refAudit.fails.join('；')})`}`,
  );
  lines.push(
    `硬风控红线（最终由代码强审计不可绕过）：逐仓 ${profile.minLeverage}–${profile.maxLeverage}x、SL 距 ∈ [1.50%, 4.50%]（推荐 2.0%–3.5% 防插针）、LiqRatio ≥ ${profile.minLiqToSlRatio}x SL、双边 Taker NetRR ≥ ${account.cooldownActive ? profile.cooldownMinNetRr : profile.minNetRr}:1。`,
  );

  if (previousWatchNote && nowMs - previousWatchNote.atMs <= 45 * 60_000) {
    const minsAgo = Math.max(1, Math.round((nowMs - previousWatchNote.atMs) / 60_000));
    lines.push('');
    lines.push(
      `--- 你 ${minsAgo} 分钟前对 ${hit.symbol} 的观察记录（上轮选择了 WAIT）---`,
    );
    lines.push(`当时价格=${fmtPx(previousWatchNote.price)} | 观察条件: ${previousWatchNote.note}`);
  }

  return {
    symbol: hit.symbol,
    side: hit.side,
    fetchedAtIso: new Date(nowMs).toISOString(),
    k1d,
    k4h: hit.k4h,
    k1h: hit.k1h,
    k15m: hit.k15m,
    k1m,
    depth,
    top5BidUsd,
    top5AskUsd,
    top5ImbPct,
    top20BidUsd,
    top20AskUsd,
    top50TotalUsd,
    largestBidWalls,
    largestAskWalls,
    oiCurve1h,
    takerRatio15m,
    promptText: lines.join('\n'),
  };
}
