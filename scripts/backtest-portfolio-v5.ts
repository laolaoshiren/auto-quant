/**
 * AutoQuant V5 1:1 Production-Code Multi-Universe Backtest & Orthogonal Ablation CLI
 * (`scripts/backtest-portfolio-v5.ts`)
 *
 * Strictly imports REAL production modules from `packages/server/src/v4/*` and
 * `packages/shared/src/strategy.ts` (zero shadow formulas).
 *
 * Supports:
 *   - Datasets: 4Y-45, 2Y-35, U16 (unseen 16), Strict-U10 (strict unseen 10), Live-105d / 90d cache
 *   - Zero-lookahead poisoned truncation proof (`maxWeightDiff === 0`)
 *   - Real 8h/4h/1h funding accrual, intrabar SL + isolated liquidation & margin-cap invariants
 *   - Real Binance `minNotional` + `stepSize` / `minQty` lot-size rounding (faithfully captures $100U edge cases)
 *   - Per-sleeve attribution, symbol forensics, 6-phase intraday symmetry, 3 friction presets, half-year WFO splits
 *
 * Usage examples:
 *   npx.cmd tsx scripts/backtest-portfolio-v5.ts --datasets 4y,2y,u16,u10,live --profile adaptive --equity 1000
 *   npx.cmd tsx scripts/backtest-portfolio-v5.ts --datasets live --profile all --equity 100
 *   npx.cmd tsx scripts/backtest-portfolio-v5.ts --lookahead-proof --datasets 4y,live
 *   npx.cmd tsx scripts/backtest-portfolio-v5.ts --deadband-sweep --datasets 4y,2y,u16,u10,live
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Kline, PortfolioQuantProfileId, PositionView } from '@aq/shared';
import { portfolioQuantProfileFor } from '../packages/shared/src/strategy.js';
import {
  buildV4RebalancePlan,
  computeCarrySleeveWeights,
  computeCsmomSleeveWeights,
  computeDailyVol4h,
  computeDualPodPortfolioRiskScaling,
  computeFlowAttnSleeveWeights,
  computeMedianDailyDollarVol,
  computeTrendSleeveWeights,
  selectV4Universe,
} from '../packages/server/src/v4/index.js';

/* -------------------------------------------------------------------------- */
/*  Constants & Datasets                                                      */
/* -------------------------------------------------------------------------- */

const UNSEEN_16 = new Set([
  'WIFUSDT', 'TIAUSDT', 'WLDUSDT', 'STRKUSDT', 'ENAUSDT', 'ONDOUSDT',
  'ORDIUSDT', 'ARBUSDT', 'OPUSDT', '1000PEPEUSDT', 'SUIUSDT', 'FILUSDT',
  'ALGOUSDT', 'NEARUSDT', 'AAVEUSDT', 'UNIUSDT',
]);

const STRICT_UNSEEN_10 = new Set([
  'WIFUSDT', 'TIAUSDT', 'WLDUSDT', 'STRKUSDT', 'ENAUSDT', 'ONDOUSDT',
  'ORDIUSDT', 'APEUSDT', 'ZECUSDT', 'XMRUSDT',
]);

const FALLBACK_MIN_NOTIONAL: Record<string, number> = {
  BTCUSDT: 100,
  ETHUSDT: 20,
  SOLUSDT: 10,
  BNBUSDT: 10,
};

export interface SymbolMeta {
  minNotional: number;
  stepSize: number;
  minQty: number;
  onboardDate?: number;
}

export interface LoadedSeries {
  bars: Array<Kline | null>;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  quoteVolume: Float64Array;
  takerBuyQuote: Float64Array;
  funding: Float64Array;
  validCount: Int32Array;
  fundHist: Array<{ fundingTime: number; fundingRate: number }>;
  lastValidIdx: number;
}

export interface Dataset {
  name: string;
  barHours: number;
  times: number[];
  T: number;
  symbols: string[];
  series: Record<string, LoadedSeries>;
  meta: Record<string, SymbolMeta>;
}

export interface FrictionPreset {
  id: string;
  label: string;
  feeOneWayBps: number;
  slipOneWayBps: number;
  urgentFeeBps: number;
  urgentSlipBps: number;
  stopSlipBps: number;
  stopFeeBps: number;
}

export const FRICTION_PRESETS: Record<string, FrictionPreset> = {
  maker_6bp: {
    id: 'maker_6bp',
    label: '6bp Maker (SL30)',
    feeOneWayBps: 2,
    slipOneWayBps: 1,
    urgentFeeBps: 5,
    urgentSlipBps: 3,
    stopSlipBps: 30,
    stopFeeBps: 5,
  },
  taker_16bp: {
    id: 'taker_16bp',
    label: '16bp Taker (SL30)',
    feeOneWayBps: 5,
    slipOneWayBps: 3,
    urgentFeeBps: 5,
    urgentSlipBps: 3,
    stopSlipBps: 30,
    stopFeeBps: 5,
  },
  harsh_25bp_sl50: {
    id: 'harsh_25bp_sl50',
    label: '25bp Harsh (SL50)',
    feeOneWayBps: 7.5,
    slipOneWayBps: 5,
    urgentFeeBps: 7.5,
    urgentSlipBps: 5,
    stopSlipBps: 50,
    stopFeeBps: 7.5,
  },
};

