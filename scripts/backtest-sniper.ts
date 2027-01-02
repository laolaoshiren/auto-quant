/**
 * 动量狙击（`momentum_sniper` · v2.0）多宇宙零前视离线回测与 H1/H2/H3 正交消融 CLI
 * (`scripts/backtest-sniper.ts`)
 *
 * 用法示例：
 *   npx.cmd tsx scripts/backtest-sniper.ts --cache-dir "D:\项目\虚拟币量化DSH\.local\cache"
 *   npx.cmd tsx scripts/backtest-sniper.ts --cache-dir "D:\项目\虚拟币量化DSH\.local\cache" --fetch-recent-dir "$env:TEMP\aq-sniper-oos"
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Kline } from '@aq/shared';
import {
  formatSniperReplayTable,
  runSniperReplay,
  type SniperReplayConfig,
  type SniperReplayDataset,
  type SniperReplayFundingPoint,
  type SniperReplayResult,
  type SniperReplaySymbolSeries,
} from '../packages/server/src/backtest/sniperReplay.js';

interface CliOpts {
  cacheRoot: string;
  fetchRecentDir: string | null;
  recentDays: number;
  equity: number;
  mode: 'ablation' | 'plateau';
}

const CORE_LIQUID_16 = new Set([
  'BTCUSDT',
  'ETHUSDT',
  'ZECUSDT',
  'SOLUSDT',
  'XRPUSDT',
  'NEARUSDT',
  'DOGEUSDT',
  'BNBUSDT',
  '1000PEPEUSDT',
  'UNIUSDT',
  'SUIUSDT',
  'WLDUSDT',
  'ADAUSDT',
  'LINKUSDT',
  'AVAXUSDT',
  'STRKUSDT',
]);

const RECENT_OOS_SYMBOLS = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'XRPUSDT',
  'BNBUSDT',
  'DOGEUSDT',
  'ADAUSDT',
  'SUIUSDT',
  'NEARUSDT',
  'ENAUSDT',
  'STRKUSDT',
  'ZECUSDT',
  'WLDUSDT',
  'LINKUSDT',
  'AVAXUSDT',
  'AAVEUSDT',
  'UNIUSDT',
  'ARBUSDT',
  'OPUSDT',
  'TIAUSDT',
  'INJUSDT',
  'LTCUSDT',
  'FILUSDT',
  '1000PEPEUSDT',
];

function parseArgs(argv: readonly string[]): CliOpts {
  let cacheRoot = path.resolve(process.cwd(), '.local', 'cache');
  let fetchRecentDir: string | null = null;
  let recentDays = 21;
  let equity = 300;
  let mode: 'ablation' | 'plateau' = 'ablation';
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === '--cache-dir' && argv[i + 1]) {
      cacheRoot = path.resolve(argv[++i]!);
    } else if (a === '--fetch-recent-dir' && argv[i + 1]) {
      fetchRecentDir = path.resolve(argv[++i]!);
    } else if (a === '--recent-days' && argv[i + 1]) {
      recentDays = Math.max(7, Math.min(45, Number(argv[++i]) || 21));
    } else if (a === '--equity' && argv[i + 1]) {
      equity = Math.max(50, Number(argv[++i]) || 300);
    } else if (a === '--mode' && argv[i + 1]) {
      const m = argv[++i]!;
      if (m === 'plateau') mode = 'plateau';
    }
  }
  return { cacheRoot, fetchRecentDir, recentDays, equity, mode };
}

function readKlinesFile(filePath: string): Kline[] {
  const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  if (Array.isArray(raw)) return raw as Kline[];
  if (raw && typeof raw === 'object' && Array.isArray((raw as { klines?: unknown }).klines)) {
    return (raw as { klines: Kline[] }).klines;
  }
  return [];
}

function readFundingFile(filePath: string): SniperReplayFundingPoint[] {
  if (!existsSync(filePath)) return [];
  const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  if (Array.isArray(raw)) return raw as SniperReplayFundingPoint[];
  if (raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items)) {
    return (raw as { items: SniperReplayFundingPoint[] }).items;
  }
  return [];
}

function loadUniverseDir(dirPath: string): SniperReplaySymbolSeries[] {
  if (!existsSync(dirPath)) return [];
  const files = readdirSync(dirPath).filter((f) => f.includes('_15m') && f.endsWith('.json'));
  const out: SniperReplaySymbolSeries[] = [];
  for (const f of files) {
    const sym = f.split('_')[0]!.toUpperCase();
    const klines15m = readKlinesFile(path.join(dirPath, f));
    if (klines15m.length < 500) continue;
    const fundingCandidate1 = path.join(dirPath, `${sym}_funding.json`);
    const fundingCandidate2 = path.join(dirPath, f.replace('_15m', '_funding'));
    const fundingSeries = existsSync(fundingCandidate1)
      ? readFundingFile(fundingCandidate1)
      : readFundingFile(fundingCandidate2);
    out.push({ symbol: sym, klines15m, fundingSeries });
  }
  return out;
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return (await res.json()) as T;
}

async function fetchRecentOosUniverse(outDir: string, days: number): Promise<SniperReplaySymbolSeries[]> {
  mkdirSync(outDir, { recursive: true });
  const endMs = Date.now();
  const startMs = endMs - (days + 5) * 86_400_000; // +5d 预热
  const stepMs = 15 * 60_000;
  const out: SniperReplaySymbolSeries[] = [];

  for (const sym of RECENT_OOS_SYMBOLS) {
    const kPath = path.join(outDir, `${sym}_15m.json`);
    const fPath = path.join(outDir, `${sym}_funding.json`);
    let klines15m: Kline[];
    let fundingSeries: SniperReplayFundingPoint[];

    if (existsSync(kPath) && existsSync(fPath)) {
      klines15m = readKlinesFile(kPath);
      fundingSeries = readFundingFile(fPath);
    } else {
      const byOpen = new Map<number, Kline>();
      let cursor = startMs;
      while (cursor < endMs) {
        const rows = await fetchJson<Array<Array<string | number>>>(
          `https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=15m&startTime=${cursor}&endTime=${endMs}&limit=1500`,
        );
        if (!Array.isArray(rows) || rows.length === 0) break;
        let maxOpen = cursor;
        for (const r of rows) {
          const openTime = Number(r[0]);
          const closeTime = Number(r[6]);
          if (closeTime < endMs) {
            byOpen.set(openTime, {
              openTime,
              open: Number(r[1]),
              high: Number(r[2]),
              low: Number(r[3]),
              close: Number(r[4]),
              volume: Number(r[5]),
              closeTime,
              quoteVolume: Number(r[7]),
              trades: Number(r[8]),
              takerBuyBase: Number(r[9]),
              takerBuyQuote: Number(r[10]),
            });
          }
          if (openTime > maxOpen) maxOpen = openTime;
        }
        if (rows.length < 1500) break;
        const next = maxOpen + stepMs;
        if (next <= cursor) break;
        cursor = next;
      }
      klines15m = [...byOpen.values()].sort((a, b) => a.openTime - b.openTime);
      const rawFunding = await fetchJson<Array<{ fundingTime: number; fundingRate: string }>>(
        `https://fapi.binance.com/fapi/v1/fundingRate?symbol=${sym}&startTime=${startMs}&endTime=${endMs}&limit=1000`,
      ).catch(() => []);
      fundingSeries = rawFunding
        .map((x) => ({ fundingTime: Number(x.fundingTime), fundingRate: Number(x.fundingRate) }))
        .filter((x) => Number.isFinite(x.fundingTime) && Number.isFinite(x.fundingRate))
        .sort((a, b) => a.fundingTime - b.fundingTime);

      writeFileSync(kPath, JSON.stringify(klines15m));
      writeFileSync(fPath, JSON.stringify(fundingSeries));
    }

    if (klines15m.length >= 500) {
      out.push({ symbol: sym, klines15m, fundingSeries });
    }
  }
  return out;
}

function buildAblationVariants(initialEquity: number): SniperReplayConfig[] {
  return [
    { id: 'baseline', name: 'Baseline (V2当前)', initialEquity },
    { id: 'maker_tp1', name: 'P0-2 Maker TP1(2bp)', initialEquity, makerTp1: true, makerTp2: true },

    // H1: Radar anti-wick efficiency + 15m debounce
    {
      id: 'h1_full_eff_35',
      name: 'H1a FullRange eff≥0.35',
      initialEquity,
      minEff1hOverride: 0.35,
      radarOptions: { efficiencyMode: 'full_range' },
    },
    {
      id: 'h1_full_eff_40',
      name: 'H1b FullRange eff≥0.40',
      initialEquity,
      minEff1hOverride: 0.4,
      radarOptions: { efficiencyMode: 'full_range' },
    },
    {
      id: 'h1_body_ratio',
      name: 'H1c 1H实体比≥0.35',
      initialEquity,
      radarOptions: { minBodyToRange1h: 0.35 },
    },
    {
      id: 'h1_15m_confirm',
      name: 'H1d 15m前根确认防抖',
      initialEquity,
      radarOptions: { require15mClosedConfirm: true },
    },
    {
      id: 'h1_15m_body25',
      name: 'H1e 15m当根实体≥25%',
      initialEquity,
      radarOptions: { min15mBarBodyRatio: 0.25 },
    },

    // H2: 0-Token 4 structural gates (single-wick / 1D-4H pivot / 4H RSI / taker15m / BTC chop / corr)
    {
      id: 'h2_wick65',
      name: 'H2a 单根1H逆影线≥65%',
      initialEquity,
      microGates: { singleOpposingWickThreshold: 0.65 },
    },
    {
      id: 'h2_pivot1r',
      name: 'H2b 1D/4H枢轴距≥1.0R',
      initialEquity,
      microGates: { minPivotHeadroomR: 1.0 },
    },
    {
      id: 'h2_rsi4h75',
      name: 'H2c 4H RSI≤75/≥25',
      initialEquity,
      microGates: { maxRsi4h: 75 },
    },
    {
      id: 'h2_taker45',
      name: 'H2d 15m主动流≥45%',
      initialEquity,
      microGates: { minTakerShare15m: 0.45 },
    },
    {
      id: 'h2_taker48',
      name: 'H2e 15m主动流≥48%',
      initialEquity,
      microGates: { minTakerShare15m: 0.48 },
    },
    {
      id: 'h2_btc_chop1',
      name: 'H2f BTC低效震荡限1仓',
      initialEquity,
      btcChopMaxPositions: 1,
      btcChopEffThreshold: 0.25,
    },
    {
      id: 'h2_btc_chop_blk',
      name: 'H2g BTC死水|ER|<0.20禁开',
      initialEquity,
      microGates: { minBtc4hEffInChop: 0.2 },
    },
    {
      id: 'h2_corr80',
      name: 'H2h 同向相关性≥0.80去重',
      initialEquity,
      maxSameDirCorrelation: 0.8,
    },

    // H3: Long-chop time decay + TP1 geometry plateau
    {
      id: 'h3_decay6h_sl',
      name: 'H3a 6h未0.8R→SL收紧0.5R',
      initialEquity,
      timeDecayHours: 6,
      timeDecayMinMfeR: 0.8,
      timeDecayAction: 'tighten_sl',
      timeDecaySlR: 0.5,
    },
    {
      id: 'h3_decay8h_sl',
      name: 'H3b 8h未0.8R→SL收紧0.5R',
      initialEquity,
      timeDecayHours: 8,
      timeDecayMinMfeR: 0.8,
      timeDecayAction: 'tighten_sl',
      timeDecaySlR: 0.5,
    },
    {
      id: 'h3_decay8h_cls',
      name: 'H3c 8h未0.8R直接时间止损',
      initialEquity,
      timeDecayHours: 8,
      timeDecayMinMfeR: 0.8,
      timeDecayAction: 'close',
    },
    {
      id: 'h3_tp1_115',
      name: 'H3d TP1=1.15R',
      initialEquity,
      tp1ROverride: 1.15,
    },
    {
      id: 'h3_tp1_140',
      name: 'H3e TP1=1.40R',
      initialEquity,
      tp1ROverride: 1.4,
    },
  ];
}

function buildPlateauVariants(initialEquity: number): SniperReplayConfig[] {
  return [
    { id: 'baseline', name: 'Baseline (V2当前)', initialEquity },
    // H2a single opposing 1H wick plateau
    { id: 'w60', name: 'H2a 单根1H逆影线≥60%', initialEquity, microGates: { singleOpposingWickThreshold: 0.60 } },
    { id: 'w65', name: 'H2a 单根1H逆影线≥65%', initialEquity, microGates: { singleOpposingWickThreshold: 0.65 } },
    { id: 'w70', name: 'H2a 单根1H逆影线≥70%', initialEquity, microGates: { singleOpposingWickThreshold: 0.70 } },
    // H3 time-stop close plateau
    { id: 'ts5', name: 'H3 TimeStop 5h (<0.8R)', initialEquity, timeDecayHours: 5, timeDecayMinMfeR: 0.8, timeDecayAction: 'close' },
    { id: 'ts6', name: 'H3 TimeStop 6h (<0.8R)', initialEquity, timeDecayHours: 6, timeDecayMinMfeR: 0.8, timeDecayAction: 'close' },
    { id: 'ts7', name: 'H3 TimeStop 7h (<0.8R)', initialEquity, timeDecayHours: 7, timeDecayMinMfeR: 0.8, timeDecayAction: 'close' },
    { id: 'ts8', name: 'H3 TimeStop 8h (<0.8R)', initialEquity, timeDecayHours: 8, timeDecayMinMfeR: 0.8, timeDecayAction: 'close' },
    { id: 'ts10', name: 'H3 TimeStop 10h (<0.8R)', initialEquity, timeDecayHours: 10, timeDecayMinMfeR: 0.8, timeDecayAction: 'close' },
    { id: 'ts12', name: 'H3 TimeStop 12h (<0.8R)', initialEquity, timeDecayHours: 12, timeDecayMinMfeR: 0.8, timeDecayAction: 'close' },
    { id: 'ts8_m06', name: 'H3 TimeStop 8h (<0.6R)', initialEquity, timeDecayHours: 8, timeDecayMinMfeR: 0.6, timeDecayAction: 'close' },
    { id: 'ts8_m10', name: 'H3 TimeStop 8h (<1.0R)', initialEquity, timeDecayHours: 8, timeDecayMinMfeR: 1.0, timeDecayAction: 'close' },
    // H3 tighten_sl plateau
    { id: 'sl5', name: 'H3 5h未0.8R→SL收0.5R', initialEquity, timeDecayHours: 5, timeDecayMinMfeR: 0.8, timeDecayAction: 'tighten_sl', timeDecaySlR: 0.5 },
    { id: 'sl6', name: 'H3 6h未0.8R→SL收0.5R', initialEquity, timeDecayHours: 6, timeDecayMinMfeR: 0.8, timeDecayAction: 'tighten_sl', timeDecaySlR: 0.5 },
    { id: 'sl7', name: 'H3 7h未0.8R→SL收0.5R', initialEquity, timeDecayHours: 7, timeDecayMinMfeR: 0.8, timeDecayAction: 'tighten_sl', timeDecaySlR: 0.5 },
    // Combinations
    { id: 'c_sl6_maker', name: 'COMBO: 6hSL0.5R + Maker', initialEquity, makerTp1: true, makerTp2: true, timeDecayHours: 6, timeDecayMinMfeR: 0.8, timeDecayAction: 'tighten_sl', timeDecaySlR: 0.5 },
    { id: 'c_ts6_maker', name: 'COMBO: 6hTimeStop + Maker', initialEquity, makerTp1: true, makerTp2: true, timeDecayHours: 6, timeDecayMinMfeR: 0.8, timeDecayAction: 'close' },
    { id: 'c_w65_sl6', name: 'COMBO: Wick65 + 6hSL0.5R + Maker', initialEquity, makerTp1: true, makerTp2: true, microGates: { singleOpposingWickThreshold: 0.65 }, timeDecayHours: 6, timeDecayMinMfeR: 0.8, timeDecayAction: 'tighten_sl', timeDecaySlR: 0.5 },
    { id: 'c_w65_ts6', name: 'COMBO: Wick65 + 6hTimeStop + Maker', initialEquity, makerTp1: true, makerTp2: true, microGates: { singleOpposingWickThreshold: 0.65 }, timeDecayHours: 6, timeDecayMinMfeR: 0.8, timeDecayAction: 'close' },
    { id: 'c_w65_ts8', name: 'COMBO: Wick65 + 8hTimeStop + Maker', initialEquity, makerTp1: true, makerTp2: true, microGates: { singleOpposingWickThreshold: 0.65 }, timeDecayHours: 8, timeDecayMinMfeR: 0.8, timeDecayAction: 'close' },
  ];
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const datasets: SniperReplayDataset[] = [];

  const full90 = loadUniverseDir(path.join(opts.cacheRoot, 'klines_90d_20261219'));
  if (full90.length > 0) {
    datasets.push({ label: 'U1_90d_Full38 (Sep13-Dec19)', symbols: full90 });
    datasets.push({
      label: 'U2_Core16_Liquid (Sep13-Dec19)',
      symbols: full90.filter((s) => CORE_LIQUID_16.has(s.symbol)),
    });
    const unseenAlts = full90
      .filter((s) => !CORE_LIQUID_16.has(s.symbol) || s.symbol === 'BTCUSDT')
      .map((s) => (s.symbol === 'BTCUSDT' ? { ...s, benchmarkOnly: true } : s));
    datasets.push({ label: 'U3_UnseenAlts22_OOS (Sep13-Dec19)', symbols: unseenAlts });
  }

  const wfo90 = loadUniverseDir(path.join(opts.cacheRoot, 'wfo90d'));
  if (wfo90.length > 0) {
    datasets.push({ label: 'U4_WFO90d_Shifted24 (Aug30-Dec02)', symbols: wfo90 });
  }

  if (opts.fetchRecentDir) {
    console.log(`正在从币安公开接口拉取近 ${opts.recentDays} 天最新 OOS 宇宙至 ${opts.fetchRecentDir} ...`);
    const recent = await fetchRecentOosUniverse(opts.fetchRecentDir, opts.recentDays);
    if (recent.length > 0) {
      datasets.push({ label: `U5_FreshOOS_${opts.recentDays}d (Dec-Jan)`, symbols: recent });
    }
  }

  if (datasets.length === 0) {
    throw new Error(`未在 ${opts.cacheRoot} 找到任何 15m 历史缓存数据集`);
  }

  const variants = opts.mode === 'plateau' ? buildPlateauVariants(opts.equity) : buildAblationVariants(opts.equity);
  const summaryByVariant = new Map<string, SniperReplayResult[]>();

  for (const ds of datasets) {
    console.log(`\n==================== ${ds.label} (${ds.symbols.length} 币) ====================`);
    const results: SniperReplayResult[] = [];
    for (const v of variants) {
      const res = runSniperReplay(ds, v);
      results.push(res);
      const list = summaryByVariant.get(v.id) ?? [];
      list.push(res);
      summaryByVariant.set(v.id, list);
    }
    console.log(formatSniperReplayTable(results));
  }

  // 跨宇宙胜率与净增量汇总表
  console.log('\n==================== 跨宇宙稳健性汇总（对比 Baseline） ====================');
  const baseList = summaryByVariant.get('baseline') ?? [];
  console.log('| 变体 | 均值收益Δ | 均值PFΔ | 均值MaxDDΔ | 全宇宙PF正增 | 全宇宙收益正增 | MaxDD未恶化 | 结论 |');
  console.log('| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |');
  for (const v of variants) {
    if (v.id === 'baseline') continue;
    const list = summaryByVariant.get(v.id) ?? [];
    if (list.length !== baseList.length || list.length === 0) continue;
    let sumRetDelta = 0;
    let sumPfDelta = 0;
    let sumDdDelta = 0;
    let pfWins = 0;
    let retWins = 0;
    let ddSafe = 0;
    for (let i = 0; i < list.length; i += 1) {
      const cur = list[i]!;
      const b = baseList[i]!;
      const rd = cur.netReturnPct - b.netReturnPct;
      const pd = cur.profitFactor - b.profitFactor;
      const dd = cur.maxDrawdownPct - b.maxDrawdownPct;
      sumRetDelta += rd;
      sumPfDelta += pd;
      sumDdDelta += dd;
      if (pd > 0.01) pfWins += 1;
      if (rd > 0.1) retWins += 1;
      if (dd <= 0.5) ddSafe += 1;
    }
    const n = list.length;
    const avgRd = sumRetDelta / n;
    const avgPd = sumPfDelta / n;
    const avgDd = sumDdDelta / n;
    const verdict =
      pfWins === n && retWins === n && ddSafe === n
        ? '✅ 全过闸门'
        : pfWins >= n - 1 && avgRd > 0 && avgPd > 0 && avgDd <= 0
          ? '⚠️ 部分正向(需复验)'
          : '❌ 淘汰';
    console.log(
      `| ${v.name} | ${avgRd >= 0 ? '+' : ''}${avgRd.toFixed(2)}% | ${avgPd >= 0 ? '+' : ''}${avgPd.toFixed(2)} | ${avgDd >= 0 ? '+' : ''}${avgDd.toFixed(2)}% | ${pfWins}/${n} | ${retWins}/${n} | ${ddSafe}/${n} | ${verdict} |`,
    );
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
