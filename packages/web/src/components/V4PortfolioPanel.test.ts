import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  PORTFOLIO_QUANT_PROFILES,
  type V4AllocationOverviewItem,
  type V4PortfolioOverview,
} from '@aq/shared';
import { resolveTraderModelDisplay } from '../lib/traderModelDisplay';
import {
  ManagedRiskBadge,
  ManagedRiskInlineSwitcher,
  buildRiskConfirmComparisonRows,
  resolveEffectiveRiskProfile,
} from './ManagedRiskProfileControl';
import { RiskProfileComparisonCards, normalizeRiskProfileForMode } from './TraderModals';
import {
  SOURCE_META,
  V4PortfolioPanel,
  buildAllocationTooltip,
  buildCrisisBetaClampTooltip,
  buildVolControlTooltip,
  computeMinNotionalUnlockInfo,
  formatDrawdownBrakeSubline,
  hasCsmomSleeve,
  hasFlowAttnSleeve,
  matchesAllocationFilter,
  resolveEffectiveSleeves,
} from './V4PortfolioPanel';

function makeAllocation(overrides: Partial<V4AllocationOverviewItem> = {}): V4AllocationOverviewItem {
  return {
    symbol: 'BTCUSDT',
    source: 'trend',
    trendContribution: 0.18,
    carryContribution: 0,
    netWeight: 0.18,
    targetNotionalUsd: 180,
    currentNotionalUsd: 175,
    driftRatio: 0.03,
    inDeadband: true,
    marginUsedUsd: 58.33,
    unrealizedPnlUsd: 4.25,
    ...overrides,
  };
}

function makeLegacyV1Overview(overrides: Partial<V4PortfolioOverview> = {}): V4PortfolioOverview {
  const now = Date.now();
  return {
    traderId: 42,
    profileId: 'balanced',
    profileLabel: '平衡 · 控波32%',
    maxGrossLeverage: 1.7,
    ctaScale: 0.58,
    carryScale: 0.80,
    maxSingleWeight: 0.26,
    catastropheStopPct: 15,
    deadbandRatio: 0.25,
    trendIntervalHours: 24,
    carryIntervalHours: 72,
    lastTrendRebalanceMs: now - 6 * 3_600_000,
    nextTrendRebalanceMs: now + 18 * 3_600_000,
    lastCarryRebalanceMs: now - 24 * 3_600_000,
    nextCarryRebalanceMs: now + 48 * 3_600_000,
    capitalTier: {
      tierLabel: '微型账户（≤250 U）',
      carryK: 3,
      carryHoldRank: 6,
      maxPositions: 8,
      minNotionalCapUsd: 45,
    },
    heldCarryLongs: ['DOGEUSDT', 'XRPUSDT'],
    heldCarryShorts: ['LINKUSDT', 'AVAXUSDT'],
    skippedByMinNotional: ['BTCUSDT'],
    metrics: {
      equityUsd: 100,
      longNotionalUsd: 80,
      shortNotionalUsd: 60,
      grossLeverage: 1.4,
      netExposureRatio: 0.2,
      trendNetWeight: 0.15,
      trendGrossWeight: 0.45,
      carryNetWeight: 0.05,
      carryGrossWeight: 0.75,
      openCount: 4,
      targetCount: 5,
    },
    allocations: [
      makeAllocation({ symbol: 'ETHUSDT', source: 'trend', trendContribution: 0.2, carryContribution: 0, netWeight: 0.2 }),
      makeAllocation({
        symbol: 'DOGEUSDT',
        source: 'carry',
        trendContribution: 0,
        carryContribution: 0.15,
        netWeight: 0.15,
        currentNotionalUsd: 40,
        marginUsedUsd: 13.33,
      }),
      makeAllocation({
        symbol: 'LINKUSDT',
        source: 'both',
        trendContribution: -0.1,
        carryContribution: -0.12,
        netWeight: -0.22,
        targetNotionalUsd: -22,
        currentNotionalUsd: -21,
        marginUsedUsd: 7.0,
        unrealizedPnlUsd: -1.12,
      }),
    ],
    lastUpdatedAt: new Date(now).toISOString(),
    ...overrides,
  };
}

