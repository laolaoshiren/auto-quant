import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAiNativeDefaultConfig,
  defaultStrategyConfig,
  unboundedAiManagedConfig,
  type Decision,
  type MarketSnapshot,
  type PositionView,
  type StrategyConfig,
} from '@aq/shared';
import {
  MANAGED_GUARD_DEFAULTS,
  RiskEngine,
  checkCircuitBreakers,
  isApprovedAdjust,
  shouldCloseForDrawdown,
  type AiNativeRiskGuardContext,
  type RiskEnvironment,
} from './engine.js';
import { computeSameDirectionLossCooldown } from './drawdownThrottle.js';

/* -------------------------------------------------------------------------- */
/*  Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

function configWith(patch: Partial<StrategyConfig>): StrategyConfig {
  return { ...defaultStrategyConfig(), ...patch };
}

/** A minimal but complete market snapshot priced at `price`. */
function snapshot(symbol: string, price: number): MarketSnapshot {
  return {
    symbol,
    sources: ['static'],
    price,
    quoteVolume24h: 1_000_000_000,
    priceChangePercent24h: 1,
    high24h: price * 1.02,
    low24h: price * 0.98,
    primary: {
      timeframe: '5m',
      klines: [],
      closes: [price],
      volumes: [1],
      ema: {},
      rsi: {},
      atr: {},
      macd: null,
    },
    isMajor: symbol === 'BTCUSDT' || symbol === 'ETHUSDT',
    timeframes: [],
    derivatives: {
      openInterest: null,
      openInterestUsd: null,
      openInterestAvg: null,
      openInterestChangePercent: {},
      fundingRate: null,
      nextFundingTime: null,
      markPrice: price,
      indexPrice: price,
    },
    quant: null,
  };
}

/**
 * A long at 68 000 with a stop 2 000 below and a target 6 000 above.
 *
 * The 1:3 reward:risk is deliberate: the default strategy enforces a 1:3 floor,
 * so a fixture that did not clear it would be rejected before the behaviour
 * under test was ever reached.
 */
function openDecision(overrides: Partial<Decision> = {}): Decision {
  return {
    symbol: 'BTCUSDT',
    action: 'open_long',
    leverage: 5,
    positionSizeUsd: 500,
    stopLoss: 66_000,
    takeProfit: 74_000,
    confidence: 90,
    riskUsd: 20,
    reasoning: 'test',
reducePercent: null,
reduceQuantity: null,
    setupScore: null,
    setupScoreBasis: '',
    adjustments: [],
    ...overrides,
  };
}

function position(overrides: Partial<PositionView> = {}): PositionView {
  return {
    id: 1,
    traderId: 1,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    markPrice: 69_000,
    leverage: 5,
    liquidationPrice: 55_000,
    unrealizedPnl: 10,
    unrealizedPnlPercent: 1.47,
    peakPnlPercent: 2,
    marginUsed: 136,
    notional: 690,
    stopLoss: 64_000,
    takeProfit: 72_000,
    openedAt: new Date(Date.now() - 3_600_000).toISOString(),
    openReasoning: 'test',
    ...overrides,
  };
}

function environment(overrides: Partial<RiskEnvironment> = {}): RiskEnvironment {
  const symbol = 'BTCUSDT';
  return {
    config: defaultStrategyConfig(),
    account: { equity: 1000, availableBalance: 900, marginUsed: 0, positionCount: 0 },
    positions: new Map(),
    snapshots: new Map([[symbol, snapshot(symbol, 68_000)]]),
    minNotionalOf: () => 5,
    /**
     * Mirrors `SymbolRegistry.notionalToQuantity`, which **floors** to the
     * exchange lot step. Flooring matters: rounding to nearest could leave the
     * final notional marginally *above* the risk cap, which is the one direction
     * a cap must never leak in.
     */
    quantityFor: (_symbol, notionalUsd, price) => Math.floor((notionalUsd / price) * 1e6) / 1e6,
    /**
     * Mirrors `SymbolRegistry.roundQuantityUp` —— 与 `quantityFor` 相反的那个方向。
     *
     * 引擎只在"向下取整掉到最低名义之下"时才用它，而且进位后的名义还要过
     * 名义比例上限与保证金上限两道检查（见 `reviewOpen` 第 12 步）。
     */
    quantityUpFor: (_symbol, quantity) => (Math.floor(quantity * 1e6 + 1e-6) + 1) / 1e6,
    entriesThisCycle: 0,
    entriesLastHour: 0,
    ...overrides,
  };
}

const engine = new RiskEngine();

/* -------------------------------------------------------------------------- */
/*  Confidence                                                                 */
/* -------------------------------------------------------------------------- */

test('rejects an entry below the confidence floor', () => {
  const config = configWith({});
  const verdict = engine.review([openDecision({ confidence: 10 })], environment({ config }));
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /置信度 10/);
});

/* -------------------------------------------------------------------------- */
/*  Leverage                                                                   */
/* -------------------------------------------------------------------------- */

test('clamps altcoin leverage to the altcoin cap, not the BTC/ETH cap', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      btcEthMaxLeverage: 20,
      altcoinMaxLeverage: 3,
    },
  });
  const symbol = 'SOLUSDT';
  const env = environment({
    config,
    snapshots: new Map([[symbol, snapshot(symbol, 150)]]),
  });
  const verdict = engine.review(
    [openDecision({ symbol, leverage: 50, positionSizeUsd: 500, stopLoss: 135, takeProfit: 195 })],
    env,
  );
  assert.equal(verdict.approved.length, 1);
  assert.equal(verdict.approved[0]!.leverage, 3);
  assert.match(verdict.approved[0]!.adjustments.join(' '), /杠杆已从 50x 压到上限 3x/);
});

test('applies default leverage when the model omits it', () => {
  const config = configWith({
    riskControl: { ...defaultStrategyConfig().riskControl, defaultLeverage: 4 },
  });
  const verdict = engine.review(
    [openDecision({ leverage: 0 })],
    environment({ config }),
  );
  assert.equal(verdict.approved[0]!.leverage, 4);
  assert.match(verdict.approved[0]!.adjustments.join(' '), /模型未给出杠杆/);
});

/* -------------------------------------------------------------------------- */
/*  Stop loss and take profit                                                  */
/* -------------------------------------------------------------------------- */

test('applies fallback protection when the model omits both', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      fallbackStopLossPercent: 2,
      fallbackTakeProfitPercent: 8,
    },
  });
  const verdict = engine.review(
    [openDecision({ stopLoss: null, takeProfit: null })],
    environment({ config }),
  );
  assert.equal(verdict.approved.length, 1);
  const decision = verdict.approved[0]!;
  assert.ok(decision.stopLoss! < 68_000, 'fallback stop must sit below the entry for a long');
  assert.ok(decision.takeProfit! > 68_000, 'fallback target must sit above the entry for a long');
  assert.match(decision.adjustments.join(' '), /模型未给出止损/);
  assert.match(decision.adjustments.join(' '), /模型未给出止盈/);
});

test('rejects a long whose stop is above the current price', () => {
  const verdict = engine.review(
    [openDecision({ stopLoss: 70_000, takeProfit: 80_000 })],
    environment(),
  );
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /多头止损无效/);
});

test('rejects a short whose target is above the current price', () => {
  const verdict = engine.review(
    [openDecision({ action: 'open_short', stopLoss: 72_000, takeProfit: 75_000 })],
    environment(),
  );
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /空头止盈无效/);
});

/* -------------------------------------------------------------------------- */
/*  手续费感知的止损门槛（提案 §5）                                              */
/* -------------------------------------------------------------------------- */

test('rejects an entry whose stop is closer than K times the round-trip fee', () => {
  /*
   * Why this test exists —— 这就是 §5 要挡的那类交易：**盈亏比达标但仍然必亏**。
   *
   * 下面这个多头"看起来没问题"：置信度 90、仓位 500、盈亏比刚好 1:3（止损 136 点、
   * 止盈 408 点），旧风控的每一条都会放行。但止损只有 0.20%，而实测往返手续费是名义
   * 价值的 0.10% —— 价格必须先走完 0.1% 的成本才开始挣钱，而止损在 0.2% 就被扫掉。
   * 止损幅度等于手续费时，胜率再高也只是在给交易所打工。
   *
   * 两件事一并钉住：
   *   1. 它必须被拒，且理由里带具体数字（§5.4：`杠杆超限` 那种话没有用）；
   *   2. 拒绝必须来自**这条**校验，而不是盈亏比 —— 理由里出现「盈亏比」会让操作者
   *      以为把盈亏比调低就能做，方向完全反了。
   */
  const config = configWith({
    riskControl: { ...defaultStrategyConfig().riskControl, minStopLossFeeMultiple: 3 },
  });
  const verdict = engine.review(
    [openDecision({ stopLoss: 67_864, takeProfit: 68_408 })],
    environment({ config, roundTripFeeRate: 0.001 }),
  );

  assert.equal(verdict.approved.length, 0, '止损比往返成本还近的交易不得被放行');
  const reason = verdict.rejected[0]!.reason;
  assert.match(reason, /往返手续费/);
  assert.match(reason, /0\.200%/, '拒绝理由要带上这一笔真实的止损幅度');
  assert.match(reason, /0\.3000%/, '拒绝理由要带上这个费率下允许的最小止损幅度');
  assert.doesNotMatch(reason, /盈亏比/, '这条校验排在盈亏比之前，理由是止损距离本身');
});

test('a stop exactly K times the round-trip fee is allowed, and the check is recorded', () => {
  /*
   * "至少 K 倍"要按字面执行：止损幅度**恰好**等于 K × 往返成本时必须通过。
   *
   * 边界不能凭感觉收紧：0.30% 正是这个费率下允许的最小止损，而它也是
   * `npm run sim` 里脚本化模型用的那一档。把边界判死会让门槛比它宣称的更严，
   * 操作者按提示词里的数字去做反而被拒 —— 那比没有这条规则更糟。
   */
  const config = configWith({
    riskControl: { ...defaultStrategyConfig().riskControl, minStopLossFeeMultiple: 3 },
  });
  // 68000 → 67796 是 0.300%；止盈 68612 是 0.900%，盈亏比 1:3。
  const verdict = engine.review(
    [openDecision({ stopLoss: 67_796, takeProfit: 68_612 })],
    environment({ config, roundTripFeeRate: 0.001 }),
  );

  assert.equal(verdict.approved.length, 1, `正好卡在门槛上的止损必须通过：${verdict.rejected[0]?.reason ?? ''}`);
  assert.match(
    verdict.approved[0]!.adjustments.join(' '),
    /止损距离 0\.300% ≥ 往返成本 0\.1000% 的 3 倍/,
    '每一次运行时的判断都要留在 adjustments 里，操作者才看得出这条校验跑过',
  );
});

test('falls back to the configured fee rate while the account has no fills yet', () => {
  /*
   * 一个刚建的机器人还没有任何成交，`trades.performanceSince()` 给不出实测费率
   * （它回 null，而不是编一个数）。此时必须用配置里的兜底费率：这道门槛最需要生效的
   * 时刻，恰恰是账户还没有任何反馈、模型最容易开始高频试错的时候。
   */
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      fallbackRoundTripFeeRate: 0.002,
      minStopLossFeeMultiple: 3,
    },
  });
  // 兜底 0.20% × 3 = 0.60%；这里的止损只有 0.40%（68000 → 67728）。
  const verdict = engine.review(
    [openDecision({ stopLoss: 67_728, takeProfit: 70_000 })],
    environment({ config }),
  );

  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /配置的兜底费率/);
  assert.match(verdict.rejected[0]!.reason, /0\.6000%/);
});

test('a stop far wider than the fee floor is untouched', () => {
  /*
   * 反方向也要钉住：这条门槛不能把正常交易一起拒掉。
   *
   * 默认策略的兜底止损是 2.5%（手续费的 25 倍），下面这个 fixture 是 2.94% ——
   * 它必须原样通过，否则"新增一条校验"就变成了"顺手改了所有交易的入场条件"。
   */
  const verdict = engine.review([openDecision()], environment());
  assert.equal(verdict.approved.length, 1);
});

/* -------------------------------------------------------------------------- */
/*  Reward / risk                                                             */
/* -------------------------------------------------------------------------- */

test('rejects a setup whose reward:risk is below the floor', () => {
  const config = configWith({
    riskControl: { ...defaultStrategyConfig().riskControl, minRiskRewardRatio: 3 },
  });
  // Risk 1000 (68000→67000), reward 500 (68000→68500) => 1:0.5, far below 1:3.
  const verdict = engine.review(
    [openDecision({ stopLoss: 67_000, takeProfit: 68_500 })],
    environment({ config }),
  );
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /盈亏比 1:0.50/);
});

/* -------------------------------------------------------------------------- */
/*  Position sizing                                                            */
/* -------------------------------------------------------------------------- */

test('caps notional at the BTC/ETH position-value ratio', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      btcEthMaxPositionValueRatio: 2,
    },
  });
  // Equity 1000 => cap 2000, but 5000 requested.
  const verdict = engine.review(
    [openDecision({ positionSizeUsd: 5_000 })],
    environment({ config }),
  );
  assert.equal(verdict.approved.length, 1);
  assert.ok(verdict.approved[0]!.positionSizeUsd <= 2000 + 1e-6);
  assert.match(verdict.approved[0]!.adjustments.join(' '), /上限为权益的 2 倍/);
});

test('uses the tighter altcoin ratio for a non-major symbol', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      btcEthMaxPositionValueRatio: 10,
      altcoinMaxPositionValueRatio: 0.5,
    },
  });
  const symbol = 'SOLUSDT';
  const verdict = engine.review(
    [openDecision({ symbol, positionSizeUsd: 5_000, stopLoss: 130, takeProfit: 250 })],
    environment({ config, snapshots: new Map([[symbol, snapshot(symbol, 150)]]) }),
  );
  assert.ok(verdict.approved[0]!.positionSizeUsd <= 500 + 1e-6);
});

test('rejects a position that rounds below the minimum notional', () => {
  const config = configWith({
    riskControl: { ...defaultStrategyConfig().riskControl, minPositionSize: 100 },
  });
  const verdict = engine.review(
    [openDecision({ positionSizeUsd: 10 })],
    environment({ config }),
  );
  // The ratio cap does not block it; the minimum does.
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /低于最低要求/);
});

test('★ 向下取整掉到最低名义之下时，上取一档而不是直接拒', () => {
  /*
   * Why this test exists —— 用户的原话：
   *
   *   「⚠ 被风控拒绝：取整后的数量（0.007）价值 $19.47，低于最低要求 $20.00。
   *     仅仅差了 0.53，这是不是模型计算问题？这种系统是否给一定容错帮他补齐？
   *     （不然导致错失机会？）」
   *
   * 那一笔是真实的：ETHUSDT 报 $22.00 名义、价格 2768.18、交易所 `stepSize` 0.001
   * —— `$22 / 2768.18 = 0.007947`，向下取整 **0.007 = $19.47**，差 $0.53 没够到
   * 门槛；而**上取一档 0.008 = $22.15**，只比模型要的多 0.7%。
   *
   * 这个用例把那笔交易原样复现（步长 0.001、价格 2768.18、名义 $22、门槛 $20）。
   * 注意测试默认的 `quantityFor` 步长是 1e-6，**太细**，进位永远不生效 ——
   * 所以这里显式换成 0.001，否则用例会"通过"却什么都没测到。
   */
  const symbol = 'ETHUSDT';
  const price = 2768.18;
  const step = 0.001;
  const config = configWith({
    riskControl: { ...defaultStrategyConfig().riskControl, minPositionSize: 20 },
  });
  const verdict = engine.review(
    [
      openDecision({
        symbol,
        positionSizeUsd: 22,
        /*
         * 止损放宽到 0.5%（2768.18 → 2754.34）：截图里那笔用的是 2764（0.151%），
         * 而**这个仓库另有一条独立的规则**会因此拒绝它（止损距离必须 ≥ 往返成本的
         * 3 倍）—— 那条规则与本次要测的"取整方向"是两件事，混在一起就测不到重点。
         */
        stopLoss: price * 0.995,
        takeProfit: 2833,
      }),
    ],
    environment({
      config,
      snapshots: new Map([[symbol, snapshot(symbol, price)]]),
      quantityFor: (_s, notionalUsd, p) => Math.floor(notionalUsd / p / step) * step,
      quantityUpFor: (_s, q) => (Math.floor(Math.round(q / step) + 1e-9) + 1) * step,
    }),
  );

  assert.equal(
    verdict.approved.length,
    1,
    `这一笔应当被放行，实际被拒的理由：${JSON.stringify(verdict.rejected.map((r) => r.reason))}`,
  );
  const approved = verdict.approved[0]!;
  assert.ok(
    Math.abs(approved.positionSizeUsd - 0.008 * price) < 1e-6,
    `期望上取一档到 0.008（$${(0.008 * price).toFixed(2)}），实际 $${approved.positionSizeUsd.toFixed(2)}`,
  );
  assert.match(
    approved.adjustments.join('；'),
    /上取一档/,
    '进位这件事必须写进 adjustments —— 否则账上多出来的那点名义没有出处',
  );
});

test('★ 向上取一档也会越界时，理由必须说清「不存在合规数量」', () => {
  /*
   * 用户的原话：
   *   「连续两次被风控（同一个币种），AI 好像没有记忆？
   *     头一次知道了低于最低要求 $20.00 为什么第二次还是犯错？」
   *
   * 实盘那一对（周期 #233，两次）：BNBUSDT、报 $21.00、价格 785.34、
   * `stepSize` 0.01、门槛 **$20**（交易所对该标的的最小名义，比配置里的
   * `minPositionSize: 12` 更高）、名义上限 **$21.97**（权益 21.97 × 比例 1）——
   *
   *     向下取整 0.02 → $15.71   < 门槛            ✗
   *     上取一档 0.03 → $23.56   > 名义上限 $21.97  ✗
   *
   * **这个标的在那个账户规模下不存在任何合规数量。**
   *
   * 而原来的理由只有前半句（"取整后低于最低要求"），模型读到的是
   * "再提一点名义就行" —— 它照做了（$21 已经贴着上限），当然还是被拒。
   * **差距不在它的记忆**（拒绝理由是通过执行回执回传给它的），
   * 而在理由里**没有它能采取的行动**。
   *
   * 契约：理由必须说明进位也试过了、越的是哪个界，并给出"这个标的做不了"的结论。
   */
  const symbol = 'BNBUSDT';
  const price = 785.34;
  const step = 0.01;
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      minPositionSize: 20,
      altcoinMaxPositionValueRatio: 1,
    },
  });
  const verdict = engine.review(
    [
      openDecision({
        symbol,
        positionSizeUsd: 21,
        stopLoss: price * 0.99,
        takeProfit: price * 1.03,
      }),
    ],
    environment({
      config,
      account: { equity: 21.97, availableBalance: 21.97, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([[symbol, snapshot(symbol, price)]]),
      quantityFor: (_s, notionalUsd, p) => Math.floor(notionalUsd / p / step) * step,
      quantityUpFor: (_s, q) => (Math.floor(Math.round(q / step) + 1e-9) + 1) * step,
    }),
  );

  assert.equal(verdict.approved.length, 0, '那一笔确实开不出来');
  const reason = verdict.rejected[0]!.reason;
  assert.match(reason, /上一档/, '必须说清"进位也试过了"，否则模型只会继续加大名义');
  assert.match(reason, /会超过/, '必须说清它越的是哪一个界');
  assert.match(reason, /不存在任何合规的数量/, '必须给出"这个标的做不了"的结论，而不是只报前半句');
});

test('shrinks the notional to fit the available margin', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      btcEthMaxLeverage: 10,
      btcEthMaxPositionValueRatio: 50,
      maxMarginUsage: 100,
    },
  });
  // Only 50 USDT of margin is available, at 10x that is 500 USDT of notional.
  const verdict = engine.review(
    [openDecision({ positionSizeUsd: 9_000, leverage: 10 })],
    environment({
      config,
      account: { equity: 1000, availableBalance: 50, marginUsed: 950, positionCount: 0 },
    }),
  );
  assert.equal(verdict.approved.length, 1);
  assert.ok(verdict.approved[0]!.positionSizeUsd <= 500 + 1e-6);
  assert.match(verdict.approved[0]!.adjustments.join(' '), /以适配可用保证金/);
});

test('derives the notional from the stated risk budget', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      btcEthMaxPositionValueRatio: 50,
      maxMarginUsage: 100,
    },
  });
  // Risk 68 USDT with a 680-wide stop (68000→67320) => 0.1 units => 6800 notional.
  const verdict = engine.review(
    [openDecision({ positionSizeUsd: 0, riskUsd: 68, stopLoss: 67_320, takeProfit: 75_000 })],
    environment({
      config,
      account: { equity: 10_000, availableBalance: 10_000, marginUsed: 0, positionCount: 0 },
    }),
  );
  assert.equal(verdict.approved.length, 1);
  assert.match(verdict.approved[0]!.adjustments.join(' '), /按模型给出的风险金额/);
  assert.ok(
    verdict.approved[0]!.positionSizeUsd > 6000,
    `expected ~6800 notional, got ${verdict.approved[0]!.positionSizeUsd}`,
  );
});

/* -------------------------------------------------------------------------- */
/*  Slots and throttles                                                        */
/* -------------------------------------------------------------------------- */

test('refuses a new position once maxPositions is reached', () => {
  const config = configWith({
    riskControl: { ...defaultStrategyConfig().riskControl, maxPositions: 1 },
  });
  const verdict = engine.review(
    [openDecision()],
    environment({ config, account: { equity: 1000, availableBalance: 900, marginUsed: 0, positionCount: 1 } }),
  );
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /已达最大同时持仓数/);
});

test('enforces the per-cycle entry throttle', () => {
  const config = configWith({
    throttle: { ...defaultStrategyConfig().throttle, maxEntriesPerCycle: 1 },
  });
  const verdict = engine.review([openDecision()], environment({ config, entriesThisCycle: 1 }));
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /本周期已开/);
});

test('enforces the hourly entry throttle', () => {
  const config = configWith({
    throttle: { ...defaultStrategyConfig().throttle, maxEntriesPerHour: 2 },
  });
  const verdict = engine.review([openDecision()], environment({ config, entriesLastHour: 2 }));
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /最近一小时内已开/);
});

/* -------------------------------------------------------------------------- */
/*  小时节流必须在【同一批】里也生效（外部 issue #118）                          */
/* -------------------------------------------------------------------------- */

/*
 * ## 缺陷形状
 *
 * `review()` 的 `isOpenAction` 分支只把 `entriesThisCycle` 传下去，
 * **漏了 `entriesLastHour`**：
 *
 * ```ts
 * // 加仓分支（正确）
 * entriesLastHour: env.entriesLastHour + entriesThisCycle,
 * // 开仓分支（漏了）
 * entriesThisCycle,
 * ```
 *
 * 而 `reviewOpen` 的判据读的正是 `env.entriesLastHour`：
 *
 * ```ts
 * if (env.entriesLastHour >= config.throttle.maxEntriesPerHour) { … 拒绝 … }
 * ```
 *
 * 于是**同一批**里的每一笔开仓都读到同一个入口值（调用点给的是数据库里
 * 已记的条数），**本批已经开出去的那些一笔都没算进去** ——
 * 模型可以在一个周期里连开 N 笔，`maxEntriesPerHour` 一次都不拦。
 *
 * ## 为什么这个洞特别要紧
 *
 * `maxEntriesPerCycle` 与 `maxEntriesPerHour` 是**两道**节流：
 * 前者挡"一轮开太多"，后者挡"一小时开太多"。而 `maxEntriesPerCycle`
 * 可以被调大（甚至 0 = 关闭），此时**唯一还在挡的就是小时节流** ——
 * 它不生效等于"这个账户一小时内想开多少开多少"。
 *
 * 而提示词明确告诉模型「加仓与新开仓共用同一批上限（…、节流）」——
 * 它因此以为节流在替它兜底。**它没有。**
 */
test('★★★ 小时节流必须把【同一批里已经开出去的那些】算进去 —— 否则一轮连开 6 笔全放行', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      maxPositions: 20,
      maxMarginUsage: 100,
      minPositionSize: 1,
      btcEthMaxLeverage: 5,
      btcEthMaxPositionValueRatio: 100,
      altcoinMaxLeverage: 5,
      altcoinMaxPositionValueRatio: 100,
    },
    /*
     * 把"每轮"那道放宽到本批放得下（10 > 6），只留"每小时"那道 2 ——
     * 这样唯一能拦住它们的就只有小时节流。
     *
     * ⚠️ **不能用 `maxEntriesPerCycle: 0`**：本项目的判据是
     * `entriesThisCycle >= maxEntriesPerCycle`，而 `0 >= 0` 为真
     * → **每一笔都被拦**，于是测不到小时节流（我第二版就踩了这个）。
     * 在节流字段上 `0` **不是**"关闭"。
     */
    throttle: { ...defaultStrategyConfig().throttle, maxEntriesPerCycle: 10, maxEntriesPerHour: 2 },
  });

  /*
   * 同一批 6 笔开仓（issue #118 实测的"一轮连开 6 笔"）。
   * 每笔都很小、都在限额内，所以**唯一**能拦住它们的只有小时节流。
   *
   * ⚠️ 止损/止盈必须与**入场价 68_000**（`openDecision` 不带 `entryPrice` 时引擎
   * 用的就是这个基准）方向一致、且满足默认的 1:3 盈亏比要求。
   *
   * 我第一版踩了两次：`stopLoss: 0` → "止损无效"；`95/110`（1:2）→ "盈亏比不足"。
   * 两次都是"**因为别的原因失败**"——测试看起来是红的，但它验证的**不是**节流判据。
   * 一个测错东西的红测试比绿的更危险：它会让人以为"这个判据已被覆盖"。
   */
  const batch = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT'].map((symbol) =>
    openDecision({
      symbol,
      positionSizeUsd: 10,
      stopLoss: 67_320,
      takeProfit: 70_040,
    }),
  );

  const verdict = engine.review(
    batch,
    environment({
      config,
      account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
      snapshots: new Map(
        batch.map((d) => [d.symbol, snapshot(d.symbol, 68_000)] as const),
      ),
      entriesThisCycle: 0,
      entriesLastHour: 0,
    }),
  );

  assert.equal(
    verdict.approved.length,
    2,
    `★★★ 小时上限 2 时，同一批最多只能放行 2 笔 —— 实际放行 ${verdict.approved.length} 笔。\n` +
      '    修复前每笔都读到同一个入口值（0），于是 6 笔全放行、零拒绝记录（issue #118）。',
  );
  assert.ok(
    verdict.rejected.some((r) => /最近一小时内已开/.test(r.reason)),
    '★ 被拦下的那些必须留下**拒绝记录** —— 否则操作员看不到"节流生效过"',
  );
});

test('★★ 入口已经有小时计数时，同一批同样要接着数', () => {
  /*
   * 反向守卫：`env.entriesLastHour` 不是 0 时也必须累加本批的量。
   * 只修"入口为 0"那一种情形是不够的 —— 真实调用点给的就是数据库里已记的条数。
   */
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      maxPositions: 20,
      maxMarginUsage: 100,
      minPositionSize: 1,
      btcEthMaxLeverage: 5,
      btcEthMaxPositionValueRatio: 100,
      altcoinMaxLeverage: 5,
      altcoinMaxPositionValueRatio: 100,
    },
    throttle: { ...defaultStrategyConfig().throttle, maxEntriesPerCycle: 10, maxEntriesPerHour: 3 },
  });

  const batch = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'].map((symbol) =>
    openDecision({ symbol, positionSizeUsd: 10, stopLoss: 67_320, takeProfit: 70_040 }),
  );

  const verdict = engine.review(
    batch,
    environment({
      config,
      account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
      snapshots: new Map(
        batch.map((d) => [d.symbol, snapshot(d.symbol, 68_000)] as const),
      ),
      entriesThisCycle: 0,
      /* 一小时内已经开了 2 笔 → 本批只剩 1 个名额。 */
      entriesLastHour: 2,
    }),
  );

  assert.equal(verdict.approved.length, 1, '★★ 入口已 2/3 → 本批只能再放 1 笔');
});

test('★ 每轮节流（maxEntriesPerCycle）的既有行为不变 —— 修复不得动它', () => {
  /*
   * 反向守卫：`entriesThisCycle` 那条路径本来就是对的（它一直在累加），
   * 修 `entriesLastHour` 不能把它带坏。
   */
  const config = configWith({
    throttle: { ...defaultStrategyConfig().throttle, maxEntriesPerCycle: 1, maxEntriesPerHour: 99 },
  });
  const verdict = engine.review([openDecision()], environment({ config, entriesThisCycle: 1 }));
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /本周期已开/);
});

test('a second open in the same batch sees the first one\'s margin consumption', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      btcEthMaxLeverage: 5,
      btcEthMaxPositionValueRatio: 50,
      maxPositions: 5,
      maxMarginUsage: 100,
      minPositionSize: 5,
    },
    throttle: { ...defaultStrategyConfig().throttle, maxEntriesPerCycle: 5, maxEntriesPerHour: 5 },
  });
  // 100 USDT of free margin at 5x supports 500 of notional in total.
  const verdict = engine.review(
    [
      openDecision({ symbol: 'BTCUSDT', positionSizeUsd: 400 }),
      openDecision({ symbol: 'ETHUSDT', positionSizeUsd: 400, stopLoss: 2_400, takeProfit: 2_800 }),
    ],
    environment({
      config,
      account: { equity: 1000, availableBalance: 100, marginUsed: 900, positionCount: 0 },
      snapshots: new Map([
        ['BTCUSDT', snapshot('BTCUSDT', 68_000)],
        ['ETHUSDT', snapshot('ETHUSDT', 2_500)],
      ]),
    }),
  );
  assert.equal(verdict.approved.length, 2);
  const totalNotional = verdict.approved.reduce((sum, d) => sum + d.positionSizeUsd, 0);
  assert.ok(totalNotional <= 500 + 1, `combined notional ${totalNotional} must fit the 500 budget`);
});

