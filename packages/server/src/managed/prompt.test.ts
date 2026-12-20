/**
 * M2.4 单元测试 & 端到端集成测试：
 *   1. `buildManagedPrompts` 严格 ≤ 30,000 字符硬红线（常规 5 标的 + 极端 10 持仓压测）
 *   2. 输出包含黄金三周期（4h/15m/1m）、AI500 六维拆解、筹码结构、清算磁吸、15m Δ 与前缀缓存拆分
 *   3. 端到端接入 `AutoTrader`（`mode: 'ai_managed'`）：动态全市场雷达选币 → 精简 Prompt → 风控开仓 → 次轮产出真实 15m Δ
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import {
  unboundedAiManagedConfig,
  type Kline,
  type MarketSnapshot,
  type StrategyConfig,
} from '@aq/shared';

import { SymbolRegistry } from '../binance/symbols.js';
import type { BinanceExchangeInfo } from '../binance/types.js';
import { closeDb, getDb, initDb } from '../db/index.js';
import type { MarketPort } from '../market/port.js';
import type { MarketDataService } from '../market/service.js';
import { scoreAi500Symbol, type RadarUniverseRow } from '../radar/ai500.js';
import { computeRadarDelta, RadarDeltaTracker } from '../radar/deltaTracker.js';
import { computeVolumeProfile } from '../radar/volumeProfile.js';
import {
  aiModels,
  decisions as decisionStore,
  traders,
} from '../store/repositories.js';
import { AutoTrader, type DecisionModel } from '../trader/autoTrader.js';
import type { BrokerPort } from '../trader/brokerPort.js';
import {
  computeDirectionalWallHeadroom,
  runManagedRadarCycle,
  toAi500DerivativesFlow,
} from './cycle.js';
import { managedNotesStore } from './notes.js';
import { isNoteTriggerCandidateEligible } from './noteTrigger.js';
import {
  buildManagedPrompts,
  computeMinLegalOrderNotional,
  formatPocStopGuardHint,
  formatTailChaseHints,
  MANAGED_PROMPT_CHAR_LIMIT,
  type ManagedSymbolDossier,
} from './prompt.js';
import { managedRadarStore } from './radarStore.js';

function makeSeries(
  count: number,
  startPrice: number,
  stepPct: number,
  intervalMs: number,
  quoteVol = 2_000_000,
  takerBuyRatio = 0.6,
): Kline[] {
  const out: Kline[] = [];
  const base = Date.UTC(2026, 10, 24, 0, 0, 0);
  let p = startPrice;
  for (let i = 0; i < count; i += 1) {
    const o = p;
    const c = o * (1 + stepPct);
    const h = Math.max(o, c) * 1.003;
    const l = Math.min(o, c) * 0.997;
    const v = quoteVol / c;
    out.push({
      openTime: base + i * intervalMs,
      closeTime: base + (i + 1) * intervalMs - 1,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: v,
      quoteVolume: quoteVol,
      trades: 80,
      takerBuyBase: v * takerBuyRatio,
      takerBuyQuote: quoteVol * takerBuyRatio,
    });
    p = c;
  }
  return out;
}

function makeDossier(symbol: string, price: number, isHeld: boolean): ManagedSymbolDossier {
  const k15 = makeSeries(96, price * 0.95, 0.0006, 15 * 60_000, 3_000_000, 0.61);
  const k4h = makeSeries(40, price * 0.85, 0.004, 4 * 3600_000, 30_000_000, 0.59);
  const k1m = makeSeries(30, price * 0.996, 0.00015, 60_000, 300_000, 0.58);
  const radar = scoreAi500Symbol({
    symbol,
    price,
    quoteVolume24h: 600_000_000,
    changePercent24h: 6.5,
    fundingRate: -0.00015,
    klines15m: k15,
    klines4h: k4h,
    openInterestUsd: 240_000_000,
    oiChange1hPct: 2.8,
    oiChange4hPct: 5.4,
    btcReturn1hPct: 0.2,
    btcReturn4hPct: 0.4,
  });
  const vp = computeVolumeProfile(k15, price);
  const delta = computeRadarDelta(
    {
      symbol,
      timestampMs: Date.UTC(2026, 10, 24, 12, 0, 0),
      score: Math.max(50, radar.score - 6),
      bias: radar.bias,
      price: price * 0.99,
      openInterestUsd: 230_000_000,
      takerBuyRatio1h: 0.55,
      pocOffsetPct: (vp?.pocOffsetPct ?? 0) + 0.4,
    },
    {
      symbol,
      timestampMs: Date.UTC(2026, 10, 24, 12, 15, 0),
      score: radar.score,
      bias: radar.bias,
      price,
      openInterestUsd: 240_000_000,
      takerBuyRatio1h: radar.metrics.takerBuyRatio1h,
      pocOffsetPct: vp?.pocOffsetPct ?? null,
    },
  );
  return {
    symbol,
    isHeld,
    radar,
    volumeProfile: vp,
    delta,
    klines: { '4h': k4h.slice(-30), '15m': k15.slice(-30), '1m': k1m.slice(-30) },
    minNotionalUsd: 5,
    maxLeverage: 10,
  };
}

test('★ M2.4 常规 4 候选 + 1 持仓与极端 10 持仓压测均严格满足 User Prompt ≤ 30,000 字符', () => {
  const cfg = unboundedAiManagedConfig();
  const baseDossiers = [
    makeDossier('SOLUSDT', 150, true),
    makeDossier('ETHUSDT', 3200, false),
    makeDossier('AVAXUSDT', 42, false),
    makeDossier('SUIUSDT', 3.4, false),
    makeDossier('LINKUSDT', 18.5, false),
  ];

  const normal = buildManagedPrompts({
    traderName: 'ai-managed-2',
    cycleNumber: 12,
    now: new Date('2026-11-24T12:15:00Z'),
    config: cfg,
    account: { equity: 1000, availableBalance: 850, unrealizedPnl: 12.5, marginUsed: 150, positionCount: 1 },
    positions: [],
    pendingEntries: [],
    dossiers: baseDossiers,
    radarLeaderboard: baseDossiers.map((d) => d.radar),
    btcBenchmarkLine: 'BTCUSDT 68500.0 · 1h +0.3% · 4h +0.8% · 24h +1.5%',
    cycleIntervalMinutes: 15,
    roundTripCostPercent: 0.1,
    memory: {
      performance: {
        windowHours: 24,
        totalTrades: 2,
        wins: 1,
        losses: 1,
        grossPnl: 19.7,
        totalFees: 1.2,
        totalFunding: 0,
        netPnl: 18.5,
        avgWin: 23.7,
        avgLoss: 5.2,
        realizedPayoffRatio: 4.56,
        roundTripFeeRate: 0.001,
        byCloseReason: [],
        idleCycles: 0,
      },
      recentCloses: [],
      throttle: { entriesThisHour: 0, maxEntriesPerHour: 10, minutesSinceLastExit: null, reentryCooldownMinutes: 0 },
      recentRejections: [],
      lessons: [
        { symbol: 'SOLUSDT', closeReason: 'stop_loss', netPnl: -5.2, lesson: 'SOL 放量突破前高时 15m 回踩 POC 胜率更高' },
      ],
    },
  });

  assert.ok(
    normal.userPrompt.length <= MANAGED_PROMPT_CHAR_LIMIT,
    `常规 Prompt 必须 ≤ ${MANAGED_PROMPT_CHAR_LIMIT}，实际 ${normal.userPrompt.length}`,
  );
  assert.ok(normal.userPrompt.length > 4000, '应包含完整多周期结构化数据，而非空壳');
  assert.ok(normal.stablePrompt.length > 0 && normal.volatilePrompt.length > 0, '必须拆分为稳定段与变动段以命中前缀缓存');
  assert.match(normal.userPrompt, /AI500/);
  assert.match(normal.userPrompt, /POC /);
  assert.match(normal.userPrompt, /环比Δ\(15m前\)/);
  assert.match(normal.userPrompt, /\[4h ×/);
  assert.match(normal.userPrompt, /\[15m ×/);
  assert.match(normal.userPrompt, /\[1m ×/);

  // 极端压测：10 个持仓 + 5 个候选，自动逐级压缩，绝对不能超 30,000 字符
  const heavyDossiers = Array.from({ length: 15 }, (_, i) =>
    makeDossier(`SYM${i}USDT`, 10 + i * 3, i < 10),
  );
  const heavy = buildManagedPrompts({
    traderName: 'ai-managed-stress',
    cycleNumber: 99,
    now: new Date('2026-11-24T12:30:00Z'),
    config: cfg,
    account: { equity: 10000, availableBalance: 2000, unrealizedPnl: 220, marginUsed: 8000, positionCount: 10 },
    positions: [],
    pendingEntries: [],
    dossiers: heavyDossiers,
    radarLeaderboard: heavyDossiers.map((d) => d.radar),
    btcBenchmarkLine: 'BTCUSDT 68500.0',
    cycleIntervalMinutes: 15,
  });
  assert.ok(
    heavy.userPrompt.length <= MANAGED_PROMPT_CHAR_LIMIT,
    `15 标的极端压测必须 ≤ ${MANAGED_PROMPT_CHAR_LIMIT}，实际 ${heavy.userPrompt.length}`,
  );
  assert.ok(heavy.stats.compactionLevel >= 1, '极端场景应自动触发压缩档位');
});

test('★ ai_managed 2.0 屏蔽旧 1.0 遗留 entryStandards 注入，并内置强突破 50% 底仓与 4h/日线级 TP 锚定纪律', () => {
  const cfg = unboundedAiManagedConfig();
  cfg.promptSections.entryStandards = '不许把入场平移到现价；绝不许提交半额单；违第③条';
  const bundle = buildManagedPrompts({
    traderName: 'breakout-check',
    cycleNumber: 78,
    now: new Date('2026-11-26T00:00:00Z'),
    config: cfg,
    account: { equity: 51, availableBalance: 51, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [makeDossier('MMTUSDT', 0.305, false)],
    radarLeaderboard: [],
    btcBenchmarkLine: null,
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
  });

  assert.doesNotMatch(bundle.systemPrompt, /不许把入场平移到现价/);
  assert.doesNotMatch(bundle.systemPrompt, /绝不许提交半额单/);
  assert.doesNotMatch(bundle.systemPrompt, /策略补充备忘/);
  assert.match(bundle.systemPrompt, /按 100% 单笔风险预算一次打齐/);
  assert.match(bundle.systemPrompt, /全面禁止挂被动 `limit` 限价单新开仓/);
  assert.match(bundle.systemPrompt, /盈利达 \*\*≥ 1\.5R\*\*/);
  assert.match(bundle.systemPrompt, /保留 ≥ 1\.2×ATR15m 呼吸空间/);
  assert.match(bundle.systemPrompt, /进入该宽幅追踪区后由机械守卫接管止损，严禁再用 `adjust_protection` 将止损手动收紧至回撤地板以内/);
  assert.match(bundle.systemPrompt, /撤旧远价挂单严禁原地重挂/);
  assert.match(bundle.systemPrompt, /4h\/日线级前高前低/);
  assert.match(bundle.systemPrompt, /平衡档标准 2% \/ 同向 5\.5%/);
  assert.match(bundle.systemPrompt, /自动平滑缩容单笔与同向预算至 80%\/65%/);
  assert.match(bundle.systemPrompt, /顺势赢单交由 30s 机械保本\/锁利\/宽追踪奔跑吃满 3R–5R/);
  assert.doesNotMatch(bundle.systemPrompt, /高观望纪律.*最优决策/);
  assert.ok(bundle.systemPrompt.length <= 2_800, `系统提示词应 ≤ 2,800 字，实际 ${bundle.systemPrompt.length}`);
});

test('★ P1.2 Prompt 瘦身 + 衍生品强平与大户流 + 近期绩效自省单行渲染且严守 ≤ 30,000 字符', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const dossier = makeDossier('SOLUSDT', 150, false);
  const derivativesFlowBySymbol = new Map([
    [
      'SOLUSDT',
      {
        symbol: 'SOLUSDT',
        liquidations: {
          symbol: 'SOLUSDT',
          window1h: {
            longLiqUsd: 320_000,
            shortLiqUsd: 1_850_000,
            totalLiqUsd: 2_170_000,
            count: 24,
            dominant: 'short_squeeze' as const,
          },
          window4h: {
            longLiqUsd: 900_000,
            shortLiqUsd: 2_400_000,
            totalLiqUsd: 3_300_000,
            count: 60,
            dominant: 'short_squeeze' as const,
          },
          updatedAtMs: Date.UTC(2026, 10, 29, 0, 0, 0),
        },
        topTraderPositionRatio: {
          ratio: 1.62,
          delta: 0.08,
          longAccountPct: 61.8,
          shortAccountPct: 38.2,
          timestampMs: Date.UTC(2026, 10, 29, 0, 0, 0),
        },
        takerLongShortRatio: {
          buySellRatio: 1.18,
          delta: 0.06,
          buyVol: 5_000_000,
          sellVol: 4_200_000,
          timestampMs: Date.UTC(2026, 10, 29, 0, 0, 0),
        },
        fetchedAtMs: Date.UTC(2026, 10, 29, 0, 0, 0),
      },
    ],
  ]);

  const bundle = buildManagedPrompts({
    traderName: 'phase2-check',
    cycleNumber: 120,
    now: new Date('2026-11-29T00:00:00Z'),
    config: cfg,
    account: { equity: 50, availableBalance: 50, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [dossier],
    radarLeaderboard: [dossier.radar],
    btcBenchmarkLine: 'BTCUSDT 95000',
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
    derivativesFlowBySymbol,
    memory: {
      performance: {
        windowHours: 168,
        totalTrades: 10,
        wins: 4,
        losses: 6,
        grossPnl: 12.0,
        totalFees: 2.4,
        totalFunding: 0,
        netPnl: 9.6,
        avgWin: 6.0,
        avgLoss: 2.0,
        realizedPayoffRatio: 3.0,
        roundTripFeeRate: 0.001,
        byCloseReason: [],
        idleCycles: 0,
      },
      recentCloses: [],
      throttle: { entriesThisHour: 0, maxEntriesPerHour: 10, minutesSinceLastExit: null, reentryCooldownMinutes: 0 },
      recentRejections: [],
      lessons: [],
    },
  });

  assert.ok(bundle.userPrompt.length <= MANAGED_PROMPT_CHAR_LIMIT);
  assert.match(bundle.systemPrompt, /猎手准则与准入/);
  assert.match(bundle.systemPrompt, /物理安全硬底线/);
  assert.match(bundle.systemPrompt, /3\.5%/);
  assert.match(bundle.systemPrompt, /9\.0%/);
  assert.match(bundle.systemPrompt, /≥ 1R/);
  assert.match(bundle.systemPrompt, /model_decision/);
  assert.ok(bundle.systemPrompt.length <= 2_800, `进取档系统提示词应 ≤ 2,800 字，实际 ${bundle.systemPrompt.length}`);
  assert.match(bundle.stablePrompt, /近期绩效自省（168h · 10 笔）/);
  assert.match(bundle.stablePrompt, /胜率 40%（4胜6负） · 盈亏比 3\.00 \/ PF 2\.00/);
  assert.match(bundle.stablePrompt, /占总毛利 20%/);
  assert.match(bundle.volatilePrompt, /- 衍生品强平与大户：强平1h 多\$320K\/空\$1\.9M\(轧空\) · 大户多空比 1\.62\(\+0\.08\) · 主动买卖比 1\.18\(\+0\.06\)/);
});

