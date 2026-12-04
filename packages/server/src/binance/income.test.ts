import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BinanceIncome, BinanceUserTrade } from './types.js';
import type { BinanceRest } from './rest.js';
import {
  commissionsInFills,
  commissionsInWindow,
  fetchIncome,
  fundingInWindow,
  fundingSince,
  isSettlementAsset,
  settlementCommissionOf,
  summarizeIncome,
} from './income.js';

/**
 * The income ledger is the only place funding fees appear — no fill mentions
 * them — so these tests are the only guard on that path. Live testing cannot
 * cover it on demand: funding settles every 8 hours, and a position has to
 * happen to be open across a boundary.
 *
 * The fixture totals below are the **real figures** from a live test account,
 * where the ledger reconciles exactly to the wallet balance:
 * `REALIZED_PNL 0.347051 + COMMISSION −0.08846734 + TRANSFER 10 = 10.25858366`.
 */
function income(over: Partial<BinanceIncome> & { incomeType: string; income: string; time: number }): BinanceIncome {
  return {
    symbol: 'POWERUSDT',
    asset: 'USDT',
    info: '',
    tranId: 0,
    tradeId: '',
    ...over,
  };
}

const LIVE_LEDGER: BinanceIncome[] = [
  income({ incomeType: 'TRANSFER', income: '10', symbol: '', time: 1_700_000_000_000 }),
  income({ incomeType: 'REALIZED_PNL', income: '-0.17106900', symbol: 'AKEUSDT', time: 1_700_000_100_000 }),
  income({ incomeType: 'COMMISSION', income: '-0.01288292', symbol: 'AKEUSDT', time: 1_700_000_100_000 }),
  income({ incomeType: 'REALIZED_PNL', income: '-0.14368000', symbol: 'ARBUSDT', time: 1_700_000_200_000 }),
  income({ incomeType: 'COMMISSION', income: '-0.01390104', symbol: 'ARBUSDT', time: 1_700_000_200_000 }),
  income({ incomeType: 'REALIZED_PNL', income: '0.00438001', symbol: 'DOGEUSDT', time: 1_700_000_300_000 }),
  income({ incomeType: 'COMMISSION', income: '-0.01792951', symbol: 'DOGEUSDT', time: 1_700_000_300_000 }),
  income({ incomeType: 'REALIZED_PNL', income: '0.65741999', symbol: 'POWERUSDT', time: 1_700_000_400_000 }),
  income({ incomeType: 'COMMISSION', income: '-0.04375387', symbol: 'POWERUSDT', time: 1_700_000_400_000 }),
];

test('the live ledger summarises to the real account figures', () => {
  const summary = summarizeIncome(LIVE_LEDGER);
  assert.ok(Math.abs(summary.realizedPnl - 0.347051) < 1e-8, `got ${summary.realizedPnl}`);
  assert.ok(Math.abs(summary.commission - -0.08846734) < 1e-9, `got ${summary.commission}`);
  assert.equal(summary.fundingFee, 0);
  assert.ok(Math.abs(summary.transfers - 10) < 1e-9);
});

test('net trading income excludes transfers', () => {
  const summary = summarizeIncome(LIVE_LEDGER);
  // A deposit is not profit. Including the 10 USDT transfer would make the
  // account look like it doubled.
  assert.ok(Math.abs(summary.netTradingIncome - 0.25858366) < 1e-8, `got ${summary.netTradingIncome}`);
  // And that is exactly the wallet change: 10.25858366 − 10.
  assert.ok(Math.abs(summary.netTradingIncome + summary.transfers - 10.25858366) < 1e-8);
});

test('every symbol in the ledger is discovered, including ones with no trades', () => {
  const summary = summarizeIncome(LIVE_LEDGER);
  assert.deepEqual(summary.symbols, ['AKEUSDT', 'ARBUSDT', 'DOGEUSDT', 'POWERUSDT']);
});

/* -------------------------------------------------------------------------- */
/*  Funding attribution                                                        */
/* -------------------------------------------------------------------------- */

const FUNDING: BinanceIncome[] = [
  income({ incomeType: 'FUNDING_FEE', income: '-0.0012', symbol: 'POWERUSDT', time: 1_700_000_500_000 }),
  income({ incomeType: 'FUNDING_FEE', income: '-0.0008', symbol: 'POWERUSDT', time: 1_700_003_600_000 }),
  income({ incomeType: 'FUNDING_FEE', income: '-0.0099', symbol: 'ARBUSDT', time: 1_700_000_500_000 }),
];

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