/* -------------------------------------------------------------------------- */
/*  Closes                                                                     */
/* -------------------------------------------------------------------------- */

test('blocks a close before the minimum hold time has elapsed', () => {
  const config = configWith({
    throttle: { ...defaultStrategyConfig().throttle, minHoldMinutes: 30 },
  });
  const verdict = engine.review(
    [openDecision({ action: 'close_long' })],
    environment({
      config,
      positions: new Map([['BTCUSDT', position({ openedAt: new Date(Date.now() - 60_000).toISOString() })]]),
    }),
  );
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /未满足最小持仓时间/);
});

test('allows a close once the hold time has elapsed', () => {
  const config = configWith({
    throttle: { ...defaultStrategyConfig().throttle, minHoldMinutes: 30 },
  });
  const verdict = engine.review(
    [openDecision({ action: 'close_long' })],
    environment({
      config,
      positions: new Map([['BTCUSDT', position({ openedAt: new Date(Date.now() - 3_600_000).toISOString() })]]),
    }),
  );
  assert.equal(verdict.approved.length, 1);
});

test('rejects a close for a symbol with no position', () => {
  const verdict = engine.review([openDecision({ action: 'close_short' })], environment());
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /没有可平仓的持仓/);
});

test('executes closes before opens regardless of input order', () => {
  const config = configWith({
    throttle: { ...defaultStrategyConfig().throttle, maxEntriesPerCycle: 1, minHoldMinutes: 0, maxEntriesPerHour: 5 },
  });
  const verdict = engine.review(
    [openDecision({ action: 'open_long' }), openDecision({ action: 'close_long' })],
    environment({ config, positions: new Map([['BTCUSDT', position()]]) }),
  );
  assert.equal(verdict.approved[0]!.action, 'close_long');
});

/* -------------------------------------------------------------------------- */
/*  Drawdown guard                                                             */
/* -------------------------------------------------------------------------- */

test('drawdown guard is inert below its activation threshold', () => {
  const config = defaultStrategyConfig();
  const verdict = shouldCloseForDrawdown(
    position({ peakPnlPercent: 0.5, unrealizedPnlPercent: 0.1 }),
    config,
  );
  assert.equal(verdict.close, false);
});

test('drawdown guard closes once enough of the peak has been given back', () => {
  const config = configWith({
    drawdownGuard: { enabled: true, activationPercent: 1, givebackRatio: 0.5 },
  });
  // Peaked at 4%, now at 1.5% => gave back 62.5% of the peak.
  const verdict = shouldCloseForDrawdown(
    position({ peakPnlPercent: 4, unrealizedPnlPercent: 1.5 }),
    config,
  );
  assert.equal(verdict.close, true);
  assert.match(verdict.reason, /已回吐峰值的/);
});

test('drawdown guard tolerates a small giveback', () => {
  const config = configWith({
    drawdownGuard: { enabled: true, activationPercent: 1, givebackRatio: 0.5 },
  });
  // Peaked at 4%, now at 3% => gave back 25%.
  const verdict = shouldCloseForDrawdown(
    position({ peakPnlPercent: 4, unrealizedPnlPercent: 3 }),
    config,
  );
  assert.equal(verdict.close, false);
});

test('drawdown guard closes a position that peaked then turned negative', () => {
  const config = configWith({
    drawdownGuard: { enabled: true, activationPercent: 1, givebackRatio: 0.5 },
  });
  // 5x 杠杆双边费 0.5% ROE → 有效激活线 2.0%，2× 激活线 = 4.0%，大浮盈 4.5% 转负应平仓保护
  const verdict = shouldCloseForDrawdown(
    position({ peakPnlPercent: 4.5, unrealizedPnlPercent: -0.4 }),
    config,
  );
  assert.equal(verdict.close, true);
});

test('★ 回撤守卫成本感知：高杠杆微幅噪音不激活，且不在扣费必亏线提前砍死小赢家', () => {
  const config = configWith({
    drawdownGuard: { enabled: true, activationPercent: 3, givebackRatio: 0.5 },
  });
  // 18x 杠杆 × 0.10% 双边费 = 1.8% ROE；4× 费用激活底线 = 7.2% ROE（0.40% 真实价差）
  // 场景 1：仅走出 0.20% 价差（3.6% ROE），即便回吐到 1.0% ROE 也不应激活（避免净亏手续费）
  const noise = shouldCloseForDrawdown(
    position({ leverage: 18, peakPnlPercent: 3.6, unrealizedPnlPercent: 1.0 }),
    config,
  );
  assert.equal(noise.close, false, '高杠杆下低于 4× 手续费的噪音波动不应激活回撤守卫');

  // 场景 2：低于有效激活线（peak = 6.0% < 7.2%），回落到 1.5% ROE → 尚未激活，交给止损/保本处理
  const belowActivation = shouldCloseForDrawdown(
    position({ leverage: 18, peakPnlPercent: 6.0, unrealizedPnlPercent: 1.5 }),
    config,
  );
  assert.equal(belowActivation.close, false, '未达有效激活线时不触发回撤强平');

  // 场景 2b（P0 #7 单调性修复）：一旦达有效激活线（peak = 8% ∈ [7.2%, 14.4%)），跌破手续费保本线或转负必须单调平仓
  const monotonicDrop = shouldCloseForDrawdown(
    position({ leverage: 18, peakPnlPercent: 8.0, unrealizedPnlPercent: 1.5 }),
    config,
  );
  assert.equal(monotonicDrop.close, true, '激活后跌破手续费保本线不得非单调逃逸');

  // 场景 3：peak = 9%，回吐 60% 至 3.6% ROE（高于保本线 2.16%）→ 锁定净盈利
  const netProfitLock = shouldCloseForDrawdown(
    position({ leverage: 18, peakPnlPercent: 9.0, unrealizedPnlPercent: 3.6 }),
    config,
  );
  assert.equal(netProfitLock.close, true, '高于手续费保本线的回吐应正常落袋净盈利');

  // 场景 4：大浮盈（peak = 16% ≥ 2×7.2%）跌破保本线到 1.0% → 触发大浮盈保护
  const bigPeakReversal = shouldCloseForDrawdown(
    position({ leverage: 18, peakPnlPercent: 16.0, unrealizedPnlPercent: 1.0 }),
    config,
  );
  assert.equal(bigPeakReversal.close, true, '大浮盈回吐至保本线下方必须触发保护');
});

test('★ 风控 §9 保证金耗尽时直接报保证金上限，不误报为 §9b 仓位太小（单笔风险 $0.00）', () => {
  const prev = process.env.AQ_ENFORCE_RISK_BUDGET;
  process.env.AQ_ENFORCE_RISK_BUDGET = 'true';
  try {
    const engine = new RiskEngine();
    const config = configWith({
      riskControl: {
        ...defaultStrategyConfig().riskControl,
        maxMarginUsage: 60,
        riskPerTradePercent: 2,
      },
    });
    const fullMarginEnv = environment({
      config,
      account: { equity: 1000, availableBalance: 400, marginUsed: 600, positionCount: 2 },
    });
    const verdict = engine.review([openDecision()], fullMarginEnv);
    assert.equal(verdict.approved.length, 0);
    assert.match(verdict.rejected[0]!.reason, /保证金占用已达上限/);
    assert.doesNotMatch(verdict.rejected[0]!.reason, /仓位太小/);

    // 剩余保证金极少（仅剩 $5，不足以支撑风险预算）时，报错明确指出是保证金受限
    const tightMarginEnv = environment({
      config,
      account: { equity: 1000, availableBalance: 400, marginUsed: 595, positionCount: 2 },
    });
    const tightVerdict = engine.review([openDecision()], tightMarginEnv);
    assert.equal(tightVerdict.approved.length, 0);
    assert.match(tightVerdict.rejected[0]!.reason, /剩余可用保证金不足/);
  } finally {
    if (prev === undefined) delete process.env.AQ_ENFORCE_RISK_BUDGET;
    else process.env.AQ_ENFORCE_RISK_BUDGET = prev;
  }
});

test('★ M1.3 限价入场防穿透止损：当前市价已穿越止损位或立即成交缓冲不足时直接拒单', () => {
  const engine = new RiskEngine();
  // 空头限价单：挂单价 0.096，止损 0.0987，但当前市价已涨到 0.0988（穿越止损）
  const envCrossed = environment({
    snapshots: new Map([['LISTAUSDT', snapshot('LISTAUSDT', 0.0988)]]),
  });
  const crossedVerdict = engine.review(
    [
      openDecision({
        symbol: 'LISTAUSDT',
        action: 'open_short',
        entryType: 'limit',
        limitPrice: 0.096,
        stopLoss: 0.0987,
        takeProfit: 0.087,
      }),
    ],
    envCrossed,
  );
  assert.equal(crossedVerdict.approved.length, 0);
  assert.match(crossedVerdict.rejected[0]!.reason, /限价空单止损已失效/);

  // 立即成交型限价多单：挂单价 68200 >= 市价 68000，止损 67950 距挂单价 >0.3%，但距市价仅 0.07% < 0.30%
  const envThinBuffer = environment({
    snapshots: new Map([['BTCUSDT', snapshot('BTCUSDT', 68_000)]]),
  });
  const thinVerdict = engine.review(
    [
      openDecision({
        symbol: 'BTCUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 68_250,
        stopLoss: 67_950,
        takeProfit: 70_000,
      }),
    ],
    envThinBuffer,
  );
  assert.equal(thinVerdict.approved.length, 0);
  assert.match(thinVerdict.rejected[0]!.reason, /立即成交型限价单止损缓冲不足/);
});

/* -------------------------------------------------------------------------- */
/*  Circuit breakers                                                           */
/* -------------------------------------------------------------------------- */

test('total-drawdown breaker blocks new entries below the high-water mark', () => {
  const config = configWith({
    circuitBreaker: { ...defaultStrategyConfig().circuitBreaker, maxTotalDrawdownPercent: 10 },
  });
  const verdict = checkCircuitBreakers(config, 850, { dailyRealizedPnl: 0, highWaterEquity: 1000 });
  assert.equal(verdict.blocked, true);
  assert.match(verdict.reason, /总回撤熔断/);
});

test('daily-loss breaker blocks once the day\'s realised loss is too large', () => {
  const config = configWith({
    circuitBreaker: { ...defaultStrategyConfig().circuitBreaker, maxDailyLossPercent: 3 },
  });
  const verdict = checkCircuitBreakers(config, 1000, { dailyRealizedPnl: -40, highWaterEquity: 1000 });
  assert.equal(verdict.blocked, true);
  assert.match(verdict.reason, /单日亏损熔断/);
});

test('breakers stay clear when neither condition is met', () => {
  const config = defaultStrategyConfig();
  const verdict = checkCircuitBreakers(config, 1010, { dailyRealizedPnl: 5, highWaterEquity: 1000 });
  assert.equal(verdict.blocked, false);
  assert.equal(verdict.kind, 'none');
});

test('★ 两种熔断必须报告不同的 kind —— 它们的解除方式完全不同', () => {
  /*
   * 实测代价：一个被**总回撤**熔断的机器人，连续 15 个周期每一轮都在
   * `executionLog` 里写着「熔断按单日结算，跨过零点后自动恢复」。
   *
   * 而总回撤熔断**没有"按日"这个概念** —— 它比较的是历史最高水位与当前权益，
   * 要等权益涨回门槛以内才解除。**空仓时权益不会自己变化，所以它永远不会恢复。**
   *
   * 那句错误的信息会让操作员**安心地不去处理**。所以判定结果必须能区分两者，
   * 调用方才有机会给出正确的解除条件。
   */
  const config = configWith({
    circuitBreaker: {
      ...defaultStrategyConfig().circuitBreaker,
      maxTotalDrawdownPercent: 20,
      maxDailyLossPercent: 5,
    },
  });

  // 总回撤：权益较峰值跌了 21%，但当日没有已实现亏损
  const total = checkCircuitBreakers(config, 790, { dailyRealizedPnl: 0, highWaterEquity: 1000 });
  assert.equal(total.blocked, true);
  assert.equal(total.kind, 'total_drawdown');

  // 单日亏损：距峰值只有 1%（没触发总回撤），但当日已实现亏损 6%
  const daily = checkCircuitBreakers(config, 990, { dailyRealizedPnl: -60, highWaterEquity: 1000 });
  assert.equal(daily.blocked, true);
  assert.equal(daily.kind, 'daily_loss');

  /*
   * ★ 关键断言：两者**必须不同**。如果哪天有人把 kind 合并成一个，
   * 或者调用方又退回用 `blocked` 这一个布尔值去决定文案，
   * 「跨过零点后自动恢复」那句错话就会回来。
   */
  assert.notEqual(total.kind, daily.kind);
});

/* -------------------------------------------------------------------------- */
/*  adjust_protection                                                          */
/* -------------------------------------------------------------------------- */

/**
 * 「调整保护位」这个动作在一段时间里是**结构性缺失**的：模型只能开或平，
 * 止损止盈在开仓那一刻定死，之后只有代码里那个固定阈值的回撤守卫能动它。
 * 用户的原话是「没有动态加仓、减仓、调整」——这是"调整"那一半。
 *
 * 这些用例钉住的是**它不能变成新的伤害来源**：调保护位不占保证金、不改数量，
 * 看起来无害，但它能把止损移到错误的一侧（等于立刻市价平仓）、
 * 或者移到贴脸的位置（下一根 K 线就扫掉，结局由噪音决定）。
 */
function adjustDecision(overrides: Partial<Decision> = {}): Decision {
  return {
    symbol: 'BTCUSDT',
    action: 'adjust_protection',
    leverage: 5,
    positionSizeUsd: 690,
    stopLoss: 67_000,
    takeProfit: null,
    confidence: 70,
    riskUsd: 10,
    reasoning: '把止损提到成本附近',
reducePercent: null,
reduceQuantity: null,
    setupScore: null,
    setupScoreBasis: '',
    adjustments: [],
    ...overrides,
  };
}

test('adjust_protection：把多头止损往上移会被放行', () => {
  const env = environment({
    positions: new Map([['BTCUSDT', position({ side: 'long', stopLoss: 64_000 })]]),
  });
  /* 现价 68,000（`environment` 的默认快照）：移到 67,000 是收紧保护。 */
  const verdict = engine.review([adjustDecision({ stopLoss: 67_000 })], env);
  assert.equal(verdict.approved.length, 1, `应当放行，实际：${JSON.stringify(verdict.rejected)}`);
  assert.equal(verdict.approved[0]!.stopLoss, 67_000);
});

test('adjust_protection：把多头止损往下移会被拒 —— 那是主动扩大风险', () => {
  const env = environment({
    positions: new Map([['BTCUSDT', position({ side: 'long', stopLoss: 66_000 })]]),
  });
  const verdict = engine.review([adjustDecision({ stopLoss: 65_000 })], env);
  assert.equal(verdict.approved.length, 0, '往下移止损必须被拒');
  assert.match(verdict.rejected[0]!.reason, /只能往上移/);
});

test('adjust_protection：止损放到现价之上会被拒 —— 那等于立刻市价平仓', () => {
  const env = environment({
    positions: new Map([['BTCUSDT', position({ side: 'long', stopLoss: 60_000 })]]),
  });
  /* 现价 68,000；止损 69,000 在多头上意味着"一碰就平"。 */
  const verdict = engine.review([adjustDecision({ stopLoss: 69_000 })], env);
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /必须在现价/);
});

test('adjust_protection：止损贴得太近会被拒 —— 与开仓用同一把尺子', () => {
  /*
   * 往返成本默认 0.10%（fallback）、minStopLossFeeMultiple 默认 3
   * ⇒ 最小止损距离 0.30%。现价 68,000 的 0.1% 是 68 点，会低于门槛。
   */
  const env = environment({
    positions: new Map([['BTCUSDT', position({ side: 'long', stopLoss: 60_000 })]]),
  });
  const verdict = engine.review([adjustDecision({ stopLoss: 67_950 })], env);
  assert.equal(verdict.approved.length, 0, '贴脸的止损必须被拒');
  assert.match(verdict.rejected[0]!.reason, /往返成本/);
});

test('adjust_protection：空头的方向判断是镜像的', () => {
  const env = environment({
    positions: new Map([
      ['BTCUSDT', position({ side: 'short', entryPrice: 68_000, stopLoss: 72_000 })],
    ]),
  });
  /* 空头止损往下移是收紧保护 —— 放行。 */
  const ok = engine.review([adjustDecision({ stopLoss: 69_000 })], env);
  assert.equal(ok.approved.length, 1, `空头往下移应当放行：${JSON.stringify(ok.rejected)}`);

  /* 空头止损放到现价之下 —— 一碰就平，拒绝。 */
  const bad = engine.review([adjustDecision({ stopLoss: 67_000 })], env);
  assert.equal(bad.approved.length, 0);
  assert.match(bad.rejected[0]!.reason, /必须在现价/);
});

test('adjust_protection：没有持仓时被拒', () => {
  const env = environment({ positions: new Map() });
  const verdict = engine.review([adjustDecision()], env);
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /没有持仓/);
});

test('adjust_protection：两个价位都不给会被拒 —— 那是没有内容的动作', () => {
  const env = environment({
    positions: new Map([['BTCUSDT', position()]]),
  });
  const verdict = engine.review([adjustDecision({ stopLoss: null, takeProfit: null })], env);
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /都没给/);
});

test('adjust_protection 在开仓之前执行 —— 先弄安全，再冒险', () => {
  /*
   * 顺序不是风格问题：如果开仓先跑，这一轮的资金与额度可能被新仓吃掉，
   * 而那个该保护的老仓位一直裸着。
   */
  const env = environment({
    positions: new Map([['BTCUSDT', position({ side: 'long', stopLoss: 64_000 })]]),
  });
  const verdict = engine.review(
    [openDecision({ symbol: 'BTCUSDT', stopLoss: 64_000 }), adjustDecision({ stopLoss: 67_000 })],
    env,
  );
  assert.ok(verdict.approved.length >= 1);
  assert.equal(
    verdict.approved[0]!.action,
    'adjust_protection',
    `调保护位必须排在开仓之前，实际顺序：${verdict.approved.map((d) => d.action).join('、')}`,
  );
});


/* -------------------------------------------------------------------------- */
/*  add_to_position / reduce_position                                          */
/* -------------------------------------------------------------------------- */

/**
 * 用户的原话是「没有动态加仓、减仓、调整」。
 * 这些用例钉的是**它们不能变成新的伤害来源**。
 *
 * 加仓的独特风险是"敞口变大而保护没跟上"，
 * 减仓的独特风险是"减完之后剩下一个既挂不了保护单也减不动的残仓"。
 */
function addDecision(overrides: Partial<Decision> = {}): Decision {
  return {
    symbol: 'BTCUSDT',
    action: 'add_to_position',
    leverage: 5,
    positionSizeUsd: 100,
    /*
     * 现价 68,000（`environment` 的默认快照）：止损距 2,000、止盈距 6,000
     * ⇒ **盈亏比 1:3**，恰好是默认门槛。差一点就会被风控正确拒掉。
     */
    stopLoss: 66_000,
    takeProfit: 74_000,
    /* 默认 minConfidence 是 75 —— 用例填低了会被风控正确拒掉。 */
    confidence: 85,
    riskUsd: 10,
    reducePercent: null,
    reduceQuantity: null,
    reasoning: '结构仍成立，加一点',
    setupScore: null,
    setupScoreBasis: '',
    adjustments: [],
    ...overrides,
  };
}

function reduceDecision(overrides: Partial<Decision> = {}): Decision {
  return {
    symbol: 'BTCUSDT',
    action: 'reduce_position',
    leverage: 5,
    positionSizeUsd: 0,
    stopLoss: null,
    takeProfit: null,
    confidence: 60,
    riskUsd: 0,
    reducePercent: 50,
    reduceQuantity: null,
    reasoning: '先落袋一半',
    setupScore: null,
    setupScoreBasis: '',
    adjustments: [],
    ...overrides,
  };
}

/** 现价 68,000（`environment` 的默认快照），持仓 0.01 BTC ≈ $680。 */
function withPosition(overrides: Partial<PositionView> = {}): RiskEnvironment {
  return environment({
    positions: new Map([['BTCUSDT', position({ side: 'long', ...overrides })]]),
  });
}

test('加仓：同向、额度足够时放行，且 action 保持为 add_to_position', () => {
  const verdict = engine.review([addDecision({ positionSizeUsd: 50 })], withPosition());
  assert.equal(verdict.approved.length, 1, `应当放行：${JSON.stringify(verdict.rejected)}`);
  /*
   * **action 必须保持 add_to_position。**
   *
   * `reviewAdd` 内部借用了 `reviewOpen` 的判据，而它会返回一个 action 被改成
   * `open_long` 的 decision。忘了改回去的话，执行层会把它当**新开仓**处理 ——
   * 那个标的已经有仓了，本地会插入第二行持仓，账目从此错位。
   */
  assert.equal(verdict.approved[0]!.action, 'add_to_position');
});

test('加仓：没有持仓时被拒 —— 那应该用 open_long', () => {
  const verdict = engine.review([addDecision()], environment({ positions: new Map() }));
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /没有持仓/);
});

test('加仓：与新开仓共享同一批上限（保证金不足时被拒）', () => {
  /*
   * 这是加仓最容易漏的一条：它看起来"只是加一点"，但占用的是同一份保证金预算。
   * 用一个大到必然超出预算的名义值来验证。
   */
  const verdict = engine.review([addDecision({ positionSizeUsd: 999_999 })], withPosition());
  /* 会被削到上限而不是直接拒绝 —— 两种都行，但**不能原样放行**。 */
  if (verdict.approved.length > 0) {
    assert.ok(
      verdict.approved[0]!.positionSizeUsd < 999_999,
      '超出额度的加仓必须被削，不能原样通过',
    );
  }
});

test('加仓：持仓数已满时仍然放行 —— 它不占新的仓位名额', () => {
  /*
   * `account.positionCount` 已达 `maxPositions`，但这笔加仓用的是**已有的名额**。
   * `reviewAdd` 把 positionCount 减 1 再交给 reviewOpen 就是为了这个。
   * 不这么做的话，持满仓位的机器人永远加不了仓。
   */
  const env = environment({
    config: configWith({ riskControl: { ...defaultStrategyConfig().riskControl, maxPositions: 1 } }),
    account: { equity: 1000, availableBalance: 900, marginUsed: 200, positionCount: 1 },
    positions: new Map([['BTCUSDT', position({ side: 'long' })]]),
  });
  const verdict = engine.review([addDecision({ positionSizeUsd: 30 })], env);
  assert.equal(
    verdict.approved.length,
    1,
    `持满名额时加仓不该被"最大持仓数"挡住：${JSON.stringify(verdict.rejected)}`,
  );
});

/* -------------------------------------------------------------------------- */
/*  加仓/减仓不得绕过保护位棘轮与保证金口径（2026-11-10 修复）                  */
/* -------------------------------------------------------------------------- */

/** 关掉盈亏比门槛，让兜底止损/止盈的组合不会因恰好 1:3 的浮点误差被拒 —— 被测的不是它。 */
function addEnv(
  positionOverrides: Partial<PositionView> = {},
  riskOverrides: Partial<StrategyConfig['riskControl']> = {},
  account: RiskEnvironment['account'] = { equity: 1000, availableBalance: 900, marginUsed: 0, positionCount: 1 },
): RiskEnvironment {
  return environment({
    config: configWith({
      riskControl: { ...defaultStrategyConfig().riskControl, minRiskRewardRatio: 0, ...riskOverrides },
    }),
    account,
    positions: new Map([['BTCUSDT', position({ side: 'long', ...positionOverrides })]]),
  });
}

test('★ 加仓：模型没给止损时不得用兜底止损放松已上移的止损（#16）', () => {
  /*
   * 现价 68,000，持仓止损已上移到 67,500。兜底 2.5% ⇒ 66,300（更宽）。
   * 修复前 reviewOpen 的兜底值原样带出，执行层 `decision.stopLoss ?? local` 永远取不到旧值。
   */
  const verdict = engine.review(
    [addDecision({ positionSizeUsd: 50, stopLoss: null, takeProfit: null })],
    addEnv({ stopLoss: 67_500, takeProfit: 72_000 }),
  );
  assert.equal(verdict.approved.length, 1, JSON.stringify(verdict.rejected));
  assert.equal(verdict.approved[0]!.stopLoss, 67_500, '止损只能保持或收紧，不能被兜底值放松');
  assert.equal(verdict.approved[0]!.takeProfit, 72_000, '没给止盈时沿用持仓原止盈');
});

test('★ 加仓：模型显式给出更宽的止损时，保留现有止损（棘轮）', () => {
  const verdict = engine.review(
    [addDecision({ positionSizeUsd: 50, stopLoss: 66_000, takeProfit: 74_000 })],
    addEnv({ stopLoss: 67_000 }),
  );
  assert.equal(verdict.approved.length, 1, JSON.stringify(verdict.rejected));
  assert.equal(verdict.approved[0]!.stopLoss, 67_000);
  assert.equal(verdict.approved[0]!.takeProfit, 74_000, '模型给的止盈照常采用');
  assert.ok(verdict.approved[0]!.adjustments.some((a) => /不放松止损/.test(a)));
});

test('加仓：模型给出更紧的止损照常采用；持仓没有止损时仍按兜底补', () => {
  const tighter = engine.review(
    [addDecision({ positionSizeUsd: 50, stopLoss: 67_200, takeProfit: 74_000 })],
    addEnv({ stopLoss: 66_000 }),
  );
  assert.equal(tighter.approved.length, 1, JSON.stringify(tighter.rejected));
  assert.equal(tighter.approved[0]!.stopLoss, 67_200);

  const bare = engine.review(
    [addDecision({ positionSizeUsd: 50, stopLoss: null, takeProfit: null })],
    addEnv({ stopLoss: null, takeProfit: null }),
  );
  assert.equal(bare.approved.length, 1, JSON.stringify(bare.rejected));
  assert.ok((bare.approved[0]!.stopLoss ?? 0) > 0 && bare.approved[0]!.stopLoss! < 68_000, '裸仓位仍要补兜底止损');
});

test('★ 加仓：保证金按持仓的真实杠杆算，不按模型写的杠杆（#18）', () => {
  /*
   * 持仓 5x，模型写 50x。可用余额只有 $20：
   *   修复前按 50x ⇒ $300 只要 $6 保证金，原样放行；
   *   修复后按 5x ⇒ 最多 $20 × 5 = $100。
   */
  const verdict = engine.review(
    [addDecision({ positionSizeUsd: 300, leverage: 50 })],
    addEnv(
      { leverage: 5 },
      { btcEthMaxLeverage: 50 },
      { equity: 1000, availableBalance: 20, marginUsed: 0, positionCount: 1 },
    ),
  );
  assert.equal(verdict.approved.length, 1, JSON.stringify(verdict.rejected));
  assert.equal(verdict.approved[0]!.leverage, 5, '加仓的杠杆必须是持仓杠杆');
  assert.ok(
    verdict.approved[0]!.positionSizeUsd <= 100 + 1e-6,
    `按 5x 算保证金，名义不能超过 $100，实际 ${verdict.approved[0]!.positionSizeUsd}`,
  );
});

test('★ 减仓：附带的更宽止损被丢弃，不绕过棘轮（#15）', () => {
  const verdict = engine.review(
    [reduceDecision({ stopLoss: 60_000 })],
    withPosition({ stopLoss: 64_000 }),
  );
  assert.equal(verdict.approved.length, 1, JSON.stringify(verdict.rejected));
  assert.equal(verdict.approved[0]!.stopLoss, null, 'null = 执行层沿用持仓原止损');
  assert.ok(verdict.approved[0]!.adjustments.some((a) => /未采用/.test(a)));
});

test('★ 减仓：附带的止损/止盈在现价错误一侧时被丢弃，而不是让剩余仓位被整个平掉（#15）', () => {
  const verdict = engine.review(
    [reduceDecision({ stopLoss: 69_000, takeProfit: 67_000 })],
    withPosition({ stopLoss: 64_000 }),
  );
  assert.equal(verdict.approved.length, 1, '减仓本身只降风险，不因保护位不合格被拒');
  assert.equal(verdict.approved[0]!.stopLoss, null);
  assert.equal(verdict.approved[0]!.takeProfit, null);
});

test('减仓：附带的合格且更紧的止损照常采用', () => {
  const verdict = engine.review(
    [reduceDecision({ stopLoss: 66_000, takeProfit: 72_000 })],
    withPosition({ stopLoss: 64_000 }),
  );
  assert.equal(verdict.approved.length, 1, JSON.stringify(verdict.rejected));
  assert.equal(verdict.approved[0]!.stopLoss, 66_000);
  assert.equal(verdict.approved[0]!.takeProfit, 72_000);
});

/* -------------------------------------------------------------------------- */
/*  同标的重入（含 pending）                                                   */
/* -------------------------------------------------------------------------- */