function makeInstitutionalV45Overview(
  overrides: Partial<V4PortfolioOverview> = {},
): V4PortfolioOverview {
  const now = Date.now();
  return makeLegacyV1Overview({
    profileId: 'adaptive',
    profileLabel: '智能动态 · 旗舰',
    maxGrossLeverage: 2.2,
    ctaScale: 0.60,
    carryScale: 0.80,
    csmomScale: 0.30,
    maxSingleWeight: 0.28,
    catastropheStopPct: 20,
    csmomIntervalHours: 24,
    lastCsmomRebalanceMs: now - 4 * 3_600_000,
    nextCsmomRebalanceMs: now + 20 * 3_600_000,
    engineVersion: 2,
    netOffsetTotalUsd: 64.5,
    regime: {
      regime: 'trending',
      regimeLabel: '强趋势驱动',
      postureSummary: '主流多周期趋势共识走强，三引擎顺势协同并按 40% 目标控波',
      riskScale: 1.12,
      realizedVolPct: 35.7,
      targetVolPct: 40,
      volScale: 1.12,
      currentDrawdownPct: 3.4,
      drawdownBrakeState: 'normal',
      drawdownBrakeScale: 1,
      drawdownBrakeLabel: '正常全速',
      netBetaToBtc: 0.32,
    },
    sleeves: [
      {
        id: 'carry',
        label: '资金费套利 2.0',
        shortLabel: '资金费',
        enabled: true,
        budgetShare: 0.47,
        effectiveScale: 0.80,
        grossWeight: 0.80,
        netWeight: 0.02,
        longCount: 4,
        shortCount: 4,
        rebalanceHours: 72,
        lastRebalanceMs: now - 12 * 3_600_000,
        nextRebalanceMs: now + 60 * 3_600_000,
        filterNote: '30d 成熟度 / 7d 中位量 ≥$10M',
      },
      {
        id: 'trend',
        label: '宏观趋势 2.0',
        shortLabel: '趋势',
        enabled: true,
        budgetShare: 0.35,
        effectiveScale: 0.60,
        grossWeight: 0.54,
        netWeight: 0.28,
        longCount: 5,
        shortCount: 2,
        rebalanceHours: 24,
        lastRebalanceMs: now - 6 * 3_600_000,
        nextRebalanceMs: now + 18 * 3_600_000,
        filterNote: 'Top-12 高流动性主流',
      },
      {
        id: 'csmom',
        label: '5日横截面动量',
        shortLabel: '动量',
        enabled: true,
        budgetShare: 0.18,
        effectiveScale: 0.30,
        grossWeight: 0.30,
        netWeight: 0,
        longCount: 3,
        shortCount: 3,
        rebalanceHours: 24,
        lastRebalanceMs: now - 4 * 3_600_000,
        nextRebalanceMs: now + 20 * 3_600_000,
        filterNote: '30d 成熟度 / 5d 相对强弱',
      },
    ],
    funding: {
      openAccruedFundingUsd: 1.84,
      realizedFundingUsd: 12.46,
      totalNetFundingUsd: 14.30,
      estimatedDailyFundingUsd: 0.62,
      estimatedAnnualizedCarryPct: 22.6,
      source: 'exact_history',
    },
    execution: {
      makerFirstEnabled: true,
      totalOrders: 48,
      makerFills: 41,
      takerFallbacks: 7,
      makerFillRatePct: 85.4,
      estimatedFeeSavedUsd: 9.75,
      lastRebalanceMakerPct: 88.0,
    },
    allocations: [
      makeAllocation({
        symbol: 'SOLUSDT',
        source: 'multi',
        trendContribution: 0.14,
        carryContribution: 0.08,
        csmomContribution: 0.06,
        activeSleeves: ['trend', 'carry', 'csmom'],
        netOffsetSavedUsd: 22.4,
        accruedFundingUsd: 0.74,
        funding7dAnnualizedPct: -28.5,
        stopLossPct: 19.5,
        netWeight: 0.28,
        targetNotionalUsd: 280,
        currentNotionalUsd: 276,
        marginUsedUsd: 92.0,
        unrealizedPnlUsd: 11.45,
      }),
      makeAllocation({
        symbol: 'SUIUSDT',
        source: 'csmom',
        trendContribution: 0,
        carryContribution: 0,
        csmomContribution: 0.12,
        activeSleeves: ['csmom'],
        stopLossPct: 23.2,
        netWeight: 0.12,
        targetNotionalUsd: 120,
        currentNotionalUsd: 118,
        marginUsedUsd: 59.0,
        unrealizedPnlUsd: 3.18,
      }),
      makeAllocation({
        symbol: 'DOGEUSDT',
        source: 'multi',
        trendContribution: 0,
        carryContribution: -0.14,
        csmomContribution: -0.05,
        activeSleeves: ['carry', 'csmom'],
        accruedFundingUsd: 0.42,
        stopLossPct: 21.8,
        netWeight: -0.19,
        targetNotionalUsd: -190,
        currentNotionalUsd: -186,
        marginUsedUsd: 62.0,
        unrealizedPnlUsd: -2.05,
      }),
    ],
    ...overrides,
  });
}

function makeInstitutionalV5Overview(
  overrides: Partial<V4PortfolioOverview> = {},
): V4PortfolioOverview {
  const now = Date.now();
  const base = makeInstitutionalV45Overview();
  return {
    ...base,
    engineVersion: 3,
    maxGrossLeverage: PORTFOLIO_QUANT_PROFILES.adaptive.maxGrossLeverage,
    carryIntervalHours: 24,
    flowAttnScale: 0.30,
    flowAttnIntervalHours: 24,
    lastFlowAttnRebalanceMs: now - 3 * 3_600_000,
    nextFlowAttnRebalanceMs: now + 21 * 3_600_000,
    regime: {
      ...base.regime!,
      postureSummary: '四引擎分舱控波 40%，双池协方差控波平稳运行',
      dirVolScale: 0.78,
      neutVolScale: 1.42,
      crisisBetaClampActive: true,
      crisisBetaClampScale: 0.55,
      corr72h: 0.84,
    },
    sleeves: [
      {
        ...base.sleeves![0]!,
        label: '24h 资金费分批 3.0',
        budgetShare: 0.38,
        rebalanceHours: 24,
        filterNote: '24h 连续重叠分批 / 50% Carry + 50% 费率夏普',
      },
      {
        ...base.sleeves![1]!,
        label: '宏观趋势 3.0',
        budgetShare: 0.28,
        filterNote: 'Top-12 高流动性主流 + BTC 先验融合',
      },
      {
        ...base.sleeves![2]!,
        budgetShare: 0.17,
      },
      {
        id: 'flow_attn',
        label: '资金流突破',
        shortLabel: '资金流',
        enabled: true,
        budgetShare: 0.17,
        effectiveScale: 0.30,
        grossWeight: 0.26,
        netWeight: 0.01,
        longCount: 3,
        shortCount: 3,
        rebalanceHours: 24,
        lastRebalanceMs: now - 3 * 3_600_000,
        nextRebalanceMs: now + 21 * 3_600_000,
        filterNote: '50% TBFA-48/72 + 50% 注意力波动突破 · Beta=0',
      },
    ],
    allocations: [
      ...base.allocations,
      makeAllocation({
        symbol: 'AVAXUSDT',
        source: 'flow_attn',
        trendContribution: 0,
        carryContribution: 0,
        csmomContribution: 0,
        flowAttnContribution: 0.085,
        activeSleeves: ['flow_attn'],
        stopLossPct: 18.4,
        netWeight: 0.085,
        targetNotionalUsd: 85,
        currentNotionalUsd: 84,
        marginUsedUsd: 21.0,
        unrealizedPnlUsd: 2.35,
      }),
    ],
    ...overrides,
  };
}

