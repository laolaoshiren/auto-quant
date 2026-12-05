/**
 * 舰队合计：共享钱包的**本金只能算一次**。
 *
 * ## 为什么这些用例存在（这个模块存在的全部理由）
 *
 * 实盘上量到的数字就在 `fleetTotals.ts` 的文件头里，三个机器人共用同一个交易所账户：
 *
 *     #4 测试机器人1    初始  9.9865   本机器人净盈亏 0.000000  → 归属权益  9.9865
 *     #5 测试2          初始  9.9865   本机器人净盈亏 0.437526  → 归属权益 10.4240
 *     #6 实盘3小时验证  初始 10.2586   本机器人净盈亏 0.000000  → 归属权益 10.2586
 *     ─────────────────────────────────────────────────────────────────────────
 *     Σ 归属权益 = 30.6690      Σ 初始权益 = 30.2316      账户里实际只有 10.4180
 *
 * 控制台于是显示「总归属权益 30.67 USDT / 初始投入 $30.23」—— **约为真实资金的 3 倍**，
 * 而 `30.2316 − 10.4180 = 19.81` **就是被数了三遍的那笔本金**（三个机器人各自都
 * 带着同一份起始资金，而钱包只有一个）。
 *
 * 所以这里钉的**不是"函数返回什么"**，而是两个口径不能混：
 *
 *   · **账户里的钱** —— 每个账户只算一次（共享钱包下数一遍就够）
 *   · **机器人各自的净盈亏** —— 可加（每个机器人只认自己挂过的订单，`AGENTS.md` §2.3）
 *
 * `attributedEquitySum` 保留在结构里**只为说明"它不等于账户里的钱"**，
 * 而下面有一条用例专门钉住这一点 —— 否则它迟早会被某个页面当成余额。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { EquitySnapshot, TraderStats } from '@aq/shared';

import {
  accountEquityContributor,
  attributedEquityOf,
  committedCapitalOf,
  fleetTotals,
  groupTradersByAccount,
  isFleetLiveTrader,
  kpiTradersOf,
  paperEquityContributor,
  realizedPnlOf,
} from './fleetTotals';
import type { TraderRow } from './api';

/* -------------------------------------------------------------------------- */
/*  夹具                                                                       */
/* -------------------------------------------------------------------------- */

const trader = (over: Partial<TraderRow> & Pick<TraderRow, 'id'>): TraderRow =>
  ({
    name: `t${over.id}`,
    exchangeAccountId: 1,
    aiModelId: 1,
    strategyId: 1,
    cycleIntervalMinutes: 15,
    initialEquity: 10,
    status: 'stopped',
    lastCycleAt: null,
    lastCycleNumber: 0,
    lastError: null,
    consecutiveFailures: 0,
    agentConfigJson: null,
    mode: 'strategy',
    createdAt: '2026-09-15T00:00:00.000Z',
    updatedAt: '2026-09-15T00:00:00.000Z',
    isRunning: false,
    ...over,
  }) as TraderRow;

const stats = (over: Partial<TraderStats> = {}): TraderStats =>
  ({
    traderId: 1,
    equity: 10,
    initialEquity: 10,
    totalReturnPercent: 0,
    realizedPnl: 0,
    grossRealizedPnl: 0,
    totalFees: 0,
    totalFunding: 0,
    unrealizedPnl: 0,
    accountEquity: 0,
    totalTrades: 0,
    winRatePercent: 0,
    wins: 0,
    losses: 0,
    profitFactor: 0,
    avgWin: 0,
    avgLoss: 0,
    maxDrawdownPercent: 0,
    sharpeRatio: null,
    bestTrade: 0,
    worstTrade: 0,
    openPositions: 0,
    cyclesRun: 0,
    uptimeHours: 0,
    ...over,
  }) as TraderStats;

const snapshot = (timestamp: string, accountEquity: number): EquitySnapshot =>
  ({ timestamp, accountEquity, equity: accountEquity, accountUnrealizedPnl: 0, unrealizedPnl: 0, openPositions: 0 }) as EquitySnapshot;

/** 实盘上那三个共用账户的机器人 —— 文件头里的真实数字。 */
const REAL_THREE = [
  trader({ id: 4, initialEquity: 9.9865, createdAt: '2026-09-15T15:55:03.000Z' }),
  trader({ id: 5, initialEquity: 9.9865, createdAt: '2026-09-15T22:30:00.000Z' }),
  trader({ id: 6, initialEquity: 10.2586, createdAt: '2026-09-16T01:00:00.000Z' }),
];

