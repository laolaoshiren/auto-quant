/**
 * Equity-curve arithmetic, shared by the two chart implementations.
 *
 * This module is deliberately free of any charting import: `DashboardCharts.tsx`
 * (recharts, bundled with the lazy trader page) and `EquityCurveChart.tsx`
 * (recharts, its own lazy chunk behind the overview page) both import it. Putting
 * a single shared *component* here instead would have re-united the two and
 * dragged the library back into the landing chunk — which is the one thing the
 * split exists to prevent.
 */
import { beijingDayStartMs, type EquitySnapshot } from '@aq/shared';

/* -------------------------------------------------------------------------- */
/*  Chart palette                                                              */
/* -------------------------------------------------------------------------- */

/*
 * SVG `stroke` / `fill` attributes cannot take a Tailwind class, so these are
 * hex literals — the one place in the app where a raw colour is unavoidable.
 * They are kept **identical to the tokens** in tailwind.config.js (`up`, `down`,
 * `warn`, `accent`, `base-750`, `base-700`, `base-600`, `base-900`, `ink-lo`,
 * `ink-hi`) and are shared by both chart implementations plus every values-based
 * SVG primitive, so the curve, the candles, the gauge and the chips can never
 * disagree. If a token changes, these lines change with it and every chart
 * follows.
 *
 * ⚠️ **这句话是可以被检查的，所以有一条用例钉着它** ——
 * `equityCurve.test.ts` 会把这里的值与 `tailwind.config.js` 里的 token 逐项比对。
 * 一份"必须保持一致"的承诺如果没人检查，它只在有人记得的时候才成立。
 *
 * They live here, in the dependency-free module, rather than in either chart
 * file: `DashboardCharts.tsx` importing them from `EquityCurveChart.tsx` would
 * pull recharts back into the landing chunk — the exact thing the split exists
 * to prevent.
 */
export const CHART_INK = {
  up: '#0ecb81',
  down: '#f6465d',
  warn: '#f59e0b',
  accent: '#3b82f6',
  grid: '#1e2533',
  axis: '#94a1b5',
  rule: '#3b465b',
  track: '#2a3242',
  surface: '#131720',
  inkHi: '#edf1f7',
  inkMid: '#b8c3d4',
} as const;

/**
 * `CHART_INK` 的键 → CSS 变量名。**这是图表与配色之间的唯一映射。**
 *
 * ## 为什么图表不能直接用 CSS 变量
 *
 * canvas（`lightweight-charts` 的 K 线）与写进 `stroke` / `fill` 的 SVG
 * **吃不了** `var(--aq-*)`：`ctx.strokeStyle = 'var(--aq-up)'` 不会报错，
 * 只是**什么都不画**。所以它们必须拿到**当时算好的**十六进制字符串。
 *
 * ## 为什么要有这张表
 *
 * 因为现在有**两套模板**（见 `src/templates/`），它们的同一批令牌是不同的色
 * —— 控制台是钢蓝、经典是原来的紫。图表如果在模块加载时就把颜色定死，
 * 切模板后整页都变了、只有图表还是上一套配色。页面看起来"基本正常"，
 * 只是曲线那个绿不是这个绿，而**没有人会因此去查代码**。
 *
 * 所以真正的取色在 `readChartInk()`：从 `<html>` 上读**此刻生效**的变量。
 * 这张表是"哪个键读哪个变量"的对应关系 —— 读取与用例都走它，不各写一份。
 */
export const CHART_INK_VARS: Record<keyof typeof CHART_INK, string> = {
  up: '--aq-up',
  down: '--aq-down',
  warn: '--aq-warn',
  accent: '--aq-accent',
  grid: '--aq-base-750',
  axis: '--aq-ink-lo',
  rule: '--aq-base-600',
  track: '--aq-base-700',
  surface: '--aq-base-900',
  inkHi: '--aq-ink',
  inkMid: '--aq-ink-mid',
};

