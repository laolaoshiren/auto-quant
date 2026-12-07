/**
 * 10 大主流加密永续合约板块映射与纯函数市场宽度计算器（0 外网依赖）。
 *
 * 覆盖 ~150 个币安常见头部/中盘 USDT 永续合约标的（含 `1000PEPE` / `1000SHIB` /
 * `1000FLOKI` / `1000BONK` / `1MBABYDOGE` / `1000000MOG` 等乘数前缀自动归一），
 * 未收录标的统一归入 `other`。
 */

import { baseAssetOf, normalizeSymbol } from '@aq/shared';

export const SECTOR_IDS = [
  'majors',
  'l1',
  'l2',
  'defi',
  'ai',
  'meme',
  'rwa',
  'gaming',
  'infra',
  'privacy',
] as const;

export type CoreSectorId = (typeof SECTOR_IDS)[number];
export type SectorId = CoreSectorId | 'other';

export const SECTOR_LABELS: Readonly<Record<SectorId, string>> = {
  majors: '核心主流',
  l1: '公链 L1',
  l2: '二层扩容 L2',
  defi: 'DeFi 金融',
  ai: 'AI 与算力',
  meme: 'Meme 模因',
  rwa: 'RWA 现实资产',
  gaming: '链游与元宇宙',
  infra: '基础设施',
  privacy: '隐私赛道',
  other: '其他板块',
};

/**
 * 各板块静态 baseAsset 清单（不含 USDT 后缀；保持互斥无重复）。
 * 乘数合约（`1000*` / `10000*` / `1000000*` / `1M*`）除显式收录高频标的外，
 * `sectorOfSymbol()` 亦会在未直接命中时剥离前缀二次匹配。
 */
export const SECTOR_BASE_ASSETS: Readonly<Record<CoreSectorId, readonly string[]>> = {
  majors: ['BTC', 'ETH', 'BNB', 'SOL', 'XRP', 'LTC', 'BCH'],
  l1: [
    'ADA',
    'AVAX',
    'SUI',
    'TON',
    'TRX',
    'DOT',
    'ATOM',
    'NEAR',
    'APT',
    'SEI',
    'INJ',
    'HBAR',
    'XLM',
    'ALGO',
    'FTM',
    'S',
    'VET',
    'ICP',
    'ETC',
    'KAS',
    'EGLD',
    'CFX',
    'BERA',
    'EOS',
    'XTZ',
    'KAVA',
    'FLOW',
    'NEO',
    'QTUM',
    'IOTA',
  ],
  l2: [
    'ARB',
    'OP',
    'POL',
    'MATIC',
    'STRK',
    'ZK',
    'MANTA',
    'METIS',
    'MNT',
    'SCR',
    'MOVE',
    'STX',
    'CELO',
    'TAIKO',
  ],
  defi: [
    'UNI',
    'AAVE',
    'MKR',
    'SKY',
    'CRV',
    'LDO',
    'PENDLE',
    'ENA',
    'JUP',
    'DYDX',
    'GMX',
    'SNX',
    'COMP',
    'SUSHI',
    'CAKE',
    '1INCH',
    'RUNE',
    'RAY',
    'HYPE',
    'MORPHO',
    'ETHFI',
    'JTO',
    'CVX',
    'RPL',
    'ORCA',
    'YFI',
    'DRIFT',
    'CETUS',
    'KMNO',
    'AERO',
  ],
  ai: [
    'TAO',
    'RENDER',
    'RNDR',
    'FET',
    'WLD',
    'VIRTUAL',
    'AIXBT',
    'ARKM',
    'IO',
    'AKT',
    'GRT',
    'AI',
    'AI16Z',
    'KAITO',
    'SHELL',
    'NMR',
    'PHB',
    'GRASS',
    'AGIX',
    'OCEAN',
  ],
  meme: [
    'DOGE',
    '1000SHIB',
    'SHIB',
    '1000PEPE',
    'PEPE',
    '1000FLOKI',
    'FLOKI',
    '1000BONK',
    'BONK',
    'WIF',
    'BOME',
    'POPCAT',
    'PNUT',
    'NEIRO',
    'TURBO',
    'MEME',
    'TRUMP',
    'FARTCOIN',
    'SPX',
    'PENGU',
    'MOODENG',
    'GOAT',
    'NOT',
    'DOGS',
    '1MBABYDOGE',
    'BABYDOGE',
    '1000CAT',
    '1000CHEEMS',
    '1000SATS',
    '1000RATS',
    '1000000MOG',
    'MOG',
    'BRETT',
    'ORDI',
    'PEOPLE',
    'MEW',
    'ACT',
    'CHILLGUY',
    '1000WHY',
  ],
  rwa: ['ONDO', 'OM', 'POLYX', 'TRU', 'RSR', 'PLUME', 'USUAL', 'SYRUP', 'TOKEN', 'DUSK', 'CTC'],
  gaming: [
    'AXS',
    'SAND',
    'MANA',
    'GALA',
    'IMX',
    'APE',
    'BEAMX',
    'PIXEL',
    'PORTAL',
    'BIGTIME',
    'RONIN',
    'SUPER',
    'YGG',
    'ILV',
    'GMT',
    'MAGIC',
    'ENJ',
    'XAI',
    'HMSTR',
    'CATI',
    'ACE',
  ],
  infra: [
    'LINK',
    'PYTH',
    'FIL',
    'AR',
    'TIA',
    'ZRO',
    'W',
    'EIGEN',
    'ENS',
    'QNT',
    'THETA',
    'LPT',
    'ALT',
    'AXL',
    'API3',
    'BAND',
    'ANKR',
    'STORJ',
    'SSV',
    'BB',
    'WAL',
    'BICO',
    'SAFE',
    'OMNI',
  ],
  privacy: ['ZEC', 'DASH', 'XMR', 'ZEN', 'SCRT', 'MINA', 'ROSE', 'ARPA', 'XVG'],
};

