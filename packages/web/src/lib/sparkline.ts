import type { EquitySnapshot } from '@aq/shared';

export type SparklineTone = 'up' | 'down' | 'flat';

export interface SparklinePoint {
  x: number;
  y: number;
}

export interface SparklineGeometry {
  status: 'empty' | 'single' | 'series';
  tone: SparklineTone;
  first: number | null;
  last: number | null;
  delta: number;
  deltaPct: number | null;
  min: number;
  max: number;
  coords: SparklinePoint[];
  linePath: string;
  areaPath: string;
  baselineY: number;
}

/** 迷你曲线最小纵轴阻尼比例（0.6%），防止 1–2 美分手续费微波动被拉伸成断崖暴跌。 */
export const SPARKLINE_MIN_RANGE_RATIO = 0.006;

/** 迷你曲线最小纵轴绝对带宽（USDT）。 */
export const SPARKLINE_MIN_RANGE_ABS = 0.25;

/** 将原始权益快照抽取为有限数值序列，并按最大点数均匀保端点降采样。 */
export function extractSparklineSeries(
  snapshots: ReadonlyArray<Partial<Pick<EquitySnapshot, 'equity' | 'accountEquity'>>>,
  maxPoints = 72,
): number[] {
  const raw: number[] = [];
  for (const snap of snapshots) {
    const val =
      typeof snap.equity === 'number' && Number.isFinite(snap.equity)
        ? snap.equity
        : typeof snap.accountEquity === 'number' && Number.isFinite(snap.accountEquity)
          ? snap.accountEquity
          : null;
    if (val !== null) raw.push(val);
  }
  if (raw.length <= maxPoints) return raw;
  const step = (raw.length - 1) / (maxPoints - 1);
  const sampled: number[] = [];
  for (let i = 0; i < maxPoints; i++) {
    const idx = Math.min(raw.length - 1, Math.round(i * step));
    const v = raw[idx];
    if (v !== undefined) sampled.push(v);
  }
  return sampled;
}

/**
 * 计算迷你权益曲线的 SVG 几何与着色：
 * - 着色严格与**渲染序列自身首尾涨跌**同源（杜绝「向下斜线画亮绿」违和感）；
 * - 极微幅波动（`< 0.6%` 且 `< $0.25`）围绕中点平滑阻尼，避免刚开仓几分钱手续费看起来像暴跌；
 * - 持平（变化 `≤ max(|first| * 1e-4, 0.005)`）归为中性 `flat`，不误标红绿。
 */
export function buildSparklineGeometry(
  series: ReadonlyArray<number>,
  options: { width: number; height: number; padX: number; padY: number },
): SparklineGeometry {
  const { width, height, padX, padY } = options;
  const midY = height / 2;

  if (series.length === 0) {
    return {
      status: 'empty',
      tone: 'flat',
      first: null,
      last: null,
      delta: 0,
      deltaPct: null,
      min: 0,
      max: 0,
      coords: [],
      linePath: '',
      areaPath: '',
      baselineY: midY,
    };
  }

  const first = series[0]!;
  if (series.length === 1) {
    return {
      status: 'single',
      tone: 'flat',
      first,
      last: first,
      delta: 0,
      deltaPct: 0,
      min: first,
      max: first,
      coords: [{ x: width - padX, y: midY }],
      linePath: '',
      areaPath: '',
      baselineY: midY,
    };
  }

  const last = series[series.length - 1]!;
  const delta = last - first;
  const deltaPct = Math.abs(first) > 1e-9 ? (delta / Math.abs(first)) * 100 : null;
  const flatEps = Math.max(Math.abs(first) * 1e-4, 0.005);
  const tone: SparklineTone = delta > flatEps ? 'up' : delta < -flatEps ? 'down' : 'flat';

  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const v of series) {
    if (v < min) min = v;
    if (v > max) max = v;
  }

  const rawSpan = max - min;
  const midVal = (min + max) / 2;
  const minBand = Math.max(Math.abs(midVal) * SPARKLINE_MIN_RANGE_RATIO, SPARKLINE_MIN_RANGE_ABS);
  const effectiveSpan = Math.max(rawSpan, minBand);
  const lo = midVal - effectiveSpan / 2;

  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const coords: SparklinePoint[] = series.map((v, idx) => ({
    x: padX + (idx / (series.length - 1)) * innerW,
    y: rawSpan <= 1e-9 ? midY : padY + (1 - (v - lo) / effectiveSpan) * innerH,
  }));

  const linePath = coords
    .map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
    .join(' ');
  const firstPt = coords[0]!;
  const lastPt = coords[coords.length - 1]!;
  const areaPath = `${linePath} L${lastPt.x.toFixed(1)},${height} L${firstPt.x.toFixed(1)},${height} Z`;

  return {
    status: 'series',
    tone,
    first,
    last,
    delta,
    deltaPct,
    min,
    max,
    coords,
    linePath,
    areaPath,
    baselineY: firstPt.y,
  };
}
