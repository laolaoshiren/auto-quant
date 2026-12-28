/**
 * 模拟钱包的回归测试（用户 2026-10-27 需求）。
 *
 * 用户原话：
 * > 「创建模拟盘的时候，不应该只需要绑定钱包。还有，模拟盘不应该根据真实钱包的
 * >  余额，而应该可以自定义模拟盘的余额。也就是说，无需真实账户就能开启模拟盘机器人。」
 *
 * 这个模块是那条需求的核心：它让模拟盘的账户读数**完全不碰交易所**。
 * 所以测试要钉住的不只是算式，还有"它不会被真实余额污染"这件事。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  countFundingSettlements,
  estimatePaperFundingFee,
  paperAccountState,
  paperPositionTotals,
  sumActualPaperFundingFee,
  validateStartingBalance,
} from './paperWallet.js';
import { fundingForWindow, type CloseBookingContext } from '../trader/closeBooking.js';
import { attributedEquity } from '../store/telemetryRepo.js';

test('★★★ 起始余额就是钱包余额，与任何真实账户无关', () => {
  const state = paperAccountState({
    startingBalance: 5000,
    realizedPnl: 0,
    unrealizedPnl: 0,
    marginUsed: 0,
  });

  assert.equal(state.walletBalance, 5000, '★ 操作员填多少就是多少');
  assert.equal(state.equity, 5000);
  assert.equal(state.availableBalance, 5000);
});

test('★★★ 已实现净盈亏直接进钱包余额（不是"百分比"或估算）', () => {
  const state = paperAccountState({
    startingBalance: 1000,
    realizedPnl: 250.5,
    unrealizedPnl: 0,
    marginUsed: 0,
  });

  assert.equal(state.walletBalance, 1250.5, '★ 1000 + 250.5');
  assert.equal(state.equity, 1250.5);
});

test('★★★ 亏损同样如实反映（不夹到 0 以上）', () => {
  const state = paperAccountState({
    startingBalance: 1000,
    realizedPnl: -300,
    unrealizedPnl: 0,
    marginUsed: 0,
  });

  assert.equal(state.walletBalance, 700, '★ 亏了就是 700，不能被"保护"成 1000');
});

test('★★★ 权益 = 钱包 + 浮盈；可用 = 权益 − 保证金', () => {
  const state = paperAccountState({
    startingBalance: 1000,
    realizedPnl: 100,
    unrealizedPnl: 50,
    marginUsed: 200,
  });

  assert.equal(state.walletBalance, 1100);
  assert.equal(state.equity, 1150, '★ 1100 + 50');
  assert.equal(state.availableBalance, 950, '★ 1150 − 200');
  assert.equal(state.marginUsed, 200);
  assert.equal(state.unrealizedPnl, 50);
});

test('★ 可用余额不出现负数（穿仓时按交易所口径夹到 0）', () => {
  const state = paperAccountState({
    startingBalance: 100,
    realizedPnl: -90,
    unrealizedPnl: -50,
    marginUsed: 80,
  });

  assert.ok(state.availableBalance >= 0, `可用余额不能为负（实际 ${state.availableBalance}）`);
  assert.equal(state.availableBalance, 0);
  /* 但权益本身**必须**如实为负 —— 那是"亏了多少"的事实，不能藏。 */
  assert.equal(state.equity, -40, '权益如实反映穿仓，不夹零');
});

test('★ 脏输入（NaN / Infinity）退化为 0，而不是让整个账户读数变成 NaN', () => {
  const state = paperAccountState({
    startingBalance: Number.NaN,
    realizedPnl: Number.POSITIVE_INFINITY,
    unrealizedPnl: Number.NaN,
    marginUsed: Number.NEGATIVE_INFINITY,
  });

  for (const [key, value] of Object.entries(state)) {
    assert.ok(
      Number.isFinite(value),
      `★ ${key} 必须是有限数（实际 ${value}）—— NaN 会让界面显示成空白或 "NaN"`,
    );
  }
});

test('★ 模拟盘没有"挂单占用保证金"这一层', () => {
  const state = paperAccountState({
    startingBalance: 1000,
    realizedPnl: 0,
    unrealizedPnl: 0,
    marginUsed: 0,
  });

  assert.equal(state.openOrderMargin, 0);
});