test('funding is attributed only for the round-trip that spanned it', () => {
  // A position open across the first two settlements pays both.
  const both = fundingInWindow(FUNDING, 'POWERUSDT', iso(1_700_000_000_000), iso(1_700_004_000_000));
  assert.ok(Math.abs(both - -0.002) < 1e-12, `got ${both}`);

  // One that closed before the second settlement pays only the first.
  const first = fundingInWindow(FUNDING, 'POWERUSDT', iso(1_700_000_000_000), iso(1_700_001_000_000));
  assert.ok(Math.abs(first - -0.0012) < 1e-12, `got ${first}`);

  // One that opened after both pays nothing.
  const none = fundingInWindow(FUNDING, 'POWERUSDT', iso(1_700_004_000_000), iso(1_700_005_000_000));
  assert.equal(none, 0);
});

test('funding is scoped to the symbol', () => {
  const power = fundingInWindow(FUNDING, 'POWERUSDT', iso(1_700_000_000_000), iso(1_700_004_000_000));
  const arb = fundingInWindow(FUNDING, 'ARBUSDT', iso(1_700_000_000_000), iso(1_700_004_000_000));
  assert.ok(Math.abs(arb - -0.0099) < 1e-12, 'ARBUSDT funding must not leak into POWERUSDT');
  assert.notEqual(power, arb);
});

test('an empty ledger yields zeroes rather than NaN', () => {
  const summary = summarizeIncome([]);
  assert.equal(summary.realizedPnl, 0);
  assert.equal(summary.commission, 0);
  assert.equal(summary.fundingFee, 0);
  assert.equal(summary.netTradingIncome, 0);
  assert.ok(Number.isFinite(summary.netTradingIncome));
});

/* -------------------------------------------------------------------------- */
/*  Fetch: 「没读到」不许伪装成「没有」                                          */
/* -------------------------------------------------------------------------- */

/** 一个只回答一次的假 REST 客户端。 */
function restReturning(page: unknown): BinanceRest {
  return { signedRequest: async () => page } as unknown as BinanceRest;
}

test('空响应体必须抛错，不能变成「这个账户没有流水」', async () => {
  /*
   * Why this test exists —— 部署后当场撞上的故障。
   *
   * `rest.signedRequest()` 在**响应体为空**时返回 `undefined`（`rest.ts` 里那句
   * `if (!text) return undefined as T`）。而这里原来是
   * `if (Array.isArray(page)) events.push(...page);` —— 于是一次网关抽风
   * **静默变成零条流水**，总账校验拿 `exchangeNet = 0` 报出：
   *
   *     账目与交易所对不上：平台记录 1.1063 USDT、交易所流水 0.0000 USDT，差 1.1063
   *
   * 而同一时刻、同一个窗口直接问交易所是 **58 条、合计 1.10634107** —— 平台记的账
   * 一分不差，错的是读取。这条告警的文案还要求"请先核对再让机器人继续交易"，
   * 也就是说它会指着一个完全正确的账本要求人工介入。
   *
   * 抛错之后，`reconcileTradeHistory()` 的 `catch` 会把它记成 `incomeReadFailed`，
   * 总账校验整条跳过 —— 那个标志本来就是为这件事存在的。
   */
  await assert.rejects(
    () => fetchIncome(restReturning(undefined), { startTime: Date.now() - 60_000 }),
    /不是数组/,
    '把 undefined 当空数组，就等于把"没读到"说成"没有"',
  );
});

test('空数组仍然是合法的答案 —— 账户真的没有流水', async () => {
  // 这一条与上一条是一对：区分「读到零条」与「没读到」正是这次修复的全部内容，
  // 少了它，下一次有人"简化"成 `?? []` 就没有东西拦得住。
  assert.deepEqual(await fetchIncome(restReturning([]), { startTime: Date.now() - 60_000 }), []);
});

test('起始时间不是数字时必须抛错，而不是跳过整个窗口', async () => {
  // `cursor < endTime` 对 NaN 恒为 false —— 循环一次都不进，返回 `[]`。
  await assert.rejects(
    () => fetchIncome(restReturning([]), { startTime: Number.NaN }),
    /不是有效数字/,
  );
});