describe('V4PortfolioPanel V4.5/V5 multi-sleeve helpers', () => {
  it('defines badge metadata for all 7 V4SleeveSource values including csmom, flow_attn, and multi', () => {
    const keys = Object.keys(SOURCE_META).sort();
    assert.deepEqual(keys, ['both', 'carry', 'csmom', 'flow_attn', 'multi', 'trend', 'untracked']);
    assert.equal(SOURCE_META.csmom.shortLabel, '动量');
    assert.ok(SOURCE_META.csmom.className.includes('teal'), 'csmom 徽章应使用 teal 青绿色');
    assert.equal(SOURCE_META.flow_attn.label, '资金流突破');
    assert.equal(SOURCE_META.flow_attn.shortLabel, '资金流');
    assert.ok(SOURCE_META.flow_attn.className.includes('amber'), 'flow_attn 徽章应使用 amber 暖琥珀色');
    assert.ok(
      SOURCE_META.flow_attn.className.includes("[[data-skin='light']_&]:"),
      'flow_attn 徽章必须同时兼容浅色皮肤',
    );
    assert.ok(SOURCE_META.flow_attn.title.includes('TBFA-48/72'), 'flow_attn 悬停说明应包含 TBFA-48/72');
    assert.equal(SOURCE_META.multi.shortLabel, '共振');
    assert.ok(SOURCE_META.multi.className.includes('emerald'), 'multi 徽章应使用 emerald 翡翠绿');
  });

  it('synthesizes 2 legacy sleeves for v1, preserves 3 sleeves for V4.5, and supports 4 sleeves for V5', () => {
    const legacy = makeLegacyV1Overview();
    const legacySleeves = resolveEffectiveSleeves(legacy);
    assert.equal(legacySleeves.length, 2);
    assert.deepEqual(
      legacySleeves.map((s) => s.id),
      ['carry', 'trend'],
    );
    assert.equal(hasCsmomSleeve(legacy), false);
    assert.equal(hasFlowAttnSleeve(legacy), false);

    const v45 = makeInstitutionalV45Overview();
    const v45Sleeves = resolveEffectiveSleeves(v45);
    assert.equal(v45Sleeves.length, 3);
    assert.deepEqual(
      v45Sleeves.map((s) => s.id),
      ['carry', 'trend', 'csmom'],
    );
    assert.equal(hasCsmomSleeve(v45), true);
    assert.equal(hasFlowAttnSleeve(v45), false);

    const v5 = makeInstitutionalV5Overview();
    const v5Sleeves = resolveEffectiveSleeves(v5);
    assert.equal(v5Sleeves.length, 4);
    assert.deepEqual(
      v5Sleeves.map((s) => s.id),
      ['carry', 'trend', 'csmom', 'flow_attn'],
    );
    assert.equal(hasFlowAttnSleeve(v5), true);
  });

  it('filters multi-sleeve rows accurately by activeSleeves without cross-bleeding trend or flow_attn', () => {
    const carryAndCsmom = makeAllocation({
      symbol: 'DOGEUSDT',
      source: 'multi',
      trendContribution: 0,
      carryContribution: -0.14,
      csmomContribution: -0.05,
      activeSleeves: ['carry', 'csmom'],
      netWeight: -0.19,
      currentNotionalUsd: -186,
    });
    assert.equal(matchesAllocationFilter(carryAndCsmom, 'short'), true);
    assert.equal(matchesAllocationFilter(carryAndCsmom, 'long'), false);
    assert.equal(matchesAllocationFilter(carryAndCsmom, 'carry'), true);
    assert.equal(matchesAllocationFilter(carryAndCsmom, 'csmom'), true);
    assert.equal(matchesAllocationFilter(carryAndCsmom, 'trend'), false);
    assert.equal(matchesAllocationFilter(carryAndCsmom, 'flow_attn'), false);

    const flowOnly = makeAllocation({
      symbol: 'AVAXUSDT',
      source: 'flow_attn',
      trendContribution: 0,
      carryContribution: 0,
      flowAttnContribution: 0.085,
      activeSleeves: ['flow_attn'],
      netWeight: 0.085,
      currentNotionalUsd: 84,
    });
    assert.equal(matchesAllocationFilter(flowOnly, 'flow_attn'), true);
    assert.equal(matchesAllocationFilter(flowOnly, 'carry'), false);
    assert.equal(matchesAllocationFilter(flowOnly, 'csmom'), false);
  });

  it('computes dynamic minNotional unlock equity instead of hardcoding 225 U', () => {
    const atDefaultRatio = computeMinNotionalUnlockInfo({
      capitalTier: { tierLabel: '微型', carryK: 3, carryHoldRank: 6, maxPositions: 8, minNotionalCapUsd: 45 },
      metrics: {
        equityUsd: 100,
        longNotionalUsd: 0,
        shortNotionalUsd: 0,
        grossLeverage: 0,
        netExposureRatio: 0,
        trendNetWeight: 0,
        trendGrossWeight: 0,
        carryNetWeight: 0,
        carryGrossWeight: 0,
        openCount: 0,
        targetCount: 0,
      },
    });
    assert.equal(atDefaultRatio.capUsd, 45);
    assert.equal(atDefaultRatio.capRatioPct, 45);
    assert.equal(atDefaultRatio.unlockEquityUsd, Math.ceil(100 / 0.45));

    const atTighterRatio = computeMinNotionalUnlockInfo({
      capitalTier: { tierLabel: '微型', carryK: 3, carryHoldRank: 6, maxPositions: 8, minNotionalCapUsd: 35 },
      metrics: {
        equityUsd: 100,
        longNotionalUsd: 0,
        shortNotionalUsd: 0,
        grossLeverage: 0,
        netExposureRatio: 0,
        trendNetWeight: 0,
        trendGrossWeight: 0,
        carryNetWeight: 0,
        carryGrossWeight: 0,
        openCount: 0,
        targetCount: 0,
      },
    });
    assert.equal(atTighterRatio.capRatioPct, 35);
    assert.equal(atTighterRatio.unlockEquityUsd, Math.ceil(100 / 0.35));
  });

  it('builds rich hover tooltip with 3/4-sleeve breakdown, flowAttnContribution threshold, adaptive stop %, and live accrued funding', () => {
    const row = makeInstitutionalV45Overview().allocations[0]!;
    const tip = buildAllocationTooltip(row, true);
    assert.ok(tip.includes('趋势 +14.0%'));
    assert.ok(tip.includes('资金费 +8.0%'));
    assert.ok(tip.includes('动量 +6.0%'));
    assert.equal(tip.includes('资金流'), false, '无 flowAttnContribution 时不拼接资金流');
    assert.ok(tip.includes('目标名义 +$280.00'));
    assert.ok(tip.includes('波动自适应止损 -19.5%'));
    assert.ok(tip.includes('未结资金费 +$0.74'));
    assert.ok(tip.includes('内部轧差免换手 $22.40'));

    const withFlow = buildAllocationTooltip({ ...row, flowAttnContribution: -0.052 }, true);
    assert.ok(withFlow.includes('资金流 -5.2%'), 'abs >= 0.005 时应输出资金流贡献');

    const belowThreshold = buildAllocationTooltip({ ...row, flowAttnContribution: 0.004 }, true);
    assert.equal(belowThreshold.includes('资金流'), false, 'abs < 0.005 时应忽略噪声贡献');

    const v5Regime = makeInstitutionalV5Overview().regime!;
    const volTip = buildVolControlTooltip(v5Regime);
    assert.ok(volTip.includes('方向池 ×0.78 · 中性池 ×1.42'), '双池控波字段应写入控波 tooltip');

    const legacyVolTip = buildVolControlTooltip(makeInstitutionalV45Overview().regime!);
    assert.equal(legacyVolTip.includes('方向池'), false, '无双池字段时不输出双池文案');

    const crisisTip = buildCrisisBetaClampTooltip(v5Regime);
    assert.ok(crisisTip.includes('0.84'), '危机护盾 tooltip 应展示 corr72h');
    assert.ok(crisisTip.includes('×0.55'), '危机护盾 tooltip 应展示 crisisBetaClampScale');
  });
});