/*
 * ⚠️ **下面五条是一组负向校准**，对应 P1「同一标的可以开出第二笔入场」。
 *
 * 核对过的证据链（2026-10-17，行号以修改前为准）：
 *   · `strategy/parser.ts` 只在**已成交持仓**存在时拒 open，`pending` 不在
 *     `openPositions` 里（它只用于撤单豁免）；
 *   · `risk/engine.ts` 原来只比 `account.positionCount`，全文没有同标的重入判据；
 *   · `autoTrader.submitLimitEntry` 无条件插一行 `status='pending'`；
 *   · 唯一索引只覆盖 `WHERE status='open'`（`schema.ts`）。
 *
 * 所以校准必须同时覆盖"已有 open""已有 pending"与"同一批重复提案"，
 * 并证明**没有误伤**不同标的、也没有把"平仓后重开"一起锁死。
 */

test('★ 同标的重入①：已有 open 时，再开同一标的必须被拒', () => {
  const verdict = engine.review(
    [openDecision()],
    environment({
      /* 真实场景里有一条 open 行，positionCount 自然 ≥ 1。 */
      account: { equity: 1000, availableBalance: 900, marginUsed: 136, positionCount: 1 },
      positions: new Map([['BTCUSDT', position({ side: 'long' })]]),
    }),
  );
  assert.equal(verdict.approved.length, 0, '已有持仓时不该再放行第二笔入场');
  assert.match(verdict.rejected[0]!.reason, /同标的重入被拒/);
  assert.match(verdict.rejected[0]!.reason, /已有多头持仓/);
});

test('★ 同标的重入②：只有 pending 挂单（没有持仓）时，再开同一标的必须被拒', () => {
  /*
   * 这正是真实触发链的形态：`positions` 是空的（挂单不是持仓），
   * `positionCount` 因为挂单也占名额所以是 1 —— 但 `maxPositions` 默认 3，
   * 所以"持仓数"那一条拦不住它，必须靠 `pendingSymbols`。
   */
  const verdict = engine.review(
    [openDecision()],
    environment({
      account: { equity: 1000, availableBalance: 900, marginUsed: 100, positionCount: 1 },
      positions: new Map(),
      pendingSymbols: new Set(['BTCUSDT']),
    }),
  );
  assert.equal(verdict.approved.length, 0, '已有 pending 挂单时不该再放行第二笔入场');
  assert.match(verdict.rejected[0]!.reason, /同标的重入被拒/);
  assert.match(verdict.rejected[0]!.reason, /未成交的限价入场单/);
  /* 理由里要给出下一步动作 —— 运维与模型都能据此处理，而不是只看到"不允许"。 */
  assert.match(verdict.rejected[0]!.reason, /cancel_pending/);
});

test('★★★ 同标的重入②b：同轮先 cancel_pending 再 open 同一标的（挂单改价/改市价）必须放行并释放名额', () => {
  /*
   * 实盘回归（#21 Cycle #4）：模型看到旧限价挂单久未成交，同轮先发 cancel_pending
   * 再发 open_long/open_short 改价进场。ordered 已保证撤单排在最前执行，rollingPending
   * 必须同步删掉该标的并释放 positionCount 名额，避免旧单撤了、新单又被误杀导致踏空。
   */
  const verdict = engine.review(
    [
      openDecision({
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 67_500,
        stopLoss: 66_500,
        takeProfit: 71_000,
      }),
      openDecision({ action: 'cancel_pending' }),
    ],
    environment({
      config: configWith({
        riskControl: { ...defaultStrategyConfig().riskControl, maxPositions: 1 },
      }),
      account: { equity: 1000, availableBalance: 900, marginUsed: 100, positionCount: 1 },
      positions: new Map(),
      pendingSymbols: new Set(['BTCUSDT']),
    }),
  );
  assert.equal(verdict.rejected.length, 0, `同轮撤旧开新不应被拒：${JSON.stringify(verdict.rejected)}`);
  assert.equal(verdict.approved.length, 2, '撤单与新开仓必须同时放行');
  assert.equal(verdict.approved[0]!.action, 'cancel_pending', '撤单必须排在开仓之前执行');
  assert.equal(verdict.approved[1]!.action, 'open_long');
});

test('★ 同标的重入③：不同标的照原样放行 —— 这条判据不能误伤正常的分散开仓', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      btcEthMaxPositionValueRatio: 50,
      maxPositions: 5,
    },
    throttle: { ...defaultStrategyConfig().throttle, maxEntriesPerCycle: 5, maxEntriesPerHour: 5 },
  });
  const env = environment({
    config,
    /* 另一个标的正挂着单 —— 只要不是本笔的标的，就不该有任何影响。 */
    pendingSymbols: new Set(['SOLUSDT']),
    snapshots: new Map([
      ['BTCUSDT', snapshot('BTCUSDT', 68_000)],
      ['ETHUSDT', snapshot('ETHUSDT', 2_500)],
    ]),
  });
  const verdict = engine.review(
    [
      openDecision({
        symbol: 'ETHUSDT',
        stopLoss: 2_400,
        takeProfit: 2_800,
        positionSizeUsd: 400,
      }),
    ],
    env,
  );
  assert.equal(
    verdict.approved.length,
    1,
    `不同标的必须照原样放行：${JSON.stringify(verdict.rejected)}`,
  );
});

test('★ 同标的重入④：平仓之后同标的再开必须放行 —— 去重不能变成"永远不能重开"', () => {
  /* 第一步：平掉 BTCUSDT（这时它确实有持仓，平仓只降低风险）。 */
  const closed = engine.review(
    [openDecision({ action: 'close_long' })],
    environment({
      positions: new Map([['BTCUSDT', position({ side: 'long' })]]),
      account: { equity: 1000, availableBalance: 900, marginUsed: 136, positionCount: 1 },
    }),
  );
  assert.equal(closed.approved.length, 1, `平仓不该被拦：${JSON.stringify(closed.rejected)}`);

  /* 第二步：账上已经没有该标的持仓、也没有挂单 —— 重新开仓必须放行。 */
  const reopened = engine.review(
    [openDecision()],
    environment({
      account: { equity: 1000, availableBalance: 900, marginUsed: 0, positionCount: 0 },
    }),
  );
  assert.equal(
    reopened.approved.length,
    1,
    `平仓后重开必须放行：${JSON.stringify(reopened.rejected)}`,
  );
});

test('★ 同标的重入⑤：同一批里对同一标的提两次 open，第二笔必须被拒', () => {
  /*
   * `env.positions` 是进入本批之前的快照，不会因为第一笔刚放行就更新 ——
   * 所以这一条只能靠 `reviewOpen` 的 `reservedSymbols`（本批已放行集合）。
   * 不拦的话，执行层会收到两笔同标的开仓，最终同样撞唯一索引。
   */
  const verdict = engine.review([openDecision(), openDecision()], environment());
  assert.equal(
    verdict.approved.length,
    1,
    `同一批里同标的只允许一笔：${JSON.stringify(verdict.rejected)}`,
  );
  assert.equal(verdict.rejected.length, 1);
  assert.match(verdict.rejected[0]!.reason, /本批次里已经放行过一笔开仓/);
});

test('减仓：给出比例时放行，并把要减的名义算出来', () => {
  const verdict = engine.review([reduceDecision({ reducePercent: 50 })], withPosition());
  assert.equal(verdict.approved.length, 1, `应当放行：${JSON.stringify(verdict.rejected)}`);
  const size = verdict.approved[0]!.positionSizeUsd;
  /* 持仓 0.01 × 50% × 68,000 = 340 */
  assert.ok(Math.abs(size - 340) < 1, `要减的名义应当约 340，实际 ${size}`);
});

test('减仓：比例达到 100% 被拒 —— 那应该用 close_long', () => {
  const verdict = engine.review([reduceDecision({ reducePercent: 100 })], withPosition());
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /close_long|close_short|100%/);
});

test('减仓：两个字段都不给时被拒，且说清该给什么', () => {
  const verdict = engine.review(
    [reduceDecision({ reducePercent: null, reduceQuantity: null })],
    withPosition(),
  );
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /reduce_percent|reduce_quantity/);
});

test('减仓：减完只剩残仓（低于最小下单量）时被拒', () => {
  /*
   * 那会让剩下的那半既挂不了保护单也减不动 —— 只能靠全部平掉来收拾。
   * 与其让操作员事后发现，不如当场拒绝并说清。
   */
  const env = environment({
    positions: new Map([['BTCUSDT', position({ side: 'long', quantity: 0.001 })]]),
    /* 最小名义 5，现价 68,000 ⇒ 最小数量 ≈ 0.0000735；减 99% 之后剩 0.00001。 */
    minNotionalOf: () => 5,
  });
  const verdict = engine.review([reduceDecision({ reducePercent: 99 })], env);
  assert.equal(verdict.approved.length, 0, '残仓必须被拒绝');
  assert.match(verdict.rejected[0]!.reason, /最小下单量|残仓/);
});

test('减仓：没有持仓时被拒', () => {
  const verdict = engine.review([reduceDecision()], environment({ positions: new Map() }));
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /没有持仓/);
});

/* -------------------------------------------------------------------------- */
/*  限价入场：盈亏比与方向校验都要按「挂单价」                                    */
/* -------------------------------------------------------------------------- */

test('★ 限价单的盈亏比要按挂单价算 —— 按市价算会把它误杀', () => {
  /*
   * ## 这条用的是生产上的真实数字（`#116`，2026-09-21 20:47 UTC）
   *
   *     模型提的：open_long BNBUSDT  entry_type=limit  limit_price=800.5
   *               止损 793.5   止盈 821.5
   *     实际结果：rejected — 盈亏比 1:1.82 低于要求的 1:3
   *
   * 而按挂单价算，它是 **1:3.00** —— 刚好达标：
   *
   *     (821.5 - 800.5) / (800.5 - 793.5) = 21.0 / 7.0 = 3.00
   *
   * **模型做对了，而风控用错了参考价** —— 于是**限价入场这条链路自上线以来
   * 一次都没成功过**：每一次都被这条判据拦下，而拦它的理由是基于一个这笔交易
   * 根本不会成交的价位算出来的。
   */
  const symbol = 'BNBUSDT';
  const env = environment({
    snapshots: new Map([[symbol, snapshot(symbol, 803.4)]]), // 当前市价
    config: configWith({
      riskControl: {
        ...defaultStrategyConfig().riskControl,
        minRiskRewardRatio: 3,
        minStopLossFeeMultiple: 0, // 这一条测的是盈亏比，手续费门槛另行关闭
      },
    }),
  });

  const limitOrder = openDecision({
    symbol,
    action: 'open_long',
    entryType: 'limit',
    limitPrice: 800.5,
    stopLoss: 793.5,
    takeProfit: 821.5,
    positionSizeUsd: 60,
    leverage: 3,
  });

  const approved = engine.review([limitOrder], env);
  assert.equal(
    approved.rejected.length,
    0,
    `★ 按挂单价 800.5 算盈亏比是 1:3.00（刚好达标），不该被拒。实际理由：${approved.rejected[0]?.reason ?? '（无）'}`,
  );

  /*
   * 反面：**同一个单，如果按市价算就该被拒** —— 那证明判据真的变了参考价，
   * 而不是"阈值被放松了"。
   */
  const asMarket = engine.review([{ ...limitOrder, entryType: 'market', limitPrice: null }], env);
  assert.equal(asMarket.approved.length, 0, '按市价 803.4 算的话，这个单确实不达标 —— 那正是原来的误杀');
  assert.match(asMarket.rejected[0]!.reason, /盈亏比/, '拒绝理由应当还是盈亏比');
});

test('★ 裁决必须带上算好的数量 —— 下单路径不许再自己算一遍', () => {
  /*
   * 数量原来由**两条路径各算一次**：引擎第 12 步算一遍（校验最低名义、写进
   * `adjustments`），下单路径再拿 `positionSizeUsd` 除以价格算一遍。
   * 两处口径一旦不同就分叉 —— 实测三次真实失败：引擎按市价放行、下单按挂单价
   * 取整，`0.275 × 72.55 = 19.9513 < 20`，整笔被交易所拒绝，白丢一次机会。
   *
   * 所以引擎必须把数量一起交出来（`Decision.quantity`），下单路径直接用它。
   * 这条用例守的是"那个字段真的被填了" —— 它一消失，两条路径就又各算各的。
   */
  const verdict = engine.review(
    [
      openDecision({
        symbol: 'BTCUSDT',
        action: 'open_long',
        positionSizeUsd: 100,
        leverage: 3,
        stopLoss: 66_000,
        /* 入场 68000：跌 2000 / 涨 6000 = 1:3 —— 满足 `minRiskRewardRatio` 的前置条件。 */
        takeProfit: 74_000,
      }),
    ],
    environment(),
  );

  assert.equal(
    verdict.rejected.length,
    0,
    `不该被拒：${verdict.rejected[0]?.reason ?? '（无）'}`,
  );
  const approved = verdict.approved[0]!;
  assert.ok(
    typeof approved.quantity === 'number' && approved.quantity > 0,
    `★ 开仓裁决必须带 quantity（实得 ${String(approved.quantity)}）—— ` +
      '否则下单路径只能自己再算一遍，两处口径会分叉',
  );
});

test('★ 限价单的数量必须按挂单价算 —— 否则引擎放行、交易所按挂单价拒绝', () => {
  /*
   * 实测三次真实失败（2026-09-24 ~ 09-26），原文：
   *
   *     LTCUSDT 的名义价值不足：0.275 × 72.55 = 19.9513 USDT，
   *     低于交易所下限 20 USDT。（数量 0.275 按步长取整为 0.275 之后才不足
   *     —— 调整仓位时要把这一步算进去。）
   *
   * 而引擎当时是按**市价**（约 71.05）算的数量与名义：`floor(20 / 71.05)` 那一档
   * 的名义是 $20.00 —— **引擎放行、交易所按挂单价拒绝**，同一个函数里两个口径。
   * 第 13 步（钳制保护位）早就统一用 `entryPrice` 了，第 12 步漏了。
   *
   * 这个用例把两个口径的差异钉死：按市价会得到 0.281491、按挂单价才是 0.275673。
   */
  const symbol = 'LTCUSDT';
  const env = environment({
    snapshots: new Map([[symbol, snapshot(symbol, 71.05)]]), // 市价
    minNotionalOf: () => 20,
    config: configWith({
      riskControl: { ...defaultStrategyConfig().riskControl, minStopLossFeeMultiple: 0 },
    }),
  });

  const decision = openDecision({
    symbol,
    action: 'open_long',
    entryType: 'limit',
    limitPrice: 72.55, // 挂单价比市价高（等突破）
    stopLoss: 71,
    takeProfit: 78,
    positionSizeUsd: 20,
    leverage: 3,
  });

  const result = engine.review([decision], env);
  assert.equal(
    result.rejected.length,
    0,
    `不该被拒：${result.rejected[0]?.reason ?? '（无）'}`,
  );

  /*
   * 引擎**不把数量放进裁决结果**（它只做校验），所以按 `adjustments` 里记下的
   * 数量来断言 —— 那句话是它实际用来过门槛的那个数量。
   * 按市价会写 0.281492，按挂单价才写 0.275673。
   */
  const adjustments = result.approved[0]!.adjustments.join(' ');
  assert.match(
    adjustments,
    /数量 0\.275/,
    `★ 数量必须按挂单价 72.55 算（实则：${adjustments}）—— 按市价会算成 0.281491，` +
      '而实际下单按挂单价取整就只有 0.275，报给交易所的名义不够，整笔白丢一次机会',
  );
});
test('限价单的方向校验也按挂单价 —— 否则一笔正确的挂单会被判成"止损放反了"', () => {  /*
   * 挂单价低于市价时，一个"贴在市价下方"的止损**相对挂单价是在正确的一侧**、
   * 相对市价却可能在错误的一侧。用市价校验会把一笔合规的挂单拒掉，
   * 而理由（"止损未低于当前价"）与"这笔亏不亏钱"毫无关系。
   */
  const symbol = 'BNBUSDT';
  const env = environment({
    snapshots: new Map([[symbol, snapshot(symbol, 803.4)]]),
    config: configWith({
      riskControl: {
        ...defaultStrategyConfig().riskControl,
        minRiskRewardRatio: 0, // 这一条测的是方向校验
        minStopLossFeeMultiple: 0,
      },
    }),
  });

  /* 止损 801 在挂单价 800.5 **上方** —— 对做多而言是错的，必须被拒。 */
  const wrongSide = engine.review(
    [
      openDecision({
        symbol,
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 800.5,
        stopLoss: 801,
        takeProfit: 821.5,
        positionSizeUsd: 60,
      }),
    ],
    env,
  );
  assert.equal(wrongSide.approved.length, 0, '止损在挂单价上方 —— 做多的止损放反了，必须拒');
  assert.match(wrongSide.rejected[0]!.reason, /止损无效/, '理由要说清是止损位置的问题');
});

/* -------------------------------------------------------------------------- */
/*  盈亏比的浮点边界                                                             */
/* -------------------------------------------------------------------------- */

test('★ 盈亏比"刚好达标"必须通过 —— 浮点误差不该变成拒绝的理由', () => {
  /*
   * ## 这条用的是生产上的真实数字（`#87`，2026-09-21）
   *
   *     止损 111   止盈 115.8   市价 112.2
   *     下行 = 112.2 − 111   = 1.2
   *     上行 = 115.8 − 112.2 = 3.6
   *     盈亏比 = 3.6 / 1.2 = 2.999999999999988
   *
   * 而拒绝理由写的是：
   *
   *     > 盈亏比 1:3.00 低于要求的 1:3。
   *
   * **显示出来是相等的两个数，而判定是"低于"** —— `toFixed(2)` 把
   * 2.999999999999988 显示成 `3.00`，而比较是 `2.999999999999988 < 3`。
   *
   * 于是**一个数学上刚好达标的单被拒了**，而那正是提示词要求它做的
   * （「止盈 ≥ 止损幅度的 3 倍」）—— **"刚好 3 倍"是按规则算出来的结果。**
   */
  const symbol = 'SOLUSDT';
  const env = environment({
    snapshots: new Map([[symbol, snapshot(symbol, 112.2)]]),
    config: configWith({
      riskControl: {
        ...defaultStrategyConfig().riskControl,
        minRiskRewardRatio: 3,
        minStopLossFeeMultiple: 0,
      },
    }),
  });

  const verdict = engine.review(
    [
      openDecision({
        symbol,
        action: 'open_long',
        stopLoss: 111,
        takeProfit: 115.8,
        positionSizeUsd: 60,
        leverage: 3,
      }),
    ],
    env,
  );

  assert.equal(
    verdict.rejected.length,
    0,
    `★ 3.6 / 1.2 在数学上就是 3.00，不该因为浮点误差被拒。实际：${verdict.rejected[0]?.reason ?? '（无）'}`,
  );

  /*
   * 反面：**真的差一点就要拒**（2.99 而不是 2.999999999999988）——
   * 证明容差是 1e-9 而不是"把阈值放松了"。
   */
  const justShort = engine.review(
    [
      openDecision({
        symbol,
        action: 'open_long',
        stopLoss: 111,
        takeProfit: 115.79, // 3.59 / 1.2 = 2.9916…
        positionSizeUsd: 60,
        leverage: 3,
      }),
    ],
    env,
  );
  assert.equal(justShort.approved.length, 0, '真的不达标（2.99）必须照旧拒 —— 容差不是放松阈值');
  assert.match(justShort.rejected[0]!.reason, /盈亏比/, '理由应当还是盈亏比');
});

/* -------------------------------------------------------------------------- */
/*  域 C 回归测试：空头加仓 / 风险预算下限 / 排序 / 滚动持仓 / 零值 / 方向 / 0% 回撤 */
/* -------------------------------------------------------------------------- */

test('★ 空头持仓允许 add_to_position（防 wantsLong 恒为 true 导致空头 100% 无法加仓）', () => {
  const env = environment({
    positions: new Map([
      [
        'BTCUSDT',
        position({
          side: 'short',
          entryPrice: 68_000,
          markPrice: 68_000,
          stopLoss: 70_000,
          takeProfit: 62_000,
          notional: 500,
        }),
      ],
    ]),
  });
  const verdict = engine.review(
    [addDecision({ positionSizeUsd: 100, stopLoss: 70_000, takeProfit: 62_000 })],
    env,
  );
  assert.equal(verdict.approved.length, 1, `空头同向加仓应放行：${JSON.stringify(verdict.rejected)}`);
  assert.equal(verdict.approved[0]!.action, 'add_to_position');
});

test('★ 风险预算下限检查移至最终 notional 之后：支持 riskUsd 反推、拦截 NaN、豁免加仓', () => {
  const prev = process.env.AQ_ENFORCE_RISK_BUDGET;
  process.env.AQ_ENFORCE_RISK_BUDGET = 'true';
  try {
    const config = configWith({
      riskControl: {
        ...defaultStrategyConfig().riskControl,
        riskPerTradePercent: 2, // 预算 = 1000 * 2% = $20，下限 = $10
        minRiskRewardRatio: 0,
        minStopLossFeeMultiple: 0,
        btcEthMaxPositionValueRatio: 50,
      },
    });
    // 1) 未填 positionSizeUsd 但给了 riskUsd=20，§8 反推出 notional=680 → 风险 $20 ≥ $10，应放行
    const viaRiskUsd = engine.review(
      [openDecision({ positionSizeUsd: 0, riskUsd: 20, stopLoss: 66_000, takeProfit: 74_000 })],
      environment({ config }),
    );
    assert.equal(viaRiskUsd.approved.length, 1, `按 riskUsd 反推满足预算应放行：${JSON.stringify(viaRiskUsd.rejected)}`);

    // 2) 传入 NaN 且无 riskUsd → §8 回退 10% 权益=$100，止损距 2.94% → 风险 $2.94 < $10，必须拦截
    const withNaN = engine.review(
      [openDecision({ positionSizeUsd: Number.NaN, riskUsd: 0, stopLoss: 66_000, takeProfit: 74_000 })],
      environment({ config }),
    );
    assert.equal(withNaN.approved.length, 0, 'NaN 经清洗后若风险低于下限必须拒绝');
    assert.match(withNaN.rejected[0]!.reason, /单笔风险/);

    // 3) 加仓（add_to_position）即使小额也豁免整仓风险预算下限
    const smallAdd = engine.review(
      [addDecision({ positionSizeUsd: 50, stopLoss: 66_000, takeProfit: 74_000 })],
      environment({
        config,
        positions: new Map([['BTCUSDT', position({ side: 'long', notional: 500 })]]),
      }),
    );
    assert.equal(smallAdd.approved.length, 1, `加仓应豁免整仓风险预算下限：${JSON.stringify(smallAdd.rejected)}`);
  } finally {
    if (prev === undefined) delete process.env.AQ_ENFORCE_RISK_BUDGET;
    else process.env.AQ_ENFORCE_RISK_BUDGET = prev;
  }
});

test('★ cancel_pending 在批处理中排在最前面（先撤挂单再平仓/调保护/开仓）', () => {
  const verdict = engine.review(
    [
      openDecision({ symbol: 'ETHUSDT', stopLoss: 2_400, takeProfit: 2_800 }),
      { ...openDecision({ symbol: 'SOLUSDT', action: 'cancel_pending' }) },
    ],
    environment({
      snapshots: new Map([
        ['ETHUSDT', snapshot('ETHUSDT', 2_500)],
        ['SOLUSDT', snapshot('SOLUSDT', 150)],
      ]),
    }),
  );
  assert.equal(verdict.approved.length, 2);
  assert.equal(verdict.approved[0]!.action, 'cancel_pending', 'cancel_pending 必须位于 approved[0]');
});

test('★ 同批多条 add_to_position / reduce_position / close 共享滚动持仓视图，不可穿透限额', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      btcEthMaxPositionValueRatio: 1, // 权益 1000 → 单仓上限 $1000
      minRiskRewardRatio: 0,
      minStopLossFeeMultiple: 0,
    },
    throttle: { ...defaultStrategyConfig().throttle, maxEntriesPerCycle: 5, maxEntriesPerHour: 5 },
  });
  // 已有持仓 $700，剩余空间 $300；同批两次加仓各 $250 → 第二次只能看到剩余 $50，总敞口 ≤ $1000
  const env = environment({
    config,
    positions: new Map([['BTCUSDT', position({ side: 'long', notional: 700, quantity: 700 / 68_000 })]]),
  });
  const addVerdict = engine.review(
    [addDecision({ positionSizeUsd: 250 }), addDecision({ positionSizeUsd: 250 })],
    env,
  );
  const totalAdded = addVerdict.approved.reduce((s, d) => s + d.positionSizeUsd, 0);
  assert.ok(totalAdded <= 300 + 1e-6, `同批两次加仓合计不得超过剩余空间 300，实得 ${totalAdded}`);

  // 同批先 close_long 再 reduce_position → 持仓已被删，reduce 必须被拒
  const closeThenReduce = engine.review(
    [reduceDecision({ reducePercent: 50 }), openDecision({ action: 'close_long' })],
    env,
  );
  assert.equal(closeThenReduce.approved.length, 1);
  assert.equal(closeThenReduce.approved[0]!.action, 'close_long');
  assert.equal(closeThenReduce.rejected.length, 1);
  assert.match(closeThenReduce.rejected[0]!.reason, /没有持仓/);
});

test('★ reviewAdjust 拒绝多头 stop <= 0 与空头 target <= 0（防止负数/0 穿透 < price 检查）', () => {
  const longEnv = environment({
    positions: new Map([['BTCUSDT', position({ side: 'long', stopLoss: 64_000 })]]),
  });
  const longZeroStop = engine.review([adjustDecision({ stopLoss: 0 })], longEnv);
  assert.equal(longZeroStop.approved.length, 0);
  assert.match(longZeroStop.rejected[0]!.reason, /必须大于 0/);

  const longNegStop = engine.review([adjustDecision({ stopLoss: -10 })], longEnv);
  assert.equal(longNegStop.approved.length, 0);
  assert.match(longNegStop.rejected[0]!.reason, /必须大于 0/);

  const shortEnv = environment({
    positions: new Map([['BTCUSDT', position({ side: 'short', stopLoss: 72_000, takeProfit: 60_000 })]]),
  });
  const shortZeroTp = engine.review([adjustDecision({ stopLoss: null, takeProfit: 0 })], shortEnv);
  assert.equal(shortZeroTp.approved.length, 0);
  assert.match(shortZeroTp.rejected[0]!.reason, /必须大于 0/);

  const shortNegTp = engine.review([adjustDecision({ stopLoss: null, takeProfit: -5 })], shortEnv);
  assert.equal(shortNegTp.approved.length, 0);
  assert.match(shortNegTp.rejected[0]!.reason, /必须大于 0/);
});

test('★ reviewAdd 适配 marginBasedLimit === true（不再被 altcoinMaxPositionValueRatio 误杀）', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      marginBasedLimit: true,
      altcoinMaxPositionValueRatio: 0.1, // 按旧比例只有 $100，小于已有 $200 持仓
      altcoinMaxLeverage: 10,
      maxMarginUsage: 80,
      minRiskRewardRatio: 0,
      minStopLossFeeMultiple: 0,
    },
  });
  const env = environment({
    config,
    account: { equity: 1000, availableBalance: 980, marginUsed: 20, positionCount: 1 },
    snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]),
    positions: new Map([
      ['SOLUSDT', position({ symbol: 'SOLUSDT', side: 'long', leverage: 10, notional: 200, quantity: 2, entryPrice: 100, markPrice: 100, stopLoss: 95, takeProfit: 120 })],
    ]),
  });
  const verdict = engine.review(
    [addDecision({ symbol: 'SOLUSDT', positionSizeUsd: 100, stopLoss: 95, takeProfit: 120 })],
    env,
  );
  assert.equal(verdict.approved.length, 1, `marginBasedLimit 开启时应允许按保证金余量加仓：${JSON.stringify(verdict.rejected)}`);
});

test('★ 限价单按 riskUsd 反推名义时乘以 entryPrice 而非市价，保证最终实际风险等于 riskUsd', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      btcEthMaxPositionValueRatio: 50,
      minRiskRewardRatio: 0,
      minStopLossFeeMultiple: 0,
    },
  });
  // 市价 100，限价买 80，止损 76（距离 4），riskUsd = 20 → 应买 5 张，名义 5 * 80 = 400（若乘市价会算成 500 → 6.25 张 → 风险 $25）
  const env = environment({
    config,
    snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]),
  });
  const verdict = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        entryType: 'limit',
        limitPrice: 80,
        stopLoss: 76,
        takeProfit: 100,
        positionSizeUsd: 0,
        riskUsd: 20,
        leverage: 5,
      }),
    ],
    env,
  );
  assert.equal(verdict.approved.length, 1, JSON.stringify(verdict.rejected));
  assert.ok(
    Math.abs((verdict.approved[0]!.riskUsd ?? 0) - 20) < 0.05,
    `最终风险应严格贴近 $20，实得 ${verdict.approved[0]!.riskUsd}`,
  );
  assert.ok(
    Math.abs(verdict.approved[0]!.positionSizeUsd - 400) < 1,
    `名义应按挂单价 80 反推为 400，实得 ${verdict.approved[0]!.positionSizeUsd}`,
  );
});

test('★ reviewClose 校验平仓方向与持仓方向一致', () => {
  const longEnv = environment({
    positions: new Map([['BTCUSDT', position({ side: 'long' })]]),
  });
  const wrongCloseShort = engine.review([openDecision({ action: 'close_short' })], longEnv);
  assert.equal(wrongCloseShort.approved.length, 0);
  assert.match(wrongCloseShort.rejected[0]!.reason, /多头持仓.*close_short/);

  const shortEnv = environment({
    positions: new Map([['BTCUSDT', position({ side: 'short' })]]),
  });
  const wrongCloseLong = engine.review([openDecision({ action: 'close_long' })], shortEnv);
  assert.equal(wrongCloseLong.approved.length, 0);
  assert.match(wrongCloseLong.rejected[0]!.reason, /空头持仓.*close_long/);
});