/* -------------------------------------------------------------------------- */
/*  分组与本金                                                                 */
/* -------------------------------------------------------------------------- */

test('按交易所账户分组 —— 这是"账户里的钱"必须过的第一道门', () => {
  const groups = groupTradersByAccount([
    trader({ id: 1, exchangeAccountId: 1 }),
    trader({ id: 2, exchangeAccountId: 1 }),
    trader({ id: 3, exchangeAccountId: 2 }),
  ]);
  assert.equal(groups.size, 2);
  assert.deepEqual(groups.get(1)?.map((t) => t.id), [1, 2]);
  assert.deepEqual(groups.get(2)?.map((t) => t.id), [3]);
});

test('本金取"最早创建"的那一个，不是求和 —— 求和就是 19.81 那个 bug', () => {
  const group = [
    trader({ id: 5, initialEquity: 9.9865, createdAt: '2026-09-15T22:30:00.000Z' }),
    trader({ id: 4, initialEquity: 9.9865, createdAt: '2026-09-15T15:55:03.000Z' }),
    trader({ id: 6, initialEquity: 10.2586, createdAt: '2026-09-16T01:00:00.000Z' }),
  ];
  // 传入顺序被打乱，答案仍必须是最早那个（#4）的本金。
  assert.equal(committedCapitalOf(group), 9.9865);
  // 明确钉住"不是这三个的和" —— 那正是 bug 的形状。
  assert.notEqual(committedCapitalOf(group), 9.9865 + 9.9865 + 10.2586);
});

test('同一时刻创建时按 id 决胜 —— 顺序不确定不能让本金跟着抖', () => {
  const group = [
    trader({ id: 9, initialEquity: 50, createdAt: '2026-09-15T00:00:00.000Z' }),
    trader({ id: 7, initialEquity: 20, createdAt: '2026-09-15T00:00:00.000Z' }),
  ];
  assert.equal(committedCapitalOf(group), 20, '同一时刻应按 id 最小的那个');
});

test('最早那个读不到本金（余额读数失败）时退回组内最大正值，而不是 0', () => {
  /*
   * 退回 0 会让收益率除零、或者凭空变成无限大 —— 而 `EquitySource: 'unavailable'`
   * 在早期行里真的出现过（建号时余额没读回来）。
   */
  const group = [
    trader({ id: 1, initialEquity: 0, createdAt: '2026-09-15T00:00:00.000Z' }),
    trader({ id: 2, initialEquity: 12.5, createdAt: '2026-09-16T00:00:00.000Z' }),
    trader({ id: 3, initialEquity: 8, createdAt: '2026-09-17T00:00:00.000Z' }),
  ];
  assert.equal(committedCapitalOf(group), 12.5);
});

test('全都没有本金时返回 0（页面据此显示 — ，而不是"账户是空的"）', () => {
  assert.equal(committedCapitalOf([trader({ id: 1, initialEquity: 0 })]), 0);
  assert.equal(committedCapitalOf([]), 0);
});

/* -------------------------------------------------------------------------- */
/*  合计：两个口径                                                             */
/* -------------------------------------------------------------------------- */