function discoverDir(candidates: string[]): string | null {
  for (const dir of candidates) {
    if (dir && fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
  }
  return null;
}

function defaultDataDirs() {
  const localCache = path.join(process.cwd(), '.local', 'cache');
  const tempLive = path.join(os.tmpdir(), 'aq_live_105d');
  return {
    dir4y: discoverDir([
      process.env.AQ_BACKTEST_DATA_4Y ?? '',
      path.join(localCache, 'data-4y'),
    ]),
    dir2y: discoverDir([
      process.env.AQ_BACKTEST_DATA_2Y ?? '',
      path.join(localCache, 'data-2y'),
    ]),
    dirLive: discoverDir([
      process.env.AQ_BACKTEST_DATA_RECENT ?? '',
      tempLive,
      path.join(localCache, 'klines_90d_20261219'),
      path.join(localCache, 'klines_90d_20261216'),
    ]),
  };
}

function buildDataset(
  name: string,
  barHours: number,
  raw: Map<string, { symbol: string; klines: Kline[]; funding: Array<{ fundingTime: number; fundingRate: number }> }>,
  times: number[],
  meta: Record<string, SymbolMeta> = {},
): Dataset {
  const barMs = barHours * 3_600_000;
  const T = times.length;
  const timeIdx = new Map<number, number>();
  for (let i = 0; i < T; i += 1) timeIdx.set(times[i]!, i);
  const symbols = [...raw.keys()].sort();
  const series: Record<string, LoadedSeries> = {};

  for (const sym of symbols) {
    const obj = raw.get(sym)!;
    const bars = new Array<Kline | null>(T).fill(null);
    const open = new Float64Array(T).fill(NaN);
    const high = new Float64Array(T).fill(NaN);
    const low = new Float64Array(T).fill(NaN);
    const close = new Float64Array(T).fill(NaN);
    const quoteVolume = new Float64Array(T).fill(0);
    const takerBuyQuote = new Float64Array(T).fill(0);
    const funding = new Float64Array(T).fill(0);
    const validCount = new Int32Array(T);

    let lastValidIdx = -1;
    for (const k of obj.klines) {
      const idx = timeIdx.get(k.openTime);
      if (idx !== undefined) {
        open[idx] = k.open;
        high[idx] = k.high;
        low[idx] = k.low;
        close[idx] = k.close;
        quoteVolume[idx] = Number.isFinite(k.quoteVolume) ? k.quoteVolume : 0;
        takerBuyQuote[idx] = Number.isFinite(k.takerBuyQuote ?? NaN) ? (k.takerBuyQuote ?? 0) : 0;
        if (idx > lastValidIdx) lastValidIdx = idx;
        bars[idx] = k;
      }
    }
    let vc = 0;
    for (let i = 0; i < T; i += 1) {
      if (bars[i]) vc += 1;
      validCount[i] = vc;
    }

    const seen = new Set<number>();
    const fundHist: Array<{ fundingTime: number; fundingRate: number }> = [];
    for (const f of obj.funding) {
      const sec = Math.round(f.fundingTime / 1000);
      if (seen.has(sec)) continue;
      seen.add(sec);
      fundHist.push({ fundingTime: f.fundingTime, fundingRate: f.fundingRate });
      // Map each settlement to the first bar whose openTime >= fundingTime (handles 1h/4h/8h settlements!)
      const snapped = Math.ceil(f.fundingTime / barMs) * barMs;
      const idx = timeIdx.get(snapped);
      if (idx !== undefined) funding[idx]! += f.fundingRate;
    }
    fundHist.sort((a, b) => a.fundingTime - b.fundingTime);

    series[sym] = {
      bars,
      open,
      high,
      low,
      close,
      quoteVolume,
      takerBuyQuote,
      funding,
      validCount,
      fundHist,
      lastValidIdx,
    };
  }

  return { name, barHours, times, T, symbols, series, meta };
}

function tupleToKline(k: number[], barMs: number): Kline {
  const c = k[4]!;
  const qv = Number.isFinite(k[5]!) ? k[5]! : 0;
  const tbq = Number.isFinite(k[6] ?? NaN) ? k[6]! : 0;
  return {
    openTime: k[0]!,
    closeTime: k[0]! + barMs - 1,
    open: k[1]!,
    high: k[2]!,
    low: k[3]!,
    close: c,
    volume: c > 0 ? qv / c : 0,
    quoteVolume: qv,
    trades: 0,
    takerBuyBase: c > 0 ? tbq / c : 0,
    takerBuyQuote: tbq,
  };
}

export function loadDataset4y(dir: string): Dataset {
  const barMs = 4 * 3_600_000;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
  const raw = new Map<string, { symbol: string; klines: Kline[]; funding: Array<{ fundingTime: number; fundingRate: number }> }>();
  for (const f of files) {
    const obj = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (Array.isArray(obj.klines) && obj.klines.length >= 2000) {
      raw.set(obj.symbol, {
        symbol: obj.symbol,
        klines: (obj.klines as number[][]).map((k) => tupleToKline(k, barMs)),
        funding: ((obj.funding || []) as number[][]).map((x) => ({ fundingTime: x[0]!, fundingRate: x[1]! })),
      });
    }
  }
  const times = raw.get('BTCUSDT')!.klines.map((k) => k.openTime);
  return buildDataset('4Y-45', 4, raw, times);
}

export function loadDataset2y4h(dir: string, filterSet: Set<string> | null, label: string): Dataset {
  const FOUR_H = 4 * 3_600_000;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
  const raw = new Map<string, { symbol: string; klines: Kline[]; funding: Array<{ fundingTime: number; fundingRate: number }> }>();
  for (const f of files) {
    const obj = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (filterSet && !filterSet.has(obj.symbol)) continue;
    if (!Array.isArray(obj.klines) || obj.klines.length < 4000) continue;
    const buckets = new Map<number, number[]>();
    for (const k of obj.klines as number[][]) {
      const b = Math.floor(k[0]! / FOUR_H) * FOUR_H;
      let cur = buckets.get(b);
      if (!cur) {
        cur = [b, k[1]!, k[2]!, k[3]!, k[4]!, k[5] || 0, k[6] || 0, 1];
        buckets.set(b, cur);
      } else {
        if (k[2]! > cur[2]!) cur[2] = k[2]!;
        if (k[3]! < cur[3]!) cur[3] = k[3]!;
        cur[4] = k[4]!;
        cur[5]! += k[5] || 0;
        cur[6]! += k[6] || 0;
        cur[7]! += 1;
      }
    }
    const klines4h = [...buckets.values()]
      .filter((x) => x[7] === 4)
      .sort((a, b) => a[0]! - b[0]!)
      .map((x) => tupleToKline(x, FOUR_H));
    if (klines4h.length >= 1000) {
      raw.set(obj.symbol, {
        symbol: obj.symbol,
        klines: klines4h,
        funding: ((obj.funding || []) as number[][]).map((x) => ({ fundingTime: x[0]!, fundingRate: x[1]! })),
      });
    }
  }
  let ref: Kline[] = [];
  for (const o of raw.values()) if (o.klines.length > ref.length) ref = o.klines;
  return buildDataset(label, 4, raw, ref.map((k) => k.openTime));
}

export function loadDatasetRecent(dir: string, label = 'Live-105d'): Dataset {
  const metaPath = path.join(dir, '_meta.json');
  const meta: Record<string, SymbolMeta> = fs.existsSync(metaPath)
    ? (JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, SymbolMeta>)
    : {};
  const raw = new Map<string, { symbol: string; klines: Kline[]; funding: Array<{ fundingTime: number; fundingRate: number }> }>();

  const files = fs.readdirSync(dir).sort();
  const hasCombined = files.some((f) => f.endsWith('.json') && !f.startsWith('_') && !f.includes('_4h.json') && !f.includes('_15m.json') && !f.includes('_funding.json'));

  if (hasCombined) {
    for (const f of files) {
      if (!f.endsWith('.json') || f.startsWith('_')) continue;
      const obj = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (obj.symbol && Array.isArray(obj.klines) && obj.klines.length >= 100) {
        raw.set(obj.symbol, {
          symbol: obj.symbol,
          klines: obj.klines as Kline[],
          funding: (obj.funding || []) as Array<{ fundingTime: number; fundingRate: number }>,
        });
      }
    }
  } else {
    for (const f of files) {
      if (!f.endsWith('_4h.json')) continue;
      const sym = f.replace(/_4h\.json$/, '');
      const klines = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Kline[];
      const fFile = path.join(dir, `${sym}_funding.json`);
      const funding = fs.existsSync(fFile)
        ? (JSON.parse(fs.readFileSync(fFile, 'utf8')) as Array<{ fundingTime: number; fundingRate: number }>)
        : [];
      if (klines.length >= 100) raw.set(sym, { symbol: sym, klines, funding });
    }
  }

  let ref: Kline[] = [];
  for (const o of raw.values()) if (o.klines.length > ref.length) ref = o.klines;
  return buildDataset(`${label}-${raw.size}`, 4, raw, ref.map((k) => k.openTime), meta);
}

/* -------------------------------------------------------------------------- */
/*  Zero-Lookahead Poisoned Truncation Builder                                */
/* -------------------------------------------------------------------------- */

export function buildPoisonedTruncatedDataset(ds: Dataset, tCut: number): Dataset {
  const barMs = ds.barHours * 3_600_000;
  const nowMs = ds.times[tCut]! + barMs - 1;
  const newSeries: Record<string, LoadedSeries> = {};
  for (const sym of ds.symbols) {
    const src = ds.series[sym]!;
    const T = ds.T;
    const bars = new Array<Kline | null>(T).fill(null);
    const open = new Float64Array(T).fill(NaN);
    const high = new Float64Array(T).fill(NaN);
    const low = new Float64Array(T).fill(NaN);
    const close = new Float64Array(T).fill(NaN);
    const quoteVolume = new Float64Array(T).fill(NaN);
    const takerBuyQuote = new Float64Array(T).fill(NaN);
    const funding = new Float64Array(T).fill(NaN);
    const validCount = new Int32Array(T);

    for (let i = 0; i <= tCut; i += 1) {
      bars[i] = src.bars[i]!;
      open[i] = src.open[i]!;
      high[i] = src.high[i]!;
      low[i] = src.low[i]!;
      close[i] = src.close[i]!;
      quoteVolume[i] = src.quoteVolume[i]!;
      takerBuyQuote[i] = src.takerBuyQuote[i]!;
      funding[i] = src.funding[i]!;
      validCount[i] = src.validCount[i]!;
    }
    for (let i = tCut + 1; i < T; i += 1) {
      open[i] = 999_999_999;
      high[i] = 999_999_999;
      low[i] = 0.000001;
      close[i] = 999_999_999;
      quoteVolume[i] = 9e15;
      takerBuyQuote[i] = 9e15;
      funding[i] = 0.5;
      validCount[i] = 999_999;
    }
    newSeries[sym] = {
      bars,
      open,
      high,
      low,
      close,
      quoteVolume,
      takerBuyQuote,
      funding,
      validCount,
      fundHist: src.fundHist.filter((f) => f.fundingTime <= nowMs),
      lastValidIdx: Math.min(src.lastValidIdx, tCut),
    };
  }
  return {
    name: `${ds.name}@cut=${tCut}`,
    barHours: ds.barHours,
    times: ds.times.slice(),
    T: ds.T,
    symbols: ds.symbols.slice(),
    series: newSeries,
    meta: ds.meta,
  };
}

/* -------------------------------------------------------------------------- */
/*  Canonical 1:1 Production Runner                                           */
/* -------------------------------------------------------------------------- */

export interface SimPosition {
  side: 'long' | 'short';
  qty: number;
  entry: number;
  stop: number;
  lev: number;
  liqPrice: number;
  isolatedMargin: number;
  openedBar: number;
  /** Sleeve weight shares at latest rebalance (for realized PnL attribution) */
  sleeveShares: { trend: number; carry: number; csmom: number; flowAttn: number };
}

export interface RunConfig {
  profileId: PortfolioQuantProfileId;
  initEquity: number;
  friction: FrictionPreset;
  /** UTC bar offset for 24h rebalance: 1 = UTC 04:00 (0=00:00, 1=04:00, 2=08:00, 3=12:00, 4=16:00, 5=20:00) */
  utcPhaseSlot?: number;
  deadbandRatioOverride?: number;
  minDailyDollarVolOverride?: number;
  enableRealLotRounding?: boolean;
  /** Pass exchange stepSize/minQty into selectV4Universe & buildV4RebalancePlan (A2 lot floor, default true). */
  useLotFloorInPlan?: boolean;
  enforceMarginCap?: boolean;
  startTs?: number;
  endTs?: number;
  /** Optional A1/A2 ablation overrides passed directly into production modules */
  carryGuardOptions?: Record<string, unknown>;
  rebalancerOptions?: Record<string, unknown>;
}

export interface PeriodMetrics {
  retPct: number;
  cagrPct: number;
  maxDdPct: number;
  sharpe: number;
  calmar: number;
  annVolPct: number;
  days: number;
}

export interface BacktestSummary {
  label: string;
  dataset: string;
  profileId: PortfolioQuantProfileId;
  initEquity: number;
  finalEquity: number;
  all: PeriodMetrics;
  halfYears: Array<{ period: string; retPct: number; maxDdPct: number; sharpe: number }>;
  stopHits: number;
  stopLossPnlUsd: number;
  liqHits: number;
  liqSafetyViolations: number;
  marginCapBlocks: number;
  zeroQtyRejects: number;
  tradeCount: number;
  feePctAnn: number;
  fundingPctAnn: number;
  turnXAnn: number;
  avgPositions: number;
  avgGrossLev: number;
  sleeveNetPnlUsd: { trend: number; carry: number; csmom: number; flowAttn: number };
  sleeveTradeCounts: { trend: number; carry: number; csmom: number; flowAttn: number };
  worstSymbols: Array<{ symbol: string; netPnlUsd: number; stops: number }>;
  bestSymbols: Array<{ symbol: string; netPnlUsd: number; stops: number }>;
  /** Target weights at each evaluated bar (optional for zero-lookahead proof) */
  evalSnapshots?: Array<{ t: number; weights: Map<string, number> }>;
}

function summarizeEqCurve(
  eqCurve: Array<{ ts: number; eq: number }>,
  barsPerDay = 6,
): PeriodMetrics {
  if (eqCurve.length < 2) {
    return { retPct: 0, cagrPct: 0, maxDdPct: 0, sharpe: 0, calmar: 0, annVolPct: 0, days: 0 };
  }
  const dailyEq: number[] = [];
  for (let i = 0; i < eqCurve.length; i += barsPerDay) {
    dailyEq.push(eqCurve[i]!.eq);
  }
  if (dailyEq[dailyEq.length - 1] !== eqCurve[eqCurve.length - 1]!.eq) {
    dailyEq.push(eqCurve[eqCurve.length - 1]!.eq);
  }
  const eq0 = eqCurve[0]!.eq;
  const eqN = eqCurve[eqCurve.length - 1]!.eq;
  const days = Math.max(1, (eqCurve[eqCurve.length - 1]!.ts - eqCurve[0]!.ts) / 86_400_000);
  const ret = eq0 > 0 ? eqN / eq0 - 1 : 0;
  const cagr = eq0 > 0 && eqN > 0 ? Math.pow(eqN / eq0, 365 / days) - 1 : -1;

  let peak = 0;
  let maxDd = 0;
  for (const pt of eqCurve) {
    if (pt.eq > peak) peak = pt.eq;
    if (peak > 0) {
      const dd = (peak - pt.eq) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }

  const dailyRets: number[] = [];
  for (let i = 1; i < dailyEq.length; i += 1) {
    const a = dailyEq[i - 1]!;
    const b = dailyEq[i]!;
    if (a > 0 && b > 0) dailyRets.push(b / a - 1);
  }
  const n = dailyRets.length;
  let mean = 0;
  let sd = 0;
  if (n >= 2) {
    mean = dailyRets.reduce((a, v) => a + v, 0) / n;
    const varD = dailyRets.reduce((a, v) => a + (v - mean) ** 2, 0) / Math.max(1, n - 1);
    sd = Math.sqrt(Math.max(0, varD));
  }
  const annVol = sd * Math.sqrt(365);
  const sharpe = sd > 1e-12 ? (mean / sd) * Math.sqrt(365) : 0;
  const calmar = maxDd > 1e-6 ? cagr / maxDd : 0;

  return {
    retPct: ret * 100,
    cagrPct: cagr * 100,
    maxDdPct: maxDd * 100,
    sharpe,
    calmar,
    annVolPct: annVol * 100,
    days,
  };
}

function computeHalfYearSplits(eqCurve: Array<{ ts: number; eq: number }>) {
  const buckets = new Map<string, Array<{ ts: number; eq: number }>>();
  for (const pt of eqCurve) {
    const d = new Date(pt.ts);
    const key = `${d.getUTCFullYear()}-${d.getUTCMonth() < 6 ? 'H1' : 'H2'}`;
    let arr = buckets.get(key);
    if (!arr) {
      arr = [];
      buckets.set(key, arr);
    }
    arr.push(pt);
  }
  const out: Array<{ period: string; retPct: number; maxDdPct: number; sharpe: number }> = [];
  for (const [period, pts] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (pts.length < 18) continue;
    const m = summarizeEqCurve(pts, 6);
    out.push({ period, retPct: m.retPct, maxDdPct: m.maxDdPct, sharpe: m.sharpe });
  }
  return out;
}

export function runProdV5Backtest(
  ds: Dataset,
  cfg: RunConfig,
  captureSnapshots = false,
): BacktestSummary {
  const spec = portfolioQuantProfileFor(cfg.profileId);
  const deadbandRatio = cfg.deadbandRatioOverride ?? spec.deadbandRatio;
  const minDolVol = cfg.minDailyDollarVolOverride ?? spec.minDailyDollarVolUsd;
  const utcPhaseSlot = cfg.utcPhaseSlot ?? 1; // default UTC 04:00
  const enableRealLotRounding = cfg.enableRealLotRounding ?? true;
  const useLotFloorInPlan = cfg.useLotFloorInPlan ?? true;
  const enforceMarginCap = cfg.enforceMarginCap ?? true;
  const maxMarginUsageRatio = spec.maxMarginUsage > 1 ? spec.maxMarginUsage / 100 : spec.maxMarginUsage;
  const mmr = 0.01;

  const barMs = ds.barHours * 3_600_000;
  const feeRate = cfg.friction.feeOneWayBps / 10_000;
  const slipRate = cfg.friction.slipOneWayBps / 10_000;
  const urgFeeRate = cfg.friction.urgentFeeBps / 10_000;
  const urgSlipRate = cfg.friction.urgentSlipBps / 10_000;
  const slSlipRate = cfg.friction.stopSlipBps / 10_000;
  const slFeeRate = cfg.friction.stopFeeBps / 10_000;

  const minNotionalOf = (sym: string): number =>
    ds.meta[sym]?.minNotional ?? FALLBACK_MIN_NOTIONAL[sym] ?? 6;
  const stepSizeOf = (sym: string): number => ds.meta[sym]?.stepSize ?? 0;
  const minQtyOf = (sym: string): number => ds.meta[sym]?.minQty ?? 0;

  const roundQtyFloor = (sym: string, rawQty: number): number => {
    if (!enableRealLotRounding) return rawQty;
    const step = stepSizeOf(sym);
    const mq = minQtyOf(sym);
    let q = rawQty;
    if (step > 0) q = Math.floor(q / step + 1e-12) * step;
    if (mq > 0 && q < mq) return 0;
    return q;
  };

  // Warmup: use 370 bars for long datasets, or 185 bars for ~105d live dataset (30d maturity + 5 bars)
  const warmupBars = ds.T >= 600 ? (ds.T >= 1000 ? 370 : 190) : Math.min(185, Math.floor(ds.T * 0.4));
  let startT = cfg.startTs !== undefined ? ds.times.findIndex((x) => x >= cfg.startTs!) : warmupBars;
  if (startT < 0) startT = warmupBars;
  startT = Math.max(warmupBars, startT);

  const endTs = cfg.endTs ?? Date.UTC(2035, 0, 1);

  let cash = cfg.initEquity;
  let highWater = cfg.initEquity;
  const pos = new Map<string, SimPosition>();
  const lastStoppedBar = new Map<string, number>();

  let trendW = new Map<string, number>();
  let carryW = new Map<string, number>();
  let prevCarryTrancheW = new Map<string, number>();
  let csmomW = new Map<string, number>();
  let flowAttnW = new Map<string, number>();
  let prevEngineEW = new Map<string, number>();
  let meanAbsTrendSignal = 0;

  let heldCarryL: string[] = [];
  let heldCarryS: string[] = [];
  let heldCsmomL: string[] = [];
  let heldCsmomS: string[] = [];
  let heldTbfaL: string[] = [];
  let heldTbfaS: string[] = [];
  let lastRebalanceBar = -1;

  let stopHits = 0;
  let stopLossPnlUsd = 0;
  let liqHits = 0;
  let liqSafetyViolations = 0;
  let marginCapBlocks = 0;
  let zeroQtyRejects = 0;
  let totalFees = 0;
  let totalFunding = 0;
  let totalTurnover = 0;
  let tradeCount = 0;
  let sumGrossLev = 0;
  let sumPositions = 0;
  let grossSamples = 0;

  const sleeveNetPnlUsd = { trend: 0, carry: 0, csmom: 0, flowAttn: 0 };
  const sleeveTradeCounts = { trend: 0, carry: 0, csmom: 0, flowAttn: 0 };
  const symStats = new Map<string, { netPnlUsd: number; stops: number }>();
  const eqCurve: Array<{ ts: number; eq: number }> = [];
  const evalSnapshots: Array<{ t: number; weights: Map<string, number> }> = [];

  const fEndPtr: Record<string, number> = {};
  for (const sym of ds.symbols) fEndPtr[sym] = 0;

  const bookAttribution = (
    sym: string,
    shares: { trend: number; carry: number; csmom: number; flowAttn: number },
    netDeltaUsd: number,
    isStop = false,
    countTrade = false,
  ) => {
    sleeveNetPnlUsd.trend += netDeltaUsd * shares.trend;
    sleeveNetPnlUsd.carry += netDeltaUsd * shares.carry;
    sleeveNetPnlUsd.csmom += netDeltaUsd * shares.csmom;
    sleeveNetPnlUsd.flowAttn += netDeltaUsd * shares.flowAttn;
    if (countTrade) {
      if (shares.trend > 0.05) sleeveTradeCounts.trend += 1;
      if (shares.carry > 0.05) sleeveTradeCounts.carry += 1;
      if (shares.csmom > 0.05) sleeveTradeCounts.csmom += 1;
      if (shares.flowAttn > 0.05) sleeveTradeCounts.flowAttn += 1;
    }
    const cur = symStats.get(sym) ?? { netPnlUsd: 0, stops: 0 };
    cur.netPnlUsd += netDeltaUsd;
    if (isStop) cur.stops += 1;
    symStats.set(sym, cur);
  };

  const computeLiqPrice = (side: 'long' | 'short', entry: number, lev: number): number => {
    const dist = Math.max(0.01, 1 / Math.max(1, lev) - mmr);
    return side === 'long' ? entry * (1 - dist) : entry * (1 + dist);
  };

  const eqAt = (t: number): number => {
    let eq = cash;
    for (const [sym, p] of pos.entries()) {
      const px = ds.series[sym]!.close[t]!;
      if (Number.isFinite(px)) eq += (p.side === 'long' ? 1 : -1) * (px - p.entry) * p.qty;
    }
    return eq;
  };

  const marginUsedAt = (t: number): number => {
    let m = 0;
    for (const [sym, p] of pos.entries()) {
      const px = ds.series[sym]!.close[t]!;
      if (Number.isFinite(px)) m += (p.qty * px) / p.lev;
    }
    return m;
  };

  const getSlice = (sym: string, t: number, len: number): Kline[] => {
    const arr = ds.series[sym]!.bars;
    const out: Kline[] = [];
    for (let k = Math.max(0, t - len + 1); k <= t; k += 1) {
      if (arr[k]) out.push(arr[k]!);
    }
    return out;
  };

  const getFundingWindow = (sym: string, nowMs: number, lookbackMs: number) => {
    const fh = ds.series[sym]!.fundHist;
    let end = fEndPtr[sym]!;
    while (end < fh.length && fh[end]!.fundingTime <= nowMs) end += 1;
    fEndPtr[sym] = end;
    const cutoff = nowMs - lookbackMs;
    let start = end;
    while (start > 0 && fh[start - 1]!.fundingTime > cutoff) start -= 1;
    return fh.slice(start, end);
  };

  for (let t = startT; t < ds.T - 2; t += 1) {
    if (ds.times[t]! >= endTs) break;

    // 1. Intrabar Isolated Liquidation + Catastrophe SL + Real Funding Settlement
    for (const [sym, p] of [...pos.entries()]) {
      const s = ds.series[sym]!;
      const hi = s.high[t]!;
      const lo = s.low[t]!;
      const cl = s.close[t]!;
      const openPx = s.open[t]!;

      if (!Number.isFinite(cl)) {
        if (t > s.lastValidIdx) pos.delete(sym);
        continue;
      }

      const isLong = p.side === 'long';
      const hitLiq = isLong ? lo <= p.liqPrice : hi >= p.liqPrice;
      const hitStop = isLong ? lo <= p.stop : hi >= p.stop;
      const gapPastLiq =
        Number.isFinite(openPx) && (isLong ? openPx <= p.liqPrice : openPx >= p.liqPrice);
      const stopWorseThanLiq = isLong ? p.stop <= p.liqPrice : p.stop >= p.liqPrice;

      if (hitLiq && (gapPastLiq || stopWorseThanLiq)) {
        const liqFee = Math.abs(p.liqPrice * p.qty) * 0.005;
        const liqLoss = p.isolatedMargin + liqFee;
        cash -= liqLoss;
        totalFees += liqFee;
        liqHits += 1;
        tradeCount += 1;
        bookAttribution(sym, p.sleeveShares, -liqLoss, true, true);
        pos.delete(sym);
        lastStoppedBar.set(sym, t);
        continue;
      }

      if (hitStop) {
        let rawFill = p.stop;
        if (Number.isFinite(openPx)) {
          if (isLong && openPx < p.stop) rawFill = openPx;
          if (!isLong && openPx > p.stop) rawFill = openPx;
        }
        const fill = isLong ? rawFill * (1 - slSlipRate) : rawFill * (1 + slSlipRate);
        if (isLong ? fill <= p.liqPrice : fill >= p.liqPrice) {
          const liqFee = Math.abs(p.liqPrice * p.qty) * 0.005;
          const liqLoss = p.isolatedMargin + liqFee;
          cash -= liqLoss;
          totalFees += liqFee;
          liqHits += 1;
          tradeCount += 1;
          bookAttribution(sym, p.sleeveShares, -liqLoss, true, true);
          pos.delete(sym);
          lastStoppedBar.set(sym, t);
          continue;
        }
        const pnl = (isLong ? 1 : -1) * (fill - p.entry) * p.qty;
        const fee = Math.abs(fill * p.qty) * slFeeRate;
        const net = pnl - fee;
        cash += net;
        totalFees += fee;
        stopHits += 1;
        stopLossPnlUsd += net;
        tradeCount += 1;
        bookAttribution(sym, p.sleeveShares, net, true, true);
        pos.delete(sym);
        lastStoppedBar.set(sym, t);
        continue;
      }

      if (t === s.lastValidIdx && t < ds.T - 3) {
        const fill = isLong ? cl * (1 - urgSlipRate) : cl * (1 + urgSlipRate);
        const not = Math.abs(fill * p.qty);
        const fee = not * urgFeeRate;
        const net = (isLong ? 1 : -1) * (fill - p.entry) * p.qty - fee;
        cash += net;
        totalFees += fee;
        totalTurnover += not;
        tradeCount += 1;
        bookAttribution(sym, p.sleeveShares, net, false, true);
        pos.delete(sym);
        continue;
      }

      const fRate = s.funding[t + 1]!;
      if (Number.isFinite(fRate) && fRate !== 0) {
        const fPnl = -(isLong ? 1 : -1) * (p.qty * cl) * fRate;
        cash += fPnl;
        totalFunding += fPnl;
        bookAttribution(sym, p.sleeveShares, fPnl, false, false);
      }
    }

    const eqNow = eqAt(t);
    if (eqNow > highWater) highWater = eqNow;
    eqCurve.push({ ts: ds.times[t]!, eq: eqNow });
    if (eqNow <= 5) break;

    let gNot = 0;
    for (const [sym, p] of pos.entries()) {
      const px = ds.series[sym]!.close[t]!;
      if (Number.isFinite(px)) gNot += p.qty * px;
    }
    sumGrossLev += gNot / eqNow;
    sumPositions += pos.size;
    grossSamples += 1;

    // 24h evaluation aligned to exact UTC 4h slot (`utcPhaseSlot`: 1 = UTC 04:00)
    const barCloseMs = ds.times[t]! + barMs;
    const utcSlot = Math.floor((barCloseMs % 86_400_000) / barMs);
    if (utcSlot !== ((utcPhaseSlot % 6) + 6) % 6) continue;

    const nowMs = barCloseMs - 1;
    const heldSet = new Set(pos.keys());
    const stoppedSince24h = new Set<string>();
    for (const [sym, bar] of lastStoppedBar.entries()) {
      if (heldSet.has(sym)) continue;
      if (lastRebalanceBar >= 0 && bar > lastRebalanceBar) stoppedSince24h.add(sym);
    }

    const klinesBySym = new Map<string, Kline[]>();
    const candidates: Array<{
      symbol: string;
      price: number;
      avgDailyDollarVolUsd: number;
      minNotionalUsd: number;
      stepSize?: number;
      minQty?: number;
      bars4hCount: number;
      onboardDate?: number;
    }> = [];

    for (const sym of ds.symbols) {
      const s = ds.series[sym]!;
      const px = s.close[t]!;
      if (!Number.isFinite(px) || px <= 0) continue;
      const slice = getSlice(sym, t, 390);
      if (slice.length === 0) continue;
      klinesBySym.set(sym, slice);
      const medVol = computeMedianDailyDollarVol(slice);
      if (medVol === null && minDolVol > 0) continue;
      const m = ds.meta[sym];
      candidates.push({
        symbol: sym,
        price: px,
        avgDailyDollarVolUsd: medVol ?? 0,
        minNotionalUsd: minNotionalOf(sym),
        ...(useLotFloorInPlan && m?.stepSize ? { stepSize: m.stepSize } : {}),
        ...(useLotFloorInPlan && m?.minQty ? { minQty: m.minQty } : {}),
        bars4hCount: s.validCount[t]!,
        ...(m?.onboardDate ? { onboardDate: m.onboardDate } : {}),
      });
    }

    // 1. REAL selectV4Universe
    const u = selectV4Universe({
      candidates,
      equityUsd: eqNow,
      minDailyDollarVolUsd: minDolVol,
      nowMs,
      heldSymbols: heldSet,
    });
    const btcKlines4h = klinesBySym.get('BTCUSDT') ?? null;

    // 2. REAL Trend 3.0
    if (u.trendSymbols.length > 0) {
      const tr = computeTrendSleeveWeights({
        items: u.trendSymbols.map((sym) => ({ symbol: sym, klines4h: klinesBySym.get(sym) ?? [] })),
        btcKlines4h,
      });
      trendW = tr.weights;
      meanAbsTrendSignal = tr.meanAbsSignal;
    } else {
      trendW = new Map();
      meanAbsTrendSignal = 0;
    }

    // 3. REAL CSMOM 5d
    if (spec.csmomScale > 0 && u.carrySymbols.length > 0) {
      const cm = computeCsmomSleeveWeights({
        items: u.carrySymbols.map((sym) => ({ symbol: sym, klines4h: klinesBySym.get(sym) ?? [] })),
        k: u.capitalTier.carryK,
        prevHeldLongs: heldCsmomL.filter((s) => !stoppedSince24h.has(s)),
        prevHeldShorts: heldCsmomS.filter((s) => !stoppedSince24h.has(s)),
      });
      if (cm.weights.size > 0) {
        csmomW = cm.weights;
        heldCsmomL = cm.heldLongs;
        heldCsmomS = cm.heldShorts;
      }
    } else {
      csmomW = new Map();
    }

    // 4. REAL Carry 3.0
    if (u.carrySymbols.length > 0) {
      const cr = computeCarrySleeveWeights({
        items: u.carrySymbols.map((sym) => ({
          symbol: sym,
          klines4h: klinesBySym.get(sym) ?? [],
          fundingHistory: getFundingWindow(sym, nowMs, 7 * 24 * 3_600_000),
        })),
        nowMs,
        k: u.capitalTier.carryK,
        holdRank: u.capitalTier.carryHoldRank,
        prevHeldLongs: heldCarryL.filter((s) => !stoppedSince24h.has(s)),
        prevHeldShorts: heldCarryS.filter((s) => !stoppedSince24h.has(s)),
        continuous: true,
        prevTrancheWeights: prevCarryTrancheW,
        trancheAlpha: spec.carryTrancheAlpha,
        stoppedSymbols: stoppedSince24h,
        ...(cfg.carryGuardOptions ?? {}),
      });
      if (cr.weights.size > 0) {
        carryW = cr.weights;
        prevCarryTrancheW = new Map(cr.weights);
        heldCarryL = cr.heldLongs;
        heldCarryS = cr.heldShorts;
      }
    }

    // 5. REAL FlowAttn
    if (spec.flowAttnScale > 0 && u.carrySymbols.length > 0) {
      const fl = computeFlowAttnSleeveWeights({
        items: u.carrySymbols.map((sym) => ({ symbol: sym, klines4h: klinesBySym.get(sym) ?? [] })),
        k: u.capitalTier.carryK,
        btcKlines4h,
        prevHeldTbfaLongs: heldTbfaL.filter((s) => !stoppedSince24h.has(s)),
        prevHeldTbfaShorts: heldTbfaS.filter((s) => !stoppedSince24h.has(s)),
        prevEngineEWeights: prevEngineEW,
        stoppedSymbols: stoppedSince24h,
      });
      if (fl.weights.size > 0) {
        flowAttnW = fl.weights;
        prevEngineEW = new Map(fl.engineEWeights);
        heldTbfaL = fl.heldTbfaLongs;
        heldTbfaS = fl.heldTbfaShorts;
      }
    } else {
      flowAttnW = new Map();
    }

    lastRebalanceBar = t;

    // 6. REAL Dual-Pod Risk Scaling
    const riskScaling = computeDualPodPortfolioRiskScaling({
      trendWeights: trendW,
      carryWeights: carryW,
      csmomWeights: csmomW,
      flowAttnWeights: flowAttnW,
      klines4hBySym: klinesBySym,
      topLiquidSymbols: u.liquidSymbols,
      profile: {
        targetPortAnnVol: spec.targetPortAnnVol,
        ctaScale: spec.ctaScale,
        carryScale: spec.carryScale,
        csmomScale: spec.csmomScale,
        flowAttnScale: spec.flowAttnScale,
        dirVolCapShare: spec.dirVolCapShare,
        dirMinScale: spec.dirMinScale,
        dirMaxScale: spec.dirMaxScale,
        neutTargetMult: spec.neutTargetMult,
        neutMinScale: spec.neutMinScale,
        neutMaxScale: spec.neutMaxScale,
        portVolCeilingMult: spec.portVolCeilingMult,
        neutBudgetShares: spec.neutBudgetShares,
        ddBrakeStartPct: spec.ddBrakeStartPct,
        ddBrakeEndPct: spec.ddBrakeEndPct,
        ddBrakeFloor: spec.ddBrakeFloor,
        ddBrakeDirFloor: spec.ddBrakeDirFloor,
        ddBrakeNeutFloor: spec.ddBrakeNeutFloor,
        maxTotalDrawdownPercent: spec.maxTotalDrawdownPercent,
      },
      equityUsd: eqNow,
      prevHighWaterUsd: highWater,
      meanAbsTrendSignal,
    });
    if (riskScaling.highWaterEquityUsd > highWater) highWater = riskScaling.highWaterEquityUsd;

    // 7. REAL buildV4RebalancePlan
    const openViews: PositionView[] = [...pos.entries()].map(([sym, p], i) => {
      const mk = ds.series[sym]!.close[t]!;
      return {
        id: i + 1,
        traderId: 1,
        symbol: sym,
        side: p.side,
        quantity: p.qty,
        entryPrice: p.entry,
        markPrice: mk,
        leverage: p.lev,
        liquidationPrice: p.liqPrice,
        marginUsed: (p.qty * mk) / p.lev,
        notional: p.qty * mk,
        unrealizedPnl: 0,
        unrealizedPnlPercent: 0,
        stopLoss: p.stop,
        takeProfit: null,
        peakPnlPercent: 0,
        openReasoning: '',
        openedAt: '',
      };
    });

    const plan = buildV4RebalancePlan({
      cycleNumber: t,
      equityUsd: eqNow,
      profile: {
        profileId: spec.id,
        label: spec.label,
        maxGrossLeverage: spec.maxGrossLeverage,
        ctaScale: spec.ctaScale,
        carryScale: spec.carryScale,
        csmomScale: spec.csmomScale,
        flowAttnScale: spec.flowAttnScale,
        maxSingleWeight: spec.maxSingleWeight,
        catastropheStopPct: spec.catastropheStopPct,
        catastropheStopVolMult: spec.catastropheStopVolMult,
        catastropheStopMinPct: spec.catastropheStopMinPct,
        catastropheStopMaxPct: spec.catastropheStopMaxPct,
        defaultLeverage: spec.defaultLeverage,
        maxLeverage: spec.maxLeverage,
        deadbandRatio,
        minTradeDeltaUsd: spec.minTradeDeltaUsd,
        maxMarginUsage: spec.maxMarginUsage,
        makerFirstEnabled: spec.makerFirstEnabled,
      },
      maxPositions: u.capitalTier.maxPositions,
      trendWeights: trendW,
      carryWeights: carryW,
      csmomWeights: csmomW,
      flowAttnWeights: flowAttnW,
      dualPodWeights: riskScaling.scaledSleeves,
      effectiveRiskScale: riskScaling.effectiveRiskScale,
      dailyVolOf: (sym: string) => {
        const sl = klinesBySym.get(sym);
        return sl ? computeDailyVol4h(sl) : null;
      },
      openPositions: openViews,
      markPriceOf: (sym: string) => ds.series[sym]?.close[t] ?? null,
      minNotionalOf,
      ...(useLotFloorInPlan
        ? {
            lotStepSizeOf: (sym: string) => stepSizeOf(sym) || null,
            minQtyOf: (sym: string) => minQtyOf(sym) || null,
          }
        : {}),
      trendRefreshed: true,
      carryRefreshed: true,
      csmomRefreshed: true,
      flowAttnRefreshed: true,
      regimeLabel: riskScaling.regimeLabel,
      ...(cfg.rebalancerOptions ?? {}),
    });

    const allocBySym = new Map<string, { stopLossPct: number; shares: SimPosition['sleeveShares'] }>();
    const snapW = new Map<string, number>();
    for (const a of plan.allocations) {
      const tot =
        Math.abs(a.trendContribution) +
        Math.abs(a.carryContribution) +
        Math.abs(a.csmomContribution) +
        Math.abs(a.flowAttnContribution);
      const shares =
        tot > 1e-8
          ? {
              trend: Math.abs(a.trendContribution) / tot,
              carry: Math.abs(a.carryContribution) / tot,
              csmom: Math.abs(a.csmomContribution) / tot,
              flowAttn: Math.abs(a.flowAttnContribution) / tot,
            }
          : { trend: 0, carry: 1, csmom: 0, flowAttn: 0 };
      allocBySym.set(a.symbol, { stopLossPct: a.stopLossPct, shares });
      if (Math.abs(a.netWeight) > 1e-8) snapW.set(a.symbol, a.netWeight);
    }
    if (captureSnapshots) evalSnapshots.push({ t, weights: snapW });

    // Execute next bar open (strictly causal t+1 open)
    const execBar = t + 1;
    const allDecisions = [...plan.exitDecisions, ...plan.entryDecisions];

    for (const d of allDecisions) {
      const s = ds.series[d.symbol];
      if (!s) continue;
      const px = s.open[execBar]!;
      if (!Number.isFinite(px) || px <= 0) continue;
      const isUrgent = d.executionPolicy === 'market';
      const ef = isUrgent ? urgFeeRate : feeRate;
      const es = isUrgent ? urgSlipRate : slipRate;

      if (d.action === 'close_long' || d.action === 'close_short') {
        const cur = pos.get(d.symbol);
        if (!cur) continue;
        const fill = cur.side === 'long' ? px * (1 - es) : px * (1 + es);
        const not = Math.abs(fill * cur.qty);
        const fee = not * ef;
        const net = (cur.side === 'long' ? 1 : -1) * (fill - cur.entry) * cur.qty - fee;
        cash += net;
        totalFees += fee;
        totalTurnover += not;
        tradeCount += 1;
        bookAttribution(d.symbol, cur.sleeveShares, net, false, true);
        pos.delete(d.symbol);
      } else if (d.action === 'reduce_position') {
        const cur = pos.get(d.symbol);
        if (!cur || !d.reducePercent) continue;
        const rawCloseQty = cur.qty * (d.reducePercent / 100);
        const closeQty = roundQtyFloor(d.symbol, rawCloseQty);
        if (!(closeQty > 0)) {
          zeroQtyRejects += 1;
          continue;
        }
        const fill = cur.side === 'long' ? px * (1 - es) : px * (1 + es);
        const not = Math.abs(fill * closeQty);
        const fee = not * ef;
        const net = (cur.side === 'long' ? 1 : -1) * (fill - cur.entry) * closeQty - fee;
        cash += net;
        cur.qty -= closeQty;
        cur.isolatedMargin = (cur.entry * cur.qty) / cur.lev;
        totalFees += fee;
        totalTurnover += not;
        tradeCount += 1;
        bookAttribution(d.symbol, cur.sleeveShares, net, false, true);
        if (cur.qty <= 1e-12) pos.delete(d.symbol);
      } else if (d.action === 'add_to_position') {
        const cur = pos.get(d.symbol);
        if (!cur) continue;
        const minN = Math.max(5, minNotionalOf(d.symbol));
        if (d.positionSizeUsd < minN) continue;
        const fill = cur.side === 'long' ? px * (1 + es) : px * (1 - es);
        const addQty = roundQtyFloor(d.symbol, d.positionSizeUsd / fill);
        if (!(addQty > 0)) {
          zeroQtyRejects += 1;
          continue;
        }
        const actualNotional = addQty * fill;
        if (actualNotional < minN) {
          zeroQtyRejects += 1;
          continue;
        }
        if (enforceMarginCap) {
          const curMargin = marginUsedAt(t);
          if (curMargin + actualNotional / cur.lev > eqNow * maxMarginUsageRatio) {
            marginCapBlocks += 1;
            continue;
          }
        }
        const fee = actualNotional * ef;
        cash -= fee;
        const newQty = cur.qty + addQty;
        cur.entry = (cur.entry * cur.qty + fill * addQty) / newQty;
        cur.qty = newQty;
        const alloc = allocBySym.get(d.symbol);
        const slPct = alloc?.stopLossPct ?? spec.catastropheStopPct;
        const slFrac = slPct / 100;
        cur.stop = cur.side === 'long' ? cur.entry * (1 - slFrac) : cur.entry * (1 + slFrac);
        cur.liqPrice = computeLiqPrice(cur.side, cur.entry, cur.lev);
        cur.isolatedMargin = (cur.entry * cur.qty) / cur.lev;
        if (alloc) cur.sleeveShares = alloc.shares;
        if (1 / cur.lev - mmr < 1.38 * slFrac) liqSafetyViolations += 1;
        totalFees += fee;
        totalTurnover += actualNotional;
        tradeCount += 1;
        bookAttribution(d.symbol, cur.sleeveShares, -fee, false, false);
      } else if (d.action === 'open_long' || d.action === 'open_short') {
        const minN = Math.max(5, minNotionalOf(d.symbol));
        if (d.positionSizeUsd < minN) continue;
        const lev = Math.max(1, Math.round(d.leverage));
        const isLong = d.action === 'open_long';
        const fill = isLong ? px * (1 + es) : px * (1 - es);
        const qty = roundQtyFloor(d.symbol, d.positionSizeUsd / fill);
        if (!(qty > 0)) {
          zeroQtyRejects += 1;
          continue;
        }
        const actualNotional = qty * fill;
        if (actualNotional < minN) {
          zeroQtyRejects += 1;
          continue;
        }
        if (enforceMarginCap) {
          const curMargin = marginUsedAt(t);
          if (curMargin + actualNotional / lev > eqNow * maxMarginUsageRatio) {
            marginCapBlocks += 1;
            continue;
          }
        }
        const fee = actualNotional * ef;
        cash -= fee;
        const alloc = allocBySym.get(d.symbol);
        const slPct = alloc?.stopLossPct ?? spec.catastropheStopPct;
        const slFrac = slPct / 100;
        const side = isLong ? 'long' : 'short';
        if (1 / lev - mmr < 1.38 * slFrac) liqSafetyViolations += 1;
        const shares = alloc?.shares ?? { trend: 0, carry: 1, csmom: 0, flowAttn: 0 };
        pos.set(d.symbol, {
          side,
          qty,
          entry: fill,
          stop: isLong ? fill * (1 - slFrac) : fill * (1 + slFrac),
          lev,
          liqPrice: computeLiqPrice(side, fill, lev),
          isolatedMargin: (fill * qty) / lev,
          openedBar: execBar,
          sleeveShares: shares,
        });
        totalFees += fee;
        totalTurnover += actualNotional;
        tradeCount += 1;
        bookAttribution(d.symbol, shares, -fee, false, false);
      }
    }
  }

  const all = summarizeEqCurve(eqCurve, 6);
  const yrs = Math.max(1 / 365, all.days / 365);
  const avgEq =
    eqCurve.length > 0 ? eqCurve.reduce((a, b) => a + b.eq, 0) / eqCurve.length : cfg.initEquity;
  const sortedSyms = [...symStats.entries()].map(([symbol, st]) => ({
    symbol,
    netPnlUsd: st.netPnlUsd,
    stops: st.stops,
  }));
  const worstSymbols = [...sortedSyms].sort((a, b) => a.netPnlUsd - b.netPnlUsd).slice(0, 5);
  const bestSymbols = [...sortedSyms].sort((a, b) => b.netPnlUsd - a.netPnlUsd).slice(0, 5);

  return {
    label: `${ds.name} | ${cfg.profileId} | $${cfg.initEquity}`,
    dataset: ds.name,
    profileId: cfg.profileId,
    initEquity: cfg.initEquity,
    finalEquity: eqCurve.length > 0 ? eqCurve[eqCurve.length - 1]!.eq : cfg.initEquity,
    all,
    halfYears: computeHalfYearSplits(eqCurve),
    stopHits,
    stopLossPnlUsd,
    liqHits,
    liqSafetyViolations,
    marginCapBlocks,
    zeroQtyRejects,
    tradeCount,
    feePctAnn: avgEq > 0 ? (totalFees / avgEq / yrs) * 100 : 0,
    fundingPctAnn: avgEq > 0 ? (totalFunding / avgEq / yrs) * 100 : 0,
    turnXAnn: avgEq > 0 ? totalTurnover / avgEq / yrs : 0,
    avgPositions: grossSamples > 0 ? sumPositions / grossSamples : 0,
    avgGrossLev: grossSamples > 0 ? sumGrossLev / grossSamples : 0,
    sleeveNetPnlUsd,
    sleeveTradeCounts,
    worstSymbols,
    bestSymbols,
    ...(captureSnapshots ? { evalSnapshots } : {}),
  };
}

export function verifyZeroLookahead(
  ds: Dataset,
  cfg: RunConfig,
  cutFractions: readonly number[] = [0.45, 0.72],
): { maxWeightDiff: number; checkedCuts: number } {
  const full = runProdV5Backtest(ds, cfg, true);
  const fullByBar = new Map<number, Map<string, number>>();
  for (const s of full.evalSnapshots ?? []) fullByBar.set(s.t, s.weights);

  let maxWeightDiff = 0;
  let checkedCuts = 0;
  for (const frac of cutFractions) {
    const tCut = Math.min(ds.T - 5, Math.max(200, Math.floor(ds.T * frac)));
    const poisoned = buildPoisonedTruncatedDataset(ds, tCut);
    const trunc = runProdV5Backtest(
      poisoned,
      { ...cfg, endTs: ds.times[tCut]! + ds.barHours * 3_600_000 },
      true,
    );
    for (const snap of trunc.evalSnapshots ?? []) {
      if (snap.t > tCut) continue;
      const ref = fullByBar.get(snap.t);
      if (!ref) continue;
      const keys = new Set<string>([...snap.weights.keys(), ...ref.keys()]);
      for (const k of keys) {
        const diff = Math.abs((snap.weights.get(k) ?? 0) - (ref.get(k) ?? 0));
        if (diff > maxWeightDiff) maxWeightDiff = diff;
      }
    }
    checkedCuts += 1;
  }
  return { maxWeightDiff, checkedCuts };
}

function fmtRow(r: BacktestSummary): string {
  const s = r.all;
  const safety = `Liq=${r.liqHits} LV=${r.liqSafetyViolations} MC=${r.marginCapBlocks} ZQ=${r.zeroQtyRejects}`;
  return (
    `${r.label.padEnd(32)} | Ret ${s.retPct.toFixed(1).padStart(7)}% | CAGR ${s.cagrPct.toFixed(1).padStart(6)}% | ` +
    `DD ${s.maxDdPct.toFixed(1).padStart(5)}% | Sh ${s.sharpe.toFixed(2).padStart(5)} | Cal ${s.calmar.toFixed(2).padStart(5)} | ` +
    `SL ${String(r.stopHits).padStart(3)} ($${r.stopLossPnlUsd.toFixed(0).padStart(5)}) | ` +
    `Pos ${r.avgPositions.toFixed(1).padStart(4)} | Turn ${r.turnXAnn.toFixed(0).padStart(3)}x | Fee ${r.feePctAnn.toFixed(1).padStart(4)}% | ${safety}`
  );
}

/* -------------------------------------------------------------------------- */
/*  CLI Entrypoint                                                            */
/* -------------------------------------------------------------------------- */

function parseArgs(argv: string[]) {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        map.set(a.slice(2), next);
        i += 1;
      } else {
        map.set(a.slice(2), 'true');
      }
    }
  }
  return map;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const defaults = defaultDataDirs();
  const dir4y = args.get('data-4y') ?? defaults.dir4y;
  const dir2y = args.get('data-2y') ?? defaults.dir2y;
  const dirLive = args.get('data-recent') ?? defaults.dirLive;

  const dsListArg = (args.get('datasets') ?? '4y,2y,u16,u10,live').split(',').map((s) => s.trim().toLowerCase());
  const datasets: Dataset[] = [];
  if (dsListArg.includes('4y') && dir4y) datasets.push(loadDataset4y(dir4y));
  if (dsListArg.includes('2y') && dir2y) datasets.push(loadDataset2y4h(dir2y, null, '2Y-35'));
  if (dsListArg.includes('u16') && dir2y) datasets.push(loadDataset2y4h(dir2y, UNSEEN_16, 'U16'));
  if (dsListArg.includes('u10') && dir2y) datasets.push(loadDataset2y4h(dir2y, STRICT_UNSEEN_10, 'Strict-U10'));
  if (dsListArg.includes('live') && dirLive) datasets.push(loadDatasetRecent(dirLive, 'Live-105d'));

  if (datasets.length === 0) {
    console.error('No datasets found. Pass --data-4y, --data-2y, or --data-recent.');
    process.exit(1);
  }

  const profileArg = args.get('profile') ?? 'adaptive';
  const profiles: PortfolioQuantProfileId[] =
    profileArg === 'all'
      ? ['conservative', 'balanced', 'adaptive', 'aggressive']
      : [profileArg as PortfolioQuantProfileId];
  const equity = Number(args.get('equity') ?? 1000);
  const frictionId = args.get('friction') ?? 'maker_6bp';
  const friction = FRICTION_PRESETS[frictionId] ?? FRICTION_PRESETS.maker_6bp!;
  const utcPhaseSlot = args.has('phase') ? Number(args.get('phase')) : 1;
  const deadbandOverride = args.has('deadband') ? Number(args.get('deadband')) : undefined;
  const useLotFloorInPlan = args.get('no-lot-floor') !== 'true';
  const carryGuardOptions: Record<string, unknown> | undefined =
    args.get('no-a1') === 'true'
      ? { minefieldGuard: { enabled: false } }
      : args.has('a1-dvol') || args.has('a1-wick') || args.has('a1-para') || args.has('a1-fund')
        ? {
            minefieldGuard: {
              enabled: true,
              ...(args.has('a1-dvol') ? { maxDailyVol: Number(args.get('a1-dvol')) } : {}),
              ...(args.has('a1-wick') ? { max4hRange5d: Number(args.get('a1-wick')) } : {}),
              ...(args.has('a1-para') ? { parabolicShortRet7d: Number(args.get('a1-para')) } : {}),
              ...(args.has('a1-fund') ? { maxAbsSingleFunding: Number(args.get('a1-fund')) } : {}),
            },
          }
        : undefined;

  if (args.get('ablation-matrix') === 'true') {
    console.log(`=== 1:1 PRODUCTION ORTHOGONAL ABLATION MATRIX (${profiles[0]} | $${equity} | ${friction.label}) ===`);
    const cases: Array<{ name: string; cfg: Partial<RunConfig> }> = [
      { name: 'BASE (no A1, no LotFloor)', cfg: { useLotFloorInPlan: false, carryGuardOptions: { minefieldGuard: { enabled: false } } } },
      { name: '+A1 Default (18% dVol/50bp/P50)', cfg: { useLotFloorInPlan: false } },
      { name: '+A1 Plateau (-20%: 15%/40bp/P40)', cfg: { useLotFloorInPlan: false, carryGuardOptions: { minefieldGuard: { enabled: true, maxDailyVol: 0.15, maxAbsSingleFunding: 0.0040, parabolicShortRet7d: 0.40, parabolicBothRet7d: 0.56 } } } },
      { name: '+A1 Plateau (+20%: 21%/60bp/P60)', cfg: { useLotFloorInPlan: false, carryGuardOptions: { minefieldGuard: { enabled: true, maxDailyVol: 0.21, maxAbsSingleFunding: 0.0060, parabolicShortRet7d: 0.60, parabolicBothRet7d: 0.84 } } } },
      { name: '+A1 +Wick35 (with 35% 4h wick)', cfg: { useLotFloorInPlan: false, carryGuardOptions: { minefieldGuard: { enabled: true, max4hRange5d: 0.35 } } } },
      { name: '+A1 +A2_LotFloor (PROD)', cfg: { useLotFloorInPlan: true } },
    ];
    for (const c of cases) {
      console.log(`\n--- ${c.name} ---`);
      for (const ds of datasets) {
        const r = runProdV5Backtest(ds, {
          profileId: profiles[0]!,
          initEquity: equity,
          friction,
          utcPhaseSlot,
          ...c.cfg,
        });
        console.log(fmtRow(r));
      }
    }
    return;
  }

  if (args.get('lookahead-proof') === 'true') {
    console.log('=== ZERO-LOOKAHEAD POISONED TRUNCATION PROOF ===');
    for (const ds of datasets) {
      const res = verifyZeroLookahead(ds, {
        profileId: profiles[0]!,
        initEquity: equity,
        friction,
        utcPhaseSlot,
        useLotFloorInPlan,
        ...(carryGuardOptions ? { carryGuardOptions } : {}),
      });
      console.log(
        `${ds.name.padEnd(16)} | cuts=${res.checkedCuts} | maxWeightDiff=${res.maxWeightDiff.toExponential(3)} | ${res.maxWeightDiff === 0 ? 'PASS' : 'FAIL'}`,
      );
      if (res.maxWeightDiff > 0) process.exit(2);
    }
    return;
  }

  if (args.get('deadband-sweep') === 'true') {
    console.log(`=== A3 DEADBAND SWEEP (${profiles.join(',')} | $${equity} | ${friction.label}) ===`);
    for (const prof of profiles) {
      for (const db of [0.25, 0.30, 0.35]) {
        console.log(`\n--- profile=${prof} deadbandRatio=${db.toFixed(2)} ---`);
        for (const ds of datasets) {
          const r = runProdV5Backtest(ds, {
            profileId: prof,
            initEquity: equity,
            friction,
            utcPhaseSlot,
            useLotFloorInPlan,
            deadbandRatioOverride: db,
            ...(carryGuardOptions ? { carryGuardOptions } : {}),
          });
          console.log(fmtRow(r));
        }
      }
    }
    return;
  }

  if (args.get('phases') === '6') {
    console.log(`=== 6-PHASE INTRADAY SYMMETRY (${profiles[0]} | $${equity} | ${friction.label}) ===`);
    for (const ds of datasets) {
      for (let ph = 0; ph < 6; ph += 1) {
        const r = runProdV5Backtest(ds, {
          profileId: profiles[0]!,
          initEquity: equity,
          friction,
          utcPhaseSlot: ph,
          useLotFloorInPlan,
          ...(carryGuardOptions ? { carryGuardOptions } : {}),
          ...(deadbandOverride !== undefined ? { deadbandRatioOverride: deadbandOverride } : {}),
        });
        console.log(`UTC ${String(ph * 4).padStart(2, '0')}:00 | ${fmtRow(r)}`);
      }
    }
    return;
  }

  console.log(`=== 1:1 PROD V5 BACKTEST (${friction.label} | UTC ${String(utcPhaseSlot * 4).padStart(2, '0')}:00) ===`);
  for (const prof of profiles) {
    for (const ds of datasets) {
      const r = runProdV5Backtest(ds, {
        profileId: prof,
        initEquity: equity,
        friction,
        utcPhaseSlot,
        useLotFloorInPlan,
        ...(carryGuardOptions ? { carryGuardOptions } : {}),
        ...(deadbandOverride !== undefined ? { deadbandRatioOverride: deadbandOverride } : {}),
      });
      console.log(fmtRow(r));
      if (args.get('verbose') === 'true') {
        console.log(
          `  Sleeves($): T=${r.sleeveNetPnlUsd.trend.toFixed(1)} (${r.sleeveTradeCounts.trend}t) | ` +
          `C=${r.sleeveNetPnlUsd.carry.toFixed(1)} (${r.sleeveTradeCounts.carry}t) | ` +
          `M=${r.sleeveNetPnlUsd.csmom.toFixed(1)} (${r.sleeveTradeCounts.csmom}t) | ` +
          `F=${r.sleeveNetPnlUsd.flowAttn.toFixed(1)} (${r.sleeveTradeCounts.flowAttn}t)`,
        );
        console.log(
          `  Worst: ${r.worstSymbols.map((w) => `${w.symbol}(${w.netPnlUsd.toFixed(1)},SL=${w.stops})`).join(', ')}`,
        );
        console.log(
          `  Best : ${r.bestSymbols.map((b) => `${b.symbol}(+${b.netPnlUsd.toFixed(1)})`).join(', ')}`,
        );
      }
      if (args.get('wfo') === 'true' && r.halfYears.length > 0) {
        console.log(
          `  WFO H1/H2: ${r.halfYears.map((h) => `${h.period}:${h.retPct >= 0 ? '+' : ''}${h.retPct.toFixed(1)}%(Sh=${h.sharpe.toFixed(2)},DD=${h.maxDdPct.toFixed(1)}%)`).join(' | ')}`,
        );
      }
    }
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase().endsWith('backtest-portfolio-v5.ts');
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