/* -------------------------------------------------------------------------- */
/*  分片翻页：满页必须继续取（否则多出来的流水被静默丢掉）                          */
/* -------------------------------------------------------------------------- */

/** 一个按调用顺序返回不同页的 rest 替身，并把每次请求的参数记下来。 */
function restPaging(pages: BinanceIncome[][]): {
  rest: BinanceRest;
  calls: Array<Record<string, unknown>>;
} {
  const calls: Array<Record<string, unknown>> = [];
  let index = 0;
  const rest = {
    async signedRequest(_method: string, _path: string, params: Record<string, unknown>) {
      calls.push(params);
      return pages[index++] ?? [];
    },
  } as unknown as BinanceRest;
  return { rest, calls };
}

test('★ 一片里满页时必须继续翻页 —— 否则多出来的流水被静默丢掉', async () => {
  /*
   * 币安 `/fapi/v1/income` **静默按 `limit` 截断**：一个 7 天片里超过 limit 条时，
   * 多出来的部分不会以任何形式告诉你 —— 于是它被读成"这一片就这么些"。
   *
   * 实测（2026-09-29）：账目校验的差额 `-0.125559` 与 6 笔「对账补录」的净额合计
   * **一字不差**，而那 6 笔都不是重复记账（600 秒内没有同标的的已有回合）——
   * 说明是**交易所流水那一侧漏读**，而不是平台记错了账。
   */
  const t0 = 1_700_000_000_000;
  const firstPage = Array.from({ length: 1000 }, (_, i) =>
    income({ incomeType: 'COMMISSION', income: '-0.01', time: t0 + i, tranId: i }),
  );
  const secondPage = Array.from({ length: 5 }, (_, i) =>
    income({ incomeType: 'COMMISSION', income: '-0.01', time: t0 + 1000 + i, tranId: 1000 + i }),
  );

  const { rest, calls } = restPaging([firstPage, secondPage]);
  const events = await fetchIncome(rest, { startTime: t0, endTime: t0 + 3600_000, limit: 1000 });

  assert.equal(events.length, 1005, '★ 满页之后必须继续取，不能把剩下的丢掉');
  assert.equal(calls.length, 2, '应当是两次请求（第二次从上一页最后一条的时间继续）');
  assert.equal(
    Number(calls[1]!.startTime),
    t0 + 999,
    '第二次的 startTime 取上一页最后一条的时间（含边界，靠 tranId 去重）',
  );
});

test('★ 一个回合的开/平手续费取自流水 —— 它不受"重建错位"影响', () => {
  /*
   * 实测（2026-09-29，HYPEUSDT）：重建的窗口起点落在持仓中间时整条序列错位，
   * 它算出来的 fee 是按**错位后的数量**计的（重建 0.000970 vs 交易所 0.010204）。
   * 只保住数量是不够的 —— fee 还是错的，账目 gap 依旧（0.0596）。
   *
   * 所以数量不可信时，手续费走这条**完全不受重建影响**的权威来源。
   */
  const t0 = 1_700_000_000_000;
  const threeHours = t0 + 3 * 3600_000;
  const events = [
    income({ incomeType: 'COMMISSION', income: '-0.01015906', symbol: 'HYPEUSDT', time: t0 + 60_000 }),
    income({ incomeType: 'REALIZED_PNL', income: '0.08904000', symbol: 'HYPEUSDT', time: threeHours }),
    income({ incomeType: 'COMMISSION', income: '-0.01020358', symbol: 'HYPEUSDT', time: threeHours }),
    /* 别的标的、别的类型、窗口之外 —— 都不该被算进来 */
    income({ incomeType: 'COMMISSION', income: '-0.99999999', symbol: 'OTHERUSDT', time: t0 + 120_000 }),
    income({ incomeType: 'FUNDING_FEE', income: '-0.5', symbol: 'HYPEUSDT', time: t0 + 180_000 }),
    income({ incomeType: 'COMMISSION', income: '-0.5', symbol: 'HYPEUSDT', time: t0 - 60_000 }),
  ];

  const { entryFee, exitFee } = commissionsInWindow(
    events,
    'HYPEUSDT',
    new Date(t0).toISOString(),
    new Date(threeHours).toISOString(),
  );

  /* income 里是负数（支出），本仓库的 fee 是正数 —— 取绝对值。 */
  assert.ok(Math.abs(entryFee - 0.01015906) < 1e-9, `前半段算开仓侧，实得 ${entryFee}`);
  assert.ok(Math.abs(exitFee - 0.01020358) < 1e-9, `后半段算平仓侧，实得 ${exitFee}`);
});

