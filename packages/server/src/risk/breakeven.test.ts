/**
 * 保本止损的方向与棘轮。
 *
 * ## 为什么这些用例存在
 *
 * 这段逻辑写错的两种方式，**都会让一笔赚到钱的单变成亏损单**：
 *
 * - **方向搞反**（做空时抬高止损）→ 盈利时把止损设到亏损侧，等于主动拉近风险
 * - **单向棘轮失效**（允许回退）→ 价格回落时止损退回原地，**保本看起来在工作、
 *   其实没生效** —— 而那种失效最难发现
 *
 * 所以每条的分量两侧都要钉。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { unboundedAiManagedConfig } from '@aq/shared';

import {
  resolveManagedBreakevenParams,
  shouldMoveStopToBreakeven,
  type BreakevenInput,
} from './breakeven.js';

const base = (over: Partial<BreakevenInput> = {}): BreakevenInput => ({
  side: 'long',
  entryPrice: 100,
  currentStop: 98,
  markPrice: 108,
  unrealizedPnlPercent: 8,
  triggerPercent: 8,
  /*
   * `0` = 只保本、不追踪 —— **这是这个文件的既有语义**。
   *
   * 下面那些用例钉的是"方向"与"棘轮"两件事，它们在纯保本模式下就该成立，
   * 所以默认关掉追踪，免得新参数悄悄改变它们的含义。
   * 追踪本身另有一组用例（见 `trace` 那一段）。
   */
  trailPercent: 0,
  ...over,
});

/* -------------------------------------------------------------------------- */
/*  方向 —— 两个方向都要对                                                     */
/* -------------------------------------------------------------------------- */

test('做多：浮盈够时把止损从下方抬到开仓价', () => {
  const v = shouldMoveStopToBreakeven(base());
  assert.equal(v.move, true);
  assert.equal(v.newStop, 100, '做多的保本止损应当在开仓价，而不是更高或更低');
  assert.match(v.reason, /保本阈值/, '理由要说清为什么动');
});

test('做空：浮盈够时把止损从上方压到开仓价', () => {
  /*
   * 这是最容易写反的一条。做空的止损在**上方**，
   * 所以"移到开仓价"是往下压，不是往上抬。
   */
  const v = shouldMoveStopToBreakeven(base({ side: 'short', currentStop: 102, markPrice: 96 }));
  assert.equal(v.move, true);
  assert.equal(v.newStop, 100, '做空的保本止损同样在开仓价');
});

test('★ 标记价非正或候选止损落到现价错误侧时拒绝移动（防止触发 -2021 立即强平）', () => {
  assert.equal(shouldMoveStopToBreakeven(base({ markPrice: 0 })).move, false);
  assert.equal(shouldMoveStopToBreakeven(base({ markPrice: -10 })).move, false);
  /* 多头开仓 100 但标记价微回撤至 99.9：移到保本 100 会立刻触发止损，必须拒绝。 */
  assert.equal(shouldMoveStopToBreakeven(base({ side: 'long', markPrice: 99.9 })).move, false);
  /* 空头开仓 100 但标记价微反弹至 100.1：移到保本 100 会立刻触发止损，必须拒绝。 */
  assert.equal(
    shouldMoveStopToBreakeven(base({ side: 'short', currentStop: 102, markPrice: 100.1 })).move,
    false,
  );
});

/* -------------------------------------------------------------------------- */
/*  棘轮 —— 只往有利方向移                                                     */
/* -------------------------------------------------------------------------- */

test('做多：止损已经在开仓价或更好时不动（绝不回退）', () => {
  /*
   * 允许回退是最坏的一种"自作聪明"：操作员手动设了更紧的止损（比如 102），
   * 保本逻辑如果把它"退回"到 100，等于**主动放宽了风险**。
   */
  for (const currentStop of [100, 101, 105]) {
    const v = shouldMoveStopToBreakeven(base({ currentStop }));
    assert.equal(v.move, false, `做多且止损 ${currentStop} 已在保本或更好 —— 不该动`);
    assert.match(v.reason, /只往有利方向移/, '理由要说明这是棘轮，不是漏掉了');
  }
});

test('做空：止损已经在开仓价或更好时不动', () => {
  for (const currentStop of [100, 99, 95]) {
    const v = shouldMoveStopToBreakeven(base({ side: 'short', currentStop }));
    assert.equal(v.move, false, `做空且止损 ${currentStop} 已在保本或更好 —— 不该动`);
  }
});

/* -------------------------------------------------------------------------- */
/*  阈值两侧                                                                   */
/* -------------------------------------------------------------------------- */

test('浮盈刚好到阈值时动 —— 边界取"大于等于"', () => {
  const v = shouldMoveStopToBreakeven(base({ unrealizedPnlPercent: 8 }));
  assert.equal(v.move, true, '等于阈值应当触发，否则门槛的实际含义与配置不符');
});

test('浮盈差一点时不动', () => {
  const v = shouldMoveStopToBreakeven(base({ unrealizedPnlPercent: 7.99 }));
  assert.equal(v.move, false);
  assert.match(v.reason, /7\.99/, '理由里要有实际值 —— 排查时靠它');
});

