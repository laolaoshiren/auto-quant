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

test('deriveQuantStructuralLevels 严格保证止损 ≥ 1.25×ATR15m 与 4.5R Maker 止盈，并支持筹码墙与清算磁吸对齐', () => {
  const longLevels = deriveQuantStructuralLevels({
    side: 'long',
    entryPrice: 100,
    atr15m: 1.0,
    volumeProfile: null,
    roundTripFeeRate: 0.001,
  });
  assert.equal(longLevels.stopDistancePct, 2.2);
  assert.ok(Math.abs(longLevels.stopLoss - 97.8) < 1e-6);
  assert.ok(Math.abs(longLevels.takeProfit - 109.9) < 1e-6);
  assert.equal(longLevels.rrRatio, 4.5);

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
      nearestLongLiq: { price: 87.5, kind: 'long_liq', leverageLabel: '10x多@POC', offsetPct: -12.5 },
      liquidationZones: [],
    },
    roundTripFeeRate: 0.001,
  });
  assert.equal(shortLevels.anchoredToWall, true);
  assert.equal(shortLevels.extendedToLiqMagnet, true);
  assert.ok(shortLevels.stopLoss > 100);
  assert.ok(shortLevels.takeProfit <= 87.51);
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