/**
 * 读**当前模板**下的图表色。
 *
 * ⚠️ **兜底不是可选的**：`getComputedStyle` 在样式表还没加载完（或某个变量
 * 被模板删掉）时返回空串，而 canvas 拿到空串会静默画不出东西（不报错）。
 * 任何一项读不到就退回 `CHART_INK` 的字面量 —— 那是**原版配色**。
 *
 * 不做缓存：切模板后必须重新读，缓存反而要额外的失效逻辑；这个函数只做
 * 十几次 `getPropertyValue`，比一次 React 重渲染便宜得多。
 */
export function readChartInk(): typeof CHART_INK {
  if (typeof window === 'undefined' || typeof document === 'undefined') return CHART_INK;
  const styles = getComputedStyle(document.documentElement);
  const out = {} as Record<keyof typeof CHART_INK, string>;
  for (const key of Object.keys(CHART_INK) as Array<keyof typeof CHART_INK>) {
    const value = styles.getPropertyValue(CHART_INK_VARS[key]).trim();
    out[key] = value || CHART_INK[key];
  }
  return out as typeof CHART_INK;
}

/** One point on a rendered curve. */
export interface EquityPoint {
  /** Epoch milliseconds. */
  t: number;
  equity: number;
  unrealizedPnl?: number;
  openPositions?: number;
}

/** The equity snapshot sampled at or before this epoch, accurate within one bucket. */
export const EQUITY_BUCKET_MS = 60_000;

/**
 * How many points the merged curve is allowed to carry.
 *
 * The 1D window is `ms`/bucket = 1440 points, so this only ever bites on `ALL`
 * or 3M — where the extra points are sub-pixel anyway and each one costs a
 * re-render on every poll.
 */
export const MAX_EQUITY_POINTS = 1600;

/**
 * Compact axis label: `12,480` → `12.5K`, `1,234,567` → `1.23M`.
 *
 * Written out rather than imported from `lib/format` so this file keeps zero
 * dependencies — it is pulled into a lazy chunk that must stay tiny, and the
 * formatter there is shaped for table cells (`1,234.60`), not for a 62px gutter.
 */
export function equityAxisFormatter(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  if (abs >= 1_000) return `${value.toFixed(0)}`;
  return value.toFixed(2);
}

/* -------------------------------------------------------------------------- */
/*  Equity ranges                                                              */
/* -------------------------------------------------------------------------- */

/*
 * The range selector's vocabulary lives here, not in `DashboardCharts.tsx`.
 *
 * `OverviewPage.tsx` needs `EQUITY_RANGES` to render its range buttons, and it
 * used to import them from `DashboardCharts.tsx` — which begins with an
 * `import ... from 'recharts'`. The bundler therefore put the entire 398 kB
 * recharts chunk *in front of* the landing page's first paint, defeating the
 * lazy `EquityCurveChart` import that exists for exactly that reason. Anything
 * the overview page shares with a chart belongs in this module, which imports
 * nothing but a type.
 */
export type EquityRange = '1D' | '7D' | '1M' | '3M' | 'ALL';

export const EQUITY_RANGES: Array<{ id: EquityRange; label: string; ms: number | null }> = [
  { id: '1D', label: '1D', ms: 24 * 3600 * 1000 },
  { id: '7D', label: '7D', ms: 7 * 24 * 3600 * 1000 },
  { id: '1M', label: '1M', ms: 30 * 24 * 3600 * 1000 },
  { id: '3M', label: '3M', ms: 90 * 24 * 3600 * 1000 },
  { id: 'ALL', label: '全部', ms: null },
];

/**
 * 保极值分桶降采样：当点列超过 `maxPoints`（默认 600，如 `ALL` 拉取 2,000–5,000 条快照）时，
 * 严格保留首尾端点以及每个桶内的最小值与最大值（按原始时间先后顺序输出），
 * 既避免 SVG 顶点过多拖慢悬停/重绘，又完整保留真实峰值、最低点与起止高度。
 */