/* -------------------------------------------------------------------------- */
/*  起始余额校验                                                               */
/* -------------------------------------------------------------------------- */

test('★ 合法余额通过校验', () => {
  for (const value of [10, 100, 1000, 5000, 1_000_000]) {
    assert.equal(validateStartingBalance(value), null, `${value} 应当合法`);
  }
});

test('★ 非法余额给出面向操作员的原因（而不是静默接受）', () => {
  assert.ok(validateStartingBalance(0), '0 必须被拒 —— 0 余额会让每一笔开仓都被拒');
  assert.ok(validateStartingBalance(-100), '负数必须被拒');
  assert.ok(validateStartingBalance(Number.NaN), 'NaN 必须被拒');
  assert.ok(validateStartingBalance(5), '太小必须被拒（低于最小下单量）');
  assert.ok(validateStartingBalance(2_000_000_000), '过大必须被拒（防手滑多按 0）');
});

test('★ 拒绝时给出的原因里带具体数字（便于操作员判断该怎么改）', () => {
  const tooSmall = validateStartingBalance(5);
  assert.ok(tooSmall && /10/.test(tooSmall), `原因里应写明下限（实际：${tooSmall}）`);

  const tooBig = validateStartingBalance(2_000_000_000);
  assert.ok(tooBig && /10 亿|1000000000/.test(tooBig), `原因里应写明上限（实际：${tooBig}）`);
});

/* -------------------------------------------------------------------------- */
/*  持仓折算：方向判断                                                          */
/* -------------------------------------------------------------------------- */

test('★★★ 多头：标记价高于入场价 ⇒ 浮盈为正（方向判断只认小写 long）', () => {
  /*
   * Why this test exists（2026-11-09 修掉的真实 BUG）。
   *
   * PR #185 的第一版在 `manager.paperAccountStateOf()` 里把方向判断写成了
   * `position.side === 'LONG'`，而 `positions.side` 存的是**小写** `'long'`
   * —— 那个条件恒为假，于是**每个多头都按空头公式算**：
   *
   *   多头浮盈 → equity 被低估（可能误触熔断）
   *   多头浮亏 → equity 被高估（掩盖回撤）
   *
   * 而控制台（`api/server.ts`）用的是小写、正确 —— 于是**同一台机器人，
   * 决策时看到的余额和界面上显示的余额互相矛盾**，正是 PR #185 自己
   * 在注释里点名的"必须同一套数字"那件事。
   *
   * 现在两份实现合并成 `paperPositionTotals()`，这条用例钉住它。
   */
  const totals = paperPositionTotals(
    [{ symbol: 'BTCUSDT', side: 'long', quantity: 1, entry_price: 60000, margin_used: 120 }],
    new Map([['BTCUSDT', 61000]]),
  );

  assert.equal(totals.unrealizedPnl, 1000, '多头浮盈必须是正的');
  assert.equal(totals.marginUsed, 120);
});

test('★★★ 空头：标记价高于入场价 ⇒ 浮亏为负', () => {
  const totals = paperPositionTotals(
    [{ symbol: 'ETHUSDT', side: 'short', quantity: 2, entry_price: 3000, margin_used: 300 }],
    new Map([['ETHUSDT', 3100]]),
  );

  assert.equal(totals.unrealizedPnl, -200, '空头在价格上涨时必须是亏损');
});

test('★ 多空混合时逐笔按方向算，再合计', () => {
  const totals = paperPositionTotals(
    [
      { symbol: 'BTCUSDT', side: 'long', quantity: 1, entry_price: 60000, margin_used: 100 },
      { symbol: 'ETHUSDT', side: 'short', quantity: 2, entry_price: 3000, margin_used: 50 },
    ],
    new Map([
      ['BTCUSDT', 61000],
      ['ETHUSDT', 3100],
    ]),
  );

  assert.equal(totals.unrealizedPnl, 1000 - 200, '+1000（多）与 −200（空）合计');
  assert.equal(totals.marginUsed, 150);
});