test('★ shouldCloseForDrawdown 在大浮盈恰好回吐至 0% 时也要触发平仓（消除 0 点不连续）', () => {
  const config = configWith({
    drawdownGuard: { enabled: true, activationPercent: 1.5, givebackRatio: 0.5 },
  });
  // peak = 4% ≥ 2 * 1.5%，current === 0 恰好回吐 100%
  const verdict = shouldCloseForDrawdown(
    position({ peakPnlPercent: 4, unrealizedPnlPercent: 0 }),
    config,
  );
  assert.equal(verdict.close, true, '大浮盈回吐至 0% 不应漏平');
  assert.match(verdict.reason, /回吐全部浮盈/);

  // 尚未达到有效激活线（5x 下 effectiveActivation = max(1.5%, 2.0%) = 2.0%，peak = 1.9% < 2.0%）回吐至 0% 交给止损/保本止损处理
  const belowActivation = shouldCloseForDrawdown(
    position({ peakPnlPercent: 1.9, unrealizedPnlPercent: 0 }),
    config,
  );
  assert.equal(belowActivation.close, false);

  // 已达到有效激活线（peak = 2.0% ∈ [2.0%, 4.0%)）回吐至 0% 同样必须单调平仓，消除断点逃逸
  const atActivationZero = shouldCloseForDrawdown(
    position({ peakPnlPercent: 2.0, unrealizedPnlPercent: 0 }),
    config,
  );
  assert.equal(atActivationZero.close, true);
});

test('★★★ 同轮先 cancel_pending 撤旧挂单再新开 2 仓：必须释放被撤挂单锁定的保证金与可用余额（2026-11-25 实盘误拒回归）', () => {
  const prevBudget = process.env.AQ_ENFORCE_RISK_BUDGET;
  process.env.AQ_ENFORCE_RISK_BUDGET = 'true';
  try {
    // 精确复现线上 #21 周期 22：权益 49.4，85% 上限 = 41.99；撤单前已占用 31.38（4 张旧挂单占 28.19 + AIOT 持仓 3.19），
    // 撤单前仅剩 10.61 裕量；本轮先撤 4 张旧挂单（释放 28.19），再开 UNI（需 8.00）+ DOGE（需 7.60）。
    // 旧代码因 cancel_pending 未释放保证金，导致 UNI 之后仅剩 $2.84，把 DOGE 误拒。
    const config = configWith({
      riskControl: {
        ...defaultStrategyConfig().riskControl,
        maxPositions: 10,
        altcoinMaxLeverage: 15,
        altcoinMaxPositionValueRatio: 8,
        maxMarginUsage: 85,
        minPositionSize: 12,
        minRiskRewardRatio: 0,
        minConfidence: 0,
        riskPerTradePercent: 2,
      },
      throttle: { ...defaultStrategyConfig().throttle, maxEntriesPerCycle: 2, maxEntriesPerHour: 6 },
    });
    const env = environment({
      config,
      account: {
        equity: 49.4,
        availableBalance: 18.02,
        marginUsed: 31.38,
        positionCount: 5,
      },
      positions: new Map([
        ['AIOTUSDT', position({ symbol: 'AIOTUSDT', side: 'long', marginUsed: 3.19, notional: 31.9, leverage: 10 })],
      ]),
      pendingSymbols: new Set(['UNIUSDT', 'DOGEUSDT', 'NEARUSDT', 'EVAAUSDT']),
      pendingMarginBySymbol: new Map([
        ['UNIUSDT', 10.41],
        ['DOGEUSDT', 7.23],
        ['NEARUSDT', 8.4],
        ['EVAAUSDT', 2.15],
      ]),
      snapshots: new Map([
        ['UNIUSDT', snapshot('UNIUSDT', 4.609)],
        ['DOGEUSDT', snapshot('DOGEUSDT', 0.05464)],
      ]),
    });

    const verdict = engine.review(
      [
        openDecision({ action: 'cancel_pending', symbol: 'UNIUSDT' }),
        openDecision({ action: 'cancel_pending', symbol: 'DOGEUSDT' }),
        openDecision({ action: 'cancel_pending', symbol: 'NEARUSDT' }),
        openDecision({ action: 'cancel_pending', symbol: 'EVAAUSDT' }),
        openDecision({
          action: 'open_short',
          symbol: 'UNIUSDT',
          entryType: 'limit',
          limitPrice: 4.66,
          stopLoss: 4.708,
          takeProfit: 4.56,
          positionSizeUsd: 96,
          leverage: 12,
        }),
        openDecision({
          action: 'open_short',
          symbol: 'DOGEUSDT',
          entryType: 'limit',
          limitPrice: 0.0552,
          stopLoss: 0.05568,
          takeProfit: 0.0541,
          positionSizeUsd: 114,
          leverage: 15,
        }),
      ],
      env,
    );

    assert.equal(verdict.rejected.length, 0, `撤旧挂单后保证金充足，两笔新开仓不应被误拒：${JSON.stringify(verdict.rejected)}`);
    const opens = verdict.approved.filter((d) => d.action === 'open_short');
    assert.equal(opens.length, 2, 'UNI 与 DOGE 两笔开空必须全部放行');
    const doge = opens.find((d) => d.symbol === 'DOGEUSDT');
    assert.ok(doge && doge.positionSizeUsd >= 110, `DOGE 名义不应被误压，实得 ${doge?.positionSizeUsd}`);
  } finally {
    if (prevBudget === undefined) delete process.env.AQ_ENFORCE_RISK_BUDGET;
    else process.env.AQ_ENFORCE_RISK_BUDGET = prevBudget;
  }
});

test('★★ 同轮先平仓再开新仓：close 必须释放持仓名额、保证金与可用余额', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      maxPositions: 1,
      maxMarginUsage: 80,
      btcEthMaxLeverage: 10,
      btcEthMaxPositionValueRatio: 8,
      minRiskRewardRatio: 0,
      minConfidence: 0,
    },
  });
  const env = environment({
    config,
    account: {
      equity: 100,
      availableBalance: 20,
      marginUsed: 80,
      positionCount: 1,
    },
    positions: new Map([
      ['BTCUSDT', position({ symbol: 'BTCUSDT', side: 'long', marginUsed: 80, notional: 400, leverage: 5 })],
    ]),
    snapshots: new Map([
      ['BTCUSDT', snapshot('BTCUSDT', 68_000)],
      ['ETHUSDT', snapshot('ETHUSDT', 2_500)],
    ]),
  });

  const verdict = engine.review(
    [
      openDecision({ action: 'close_long', symbol: 'BTCUSDT' }),
      openDecision({
        action: 'open_short',
        symbol: 'ETHUSDT',
        stopLoss: 2_600,
        takeProfit: 2_200,
        positionSizeUsd: 300,
        leverage: 10,
      }),
    ],
    env,
  );
  assert.equal(verdict.rejected.length, 0, `平仓释放名额与保证金后新仓应放行：${JSON.stringify(verdict.rejected)}`);
  assert.equal(verdict.approved.length, 2);
});

test('★★ 同轮连续两笔开仓：第一笔必须扣减 availableBalance，防止第二笔穿透真实余额', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      maxPositions: 5,
      maxMarginUsage: 90,
      btcEthMaxLeverage: 10,
      btcEthMaxPositionValueRatio: 10,
      minPositionSize: 50,
      minRiskRewardRatio: 0,
      minConfidence: 0,
    },
    throttle: { ...defaultStrategyConfig().throttle, maxEntriesPerCycle: 2, maxEntriesPerHour: 5 },
  });
  const env = environment({
    config,
    account: {
      equity: 200,
      // 可用余额只有 $35（低于 90% 保证金上限 $180）：第一笔用掉 $30 后只剩 $5
      availableBalance: 35,
      marginUsed: 0,
      positionCount: 0,
    },
    snapshots: new Map([
      ['BTCUSDT', snapshot('BTCUSDT', 68_000)],
      ['ETHUSDT', snapshot('ETHUSDT', 2_500)],
    ]),
  });

  const verdict = engine.review(
    [
      openDecision({
        action: 'open_long',
        symbol: 'BTCUSDT',
        stopLoss: 66_000,
        takeProfit: 72_000,
        positionSizeUsd: 300, // 需保证金 $30
        leverage: 10,
      }),
      openDecision({
        action: 'open_long',
        symbol: 'ETHUSDT',
        stopLoss: 2_425,
        takeProfit: 2_800,
        positionSizeUsd: 300, // 需保证金 $30，但可用余额只剩 $5 → 最多 $50 名义（3% SL @ 10x 满足强平距 ≥ 2.5×SL）
        leverage: 10,
      }),
    ],
    env,
  );
  const btc = verdict.approved.find((d) => d.symbol === 'BTCUSDT');
  const eth = verdict.approved.find((d) => d.symbol === 'ETHUSDT');
  assert.ok(btc && eth, `两笔均应在余额约束下处理：${JSON.stringify(verdict.rejected)}`);
  const remainingAvail = 35 - btc.positionSizeUsd / btc.leverage;
  assert.ok(
    eth.positionSizeUsd <= remainingAvail * 10 + 1e-6,
    `第二笔不得穿透剩余 $${remainingAvail.toFixed(2)} 可用余额（名义应 ≤ $${(remainingAvail * 10).toFixed(2)}），实得 ${eth.positionSizeUsd}`,
  );
});

test('★ requireTakeProfit=false 且模型未给止盈时保留 takeProfit=null（不强注 7.5% 固定止盈）', () => {
  const config = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      requireTakeProfit: false,
      fallbackTakeProfitPercent: 7.5,
      minRiskRewardRatio: 2,
    },
  });
  const verdict = engine.review(
    [
      openDecision({
        symbol: 'BTCUSDT',
        action: 'open_long',
        stopLoss: 65_000,
        takeProfit: null,
        positionSizeUsd: 300,
        leverage: 5,
      }),
    ],
    environment({ config }),
  );
  assert.equal(verdict.rejected.length, 0, JSON.stringify(verdict.rejected));
  assert.equal(verdict.approved.length, 1);
  assert.equal(verdict.approved[0]!.takeProfit, null, '关闭 requireTakeProfit 时不应强注兜底固定止盈');
});

test('★ 审核顺序：add_to_position 必须排在 open_long/open_short 之前，赢家滚仓优先获得保证金与节流配额', () => {
  const cfg = configWith({
    riskControl: {
      ...defaultStrategyConfig().riskControl,
      minRiskRewardRatio: 0,
      minConfidence: 0,
      requireTakeProfit: false,
      maxPositions: 3,
      altcoinMaxLeverage: 10,
      altcoinMaxPositionValueRatio: 5,
    },
    throttle: {
      ...defaultStrategyConfig().throttle,
      maxEntriesPerCycle: 1, // 本轮仅 1 个入场配额：必须优先给 add_to_position 而非新开 open_long
      maxEntriesPerHour: 5,
    },
  });
  const env = environment({
    config: cfg,
    account: { equity: 100, availableBalance: 80, marginUsed: 20, positionCount: 1 },
    positions: new Map([
      [
        'SOLUSDT',
        position({
          symbol: 'SOLUSDT',
          side: 'long',
          quantity: 0.5,
          entryPrice: 100,
          markPrice: 106,
          leverage: 10,
          notional: 53,
          marginUsed: 5.3,
          stopLoss: 96,
          takeProfit: 120,
        }),
      ],
    ]),
    snapshots: new Map([
      ['SOLUSDT', snapshot('SOLUSDT', 106)],
      ['ETHUSDT', snapshot('ETHUSDT', 2500)],
    ]),
  });

  // 故意把 open_long 写在输入数组前面，验证引擎重排后优先批准 add_to_position
  const verdict = engine.review(
    [
      openDecision({
        symbol: 'ETHUSDT',
        action: 'open_long',
        leverage: 5,
        positionSizeUsd: 100,
        stopLoss: 2450,
        takeProfit: 2700,
      }),
      addDecision({
        symbol: 'SOLUSDT',
        positionSizeUsd: 26,
        stopLoss: 102.2,
        takeProfit: 125,
      }),
    ],
    env,
  );
  assert.equal(verdict.approved.length, 1);
  assert.equal(verdict.approved[0]!.action, 'add_to_position', 'add_to_position 必须优先获得本轮配额');
  assert.equal(verdict.rejected.length, 1);
  assert.equal(verdict.rejected[0]!.decision.symbol, 'ETHUSDT');
  assert.match(verdict.rejected[0]!.reason, /开仓节流/);
});

test('★ reviewAdd 解锁加仓：豁免人为 minPositionSize（仅守 exchangeMin），且零风险加仓不占同向相关性额度', () => {
  const aggCfg = unboundedAiManagedConfig('aggressive'); // minPositionSize=12
  const env = environment({
    config: aggCfg,
    account: { equity: 50, availableBalance: 45, marginUsed: 5, positionCount: 1 },
    positions: new Map([
      [
        'SOLUSDT',
        position({
          symbol: 'SOLUSDT',
          side: 'long',
          quantity: 0.2,
          entryPrice: 100,
          markPrice: 106,
          leverage: 10,
          notional: 21.2,
          marginUsed: 2.12,
          stopLoss: 96,
          takeProfit: 120,
        }),
      ],
    ]),
    snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 106)]]),
    minNotionalOf: () => 5,
    // 故意把同向相关性风险上限压到 1%（现有仓位已占 0.2*4=$0.80 = 1.6% ≥ 1% 已满额），
    // 验证将合并止损移至保本侧（101.8 >= 合并均价 ~101.66）的零风险加仓仍然放行！
    managedGuard: {
      radarBySymbol: new Map([['SOLUSDT', { score: 80, tier: 'strong' }]]),
      strongThreshold: 75,
      maxDirectionalRiskPercent: 1.0,
    },
  });

  // $8 加仓（< minPositionSize $12，但 ≥ exchangeMin $5），合并均价 ≈ (0.2*100 + 0.0754*106)/0.2754 ≈ 101.64
  const verdict = engine.review(
    [
      addDecision({
        symbol: 'SOLUSDT',
        positionSizeUsd: 8,
        stopLoss: 102.0, // > 101.64 → 零风险保本止损！
        takeProfit: 125,
      }),
    ],
    env,
  );
  assert.equal(verdict.rejected.length, 0, `零风险小额加仓不应被拒: ${verdict.rejected[0]?.reason}`);
  assert.equal(verdict.approved.length, 1);
  assert.equal(verdict.approved[0]!.action, 'add_to_position');
  assert.ok(verdict.approved[0]!.positionSizeUsd >= 5 && verdict.approved[0]!.positionSizeUsd < 12);
});

test('★ reviewAdd 反例守卫：原仓止损已保本但高位大幅加仓拉高均价且未抬高止损时，不得豁免同向相关性风险上限', () => {
  const balCfg = unboundedAiManagedConfig('balanced');
  // 原多单 entry=100, qty=1, stop=100.1（原仓已保本），现价 110 拟加仓 $220 (qty=2) 且止损仍停在 100.1：
  // 合并均价 = (100 + 220)/3 = 106.67 > 100.1 → 产生真实新增下行风险！
  // 同方向另有一笔满额风控敞口（或紧同向预算 2% = $2），本笔加仓风险高达 ~$19.70，绝不能因原仓保本绕过护栏！
  const env = environment({
    config: balCfg,
    account: { equity: 100, availableBalance: 70, marginUsed: 30, positionCount: 2 },
    positions: new Map([
      [
        'SOLUSDT',
        position({
          symbol: 'SOLUSDT',
          side: 'long',
          quantity: 1,
          entryPrice: 100,
          markPrice: 110,
          leverage: 10,
          notional: 110,
          marginUsed: 11,
          stopLoss: 100.1, // 原仓已保本
          takeProfit: 140,
        }),
      ],
      [
        'ETHUSDT',
        position({
          symbol: 'ETHUSDT',
          side: 'long',
          quantity: 0.1,
          entryPrice: 2000,
          markPrice: 2000,
          leverage: 10,
          notional: 200,
          marginUsed: 20,
          stopLoss: 1980, // 已占 $2.00 = 2.0% 同向多头风险（占满 maxDirectionalRiskPercent=2.0%）
          takeProfit: 2200,
        }),
      ],
    ]),
    snapshots: new Map([
      ['SOLUSDT', snapshot('SOLUSDT', 110)],
      ['ETHUSDT', snapshot('ETHUSDT', 2000)],
    ]),
    minNotionalOf: () => 5,
    managedGuard: {
      radarBySymbol: new Map([['SOLUSDT', { score: 82, tier: 'strong' }]]),
      strongThreshold: 75,
      maxDirectionalRiskPercent: 2.0,
    },
  });

  const verdict = engine.review(
    [
      addDecision({
        symbol: 'SOLUSDT',
        positionSizeUsd: 220, // qty=2 @ 110 → 合并均价 106.67 > SL 100.1，非零风险！
        stopLoss: 100.1,
        takeProfit: 145,
      }),
    ],
    env,
  );
  assert.equal(verdict.approved.length, 0, '非保本合并加仓绝不可因原仓保本而绕过同向相关性风险上限');
  assert.equal(verdict.rejected.length, 1);
  assert.match(verdict.rejected[0]!.reason, /同向相关性/);
});

test('★ 小资金解封：ai_managed（managedGuard 存在）且 equity < 300 时用 exchangeMin 替代 $12；固定策略模式与非 marginBasedLimit 大资金仍守 minPositionSize', () => {
  const aggCfg = unboundedAiManagedConfig('aggressive'); // marginBasedLimit=true
  const balCfg = unboundedAiManagedConfig('balanced'); // marginBasedLimit=false, minPositionSize=12
  const solSnap = new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]);
  const radar = new Map<string, { score: number; tier: 'strong' | 'watch' | 'skip' }>([
    ['SOLUSDT', { score: 80, tier: 'strong' }],
  ]);

  // 1) ai_managed + 小资金 $50 + $8 下单（≥ exchangeMin $5，< minPositionSize $12）→ 平衡/进取均按 exchangeMin 放行
  for (const cfg of [balCfg, aggCfg]) {
    const smallManaged = engine.review(
      [
        openDecision({
          symbol: 'SOLUSDT',
          leverage: 10,
          positionSizeUsd: 8,
          stopLoss: 97,
          takeProfit: 112,
        }),
      ],
      environment({
        config: cfg,
        account: { equity: 50, availableBalance: 50, marginUsed: 0, positionCount: 0 },
        snapshots: solSnap,
        minNotionalOf: () => 5,
        managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
      }),
    );
    assert.equal(smallManaged.approved.length, 1, `小资金托管应按 exchangeMin 放行: ${smallManaged.rejected[0]?.reason}`);
  }

  // 2) ai_managed（marginBasedLimit=false 的平衡档）+ 大资金 $500 + $8 下单 → 仍守 minPositionSize ($12)
  const largeManaged = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        leverage: 10,
        positionSizeUsd: 8,
        stopLoss: 97,
        takeProfit: 112,
      }),
    ],
    environment({
      config: balCfg,
      account: { equity: 500, availableBalance: 500, marginUsed: 0, positionCount: 0 },
      snapshots: solSnap,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(largeManaged.approved.length, 0);
  assert.match(largeManaged.rejected[0]!.reason, /最低要求 \$12\.00/);

  // 3) 固定策略模式（无 managedGuard）+ $50 + $8 下单 → 行为逐字节不变，仍守 minPositionSize ($12)
  const fixedSmall = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        leverage: 5,
        positionSizeUsd: 8,
        stopLoss: 97,
        takeProfit: 112,
      }),
    ],
    environment({
      config: defaultStrategyConfig(),
      account: { equity: 50, availableBalance: 50, marginUsed: 0, positionCount: 0 },
      snapshots: solSnap,
      minNotionalOf: () => 5,
    }),
  );
  assert.equal(fixedSmall.approved.length, 0);
  assert.match(fixedSmall.rejected[0]!.reason, /最低要求 \$12\.00/);
});

test('★ 远价限价硬拦截：ai_managed 拦截主流 >1.2% / 山寨 >1.8% 幻想挂单，放行近价限价与固定策略模式', () => {
  const engine = new RiskEngine();
  const cfg = unboundedAiManagedConfig('aggressive');
  const snaps = new Map([
    ['BTCUSDT', snapshot('BTCUSDT', 60_000)],
    ['AKEUSDT', snapshot('AKEUSDT', 1.0)],
  ]);
  const radar = new Map([
    ['BTCUSDT', { score: 78, tier: 'strong' as const, bias: 'long' as const }],
    ['AKEUSDT', { score: 82, tier: 'strong' as const, bias: 'short' as const }],
  ]);

  // 1) 山寨空单挂偏离 +3.2%（> 1.8% 上限）→ 拦截
  const farAlt = engine.review(
    [
      openDecision({
        symbol: 'AKEUSDT',
        action: 'open_short',
        entryType: 'limit',
        limitPrice: 1.032,
        leverage: 10,
        positionSizeUsd: 60,
        stopLoss: 1.06,
        takeProfit: 0.96,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 50, availableBalance: 50, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, allowPassiveLimitEntry: true },
    }),
  );
  assert.equal(farAlt.approved.length, 0);
  assert.match(farAlt.rejected[0]!.reason, /远价限价拦截.*超过山寨上限 1\.8%/);

  // 2) 山寨空单挂偏离 +1.2%（≤ 1.8% 上限）→ 放行
  const nearAlt = engine.review(
    [
      openDecision({
        symbol: 'AKEUSDT',
        action: 'open_short',
        entryType: 'limit',
        limitPrice: 1.012,
        leverage: 10,
        positionSizeUsd: 60,
        stopLoss: 1.04,
        takeProfit: 0.94,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 50, availableBalance: 50, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, allowPassiveLimitEntry: true },
    }),
  );
  assert.equal(nearAlt.approved.length, 1, `近价山寨限价应放行，实际拒绝：${nearAlt.rejected[0]?.reason ?? ''}`);

  // 3) 主流多单挂偏离 -1.5%（> 1.2% 上限）→ 拦截
  const farMajor = engine.review(
    [
      openDecision({
        symbol: 'BTCUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 59_100,
        leverage: 15,
        positionSizeUsd: 120,
        stopLoss: 58_300,
        takeProfit: 61_500,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 50, availableBalance: 50, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, allowPassiveLimitEntry: true },
    }),
  );
  assert.equal(farMajor.approved.length, 0);
  assert.match(farMajor.rejected[0]!.reason, /远价限价拦截.*超过主流上限 1\.2%/);

  // 4) 主流多单挂偏离 -0.8%（≤ 1.2% 上限）→ 放行
  const nearMajor = engine.review(
    [
      openDecision({
        symbol: 'BTCUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 59_520,
        leverage: 15,
        positionSizeUsd: 120,
        stopLoss: 58_550, // 1.63% SL (≥ 1.50% 硬底线，纯测近价限价放行)
        takeProfit: 62_500,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 50, availableBalance: 50, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, allowPassiveLimitEntry: true },
    }),
  );
  assert.equal(nearMajor.approved.length, 1, `近价主流限价应放行，实际拒绝：${nearMajor.rejected[0]?.reason ?? ''}`);

  // 5) 固定策略模式（无 managedGuard）挂偏离 +3.2% → 不受影响，照常放行
  const fixedFar = engine.review(
    [
      openDecision({
        symbol: 'AKEUSDT',
        action: 'open_short',
        entryType: 'limit',
        limitPrice: 1.032,
        leverage: 5,
        positionSizeUsd: 60,
        stopLoss: 1.06,
        takeProfit: 0.94,
      }),
    ],
    environment({
      config: defaultStrategyConfig(),
      account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
    }),
  );
  assert.equal(fixedFar.approved.length, 1, `固定策略模式不应被托管远价限价护栏拦截：${fixedFar.rejected[0]?.reason ?? ''}`);
});

test('★ 机构级动态 CPPI 回撤降档（dynamicRiskScale=0.45）：同步硬钳制单笔风险预算与同方向总风险上限', () => {
  const cfg = unboundedAiManagedConfig('aggressive'); // Half-Kelly: 3.5% 单笔, 9% 同向
  const snaps = new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]);
  const radar = new Map([['SOLUSDT', { score: 84, tier: 'strong' as const }]]);

  // 权益 $100，止损距 2.5%：满档单笔风险 $3.50 → 名义 $140；
  // 深度防御 45% 时单笔上限 = 3.5% × 0.45 = 1.575% ($1.575) → 最大名义 = $63.00！
  const throttled = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 220, // 模型仍按超额报 $220，风控引擎必须硬裁到 ~$63
        stopLoss: 97.5,
        takeProfit: 107.5,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: radar,
        strongThreshold: 75,
        maxDirectionalRiskPercent: 12,
        dynamicRiskScale: 0.45,
        dynamicRiskLabel: '深度防御 45%',
      },
    }),
  );

  assert.equal(throttled.approved.length, 1, `降档后应裁剪放行而非误拒：${throttled.rejected[0]?.reason ?? ''}`);
  const d = throttled.approved[0]!;
  assert.ok(
    d.positionSizeUsd <= 63.5,
    `深度防御 45% 下单笔名义应被硬钳制在 ≤ $63.5，实得 $${d.positionSizeUsd.toFixed(2)}`,
  );
  assert.ok(
    d.adjustments.some((a) => a.includes('动态回撤降档(深度防御 45%)')),
    `调整记录应写明动态回撤降档原因：${JSON.stringify(d.adjustments)}`,
  );

  // 同时验证同向相关性上限已同步缩容至 12% × 0.45 = 5.4%：若已有 $5.50 多头风险（5.5% ≥ 5.4%），新多单必须被拒
  const dirFull = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 80,
        stopLoss: 97.5,
        takeProfit: 107.5,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 80, marginUsed: 20, positionCount: 1 },
      positions: new Map([
        [
          'ETHUSDT',
          position({
            symbol: 'ETHUSDT',
            side: 'long',
            quantity: 0.11,
            entryPrice: 2000,
            markPrice: 2000,
            stopLoss: 1950, // 风险 = 50 * 0.11 = $5.50 (5.5% > 5.4%)
            takeProfit: 2150,
            leverage: 10,
            notional: 220,
            marginUsed: 22,
          }),
        ],
      ]),
      snapshots: new Map([
        ['SOLUSDT', snapshot('SOLUSDT', 100)],
        ['ETHUSDT', snapshot('ETHUSDT', 2000)],
      ]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: radar,
        strongThreshold: 75,
        maxDirectionalRiskPercent: 12,
        dynamicRiskScale: 0.45,
        dynamicRiskLabel: '深度防御 45%',
      },
    }),
  );
  assert.equal(dirFull.approved.length, 0, '同向风险已占 5.5% ≥ 降档后上限 5.4%，必须拒绝叠加新多单');
  assert.match(dirFull.rejected[0]?.reason ?? '', /同向相关性风险已满/);
});

test('★ reviewAdjust 实盘回归（#636/#637 PUMPUSDT）：容忍 ≤0.005% 的 tick 舍入尾差并吸附原止损，真实放宽仍严拒', () => {
  const pos = position({
    symbol: 'PUMPUSDT',
    side: 'long',
    quantity: 10800,
    entryPrice: 0.002722,
    markPrice: 0.00291,
    stopLoss: 0.00281008, // 旧库残留未取整浮点
    takeProfit: 0.002921,
    leverage: 10,
    notional: 31.4,
    marginUsed: 3.14,
  });
  const env = environment({
    positions: new Map([['PUMPUSDT', pos]]),
    snapshots: new Map([['PUMPUSDT', snapshot('PUMPUSDT', 0.00291)]]),
  });

  // 1) 模型只提止盈并按交易所 tick 传回 0.00281（差 0.0028% ≤ 0.005%）→ 放行并吸附到 0.00281008，不放宽风险
  const dustOk = engine.review(
    [
      openDecision({
        symbol: 'PUMPUSDT',
        action: 'adjust_protection',
        stopLoss: 0.00281,
        takeProfit: 0.0031,
      }),
    ],
    env,
  );
  assert.equal(dustOk.approved.length, 1, `微小 tick 尾差不应误拒：${dustOk.rejected[0]?.reason ?? ''}`);
  assert.equal(dustOk.approved[0]!.stopLoss, 0.00281008);
  assert.equal(dustOk.approved[0]!.takeProfit, 0.0031);

  // 2) 真实放宽止损（0.00280，差 0.36% > 0.005%）→ 必须严拒
  const realLoosen = engine.review(
    [
      openDecision({
        symbol: 'PUMPUSDT',
        action: 'adjust_protection',
        stopLoss: 0.0028,
        takeProfit: 0.0031,
      }),
    ],
    env,
  );
  assert.equal(realLoosen.approved.length, 0);
  assert.match(realLoosen.rejected[0]?.reason ?? '', /多头止损只能往上移/);
});

/* -------------------------------------------------------------------------- */
/*  Switch A / B / D + P1-1 / P1-3 / P1-4 / P1-6 专项回归测试                    */
/* -------------------------------------------------------------------------- */