test('★ 翻页重叠的那一条不会被记两次（tranId 去重）', async () => {
  /*
   * 续取用的是"上一页最后一条的时间"，而 `startTime` 是**包含**的 ——
   * 所以那一毫秒会被再取一次。**不能靠 `+1ms` 回避**：同一毫秒可能有多条记录，
   * 加一会把它们一起漏掉。去重键用 `tranId`。
   */
  const t0 = 1_700_000_000_000;
  const firstPage = Array.from({ length: 1000 }, (_, i) =>
    income({ incomeType: 'COMMISSION', income: '-0.01', time: t0 + i, tranId: i }),
  );
  const secondPage = [
    firstPage[999]!,
    income({ incomeType: 'COMMISSION', income: '-0.01', time: t0 + 1000, tranId: 9999 }),
  ];

  const { rest } = restPaging([firstPage, secondPage]);
  const events = await fetchIncome(rest, { startTime: t0, endTime: t0 + 3600_000, limit: 1000 });

  assert.equal(events.length, 1001, '★ 重叠的那一条只能算一次');
});

/* -------------------------------------------------------------------------- */
/*  未平仓仓位的资金费 —— 总账校验的口径补齐                                      */
/* -------------------------------------------------------------------------- */

test('★ 未平仓仓位的资金费要能取到 —— 那是"已知残差"的最后一块', () => {
  /*
   * ## 为什么需要它（2026-10-03）
   *
   * 总账校验要求两侧同口径：交易所流水从**开仓那一刻**就有手续费与资金费，
   * 而平台的 `trades` **只在平仓时**记一笔。所以只要有持仓，平台侧就天然少一个
   * "未平仓的持有成本"。
   *
   * 未平仓的**手续费**早就补上了（`openEntryCosts()` 按入场订单号取 `orders.fee`），
   * 而 `orders` 表**没有资金费列** —— 持仓跨过资金费结算点时平台侧仍会偏小。
   *
   * 代码里原来把它记成「**已知且方向固定的残差，不要再靠猜口径去补**」。
   * 而它**不用猜**：资金费就在 `income` 流水里，按标的 + 开仓之后聚合即可。
   */
  const opened = 1_700_000_000_000;
  const events = [
    /* 开仓**之前**的资金费：属于上一个回合，不该算在这个仓位上。 */
    income({ incomeType: 'FUNDING_FEE', income: '-0.5', symbol: 'POWERUSDT', time: opened - 3600_000 }),
    income({ incomeType: 'FUNDING_FEE', income: '-0.0231', symbol: 'POWERUSDT', time: opened + 1000 }),
    income({ incomeType: 'FUNDING_FEE', income: '-0.0119', symbol: 'POWERUSDT', time: opened + 2000 }),
    /* 别的标的不能串进来。 */
    income({ incomeType: 'FUNDING_FEE', income: '-9', symbol: 'OTHERUSDT', time: opened + 2000 }),
    /* 别的类型也不能串进来。 */
    income({ incomeType: 'COMMISSION', income: '-9', symbol: 'POWERUSDT', time: opened + 2000 }),
  ];

  const total = fundingSince(events, 'POWERUSDT', new Date(opened).toISOString());
  assert.ok(
    Math.abs(total - -0.035) < 1e-12,
    `只该算开仓之后、同标的的 FUNDING_FEE（-0.0231 + -0.0119 = -0.035），实际 ${total}`,
  );
});

test('开仓时刻之前没有流水时返回 0（不能因为读不到就把上一个回合的费用算进来）', () => {
  const events = [
    income({ incomeType: 'FUNDING_FEE', income: '-0.5', symbol: 'POWERUSDT', time: 1_700_000_000_000 }),
  ];
  assert.equal(fundingSince(events, 'POWERUSDT', new Date(1_700_000_100_000).toISOString()), 0);
});

/* -------------------------------------------------------------------------- */
/*  非结算资产计价的手续费（BNB 抵扣）—— §2.5 的口径边界                        */
/* -------------------------------------------------------------------------- */