test('★ 拿不到标记价的持仓：浮盈按 0 计，保证金照算（不编造一个价格）', () => {
  const totals = paperPositionTotals(
    [{ symbol: 'SOLUSDT', side: 'long', quantity: 5, entry_price: 100, margin_used: 80 }],
    new Map(), // 没有任何标记价
  );

  assert.equal(totals.unrealizedPnl, 0, '没有价格就不要算出一个假浮盈');
  assert.equal(totals.marginUsed, 80, '保证金占用是本地事实，与有没有标记价无关');
});

test('★ 脏行（NaN 数量 / NaN 保证金）不污染合计', () => {
  const totals = paperPositionTotals(
    [
      { symbol: 'BTCUSDT', side: 'long', quantity: Number.NaN, entry_price: 60000, margin_used: 100 },
      { symbol: 'ETHUSDT', side: 'long', quantity: 1, entry_price: 3000, margin_used: Number.NaN },
    ],
    new Map([
      ['BTCUSDT', 61000],
      ['ETHUSDT', 3100],
    ]),
  );

  assert.ok(Number.isFinite(totals.unrealizedPnl), 'NaN 数量必须被跳过，不能让合计变成 NaN');
  assert.ok(Number.isFinite(totals.marginUsed), 'NaN 保证金必须按 0 计');
  assert.equal(totals.unrealizedPnl, 100, '只有 ETHUSDT 那笔有效浮盈（3100−3000）×1');
});

/* -------------------------------------------------------------------------- */
/*  M1.4：模拟盘 8 小时资金费估算                                                */
/* -------------------------------------------------------------------------- */

test('★ M1.4 countFundingSettlements 精确统计跨过的 UTC 8 小时整点结算数', () => {
  // 同 8h 窗口内：0 结算
  assert.equal(
    countFundingSettlements(Date.parse('2026-11-24T01:00:00Z'), Date.parse('2026-11-24T07:59:59Z')),
    0,
  );
  // 跨过 08:00 UTC：1 结算
  assert.equal(
    countFundingSettlements(Date.parse('2026-11-24T07:50:00Z'), Date.parse('2026-11-24T08:05:00Z')),
    1,
  );
  // 恰好在 08:00:00 开仓、08:10 平仓：不算跨过 08:00
  assert.equal(
    countFundingSettlements(Date.parse('2026-11-24T08:00:00Z'), Date.parse('2026-11-24T08:10:00Z')),
    0,
  );
  // 跨过 08:00 与 16:00 两个结算点：2 结算
  assert.equal(
    countFundingSettlements(Date.parse('2026-11-24T01:00:00Z'), Date.parse('2026-11-24T17:00:00Z')),
    2,
  );
});

test('★ M1.4 estimatePaperFundingFee 符号与交易所口径一致（支出为负、收入为正）', () => {
  // 正费率 +0.01%：多头付、空头收（名义 1000 U，跨 2 次结算 = ±0.20 U）
  const longPaid = estimatePaperFundingFee({
    side: 'long',
    notional: 1000,
    fundingRate: 0.0001,
    openedAt: '2026-11-24T01:00:00Z',
    closedAt: '2026-11-24T17:00:00Z',
  });
  const shortReceived = estimatePaperFundingFee({
    side: 'short',
    notional: 1000,
    fundingRate: 0.0001,
    openedAt: '2026-11-24T01:00:00Z',
    closedAt: '2026-11-24T17:00:00Z',
  });
  assert.ok(Math.abs(longPaid - -0.2) < 1e-9, `正费率多头应支出 -0.20，实得 ${longPaid}`);
  assert.ok(Math.abs(shortReceived - 0.2) < 1e-9, `正费率空头应收入 +0.20，实得 ${shortReceived}`);

  // 负费率 -0.02%：多头收、空头付（跨 1 次结算 = ±0.20 U）
  const longReceived = estimatePaperFundingFee({
    side: 'long',
    notional: 1000,
    fundingRate: -0.0002,
    openedAt: '2026-11-24T07:30:00Z',
    closedAt: '2026-11-24T08:30:00Z',
  });
  assert.ok(Math.abs(longReceived - 0.2) < 1e-9, `负费率多头应收入 +0.20，实得 ${longReceived}`);
});