test('★ 回归：1持仓+6候选默认聚焦展开持仓+Top3（neededMajors=0，K线默认 16/24/20），且总毛利为负时手续费文案不重复', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const dossiers = [
    makeDossier('XMRUSDT', 418.6, true),
    makeDossier('AKEUSDT', 0.0005, false),
    makeDossier('TRUMPUSDT', 0.73, false),
    makeDossier('XRPUSDT', 2.45, false),
    makeDossier('BTCUSDT', 95000, false),
    makeDossier('TAGUSDT', 0.00041, false),
    makeDossier('SKYUSDT', 0.072, false),
  ];

  // 给山寨赋更高分数，验证 neededMajors=0 不强塞慢主流 BTCUSDT/XRPUSDT
  dossiers[1]!.radar = { ...dossiers[1]!.radar, score: 88, tier: 'strong', qualified: true };
  dossiers[2]!.radar = { ...dossiers[2]!.radar, score: 85, tier: 'strong', qualified: true };
  dossiers[3]!.radar = { ...dossiers[3]!.radar, score: 74, tier: 'watch', qualified: false };
  dossiers[4]!.radar = { ...dossiers[4]!.radar, score: 76, tier: 'strong', qualified: true };
  dossiers[5]!.radar = { ...dossiers[5]!.radar, score: 82, tier: 'strong', qualified: true };
  dossiers[6]!.radar = { ...dossiers[6]!.radar, score: 79, tier: 'strong', qualified: true };

  const bundle = buildManagedPrompts({
    traderName: 'dual-track-compaction-check',
    cycleNumber: 445,
    now: new Date('2026-11-29T11:30:00Z'),
    config: cfg,
    account: { equity: 48.09, availableBalance: 45.6, unrealizedPnl: -0.22, marginUsed: 2.5, positionCount: 1 },
    positions: [],
    pendingEntries: [],
    dossiers,
    radarLeaderboard: dossiers.map((d) => d.radar),
    btcBenchmarkLine: 'BTCUSDT 95000',
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
    memory: {
      performance: {
        windowHours: 168,
        totalTrades: 9,
        wins: 2,
        losses: 7,
        grossPnl: -1.4,
        totalFees: 0.46,
        totalFunding: 0,
        netPnl: -1.86,
        avgWin: 0.92,
        avgLoss: 0.46,
        realizedPayoffRatio: 2.0,
        roundTripFeeRate: 0.001,
        byCloseReason: [],
        idleCycles: 0,
      },
      recentCloses: [],
      throttle: { entriesThisHour: 0, maxEntriesPerHour: 10, minutesSinceLastExit: null, reentryCooldownMinutes: 0 },
      recentRejections: [],
      lessons: [],
    },
  });

  assert.ok(bundle.userPrompt.length <= 16_000, `常规 1持仓+Top3 Prompt 应尽量 ≤ 16,000，实际 ${bundle.userPrompt.length}`);
  assert.deepEqual(bundle.stats.barsPerTf, { '4h': 16, '15m': 24, '1m': 20 });
  assert.equal(bundle.stats.expandedSymbols, 4, '默认展开应收敛到 1 持仓 + 最多 3 个高分候选');
  assert.match(bundle.volatilePrompt, /## XMRUSDT \[持仓中\]/);
  assert.match(bundle.volatilePrompt, /## AKEUSDT —/);
  assert.match(bundle.volatilePrompt, /## TRUMPUSDT —/);
  assert.match(bundle.volatilePrompt, /## TAGUSDT —/);
  assert.doesNotMatch(bundle.volatilePrompt, /## BTCUSDT —/, '有更高分山寨时慢主流 BTC 不得强塞占坑');
  assert.match(bundle.stablePrompt, /手续费 \$0\.46（占盈利额 25%（总毛利为负））/);
  assert.doesNotMatch(bundle.stablePrompt, /占总毛利 占盈利额/);
});

/* -------------------------------------------------------------------------- */
/*  End-to-End AutoTrader Integration (ai_managed 2.0)                         */
/* -------------------------------------------------------------------------- */

let workDir: string;
let modelId: number;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-m2-'));
  initDb(path.join(workDir, 'm2.sqlite'));
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  const db = getDb();
  for (const table of [
    'trade_events',
    'trades',
    'orders',
    'positions',
    'decision_records',
    'equity_snapshots',
    'runtime_logs',
    'traders',
    'ai_models',
  ]) {
    db.run(`DELETE FROM ${table}`);
  }
  modelId = aiModels.create({
    provider: 'deepseek',
    label: 'm2-model',
    model: 'deepseek-v4.1-flash',
    baseUrl: 'https://example.invalid',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 0,
  }).id;
});

function makeRegistry(symbols: string[]): SymbolRegistry {
  const sym = (name: string): BinanceExchangeInfo['symbols'][number] => ({
    symbol: name,
    pair: name,
    contractType: 'PERPETUAL',
    deliveryDate: 0,
    status: 'TRADING',
    baseAsset: name.replace('USDT', ''),
    quoteAsset: 'USDT',
    marginAsset: 'USDT',
    pricePrecision: 4,
    quantityPrecision: 3,
    baseAssetPrecision: 8,
    quotePrecision: 8,
    underlyingType: 'COIN',
    orderTypes: [],
    timeInForce: [],
    filters: [
      { filterType: 'PRICE_FILTER', tickSize: '0.001' },
      { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '100000' },
      { filterType: 'MIN_NOTIONAL', notional: '5' },
    ],
  });
  return SymbolRegistry.fromExchangeInfo({
    exchangeFilters: [],
    rateLimits: [],
    serverTime: 0,
    symbols: symbols.map(sym),
  });
}

test('★ M2 端到端集成：ai_managed 走全市场 AI500 雷达 → ≤3万字三周期 Prompt → 成功风控开仓 → 次轮输出环比 Δ', async () => {
  const prevBudget = process.env.AQ_ENFORCE_RISK_BUDGET;
  process.env.AQ_ENFORCE_RISK_BUDGET = 'false';
  try {
    const syms = ['BTCUSDT', 'SOLUSDT', 'AVAXUSDT', 'TINYUSDT', 'USDCUSDT'];
    const registry = makeRegistry(syms);
    const trader = traders.create({
      name: 'm2-e2e',
      exchangeAccountId: null,
      aiModelId: modelId,
      strategyId: null,
      cycleIntervalMinutes: 15,
      initialEquity: 1000,
      paperStartingBalance: 1000,
      mode: 'ai_managed',
      dryRun: true,
    });
    const cfg: StrategyConfig = {
      ...unboundedAiManagedConfig(),
      coinSource: {
        ...unboundedAiManagedConfig().coinSource,
        sourceType: 'coinpool',
        minQuoteVolume24h: 30_000_000,
      },
    };

    const universe: RadarUniverseRow[] = [
      { symbol: 'BTCUSDT', price: 68000, quoteVolume24h: 6_000_000_000, changePercent24h: 0.6, high24h: 68500, low24h: 67500, fundingRate: 0.0001 },
      { symbol: 'SOLUSDT', price: 150, quoteVolume24h: 950_000_000, changePercent24h: 8.2, high24h: 153, low24h: 138, fundingRate: -0.00022 },
      { symbol: 'AVAXUSDT', price: 40, quoteVolume24h: 450_000_000, changePercent24h: -7.1, high24h: 44, low24h: 39.5, fundingRate: 0.00028 },
      { symbol: 'TINYUSDT', price: 0.2, quoteVolume24h: 2_000_000, changePercent24h: 15, high24h: 0.22, low24h: 0.18, fundingRate: 0.0001 },
      { symbol: 'USDCUSDT', price: 1.0, quoteVolume24h: 800_000_000, changePercent24h: 0.0, high24h: 1.001, low24h: 0.999, fundingRate: 0 },
    ];

    const klineMap: Record<string, { '4h': Kline[]; '15m': Kline[]; '1m': Kline[] }> = {
      BTCUSDT: {
        '4h': makeSeries(45, 67500, 0.0001, 4 * 3600_000, 80_000_000, 0.51),
        '15m': makeSeries(96, 67800, 0.00003, 15 * 60_000, 12_000_000, 0.51),
        '1m': makeSeries(30, 67980, 0.00001, 60_000, 800_000, 0.51),
      },
      SOLUSDT: {
        '4h': makeSeries(45, 118, 0.0055, 4 * 3600_000, 35_000_000, 0.61),
        '15m': makeSeries(96, 134, 0.0012, 15 * 60_000, 4_000_000, 0.63),
        '1m': makeSeries(30, 149.2, 0.0002, 60_000, 350_000, 0.62),
      },
      AVAXUSDT: {
        '4h': makeSeries(45, 51, -0.0052, 4 * 3600_000, 22_000_000, 0.38),
        '15m': makeSeries(96, 44.5, -0.0011, 15 * 60_000, 2_500_000, 0.37),
        '1m': makeSeries(30, 40.3, -0.0002, 60_000, 220_000, 0.39),
      },
    };

    const makeSnap = (symbol: string): MarketSnapshot => {
      const row = universe.find((u) => u.symbol === symbol)!;
      const k15 = klineMap[symbol]!['15m'];
      return {
        symbol,
        sources: ['ai500_radar'],
        price: row.price,
        quoteVolume24h: row.quoteVolume24h,
        priceChangePercent24h: row.changePercent24h,
        high24h: row.high24h,
        low24h: row.low24h,
        primary: {
          timeframe: '15m',
          klines: k15,
          closes: k15.map((k) => k.close),
          volumes: k15.map((k) => k.volume),
          ema: { ema20: [row.price * 0.99] },
          rsi: { rsi7: [58] },
          atr: { atr14: [row.price * 0.01] },
          macd: null,
        },
        isMajor: symbol === 'BTCUSDT',
        timeframes: [],
        derivatives: {
          openInterest: 1_500_000,
          openInterestUsd: 225_000_000,
          openInterestAvg: 1_400_000,
          openInterestChangePercent: { '1h': 3.2, '4h': 6.0 },
          fundingRate: row.fundingRate,
          nextFundingTime: null,
          markPrice: row.price,
          indexPrice: row.price,
        },
        quant: null,
      };
    };

    const marketData = {
      async getUniverseOverview() {
        return universe;
      },
      async getKlines(symbol: string, tf: '4h' | '15m' | '1m', count: number) {
        return (klineMap[symbol]?.[tf] ?? []).slice(-count);
      },
      async buildSnapshot(symbol: string) {
        return klineMap[symbol] ? makeSnap(symbol) : null;
      },
      async buildSnapshots(list: string[]) {
        return list.filter((s) => klineMap[s]).map(makeSnap);
      },
      async screenUniverse() {
        return ['BTCUSDT', 'SOLUSDT', 'AVAXUSDT'];
      },
      async getOiRanking() {
        return [];
      },
      async fullMarketOverview() {
        return [];
      },
      async topRankings() {
        return undefined;
      },
      async getFundingRate(symbol: string) {
        return universe.find((u) => u.symbol === symbol)?.fundingRate ?? 0.0001;
      },
      async markPricesOf() {
        return new Map([['BTCUSDT', 68000], ['SOLUSDT', 150], ['AVAXUSDT', 40]]);
      },
    } as unknown as MarketDataService;

    const market = {
      async openInterest(symbol: string) {
        return symbol === 'BTCUSDT' ? 80_000 : 1_500_000;
      },
      async openInterestHist() {
        return [
          { sumOpenInterest: '1400000' },
          { sumOpenInterest: '1420000' },
          { sumOpenInterest: '1450000' },
          { sumOpenInterest: '1470000' },
          { sumOpenInterest: '1500000' },
        ];
      },
    } as unknown as MarketPort;

    const placed: Array<{ symbol: string; type: string; side: string }> = [];
    let seq = 2000;
    const broker = {
      isDryRun: true,
      async ensureOneWayMode() {
        return { changed: false };
      },
      async getAccountState() {
        return {
          equity: 1000,
          walletBalance: 1000,
          availableBalance: 900,
          unrealizedPnl: 0,
          marginUsed: 0,
          openOrderMargin: 0,
        };
      },
      async getPositions() {
        return [];
      },
      async getMarkPrice(symbol: string) {
        return universe.find((u) => u.symbol === symbol)?.price ?? 100;
      },
      async getMaxLeverage() {
        return 20;
      },
      async setLeverage(_s: string, l: number) {
        return { ok: true, leverage: l };
      },
      async setMarginType() {
        return { ok: true };
      },
      async placeOrder(req: { symbol: string; type: string; side: string; quantity?: number; price?: number }) {
        seq += 1;
        placed.push({ symbol: req.symbol, type: req.type, side: req.side });
        const mark = universe.find((u) => u.symbol === req.symbol)?.price ?? 100;
        const isAlgo = req.type === 'STOP_MARKET' || req.type === 'TAKE_PROFIT_MARKET';
        return {
          id: String(seq),
          clientOrderId: `m2-${seq}`,
          symbol: req.symbol,
          side: req.side,
          type: req.type,
          status: isAlgo ? 'NEW' : 'FILLED',
          terminal: !isAlgo,
          executedQty: isAlgo ? 0 : (req.quantity ?? 0),
          avgPrice: isAlgo ? 0 : (req.price ?? mark),
          cumQuote: isAlgo ? 0 : (req.quantity ?? 0) * (req.price ?? mark),
          raw: {},
        };
      },
      async getOrder() {
        return null;
      },
      async getAlgoOrder() {
        return null;
      },
      async getOpenOrders() {
        return [];
      },
      async getOpenAlgoOrders() {
        return [];
      },
      async cancelOrder() {
        return true;
      },
      async cancelAlgoOrder() {
        return true;
      },
      async cancelAllOrders() {
        return 0;
      },
      async cancelAllAlgoOrders() {
        return 0;
      },
      async getUserTrades() {
        return [];
      },
      async getIncome() {
        return [];
      },
      async waitForFill(symbol: string, orderId: string, initial?: unknown) {
        if (initial) return initial;
        const mark = universe.find((u) => u.symbol === symbol)?.price ?? 100;
        return { id: orderId, status: 'FILLED', terminal: true, executedQty: 2, avgPrice: mark };
      },
    } as unknown as BrokerPort;

    const capturedPrompts: string[] = [];
    let openedOnce = false;
    const model: DecisionModel = {
      async complete(_sys, user) {
        const isReceiptFollowUp = user.includes('执行结果') || user.includes('执行回执');
        if (!isReceiptFollowUp) capturedPrompts.push(user);
        if (!isReceiptFollowUp && !openedOnce) {
          openedOnce = true;
          return {
            text:
              '<reasoning>SOLUSDT AI500 高分多头顺势起爆，结构位置合理</reasoning>\n' +
              '<decision>{"decisions":[{"symbol":"SOLUSDT","action":"open_long","leverage":3,"position_size_usd":300,"stop_loss":142,"take_profit":174,"confidence":84,"reasoning":"AI500 breakout"}]}</decision>',
            latencyMs: 10,
            usage: { promptTokens: 4500, completionTokens: 120 },
          };
        }
        return {
          text: '<reasoning>继续持有观察</reasoning>\n<decision>{"decisions":[]}</decision>',
          latencyMs: 10,
          usage: { promptTokens: 4600, completionTokens: 60 },
        };
      },
    };

    const at = new AutoTrader({
      trader,
      config: cfg,
      broker,
      market,
      marketData,
      registry,
      model,
    });

    // 第 1 轮：雷达扫描 + 精简 Prompt + 开仓 SOLUSDT
    await at.runOnce();
    const rec1 = decisionStore.list(trader.id, 1)[0]!;
    const p1 = rec1.userPrompt;
    assert.ok(p1.length <= MANAGED_PROMPT_CHAR_LIMIT, `第 1 轮 Prompt 超限：${p1.length}`);
    assert.match(p1, /SOLUSDT/);
    assert.match(p1, /AVAXUSDT/);
    assert.doesNotMatch(p1, /TINYUSDT/, '低流动性标的绝不可进入雷达展开');
    assert.doesNotMatch(p1, /USDCUSDT/, '稳定币绝不可进入雷达展开');
    assert.match(p1, /AI500/);
    assert.match(p1, /POC /);
    assert.match(p1, /\[4h ×/);
    assert.match(p1, /\[15m ×/);
    assert.match(p1, /\[1m ×/);
    assert.ok(
      placed.some((o) => o.symbol === 'SOLUSDT' && o.type === 'MARKET'),
      '雷达选出的 SOLUSDT 应顺利通过风控并下单',
    );
    assert.ok(rec1.candidateSymbols.includes('SOLUSDT'));

    // 第 2 轮：推进时间后再跑一轮，审计记录的 Prompt 必须包含真实 环比Δ 而不是首轮基准
    await new Promise((r) => setTimeout(r, 15));
    await at.runOnce();
    const rec2 = decisionStore.list(trader.id, 1)[0]!;
    const p2 = rec2.userPrompt;
    assert.ok(p2.length <= MANAGED_PROMPT_CHAR_LIMIT);
    assert.match(p2, /环比Δ\(/, '第 2 轮必须输出真实环比增量 Δ');
  } finally {
    if (prevBudget === undefined) delete process.env.AQ_ENFORCE_RISK_BUDGET;
    else process.env.AQ_ENFORCE_RISK_BUDGET = prevBudget;
  }
});

test('★ Prompt 同步渲染三段式阶梯锁利规则 + 深度防御 CPPI 动态降档预算（与风控引擎口径一致）', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const dossier = makeDossier('SOLUSDT', 150, false);
  const bundle = buildManagedPrompts({
    traderName: 'quant-cppi-check',
    cycleNumber: 501,
    now: new Date('2026-11-30T00:30:00Z'),
    config: cfg,
    account: {
      equity: 40.47,
      availableBalance: 40.47,
      marginUsed: 0,
      unrealizedPnl: 0,
      positionCount: 0,
    },
    positions: [],
    pendingEntries: [],
    dossiers: [dossier],
    radarLeaderboard: [dossier.radar],
    btcBenchmarkLine: 'BTCUSDT 60200 · 1h +0.3% · 4h -0.8% · 24h -1.2%',
    cycleIntervalMinutes: 15,
    dynamicRiskThrottle: {
      scale: 0.45,
      regime: 'defense',
      reasons: ['总回撤 15.8%（占总熔断 40%）', '连续有效亏损 5 笔'],
      dailyBreakerUsage: 0.25,
      totalBreakerUsage: 0.395,
      consecutiveLosses: 5,
    },
  });

  // System Prompt 明确写入进取档三段式棘轮（+1.5R 保本 / +1.8R 锁 +0.6R / +2.5R 追踪）与动态 CPPI 规则
  assert.match(bundle.systemPrompt, /\+1\.5R/);
  assert.match(bundle.systemPrompt, /\+1\.8R.*?\+0\.6R/);
  assert.match(bundle.systemPrompt, /\+2\.5R/);
  assert.match(bundle.systemPrompt, /动态 CPPI 降档/);

  // Volatile User Prompt 同步展示深度防御降档横幅，并把进取档单笔预算从 3.5% 缩至 1.57%、同向总上限从 9.0% 缩容显示为 4.0%
  assert.match(bundle.userPrompt, /动态回撤降档\[深度防御 · 45%\]/);
  assert.match(bundle.userPrompt, /有效预算 1\.57%/);
  assert.match(bundle.userPrompt, /多头 0\.00%\/4\.0%/);
  assert.ok(bundle.userPrompt.length <= MANAGED_PROMPT_CHAR_LIMIT);
});

test('★ 跨轮前缀缓存提速：managed_notes 迁至 volatilePrompt 顶部，跨轮改写笔记时 stablePrompt 逐字节不变 + 渲染 BTC 4h Regime', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const dossier = makeDossier('SOLUSDT', 150, false);
  const sharedMemory = {
    performance: {
      windowHours: 168,
      totalTrades: 6,
      wins: 4,
      losses: 2,
      grossPnl: 14,
      totalFees: 1.4,
      totalFunding: 0,
      netPnl: 12.6,
      avgWin: 4.5,
      avgLoss: 2.0,
      realizedPayoffRatio: 2.25,
      roundTripFeeRate: 0.001,
      byCloseReason: [],
      idleCycles: 0,
    },
    recentCloses: [],
    throttle: { entriesThisHour: 0, maxEntriesPerHour: 10, minutesSinceLastExit: null, reentryCooldownMinutes: 0 },
    recentRejections: [{ symbol: 'ADAUSDT', positionSizeUsd: 40, reason: '评分 69 < 75 拦截' }],
    lessons: [{ symbol: 'SOLUSDT', closeReason: 'take_profit', netPnl: 5.5, lesson: '顺 4h 趋势回踩确认胜率更高' }],
  };

  const b1 = buildManagedPrompts({
    traderName: 'cache-check',
    cycleNumber: 101,
    now: new Date('2026-12-01T08:00:00Z'),
    config: cfg,
    account: { equity: 100, availableBalance: 100, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [dossier],
    radarLeaderboard: [dossier.radar],
    btcBenchmarkLine: 'BTCUSDT 95000 · 1h +0.5% · 4h +1.8%',
    macroRegimeSummary: '多头趋势(bull_trend · EMA20 94200 > EMA50 91800, +2.61%, 收盘 95000, ER=0.72, ATR4h=1.40%) · 顺多 1.0× / 逆空 0.5×',
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
    memory: sharedMemory,
    managedNotes: [
      {
        id: 1,
        traderId: 21,
        symbol: 'SOLUSDT',
        note: '第一轮观察笔记',
        triggerCondition: '15m 站稳 152.0 且量比 > 1.8x',
        bias: 'long',
        confidence: 76,
        counterexamples: 0,
        effectiveWeight: 1,
        lastSeenInPoolAt: '2026-12-01T08:00:00Z',
        expiresAt: '2026-12-08T08:00:00Z',
        createdAt: '2026-12-01T08:00:00Z',
        updatedAt: '2026-12-01T08:00:00Z',
      },
    ],
  });

  const b2 = buildManagedPrompts({
    traderName: 'cache-check',
    cycleNumber: 102,
    now: new Date('2026-12-01T08:15:00Z'),
    config: cfg,
    account: { equity: 100, availableBalance: 100, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [dossier],
    radarLeaderboard: [dossier.radar],
    btcBenchmarkLine: 'BTCUSDT 95300 · 1h +0.6% · 4h +2.0%',
    macroRegimeSummary: '多头趋势(bull_trend · EMA20 94400 > EMA50 91900, +2.72%, 收盘 95300, ER=0.75, ATR4h=1.38%) · 顺多 1.0× / 逆空 0.5×',
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
    memory: sharedMemory,
    managedNotes: [
      {
        id: 2,
        traderId: 21,
        symbol: 'ETHUSDT',
        note: '第二轮彻底改写的笔记内容',
        triggerCondition: '15m 突破 3450 且量比 > 2.0x',
        bias: 'long',
        confidence: 82,
        counterexamples: 1,
        effectiveWeight: 0.5,
        lastSeenInPoolAt: '2026-12-01T08:15:00Z',
        expiresAt: '2026-12-08T08:15:00Z',
        createdAt: '2026-12-01T08:15:00Z',
        updatedAt: '2026-12-01T08:15:00Z',
      },
    ],
  });

  assert.equal(b1.systemPrompt, b2.systemPrompt, '跨轮 systemPrompt 必须逐字节稳定');
  assert.equal(b1.stablePrompt, b2.stablePrompt, '改写 managed_notes 后 stablePrompt 必须逐字节稳定，杜绝前缀缓存抖动');
  assert.doesNotMatch(b1.stablePrompt, /跨轮观察笔记/, 'managed_notes 不得再出现在 stablePrompt');
  assert.ok(b1.volatilePrompt.startsWith('# 跨轮观察笔记'), 'managed_notes 必须位于 volatilePrompt 顶部');
  assert.match(b1.volatilePrompt, /- BTC 4h 宏观 Regime：多头趋势\(bull_trend/);
});

test('★ 压缩保护：高压压缩保留 held / pending / forcedSymbols，neededMajors=0 不强塞主流（仅无达标山寨时兜底）', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const heldAlts = Array.from({ length: 8 }, (_, i) => makeDossier(`HELD${i}USDT`, 10 + i, true));
  const pendingAlt: ManagedSymbolDossier = { ...makeDossier('PENDUSDT', 5.2, false), isPending: true };
  const forcedAlt: ManagedSymbolDossier = { ...makeDossier('WAKEUSDT', 1.8, false), isForced: true };
  const coreBtc: ManagedSymbolDossier = {
    ...makeDossier('BTCUSDT', 95000, false),
    isCoreMajor: true,
  };
  coreBtc.radar = { ...coreBtc.radar, score: 74, tier: 'watch', qualified: false };
  const coreEth: ManagedSymbolDossier = {
    ...makeDossier('ETHUSDT', 3400, false),
    isCoreMajor: true,
  };
  coreEth.radar = { ...coreEth.radar, score: 73, tier: 'watch', qualified: false };
  const extraAlts = [
    makeDossier('ALT1USDT', 2.1, false),
    makeDossier('ALT2USDT', 3.2, false),
    makeDossier('ALT3USDT', 4.3, false),
    makeDossier('ALT4USDT', 5.4, false),
  ];
  for (let i = 0; i < extraAlts.length; i += 1) {
    extraAlts[i]!.radar = { ...extraAlts[i]!.radar, score: 85 - i, tier: 'strong', qualified: true };
  }

  const dossiers = [...heldAlts, ...extraAlts, pendingAlt, forcedAlt, coreBtc, coreEth];

  const bundle = buildManagedPrompts({
    traderName: 'p2-2-compaction',
    cycleNumber: 610,
    now: new Date('2026-12-01T10:00:00Z'),
    config: cfg,
    account: { equity: 5000, availableBalance: 1500, unrealizedPnl: 120, marginUsed: 3500, positionCount: 8 },
    positions: [],
    pendingEntries: [
      {
        symbol: 'PENDUSDT',
        side: 'long',
        limitPrice: 5.15,
        quantity: 20,
        stopLoss: 4.95,
        takeProfit: 5.65,
        waitingMinutes: 12,
        waitMinutes: 60,
        reasoning: 'pullback',
      },
    ],
    forcedSymbols: ['WAKEUSDT'],
    dossiers,
    radarLeaderboard: dossiers.map((d) => d.radar),
    btcBenchmarkLine: 'BTCUSDT 95000',
    cycleIntervalMinutes: 15,
  });

  assert.ok(bundle.userPrompt.length <= MANAGED_PROMPT_CHAR_LIMIT, `压缩后必须 ≤ 30,000，实际 ${bundle.userPrompt.length}`);
  assert.ok(bundle.stats.compactionLevel >= 1, `16 标的应触发压缩，实际 Lv${bundle.stats.compactionLevel}`);
  for (let i = 0; i < 8; i += 1) {
    assert.match(bundle.volatilePrompt, new RegExp(`## HELD${i}USDT`), `持仓 HELD${i}USDT 不得被裁掉`);
  }
  assert.match(bundle.volatilePrompt, /## PENDUSDT —/, '待成交挂单 PENDUSDT 不得被裁掉');
  assert.match(bundle.volatilePrompt, /## WAKEUSDT —/, '异动唤醒 WAKEUSDT 不得被裁掉');
  assert.doesNotMatch(bundle.volatilePrompt, /## BTCUSDT —/, '有达标山寨时 neededMajors=0 不得强塞 BTC');
  assert.doesNotMatch(bundle.volatilePrompt, /## ETHUSDT —/, '有达标山寨时 neededMajors=0 不得强塞 ETH');

  // 兜底验证：全池无达标山寨时，主流币应兜底保护
  const weakAlt = makeDossier('WEAKALTUSDT', 2.0, false);
  weakAlt.radar = { ...weakAlt.radar, score: 50, tier: 'skip', qualified: false };
  const fallbackBundle = buildManagedPrompts({
    traderName: 'major-fallback',
    cycleNumber: 611,
    now: new Date('2026-12-01T10:15:00Z'),
    config: cfg,
    account: { equity: 1000, availableBalance: 1000, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [weakAlt, makeDossier('WEAK2USDT', 3.0, false), makeDossier('WEAK3USDT', 4.0, false), coreBtc, coreEth].map((d, idx) =>
      idx < 3 ? { ...d, radar: { ...d.radar, score: 55 - idx, tier: 'skip' as const, qualified: false } } : d,
    ),
    radarLeaderboard: [],
    btcBenchmarkLine: 'BTCUSDT 95000',
    cycleIntervalMinutes: 15,
  });
  assert.match(fallbackBundle.volatilePrompt, /## BTCUSDT —/, '全池无达标山寨时 BTC 应兜底展开');
  assert.match(fallbackBundle.volatilePrompt, /## ETHUSDT —/, '全池无达标山寨时 ETH 应兜底展开');
});

test('★ Stage 2 Prompt 渲染：展示四原型标签、截面百分位、顺向距墙/贴墙标记与 ★笔记触发已到位，且不破坏跨轮前缀缓存', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const pbBase = makeDossier('ETHUSDT', 3200, false);
  const pbDossier: ManagedSymbolDossier = {
    ...pbBase,
    isNoteTriggered: true,
    radar: {
      ...pbBase.radar,
      score: 71,
      tier: 'watch',
      bias: 'long',
      archetype: 'pullback',
      archetypeScore: 82,
      crossSectionPercentile: 92,
      headroomToWallAtr: 2.3,
      wallBlocked: false,
      qualified: true,
    },
  };
  const wallBase = makeDossier('TRAPUSDT', 12.5, false);
  const wallDossier: ManagedSymbolDossier = {
    ...wallBase,
    radar: {
      ...wallBase.radar,
      score: 68,
      tier: 'watch',
      bias: 'long',
      archetype: 'none',
      archetypeScore: 0,
      crossSectionPercentile: 61,
      headroomToWallAtr: 0.5,
      wallBlocked: true,
      qualified: false,
    },
  };
  const compBase = makeDossier('COMPUSDT', 22.0, false);
  const compDossier: ManagedSymbolDossier = {
    ...compBase,
    radar: {
      ...compBase.radar,
      score: 66,
      tier: 'watch',
      bias: 'long',
      archetype: 'compression',
      archetypeScore: 76,
      crossSectionPercentile: 74,
      headroomToWallAtr: 2.8,
      wallBlocked: false,
      qualified: false,
    },
  };

  const b1 = buildManagedPrompts({
    traderName: 'v3-prompt-check',
    cycleNumber: 201,
    now: new Date('2026-12-01T12:00:00Z'),
    config: cfg,
    account: { equity: 1000, availableBalance: 900, unrealizedPnl: 0, marginUsed: 100, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [pbDossier, wallDossier, compDossier],
    radarLeaderboard: [pbDossier.radar, wallDossier.radar, compDossier.radar],
    btcBenchmarkLine: 'BTCUSDT 95000',
    noteTriggeredSymbols: new Set(['ETHUSDT']),
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
  });

  const b2 = buildManagedPrompts({
    traderName: 'v3-prompt-check',
    cycleNumber: 202,
    now: new Date('2026-12-01T12:15:00Z'),
    config: cfg,
    account: { equity: 1000, availableBalance: 900, unrealizedPnl: 0, marginUsed: 100, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [{ ...pbDossier, isNoteTriggered: false }],
    radarLeaderboard: [pbDossier.radar],
    btcBenchmarkLine: 'BTCUSDT 95500',
    noteTriggeredSymbols: new Set(),
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
  });

  assert.match(b1.systemPrompt, /AI500 v3 多原型软分层/);
  assert.match(b1.systemPrompt, /贴墙空间硬护栏/);
  assert.match(b1.systemPrompt, /观察笔记价位直连触发/);
  assert.match(b1.systemPrompt, /波动压缩 compression.*蓄势预警，优先记观察笔记，等放量破位再入/);
  assert.match(b1.volatilePrompt, /## ETHUSDT — AI500 \*\*71\/100\*\*.*原型:趋势回踩\(82\).*P92.*空间 2\.3×ATR.*★笔记触发已到位/);
  assert.match(b1.volatilePrompt, /## TRAPUSDT — AI500 \*\*68\/100\*\*.*P61.*⚠贴墙\(0\.5×ATR\)/);
  assert.match(b1.volatilePrompt, /顺向贴墙无空间: 距墙 < 0\.8×ATR/);
  assert.match(b1.volatilePrompt, /## COMPUSDT — AI500 \*\*66\/100\*\*.*原型:波动压缩\(76\)/);
  assert.match(b1.volatilePrompt, /波动压缩蓄势预警: 仅蓄势预警，风控硬拦截直接开仓/);
  assert.equal(b1.systemPrompt, b2.systemPrompt, 'v3 systemPrompt 跨轮必须逐字节稳定');
  assert.equal(b1.stablePrompt, b2.stablePrompt, '变更 noteTriggeredSymbols 与原型信息不得污染 stablePrompt 前缀缓存');
});

test('★ Stage 2 cycle 空间前置、多原型选票、常规周期笔记直连触发与 radarStore v3 向后兼容持久化', async () => {
  const nowMs = Date.UTC(2026, 11, 1, 14, 0, 0);

  // 1) computeDirectionalWallHeadroom：≥5% 真实筹码墙精准计算墙距，<5% 弱噪点档位一律过滤
  const realWallVp = {
    price: 100,
    poc: 100.5,
    pocOffsetPct: 0.5,
    val: 98,
    vah: 101,
    valOffsetPct: -2,
    vahOffsetPct: 1,
    pricePosition: 'inside_va' as const,
    upperWall: { price: 100.5, offsetPct: 0.5, volumeShare: 0.18 },
    lowerWall: { price: 96.5, offsetPct: -3.5, volumeShare: 0.05 },
    nearestShortLiq: null,
    nearestLongLiq: null,
    liquidationZones: [],
  };
  const longRoom = computeDirectionalWallHeadroom(realWallVp, 'long', 1.0);
  assert.equal(longRoom.headroomToWallPct, 0.5);
  assert.equal(longRoom.headroomToWallAtr, 0.5);
  assert.equal(longRoom.wallVolumeShare, 0.18);
  const shortRoom = computeDirectionalWallHeadroom(realWallVp, 'short', 1.0);
  assert.equal(shortRoom.headroomToWallPct, 3.5);
  assert.equal(shortRoom.headroomToWallAtr, 3.5);
  assert.equal(shortRoom.wallVolumeShare, 0.05);

  const weakWallVp = {
    ...realWallVp,
    pricePosition: 'above_va' as const,
    upperWall: { price: 100.3, offsetPct: 0.3, volumeShare: 0.04 },
  };
  const weakRoom = computeDirectionalWallHeadroom(weakWallVp, 'long', 0.8);
  assert.equal(weakRoom.headroomToWallAtr, null, '低于 5% 的弱噪点档位(volumeShare=4%)不得当作有效阻挡墙');
  assert.equal(weakRoom.wallVolumeShare, null);

  // 2) toAi500DerivativesFlow：正确映射强平偏斜、大户多空比变化与主动买卖比
  const mappedFlow = toAi500DerivativesFlow({
    symbol: 'SOLUSDT',
    liquidations: {
      symbol: 'SOLUSDT',
      window1h: { longLiqUsd: 100_000, shortLiqUsd: 900_000, totalLiqUsd: 1_000_000, count: 12, dominant: 'short_squeeze' },
      window4h: { longLiqUsd: 200_000, shortLiqUsd: 1_200_000, totalLiqUsd: 1_400_000, count: 20, dominant: 'short_squeeze' },
      updatedAtMs: nowMs,
    },
    topTraderPositionRatio: { ratio: 1.5, delta: 0.1, longAccountPct: 60, shortAccountPct: 40, timestampMs: nowMs },
    takerLongShortRatio: { buySellRatio: 1.22, delta: 0.05, buyVol: 5_000_000, sellVol: 4_100_000, timestampMs: nowMs },
    fetchedAtMs: nowMs,
  });
  assert.ok(mappedFlow);
  assert.ok(Math.abs((mappedFlow.liquidationImbalance1h ?? 0) - 0.8) < 1e-6);
  assert.equal(mappedFlow.topTraderLongShortRatio, 1.5);
  assert.ok((mappedFlow.topTraderRatioChangePct ?? 0) > 7);
  assert.equal(mappedFlow.takerBuySellRatio, 1.22);

  // 3) runManagedRadarCycle：识别上方重筹码贴墙币 wallBlocked=true + 常规周期检测 activeNotes 触达并展开 + radarSummaryLine 含 原型达标
  const cfg: StrategyConfig = {
    ...unboundedAiManagedConfig(),
    coinSource: { ...unboundedAiManagedConfig().coinSource, sourceType: 'coinpool' },
  };
  const syms = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'WALLUSDT', 'NOTEUSDT', 'THINUSDT', 'DEADNOTEUSDT'];
  const registry = makeRegistry(syms);

  const btc15 = makeSeries(96, 68000, 0.0001, 15 * 60_000, 10_000_000, 0.51);
  const btc4h = makeSeries(60, 62000, 0.002, 4 * 3600_000, 80_000_000, 0.54);
  const eth15 = makeSeries(96, 3100, 0.0005, 15 * 60_000, 6_000_000, 0.56);
  const eth4h = makeSeries(60, 2900, 0.0025, 4 * 3600_000, 50_000_000, 0.56);
  const sol15 = makeSeries(96, 134, 0.0012, 15 * 60_000, 4_000_000, 0.62);
  const sol4h = makeSeries(60, 118, 0.0045, 4 * 3600_000, 30_000_000, 0.6);

  // 构造 WALLUSDT：前 30 根在 100.5 形成厚重阻力墙，随后回落再拉回到 100.0（紧贴 100.5 墙 < 0.8×ATR）
  const wall15: Kline[] = [];
  for (let i = 0; i < 96; i += 1) {
    const openTime = nowMs - (96 - i) * 15 * 60_000;
    const closeTime = openTime + 15 * 60_000 - 1;
    let o: number;
    let c: number;
    let qv: number;
    if (i < 35) {
      o = 100.4;
      c = 100.55;
      qv = 5_000_000;
    } else if (i < 65) {
      const p = 100.5 - (i - 35) * 0.14;
      o = p;
      c = p - 0.1;
      qv = 1_500_000;
    } else {
      const p = 96.3 + (i - 65) * 0.123;
      o = p;
      c = i === 95 ? 100.0 : p + 0.1;
      qv = i === 95 ? 4_000_000 : 2_000_000;
    }
    const h = Math.max(o, c) + 0.35;
    const l = Math.min(o, c) - 0.35;
    wall15.push({
      openTime,
      closeTime,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: qv / c,
      quoteVolume: qv,
      trades: 80,
      takerBuyBase: (qv * 0.6) / c,
      takerBuyQuote: qv * 0.6,
    });
  }
  const wall4h = makeSeries(60, 88, 0.002, 4 * 3600_000, 20_000_000, 0.56);
  const note15 = makeSeries(96, 5.0, 0.0005, 15 * 60_000, 2_000_000, 0.56);
  const note4h = makeSeries(60, 4.5, 0.002, 4 * 3600_000, 15_000_000, 0.56);
  const notePrice = note15[note15.length - 1]!.close;
  // 复现线上 TAGUSDT ($7.5M 薄盘小币绕过 $20M 流动性门槛) 与 XRPUSDT (48分僵尸盘仍贴 ★笔记触发 标签)
  const thin15 = makeSeries(96, 0.00055, 0.0008, 15 * 60_000, 100_000, 0.6);
  const thin4h = makeSeries(60, 0.0005, 0.002, 4 * 3600_000, 800_000, 0.58);
  const thinPrice = thin15[thin15.length - 1]!.close;
  const dead15 = makeSeries(96, 1.0, -0.0008, 15 * 60_000, 2_000_000, 0.35);
  const dead4h = makeSeries(60, 1.15, -0.002, 4 * 3600_000, 15_000_000, 0.35);
  const deadPrice = dead15[dead15.length - 1]!.close;

  const universe: RadarUniverseRow[] = [
    { symbol: 'BTCUSDT', price: btc15[btc15.length - 1]!.close, quoteVolume24h: 8_000_000_000, changePercent24h: 1.5, high24h: 70000, low24h: 67000, fundingRate: 0.0001, openInterestUsd: 5_000_000_000 },
    { symbol: 'ETHUSDT', price: eth15[eth15.length - 1]!.close, quoteVolume24h: 4_000_000_000, changePercent24h: 2.5, high24h: 3300, low24h: 3050, fundingRate: 0.0001, openInterestUsd: 2_000_000_000 },
    { symbol: 'SOLUSDT', price: sol15[sol15.length - 1]!.close, quoteVolume24h: 1_200_000_000, changePercent24h: 7.2, high24h: 155, low24h: 135, fundingRate: -0.0001, openInterestUsd: 400_000_000 },
    { symbol: 'WALLUSDT', price: 100.0, quoteVolume24h: 300_000_000, changePercent24h: 5.0, high24h: 101.0, low24h: 95.0, fundingRate: 0.0001, openInterestUsd: 80_000_000 },
    { symbol: 'NOTEUSDT', price: notePrice, quoteVolume24h: 50_000_000, changePercent24h: 3.6, high24h: notePrice * 1.02, low24h: notePrice * 0.96, fundingRate: 0.0001, openInterestUsd: 20_000_000 },
    { symbol: 'THINUSDT', price: thinPrice, quoteVolume24h: 7_500_000, changePercent24h: 5.2, high24h: thinPrice * 1.02, low24h: thinPrice * 0.95, fundingRate: 0.0001, openInterestUsd: 4_000_000 },
    { symbol: 'DEADNOTEUSDT', price: deadPrice, quoteVolume24h: 60_000_000, changePercent24h: -6.0, high24h: deadPrice * 1.08, low24h: deadPrice * 0.99, fundingRate: 0.0001, openInterestUsd: 20_000_000 },
  ];
  const kMap: Record<string, { '15m': Kline[]; '4h': Kline[]; '1m': Kline[] }> = {
    BTCUSDT: { '15m': btc15, '4h': btc4h, '1m': btc15.slice(-30) },
    ETHUSDT: { '15m': eth15, '4h': eth4h, '1m': eth15.slice(-30) },
    SOLUSDT: { '15m': sol15, '4h': sol4h, '1m': sol15.slice(-30) },
    WALLUSDT: { '15m': wall15, '4h': wall4h, '1m': wall15.slice(-30) },
    NOTEUSDT: { '15m': note15, '4h': note4h, '1m': note15.slice(-30) },
    THINUSDT: { '15m': thin15, '4h': thin4h, '1m': thin15.slice(-30) },
    DEADNOTEUSDT: { '15m': dead15, '4h': dead4h, '1m': dead15.slice(-30) },
  };

  const trader = traders.create({
    name: 'v3-radar-store-check',
    exchangeAccountId: null,
    aiModelId: modelId,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    paperStartingBalance: 1000,
    mode: 'ai_managed',
    dryRun: true,
  });
  managedNotesStore.upsertNote({
    traderId: trader.id,
    symbol: 'NOTEUSDT',
    note: '到达区间低吸',
    triggerCondition: `回踩 ${(notePrice * 0.995).toFixed(3)}-${(notePrice * 1.005).toFixed(3)} 低吸`,
    bias: 'long',
    confidence: 80,
    nowMs,
  });
  managedNotesStore.upsertNote({
    traderId: trader.id,
    symbol: 'THINUSDT',
    note: '陈旧薄盘小币笔记（24h Vol 仅 $7.5M < $20M 门槛）',
    triggerCondition: `回踩 ${(thinPrice * 0.995).toFixed(6)}-${(thinPrice * 1.005).toFixed(6)} 低吸`,
    bias: 'long',
    confidence: 75,
    nowMs,
  });
  managedNotesStore.upsertNote({
    traderId: trader.id,
    symbol: 'DEADNOTEUSDT',
    note: '已转弱反向僵尸盘多头笔记',
    triggerCondition: `回踩 ${(deadPrice * 0.995).toFixed(4)}-${(deadPrice * 1.005).toFixed(4)} 低吸`,
    bias: 'long',
    confidence: 75,
    nowMs,
  });
  const activeNotes = managedNotesStore.listActive(trader.id, nowMs);

  const cycleRes = await runManagedRadarCycle({
    config: cfg,
    market: {
      openInterest: async (sym: string) =>
        sym === 'NOTEUSDT' ? 2_500_000 : sym === 'DEADNOTEUSDT' ? 15_000_000 : 500_000,
      openInterestHist: async () => [
        { sumOpenInterest: '450000' },
        { sumOpenInterest: '465000' },
        { sumOpenInterest: '480000' },
        { sumOpenInterest: '490000' },
        { sumOpenInterest: '500000' },
      ],
    } as unknown as MarketPort,
    marketData: {
      getUniverseOverview: async () => universe,
      getKlines: async (sym: string, tf: '4h' | '15m' | '1m', count: number) => (kMap[sym]?.[tf] ?? []).slice(-count),
      buildSnapshot: async () => null,
    } as unknown as MarketDataService,
    registry,
    deltaTracker: new RadarDeltaTracker(),
    heldSymbols: [],
    watchedSymbols: [],
    existingSnapshots: [],
    activeNotes,
    nowMs,
  });

  const wallRanked = cycleRes.radarLeaderboard.find((c) => c.symbol === 'WALLUSDT');
  assert.ok(wallRanked, 'WALLUSDT 应在雷达榜中');
  assert.equal(wallRanked.wallBlocked, true, '厚重阻力墙正下方 WALLUSDT 必须被空间前置标记 wallBlocked=true');
  assert.ok(cycleRes.noteTriggeredSymbols.includes('NOTEUSDT'), '常规周期应纯内存检测到高流动性达标 NOTEUSDT 笔记价位触达');
  assert.ok(!cycleRes.noteTriggeredSymbols.includes('THINUSDT'), '流动性 <$20M/$8M 的薄盘小币(如 TAGUSDT)绝不能借观察笔记绕过门槛');
  assert.ok(!cycleRes.dossiers.some((d) => d.symbol === 'THINUSDT'), '薄盘小币不得混入展开 dossiers');
  assert.ok(!cycleRes.noteTriggeredSymbols.includes('DEADNOTEUSDT'), '方向反转/低分僵尸盘绝不能保留在 noteTriggeredSymbols 贴 ★笔记触发 标签');
  const noteDossier = cycleRes.dossiers.find((d) => d.symbol === 'NOTEUSDT');
  assert.ok(noteDossier && noteDossier.isNoteTriggered === true, '触达笔记标的应展开并标记 isNoteTriggered=true');
  assert.match(cycleRes.radarSummaryLine, /原型达标 \d+/, 'radarSummaryLine 必须包含 原型达标 统计');

  // 4) managedRadarStore 向后兼容持久化 v3 字段
  managedRadarStore.save({
    traderId: trader.id,
    btcBenchmark: cycleRes.btcBenchmarkLine,
    summary: cycleRes.radarSummaryLine,
    items: cycleRes.radarLeaderboard.map((c) => ({
      symbol: c.symbol,
      score: c.score,
      tier: c.tier,
      bias: c.bias,
      price: c.metrics.price,
      change4hPct: c.metrics.change4hPct,
      dimensions: c.dimensions,
      tags: c.tags,
      vpSummary: null,
      deltaState: null,
      scoreDelta: null,
      archetype: c.archetype,
      archetypeScore: c.archetypeScore,
      crossSectionPercentile: c.crossSectionPercentile,
      headroomToWallAtr: c.headroomToWallAtr ?? null,
      wallBlocked: c.wallBlocked ?? false,
      qualified: c.qualified ?? false,
    })),
    nowMs,
  });
  const savedSnap = managedRadarStore.get(trader.id);
  assert.ok(savedSnap && savedSnap.items.length > 0);
  const savedWall = savedSnap.items.find((i) => i.symbol === 'WALLUSDT');
  assert.ok(savedWall);
  assert.equal(savedWall.wallBlocked, true);
  assert.equal(typeof savedWall.crossSectionPercentile, 'number');
  assert.equal(typeof savedWall.qualified, 'boolean');
});

test('★ 标的处于平仓后再入冷却期时，Prompt 档案显式标注 [再入冷却中] 防模型徒劳提交', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const d1 = makeDossier('WLFIUSDT', 0.015, false);
  const bundle = buildManagedPrompts({
    traderName: 'cooldown-check',
    cycleNumber: 301,
    now: new Date('2026-12-02T05:00:00Z'),
    config: cfg,
    account: { equity: 50, availableBalance: 50, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [d1],
    radarLeaderboard: [d1.radar],
    btcBenchmarkLine: 'BTCUSDT 60000',
    cooldownSymbols: new Set(['WLFIUSDT']),
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
  });
  assert.match(bundle.volatilePrompt, /\[再入冷却中: 平仓后 60m 内禁止再入场/);
  assert.match(bundle.systemPrompt, /风控硬底线 ≥ max\(1\.0%, 1\.6×ATR15m\)/);
  assert.match(bundle.systemPrompt, /3\.5R–5\.0R 远端结构位/);
  assert.match(bundle.systemPrompt, /100% 全仓止盈挂单/);
  // 同步验证平衡档保持 120m 冷却与 max(1.5%, 2.4×ATR15m) 防守止损硬底线
  const balBundle = buildManagedPrompts({
    traderName: 'cooldown-check-bal',
    cycleNumber: 302,
    now: new Date('2026-12-02T05:00:00Z'),
    config: unboundedAiManagedConfig('balanced'),
    account: { equity: 50, availableBalance: 50, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [d1],
    radarLeaderboard: [d1.radar],
    btcBenchmarkLine: 'BTCUSDT 60000',
    cooldownSymbols: new Set(['WLFIUSDT']),
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
  });
  assert.match(balBundle.volatilePrompt, /\[再入冷却中: 平仓后 120m 内禁止再入场/);
  assert.match(balBundle.systemPrompt, /风控硬底线 ≥ max\(1\.5%, 2\.4×ATR15m\)/);
});

test('★ 持仓标的档案屏蔽 ⚠贴墙 与 偏弱 标签并明示 AI500 评分回落禁据此平仓；非持仓仍保留 ⚠贴墙 且协议含单轮并行指引', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const heldBase = makeDossier('VVVUSDT', 23.3, true);
  const heldDossier: ManagedSymbolDossier = {
    ...heldBase,
    radar: {
      ...heldBase.radar,
      score: 45,
      tier: 'skip',
      bias: 'short',
      headroomToWallAtr: 0.5,
      wallBlocked: true,
      qualified: false,
    },
  };
  const nonHeldBase = makeDossier('TRAPUSDT', 12.5, false);
  const nonHeldDossier: ManagedSymbolDossier = {
    ...nonHeldBase,
    radar: {
      ...nonHeldBase.radar,
      score: 68,
      tier: 'watch',
      bias: 'long',
      headroomToWallAtr: 0.5,
      wallBlocked: true,
      qualified: false,
    },
  };

  const bundle = buildManagedPrompts({
    traderName: 'held-no-scare-check',
    cycleNumber: 302,
    now: new Date('2026-12-03T11:20:00Z'),
    config: cfg,
    account: { equity: 50, availableBalance: 40, unrealizedPnl: 2, marginUsed: 10, positionCount: 1 },
    positions: [],
    pendingEntries: [],
    dossiers: [heldDossier, nonHeldDossier],
    radarLeaderboard: [nonHeldDossier.radar, heldDossier.radar],
    btcBenchmarkLine: 'BTCUSDT 60000',
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
  });

  assert.match(bundle.systemPrompt, /绝不构成恐慌割肉依据/);
  assert.match(bundle.systemPrompt, /单轮直接调用 `finalize`/);

  const vvvHeader =
    bundle.volatilePrompt
      .split('\n')
      .find((line) => line.startsWith('## VVVUSDT [持仓中]')) ?? '';
  assert.ok(vvvHeader.length > 0, '必须包含 VVVUSDT 持仓中标题');
  assert.match(vvvHeader, /已持仓·AI500仅选币参考\(回落禁据此平仓\)/);
  assert.match(vvvHeader, /近端筹码 0\.5×ATR\(非平仓依据\)/);
  assert.doesNotMatch(vvvHeader, /⚠贴墙/);
  assert.doesNotMatch(vvvHeader, /偏弱|跳过/);

  const trapHeader =
    bundle.volatilePrompt
      .split('\n')
      .find((line) => line.startsWith('## TRAPUSDT —')) ?? '';
  assert.match(trapHeader, /⚠贴墙\(0\.5×ATR\)/, '非持仓开仓候选仍必须保留 ⚠贴墙 硬拦截标记');
});

test('★★★ #153 P2 #4/#5 & #154 P2 #9：closeReasonLabel 传 netPnl、!qualified&&score<75 标硬拦截告警、过滤价格失效笔记', () => {
  const cfg = unboundedAiManagedConfig('balanced');
  const dLowIgn = makeDossier('IGNLOWUSDT', 10, false);
  const weakIgnDossier: ManagedSymbolDossier = {
    ...dLowIgn,
    radar: {
      ...dLowIgn.radar,
      score: 68, // < 75
      tier: 'watch',
      bias: 'long',
      archetype: 'ignition',
      qualified: false,
      wallBlocked: false,
    },
  };

  const bundle = buildManagedPrompts({
    traderName: 'prompt-sync-check',
    cycleNumber: 1,
    now: new Date('2026-12-03T12:00:00Z'),
    config: cfg,
    account: { equity: 100, availableBalance: 100, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [weakIgnDossier],
    radarLeaderboard: [weakIgnDossier.radar],
    btcBenchmarkLine: 'BTCUSDT 95000',
    cycleIntervalMinutes: 15,
    memory: {
      performance: {
        windowHours: 24,
        totalTrades: 1,
        wins: 1,
        losses: 0,
        grossPnl: 5.2,
        totalFees: 0.2,
        totalFunding: 0,
        netPnl: 5,
        avgWin: 5,
        avgLoss: 0,
        realizedPayoffRatio: null,
        roundTripFeeRate: 0.001,
        byCloseReason: [],
        idleCycles: 0,
      },
      recentCloses: [
        {
          id: 1,
          traderId: 1,
          symbol: 'BTCUSDT',
          side: 'long',
          quantity: 0.01,
          entryPrice: 95_000,
          exitPrice: 95_520,
          leverage: 5,
          pnl: 5.2,
          entryFee: 0.1,
          exitFee: 0.1,
          fee: 0.2,
          fundingFee: 0,
          netPnl: 5.0,
          pnlPercent: 10,
          closeReason: 'stop_loss',
          closedAt: '2026-12-03T11:30:00Z',
          openedAt: '2026-12-03T11:00:00Z',
          holdMinutes: 30,
          source: 'bot',
          entryReason: null,
        },
      ],
      throttle: { entriesThisHour: 0, maxEntriesPerHour: 10, minutesSinceLastExit: null, reentryCooldownMinutes: 0 },
      recentRejections: [],
      lessons: [
        { symbol: 'ETHUSDT', closeReason: 'stop_loss', netPnl: -2.0, lesson: '追踪回撤过宽失利' },
      ],
    },
    managedNotes: [
      {
        id: 1,
        traderId: 1,
        symbol: 'IGNLOWUSDT',
        note: '旧的多头条件已穿破失效',
        triggerCondition: '突破 11.00 做多；若跌破 10.50 则失效',
        bias: 'long',
        confidence: 80,
        counterexamples: 0,
        effectiveWeight: 1,
        lastSeenInPoolAt: '2026-12-03T11:00:00Z',
        expiresAt: '2026-12-10T11:00:00Z',
        createdAt: '2026-12-03T11:00:00Z',
        updatedAt: '2026-12-03T11:00:00Z',
      },
    ],
  });

  // 1) closeReasonLabel 传入 netPnl 正/负值时分别输出 移动止损（保本离场） vs 触发止损
  assert.match(bundle.stablePrompt, /移动止损（保本离场）/);
  assert.match(bundle.stablePrompt, /触发止损/);

  // 2) !qualified && score < 75 的 ignition 候选不得输出「动量切入」，必须提示风控硬拦截
  assert.match(bundle.volatilePrompt, /未达强关注\(68<75\)且原型未达标: 风控硬拦截新开仓/);
  assert.doesNotMatch(bundle.volatilePrompt, /动量切入: 禁挂被动回踩限价/);

  // 3) 现价 10.00 已跌破失效位 10.50，失效笔记应被自动过滤不再误导模型
  assert.doesNotMatch(bundle.volatilePrompt, /旧的多头条件已穿破失效/);
  assert.ok(Array.isArray(bundle.renderedKlineTfsBySymbol?.['IGNLOWUSDT']));
});

test('★★★ P0/P1：临近下架标的仅排除非持仓候选、冷却映射屏蔽笔记触发、压缩保护器排除冷却期标的', async () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const nowMs = Date.UTC(2026, 11, 5, 4, 0, 0);
  const delistSoonMs = nowMs + 3 * 24 * 60 * 60 * 1000;

  const mkSymInfo = (name: string, deliveryDate: number): BinanceExchangeInfo['symbols'][number] => ({
    symbol: name,
    pair: name,
    contractType: 'PERPETUAL',
    deliveryDate,
    status: 'TRADING',
    baseAsset: name.replace('USDT', ''),
    quoteAsset: 'USDT',
    marginAsset: 'USDT',
    pricePrecision: 4,
    quantityPrecision: 3,
    baseAssetPrecision: 8,
    quotePrecision: 8,
    underlyingType: 'COIN',
    orderTypes: [],
    timeInForce: [],
    filters: [
      { filterType: 'PRICE_FILTER', tickSize: '0.001' },
      { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '100000' },
      { filterType: 'MIN_NOTIONAL', notional: '5' },
    ],
  });

  const registry = SymbolRegistry.fromExchangeInfo({
    exchangeFilters: [],
    rateLimits: [],
    serverTime: nowMs,
    symbols: [
      mkSymInfo('BTCUSDT', 4133404800000),
      mkSymInfo('ETHUSDT', 4133404800000),
      mkSymInfo('DELISTNEWUSDT', delistSoonMs),
      mkSymInfo('DELISTHELDUSDT', delistSoonMs),
      mkSymInfo('COOLNOTEUSDT', 0),
    ],
  });

  const sBtc15 = makeSeries(96, 68000, 0.0005, 15 * 60_000, 80_000_000, 0.56);
  const sBtc4h = makeSeries(60, 66000, 0.001, 4 * 3600_000, 500_000_000, 0.56);
  const sEth15 = makeSeries(96, 3200, 0.0006, 15 * 60_000, 40_000_000, 0.56);
  const sEth4h = makeSeries(60, 3100, 0.0015, 4 * 3600_000, 200_000_000, 0.56);
  const sDel15 = makeSeries(96, 10, 0.0012, 15 * 60_000, 3_000_000, 0.62);
  const sDel4h = makeSeries(60, 9, 0.002, 4 * 3600_000, 15_000_000, 0.6);
  const sCool15 = makeSeries(96, 5, 0.0008, 15 * 60_000, 2_500_000, 0.6);
  const sCool4h = makeSeries(60, 4.5, 0.002, 4 * 3600_000, 15_000_000, 0.58);
  const coolPrice = sCool15[sCool15.length - 1]!.close;

  const universe: RadarUniverseRow[] = [
    { symbol: 'BTCUSDT', price: sBtc15[95]!.close, quoteVolume24h: 8_000_000_000, changePercent24h: 1.5, high24h: 72000, low24h: 67000, fundingRate: 0.0001, openInterestUsd: 5_000_000_000 },
    { symbol: 'ETHUSDT', price: sEth15[95]!.close, quoteVolume24h: 4_000_000_000, changePercent24h: 2.0, high24h: 3500, low24h: 3100, fundingRate: 0.0001, openInterestUsd: 2_000_000_000 },
    { symbol: 'DELISTNEWUSDT', price: sDel15[95]!.close, quoteVolume24h: 200_000_000, changePercent24h: 12.0, high24h: 12, low24h: 9, fundingRate: 0.0001, openInterestUsd: 50_000_000 },
    { symbol: 'DELISTHELDUSDT', price: sDel15[95]!.close, quoteVolume24h: 200_000_000, changePercent24h: 12.0, high24h: 12, low24h: 9, fundingRate: 0.0001, openInterestUsd: 50_000_000 },
    { symbol: 'COOLNOTEUSDT', price: coolPrice, quoteVolume24h: 80_000_000, changePercent24h: 5.0, high24h: coolPrice * 1.03, low24h: coolPrice * 0.95, fundingRate: 0.0001, openInterestUsd: 25_000_000 },
  ];
  const kMap: Record<string, { '15m': Kline[]; '4h': Kline[]; '1m': Kline[] }> = {
    BTCUSDT: { '15m': sBtc15, '4h': sBtc4h, '1m': sBtc15.slice(-30) },
    ETHUSDT: { '15m': sEth15, '4h': sEth4h, '1m': sEth15.slice(-30) },
    DELISTNEWUSDT: { '15m': sDel15, '4h': sDel4h, '1m': sDel15.slice(-30) },
    DELISTHELDUSDT: { '15m': sDel15, '4h': sDel4h, '1m': sDel15.slice(-30) },
    COOLNOTEUSDT: { '15m': sCool15, '4h': sCool4h, '1m': sCool15.slice(-30) },
  };

  // 1) runManagedRadarCycle：非持仓 DELISTNEWUSDT 被排除，已持仓 DELISTHELDUSDT 必须保留；
  //    且处于 reentryCooldownUntilBySymbol 冷却中的 COOLNOTEUSDT 不得触发 noteTriggeredSymbols！
  const cycleRes = await runManagedRadarCycle({
    config: cfg,
    market: {
      openInterest: async () => 500_000,
      openInterestHist: async () => [
        { sumOpenInterest: '450000' },
        { sumOpenInterest: '470000' },
        { sumOpenInterest: '490000' },
        { sumOpenInterest: '500000' },
        { sumOpenInterest: '520000' },
      ],
    } as unknown as MarketPort,
    marketData: {
      getUniverseOverview: async () => universe,
      getKlines: async (sym: string, tf: '4h' | '15m' | '1m', count: number) => (kMap[sym]?.[tf] ?? []).slice(-count),
      buildSnapshot: async () => null,
    } as unknown as MarketDataService,
    registry,
    deltaTracker: new RadarDeltaTracker(),
    heldSymbols: ['DELISTHELDUSDT'],
    watchedSymbols: ['DELISTNEWUSDT'],
    existingSnapshots: [],
    activeNotes: [
      {
        id: 99,
        traderId: 1,
        symbol: 'COOLNOTEUSDT',
        note: '冷却中笔记',
        triggerCondition: `回踩 ${(coolPrice * 0.995).toFixed(3)}-${(coolPrice * 1.005).toFixed(3)} 低吸`,
        bias: 'long',
        confidence: 85,
        counterexamples: 0,
        effectiveWeight: 1,
        lastSeenInPoolAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 86_400_000).toISOString(),
        createdAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      },
    ],
    reentryCooldownUntilBySymbol: new Map([['COOLNOTEUSDT', nowMs + 30 * 60_000]]),
    nowMs,
  });

  assert.ok(!cycleRes.dossiers.some((d) => d.symbol === 'DELISTNEWUSDT'), '非持仓临近下架标的必须被候选池排除');
  assert.ok(!cycleRes.radarLeaderboard.some((c) => c.symbol === 'DELISTNEWUSDT'), '非持仓临近下架标的不得进雷达榜');
  assert.ok(cycleRes.dossiers.some((d) => d.symbol === 'DELISTHELDUSDT' && d.isHeld), '已持仓临近下架标的必须保留展开以供管理/平仓');
  assert.ok(!cycleRes.noteTriggeredSymbols.includes('COOLNOTEUSDT'), '处于再入冷却期内的标的不得被笔记触发');

  // 2) selectDossiersForCompaction（通过 buildManagedPrompts）：
  //    在多候选超额（8 个非持仓，Lv0 maxNonHeld=6）时，处于 cooldownSymbols 的强关注龙头与笔记触发标的
  //    不得进入 passiveNoteTriggered / topQualifiedLeaders 保护桶挤掉真正可交易的候选！
  const mkQual = (symbol: string, score: number, extra: Partial<ManagedSymbolDossier> = {}): ManagedSymbolDossier => {
    const base = makeDossier(symbol, 10, false);
    return {
      ...base,
      radar: {
        ...base.radar,
        score,
        tier: 'strong',
        qualified: true,
        wallBlocked: false,
        counterMacro: false,
        archetype: 'ignition',
        archetypeScore: score,
      },
      ...extra,
    };
  };

  const bundle = buildManagedPrompts({
    traderName: 'cooldown-compaction-check',
    cycleNumber: 401,
    now: new Date(nowMs),
    config: cfg,
    account: { equity: 200, availableBalance: 200, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [
      mkQual('COOLNOTE1USDT', 95, { isNoteTriggered: true }),
      mkQual('COOLLEAD1USDT', 94),
      mkQual('COOLLEAD2USDT', 93),
      mkQual('BTCUSDT', 76, { isCoreMajor: true }),
      mkQual('ETHUSDT', 75, { isCoreMajor: true }),
      mkQual('LIVELEAD1USDT', 86),
      mkQual('LIVELEAD2USDT', 84),
      mkQual('LIVENOTE1USDT', 80, { isNoteTriggered: true }),
      mkQual('LIVENOTE2USDT', 79, { isNoteTriggered: true }),
    ],
    radarLeaderboard: [],
    btcBenchmarkLine: 'BTCUSDT 68000',
    cooldownSymbols: new Set(['COOLNOTE1USDT', 'COOLLEAD1USDT', 'COOLLEAD2USDT']),
    noteTriggeredSymbols: new Set(['COOLNOTE1USDT', 'LIVENOTE1USDT', 'LIVENOTE2USDT']),
    cycleIntervalMinutes: 15,
    enableAgenticProtocol: true,
  });

  // 保护席位应完整留给 2 主流 (BTC/ETH) + 2 可交易强龙头 (LIVELEAD1/2) + 2 可交易笔记触发 (LIVENOTE1/2) = 6 个，
  // 处于冷却期的 COOLNOTE1/COOLLEAD1/COOLLEAD2 不得挤掉上述任何一个！
  assert.ok(bundle.volatilePrompt.includes('LIVELEAD1USDT'), '可交易强龙头 LIVELEAD1USDT 必须进入保护桶');
  assert.ok(bundle.volatilePrompt.includes('LIVELEAD2USDT'), '可交易强龙头 LIVELEAD2USDT 必须进入保护桶');
  assert.ok(bundle.volatilePrompt.includes('LIVENOTE1USDT'), '可交易笔记触发 LIVENOTE1USDT 必须进入保护桶');
  assert.ok(bundle.volatilePrompt.includes('LIVENOTE2USDT'), '可交易笔记触发 LIVENOTE2USDT 必须进入保护桶');
  assert.ok(!bundle.volatilePrompt.includes('COOLNOTE1USDT'), '冷却期笔记标的不得占用 passiveNoteTriggered 保护位');
  assert.ok(!bundle.volatilePrompt.includes('COOLLEAD1USDT'), '冷却期高分标的不得占用 topQualifiedLeaders 保护位');
});

test('★★★ 线上回归（HYPEUSDT 65分+回踩77未达标+笔记触发）：面板绝不隐藏硬拦截红牌，原型标题显式区分达标/未达标', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const dHype = makeDossier('HYPEUSDT', 58.24, false);
  const hypeUnqualified: ManagedSymbolDossier = {
    ...dHype,
    isNoteTriggered: true,
    radar: {
      ...dHype.radar,
      score: 65,
      tier: 'skip',
      bias: 'short',
      archetype: 'pullback',
      archetypeScore: 77,
      qualified: false,
      wallBlocked: false,
    },
  };
  const dEth = makeDossier('ETHUSDT', 1436, false);
  const ethQualified: ManagedSymbolDossier = {
    ...dEth,
    isNoteTriggered: false,
    radar: {
      ...dEth.radar,
      score: 65,
      tier: 'skip',
      bias: 'short',
      archetype: 'squeeze',
      archetypeScore: 79,
      qualified: true,
      wallBlocked: false,
    },
  };
  const dComp = makeDossier('COMPUSDT', 50, false);
  const compLowNote: ManagedSymbolDossier = {
    ...dComp,
    isNoteTriggered: true,
    radar: {
      ...dComp.radar,
      score: 70,
      tier: 'watch',
      bias: 'short',
      archetype: 'compression',
      archetypeScore: 80,
      qualified: false,
      wallBlocked: false,
    },
  };

  const bundle = buildManagedPrompts({
    traderName: 'hype-guard-sync',
    cycleNumber: 1952,
    now: new Date('2026-12-11T16:47:13Z'),
    config: cfg,
    account: { equity: 60, availableBalance: 60, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [hypeUnqualified, ethQualified, compLowNote],
    radarLeaderboard: [hypeUnqualified.radar, ethQualified.radar, compLowNote.radar],
    btcBenchmarkLine: 'BTCUSDT 46600',
    cycleIntervalMinutes: 15,
    calibration: { strongThreshold: 76, watchThreshold: 68 },
    noteTriggeredSymbols: ['HYPEUSDT', 'COMPUSDT'],
  });

  // 1) HYPEUSDT: 即使 isNoteTriggered=true，因 score 65<76 且 qualified=false，标题必须标未达标、不得标 ★笔记触发已到位、且必须显示硬拦截红牌
  const sectionOf = (sym: string): string => {
    const start = bundle.volatilePrompt.indexOf(`## ${sym}`);
    assert.ok(start >= 0, `缺少 ${sym} 段落`);
    const next = bundle.volatilePrompt.indexOf('\n## ', start + 4);
    return next >= 0 ? bundle.volatilePrompt.slice(start, next) : bundle.volatilePrompt.slice(start);
  };
  const hypeSection = sectionOf('HYPEUSDT');
  assert.match(hypeSection, /## HYPEUSDT — AI500 \*\*65\/100\*\*.*原型:趋势回踩\(77\)·未达标/);
  assert.match(hypeSection, /## HYPEUSDT[^\n]*笔记价位触达\(评分65<76未达标·禁开仓\)/);
  assert.doesNotMatch(hypeSection, /## HYPEUSDT[^\n]*★笔记触发已到位/);
  assert.match(
    hypeSection,
    /\[未达强关注\(65<76\)且原型未达标: 风控硬拦截新开仓，请 wait 或记观察笔记勿试探提交\]/,
  );

  // 2) ETHUSDT: 真正 qualified=true 的挤压原型必须标 ✓达标 且不挂低分硬拦截红牌
  const ethSection = sectionOf('ETHUSDT');
  assert.match(ethSection, /## ETHUSDT — AI500 \*\*65\/100\*\*.*原型:挤压回收\(79\)✓达标/);
  assert.ok(!ethSection.includes('风控硬拦截新开仓'), 'qualified=true 的 ETHUSDT 不得误挂硬拦截红牌');

  // 3) COMPUSDT: 波动压缩且 score 70<76 即使笔记触发也不得放行
  assert.match(bundle.volatilePrompt, /波动压缩蓄势预警: 仅蓄势预警且评分 70<76，笔记触发不豁免低分，风控硬拦截新开仓/);

  // 4) isNoteTriggerCandidateEligible 在 requireTradable=true 下与 Switch B 1:1 对齐
  assert.equal(
    isNoteTriggerCandidateEligible(
      { score: 65, bias: 'short', qualified: false, wallBlocked: false, counterMacro: false },
      'short',
      { strongThreshold: 76, requireTradable: true },
    ),
    false,
  );
  assert.equal(
    isNoteTriggerCandidateEligible(
      { score: 65, bias: 'short', qualified: true, wallBlocked: false, counterMacro: false },
      'short',
      { strongThreshold: 76, requireTradable: true },
    ),
    true,
  );
  assert.equal(
    isNoteTriggerCandidateEligible(
      { score: 76, bias: 'short', qualified: false, wallBlocked: false, counterMacro: false },
      'short',
      { strongThreshold: 76, requireTradable: true },
    ),
    true,
  );
});

test('★★★ 线上回归（同向连亏冷却实时同步）：冷却中直显精确剩余分钟并拦截同向标的，解禁后显式宣告解禁防误读历史拒单自封', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const dShort = makeDossier('BLESSUSDT', 0.0137, false);
  const blessShort: ManagedSymbolDossier = {
    ...dShort,
    radar: { ...dShort.radar, score: 79, tier: 'strong', bias: 'short', qualified: true, wallBlocked: false },
  };
  const dLong = makeDossier('PONSUSDT', 0.12, false);
  const ponsLong: ManagedSymbolDossier = {
    ...dLong,
    radar: { ...dLong.radar, score: 78, tier: 'strong', bias: 'long', qualified: true, wallBlocked: false },
  };

  // 1) 做空方向冷却中（08:28，距 10:05 解禁还剩 97 分钟）：总览行 + BLESS 空单标签提示冷却，反向 PONS 多单不受影响
  const nowCooling = new Date('2026-12-12T00:28:00.000Z'); // 08:28 UTC+8
  const coolingBundle = buildManagedPrompts({
    traderName: 'dir-cd-check',
    cycleNumber: 1988,
    now: nowCooling,
    config: cfg,
    account: { equity: 58, availableBalance: 58, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [blessShort, ponsLong],
    radarLeaderboard: [blessShort.radar, ponsLong.radar],
    btcBenchmarkLine: 'BTCUSDT 47300',
    cycleIntervalMinutes: 15,
    directionCooldown: {
      short: { consecutiveLosses: 5, untilMs: nowCooling.getTime() + 97 * 60_000 },
    },
  });
  assert.match(
    coolingBundle.volatilePrompt,
    /同向连亏冷却状态.*做空方向冷却中（连亏 5 笔，剩余 97 分钟，预计 10:05 UTC\+8 解禁/,
  );
  const blessCooling = coolingBundle.volatilePrompt.split('## BLESSUSDT')[1]!.split('\n## ')[0]!;
  assert.match(blessCooling, /\[做空同向连亏冷却中: 剩余 97m（约 10:05 UTC\+8 解禁），风控硬拦截新开做空/);
  const ponsCooling = coolingBundle.volatilePrompt.split('## PONSUSDT')[1]!.split('\n## ')[0]!;
  assert.ok(!ponsCooling.includes('同向连亏冷却中'), '做空冷却不得误伤反向做多标的');

  // 2) 冷却已到期（10:06，directionCooldown 为空对象 {}）：必须显式宣告“已解禁”，消除模型误读历史拒单残余 97m 的幻觉
  const unlockedBundle = buildManagedPrompts({
    traderName: 'dir-cd-check',
    cycleNumber: 1997,
    now: new Date('2026-12-12T02:06:00.000Z'), // 10:06 UTC+8
    config: cfg,
    account: { equity: 58, availableBalance: 58, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [blessShort, ponsLong],
    radarLeaderboard: [blessShort.radar, ponsLong.radar],
    btcBenchmarkLine: 'BTCUSDT 47300',
    cycleIntervalMinutes: 15,
    directionCooldown: {},
  });
  assert.match(unlockedBundle.volatilePrompt, /同向连亏冷却状态：多空均未冷却（已解禁，可正常评估新开仓/);
  assert.ok(!unlockedBundle.volatilePrompt.includes('同向连亏冷却中'), '解禁后标的卡片不得残留冷却拦截');
});

test('★★★ 线上回归（BTC 13:23 / INIT 02:36）：候选卡片明示 POC 禁设止损带，与 RiskEngine 筹码峰防守墙 1:1 对齐', () => {
  // 1) BTC 做多（48412, POC 47675.9, ATR15m 0.35% → 缓冲窗下限 0.80%）→ 明确标注 [47675.9..48063.2] 禁设
  const btcLongHint = formatPocStopGuardHint(48412, 47675.9, 'long', 0.35);
  assert.match(btcLongHint, /禁设多单止损带 \[47675\.9\.\.48063\.\d+\]/);
  assert.match(btcLongHint, /须 < 47675\.9 筹码峰外侧或留 >0\.80% 距/);

  // 2) INIT 做多（0.158, POC 0.1504, ATR15m 1.94%）→ 明确标注 1.94% 缓冲窗
  const initLongHint = formatPocStopGuardHint(0.158, 0.1504, 'long', 1.94);
  assert.match(initLongHint, /禁设多单止损带 \[0\.1504\.\.0\.153\d+\]/);
  assert.match(initLongHint, />1\.94% 距/);

  // 3) 空单上方 POC（57.46, POC 57.98, ATR15m 1.2%）→ 明确标注 [57.29..57.98] 禁设，须 > 57.98 外侧
  const solShortHint = formatPocStopGuardHint(57.46, 57.98, 'short', 1.2);
  assert.match(solShortHint, /禁设空单止损带 \[57\.29\d*\.\.57\.98\]/);
  assert.match(solShortHint, /须 > 57\.98 筹码峰外侧或留 >1\.20% 距/);

  // 4) POC 在盈利侧（做多时 POC 高于现价）或中性方向 → 不输出误导提示
  assert.equal(formatPocStopGuardHint(48412, 49000, 'long', 0.8), '');
  assert.equal(formatPocStopGuardHint(48412, 47675.9, 'neutral', 0.8), '');
});

test('★★★ 实盘追尾/加仓上限/1.8×名义帽回归：formatTailChaseHints 精准标记尖顶地板追尾与24h极端加速，addCount≥1 抑制二次加仓指引', () => {
  // 1) 15m/1m 均在尖顶极值（≥92%）+ 24h极端加速（+22.4% & ATR 2.3%）→ 输出两条精准警示
  const k15Pump = makeSeries(16, 10, 0.008, 15 * 60_000);
  const k1mPump = makeSeries(20, k15Pump[k15Pump.length - 1]!.close * 0.99, 0.001, 60_000);
  const pumpPeak = k1mPump[k1mPump.length - 1]!.high;
  const pumpHints = formatTailChaseHints({
    bias: 'long',
    price: pumpPeak,
    klines15m: k15Pump,
    klines1m: k1mPump,
    atr15mPct: 2.3,
    change24hPct: 22.4,
  });
  assert.equal(pumpHints.length, 2);
  assert.match(pumpHints[0]!, /⚠24h极端加速.*自动半仓×0\.5/);
  assert.match(pumpHints[1]!, /⚠贴边极值.*尖顶端/);

  // 2) 回踩中段（LIT 风格健康回踩，处区间 55%，24h +8%）→ 零噪音静默
  const midPrice = (k15Pump[k15Pump.length - 12]!.low + pumpPeak) / 2;
  const calmHints = formatTailChaseHints({
    bias: 'long',
    price: midPrice,
    klines15m: k15Pump,
    klines1m: k1mPump,
    atr15mPct: 1.5,
    change24hPct: 8.0,
  });
  assert.equal(calmHints.length, 0);

  // 3) 平衡档保留 1.8× 单仓名义硬帽与最多加仓 1 次；进取档放宽至 3.0× 单仓名义硬帽与最多加仓 2 次
  const cfg = unboundedAiManagedConfig('balanced');
  const held = makeDossier('SOLUSDT', 106, true);
  const lowAtrBtc = makeDossier('BTCUSDT', 90_000, false);
  lowAtrBtc.radar.metrics.atr15mPct = 0.35; // 2.0×ATR=0.70% < 0.9% 地板
  const heldPos = {
    id: 1,
    traderId: 21,
    symbol: 'SOLUSDT',
    side: 'long' as const,
    quantity: 2,
    entryPrice: 100,
    markPrice: 106,
    leverage: 10,
    liquidationPrice: 91,
    unrealizedPnl: 12,
    unrealizedPnlPercent: 60,
    peakPnlPercent: 60,
    marginUsed: 20,
    notional: 212,
    stopLoss: 96,
    takeProfit: 120,
    openedAt: '2026-12-13T00:00:00.000Z',
    openReasoning: 'breakout',
  };
  const snap = {
    symbol: 'SOLUSDT',
    price: 106,
    changePercent24h: 6,
    volume24h: 100_000_000,
    fundingRate: 0.0001,
    timeframes: [],
    derivatives: null,
    quant: null,
  } as unknown as MarketSnapshot;

  const withoutAdd = buildManagedPrompts({
    traderName: 'add-cap-check',
    cycleNumber: 500,
    now: new Date('2026-12-13T08:00:00.000Z'),
    config: cfg,
    account: { equity: 50, availableBalance: 30, unrealizedPnl: 12, marginUsed: 20, positionCount: 1 },
    positions: [{ position: heldPos, snapshot: snap, holdingMinutes: 60 }],
    pendingEntries: [],
    dossiers: [held, lowAtrBtc],
    radarLeaderboard: [held.radar, lowAtrBtc.radar],
    btcBenchmarkLine: 'BTCUSDT 90000',
    cycleIntervalMinutes: 15,
    addCountBySymbol: new Map([['SOLUSDT', 0]]),
  });
  assert.match(withoutAdd.volatilePrompt, /★可无风险加仓/);
  // 验证平衡档系统提示词明示单仓名义上限 ≤ 权益 1.8× 与单笔持仓最多加仓 1 次
  assert.match(withoutAdd.systemPrompt, /权益 1\.8×/);
  assert.match(withoutAdd.systemPrompt, /最多加仓 1 次/);

  const withOneAdd = buildManagedPrompts({
    traderName: 'add-cap-check',
    cycleNumber: 501,
    now: new Date('2026-12-13T08:15:00.000Z'),
    config: cfg,
    account: { equity: 50, availableBalance: 30, unrealizedPnl: 12, marginUsed: 20, positionCount: 1 },
    positions: [{ position: heldPos, snapshot: snap, holdingMinutes: 75 }],
    pendingEntries: [],
    dossiers: [held, lowAtrBtc],
    radarLeaderboard: [held.radar, lowAtrBtc.radar],
    btcBenchmarkLine: 'BTCUSDT 90000',
    cycleIntervalMinutes: 15,
    addCountBySymbol: new Map([['SOLUSDT', 1]]),
  });
  assert.doesNotMatch(withOneAdd.volatilePrompt, /★可无风险加仓/, '平衡档已加仓 1 次的持仓不得再诱导二次金字塔滚仓');

  // 进取档验证：3.0× 单仓名义硬帽 + 最多加仓 2 次（addCount=1 仍允许第 2 次顺势滚仓，addCount=2 才停止提示）
  const aggCfg = unboundedAiManagedConfig('aggressive');
  const aggWithOneAdd = buildManagedPrompts({
    traderName: 'add-cap-check-agg',
    cycleNumber: 502,
    now: new Date('2026-12-13T08:15:00.000Z'),
    config: aggCfg,
    account: { equity: 50, availableBalance: 30, unrealizedPnl: 12, marginUsed: 20, positionCount: 1 },
    positions: [{ position: heldPos, snapshot: snap, holdingMinutes: 75 }],
    pendingEntries: [],
    dossiers: [held, lowAtrBtc],
    radarLeaderboard: [held.radar, lowAtrBtc.radar],
    btcBenchmarkLine: 'BTCUSDT 90000',
    cycleIntervalMinutes: 15,
    addCountBySymbol: new Map([['SOLUSDT', 1]]),
  });
  assert.match(aggWithOneAdd.systemPrompt, /权益 3\.0×/);
  assert.match(aggWithOneAdd.systemPrompt, /最多加仓 2 次/);
  assert.match(aggWithOneAdd.volatilePrompt, /★可无风险加仓/, '进取档 addCount=1 仍允许第 2 次顺势滚仓');
  const aggWithTwoAdds = buildManagedPrompts({
    traderName: 'add-cap-check-agg',
    cycleNumber: 503,
    now: new Date('2026-12-13T08:30:00.000Z'),
    config: aggCfg,
    account: { equity: 50, availableBalance: 30, unrealizedPnl: 12, marginUsed: 20, positionCount: 1 },
    positions: [{ position: heldPos, snapshot: snap, holdingMinutes: 90 }],
    pendingEntries: [],
    dossiers: [held, lowAtrBtc],
    radarLeaderboard: [held.radar, lowAtrBtc.radar],
    btcBenchmarkLine: 'BTCUSDT 90000',
    cycleIntervalMinutes: 15,
    addCountBySymbol: new Map([['SOLUSDT', 2]]),
  });
  assert.doesNotMatch(aggWithTwoAdds.volatilePrompt, /★可无风险加仓/, '进取档已加仓 2 次须停止诱导加仓');
});

test('★★★ 线上回归（#2319 BTC $45,510）：步长取整最小合法额（0.002 BTC=$91.02）穿透至 Prompt 物理不可开标记，杜绝空耗开仓窗口', () => {
  // 1) 纯函数验证：BTC @ 45,510，minNotional=$50，stepSize=0.001 → 0.001=$45.51 不合法，最小合法额必须是 0.002=$91.02
  const btcMin45k = computeMinLegalOrderNotional({
    price: 45_510,
    minNotionalUsd: 50,
    stepSize: 0.001,
    minQty: 0.001,
  });
  assert.ok(Math.abs(btcMin45k - 91.02) < 1e-6, `BTC @ 45510 最小合法额应为 $91.02，实得 ${btcMin45k}`);
  // BTC @ 55,000 → 0.001=$55 >= $50，单步即可合法
  const btcMin55k = computeMinLegalOrderNotional({
    price: 55_000,
    minNotionalUsd: 50,
    stepSize: 0.001,
    minQty: 0.001,
  });
  assert.ok(Math.abs(btcMin55k - 55) < 1e-6);

  // 2) Prompt 端到端验证：平衡档权益 $48.5（1.8×=$87.30）+ 深度防御 65%，BTC @ 45,510 必须标红 [当前资金物理不可开]
  const cfg = unboundedAiManagedConfig('balanced');
  const btcDossier = makeDossier('BTCUSDT', 45_510, false);
  btcDossier.minNotionalUsd = 50;
  btcDossier.stepSize = 0.001;
  btcDossier.minQty = 0.001;
  btcDossier.radar.metrics.price = 45_510;
  btcDossier.radar.metrics.atr15mPct = 0.65;

  const bundle = buildManagedPrompts({
    traderName: 'step-min-check',
    cycleNumber: 2319,
    now: new Date('2026-12-15T02:23:00.000Z'),
    config: cfg,
    account: { equity: 48.5, availableBalance: 48.5, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [btcDossier],
    radarLeaderboard: [btcDossier.radar],
    btcBenchmarkLine: 'BTCUSDT 45510',
    cycleIntervalMinutes: 15,
    dynamicRiskThrottle: {
      scale: 0.65,
      regime: 'defense',
      reasons: ['总回撤 33%'],
      dailyBreakerUsage: 0.1,
      totalBreakerUsage: 0.82,
      consecutiveLosses: 5,
    },
  });
  assert.match(bundle.volatilePrompt, /步长实需 \$91\.02/);
  assert.match(bundle.volatilePrompt, /当前资金物理不可开.*步长最小合法额 \$91\.02/);
});

test('★★★ V3 Prompt 瘦身回归：systemPrompt 全档位 ≤ 2,800 字、ignition 豁免贴边与过伸、distEma20Atr≥3.5、POC/高波止损夹缝提示、intel/regimeV2 宏观栏', () => {
  // 1) 三档 × 双协议下 systemPrompt 全部严格 ≤ 2,800 字（守住 ≤ 3,000 红线），且不含消极观望诱导
  for (const profile of ['conservative', 'balanced', 'aggressive'] as const) {
    for (const enableAgenticProtocol of [true, false]) {
      const b = buildManagedPrompts({
        traderName: 'len-check',
        cycleNumber: 1,
        now: new Date('2026-12-19T08:00:00Z'),
        config: unboundedAiManagedConfig(profile),
        account: { equity: 100, availableBalance: 100, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
        positions: [],
        pendingEntries: [],
        dossiers: [],
        radarLeaderboard: [],
        btcBenchmarkLine: null,
        cycleIntervalMinutes: 15,
        enableAgenticProtocol,
      });
      assert.ok(
        b.systemPrompt.length <= 2_800,
        `${profile}(agentic=${enableAgenticProtocol}) systemPrompt 超限: ${b.systemPrompt.length}`,
      );
      assert.ok(b.systemPrompt.length <= 3_000);
      assert.doesNotMatch(b.systemPrompt, /输出 `wait`\/`skip` 是最优决策/);
      assert.match(b.systemPrompt, /严禁因微幅波动把顺势赢单切成 `\+0\.3U` 碎肉减仓/);
    }
  }

  // 2) formatTailChaseHints：健康早期真突破（ignition/早期放量起爆/蓄势放量突破）豁免 [⚠贴边极值]
  const k15Pump = makeSeries(16, 10, 0.008, 15 * 60_000);
  const k1mPump = makeSeries(20, k15Pump[k15Pump.length - 1]!.close * 0.99, 0.001, 60_000);
  const pumpPeak = k1mPump[k1mPump.length - 1]!.high;
  const exemptHints = formatTailChaseHints({
    bias: 'long',
    price: pumpPeak,
    klines15m: k15Pump,
    klines1m: k1mPump,
    atr15mPct: 1.8,
    change24hPct: 12.0,
    archetype: 'ignition',
    tags: ['早期放量起爆'],
    bodyRatio15m: 0.65,
  });
  assert.equal(
    exemptHints.some((h) => h.includes('⚠贴边极值')),
    false,
    '健康早期放量起爆(bodyRatio>=0.50, 无插针警示, |24h|<25%)必须豁免贴边极值警示',
  );

  // 带长上影插针警惕或实体比 <0.50 或 |24h|>=25% 则不予豁免
  for (const caseInput of [
    { archetype: 'ignition' as const, tags: ['长上影插针警惕'], bodyRatio15m: 0.65, change24hPct: 12.0 },
    { archetype: 'ignition' as const, tags: ['早期放量起爆'], bodyRatio15m: 0.42, change24hPct: 12.0 },
    { archetype: 'none' as const, tags: ['蓄势放量突破'], bodyRatio15m: 0.7, change24hPct: 26.0 },
  ]) {
    const blocked = formatTailChaseHints({
      bias: 'long',
      price: pumpPeak,
      klines15m: k15Pump,
      klines1m: k1mPump,
      atr15mPct: 1.8,
      ...caseInput,
    });
    assert.ok(
      blocked.some((h) => h.includes('⚠贴边极值')),
      `不满足豁免条件时应保留贴边极值警示: ${JSON.stringify(caseInput)}`,
    );
  }

  // 3) renderDossierBlock：distEma20Atr 门槛上调至 >= 3.5，且健康 ignition 全面豁免 [急拉过伸]
  const cfg = unboundedAiManagedConfig('aggressive');
  const dBelow = makeDossier('BELOWUSDT', 10, false);
  dBelow.radar = {
    ...dBelow.radar,
    score: 80,
    tier: 'strong',
    archetype: 'pullback',
    qualified: true,
    tags: [],
    metrics: { ...dBelow.radar.metrics, distEma20Atr: 3.4, atr15mPct: 1.5, change24hPct: 10 },
  };
  const dOver = makeDossier('OVERUSDT', 10, false);
  dOver.radar = {
    ...dOver.radar,
    score: 80,
    tier: 'strong',
    archetype: 'pullback',
    qualified: true,
    tags: [],
    metrics: { ...dOver.radar.metrics, distEma20Atr: 3.5, atr15mPct: 1.5, change24hPct: 10 },
  };
  const dIgn = makeDossier('IGNUSDT', 10, false);
  dIgn.radar = {
    ...dIgn.radar,
    score: 82,
    tier: 'strong',
    archetype: 'ignition',
    qualified: true,
    tags: ['早期放量起爆'],
    metrics: { ...dIgn.radar.metrics, distEma20Atr: 3.8, bodyRatio15m: 0.68, atr15mPct: 1.5, change24hPct: 12 },
  };
  // 避免 volumeProfile 在构造夹具中意外触发 POC 夹缝提示
  dBelow.volumeProfile = null;
  dOver.volumeProfile = null;
  dIgn.volumeProfile = null;

  const overBundle = buildManagedPrompts({
    traderName: 'overext-check',
    cycleNumber: 2,
    now: new Date('2026-12-19T08:05:00Z'),
    config: cfg,
    account: { equity: 100, availableBalance: 100, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [dBelow, dOver, dIgn],
    radarLeaderboard: [],
    btcBenchmarkLine: 'BTCUSDT 95000',
    cycleIntervalMinutes: 15,
  });
  const secOf = (sym: string): string => overBundle.volatilePrompt.split(`## ${sym}`)[1]!.split('\n## ')[0]!;
  assert.doesNotMatch(secOf('BELOWUSDT'), /\[急拉过伸/, 'distEma20Atr=3.4 不得误报急拉过伸');
  assert.match(secOf('OVERUSDT'), /\[急拉过伸 3\.5×ATR/, 'distEma20Atr=3.5 应提示急拉过伸');
  assert.doesNotMatch(secOf('IGNUSDT'), /\[急拉过伸/, '健康早期起爆 ignition 即使 3.8×ATR 也应豁免急拉过伸');

  // 4) tradabilityNote：高波币 minLegalStopPct > maxInitialStopPct 与 POC 夹缝 (< 0.25%) 前置 skip 提示
  const highAtrDossier = makeDossier('ZILUSDT', 0.02, false);
  highAtrDossier.radar = {
    ...highAtrDossier.radar,
    score: 80,
    tier: 'strong',
    qualified: true,
    metrics: { ...highAtrDossier.radar.metrics, atr15mPct: 3.0 }, // 1.6 * 3.0 = 4.8% > 4.5%
  };
  const pocPinchDossier = makeDossier('PINCHUSDT', 100, false);
  pocPinchDossier.radar = {
    ...pocPinchDossier.radar,
    score: 79,
    tier: 'strong',
    bias: 'long',
    qualified: true,
    metrics: { ...pocPinchDossier.radar.metrics, price: 100, atr15mPct: 2.5 }, // min=4.0%, max=4.5%, wallProx=2.5%
  };
  pocPinchDossier.volumeProfile = {
    price: 100,
    poc: 95.65, // 距现价 4.35%，禁设带 [1.85%, 4.35%]，仅剩 (4.35, 4.50] = 0.15% < 0.25%
    pocOffsetPct: -4.35,
    val: 94,
    vah: 98,
    valOffsetPct: -6,
    vahOffsetPct: -2,
    pricePosition: 'above_va',
    upperWall: null,
    lowerWall: null,
    nearestShortLiq: null,
    nearestLongLiq: null,
    liquidationZones: [],
  };
  const pinchBundle = buildManagedPrompts({
    traderName: 'pinch-check',
    cycleNumber: 3,
    now: new Date('2026-12-19T08:10:00Z'),
    config: cfg,
    account: { equity: 500, availableBalance: 500, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [highAtrDossier, pocPinchDossier],
    radarLeaderboard: [],
    btcBenchmarkLine: 'BTCUSDT 95000',
    cycleIntervalMinutes: 15,
  });
  const zilSec = pinchBundle.volatilePrompt.split('## ZILUSDT')[1]!.split('\n## ')[0]!;
  const pinchSec = pinchBundle.volatilePrompt.split('## PINCHUSDT')[1]!.split('\n## ')[0]!;
  assert.match(zilSec, /\[止损底线超硬上限\/POC夹缝·建议 skip: min 4\.80% > 上限 4\.5%\]/);
  assert.match(pinchSec, /\[止损底线超硬上限\/POC夹缝·建议 skip: POC缓冲后合法止损窗仅 0\.15% < 0\.25%\]/);

  // 5) intelSummary & marketRegimeV2Summary：有值渲染在 volatilePrompt 顶部宏观栏，无值 0 字符噪音，且不影响 stablePrompt
  const withIntel = buildManagedPrompts({
    traderName: 'intel-check',
    cycleNumber: 4,
    now: new Date('2026-12-19T08:15:00Z'),
    config: cfg,
    account: { equity: 500, availableBalance: 500, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [],
    radarLeaderboard: [],
    btcBenchmarkLine: 'BTCUSDT 95000',
    marketRegimeV2Summary: '活跃震荡(range_active · 趋势0.5/扫损1.0)',
    intelSummary: '恐慌贪婪 68 · 今晚无重磅宏观决议',
    cycleIntervalMinutes: 15,
  });
  const withoutIntel = buildManagedPrompts({
    traderName: 'intel-check',
    cycleNumber: 4,
    now: new Date('2026-12-19T08:15:00Z'),
    config: cfg,
    account: { equity: 500, availableBalance: 500, unrealizedPnl: 0, marginUsed: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [],
    radarLeaderboard: [],
    btcBenchmarkLine: 'BTCUSDT 95000',
    intelSummary: null,
    marketRegimeV2Summary: '   ',
    cycleIntervalMinutes: 15,
  });
  assert.match(withIntel.volatilePrompt, /- 全市场格局 V2：活跃震荡\(range_active · 趋势0\.5\/扫损1\.0\)/);
  assert.match(withIntel.volatilePrompt, /- 宏观情绪与事件排雷：恐慌贪婪 68 · 今晚无重磅宏观决议/);
  assert.doesNotMatch(withoutIntel.volatilePrompt, /全市场格局 V2|宏观情绪与事件排雷/);
  assert.equal(withIntel.stablePrompt, withoutIntel.stablePrompt);
});

test('极端逆向资金费警示：候选卡片显式标出禁开空/禁开多红牌', () => {
  const cfg = unboundedAiManagedConfig('aggressive');
  const negFunding = makeDossier('OUSDT', 0.56, false);
  negFunding.radar = {
    ...negFunding.radar,
    bias: 'short',
    score: 85,
    tier: 'strong',
    qualified: true,
    metrics: { ...negFunding.radar.metrics, fundingRatePct: -0.35 },
  };
  const posFunding = makeDossier('HOTUSDT', 1.2, false);
  posFunding.radar = {
    ...posFunding.radar,
    bias: 'long',
    score: 84,
    tier: 'strong',
    qualified: true,
    metrics: { ...posFunding.radar.metrics, fundingRatePct: 0.3 },
  };
  const bundle = buildManagedPrompts({
    traderName: 'funding-guard-prompt',
    cycleNumber: 1,
    now: new Date('2026-12-20T08:00:00Z'),
    config: cfg,
    account: { equity: 500, availableBalance: 500, marginUsed: 0, unrealizedPnl: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [negFunding, posFunding],
    radarLeaderboard: [],
    btcBenchmarkLine: 'BTCUSDT 95000',
    cycleIntervalMinutes: 15,
  });
  const oSec = bundle.volatilePrompt.split('## OUSDT')[1]!.split('\n## ')[0]!;
  const hotSec = bundle.volatilePrompt.split('## HOTUSDT')[1]!.split('\n## ')[0]!;
  assert.match(oSec, /\[⛔极端负费率\(-0\.350%\)·风控硬禁开空\]/);
  assert.match(hotSec, /\[⛔极端正费率\(\+0\.300%\)·风控硬禁开多\]/);
});

test('全市场格局 V2 活跃门控渲染：dead_chop 显示硬暂停提示，0.75 同步下调同向风险上限与单笔参考预算', () => {
  const cfg = unboundedAiManagedConfig('balanced');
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
  const d = makeDossier('SOLUSDT', 150, false);
  d.radar = { ...d.radar, bias: 'long', score: 86, tier: 'strong', qualified: true };

  const deadBundle = buildManagedPrompts({
    traderName: 'regime-v2-dead-chop',
    cycleNumber: 2,
    now: new Date('2026-12-20T08:00:00Z'),
    config: cfg,
    account: { equity: 1000, availableBalance: 1000, marginUsed: 0, unrealizedPnl: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [d],
    radarLeaderboard: [],
    btcBenchmarkLine: 'BTCUSDT 95000',
    cycleIntervalMinutes: 15,
    marketRegimeV2: {
      regime: 'dead_chop',
      trendWeight: 0,
      sweepWeight: 0,
      riskScale: 0.5,
      summary: '死水横盘(ATR中位=0.30%)',
      btcMacro: fakeMacro,
    },
  });
  assert.match(deadBundle.volatilePrompt, /全市场格局 V2：死水横盘\(ATR中位=0\.30%\) \[⛔硬门控已激活：风控硬暂停新开仓，仅维护已有持仓\]/);

  const scaledBundle = buildManagedPrompts({
    traderName: 'regime-v2-scaled',
    cycleNumber: 3,
    now: new Date('2026-12-20T08:00:00Z'),
    config: cfg,
    account: { equity: 1000, availableBalance: 1000, marginUsed: 0, unrealizedPnl: 0, positionCount: 0 },
    positions: [],
    pendingEntries: [],
    dossiers: [d],
    radarLeaderboard: [],
    btcBenchmarkLine: 'BTCUSDT 95000',
    cycleIntervalMinutes: 15,
    marketRegimeV2: {
      regime: 'range_active',
      trendWeight: 0.5,
      sweepWeight: 0.5,
      riskScale: 0.75,
      summary: '高活性震荡',
      btcMacro: fakeMacro,
    },
  });
  // balanced 同向风险上限 5.5% × 0.75 = 4.125% → 显示 4.1%
  assert.match(scaledBundle.volatilePrompt, /多头 0\.00%\/4\.1%/);
  assert.match(scaledBundle.volatilePrompt, /\[风险系数×0\.75：风控已同步下调单笔与同向风险上限\]/);
});