export function downsampleEquityPoints(
  points: readonly EquityPoint[],
  maxPoints = 600,
): EquityPoint[] {
  if (points.length <= maxPoints || maxPoints < 4) {
    return [...points];
  }
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const interiorCount = points.length - 2;
  const bucketCount = Math.max(1, Math.floor((maxPoints - 2) / 2));
  const bucketSize = interiorCount / bucketCount;
  const out: EquityPoint[] = [first];

  for (let b = 0; b < bucketCount; b += 1) {
    const start = 1 + Math.floor(b * bucketSize);
    const end =
      b === bucketCount - 1
        ? points.length - 1
        : Math.min(points.length - 1, 1 + Math.floor((b + 1) * bucketSize));
    if (start >= end) continue;
    let minIdx = start;
    let maxIdx = start;
    let minVal = points[start]!.equity;
    let maxVal = minVal;
    for (let i = start + 1; i < end; i += 1) {
      const v = points[i]!.equity;
      if (v < minVal) {
        minVal = v;
        minIdx = i;
      }
      if (v > maxVal) {
        maxVal = v;
        maxIdx = i;
      }
    }
    if (minIdx === maxIdx) {
      out.push(points[minIdx]!);
    } else if (minIdx < maxIdx) {
      out.push(points[minIdx]!, points[maxIdx]!);
    } else {
      out.push(points[maxIdx]!, points[minIdx]!);
    }
  }

  out.push(last);
  return out;
}

/** Down-sample to the selected window. `ALL` keeps everything. */
export function filterByRange(snapshots: EquitySnapshot[], range: EquityRange): EquitySnapshot[] {
  const window = EQUITY_RANGES.find((r) => r.id === range)?.ms ?? null;
  if (window === null) {
    return [...snapshots].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }
  const cutoff = Date.now() - window;
  const inside = snapshots.filter((s) => new Date(s.timestamp).getTime() >= cutoff);
  // A quiet account can have nothing inside a short window; showing an empty
  // chart would read as "no data" when the truth is "nothing recent".
  return inside.length >= 2 ? sortSnapshots(inside) : sortSnapshots(snapshots).slice(-2);
}

function sortSnapshots(snapshots: EquitySnapshot[]): EquitySnapshot[] {
  return [...snapshots].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/**
 * 这段权益序列值不值得画成曲线？
 *
 * 起因是操作者的反馈：权益曲线占了 40% 屏高，却只画出一条平线，而真正要看的
 * 决策流被挤到屏幕底部要滚动（见 `LAYOUT.md` §3：图表只在有数据可看时才占大块）。
 *
 * 判据放在这个无依赖模块里，而不是某个图表组件内部，是因为**"平"只能有一个定义**：
 * 交易页在调用处决定收起还是展开，两个图表组件各自决定 Y 轴留白。三处阈值如果
 * 各写一套，同一条序列在不同页面上会得到不同结论。
 *
 * 阈值与总览页的 `equityShape()`（`pages/overviewParts.tsx`）**必须逐位一致**：
 * `max(|峰值| × 0.02%, 0.005)`，外加"至少 3 个点"。
 *
 * - 绝对下限用一分钱：一个 0.00 的账户上任何浮点噪声都会变成相对意义上的"巨大波动"；
 * - 相对下限让大账户上几美分的抖动不至于撑起一整张图 —— 那种抖动在
 *   `[min - pad, max + pad]` 的坐标轴里同样是一条直线。
 *
 * 它只回答"有没有形状"，**不返回任何被丢弃的数据**：调用方据此收起图表时，
 * 仍要把这条序列本身画出来（见 `TraderPage` 的权益条），否则就是静默丢数据。
 */
export function hasEquityVariation(values: ReadonlyArray<number>, minPoints = 3): boolean {
  const finite = values.filter((value) => Number.isFinite(value));
  if (finite.length < minPoints) return false;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of finite) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return max - min > Math.max(Math.abs(max) * 0.0002, 0.005);
}

/** Visible window of a range id, in ms. `ALL` (or anything unknown) is unbounded. */
export function rangeSpanMs(range: string): number {
  switch (range) {
    case '1D':
      return 24 * 3600 * 1000;
    case '7D':
      return 7 * 24 * 3600 * 1000;
    case '1M':
      return 30 * 24 * 3600 * 1000;
    case '3M':
      return 90 * 24 * 3600 * 1000;
    default:
      return Number.POSITIVE_INFINITY;
  }
}

