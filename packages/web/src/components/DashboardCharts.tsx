/**
 * Per-trader dashboard chart primitives: the equity curve and the win/loss bar.
 *
 * Kept apart from the page so each can be reasoned about (and reused) on its own.
 *
 * The overview page reaches the same visual language through
 * `EquityCurveChart.tsx`, which is a separate module on purpose — see the header
 * of that file for why the recharts import must not be shared.
 */
import { useEffect, useId, useState } from 'react';
import { Area, AreaChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { fmtBeijingTime, type EquitySnapshot } from '@aq/shared';
import { fmtDateTime, fmtInt, fmtNum, fmtTime } from '../lib/format';
import {
  axisTicks,
  downsampleEquityPoints,
  equityAxisFormatter,
  filterByRange,
  HOURLY_AXIS_MAX_MS,
  padEquityPoints,
  rangeSpanMs,
  type EquityPoint,
  type EquityRange,
} from './equityCurve';
import { useChartInk } from './useChartInk';

/* -------------------------------------------------------------------------- */
/*  Equity chart                                                               */
/* -------------------------------------------------------------------------- */

interface EquityTooltipProps {
  active?: boolean;
  payload?: Array<{ payload?: EquityPoint }>;
  /**
   * 初始权益（图上那条虚线）—— 用来算"这个账户从开头到现在赚了多少"。
   *
   * ⚠️ **这里原来还有一行「本段变化」（相对窗口内第一个快照），已经删掉。**
   *
   * 用户的原话：「**不要本段变化（画蛇添足、多此一举）**」。
   *
   * 他是对的，而且不是审美问题 —— 在"全部"这个默认窗口下**两个基准是同一个数**：
   * 第一个快照的权益就是初始权益，于是提示框里出现两行**逐字相同**的
   * `+$1.19（+5.70%）`。那不是"多一个视角"，是把同一句话说两遍 ——
   * 而它恰好出现在最需要一眼看懂的地方。
   *
   * 图顶那一行「本段变化」仍然保留：那里没有别的数字，讲"这一段涨了多少"是它
   * 唯一的职责。**同一个信息在一处出现是说明，在两处出现是噪音。**
   */
  baseline?: number;
  asset?: string;
  /**
   * 曲线画的是哪个口径 —— 提示框的标签必须跟着它，见 `DashboardEquityChart` 的
   * `metric` 说明。不传时按 `'account'`（既有行为）。
   */
  metric?: 'account' | 'attributed';
}

/**
 * 涨幅的着色：涨绿、跌红、**持平灰**。
 *
 * 持平单独一档是有意的：`0.00` 既不是好消息也不是坏消息，涂成绿色会让
 * 一条完全走平的曲线看起来像在盈利。
 */
function deltaTone(delta: number): string {
  if (Math.abs(delta) < 5e-9) return 'text-ink-mid';
  return delta > 0 ? 'text-up' : 'text-down';
}

/** `+$1.19（+5.7%）` —— 金额与百分比一起给，单给一个都要用户自己换算。 */
function deltaText(delta: number, base: number | undefined, digits = 2): string {
  const sign = delta > 0 ? '+' : delta < 0 ? '-' : '';
  const money = `${sign}$${fmtNum(Math.abs(delta), digits)}`;
  if (base === undefined || !Number.isFinite(base) || Math.abs(base) < 1e-9) return money;
  const percent = (delta / base) * 100;
  return `${money}（${percent > 0 ? '+' : percent < 0 ? '-' : ''}${fmtNum(Math.abs(percent), 2)}%）`;
}

/**
 * The floating readout.
 *
 * A plain div styled with the app's tokens rather than recharts' default white
 * box: the default is unreadable on a dark terminal, and `contentStyle` can only
 * reach the wrapper — the rows inside stay dark-on-dark.
 *
 * ## 这个提示框要回答的问题
 *
 * 「**我在这一刻，相对整条时间线赚了多少**」。所以除了归属权益本身，还给出
 * 它相对**初始权益**（图上那条虚线）的涨幅 —— 一个孤零零的绝对值和曲线的关系，
 * 用户没法自己看出来。
 */
function EquityTooltip({
  active,
  payload,
  baseline,
  asset = 'USDT',
  metric = 'account',
  ink,
  rising,
}: EquityTooltipProps & { ink: ReturnType<typeof useChartInk>; rising: boolean }) {
  if (!active) return null;
  const point = payload?.[0]?.payload;
  if (!point) return null;

  const floating = point.unrealizedPnl ?? 0;
  const hasBaseline = baseline !== undefined && Number.isFinite(baseline) && baseline > 0;
  const sinceBaseline = hasBaseline ? point.equity - baseline : undefined;
  const accentStroke = rising ? ink.up : ink.down;

  return (
    <div
      className="aq-chart-tooltip-hud pointer-events-none relative min-w-[13.5rem] overflow-hidden rounded-lg border border-base-600/80 px-3 py-2 backdrop-blur-md"
      style={{
        backgroundColor: `var(--aq-pop-bg, ${ink.surface})`,
        boxShadow: 'var(--aq-shadow-pop, 0 8px 24px rgba(0, 0, 0, 0.35))',
      }}
    >
      {/* 顶部微发光指示细线 */}
      <div
        aria-hidden
        className="absolute inset-x-0 top-0 h-[2px]"
        style={{
          background: `linear-gradient(90deg, transparent 0%, ${accentStroke} 50%, transparent 100%)`,
        }}
      />
      <div className="num mb-1.5 flex items-center justify-between text-[11px] text-ink-faint">
        <span>{fmtDateTime(new Date(point.t).toISOString())}</span>
        <span
          className="inline-block h-1.5 w-1.5 rounded-full"
          style={{ backgroundColor: accentStroke, boxShadow: `0 0 8px ${accentStroke}` }}
        />
      </div>

      <div className="flex items-baseline justify-between gap-3">
        {/*
         * ⚠️ **标签必须与实际画的口径一致**（2026-10-15 改成按 `metric` 取）。
         *
         * 实盘画 `accountEquity`（共享钱包的真实权益）→ 标「账户权益」，
         * 与上方「账户余额」指标卡同一个数。
         *
         * ⚠️ **模拟盘画 `equity`（归属）** —— 它的成交是本地模拟的，
         * **从不触碰真实钱包**，所以 `accountEquity` 恒为一个值（实测 #11：
         * 45 条快照里只有 1 种值，而 `equity` 有 23 种）→ 用账户口径画出来
         * **必然是一条平线**（用户实测报过「一点记录痕迹都没有」）。
         * 那时标签必须是「归属权益」，否则等于换了个谎。
         *
         * ⚠️ 归属口径没有消失：它在「交易盈亏」指标卡里回答
         * "这个机器人赚了多少"。
         */}
        <span className="text-xs text-ink-lo">
          {metric === 'account' ? '账户权益' : '归属权益'}
        </span>
        <span className="num text-sm font-semibold text-ink-hi">
          {fmtNum(point.equity, 2)} <span className="text-[11px] font-normal text-ink-lo">{asset}</span>
        </span>
      </div>

      {/* 相对**初始权益**：这个账户从开头到现在赚了多少（图上那条虚线）。 */}
      {sinceBaseline !== undefined && (
        <div className="mt-1 flex items-baseline justify-between gap-3 border-t border-base-750/80 pt-1">
          <span className="text-xs text-ink-lo">{metric === 'account' ? '相对账户初始' : '相对初始'}</span>
          <span className={`num text-xs font-semibold ${deltaTone(sinceBaseline)}`}>
            {deltaText(sinceBaseline, baseline)}
          </span>
        </div>
      )}

      {point.unrealizedPnl !== undefined && (
        <div className="mt-0.5 flex items-baseline justify-between gap-3">
          <span className="text-xs text-ink-lo">其中浮动盈亏</span>
          {/* Sign always present: colour alone is not a signal every operator can read. */}
          <span className={`num text-xs ${deltaTone(floating)}`}>
            {floating >= 0 ? '+' : '-'}${fmtNum(Math.abs(floating), 2)}
          </span>
        </div>
      )}

      <div className="mt-0.5 flex items-baseline justify-between gap-3">
        <span className="text-xs text-ink-lo">持仓</span>
        <span className="num text-xs text-ink-mid">{fmtInt(point.openPositions ?? 0)}</span>
      </div>
    </div>
  );
}

/**
 * The hover cursor: glowing vertical laser crosshair.
 */
function EquityCursor({
  points,
  stroke,
}: {
  points?: Array<{ x?: number; y?: number }>;
  stroke: string;
}) {
  const x = points?.[0]?.x;
  if (typeof x !== 'number') return null;
  return (
    <g>
      <line x1={x} x2={x} y1={0} y2="100%" stroke={stroke} strokeWidth={5} strokeOpacity={0.12} />
      <line
        x1={x}
        x2={x}
        y1={0}
        y2="100%"
        stroke={stroke}
        strokeWidth={1.2}
        strokeOpacity={0.75}
        strokeDasharray="3 3"
      />
    </g>
  );
}

/*
 * 时间轴刻度的摆放与格式化阈值都搬去了 `./equityCurve` —— 交易页与总览页是
 * 两个图表组件，而"刻度落在哪"只能有一个定义（理由写在 `axisTicks` 的注释里）。
 */

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduced(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setReduced(e.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);
  return reduced;
}

export function DashboardEquityChart({
  snapshots,
  range,
  height = 240,
  baseline,
  asset,
  /*
   * ⚠️ **默认画【账户口径】**（2026-10-13，用户要求）。
   *
   * ## 用户的反馈（原话）
   *
   * > 「图表不就是最真实准确简单的，账号余额、总盈亏能对上的吗？」
   *
   * 他是对的。原来的实现画的是 `snapshot.equity`（**归属**口径：
   * `initial_equity + Σ本机器人已平仓净额`），而页面上方的指标卡
   * 「账户余额」显示的是 `accountEquity`（**共享钱包**的真实权益）——
   * 于是同一屏两个数字，用户第一反应就是"对不上"。
   *
   * ## 两个口径的定义（见 `db/schema.ts` 的 M4 迁移说明）
   *
   * ```
   *   equity         = initial_equity + Σ(本机器人已平仓净额)  ← 只算自己
   *   accountEquity  = 共享钱包的真实权益（含同账户其他机器人）  ← 账户真实值
   * ```
   * 实测 `#10`：`equity` 108.47 vs `accountEquity` 97.80（差 10.67 = 同钱包其他机器人）。
   *
   * ## 为什么改成账户口径是对的
   *
   * **图表是"账户在这段时间怎么走的"** —— 那正是操作员要去交易所核对的数字。
   * 归属口径适合回答"我这个机器人赚了多少"（那是指标卡的事），
   * 但它**不适合画成曲线**：它与钱包余额不一致，而曲线给人的直觉就是
   * "这是我的钱的变化"。
   *
   * ⚠️ 归属口径**没有消失** —— 「本段变化」那一行仍然算它（标签写明
   * "本机器人归属"），因为它回答的是另一个问题。
   */
  metric = 'account',
  risingAnchor,
  liveEquity,
  liveUnrealizedPnl,
  liveOpenPositions,
}: {
  snapshots: EquitySnapshot[];
  range: EquityRange;
  height?: string | number;
  baseline?: number;
  /** 涨跌着色的基准值（默认取窗口首点；「全部」视图触发截断兜底时与上方变化额共用同一锚点）。 */
  risingAnchor?: number;
  /** Settlement unit for the readout. Defaults to USDT, the only one in practice. */
  asset?: string;
  metric?: 'account' | 'attributed';
  /** 实时账户/模拟权益：当运行中仅存少量快照时补一个“当前时刻”实时点，避免长时间停留在“暂无足够快照”。 */
  liveEquity?: number;
  liveUnrealizedPnl?: number;
  liveOpenPositions?: number;
}) {
  /*
   * ⚠️ hook 必须在"点数不足"那个提前 return **之前**调用 ——
   * React 要求每次渲染的 hook 顺序一致，条件调用会让"有数据/没数据"两种
   * 渲染的 hook 数量不同，直接抛"Rendered fewer hooks than expected"。
   */
  const ink = useChartInk();
  const reducedMotion = usePrefersReducedMotion();
  const chartUid = useId().replace(/:/g, '');
  const themeStamp = `${ink.surface.replace('#', '')}-${ink.up.replace('#', '')}`;
  const fillGradientId = `dashboardEquityFill-${chartUid}-${themeStamp}`;
  const cometGradientId = `dashboardEquityComet-${chartUid}-${themeStamp}`;
  const windowed = filterByRange(snapshots, range);
  const rawPoints: EquityPoint[] = windowed
    .map((snapshot) => ({
      t: new Date(snapshot.timestamp).getTime(),
      equity:
        metric === 'account'
          ? snapshot.accountEquity > 0
            ? snapshot.accountEquity
            : snapshot.equity
          : snapshot.equity,
      unrealizedPnl: snapshot.unrealizedPnl,
      openPositions: snapshot.openPositions,
    }))
    .filter((point) => Number.isFinite(point.t));

  /*
   * 若机器人正在运行且拿到了实时读数，当最新快照已过期（>60s）或实时权益已发生可见变动（或尚未落库首条快照）时，
   * 补一个当前时刻点，确保曲线末端高度始终与上方「本段变化」windowLast 对齐。
   */
  const nowMs = Date.now();
  const lastRaw = rawPoints[rawPoints.length - 1];
  const hasValidLive = liveEquity !== undefined && Number.isFinite(liveEquity) && liveEquity > 0;
  const livePoint: EquityPoint | null = hasValidLive
    ? {
        t: lastRaw ? Math.max(nowMs, lastRaw.t + 1) : nowMs,
        equity: liveEquity,
        unrealizedPnl: liveUnrealizedPnl ?? lastRaw?.unrealizedPnl ?? 0,
        openPositions: liveOpenPositions ?? lastRaw?.openPositions ?? 0,
      }
    : null;
  const shouldAppendLive =
    livePoint !== null &&
    (!lastRaw || nowMs - lastRaw.t > 60_000 || Math.abs(livePoint.equity - lastRaw.equity) > 1e-4);
  const withLivePoints: EquityPoint[] = shouldAppendLive ? [...rawPoints, livePoint] : rawPoints;

  const hasValidBaseline = baseline !== undefined && Number.isFinite(baseline) && baseline > 0;
  const padRef = hasValidBaseline
    ? baseline
    : (withLivePoints[0]?.equity ?? (hasValidLive ? liveEquity : 0));
  const insufficient = withLivePoints.length < 2;
  const points = insufficient
    ? padEquityPoints(withLivePoints, range, padRef)
    : downsampleEquityPoints(withLivePoints, 600);

  const values = points.map((p) => p.equity);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const pad = Math.max((max - min) * 0.12, Math.abs(max) * 0.002, 0.5);
  const domain: [number, number] = [min - pad, max + pad];
  const first = values[0] ?? 0;
  const last = values[values.length - 1] ?? 0;
  const colorAnchor =
    risingAnchor !== undefined && Number.isFinite(risingAnchor) && risingAnchor > 0
      ? risingAnchor
      : first;
  const rising = last >= colorAnchor;
  const stroke = rising ? ink.up : ink.down;
  const referenceValue = hasValidBaseline ? baseline : first;
  const unit = asset?.trim() || 'USDT';

  // 一天半以内用时钟，更长用日期；选择「全部」时按实际数据跨度判断，避免同日重复显示多个 `11-25`。
  const rawRangeSpan = rangeSpanMs(range);
  const actualSpan =
    points.length >= 2 ? points[points.length - 1]!.t - points[0]!.t : 0;
  const hourlyAxis =
    (Number.isFinite(rawRangeSpan) ? rawRangeSpan : actualSpan) <= HOURLY_AXIS_MAX_MS;
  const axisTick = hourlyAxis
    ? (value: number) => fmtTime(value)
    : (value: number) => fmtBeijingTime(value, 'md');
  const ticks = axisTicks(points, hourlyAxis ? '1D' : range);
  const lastIndex = points.length - 1;
  // 真实峰值标注点：仅当区间内确有波动且峰值不是首尾端点时，在最高点上方打一个轻盈的菱形峰标。
  let peakIndex = -1;
  if (!insufficient && max - min > 0.02) {
    for (let i = 1; i < lastIndex; i += 1) {
      if (points[i]!.equity === max) {
        peakIndex = i;
        break;
      }
    }
  }

  return (
    <div className="relative h-full">
      {/* 切换时间范围（1D/7D/1M/3M/全部）时平滑从左到右展开，后台轮询与切深浅色不卸载 ResponsiveContainer，避免丢帧空白 */}
      <div key={range} className={reducedMotion ? 'h-full w-full' : 'aq-chart-reveal h-full w-full'}>
        <ResponsiveContainer width="100%" height={height} minWidth={0}>
          {/* No left margin and no axis title: the tick labels already carry the
              magnitude, and a title would cost the curve real width. */}
          <AreaChart data={points} margin={{ top: 14, right: 14, left: 0, bottom: 2 }}>
            <defs key={themeStamp}>
              {/* 克制通透的三段面积渐变（低饱和、久看不累） */}
              <linearGradient id={fillGradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={stroke} stopOpacity={0.18} />
                <stop offset="55%" stopColor={stroke} stopOpacity={0.05} />
                <stop offset="100%" stopColor={stroke} stopOpacity={0} />
              </linearGradient>
              {/* 沿曲线缓步流淌的微光（尊重 prefers-reduced-motion，减动效模式下关闭 SMIL 动画） */}
              {!reducedMotion && (
                <linearGradient id={cometGradientId} x1="-30%" y1="0%" x2="0%" y2="0%">
                  <stop offset="0%" stopColor={stroke} stopOpacity={0} />
                  <stop offset="50%" stopColor={ink.inkHi} stopOpacity={0.34} />
                  <stop offset="78%" stopColor={stroke} stopOpacity={0.48} />
                  <stop offset="100%" stopColor={stroke} stopOpacity={0} />
                  <animate attributeName="x1" from="-30%" to="115%" dur="6.8s" repeatCount="indefinite" />
                  <animate attributeName="x2" from="0%" to="145%" dur="6.8s" repeatCount="indefinite" />
                </linearGradient>
              )}
            </defs>
            {/* Horizontal only: vertical lines land on the time labels and turn a
                dense window into a barcode. */}
            <CartesianGrid stroke={ink.grid} strokeOpacity={0.55} strokeDasharray="3 4" vertical={false} />
            <XAxis
              dataKey="t"
              type="number"
              domain={['dataMin', 'dataMax']}
              /*
               * 刻度由 `axisTicks` 钉在真实的整点/日界上，而不是让 Recharts 按数值
               * 均匀摊 —— 理由见那个函数的注释（"查看历史时显示不正确"）。
               * 它可能返回空数组（跨度不足一个整点），那时交回默认行为。
               */
              {...(ticks.length > 0 ? { ticks } : {})}
              tickFormatter={axisTick}
              tick={{ fill: ink.axis, fontSize: 11 }}
              tickLine={false}
              axisLine={{ stroke: ink.grid }}
              minTickGap={44}
              tickMargin={6}
            />
            <YAxis
              domain={domain}
              tickFormatter={equityAxisFormatter}
              tick={{ fill: ink.axis, fontSize: 11 }}
              tickLine={false}
              axisLine={false}
              width={62}
              tickMargin={4}
              tickCount={5}
            />
            <Tooltip
              /*
               * ⚠️ `baseline` 必须传进去，否则提示框只能给出一个孤零零的绝对权益，
               * 回答不了"我在这一刻是赚还是亏"。它就是图上那条「初始」虚线。
               */
              content={<EquityTooltip baseline={hasValidBaseline ? baseline : undefined} asset={unit} metric={metric} ink={ink} rising={rising} />}
              cursor={<EquityCursor stroke={stroke} />}
              shared={false}
              isAnimationActive={false}
              wrapperStyle={{ outline: 'none', zIndex: 20 }}
            />
            {referenceValue > 0 && (
              <ReferenceLine
                y={referenceValue}
                stroke={ink.rule}
                strokeDasharray="4 4"
                strokeOpacity={0.7}
                label={{ value: metric === 'account' && hasValidBaseline ? '账户初始' : '初始', fill: ink.axis, fontSize: 10, position: 'insideTopRight' }}
                ifOverflow="extendDomain"
              />
            )}
            {/* 主面积 + 利落主曲线 + 柔和实时末端呼吸点 / 真实峰值轻标记 */}
            <Area
              type="monotone"
              dataKey="equity"
              stroke={stroke}
              strokeOpacity={0.92}
              strokeWidth={1.85}
              fill={`url(#${fillGradientId})`}
              isAnimationActive={false}
              dot={(dotProps) => {
                const { cx, cy, index } = dotProps as { cx?: number; cy?: number; index?: number };
                if (typeof cx !== 'number' || typeof cy !== 'number' || typeof index !== 'number') {
                  return <g key={`empty-${index ?? 'x'}`} />;
                }
                if (index === lastIndex) {
                  return (
                    <g key="live-tip">
                      {!reducedMotion && (
                        <circle
                          cx={cx}
                          cy={cy}
                          r={4}
                          fill="none"
                          stroke={stroke}
                          strokeWidth={1.2}
                          strokeOpacity={0.65}
                          className="aq-chart-sonar-ring"
                        />
                      )}
                      <circle cx={cx} cy={cy} r={5} fill={stroke} fillOpacity={0.14} />
                      <circle cx={cx} cy={cy} r={2.8} fill={stroke} stroke={ink.surface} strokeWidth={1.4} />
                    </g>
                  );
                }
                if (index === peakIndex) {
                  return (
                    <g key="peak-marker">
                      <circle cx={cx} cy={cy} r={2.2} fill={ink.up} fillOpacity={0.85} stroke={ink.surface} strokeWidth={1} />
                      <text
                        x={cx}
                        y={Math.max(11, cy - 7)}
                        textAnchor="middle"
                        fill={ink.inkMid}
                        fontSize={10}
                        fontWeight={500}
                        className="num"
                      >
                        峰 {fmtNum(max, 2)}
                      </text>
                    </g>
                  );
                }
                return <g key={`d-${index}`} />;
              }}
              activeDot={{
                r: 4,
                fill: stroke,
                stroke: ink.surface,
                strokeWidth: 2,
              }}
            />
            {/* 柔和流光层：不拦截悬停事件，只沿真实曲线缓步流动（减动效模式下省略） */}
            {!reducedMotion && (
              <Area
                type="monotone"
                dataKey="equity"
                stroke={`url(#${cometGradientId})`}
                strokeWidth={2}
                fill="none"
                dot={false}
                activeDot={false}
                isAnimationActive={false}
                tooltipType="none"
                style={{ pointerEvents: 'none' }}
              />
            )}
          </AreaChart>
        </ResponsiveContainer>
      </div>
      {/*
        数据不足时图表照样画出（一条水平参考线 + 坐标轴），这行小字只是说明
        "为什么现在是平的"，不占布局高度。
      */}
      {insufficient && (
        <p className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-xs text-ink-faint">
          暂无足够快照，两个周期后会出现曲线
        </p>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Win / loss proportional bar                                                */
/* -------------------------------------------------------------------------- */

/**
 * 盈亏笔数的比例条。
 *
 * 层级上它只有一个主读数：条本身（`h-1`）。两侧的计数留在 `text-xs`，因为
 * 真正的"胜率"数字由调用方以更大的字号单独给出 —— 在这里再放大一次，等于
 * 同一个数在一屏里出现两次同等权重（DESIGN.md §4"不要把所有东西做成一样大"）。
 */
export function WinLossBar({ wins, losses }: { wins: number; losses: number }) {
  const ink = useChartInk();
  const total = wins + losses;
  const winPercent = total > 0 ? (wins / total) * 100 : 0;
  const lossPercent = total > 0 ? 100 - winPercent : 0;
  const hasBoth = wins > 0 && losses > 0;

  return (
    <div
      className="flex h-full min-h-[38px] flex-col justify-between pt-1"
      title={total > 0 ? `${fmtInt(wins)} 笔盈利 / ${fmtInt(losses)} 笔亏损` : '还没有平仓记录'}
    >
      {/*
       * Zero closed trades always stay neutral (`ink.track`) so a brand-new bot
       * never looks like a loss bar; once trades close, emerald and rose segments
       * reflect exact `wins : losses` ratio with a crisp 2px divider gap.
       */}
      <div
        className={`flex h-[6px] w-full overflow-hidden rounded-full${hasBoth ? ' gap-[2px]' : ''}`}
        style={{ backgroundColor: total > 0 ? 'transparent' : ink.track }}
        role="img"
        aria-label={`${fmtInt(wins)} 笔盈利，${fmtInt(losses)} 笔亏损`}
      >
        {wins > 0 && (
          <div
            className={hasBoth ? 'h-full rounded-l-full rounded-r-[2px]' : 'h-full rounded-full'}
            style={{ width: `${winPercent}%`, backgroundColor: ink.up }}
          />
        )}
        {losses > 0 && (
          <div
            className={hasBoth ? 'h-full rounded-r-full rounded-l-[2px] opacity-85' : 'h-full rounded-full opacity-85'}
            style={{ width: `${lossPercent}%`, backgroundColor: ink.down }}
          />
        )}
      </div>
      <div className="flex items-center justify-between text-[12px] font-medium leading-4">
        <span className="num text-up">{fmtInt(wins)} 盈</span>
        <span className="num text-down">{fmtInt(losses)} 亏</span>
      </div>
    </div>
  );
}