test('阈值为 0 表示关闭这条规则（与其它风控字段同一约定）', () => {
  for (const triggerPercent of [0, -1]) {
    const v = shouldMoveStopToBreakeven(base({ triggerPercent, unrealizedPnlPercent: 50 }));
    assert.equal(v.move, false, `阈值 ${triggerPercent} 应当表示关闭`);
    assert.match(v.reason, /未启用/);
  }
});

/* -------------------------------------------------------------------------- */
/*  数据不完整 / 缺止损                                                        */
/* -------------------------------------------------------------------------- */

test('没有止损时不代劳 —— 那是 §2.6 的路径，不该被静默掩盖', () => {
  /*
   * 一个没有止损的杠杆仓位是**最糟的状态**，它需要一个显式的错误处理路径
   * （挂保护单，或立刻平仓）。
   *
   * 保本逻辑如果顺手替它补一个，会把"这个仓位缺止损"这个信号**掩盖掉** ——
   * 而那个信号本身才是要处理的东西。
   */
  const v = shouldMoveStopToBreakeven(base({ currentStop: null }));
  assert.equal(v.move, false);
  assert.match(v.reason, /保护单路径/, '理由要指向正确的处理路径，而不是含糊带过');
});

test('价格非法时不动，且不抛异常', () => {
  for (const bad of [
    { entryPrice: 0 },
    { entryPrice: Number.NaN },
    { markPrice: Number.NaN },
    { entryPrice: -5 },
  ]) {
    const v = shouldMoveStopToBreakeven(base(bad));
    assert.equal(v.move, false, `${JSON.stringify(bad)} 应当被拒绝`);
    assert.ok(v.reason.length > 0);
  }
});

/* -------------------------------------------------------------------------- */
/*  一律给出理由                                                               */
/* -------------------------------------------------------------------------- */

test('无论动不动都给出理由 —— 「为什么没动」同样是信息', () => {
  /*
   * 一个静默什么都不做的保护机制，操作员会以为它坏了 ——
   * 或者更糟，以为它在工作。
   */
  const cases: BreakevenInput[] = [
    base(),
    base({ unrealizedPnlPercent: 1 }),
    base({ currentStop: 101 }),
    base({ currentStop: null }),
    base({ triggerPercent: 0 }),
  ];
  for (const c of cases) {
    const v = shouldMoveStopToBreakeven(c);
    assert.ok(v.reason.length > 10, `这一组缺少可读的理由：${JSON.stringify(c)}`);
  }
});

/* -------------------------------------------------------------------------- */
/*  追踪止损（trailPercent）                                                    */
/* -------------------------------------------------------------------------- */

/*
 * ## 为什么这一组用例存在
 *
 * 只保本的止损停在**开仓价**，锁不住任何利润。实测那 12 笔"保本离场"：
 *
 *     峰值浮盈合计 52.3%  →  最终落袋 38.2%     回吐 14.1 个百分点（27%）
 *     #113 NEARUSDT  峰值 5.81% → 最终 2.40%
 *     #132 XRPUSDT   峰值 6.44% → 最终 3.63%
 *
 * 而同期唯一一笔真正止盈的单赚了 +0.7204，**比 21 笔止损加起来还多 3.4 倍**。
 * 用户的原话是「**这不是白玩吗**」。
 *
 * 追踪止损要把"峰值到成本价之间那段敞口"关掉。下面钉三件事：
 *   ① 做多时**只上移**、做空时**只下移**（方向）
 *   ② 至少保本（不能为了追踪把止损放到亏损侧）
 *   ③ 价格回落时**不回退**（棘轮 —— 这靠"与现有止损取更有利者"实现）
 */

test('追踪（做多）：止损跟到"价格回撤 trail%"的位置，且至少保本', () => {
  const v = shouldMoveStopToBreakeven(
    base({ entryPrice: 100, currentStop: 99, markPrice: 110, unrealizedPnlPercent: 20, triggerPercent: 8, trailPercent: 2 }),
  );
  assert.equal(v.move, true);
  /* 110 × (1 − 2%) = 107.8 —— 高于开仓价 100，所以取它。 */
  assert.equal(v.newStop, 107.8, '止损应当跟到 107.8，而不是停在开仓价 100');
  assert.match(v.reason, /107\.8/, '理由里要写出实际移到哪');
});

test('追踪（做多）：价格还没走远时，追踪值低于开仓价 → 仍取开仓价（至少保本）', () => {
  /*
   * 100.5 × (1 − 2%) = 98.49 < 开仓价 100。
   *
   * 这时**必须**取开仓价 —— 否则"追踪"会把止损放到亏损侧，
   * 那比不追踪危险得多（等于主动拉近爆仓距离）。
   */
  const v = shouldMoveStopToBreakeven(
    base({ entryPrice: 100, currentStop: 97, markPrice: 100.5, unrealizedPnlPercent: 8, triggerPercent: 8, trailPercent: 2 }),
  );
  assert.equal(v.move, true);
  assert.equal(v.newStop, 100, '追踪值低于开仓价时必须回落到开仓价 —— 至少保本');
});

test('追踪（做空）：方向必须相反 —— 止损往下跟，且不高于开仓价', () => {
  const v = shouldMoveStopToBreakeven(
    base({
      side: 'short',
      entryPrice: 100,
      currentStop: 101,
      markPrice: 90,
      unrealizedPnlPercent: 20,
      triggerPercent: 8,
      trailPercent: 2,
    }),
  );
  assert.equal(v.move, true);
  /* 90 × (1 + 2%) = 91.8 —— 低于开仓价 100，取它。 */
  assert.equal(v.newStop, 91.8, '做空的追踪止损应当在价格上方 2%，即 91.8');
});

