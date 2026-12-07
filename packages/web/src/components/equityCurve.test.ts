/**
 * 权益曲线的算术。
 *
 * ## 为什么这一组里最重要的那条是"两处必须一致"
 *
 * "这条曲线算不算平"这个判据在**两个地方各实现了一遍**：
 *
 *   · `components/equityCurve.ts` 的 `hasEquityVariation`（交易页用它决定收起/展开）
 *   · `pages/overviewParts.tsx` 的 `equityShape`（总览页用它决定展开/塌陷）
 *
 * `equityCurve.ts` 的注释写着「**必须逐位一致**……三处阈值如果各写一套，同一条
 * 序列在不同页面上会得到不同结论」。**那句话原来只是一句注释。**
 *
 * 而这类不一致**不会有任何报错**：同一条权益序列，交易页说"值得画"、总览页说"平"，
 * 而两边看起来都在正常工作 —— 正是那种要靠人盯着两个页面比对才能发现的故障。
 * 所以这里把它变成**可执行**的断言。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { BEIJING_OFFSET_MS, fmtBeijingTime } from '@aq/shared';

import {
  axisTicks,
  downsampleEquityPoints,
  hasEquityVariation,
  mergeEquityCurves,
  padEquityPoints,
  rangeSpanMs,
  EQUITY_BUCKET_MS,
  CHART_INK,
  CHART_INK_VARS,
} from './equityCurve';
import { leverageRatio } from './LeverageArc';
import { equityShape } from '../pages/overviewParts';
import tailwindConfig from '../../tailwind.config.js';

/* -------------------------------------------------------------------------- */
/*  X 轴刻度：位置必须对得上标签                                                */
/* -------------------------------------------------------------------------- */

/** 一个点够了 —— `axisTicks` 只看首尾的时间。 */
function pointAt(iso: string) {
  return { t: new Date(iso).getTime(), equity: 21, unrealizedPnl: 0, openPositions: 0 };
}

test('★ 多天范围：刻度钉在北京时间日界（UTC+8 00:00）上，不依赖宿主本地时区', () => {
  const ticks = axisTicks(
    [pointAt('2026-09-20T21:12:15+08:00'), pointAt('2026-09-23T03:26:10+08:00')],
    'ALL',
  );

  assert.ok(ticks.length >= 2, `跨度两天多应当至少有两天日界，实际 ${ticks.length}`);
  for (const t of ticks) {
    assert.equal(
      fmtBeijingTime(t, 'hms'),
      '00:00:00',
      `刻度必须落在北京时间 00:00:00，实际是 ${fmtBeijingTime(t, 'full')}`,
    );
    assert.equal((t + BEIJING_OFFSET_MS) % 86_400_000, 0);
  }
  const from = new Date('2026-09-20T21:12:15+08:00').getTime();
  const to = new Date('2026-09-23T03:26:10+08:00').getTime();
  for (const t of ticks) assert.ok(t > from && t <= to, `刻度 ${new Date(t).toISOString()} 跑到跨度外了`);
});

test('★★★ P1-2 1D/1M/3M 动态步长：右半区必须完整覆盖，不再在第 10 个刻度后截断空白', () => {
  const from1d = Date.parse('2026-09-22T00:10:00+08:00');
  const to1d = Date.parse('2026-09-22T23:50:00+08:00');
  const ticks1d = axisTicks(
    [{ t: from1d, equity: 100 }, { t: to1d, equity: 105 }],
    '1D',
  );
  assert.ok(ticks1d.length >= 6 && ticks1d.length <= 10, `1D 刻度数量应为 6..10，实际 ${ticks1d.length}`);
  assert.ok(
    ticks1d[ticks1d.length - 1]! > (from1d + to1d) / 2 + 6 * 3600_000,
    '★ 1D 末刻度必须覆盖右半区（接近终点），不能停在第 10 小时',
  );

  const from1m = Date.parse('2026-09-01T01:00:00+08:00');
  const to1m = Date.parse('2026-10-01T01:00:00+08:00');
  const ticks1m = axisTicks(
    [{ t: from1m, equity: 100 }, { t: to1m, equity: 120 }],
    '1M',
  );
  assert.ok(ticks1m.length >= 6 && ticks1m.length <= 10, `1M 刻度数量应为 6..10，实际 ${ticks1m.length}`);
  assert.ok(
    ticks1m[ticks1m.length - 1]! > from1m + 24 * 86_400_000,
    '★ 1M 末刻度必须覆盖 24 天之后，不能停在第 10 天',
  );
  for (const t of ticks1m) assert.equal(fmtBeijingTime(t, 'hms'), '00:00:00');

  const from3m = Date.parse('2026-07-01T01:00:00+08:00');
  const to3m = Date.parse('2026-09-29T01:00:00+08:00');
  const ticks3m = axisTicks(
    [{ t: from3m, equity: 100 }, { t: to3m, equity: 150 }],
    '3M',
  );
  assert.ok(ticks3m.length >= 6 && ticks3m.length <= 10, `3M 刻度数量应为 6..10，实际 ${ticks3m.length}`);
  assert.ok(
    ticks3m[ticks3m.length - 1]! > from3m + 75 * 86_400_000,
    '★ 3M 末刻度必须覆盖 75 天之后，不能停在第 10 天',
  );
  for (const t of ticks3m) assert.equal(fmtBeijingTime(t, 'hms'), '00:00:00');
});