test('★ BNB 抵扣的手续费不能进 USDT 口径（`commissionsInWindow`）', () => {
  /*
   * ## 这个测试防什么
   *
   * 用户开了币安的「BNB 手续费抵扣」之后，`/fapi/v1/income` 的 COMMISSION
   * 事件 `asset` 是 `BNB`、`income` 是 **BNB 的币数量**（约 1e-4 量级），
   * 而 USDT 计价的手续费约 1e-2 量级。原来的 `commissionsInWindow` 从来没看
   * `asset` —— 注释里却写着「非结算资产不计入这里」。于是 BNB 被当成 USDT 累加，
   * 成本被低估三个数量级，净盈亏系统性偏乐观（AGENTS §2.5）。
   */
  const t0 = 1_700_000_000_000;
  const threeHours = t0 + 3 * 3600_000;
  const events = [
    income({ incomeType: 'COMMISSION', income: '-0.01', symbol: 'HYPEUSDT', time: t0 + 60_000 }),
    income({
      incomeType: 'COMMISSION',
      income: '-0.000123',
      asset: 'BNB',
      symbol: 'HYPEUSDT',
      time: t0 + 120_000,
    }),
    income({ incomeType: 'COMMISSION', income: '-0.02', symbol: 'HYPEUSDT', time: threeHours }),
    income({
      incomeType: 'COMMISSION',
      income: '-0.000123',
      asset: 'BNB',
      symbol: 'HYPEUSDT',
      time: threeHours + 1000,
    }),
  ];

  const { entryFee, exitFee } = commissionsInWindow(
    events,
    'HYPEUSDT',
    new Date(t0).toISOString(),
    new Date(threeHours).toISOString(),
  );

  assert.ok(Math.abs(entryFee - 0.01) < 1e-12, `BNB 那条不该进开仓侧，实得 ${entryFee}`);
  assert.ok(Math.abs(exitFee - 0.02) < 1e-12, `BNB 那条不该进平仓侧，实得 ${exitFee}`);
});

/* -------------------------------------------------------------------------- */
/*  成交明细里的手续费拆分（`settlementCommissionOf`）                            */
/* -------------------------------------------------------------------------- */

function fill(over: Partial<BinanceUserTrade> & { commission: string; commissionAsset: string }): BinanceUserTrade {
  return {
    symbol: 'HYPEUSDT',
    id: 1,
    orderId: '100',
    side: 'SELL',
    positionSide: 'BOTH',
    price: '10',
    qty: '1',
    quoteQty: '10',
    realizedPnl: '0',
    marginAsset: 'USDT',
    time: 1_700_000_000_000,
    maker: false,
    buyer: false,
    ...over,
  };
}

test('★ 结算资产手续费进 `fee`，BNB 抵扣单独报告', () => {
  /*
   * 五处调用点（feeForOrder / lastFillFor / entryFeeFor / executeClose /
   * executeReduce / emergencyFlatten）原来各写一遍
   * `sum + Number(fill.commission)`，全部忽略 `commissionAsset`。
   *
   * 复现：同一个订单的成交里混有 USDT 与 BNB 两种佣金。
   * 期望：USDT 计入 fee；BNB 只出现在 foreign，**不进 fee**。
   */
  const { fee, foreign } = settlementCommissionOf([
    fill({ commission: '0.01015906', commissionAsset: 'USDT' }),
    fill({ commission: '0.000123', commissionAsset: 'BNB' }),
    /* USDC 也是 USDⓈ-M 的结算资产，数量口径可以直接相加。 */
    fill({ commission: '0.02', commissionAsset: 'USDC' }),
    /* 0 佣金不制造任何条目。 */
    fill({ commission: '0', commissionAsset: 'BNB' }),
  ]);

  assert.ok(Math.abs(fee - 0.03015906) < 1e-12, `fee 只该含 USDT/USDC，实得 ${fee}`);
  assert.deepEqual(foreign, [{ asset: 'BNB', amount: 0.000123 }]);
});

test('缺 commissionAsset 时按结算资产处理 —— 宁可高估成本，也不要静默漏记', () => {
  const { fee, foreign } = settlementCommissionOf([
    fill({ commission: '0.01', commissionAsset: '' }),
  ]);
  assert.ok(Math.abs(fee - 0.01) < 1e-12);
  assert.deepEqual(foreign, []);
  assert.equal(isSettlementAsset(undefined), true);
});