test('追踪：价格回落时不回退（棘轮）—— 候选值变小了，但现有止损更有利，所以不动', () => {
  /*
   * 这是追踪止损最容易写错的地方：如果每轮都无条件用 `价格 ∓ trail%` 覆盖，
   * 那么价格一回落，止损就跟着退回去 —— **看起来在追踪，其实什么都没锁住**。
   */
  const v = shouldMoveStopToBreakeven(
    base({
      entryPrice: 100,
      currentStop: 107.8, // 上一轮已经跟到的位置
      markPrice: 105, // 价格回落了
      unrealizedPnlPercent: 12,
      triggerPercent: 8,
      trailPercent: 2,
    }),
  );
  assert.equal(v.move, false, '★ 候选值 102.9 不比现有止损 107.8 有利 —— 绝不能回退');
  assert.match(v.reason, /只往有利方向移/, '理由要说清为什么没动');
});

test('追踪距离非法（≥100 或负数）：回退到纯保本，绝不照单全收', () => {
  /*
   * `trailPercent = 150` 会让候选止损落到价格另一侧（做多时是负数）——
   * 那是比"不追踪"危险得多的错。所以非法值回退成 0（纯保本），而不是照用。
   */
  for (const bad of [150, -3, Number.NaN]) {
    const v = shouldMoveStopToBreakeven(
      base({ entryPrice: 100, currentStop: 98, markPrice: 110, unrealizedPnlPercent: 20, triggerPercent: 8, trailPercent: bad }),
    );
    assert.equal(v.move, true, `trailPercent=${String(bad)} 应当仍能保本`);
    assert.equal(v.newStop, 100, `trailPercent=${String(bad)} 必须回退到开仓价 100，而不是照用非法距离`);
  }
});

test('trailPercent = 0：退回旧的纯保本行为（向后兼容）', () => {
  const v = shouldMoveStopToBreakeven(
    base({ entryPrice: 100, currentStop: 98, markPrice: 110, unrealizedPnlPercent: 20, triggerPercent: 8, trailPercent: 0 }),
  );
  assert.equal(v.move, true);
  assert.equal(v.newStop, 100, '0 表示不追踪 —— 止损停在开仓价');
});

test('追踪防抖：已在盈利侧时微幅改善（<0.15%）不撤换保护单，达步长才移', () => {
  /* 空头已在盈利侧 58.746，新候选 58.742 仅改善 0.007% → 跳过，避免每 30s 撤换 */
  const jitter = shouldMoveStopToBreakeven(
    base({
      side: 'short',
      entryPrice: 58.9,
      currentStop: 58.746,
      markPrice: 57.874, // 57.874 * 1.015 = 58.74211 (改善 0.0066%)
      unrealizedPnlPercent: 17.5,
      triggerPercent: 5,
      trailPercent: 1.5,
    }),
  );
  assert.equal(jitter.move, false);
  assert.match(jitter.reason, /防抖步长/);

  /* 价格继续走远使候选改善 >= 0.15% → 正常推进 */
  const realStep = shouldMoveStopToBreakeven(
    base({
      side: 'short',
      entryPrice: 58.9,
      currentStop: 58.746,
      markPrice: 57.7, // 57.7 * 1.015 = 58.5655 (改善 0.31% >= 0.15%)
      unrealizedPnlPercent: 20.4,
      triggerPercent: 5,
      trailPercent: 1.5,
    }),
  );
  assert.equal(realStep.move, true);
  assert.ok(realStep.newStop! < 58.6);
});

/* -------------------------------------------------------------------------- */
/*  智能托管 2.0 三档风格驱动保本与宽追踪                                       */
/* -------------------------------------------------------------------------- */

test('★ 智能托管三档参数映射：三档统一右尾凸性宽呼吸基线 (1.5R/2.5R/2.5×ATR/3.5%)', () => {
  const expected = { be: 1.5, tr: 2.5, atr: 2.5, floor: 3.5 };
  for (const id of ['conservative', 'balanced', 'aggressive'] as const) {
    const p = resolveManagedBreakevenParams(unboundedAiManagedConfig(id));
    assert.deepEqual(
      {
        be: p.breakevenTriggerR,
        tr: p.trailTriggerR,
        atr: p.trailAtrMultiplier,
        floor: p.trailFloorPct,
      },
      expected,
      `${id} 档应统一采用右尾凸性宽呼吸保护基线`,
    );
  }
});

