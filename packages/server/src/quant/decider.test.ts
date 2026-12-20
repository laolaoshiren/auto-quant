import assert from 'node:assert/strict';
import test from 'node:test';
import { applyManagedRiskProfile, unboundedAiManagedConfig } from '@aq/shared';

import {
  computeQuantSafeLeverage,
  deriveQuantStructuralLevels,
  runQuantDecisionCycle,
} from './decider.js';
import type { ManagedSymbolDossier } from '../managed/prompt.js';
import type { Ai500Candidate } from '../radar/ai500.js';
import type { BtcMacroRegimeResult } from '../managed/eventGate.js';

function makeCandidate(overrides: Partial<Ai500Candidate> = {}): Ai500Candidate {
  return {
    symbol: 'SOLUSDT',
    score: 82,
    tier: 'strong',
    bias: 'long',
    archetype: 'ignition',
    archetypeScore: 84,
    qualified: true,
    wallBlocked: false,
    dimensions: {
      trend: 15,
      breakout: 16,
      oiFlow: 15,
      takerFlow: 13,
      funding: 10,
      alphaPosition: 13,
    },
    metrics: {
      price: 100,
      quoteVolume24h: 120_000_000,
      change1hPct: 1.8,
      change4hPct: 3.2,
      change24hPct: 5.5,
      rsAlpha4hPct: 2.6,
      volRatio15m: 2.1,
      bodyRatio15m: 0.72,
      atr15mPct: 1.0,
      distEma20Atr: 0.6,
      takerBuyRatio1h: 0.58,
      takerBuyRatio4h: 0.56,
      cvdTrend: 'rising',
      openInterestUsd: 50_000_000,
      oiChange1hPct: 3.5,
      oiChange4hPct: 8.0,
      fundingRatePct: 0.01,
    },
    tags: ['起爆'],
    ...overrides,
  };
}

function makeDossier(candidate: Ai500Candidate, extra: Partial<ManagedSymbolDossier> = {}): ManagedSymbolDossier {
  return {
    symbol: candidate.symbol,
    isHeld: false,
    radar: candidate,
    volumeProfile: null,
    delta: {
      symbol: candidate.symbol,
      elapsedMinutes: null,
      scoreDelta: null,
      priceDeltaPct: null,
      oiDeltaPct: null,
      takerBuyDeltaPp: null,
      pocOffsetDeltaPp: null,
      biasChanged: false,
      state: 'initial',
    },
    klines: { '4h': [], '15m': [], '1m': [] },
    minNotionalUsd: 5,
    maxLeverage: 20,
    ...extra,
  };
}

test('deriveQuantStructuralLevels 严格保证止损 ≥ max(1.5%, 2.45×ATR15m)、避开近端 POC 内侧与 4.5R Maker 止盈，并支持筹码墙与清算磁吸对齐', () => {
  const longLevels = deriveQuantStructuralLevels({
    side: 'long',
    entryPrice: 100,
    atr15m: 1.0,
    volumeProfile: null,
    roundTripFeeRate: 0.001,
  });
  assert.equal(longLevels.stopDistancePct, 2.8);
  assert.ok(Math.abs(longLevels.stopLoss - 97.2) < 1e-6);
  assert.ok(Math.abs(longLevels.takeProfit - 112.6) < 1e-6);
  assert.equal(longLevels.rrRatio, 4.5);

  // 低波主流币（ATR15m=0.4%，2.8×ATR=1.12% < 1.5% 地板）：必须抬高至 1.5% 硬地板防手续费/影线磨损
  const calmMajor = deriveQuantStructuralLevels({
    side: 'long',
    entryPrice: 100,
    atr15m: 0.4,
    volumeProfile: null,
    roundTripFeeRate: 0.001,
  });
  assert.equal(calmMajor.stopDistancePct, 1.5);

  const shortLevels = deriveQuantStructuralLevels({
    side: 'short',
    entryPrice: 100,
    atr15m: 1.0,
    volumeProfile: {
      price: 100,
      poc: 100.5,
      pocOffsetPct: 0.5,
      vah: 102,
      val: 98,
      vahOffsetPct: 2,
      valOffsetPct: -2,
      pricePosition: 'inside_va',
      upperWall: { price: 102.5, volumeShare: 0.12, offsetPct: 2.5 },
      lowerWall: null,
      nearestShortLiq: null,
      nearestLongLiq: { price: 86.0, kind: 'long_liq', leverageLabel: '10x多@POC', offsetPct: -14.0 },
      liquidationZones: [],
    },
    roundTripFeeRate: 0.001,
  });
  assert.equal(shortLevels.anchoredToWall, true);
  assert.equal(shortLevels.extendedToLiqMagnet, true);
  assert.ok(shortLevels.stopLoss > 100);
  assert.ok(shortLevels.takeProfit <= 86.01);

  // 线上回归（SKYAI #588–#590）：高波山寨 ATR15m=3.42% 时，止损不得被旧 6.0% 上限压到 < 2.4×ATR15m 而连环自撞风控
  const wildAlt = deriveQuantStructuralLevels({
    side: 'short',
    entryPrice: 0.05,
    atr15m: 0.05 * 0.0342, // 3.42% ATR
    volumeProfile: null,
    roundTripFeeRate: 0.001,
  });
  assert.ok(
    wildAlt.stopDistancePct >= 3.42 * 2.45 - 0.02,
    `高波山寨止损须 ≥ 2.45×ATR15m（8.38%），实得 ${wildAlt.stopDistancePct}%`,
  );
  assert.equal(wildAlt.stopCapExceeded, true, 'minSlPct > 6.0% 时必须显式标记 stopCapExceeded=true，不得掩盖越界');

  // 近端 POC 防守墙回归：空单初始 2.8% 止损若落在上方近端 POC 103.2 内侧（差 0.4% ≤ 1.0% 缓冲窗），须自动外推至 POC 外侧
  const pocPushedShort = deriveQuantStructuralLevels({
    side: 'short',
    entryPrice: 100,
    atr15m: 1.0,
    volumeProfile: {
      price: 100,
      poc: 103.2,
      pocOffsetPct: 3.2,
      vah: 104.0,
      val: 98,
      vahOffsetPct: 4.0,
      valOffsetPct: -2,
      pricePosition: 'inside_va',
      upperWall: null,
      lowerWall: null,
      nearestShortLiq: null,
      nearestLongLiq: null,
      liquidationZones: [],
    },
    roundTripFeeRate: 0.001,
  });
  assert.ok(
    pocPushedShort.stopLoss > 103.2,
    `空单止损须自动外推至近端 POC 103.2 之外，实得 ${pocPushedShort.stopLoss}`,
  );
});