test('★★★ Switch A1：正常态（dynamicRiskScale=1）单笔风险硬封顶，消灭模型超额冒 6% 权益风险漏洞（ZEC #990 回归）', () => {
  const aggCfg = unboundedAiManagedConfig('aggressive'); // 进取档: 3.5% 单笔 / 9.0% 同向
  assert.equal(aggCfg.riskControl.riskPerTradePercent, 3.5);
  const snaps = new Map([['ZECUSDT', snapshot('ZECUSDT', 50)]]);
  const radar = new Map([['ZECUSDT', { score: 82, tier: 'strong' as const }]]);

  // 权益 $45，SL 距 2.5%：模型报 $108 名义 → 原始单笔风险 $2.70 = 6.0% 权益！
  // 正常态（不传 dynamicRiskScale 或 dynamicRiskScale=1）也必须硬封顶至 3.5% = $1.575 → 名义 ≤ $63.00
  const verdict = engine.review(
    [
      openDecision({
        symbol: 'ZECUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 108,
        stopLoss: 48.75, // 2.5% SL
        takeProfit: 54,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 45, availableBalance: 45, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );

  assert.equal(verdict.approved.length, 1, `应裁剪放行而非误拒：${verdict.rejected[0]?.reason ?? ''}`);
  const d = verdict.approved[0]!;
  assert.ok(
    (d.riskUsd ?? 0) <= 45 * 0.035 + 1e-4,
    `正常态单笔风险必须硬封顶 ≤ $1.575（3.5%），实得 $${d.riskUsd.toFixed(4)}`,
  );
  assert.ok(d.positionSizeUsd <= 63.01, `裁剪后名义应 ≤ $63.00，实得 $${d.positionSizeUsd.toFixed(2)}`);
  assert.ok(
    d.adjustments.some((a) => a.includes('单笔风险硬上限 3.50%')),
    `调整日志应写明单笔风险硬上限：${JSON.stringify(d.adjustments)}`,
  );
});

test('★★★ Switch A2：逐仓保守强平距 ≥ 2.5×SL 硬校验（自动降杠杆、过宽止损拒单、加仓同步受约束）', () => {
  const aggCfg = unboundedAiManagedConfig('aggressive');
  const snaps = new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]);
  const radar = new Map([['SOLUSDT', { score: 85, tier: 'strong' as const }]]);

  // 1) 15x 杠杆（liqDist = 100/15 - 0.5 = 6.17%），3.5% SL（2.5×SL = 8.75%）→ maxSafeLev = floor(100 / 9.25) = 10x
  const clamped = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 15,
        positionSizeUsd: 100,
        stopLoss: 96.5, // 3.5% SL
        takeProfit: 112,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(clamped.approved.length, 1, clamped.rejected[0]?.reason ?? '');
  assert.equal(clamped.approved[0]!.leverage, 10, '应自动将 15x 向下钳制至 10x');
  assert.ok(
    clamped.approved[0]!.adjustments.some((a) => a.includes('为满足强平距 ≥ 2.5×SL 硬约束已降杠杆')),
    `应清晰注明降杠杆理由：${JSON.stringify(clamped.approved[0]!.adjustments)}`,
  );

  // 2) 止损宽达 42%（2.5×42% + 0.5% = 105.5% → maxSafeLev = 0 < 1）→ 直接拒单
  const tooWide = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 2,
        positionSizeUsd: 100,
        stopLoss: 58, // 42% SL
        takeProfit: 200,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, maxInitialStopPct: 0 },
    }),
  );
  assert.equal(tooWide.approved.length, 0);
  assert.match(tooWide.rejected[0]?.reason ?? '', /≥ 2\.5×SL/);

  // 3) reviewAdd 中已有仓位 15x + 3.5% SL 同样自动降杠杆到 10x
  const addVerdict = engine.review(
    [
      addDecision({
        symbol: 'SOLUSDT',
        positionSizeUsd: 30,
        stopLoss: 96.5, // 3.5% SL
        takeProfit: 115,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 80, marginUsed: 20, positionCount: 1 },
      positions: new Map([
        [
          'SOLUSDT',
          position({
            symbol: 'SOLUSDT',
            side: 'long',
            quantity: 0.5,
            entryPrice: 100,
            markPrice: 100,
            leverage: 15,
            notional: 50,
            marginUsed: 3.33,
            stopLoss: 96.5,
            takeProfit: 115,
          }),
        ],
      ]),
      snapshots: snaps,
      minNotionalOf: () => 5,
    }),
  );
  assert.equal(addVerdict.approved.length, 1, addVerdict.rejected[0]?.reason ?? '');
  assert.equal(addVerdict.approved[0]!.leverage, 10);
  assert.ok(
    addVerdict.approved[0]!.adjustments.some((a) => a.includes('为满足强平距 ≥ 2.5×SL 硬约束已降杠杆')),
  );
});

test('★★★ Switch D（BTC 4h Macro Regime 预留接口）：逆势硬拒绝新开仓（放行加仓）与逆势单笔风险乘数缩放', () => {
  const aggCfg = unboundedAiManagedConfig('aggressive'); // 3.5% 单笔
  const snaps = new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]);
  const radar = new Map([['SOLUSDT', { score: 84, tier: 'strong' as const }]]);

  // 1) blockCounterMacroRegime=true：硬拦截新开仓，但放行已有持仓的 add_to_position
  const blockedOpen = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 97.5,
        takeProfit: 110,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: radar,
        strongThreshold: 75,
        blockCounterMacroRegime: true,
        macroRegimeLabel: 'BTC 4h 空头趋势',
      },
    }),
  );
  assert.equal(blockedOpen.approved.length, 0);
  assert.match(blockedOpen.rejected[0]?.reason ?? '', /BTC 4h 宏观 Regime 逆势拦截.*BTC 4h 空头趋势/);

  const allowedAdd = engine.review(
    [
      addDecision({
        symbol: 'SOLUSDT',
        positionSizeUsd: 20,
        stopLoss: 97.5,
        takeProfit: 112,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 80, marginUsed: 20, positionCount: 1 },
      positions: new Map([
        [
          'SOLUSDT',
          position({
            symbol: 'SOLUSDT',
            side: 'long',
            quantity: 0.5,
            entryPrice: 100,
            markPrice: 100,
            leverage: 10,
            notional: 50,
            marginUsed: 5,
            stopLoss: 97.5,
            takeProfit: 112,
          }),
        ],
      ]),
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: radar,
        strongThreshold: 75,
        blockCounterMacroRegime: true,
        macroRegimeLabel: 'BTC 4h 空头趋势',
      },
    }),
  );
  assert.equal(allowedAdd.approved.length, 1, `加仓不应被 blockCounterMacroRegime 阻塞：${allowedAdd.rejected[0]?.reason ?? ''}`);

  // 2) macroRegimeRiskMultiplier=0.5：单笔风险上限由 3.5% 减半至 1.75%（$1.75 / 2.5% SL = $70 名义）
  const halfRisk = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 10,
        positionSizeUsd: 140, // 原始 3.5% 风险
        stopLoss: 97.5, // 2.5% SL
        takeProfit: 110,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: radar,
        strongThreshold: 75,
        macroRegimeRiskMultiplier: 0.5,
        macroRegimeLabel: 'BTC 4h 空头趋势',
      },
    }),
  );
  assert.equal(halfRisk.approved.length, 1, halfRisk.rejected[0]?.reason ?? '');
  assert.ok(
    halfRisk.approved[0]!.positionSizeUsd <= 70.1,
    `逆势 ×0.5 后名义应 ≤ $70.00，实得 $${halfRisk.approved[0]!.positionSizeUsd.toFixed(2)}`,
  );
  assert.ok(
    halfRisk.approved[0]!.adjustments.some((a) => a.includes('宏观Regime(BTC 4h 空头趋势)乘数×0.5')),
    `调整日志应写明宏观 Regime 乘数：${JSON.stringify(halfRisk.approved[0]!.adjustments)}`,
  );
});

test('★★★ Switch B：默认开启观察档硬拦截（watch<75 市价与限价全拦），放行 strong≥75 近价 LIMIT，显式配置支持 half_risk 与关闭', () => {
  assert.equal(MANAGED_GUARD_DEFAULTS.enforceWatchTierGuard, true);
  assert.equal(MANAGED_GUARD_DEFAULTS.watchTierMode, 'block');

  const aggCfg = unboundedAiManagedConfig('aggressive');
  const snaps = new Map([
    ['NEARUSDT', snapshot('NEARUSDT', 3.0)],
    ['SOLUSDT', snapshot('SOLUSDT', 100)],
  ]);
  const radar = new Map<string, { score: number; tier: 'strong' | 'watch' | 'skip' }>([
    ['NEARUSDT', { score: 71, tier: 'watch' }],
    ['SOLUSDT', { score: 78, tier: 'strong' }],
  ]);

  // 1) 默认配置（不传 enforceWatchTierGuard/watchTierMode）：watch(<75) 无论市价还是近价 LIMIT 均硬拦截
  const watchMarket = engine.review(
    [
      openDecision({
        symbol: 'NEARUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 8,
        positionSizeUsd: 60,
        stopLoss: 2.94,
        takeProfit: 3.2,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(watchMarket.approved.length, 0);
  assert.match(watchMarket.rejected[0]?.reason ?? '', /低分观察\/弱势档硬拦截.*三类可执行原型/);

  const watchPassiveLimit = engine.review(
    [
      openDecision({
        symbol: 'NEARUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 2.97, // -1.0% 近价被动限价
        leverage: 8,
        positionSizeUsd: 60,
        stopLoss: 2.91,
        takeProfit: 3.2,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(watchPassiveLimit.approved.length, 0, '默认 block 模式下 watch(<75) 限价单也必须硬拦截');

  // 2) strong(≥75) 显式 allowPassiveLimitEntry=true 时近价被动 LIMIT 放行；默认 ai_managed 2.0 全面硬拦限价接刀
  const strongDefaultLimitBlocked = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 99.0,
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 97.0,
        takeProfit: 106.0,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(strongDefaultLimitBlocked.approved.length, 0, '止血 A 默认 ai_managed 2.0 必须硬拦 strong 档被动 LIMIT');
  assert.match(strongDefaultLimitBlocked.rejected[0]?.reason ?? '', /智能托管 2\.0 禁限价接刀/);

  const strongNearLimit = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 99.0, // -1.0% 近价被动 Maker LIMIT
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 97.0,
        takeProfit: 106.0,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, allowPassiveLimitEntry: true },
    }),
  );
  assert.equal(strongNearLimit.approved.length, 1, `显式 allowPassiveLimitEntry=true 时 strong(≥75) 近价 LIMIT 应放行：${strongNearLimit.rejected[0]?.reason ?? ''}`);

  // 3) 显式 watchTierMode='half_risk'：保留观察档被动 Maker 限价半仓风险 + 杠杆封顶，同时仍拦截市价
  const halfRiskLimit = engine.review(
    [
      openDecision({
        symbol: 'NEARUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 2.97,
        leverage: 15,
        positionSizeUsd: 120,
        stopLoss: 2.9106, // 2.0% SL
        takeProfit: 3.2,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, watchTierMode: 'half_risk' },
    }),
  );
  assert.equal(halfRiskLimit.approved.length, 1, halfRiskLimit.rejected[0]?.reason ?? '');
  assert.equal(halfRiskLimit.approved[0]!.leverage, 8);
  assert.ok((halfRiskLimit.approved[0]!.riskUsd ?? 0) <= 1.01);

  // 4) 显式 enforceWatchTierGuard=false：关闭拦截，放行观察档市价单
  const guardOff = engine.review(
    [
      openDecision({
        symbol: 'NEARUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 60,
        stopLoss: 2.94,
        takeProfit: 3.2,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, enforceWatchTierGuard: false },
    }),
  );
  assert.equal(guardOff.approved.length, 1, guardOff.rejected[0]?.reason ?? '');
});

test('★★★ P1-1 & P1-3：tickSizeOf 消除低精度币种半 tick 尾差误拒 + ApprovedAdjust 精确标明 stopChanged/targetChanged 并拒无变更撤挂', () => {
  const adaPos = position({
    symbol: 'ADAUSDT',
    side: 'long',
    quantity: 500,
    entryPrice: 0.148,
    markPrice: 0.155,
    stopLoss: 0.14894, // 旧库未对齐 tick=0.0001 的浮点
    takeProfit: 0.165,
    leverage: 10,
    notional: 77.5,
    marginUsed: 7.75,
  });
  const adaEnv = environment({
    positions: new Map([['ADAUSDT', adaPos]]),
    snapshots: new Map([['ADAUSDT', snapshot('ADAUSDT', 0.155)]]),
    tickSizeOf: (s) => (s === 'ADAUSDT' ? 0.0001 : null),
  });

  // 1) 差 0.00004 (0.4 tick <= 0.51 tick) + 止盈抬高 → 放行，吸附原 SL，stopChanged=false, targetChanged=true
  const dustAdjust = engine.review(
    [adjustDecision({ symbol: 'ADAUSDT', stopLoss: 0.1489, takeProfit: 0.17 })],
    adaEnv,
  );
  assert.equal(dustAdjust.approved.length, 1, dustAdjust.rejected[0]?.reason ?? '');
  const adj = dustAdjust.approved[0]!;
  assert.ok(isApprovedAdjust(adj), 'reviewAdjust 放行结果必须是 ApprovedAdjust');
  assert.equal(adj.stopLoss, 0.14894);
  assert.equal(adj.takeProfit, 0.17);
  assert.equal(adj.stopChanged, false);
  assert.equal(adj.targetChanged, true);

  // 2) 真实放宽 ≥1 tick (0.14894 → 0.1488, 差 0.00014 > 0.000051) → 严拒
  const loosen = engine.review(
    [adjustDecision({ symbol: 'ADAUSDT', stopLoss: 0.1488, takeProfit: 0.17 })],
    adaEnv,
  );
  assert.equal(loosen.approved.length, 0);
  assert.match(loosen.rejected[0]?.reason ?? '', /多头止损只能往上移/);

  // 3) 只改止损（takeProfit=null）→ stopChanged=true, targetChanged=false，且 takeProfit 向后兼容回填原值
  const stopOnly = engine.review(
    [adjustDecision({ symbol: 'ADAUSDT', stopLoss: 0.151, takeProfit: null })],
    adaEnv,
  );
  assert.equal(stopOnly.approved.length, 1, stopOnly.rejected[0]?.reason ?? '');
  const adjStopOnly = stopOnly.approved[0]!;
  assert.ok(isApprovedAdjust(adjStopOnly));
  assert.equal(adjStopOnly.stopChanged, true);
  assert.equal(adjStopOnly.targetChanged, false);
  assert.equal(adjStopOnly.takeProfit, 0.165);

  // 4) 止损与止盈均在容差内无实质变更 → 直接拒单，杜绝无意义撤挂
  const noop = engine.review(
    [adjustDecision({ symbol: 'ADAUSDT', stopLoss: 0.1489, takeProfit: 0.165 })],
    adaEnv,
  );
  assert.equal(noop.approved.length, 0);
  assert.match(noop.rejected[0]?.reason ?? '', /止损与止盈均无实质变更/);

  // 5) followupStopProblem（减仓附带止损）同样用 tickSizeOf 容差：TRUMPUSDT tick=0.001, old=0.709148, req=0.709 吸附保留
  const trumpPos = position({
    symbol: 'TRUMPUSDT',
    side: 'long',
    quantity: 100,
    entryPrice: 0.70,
    markPrice: 0.73,
    stopLoss: 0.709148,
    takeProfit: 0.80,
    leverage: 10,
    notional: 73,
    marginUsed: 7.3,
  });
  const trumpEnv = environment({
    positions: new Map([['TRUMPUSDT', trumpPos]]),
    snapshots: new Map([['TRUMPUSDT', snapshot('TRUMPUSDT', 0.73)]]),
    tickSizeOf: (s) => (s === 'TRUMPUSDT' ? 0.001 : null),
  });
  const reduceDustOk = engine.review(
    [reduceDecision({ symbol: 'TRUMPUSDT', reducePercent: 30, stopLoss: 0.709 })],
    trumpEnv,
  );
  assert.equal(reduceDustOk.approved.length, 1, reduceDustOk.rejected[0]?.reason ?? '');
  assert.equal(reduceDustOk.approved[0]!.stopLoss, 0.709148, '减仓附带止损落入半 tick 尾差应吸附原止损而非丢弃');
  assert.equal(reduceDustOk.approved[0]!.adjustments.some((a) => a.includes('未采用')), false);

  const reduceRealLoosen = engine.review(
    [reduceDecision({ symbol: 'TRUMPUSDT', reducePercent: 30, stopLoss: 0.708 })],
    trumpEnv,
  );
  assert.equal(reduceRealLoosen.approved.length, 1);
  assert.equal(reduceRealLoosen.approved[0]!.stopLoss, null, '真实放宽 ≥1 tick 仍必须丢弃');
  assert.equal(reduceRealLoosen.approved[0]!.adjustments.some((a) => a.includes('未采用')), true);
});

test('★★★ P1-4：reviewReduce 用 quantityFor 实算 stepSize 量化可减量，复现并拦截 BTC 0.002×30%→0 漏洞', () => {
  const step = 0.001;
  const btcPrice = 85_000;
  const btcEnv = environment({
    positions: new Map([
      [
        'BTCUSDT',
        position({
          symbol: 'BTCUSDT',
          side: 'long',
          quantity: 0.002,
          entryPrice: btcPrice,
          markPrice: btcPrice,
          notional: 0.002 * btcPrice,
          leverage: 10,
          marginUsed: 17,
        }),
      ],
    ]),
    snapshots: new Map([['BTCUSDT', snapshot('BTCUSDT', btcPrice)]]),
    minNotionalOf: () => 5, // 5 / 85000 = 0.0000588 → step=0.001 向下取整为 minQty=0（旧代码因此完全跳过校验！）
    quantityFor: (_s, notionalUsd, p) => Math.floor(notionalUsd / p / step + 1e-12) * step,
  });

  // 1) BTC 0.002 × 30% = 0.0006 → stepSize=0.001 取整为 0 → 必须在风控层直接拒单！
  const zeroCut = engine.review([reduceDecision({ symbol: 'BTCUSDT', reducePercent: 30 })], btcEnv);
  assert.equal(zeroCut.approved.length, 0, 'BTC 0.002 × 30% 量化为 0 时必须在风控层拦截');
  assert.match(zeroCut.rejected[0]?.reason ?? '', /实际可减数量为 0/);

  // 2) 量化后达到整仓（如 0.001 持仓且 quantityFor 返回 0.001）→ 拒绝并提示用 close_*
  const fullCutEnv = environment({
    positions: new Map([
      [
        'BTCUSDT',
        position({
          symbol: 'BTCUSDT',
          side: 'long',
          quantity: 0.001,
          entryPrice: btcPrice,
          markPrice: btcPrice,
          notional: 0.001 * btcPrice,
          leverage: 10,
          marginUsed: 8.5,
        }),
      ],
    ]),
    snapshots: new Map([['BTCUSDT', snapshot('BTCUSDT', btcPrice)]]),
    minNotionalOf: () => 5,
    quantityFor: () => 0.001,
  });
  const fullCut = engine.review([reduceDecision({ symbol: 'BTCUSDT', reducePercent: 90 })], fullCutEnv);
  assert.equal(fullCut.approved.length, 0);
  assert.match(fullCut.rejected[0]?.reason ?? '', /已达到或超过当前持仓/);

  // 3) 合法可拆分减仓（BTC 0.002 × 50% = 0.001，余仓 0.001）→ 放行且写明真实量化数量 0.001
  const validCut = engine.review([reduceDecision({ symbol: 'BTCUSDT', reducePercent: 50 })], btcEnv);
  assert.equal(validCut.approved.length, 1, validCut.rejected[0]?.reason ?? '');
  assert.equal(validCut.approved[0]!.quantity, 0.001);
  assert.ok(Math.abs(validCut.approved[0]!.positionSizeUsd - 85) < 1e-6);
});

test('★★★ P1-6：reviewAdd 显式拒绝 entryType === limit，杜绝限价加仓静默变市价', () => {
  const verdict = engine.review(
    [
      addDecision({
        symbol: 'BTCUSDT',
        entryType: 'limit',
        limitPrice: 67_500,
        positionSizeUsd: 100,
      }),
    ],
    withPosition(),
  );
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]?.reason ?? '', /加仓当前仅支持市价单，禁止限价加仓/);
});

test('★★★ Switch D 方向性校验：BTC 4h 空头趋势 blockCounterMacroRegime=true 仅硬拦逆势多单，放行顺势空单；震荡 flat 多空全放行', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const radarBySymbol = new Map<string, { score: number; tier: 'strong' | 'watch' | 'skip' }>([
    ['SOLUSDT', { score: 82, tier: 'strong' }],
    ['ETHUSDT', { score: 80, tier: 'strong' }],
  ]);

  // 1) BTC 4h 空头趋势 ('down')：同批提 open_long(SOL) + open_short(ETH) → 逆势多单被硬拦，顺势空单放行
  const bearVerdict = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 5,
        positionSizeUsd: 100,
        stopLoss: 147,
        takeProfit: 160,
      }),
      openDecision({
        symbol: 'ETHUSDT',
        action: 'open_short',
        leverage: 5,
        positionSizeUsd: 100,
        stopLoss: 2550,
        takeProfit: 2350,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 0 },
      snapshots: new Map([
        ['SOLUSDT', snapshot('SOLUSDT', 150)],
        ['ETHUSDT', snapshot('ETHUSDT', 2500)],
      ]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol,
        strongThreshold: 75,
        macroTrendDirection: 'down',
        macroRegimeLabel: 'BTC 4h 空头趋势',
        blockCounterMacroRegime: true,
      },
    }),
  );
  assert.equal(bearVerdict.rejected.length, 1);
  assert.equal(bearVerdict.rejected[0]!.decision.symbol, 'SOLUSDT');
  assert.match(bearVerdict.rejected[0]!.reason, /BTC 4h 宏观 Regime 逆势拦截/);
  assert.equal(bearVerdict.approved.length, 1, `顺势空单应放行: ${JSON.stringify(bearVerdict.rejected)}`);
  assert.equal(bearVerdict.approved[0]!.symbol, 'ETHUSDT');

  // 2) BTC 4h 震荡中性 ('flat')：即使 blockCounterMacroRegime=true，多空均放行
  const flatVerdict = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 5,
        positionSizeUsd: 100,
        stopLoss: 147,
        takeProfit: 160,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 0 },
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 150)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol,
        strongThreshold: 75,
        macroTrendDirection: 'flat',
        macroRegimeLabel: 'BTC 4h 震荡中性',
        blockCounterMacroRegime: true,
      },
    }),
  );
  assert.equal(flatVerdict.approved.length, 1, flatVerdict.rejected[0]?.reason ?? '');
});

test('★★★ Stage 2 AI500 v3 软分层多原型准入 + wallBlocked 空间硬拦截（独立于 enforceWatchTierGuard）+ noteTriggeredSymbols', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const snaps = new Map([
    ['WALLUSDT', snapshot('WALLUSDT', 100)],
    ['PBUSDT', snapshot('PBUSDT', 50)],
    ['NOTEUSDT', snapshot('NOTEUSDT', 20)],
    ['ZOMBIEUSDT', snapshot('ZOMBIEUSDT', 10)],
  ]);
  const radar = new Map([
    ['WALLUSDT', { score: 85, tier: 'strong' as const, headroomToWallAtr: 0.45, wallBlocked: true, qualified: false }],
    ['PBUSDT', { score: 69, tier: 'watch' as const, archetype: 'pullback' as const, archetypeScore: 79, headroomToWallAtr: 2.2, wallBlocked: false, qualified: true }],
    ['NOTEUSDT', { score: 66, tier: 'watch' as const, wallBlocked: false, qualified: false }],
    ['ZOMBIEUSDT', { score: 62, tier: 'skip' as const, wallBlocked: false, qualified: false }],
  ]);

  // 1) wallBlocked === true 即使 strong(85) 且显式 enforceWatchTierGuard=false 也必须硬拦截
  const wallRes = engine.review(
    [
      openDecision({
        symbol: 'WALLUSDT',
        action: 'open_long',
        leverage: 5,
        positionSizeUsd: 100,
        stopLoss: 98,
        takeProfit: 106,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, enforceWatchTierGuard: false },
    }),
  );
  assert.equal(wallRes.approved.length, 0);
  assert.match(wallRes.rejected[0]?.reason ?? '', /顺向贴墙无空间/);

  // 2) qualified=true (69 分回踩原型) 在默认 block 模式下放行；noteTriggeredSymbols 不再豁免 score < strongThreshold(75) 弱币
  const softRes = engine.review(
    [
      openDecision({
        symbol: 'PBUSDT',
        action: 'open_long',
        leverage: 5,
        positionSizeUsd: 50,
        stopLoss: 49,
        takeProfit: 53,
      }),
      openDecision({
        symbol: 'NOTEUSDT',
        action: 'open_long',
        leverage: 5,
        positionSizeUsd: 50,
        stopLoss: 19.6,
        takeProfit: 21.2,
      }),
      openDecision({
        symbol: 'ZOMBIEUSDT',
        action: 'open_long',
        leverage: 5,
        positionSizeUsd: 50,
        stopLoss: 9.8,
        takeProfit: 10.6,
      }),
    ],
    environment({
      config: { ...cfg, throttle: { ...cfg.throttle, maxEntriesPerCycle: 5, maxEntriesPerHour: 10 } },
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: radar,
        strongThreshold: 75,
        noteTriggeredSymbols: new Set(['NOTEUSDT', 'ZOMBIEUSDT']),
      },
    }),
  );
  assert.deepEqual(
    softRes.approved.map((d) => d.symbol),
    ['PBUSDT'],
    `仅 qualified 达标应放行，低分 noteTriggered(<75) 与僵尸盘须拦截，拒绝: ${JSON.stringify(softRes.rejected)}`,
  );
  assert.deepEqual(
    softRes.rejected.map((r) => r.decision.symbol),
    ['NOTEUSDT', 'ZOMBIEUSDT'],
  );
});