test('★ 统一宽呼吸保本/追踪门槛：1.2R 全档位均不早移保本、1.6R 移含费率缓冲保本但不追踪、2.6R 启 2.5×ATR/3.5% 宽追踪', () => {
  const aggCfg = unboundedAiManagedConfig('aggressive');
  // entry=100, SL=96 → 1R = 4

  // 1) +1.2R (mark=104.8, +4.8%)：低于统一 1.5R 门槛，进取档与稳健档均不得过早移保本窒息趋势赢家
  const agg12 = shouldMoveStopToBreakeven(
    base({
      entryPrice: 100,
      currentStop: 96,
      initialStopLoss: 96,
      markPrice: 104.8,
      unrealizedPnlPercent: 48,
      triggerPercent: 5,
      trailPercent: 3.5,
      atr15mPct: 2.0,
      managedConfig: aggCfg,
    }),
  );
  assert.equal(agg12.move, false, '进取档在 1.2R (<1.5R) 不应过早移保本');

  const cons12 = shouldMoveStopToBreakeven(
    base({
      entryPrice: 100,
      currentStop: 96,
      initialStopLoss: 96,
      markPrice: 104.8,
      unrealizedPnlPercent: 48,
      triggerPercent: 5,
      trailPercent: 3.5,
      atr15mPct: 2.0,
      managedConfig: unboundedAiManagedConfig('conservative'),
    }),
  );
  assert.equal(cons12.move, false, '稳健档统一右尾宽呼吸基线后，在 1.2R (<1.5R) 亦不得过早移保本');

  // 2) +2.0R (mark=108)：进取档 ≥1.5R 但 <2.5R → 移至含 +0.12% 费率缓冲保本位 (100.12)，暂不追踪
  const agg20 = shouldMoveStopToBreakeven(
    base({
      entryPrice: 100,
      currentStop: 96,
      initialStopLoss: 96,
      markPrice: 108,
      unrealizedPnlPercent: 80,
      triggerPercent: 5,
      trailPercent: 3.5,
      atr15mPct: 2.0,
      managedConfig: aggCfg,
    }),
  );
  assert.equal(agg20.move, true);
  assert.ok(Math.abs(agg20.newStop! - 100.12) < 1e-6, `预期保本位 100.12，实得 ${agg20.newStop}`);

  // 3) +2.8R (mark=111.2, ATR15m=2.0% → 2.5×ATR=5.0% > 3.5%) → 启动 5% 宽追踪 (111.2 * 0.95 = 105.64)
  const agg28 = shouldMoveStopToBreakeven(
    base({
      entryPrice: 100,
      currentStop: 100.12,
      initialStopLoss: 96,
      markPrice: 111.2,
      unrealizedPnlPercent: 112,
      triggerPercent: 5,
      trailPercent: 3.5,
      atr15mPct: 2.0,
      managedConfig: aggCfg,
    }),
  );
  assert.equal(agg28.move, true);
  assert.ok(
    Math.abs(agg28.newStop! - 111.2 * 0.95) < 1e-6,
    `进取档 2.8R 应按 2.5×ATR=5% 宽追踪 (105.64)，实得 ${agg28.newStop}`,
  );
});

test('★ Stage 1.5 阶梯锁利棘轮：三档参数映射 + 实盘 TRUMPUSDT +1.8R 空单锁 +0.6R 利润防 V 反归零', () => {
  const cons = resolveManagedBreakevenParams(unboundedAiManagedConfig('conservative'));
  const bal = resolveManagedBreakevenParams(unboundedAiManagedConfig('balanced'));
  const agg = resolveManagedBreakevenParams(unboundedAiManagedConfig('aggressive'));
  assert.deepEqual(
    {
      cons: [cons.profitLockTriggerR, cons.profitLockFloorR],
      bal: [bal.profitLockTriggerR, bal.profitLockFloorR],
      agg: [agg.profitLockTriggerR, agg.profitLockFloorR],
    },
    {
      cons: [1.8, 0.6],
      bal: [1.8, 0.6],
      agg: [1.8, 0.6],
    },
  );

  // 实盘 TRUMPUSDT 空单回放：entry=0.71, initialSL=0.7225 (1R=0.0125), 此前在 +1.5R 已移保本至 0.709148
  // 当价格跌至 0.6875 (+1.80R) 时：必须从保本位 0.709148 压低至 +0.60R 锁利位 0.7025（而非坐视 V 反打回保本 +$0.05）
  const trumpLocked = shouldMoveStopToBreakeven(
    base({
      side: 'short',
      entryPrice: 0.71,
      initialStopLoss: 0.7225,
      currentStop: 0.709148,
      markPrice: 0.6875,
      unrealizedPnlPercent: 31.6,
      triggerPercent: 5,
      trailPercent: agg.trailFloorPct,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: agg.minBreakevenPriceMovePct,
      breakevenFeeBufferPct: agg.breakevenFeeBufferPct,
      profitLockTriggerR: agg.profitLockTriggerR,
      profitLockFloorR: agg.profitLockFloorR,
      trailTriggerR: agg.trailTriggerR,
      trailAtrMultiplier: agg.trailAtrMultiplier,
      atr15mPct: 1.5,
    }),
  );
  assert.equal(trumpLocked.move, true, '空单达 +1.80R 时必须触发 Stage 1.5 阶梯锁利');
  assert.ok(
    Math.abs(trumpLocked.newStop! - 0.7025) < 1e-6,
    `预期锁定 +0.60R 止损位 0.7025，实得 ${trumpLocked.newStop}`,
  );
  assert.match(trumpLocked.reason, /阶梯锁利/);

  // 价格随后 V 反回抽到 0.6975 (+1.0R)：棘轮永不回退，止损锁死在 0.7025
  const pullback = shouldMoveStopToBreakeven(
    base({
      side: 'short',
      entryPrice: 0.71,
      initialStopLoss: 0.7225,
      currentStop: 0.7025,
      markPrice: 0.6975,
      unrealizedPnlPercent: 17.6,
      triggerPercent: 5,
      trailPercent: agg.trailFloorPct,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: agg.minBreakevenPriceMovePct,
      breakevenFeeBufferPct: agg.breakevenFeeBufferPct,
      profitLockTriggerR: agg.profitLockTriggerR,
      profitLockFloorR: agg.profitLockFloorR,
      trailTriggerR: agg.trailTriggerR,
      trailAtrMultiplier: agg.trailAtrMultiplier,
      atr15mPct: 1.5,
    }),
  );
  assert.equal(pullback.move, false, '锁利后回撤绝不可放宽止损');

  // 做多方向 +1.80R 锁利与 +3.0R 顺畅接管宽追踪
  const longLocked = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100,
      initialStopLoss: 98, // 1R = 2
      currentStop: 100.12,
      markPrice: 103.6, // +1.80R, +3.6%
      unrealizedPnlPercent: 36,
      triggerPercent: 5,
      trailPercent: agg.trailFloorPct,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: agg.minBreakevenPriceMovePct,
      breakevenFeeBufferPct: agg.breakevenFeeBufferPct,
      profitLockTriggerR: agg.profitLockTriggerR,
      profitLockFloorR: agg.profitLockFloorR,
      trailTriggerR: agg.trailTriggerR,
      trailAtrMultiplier: agg.trailAtrMultiplier,
      atr15mPct: 1.2,
    }),
  );
  assert.equal(longLocked.move, true);
  assert.ok(Math.abs(longLocked.newStop! - 101.2) < 1e-6, `预期多单锁利位 101.2，实得 ${longLocked.newStop}`);

  // 突破至 +3.5R (mark=107, 宽追踪 3.5% → 103.255 > 101.2)：自然交棒自适应宽追踪
  const longTrail = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100,
      initialStopLoss: 98,
      currentStop: 101.2,
      markPrice: 107,
      unrealizedPnlPercent: 70,
      triggerPercent: 5,
      trailPercent: agg.trailFloorPct,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: agg.minBreakevenPriceMovePct,
      breakevenFeeBufferPct: agg.breakevenFeeBufferPct,
      profitLockTriggerR: agg.profitLockTriggerR,
      profitLockFloorR: agg.profitLockFloorR,
      trailTriggerR: agg.trailTriggerR,
      trailAtrMultiplier: agg.trailAtrMultiplier,
      atr15mPct: 1.2,
    }),
  );
  assert.equal(longTrail.move, true);
  assert.ok(Math.abs(longTrail.newStop! - 107 * 0.965) < 1e-6);
});