test('★ 共享同一个钱包：本金只算一次，归属权益之和不得当成余额', () => {
  /*
   * 这是整个模块的存在理由，用实盘量到的数字直接钉住。
   */
  const totals = fleetTotals({
    traders: REAL_THREE,
    stats: {
      4: stats({ equity: 9.9865, realizedPnl: 0, accountEquity: 10.418 }),
      5: stats({ equity: 10.424, realizedPnl: 0.437526, accountEquity: 10.418 }),
      6: stats({ equity: 10.2586, realizedPnl: 0, accountEquity: 10.418 }),
    },
  });

  // 只有一个账户，所以合计应当等于该账户那一条。
  assert.equal(totals.accounts.length, 1);
  assert.equal(totals.byTrader[5]?.exchangeAccountId, 1);

  // 本金：**9.9865，不是 30.2316**。这 20.245 的差额就是那个 bug。
  assert.equal(totals.committedCapitalFleet, 9.9865);

  // 归属权益之和仍然是 30.669 —— 保留它只为说明"它不等于账户里的钱"。
  assert.ok(
    Math.abs(totals.attributedEquitySumFleet - 30.669) < 0.001,
    `Σ归属权益应为 30.669，实际 ${totals.attributedEquitySumFleet}`,
  );

  // 而账户里的钱来自 `accountEquity` 读数：**不是 30.67**。
  assert.ok(
    Math.abs(totals.accountEquityFleet - 10.418) < 0.001,
    `账户口径应为 10.418，实际 ${totals.accountEquityFleet}`,
  );

  /*
   * ★ 关键断言：两个口径**必须不同**。
   * 如果哪天有人把 `accountEquityFleet` 改成 `attributedEquitySumFleet`，
   * 上面两条会同时成立（都是 30.669）—— 所以这一条单独把它钉死。
   */
  assert.notEqual(
    totals.accountEquityFleet,
    totals.attributedEquitySumFleet,
    '账户口径与归属口径被混成了一个 —— 那正是 3 倍那个 bug',
  );

  // 已实现盈亏是**可加**的，与账户口径无关。
  assert.ok(Math.abs(totals.realizedPnlFleet - 0.437526) < 1e-9);
});

test('不同账户是本金各自算一次、可以相加 —— 那才是对的', () => {
  const totals = fleetTotals({
    traders: [
      trader({ id: 1, exchangeAccountId: 1, initialEquity: 10, createdAt: '2026-09-15T00:00:00.000Z' }),
      trader({ id: 2, exchangeAccountId: 2, initialEquity: 25, createdAt: '2026-09-15T00:00:00.000Z' }),
    ],
    stats: {
      1: stats({ equity: 10, realizedPnl: 1, accountEquity: 11 }),
      2: stats({ equity: 25, realizedPnl: -2, accountEquity: 23 }),
    },
  });
  assert.equal(totals.accounts.length, 2);
  assert.equal(totals.committedCapitalFleet, 35, '两个钱包的本金本来就该相加');
  assert.equal(totals.accountEquityFleet, 34);
  assert.equal(totals.realizedPnlFleet, -1);
});

test('总收益率用**账户口径**：本金为 0 时是 0，不是 NaN / Infinity', () => {
  const zero = fleetTotals({ traders: [trader({ id: 1, initialEquity: 0 })], stats: {} });
  assert.equal(zero.accountReturnPercent, 0);
  assert.ok(Number.isFinite(zero.accountReturnPercent), '本金为 0 时不能算出 Infinity');

  const normal = fleetTotals({
    traders: [trader({ id: 1, initialEquity: 100 })],
    stats: { 1: stats({ equity: 110, accountEquity: 110, realizedPnl: 10 }) },
  });
  assert.equal(normal.accountReturnPercent, 10);
});

/* -------------------------------------------------------------------------- */
/*  账户权益的三个来源                                                         */
/* -------------------------------------------------------------------------- */

test('账户权益优先用**最新**的快照读数 —— 不是最早、也不是最大值', () => {
  /*
   * 取最大值在账户亏损时会把旧的高点当成当前的钱；取最早会显示接入时的余额。
   */
  const totals = fleetTotals({
    traders: [trader({ id: 1, initialEquity: 10 })],
    stats: { 1: stats({ accountEquity: 999 }) },
    snapshots: {
      1: [
        snapshot('2026-09-16T00:00:00.000Z', 20),
        snapshot('2026-09-18T00:00:00.000Z', 13), // 最新，但比 20 小 —— 必须是它
        snapshot('2026-09-17T00:00:00.000Z', 17),
      ],
    },
  });
  assert.equal(totals.accounts[0]?.accountEquity, 13);
  assert.equal(totals.accounts[0]?.equitySource, 'snapshot');
});

test('accountEquity 为 0 的快照是"没读到"，不能把账户拉到底', () => {
  const totals = fleetTotals({
    traders: [trader({ id: 1, initialEquity: 10 })],
    stats: { 1: stats({ accountEquity: 12 }) },
    snapshots: { 1: [snapshot('2026-09-18T00:00:00.000Z', 0), snapshot('2026-09-17T00:00:00.000Z', 12)] },
  });
  assert.equal(totals.accounts[0]?.accountEquity, 12);
});

test('没有快照时退回 stats 的 accountEquity', () => {
  const totals = fleetTotals({
    traders: [trader({ id: 1, initialEquity: 10 })],
    stats: { 1: stats({ accountEquity: 12.5 }) },
  });
  assert.equal(totals.accounts[0]?.accountEquity, 12.5);
  assert.equal(totals.accounts[0]?.equitySource, 'stats');
});