test('computeQuantSafeLeverage 叠加档位上限、交易所授信与 Switch A 强平距安全帽', () => {
  const cfg = applyManagedRiskProfile(unboundedAiManagedConfig(), 'aggressive');
  // sl = 4% -> safeLiqCap = floor(100 / (4 * 2.5 + 0.5)) = floor(100 / 10.5) = 9x
  const lev = computeQuantSafeLeverage({
    symbol: 'SOLUSDT',
    stopDistancePct: 4.0,
    config: cfg,
    exchangeMaxLeverage: 50,
  });
  assert.equal(lev, 9);

  // 交易所授信更低时服从交易所授信
  const capped = computeQuantSafeLeverage({
    symbol: 'SOLUSDT',
    stopDistancePct: 2.0,
    config: cfg,
    exchangeMaxLeverage: 5,
  });
  assert.equal(capped, 5);
});

test('runQuantDecisionCycle 遵守 2 仓上限、过滤压缩/贴墙/冷却与逆 BTC 4h 硬拦截并附带 24h 论点', () => {
  const cfg = applyManagedRiskProfile(unboundedAiManagedConfig(), 'aggressive');
  const bearMacro: BtcMacroRegimeResult = {
    regime: 'bear_trend',
    trendDirection: 'down',
    ema20: 90000,
    ema50: 94000,
    close: 89000,
    emaSpreadPct: -4.25,
    efficiencyRatio: 0.65,
    atr4hPct: 1.8,
    summary: 'BTC 4h 熊市单边（禁止逆势做多）',
    riskMultiplierFor: (side) => (side === 'long' ? 0.5 : 1.0),
  };

  const result = runQuantDecisionCycle({
    cycleNumber: 42,
    now: new Date('2026-12-04T04:00:00.000Z'),
    config: cfg,
    accountEquity: 1000,
    availableBalance: 900,
    openPositions: [],
    pendingSymbols: [],
    dossiers: [
      makeDossier(makeCandidate({ symbol: 'COOLUSDT', score: 92, bias: 'short' })),
      makeDossier(makeCandidate({ symbol: 'WALLUSDT', score: 90, bias: 'short', wallBlocked: true })),
      makeDossier(makeCandidate({ symbol: 'COMPUSDT', score: 88, bias: 'short', archetype: 'compression', qualified: false })),
      makeDossier(makeCandidate({ symbol: 'SOLUSDT', score: 86, bias: 'long' })),
      makeDossier(makeCandidate({ symbol: 'XRPUSDT', score: 84, bias: 'short' })),
      makeDossier(makeCandidate({ symbol: 'DOGEUSDT', score: 82, bias: 'short' })),
      makeDossier(makeCandidate({ symbol: 'THIRDUSDT', score: 80, bias: 'short' })),
    ],
    radarLeaderboard: [],
    btcMacroRegime: bearMacro,
    btcBenchmarkLine: 'BTCUSDT 89000 · 4h -2.1%',
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(['COOLUSDT']),
    roundTripFeeRate: 0.001,
  });

  const opens = result.decisions.filter((d) => d.action === 'open_long' || d.action === 'open_short');
  assert.equal(opens.length, 2, '最多同时开满 2 仓');
  assert.deepEqual(
    opens.map((d) => `${d.symbol}:${d.action}`),
    ['XRPUSDT:open_short', 'DOGEUSDT:open_short'],
  );

  // SOLUSDT 逆 BTC 4h 熊市被默认硬拦截，不浪费槽位
  assert.equal(result.decisions.find((d) => d.symbol === 'SOLUSDT')?.action, 'skip');
  const xrp = opens.find((d) => d.symbol === 'XRPUSDT')!;
  assert.equal(xrp.entryType, 'market');
  assert.equal(xrp.riskUsd, 35);

  // 低波动低 ATR 主流币（ATR=0.3%）：进取档 1.0% 止损地板、名义受 3.0× 权益（$3,000）封顶；平衡档受 1.8× 权益（$1,800）封顶
  const lowAtrRes = runQuantDecisionCycle({
    cycleNumber: 43,
    now: new Date('2026-12-04T04:15:00.000Z'),
    config: cfg,
    accountEquity: 1000,
    availableBalance: 900,
    openPositions: [],
    pendingSymbols: [],
    dossiers: [
      makeDossier(
        makeCandidate({
          symbol: 'BTCUSDT',
          score: 88,
          bias: 'short',
          metrics: { ...makeCandidate().metrics, price: 60000, atr15mPct: 0.3 },
        }),
      ),
    ],
    radarLeaderboard: [],
    btcMacroRegime: bearMacro,
    btcBenchmarkLine: 'BTCUSDT 60000 · 4h -2.1%',
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });
  const btcOpen = lowAtrRes.decisions.find((d) => d.symbol === 'BTCUSDT' && d.action === 'open_short')!;
  assert.ok(btcOpen, '进取档低波 BTC 空单应正常产出开仓决策');
  assert.ok(
    (btcOpen.positionSizeUsd ?? 0) <= 3000.01 && (btcOpen.positionSizeUsd ?? 0) > 1800,
    `进取档低波主流单仓名义须受 ≤ 3.0× 权益（$3000）封顶且高于平衡档 1.8×，实得 $${btcOpen.positionSizeUsd}`,
  );
  const balLowAtrRes = runQuantDecisionCycle({
    cycleNumber: 44,
    now: new Date('2026-12-04T04:15:00.000Z'),
    config: applyManagedRiskProfile(unboundedAiManagedConfig(), 'balanced'),
    accountEquity: 1000,
    availableBalance: 900,
    openPositions: [],
    pendingSymbols: [],
    dossiers: [
      makeDossier(
        makeCandidate({
          symbol: 'BTCUSDT',
          score: 88,
          bias: 'short',
          metrics: { ...makeCandidate().metrics, price: 60000, atr15mPct: 0.3 },
        }),
      ),
    ],
    radarLeaderboard: [],
    btcMacroRegime: bearMacro,
    btcBenchmarkLine: 'BTCUSDT 60000 · 4h -2.1%',
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });
  const balBtcOpen = balLowAtrRes.decisions.find((d) => d.symbol === 'BTCUSDT' && d.action === 'open_short')!;
  assert.ok(
    (balBtcOpen?.positionSizeUsd ?? 0) <= 1800.01,
    `平衡档低波主流单仓名义须受 ≤ 1.8× 权益（$1800）封顶，实得 $${balBtcOpen?.positionSizeUsd}`,
  );

  // 附带 24h 时间止损论点
  assert.equal(result.pendingThesisPlans.get('XRPUSDT')?.timeStopHours, 24);
  assert.equal(result.pendingThesisPlans.get('DOGEUSDT')?.timeStopHours, 24);

  // 冷却 / 贴墙 / 压缩 / 满仓第 3 个全部有明确非开仓记录
  assert.equal(result.decisions.find((d) => d.symbol === 'COOLUSDT')?.action, 'skip');
  assert.equal(result.decisions.find((d) => d.symbol === 'WALLUSDT')?.action, 'skip');
  assert.equal(result.decisions.find((d) => d.symbol === 'COMPUSDT')?.action, 'wait');
  assert.equal(result.decisions.find((d) => d.symbol === 'THIRDUSDT')?.action, 'wait');

  // aiLatencyMs 必须 >= 1，避免被 health/pending 误判为未完成占位行
  assert.ok(result.latencyMs >= 1);
});