const baseAssetMap = new Map<string, CoreSectorId>();
for (const sector of SECTOR_IDS) {
  for (const asset of SECTOR_BASE_ASSETS[sector]) {
    baseAssetMap.set(asset, sector);
  }
}

/** O(1) lookup from normalized base asset (e.g. `BTC`, `1000PEPE`) to core sector ID. */
export const BASE_ASSET_TO_SECTOR: ReadonlyMap<string, CoreSectorId> = baseAssetMap;

/** Curated set of known base assets across all 10 sectors. */
export const KNOWN_SECTOR_BASE_ASSETS: ReadonlySet<string> = new Set(baseAssetMap.keys());

const MULTIPLIER_PREFIX_RE = /^(?:1000000|10000|1000|1M)([A-Z][A-Z0-9]+)$/;

function extractCleanBaseAsset(symbol: string): string {
  const norm = normalizeSymbol(symbol);
  if (!norm) return '';
  let base = baseAssetOf(norm);
  if (base.endsWith('USDC') && base.length > 4) base = base.slice(0, -4);
  else if (base.endsWith('BUSD') && base.length > 4) base = base.slice(0, -4);
  else if (base.endsWith('PERP') && base.length > 4) base = base.slice(0, -4);
  return base;
}

/** Return the sector ID (`majors`..`privacy`, or `'other'`) for a symbol or base asset. */
export function sectorOfSymbol(symbol: string): SectorId {
  const base = extractCleanBaseAsset(symbol);
  if (!base) return 'other';
  const direct = baseAssetMap.get(base);
  if (direct) return direct;
  const m = MULTIPLIER_PREFIX_RE.exec(base);
  if (m?.[1]) {
    const stripped = baseAssetMap.get(m[1]);
    if (stripped) return stripped;
  }
  return 'other';
}

/** Return the Chinese display label for a sector ID. */
export function sectorLabelOf(sector: SectorId): string {
  return SECTOR_LABELS[sector];
}

export interface SectorBreadthInputRow {
  symbol: string;
  changePct: number;
  quoteVolumeUsd?: number;
}

export interface SectorBreadthOptions {
  /** `|changePct| <= flatThresholdPct` counts as flat (default `0.1`%). */
  flatThresholdPct?: number;
  /** `changePct >= surgeThresholdPct` counts as surge (default `5`%). */
  surgeThresholdPct?: number;
  /** `changePct <= crashThresholdPct` counts as crash (default `-5`%). */
  crashThresholdPct?: number;
  /** Include sectors with 0 matched symbols (default `false`). */
  includeEmptySectors?: boolean;
}

export interface SectorTickerMove {
  symbol: string;
  changePct: number;
  quoteVolumeUsd: number;
}

export interface SectorBreadthEntry {
  sector: SectorId;
  label: string;
  count: number;
  upCount: number;
  downCount: number;
  flatCount: number;
  avgChangePct: number;
  medianChangePct: number;
  totalVolUsd: number;
  leaders: SectorTickerMove[];
  laggards: SectorTickerMove[];
}

export interface SectorBreadthReport {
  total: number;
  upCount: number;
  downCount: number;
  flatCount: number;
  advanceRatioPct: number;
  medianChangePct: number;
  surgeCount: number;
  crashCount: number;
  sectors: SectorBreadthEntry[];
}