test('两边都没有时用「本金 + Σ净盈亏 + Σ浮盈」推算 —— 本金只取一次', () => {
  const totals = fleetTotals({
    traders: [
      trader({ id: 1, initialEquity: 10, createdAt: '2026-09-15T00:00:00.000Z' }),
      trader({ id: 2, initialEquity: 10, createdAt: '2026-09-16T00:00:00.000Z' }),
    ],
    stats: { 1: stats({ realizedPnl: 1, unrealizedPnl: 0.5 }), 2: stats({ realizedPnl: 2, unrealizedPnl: -0.5 }) },
  });
  const account = totals.accounts[0];
  assert.equal(account?.equitySource, 'derived');
  // 10 + (1+2) + (0.5-0.5) = 13 —— 本金 10 只加了一次（不是 20）。
  assert.equal(account?.accountEquity, 13);
});

test('连本金都没有时标记为 capital，页面据此显示 — 而不是"账户是空的"', () => {
  const totals = fleetTotals({ traders: [trader({ id: 1, initialEquity: 0 })], stats: {} });
  assert.equal(totals.accounts[0]?.equitySource, 'capital');
  assert.equal(totals.accounts[0]?.accountEquity, 0);
});

/* -------------------------------------------------------------------------- */
/*  空与部分输入                                                               */
/* -------------------------------------------------------------------------- */

test('没有机器人时不崩，且每个合计都是 0', () => {
  const totals = fleetTotals({ traders: [], stats: {} });
  assert.deepEqual(totals.accounts, []);
  assert.equal(totals.accountEquityFleet, 0);
  assert.equal(totals.committedCapitalFleet, 0);
  assert.equal(totals.accountReturnPercent, 0);
  assert.equal(totals.traderCount, 0);
  assert.equal(totals.tradersWithStats, 0);
});

test('统计还没回来时，归属权益退回该机器人的初始权益 —— 第一帧不该读成 0', () => {
  const totals = fleetTotals({
    traders: [trader({ id: 1, initialEquity: 9.5, exchangeAccountId: 1 })],
    stats: {},
    snapshots: { 1: [snapshot('2026-09-18T00:00:00.000Z', 11)] },
  });
  assert.equal(totals.tradersWithStats, 0, '没有任何统计回来');
  assert.equal(totals.attributedEquitySumFleet, 9.5, '退回初始权益，而不是 0');
  assert.equal(totals.accountEquityFleet, 11, '账户读数仍然可用');
});


/* -------------------------------------------------------------------------- */
/*  模拟盘：不能用不存在的交易所口径去"校准"（2026-10-15 用户实测）            */
/* -------------------------------------------------------------------------- */

test('★★★ 模拟盘不能拿 exchangeNet 校准 —— 否则真实账本被替换成 0', () => {
  /*
   * ## 用户报的症状（`#11`，模拟盘）
   * ```
   *   历史成交区：25 笔 · 净额 -$0.58 · 6 盈 / 19 亏   ✅ 有数据
   *   胜率卡：    31.3% · 32 笔已平仓                   ✅ 有数据
   *   交易盈亏卡：$0.00                                  ❌ 空的
   * ```
   * **历史成交有数据而汇总卡是 0** —— 两者走不同判据。
   *
   * ## 根因
   * `SimulatedExchange.getIncome()` 返回空数组（回放里不存在资金费结算）
   * → `exchangeNet = 0`、`gap = platformNet - 0` 恒等于账本自身
   * → `|gap| >= 0.01` 必然成立 → 判"账本可疑" → realized 被换成 `0`。
   *
   * 这不是"账本坏了"，而是**模拟盘根本没有交易接口的流水**。
   */
  const simulated = trader({
    id: 11,
    initialEquity: 20.75193739,
    ledger: { platformNet: -0.052428, exchangeNet: 0, gap: -0.052428, checkedAt: '2026-10-14T19:17:04.565Z' },
  });
  const s = stats({ traderId: 11, realizedPnl: -0.052428, equity: 20.699509715479998 });

  /* ❌ 不传 dryRun（旧行为）：会把正确账本换成 0。 */
  assert.equal(
    realizedPnlOf(simulated, s),
    0,
    '★ 不传 dryRun 时复现用户看到的 $0.00（这是修之前的行为）',
  );

  /* ✅ 传 dryRun: true：用回真实账本。 */
  assert.equal(
    realizedPnlOf(simulated, s, true),
    -0.052428,
    '★ 模拟盘必须用账本自己的值 —— 交易所口径在模拟盘上不存在',
  );

  /* ✅ 归属权益同理。 */
  assert.equal(
    attributedEquityOf(simulated, s, true),
    s.equity,
    '★ 权益也必须用账本口径（否则卡片与历史成交区矛盾）',
  );
});