test('一天半以内：刻度落在整点（时钟轴）', () => {
  const ticks = axisTicks(
    [pointAt('2026-09-22T00:10:00+08:00'), pointAt('2026-09-22T18:40:00+08:00')],
    '1D',
  );

  assert.ok(ticks.length > 0, '一天的范围里应当有整点刻度');
  for (const t of ticks) {
    const d = new Date(t);
    assert.equal(d.getMinutes(), 0, `整点刻度的分钟必须是 0，实际 ${d.getMinutes()}`);
    assert.equal(d.getSeconds(), 0);
  }
});

test('跨度不足一个整点时返回空数组 —— 交给图表库的默认行为', () => {
  // 返回一个非空但错误的刻度比返回空更糟：调用方会用它覆盖掉默认轴。
  const ticks = axisTicks(
    [pointAt('2026-09-22T00:10:00+08:00'), pointAt('2026-09-22T00:40:00+08:00')],
    '1D',
  );
  assert.deepEqual(ticks, []);
});

/* -------------------------------------------------------------------------- */
/*  杠杆表盘的比例                                                              */
/* -------------------------------------------------------------------------- */

test('★ 杠杆表盘的比例：上限不可用时画空槽，而不是画满', () => {
  /*
   * 这条用例存在的理由：真实页面上那台机器人**没有持仓**，有效杠杆恒为 0 ——
   * 「填充段」那条路径在浏览器里根本走不到，而比例算错恰恰是这种图形最常见的
   * 故障（上限为 0 时除出 NaN，弧会画到半圆之外、或者整条消失）。
   *
   * 而 `max` 不可用时**必须返回 0 而不是 1**：画满会被读成"敞口拉满"，
   * 那是最危险的一种误读。
   */
  const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

  assert.ok(close(leverageRatio(0.5, 3), 1 / 6), '0.5x / 上限 3x = 六分之一');
  assert.equal(leverageRatio(3, 3), 1, '刚好到上限 = 满格');
  assert.equal(leverageRatio(5, 3), 1, '超出上限要夹到 1，不能画出半圆之外');
  assert.equal(leverageRatio(0, 3), 0, '零杠杆 = 空槽');

  assert.equal(leverageRatio(1, 0), 0, '上限 0 = 不可用 → 空槽（不能是满格）');
  assert.equal(leverageRatio(1, -1), 0, '负上限 = 不可用 → 空槽');
  assert.equal(leverageRatio(Number.NaN, 3), 0, 'NaN 杠杆 → 空槽');
  assert.equal(leverageRatio(1, Number.NaN), 0, 'NaN 上限 → 空槽');
  assert.equal(leverageRatio(Number.POSITIVE_INFINITY, 3), 0, '无穷杠杆 → 空槽（不是满格）');
});

/* -------------------------------------------------------------------------- */
/*  CHART_INK 与 tailwind 的 token 必须逐位一致                                 */
/* -------------------------------------------------------------------------- */