/**
 * 数据不足 2 个点时补齐水平参考线 —— 保证点列有限且按 `t` 严格升序。
 *
 * `range === 'ALL'` 时 `rangeSpanMs(range)` 是 `Infinity`，直接 `now - Infinity`
 * 会产出 `t: -Infinity` 让坐标轴彻底坏掉；只有一个点时只在左侧补一个更早参考点，
 * 避免尾部追加乱序点。
 */
export function padEquityPoints(
  points: readonly EquityPoint[],
  range: string,
  baseline?: number,
  now = Date.now(),
): EquityPoint[] {
  if (points.length >= 2) return [...points];
  const flat = points[0]?.equity ?? baseline ?? 0;
  const rawSpan = rangeSpanMs(range);
  const span = Number.isFinite(rawSpan) ? Math.max(rawSpan, 60 * 60_000) : 24 * 60 * 60_000;
  if (points.length === 1) {
    const only = points[0]!;
    return [
      { t: only.t - span, equity: flat, unrealizedPnl: 0, openPositions: 0 },
      only,
    ];
  }
  return [
    { t: now - span, equity: flat, unrealizedPnl: 0, openPositions: 0 },
    { t: now, equity: flat, unrealizedPnl: 0, openPositions: 0 },
  ];
}

/**
 * 时间轴用"时钟刻度"还是"日期刻度"的分界。
 *
 * ⚠️ **刻度摆放与刻度格式化必须共用这一个数**：一处按整点摆刻度、
 * 另一处把整点格式化成日期，会得到 `09-21 / 09-21 / 09-22` 这种重复标签。
 */
export const HOURLY_AXIS_MAX_MS = 36 * 3600 * 1000;

/**
 * X 轴的刻度必须落在**真实的整点 / 日界**上，而不是让图表库按数值均匀摊。
 *
 * ## 为什么（用户的原话：「归属权益曲线上查看历史的时候，显示不正确」）
 *
 * Recharts 默认把刻度**按数值均匀**摊开，再把每个刻度格式化成日期。一条跨度
 * 「09-20 21:12 → 09-23 03:26」（本地时间，2 天 6 小时）的曲线，均匀刻度落在
 * `09-20 21:12 / 09-21 12:33 / 09-22 03:55 / 09-22 19:16`，去重后是
 * `09-20 / 09-21 / 09-22` —— **每一个的位置都不是那一天的开始**。
 *
 * 后果：操作员按标签在脑子里定位"09-22 那天发生了什么"，**而标签左边那一大段
 * 其实还属于 09-21** —— 悬停读到的时刻看起来"比标签晚了一天"。
 * **一条位置对不上的时间轴，比没有时间轴更糟**：它会让人怀疑曲线本身画错了。
 *
 * 所以刻度自己算：一天半以内按整点，更长按**本地日界**（`setHours(0)`，
 * 因此跨夏令时的那一天也是对的）。
 *
 * 放在这个**无依赖模块**里而不是某个图表组件里：交易页与总览页是两个图表组件，
 * 而"刻度落在哪"只能有一个定义 —— 两处各写一套，同一个区间在两个页面上
 * 会长出两条不一样的时间轴（`hasEquityVariation` 的注释写着同一条道理）。
 */
const MAX_AXIS_TICKS = 10;
const HOURLY_STRIDES = [1, 2, 3, 4, 6, 8, 12] as const;
const DAILY_STRIDES = [1, 2, 3, 5, 7, 10, 14, 15, 30] as const;