test('★★★ 实盘仍然会用 exchangeNet 校准（模拟盘分支不能误伤它）', () => {
  /*
   * ⚠️ 这条与上一条成对：修模拟盘时最容易顺手把实盘也关掉 ——
   * 而实盘那 12.6 的差额正是靠 exchangeNet 才显示成正确值的。
   */
  const live = trader({
    id: 10,
    initialEquity: 100.05,
    ledger: { platformNet: 5.657252, exchangeNet: -6.956285, gap: 12.613538, checkedAt: '2026-10-14T19:12:14.781Z' },
  });
  const s = stats({ traderId: 10, realizedPnl: 5.657252, equity: 105.707 });

  assert.equal(
    realizedPnlOf(live, s, false),
    -6.956285,
    '★ 实盘必须继续用交易所口径（账本虚增了 12.6，那是已修的 BUG）',
  );
  /* dryRun 传 null（没在跑）与 undefined（没给）都按"未知"处理 → 仍是实盘行为。 */
  assert.equal(realizedPnlOf(live, s, null), -6.956285, '★ null = 未知 → 不排除校准');
  assert.equal(realizedPnlOf(live, s, undefined), -6.956285, '★ undefined = 没给 → 不排除校准');
});

test('★★★ fleetTotals 也要把 dryRun 传下去（模拟盘独立进 paper 汇总，不被清零也不混入实盘账户）', () => {
  const simulated = trader({
    id: 11,
    initialEquity: 20.75,
    ledger: { platformNet: -0.052428, exchangeNet: 0, gap: -0.052428, checkedAt: '2026-10-14T19:17:04.565Z' },
  });
  const s = stats({ traderId: 11, realizedPnl: -0.052428, equity: 20.70 });

  const withDryRun = fleetTotals({
    traders: [simulated],
    stats: { 11: s },
    dryRun: { 11: true },
  });
  assert.equal(
    withDryRun.accounts.length,
    0,
    '★ 模拟盘绝不能混入实盘账户分组（哪怕绑定了 exchangeAccountId）',
  );
  assert.equal(withDryRun.paper.traderCount, 1, '★ 模拟盘必须进入独立的 paper 汇总');
  assert.ok(
    Math.abs(withDryRun.paper.realizedPnl - -0.052428) < 1e-9,
    '★ 传了 dryRun 之后，模拟盘汇总里的已实现盈亏必须是账本值（不是 0）',
  );
  assert.ok(
    Math.abs(withDryRun.paper.equity - 20.70) < 1e-9,
    '★ 传了 dryRun 之后，模拟盘汇总里的模拟权益必须是账本值',
  );

  const without = fleetTotals({ traders: [simulated], stats: { 11: s } });
  assert.equal(
    without.accounts[0]?.realizedPnl,
    0,
    '★ 不传时仍按实盘处理（0）—— 说明这个参数确实是判据的开关',
  );
  assert.equal(without.paper.traderCount, 0);
});