test('★ CHART_INK 的每个键都要有一份 CSS 变量映射，且值等于该变量的兜底色', () => {
  /*
   * ## 这条用例原来钉的是"字面量必须等于 tailwind 的 token"
   *
   * 现在**那个判据本身过期了**：界面支持两套模板（见 `src/templates/`），
   * Tailwind 的 token 与 `CHART_INK` 都改成了 CSS 变量的引用 ——
   * 图上真正取色的是 `readChartInk()`（从 `<html>` 上读**此刻生效**的变量），
   * 而 `CHART_INK` 退化成"读不到时的兜底"，也就是**原版配色**。
   *
   * 于是要钉的东西换了一件：**每个键都必须能被翻译成一个存在的 CSS 变量**。
   * 漏一个键的表现是那个键永远用兜底色 —— 换模板后别处都变了、只有图表
   * 的某一个颜色没变（例如网格线还是旧的深灰），而**编译、类型检查、
   * 构建全都不会报错**。
   *
   * 另外钉住"兜底值本身就是原版配色"：`CHART_INK` 的注释说它是
   * *原版外观*，而下面对每个键断言"首尾是合法的 3/6 位十六进制"——
   * 一个拼错的兜底色会让 canvas 安静地画不出东西。
   */

  const keys = Object.keys(CHART_INK) as Array<keyof typeof CHART_INK>;

  /* 1. 键集一致：漏一个键 = 那个颜色永远不跟着模板走。 */
  assert.deepEqual(
    keys.slice().sort(),
    (Object.keys(CHART_INK_VARS) as Array<keyof typeof CHART_INK>).slice().sort(),
    'CHART_INK 与 CHART_INK_VARS 的键必须一一对应 —— 漏掉的键会永远停在兜底色上。',
  );

  /*
   * 2. 每个变量名都必须真的在 `index.css` 的 `:root` 里定义。
   *
   * 读的是**源码文本**而不是运行时：这条用例在 Node 里跑，没有 DOM 可以
   * `getComputedStyle`。一个拼错的变量名（`--aq-ink-midd`）在浏览器里
   * `getPropertyValue` 返回空串、静默回落到兜底色 —— 同样是"别的都变了、
   * 只有这一个没变"，而这条断言能在 CI 里就把它挡下来。
   */
  const tokensRaw = readFileSync(new URL('../styles/tokens.css', import.meta.url), 'utf8');
  const tokensCss = tokensRaw.replace(/\/\*[\s\S]*?\*\//g, '');
  const darkBlock = tokensCss.slice(0, tokensCss.indexOf("html[data-skin='light']"));
  const lightBlock = tokensCss.slice(tokensCss.indexOf("html[data-skin='light']"));

  for (const key of keys) {
    const name = CHART_INK_VARS[key];
    assert.ok(
      new RegExp(`${name}\\s*:`).test(darkBlock),
      `CHART_INK_VARS.${key} 指向 ${name}，而 tokens.css :root 里没有这个变量。`,
    );

    /* 3. 兜底色必须是合法的十六进制 —— canvas 拿到非法值不会报错，只是不画。 */
    assert.match(
      CHART_INK[key],
      /^#[0-9a-f]{6}$/i,
      `CHART_INK.${key} = ${CHART_INK[key]} 不是 6 位十六进制颜色。`,
    );
  }

  for (const key of keys) {
    const name = CHART_INK_VARS[key];
    assert.ok(
      new RegExp(`${name}\\s*:`).test(lightBlock),
      `tokens.css light 主题没有覆盖 ${name}（CHART_INK.${key} 用它取色）。`,
    );
  }
});

/* -------------------------------------------------------------------------- */
/*  两处判据必须给出同一个答案                                                  */
/* -------------------------------------------------------------------------- */

test('★ 交易页与总览页对"这条曲线算不算平"必须给出同一个答案', () => {
  /*
   * 覆盖的是**阈值附近**：绝对下限 0.005、相对下限 `|峰值| × 0.0002`、
   * 以及"至少 3 个点"这三条边界的两侧。
   */
  const cases: Array<[string, number[]]> = [
    ['完全平', [10, 10, 10]],
    ['浮点噪声级', [10, 10.000001, 10]],
    ['刚好在绝对阈值下方', [10, 10.004, 10]],
    ['刚好在绝对阈值上方', [10, 10.006, 10]],
    ['恰好等于绝对阈值', [10, 10.005, 10]],
    ['大账户上的微小抖动（相对阈值生效）', [1000, 1000.1, 1000.2]],
    /*
     * ⚠️ **这几条是必须的，而第一版漏了它们。**
     *
     * `|峰值| × 0.0002` 在 1000 的账户上是 **0.2**。上面那条用例的 spread 恰好
     * 也是 0.2 —— 对 0.0002 与 0.0003 **都不成立**，所以两处"仍然一致"：
     * 我把一处阈值改掉去验证这条用例时，**它没有抓住**。
     *
     * 真正能区分两个系数的是 `0.2 < spread <= 0.3` 这一段。**没有落在分歧区间里的
     * 用例，等于没有在测"两处一致"。**
     */
    ['相对阈值附近（分歧区间下沿）', [1000, 1000.21, 1000]],
    ['相对阈值附近（分歧区间中部）', [1000, 1000.25, 1000]],
    ['相对阈值附近（分歧区间上沿）', [1000, 1000.29, 1000]],
    ['大账户上的真实波动', [1000, 1001, 1002]],
    ['全是 0', [0, 0, 0]],
    ['跨零', [-5, 5, 0]],
    ['只有 2 个点', [10, 20]],
    ['只有 1 个点', [10]],
    ['空序列', []],
    ['含非有限值', [10, Number.NaN, 10, Number.POSITIVE_INFINITY, 10]],
  ];

  for (const [label, values] of cases) {
    const tradePage = hasEquityVariation(values);
    const overviewPage = equityShape(values.map((equity, index) => ({ t: index, equity }))).hasShape;
    assert.equal(
      tradePage,
      overviewPage,
      `「${label}」这条序列在两个页面上得到了不同结论：` +
        `交易页 ${tradePage}、总览页 ${overviewPage}（values=${JSON.stringify(values)}）。` +
        '—— 两处的阈值必须逐位一致，改一处就要改另一处。',
    );
  }
});

/* -------------------------------------------------------------------------- */
/*  判据自身的边界                                                              */
/* -------------------------------------------------------------------------- */

test('点数不足时不画曲线 —— 两个点连不成形状，只能连成线段', () => {
  assert.equal(hasEquityVariation([]), false);
  assert.equal(hasEquityVariation([10]), false);
  assert.equal(hasEquityVariation([10, 20]), false);
  assert.equal(hasEquityVariation([10, 20, 30]), true, '三个点且有差距就该画');
});

test('非有限值被剔除，而不是让整条序列失去形状', () => {
  /*
   * `NaN` 参与 `Math.min` / `Math.max` 会**污染整个结果**（`Math.min(1, NaN)` 是 NaN），
   * 于是"含一个坏点"会变成"整条曲线是平的"。剔除之后剩下的点仍然说话。
   *
   * ⚠️ **"至少 3 个点"这条规则在剔除之后才应用**（实现里的顺序是
   * `filter` → `length < minPoints` → 算极差）。所以剔掉坏点后只剩两个的话，
   * 结论是"点太少"，不是"平" —— 两者在界面上是同一件事（都不画），
   * 但把期望值写对才能让这条用例真的在测剔除行为。
   */
  assert.equal(hasEquityVariation([10, Number.NaN, 30]), false, '剔掉 NaN 只剩 2 个点 → 点数不足');
  assert.equal(hasEquityVariation([10, Number.NaN, 30, 25]), true, '剔掉 NaN 还有 3 个点且有差距');
  assert.equal(hasEquityVariation([Number.NaN, Number.NaN, Number.NaN]), false, '全是坏点 = 没有形状');
  assert.equal(hasEquityVariation([10, 10, Number.NaN, 10]), false, '剔掉坏点后有 3 个点，但完全平');
});

test('绝对下限兜住"小账户上任何噪声都算大波动"', () => {
  /*
   * 一个 0.00 附近的账户，几厘的浮点噪声在相对意义上就是"巨大波动" ——
   * 没有绝对下限的话，它会撑起一整张只有噪声的图。
   */
  assert.equal(hasEquityVariation([0.001, 0.004, 0.002]), false, '差距 0.003 < 0.005');
  assert.equal(hasEquityVariation([0.001, 0.02, 0.002]), true, '差距 0.019 > 0.005');
});

/* -------------------------------------------------------------------------- */
/*  时间窗口                                                                    */
/* -------------------------------------------------------------------------- */

test('区间跨度：已知区间给具体值，未知的（含 ALL）是不设限', () => {
  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;
  assert.equal(rangeSpanMs('1D'), DAY);
  assert.equal(rangeSpanMs('7D'), 7 * DAY);
  assert.equal(rangeSpanMs('1M'), 30 * DAY);
  assert.equal(rangeSpanMs('3M'), 90 * DAY);
  /*
   * `ALL` 与**任何未知值**都必须落到"不设限" —— 后者是刻意的：
   * 一个拼错的区间 id 应当显示**全部**数据，而不是静默显示一个空窗口。
   */
  assert.equal(rangeSpanMs('ALL'), Number.POSITIVE_INFINITY);
  assert.equal(rangeSpanMs('nonsense'), Number.POSITIVE_INFINITY);
});

test('采样桶是 1 分钟 —— 它决定 1D 窗口里能有多少个点', () => {
  /*
   * `MAX_EQUITY_POINTS` 的取值理由就写在这个关系上（1D = 1440 点）。
   * 改动桶宽会让那条推理失效，所以把它钉住。
   */
  assert.equal(EQUITY_BUCKET_MS, 60_000);
  assert.equal(rangeSpanMs('1D') / EQUITY_BUCKET_MS, 1440);
});

/* -------------------------------------------------------------------------- */
/*  数据不足补齐：range='ALL' 且快照 < 2 时绝不产生 -Infinity / NaN            */
/* -------------------------------------------------------------------------- */

test('★★★ padEquityPoints：range=ALL 且 0 个快照时不产生 -Infinity 或 NaN', () => {
  const now = Date.parse('2026-11-23T12:00:00.000Z');
  const padded = padEquityPoints([], 'ALL', 100, now);

  assert.equal(padded.length, 2, '空序列应补成 2 个水平参考点');
  for (const pt of padded) {
    assert.ok(Number.isFinite(pt.t), `时间戳必须有限，不能是 -Infinity / NaN（实际 ${pt.t}）`);
    assert.ok(Number.isFinite(pt.equity), `权益必须有限（实际 ${pt.equity}）`);
    assert.equal(pt.equity, 100);
  }
  assert.ok(padded[0]!.t < padded[1]!.t, '两个参考点必须严格升序');
  assert.equal(padded[1]!.t - padded[0]!.t, 24 * 60 * 60_000, 'ALL 兜底跨度为 24h');

  const ticks = axisTicks(padded, 'ALL');
  for (const t of ticks) {
    assert.ok(Number.isFinite(t), `axisTicks 不得产出非有限刻度（实际 ${t}）`);
  }
});

test('★★★ padEquityPoints：range=ALL 且仅有 1 个快照时仅在左侧补点且无非有限值', () => {
  const only = {
    t: Date.parse('2026-11-23T10:00:00.000Z'),
    equity: 256.42,
    unrealizedPnl: 1.5,
    openPositions: 1,
  };
  const padded = padEquityPoints([only], 'ALL', 200);

  assert.equal(padded.length, 2);
  assert.ok(Number.isFinite(padded[0]!.t) && Number.isFinite(padded[1]!.t), '所有时间戳必须有限');
  assert.ok(padded[0]!.t < padded[1]!.t, '补齐点必须在原快照左侧（严格升序）');
  assert.deepEqual(padded[1], only, '原快照保持在末端不变');
  assert.equal(padded[0]!.equity, only.equity, '单点水平线高度等于该快照权益');
});

test('★★ padEquityPoints：固定区间与 >=2 点边界行为正确，且 DashboardCharts 已接入', () => {
  const now = Date.parse('2026-11-23T12:00:00.000Z');
  const padded1d = padEquityPoints([], '1D', 50, now);
  assert.equal(padded1d.length, 2);
  assert.equal(padded1d[1]!.t - padded1d[0]!.t, 24 * 60 * 60_000);

  const pair = [
    { t: now - 60_000, equity: 10 },
    { t: now, equity: 12 },
  ];
  assert.deepEqual(padEquityPoints(pair, 'ALL', 10, now), pair, '已有 >=2 点时原样返回');

  const dashboardSrc = readFileSync(new URL('./DashboardCharts.tsx', import.meta.url), 'utf8');
  assert.ok(
    /padEquityPoints\(/.test(dashboardSrc),
    '★ DashboardCharts 必须走 padEquityPoints 兜底，避免 ALL + <2 点时算出 now - Infinity',
  );
});

/* -------------------------------------------------------------------------- */
/*  mergeEquityCurves 桶游标推进边界（P1 #8）                                 */
/* -------------------------------------------------------------------------- */

test('★★★ mergeEquityCurves：末桶非整点快照能被当前桶读取，不再整体滞后一桶或丢最新点', () => {
  const base = Date.parse('2026-12-01T00:00:00.000Z');
  const step = EQUITY_BUCKET_MS;
  const makeSnap = (
    offsetMs: number,
    equity: number,
    unrealizedPnl: number,
    openPositions: number,
  ) => ({
    traderId: 1,
    timestamp: new Date(base + offsetMs).toISOString(),
    equity,
    unrealizedPnl,
    openPositions,
    availableBalance: equity,
    marginUsed: 0,
    accountEquity: equity,
    accountUnrealizedPnl: unrealizedPnl,
  });

  const pts = mergeEquityCurves([
    {
      baseline: { 1: 100 },
      series: {
        1: [makeSnap(15_000, 105, 1, 1), makeSnap(step + 20_000, 112, 2, 2)],
      },
    },
  ]);

  assert.equal(pts.length, 2);
  assert.equal(pts[0]!.t, base);
  assert.equal(pts[0]!.equity, 105, '第 1 桶内的非整点快照必须在第 1 桶生效');
  assert.equal(pts[1]!.t, base + step);
  assert.equal(pts[1]!.equity, 112, '末桶内的非整点最新快照必须被末桶读取');
  assert.equal(pts[1]!.unrealizedPnl, 2);
  assert.equal(pts[1]!.openPositions, 2);
});

test('★★ mergeEquityCurves：同一桶内存在多条快照时取该桶内最后一条最新值', () => {
  const base = Date.parse('2026-12-01T00:00:00.000Z');
  const makeSnap = (
    offsetMs: number,
    equity: number,
    unrealizedPnl: number,
    openPositions: number,
  ) => ({
    traderId: 1,
    timestamp: new Date(base + offsetMs).toISOString(),
    equity,
    unrealizedPnl,
    openPositions,
    availableBalance: equity,
    marginUsed: 0,
    accountEquity: equity,
    accountUnrealizedPnl: unrealizedPnl,
  });

  const pts = mergeEquityCurves([
    {
      baseline: { 1: 100 },
      series: {
        1: [makeSnap(5_000, 101, 0, 0), makeSnap(45_000, 109, 3, 1)],
      },
    },
  ]);

  assert.equal(pts.length, 1);
  assert.equal(pts[0]!.t, base);
  assert.equal(pts[0]!.equity, 109, '单桶/末桶有多条快照时应读到本桶内最后一条快照');
});

test('★★★ downsampleEquityPoints：超限保极值降采样且严格保留首尾与全局峰谷', () => {
  const short = [
    { t: 1, equity: 50 },
    { t: 2, equity: 52 },
    { t: 3, equity: 51 },
  ];
  assert.deepEqual(downsampleEquityPoints(short, 600), short, '未超限时原样保留');

  const raw = Array.from({ length: 2400 }, (_, i) => ({
    t: 1_700_000_000_000 + i * 60_000,
    equity: i === 777 ? 64.34 : i === 1523 ? 35.15 : 50 + Math.sin(i / 25) * 4,
  }));
  const sampled = downsampleEquityPoints(raw, 600);
  assert.ok(sampled.length <= 600, `降采样后点数应 <= 600（实际 ${sampled.length}）`);
  assert.deepEqual(sampled[0], raw[0], '必须保留首点（真实起点）');
  assert.deepEqual(sampled[sampled.length - 1], raw[raw.length - 1], '必须保留末点（实时权益）');
  assert.equal(Math.max(...sampled.map((p) => p.equity)), 64.34, '必须保留全局峰值');
  assert.equal(Math.min(...sampled.map((p) => p.equity)), 35.15, '必须保留全局最低点');
  for (let i = 1; i < sampled.length; i += 1) {
    assert.ok(sampled[i]!.t > sampled[i - 1]!.t, '输出时间轴必须严格升序');
  }
});