function round2(value: number): number {
  return Number(value.toFixed(2));
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Pure market-breadth & 10-sector rotation aggregator.
 * Deduplicates by normalized symbol, ignores rows with non-finite `changePct`,
 * and sorts populated sectors by `avgChangePct` descending (with `other` last).
 */
export function computeSectorBreadth(
  rows: readonly SectorBreadthInputRow[],
  options: SectorBreadthOptions = {},
): SectorBreadthReport {
  const flatThreshold =
    typeof options.flatThresholdPct === 'number' &&
    Number.isFinite(options.flatThresholdPct) &&
    options.flatThresholdPct >= 0
      ? options.flatThresholdPct
      : 0.1;
  const surgeThreshold =
    typeof options.surgeThresholdPct === 'number' && Number.isFinite(options.surgeThresholdPct)
      ? options.surgeThresholdPct
      : 5;
  const crashThreshold =
    typeof options.crashThresholdPct === 'number' && Number.isFinite(options.crashThresholdPct)
      ? options.crashThresholdPct
      : -5;

  const seen = new Set<string>();
  const buckets = new Map<SectorId, SectorTickerMove[]>();
  const allChanges: number[] = [];

  let upCount = 0;
  let downCount = 0;
  let flatCount = 0;
  let surgeCount = 0;
  let crashCount = 0;

  for (const row of rows) {
    if (!row || typeof row.symbol !== 'string') continue;
    const norm = normalizeSymbol(row.symbol);
    if (!norm || seen.has(norm)) continue;
    if (!Number.isFinite(row.changePct)) continue;
    seen.add(norm);

    const vol =
      typeof row.quoteVolumeUsd === 'number' &&
      Number.isFinite(row.quoteVolumeUsd) &&
      row.quoteVolumeUsd >= 0
        ? row.quoteVolumeUsd
        : 0;
    const changePct = row.changePct;
    allChanges.push(changePct);

    if (changePct > flatThreshold) upCount += 1;
    else if (changePct < -flatThreshold) downCount += 1;
    else flatCount += 1;

    if (changePct >= surgeThreshold) surgeCount += 1;
    if (changePct <= crashThreshold) crashCount += 1;

    const sector = sectorOfSymbol(norm);
    const list = buckets.get(sector) ?? [];
    list.push({ symbol: norm, changePct, quoteVolumeUsd: vol });
    buckets.set(sector, list);
  }

  const allSectorKeys: SectorId[] = [...SECTOR_IDS, 'other'];
  const sectors: SectorBreadthEntry[] = [];

  for (const sector of allSectorKeys) {
    const items = buckets.get(sector) ?? [];
    if (items.length === 0 && !options.includeEmptySectors) continue;
    if (items.length === 0) {
      sectors.push({
        sector,
        label: SECTOR_LABELS[sector],
        count: 0,
        upCount: 0,
        downCount: 0,
        flatCount: 0,
        avgChangePct: 0,
        medianChangePct: 0,
        totalVolUsd: 0,
        leaders: [],
        laggards: [],
      });
      continue;
    }

    let secUp = 0;
    let secDown = 0;
    let secFlat = 0;
    let sumChange = 0;
    let totalVolUsd = 0;
    const changes: number[] = [];

    for (const item of items) {
      sumChange += item.changePct;
      totalVolUsd += item.quoteVolumeUsd;
      changes.push(item.changePct);
      if (item.changePct > flatThreshold) secUp += 1;
      else if (item.changePct < -flatThreshold) secDown += 1;
      else secFlat += 1;
    }

    const toRoundedMove = (m: SectorTickerMove): SectorTickerMove => ({
      symbol: m.symbol,
      changePct: round2(m.changePct),
      quoteVolumeUsd: round2(m.quoteVolumeUsd),
    });

    const sortedDesc = [...items].sort(
      (a, b) => b.changePct - a.changePct || b.quoteVolumeUsd - a.quoteVolumeUsd,
    );
    const sortedAsc = [...items].sort(
      (a, b) => a.changePct - b.changePct || b.quoteVolumeUsd - a.quoteVolumeUsd,
    );

    sectors.push({
      sector,
      label: SECTOR_LABELS[sector],
      count: items.length,
      upCount: secUp,
      downCount: secDown,
      flatCount: secFlat,
      avgChangePct: round2(sumChange / items.length),
      medianChangePct: round2(computeMedian(changes)),
      totalVolUsd: round2(totalVolUsd),
      leaders: sortedDesc.slice(0, 2).map(toRoundedMove),
      laggards: sortedAsc.slice(0, 2).map(toRoundedMove),
    });
  }

  sectors.sort((a, b) => {
    if (a.sector === 'other' && b.sector !== 'other') return 1;
    if (b.sector === 'other' && a.sector !== 'other') return -1;
    if (a.count === 0 && b.count > 0) return 1;
    if (b.count === 0 && a.count > 0) return -1;
    return b.avgChangePct - a.avgChangePct || b.totalVolUsd - a.totalVolUsd;
  });

  const total = allChanges.length;
  return {
    total,
    upCount,
    downCount,
    flatCount,
    advanceRatioPct: total > 0 ? round2((upCount / total) * 100) : 0,
    medianChangePct: round2(computeMedian(allChanges)),
    surgeCount,
    crashCount,
    sectors,
  };
}