test('★★★ P2-1：minBreakevenPriceMovePct(1.5%) 仅门控 Stage 1 纯保本，绝不阻塞窄止损主流币的 Stage 1.5 锁利与 Stage 2 宽追踪', () => {
  const agg = resolveManagedBreakevenParams(unboundedAiManagedConfig('aggressive'));
  // BTC 多单：entry=100,000，窄止损 0.7% (initialStopLoss=99,300 → 1R = 700)
  // 1) +1.60R (mark=101,120, 走幅 +1.12% < 1.5%)：仅达 Stage 1 保本 R 门槛但未达 1.5% 价格走幅且未达 Stage 1.5 (1.8R) → 仍门控不动
  const stage1Gated = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100_000,
      initialStopLoss: 99_300,
      currentStop: 99_300,
      markPrice: 101_120, // +1.60R, +1.12% < 1.5%
      unrealizedPnlPercent: 22.4,
      triggerPercent: 5,
      trailPercent: agg.trailFloorPct,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: agg.minBreakevenPriceMovePct, // 1.5%
      breakevenFeeBufferPct: agg.breakevenFeeBufferPct,
      profitLockTriggerR: agg.profitLockTriggerR, // 1.8R
      profitLockFloorR: agg.profitLockFloorR, // 0.6R
      trailTriggerR: agg.trailTriggerR, // 2.5R
      trailAtrMultiplier: agg.trailAtrMultiplier,
      atr15mPct: 0.8,
    }),
  );
  assert.equal(stage1Gated.move, false, 'Stage 1 纯保本仍应受 minBreakevenPriceMovePct=1.5% 门控');

  // 2) +1.85R (mark=101,295, 走幅 +1.295% < 1.5%)：已达 Stage 1.5 (1.8R)，绝不可被 1.5% 闸门阻塞 → 正常触发阶梯锁利至 +0.60R (100,420)
  const stage15Triggered = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100_000,
      initialStopLoss: 99_300,
      currentStop: 99_300,
      markPrice: 101_295, // +1.85R, +1.295% < 1.5%
      unrealizedPnlPercent: 25.9,
      triggerPercent: 5,
      trailPercent: agg.trailFloorPct,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: agg.minBreakevenPriceMovePct,
      breakevenFeeBufferPct: agg.breakevenFeeBufferPct,
      profitLockTriggerR: agg.profitLockTriggerR,
      profitLockFloorR: agg.profitLockFloorR,
      trailTriggerR: agg.trailTriggerR,
      trailAtrMultiplier: agg.trailAtrMultiplier,
      atr15mPct: 0.8,
    }),
  );
  assert.equal(stage15Triggered.move, true, '窄止损主流币 +1.85R (+1.30% < 1.5%) 必须正常触发 Stage 1.5 锁利');
  assert.ok(
    Math.abs(stage15Triggered.newStop! - 100_420) < 1e-6,
    `预期锁利位 +0.60R = 100,420，实得 ${stage15Triggered.newStop}`,
  );
  assert.match(stage15Triggered.reason, /阶梯锁利/);

  // 3) 空头镜像：ETH 0.7% 窄止损空单跌至 +1.85R (-1.295%) → 正常下压止损至 +0.60R 锁利位
  const shortStage15 = shouldMoveStopToBreakeven(
    base({
      side: 'short',
      entryPrice: 3_000,
      initialStopLoss: 3_021, // 0.7% SL, 1R = 21
      currentStop: 3_021,
      markPrice: 2_961.15, // +1.85R, +1.295% < 1.5%
      unrealizedPnlPercent: 25.9,
      triggerPercent: 5,
      trailPercent: agg.trailFloorPct,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: agg.minBreakevenPriceMovePct,
      breakevenFeeBufferPct: agg.breakevenFeeBufferPct,
      profitLockTriggerR: agg.profitLockTriggerR,
      profitLockFloorR: agg.profitLockFloorR,
      trailTriggerR: agg.trailTriggerR,
      trailAtrMultiplier: agg.trailAtrMultiplier,
      atr15mPct: 0.8,
    }),
  );
  assert.equal(shortStage15.move, true, '空头窄止损达 +1.85R 时同样不得被 1.5% 阻塞');
  assert.ok(
    Math.abs(shortStage15.newStop! - (3_000 - 21 * 0.6)) < 1e-6,
    `预期空头锁利位 2987.4，实得 ${shortStage15.newStop}`,
  );

  // 4) 未配 Stage 1.5 时，窄止损 0.5% 涨至 +2.60R (+1.30% < 1.5%) 达 Stage 2 (2.5R) → 不得被 1.5% 阻塞
  const stage2Unlocked = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100_000,
      initialStopLoss: 99_500, // 0.5% SL, 1R = 500
      currentStop: 99_500,
      markPrice: 101_300, // +2.60R, +1.30% < 1.5%
      unrealizedPnlPercent: 26,
      triggerPercent: 5,
      trailPercent: 0.8,
      breakevenTriggerR: 1.5,
      minBreakevenPriceMovePct: 1.5,
      breakevenFeeBufferPct: 0.12,
      trailTriggerR: 2.5,
      trailAtrMultiplier: 1.0,
      atr15mPct: 0.6,
    }),
  );
  assert.equal(stage2Unlocked.move, true, '达 Stage 2 (≥2.5R) 时即使价格走幅 <1.5% 也必须解锁宽追踪/保护');
  assert.ok(
    Math.abs(stage2Unlocked.newStop! - 101_300 * (1 - 0.008)) < 1e-6,
    `预期 Stage 2 追踪止损位 ${101_300 * 0.992}，实得 ${stage2Unlocked.newStop}`,
  );
});