test('★★★ 止血 A 呼吸空间护栏（HYPE #116 / MANTRA #112 实盘回归）：滚仓与保本上移止损必须距现价 ≥ 1.2×ATR15m', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const snaps = new Map([['HYPEUSDT', snapshot('HYPEUSDT', 70.54)]]);
  const positions = new Map([
    [
      'HYPEUSDT',
      {
        id: 116,
        traderId: 21,
        symbol: 'HYPEUSDT',
        side: 'long' as const,
        quantity: 1.0,
        entryPrice: 69.74,
        markPrice: 70.54,
        leverage: 15,
        liquidationPrice: 65.0,
        unrealizedPnl: 0.8,
        unrealizedPnlPercent: 17.2,
        peakPnlPercent: 17.2,
        marginUsed: 4.65,
        notional: 70.54,
        stopLoss: 68.9,
        takeProfit: 71.8,
        openedAt: new Date().toISOString(),
        openReasoning: 'breakout',
      },
    ],
  ]);
  // atr15mPct = 1.0% → 1.2×ATR15m = 1.2% = 0.8465（70.54 下方至少要留到 69.69 以下）
  const managedGuard = {
    radarBySymbol: new Map([['HYPEUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.0 }]]),
    strongThreshold: 75,
  };
  const env = environment({
    config: cfg,
    account: { equity: 50, availableBalance: 45, marginUsed: 5, positionCount: 1 },
    positions,
    snapshots: snaps,
    minNotionalOf: () => 5,
    managedGuard,
  });

  // 1) 精确复现 HYPE #116：在 70.54 加仓并把合并止损塞到 70.08（距现价仅 0.65% = 0.65×ATR < 1.2×ATR）→ 硬拦截
  const tightAdd = engine.review(
    [
      addDecision({
        symbol: 'HYPEUSDT',
        entryType: 'market',
        positionSizeUsd: 25,
        stopLoss: 70.08,
        takeProfit: 72.5,
      }),
    ],
    env,
  );
  assert.equal(tightAdd.approved.length, 0, '合并止损距现价 < 1.2×ATR15m 的追高加仓必须硬拦截');
  assert.match(tightAdd.rejected[0]?.reason ?? '', /滚仓防贴脸扫损拦截/);

  // 2) adjust_protection 将止损移到保本/盈利侧 70.08（距现价 0.65×ATR < 1.2×ATR）→ 硬拦截
  const tightAdjust = engine.review(
    [
      {
        ...openDecision({ symbol: 'HYPEUSDT' }),
        action: 'adjust_protection' as const,
        stopLoss: 70.08,
        takeProfit: 72.5,
      },
    ],
    env,
  );
  assert.equal(tightAdjust.approved.length, 0, '保本/盈利侧贴脸移止损 < 1.2×ATR15m 必须硬拦截');
  assert.match(tightAdjust.rejected[0]?.reason ?? '', /防贴脸扫损拦截/);

  // 3) 留足 ≥ 1.2×ATR15m 呼吸空间（现价涨到 71.20，移保本止损到 69.90 → 距 1.83% = 1.83×ATR ≥ 1.2×ATR）→ 正常放行
  const wideEnv = environment({
    config: cfg,
    account: { equity: 50, availableBalance: 45, marginUsed: 5, positionCount: 1 },
    positions: new Map([['HYPEUSDT', { ...positions.get('HYPEUSDT')!, markPrice: 71.2 }]]),
    snapshots: new Map([['HYPEUSDT', snapshot('HYPEUSDT', 71.2)]]),
    minNotionalOf: () => 5,
    managedGuard,
  });
  const wideAdjust = engine.review(
    [
      {
        ...openDecision({ symbol: 'HYPEUSDT' }),
        action: 'adjust_protection' as const,
        stopLoss: 69.9,
        takeProfit: 73.5,
      },
    ],
    wideEnv,
  );
  assert.equal(wideAdjust.approved.length, 1, `留足 ≥ 1.2×ATR15m 的保本上移应放行：${wideAdjust.rejected[0]?.reason ?? ''}`);
});

test('★★★ AI500 精选准入（4 切分 OOS 验证）：compression 蓄势预警硬拦截，同向 strong≥75 顺滑主趋势(none)放行，逆向或低分 none 仍拦截', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const snaps = new Map([
    ['NONEUSDT', snapshot('NONEUSDT', 100)],
    ['OPPUSDT', snapshot('OPPUSDT', 100)],
    ['WNONEUSDT', snapshot('WNONEUSDT', 100)],
    ['COMPUSDT', snapshot('COMPUSDT', 50)],
    ['IGNUSDT', snapshot('IGNUSDT', 20)],
  ]);
  const radar = new Map([
    ['NONEUSDT', { score: 86, tier: 'strong' as const, bias: 'long' as const, archetype: 'none' as const, qualified: false }],
    ['OPPUSDT', { score: 86, tier: 'strong' as const, bias: 'long' as const, archetype: 'none' as const, qualified: false }],
    ['WNONEUSDT', { score: 70, tier: 'watch' as const, bias: 'long' as const, archetype: 'none' as const, qualified: false }],
    ['COMPUSDT', { score: 82, tier: 'strong' as const, bias: 'long' as const, archetype: 'compression' as const, qualified: false }],
    ['IGNUSDT', { score: 71, tier: 'watch' as const, bias: 'long' as const, archetype: 'ignition' as const, qualified: true }],
  ]);

  // 1) 同向 strong=86 none + ignition qualified → 放行（占满 2 槽）；compression / 逆向 strong / 低分 watch none → 全拦
  const res = engine.review(
    [
      openDecision({ symbol: 'COMPUSDT', action: 'open_long', leverage: 10, positionSizeUsd: 60, stopLoss: 49, takeProfit: 53 }),
      openDecision({ symbol: 'OPPUSDT', action: 'open_short', leverage: 10, positionSizeUsd: 60, stopLoss: 102, takeProfit: 94 }),
      openDecision({ symbol: 'WNONEUSDT', action: 'open_long', leverage: 10, positionSizeUsd: 60, stopLoss: 98, takeProfit: 106 }),
      openDecision({ symbol: 'NONEUSDT', action: 'open_long', leverage: 10, positionSizeUsd: 60, stopLoss: 98, takeProfit: 106 }),
      openDecision({ symbol: 'IGNUSDT', action: 'open_long', leverage: 10, positionSizeUsd: 60, stopLoss: 19.6, takeProfit: 21.2 }),
    ],
    environment({
      config: { ...cfg, throttle: { ...cfg.throttle, maxEntriesPerCycle: 5, maxEntriesPerHour: 10 } },
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.deepEqual(
    res.approved.map((d) => d.symbol),
    ['NONEUSDT', 'IGNUSDT'],
    `同向 strong none 与可执行原型达标应放行，拒绝: ${JSON.stringify(res.rejected)}`,
  );
  assert.equal(res.rejected.length, 3);
  assert.match(res.rejected[0]?.reason ?? '', /波动压缩蓄势预警拦截/);
  assert.match(res.rejected[1]?.reason ?? '', /低分观察\/弱势档硬拦截.*方向相反/);
  assert.match(res.rejected[2]?.reason ?? '', /低分观察\/弱势档硬拦截/);

  // 2) archetype='compression' 若命中观察笔记价位直连触发且评分 ≥ 55 → 允许放行评估
  const noteRes = engine.review(
    [
      openDecision({ symbol: 'COMPUSDT', action: 'open_long', leverage: 10, positionSizeUsd: 60, stopLoss: 49, takeProfit: 53 }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: radar,
        strongThreshold: 75,
        noteTriggeredSymbols: new Set(['COMPUSDT']),
      },
    }),
  );
  assert.equal(noteRes.approved.length, 1, `观察笔记价位直连触发应放行：${noteRes.rejected[0]?.reason ?? ''}`);
});

test('★★★ 全链路审计回归（P0-1 / P1-5 / P1-8）：未评分标的 fail-closed、异向笔记禁豁免、加仓回落原止损须复查 1.2×ATR', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const snaps = new Map([
    ['UNRATEDUSDT', snapshot('UNRATEDUSDT', 100)],
    ['NOTEUSDT', snapshot('NOTEUSDT', 100)],
    ['ADDUSDT', snapshot('ADDUSDT', 105)],
  ]);

  // 1) P0-1: requireRadarEntryForOpen=true 时，radarBySymbol 缺失该标的必须 fail-closed 拦截
  const unratedRes = engine.review(
    [
      openDecision({
        symbol: 'UNRATEDUSDT',
        action: 'open_long',
        leverage: 10,
        positionSizeUsd: 60,
        stopLoss: 98,
        takeProfit: 106,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map(),
        strongThreshold: 75,
        requireRadarEntryForOpen: true,
      },
    }),
  );
  assert.equal(unratedRes.approved.length, 0, '未入池未评分标的不得放行');
  assert.match(unratedRes.rejected[0]?.reason ?? '', /未评级标的硬拦截/);

  // 2) P1-8: 偏多笔记（bias='long'）不可豁免反向开空（open_short）
  const wrongSideNoteRes = engine.review(
    [
      openDecision({
        symbol: 'NOTEUSDT',
        action: 'open_short',
        leverage: 10,
        positionSizeUsd: 60,
        stopLoss: 102,
        takeProfit: 94,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([
          ['NOTEUSDT', { score: 62, tier: 'watch' as const, bias: 'short' as const, archetype: 'none' as const, qualified: false }],
        ]),
        strongThreshold: 75,
        noteTriggeredSymbols: new Set(['NOTEUSDT']),
        noteTriggeredBiasBySymbol: new Map([['NOTEUSDT', 'long']]),
      },
    }),
  );
  assert.equal(wrongSideNoteRes.approved.length, 0, '偏多笔记绝不可豁免反向开空');

  // 3) P1-5: add_to_position 传 stopLoss=null 回落使用原仓紧止损（距现价 0.5×ATR < 1.2×ATR）时必须硬拦截
  const addFallbackTight = engine.review(
    [
      addDecision({
        symbol: 'ADDUSDT',
        positionSizeUsd: 20,
        stopLoss: null,
        takeProfit: 118,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 1 },
      positions: new Map([
        [
          'ADDUSDT',
          position({
            symbol: 'ADDUSDT',
            side: 'long',
            quantity: 0.5,
            entryPrice: 100,
            markPrice: 105,
            leverage: 10,
            notional: 52.5,
            marginUsed: 5.25,
            stopLoss: 104.4, // 距现价 105 仅 0.6 (< 1.2 × ATR=1.0)
            takeProfit: 118,
          }),
        ],
      ]),
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([
          ['ADDUSDT', { score: 82, tier: 'strong' as const, bias: 'long' as const, archetype: 'ignition' as const, qualified: true }],
        ]),
        strongThreshold: 75,
        atr15mBySymbol: new Map([['ADDUSDT', 1.0]]),
      },
    }),
  );
  assert.equal(addFallbackTight.approved.length, 0, '回落原紧止损 < 1.2×ATR15m 必须被拦截');
  assert.match(addFallbackTight.rejected[0]?.reason ?? '', /滚仓防贴脸扫损拦截/);
});

test('★★★ 实盘止漏回归：平衡档 max(1.5%, 2.4×ATR15m) 与进取档 max(1.0%, 1.6×ATR15m) 初始止损硬底线 + 笔记直连触发门槛对齐 strongThreshold=75', () => {
  const cfg = unboundedAiManagedConfig('balanced');
  const snaps = new Map([
    ['HYPEUSDT', snapshot('HYPEUSDT', 67.05)],
    ['BTCUSDT', snapshot('BTCUSDT', 90_000)],
  ]);

  // 1) 山寨 ATR15m=1.0%，模型给 2.16% (<2.4×ATR) 窄止损 → 硬拦截（对齐 90d 4 宇宙 WFO 复验高原）
  const tightAlt = engine.review(
    [
      openDecision({
        symbol: 'HYPEUSDT',
        action: 'open_short',
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 68.5, // 2.16% < 2.4×ATR(1.0%)
        takeProfit: 61.0,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([
          ['HYPEUSDT', { score: 80, tier: 'strong' as const, bias: 'short' as const, archetype: 'pullback' as const, qualified: true, atr15mPct: 1.0 }],
        ]),
        strongThreshold: 75,
      },
    }),
  );
  assert.equal(tightAlt.approved.length, 0, '初始止损 < 2.4×ATR15m 必须拦截');
  assert.match(tightAlt.rejected[0]?.reason ?? '', /初始止损过窄拦截（2\.4×ATR/);

  // 2) 低波主流 BTC ATR15m=0.4%：1.20% 止损虽 ≥ 2.4×0.4% 但低于 1.50% 绝对硬地板（与纯量化对齐防噪声洗损）须拦截；1.60% 正常放行
  const tooTightBtc = engine.review(
    [
      openDecision({
        symbol: 'BTCUSDT',
        action: 'open_long',
        leverage: 15,
        positionSizeUsd: 150,
        stopLoss: 88_920, // 1.20% < 1.50% floor
        takeProfit: 93_500,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 50,
      managedGuard: {
        radarBySymbol: new Map([
          ['BTCUSDT', { score: 82, tier: 'strong' as const, bias: 'long' as const, archetype: 'pullback' as const, qualified: true, atr15mPct: 0.4 }],
        ]),
        strongThreshold: 75,
      },
    }),
  );
  assert.equal(tooTightBtc.approved.length, 0, '低波主流 1.20% < 1.50% 初始止损硬地板必须拦截');
  assert.match(tooTightBtc.rejected[0]?.reason ?? '', /初始止损过窄拦截.*1\.50%/);

  const calmBtc = engine.review(
    [
      openDecision({
        symbol: 'BTCUSDT',
        action: 'open_long',
        leverage: 15,
        positionSizeUsd: 150,
        stopLoss: 88_560, // 1.60% >= max(1.50%, 2.4×0.4%)
        takeProfit: 95_000,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 50,
      managedGuard: {
        radarBySymbol: new Map([
          ['BTCUSDT', { score: 82, tier: 'strong' as const, bias: 'long' as const, archetype: 'pullback' as const, qualified: true, atr15mPct: 0.4 }],
        ]),
        strongThreshold: 75,
      },
    }),
  );
  assert.equal(calmBtc.approved.length, 1, `低波主流 ≥ max(1.5%, 2.4×ATR) 应正常放行：${calmBtc.rejected[0]?.reason ?? ''}`);

  // 3) 笔记直连触发：66 分观察档 (< 75) 不再豁免直通；76 分强关注同向且止损 ≥ 2.4×ATR 放行（可解锁 compression）
  const watchNoteBlocked = engine.review(
    [
      openDecision({
        symbol: 'HYPEUSDT',
        action: 'open_short',
        leverage: 8,
        positionSizeUsd: 90,
        stopLoss: 68.8, // 2.61% >= 2.4×ATR
        takeProfit: 60.0,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([
          ['HYPEUSDT', { score: 66, tier: 'watch' as const, bias: 'short' as const, archetype: 'none' as const, qualified: false, atr15mPct: 1.0 }],
        ]),
        strongThreshold: 75,
        noteTriggeredSymbols: new Set(['HYPEUSDT']),
        noteTriggeredBiasBySymbol: new Map([['HYPEUSDT', 'short']]),
      },
    }),
  );
  assert.equal(watchNoteBlocked.approved.length, 0, '笔记触发但评分 66 (<75 强关注门槛) 必须拦截');

  const strongNoteAllowed = engine.review(
    [
      openDecision({
        symbol: 'HYPEUSDT',
        action: 'open_short',
        leverage: 8,
        positionSizeUsd: 90,
        stopLoss: 68.8, // 2.61% >= 2.4×ATR
        takeProfit: 60.0,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([
          ['HYPEUSDT', { score: 76, tier: 'strong' as const, bias: 'short' as const, archetype: 'compression' as const, qualified: false, atr15mPct: 1.0 }],
        ]),
        strongThreshold: 75,
        noteTriggeredSymbols: new Set(['HYPEUSDT']),
        noteTriggeredBiasBySymbol: new Map([['HYPEUSDT', 'short']]),
      },
    }),
  );
  assert.equal(strongNoteAllowed.approved.length, 1, `笔记触发且 76 分同向达标应放行：${strongNoteAllowed.rejected[0]?.reason ?? ''}`);
});

test('★★★ P0 #6：Number.isFinite 全面拦截账户/保证金/置信度/挂单价/熔断 NaN 与 availableBalance=0 回退', () => {
  const aggCfg = unboundedAiManagedConfig('aggressive');

  // 1) availableBalance=0 或 NaN 且 marginBasedLimit=true 时，严禁 `availableBalance || equity` 误退回 equity
  for (const badAvail of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
    const v = engine.review(
      [openDecision({ positionSizeUsd: 100 })],
      environment({
        config: {
          ...aggCfg,
          riskControl: { ...aggCfg.riskControl, minConfidence: 0, minRiskRewardRatio: 0 },
        },
        account: { equity: 1000, availableBalance: badAvail, marginUsed: 0, positionCount: 0 },
      }),
    );
    assert.equal(v.approved.length, 0, `availableBalance=${String(badAvail)} 必须拒绝`);
  }

  // 2) equity / positionCount / marginUsed / confidence / limitPrice / stopLoss 非有限值全部拒单
  const nonFiniteEnvs: Array<{ label: string; d?: Partial<Decision>; env?: Partial<RiskEnvironment>; rc?: Partial<StrategyConfig['riskControl']> }> = [
    { label: 'equity=NaN', env: { account: { equity: Number.NaN, availableBalance: 900, marginUsed: 0, positionCount: 0 } } },
    { label: 'equity=Infinity', env: { account: { equity: Number.POSITIVE_INFINITY, availableBalance: 900, marginUsed: 0, positionCount: 0 } } },
    { label: 'positionCount=NaN', env: { account: { equity: 1000, availableBalance: 900, marginUsed: 0, positionCount: Number.NaN } } },
    { label: 'marginUsed=NaN', env: { account: { equity: 1000, availableBalance: 900, marginUsed: Number.NaN, positionCount: 0 } } },
    { label: 'confidence=NaN', d: { confidence: Number.NaN } },
    { label: 'minConfidence=NaN', rc: { minConfidence: Number.NaN } },
    { label: 'limitPrice=NaN', d: { entryType: 'limit', limitPrice: Number.NaN } },
    { label: 'limitPrice=Infinity', d: { entryType: 'limit', limitPrice: Number.POSITIVE_INFINITY } },
    { label: 'stopLoss=Infinity', d: { action: 'open_short', stopLoss: Number.POSITIVE_INFINITY, takeProfit: 60_000 } },
    { label: 'takeProfit=NaN', d: { takeProfit: Number.NaN } },
  ];
  for (const item of nonFiniteEnvs) {
    const baseCfg = defaultStrategyConfig();
    const cfg = item.rc ? configWith({ riskControl: { ...baseCfg.riskControl, ...item.rc } }) : baseCfg;
    const v = engine.review([openDecision(item.d)], environment({ config: cfg, ...item.env }));
    assert.equal(v.approved.length, 0, `${item.label} 不得穿透风控放行`);
  }

  // 3) checkCircuitBreakers 对 NaN / Infinity / 负权益 / 归零已实现亏损全部 fail-closed 拦截
  const cbCfg = defaultStrategyConfig();
  for (const bad of [
    { eq: Number.NaN, state: { dailyRealizedPnl: 0, highWaterEquity: 1000 } },
    { eq: Number.POSITIVE_INFINITY, state: { dailyRealizedPnl: 0, highWaterEquity: 1000 } },
    { eq: -10, state: { dailyRealizedPnl: 0, highWaterEquity: 1000 } },
    { eq: 1000, state: { dailyRealizedPnl: 0, highWaterEquity: Number.NaN } },
    { eq: 1000, state: { dailyRealizedPnl: Number.NaN, highWaterEquity: 1000 } },
    { eq: 0, state: { dailyRealizedPnl: -50, highWaterEquity: 0 } },
  ]) {
    const res = checkCircuitBreakers(cbCfg, bad.eq, bad.state);
    assert.equal(res.blocked, true, `checkCircuitBreakers 必须拦截异常状态 ${JSON.stringify(bad)}`);
  }
});

test('★★★ P0 #7：shouldCloseForDrawdown 在 [effectiveActivation, 2×effectiveActivation) 全域对 current 单调不逃逸', () => {
  // 20x 杠杆 × 0.10% 双边费 = 2.0% ROE → effectiveActivation = 8.0%, costBreakevenRoe = 2.4%
  const cfg = configWith({
    drawdownGuard: { enabled: true, activationPercent: 3, givebackRatio: 0.5 },
  });
  const peak = 10.0; // ∈ [8.0, 16.0)
  assert.equal(shouldCloseForDrawdown(position({ leverage: 20, peakPnlPercent: peak, unrealizedPnlPercent: 6.0 }), cfg).close, false);
  assert.equal(shouldCloseForDrawdown(position({ leverage: 20, peakPnlPercent: peak, unrealizedPnlPercent: 3.0 }), cfg).close, true);
  assert.equal(shouldCloseForDrawdown(position({ leverage: 20, peakPnlPercent: peak, unrealizedPnlPercent: 2.5 }), cfg).close, true);
  assert.equal(shouldCloseForDrawdown(position({ leverage: 20, peakPnlPercent: peak, unrealizedPnlPercent: 2.4 }), cfg).close, true);
  assert.equal(shouldCloseForDrawdown(position({ leverage: 20, peakPnlPercent: peak, unrealizedPnlPercent: 1.5 }), cfg).close, true);
  assert.equal(shouldCloseForDrawdown(position({ leverage: 20, peakPnlPercent: peak, unrealizedPnlPercent: 0 }), cfg).close, true);
  assert.equal(shouldCloseForDrawdown(position({ leverage: 20, peakPnlPercent: peak, unrealizedPnlPercent: -1.5 }), cfg).close, true);
});

test('★★★ P0 #5：reviewAdd 降杠杆后扣足原仓追加保证金并更新同批杠杆/保证金口径', () => {
  const aggCfg = unboundedAiManagedConfig('aggressive'); // marginBasedLimit=true, maxMarginUsage=85
  const snaps = new Map([
    ['SOLUSDT', snapshot('SOLUSDT', 100)],
    ['BTCUSDT', snapshot('BTCUSDT', 50_000)],
  ]);
  // 现有 SOL 多单：notional=60, leverage=15, marginUsed=4.0, SL=96.5 (3.5% SL → Step 6c 降杠杆至 10x)
  // 降杠杆 15x → 10x 需为原 $60 仓位补足保证金 60/10 - 4.0 = $2.00；
  // 加上新加仓 $50 (10x → $5.00)，本笔加仓实占 $7.00。
  // 账户可用余额 $8.00，marginUsed=$75.00（上限 $85.00，剩余裕量 $10.00）：
  // 扣除 $7.00 后仅剩 $1.00 可用（不足开 $200/20x=$10 的 BTC），同批后续 BTCUSDT 开仓只能被压到 $1.00 × 20 = $20（不足 BTC $50 下限而被拒）。
  const solPos = position({
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 0.6,
    entryPrice: 100,
    markPrice: 100,
    leverage: 15,
    notional: 60,
    marginUsed: 4.0,
    stopLoss: 96.5,
    takeProfit: 120,
  });
  const radar = new Map([
    ['SOLUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.5 }],
    ['BTCUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.0 }],
  ]);

  const batchVerdict = engine.review(
    [
      addDecision({ symbol: 'SOLUSDT', positionSizeUsd: 50, stopLoss: 96.5, takeProfit: 120 }),
      openDecision({
        symbol: 'BTCUSDT',
        action: 'open_long',
        leverage: 20,
        positionSizeUsd: 200, // 需 $10 保证金，若未扣原仓 $2 补足则会剩 $3（可开 $60 >= $50）从而错误放行！
        stopLoss: 49_000,
        takeProfit: 53_000,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 8, marginUsed: 75, positionCount: 1 },
      positions: new Map([['SOLUSDT', solPos]]),
      snapshots: snaps,
      minNotionalOf: (s) => (s === 'BTCUSDT' ? 50 : 5),
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(batchVerdict.approved.length, 1, '仅 SOLUSDT 加仓应通过，剩余余额不足 $2.5 应拦截 BTCUSDT');
  assert.equal(batchVerdict.approved[0]!.symbol, 'SOLUSDT');
  assert.equal(batchVerdict.approved[0]!.leverage, 10);
  assert.equal(batchVerdict.rejected.length, 1);
  assert.equal(batchVerdict.rejected[0]!.decision.symbol, 'BTCUSDT');

  // 若可用余额连原仓位降杠杆追加保证金 $2.00 都不足（仅剩 $1.50），必须直接拒绝加仓
  const starvedAdd = engine.review(
    [addDecision({ symbol: 'SOLUSDT', positionSizeUsd: 20, stopLoss: 96.5, takeProfit: 120 })],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 1.5, marginUsed: 75, positionCount: 1 },
      positions: new Map([['SOLUSDT', solPos]]),
      snapshots: snaps,
      minNotionalOf: () => 5,
    }),
  );
  assert.equal(starvedAdd.approved.length, 0);
  assert.match(starvedAdd.rejected[0]!.reason, /补足原仓位追加保证金/);
});

test('★★★ P1 #7：稳健档 allowMajorAltHalving 对 [ALT, BTC] 与 [BTC, ALT] 顺序无关，且 BTC 被拒时不误减半 ALT', () => {
  const consCfg = unboundedAiManagedConfig('conservative'); // risk=2% ($20), maxDir=5% ($50), allowMajorAltHalving=true
  const snaps = new Map([
    ['BTCUSDT', snapshot('BTCUSDT', 50_000)],
    ['SOLUSDT', snapshot('SOLUSDT', 100)],
  ]);
  const radar = new Map([
    ['BTCUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 0.8 }],
    ['SOLUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 0.8 }],
  ]);

  const btcOpen = openDecision({
    symbol: 'BTCUSDT',
    action: 'open_long',
    leverage: 10,
    positionSizeUsd: 1000, // 2% SL → $20 risk
    stopLoss: 49_000,
    takeProfit: 54_000,
  });
  const solOpen = openDecision({
    symbol: 'SOLUSDT',
    action: 'open_long',
    leverage: 5,
    positionSizeUsd: 1000, // 2% SL → 期望被同向主流减半压至 $10 risk ($500)
    stopLoss: 98,
    takeProfit: 108,
  });

  const env = environment({
    config: consCfg,
    account: { equity: 1000, availableBalance: 900, marginUsed: 0, positionCount: 0 },
    snapshots: snaps,
    minNotionalOf: () => 5,
    managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
  });

  const altFirst = engine.review([solOpen, btcOpen], env);
  const btcFirst = engine.review([btcOpen, solOpen], env);

  assert.equal(altFirst.approved.length, 2, JSON.stringify(altFirst.rejected));
  assert.equal(btcFirst.approved.length, 2, JSON.stringify(btcFirst.rejected));

  const solAltFirst = altFirst.approved.find((d) => d.symbol === 'SOLUSDT')!;
  const solBtcFirst = btcFirst.approved.find((d) => d.symbol === 'SOLUSDT')!;
  assert.ok(Math.abs(solAltFirst.positionSizeUsd - 500) < 1, `[ALT, BTC] 时 SOL 必须被减半至 ~$500，实得 ${solAltFirst.positionSizeUsd}`);
  assert.ok(Math.abs(solBtcFirst.positionSizeUsd - solAltFirst.positionSizeUsd) < 1e-6, '两种输入顺序对 SOL 批出名义必须一致');
  assert.ok(solAltFirst.adjustments.some((a) => /同向山寨风险减半上限/.test(a)));

  // 反面：当同批 BTC 因贴墙被拒时，SOL 不得被误减半，仍拿满 2% ($20 risk → $1000)
  const blockedBtcEnv = environment({
    config: consCfg,
    account: { equity: 1000, availableBalance: 900, marginUsed: 0, positionCount: 0 },
    snapshots: snaps,
    minNotionalOf: () => 5,
    managedGuard: {
      radarBySymbol: new Map([
        ['BTCUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 0.8, wallBlocked: true }],
        ['SOLUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 0.8 }],
      ]),
      strongThreshold: 75,
    },
  });
  const onlySol = engine.review([solOpen, btcOpen], blockedBtcEnv);
  assert.equal(onlySol.approved.length, 1);
  assert.equal(onlySol.approved[0]!.symbol, 'SOLUSDT');
  assert.ok(Math.abs(onlySol.approved[0]!.positionSizeUsd - 1000) < 1, '同批 BTC 被拒时 SOL 不得误减半');
});

/* -------------------------------------------------------------------------- */
/*  ai_native 物理安全带（aiNativeGuard）专项测试                                 */
/* -------------------------------------------------------------------------- */

test('ai_native：跳过 Step 0c 策略手铐（放行逆势多单、被动 LIMIT 挂单与无固定止盈 takeProfit: null）', () => {
  const cfg = buildAiNativeDefaultConfig();
  const guard: AiNativeRiskGuardContext = {
    enabled: true,
    maxSingleTradeRiskPct: 5,
    maxTotalRiskPct: 20,
    minQuoteVolume24hUsd: 3_000_000,
    symbolQuoteVolume24hUsd: 12_000_000,
    allowOptionalTakeProfit: true,
  };
  const snaps = new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]);

  // 远价被动 LIMIT 多单（偏离 5%，若在 ai_managed 会被 0c 全面禁 LIMIT / 远价拦死）且 takeProfit = null
  const longVerdict = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 95,
        leverage: 5,
        positionSizeUsd: 200,
        stopLoss: 93.1, // 2% SL relative to 95 → risk $4 (0.4% of $1000)
        takeProfit: null,
        confidence: 55,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      aiNativeGuard: guard,
    }),
  );
  assert.equal(longVerdict.approved.length, 1, longVerdict.rejected[0]?.reason ?? '');
  assert.equal(longVerdict.approved[0]!.takeProfit, null);
  assert.equal(longVerdict.approved[0]!.entryType, 'limit');

  // open_short 同样支持 takeProfit: null
  const shortVerdict = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 5,
        positionSizeUsd: 200,
        stopLoss: 102,
        takeProfit: null,
        confidence: 60,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      aiNativeGuard: guard,
    }),
  );
  assert.equal(shortVerdict.approved.length, 1, shortVerdict.rejected[0]?.reason ?? '');
  assert.equal(shortVerdict.approved[0]!.takeProfit, null);

  // add_to_position 保持 takeProfit: null，且省略 stopLoss 时继承已有持仓有效硬止损
  const existingPos = position({
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 1,
    entryPrice: 100,
    markPrice: 102,
    leverage: 5,
    marginUsed: 20,
    notional: 102,
    stopLoss: 98,
    takeProfit: null,
  });
  const addVerdict = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'add_to_position',
        leverage: 5,
        positionSizeUsd: 100,
        stopLoss: null,
        takeProfit: null,
        confidence: 65,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 1000, availableBalance: 980, marginUsed: 20, positionCount: 1 },
      positions: new Map([['SOLUSDT', existingPos]]),
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 102)]]),
      aiNativeGuard: guard,
    }),
  );
  assert.equal(addVerdict.approved.length, 1, addVerdict.rejected[0]?.reason ?? '');
  assert.equal(addVerdict.approved[0]!.stopLoss, 98);
  assert.equal(addVerdict.approved[0]!.takeProfit, null);
});

test('ai_native：流动性硬地板（<$3M 拒绝，且自定义低于 $3M 自动抬升至 $3M 地板）', () => {
  const cfg = buildAiNativeDefaultConfig();
  const lowVol = engine.review(
    [
      openDecision({
        symbol: 'TINYUSDT',
        action: 'open_long',
        leverage: 3,
        positionSizeUsd: 50,
        stopLoss: 0.98,
        takeProfit: null,
      }),
    ],
    environment({
      config: cfg,
      snapshots: new Map([['TINYUSDT', { ...snapshot('TINYUSDT', 1), quoteVolume24h: 2_500_000 }]]),
      aiNativeGuard: {
        enabled: true,
        minQuoteVolume24hUsd: 500_000, // 企图放低地板，必须被钳制回 3_000_000
        symbolQuoteVolume24hUsd: 2_999_999,
      },
    }),
  );
  assert.equal(lowVol.approved.length, 0);
  assert.match(lowVol.rejected[0]!.reason, /流动性硬地板拦截/);

  const okVol = engine.review(
    [
      openDecision({
        symbol: 'TINYUSDT',
        action: 'open_long',
        leverage: 3,
        positionSizeUsd: 50,
        stopLoss: 0.98,
        takeProfit: null,
      }),
    ],
    environment({
      config: cfg,
      snapshots: new Map([['TINYUSDT', { ...snapshot('TINYUSDT', 1), quoteVolume24h: 3_000_000 }]]),
      aiNativeGuard: {
        enabled: true,
        symbolQuoteVolume24hUsd: 3_000_000,
      },
    }),
  );
  assert.equal(okVol.approved.length, 1, okVol.rejected[0]?.reason ?? '');
});

test('ai_native：强制硬止损（open_long / open_short 缺 stopLoss 直接拒绝，绝不静默兜底）', () => {
  const cfg = buildAiNativeDefaultConfig();
  const verdict = engine.review(
    [
      openDecision({
        symbol: 'BTCUSDT',
        action: 'open_long',
        stopLoss: null,
        takeProfit: null,
      }),
      openDecision({
        symbol: 'ETHUSDT',
        action: 'open_short',
        stopLoss: 0,
        takeProfit: null,
      }),
    ],
    environment({
      config: cfg,
      snapshots: new Map([
        ['BTCUSDT', snapshot('BTCUSDT', 68_000)],
        ['ETHUSDT', snapshot('ETHUSDT', 3_000)],
      ]),
      aiNativeGuard: { enabled: true },
    }),
  );
  assert.equal(verdict.approved.length, 0);
  assert.equal(verdict.rejected.length, 2);
  assert.match(verdict.rejected[0]!.reason, /未提供有效硬止损/);
  assert.match(verdict.rejected[1]!.reason, /未提供有效硬止损/);
});