test('runQuantDecisionCycle 对已有持仓一律输出 HOLD 且永不触发主观提前平仓', () => {
  const cfg = applyManagedRiskProfile(unboundedAiManagedConfig(), 'balanced');
  const result = runQuantDecisionCycle({
    cycleNumber: 7,
    now: new Date(),
    config: cfg,
    accountEquity: 500,
    availableBalance: 400,
    openPositions: [
      {
        id: 1,
        traderId: 10,
        symbol: 'BTCUSDT',
        side: 'long',
        quantity: 0.01,
        entryPrice: 90000,
        markPrice: 89100,
        notional: 891,
        leverage: 10,
        marginType: 'isolated',
        marginUsed: 90,
        unrealizedPnl: -9,
        unrealizedPnlPercent: -10,
        peakPnlPercent: 0,
        realizedPnl: 0,
        stopLoss: 88000,
        takeProfit: 99000,
        liquidationPrice: 82000,
        openedAt: new Date().toISOString(),
        openReasoning: 'quant',
      },
    ],
    pendingSymbols: [],
    dossiers: [],
    radarLeaderboard: [],
    btcMacroRegime: null,
    btcBenchmarkLine: null,
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });

  assert.equal(result.decisions.length, 1);
  assert.equal(result.decisions[0]!.action, 'hold');
  assert.equal(result.decisions[0]!.symbol, 'BTCUSDT');
});

test('★★★ managed/cycle.ts 解除纯量化 6 标的截断并跳过无用 1m K 线拉取（结构守卫）', async () => {
  const { readFileSync } = await import('node:fs');
  const cycleSrc = readFileSync(new URL('../managed/cycle.ts', import.meta.url), 'utf8');
  const autoSrc = readFileSync(new URL('../trader/autoTrader.ts', import.meta.url), 'utf8');

  assert.match(cycleSrc, /if \(input\.expandAllActionableForQuant\)/);
  assert.match(cycleSrc, /input\.skip1mKlines \? Promise\.resolve<Kline\[\]>\(\[\]\)/);
  assert.match(autoSrc, /expandAllActionableForQuant:\s*this\.deps\.trader\.mode === 'quant'/);
  assert.match(autoSrc, /skip1mKlines:\s*this\.deps\.trader\.mode === 'quant'/);
});