test('非结算资产手续费按币种归并（同一资产多条成交只报一条）', () => {
  const { foreign } = settlementCommissionOf([
    fill({ commission: '0.0001', commissionAsset: 'BNB' }),
    fill({ commission: '0.0002', commissionAsset: 'BNB' }),
  ]);
  assert.equal(foreign.length, 1, '同一币种只该出一条');
  assert.equal(foreign[0]?.asset, 'BNB');
  /* 浮点加法不是精确的 —— 断言近似，不把 0.00030000000000000003 当成错的。 */
  assert.ok(Math.abs((foreign[0]?.amount ?? 0) - 0.0003) < 1e-12);
});

test('★ summarizeIncome 排除 BNB 等非结算资产计价的 COMMISSION，避免与 USDT 直接相加', () => {
  const summary = summarizeIncome([
    income({ incomeType: 'REALIZED_PNL', income: '1.00', asset: 'USDT', time: 1000 }),
    income({ incomeType: 'COMMISSION', income: '-0.05', asset: 'USDT', time: 1001 }),
    income({ incomeType: 'COMMISSION', income: '-0.0002', asset: 'BNB', time: 1002 }),
  ]);
  assert.ok(Math.abs(summary.commission - -0.05) < 1e-12, `BNB 佣金不得混入 USDT：实得 ${summary.commission}`);
  assert.ok(Math.abs(summary.netTradingIncome - 0.95) < 1e-12);
});

test('★ commissionsInFills 按 tradeId 精确匹配结算资产手续费并去重', () => {
  const claimed = new Set<string>();
  const events = [
    income({ incomeType: 'COMMISSION', income: '-0.04', asset: 'USDT', time: 1000, tradeId: 'f1' }),
    income({ incomeType: 'COMMISSION', income: '-0.06', asset: 'USDT', time: 2000, tradeId: 'f2' }),
    income({ incomeType: 'COMMISSION', income: '-0.50', asset: 'USDT', time: 1500, tradeId: 'other' }),
    income({ incomeType: 'COMMISSION', income: '-0.001', asset: 'BNB', time: 1600, tradeId: 'f1' }),
  ];
  const first = commissionsInFills(
    events,
    ['f1', 'f2'],
    new Date(1000).toISOString(),
    new Date(2000).toISOString(),
    claimed,
  );
  assert.equal(first.matched, 2);
  assert.ok(Math.abs(first.entryFee - 0.04) < 1e-12);
  assert.ok(Math.abs(first.exitFee - 0.06) < 1e-12);

  // 同一 fillId 被第二腿再次查询时去重，不重复计费
  const dup = commissionsInFills(
    events,
    ['f2'],
    new Date(1000).toISOString(),
    new Date(2000).toISOString(),
    claimed,
  );
  assert.equal(dup.matched, 0);
  assert.equal(dup.entryFee + dup.exitFee, 0);
});

test('★★★ #154 P1 #17：commissionsInWindow / commissionsInFills 保留 Gate 正值返佣符号（不为 Math.abs 误转为正手续费支出）', () => {
  const rebateEvents = [
    income({ incomeType: 'COMMISSION', income: '-0.05', asset: 'USDT', time: 1000, tradeId: 'open1' }),
    income({ incomeType: 'COMMISSION', income: '0.02', asset: 'USDT', time: 2000, tradeId: 'close1' }),
  ];

  const win = commissionsInWindow(
    rebateEvents,
    'POWERUSDT',
    new Date(1000).toISOString(),
    new Date(2000).toISOString(),
  );
  assert.ok(Math.abs(win.entryFee - 0.05) < 1e-12);
  assert.ok(Math.abs(win.exitFee - -0.02) < 1e-12, `Maker 返佣应记为负手续费 -0.02，实得 ${win.exitFee}`);

  const claimed = new Set<string>();
  const fills = commissionsInFills(
    rebateEvents,
    ['open1', 'close1'],
    new Date(1000).toISOString(),
    new Date(2000).toISOString(),
    claimed,
  );
  assert.equal(fills.matched, 2);
  assert.ok(Math.abs(fills.entryFee - 0.05) < 1e-12);
  assert.ok(Math.abs(fills.exitFee - -0.02) < 1e-12, `Maker 返佣不得被 Math.abs 反转为 +0.02，实得 ${fills.exitFee}`);
});
