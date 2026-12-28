import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { V4AllocationOverviewItem, V4PortfolioOverview } from '@aq/shared';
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
  computeMinNotionalUnlockInfo,
  formatDrawdownBrakeSubline,
  hasCsmomSleeve,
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

describe('V4PortfolioPanel V4.5 multi-sleeve helpers', () => {
  it('defines badge metadata for all 6 V4SleeveSource values including csmom and multi', () => {
    const keys = Object.keys(SOURCE_META).sort();
    assert.deepEqual(keys, ['both', 'carry', 'csmom', 'multi', 'trend', 'untracked']);
    assert.equal(SOURCE_META.csmom.shortLabel, '动量');
    assert.ok(SOURCE_META.csmom.className.includes('teal'), 'csmom 徽章应使用 teal 青绿色');
    assert.equal(SOURCE_META.multi.shortLabel, '共振');
    assert.ok(SOURCE_META.multi.className.includes('emerald'), 'multi 徽章应使用 emerald 翡翠绿');
  });

  it('synthesizes 2 legacy sleeves for v1 payloads and preserves 3 enabled sleeves for V4.5', () => {
    const legacy = makeLegacyV1Overview();
    const legacySleeves = resolveEffectiveSleeves(legacy);
    assert.equal(legacySleeves.length, 2);
    assert.deepEqual(
      legacySleeves.map((s) => s.id),
      ['carry', 'trend'],
    );
    assert.equal(hasCsmomSleeve(legacy), false);

    const v45 = makeInstitutionalV45Overview();
    const v45Sleeves = resolveEffectiveSleeves(v45);
    assert.equal(v45Sleeves.length, 3);
    assert.deepEqual(
      v45Sleeves.map((s) => s.id),
      ['carry', 'trend', 'csmom'],
    );
    assert.equal(hasCsmomSleeve(v45), true);
  });

  it('filters multi-sleeve rows accurately by activeSleeves without cross-bleeding trend', () => {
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

  it('builds rich hover tooltip with 3-sleeve breakdown, adaptive stop %, and live accrued funding', () => {
    const row = makeInstitutionalV45Overview().allocations[0]!;
    const tip = buildAllocationTooltip(row, true);
    assert.ok(tip.includes('趋势 +14.0%'));
    assert.ok(tip.includes('资金费 +8.0%'));
    assert.ok(tip.includes('动量 +6.0%'));
    assert.ok(tip.includes('目标名义 +$280.00'));
    assert.ok(tip.includes('波动自适应止损 -19.5%'));
    assert.ok(tip.includes('未结资金费 +$0.74'));
    assert.ok(tip.includes('内部轧差免换手 $22.40'));
  });
});

describe('V4PortfolioPanel SSR rendering (V4.5 institutional vs legacy v1)', () => {
  it('renders all 4 institutional blocks for V4.5 3-sleeve adaptive payload', () => {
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
    // Block 4 (dynamic csmom filter + margin-first 2-decimal amounts)
    assert.ok(html.includes('>动量<'));
    assert.ok(html.includes('$92.00'));
    assert.ok(html.includes('+$11.45'));
  });

  it('falls back gracefully for legacy v1 payloads without regime, funding, execution, or csmom', () => {
    const html = renderToStaticMarkup(
      createElement(V4PortfolioPanel, { overview: makeLegacyV1Overview() }),
    );
    assert.ok(html.includes('组合透视'));
    assert.ok(html.includes('平衡 · ≤1.7x'));
    assert.equal(html.includes('组合控波'), false);
    assert.equal(html.includes('持仓未结资金费'), false);
    assert.equal(html.includes('>动量<'), false);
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
    assert.ok(html.includes('待首轮 V4.5 重算采样'), '未采样态应展示中性提示');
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
    assert.equal(v4Rows[0]?.prev, '32%');
    assert.equal(v4Rows[0]?.next, '40%');
    assert.equal(v4Rows[1]?.next, '≤ 2.2x');
    assert.equal(v4Rows[4]?.next, '16%–24%');

    const managedRows = buildRiskConfirmComparisonRows('balanced', 'aggressive', 'ai_managed');
    assert.equal(managedRows.length, 5);
    assert.equal(managedRows[0]?.label, '单笔风险上限');
  });

  it('renders 4-tier 2x2 cards & inline switcher for V4 and strictly 3-tier for non-V4', () => {
    const v4Badge = renderToStaticMarkup(
      createElement(ManagedRiskBadge, { profile: 'adaptive', mode: 'portfolio_quant' }),
    );
    assert.ok(v4Badge.includes('智能动态'));
    assert.ok(v4Badge.includes('≤2.2x'));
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
    assert.ok(v4Cards.includes('三引擎自动平衡'));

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
    assert.ok(traderPageSrc.includes('V4 机构组合'), 'TraderPage 次要信息栏应升级为「V4 机构组合」');
    assert.ok(traderPageSrc.includes("label: '组合透视'"), 'TraderPage 右栏标签应精简为「组合透视」');
    assert.ok(traderPageSrc.includes('多头保证金占比'), 'TraderPage KPI 卡 #5 底栏必须为保证金优先');

    const modelDisplay = resolveTraderModelDisplay({ mode: 'portfolio_quant', aiModelId: null }, undefined);
    assert.equal(modelDisplay.kind, 'none');
    assert.equal(modelDisplay.name, '0 Token');
    assert.equal(modelDisplay.sub, 'V4 机构组合');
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
    assert.ok(aiDisplay.sub.includes('V4 AI 协同'));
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
});