describe('V4PortfolioPanel SSR rendering (V5 4-sleeve, V4.5 3-sleeve, vs legacy v1)', () => {
  it('renders V5 4-sleeve cockpit with flow_attn pill/filter, Crisis Beta Clamp pill, and Dual-Pod vol tooltip', () => {
    const html = renderToStaticMarkup(
      createElement(V4PortfolioPanel, { overview: makeInstitutionalV5Overview() }),
    );
    assert.ok(html.includes('组合透视'));
    assert.ok(html.includes(`智能动态 · ≤${PORTFOLIO_QUANT_PROFILES.adaptive.maxGrossLeverage}x`));
    assert.ok(html.includes('危机贝塔护盾'), 'crisisBetaClampActive=true 应渲染危机贝塔护盾胶囊');
    assert.ok(html.includes('×0.55'));
    assert.ok(html.includes('0.84'), '危机贝塔护盾 tooltip 应含 corr72h');
    assert.ok(html.includes('方向池 ×0.78 · 中性池 ×1.42'), '组合控波卡 tooltip 应含双池控波明细');
    assert.ok(html.includes('24h 资金费分批 3.0'));
    assert.ok(html.includes('宏观趋势 3.0'));
    assert.ok(html.includes('5日横截面动量'));
    assert.ok(html.includes('资金流突破'));
    assert.ok(html.includes('>资金流<'), 'V5 载荷应渲染资金流筛选胶囊');
    assert.ok(html.includes('资金流 +8.5%'), '活跃 flowAttnContribution 应出现在标的悬停拆解中');

    const noCrisisHtml = renderToStaticMarkup(
      createElement(V4PortfolioPanel, {
        overview: makeInstitutionalV5Overview({
          regime: {
            ...makeInstitutionalV5Overview().regime!,
            crisisBetaClampActive: false,
            crisisBetaClampScale: 1,
          },
        }),
      }),
    );
    assert.equal(noCrisisHtml.includes('危机贝塔护盾'), false, 'crisisBetaClampActive=false 不得渲染护盾胶囊');
  });

  it('renders all 4 institutional blocks for V4.5 3-sleeve adaptive payload and hides flow_attn filter on legacy v2', () => {
    const html = renderToStaticMarkup(
      createElement(V4PortfolioPanel, { overview: makeInstitutionalV45Overview() }),
    );
    // Header & Block 1
    assert.ok(html.includes('组合透视'));
    assert.ok(html.includes('智能动态 · ≤2.2x'));
    assert.ok(html.includes('强趋势驱动'));
    assert.ok(html.includes('组合控波'));
    assert.ok(html.includes('回撤制动'));
    assert.ok(html.includes('智能挂单'));
    assert.ok(html.includes('省费 $9.75'));
    assert.equal(html.includes('危机贝塔护盾'), false);
    // Block 2 (3-row dense sleeve list + internal net offset + dynamic unlock)
    assert.ok(html.includes('资金费套利 2.0'));
    assert.ok(html.includes('宏观趋势 2.0'));
    assert.ok(html.includes('5日横截面动量'));
    assert.ok(html.includes('30d 成熟度 / 7d 中位量 ≥$10M'));
    assert.ok(html.includes('内部轧差免换手'));
    assert.ok(html.includes('$64.50'));
    assert.ok(html.includes('223 U'));
    assert.equal(html.includes('225 U'), false, '不得再硬编码 225 U');
    // Block 3 (funding carry bar)
    assert.ok(html.includes('持仓未结资金费'));
    assert.ok(html.includes('+$1.84'));
    assert.ok(html.includes('预估日收息 · 年化'));
    assert.ok(html.includes('+$0.62'));
    assert.ok(html.includes('已结累计资金费'));
    assert.ok(html.includes('+$12.46'));
    // Block 4 (dynamic csmom filter + margin-first 2-decimal amounts; flow_attn gracefully hidden on v2)
    assert.ok(html.includes('>动量<'));
    assert.equal(html.includes('>资金流<'), false, 'V4.5 v2 载荷不得显示资金流筛选按钮');
    assert.ok(html.includes('$92.00'));
    assert.ok(html.includes('+$11.45'));
  });

  it('falls back gracefully for legacy v1 payloads without regime, funding, execution, csmom, or flow_attn', () => {
    const html = renderToStaticMarkup(
      createElement(V4PortfolioPanel, { overview: makeLegacyV1Overview() }),
    );
    assert.ok(html.includes('组合透视'));
    assert.ok(html.includes('平衡 · ≤1.7x'));
    assert.equal(html.includes('组合控波'), false);
    assert.equal(html.includes('持仓未结资金费'), false);
    assert.equal(html.includes('>动量<'), false);
    assert.equal(html.includes('>资金流<'), false);
    assert.ok(html.includes('-15%'));
    assert.ok(html.includes('grid-cols-2'));
  });

  it('renders honest cold-upgrade unsampled regime & neutral zero-order execution tile without green $0.00', () => {
    const coldUpgradeV1 = makeLegacyV1Overview({
      engineVersion: 2,
      regime: undefined,
      execution: {
        makerFirstEnabled: true,
        totalOrders: 0,
        makerFills: 0,
        takerFallbacks: 0,
        makerFillRatePct: null,
        estimatedFeeSavedUsd: 0,
        lastRebalanceMakerPct: null,
      },
    });
    const html = renderToStaticMarkup(createElement(V4PortfolioPanel, { overview: coldUpgradeV1 }));
    assert.ok(html.includes('待首轮重算采样（v4.5）'), '未采样态应展示中性提示');
    assert.ok(html.includes('待采样'), '控波与制动在未采样态应显示待采样');
    assert.ok(html.includes('首轮换仓后统计'), '0 订单时智能挂单次行应显示首轮换仓后统计');
    assert.equal(html.includes('省费 $0.00'), false, '0 订单不得误显绿色省费 $0.00');
    assert.equal(html.includes('均衡复合增长'), false, '不得伪造均衡复合增长姿态');
  });

  it('renders live_wallet funding mode honestly without paper accrual copy', () => {
    const liveOverview = makeInstitutionalV45Overview({
      funding: {
        openAccruedFundingUsd: 0,
        realizedFundingUsd: 4.5,
        totalNetFundingUsd: 4.5,
        estimatedDailyFundingUsd: 0.35,
        estimatedAnnualizedCarryPct: 12.8,
        source: 'exact_history',
        settlementMode: 'live_wallet',
      },
    });
    const html = renderToStaticMarkup(createElement(V4PortfolioPanel, { overview: liveOverview }));
    assert.ok(html.includes('实盘资金费结算'));
    assert.ok(html.includes('每8h直入钱包'));
    assert.ok(html.includes('Binance / Gate'), '实盘资金费应附带直入钱包且防双计的提示');
    assert.equal(html.includes('持仓未结资金费'), false, '实盘模式不得误显模拟盘未结资金费标签');
    assert.equal(html.includes('平仓时统一结算入账'), false, '实盘模式不得误显平仓结算文案');
  });

  it('formats drawdown brake subline concisely without vertical % duplication and draws allocation bars by target weight', () => {
    assert.equal(
      formatDrawdownBrakeSubline({ drawdownBrakeState: 'normal', currentDrawdownPct: 0 }),
      '正常 · 无回撤',
    );
    assert.equal(
      formatDrawdownBrakeSubline({ drawdownBrakeState: 'normal', currentDrawdownPct: 3.4 }),
      '正常 · 回撤 -3.4%',
    );
    assert.equal(
      formatDrawdownBrakeSubline({ drawdownBrakeState: 'caution', currentDrawdownPct: 14.5 }),
      '减速 · 回撤 -14.5%',
    );
    assert.equal(
      formatDrawdownBrakeSubline({ drawdownBrakeState: 'defensive', currentDrawdownPct: 18.2 }),
      '深减 · 回撤 -18.2%',
    );
    assert.equal(
      formatDrawdownBrakeSubline({ drawdownBrakeState: 'circuit_breaker', currentDrawdownPct: 22.0 }),
      '熔断 · 回撤 -22.0%',
    );

    // 校验回撤制动卡片不再垂直重复 100% / 正常 100%
    const v45NoDd = makeInstitutionalV45Overview({
      regime: {
        ...makeInstitutionalV45Overview().regime!,
        currentDrawdownPct: 0,
        drawdownBrakeScale: 1,
        drawdownBrakeState: 'normal',
        drawdownBrakeLabel: '正常 100%',
      },
      allocations: [
        // 1) 待清仓（netWeight = 0，现有多仓）：严禁画 8% 色条
        makeAllocation({
          symbol: 'EXITUSDT',
          source: 'untracked',
          trendContribution: 0,
          carryContribution: 0,
          netWeight: 0,
          targetNotionalUsd: 0,
          currentNotionalUsd: 120,
          marginUsedUsd: 40,
          inDeadband: false,
        }),
        // 2) 反手待调仓（现有多仓 +120，目标权重翻空 -0.18）：色条必须随目标权重向左绘红条而非绿条
        makeAllocation({
          symbol: 'FLIPUSDT',
          source: 'trend',
          trendContribution: -0.18,
          carryContribution: 0,
          netWeight: -0.18,
          targetNotionalUsd: -180,
          currentNotionalUsd: 120,
          marginUsedUsd: 40,
          inDeadband: false,
        }),
      ],
    });
    const html = renderToStaticMarkup(createElement(V4PortfolioPanel, { overview: v45NoDd }));
    assert.ok(html.includes('正常 · 无回撤'));
    assert.equal(html.includes('>正常 100%<'), false, '制动次行不得再与主值 100% 垂直重复');

    // 提取 EXIT 与 FLIP 两行 HTML 分别断言权重条方向与 0% 空白
    const exitIdx = html.indexOf('>EXIT<');
    const flipIdx = html.indexOf('>FLIP<');
    assert.ok(exitIdx > 0 && flipIdx > exitIdx);
    const exitRowHtml = html.slice(exitIdx, flipIdx);
    const flipRowHtml = html.slice(flipIdx);
    assert.equal(exitRowHtml.includes('bg-up/85'), false, '待清仓 0% 不得绘制多头绿条');
    assert.equal(exitRowHtml.includes('bg-down/85'), false, '待清仓 0% 不得绘制空头红条');
    assert.equal(exitRowHtml.includes('width:8%'), false, '待清仓 0% 不得强行渲染 8% 色条');
    assert.ok(flipRowHtml.includes('bg-down/85'), '反手目标为负权重时必须绘制左红空条');
    assert.equal(flipRowHtml.includes('bg-up/85'), false, '反手目标为负权重时不得按旧多仓绘绿条');
  });
});