export function axisTicks(points: EquityPoint[], range: string): number[] {
  if (points.length < 2) return [];
  const from = points[0]!.t;
  const to = points[points.length - 1]!.t;
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return [];

  const hourly = rangeSpanMs(range) <= HOURLY_AXIS_MAX_MS;
  const baseStep = hourly ? 3600 * 1000 : 24 * 3600 * 1000;

  /*
   * 按北京时间（UTC+8）对齐整点或日界（与 tickFormatter 的 fmtTime / fmtBeijingTime 严格一致）：
   * - UTC+8 为整小时偏移，整点边界与 UTC 整点重合；
   * - 日界由 `beijingDayStartMs` 算得，不依赖浏览器本地时区。
   */
  const firstBoundary = hourly
    ? (Math.floor(from / baseStep) + 1) * baseStep
    : (() => {
        const dayStart = beijingDayStartMs(from);
        return dayStart > from ? dayStart : dayStart + baseStep;
      })();

  if (firstBoundary > to) return [];

  /*
   * 按跨度动态计算步长（stride），确保刻度均匀覆盖整个时间轴（含右半段），
   * 避免固定步长 + `ticks.length < 10` 硬截断导致 `1D`/`1M`/`3M` 右侧大片无刻度标签。
   */
  const totalUnits = Math.floor((to - firstBoundary) / baseStep) + 1;
  let strideMult = 1;
  if (totalUnits > MAX_AXIS_TICKS) {
    const minMult = Math.ceil(totalUnits / MAX_AXIS_TICKS);
    const ladder = hourly ? HOURLY_STRIDES : DAILY_STRIDES;
    strideMult = ladder.find((candidate) => candidate >= minMult) ?? Math.ceil(minMult / 10) * 10;
  }

  const step = baseStep * strideMult;
  const ticks: number[] = [];
  for (let t = firstBoundary; t <= to && ticks.length < MAX_AXIS_TICKS; t += step) {
    ticks.push(t);
  }
  return ticks;
}

/**
 * The snapshot the REST endpoint would have returned, plus whatever the live
 * socket has pushed since. Kept here so the dedupe happens once, in the module
 * that owns the merging, instead of in every caller.
 */
export type EquitySnapshotSeries = Record<number, EquitySnapshot[]>;

/** One contributor: its starting capital and everything recorded since. */
export interface EquityContributor {
  /** Per-trader snapshot lists, keyed by trader id. */
  series: EquitySnapshotSeries;
  /** The live socket's extra points, keyed by trader id. */
  live?: EquitySnapshotSeries;
  /**
   * `trader.initialEquity`, keyed by trader id.
   *
   * Its only job is to hold a trader's line flat *backwards* from its first
   * snapshot to the start of the window. Without it a bot that started five
   * minutes ago makes the whole seven-day curve begin five minutes ago, and the
   * really explosive part of the chart ("did my equity go up this week?") is
   * missing — which is a worse lie than a flat segment at the known starting
   * capital.
   */
  baseline: Record<number, number>;
}

/**
 * Combine several per-trader snapshot lists into one account-level curve.
 *
 * The naive version — position-sum the series, then pick the nearest value from
 * each — invents numbers: a trader that has not reported for an hour gets its
 * stale equity counted as if it were current, and a normal 资产再平衡 ends up
 * looking like a jump in total equity.
 *
 * Instead every point is a **real sum taken from one aligned timestamp**: per
 * bucket, each contributor holds its last snapshot at or before that bucket —
 * seeded with `baseline` for the stretch before its first snapshot, and with
 * nothing at all if it has neither. A trader that has not even been created yet
 * contributes nothing, so the early buckets are honestly smaller rather than
 * confidently wrong.
 *
 * Two consequences worth knowing:
 *
 * - the result is a *step* curve, and it can waggle slightly when two traders
 *   report a few seconds apart inside the same minute, since both are sampled
 *   into that minute's bucket;
 * - `bucketMs` must not be finer than the server's snapshot cadence, or every
 *   point ends up in its own bucket and the alignment buys nothing.
 */