test('★★★ P0：runQuantDecisionCycle 与 RiskEngine 对齐 effectiveMin（小账户/marginBasedLimit 豁免），物理不可开标的跳过不强行膨胀也不耗槽位', () => {
  // 场景 A：小账户 equity=$50（<300），即使 marginBasedLimit=false 且 minPositionSize=100，
  // 有效门槛应与 RiskEngine 一致退回 exchangeMin；
  // BTCUSDT（exchangeMin=$100）按 3.5% 风险 / 2.2% SL 算出 rawNotional≈$79.55 < $100 → 必须 skip 且不扣 remainingSlots，
  // 让排在后面的 SOLUSDT & DOGEUSDT（exchangeMin=$5）顺延占满 2 个槽位！
  const baseCfg = applyManagedRiskProfile(unboundedAiManagedConfig(), 'aggressive');
  const smallAcctCfg = {
    ...baseCfg,
    riskControl: {
      ...baseCfg.riskControl,
      marginBasedLimit: false,
      minPositionSize: 100,
      maxPositions: 2,
      riskPerTradePercent: 3.5,
    },
  };

  const smallRes = runQuantDecisionCycle({
    cycleNumber: 51,
    now: new Date('2026-12-05T00:00:00.000Z'),
    config: smallAcctCfg,
    accountEquity: 50,
    availableBalance: 50,
    openPositions: [],
    pendingSymbols: [],
    dossiers: [
      makeDossier(makeCandidate({ symbol: 'BTCUSDT', score: 92, bias: 'long' }), { minNotionalUsd: 100 }),
      makeDossier(makeCandidate({ symbol: 'SOLUSDT', score: 86, bias: 'long' }), { minNotionalUsd: 5 }),
      makeDossier(makeCandidate({ symbol: 'DOGEUSDT', score: 84, bias: 'long' }), { minNotionalUsd: 5 }),
    ],
    radarLeaderboard: [],
    btcMacroRegime: null,
    btcBenchmarkLine: null,
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });

  const btcDec = smallRes.decisions.find((d) => d.symbol === 'BTCUSDT')!;
  assert.equal(btcDec.action, 'skip', '小账户 rawNotional<$100 时 BTCUSDT 必须跳过，绝不强行膨胀至 $105');
  assert.equal(btcDec.positionSizeUsd, 0);

  const smallOpens = smallRes.decisions.filter((d) => d.action === 'open_long' || d.action === 'open_short');
  assert.deepEqual(
    smallOpens.map((d) => d.symbol),
    ['SOLUSDT', 'DOGEUSDT'],
    'BTCUSDT 跳过不得消耗 remainingSlots，且 equity<300 豁免人为 minPositionSize=100 后 SOL/DOGE 必须开满 2 槽',
  );
  for (const op of smallOpens) {
    assert.ok(op.positionSizeUsd < 90, `不得强行膨胀至 minPositionSize=100，实际 $${op.positionSizeUsd}`);
  }

  // 场景 B：大账户 equity=$1000 且 marginBasedLimit=false、minPositionSize=500，风险仅 0.5% → rawNotional≈$227 < $500 必须 skip
  const strictCfg = {
    ...baseCfg,
    riskControl: {
      ...baseCfg.riskControl,
      marginBasedLimit: false,
      minPositionSize: 500,
      riskPerTradePercent: 0.5,
    },
  };
  const strictRes = runQuantDecisionCycle({
    cycleNumber: 52,
    now: new Date('2026-12-05T00:15:00.000Z'),
    config: strictCfg,
    accountEquity: 1000,
    availableBalance: 1000,
    openPositions: [],
    pendingSymbols: [],
    dossiers: [makeDossier(makeCandidate({ symbol: 'SOLUSDT', score: 85, bias: 'long' }), { minNotionalUsd: 5 })],
    radarLeaderboard: [],
    btcMacroRegime: null,
    btcBenchmarkLine: null,
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });
  assert.equal(strictRes.decisions[0]!.action, 'skip', '非小账户且未开 marginBasedLimit 时必须遵守 minPositionSize');
});