test('★★★ P0-3：minBreakevenBreathingAtr 按档位分层（进取 1.0×ATR / 稳健·平衡 1.2×ATR）阻止 Stage 1/1.5 把止损塞进 15m 噪声区', () => {
  const agg = resolveManagedBreakevenParams(unboundedAiManagedConfig('aggressive'));
  const bal = resolveManagedBreakevenParams(unboundedAiManagedConfig('balanced'));
  const cons = resolveManagedBreakevenParams(unboundedAiManagedConfig('conservative'));
  assert.equal(agg.minBreakevenBreathingAtr, 1.0);
  assert.equal(bal.minBreakevenBreathingAtr, 1.2);
  assert.equal(cons.minBreakevenBreathingAtr, 1.2);

  // 窄初始止损（1%）：entry=100, initialSL=99, mark=101.6 (+1.6R, +1.6% ≥ 1.5%)
  // 若当前 15m ATR = 2.0%，保本位 100.12 距现价 101.6 仅 1.46% = 0.73×ATR < 1.0×ATR/1.2×ATR → 两档均必须暂缓
  const blocked = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100,
      initialStopLoss: 99,
      currentStop: 99,
      markPrice: 101.6,
      unrealizedPnlPercent: 16,
      triggerPercent: 5,
      trailPercent: bal.trailFloorPct,
      breakevenTriggerR: bal.breakevenTriggerR,
      minBreakevenPriceMovePct: bal.minBreakevenPriceMovePct,
      breakevenFeeBufferPct: bal.breakevenFeeBufferPct,
      minBreakevenBreathingAtr: bal.minBreakevenBreathingAtr,
      profitLockTriggerR: bal.profitLockTriggerR,
      profitLockFloorR: bal.profitLockFloorR,
      trailTriggerR: bal.trailTriggerR,
      trailAtrMultiplier: bal.trailAtrMultiplier,
      atr15mPct: 2.0,
    }),
  );
  assert.equal(blocked.move, false, '平衡档候选保本位距现价 < 1.2×ATR15m 时必须暂缓移损');
  assert.match(blocked.reason, /ATR15m/);

  const aggBlocked = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100,
      initialStopLoss: 99,
      currentStop: 99,
      markPrice: 101.6,
      unrealizedPnlPercent: 16,
      triggerPercent: 5,
      trailPercent: agg.trailFloorPct,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: agg.minBreakevenPriceMovePct,
      breakevenFeeBufferPct: agg.breakevenFeeBufferPct,
      minBreakevenBreathingAtr: agg.minBreakevenBreathingAtr,
      profitLockTriggerR: agg.profitLockTriggerR,
      profitLockFloorR: agg.profitLockFloorR,
      trailTriggerR: agg.trailTriggerR,
      trailAtrMultiplier: agg.trailAtrMultiplier,
      atr15mPct: 2.0,
    }),
  );
  assert.equal(aggBlocked.move, false, '进取档候选保本位距现价 0.73×ATR < 1.0×ATR15m 时仍必须暂缓移损');

  // 价格行至 103.0 (+3.0R)：Stage 1.5 锁利位 100.6 距现价 2.33% = 1.16×ATR
  // · 平衡档（1.2×ATR）：< 1.2×ATR，应优雅降级移至保本位 100.12（距现价 1.40×ATR ≥ 1.2×ATR）
  // · 进取档（1.0×ATR）：≥ 1.0×ATR，应直接晋升至 Stage 1.5 锁利位 100.6
  const fallbackBe = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100,
      initialStopLoss: 99,
      currentStop: 99,
      markPrice: 103.0,
      unrealizedPnlPercent: 30,
      triggerPercent: 5,
      trailPercent: bal.trailFloorPct,
      breakevenTriggerR: bal.breakevenTriggerR,
      minBreakevenPriceMovePct: bal.minBreakevenPriceMovePct,
      breakevenFeeBufferPct: bal.breakevenFeeBufferPct,
      minBreakevenBreathingAtr: bal.minBreakevenBreathingAtr,
      profitLockTriggerR: bal.profitLockTriggerR,
      profitLockFloorR: bal.profitLockFloorR,
      trailTriggerR: bal.trailTriggerR,
      trailAtrMultiplier: bal.trailAtrMultiplier,
      atr15mPct: 2.0,
    }),
  );
  assert.equal(fallbackBe.move, true, '平衡档 Stage 1.5 贴脸时应先降级移至满足 1.2×ATR 呼吸空间的保本位');
  assert.ok(Math.abs(fallbackBe.newStop! - 100.12) < 1e-6);

  const aggDirectLock = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100,
      initialStopLoss: 99,
      currentStop: 99,
      markPrice: 103.0,
      unrealizedPnlPercent: 30,
      triggerPercent: 5,
      trailPercent: agg.trailFloorPct,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: agg.minBreakevenPriceMovePct,
      breakevenFeeBufferPct: agg.breakevenFeeBufferPct,
      minBreakevenBreathingAtr: agg.minBreakevenBreathingAtr,
      profitLockTriggerR: agg.profitLockTriggerR,
      profitLockFloorR: agg.profitLockFloorR,
      trailTriggerR: agg.trailTriggerR,
      trailAtrMultiplier: agg.trailAtrMultiplier,
      atr15mPct: 2.0,
    }),
  );
  assert.equal(aggDirectLock.move, true, '进取档 1.16×ATR ≥ 1.0×ATR15m 应直接晋升 Stage 1.5 锁利');
  assert.ok(Math.abs(aggDirectLock.newStop! - 100.6) < 1e-6);

  // 平衡档价格继续顺行至 103.5 (+3.5R, 锁利位 100.6 距现价 2.80% = 1.40×ATR ≥ 1.2×ATR) → 正常晋升 Stage 1.5 锁利位
  const allowedLock = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100,
      initialStopLoss: 99,
      currentStop: 100.12,
      markPrice: 103.5,
      unrealizedPnlPercent: 35,
      triggerPercent: 5,
      trailPercent: bal.trailFloorPct,
      breakevenTriggerR: bal.breakevenTriggerR,
      minBreakevenPriceMovePct: bal.minBreakevenPriceMovePct,
      breakevenFeeBufferPct: bal.breakevenFeeBufferPct,
      minBreakevenBreathingAtr: bal.minBreakevenBreathingAtr,
      profitLockTriggerR: bal.profitLockTriggerR,
      profitLockFloorR: bal.profitLockFloorR,
      trailTriggerR: bal.trailTriggerR,
      trailAtrMultiplier: bal.trailAtrMultiplier,
      atr15mPct: 2.0,
    }),
  );
  assert.equal(allowedLock.move, true, '平衡档拉开 ≥ 1.2×ATR15m 呼吸空间后必须正常晋升 Stage 1.5 锁利');
  assert.ok(Math.abs(allowedLock.newStop! - 100.6) < 1e-6);
});