test('★★★ sumActualPaperFundingFee 精确累加 1h/4h 高频资金费流水，去重并严守 (opened, closed] 边界', () => {
  const openIso = '2026-12-27T00:00:00.000Z';
  const closeIso = '2026-12-27T05:30:00.000Z';
  const openMs = Date.parse(openIso);
  // 模拟 1h 结算周期负费率（如高费率山寨）：开仓瞬间 00:00 不计入，01:00..05:00 共 5 次有效结算（其中 02:00 有重复点应去重），06:00 平仓后不计入
  const history = [
    { fundingTime: openMs, fundingRate: -0.002 }, // 恰好等于 openedAt：排除
    { fundingTime: openMs + 1 * 3_600_000, fundingRate: -0.001 },
    { fundingTime: openMs + 2 * 3_600_000, fundingRate: -0.002 },
    { fundingTime: openMs + 2 * 3_600_000 + 200, fundingRate: -0.002 }, // 同秒重复：去重
    { fundingTime: openMs + 3 * 3_600_000, fundingRate: -0.0015 },
    { fundingTime: openMs + 4 * 3_600_000, fundingRate: -0.0005 },
    { fundingTime: openMs + 5 * 3_600_000, fundingRate: -0.001 },
    { fundingTime: openMs + 6 * 3_600_000, fundingRate: -0.005 }, // 晚于 closedAt：排除
  ];
  // 有效费率合计 = -(0.001 + 0.002 + 0.0015 + 0.0005 + 0.001) = -0.006；名义 1000 U
  const longRes = sumActualPaperFundingFee({
    side: 'long',
    notional: 1000,
    openedAt: openIso,
    closedAt: closeIso,
    history,
  });
  assert.equal(longRes.settlements, 5);
  assert.ok(Math.abs(longRes.fundingFee - 6.0) < 1e-9, `多头吃负资金费应收入 +6.0 U，实得 ${longRes.fundingFee}`);

  const shortRes = sumActualPaperFundingFee({
    side: 'short',
    notional: 1000,
    openedAt: openIso,
    closedAt: closeIso,
    history,
  });
  assert.equal(shortRes.settlements, 5);
  assert.ok(Math.abs(shortRes.fundingFee - -6.0) < 1e-9, `空头付负资金费应支出 -6.0 U，实得 ${shortRes.fundingFee}`);
});

test('★★★ fundingForWindow 模拟盘优先按真实历史流水结算，缺失费率时绝不伪造 +0.0001 翻号', async () => {
  const baseCtx = {
    trader: { id: 1, name: 'paper-test' },
    isDryRun: true,
    effectiveConfig: () => ({}) as never,
    emit: () => {},
    settlementFeeOf: () => 0,
    getUserTrades: async () => [],
    getIncome: async () => [],
    getMarkPrice: async () => 1,
  } as unknown as CloseBookingContext;

  // 1) 同 8h 窗口内（01:00 -> 05:30，countFundingSettlements=0），1h 结算标的仍按真实流水计入 4 次结算
  const h1 = await fundingForWindow(
    {
      ...baseCtx,
      getFundingHistory: async () => [
        { fundingTime: Date.parse('2026-12-27T02:00:00Z'), fundingRate: -0.001 },
        { fundingTime: Date.parse('2026-12-27T03:00:00Z'), fundingRate: -0.001 },
        { fundingTime: Date.parse('2026-12-27T04:00:00Z'), fundingRate: -0.001 },
        { fundingTime: Date.parse('2026-12-27T05:00:00Z'), fundingRate: -0.001 },
      ],
    },
    'MOVEUSDT',
    '2026-12-27T01:00:00Z',
    '2026-12-27T05:30:00Z',
    { side: 'long', notional: 500 },
  );
  assert.ok(Math.abs(h1 - 2.0) < 1e-9, `1h 频次标的在 8h 窗口内也应准确记入 +2.0 U，实得 ${h1}`);

  // 2) 历史流水为空且单点费率缺失（null）：必须诚实记 0，绝不再伪造 +0.0001 把多头收益翻成负扣款
  const missing = await fundingForWindow(
    {
      ...baseCtx,
      getFundingHistory: async () => [],
      getFundingRate: async () => null,
    },
    'BTWUSDT',
    '2026-12-27T01:00:00Z',
    '2026-12-27T22:00:00Z',
    { side: 'long', notional: 100 },
  );
  assert.equal(missing, 0, '历史与单点费率均缺失时应诚实记 0，禁止用 +0.0001 造假扣款');

  // 3) 历史接口异常时自动降级到真实单点费率估算（跨 2 次 8h 结算）
  const fallback = await fundingForWindow(
    {
      ...baseCtx,
      getFundingHistory: async () => {
        throw new Error('network error');
      },
      getFundingRate: async () => -0.002,
    },
    'MEUSDT',
    '2026-12-27T01:00:00Z',
    '2026-12-27T17:00:00Z',
    { side: 'long', notional: 1000 },
  );
  assert.ok(Math.abs(fallback - 4.0) < 1e-9, `降级单点真实负费率应得 +4.0 U，实得 ${fallback}`);
});