test('★★★ 混合舰队：同账户下实盘与模拟盘共存时，实盘账户与曲线绝不被模拟盘污染', () => {
  const live = trader({
    id: 10,
    exchangeAccountId: 1,
    initialEquity: 100,
    createdAt: '2026-09-16T00:00:00.000Z',
    dryRun: false,
  });
  // 故意让模拟盘创建时间更早且本金更大：若混入实盘分组会直接把实盘本金污染成 5000。
  const paperBound = trader({
    id: 11,
    exchangeAccountId: 1,
    initialEquity: 5000,
    createdAt: '2026-09-10T00:00:00.000Z',
    dryRun: true,
    ledger: { platformNet: 12.5, exchangeNet: 0, gap: 12.5, checkedAt: '2026-10-14T19:17:04.565Z' },
  });
  const paperPure = trader({
    id: 12,
    exchangeAccountId: null,
    initialEquity: 1000,
    dryRun: true,
  });

  const statsMap = {
    10: stats({ traderId: 10, equity: 108, realizedPnl: 8, accountEquity: 108 }),
    11: stats({ traderId: 11, equity: 5012.5, realizedPnl: 12.5, accountEquity: 9999 }),
    12: stats({ traderId: 12, equity: 990, realizedPnl: -10, accountEquity: 0 }),
  };
  const snapshots = {
    10: [snapshot('2026-09-18T00:00:00.000Z', 108)],
    // 故意给模拟盘一个更新的错误 accountEquity，验证不会被实盘采纳。
    11: [
      {
        timestamp: '2026-09-19T00:00:00.000Z',
        accountEquity: 9999,
        equity: 5012.5,
        accountUnrealizedPnl: 0,
        unrealizedPnl: 0,
        openPositions: 0,
      } as EquitySnapshot,
    ],
    12: [
      {
        timestamp: '2026-09-19T00:00:00.000Z',
        accountEquity: 0,
        equity: 990,
        accountUnrealizedPnl: 0,
        unrealizedPnl: 0,
        openPositions: 0,
      } as EquitySnapshot,
    ],
  };
  const dryRun = { 10: false, 11: true, 12: true };

  const totals = fleetTotals({ traders: [live, paperBound, paperPure], stats: statsMap, snapshots, dryRun });
  assert.equal(totals.accounts.length, 1);
  assert.deepEqual(totals.accounts[0]?.traderIds, [10], '★ 实盘账户只包含实盘机器人');
  assert.equal(totals.committedCapitalFleet, 100, '★ 实盘本金不能被同账户更早的模拟盘污染');
  assert.equal(totals.accountEquityFleet, 108, '★ 实盘账户权益不能采纳同账户模拟盘的快照');
  assert.equal(totals.realizedPnlFleet, 8, '★ 实盘已实现盈亏不能混入模拟盘盈亏');

  assert.equal(totals.paper.traderCount, 2, '★ 绑定账户与纯模拟盘两台都归入 paper 独立汇总');
  assert.equal(totals.paper.capital, 6000);
  assert.ok(Math.abs(totals.paper.equity - 6002.5) < 1e-9);
  assert.ok(Math.abs(totals.paper.realizedPnl - 2.5) < 1e-9, '★ 模拟盘盈亏保留账本值（12.5 - 10）');

  const liveCurve = accountEquityContributor([live, paperBound, paperPure], snapshots, dryRun);
  assert.equal(liveCurve.series[1]?.length, 1);
  assert.equal(liveCurve.series[1]?.[0]?.equity, 108, '★ 实盘曲线排除同账户模拟盘快照');
  assert.equal(liveCurve.baseline[1], 100);

  const paperCurve = paperEquityContributor([live, paperBound, paperPure], snapshots, dryRun);
  assert.equal(paperCurve.series[10], undefined, '★ 模拟盘曲线不包含实盘机器人');
  assert.equal(paperCurve.series[11]?.[0]?.equity, 5012.5);
  assert.equal(paperCurve.series[12]?.[0]?.equity, 990);
});

test('★ 运行中的实盘账户空仓心跳去重期间不得误报为「读数已过期」', () => {
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
  const runningTrader = trader({
    id: 21,
    exchangeAccountId: 3,
    initialEquity: 50,
    status: 'running',
    isRunning: true,
    dryRun: false,
  });
  const stoppedTrader = trader({
    id: 22,
    exchangeAccountId: 4,
    initialEquity: 50,
    status: 'stopped',
    isRunning: false,
    dryRun: false,
  });

  const totals = fleetTotals({
    traders: [runningTrader, stoppedTrader],
    stats: {
      21: stats({ traderId: 21, accountEquity: 50.13, equity: 50.13 }),
      22: stats({ traderId: 22, accountEquity: 50.13, equity: 50.13 }),
    },
    snapshots: {
      21: [snapshot(twoHoursAgo, 50.13)],
      22: [snapshot(twoHoursAgo, 50.13)],
    },
    dryRun: { 21: false, 22: false },
  });

  const accRunning = totals.accounts.find((a) => a.exchangeAccountId === 3);
  const accStopped = totals.accounts.find((a) => a.exchangeAccountId === 4);
  assert.equal(accRunning?.accountEquityStale, false, '有机器人在跑时不该误报读数过期');
  assert.equal(accStopped?.accountEquityStale, true, '全部已停止且快照超 1 小时才标记旧读数');
});