test('★★★ P2 #5：极端高波动 adaptiveTrail >= 50% 应封顶至 50%，绝不骤缩回 3.5%', () => {
  const agg = resolveManagedBreakevenParams(unboundedAiManagedConfig('aggressive'));
  // entry=100, initialSL=70 (1R=30), mark=220 (+4.0R > 2.5R), atr15mPct=22% → 2.5×22%=55% >= 50%
  // 旧代码在 adaptiveTrail >= 50 时回落 baseTrail=3.5% → 220 * 0.965 = 212.3（极端窄追踪秒扫）
  // 修复后应封顶到 50% → 220 * 0.5 = 110
  const highVol = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100,
      initialStopLoss: 70,
      currentStop: 100.12,
      markPrice: 220,
      unrealizedPnlPercent: 120,
      triggerPercent: 5,
      trailPercent: agg.trailFloorPct,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: agg.minBreakevenPriceMovePct,
      breakevenFeeBufferPct: agg.breakevenFeeBufferPct,
      trailTriggerR: agg.trailTriggerR,
      trailAtrMultiplier: agg.trailAtrMultiplier,
      atr15mPct: 22,
    }),
  );
  assert.equal(highVol.move, true);
  assert.ok(
    Math.abs(highVol.newStop! - 110) < 1e-6,
    `极端高波动应按封顶 50% 追踪至 110（不得骤缩回 3.5% 的 212.3），实得 ${highVol.newStop}`,
  );
});