test('ai_native：单笔风险硬封顶 ≤ 5.0%（即使传入 12% 仍钳制在 5% 自动缩仓）', () => {
  const cfg = buildAiNativeDefaultConfig();
  // equity = 100, SL = 2% (100 -> 98): 请求 $500 名义 = $10 风险 (10%) → 必须裁到 $250 名义 = $5 风险 (5.0%)
  const verdict = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 10,
        positionSizeUsd: 500,
        stopLoss: 98,
        takeProfit: null,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]),
      aiNativeGuard: {
        enabled: true,
        maxSingleTradeRiskPct: 12, // 硬封顶 5%
      },
    }),
  );
  assert.equal(verdict.approved.length, 1, verdict.rejected[0]?.reason ?? '');
  assert.ok(verdict.approved[0]!.riskUsd <= 5.0001, `riskUsd 应 ≤ $5.00，实得 ${verdict.approved[0]!.riskUsd}`);
  assert.ok(verdict.approved[0]!.positionSizeUsd <= 250.01);
});

test('ai_native：组合总止损风险硬封顶 ≤ 20.0%（满额拒绝、余额裁剪、同批滚动扣减）', () => {
  const cfg = buildAiNativeDefaultConfig();
  const snaps = new Map([
    ['SOLUSDT', snapshot('SOLUSDT', 100)],
    ['ETHUSDT', snapshot('ETHUSDT', 3000)],
  ]);

  // 已占 20% → 直接拒绝（即使 caller 传入 maxTotalRiskPct: 50 仍锁死 20%）
  const full = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 5,
        positionSizeUsd: 100,
        stopLoss: 98,
        takeProfit: null,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 1000, availableBalance: 900, marginUsed: 100, positionCount: 2 },
      snapshots: snaps,
      aiNativeGuard: {
        enabled: true,
        maxTotalRiskPct: 50,
        currentTotalOpenRiskPct: 20,
      },
    }),
  );
  assert.equal(full.approved.length, 0);
  assert.match(full.rejected[0]!.reason, /组合总止损风险已满/);

  // 已占 18% → 同批两笔各想冒 4% 风险：第一笔裁至 2% ($20 → $1000 @ 2% SL)，第二笔剩余 0% 被拒
  const batch = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 10,
        positionSizeUsd: 2000, // 2% SL = $40 (4%)
        stopLoss: 98,
        takeProfit: null,
      }),
      openDecision({
        symbol: 'ETHUSDT',
        action: 'open_long',
        leverage: 10,
        positionSizeUsd: 2000, // 2% SL = $40 (4%)
        stopLoss: 2940,
        takeProfit: null,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 1000, availableBalance: 800, marginUsed: 100, positionCount: 2 },
      snapshots: snaps,
      aiNativeGuard: {
        enabled: true,
        currentTotalOpenRiskPct: 18,
      },
    }),
  );
  assert.equal(batch.approved.length, 1, JSON.stringify(batch.rejected));
  assert.ok(batch.approved[0]!.riskUsd <= 20.01);
  assert.equal(batch.rejected.length, 1);
  assert.match(batch.rejected[0]!.reason, /组合总止损风险已满/);
});

test('ai_native：强制逐仓强平距 ≥ 2.5×SL（即使 minLiquidationToStopMultiple=0 亦不可绕过）', () => {
  const cfg = buildAiNativeDefaultConfig();
  // SL = 3.5% → 2.5×SL = 8.75% → maxSafeLev = floor(100 / 9.25) = 10x
  const verdict = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 18,
        positionSizeUsd: 100,
        stopLoss: 96.5,
        takeProfit: null,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]),
      minLiquidationToStopMultiple: 0,
      aiNativeGuard: { enabled: true },
    }),
  );
  assert.equal(verdict.approved.length, 1, verdict.rejected[0]?.reason ?? '');
  assert.equal(verdict.approved[0]!.leverage, 10);
});

test('ai_native：adjust_protection 允许收紧与安全带内小幅放宽，严拒超 5% 风险 / 超 20% 总风险 / 破 2.5×SL 强平距 / 移除止损', () => {
  const cfg = buildAiNativeDefaultConfig();
  // 多单 entry=100, mark=101, qty=10 (notional 1010), leverage=5 (liqDist=19.5%), equity=1000
  // 旧 SL=98 (2% SL, risk $20 = 2.0%)
  const longPos = position({
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 10,
    entryPrice: 100,
    markPrice: 101,
    leverage: 5,
    marginUsed: 200,
    notional: 1010,
    stopLoss: 98,
    takeProfit: null,
  });
  const baseEnv = environment({
    config: cfg,
    account: { equity: 1000, availableBalance: 800, marginUsed: 200, positionCount: 1 },
    positions: new Map([['SOLUSDT', longPos]]),
    snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 101)]]),
    aiNativeGuard: { enabled: true },
  });

  // 1) 收紧止损 98 -> 99.5 且保持 takeProfit: null → 放行
  const tighten = engine.review(
    [openDecision({ symbol: 'SOLUSDT', action: 'adjust_protection', stopLoss: 99.5, takeProfit: null })],
    baseEnv,
  );
  assert.equal(tighten.approved.length, 1, tighten.rejected[0]?.reason ?? '');
  assert.equal(tighten.approved[0]!.stopLoss, 99.5);
  assert.equal(tighten.approved[0]!.takeProfit, null);
  assert.ok(isApprovedAdjust(tighten.approved[0]!));
  assert.equal(tighten.approved[0]!.stopChanged, true);
  assert.equal(tighten.approved[0]!.targetChanged, false);

  // 2) 安全带内小幅放宽 98 -> 96 (4% SL, risk $40 = 4.0% <= 5%, 2.5×4%=10% <= 19.5%) → 放行
  const minorWiden = engine.review(
    [openDecision({ symbol: 'SOLUSDT', action: 'adjust_protection', stopLoss: 96, takeProfit: null })],
    baseEnv,
  );
  assert.equal(minorWiden.approved.length, 1, minorWiden.rejected[0]?.reason ?? '');
  assert.equal(minorWiden.approved[0]!.stopLoss, 96);

  // 3) 放宽超过 5% 单笔风险 98 -> 94 (6% SL, risk $60 = 6.0% > 5%) → 拒绝
  const overSingle = engine.review(
    [openDecision({ symbol: 'SOLUSDT', action: 'adjust_protection', stopLoss: 94, takeProfit: null })],
    baseEnv,
  );
  assert.equal(overSingle.approved.length, 0);
  assert.match(overSingle.rejected[0]!.reason, /单笔风险硬上限/);

  // 4) 放宽超过 20% 组合总风险 (currentTotalOpenRiskPct=19%, 98 -> 96 新增 +2% -> 21%) → 拒绝
  const overTotal = engine.review(
    [openDecision({ symbol: 'SOLUSDT', action: 'adjust_protection', stopLoss: 96, takeProfit: null })],
    {
      ...baseEnv,
      aiNativeGuard: { enabled: true, currentTotalOpenRiskPct: 19 },
    },
  );
  assert.equal(overTotal.approved.length, 0);
  assert.match(overTotal.rejected[0]!.reason, /组合总风险硬上限/);

  // 5) 放宽突破 2.5×SL 强平距 (leverage=15 -> liqDist=6.17%, 98 -> 97 => 3% SL -> 需 7.5%) → 拒绝
  const hiLevPos = { ...longPos, leverage: 15, quantity: 5, marginUsed: 33.3 };
  const overLiq = engine.review(
    [openDecision({ symbol: 'SOLUSDT', action: 'adjust_protection', stopLoss: 97, takeProfit: null })],
    {
      ...baseEnv,
      positions: new Map([['SOLUSDT', hiLevPos]]),
    },
  );
  assert.equal(overLiq.approved.length, 0);
  assert.match(overLiq.rejected[0]!.reason, /强平距/);

  // 6) 企图用 stopLoss: 0 移除止损 → 拒绝
  const removeStop = engine.review(
    [openDecision({ symbol: 'SOLUSDT', action: 'adjust_protection', stopLoss: 0, takeProfit: 110 })],
    baseEnv,
  );
  assert.equal(removeStop.approved.length, 0);
  assert.match(removeStop.rejected[0]!.reason, /必须大于 0/);
});

test('ai_native：当 managedGuard 同时存在时 managedGuard 独占生效（零影响 ai_managed）', () => {
  const managedCfg = unboundedAiManagedConfig('balanced');
  const verdict = engine.review(
    [
      openDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 95,
        leverage: 5,
        positionSizeUsd: 100,
        stopLoss: 93,
        takeProfit: 105,
      }),
    ],
    environment({
      config: managedCfg,
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]),
      managedGuard: {
        radarBySymbol: new Map([['SOLUSDT', { score: 85, tier: 'strong', bias: 'long' }]]),
        strongThreshold: 75,
      },
      aiNativeGuard: { enabled: true },
    }),
  );
  assert.equal(verdict.approved.length, 0);
  assert.match(verdict.rejected[0]!.reason, /禁限价接刀/);
});

test('ai_native：24h 成交额缺失/0/NaN Fail-Closed 拒绝新开仓（不阻断平仓与调止损）+ 独立杠杆 ≤20x 钳制', () => {
  const baseCfg = buildAiNativeDefaultConfig();
  for (const badVol of [0, -100, Number.NaN]) {
    const v = engine.review(
      [
        openDecision({
          symbol: 'GHOSTUSDT',
          action: 'open_long',
          leverage: 5,
          positionSizeUsd: 100,
          stopLoss: 98,
          takeProfit: null,
        }),
        openDecision({
          symbol: 'GHOSTUSDT',
          action: 'open_short',
          leverage: 5,
          positionSizeUsd: 100,
          stopLoss: 102,
          takeProfit: null,
        }),
      ],
      environment({
        config: baseCfg,
        snapshots: new Map([['GHOSTUSDT', { ...snapshot('GHOSTUSDT', 100), quoteVolume24h: badVol }]]),
        aiNativeGuard: { enabled: true },
      }),
    );
    assert.equal(v.approved.length, 0, `quoteVolume24h=${String(badVol)} 必须 Fail-Closed 拒绝开仓`);
    assert.match(v.rejected[0]!.reason, /24h 成交额数据缺失/);
    assert.match(v.rejected[1]!.reason, /24h 成交额数据缺失/);
  }

  // 平仓与调整止损绝不受 24h 成交额缺失阻断
  const existingPos = position({
    symbol: 'GHOSTUSDT',
    side: 'long',
    quantity: 1,
    entryPrice: 100,
    markPrice: 100,
    leverage: 5,
    marginUsed: 20,
    notional: 100,
    stopLoss: 97,
    takeProfit: null,
  });
  const zeroVolPosEnv = environment({
    config: baseCfg,
    positions: new Map([['GHOSTUSDT', existingPos]]),
    snapshots: new Map([['GHOSTUSDT', { ...snapshot('GHOSTUSDT', 100), quoteVolume24h: 0 }]]),
    aiNativeGuard: { enabled: true },
  });
  const adjustOnly = engine.review(
    [openDecision({ symbol: 'GHOSTUSDT', action: 'adjust_protection', stopLoss: 98, takeProfit: null })],
    zeroVolPosEnv,
  );
  assert.equal(adjustOnly.approved.length, 1, JSON.stringify(adjustOnly.rejected));
  const closeOnly = engine.review(
    [openDecision({ symbol: 'GHOSTUSDT', action: 'close_long', reasoning: 'exit' })],
    zeroVolPosEnv,
  );
  assert.equal(closeOnly.approved.length, 1, JSON.stringify(closeOnly.rejected));

  // 独立杠杆 ≤20x 纵深防御：即使上游 config 错配 btcEthMaxLeverage=50，仍被压至 ≤20x
  const unclampedCfg: StrategyConfig = {
    ...baseCfg,
    riskControl: { ...baseCfg.riskControl, btcEthMaxLeverage: 50, altcoinMaxLeverage: 50 },
  };
  const levVerdict = engine.review(
    [
      openDecision({
        symbol: 'BTCUSDT',
        action: 'open_long',
        leverage: 45,
        positionSizeUsd: 1000,
        stopLoss: 99_000, // 1% SL -> liqDist @ 20x = 4.5% >= 2.5%
        takeProfit: null,
      }),
    ],
    environment({
      config: unclampedCfg,
      account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['BTCUSDT', { ...snapshot('BTCUSDT', 100_000), quoteVolume24h: 500_000_000 }]]),
      aiNativeGuard: { enabled: true },
    }),
  );
  assert.equal(levVerdict.approved.length, 1, levVerdict.rejected[0]?.reason ?? '');
  assert.ok(levVerdict.approved[0]!.leverage <= 20, `杠杆必须被独立钳制 ≤20x，实得 ${levVerdict.approved[0]!.leverage}`);
});

test('★★★ 智能托管 4 项硬护栏：浮亏禁提前割肉 + POC 墙内侧止损拦截 + 低效震荡限 1 仓 + 同向相关缩半 + 同向连亏 2 笔冷却', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const managedRadar = new Map([
    ['APEUSDT', { score: 80, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.0 }],
    ['ALGOUSDT', { score: 82, tier: 'strong' as const, bias: 'short' as const, atr15mPct: 1.0, poc: 0.1125 }],
    ['SOLUSDT', { score: 85, tier: 'strong' as const, bias: 'short' as const, atr15mPct: 1.0 }],
  ]);

  const apeLongBase: PositionView = {
    id: 1,
    traderId: 21,
    symbol: 'APEUSDT',
    side: 'long',
    quantity: 1000,
    entryPrice: 0.047,
    markPrice: 0.0456,
    leverage: 10,
    liquidationPrice: 0.042,
    unrealizedPnl: -1.4,
    unrealizedPnlPercent: -29.8,
    peakPnlPercent: 0,
    marginUsed: 4.7,
    notional: 45.6,
    stopLoss: 0.045,
    takeProfit: 0.055,
    openedAt: '2026-12-10T00:00:00.000Z',
    openReasoning: 'test',
  };
  const closeApe: Decision = openDecision({
    symbol: 'APEUSDT',
    action: 'close_long',
    leverage: 10,
    positionSizeUsd: 0,
    stopLoss: null,
    takeProfit: null,
    confidence: 80,
    reasoning: 'panic cut',
  });

  // 1a) 浮亏且硬止损有效 → 硬拦截
  const losingBlocked = engine.review(
    [closeApe],
    environment({
      config: cfg,
      positions: new Map([['APEUSDT', apeLongBase]]),
      snapshots: new Map([['APEUSDT', snapshot('APEUSDT', 0.0456)]]),
      managedGuard: { radarBySymbol: managedRadar, strongThreshold: 75 },
    }),
  );
  assert.equal(losingBlocked.approved.length, 0);
  assert.match(losingBlocked.rejected[0]?.reason ?? '', /浮亏禁止提前恐慌割肉/);

  // 1b) 已盈利 → 正常放行
  const winAllowed = engine.review(
    [closeApe],
    environment({
      config: cfg,
      positions: new Map([['APEUSDT', apeLongBase]]),
      snapshots: new Map([['APEUSDT', snapshot('APEUSDT', 0.0485)]]),
      managedGuard: { radarBySymbol: managedRadar, strongThreshold: 75 },
    }),
  );
  assert.equal(winAllowed.approved.length, 1);

  // 1c) 现价已击穿硬止损或无止损 → 放行兜底平仓，绝不锁死裸奔仓
  const breachedAllowed = engine.review(
    [closeApe],
    environment({
      config: cfg,
      positions: new Map([['APEUSDT', apeLongBase]]),
      snapshots: new Map([['APEUSDT', snapshot('APEUSDT', 0.0445)]]),
      managedGuard: { radarBySymbol: managedRadar, strongThreshold: 75 },
    }),
  );
  assert.equal(breachedAllowed.approved.length, 1);

  const nakedAllowed = engine.review(
    [closeApe],
    environment({
      config: cfg,
      positions: new Map([['APEUSDT', { ...apeLongBase, stopLoss: null }]]),
      snapshots: new Map([['APEUSDT', snapshot('APEUSDT', 0.0456)]]),
      managedGuard: { radarBySymbol: managedRadar, strongThreshold: 75 },
    }),
  );
  assert.equal(nakedAllowed.approved.length, 1);

  // 2) POC 防守墙内侧止损拦截（ALGO 复现：entry=0.109, poc=0.1125, sl=0.1122 差 0.28% 落墙内 → 拒；sl=0.1135 站墙外 → 放行）
  const algoInside = engine.review(
    [openDecision({ symbol: 'ALGOUSDT', action: 'open_short', leverage: 5, positionSizeUsd: 50, stopLoss: 0.1122, takeProfit: 0.098 })],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['ALGOUSDT', snapshot('ALGOUSDT', 0.109)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: managedRadar, strongThreshold: 75 },
    }),
  );
  assert.equal(algoInside.approved.length, 0);
  assert.match(algoInside.rejected[0]?.reason ?? '', /筹码峰防守墙内侧/);

  const algoOutside = engine.review(
    [openDecision({ symbol: 'ALGOUSDT', action: 'open_short', leverage: 5, positionSizeUsd: 50, stopLoss: 0.1135, takeProfit: 0.095 })],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['ALGOUSDT', snapshot('ALGOUSDT', 0.109)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: managedRadar, strongThreshold: 75 },
    }),
  );
  assert.equal(algoOutside.approved.length, 1, algoOutside.rejected[0]?.reason ?? '');

  // 3) BTC 4h 低效震荡态 effectiveMaxPositions=1 拦截第 2 仓
  const chopBlocked = engine.review(
    [openDecision({ symbol: 'SOLUSDT', action: 'open_short', leverage: 5, positionSizeUsd: 50, stopLoss: 102.5, takeProfit: 92 })],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 1 },
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: managedRadar, strongThreshold: 75, effectiveMaxPositions: 1, chopRegimeLabel: 'BTC 4h 低效震荡' },
    }),
  );
  assert.equal(chopBlocked.approved.length, 0);
  assert.match(chopBlocked.rejected[0]?.reason ?? '', /低效震荡/);

  // 4) 同向高相关 r=0.85 (>=0.70) 将单笔名义预算缩半
  const solBase = engine.review(
    [openDecision({ symbol: 'SOLUSDT', action: 'open_short', leverage: 5, positionSizeUsd: 400, stopLoss: 102.5, takeProfit: 90 })],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: managedRadar, strongThreshold: 75 },
    }),
  );
  const solCorr = engine.review(
    [openDecision({ symbol: 'SOLUSDT', action: 'open_short', leverage: 5, positionSizeUsd: 400, stopLoss: 102.5, takeProfit: 90 })],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: managedRadar,
        strongThreshold: 75,
        sameSideCorrelationBySymbol: new Map([['SOLUSDT', { short: 0.85 }]]),
      },
    }),
  );
  assert.equal(solBase.approved.length, 1);
  assert.equal(solCorr.approved.length, 1);
  assert.ok(
    solCorr.approved[0]!.positionSizeUsd <= solBase.approved[0]!.positionSizeUsd * 0.55,
    `同向高相关应缩半：base=${solBase.approved[0]!.positionSizeUsd}, corr=${solCorr.approved[0]!.positionSizeUsd}`,
  );

  // 5) 同方向连亏 5 笔冷却 120m（跳过保本刮擦，不拦反向，过窗自动解除；2–4 连亏常态噪声不误锁主趋势）
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  const cd = computeSameDirectionLossCooldown(
    [
      { side: 'short', netPnl: -0.05, closedAtMs: nowMs - 10 * 60_000 }, // 保本刮擦跳过
      { side: 'short', netPnl: -1.5, closedAtMs: nowMs - 30 * 60_000 },
      { side: 'long', netPnl: 3.2, closedAtMs: nowMs - 40 * 60_000 },   // 反向盈利不打断空头连亏
      { side: 'short', netPnl: -1.8, closedAtMs: nowMs - 60 * 60_000 },
      { side: 'short', netPnl: -1.6, closedAtMs: nowMs - 75 * 60_000 },
      { side: 'short', netPnl: -1.4, closedAtMs: nowMs - 90 * 60_000 },
      { side: 'short', netPnl: -1.3, closedAtMs: nowMs - 105 * 60_000 },
    ],
    nowMs,
    50,
    3.5,
  );
  assert.equal(cd.short?.consecutiveLosses, 5);
  assert.equal(cd.long, undefined);

  const shortCdBlocked = engine.review(
    [openDecision({ symbol: 'SOLUSDT', action: 'open_short', leverage: 5, positionSizeUsd: 50, stopLoss: 102.8, takeProfit: 90 })],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 100)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: managedRadar, strongThreshold: 75, directionCooldown: cd, nowMs },
    }),
  );
  assert.equal(shortCdBlocked.approved.length, 0);
  assert.match(shortCdBlocked.rejected[0]?.reason ?? '', /同方向连亏冷却拦截/);

  const longNotBlocked = engine.review(
    [openDecision({ symbol: 'APEUSDT', action: 'open_long', leverage: 5, positionSizeUsd: 50, stopLoss: 0.0455, takeProfit: 0.055 })],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['APEUSDT', snapshot('APEUSDT', 0.047)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: managedRadar, strongThreshold: 75, directionCooldown: cd, nowMs },
    }),
  );
  assert.equal(longNotBlocked.approved.length, 1, longNotBlocked.rejected[0]?.reason ?? '');

  const expiredCd = computeSameDirectionLossCooldown(
    [
      { side: 'short', netPnl: -1.5, closedAtMs: nowMs - 125 * 60_000 },
      { side: 'short', netPnl: -1.8, closedAtMs: nowMs - 160 * 60_000 },
      { side: 'short', netPnl: -1.4, closedAtMs: nowMs - 170 * 60_000 },
      { side: 'short', netPnl: -1.3, closedAtMs: nowMs - 180 * 60_000 },
      { side: 'short', netPnl: -1.2, closedAtMs: nowMs - 190 * 60_000 },
    ],
    nowMs,
    50,
    3.5,
  );
  assert.equal(expiredCd.short, undefined);
});