test('★★★ 线上回归（#599/#600）：同向连亏冷却中跳过冷却方向且不耗槽位（放行反向做空），低效震荡 effectiveMaxPositions=1 同步收紧', () => {
  const cfg = applyManagedRiskProfile(unboundedAiManagedConfig(), 'aggressive');
  const now = new Date('2026-12-13T11:45:00.000Z');
  const res = runQuantDecisionCycle({
    cycleNumber: 601,
    now,
    config: cfg,
    accountEquity: 54.4,
    availableBalance: 49.0,
    openPositions: [
      {
        id: 1,
        traderId: 25,
        symbol: 'BTCUSDT',
        side: 'long',
        quantity: 0.002,
        entryPrice: 48000,
        markPrice: 47650,
        notional: 95.3,
        leverage: 18,
        marginType: 'isolated',
        marginUsed: 5.33,
        unrealizedPnl: -0.7,
        unrealizedPnlPercent: -13,
        peakPnlPercent: 8,
        realizedPnl: 0,
        stopLoss: 47048,
        takeProfit: 52208,
        liquidationPrice: 45500,
        openedAt: '2026-12-12T14:15:00.000Z',
        openReasoning: 'quant',
      },
    ],
    pendingSymbols: [],
    dossiers: [
      // 高分做多标的处于做多连亏冷却期，必须跳过且不耗掉仅剩的 1 个槽位
      makeDossier(makeCandidate({ symbol: 'INITUSDT', score: 88, bias: 'long' })),
      // 排在后面的反向做空标的必须顺利接管该槽位开空
      makeDossier(makeCandidate({ symbol: 'EVAAUSDT', score: 81, bias: 'short' })),
    ],
    radarLeaderboard: [],
    btcMacroRegime: null,
    btcBenchmarkLine: null,
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    directionCooldown: {
      long: { consecutiveLosses: 2, untilMs: now.getTime() + 98 * 60_000 },
    },
    roundTripFeeRate: 0.001,
  });

  const initDec = res.decisions.find((d) => d.symbol === 'INITUSDT')!;
  const evaaDec = res.decisions.find((d) => d.symbol === 'EVAAUSDT')!;
  assert.equal(initDec.action, 'skip', '处于做多连亏冷却期时 INITUSDT 多单必须直接 skip 不撞风控');
  assert.match(initDec.reasoning, /同方向连亏冷却中/);
  assert.equal(evaaDec.action, 'open_short', '跳过冷却多单不得消耗剩余槽位，反向 EVAAUSDT 空单应顺利开仓');

  // 低效震荡 effectiveMaxPositions=1：已持 1 仓时不再提第 2 仓
  const chopRes = runQuantDecisionCycle({
    cycleNumber: 602,
    now,
    config: cfg,
    accountEquity: 54.4,
    availableBalance: 49.0,
    openPositions: [
      {
        id: 1,
        traderId: 25,
        symbol: 'BTCUSDT',
        side: 'long',
        quantity: 0.002,
        entryPrice: 48000,
        markPrice: 47650,
        notional: 95.3,
        leverage: 18,
        marginType: 'isolated',
        marginUsed: 5.33,
        unrealizedPnl: -0.7,
        unrealizedPnlPercent: -13,
        peakPnlPercent: 8,
        realizedPnl: 0,
        stopLoss: 47048,
        takeProfit: 52208,
        liquidationPrice: 45500,
        openedAt: '2026-12-12T14:15:00.000Z',
        openReasoning: 'quant',
      },
    ],
    pendingSymbols: [],
    dossiers: [makeDossier(makeCandidate({ symbol: 'EVAAUSDT', score: 85, bias: 'short' }))],
    radarLeaderboard: [],
    btcMacroRegime: null,
    btcBenchmarkLine: null,
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    effectiveMaxPositions: 1,
    roundTripFeeRate: 0.001,
  });
  assert.equal(chopRes.decisions.find((d) => d.symbol === 'EVAAUSDT')?.action, 'wait');

  // 步长最小合法额回归（平衡档 1.8×$48.5=$87.30 < BTC 步长最小合法额 $91.02）
  // 纯量化必须直接 skip BTC 而不消耗槽位，让排在后面的 TRUMPUSDT 顺延开空！
  const balCfg = applyManagedRiskProfile(unboundedAiManagedConfig(), 'balanced');
  const stepMinRes = runQuantDecisionCycle({
    cycleNumber: 766,
    now,
    config: balCfg,
    accountEquity: 48.5,
    availableBalance: 48.5,
    openPositions: [],
    pendingSymbols: [],
    dossiers: [
      makeDossier(
        makeCandidate({
          symbol: 'BTCUSDT',
          score: 88,
          bias: 'short',
          metrics: { ...makeCandidate().metrics, price: 45_510, atr15mPct: 0.65 },
        }),
        { minNotionalUsd: 50, stepSize: 0.001, minQty: 0.001 },
      ),
      makeDossier(
        makeCandidate({
          symbol: 'TRUMPUSDT',
          score: 82,
          bias: 'short',
          metrics: { ...makeCandidate().metrics, price: 0.72, atr15mPct: 1.1 },
        }),
        { minNotionalUsd: 5, stepSize: 0.01, minQty: 0.01 },
      ),
    ],
    radarLeaderboard: [],
    btcMacroRegime: null,
    btcBenchmarkLine: null,
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });
  assert.equal(stepMinRes.decisions.find((d) => d.symbol === 'BTCUSDT')?.action, 'skip', '平衡档 BTC 步长实需 $91.02 > $87.30 须直接 skip');
  assert.equal(stepMinRes.decisions.find((d) => d.symbol === 'TRUMPUSDT')?.action, 'open_short', '跳过不可开 BTC 后 TRUMP 空单须顺延开出');

  // 线上回归（2026-12-17 15:30/15:45）：平衡档 CPPI 65% + 24h 极端加速(+28.5%·ATR 3.95%)半仓后最大名义 < $5
  // decider 必须与 RiskEngine 1:1 计入极端加速 ×0.5 缩仓并提前 skip 释放唯一槽位，放行排第 2 位的 FARTCOINUSDT！
  const extreme24hRes = runQuantDecisionCycle({
    cycleNumber: 960,
    now,
    config: balCfg,
    accountEquity: 40,
    availableBalance: 40,
    openPositions: [],
    pendingSymbols: [],
    dossiers: [
      makeDossier(
        makeCandidate({
          symbol: 'INITUSDT',
          score: 84,
          bias: 'long',
          metrics: {
            ...makeCandidate().metrics,
            price: 0.21,
            atr15mPct: 2.0,
            change24hPct: 28.5,
          },
        }),
        { minNotionalUsd: 5, stepSize: 0.1, minQty: 0.1 },
      ),
      makeDossier(
        makeCandidate({
          symbol: 'FARTCOINUSDT',
          score: 77,
          bias: 'long',
          metrics: {
            ...makeCandidate().metrics,
            price: 0.068,
            atr15mPct: 1.4,
            change24hPct: 13.7,
          },
        }),
        { minNotionalUsd: 5, stepSize: 0.1, minQty: 0.1 },
      ),
    ],
    radarLeaderboard: [],
    btcMacroRegime: null,
    btcBenchmarkLine: null,
    dynamicRiskThrottle: {
      scale: 0.65,
      regime: 'defense',
      reasons: ['深度防御 65%'],
      dailyBreakerUsage: 0.1,
      totalBreakerUsage: 0.6,
      consecutiveLosses: 2,
    },
    cooldownSymbols: new Set(),
    effectiveMaxPositions: 1,
    roundTripFeeRate: 0.001,
  });
  assert.equal(
    extreme24hRes.decisions.find((d) => d.symbol === 'INITUSDT')?.action,
    'skip',
    '平衡档 24h 极端加速半仓后名义低于 $5 必须前置 skip 不得空占槽位',
  );
  assert.equal(
    extreme24hRes.decisions.find((d) => d.symbol === 'FARTCOINUSDT')?.action,
    'open_long',
    '释放唯一槽位后排第 2 位的 FARTCOINUSDT 多单应顺延开出',
  );

  // 进取档验证：不对 24h≥18% 强势主浪砍半仓（extreme24hRiskScale=1.0），在 CPPI 65% 且 ATR 2.0%（≤4.5% 止损帽）下仍可满额上车 INITUSDT 主浪！
  const aggExtreme24hRes = runQuantDecisionCycle({
    cycleNumber: 961,
    now,
    config: cfg,
    accountEquity: 44.81,
    availableBalance: 44.81,
    openPositions: [],
    pendingSymbols: [],
    dossiers: [
      makeDossier(
        makeCandidate({
          symbol: 'INITUSDT',
          score: 84,
          bias: 'long',
          metrics: {
            ...makeCandidate().metrics,
            price: 0.21,
            atr15mPct: 2.0,
            change24hPct: 28.5,
          },
        }),
        { minNotionalUsd: 5, stepSize: 0.1, minQty: 0.1 },
      ),
    ],
    radarLeaderboard: [],
    btcMacroRegime: null,
    btcBenchmarkLine: null,
    dynamicRiskThrottle: {
      scale: 0.65,
      regime: 'defense',
      reasons: ['深度防御 65%'],
      dailyBreakerUsage: 0.1,
      totalBreakerUsage: 0.6,
      consecutiveLosses: 2,
    },
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });
  assert.equal(
    aggExtreme24hRes.decisions.find((d) => d.symbol === 'INITUSDT')?.action,
    'open_long',
    '进取档不砍 24h 强动量半仓，INITUSDT 主浪应正常开仓',
  );
});