test('★★★ P0-4 回归：无 initialStopLoss 且 currentStop 已在盈利侧（保本位）时，绝不可拿盈利侧止损当 1R 提前解锁宽追踪', () => {
  const agg = resolveManagedBreakevenParams(unboundedAiManagedConfig('aggressive'));
  // 多单开仓 100，止损已移至保本位 100.12（盈利侧），缺失 initialStopLoss；
  // 现价仅微涨至 100.5（+0.5%）：修复前把 |100-100.12|=0.12 当 1R → currentR=+4.17R 误解锁 Stage 1.5/2！
  const v = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100,
      initialStopLoss: null,
      currentStop: 100.12,
      markPrice: 100.5,
      unrealizedPnlPercent: 5,
      triggerPercent: 5,
      trailPercent: agg.trailFloorPct,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: agg.minBreakevenPriceMovePct,
      breakevenFeeBufferPct: agg.breakevenFeeBufferPct,
      profitLockTriggerR: agg.profitLockTriggerR,
      profitLockFloorR: agg.profitLockFloorR,
      trailTriggerR: agg.trailTriggerR,
      trailAtrMultiplier: agg.trailAtrMultiplier,
      atr15mPct: 1.0,
    }),
  );
  assert.equal(v.move, false, '盈利侧保本止损绝不可当 1R 基准把 +0.5% 误判为 +4.17R');

  // 非正/NaN currentStop 必须直接拒绝，不可误判空头 0 已优于保本位
  const badShort = shouldMoveStopToBreakeven(
    base({
      side: 'short',
      entryPrice: 100,
      currentStop: 0,
      markPrice: 95,
      unrealizedPnlPercent: 25,
    }),
  );
  assert.equal(badShort.move, false);
  assert.match(badShort.reason, /有效止损/);
});

test('★★★ maxBreakevenPriceMovePct 绝对涨幅保本兜底：宽止损未满 1.5R 但已顺向涨 ≥4.5% 时仍解锁 Stage 1 保本并严守 1.0×ATR 呼吸地板', () => {
  const agg = resolveManagedBreakevenParams(unboundedAiManagedConfig('aggressive'));
  assert.equal(agg.maxBreakevenPriceMovePct, 4.5);

  // 开仓 100，初始止损 93（7% 宽止损），现价 105（+5% 涨幅，仅 0.71R < 1.5R），ATR15m=1.5%
  // 候选保本位 100.12，距现价 4.65% = 3.10×ATR >= 1.0×ATR → 应成功触发保本移损！
  const unlocked = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100,
      initialStopLoss: 93,
      currentStop: 93,
      markPrice: 105,
      unrealizedPnlPercent: 25,
      triggerPercent: 5,
      trailPercent: agg.trailFloorPct,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: agg.minBreakevenPriceMovePct,
      maxBreakevenPriceMovePct: agg.maxBreakevenPriceMovePct,
      breakevenFeeBufferPct: agg.breakevenFeeBufferPct,
      minBreakevenBreathingAtr: agg.minBreakevenBreathingAtr,
      profitLockTriggerR: agg.profitLockTriggerR,
      profitLockFloorR: agg.profitLockFloorR,
      trailTriggerR: agg.trailTriggerR,
      trailAtrMultiplier: agg.trailAtrMultiplier,
      atr15mPct: 1.5,
    }),
  );
  assert.equal(unlocked.move, true, '顺向走出 ≥4.5% 时即便未满 1.5R 也应兜底解锁 Stage 1 保本');
  assert.ok(unlocked.newStop !== null && unlocked.newStop >= 100.119);

  // 若 ATR15m 极大（如 5.0%），候选保本位距现价仅 4.65% / 5.0% = 0.93×ATR < 1.0×ATR → 仍必须被呼吸护栏拦截！
  const blockedByAtr = shouldMoveStopToBreakeven(
    base({
      side: 'long',
      entryPrice: 100,
      initialStopLoss: 93,
      currentStop: 93,
      markPrice: 105,
      unrealizedPnlPercent: 25,
      triggerPercent: 5,
      trailPercent: agg.trailFloorPct,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: agg.minBreakevenPriceMovePct,
      maxBreakevenPriceMovePct: agg.maxBreakevenPriceMovePct,
      breakevenFeeBufferPct: agg.breakevenFeeBufferPct,
      minBreakevenBreathingAtr: agg.minBreakevenBreathingAtr,
      profitLockTriggerR: agg.profitLockTriggerR,
      profitLockFloorR: agg.profitLockFloorR,
      trailTriggerR: agg.trailTriggerR,
      trailAtrMultiplier: agg.trailAtrMultiplier,
      atr15mPct: 5.0,
    }),
  );
  assert.equal(blockedByAtr.move, false, '绝对涨幅兜底仍须服从 1.0×ATR 呼吸空间保护');
});