/* -------------------------------------------------------------------------- */
/*  V4.5：模拟盘实时未结资金费守恒（开仓累计 → 平仓结转零跳变、零双计）          */
/* -------------------------------------------------------------------------- */

test('★★★ paperAccountState 与 attributedEquity 在未结资金费结转平仓边界严格守恒（零跳变、零双计）', () => {
  // 1) 持仓期间：起始 1000，已实现 0，当前未平仓已结算资金费 +6.0，持仓浮盈 +10.0，保证金 200
  const beforeCloseWallet = paperAccountState({
    startingBalance: 1000,
    realizedPnl: 0,
    accruedFunding: 6.0,
    unrealizedPnl: 10.0,
    marginUsed: 200,
  });
  assert.equal(beforeCloseWallet.walletBalance, 1006.0, '已结算未结资金费直接入钱包余额（1:1 模拟交易所）');
  assert.equal(beforeCloseWallet.equity, 1016.0);
  assert.equal(beforeCloseWallet.availableBalance, 816.0);

  const beforeCloseAttr = attributedEquity(1000, 0, 10.0, 6.0);
  assert.equal(beforeCloseAttr, 1016.0);

  // 2) 平仓瞬间：持仓移出 open（accruedFunding 归 0、unrealizedPnl 归 0），同期毛盈 +10 + 资金费 +6 = +16 落入 realizedPnl
  const afterCloseWallet = paperAccountState({
    startingBalance: 1000,
    realizedPnl: 16.0,
    accruedFunding: 0,
    unrealizedPnl: 0,
    marginUsed: 0,
  });
  const afterCloseAttr = attributedEquity(1000, 16.0, 0, 0);

  assert.equal(afterCloseWallet.equity, beforeCloseWallet.equity, '平仓瞬间模拟钱包总净值必须完全连续、零跳变');
  assert.equal(afterCloseAttr, beforeCloseAttr, '平仓瞬间归属权益必须完全连续、零双计');

  // 3) 负资金费支出同样如实扣减；缺省或脏值（NaN/Infinity）安全退化为 0，存量调用逐字节不变
  const negFunding = paperAccountState({
    startingBalance: 1000,
    realizedPnl: 50,
    accruedFunding: -12.5,
    unrealizedPnl: 0,
    marginUsed: 100,
  });
  assert.equal(negFunding.walletBalance, 1037.5);
  assert.equal(negFunding.equity, 1037.5);
  assert.equal(attributedEquity(1000, 50, 0, -12.5), 1037.5);
  assert.equal(attributedEquity(1000, 50, 0), 1050, '省略第 4 参数时与历史口径逐字节一致');
  assert.equal(attributedEquity(1000, 50, 0, Number.NaN), 1050);

  const dirtyFunding = paperAccountState({
    startingBalance: 1000,
    realizedPnl: 0,
    accruedFunding: Number.POSITIVE_INFINITY,
    unrealizedPnl: 0,
    marginUsed: 0,
  });
  assert.equal(dirtyFunding.walletBalance, 1000);
});