test('★★★ 进取档纯量化保本解锁第 3 奖励槽：2 风险仓拦第 3 仓，任 1 仓止损已到保本侧时放行第 3 仓', () => {
  const now = new Date('2026-12-19T05:00:00Z');
  const cfg = unboundedAiManagedConfig('aggressive');
  const pos1 = {
    id: 1,
    traderId: 25,
    symbol: 'SOLUSDT',
    side: 'long' as const,
    quantity: 1,
    entryPrice: 100,
    markPrice: 105,
    notional: 105,
    leverage: 10,
    marginType: 'isolated' as const,
    marginUsed: 10,
    unrealizedPnl: 5,
    unrealizedPnlPercent: 50,
    peakPnlPercent: 50,
    realizedPnl: 0,
    stopLoss: 100.2,
    takeProfit: 112,
    liquidationPrice: 90,
    openedAt: '2026-12-19T01:00:00.000Z',
    openReasoning: 'quant',
  };
  const pos2 = {
    ...pos1,
    id: 2,
    symbol: 'STRKUSDT',
    markPrice: 101,
    stopLoss: 97,
    unrealizedPnl: 1,
    unrealizedPnlPercent: 10,
  };
  const res = runQuantDecisionCycle({
    cycleNumber: 700,
    now,
    config: cfg,
    accountEquity: 110,
    availableBalance: 90,
    openPositions: [pos1, pos2],
    pendingSymbols: [],
    dossiers: [makeDossier(makeCandidate({ symbol: 'MMTUSDT', score: 85, bias: 'long' }))],
    radarLeaderboard: [],
    btcMacroRegime: null,
    btcBenchmarkLine: null,
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });
  assert.equal(res.decisions.find((d) => d.symbol === 'MMTUSDT')?.action, 'open_long');
  assert.match(res.rawResponse, /2\/3 槽（含 1 个保本奖励槽）/);

  // 若两仓都仍在亏损侧（未保本），第 3 仓仍必须被拦截
  const blocked = runQuantDecisionCycle({
    cycleNumber: 701,
    now,
    config: cfg,
    accountEquity: 110,
    availableBalance: 90,
    openPositions: [{ ...pos1, stopLoss: 97 }, pos2],
    pendingSymbols: [],
    dossiers: [makeDossier(makeCandidate({ symbol: 'MMTUSDT', score: 85, bias: 'long' }))],
    radarLeaderboard: [],
    btcMacroRegime: null,
    btcBenchmarkLine: null,
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });
  assert.equal(blocked.decisions.find((d) => d.symbol === 'MMTUSDT')?.action, 'wait');
  assert.match(blocked.decisions.find((d) => d.symbol === 'MMTUSDT')?.reasoning ?? '', /2 仓/);
});