export function mergeEquityCurves(
  contributors: ReadonlyArray<EquityContributor>,
  bucketMs = EQUITY_BUCKET_MS,
  maxPoints = MAX_EQUITY_POINTS,
): EquityPoint[] {
  // A non-positive bucket would divide the timeline by zero and collapse every
  // point onto `Infinity`.
  const step = bucketMs > 0 ? bucketMs : EQUITY_BUCKET_MS;

  interface Sample {
    t: number;
    snapshot: EquitySnapshot;
  }

  interface Series {
    samples: Sample[];
    baseline: number | null;
    /** Read cursor into `samples`, advanced in lockstep with the shared axis. */
    cursor: number;
  }

  const built: Series[] = [];
  for (const contributor of contributors) {
    const ids = new Set<number>([
      ...Object.keys(contributor.series).map(Number),
      ...Object.keys(contributor.live ?? {}).map(Number),
      ...Object.keys(contributor.baseline).map(Number),
    ]);

    for (const id of ids) {
      const samples: Sample[] = [
        ...(contributor.series[id] ?? []),
        ...(contributor.live?.[id] ?? []),
      ]
        .map((snapshot) => ({ t: new Date(snapshot.timestamp).getTime(), snapshot }))
        .filter((sample) => Number.isFinite(sample.t))
        .sort((a, b) => a.t - b.t);

      const baseline = contributor.baseline[id];
      const hasBaseline = typeof baseline === 'number' && Number.isFinite(baseline);
      if (samples.length === 0 && !hasBaseline) continue;

      built.push({
        samples,
        baseline: hasBaseline ? (baseline as number) : null,
        cursor: -1,
      });
    }
  }

  if (built.length === 0) return [];

  /*
   * The axis is the set of buckets that actually exist in the data — no
   * timestamps are invented, and no bucket is emitted for a minute nothing was
   * recorded in. A contributor with only a baseline and no snapshots yet
   * anchors its line at the first bucket of the window instead.
   */
  const buckets = new Set<number>();
  for (const series of built) {
    for (const sample of series.samples) buckets.add(Math.floor(sample.t / step) * step);
  }
  if (buckets.size === 0) return [];
  const axis = [...buckets].sort((a, b) => a - b);

  const points: EquityPoint[] = [];
  for (const bucket of axis) {
    let equity = 0;
    let unrealizedPnl = 0;
    let openPositions = 0;

    for (const series of built) {
      /*
       * Advance one cursor per contributor.
       *
       * `findIndex` per bucket would be O(buckets × samples), and `ALL` over a
       * few busy traders is ~1500 buckets against ~500 samples each — a visible
       * stall on every poll.
       */
      // 桶是 [bucket, bucket + step)，推进到落在本桶内的最新一条样本（修复末桶/非整点样本永不读取）
      while (
        series.cursor + 1 < series.samples.length &&
        (series.samples[series.cursor + 1]?.t ?? Infinity) < bucket + step
      ) {
        series.cursor += 1;
      }

      /*
       * The value on screen at this bucket.
       *
       * Before the first snapshot this contributor holds its known starting
       * capital, so a bot created today does not truncate the whole window back
       * to today — but only if the trader actually existed by then, otherwise an
       * account that is about to be created would be counted as if it were
       * already funded.
       *
       * ⚠️ `first.t <= bucket` 对**首桶恒为假**，必须写成"第一个样本落在本桶内"。
       *
       * 轴上的桶是 `floor(sample.t / step) * step`，所以第一个样本所在的桶
       * **一定 ≤ 它自己的时间**（`first.t < bucket + step` 恒成立）。用
       * `first.t <= bucket` 判断时首桶永远进不了 baseline 分支、也就没有值，
       * 于是**曲线第一个点恒为 0**。
       *
       * 后果很具体：区间盈亏 = 末点 − 首点，首点为 0 就变成"整个账户权益"
       * —— 实测显示 +$10.42，而真实只有 +$0.03。
       */
      const first = series.samples[0];
      const existedByThisBucket =
        first === undefined ||
        first.t <= bucket ||
        // 首桶：样本还没到（cursor 仍是 -1）但它就落在本桶之内
        first.t < bucket + step;
      const held =
        series.cursor >= 0
          ? series.samples[series.cursor]?.snapshot
          : series.baseline !== null && existedByThisBucket
            ? { equity: series.baseline, unrealizedPnl: 0, openPositions: 0 }
            : null;

      if (!held) continue;
      equity += held.equity;
      unrealizedPnl += held.unrealizedPnl ?? 0;
      openPositions += held.openPositions ?? 0;
    }

    points.push({ t: bucket, equity, unrealizedPnl, openPositions });
  }

  return points.length > maxPoints ? points.slice(-maxPoints) : points;
}
