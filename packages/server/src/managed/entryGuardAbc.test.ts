/**
 * 智能托管 2.0 夜间连亏复盘优化（方案 A + B + C）单元测试：
 *   - A1：观察/弱势档（< strongThreshold）硬护栏禁止市价追单与穿价立即成交限价；强关注档（≥ strongThreshold）放行
 *   - A2：观察档真正 Maker 限价单放行，但杠杆封顶（主流 ≤ 10x / 山寨 ≤ 8x）、风险减半（≤ 1.0%），且与 AQ_ENFORCE_RISK_BUDGET 兼容；小资金无法满足最小名义时明确拒单
 *   - B ：同方向相关性总风险上限（≤ 3.0% 权益）+ 同向主流关联山寨风险减半 + 同批次多笔连开滚动扣减 + 保本仓豁免 + 反向不互相干扰 + cancel_pending 释放额度
 *   - C ：Prompt 渲染急拉过伸山寨警示（≥ 2.2×ATR 禁盲挂静态回踩限价接飞刀）+ 同向相关性风险实时占用行 + A/B/C 硬规则文案
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  unboundedAiManagedConfig,
  type Decision,
  type Kline,
  type MarketSnapshot,
  type PositionView,
} from '@aq/shared';

import { scoreAi500Symbol } from '../radar/ai500.js';
import { computeRadarDelta } from '../radar/deltaTracker.js';
import { computeVolumeProfile } from '../radar/volumeProfile.js';
import {
  computeDirectionalRiskSummary,
  resolveManagedStyleGuardSpec,
  RiskEngine,
  type RiskEnvironment,
} from '../risk/engine.js';
import { buildManagedPrompts, type ManagedSymbolDossier } from './prompt.js';

function makeSnapshot(symbol: string, price: number): MarketSnapshot {
  return {
    symbol,
    sources: ['ai500_radar'],
    price,
    quoteVolume24h: 300_000_000,
    priceChangePercent24h: -2.0,
    high24h: price * 1.03,
    low24h: price * 0.97,
    primary: {
      timeframe: '15m',
      klines: [],
      closes: [price],
      volumes: [1000],
      ema: { ema20: [price] },
      rsi: { rsi7: [50] },
      atr: { atr14: [price * 0.01] },
      macd: null,
    },
    isMajor: symbol === 'BTCUSDT' || symbol === 'ETHUSDT',
    timeframes: [],
    derivatives: {
      openInterest: 0,
      openInterestUsd: 0,
      openInterestAvg: 0,
      openInterestChangePercent: {},
      fundingRate: 0,
      nextFundingTime: null,
      markPrice: price,
      indexPrice: price,
    },
    quant: null,
  };
}

function makeDecision(overrides: Partial<Decision>): Decision {
  return {
    symbol: 'NEARUSDT',
    action: 'open_short',
    entryType: 'market',
    limitPrice: null,
    leverage: 15,
    positionSizeUsd: 100,
    stopLoss: 2.95,
    takeProfit: 2.8,
    riskUsd: 0,
    reducePercent: null,
    reduceQuantity: null,
    confidence: 80,
    reasoning: 'test entry',
    setupScore: null,
    setupScoreBasis: '',
    adjustments: [],
    ...overrides,
  };
}

function makeBaseEnv(overrides: Partial<RiskEnvironment> = {}): RiskEnvironment {
  const baseCfg = unboundedAiManagedConfig('aggressive');
  const cfg = {
    ...baseCfg,
    throttle: { ...baseCfg.throttle, maxEntriesPerCycle: 5, maxEntriesPerHour: 10 },
  };
  const snapshots = new Map<string, MarketSnapshot>([
    ['BTCUSDT', makeSnapshot('BTCUSDT', 59000)],
    ['ZECUSDT', makeSnapshot('ZECUSDT', 715)],
    ['NEARUSDT', makeSnapshot('NEARUSDT', 2.92)],
    ['SSVUSDT', makeSnapshot('SSVUSDT', 2.8)],
    ['SOLUSDT', makeSnapshot('SOLUSDT', 150)],
  ]);
  return {
    config: cfg,
    account: {
      equity: 100,
      availableBalance: 90,
      marginUsed: 10,
      positionCount: 0,
    },
    positions: new Map(),
    pendingSymbols: new Set(),
    snapshots,
    minNotionalOf: (sym) => (sym === 'BTCUSDT' ? 100 : 5),
    quantityFor: (_sym, notionalUsd, price) => {
      if (!(price > 0) || !(notionalUsd > 0)) return 0;
      return Math.floor((notionalUsd / price) * 1000) / 1000;
    },
    quantityUpFor: (_sym, qty) => Math.round((qty + 0.001) * 1000) / 1000,
    entriesThisCycle: 0,
    entriesLastHour: 0,
    roundTripFeeRate: 0.001,
    minRiskBudgetRatio: 0.35,
    ...overrides,
  };
}

test('★ 方案 A1：Switch B 观察档(<75)护栏默认 block 硬拦截；显式关闭 enforceWatchTierGuard=false 放行；half_risk 模式拦截市价与穿价限价', () => {
  const engine = new RiskEngine();
  const radarBySymbol = new Map<string, { score: number; tier: 'strong' | 'watch' | 'skip' }>([
    ['BTCUSDT', { score: 69, tier: 'watch' }],
    ['NEARUSDT', { score: 71, tier: 'watch' }],
    ['SOLUSDT', { score: 80, tier: 'strong' }],
  ]);

  // 0a. Switch B 新默认（enforceWatchTierGuard=true, watchTierMode='block'）：观察档 BTC/NEAR 新开仓直接硬拦截
  const defaultEnv = makeBaseEnv({
    managedGuard: { radarBySymbol, strongThreshold: 75 },
  });
  const btcDefaultBlocked = engine.review(
    [
      makeDecision({
        symbol: 'BTCUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 20,
        positionSizeUsd: 180,
        stopLoss: 59950, // 1.61% SL（≥ 1.5% 硬底线，纯测观察档护栏）
        takeProfit: 56000,
      }),
    ],
    defaultEnv,
  );
  assert.equal(btcDefaultBlocked.approved.length, 0, 'Switch B 默认应硬拦截观察档 (<75) 新开仓');
  assert.equal(btcDefaultBlocked.rejected.length, 1);

  // 0b. 显式关闭 enforceWatchTierGuard=false：观察档 BTC 市价单正常放行
  const offEnv = makeBaseEnv({
    managedGuard: { radarBySymbol, strongThreshold: 75, enforceWatchTierGuard: false },
  });
  const btcOffMarket = engine.review(
    [
      makeDecision({
        symbol: 'BTCUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 20,
        positionSizeUsd: 180,
        stopLoss: 59950, // 1.61% SL
        takeProfit: 56000,
      }),
    ],
    offEnv,
  );
  assert.equal(btcOffMarket.approved.length, 1, `显式关闭观察档护栏时应放行: ${btcOffMarket.rejected[0]?.reason}`);
  assert.equal(btcOffMarket.approved[0]!.leverage, 20, '显式关闭观察档护栏时不得把主流杠杆压死到 10x');

  // 以下验证显式开启 enforceWatchTierGuard=true + watchTierMode='half_risk' 时的兼容行为
  const strictEnv = makeBaseEnv({
    managedGuard: { radarBySymbol, strongThreshold: 75, enforceWatchTierGuard: true, watchTierMode: 'half_risk' },
  });

  // 1. 显式开启时：BTC (69分) 市价追空 → 拒绝
  const btcMarket = engine.review(
    [
      makeDecision({
        symbol: 'BTCUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 20,
        positionSizeUsd: 180,
        stopLoss: 59590,
        takeProfit: 57800,
      }),
    ],
    strictEnv,
  );
  assert.equal(btcMarket.approved.length, 0);
  assert.equal(btcMarket.rejected.length, 1);
  assert.match(btcMarket.rejected[0]!.reason, /观察档禁市价追单/);

  // 2. 显式开启时：NEAR (71分) 穿价立即成交限价空单 (limit 2.91 <= mark 2.92) → 拒绝
  const nearCrossLimit = engine.review(
    [
      makeDecision({
        symbol: 'NEARUSDT',
        action: 'open_short',
        entryType: 'limit',
        limitPrice: 2.91,
        leverage: 15,
        positionSizeUsd: 60,
        stopLoss: 2.96,
        takeProfit: 2.75,
      }),
    ],
    strictEnv,
  );
  assert.equal(nearCrossLimit.approved.length, 0);
  assert.equal(nearCrossLimit.rejected.length, 1);
  assert.match(nearCrossLimit.rejected[0]!.reason, /观察档禁穿价立即成交限价/);

  // 3. 强关注 SOL (80分) 市价追突破 → 正常放行
  const solStrong = engine.review(
    [
      makeDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 147,
        takeProfit: 160,
      }),
    ],
    strictEnv,
  );
  assert.equal(solStrong.approved.length, 1);
  assert.equal(solStrong.rejected.length, 0);
});

test('★ 方案 A2：显式开启 enforceWatchTierGuard=true 时观察档 Maker 限价单杠杆封顶 + 风险减半（≤1%）；ai_managed 下跳过 AQ_ENFORCE_RISK_BUDGET 误杀', () => {
  const prevBudget = process.env.AQ_ENFORCE_RISK_BUDGET;
  process.env.AQ_ENFORCE_RISK_BUDGET = 'true';
  try {
    const engine = new RiskEngine();
    const radarBySymbol = new Map<string, { score: number; tier: 'strong' | 'watch' | 'skip' }>([
      ['NEARUSDT', { score: 71, tier: 'watch' }],
      ['BTCUSDT', { score: 69, tier: 'watch' }],
    ]);

    // 1. NEAR 观察档（显式开启开关）挂反抽 Maker 限价空单 → 杠杆压至 8x，风险压至 ≤ $1.00，且不被 §9b 误杀
    const nearMaker = engine.review(
      [
        makeDecision({
          symbol: 'NEARUSDT',
          action: 'open_short',
          entryType: 'limit',
          limitPrice: 2.94,
          leverage: 15,
          positionSizeUsd: 120,
          stopLoss: 2.9988, // 2.0% stop distance
          takeProfit: 2.75,
        }),
      ],
      makeBaseEnv({
        account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 0 },
        managedGuard: { radarBySymbol, strongThreshold: 75, enforceWatchTierGuard: true, watchTierMode: 'half_risk' },
      }),
    );
    assert.equal(nearMaker.rejected.length, 0, `不应误拒: ${nearMaker.rejected[0]?.reason}`);
    assert.equal(nearMaker.approved.length, 1);
    const approved = nearMaker.approved[0]!;
    assert.equal(approved.leverage, 8, '开启开关时山寨观察档杠杆必须封顶 8x');
    assert.ok((approved.riskUsd ?? 0) <= 1.001, `观察档风险应 ≤ $1.00，实际 ${approved.riskUsd}`);
    assert.ok(approved.adjustments.some((a) => a.includes('观察档')));

    // 2. 小资金（$47）对观察档 BTC（最小名义 $100、1.0% SL → 最小风险 $1.00 > 1%=$0.47）在开启开关时明确拒绝
    const smallAcctBtc = engine.review(
      [
        makeDecision({
          symbol: 'BTCUSDT',
          action: 'open_short',
          entryType: 'limit',
          limitPrice: 59100,
          leverage: 20,
          positionSizeUsd: 120,
          stopLoss: 60050, // 1.61% stop distance（≥ 1.5% 硬底线，纯测观察档半风险拒单）
          takeProfit: 56000,
        }),
      ],
      makeBaseEnv({
        account: { equity: 47, availableBalance: 47, marginUsed: 0, positionCount: 0 },
        managedGuard: { radarBySymbol, strongThreshold: 75, enforceWatchTierGuard: true, watchTierMode: 'half_risk' },
      }),
    );
    assert.equal(smallAcctBtc.approved.length, 0);
    assert.equal(smallAcctBtc.rejected.length, 1);
    assert.match(smallAcctBtc.rejected[0]!.reason, /观察档/);
  } finally {
    if (prevBudget === undefined) delete process.env.AQ_ENFORCE_RISK_BUDGET;
    else process.env.AQ_ENFORCE_RISK_BUDGET = prevBudget;
  }
});

test('★ 方案 B：同向相关性风险上限按档位驱动（稳健 5% 含关联半风险 / 平衡 8% / 进取 14% 免半风险），同批滚动扣减且反向独立', () => {
  const engine = new RiskEngine();
  const radarBySymbol = new Map<string, { score: number; tier: 'strong' | 'watch' | 'skip' }>([
    ['BTCUSDT', { score: 80, tier: 'strong' }],
    ['ZECUSDT', { score: 79, tier: 'strong' }],
    ['NEARUSDT', { score: 78, tier: 'strong' }],
    ['SOLUSDT', { score: 82, tier: 'strong' }],
  ]);

  // 1) 稳健档（conservative）：allowMajorAltHalving=true → 同批先开 BTC 空后，ZEC 空单风险被自动减半压至 ≤ 1.0%（$1.00）
  const conservativeCfg = {
    ...unboundedAiManagedConfig('conservative'),
    throttle: { ...unboundedAiManagedConfig('conservative').throttle, maxEntriesPerCycle: 5, maxEntriesPerHour: 10 },
  };
  const conservativeBatch = engine.review(
    [
      makeDecision({
        symbol: 'BTCUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 118,
        stopLoss: 59950, // 1.61% SL → 0.002 * 950 = $1.90
        takeProfit: 56000,
      }),
      makeDecision({
        symbol: 'ZECUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 5,
        positionSizeUsd: 100,
        stopLoss: 729.3, // 2.0% SL → requested $2.00, halved to ≤ $1.00 in conservative
        takeProfit: 680,
      }),
    ],
    makeBaseEnv({
      config: conservativeCfg,
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 0 },
      managedGuard: { radarBySymbol, strongThreshold: 75 },
    }),
  );
  assert.equal(conservativeBatch.approved.length, 2);
  const zecConsRisk = conservativeBatch.approved.find((d) => d.symbol === 'ZECUSDT')!.riskUsd ?? 0;
  assert.ok(zecConsRisk <= 1.01, `稳健档已有同向主流空单时，ZEC 空单风险应被压至 ≤ 1.0U，实际 ${zecConsRisk.toFixed(2)}U`);

  // 2) 进取档（aggressive）：恢复 3.5% 单笔 / 9.0% 同向 / 3.0× 名义帽且 allowMajorAltHalving=false → 同向 ZEC 不被半风险压成老鼠仓，精确封顶至 3.5% ($3.50)
  const aggressiveBatch = engine.review(
    [
      makeDecision({
        symbol: 'BTCUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 20,
        positionSizeUsd: 236,
        stopLoss: 59950, // 1.61% SL → 3.5% ($3.50) cap
        takeProfit: 56000,
      }),
      makeDecision({
        symbol: 'ZECUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 200,
        stopLoss: 729.3, // 2.0% SL → requested $4.00, clamped by 3.5% aggressive single-trade hard cap to ~$3.50 (NOT halved to $1!)
        takeProfit: 680,
      }),
    ],
    makeBaseEnv({
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 0 },
      managedGuard: { radarBySymbol, strongThreshold: 75 },
    }),
  );
  assert.equal(aggressiveBatch.approved.length, 2);
  const zecAggRisk = aggressiveBatch.approved.find((d) => d.symbol === 'ZECUSDT')!.riskUsd ?? 0;
  assert.ok(
    zecAggRisk >= 3.3 && zecAggRisk <= 3.55,
    `进取档同向山寨不受半风险削减，但须严格受正常态 3.5% 单笔硬上限封顶（预期 ~$3.50，实际 ${zecAggRisk.toFixed(2)}U）`,
  );

  // 3) 同向总风险满额（显式 3.0% 或档位上限）：BTC + ZEC 吃满额度，第 3 笔同向 NEAR 被拒，反向 SOL 正常放行
  const batch = engine.review(
    [
      makeDecision({
        symbol: 'BTCUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 15,
        positionSizeUsd: 118,
        stopLoss: 60180, // 2.00% SL，名义 $118 (≤ 1.8×权益) → 0.002 * 1180 = $2.36 (2.36%)
        takeProfit: 55000,
      }),
      makeDecision({
        symbol: 'ZECUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 729.3, // 2.0% SL → clamped to remaining $0.64 (0.64%)
        takeProfit: 680,
      }),
      makeDecision({
        symbol: 'NEARUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 75,
        stopLoss: 2.9784, // 2.0% SL → remaining directional budget ~0 → must reject!
        takeProfit: 2.75,
      }),
      // 反向多单 SOLUSDT 不占空头额度，应正常放行
      makeDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 147, // 2.0% SL → $2.00 long risk
        takeProfit: 158,
      }),
    ],
    makeBaseEnv({
      config: {
        ...unboundedAiManagedConfig('aggressive'),
        riskControl: { ...unboundedAiManagedConfig('aggressive').riskControl, maxPositions: 5 },
        throttle: { ...unboundedAiManagedConfig('aggressive').throttle, maxEntriesPerCycle: 5, maxEntriesPerHour: 10 },
      },
      account: { equity: 100, availableBalance: 90, marginUsed: 10, positionCount: 0 },
      managedGuard: { radarBySymbol, strongThreshold: 75, maxDirectionalRiskPercent: 3.0 },
    }),
  );

  const approvedSyms = batch.approved.map((d) => d.symbol);
  assert.deepEqual(approvedSyms, ['BTCUSDT', 'ZECUSDT', 'SOLUSDT']);
  assert.equal(batch.rejected.length, 1);
  assert.equal(batch.rejected[0]!.decision.symbol, 'NEARUSDT');
  assert.match(batch.rejected[0]!.reason, /同向相关性/);

  const btcRisk = batch.approved.find((d) => d.symbol === 'BTCUSDT')!.riskUsd ?? 0;
  const zecRisk = batch.approved.find((d) => d.symbol === 'ZECUSDT')!.riskUsd ?? 0;
  assert.ok(btcRisk + zecRisk <= 3.01, `同向空头总风险应 ≤ 3.0U，实际 ${(btcRisk + zecRisk).toFixed(2)}U`);
  assert.ok(zecRisk <= 0.65, `剩余同向额度 0.64U 时，ZEC 空单风险应被压至 ≤ 0.64U，实际 ${zecRisk.toFixed(2)}U`);
});

test('★ 方案 B：保本仓不占同向相关性风险，cancel_pending 同批释放挂单风险额度', () => {
  const engine = new RiskEngine();
  const radarBySymbol = new Map<string, { score: number; tier: 'strong' | 'watch' | 'skip' }>([
    ['BTCUSDT', { score: 80, tier: 'strong' }],
    ['SOLUSDT', { score: 81, tier: 'strong' }],
  ]);

  // 1. 已有 BTC 空单但止损已移至保本盈利侧（entry 60000, SL 59800）→ 剩余风险 = 0
  const breakevenPos: PositionView = {
    id: 1,
    traderId: 21,
    symbol: 'BTCUSDT',
    side: 'short',
    quantity: 0.005,
    entryPrice: 60000,
    markPrice: 59000,
    liquidationPrice: 65000,
    leverage: 10,
    notional: 295,
    marginUsed: 30,
    unrealizedPnl: 5,
    unrealizedPnlPercent: 16.6,
    stopLoss: 59800,
    takeProfit: 57000,
    peakPnlPercent: 18,
    openedAt: new Date().toISOString(),
    openReasoning: 'test',
  };
  const summary = computeDirectionalRiskSummary([breakevenPos], [], 100, 2.5);
  assert.equal(summary.shortRiskUsd, 0, '保本/盈利侧止损仓位剩余下行风险必须为 0');
  assert.equal(summary.hasShortMajor, true);

  // 2. 同批 cancel_pending 撤掉一张占 3% 风险的旧挂单后，新开同向 SOL 空单应顺利释放并通过
  const verdict = engine.review(
    [
      makeDecision({
        symbol: 'ZECUSDT',
        action: 'cancel_pending',
        entryType: 'market',
        positionSizeUsd: 0,
        stopLoss: null,
        takeProfit: null,
      }),
      makeDecision({
        symbol: 'SOLUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 153, // 2% SL = $2.00
        takeProfit: 142,
      }),
    ],
    makeBaseEnv({
      account: { equity: 100, availableBalance: 85, marginUsed: 15, positionCount: 1 },
      pendingSymbols: new Set(['ZECUSDT']),
      pendingMarginBySymbol: new Map([['ZECUSDT', 15]]),
      managedGuard: {
        radarBySymbol,
        strongThreshold: 75,
        pendingExposures: [
          { symbol: 'ZECUSDT', side: 'short', entryPrice: 715, stopLoss: 730, quantity: 0.2 }, // $3.00 = 3.0% risk
        ],
      },
    }),
  );
  assert.equal(verdict.rejected.length, 0, `撤单释放后不应被拒: ${verdict.rejected[0]?.reason}`);
  assert.deepEqual(
    verdict.approved.map((d) => `${d.action}:${d.symbol}`),
    ['cancel_pending:ZECUSDT', 'open_short:SOLUSDT'],
  );
});

test('★ 方案 A + B + C Prompt 渲染：包含硬护栏条款、同向相关性实时占用与山寨急拉过伸警示', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const base = Date.UTC(2026, 10, 29, 0, 0, 0);
  // 构造一个急拉远离 EMA20 的山寨币（末尾突然拉升）
  const k15: Kline[] = [];
  let p = 2.5;
  for (let i = 0; i < 96; i += 1) {
    const step = i >= 92 ? 0.032 : 0.0005;
    const o = p;
    const c = o * (1 + step);
    k15.push({
      openTime: base + i * 15 * 60_000,
      closeTime: base + (i + 1) * 15 * 60_000 - 1,
      open: o,
      high: c * 1.003,
      low: o * 0.998,
      close: c,
      volume: 100_000,
      quoteVolume: 300_000,
      trades: 100,
      takerBuyBase: 60_000,
      takerBuyQuote: 180_000,
    });
    p = c;
  }
  const radar = scoreAi500Symbol({
    symbol: 'SSVUSDT',
    price: p,
    quoteVolume24h: 80_000_000,
    changePercent24h: 12,
    fundingRate: 0.0001,
    klines15m: k15,
    klines4h: k15.slice(-40),
    openInterestUsd: 20_000_000,
    oiChange1hPct: 1,
    oiChange4hPct: 2,
  });
  // 强制构造一个 watch 档且 distEma20Atr >= 2.4 的档案以稳定断言
  const watchOverextendedDossier: ManagedSymbolDossier = {
    symbol: 'SSVUSDT',
    isHeld: false,
    radar: {
      ...radar,
      score: 71,
      tier: 'watch',
      metrics: { ...radar.metrics, distEma20Atr: 3.6 },
    },
    volumeProfile: computeVolumeProfile(k15, p),
    delta: computeRadarDelta(null, {
      symbol: 'SSVUSDT',
      timestampMs: base,
      score: 71,
      bias: 'long',
      price: p,
      openInterestUsd: 20_000_000,
      takerBuyRatio1h: 0.58,
      pocOffsetPct: 0,
    }),
    klines: { '4h': k15.slice(-20), '15m': k15.slice(-20), '1m': k15.slice(-20) },
    minNotionalUsd: 5,
    maxLeverage: 15,
  };

  const ethShort: PositionView = {
    id: 2,
    traderId: 21,
    symbol: 'ETHUSDT',
    side: 'short',
    quantity: 0.072,
    entryPrice: 1645.5,
    markPrice: 1646.5,
    liquidationPrice: 1750,
    leverage: 15,
    notional: 118.5,
    marginUsed: 7.9,
    unrealizedPnl: -0.07,
    unrealizedPnlPercent: -0.9,
    stopLoss: 1652.5,
    takeProfit: 1628,
    peakPnlPercent: 4.3,
    openedAt: new Date().toISOString(),
    openReasoning: 'short',
  };

  const bundle = buildManagedPrompts({
    traderName: '印钞机',
    cycleNumber: 395,
    now: new Date('2026-11-29T00:00:00Z'),
    config: cfg,
    account: { equity: 47.2, availableBalance: 39.3, unrealizedPnl: -0.07, marginUsed: 7.9, positionCount: 1 },
    positions: [{ position: ethShort, snapshot: makeSnapshot('ETHUSDT', 1646.5), holdingMinutes: 45 }],
    pendingEntries: [],
    dossiers: [watchOverextendedDossier],
    radarLeaderboard: [watchOverextendedDossier.radar],
    btcBenchmarkLine: 'BTCUSDT 59200',
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
  });

  // System prompt 必须对齐 AI500 v3 新规则：双轨选币池 + 多原型软分层 + 贴墙空间硬护栏 + 观察笔记直连触发 + 强平距 ≥ 2.5×SL + Maker 止盈 + 市价滑点门禁
  assert.doesNotMatch(bundle.systemPrompt, /观察档（< 75 分）防追单与半风险护栏/);
  assert.match(bundle.systemPrompt, /AI500 v3 多原型软分层/);
  assert.match(bundle.systemPrompt, /贴墙空间硬护栏/);
  assert.match(bundle.systemPrompt, /观察笔记价位直连触发/);
  assert.match(bundle.systemPrompt, /精选准入硬护栏/);
  assert.match(bundle.systemPrompt, /常规 2 仓/);
  assert.match(bundle.systemPrompt, /3\.0R–4\.5R/);
  assert.match(bundle.systemPrompt, /硬上限 ≤ 4\.5%/);
  assert.match(bundle.systemPrompt, /全面禁止挂被动 `limit` 限价单新开仓/);
  assert.match(bundle.systemPrompt, /按 100% 单笔风险预算一次打齐/);
  assert.match(bundle.systemPrompt, /强平距 ≥ 2\.5×SL/);
  assert.match(bundle.systemPrompt, /LIMIT reduceOnly/);
  assert.match(bundle.systemPrompt, /市价滑点漂移门禁/);
  assert.match(bundle.systemPrompt, /同方向相关性总风险上限/);
  assert.match(bundle.systemPrompt, /≥3\.5×ATR/);
  assert.match(bundle.systemPrompt, /model_decision/);

  // Volatile prompt 进取档使用 9.0% 同向相关性上限且不再附加稳健档的关联半风险标签（ETH 空单风险 = 7 * 0.072 = 0.504U → 1.07%）
  assert.match(bundle.volatilePrompt, /同向相关性风险占用：多头 0\.00%\/9\.0% · 空头 1\.07%\/9\.0%\(含主流\)/);

  // 标的档案移除旧观察档干扰标签，保留急拉过伸警示；小资金 (<$300) 与 RiskEngine 同口径展示真实 exchangeMin ($5) 与档位杠杆上限 (15x)
  assert.doesNotMatch(bundle.volatilePrompt, /\[观察档<75:/);
  assert.match(bundle.volatilePrompt, /\[急拉过伸 3\.6×ATR: 高位连续透支或插针风险，待15m缩量止跌或二次放量确认\]/);
  assert.match(bundle.volatilePrompt, /合约约束\(最小额 \$5\.00, 最大杠杆 15x\)/);

  // 稳健档应展示 5.0% 同向相关性上限与「含主流·新同向山寨半风险」
  const conservativeBundle = buildManagedPrompts({
    traderName: '稳健档',
    cycleNumber: 396,
    now: new Date('2026-11-29T00:00:00Z'),
    config: unboundedAiManagedConfig('conservative'),
    account: { equity: 500, availableBalance: 450, unrealizedPnl: 0, marginUsed: 50, positionCount: 1 },
    positions: [{ position: ethShort, snapshot: makeSnapshot('ETHUSDT', 1646.5), holdingMinutes: 45 }],
    pendingEntries: [],
    dossiers: [watchOverextendedDossier],
    radarLeaderboard: [watchOverextendedDossier.radar],
    btcBenchmarkLine: 'BTCUSDT 59200',
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
  });
  assert.match(conservativeBundle.volatilePrompt, /同向相关性风险占用：多头 0\.00%\/5\.0% · 空头 0\.10%\/5\.0%\(含主流·新同向山寨半风险\)/);
  assert.match(conservativeBundle.volatilePrompt, /合约约束\(最小额 \$12\.00, 最大杠杆 5x\)/);
});

test('★ Stage 2 软分层多原型准入 + wallBlocked 空间硬拦截 + noteTriggeredSymbols 放行 + Switch D 不可绕过', () => {
  const engine = new RiskEngine();
  const radarBySymbol = new Map([
    ['SOLUSDT', { score: 84, tier: 'strong' as const, archetype: 'ignition' as const, archetypeScore: 86, headroomToWallAtr: 0.4, wallBlocked: true, qualified: false }],
    ['NEARUSDT', { score: 70, tier: 'watch' as const, archetype: 'pullback' as const, archetypeScore: 81, headroomToWallAtr: 2.4, wallBlocked: false, qualified: true }],
    ['SSVUSDT', { score: 66, tier: 'watch' as const, archetype: 'none' as const, archetypeScore: 0, headroomToWallAtr: 2.1, wallBlocked: false, qualified: false }],
    ['ZECUSDT', { score: 58, tier: 'skip' as const, archetype: 'none' as const, archetypeScore: 0, headroomToWallAtr: 2.5, wallBlocked: false, qualified: false }],
    ['BTCUSDT', { score: 71, tier: 'watch' as const }], // 旧夹具形态：无 qualified / wallBlocked
  ]);

  // 1) wallBlocked === true 即使 84 分 strong 且命中笔记触发，仍必须被空间硬护栏拦截
  const wallBlockedVerdict = engine.review(
    [
      makeDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 147,
        takeProfit: 160,
      }),
    ],
    makeBaseEnv({
      managedGuard: {
        radarBySymbol,
        strongThreshold: 75,
        noteTriggeredSymbols: new Set(['SOLUSDT']),
      },
    }),
  );
  assert.equal(wallBlockedVerdict.approved.length, 0, 'wallBlocked 贴墙标的必须硬拦截');
  assert.match(wallBlockedVerdict.rejected[0]?.reason ?? '', /顺向贴墙无空间/);

  // 2) 四原型达标 qualified === true（70 分 watch 档趋势回踩）在默认 block 模式下应顺利放行
  const qualifiedPullback = engine.review(
    [
      makeDecision({
        symbol: 'NEARUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 2.9784,
        takeProfit: 2.75,
      }),
    ],
    makeBaseEnv({
      managedGuard: { radarBySymbol, strongThreshold: 75 },
    }),
  );
  assert.equal(
    qualifiedPullback.approved.length,
    1,
    `qualified 原型达标应放行：${qualifiedPullback.rejected[0]?.reason ?? ''}`,
  );

  // 3) 笔记触发标的：仅 score >= strongThreshold(75) 允许直连豁免，低分观察档（SSV 66 分）与僵尸盘（ZEC 58 分）一律拦截
  const noteWeakBlocked = engine.review(
    [
      makeDecision({
        symbol: 'SSVUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 8,
        positionSizeUsd: 80,
        stopLoss: 2.744,
        takeProfit: 2.95,
      }),
    ],
    makeBaseEnv({
      managedGuard: {
        radarBySymbol,
        strongThreshold: 75,
        noteTriggeredSymbols: new Set(['SSVUSDT', 'ZECUSDT']),
      },
    }),
  );
  assert.equal(noteWeakBlocked.approved.length, 0, '观察笔记不得再豁免 score=66 (<75) 弱币直通市价');

  const radarStrongNote = new Map<string, NonNullable<Parameters<RiskEngine['review']>[1]['managedGuard']>['radarBySymbol'] extends ReadonlyMap<string, infer V> ? V : never>(radarBySymbol);
  radarStrongNote.set('SSVUSDT', {
    score: 76,
    tier: 'strong',
    bias: 'long',
    archetype: 'compression',
    archetypeScore: 78,
    headroomToWallAtr: 2.1,
    wallBlocked: false,
    qualified: false,
  });
  const noteStrongAllowed = engine.review(
    [
      makeDecision({
        symbol: 'SSVUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 8,
        positionSizeUsd: 80,
        stopLoss: 2.744,
        takeProfit: 2.95,
      }),
    ],
    makeBaseEnv({
      managedGuard: {
        radarBySymbol: radarStrongNote,
        strongThreshold: 75,
        noteTriggeredSymbols: new Set(['SSVUSDT']),
      },
    }),
  );
  assert.equal(
    noteStrongAllowed.approved.length,
    1,
    `笔记触发且同向 score>=75 应解锁 compression 放行：${noteStrongAllowed.rejected[0]?.reason ?? ''}`,
  );

  const noteZombieBlocked = engine.review(
    [
      makeDecision({
        symbol: 'ZECUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 8,
        positionSizeUsd: 80,
        stopLoss: 700,
        takeProfit: 750,
      }),
    ],
    makeBaseEnv({
      managedGuard: {
        radarBySymbol,
        strongThreshold: 75,
        noteTriggeredSymbols: new Set(['SSVUSDT', 'ZECUSDT']),
      },
    }),
  );
  assert.equal(noteZombieBlocked.approved.length, 0, '笔记触发但 score<65 偏弱/僵尸盘仍须拦截');

  // 4) 普通未达标 watch 夹具（无 qualified、无笔记触发）仍维持原有拦截行为（向后兼容）
  const plainWatchBlocked = engine.review(
    [
      makeDecision({
        symbol: 'BTCUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 15,
        positionSizeUsd: 150,
        stopLoss: 59590,
        takeProfit: 57500,
      }),
    ],
    makeBaseEnv({
      managedGuard: { radarBySymbol, strongThreshold: 75 },
    }),
  );
  assert.equal(plainWatchBlocked.approved.length, 0, '普通未达标 watch(<75) 仍应默认硬拦截');

  // 5) 开关 D 硬底线绝不可被 qualified 或笔记触发绕过（空头趋势严禁逆势开多）
  const counterMacroBlocked = engine.review(
    [
      makeDecision({
        symbol: 'NEARUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 2.86,
        takeProfit: 3.1,
      }),
    ],
    makeBaseEnv({
      managedGuard: {
        radarBySymbol,
        strongThreshold: 75,
        noteTriggeredSymbols: new Set(['NEARUSDT']),
        macroTrendDirection: 'down',
        macroRegimeLabel: 'BTC 4h 空头趋势',
        blockCounterMacroRegime: true,
      },
    }),
  );
  assert.equal(counterMacroBlocked.approved.length, 0, '开关 D 逆势硬护栏不可被原型/笔记触发绕过');
  assert.match(counterMacroBlocked.rejected[0]?.reason ?? '', /BTC 4h 宏观 Regime 逆势拦截/);

  // 6) 方向一致性校验：雷达 bias='short' 的 qualified=true 不得豁免反向 open_long，但放行同向 open_short
  const directionalRadar = new Map([
    [
      'NEARUSDT',
      {
        score: 70,
        tier: 'watch' as const,
        bias: 'short' as const,
        archetype: 'pullback' as const,
        archetypeScore: 81,
        headroomToWallAtr: 2.4,
        wallBlocked: false,
        qualified: true,
      },
    ],
    [
      'SSVUSDT',
      {
        score: 70,
        tier: 'watch' as const,
        bias: 'long' as const,
        archetype: 'compression' as const,
        archetypeScore: 84,
        headroomToWallAtr: 2.5,
        wallBlocked: false,
        qualified: true, // 防御性校验：即使上游误传 compression+qualified=true，风控也绝不放行
      },
    ],
  ]);

  const oppositeBiasRejected = engine.review(
    [
      makeDecision({
        symbol: 'NEARUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 2.86,
        takeProfit: 3.1,
      }),
    ],
    makeBaseEnv({
      managedGuard: { radarBySymbol: directionalRadar, strongThreshold: 75 },
    }),
  );
  assert.equal(oppositeBiasRejected.approved.length, 0, '模型下单方向与雷达 bias 相反时绝不能借反向 qualified 豁免');
  assert.match(oppositeBiasRejected.rejected[0]?.reason ?? '', /不能借反向 qualified 豁免准入/);

  const alignedBiasApproved = engine.review(
    [
      makeDecision({
        symbol: 'NEARUSDT',
        action: 'open_short',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 2.9784,
        takeProfit: 2.75,
      }),
    ],
    makeBaseEnv({
      managedGuard: { radarBySymbol: directionalRadar, strongThreshold: 75 },
    }),
  );
  assert.equal(
    alignedBiasApproved.approved.length,
    1,
    `同向 qualified 应正常放行：${alignedBiasApproved.rejected[0]?.reason ?? ''}`,
  );

  // 7) 防御性校验：compression 原型即便 qualified=true 也不得豁免低分观察档拦截
  const compressionBlocked = engine.review(
    [
      makeDecision({
        symbol: 'SSVUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 8,
        positionSizeUsd: 80,
        stopLoss: 2.744,
        takeProfit: 2.95,
      }),
    ],
    makeBaseEnv({
      managedGuard: { radarBySymbol: directionalRadar, strongThreshold: 75 },
    }),
  );
  assert.equal(compressionBlocked.approved.length, 0, 'compression 观察原型绝不得借 qualified 豁免');
  assert.match(compressionBlocked.rejected[0]?.reason ?? '', /波动压缩蓄势预警拦截.*波动压缩/);
});

test('★ 防逆向选择硬护栏：ignition/squeeze 动量原型禁挂被动回踩限价单，放行 market、笔记触发限价与 pullback 近价限价', () => {
  const engine = new RiskEngine();
  const radarBySymbol = new Map([
    [
      'SOLUSDT',
      {
        score: 82,
        tier: 'strong' as const,
        bias: 'long' as const,
        archetype: 'ignition' as const,
        archetypeScore: 84,
        headroomToWallAtr: 2.8,
        wallBlocked: false,
        qualified: true,
      },
    ],
    [
      'NEARUSDT',
      {
        score: 76,
        tier: 'strong' as const,
        bias: 'short' as const,
        archetype: 'squeeze' as const,
        archetypeScore: 80,
        headroomToWallAtr: 2.2,
        wallBlocked: false,
        qualified: true,
      },
    ],
    [
      'SSVUSDT',
      {
        score: 72,
        tier: 'watch' as const,
        bias: 'long' as const,
        archetype: 'pullback' as const,
        archetypeScore: 79,
        headroomToWallAtr: 2.5,
        wallBlocked: false,
        qualified: true,
      },
    ],
  ]);

  // 1) 止血 A 默认模式：智能托管 2.0 全面禁止被动 LIMIT 接刀（ignition / squeeze / pullback / noteTriggered 均硬拦截）
  const defaultBlocked = engine.review(
    [
      makeDecision({
        symbol: 'SSVUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 2.78,
        leverage: 8,
        positionSizeUsd: 80,
        stopLoss: 2.72,
        takeProfit: 2.98,
      }),
    ],
    makeBaseEnv({ managedGuard: { radarBySymbol, strongThreshold: 75 } }),
  );
  assert.equal(defaultBlocked.approved.length, 0, '止血 A 默认 ai_managed 2.0 必须全面拦截被动限价单');
  assert.match(defaultBlocked.rejected[0]?.reason ?? '', /智能托管 2\.0 禁限价接刀/);

  // 显式 allowPassiveLimitEntry=true 兼容分支：仍严守 ignition/squeeze 禁被动限价，放行 pullback 与笔记触发近价限价
  const ignitionPassive = engine.review(
    [
      makeDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 149.1,
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 146.5,
        takeProfit: 160,
      }),
    ],
    makeBaseEnv({ managedGuard: { radarBySymbol, strongThreshold: 75, allowPassiveLimitEntry: true } }),
  );
  assert.equal(ignitionPassive.approved.length, 0, 'ignition 动量信号被动回踩限价必须被拦截');
  assert.match(ignitionPassive.rejected[0]?.reason ?? '', /动量原型禁被动限价拦截.*早期起爆\(ignition\)/);

  // 2) squeeze 空单挂被动反抽限价（2.94 > 2.92，仅 +0.68%）→ 硬拦截
  const squeezePassive = engine.review(
    [
      makeDecision({
        symbol: 'NEARUSDT',
        action: 'open_short',
        entryType: 'limit',
        limitPrice: 2.94,
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 2.995,
        takeProfit: 2.75,
      }),
    ],
    makeBaseEnv({ managedGuard: { radarBySymbol, strongThreshold: 75, allowPassiveLimitEntry: true } }),
  );
  assert.equal(squeezePassive.approved.length, 0, 'squeeze 挤压回收信号被动回踩限价必须被拦截');
  assert.match(squeezePassive.rejected[0]?.reason ?? '', /动量原型禁被动限价拦截.*挤压回收\(squeeze\)/);

  // 3) ignition 直接 market 切入 → 正常放行
  const ignitionMarket = engine.review(
    [
      makeDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'market',
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 147,
        takeProfit: 160,
      }),
    ],
    makeBaseEnv({ managedGuard: { radarBySymbol, strongThreshold: 75 } }),
  );
  assert.equal(
    ignitionMarket.approved.length,
    1,
    `ignition 市价切入必须放行：${ignitionMarket.rejected[0]?.reason ?? ''}`,
  );

  // 4) 兼容模式下 ignition 命中观察笔记价位直连触发（noteTriggeredSymbols）挂近价限价 → 放行
  const ignitionNoteLimit = engine.review(
    [
      makeDecision({
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 149.1,
        leverage: 10,
        positionSizeUsd: 100,
        stopLoss: 146.5,
        takeProfit: 160,
      }),
    ],
    makeBaseEnv({
      managedGuard: {
        radarBySymbol,
        strongThreshold: 75,
        noteTriggeredSymbols: new Set(['SOLUSDT']),
        allowPassiveLimitEntry: true,
      },
    }),
  );
  assert.equal(
    ignitionNoteLimit.approved.length,
    1,
    `兼容模式下笔记价位触达后的近价限价应放行：${ignitionNoteLimit.rejected[0]?.reason ?? ''}`,
  );

  // 5) 兼容模式下 pullback 趋势缩量回踩挂近价被动限价（2.78 vs 2.80 = -0.71%）→ 正常放行
  const pullbackPassive = engine.review(
    [
      makeDecision({
        symbol: 'SSVUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 2.78,
        leverage: 8,
        positionSizeUsd: 80,
        stopLoss: 2.72,
        takeProfit: 2.98,
      }),
    ],
    makeBaseEnv({ managedGuard: { radarBySymbol, strongThreshold: 75, allowPassiveLimitEntry: true } }),
  );
  assert.equal(
    pullbackPassive.approved.length,
    1,
    `兼容模式下 pullback 原型近价限价应正常放行：${pullbackPassive.rejected[0]?.reason ?? ''}`,
  );

  // 6) Prompt 同步对齐：系统规则含反逆向选择纪律，且 ignition 标的档案展示动量切入提醒
  const base = Date.UTC(2026, 11, 1, 0, 0, 0);
  const k15: Kline[] = Array.from({ length: 40 }, (_, i) => ({
    openTime: base + i * 15 * 60_000,
    closeTime: base + (i + 1) * 15 * 60_000 - 1,
    open: 148 + i * 0.05,
    high: 148.4 + i * 0.05,
    low: 147.8 + i * 0.05,
    close: 148.2 + i * 0.05,
    volume: 100_000,
    quoteVolume: 15_000_000,
    trades: 200,
    takerBuyBase: 60_000,
    takerBuyQuote: 9_000_000,
  }));
  const baseRadar = scoreAi500Symbol({
    symbol: 'SOLUSDT',
    price: 150,
    quoteVolume24h: 800_000_000,
    changePercent24h: 5.5,
    fundingRate: 0.0001,
    klines15m: k15,
    klines4h: k15,
    openInterestUsd: 300_000_000,
    oiChange1hPct: 2.5,
    oiChange4hPct: 4.5,
  });
  const ignitionDossier: ManagedSymbolDossier = {
    symbol: 'SOLUSDT',
    isHeld: false,
    radar: {
      ...baseRadar,
      score: 82,
      tier: 'strong',
      archetype: 'ignition',
      archetypeScore: 84,
      wallBlocked: false,
      qualified: true,
    },
    volumeProfile: computeVolumeProfile(k15, 150),
    delta: computeRadarDelta(null, {
      symbol: 'SOLUSDT',
      timestampMs: base,
      score: 82,
      bias: 'long',
      price: 150,
      openInterestUsd: 300_000_000,
      takerBuyRatio1h: 0.6,
      pocOffsetPct: 0,
    }),
    klines: { '4h': k15.slice(-15), '15m': k15.slice(-15), '1m': k15.slice(-15) },
    minNotionalUsd: 5,
    maxLeverage: 15,
  };
  const promptBundle = buildManagedPrompts({
    traderName: '印钞机',
    cycleNumber: 710,
    now: new Date('2026-12-01T16:00:00Z'),
    config: unboundedAiManagedConfig('aggressive'),
    account: { equity: 50, availableBalance: 50, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [ignitionDossier],
    radarLeaderboard: [ignitionDossier.radar],
    btcBenchmarkLine: 'BTCUSDT 95000',
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
  });
  assert.match(promptBundle.systemPrompt, /全面禁被动 `LIMIT` 接飞刀/);
  assert.match(promptBundle.systemPrompt, /全面禁止挂被动 `limit` 限价单新开仓/);
  assert.match(
    promptBundle.volatilePrompt,
    /\[动量切入: 禁挂被动回踩限价，确认直接 market 或 wait 记观察笔记\]/,
  );
});

test('★★★ 2026-12-03 回归：进入 >=2.5R 机械宽追踪区后，禁止 adjust_protection 收紧止损到宽追踪地板以内（仍允许仅拓展 TP）', () => {
  const engine = new RiskEngine();
  const snapshots = new Map<string, MarketSnapshot>([['STRKUSDT', makeSnapshot('STRKUSDT', 0.0257)]]);
  const positions = new Map<string, PositionView>([
    [
      'STRKUSDT',
      {
        id: 1,
        traderId: 21,
        symbol: 'STRKUSDT',
        side: 'short',
        quantity: 1113.8,
        entryPrice: 0.02704,
        markPrice: 0.0257,
        leverage: 10,
        liquidationPrice: null,
        unrealizedPnl: 1.49,
        unrealizedPnlPercent: 49.5,
        peakPnlPercent: 49.5,
        marginUsed: 2.86,
        notional: 28.62,
        stopLoss: 0.026586,
        takeProfit: 0.0256,
        openedAt: '2026-12-02T05:25:18.228Z',
        openReasoning: 'test',
      },
    ],
  ]);

  const wideTrailEnv = makeBaseEnv({
    snapshots,
    positions,
    managedGuard: {
      radarBySymbol: new Map([
        [
          'STRKUSDT',
          {
            score: 70,
            tier: 'watch',
            bias: 'short',
            archetype: 'pullback',
            atr15mPct: 1.06,
          },
        ],
      ]),
      strongThreshold: 75,
      wideTrailFloorBySymbol: new Map([
        [
          'STRKUSDT',
          {
            peakR: 2.65,
            trailTriggerR: 2.5,
            minTrailDistPct: 3.5,
            trailAtrMultiplier: 2.5,
            trailFloorPct: 3.5,
          },
        ],
      ]),
    },
  });

  // 1) 复现 STRKUSDT #863 场景：现价 0.0257 试图将 SL 缩紧到 0.0262（仅 1.95% < 3.5% 宽追踪地板）→ 必须硬拦截
  const tightenDenied = engine.review(
    [
      makeDecision({
        symbol: 'STRKUSDT',
        action: 'adjust_protection',
        stopLoss: 0.0262,
        takeProfit: 0.0248,
        reasoning: 'tighten stop after short-term indicator fade',
      }),
    ],
    wideTrailEnv,
  );
  assert.equal(tightenDenied.approved.length, 0, '进入 >=2.5R 宽追踪区后禁止手动收紧覆盖宽追踪地板');
  assert.match(tightenDenied.rejected[0]?.reason ?? '', /宽幅追踪保护拦截/);

  // 2) 仅拓展止盈（SL 维持原 0.026586 距离 3.45% 不动、仅将 TP 从 0.0256 延展至 0.0248）→ 必须放行
  const tpOnlyAllowed = engine.review(
    [
      makeDecision({
        symbol: 'STRKUSDT',
        action: 'adjust_protection',
        stopLoss: null,
        takeProfit: 0.0248,
        reasoning: 'extend right-tail TP while letting mechanical wide trail manage SL',
      }),
    ],
    wideTrailEnv,
  );
  assert.equal(
    tpOnlyAllowed.approved.length,
    1,
    `仅拓展 take_profit 应正常放行：${tpOnlyAllowed.rejected[0]?.reason ?? ''}`,
  );

  // 3) 若新止损仍保留 >= 3.5%（且 >= 1.2×ATR）距离（如现价更低至 0.0248，拟收紧到 0.02575 距现价 3.83%）→ 允许棘轮收紧
  const lowerSnapshots = new Map<string, MarketSnapshot>([
    ['STRKUSDT', makeSnapshot('STRKUSDT', 0.0248)],
  ]);
  const lowerPositions = new Map<string, PositionView>([
    [
      'STRKUSDT',
      {
        ...positions.get('STRKUSDT')!,
        markPrice: 0.0248,
      },
    ],
  ]);
  const wideEnoughAllowed = engine.review(
    [
      makeDecision({
        symbol: 'STRKUSDT',
        action: 'adjust_protection',
        stopLoss: 0.02575,
        takeProfit: 0.0235,
        reasoning: 'ratchet SL while preserving >=3.5% wide trail buffer',
      }),
    ],
    makeBaseEnv({
      snapshots: lowerSnapshots,
      positions: lowerPositions,
      managedGuard: wideTrailEnv.managedGuard,
    }),
  );
  assert.equal(
    wideEnoughAllowed.approved.length,
    1,
    `满足 >= minTrailDistPct 宽追踪地板时应允许收紧：${wideEnoughAllowed.rejected[0]?.reason ?? ''}`,
  );
});

test('极端逆向资金费硬护栏：拦截 -0.35%/-0.21% 开空与 +0.30% 开多，放行温和费率/顺费率方向与 strategy 模式', () => {
  const engine = new RiskEngine();
  const makeEnvWithFunding = (sym: string, price: number, fundingRate: number, managed: boolean): RiskEnvironment => {
    const snap = makeSnapshot(sym, price);
    snap.derivatives.fundingRate = fundingRate;
    const snapshots = new Map<string, MarketSnapshot>([[sym, snap]]);
    return makeBaseEnv({
      snapshots,
      managedGuard: managed
        ? {
            radarBySymbol: new Map([
              [sym, { score: 85, tier: 'strong', bias: 'neutral', qualified: true, atr15mPct: 1.0, fundingRate }],
            ]),
            strongThreshold: 75,
          }
        : undefined,
    });
  };

  // OUSDT -0.35% 极端负费率：禁开空
  const shortBlockedO = engine.review(
    [makeDecision({ symbol: 'OUSDT', action: 'open_short', leverage: 5, positionSizeUsd: 40, stopLoss: 0.58, takeProfit: 0.5 })],
    makeEnvWithFunding('OUSDT', 0.563, -0.0035, true),
  );
  assert.equal(shortBlockedO.approved.length, 0);
  assert.match(shortBlockedO.rejected[0]?.reason ?? '', /极端负资金费硬拦截/);

  // -0.21% 越过 -0.20% 门槛：禁开空
  const shortBlockedEdge = engine.review(
    [makeDecision({ symbol: 'OUSDT', action: 'open_short', leverage: 5, positionSizeUsd: 40, stopLoss: 0.58, takeProfit: 0.5 })],
    makeEnvWithFunding('OUSDT', 0.563, -0.0021, true),
  );
  assert.equal(shortBlockedEdge.approved.length, 0);

  // -0.15% 温和负费率：允许开空
  const shortAllowed = engine.review(
    [makeDecision({ symbol: 'OUSDT', action: 'open_short', leverage: 5, positionSizeUsd: 40, stopLoss: 0.58, takeProfit: 0.5 })],
    makeEnvWithFunding('OUSDT', 0.563, -0.0015, true),
  );
  assert.equal(shortAllowed.approved.length, 1, shortAllowed.rejected[0]?.reason ?? '');

  // -0.35% 极端负费率：允许开多（收资金费）
  const longAllowedNeg = engine.review(
    [makeDecision({ symbol: 'OUSDT', action: 'open_long', leverage: 5, positionSizeUsd: 40, stopLoss: 0.545, takeProfit: 0.62 })],
    makeEnvWithFunding('OUSDT', 0.563, -0.0035, true),
  );
  assert.equal(longAllowedNeg.approved.length, 1, longAllowedNeg.rejected[0]?.reason ?? '');

  // +0.30% 极端正费率：禁开多、允许开空
  const longBlockedPos = engine.review(
    [makeDecision({ symbol: 'OUSDT', action: 'open_long', leverage: 5, positionSizeUsd: 40, stopLoss: 0.545, takeProfit: 0.62 })],
    makeEnvWithFunding('OUSDT', 0.563, 0.003, true),
  );
  assert.equal(longBlockedPos.approved.length, 0);
  assert.match(longBlockedPos.rejected[0]?.reason ?? '', /极端正资金费硬拦截/);

  const shortAllowedPos = engine.review(
    [makeDecision({ symbol: 'OUSDT', action: 'open_short', leverage: 5, positionSizeUsd: 40, stopLoss: 0.58, takeProfit: 0.5 })],
    makeEnvWithFunding('OUSDT', 0.563, 0.003, true),
  );
  assert.equal(shortAllowedPos.approved.length, 1, shortAllowedPos.rejected[0]?.reason ?? '');

  // strategy 模式（managedGuard === undefined）：不受该护栏影响
  const strategyUnblocked = engine.review(
    [makeDecision({ symbol: 'OUSDT', action: 'open_short', leverage: 5, positionSizeUsd: 40, stopLoss: 0.58, takeProfit: 0.5 })],
    makeEnvWithFunding('OUSDT', 0.563, -0.0035, false),
  );
  assert.equal(strategyUnblocked.approved.length, 1, strategyUnblocked.rejected[0]?.reason ?? '');
});

test('全市场格局 V2 活跃门控：dead_chop 硬拦新开仓不拦平仓/调保护，0.75 缩放单笔与同向风险上限', () => {
  const engine = new RiskEngine();
  const balCfg = unboundedAiManagedConfig('balanced');
  const heldPos: PositionView = {
    id: 9,
    traderId: 1,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 1,
    entryPrice: 148,
    markPrice: 150,
    leverage: 5,
    liquidationPrice: null,
    unrealizedPnl: 2,
    unrealizedPnlPercent: 6.76,
    peakPnlPercent: 6.76,
    marginUsed: 30,
    notional: 150,
    stopLoss: 142,
    takeProfit: 165,
    openedAt: '2026-12-20T00:00:00.000Z',
    openReasoning: 'existing long',
  };
  const deadChopEnv = makeBaseEnv({
    config: balCfg,
    account: { equity: 1000, availableBalance: 970, marginUsed: 30, positionCount: 1 },
    positions: new Map([['SOLUSDT', heldPos]]),
    managedGuard: {
      radarBySymbol: new Map([
        ['NEARUSDT', { score: 88, tier: 'strong', bias: 'long', qualified: true, atr15mPct: 1.0 }],
      ]),
      strongThreshold: 75,
      marketRegimeV2: 'dead_chop',
      marketRegimeV2RiskScale: 0.5,
      marketRegimeV2Label: '死水横盘(ATR中位=0.32%)',
    },
  });

  // 1) dead_chop 硬拦截新开多/空
  const blockedOpen = engine.review(
    [makeDecision({ symbol: 'NEARUSDT', action: 'open_long', leverage: 5, positionSizeUsd: 100, stopLoss: 2.82, takeProfit: 3.3 })],
    deadChopEnv,
  );
  assert.equal(blockedOpen.approved.length, 0);
  assert.match(blockedOpen.rejected[0]?.reason ?? '', /死水横盘拦截/);

  // 2) dead_chop 绝不拦截已有持仓的平仓与调整保护单
  const closeAllowed = engine.review(
    [makeDecision({ symbol: 'SOLUSDT', action: 'close_long', positionSizeUsd: 0, stopLoss: null, takeProfit: null, reasoning: 'take profit close' })],
    deadChopEnv,
  );
  assert.equal(closeAllowed.approved.length, 1, closeAllowed.rejected[0]?.reason ?? '');
  const adjustAllowed = engine.review(
    [makeDecision({ symbol: 'SOLUSDT', action: 'adjust_protection', positionSizeUsd: 0, stopLoss: 143, takeProfit: 168, reasoning: 'widen TP' })],
    deadChopEnv,
  );
  assert.equal(adjustAllowed.approved.length, 1, adjustAllowed.rejected[0]?.reason ?? '');

  // 3) range_active (riskScale = 0.75) 同步缩放同向风险上限与单笔风险预算
  const spec = resolveManagedStyleGuardSpec(balCfg, {
    radarBySymbol: new Map(),
    strongThreshold: 75,
    marketRegimeV2: 'range_active',
    marketRegimeV2RiskScale: 0.75,
  });
  assert.equal(spec.regimeV2RiskScale, 0.75);
  assert.ok(Math.abs(spec.maxDirectionalRiskPercent - 4.125) < 1e-9, `balanced 5.5% × 0.75 应为 4.125%，实际=${spec.maxDirectionalRiskPercent}`);

  const scaledEnv = makeBaseEnv({
    config: balCfg,
    account: { equity: 1000, availableBalance: 1000, marginUsed: 0, positionCount: 0 },
    managedGuard: {
      radarBySymbol: new Map([
        ['SOLUSDT', { score: 88, tier: 'strong', bias: 'long', qualified: true, atr15mPct: 1.0 }],
      ]),
      strongThreshold: 75,
      marketRegimeV2: 'range_active',
      marketRegimeV2RiskScale: 0.75,
      marketRegimeV2Label: '高活性震荡(range_active)',
    },
  });
  // SL 145 / 现价 150 → 止损距 3.333%；拟开 $600（风险 $20 = 2.0%）应被 ×0.75 压缩至 ≤ $15（1.50%，名义 ≤ ~$450）
  const scaledRes = engine.review(
    [makeDecision({ symbol: 'SOLUSDT', action: 'open_long', leverage: 5, positionSizeUsd: 600, stopLoss: 145, takeProfit: 175 })],
    scaledEnv,
  );
  assert.equal(scaledRes.approved.length, 1, scaledRes.rejected[0]?.reason ?? '');
  const approvedUsd = scaledRes.approved[0]!.positionSizeUsd;
  assert.ok(approvedUsd <= 451, `×0.75 缩仓后名义应 ≤ 450U，实际=${approvedUsd}`);
  assert.ok(
    scaledRes.approved[0]!.adjustments.some((a) => /全市场格局V2.*×0\.75.*1\.50%/.test(a)),
    `应记录格局V2缩放说明，实际=${scaledRes.approved[0]!.adjustments.join(' | ')}`,
  );
});
