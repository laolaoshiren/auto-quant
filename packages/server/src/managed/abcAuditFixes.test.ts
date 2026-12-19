/**
 * 智能托管 2.0 深度审计（ABC 全量修复）综合回归单测：
 * - BUG-1：`manager.ts` + `AutoTrader.start()` 重启后首轮前必须已载入 `agent_config_json`（不复活 drawdownGuard）
 * - BUG-2：`AgentRuntime.isEnabled()` 在 `disableLegacyStrategist` 为真时恒为 `false`，且保留 `allowTradeReview`
 * - BUG-3：`managedThesisStore.markClosedWithOutcome` 正确采用全回合加权 `realizedR`
 * - BUG-4：`evaluateTraderManagedReadiness` 不双计 `entry_fee` 且按独立持仓回合聚合分批成交
 * - BUG-5：`managedThesisStore.savePending` + `consumePending` 跨周期/重启保留初始论点与雷达 6 维评分
 * - BUG-8：`updateEntryPrice` 同步加仓均价、`computeAi500Attribution` 小样本不误把补余加回负向弱因子、Prompt 动态渲染校准阈值
 * - BUG-9：`managedNotesStore.upsert` 保留已有 `counterexamples` 不清零
 * - B1：R 倍数 + ATR 自适应保本与宽追踪止损（防 23s 扫保本 & 洗飞主升浪）
 * - B2：`RiskEngine` §9b 下限支持 `minRiskBudgetRatio: 0.35` 放行 50% 试仓底仓
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { defaultStrategyConfig, unboundedAiManagedConfig, type MarketSnapshot } from '@aq/shared';

import { getDb, initDb } from '../db/index.js';
import { shouldMoveStopToBreakeven } from '../risk/breakeven.js';
import { RiskEngine } from '../risk/engine.js';
import { computeAi500Attribution } from '../radar/attribution.js';
import {
  aiModels,
  traders as traderStore,
  trades as tradeStore,
} from '../store/repositories.js';
import { adaptClientChatResult } from '../trader/manager.js';
import { runManagedAgenticLoop } from './engine.js';
import { managedNotesStore } from './notes.js';
import { buildManagedSystemPrompt } from './prompt.js';
import { evaluateTraderManagedReadiness } from './readiness.js';
import {
  buildDefaultThesisBounds,
  evaluateThesisHardCheck,
  managedThesisStore,
} from './thesis.js';
import { computePositionTactics, formatPositionTacticsLines } from './tactics.js';
import type { Ai500Candidate } from '../radar/ai500.js';
import type { PositionView } from '@aq/shared';

initDb(':memory:');

function createManagedTrader(name: string) {
  const model = aiModels.create({
    label: `model-${name}`,
    provider: 'openai',
    model: 'gpt-test',
    apiKeyEnc: '',
    baseUrl: 'https://example.invalid/v1',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 0,
  });
  const trader = traderStore.create({
    name,
    mode: 'ai_managed',
    dryRun: false,
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 100,
    paperStartingBalance: 100,
  });
  return { trader, model };
}

test('★ BUG-1 源码不变量：manager.ts 构造 AutoTrader 必须传 effectiveConfig，且 AutoTrader.start 启守卫前同步持久化配置', () => {
  const managerSrc = readFileSync(new URL('../trader/manager.ts', import.meta.url), 'utf8');
  const autoTraderSrc = readFileSync(new URL('../trader/autoTrader.ts', import.meta.url), 'utf8');

  assert.match(
    managerSrc,
    /new AutoTrader\(\{\s*trader,\s*config:\s*effectiveConfig,/,
    'manager.ts 必须把解析过 agent_config_json 的 effectiveConfig 传入 AutoTrader',
  );
  const syncIdx = autoTraderSrc.indexOf('this.syncManagedConfigFromDb();');
  const guardIdx = autoTraderSrc.indexOf('this.startGuardWatch();');
  assert.ok(syncIdx > 0 && guardIdx > syncIdx, 'AutoTrader.start() 必须在 startGuardWatch() 之前调用 syncManagedConfigFromDb()');
});

test('★ BUG-2：manager.ts 已彻底移除旧 1.0 AgentRuntime，仅保留轻量平仓复盘器 createTradeReviewer', () => {
  const managerSrc = readFileSync(new URL('../trader/manager.ts', import.meta.url), 'utf8');
  assert.ok(!/AgentRuntime/.test(managerSrc), 'manager.ts 不得再依赖已退役的旧 1.0 AgentRuntime');
  assert.match(managerSrc, /createTradeReviewer\(/, 'manager.ts 必须保留 ai_managed 平仓复盘通道 createTradeReviewer');
  assert.match(managerSrc, /configOverride:\s*\(\)\s*=>\s*null/, 'ai_managed 不再经由旧 configOverride 后台覆盖配置');
});

test('★ BUG-4：readiness.ts 不得双计 entry_fee，且必须按独立持仓回合聚合分批成交行', () => {
  const { trader } = createManagedTrader('bug4-readiness');
  const openedAt = new Date(Date.now() - 3600_000).toISOString();
  const closedAt1 = new Date(Date.now() - 1800_000).toISOString();
  const closedAt2 = new Date(Date.now() - 600_000).toISOString();

  // 同一笔持仓分 2 批平仓：partial (+0.60, fee 0.05 = entry 0.02 + exit 0.03) + final (+0.40, fee 0.05 = entry 0.02 + exit 0.03)
  tradeStore.insert({
    traderId: trader.id,
    symbol: 'ZECUSDT',
    side: 'short',
    quantity: 0.05,
    entryPrice: 730,
    exitPrice: 718,
    leverage: 10,
    grossPnl: 0.6,
    entryFee: 0.02,
    exitFee: 0.03,
    fundingFee: 0,
    closeReason: 'manual_partial',
    openedAt,
    closedAt: closedAt1,
    source: 'bot',
  });
  tradeStore.insert({
    traderId: trader.id,
    symbol: 'ZECUSDT',
    side: 'short',
    quantity: 0.05,
    entryPrice: 730,
    exitPrice: 722,
    leverage: 10,
    grossPnl: 0.4,
    entryFee: 0.02,
    exitFee: 0.03,
    fundingFee: 0.01,
    closeReason: 'stop_loss',
    openedAt,
    closedAt: closedAt2,
    source: 'bot',
  });

  const report = evaluateTraderManagedReadiness(trader.id, 24);
  assert.equal(report.metrics.closedTrades, 1, '同一 symbol+openedAt 的 2 条拆分行必须聚合为 1 笔独立回合');
  assert.equal(report.metrics.wins, 1);
  assert.equal(report.metrics.totalFees, 0.1, 'totalFees 必须为 0.10（不能再把 0.04 entry_fee 双计成 0.14）');
  assert.equal(report.metrics.totalNetPnl, 0.91);
});

test('★ BUG-5 & BUG-3B & BUG-8A：限价挂单论点持久化跨重启不丢 + 加仓同步均价 + 分批平仓加权 realizedR', () => {
  const { trader } = createManagedTrader('bug5-thesis');
  const dims = { trend: 18, breakout: 17, oiFlow: 13, takerFlow: 12, funding: 11, alphaPosition: 10 };

  managedThesisStore.savePending({
    traderId: trader.id,
    symbol: 'SSVUSDT',
    side: 'long',
    entryPrice: 2.5,
    initialStopLoss: 2.4,
    entryBasis: '放量突破回踩',
    addTrigger: '+1R 放量站稳 2.65 加仓',
    reduceTarget: '+2R 2.70 首减 35%',
    invalidation: '15m 收盘破 2.40',
    timeStopHours: 8,
    minProgressR: 0.4,
    maxAdverseExcursionPct: 3.5,
    entryRadarScore: 81,
    entryOiUsd: 12_000_000,
    entryTakerBuyRatio: 0.62,
    entryDimensions: dims,
    entryTier: 'strong',
  });

  // pending 论点不应混入 active 列表
  assert.equal(managedThesisStore.getActive(trader.id, 'SSVUSDT'), null);

  // 跨周期/重启成交消费 pending 草稿
  const pending = managedThesisStore.consumePending(trader.id, 'SSVUSDT');
  assert.ok(pending, '必须成功读出持久化的 pending 论点草稿');
  assert.equal(pending.addTrigger, '+1R 放量站稳 2.65 加仓');
  assert.equal(pending.entryRadarScore, 81);
  assert.deepEqual(pending.entryDimensions, dims);
  assert.equal(pending.entryTier, 'strong');

  // 转正后加仓更新加权均价
  managedThesisStore.upsertActive({
    traderId: trader.id,
    symbol: 'SSVUSDT',
    side: 'long',
    entryPrice: 2.5,
    initialStopLoss: 2.4,
    entryBasis: pending.entryBasis,
    addTrigger: pending.addTrigger,
    entryRadarScore: pending.entryRadarScore,
    entryDimensions: pending.entryDimensions,
    entryTier: pending.entryTier,
  });
  managedThesisStore.updateEntryPrice(trader.id, 'SSVUSDT', 2.55);
  assert.equal(managedThesisStore.getActive(trader.id, 'SSVUSDT')?.entryPrice, 2.55);

  // 分批平仓传入全回合加权 realizedR
  managedThesisStore.markClosedWithOutcome(trader.id, 'SSVUSDT', {
    tradeId: 999,
    netPnl: 1.8,
    exitPrice: 2.6,
    closeReason: 'stop_loss',
    realizedR: 1.92,
  });

  // 回归：限价挂单留空 MAE 时，consumePending → upsertActive 不得把 SQLite NULL 透传成禁用灾难 MAE
  managedThesisStore.savePending({
    traderId: trader.id,
    symbol: 'SENTUSDT',
    side: 'long',
    entryPrice: 0.0257,
    initialStopLoss: 0.0248,
    entryBasis: '留空 MAE 走默认灾难线',
  });
  const pendingNoMae = managedThesisStore.consumePending(trader.id, 'SENTUSDT');
  assert.ok(pendingNoMae);
  assert.equal(pendingNoMae.maxAdverseExcursionPct, null);
  const activeWithDefaultMae = managedThesisStore.upsertActive({
    traderId: trader.id,
    symbol: 'SENTUSDT',
    side: 'long',
    entryPrice: 0.0257,
    initialStopLoss: 0.0248,
    entryBasis: pendingNoMae.entryBasis,
    maxAdverseExcursionPct: pendingNoMae.maxAdverseExcursionPct ?? undefined,
  });
  assert.equal(
    activeWithDefaultMae.maxAdverseExcursionPct,
    8.0,
    '限价单留空 MAE 成交转正后必须回落默认灾难 MAE 8.0%，不得被 NULL 置空',
  );
  const autoTraderSrc = readFileSync(new URL('../trader/autoTrader.ts', import.meta.url), 'utf8');
  assert.ok(
    autoTraderSrc.includes('persistedPending?.maxAdverseExcursionPct ?? undefined'),
    'autoTrader.ts 透传 pending MAE 时必须将 SQLite null 转为 undefined',
  );
  const closedRow = getDb().get<{ realized_r: number; realized_net_pnl: number }>(
    `SELECT realized_r, realized_net_pnl FROM managed_theses WHERE trader_id = ? AND symbol = 'SSVUSDT' AND status = 'closed' ORDER BY id DESC LIMIT 1`,
    trader.id,
  );
  assert.equal(closedRow?.realized_r, 1.92, '应采用全回合加权 realizedR 而非仅尾仓单价');
});

test('★ BUG-9A：managedNotesStore.upsertNote 未显式传 counterexamples 时必须保留历史反例计数', () => {
  const { trader } = createManagedTrader('bug9-notes');
  managedNotesStore.upsertNote({
    traderId: trader.id,
    symbol: 'INITUSDT',
    note: '首轮观察',
    triggerCondition: '15m 放量站上 0.145 且量比 > 1.8x',
    bias: 'long',
    confidence: 75,
  });
  const afterCe = managedNotesStore.recordCounterexample(trader.id, 'INITUSDT');
  assert.equal(afterCe.counterexamples, 1);

  // 下一轮 LLM 例行更新笔记文案，不传 counterexamples
  const updated = managedNotesStore.upsertNote({
    traderId: trader.id,
    symbol: 'INITUSDT',
    note: '二次修订观察',
    triggerCondition: '15m 放量站上 0.148 且量比 > 1.8x',
    bias: 'long',
    confidence: 72,
  });
  assert.equal(updated.ok, true);
  if (updated.ok) {
    assert.equal(updated.note.counterexamples, 1, '例行 upsert 不得把已有 counterexamples 清零');
  }
});

test('★ BUG-8B/8C：Prompt 动态展示校准阈值 + 归因小样本补余不倒加回负向弱因子', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const sysPrompt = buildManagedSystemPrompt({
    traderName: 'test',
    cycleNumber: 10,
    now: new Date(),
    config: cfg,
    account: { equity: 100, availableBalance: 100, marginUsed: 0, unrealizedPnl: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [],
    radarLeaderboard: [],
    btcBenchmarkLine: null,
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
    calibration: { strongThreshold: 78, watchThreshold: 67 },
  });
  assert.match(sysPrompt, /强关注 ≥ 78 \/ 观察 67–77/);
  assert.match(sysPrompt, /\+1\.50?R 且价格走幅 ≥ 1\.5%/, '进取档 Prompt 必须如实披露 +1.5R 保本守卫');
  assert.match(sysPrompt, /3\.5%/, '进取档 Prompt 必须披露 3.5% 单笔风险预算');
  assert.match(sysPrompt, /9\.0%/, '进取档 Prompt 必须披露 9.0% 同向相关性上限');
  assert.match(sysPrompt, /仅存在普通未成交限价挂单时请保持默认 15 分钟节拍/);

  // 构造 breakout 明显负相关的达标样本（52 笔 ≥ 50），验证 breakout 权重确实下调而不是被补余抵消成 0
  const samples = Array.from({ length: 52 }, (_, i) => {
    const win = i < 28;
    return {
      tradeId: i + 1,
      symbol: `COIN${i}USDT`,
      side: 'long' as const,
      entryScore: win ? 79 : 74,
      entryTier: (win ? 'strong' : 'watch') as 'strong' | 'watch',
      dimensions: {
        trend: win ? 18 : 12,
        breakout: win ? 6 : 19, // 明显负相关
        oiFlow: win ? 14 : 9,
        takerFlow: win ? 12 : 9,
        funding: 10,
        alphaPosition: 10,
      },
      netPnl: win ? 1.2 : -0.8,
      realizedR: win ? 1.5 : -1.0,
      closeReason: win ? 'take_profit' : 'stop_loss',
      closedAt: new Date(Date.now() - i * 60_000).toISOString(),
    };
  });
  const attr = computeAi500Attribution(samples);
  assert.equal(attr.applied, true);
  assert.ok(
    attr.weights.breakout < 18,
    `明显负相关的 breakout 权重应下调（实际 ${attr.weights.breakout}）`,
  );
  const weightSum = Object.values(attr.weights).reduce((a: number, b: number) => a + b, 0);
  assert.equal(weightSum, 100);
});

test('★ B1：ai_managed R 倍数 + ATR 自适应保本与宽追踪，彻底防 23s 扫保本与洗飞主升浪', () => {
  // 场景 1：10x 下涨 +0.5%（ROE +5%，但仅 0.17R，远不足 1R/1.5%）→ 严禁提前移保本
  const tooEarly = shouldMoveStopToBreakeven({
    side: 'long',
    entryPrice: 2.71,
    currentStop: 2.615,
    initialStopLoss: 2.615,
    markPrice: 2.724,
    unrealizedPnlPercent: 5.16,
    triggerPercent: 5,
    trailPercent: 2.5,
    breakevenTriggerR: 1.0,
    minBreakevenPriceMovePct: 1.5,
    breakevenFeeBufferPct: 0.12,
    trailTriggerR: 1.5,
    atr15mPct: 3.0,
    trailAtrMultiplier: 2.0,
  });
  assert.equal(tooEarly.move, false, '0.15R / +0.5% 涨幅不应触发保本（避免 23 秒扫保本）');

  // 场景 2：涨到 +1.1R 且价格走幅 +3.8%（≥1.5%，<1.5R）→ 移至含 +0.12% 费率缓冲的保本位，尚未开启紧追踪
  const hitBe = shouldMoveStopToBreakeven({
    side: 'long',
    entryPrice: 2.71,
    currentStop: 2.615,
    initialStopLoss: 2.615,
    markPrice: 2.815,
    unrealizedPnlPercent: 38.7,
    triggerPercent: 5,
    trailPercent: 2.5,
    breakevenTriggerR: 1.0,
    minBreakevenPriceMovePct: 1.5,
    breakevenFeeBufferPct: 0.12,
    trailTriggerR: 1.5,
    atr15mPct: 3.0,
    trailAtrMultiplier: 2.0,
  });
  assert.equal(hitBe.move, true);
  assert.ok(
    hitBe.newStop !== null && Math.abs(hitBe.newStop - 2.71 * 1.0012) < 1e-6,
    `保本位应含 +0.12% 费率缓冲（预期 ${(2.71 * 1.0012).toFixed(6)}，实际 ${hitBe.newStop}）`,
  );

  // 场景 3：主升浪到 +2.8R（现价 2.98，ATR15m=3.0% → 2.0×ATR=6.0% 宽追踪 → 止损 2.98 × 0.94 = 2.8012）
  const hitTrail = shouldMoveStopToBreakeven({
    side: 'long',
    entryPrice: 2.71,
    currentStop: 2.713252,
    initialStopLoss: 2.615,
    markPrice: 2.98,
    unrealizedPnlPercent: 99.6,
    triggerPercent: 5,
    trailPercent: 2.5,
    breakevenTriggerR: 1.0,
    minBreakevenPriceMovePct: 1.5,
    breakevenFeeBufferPct: 0.12,
    trailTriggerR: 1.5,
    atr15mPct: 3.0,
    trailAtrMultiplier: 2.0,
  });
  assert.equal(hitTrail.move, true);
  assert.ok(
    hitTrail.newStop !== null && Math.abs(hitTrail.newStop - 2.98 * 0.94) < 1e-6,
    `3% ATR 山寨应按 6.0% 宽距追踪（预期 ${(2.98 * 0.94).toFixed(6)}，实际 ${hitTrail.newStop}）`,
  );
});

test('★ B2：RiskEngine §9b 固定策略下遵守 minRiskBudgetRatio；ai_managed（managedGuard 存在）跳过 §9b 防误杀窄止损主流单', () => {
  const prevFlag = process.env.AQ_ENFORCE_RISK_BUDGET;
  process.env.AQ_ENFORCE_RISK_BUDGET = 'true';
  try {
    const engine = new RiskEngine();
    const baseCfg = unboundedAiManagedConfig('aggressive');
    const config = {
      ...baseCfg,
      riskControl: { ...baseCfg.riskControl, riskPerTradePercent: 2.0 }, // 显式 2% 测试固定口径 0.5 vs 0.35
    };
    const decision = {
      symbol: 'SSVUSDT',
      action: 'open_long' as const,
      leverage: 5,
      // 止损距离 4% → 名义 $24 对应风险 $0.96（预算 $2.00 的 48%）
      positionSizeUsd: 24,
      stopLoss: 2.4,
      takeProfit: 3.0,
      confidence: 80,
      riskUsd: 0.96,
      reasoning: '50% 试仓底仓',
      reducePercent: null,
      reduceQuantity: null,
      setupScore: 80,
      setupScoreBasis: '',
      adjustments: [],
    };
    const snap = {
      symbol: 'SSVUSDT',
      isMajor: false,
      price: 2.5,
      priceChangePercent24h: 8,
      high24h: 2.6,
      low24h: 2.2,
      volume24h: 1_000_000,
      quoteVolume24h: 20_000_000,
      primary: { timeframe: '15m' as const, klines: [], indicators: {} },
      timeframes: [],
      derivatives: { fundingRate: 0, openInterest: null, openInterestUsd: null, openInterestChangePercent: {} },
      quant: null,
      sources: ['ai500_radar'],
    } as unknown as MarketSnapshot;
    const baseEnv = {
      config,
      account: { equity: 100, availableBalance: 100, marginUsed: 0, positionCount: 0 },
      positions: new Map(),
      snapshots: new Map<string, MarketSnapshot>([['SSVUSDT', snap]]),
      minNotionalOf: () => 5,
      quantityFor: (_s: string, notional: number, price: number) => Math.floor((notional / price) * 100) / 100,
      entriesThisCycle: 0,
      entriesLastHour: 0,
    };

    const strictVerdict = engine.review([decision], baseEnv);
    assert.equal(strictVerdict.approved.length, 0, '无 managedGuard 时默认 0.5 下限应拒绝 48% 风险仓位');

    const ratioVerdict = engine.review([decision], {
      ...baseEnv,
      minRiskBudgetRatio: 0.35,
    });
    assert.equal(ratioVerdict.approved.length, 1, '0.35 下限应放行 48% 试仓底仓');

    // 智能托管 2.0（传入 managedGuard）+ 进取档 5.5% 预算：即使窄止损风险仅占预算 15%，也跳过 §9b 避免误杀主流顺势单
    const managedNarrowVerdict = engine.review(
      [
        {
          ...decision,
          positionSizeUsd: 24,
          stopLoss: 2.45, // 2% SL → risk $0.48（仅占 $5.50 的 8.7%）
        },
      ],
      {
        ...baseEnv,
        config: baseCfg, // riskPerTradePercent = 5.5%
        managedGuard: {
          radarBySymbol: new Map([['SSVUSDT', { score: 80, tier: 'strong' }]]),
          strongThreshold: 75,
        },
      },
    );
    assert.equal(
      managedNarrowVerdict.approved.length,
      1,
      `ai_managed 应跳过 §9b 硬拒，避免误杀窄止损单: ${managedNarrowVerdict.rejected[0]?.reason}`,
    );
  } finally {
    if (prevFlag === undefined) delete process.env.AQ_ENFORCE_RISK_BUDGET;
    else process.env.AQ_ENFORCE_RISK_BUDGET = prevFlag;
  }
});

test('★ 持仓生命周期四大硬伤拆除：tactics(移除 radarScoreDelta / 解耦 isTailRunner 与加仓 / 进取 0.85R) & thesis(灾难 MAE / 36h·20h / updateOnAdd)', () => {
  // 1) thesis 默认边界：主流 36h / 山寨 20h，MAE = max(slDistPct * 1.5, 8.0) 不抢跑止损
  const t0 = Date.UTC(2026, 10, 29, 0, 0, 0);
  const btcBounds = buildDefaultThesisBounds({ symbol: 'BTCUSDT', entryPrice: 60000, stopLoss: 58800, nowMs: t0 }); // 2% SL
  assert.equal((Date.parse(btcBounds.timeStopAt) - t0) / 3600_000, 36, '主流默认时间止损应为 36h');
  assert.equal(btcBounds.maxAdverseExcursionPct, 8.0, '2% SL 时默认 MAE 应为 8.0% 灾难兜底线而非 1.9% 抢跑');

  const altBounds = buildDefaultThesisBounds({ symbol: 'SOLUSDT', entryPrice: 100, stopLoss: 94, nowMs: t0 }); // 6% SL
  assert.equal((Date.parse(altBounds.timeStopAt) - t0) / 3600_000, 20, '山寨默认时间止损应为 20h');
  assert.equal(altBounds.maxAdverseExcursionPct, 9.0, '6% SL 时默认 MAE 应为 6% * 1.5 = 9.0%');

  // 2) thesis.updateOnAdd：严禁把新 1R 缩小至低于原 origRisk；加宽风险侧同步更新，收紧或保本侧保持平移原 origRisk
  const { trader } = createManagedTrader('lifecycle-add');
  managedThesisStore.upsertActive({
    traderId: trader.id,
    symbol: 'SOLUSDT',
    side: 'long',
    entryPrice: 100,
    initialStopLoss: 96, // origRisk = 4
    entryBasis: '突破',
  });
  // 加仓后新止损 99 虽在风险侧（candidateRisk=3），但严禁小于 origRisk=4 → 锚定 102 - 4 = 98
  managedThesisStore.updateOnAdd(trader.id, 'SOLUSDT', 102, 99);
  let active = managedThesisStore.getActive(trader.id, 'SOLUSDT')!;
  assert.equal(active.entryPrice, 102);
  assert.equal(active.initialStopLoss, 98, '风险侧合并止损不得把 1R 从 4 缩小为 3，必须锚定 102 - 4 = 98');

  // 若新止损在风险侧且更宽（candidateRisk=5 > origRisk=4），按 max(4, 5)=5 更新为 97
  managedThesisStore.updateOnAdd(trader.id, 'SOLUSDT', 102, 97);
  active = managedThesisStore.getActive(trader.id, 'SOLUSDT')!;
  assert.equal(active.initialStopLoss, 97, '风险侧更宽止损应同步扩大 1R 至 5');

  // 再次零风险金字塔加仓并移损至保本盈利侧（104.2 > 均价 104）→ 保留当前 1R=5 基准，平移至 99 避免 R 分母塌缩
  managedThesisStore.updateOnAdd(trader.id, 'SOLUSDT', 104, 104.2);
  active = managedThesisStore.getActive(trader.id, 'SOLUSDT')!;
  assert.equal(active.entryPrice, 104);
  assert.equal(active.initialStopLoss, 99, '保本侧止损应平移原 1R=5 风险单元，避免 |entry-sl| 塌缩至 0.2');

  // 3) tactics：AI500 评分暴跌 -22（防追高扣分）但资金流健康 → isFading 必须为 false！
  const smallPos: PositionView = {
    id: 10,
    traderId: trader.id,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 0.16,
    entryPrice: 100,
    markPrice: 103.5, // +0.875R (SL=96 → 1R=4)
    leverage: 10,
    liquidationPrice: 91,
    unrealizedPnl: 0.56,
    unrealizedPnlPercent: 35,
    peakPnlPercent: 35,
    marginUsed: 1.6,
    notional: 16.56, // < 2.2 * 12 = 26.4 → 尾仓区，但绝不能封杀加仓！
    stopLoss: 96,
    takeProfit: 112,
    openedAt: new Date(t0).toISOString(),
    openReasoning: 'breakout',
  };
  const healthyRadar = {
    symbol: 'SOLUSDT',
    score: 58, // 相对入场 80 暴跌 -22 分（防追高扣分），但方向仍为 long、OI 增长、Taker 强劲
    tier: 'skip',
    bias: 'long',
    tags: [],
    dimensions: { trend: 16, breakout: 10, oiFlow: 12, takerFlow: 10, funding: 5, alphaPosition: 5 },
    metrics: {
      price: 103.5,
      quoteVolume24h: 300_000_000,
      changePercent24h: 6,
      openInterestUsd: 105_000_000,
      oiChange1hPct: 2,
      oiChange4hPct: 5,
      fundingRate: 0.0001,
      takerBuyRatio1h: 0.6,
      atr15mPct: 1.2,
      distEma20Atr: 2.3,
      relativeStrength4hPct: 3,
      volumeRatio15m: 1.5,
    },
  } as unknown as Ai500Candidate;
  const thesisSnap = {
    ...active,
    entryPrice: 100,
    initialStopLoss: 96,
    entryRadarScore: 80,
    entryOiUsd: 100_000_000,
    entryTakerBuyRatio: 0.58,
  };

  // 止血 A：+0.875R（< 1.5R）不得过早触发无风险加仓，避免在 1m 尖顶追买把止损塞进噪音区
  const earlyTactics = computePositionTactics({
    position: smallPos,
    thesis: thesisSnap,
    radar: healthyRadar,
    atr15m: 1.2,
    minNotionalUsd: 12,
    partialCloseCount: 0,
    riskProfile: 'aggressive',
  });
  assert.equal(earlyTactics.decay.radarScoreDelta, -22);
  assert.equal(earlyTactics.decay.isFading, false, 'radarScoreDelta <= -15 不得再触发 isFading');
  assert.equal(earlyTactics.canPartialReduce, false, '小仓 < 2.2*minNotional 仍限制碎片减仓');
  assert.equal(earlyTactics.isTailRunner, true);
  assert.equal(earlyTactics.pyramid50.canZeroRiskPyramid, false, '未达进取档 +1.0R 前不得亮出可无风险加仓');

  // 达到 +1.6R 且合并止损缓冲 ≥ 1.2×ATR15m 时，isTailRunner 仍不封杀顺势加仓
  const strongPos = { ...smallPos, markPrice: 106.4 }; // +1.6R → mergedEntry≈102.13, buffer≈4.14 (3.45×ATR >= 1.2)
  const aggTactics = computePositionTactics({
    position: strongPos,
    thesis: thesisSnap,
    radar: healthyRadar,
    atr15m: 1.2,
    minNotionalUsd: 12,
    partialCloseCount: 0,
    riskProfile: 'aggressive',
  });
  assert.equal(aggTactics.pyramid50.canZeroRiskPyramid, true, 'isTailRunner 绝不能封杀加仓，+1.6R 且缓冲 ≥ 1.2×ATR 必须允许无风险加仓');
  assert.equal(aggTactics.stage, 'pyramid_ready');
  assert.match(formatPositionTacticsLines(aggTactics, thesisSnap).join('\n'), /★可无风险加仓/);

  // 即使 +1.6R，若 ATR 过大导致合并止损缓冲 < 1.0×ATR15m（进取档地板），也必须拦截加仓
  const tightAtrTactics = computePositionTactics({
    position: strongPos,
    thesis: thesisSnap,
    radar: healthyRadar,
    atr15m: 4.5, // buffer ≈ 4.14 / 4.5 = 0.92×ATR < 1.0
    minNotionalUsd: 12,
    partialCloseCount: 0,
    riskProfile: 'aggressive',
  });
  assert.equal(tightAtrTactics.pyramid50.canZeroRiskPyramid, false, '合并保本止损缓冲 < 1.0×ATR15m 时必须禁止无风险加仓');

  // 进取档 8h 死鱼可换仓标记 + +0.9R 动能衰减提前落袋引导
  const deadFishPos = {
    ...smallPos,
    markPrice: 100.4, // +0.1R
    openedAt: new Date(Date.now() - 9 * 3600_000).toISOString(),
  };
  const deadFishTactics = computePositionTactics({
    position: deadFishPos,
    thesis: thesisSnap,
    radar: healthyRadar,
    atr15m: 1.2,
    riskProfile: 'aggressive',
  });
  assert.equal(deadFishTactics.isDeadFish, true, '进取档持仓 ≥ 8h 且停留在 -0.25R~+0.35R 应标记死鱼可换仓');
  assert.match(formatPositionTacticsLines(deadFishTactics, thesisSnap).join('\n'), /死鱼可换仓/);

  const fadeLockPos = {
    ...smallPos,
    notional: 60,
    markPrice: 104.0, // +1.0R
    unrealizedPnlPercent: 28,
    openedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  };
  const fadeRadar = {
    ...healthyRadar,
    metrics: { ...healthyRadar.metrics, openInterestUsd: 90_000_000 },
  } as unknown as Ai500Candidate;
  const fadeLockTactics = computePositionTactics({
    position: fadeLockPos,
    thesis: thesisSnap,
    radar: fadeRadar,
    atr15m: 1.2,
    minNotionalUsd: 12,
    partialCloseCount: 0,
    riskProfile: 'aggressive',
  });
  assert.equal(fadeLockTactics.stage, 'scale_out_lock', '进取档 +1.0R 出现真实衰减时应开放锁利减仓');
  assert.equal(fadeLockTactics.isDeadFish, false);

  // 4) 真实资金流反转（OI 流出 -6% 或顺向 Taker 骤降 -16pp）必须触发 isFading
  const oiOutflowRadar = {
    ...healthyRadar,
    metrics: { ...healthyRadar.metrics, openInterestUsd: 93_000_000 },
  } as unknown as Ai500Candidate;
  const fadingByOi = computePositionTactics({
    position: strongPos,
    thesis: thesisSnap,
    radar: oiOutflowRadar,
    atr15m: 1.2,
    riskProfile: 'aggressive',
  });
  assert.equal(fadingByOi.decay.isFading, true, 'OI 显著净流出 -7% 必须触发真实衰减');
  assert.equal(fadingByOi.pyramid50.canZeroRiskPyramid, false);
});

test('★ P1-2 回归（ADAUSDT #106）：updateOnAdd 绝不把 1R 塌缩 4×（entry 0.148→0.149378, SL 0.1461→0.1489）', () => {
  const { trader } = createManagedTrader('p1-2-ada-106');
  managedThesisStore.upsertActive({
    traderId: trader.id,
    symbol: 'ADAUSDT',
    side: 'long',
    entryPrice: 0.148,
    initialStopLoss: 0.1461, // origRisk = 0.0019 (1.28%)
    entryBasis: 'ADA 突破起爆',
  });

  // 精确复现线上 #106：加仓后均价升至 0.149378，合并止损微落均价下方 0.32%（0.1489，≥ 0.2%）
  managedThesisStore.updateOnAdd(trader.id, 'ADAUSDT', 0.149378, 0.1489);
  const afterAdd = managedThesisStore.getActive(trader.id, 'ADAUSDT')!;
  const riskUnit = Math.abs(afterAdd.entryPrice - afterAdd.initialStopLoss);
  assert.ok(
    riskUnit >= 0.0019 - 1e-9,
    `加仓后 1R 必须 ≥ 原风险单元 0.0019，实际 ${riskUnit.toFixed(6)}`,
  );

  // 价格较新均价上涨 +1.93% → currentR 应为 ~1.52R，绝不可因分母塌缩虚高至 6.0R
  const markPlus193 = afterAdd.entryPrice * 1.0193;
  const verdict = evaluateThesisHardCheck(afterAdd, { markPrice: markPlus193 });
  assert.ok(
    verdict.currentR >= 1.4 && verdict.currentR <= 1.65,
    `涨 +1.93% 时 currentR 应保持 ~1.5R，实际 ${verdict.currentR}R`,
  );

  // 对称验证空单：origRisk=0.0020，加仓后新止损微落均价上方 0.35% → 1R 同样不得塌缩
  managedThesisStore.upsertActive({
    traderId: trader.id,
    symbol: 'DOGEUSDT',
    side: 'short',
    entryPrice: 0.2,
    initialStopLoss: 0.202,
    entryBasis: '空头顺势',
  });
  managedThesisStore.updateOnAdd(trader.id, 'DOGEUSDT', 0.198, 0.1987);
  const shortAfter = managedThesisStore.getActive(trader.id, 'DOGEUSDT')!;
  const shortRisk = Math.abs(shortAfter.initialStopLoss - shortAfter.entryPrice);
  assert.ok(shortRisk >= 0.002 - 1e-9, `空单加仓后 1R 不得塌缩，实际 ${shortRisk}`);
});

test('★ P1-9 回归：timeStopHours 锚定开仓时间杜绝无限续命 + MAE 强制下限 max(1.25×SL, 5.0%)', () => {
  const { trader } = createManagedTrader('p1-9-thesis-bounds');
  const openMs = Date.UTC(2026, 11, 1, 0, 0, 0);

  // 1) 山寨币开仓：默认 20h 时间止损（open + 20h）与 8% MAE（SL 2%）
  const createdAlt = managedThesisStore.upsertActive({
    traderId: trader.id,
    symbol: 'SOLUSDT',
    side: 'long',
    entryPrice: 150,
    initialStopLoss: 147, // slDistPct = 2.0% → maeFloor = max(2.5%, 5.0%) = 5.0%
    entryBasis: '山寨突破',
    nowMs: openMs,
  });
  const origDeadlineMs = Date.parse(createdAlt.timeStopAt!);
  assert.equal(origDeadlineMs, openMs + 20 * 3600_000);

  // 2) 开仓 15 小时后，模型反复调用 update_thesis(time_stop_hours=20 / 24) 试图从 nowMs 续命，
  //    并试图把 MAE 手动设紧到 0.4% 抢跑止损
  const laterMs = openMs + 15 * 3600_000;
  const renewed = managedThesisStore.upsertActive({
    traderId: trader.id,
    symbol: 'SOLUSDT',
    side: 'long',
    entryPrice: 150,
    initialStopLoss: 147,
    timeStopHours: 24,
    maxAdverseExcursionPct: 0.4,
    nowMs: laterMs,
  });
  assert.equal(
    Date.parse(renewed.timeStopAt!),
    origDeadlineMs,
    '反复传 time_stop_hours 不得延后既有截止时间（绝不可按 nowMs + 24h 续命）',
  );
  assert.equal(
    renewed.maxAdverseExcursionPct,
    5.0,
    '手动传 0.4% MAE 必须强制钳至下限 max(1.25×2%, 5.0%) = 5.0%',
  );

  // 3) 仅允许收紧：传 time_stop_hours=12（锚定开仓 openMs + 12h < 原 20h）允许收紧
  const tightened = managedThesisStore.upsertActive({
    traderId: trader.id,
    symbol: 'SOLUSDT',
    side: 'long',
    entryPrice: 150,
    initialStopLoss: 147,
    timeStopHours: 12,
    nowMs: laterMs,
  });
  assert.equal(
    Date.parse(tightened.timeStopAt!),
    openMs + 12 * 3600_000,
    '锚定开仓时间的收紧操作（12h < 20h）应正常生效',
  );

  // 4) 宽止损场景（SL 6%）→ MAE 下限为 6% × 1.25 = 7.5%；主流币无既有截止时间上限 48h
  const wideSlBtc = managedThesisStore.upsertActive({
    traderId: trader.id,
    symbol: 'BTCUSDT',
    side: 'long',
    entryPrice: 100_000,
    initialStopLoss: 94_000, // slDistPct = 6.0% → floor = 7.5%
    timeStopHours: 72, // 超过主流 48h 上限 → 钳回 48h
    maxAdverseExcursionPct: 4.0, // 低于 7.5% 下限 → 钳至 7.5%
    nowMs: openMs,
  });
  assert.equal(
    Date.parse(wideSlBtc.timeStopAt!),
    openMs + 48 * 3600_000,
    '主流币时间止损上限必须钳制在 48h',
  );
  assert.equal(
    wideSlBtc.maxAdverseExcursionPct,
    7.5,
    '6% SL 时手动传 4.0% MAE 必须钳至 6% × 1.25 = 7.5%',
  );
});

test('★ Stage 2 Track 1 生产链路闭环：manager.ts 透传 reasoningContent / thinkingBlocks 到 managed/engine.ts 多轮重放', async () => {
  const { trader } = createManagedTrader('stage2-llm-passthrough');

  // 1) adaptClientChatResult 原样透传 reasoningContent、thinkingBlocks、toolCalls(含 thoughtSignature)、ttftMs
  const adapted = adaptClientChatResult({
    text: '',
    finishReason: 'tool_calls',
    model: 'deepseek-reasoner',
    latencyMs: 320,
    ttftMs: 95,
    raw: {},
    usage: {
      promptTokens: 1200,
      completionTokens: 280,
      totalTokens: 1480,
      cachedTokens: 800,
      reasoningTokens: 180,
    },
    toolCalls: [
      { id: 'call_plan_1', name: 'plan', arguments: '{"market_regime":"多头"}', thoughtSignature: 'sig_gem_1' },
    ],
    reasoningContent: 'DeepSeek 多轮思考草稿：先看 BTC 4h 趋势再查 SOL 结构',
    thinkingBlocks: [{ type: 'thinking', thinking: 'Anthropic signed block', signature: 'sig_anth_1' }],
  });

  assert.equal(adapted.reasoningContent, 'DeepSeek 多轮思考草稿：先看 BTC 4h 趋势再查 SOL 结构');
  assert.deepEqual(adapted.thinkingBlocks, [
    { type: 'thinking', thinking: 'Anthropic signed block', signature: 'sig_anth_1' },
  ]);
  assert.equal(adapted.toolCalls?.[0]?.thoughtSignature, 'sig_gem_1');
  assert.equal(adapted.ttftMs, 95);

  // 2) 源码不变量：manager.ts chat 包装走 adaptClientChatResult，DecisionModel.chat 声明 reasoningContent / thinkingBlocks / ToolChoice（已抽离至 traderHelpers.ts 并由 autoTrader.ts re-export）
  const managerSrc = readFileSync(new URL('../trader/manager.ts', import.meta.url), 'utf8');
  const autoTraderSrc = readFileSync(new URL('../trader/autoTrader.ts', import.meta.url), 'utf8');
  const traderHelpersSrc = readFileSync(new URL('../trader/traderHelpers.ts', import.meta.url), 'utf8');
  assert.match(managerSrc, /return adaptClientChatResult\(result\);/);
  assert.match(autoTraderSrc, /type DecisionModel,/);
  assert.match(traderHelpersSrc, /reasoningContent\?: string;/);
  assert.match(traderHelpersSrc, /thinkingBlocks\?: unknown\[\];/);
  assert.match(traderHelpersSrc, /toolChoice\?: ToolChoice;/);

  // 3) 多轮工具调用闭环验证：Round 1 返回 reasoningContent + thinkingBlocks，Round 2 收到的 messages 原样回传
  let callNum = 0;
  let capturedRound2Messages: Array<Record<string, unknown>> = [];
  const res = await runManagedAgenticLoop({
    traderId: trader.id,
    model: {
      chat: async (messages) => {
        callNum += 1;
        if (callNum === 1) {
          return adaptClientChatResult({
            text: '',
            finishReason: 'tool_calls',
            model: 'deepseek-reasoner',
            latencyMs: 50,
            raw: {},
            usage: { promptTokens: 500, completionTokens: 100, totalTokens: 600, cachedTokens: 300, reasoningTokens: 60 },
            toolCalls: [{ id: 'tc_1', name: 'plan', arguments: '{"market_regime":"震荡偏多"}' }],
            reasoningContent: '第1轮深度推理内容',
            thinkingBlocks: [{ type: 'thinking', thinking: 'block-1', signature: 'sig-1' }],
          });
        }
        capturedRound2Messages = messages.map((m) => ({ ...m }));
        return adaptClientChatResult({
          text: '',
          finishReason: 'tool_calls',
          model: 'deepseek-reasoner',
          latencyMs: 40,
          raw: {},
          usage: { promptTokens: 650, completionTokens: 80, totalTokens: 730, cachedTokens: 450, reasoningTokens: 40 },
          toolCalls: [
            {
              id: 'tc_2',
              name: 'finalize',
              arguments: JSON.stringify({
                summary: '观望',
                decisions: [{ symbol: 'SOLUSDT', action: 'wait', confidence: 70, reasoning: '等待确认' }],
              }),
            },
          ],
        });
      },
    },
    baseMessages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'snapshot' },
    ],
    openPositions: [],
    candidateSymbols: ['SOLUSDT'],
  });

  assert.equal(res.usedFinalizeTool, true);
  const assistantTurn = capturedRound2Messages.find((m) => m['role'] === 'assistant');
  assert.ok(assistantTurn, '第 2 轮必须包含第 1 轮 assistant 工具消息');
  assert.equal(assistantTurn['reasoningContent'], '第1轮深度推理内容', 'reasoningContent 必须原样透传回第 2 轮');
  assert.deepEqual(
    assistantTurn['thinkingBlocks'],
    [{ type: 'thinking', thinking: 'block-1', signature: 'sig-1' }],
    'thinkingBlocks 必须原样透传回第 2 轮',
  );
});

test('★★★ #153 P1 #2：tactics.ts 与 thesis.ts 对齐 1% 名义 1R 兜底，保本或移盈止损绝不令 currentR 归零或暴胀', () => {
  const mkPos = (stopLoss: number): PositionView => ({
    id: 501,
    traderId: 1,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 10,
    entryPrice: 100,
    markPrice: 104,
    leverage: 5,
    liquidationPrice: 80,
    unrealizedPnl: 40,
    unrealizedPnlPercent: 20,
    peakPnlPercent: 20,
    marginUsed: 200,
    notional: 1040,
    stopLoss,
    takeProfit: 120,
    openedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, 0)).toISOString(),
    openReasoning: 'test',
  });

  // 1) 缺失 thesis 且止损刚移至保本位（stopLoss === entryPrice）时，currentR 不得归 0，须按 1% 名义 1R 计为 +4.0R
  const beTactics = computePositionTactics({
    position: mkPos(100),
    thesis: null,
    radar: null,
    atr15m: 1.0,
  });
  assert.equal(beTactics.currentR, 4);

  // 2) 止损已上移至盈利侧极其贴近入场（100.05 = 0.05%），不得出现 favorableMove/0.05 = +80R 暴胀！
  const profitSideTactics = computePositionTactics({
    position: mkPos(100.05),
    thesis: null,
    radar: null,
    atr15m: 1.0,
  });
  assert.equal(profitSideTactics.currentR, 4, '移盈止损不得缩小 1R 分母引发 +80R/+500R 暴胀');

  // 3) thesis.ts 同口径：profit-side initialStopLoss 时时间止损评估也用 1% 名义 1R 而非微小差值暴胀
  const nowMs = Date.UTC(2026, 11, 1, 15, 0, 0);
  const hc = evaluateThesisHardCheck(
    {
      symbol: 'SOLUSDT',
      side: 'long',
      entryPrice: 100,
      initialStopLoss: 100.05,
      timeStopAt: new Date(nowMs - 60_000).toISOString(),
      minProgressR: 5.0, // +4.0R < 5.0R → 若错把 +80R 当进展会漏掉时间止损！
      maxAdverseExcursionPct: 5,
      peakR: 4,
      worstAdversePct: 0,
    },
    { markPrice: 104, nowMs },
  );
  assert.equal(hc.currentR, 4);
  assert.equal(hc.shouldClose, true, '时间止损不得因盈利侧极小止损差导致的 R 暴胀而漏平');
});

test('★★★ #153 P2 #3：managedNotesStore.upsertNote 方向反转（long <-> short）自动清零旧反例计数，同向仍保留', () => {
  const { trader } = createManagedTrader('note-flip-reset');
  const t0 = Date.UTC(2026, 11, 2, 8, 0, 0);

  managedNotesStore.upsertNote({
    traderId: trader.id,
    symbol: 'BTCUSDT',
    note: '做多观察',
    triggerCondition: '突破 96000',
    bias: 'long',
    confidence: 80,
    nowMs: t0,
  });
  managedNotesStore.recordCounterexample(trader.id, 'BTCUSDT', '上方受阻回落', t0 + 60_000);
  assert.equal(managedNotesStore.getNote(trader.id, 'BTCUSDT')?.counterexamples, 1);

  // 同向修改文案（long -> long）：必须继续保留 counterexamples = 1（BUG-9A）
  const sameDir = managedNotesStore.upsertNote({
    traderId: trader.id,
    symbol: 'BTCUSDT',
    note: '维持多头观察但上调条件',
    triggerCondition: '站稳 96500',
    bias: 'long',
    confidence: 78,
    nowMs: t0 + 120_000,
  });
  assert.equal(sameDir.ok, true);
  if (sameDir.ok) assert.equal(sameDir.note.counterexamples, 1);

  // 方向反转（long -> short）：旧方向证伪计数必须清零
  const flipped = managedNotesStore.upsertNote({
    traderId: trader.id,
    symbol: 'BTCUSDT',
    note: '转为看空假设',
    triggerCondition: '跌破 94000 做空',
    bias: 'short',
    confidence: 82,
    nowMs: t0 + 180_000,
  });
  assert.equal(flipped.ok, true);
  if (flipped.ok) {
    assert.equal(flipped.note.counterexamples, 0, 'long <-> short 方向反转必须自动清零旧方向反例');
    assert.equal(flipped.note.effectiveWeight, 1);
  }
});

test('★★★ P1：tactics.ts 暴露 effectiveAddStop 并在面板行统一渲染，与止损棘轮 / breakevenBufferAtr / guidance 零矛盾', () => {
  // 多头 entry=100, mark=110 (+2.5R), currentSl 已由追踪棘轮上移至 106（严于合并保本价 ~103.46）
  const pos: PositionView = {
    id: 701,
    traderId: 1,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 10,
    entryPrice: 100,
    markPrice: 110,
    leverage: 5,
    liquidationPrice: 80,
    unrealizedPnl: 100,
    unrealizedPnlPercent: 50,
    peakPnlPercent: 50,
    marginUsed: 200,
    notional: 1100,
    stopLoss: 106,
    takeProfit: 125,
    openedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, 0)).toISOString(),
    openReasoning: 'test',
  };
  const thesis = {
    entryPrice: 100,
    initialStopLoss: 96,
    peakR: 2.5,
    entryRadarScore: 80,
    entryOiUsd: 100_000_000,
    entryTakerBuyRatio: 0.58,
    timeStopAt: null,
    minProgressR: 0.3,
    maxAdverseExcursionPct: 5,
    entryBasis: '突破',
    addTrigger: null,
    reduceTarget: null,
    invalidation: null,
  } as unknown as Parameters<typeof computePositionTactics>[0]['thesis'];

  const tactics = computePositionTactics({
    position: pos,
    thesis,
    radar: null,
    atr15m: 2.0,
    partialCloseCount: 0,
  });

  // mergedEntry = (100 + 55)/1.5 = 103.333..., zeroRiskBreakevenStop ≈ 103.457, effectiveAddStop = max(106, 103.457) = 106
  assert.ok(tactics.pyramid50.zeroRiskBreakevenStop < 104);
  assert.equal(tactics.pyramid50.effectiveAddStop, 106, '止损已上移至 106 时 effectiveAddStop 必须服从棘轮 106');
  assert.equal(tactics.pyramid50.breakevenBufferAtr, 2, '缓冲应按 (110 - 106) / 2 = 2×ATR 计算');

  const rendered = formatPositionTacticsLines(tactics, thesis).join('\n');
  assert.match(rendered, /保本SL 106\b/, '战术面板必须渲染 effectiveAddStop (106) 而非已被棘轮超越的 zeroRiskBreakevenStop');
});

test('★★★ MMT #1244 回归：二次加仓距上次未满 45m 或未顺向推进 ≥max(2.0%, 1.5×ATR15m) 时关闭 ★可无风险加仓', () => {
  const nowMs = Date.UTC(2026, 11, 18, 16, 34, 0);
  const pos = {
    id: 1,
    traderId: 21,
    symbol: 'MMTUSDT',
    side: 'long' as const,
    quantity: 364,
    entryPrice: 0.14382,
    markPrice: 0.1508,
    leverage: 8,
    liquidationPrice: 0.13,
    unrealizedPnl: 2.54,
    unrealizedPnlPercent: 37,
    peakPnlPercent: 40,
    marginUsed: 6.86,
    notional: 54.89,
    stopLoss: 0.1439,
    takeProfit: 0.1676,
    openedAt: new Date(nowMs - 6 * 3600_000).toISOString(),
    openReasoning: 'test',
  };
  const thesis = {
    entryPrice: 0.1404,
    initialStopLoss: 0.1335,
    peakR: 1.5,
    entryRadarScore: 80,
    entryOiUsd: 100_000_000,
    entryTakerBuyRatio: 0.56,
    timeStopAt: null,
    minProgressR: 0.3,
    maxAdverseExcursionPct: 5,
    entryBasis: '突破',
    addTrigger: null,
    reduceTarget: null,
    invalidation: null,
  } as unknown as Parameters<typeof computePositionTactics>[0]['thesis'];

  // 1) 未满 45m（仅 11m）→ 不可再提示无风险加仓
  const tooSoon = computePositionTactics({
    position: pos,
    thesis,
    radar: null,
    atr15m: 0.0027, // ~1.8%
    addCount: 1,
    lastAddPrice: 0.1507,
    lastAddAtMs: nowMs - 11 * 60_000,
    riskProfile: 'aggressive',
    nowMs,
  });
  assert.equal(tooSoon.pyramid50.canZeroRiskPyramid, false, '距上次加仓未满 45m 必须关闭 ★可无风险加仓');

  // 2) 满 60m 但原地踏步（0.1515 vs 0.1507 = +0.53% < 2.7%）→ 仍不可提示无风险加仓
  const flatPrice = computePositionTactics({
    position: { ...pos, markPrice: 0.1515 },
    thesis,
    radar: null,
    atr15m: 0.0027,
    addCount: 1,
    lastAddPrice: 0.1507,
    lastAddAtMs: nowMs - 60 * 60_000,
    riskProfile: 'aggressive',
    nowMs,
  });
  assert.equal(flatPrice.pyramid50.canZeroRiskPyramid, false, '价格未顺向推进 ≥max(2.0%, 1.5×ATR15m) 必须关闭 ★可无风险加仓');

  // 3) 满 60m 且已顺向推进至 0.1575（+4.51% ≥ 2.7%）→ 正常亮灯允许第 2 次滚仓
  const advanced = computePositionTactics({
    position: { ...pos, markPrice: 0.1575 },
    thesis,
    radar: null,
    atr15m: 0.0027,
    addCount: 1,
    lastAddPrice: 0.1507,
    lastAddAtMs: nowMs - 60 * 60_000,
    riskProfile: 'aggressive',
    nowMs,
  });
  assert.equal(advanced.pyramid50.canZeroRiskPyramid, true, '隔开 ≥45m 且顺向推进充足时应允许第 2 次滚仓');
});