test('★★★ 2026-12-11 BTW 实盘回归：盈利金字塔加仓按合并均价校验强平距，不再虚算高位现价距止损误降杠杆', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const btwPos = position({
    symbol: 'BTWUSDT',
    side: 'long',
    quantity: 11,
    entryPrice: 2.4838,
    markPrice: 2.83,
    leverage: 7,
    notional: 31.13,
    marginUsed: 3.9,
    stopLoss: 2.487,
    takeProfit: 3.55,
  });
  // 旧逻辑拿高位现价 2.83 到 2.487 算 12.1% 止损距 → 2.5×SL=30.3% 强行降杠杆到 3x，撞上持仓改杠杆死锁；
  // 真实合并均价仅 (11*2.4838 + 3.53*2.83)/14.53 = 2.5678，距止损 2.487 仅 3.15% → 2.5×SL=7.87% << 7x 强平距 13.79%，必须维持 7x 放行！
  const pyramid = engine.review(
    [
      addDecision({
        symbol: 'BTWUSDT',
        positionSizeUsd: 10,
        stopLoss: 2.487,
        takeProfit: 3.55,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 55, availableBalance: 45, marginUsed: 3.9, positionCount: 1 },
      positions: new Map([['BTWUSDT', btwPos]]),
      snapshots: new Map([['BTWUSDT', snapshot('BTWUSDT', 2.83)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([
          ['BTWUSDT', { score: 82, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 2.0 }],
        ]),
        strongThreshold: 75,
      },
    }),
  );
  assert.equal(pyramid.approved.length, 1, pyramid.rejected[0]?.reason ?? '');
  assert.equal(pyramid.approved[0]!.leverage, 7, '盈利滚仓合并强平距充足时必须保持原仓 7x 杠杆，不得误降杠杆');

  // 合并止损已经抬到合并均价之上（真零风险滚仓）：合并下行风险 = 0%，同样保持 7x 放行
  const zeroRiskPyramid = engine.review(
    [
      addDecision({
        symbol: 'BTWUSDT',
        positionSizeUsd: 10,
        stopLoss: 2.6,
        takeProfit: 3.55,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 55, availableBalance: 45, marginUsed: 3.9, positionCount: 1 },
      positions: new Map([['BTWUSDT', btwPos]]),
      snapshots: new Map([['BTWUSDT', snapshot('BTWUSDT', 2.83)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([
          ['BTWUSDT', { score: 82, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 2.0 }],
        ]),
        strongThreshold: 75,
      },
    }),
  );
  assert.equal(zeroRiskPyramid.approved.length, 1, zeroRiskPyramid.rejected[0]?.reason ?? '');
  assert.equal(zeroRiskPyramid.approved[0]!.leverage, 7);
});

test('★★★ 实盘 90d WFO 组合止漏回归：平衡档防守护栏（1.5%/1.8×/1次加仓/24h半仓）与进取档高进攻解耦（1.0%/3.0×/2次加仓/24h满仓）', () => {
  const cfg = unboundedAiManagedConfig('balanced'); // 2.0% / 5.5% 防守护栏全保留

  // 1) 1.5% 初始止损硬地板（复现低波主流窄止损放大名义与手续费磨损漏洞）
  const btcTight = engine.review(
    [
      openDecision({
        symbol: 'BTCUSDT',
        action: 'open_long',
        leverage: 20,
        positionSizeUsd: 145,
        stopLoss: 69_200, // 1.14% < 1.50%
        takeProfit: 73_500,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 51.6, availableBalance: 51.6, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['BTCUSDT', snapshot('BTCUSDT', 70_000)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([['BTCUSDT', { score: 82, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 0.3 }]]),
        strongThreshold: 75,
      },
    }),
  );
  assert.equal(btcTight.approved.length, 0);
  assert.match(btcTight.rejected[0]?.reason ?? '', /1\.50%/);

  // 2) 1.8× 单仓名义硬帽：权益 $51.6 → 单仓上限 $92.88；低波 ETH 1.55% SL 且请求 $160 名义，必须受风险预算与 1.8× 硬帽约束 ≤ $92.88
  const ethCapped = engine.review(
    [
      openDecision({
        symbol: 'ETHUSDT',
        action: 'open_long',
        leverage: 20,
        positionSizeUsd: 160,
        stopLoss: 2953.5, // 1.55% SL >= 1.50% floor
        takeProfit: 3200,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 51.6, availableBalance: 51.6, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['ETHUSDT', snapshot('ETHUSDT', 3000)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([['ETHUSDT', { score: 84, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 0.4 }]]),
        strongThreshold: 75,
      },
    }),
  );
  assert.equal(ethCapped.approved.length, 1, ethCapped.rejected[0]?.reason ?? '');
  assert.ok(
    ethCapped.approved[0]!.positionSizeUsd <= 51.6 * 1.8 + 1e-6,
    `单仓名义须受 ≤ 1.8× 权益（$92.88）封顶，实得 $${ethCapped.approved[0]!.positionSizeUsd.toFixed(2)}`,
  );

  // 3) 加仓（reviewAdd）同步受 1.8× 合并名义硬帽 + 每笔持仓最多 1 次加仓（含已持久化 addCountBySymbol 与同批连加）
  const existingSol = position({
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 0.8,
    entryPrice: 100,
    markPrice: 108, // existing notional = $86.4
    leverage: 10,
    notional: 86.4,
    marginUsed: 8.0,
    stopLoss: 101,
    takeProfit: 125,
  });
  // 权益 $50 → 1.8× 合并上限 $90.0，剩余可加空间仅 $3.6 < minNotional($5) → 必须拦截（杜绝 $160→$279 超大仓连环失血）
  const addOverCap = engine.review(
    [addDecision({ symbol: 'SOLUSDT', positionSizeUsd: 30, stopLoss: 103, takeProfit: 125 })],
    environment({
      config: cfg,
      account: { equity: 50, availableBalance: 42, marginUsed: 8, positionCount: 1 },
      positions: new Map([['SOLUSDT', existingSol]]),
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 108)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([['SOLUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.5 }]]),
        strongThreshold: 75,
      },
    }),
  );
  assert.equal(addOverCap.approved.length, 0);
  assert.match(addOverCap.rejected[0]?.reason ?? '', /单仓名义硬上限.*权益 1\.8×/);

  // 已有 1 次持久化加仓记录（addCountBySymbol.get('SOLUSDT') === 1）→ 拒绝第 2 次加仓
  const addSecondPersisted = engine.review(
    [addDecision({ symbol: 'SOLUSDT', positionSizeUsd: 20, stopLoss: 103, takeProfit: 125 })],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 92, marginUsed: 8, positionCount: 1 },
      positions: new Map([['SOLUSDT', existingSol]]),
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 108)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([['SOLUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.5 }]]),
        strongThreshold: 75,
        addCountBySymbol: new Map([['SOLUSDT', 1]]),
      },
    }),
  );
  assert.equal(addSecondPersisted.approved.length, 0);
  assert.match(addSecondPersisted.rejected[0]?.reason ?? '', /金字塔加仓次数已达上限.*已加仓 1\/1 次/);

  // 同批连提交 2 笔 add_to_position → 第 1 笔放行，第 2 笔被 rollingAddCounts 拦截
  const sameBatchDoubleAdd = engine.review(
    [
      addDecision({ symbol: 'SOLUSDT', positionSizeUsd: 15, stopLoss: 103, takeProfit: 125 }),
      addDecision({ symbol: 'SOLUSDT', positionSizeUsd: 15, stopLoss: 103, takeProfit: 125 }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 92, marginUsed: 8, positionCount: 1 },
      positions: new Map([['SOLUSDT', existingSol]]),
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 108)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([['SOLUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.5 }]]),
        strongThreshold: 75,
        addCountBySymbol: new Map([['SOLUSDT', 0]]),
      },
    }),
  );
  assert.equal(sameBatchDoubleAdd.approved.length, 1);
  assert.equal(sameBatchDoubleAdd.rejected.length, 1);
  assert.match(sameBatchDoubleAdd.rejected[0]?.reason ?? '', /金字塔加仓次数已达上限.*已加仓 1\/1 次/);

  // 4) 24h 极端加速半仓保护（平衡档）：顺向 24h ≥ 18% 且 ATR15m ≥ 1.8% → 单笔风险自动 ×0.50（2.0% → 1.0%）；普通币种维持 2.0%
  const powerShort = engine.review(
    [
      openDecision({
        symbol: 'POWERUSDT',
        action: 'open_short',
        leverage: 6,
        positionSizeUsd: 80,
        stopLoss: 0.1055, // 5.5% SL (≥ 2.4×2.2%)
        takeProfit: 0.075,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['POWERUSDT', snapshot('POWERUSDT', 0.1)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([
          ['POWERUSDT', { score: 83, tier: 'strong' as const, bias: 'short' as const, atr15mPct: 2.2, change24hPct: -20.8 }],
        ]),
        strongThreshold: 75,
      },
    }),
  );
  assert.equal(powerShort.approved.length, 1, powerShort.rejected[0]?.reason ?? '');
  assert.ok(
    (powerShort.approved[0]!.riskUsd ?? 0) <= 1.01,
    `平衡档 24h极端加速(-20.8% & ATR 2.2%)顺向空单须自动半风险 ≤ $1.00，实得 $${powerShort.approved[0]!.riskUsd.toFixed(2)}`,
  );
  assert.ok(powerShort.approved[0]!.adjustments.some((a) => a.includes('24h极端加速防滑点缩仓')));

  // 对照：24h -10% 普通波动币种不触发半仓，平衡档维持完整 2.0% ($2.00)
  const normalShort = engine.review(
    [
      openDecision({
        symbol: 'NORMUSDT',
        action: 'open_short',
        leverage: 6,
        positionSizeUsd: 80,
        stopLoss: 0.1055, // 5.5% SL (≥ 2.4×2.2%)
        takeProfit: 0.075,
      }),
    ],
    environment({
      config: cfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['NORMUSDT', snapshot('NORMUSDT', 0.1)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([
          ['NORMUSDT', { score: 83, tier: 'strong' as const, bias: 'short' as const, atr15mPct: 2.2, change24hPct: -10.0 }],
        ]),
        strongThreshold: 75,
      },
    }),
  );
  assert.equal(normalShort.approved.length, 1);
  assert.ok(
    (normalShort.approved[0]!.riskUsd ?? 0) >= 1.85 && (normalShort.approved[0]!.riskUsd ?? 0) <= 2.05,
    `平衡档普通波动标的应维持完整 2.0% 风险（~$2.00），实得 $${normalShort.approved[0]!.riskUsd.toFixed(2)}`,
  );

  // 5) 进取档解耦验证：3.0× 单仓名义硬帽 + 最多 2 次加仓 + 24h≥18% 强动量主浪不砍半仓（完整 3.5%）
  const aggCfg = unboundedAiManagedConfig('aggressive');
  const aggPowerShort = engine.review(
    [
      openDecision({
        symbol: 'POWERUSDT',
        action: 'open_short',
        leverage: 6,
        positionSizeUsd: 90,
        stopLoss: 0.104,
        takeProfit: 0.075,
      }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['POWERUSDT', snapshot('POWERUSDT', 0.1)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([
          ['POWERUSDT', { score: 83, tier: 'strong' as const, bias: 'short' as const, atr15mPct: 2.2, change24hPct: -20.8 }],
        ]),
        strongThreshold: 75,
      },
    }),
  );
  assert.equal(aggPowerShort.approved.length, 1, aggPowerShort.rejected[0]?.reason ?? '');
  assert.ok(
    (aggPowerShort.approved[0]!.riskUsd ?? 0) >= 3.3 && (aggPowerShort.approved[0]!.riskUsd ?? 0) <= 3.55,
    `进取档不对 24h≥18% 强势主浪砍半仓，应维持完整 3.5% (~$3.50)，实得 $${aggPowerShort.approved[0]!.riskUsd.toFixed(2)}`,
  );
  const aggSecondAdd = engine.review(
    [addDecision({ symbol: 'SOLUSDT', positionSizeUsd: 20, stopLoss: 103, takeProfit: 125 })],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 92, marginUsed: 8, positionCount: 1 },
      positions: new Map([['SOLUSDT', existingSol]]),
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 108)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([['SOLUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.5 }]]),
        strongThreshold: 75,
        addCountBySymbol: new Map([['SOLUSDT', 1]]),
      },
    }),
  );
  assert.equal(aggSecondAdd.approved.length, 1, `进取档允许第 2 次加仓：${aggSecondAdd.rejected[0]?.reason ?? ''}`);
  const aggThirdAdd = engine.review(
    [addDecision({ symbol: 'SOLUSDT', positionSizeUsd: 20, stopLoss: 103, takeProfit: 125 })],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 92, marginUsed: 8, positionCount: 1 },
      positions: new Map([['SOLUSDT', existingSol]]),
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 108)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([['SOLUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.5 }]]),
        strongThreshold: 75,
        addCountBySymbol: new Map([['SOLUSDT', 2]]),
      },
    }),
  );
  assert.equal(aggThirdAdd.approved.length, 0);
  assert.match(aggThirdAdd.rejected[0]?.reason ?? '', /金字塔加仓次数已达上限.*已加仓 2\/2 次/);
});

test('★★★ MMT #1244 回归：进取档二次加仓必须隔开 ≥45m 且相对上次加仓价顺向推进 ≥max(2.0%, 1.5×ATR15m)，同时拦截同批连加', () => {
  const aggCfg = unboundedAiManagedConfig('aggressive');
  const nowMs = Date.parse('2026-12-18T16:34:00.000Z');
  const mmtPos = position({
    symbol: 'MMTUSDT',
    side: 'long',
    quantity: 364,
    entryPrice: 0.14382,
    markPrice: 0.1508,
    leverage: 8,
    notional: 54.89,
    marginUsed: 6.86,
    stopLoss: 0.1439,
    takeProfit: 0.1676,
  });

  // 1) 距上次加仓仅 11 分钟（< 45m）→ 硬拦截
  const tooSoon = engine.review(
    [addDecision({ symbol: 'MMTUSDT', leverage: 8, positionSizeUsd: 27.4, stopLoss: 0.1472, takeProfit: 0.1706 })],
    environment({
      config: aggCfg,
      account: { equity: 102, availableBalance: 90, marginUsed: 12, positionCount: 1 },
      positions: new Map([['MMTUSDT', mmtPos]]),
      snapshots: new Map([['MMTUSDT', snapshot('MMTUSDT', 0.1508)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([['MMTUSDT', { score: 82, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.8 }]]),
        strongThreshold: 75,
        addCountBySymbol: new Map([['MMTUSDT', 1]]),
        lastAddBySymbol: new Map([['MMTUSDT', { price: 0.1507, atMs: nowMs - 11 * 60_000 }]]),
        nowMs,
      },
    }),
  );
  assert.equal(tooSoon.approved.length, 0);
  assert.match(tooSoon.rejected[0]?.reason ?? '', /连环加仓冷却拦截/);

  // 2) 已满 60 分钟，但价格原地踏步（0.1515 vs 上次 0.1507 = +0.53% < max(2.0%, 1.5×1.8%=2.7%)）→ 硬拦截
  const samePrice = engine.review(
    [addDecision({ symbol: 'MMTUSDT', leverage: 8, positionSizeUsd: 27.4, stopLoss: 0.1472, takeProfit: 0.1706 })],
    environment({
      config: aggCfg,
      account: { equity: 102, availableBalance: 90, marginUsed: 12, positionCount: 1 },
      positions: new Map([['MMTUSDT', { ...mmtPos, markPrice: 0.1515 }]]),
      snapshots: new Map([['MMTUSDT', snapshot('MMTUSDT', 0.1515)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([['MMTUSDT', { score: 82, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.8 }]]),
        strongThreshold: 75,
        addCountBySymbol: new Map([['MMTUSDT', 1]]),
        lastAddBySymbol: new Map([['MMTUSDT', { price: 0.1507, atMs: nowMs - 60 * 60_000 }]]),
        nowMs,
      },
    }),
  );
  assert.equal(samePrice.approved.length, 0);
  assert.match(samePrice.rejected[0]?.reason ?? '', /同价位叠仓拦截/);

  // 3) 已满 60 分钟且顺向突破至 0.1575（+4.51% ≥ 2.7%）且 SL 0.1485 留足 ≥ 1.2×ATR 呼吸空间 → 正常放行
  const validSecondAdd = engine.review(
    [addDecision({ symbol: 'MMTUSDT', leverage: 8, positionSizeUsd: 27.4, stopLoss: 0.1485, takeProfit: 0.178 })],
    environment({
      config: aggCfg,
      account: { equity: 102, availableBalance: 90, marginUsed: 12, positionCount: 1 },
      positions: new Map([['MMTUSDT', { ...mmtPos, markPrice: 0.1575 }]]),
      snapshots: new Map([['MMTUSDT', snapshot('MMTUSDT', 0.1575)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([['MMTUSDT', { score: 82, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.8 }]]),
        strongThreshold: 75,
        addCountBySymbol: new Map([['MMTUSDT', 1]]),
        lastAddBySymbol: new Map([['MMTUSDT', { price: 0.1507, atMs: nowMs - 60 * 60_000 }]]),
        nowMs,
      },
    }),
  );
  assert.equal(validSecondAdd.approved.length, 1, validSecondAdd.rejected[0]?.reason ?? '');

  // 4) 进取档同批连交 2 笔 add_to_position → 第 1 笔放行，第 2 笔被 rollingLastAdds 冷却拦下
  const sameBatch = engine.review(
    [
      addDecision({ symbol: 'MMTUSDT', leverage: 8, positionSizeUsd: 18.0, stopLoss: 0.146, takeProfit: 0.175 }),
      addDecision({ symbol: 'MMTUSDT', leverage: 8, positionSizeUsd: 18.0, stopLoss: 0.147, takeProfit: 0.178 }),
    ],
    environment({
      config: aggCfg,
      account: { equity: 102, availableBalance: 90, marginUsed: 12, positionCount: 1 },
      positions: new Map([['MMTUSDT', { ...mmtPos, markPrice: 0.1575 }]]),
      snapshots: new Map([['MMTUSDT', snapshot('MMTUSDT', 0.1575)]]),
      minNotionalOf: () => 5,
      managedGuard: {
        radarBySymbol: new Map([['MMTUSDT', { score: 82, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.8 }]]),
        strongThreshold: 75,
        addCountBySymbol: new Map([['MMTUSDT', 0]]),
        nowMs,
      },
    }),
  );
  assert.equal(sameBatch.approved.length, 1, sameBatch.rejected[0]?.reason ?? '');
  assert.equal(sameBatch.rejected.length, 1);
  assert.match(sameBatch.rejected[0]?.reason ?? '', /连环加仓冷却拦截/);
});

test('★★★ 进取档松绑四大护栏：止损硬上限(4.5%/6.0%)、保本解锁第 3 奖励槽、8h 死鱼微亏换仓豁免、1.0×ATR 呼吸地板', () => {
  const engine = new RiskEngine();
  const aggCfg = unboundedAiManagedConfig('aggressive');
  const balCfg = unboundedAiManagedConfig('balanced');
  const radar = new Map([
    ['ICNTUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.5 }],
    ['SOLUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.5 }],
    ['ETHUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.5 }],
    ['BTCUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, atr15mPct: 1.2 }],
  ]);

  // 1) maxInitialStopPct：进取档拦 7.1%，放行 3.5%；平衡档拦 6.5%
  const aggTooWide = engine.review(
    [openDecision({ symbol: 'ICNTUSDT', action: 'open_long', leverage: 5, positionSizeUsd: 50, stopLoss: 0.929, takeProfit: 1.25 })],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['ICNTUSDT', snapshot('ICNTUSDT', 1.0)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(aggTooWide.approved.length, 0);
  assert.match(aggTooWide.rejected[0]?.reason ?? '', /初始止损过宽拦截（4\.5% 硬上限）/);

  const balTooWide = engine.review(
    [openDecision({ symbol: 'ICNTUSDT', action: 'open_long', leverage: 5, positionSizeUsd: 50, stopLoss: 0.935, takeProfit: 1.25 })],
    environment({
      config: balCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['ICNTUSDT', snapshot('ICNTUSDT', 1.0)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(balTooWide.approved.length, 0);
  assert.match(balTooWide.rejected[0]?.reason ?? '', /初始止损过宽拦截（6\.0% 硬上限）/);

  const aggNormalSl = engine.review(
    [openDecision({ symbol: 'ICNTUSDT', action: 'open_long', leverage: 10, positionSizeUsd: 90, stopLoss: 0.965, takeProfit: 1.15 })],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      snapshots: new Map([['ICNTUSDT', snapshot('ICNTUSDT', 1.0)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(aggNormalSl.approved.length, 1, aggNormalSl.rejected[0]?.reason ?? '');

  // 2) 保本解锁第 3 无风险奖励槽：2 个风险仓挡第 3 仓；1 仓已推保本后放行第 3 仓并挡第 4 仓
  const riskPos1 = position({ symbol: 'SOLUSDT', side: 'long', entryPrice: 100, markPrice: 101, stopLoss: 97, quantity: 0.5, leverage: 10 });
  const riskPos2 = position({ symbol: 'ETHUSDT', side: 'long', entryPrice: 100, markPrice: 101, stopLoss: 97, quantity: 0.5, leverage: 10 });
  const blocked3rd = engine.review(
    [openDecision({ symbol: 'ICNTUSDT', action: 'open_long', leverage: 10, positionSizeUsd: 80, stopLoss: 0.965, takeProfit: 1.15 })],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 85, marginUsed: 15, positionCount: 2 },
      positions: new Map([['SOLUSDT', riskPos1], ['ETHUSDT', riskPos2]]),
      snapshots: new Map([['ICNTUSDT', snapshot('ICNTUSDT', 1.0)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(blocked3rd.approved.length, 0);
  assert.match(blocked3rd.rejected[0]?.reason ?? '', /2\/2/);

  const bePos1 = position({ symbol: 'SOLUSDT', side: 'long', entryPrice: 100, markPrice: 106, stopLoss: 100.2, quantity: 0.5, leverage: 10 });
  const allowed3rd = engine.review(
    [openDecision({ symbol: 'ICNTUSDT', action: 'open_long', leverage: 10, positionSizeUsd: 80, stopLoss: 0.965, takeProfit: 1.15 })],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 85, marginUsed: 15, positionCount: 2 },
      positions: new Map([['SOLUSDT', bePos1], ['ETHUSDT', riskPos2]]),
      snapshots: new Map([['ICNTUSDT', snapshot('ICNTUSDT', 1.0)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(allowed3rd.approved.length, 1, allowed3rd.rejected[0]?.reason ?? '');

  const bePos2 = position({ symbol: 'ETHUSDT', side: 'long', entryPrice: 100, markPrice: 106, stopLoss: 100.2, quantity: 0.5, leverage: 10 });
  const icntPos3 = position({ symbol: 'ICNTUSDT', side: 'long', entryPrice: 1.0, markPrice: 1.01, stopLoss: 0.965, quantity: 50, leverage: 10 });
  const blocked4th = engine.review(
    [openDecision({ symbol: 'BTCUSDT', action: 'open_long', leverage: 10, positionSizeUsd: 80, stopLoss: 96.5, takeProfit: 115 })],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 75, marginUsed: 25, positionCount: 3 },
      positions: new Map([['SOLUSDT', bePos1], ['ETHUSDT', bePos2], ['ICNTUSDT', icntPos3]]),
      snapshots: new Map([['BTCUSDT', snapshot('BTCUSDT', 100)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(blocked4th.approved.length, 0);
  assert.match(blocked4th.rejected[0]?.reason ?? '', /3\/3/);

  // 3) 8h 死鱼换仓豁免：9h/-0.15R(-0.4%) 放行；2h/-0.15R 拦截；10h/-0.60R 拦截
  const nowMs = Date.now();
  const staleFlat = position({
    symbol: 'ICNTUSDT', side: 'long', entryPrice: 1.0, markPrice: 0.996, stopLoss: 0.97,
    quantity: 50, leverage: 10, openedAt: new Date(nowMs - 9 * 3600_000).toISOString(),
  });
  const closeFlatOk = engine.review(
    [openDecision({ symbol: 'ICNTUSDT', action: 'close_long', leverage: 10, positionSizeUsd: 0, stopLoss: null, takeProfit: null })],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 1 },
      positions: new Map([['ICNTUSDT', staleFlat]]),
      snapshots: new Map([['ICNTUSDT', snapshot('ICNTUSDT', 0.996)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, nowMs },
    }),
  );
  assert.equal(closeFlatOk.approved.length, 1, closeFlatOk.rejected[0]?.reason ?? '');

  const youngFlat = { ...staleFlat, openedAt: new Date(nowMs - 2 * 3600_000).toISOString() };
  const closeYoungBlocked = engine.review(
    [openDecision({ symbol: 'ICNTUSDT', action: 'close_long', leverage: 10, positionSizeUsd: 0, stopLoss: null, takeProfit: null })],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 1 },
      positions: new Map([['ICNTUSDT', youngFlat]]),
      snapshots: new Map([['ICNTUSDT', snapshot('ICNTUSDT', 0.996)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, nowMs },
    }),
  );
  assert.equal(closeYoungBlocked.approved.length, 0);
  assert.match(closeYoungBlocked.rejected[0]?.reason ?? '', /浮亏禁止提前恐慌割肉/);

  const deepLoss = { ...staleFlat, markPrice: 0.982, openedAt: new Date(nowMs - 10 * 3600_000).toISOString() };
  const closeDeepBlocked = engine.review(
    [openDecision({ symbol: 'ICNTUSDT', action: 'close_long', leverage: 10, positionSizeUsd: 0, stopLoss: null, takeProfit: null })],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 1 },
      positions: new Map([['ICNTUSDT', deepLoss]]),
      snapshots: new Map([['ICNTUSDT', snapshot('ICNTUSDT', 0.982)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, nowMs },
    }),
  );
  assert.equal(closeDeepBlocked.approved.length, 0);
  assert.match(closeDeepBlocked.rejected[0]?.reason ?? '', /浮亏禁止提前恐慌割肉/);

  // 4) 进取档 adjust_protection 呼吸地板 1.0×ATR15m：1.05×ATR 放行、0.8×ATR 拦截
  const winPos = position({ symbol: 'SOLUSDT', side: 'long', entryPrice: 100, markPrice: 104, stopLoss: 97, quantity: 0.5, leverage: 10 });
  const okAdj = engine.review(
    [adjustDecision({ symbol: 'SOLUSDT', stopLoss: 102.36 })],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 1 },
      positions: new Map([['SOLUSDT', winPos]]),
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 104)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(okAdj.approved.length, 1, okAdj.rejected[0]?.reason ?? '');

  const tightAdj = engine.review(
    [adjustDecision({ symbol: 'SOLUSDT', stopLoss: 102.75 })],
    environment({
      config: aggCfg,
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 1 },
      positions: new Map([['SOLUSDT', winPos]]),
      snapshots: new Map([['SOLUSDT', snapshot('SOLUSDT', 104)]]),
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75 },
    }),
  );
  assert.equal(tightAdj.approved.length, 0);
  assert.match(tightAdj.rejected[0]?.reason ?? '', /1\.0×ATR15m/);
});

test('★★★ Bug #2 滚仓兜底呼吸校验分层：进取档 1.0×ATR、稳健/平衡档 1.2×ATR（不再硬编码 1.2）', () => {
  const engine = new RiskEngine();
  const aggCfg = unboundedAiManagedConfig('aggressive');
  const balCfg = unboundedAiManagedConfig('balanced');
  const radar = new Map([
    ['ADDUSDT', { score: 85, tier: 'strong' as const, bias: 'long' as const, archetype: 'ignition' as const, qualified: true, atr15mPct: 2.0 }],
  ]);
  const snaps = new Map([['ADDUSDT', snapshot('ADDUSDT', 100)]]);

  // 触发 reviewAdd L1080 兜底路径：传 stopLoss: null，使 effectiveAddStopForRisk = oldStop(97.8, 距现价 2.2% = 1.1×ATR)
  // 若要让 addStop !== effectiveAddStopForRisk：
  // 设 oldStop = 97.9 (2.1% = 1.05×ATR)，而 fallbackStopLossPercent = 1.5 -> reviewOpen 生成 98.5，棘轮保留 oldStop=97.9；
  // 反向让 model 传 stopLoss: null、oldStop: 98.0 (在现价下方，但 fallbackStopLossPercent 更大使 addStop=97.9? 不，需让 model 传 null 而 oldStop 为 null 或更松！)
  // 最精准：oldStop = null（使 effectiveAddStopForRisk = null），由 reviewOpen 按 fallbackStopLossPercent 兜底生成 addStop！
  const posNoStop = position({
    symbol: 'ADDUSDT',
    side: 'long',
    quantity: 0.5,
    entryPrice: 95,
    markPrice: 100,
    leverage: 5,
    notional: 50,
    marginUsed: 10,
    stopLoss: null,
    takeProfit: 112,
  });

  // 1) fallbackStopLossPercent = 2.1 -> addStop = 97.9（距 100 = 2.1% = 1.05×ATR15m）：进取放行、平衡拦截
  const aggCfg21 = { ...aggCfg, riskControl: { ...aggCfg.riskControl, fallbackStopLossPercent: 2.1 } };
  const balCfg21 = { ...balCfg, riskControl: { ...balCfg.riskControl, fallbackStopLossPercent: 2.1 } };

  const aggAllow = engine.review(
    [addDecision({ symbol: 'ADDUSDT', positionSizeUsd: 20, stopLoss: null, takeProfit: 112 })],
    environment({
      config: aggCfg21,
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 1 },
      positions: new Map([['ADDUSDT', posNoStop]]),
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, atr15mBySymbol: new Map([['ADDUSDT', 2.0]]) },
    }),
  );
  assert.equal(aggAllow.approved.length, 1, `进取档兜底止损 1.05×ATR 应放行：${aggAllow.rejected[0]?.reason ?? ''}`);

  const balBlock = engine.review(
    [addDecision({ symbol: 'ADDUSDT', positionSizeUsd: 20, stopLoss: null, takeProfit: 112 })],
    environment({
      config: balCfg21,
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 1 },
      positions: new Map([['ADDUSDT', posNoStop]]),
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, atr15mBySymbol: new Map([['ADDUSDT', 2.0]]) },
    }),
  );
  assert.equal(balBlock.approved.length, 0, '平衡档兜底止损 1.05×ATR (< 1.2×ATR) 必须拦截');
  assert.match(balBlock.rejected[0]?.reason ?? '', /1\.2×ATR15m/);

  // 2) fallbackStopLossPercent = 1.7 -> 0.85×ATR15m：进取档亦必须按 1.0×ATR15m 拦截
  const aggCfg17 = { ...aggCfg, riskControl: { ...aggCfg.riskControl, fallbackStopLossPercent: 1.7 } };
  const aggBlock = engine.review(
    [addDecision({ symbol: 'ADDUSDT', positionSizeUsd: 20, stopLoss: null, takeProfit: 112 })],
    environment({
      config: aggCfg17,
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 1 },
      positions: new Map([['ADDUSDT', posNoStop]]),
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, atr15mBySymbol: new Map([['ADDUSDT', 2.0]]) },
    }),
  );
  assert.equal(aggBlock.approved.length, 0, '进取档兜底止损 0.85×ATR (< 1.0×ATR) 必须拦截');
  assert.match(aggBlock.rejected[0]?.reason ?? '', /1\.0×ATR15m/);
});

test('★★★ playbook sweep_reversion 护栏支持：放宽止损至 max(0.8%,1.0×ATR)/≤4.5%、RR≥1.6，且 trend/缺省保持原行为不变', () => {
  const engine = new RiskEngine();
  const baseBal = unboundedAiManagedConfig('balanced');
  const cfgRr3 = {
    ...baseBal,
    riskControl: { ...baseBal.riskControl, minRiskRewardRatio: 3 },
  };
  const radar = new Map([
    ['SWEEPUSDT', { score: 82, tier: 'strong' as const, bias: 'long' as const, archetype: 'pullback' as const, qualified: true, atr15mPct: 0.8 }],
  ]);
  const snaps = new Map([['SWEEPUSDT', snapshot('SWEEPUSDT', 100)]]);

  // 1) sweep_reversion 放行 0.85% SL (1.06×ATR) + RR=1.65 (即使配置 minRiskRewardRatio=3)
  const sweepOk = engine.review(
    [openDecision({ symbol: 'SWEEPUSDT', positionSizeUsd: 100, leverage: 10, stopLoss: 99.15, takeProfit: 101.4025 })],
    environment({
      config: cfgRr3,
      account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, playbook: 'sweep_reversion' },
    }),
  );
  assert.equal(sweepOk.approved.length, 1, `sweep_reversion 应放行 0.85% SL + 1.65R：${sweepOk.rejected[0]?.reason ?? ''}`);

  // 2) sweep_reversion 拦截 RR=1.5（即使策略配置 minRiskRewardRatio=0）
  const sweepLowRr = engine.review(
    [openDecision({ symbol: 'SWEEPUSDT', positionSizeUsd: 100, leverage: 10, stopLoss: 99.0, takeProfit: 101.5 })],
    environment({
      config: baseBal,
      account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, playbook: 'sweep_reversion' },
    }),
  );
  assert.equal(sweepLowRr.approved.length, 0);
  assert.match(sweepLowRr.rejected[0]?.reason ?? '', /1:1\.6/);

  // 3) sweep_reversion 拦截过窄 0.7% (< 0.8%) 与过宽 4.6% (> 4.5%)
  const sweepTooTight = engine.review(
    [openDecision({ symbol: 'SWEEPUSDT', positionSizeUsd: 100, leverage: 5, stopLoss: 99.3, takeProfit: 101.4 })],
    environment({
      config: baseBal,
      account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, playbook: 'sweep_reversion' },
    }),
  );
  assert.equal(sweepTooTight.approved.length, 0);
  assert.match(sweepTooTight.rejected[0]?.reason ?? '', /0\.8%/);

  const sweepTooWide = engine.review(
    [openDecision({ symbol: 'SWEEPUSDT', positionSizeUsd: 100, leverage: 5, stopLoss: 95.4, takeProfit: 109.0 })],
    environment({
      config: baseBal,
      account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, playbook: 'sweep_reversion' },
    }),
  );
  assert.equal(sweepTooWide.approved.length, 0);
  assert.match(sweepTooWide.rejected[0]?.reason ?? '', /4\.5%/);

  // 4) sweep_reversion 仍严守硬底线：强平距 ≥ 2.5×SL（4.0% SL + 20x 必须降杠杆至 ≤ 9x）
  const sweepLevClamp = engine.review(
    [openDecision({ symbol: 'SWEEPUSDT', positionSizeUsd: 100, leverage: 20, stopLoss: 96.0, takeProfit: 108.0 })],
    environment({
      config: baseBal,
      account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, playbook: 'sweep_reversion' },
    }),
  );
  assert.equal(sweepLevClamp.approved.length, 1, sweepLevClamp.rejected[0]?.reason ?? '');
  assert.ok(sweepLevClamp.approved[0]!.leverage <= 9, `应强平距硬降杠杆 ≤ 9x，实得 ${sweepLevClamp.approved[0]!.leverage}x`);

  // 5) sweep_reversion 仍严守手续费倍数硬底线（往返 0.5% × 3 = 1.5% > 1.0%）
  const sweepFeeFail = engine.review(
    [openDecision({ symbol: 'SWEEPUSDT', positionSizeUsd: 100, leverage: 5, stopLoss: 99.0, takeProfit: 103.0 })],
    environment({
      config: cfgRr3,
      account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
      snapshots: snaps,
      minNotionalOf: () => 5,
      roundTripFeeRate: 0.005,
      managedGuard: { radarBySymbol: radar, strongThreshold: 75, playbook: 'sweep_reversion' },
    }),
  );
  assert.equal(sweepFeeFail.approved.length, 0);
  assert.match(sweepFeeFail.rejected[0]?.reason ?? '', /往返手续费/);

  // 6) playbook: 'trend' 或缺省时 100% 保持原平衡档护栏（拦截 0.85% SL）
  for (const playbook of ['trend', undefined] as const) {
    const res = engine.review(
      [openDecision({ symbol: 'SWEEPUSDT', positionSizeUsd: 100, leverage: 10, stopLoss: 99.15, takeProfit: 103.0 })],
      environment({
        config: cfgRr3,
        account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
        snapshots: snaps,
        minNotionalOf: () => 5,
        managedGuard: { radarBySymbol: radar, strongThreshold: 75, playbook },
      }),
    );
    assert.equal(res.approved.length, 0, `playbook=${String(playbook)} 须保持原 1.5% 止损地板拦截`);
    assert.match(res.rejected[0]?.reason ?? '', /1\.5%/);
  }
});