describe('4-tier V4 flagship adaptive vs strict 3-tier non-V4 isolation', () => {
  it('narrows adaptive safely for non-V4 modes and preserves adaptive for V4', () => {
    assert.equal(resolveEffectiveRiskProfile('adaptive', 'portfolio_quant'), 'adaptive');
    assert.equal(resolveEffectiveRiskProfile(null, 'portfolio_quant'), 'balanced');
    assert.equal(resolveEffectiveRiskProfile('adaptive', 'ai_managed'), 'balanced');
    assert.equal(resolveEffectiveRiskProfile('adaptive', 'quant'), 'balanced');

    assert.equal(normalizeRiskProfileForMode('adaptive', 'ai_managed'), 'balanced');
    assert.equal(normalizeRiskProfileForMode('adaptive', 'quant'), 'balanced');
    assert.equal(normalizeRiskProfileForMode('adaptive', 'portfolio_quant'), 'adaptive');
    assert.equal(normalizeRiskProfileForMode('conservative', 'ai_managed'), 'conservative');
  });

  it('builds 6 institutional comparison rows for V4 live confirm modal and 5 rows for non-V4', () => {
    const v4Rows = buildRiskConfirmComparisonRows('balanced', 'adaptive', 'portfolio_quant');
    assert.equal(v4Rows.length, 6);
    assert.deepEqual(
      v4Rows.map((r) => r.label),
      ['目标年化波动率', '动态杠杆上限', '平滑回撤制动', '单币敞口上限', '波动自适应止损', '日亏熔断 / 总回撤'],
    );
    assert.equal(v4Rows[0]?.prev, `${Math.round(PORTFOLIO_QUANT_PROFILES.balanced.targetPortAnnVol * 100)}%`);
    assert.equal(v4Rows[0]?.next, `${Math.round(PORTFOLIO_QUANT_PROFILES.adaptive.targetPortAnnVol * 100)}%`);
    assert.equal(v4Rows[1]?.prev, `≤ ${PORTFOLIO_QUANT_PROFILES.balanced.maxGrossLeverage}x`);
    assert.equal(v4Rows[1]?.next, `≤ ${PORTFOLIO_QUANT_PROFILES.adaptive.maxGrossLeverage}x`);
    assert.equal(
      v4Rows[4]?.next,
      `${PORTFOLIO_QUANT_PROFILES.adaptive.catastropheStopMinPct}%–${PORTFOLIO_QUANT_PROFILES.adaptive.catastropheStopMaxPct}%`,
    );

    const managedRows = buildRiskConfirmComparisonRows('balanced', 'aggressive', 'ai_managed');
    assert.equal(managedRows.length, 5);
    assert.equal(managedRows[0]?.label, '单笔风险上限');
  });

  it('renders 4-tier 2x2 cards & inline switcher for V4/V5 and strictly 3-tier for non-V4', () => {
    const v4Badge = renderToStaticMarkup(
      createElement(ManagedRiskBadge, { profile: 'adaptive', mode: 'portfolio_quant' }),
    );
    assert.ok(v4Badge.includes('智能动态'));
    assert.ok(v4Badge.includes(`≤${PORTFOLIO_QUANT_PROFILES.adaptive.maxGrossLeverage}x`));
    assert.ok(v4Badge.includes('indigo'));

    const v4Switcher = renderToStaticMarkup(
      createElement(ManagedRiskInlineSwitcher, {
        value: 'adaptive',
        mode: 'portfolio_quant',
        onChange: () => undefined,
      }),
    );
    assert.ok(v4Switcher.includes('智能动态'));
    assert.ok(v4Switcher.includes('稳健'));
    assert.ok(v4Switcher.includes('平衡'));
    assert.ok(v4Switcher.includes('进取'));
    assert.ok(v4Switcher.indexOf('智能动态') < v4Switcher.indexOf('稳健'));

    const managedSwitcher = renderToStaticMarkup(
      createElement(ManagedRiskInlineSwitcher, {
        value: 'balanced',
        mode: 'ai_managed',
        onChange: () => undefined,
      }),
    );
    assert.equal(managedSwitcher.includes('智能动态'), false, '非 V4 模式切换条不得出现智能动态');

    const v4Cards = renderToStaticMarkup(
      createElement(RiskProfileComparisonCards, {
        value: 'adaptive',
        mode: 'portfolio_quant',
        onChange: () => undefined,
      }),
    );
    assert.ok(v4Cards.includes('sm:grid-cols-2'), 'V4 卡片必须使用 2x2 网格');
    assert.ok(v4Cards.includes('智能动态 · 旗舰'));
    assert.ok(v4Cards.includes('旗舰推荐'));
    assert.ok(v4Cards.includes('四引擎双池控波'));
    assert.ok(v4Cards.includes(`≤ ${PORTFOLIO_QUANT_PROFILES.adaptive.maxGrossLeverage}x · ${PORTFOLIO_QUANT_PROFILES.adaptive.maxLeverage}×`));
    assert.ok(v4Cards.includes(`≤ ${PORTFOLIO_QUANT_PROFILES.conservative.maxGrossLeverage}x · ${PORTFOLIO_QUANT_PROFILES.conservative.maxLeverage}×`));

    const managedCards = renderToStaticMarkup(
      createElement(RiskProfileComparisonCards, {
        value: 'balanced',
        mode: 'ai_managed',
        onChange: () => undefined,
      }),
    );
    assert.ok(managedCards.includes('sm:grid-cols-3'), '非 V4 模式卡片必须维持 1x3 网格');
    assert.equal(managedCards.includes('智能动态'), false, '非 V4 模式卡片不得出现智能动态');
  });
});