test('★★★ Bug #3 回归：高 ATR 或近端 POC 外推突破 4.5% 上限时标记 stopCapExceeded 并前置 skip 释放槽位给次优候选', () => {
  const cfg = applyManagedRiskProfile(unboundedAiManagedConfig(), 'aggressive');
  const now = new Date('2026-12-19T08:00:00.000Z');

  // 1) 高波动越界：ATR15m=3.0% -> minSlPct = 3.0% * 1.65 = 4.95% > 4.5%
  const highAtrLevels = deriveQuantStructuralLevels({
    side: 'long',
    entryPrice: 100,
    atr15m: 3.0,
    volumeProfile: null,
    roundTripFeeRate: 0.001,
    stopLossAtrMultiple: 2.2,
    takeProfitRMultiple: 3.5,
    minStopPctFloor: 1.0,
    minStopAtrMultiple: 1.65,
    maxStopPctCap: 4.5,
  });
  assert.equal(highAtrLevels.stopCapExceeded, true);
  assert.ok(highAtrLevels.stopDistancePct > 4.5);

  // 2) POC 外推越界（如 EDENUSDT 场景）：ATR15m=1.8% -> 初始 3.96% <= 4.5%，近端 POC=104.5 推出 4.65% > 4.5%
  const pocLevels = deriveQuantStructuralLevels({
    side: 'short',
    entryPrice: 100,
    atr15m: 1.8,
    volumeProfile: {
      price: 100,
      poc: 104.5,
      pocOffsetPct: 4.5,
      vah: 105.0,
      val: 97.0,
      vahOffsetPct: 5.0,
      valOffsetPct: -3.0,
      pricePosition: 'inside_va',
      upperWall: null,
      lowerWall: null,
      nearestShortLiq: null,
      nearestLongLiq: null,
      liquidationZones: [],
    },
    roundTripFeeRate: 0.001,
    stopLossAtrMultiple: 2.2,
    takeProfitRMultiple: 3.5,
    minStopPctFloor: 1.0,
    minStopAtrMultiple: 1.65,
    maxStopPctCap: 4.5,
  });
  assert.equal(pocLevels.stopCapExceeded, true);
  assert.ok(Math.abs(pocLevels.stopDistancePct - 4.65) < 0.01);

  // 3) runQuantDecisionCycle：两个越界高分候选均须前置 skip 并释放槽位给排在后面的稳健候选 SOLUSDT
  const res = runQuantDecisionCycle({
    cycleNumber: 702,
    now,
    config: { ...cfg, riskControl: { ...cfg.riskControl, maxPositions: 1 } },
    accountEquity: 1000,
    availableBalance: 900,
    openPositions: [],
    pendingSymbols: [],
    dossiers: [
      makeDossier(makeCandidate({ symbol: 'WILDUSDT', score: 95, bias: 'long', metrics: { ...makeCandidate().metrics, price: 100, atr15mPct: 3.0 } })),
      makeDossier(
        makeCandidate({ symbol: 'EDENUSDT', score: 90, bias: 'short', metrics: { ...makeCandidate().metrics, price: 100, atr15mPct: 1.8 } }),
        {
          volumeProfile: {
            price: 100,
            poc: 104.5,
            pocOffsetPct: 4.5,
            vah: 105.0,
            val: 97.0,
            vahOffsetPct: 5.0,
            valOffsetPct: -3.0,
            pricePosition: 'inside_va',
            upperWall: null,
            lowerWall: null,
            nearestShortLiq: null,
            nearestLongLiq: null,
            liquidationZones: [],
          },
        },
      ),
      makeDossier(makeCandidate({ symbol: 'SOLUSDT', score: 82, bias: 'long', metrics: { ...makeCandidate().metrics, price: 100, atr15mPct: 1.0 } })),
    ],
    radarLeaderboard: [],
    btcMacroRegime: null,
    btcBenchmarkLine: null,
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });

  const wildDec = res.decisions.find((d) => d.symbol === 'WILDUSDT');
  const edenDec = res.decisions.find((d) => d.symbol === 'EDENUSDT');
  const solDec = res.decisions.find((d) => d.symbol === 'SOLUSDT');
  assert.equal(wildDec?.action, 'skip');
  assert.match(wildDec?.reasoning ?? '', /4\.5%/);
  assert.equal(edenDec?.action, 'skip');
  assert.match(edenDec?.reasoning ?? '', /4\.5%/);
  assert.equal(solDec?.action, 'open_long', '两个越界候选必须释放槽位给次优候选 SOLUSDT');
});

test('极端逆向资金费前置 skip：高分负费率空单释放槽位给下一合法候选', () => {
  const cfg = applyManagedRiskProfile(unboundedAiManagedConfig(), 'aggressive');
  const now = new Date('2026-12-20T08:00:00.000Z');
  const res = runQuantDecisionCycle({
    cycleNumber: 703,
    now,
    config: { ...cfg, riskControl: { ...cfg.riskControl, maxPositions: 1 } },
    accountEquity: 1000,
    availableBalance: 900,
    openPositions: [],
    pendingSymbols: [],
    dossiers: [
      makeDossier(
        makeCandidate({
          symbol: 'OUSDT',
          score: 92,
          bias: 'short',
          metrics: { ...makeCandidate().metrics, price: 0.56, atr15mPct: 1.5, fundingRatePct: -0.35 },
        }),
      ),
      makeDossier(
        makeCandidate({
          symbol: 'SOLUSDT',
          score: 80,
          bias: 'long',
          metrics: { ...makeCandidate().metrics, price: 100, atr15mPct: 1.2, fundingRatePct: 0.01 },
        }),
      ),
    ],
    radarLeaderboard: [],
    btcMacroRegime: null,
    btcBenchmarkLine: null,
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });

  const oDec = res.decisions.find((d) => d.symbol === 'OUSDT');
  const solDec = res.decisions.find((d) => d.symbol === 'SOLUSDT');
  assert.equal(oDec?.action, 'skip');
  assert.match(oDec?.reasoning ?? '', /极端负资金费硬拦截/);
  assert.equal(solDec?.action, 'open_long', '极端负费率空单必须前置 skip 并释放槽位');
});

