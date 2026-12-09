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

/**
 * 基于单调三次插值（Fritsch–Carlson）生成平滑 SVG 曲线与封闭填充路径。
 * 与普通 Catmull-Rom 不同，斜率在局部极值点归零且受邻段限制，绝不过冲伪造不存在的高低点。
 */
export function buildSmoothSparklinePaths(
  coords: ReadonlyArray<SparklinePoint>,
  height: number,
): { linePath: string; areaPath: string } {
  const n = coords.length;
  if (n === 0) return { linePath: '', areaPath: '' };
  const first = coords[0]!;
  if (n === 1) {
    const line = `M${first.x.toFixed(1)},${first.y.toFixed(1)}`;
    return { linePath: line, areaPath: '' };
  }
  const last = coords[n - 1]!;
  if (n === 2) {
    const linePath = `M${first.x.toFixed(1)},${first.y.toFixed(1)} L${last.x.toFixed(1)},${last.y.toFixed(1)}`;
    return {
      linePath,
      areaPath: `${linePath} L${last.x.toFixed(1)},${height} L${first.x.toFixed(1)},${height} Z`,
    };
  }

  const dx: number[] = [];
  const dy: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const a = coords[i]!;
    const b = coords[i + 1]!;
    const spanX = Math.max(1e-6, b.x - a.x);
    const spanY = b.y - a.y;
    dx.push(spanX);
    dy.push(spanY);
    slope.push(spanY / spanX);
  }

  const tangent: number[] = new Array<number>(n).fill(0);
  tangent[0] = slope[0]!;
  tangent[n - 1] = slope[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    const prev = slope[i - 1]!;
    const next = slope[i]!;
    tangent[i] = prev * next <= 0 ? 0 : (prev + next) / 2;
  }

  for (let i = 0; i < n - 1; i++) {
    const s = slope[i]!;
    if (Math.abs(s) <= 1e-9) {
      tangent[i] = 0;
      tangent[i + 1] = 0;
      continue;
    }
    const alpha = tangent[i]! / s;
    const beta = tangent[i + 1]! / s;
    const mag = alpha * alpha + beta * beta;
    if (mag > 9) {
      const scale = 3 / Math.sqrt(mag);
      tangent[i] = scale * alpha * s;
      tangent[i + 1] = scale * beta * s;
    }
  }

  const parts: string[] = [`M${first.x.toFixed(1)},${first.y.toFixed(1)}`];
  for (let i = 0; i < n - 1; i++) {
    const a = coords[i]!;
    const b = coords[i + 1]!;
    const step = dx[i]! / 3;
    const c1x = a.x + step;
    const c1y = a.y + tangent[i]! * step;
    const c2x = b.x - step;
    const c2y = b.y - tangent[i + 1]! * step;
    parts.push(
      `C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${b.x.toFixed(1)},${b.y.toFixed(1)}`,
    );
  }
  const linePath = parts.join(' ');
  const areaPath = `${linePath} L${last.x.toFixed(1)},${height} L${first.x.toFixed(1)},${height} Z`;
  return { linePath, areaPath };
}

/**
 * 为「交易盈亏」KPI 卡构建与总盈亏（`calibratedEquity - initialEquity`）同源的缩略序列：
 * 首点锚定 `initialEquity`、末点对齐实时 `calibratedEquity`，中间使用归属权益快照均匀保端点降采样。
 */
export function buildKpiPnlSeries(
  snapshots: ReadonlyArray<Partial<Pick<EquitySnapshot, 'equity'>>>,
  initialEquity: number,
  calibratedEquity: number,
  maxPoints = 22,
): number[] {
  const middle: number[] = [];
  for (const snap of snapshots) {
    if (typeof snap.equity === 'number' && Number.isFinite(snap.equity)) {
      middle.push(snap.equity);
    }
  }
  const hasInit = Number.isFinite(initialEquity) && initialEquity > 0;
  const hasCalibrated = Number.isFinite(calibratedEquity);
  if (hasInit && (middle.length === 0 || Math.abs(middle[0]! - initialEquity) > 0.005)) {
    middle.unshift(initialEquity);
  }
  if (hasCalibrated) {
    if (middle.length === 0) {
      middle.push(calibratedEquity);
    } else if (Math.abs(middle[middle.length - 1]! - calibratedEquity) > 0.005) {
      middle.push(calibratedEquity);
    } else {
      middle[middle.length - 1] = calibratedEquity;
    }
  }
  if (middle.length <= maxPoints) return middle;
  const step = (middle.length - 1) / (maxPoints - 1);
  const sampled: number[] = [];
  for (let i = 0; i < maxPoints; i++) {
    const idx = Math.min(middle.length - 1, Math.round(i * step));
    const v = middle[idx];
    if (v !== undefined) sampled.push(v);
  }
  return sampled;
}