describe('V4.5 mobile parity, accrued funding, and static guards', () => {
  it('ensures PositionsTable renders V4SourceBadge, 再平衡落袋, and accrued funding on BOTH desktop and mobile', () => {
    const src = readFileSync(new URL('./tables/PositionsTable.tsx', import.meta.url), 'utf8');
    const [desktop, mobile] = src.split('移动端响应式卡片视图');
    assert.ok(desktop && mobile, 'PositionsTable 应包含桌面端与移动端两段视图');

    assert.ok(desktop.includes('<V4SourceBadge'), '桌面端应渲染 V4SourceBadge');
    assert.ok(mobile.includes('<V4SourceBadge'), '移动端卡片必须同步渲染 V4SourceBadge');

    assert.ok(desktop.includes('再平衡落袋'), '桌面端应渲染「再平衡落袋」');
    assert.ok(mobile.includes('再平衡落袋'), '移动端卡片必须同步渲染「再平衡落袋」');

    assert.ok(desktop.includes('资 {fmtUsdSigned(accruedFunding, 2)}'), '桌面端应渲染未结资金费行');
    assert.ok(mobile.includes('资 {fmtUsdSigned(accruedFunding, 2)}'), '移动端卡片应渲染未结资金费行');
    assert.ok(
      src.includes('持仓期间累计未结资金费，平仓时统一结算入账，不重复计入'),
      '未结资金费必须携带防重复计账说明 tooltip',
    );
  });

  it('guards TraderPage V4.5 fixes and ensures zero hardcoded 225 U in V4PortfolioPanel', () => {
    const panelSrc = readFileSync(new URL('./V4PortfolioPanel.tsx', import.meta.url), 'utf8');
    assert.equal(panelSrc.includes('225 U'), false, 'V4PortfolioPanel 不得硬编码 225 U');

    const traderPageSrc = readFileSync(new URL('../pages/TraderPage.tsx', import.meta.url), 'utf8');
    assert.equal(
      traderPageSrc.includes('MANAGED_RISK_PROFILES[nextProfile]'),
      false,
      'TraderPage 热切档位不得再直接用 nextProfile 索引 3 档 MANAGED_RISK_PROFILES',
    );
    assert.ok(traderPageSrc.includes('PORTFOLIO_QUANT_BRAND_NAME'), 'TraderPage 次要信息栏应使用统一「量化组合」品牌常量');
    assert.ok(traderPageSrc.includes("label: '组合透视'"), 'TraderPage 右栏标签应精简为「组合透视」');
    assert.ok(traderPageSrc.includes('多头保证金占比'), 'TraderPage KPI 卡 #5 底栏必须为保证金优先');
    assert.ok(traderPageSrc.includes('资金流突破'), 'TraderPage 说明文案应同步升级至 V5 四引擎');
    assert.equal(traderPageSrc.includes('72h'), false, 'TraderPage 不得残留旧版 72h 资金费文案');

    const modalsSrc = readFileSync(new URL('./TraderModals.tsx', import.meta.url), 'utf8');
    assert.ok(modalsSrc.includes('资金流突破'), 'TraderModals 应包含 V5 四引擎文案');
    assert.equal(modalsSrc.includes('72h'), false, 'TraderModals 不得残留旧版 72h 资金费文案');

    const configModalSrc = readFileSync(new URL('./TraderConfigModal.tsx', import.meta.url), 'utf8');
    assert.ok(configModalSrc.includes('资金流突破'), 'TraderConfigModal 应包含 V5 四引擎文案');
    assert.equal(configModalSrc.includes('72h'), false, 'TraderConfigModal 不得残留旧版 72h 资金费文案');

    const modelDisplay = resolveTraderModelDisplay({ mode: 'portfolio_quant', aiModelId: null }, undefined);
    assert.equal(modelDisplay.kind, 'none');
    assert.equal(modelDisplay.name, '0 Token');
    assert.equal(modelDisplay.sub, '量化组合 · v5.1');
    assert.ok(modelDisplay.title.includes('5日横截面动量'));

    const aiDisplay = resolveTraderModelDisplay(
      { mode: 'portfolio_quant', aiModelId: 13, portfolioAiAssistEnabled: true },
      [
        {
          id: 13,
          label: 'magpie',
          model: 'workbuddy/deepseek-v4.1-flash',
          provider: 'custom',
          providerName: 'Magpie 网关',
        },
      ],
    );
    assert.equal(aiDisplay.kind, 'custom');
    assert.equal(aiDisplay.name, 'deepseek-v4.1-flash');
    assert.ok(aiDisplay.sub.includes('量化组合 · AI 协同'));
  });

  it('renders V4 AI Co-Pilot card and per-row badges ONLY when overview.aiOverlay.enabled is true', () => {
    const pureHtml = renderToStaticMarkup(
      createElement(V4PortfolioPanel, { overview: makeInstitutionalV45Overview() }),
    );
    assert.equal(pureHtml.includes('AI 投委协同'), false, '未开启 AI 协同时绝不渲染 AI 卡片');

    const withAiHtml = renderToStaticMarkup(
      createElement(V4PortfolioPanel, {
        overview: makeInstitutionalV45Overview({
          aiOverlay: {
            enabled: true,
            eventDefenseEnabled: true,
            modelLabel: 'workbuddy/deepseek-v4.1-flash',
            status: 'applied',
            portfolioRiskMultiplier: 0.9,
            marketRegimeVerdict: '宏观前适度控险',
            summary: 'CPI 前小幅压降风险乘数至 0.90x，剔除单币风险。',
            adjustments: [
              {
                symbol: 'ETHUSDT',
                action: 'boost',
                multiplier: 1.25,
                evidenceTag: 'regime_alignment',
                reason: '多引擎共振',
              },
            ],
            vetoCount: 0,
            cutCount: 0,
            boostCount: 1,
            latencyMs: 3200,
            promptTokens: 1200,
            completionTokens: 280,
            evaluatedAtMs: Date.now(),
            eventTriggered: false,
            error: null,
          },
          allocations: [
            makeAllocation({
              symbol: 'ETHUSDT',
              source: 'trend',
              aiAction: 'boost',
              aiReason: '多引擎共振',
            }),
          ],
        }),
      }),
    );
    assert.ok(withAiHtml.includes('AI 投委协同'));
    assert.ok(withAiHtml.includes('风险 ×0.90'));
    assert.ok(withAiHtml.includes('宏观前适度控险'));
    assert.ok(withAiHtml.includes('AI增权'));
  });

  it('Stage 2B: defaults minNotional ratio fallback to 0.25, resolves dynamic skipped-symbol unlock threshold, and renders deviations, 30d attribution, execution breakdown & AI history', () => {
    // 1) 缺省回落 0.25（修正旧版 0.45）
    const fallbackRatio = computeMinNotionalUnlockInfo({
      capitalTier: { tierLabel: '微型', carryK: 3, carryHoldRank: 6, maxPositions: 8, minNotionalCapUsd: 0 },
      metrics: {
        equityUsd: 100,
        longNotionalUsd: 0,
        shortNotionalUsd: 0,
        grossLeverage: 0,
        netExposureRatio: 0,
        trendNetWeight: 0,
        trendGrossWeight: 0,
        carryNetWeight: 0,
        carryGrossWeight: 0,
        openCount: 0,
        targetCount: 0,
      },
      skippedByMinNotional: ['BTCUSDT'],
    });
    assert.equal(fallbackRatio.capRatioPct, 25, '缺省 minNotionalCapUsd 回落比例必须为 25%');
    assert.equal(fallbackRatio.capUsd, 25);
    assert.equal(fallbackRatio.unlockEquityUsd, 400);

    // 2) 动态跳过币种门槛：仅跳过 ETHUSDT ($20) 时解锁门槛为 80 U，而非硬编码 $100 -> 400 U
    const ethOnly = computeMinNotionalUnlockInfo({
      capitalTier: { tierLabel: '微型', carryK: 3, carryHoldRank: 6, maxPositions: 8, minNotionalCapUsd: 15 },
      metrics: {
        equityUsd: 60,
        longNotionalUsd: 0,
        shortNotionalUsd: 0,
        grossLeverage: 0,
        netExposureRatio: 0,
        trendNetWeight: 0,
        trendGrossWeight: 0,
        carryNetWeight: 0,
        carryGrossWeight: 0,
        openCount: 0,
        targetCount: 0,
      },
      skippedByMinNotional: ['ETHUSDT'],
    });
    assert.equal(ethOnly.minThresholdUsd, 20);
    assert.equal(ethOnly.nextUnlockSymbol, 'ETHUSDT');
    assert.equal(ethOnly.unlockEquityUsd, 80);

    // 3) 未知 1 手步长币种不编造 $100 解锁门槛
    const unknownAlt = computeMinNotionalUnlockInfo({
      capitalTier: { tierLabel: '微型', carryK: 3, carryHoldRank: 6, maxPositions: 8, minNotionalCapUsd: 25 },
      metrics: {
        equityUsd: 100,
        longNotionalUsd: 0,
        shortNotionalUsd: 0,
        grossLeverage: 0,
        netExposureRatio: 0,
        trendNetWeight: 0,
        trendGrossWeight: 0,
        carryNetWeight: 0,
        carryGrossWeight: 0,
        openCount: 0,
        targetCount: 0,
      },
      skippedByMinNotional: ['CUSTOMALTUSDT'],
    });
    assert.equal(unknownAlt.unlockEquityUsd, null);

    // 4) SSR 全景渲染：有效风险预算 56/22/22%、偏离金额/百分比、30d 归因、执行拆解与 AI 历史
    const now = Date.now();
    const richV5 = makeInstitutionalV5Overview({
      effectiveBudgetShares: { carry: 0.42, trend: 0.25, csmom: 0.165, flow_attn: 0.165 },
      executionBreakdown: {
        urgentMarketOrders: 2,
        urgentMarketNotionalUsd: 320,
        driftCappedCount: 3,
        partialFillCount: 4,
        makerFullCount: 37,
        takerFallbackCount: 7,
      },
      sleeveAttribution: [
        {
          sleeveId: 'carry',
          label: '资金费套利 3.0',
          realizedGrossPnlUsd: 18.5,
          realizedNetPnlUsd: 24.2,
          fundingPnlUsd: 6.9,
          feeUsd: 1.2,
          feeToGrossPct: 6.5,
          turnoverUsd: 4200,
          dailyTurnoverRatio: 0.42,
          tradeCount: 12,
          windowDays: 30,
        },
        {
          sleeveId: 'trend',
          label: '宏观趋势 3.0',
          realizedGrossPnlUsd: -4.0,
          realizedNetPnlUsd: -4.8,
          fundingPnlUsd: -0.3,
          feeUsd: 0.5,
          feeToGrossPct: 12.5,
          turnoverUsd: 1500,
          dailyTurnoverRatio: 0.15,
          tradeCount: 5,
          windowDays: 30,
        },
      ],
      positionDeviations: [
        {
          symbol: 'SOLUSDT',
          source: 'multi',
          targetNotionalUsd: 280,
          currentNotionalUsd: 276,
          deviationUsd: -4,
          absDeviationUsd: 4,
          deviationPct: 1.4,
          inDeadband: true,
          status: 'aligned',
        },
      ],
      aiHistory: [
        {
          evaluatedAtMs: now - 3_600_000,
          evaluatedAt: new Date(now - 3_600_000).toISOString(),
          status: 'event_defense',
          eventTriggered: true,
          portfolioRiskMultiplier: 0.75,
          marketRegimeVerdict: 'CPI 防御',
          summary: '压降组合杠杆并否决异常波动币',
          vetoCount: 1,
          cutCount: 1,
          boostCount: 0,
          adjustments: [
            {
              symbol: 'DOGEUSDT',
              action: 'veto',
              multiplier: 0,
              evidenceTag: 'macro_event',
              reason: '高 Beta 回避',
            },
          ],
          counterfactualDeltaUsd: 12.4,
        },
      ],
    });
    const html = renderToStaticMarkup(createElement(V4PortfolioPanel, { overview: richV5 }));
    assert.ok(html.includes('有效风险预算'));
    assert.ok(html.includes('56/22/22%'));
    assert.ok(html.includes('执行拆解'));
    assert.ok(html.includes('滑点拦截'));
    assert.ok(html.includes('急市价'));
    assert.ok(html.includes('30d 引擎归因'));
    assert.ok(html.includes('+$24.20'));
    assert.ok(html.includes('AI 干预历史（近 1 条）'));
    assert.ok(html.includes('CPI 防御'));
    assert.ok(html.includes('反事实 +$12.40'));
    assert.ok(html.includes('偏离 -$4.00'));
    assert.ok(html.includes('1.4%'));
  });
});