test('★★★ P0 #3 kpiTradersOf：混合舰队下 Card 2/3 遵循实盘优先契约，纯模拟盘时才统计模拟盘', () => {
  const live = trader({ id: 1, exchangeAccountId: 10, dryRun: false });
  const paperBound = trader({ id: 2, exchangeAccountId: 10, dryRun: true });
  const paperPure = trader({ id: 3, exchangeAccountId: null, dryRun: true });
  const dryRun = { 1: false, 2: true, 3: true };

  assert.equal(isFleetLiveTrader(live, dryRun), true);
  assert.equal(isFleetLiveTrader(paperBound, dryRun), false);
  assert.equal(isFleetLiveTrader(paperPure, dryRun), false);

  const mixed = kpiTradersOf([live, paperBound, paperPure], false, dryRun);
  assert.deepEqual(
    mixed.map((t) => t.id),
    [1],
    '★ 存在实盘账户时（!paperOnlyFleet），KPI 卡必须严格排除所有模拟盘，与 OverviewPage 及 Card 1 对齐',
  );

  const onlyPaper = kpiTradersOf([paperBound, paperPure], true, dryRun);
  assert.deepEqual(
    onlyPaper.map((t) => t.id),
    [2, 3],
    '纯模拟盘舰队时才汇总模拟盘',
  );
});

test('★★★ P0-4 无快照兜底：绝不取 Math.max，而是运行中优先 → 最新 lastCycleAt → 最新 updatedAt', () => {
  // 1) 运行中的机器人权益更低（真实亏损后余额），不能被已停止机器人的旧高点覆盖
  const stoppedOldHigh = trader({
    id: 1,
    exchangeAccountId: 5,
    isRunning: false,
    status: 'stopped',
    lastCycleAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
  });
  const runningCurrent = trader({
    id: 2,
    exchangeAccountId: 5,
    isRunning: true,
    status: 'running',
    lastCycleAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
  });
  const t1 = fleetTotals({
    traders: [stoppedOldHigh, runningCurrent],
    stats: {
      1: stats({ traderId: 1, accountEquity: 150 }),
      2: stats({ traderId: 2, accountEquity: 92.5 }),
    },
  });
  assert.equal(t1.accounts[0]?.accountEquity, 92.5, '★ 运行中机器人的读数必须优先于已停机机器人的旧高点');
  assert.equal(t1.accounts[0]?.equitySource, 'stats');

  // 2) 全部已停止时，取 lastCycleAt 最新的读数（即使数值更低）
  const stoppedEarlier = trader({
    id: 3,
    exchangeAccountId: 6,
    isRunning: false,
    status: 'stopped',
    lastCycleAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-20T00:00:00.000Z',
  });
  const stoppedNewer = trader({
    id: 4,
    exchangeAccountId: 6,
    isRunning: false,
    status: 'stopped',
    lastCycleAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
  });
  const t2 = fleetTotals({
    traders: [stoppedEarlier, stoppedNewer],
    stats: {
      3: stats({ traderId: 3, accountEquity: 200 }),
      4: stats({ traderId: 4, accountEquity: 118.4 }),
    },
  });
  assert.equal(t2.accounts[0]?.accountEquity, 118.4, '★ 全部停机时应选 lastCycleAt 最新的，而非 Math.max');

  // 3) 跳过 accountEquity <= 0 的机器人（例如刚启动尚未拿到有效余额的运行中机器人）
  const runningZero = trader({
    id: 5,
    exchangeAccountId: 7,
    isRunning: true,
    status: 'running',
    lastCycleAt: '2026-12-03T00:00:00.000Z',
  });
  const stoppedPositive = trader({
    id: 6,
    exchangeAccountId: 7,
    isRunning: false,
    status: 'stopped',
    lastCycleAt: '2026-12-02T00:00:00.000Z',
  });
  const t3 = fleetTotals({
    traders: [runningZero, stoppedPositive],
    stats: {
      5: stats({ traderId: 5, accountEquity: 0 }),
      6: stats({ traderId: 6, accountEquity: 88 }),
    },
  });
  assert.equal(t3.accounts[0]?.accountEquity, 88, 'accountEquity <= 0 不得覆盖正值读数');
});