test('全市场格局 V2 活跃门控：dead_chop 暂停新开仓但保持已有持仓 hold，0.75 系数等比缩放风险预算', () => {
  const cfg = applyManagedRiskProfile(unboundedAiManagedConfig(), 'balanced');
  const now = new Date('2026-12-20T08:00:00.000Z');
  const fakeMacro = {
    regime: 'range_chop' as const,
    trendDirection: 'flat' as const,
    ema20: 95000,
    ema50: 95000,
    close: 95000,
    emaSpreadPct: 0,
    efficiencyRatio: 0.15,
    atr4hPct: 0.5,
    summary: '震荡中性',
    riskMultiplierFor: () => 1.0,
  };
  const openPos = {
    id: 1,
    traderId: 1,
    symbol: 'ETHUSDT',
    side: 'long' as const,
    quantity: 0.1,
    entryPrice: 3000,
    markPrice: 3030,
    leverage: 10,
    liquidationPrice: null,
    unrealizedPnl: 3,
    unrealizedPnlPercent: 10,
    peakPnlPercent: 10,
    marginUsed: 30,
    notional: 300,
    stopLoss: 2900,
    takeProfit: 3400,
    openedAt: '2026-12-20T00:00:00.000Z',
    openReasoning: 'held',
  };
  const cand = makeDossier(
    makeCandidate({
      symbol: 'SOLUSDT',
      score: 88,
      bias: 'long',
      metrics: { ...makeCandidate().metrics, price: 100, atr15mPct: 1.0, fundingRatePct: 0.01 },
    }),
  );

  // 1) dead_chop：已有持仓保持 hold，新候选一律 wait 暂停
  const deadRes = runQuantDecisionCycle({
    cycleNumber: 704,
    now,
    config: cfg,
    accountEquity: 1000,
    availableBalance: 970,
    openPositions: [openPos],
    pendingSymbols: [],
    dossiers: [cand],
    radarLeaderboard: [],
    btcMacroRegime: fakeMacro,
    marketRegimeV2: {
      regime: 'dead_chop',
      trendWeight: 0,
      sweepWeight: 0,
      riskScale: 0.5,
      summary: '死水横盘(dead_chop)',
      btcMacro: fakeMacro,
    },
    btcBenchmarkLine: null,
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });
  assert.equal(deadRes.decisions.find((d) => d.symbol === 'ETHUSDT')?.action, 'hold');
  const solDead = deadRes.decisions.find((d) => d.symbol === 'SOLUSDT');
  assert.equal(solDead?.action, 'wait');
  assert.match(solDead?.reasoning ?? '', /dead_chop/);

  // 2) riskScale = 0.75 vs 1.0：单笔风险预算与名义等比缩放 0.75×
  const baseRes = runQuantDecisionCycle({
    cycleNumber: 705,
    now,
    config: cfg,
    accountEquity: 1000,
    availableBalance: 1000,
    openPositions: [],
    pendingSymbols: [],
    dossiers: [cand],
    radarLeaderboard: [],
    btcMacroRegime: fakeMacro,
    marketRegimeV2: {
      regime: 'trend_bull',
      trendWeight: 1,
      sweepWeight: 0,
      riskScale: 1.0,
      summary: '多头趋势',
      btcMacro: fakeMacro,
    },
    btcBenchmarkLine: null,
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });
  const scaledRes = runQuantDecisionCycle({
    cycleNumber: 706,
    now,
    config: cfg,
    accountEquity: 1000,
    availableBalance: 1000,
    openPositions: [],
    pendingSymbols: [],
    dossiers: [cand],
    radarLeaderboard: [],
    btcMacroRegime: fakeMacro,
    marketRegimeV2: {
      regime: 'range_active',
      trendWeight: 0.5,
      sweepWeight: 0.5,
      riskScale: 0.75,
      summary: '高活性震荡',
      btcMacro: fakeMacro,
    },
    btcBenchmarkLine: null,
    dynamicRiskThrottle: null,
    cooldownSymbols: new Set(),
    roundTripFeeRate: 0.001,
  });
  const baseSol = baseRes.decisions.find((d) => d.symbol === 'SOLUSDT')!;
  const scaledSol = scaledRes.decisions.find((d) => d.symbol === 'SOLUSDT')!;
  assert.equal(baseSol.action, 'open_long');
  assert.equal(scaledSol.action, 'open_long');
  assert.ok(
    Math.abs(scaledSol.positionSizeUsd / baseSol.positionSizeUsd - 0.75) < 0.02,
    `0.75 缩放比例异常：base=${baseSol.positionSizeUsd}, scaled=${scaledSol.positionSizeUsd}`,
  );
  assert.match(scaledSol.reasoning, /格局V2×0\.75/);
});
