/**
 * `ai_native` 核心引擎、15 工具箱与动态简报 100% 离线单元测试（零外网请求）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  AiNativePlaybookRule,
  Kline,
  PositionView,
  SymbolInfo,
  Timeframe,
} from '@aq/shared';

import { buildOrderBookDepthSnapshot } from '../binance/market.js';
import { toGeminiSchema } from '../llm/gemini.js';
import type { ChatMessage, ToolCall, ToolChoice, ToolSpec } from '../llm/types.js';
import type { ManagedChatModel } from '../managed/engine.js';
import type { ManagedNote } from '../managed/notes.js';
import type { PositionThesis } from '../managed/thesis.js';
import type { IntelBriefResult } from '../radar/intelHub.js';
import type { MarketScanRow } from './calculators.js';
import {
  applyAiNativePendingThesisUpdate,
  runAiNativeCycle,
  type AiNativeEngineDeps,
} from './engine.js';
import {
  AI_NATIVE_SYSTEM_PROMPT,
  buildAiNativeBrief,
  MAX_AI_NATIVE_BRIEF_BYTES,
} from './prompt.js';
import {
  AI_NATIVE_READ_ONLY_TOOLS,
  AI_NATIVE_TOOL_SPECS,
  createAiNativeToolCycleState,
  executeAiNativeTool,
  executeAiNativeToolBatch,
  MAX_TOOL_RESULT_CHARS,
  MIN_SCAN_VOL_24H_USD,
  serializeToolResult,
  type AiNativeNotesStorePort,
  type AiNativePlaybookStorePort,
  type AiNativeThesisStorePort,
} from './tools.js';

/* -------------------------------------------------------------------------- */
/*  Deterministic Fixtures                                                     */
/* -------------------------------------------------------------------------- */

const BASE_NOW_MS = Date.parse('2026-12-07T04:00:00.000Z'); // 12:00 UTC+8

function makeKlines(
  count: number,
  startPrice: number,
  stepPct: number,
  intervalMs = 15 * 60_000,
): Kline[] {
  const out: Kline[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i += 1) {
    const wave = Math.sin(i * 0.55) * 0.004;
    const next = Math.max(0.001, price * (1 + stepPct / 100 + wave));
    const high = Math.max(price, next) * 1.005;
    const low = Math.min(price, next) * 0.995;
    const vol = 1000 + (i % 7) * 200;
    const openTime = BASE_NOW_MS - (count - i) * intervalMs;
    out.push({
      openTime,
      open: Number(price.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(next.toFixed(4)),
      volume: vol,
      closeTime: openTime + intervalMs - 1,
      quoteVolume: vol * next,
      trades: 120,
      takerBuyBase: vol * 0.56,
      takerBuyQuote: vol * next * 0.56,
    });
    price = next;
  }
  return out;
}

function makeUniverseRows(): MarketScanRow[] {
  return [
    {
      symbol: 'BTCUSDT',
      price: 90_000,
      quoteVolume24h: 15_000_000_000,
      changePercent24h: 2.4,
      change1hPct: 0.4,
      change4hPct: 1.1,
      high24h: 91_200,
      low24h: 87_500,
      fundingRate: 0.0001,
      openInterestUsd: 8_000_000_000,
    },
    {
      symbol: 'ETHUSDT',
      price: 3_200,
      quoteVolume24h: 6_000_000_000,
      changePercent24h: 3.1,
      change1hPct: 0.6,
      change4hPct: 1.5,
      high24h: 3_250,
      low24h: 3_080,
      fundingRate: 0.00012,
      openInterestUsd: 3_500_000_000,
    },
    {
      symbol: 'SOLUSDT',
      price: 150,
      quoteVolume24h: 1_800_000_000,
      changePercent24h: 7.5,
      change1hPct: 1.8,
      change4hPct: 4.2,
      high24h: 152,
      low24h: 138,
      fundingRate: -0.00035,
      openInterestUsd: 900_000_000,
      oiChangePct: 14.2,
    },
    {
      symbol: 'AAVEUSDT',
      price: 210,
      quoteVolume24h: 90_000_000,
      changePercent24h: -3.2,
      change1hPct: -0.5,
      change4hPct: -1.6,
      high24h: 228,
      low24h: 208,
      fundingRate: -0.0002,
      openInterestUsd: 45_000_000,
    },
    {
      symbol: 'TAOUSDT',
      price: 420,
      quoteVolume24h: 120_000_000,
      changePercent24h: 9.8,
      high24h: 425,
      low24h: 380,
      fundingRate: 0.00045,
      openInterestUsd: 60_000_000,
    },
    {
      symbol: 'TINYUSDT',
      price: 0.5,
      quoteVolume24h: 1_200_000, // 低于 300 万 U 硬地板，必须被剔除
      changePercent24h: 45,
      high24h: 0.55,
      low24h: 0.35,
      fundingRate: 0.001,
      openInterestUsd: 500_000,
    },
    {
      symbol: 'USDCUSDT',
      price: 1.0,
      quoteVolume24h: 500_000_000,
      changePercent24h: 0.01,
      high24h: 1.001,
      low24h: 0.999,
      fundingRate: 0,
      openInterestUsd: 50_000_000,
    },
  ];
}

function makeOpenPosition(overrides: Partial<PositionView> = {}): PositionView {
  return {
    id: 1,
    traderId: 23,
    symbol: 'ETHUSDT',
    side: 'long',
    quantity: 0.05,
    entryPrice: 3100,
    markPrice: 3200,
    leverage: 5,
    liquidationPrice: 2500,
    unrealizedPnl: 5,
    unrealizedPnlPercent: 16.13,
    peakPnlPercent: 20,
    marginUsed: 31,
    notional: 160,
    stopLoss: 3000,
    takeProfit: null,
    openedAt: '2026-12-07T01:00:00.000Z',
    openReasoning: '突破回踩确认',
    ...overrides,
  };
}

function makeSymbolInfo(symbol: string, tickSize = 0.01, stepSize = 0.01, minNotional = 5): SymbolInfo {
  return {
    symbol,
    baseAsset: symbol.replace(/USDT$/, ''),
    quoteAsset: 'USDT',
    status: 'TRADING',
    pricePrecision: 2,
    quantityPrecision: 2,
    tickSize,
    stepSize,
    minQty: stepSize,
    maxQty: 1_000_000,
    minNotional,
    contractSize: 1,
  };
}

function makeIntelBrief(): IntelBriefResult {
  return {
    scope: 'all',
    symbol: null,
    generatedAt: '2026-12-07T04:00:00.000Z',
    generatedAtBeijing: '12-07 12:00',
    enabled: true,
    macro: [
      {
        id: 'm1',
        kind: 'upcoming',
        severity: 'warn',
        title: '美国 CPI 年率',
        detail: '预 2.7% / 前 2.6%',
        eventAt: '2026-12-07T13:30:00.000Z',
        eventAtBeijing: '12-07 21:30',
        minutesUntil: 570,
        forecast: '2.7%',
        previous: '2.6%',
        source: 'faireconomy',
      },
    ],
    announcements: [
      {
        id: 'a1',
        severity: 'info',
        category: 'exchange_listing',
        tag: '上新',
        title: '币安合约上线新标的',
        detail: 'SOL 生态热度提升',
        symbols: ['SOLUSDT'],
        eventAt: '2026-12-07T03:00:00.000Z',
        eventAtBeijing: '12-07 11:00',
        source: 'binance_cms',
        evidenceTitle: 'Binance Futures Will Launch XYZUSDT',
        url: null,
      },
    ],
    news: [
      {
        id: 'n1',
        source: 'coindesk_rss',
        sourceLabel: 'CoinDesk',
        title: 'Bitcoin holds $90K ahead of inflation print',
        summary: 'BTC consolidates near highs.',
        url: null,
        symbols: ['BTCUSDT'],
        severity: 'warn',
        publishedAt: '2026-12-07T03:30:00.000Z',
        publishedAtBeijing: '12-07 11:30',
        publishedAtMs: BASE_NOW_MS - 30 * 60_000,
      },
    ],
    sentiment: {
      value: 62,
      classification: 'Greed',
      delta1d: 3,
      delta7d: 8,
      history7d: [{ value: 62, classification: 'Greed', timestamp: '2026-12-07T00:00:00.000Z' }],
      updatedAt: '2026-12-07T00:00:00.000Z',
    },
    defi: {
      stablecoins: {
        totalCirculatingUsd: 195_000_000_000,
        change1dUsd: 400_000_000,
        change1dPct: 0.21,
        change7dUsd: 2_500_000_000,
        change7dPct: 1.3,
        topStablecoins: [],
        updatedAt: '2026-12-07T03:00:00.000Z',
      },
      topChains: [
        { name: 'Ethereum', tokenSymbol: 'ETH', tvlUsd: 65e9, change1dPct: 1.2, change7dPct: 4.5 },
        { name: 'Solana', tokenSymbol: 'SOL', tvlUsd: 9.8e9, change1dPct: 3.1, change7dPct: 9.2 },
      ],
      totalTopChainsTvlUsd: 74.8e9,
      updatedAt: '2026-12-07T03:00:00.000Z',
    },
    sourcesHealth: {
      fearGreed: { ok: true, lastAttemptAt: null, lastSuccessAt: null, lastError: null, stale: false },
      extraRss: { ok: true, lastAttemptAt: null, lastSuccessAt: null, lastError: null, stale: false },
      defiStablecoins: { ok: true, lastAttemptAt: null, lastSuccessAt: null, lastError: null, stale: false },
      defiChains: { ok: true, lastAttemptAt: null, lastSuccessAt: null, lastError: null, stale: false },
      eventRadar: { ok: true, lastAttemptAt: null, lastSuccessAt: null, lastError: null, stale: false },
    },
  };
}

function makeMockDeps(overrides: Partial<AiNativeEngineDeps> = {}): AiNativeEngineDeps {
  const notes = new Map<string, ManagedNote>();
  const theses = new Map<string, PositionThesis>();
  const rules = new Map<string, AiNativePlaybookRule>();

  const notesStore: AiNativeNotesStorePort = {
    upsertNote(input) {
      const saved: ManagedNote = {
        id: 1,
        traderId: input.traderId,
        symbol: input.symbol.toUpperCase(),
        note: input.note,
        triggerCondition: input.triggerCondition,
        bias: input.bias ?? 'neutral',
        confidence: input.confidence ?? 70,
        counterexamples: 0,
        effectiveWeight: 1,
        lastSeenInPoolAt: new Date(BASE_NOW_MS).toISOString(),
        expiresAt: new Date(BASE_NOW_MS + 7 * 86_400_000).toISOString(),
        createdAt: new Date(BASE_NOW_MS).toISOString(),
        updatedAt: new Date(BASE_NOW_MS).toISOString(),
      };
      notes.set(saved.symbol, saved);
      return { ok: true, note: saved };
    },
    getNote(_traderId, symbol) {
      return notes.get(symbol.toUpperCase()) ?? null;
    },
    recordCounterexample(_traderId, symbol) {
      const prev = notes.get(symbol.toUpperCase());
      if (!prev) return { found: false, retired: false, counterexamples: 0 };
      const next = prev.counterexamples + 1;
      if (next >= 3) {
        notes.delete(prev.symbol);
        return { found: true, retired: true, counterexamples: next };
      }
      notes.set(prev.symbol, { ...prev, counterexamples: next, effectiveWeight: 1 / (1 + next) });
      return { found: true, retired: false, counterexamples: next };
    },
  };

  const thesisStore: AiNativeThesisStorePort = {
    getActive(_traderId, symbol) {
      return theses.get(symbol.toUpperCase()) ?? null;
    },
    upsertActive(input) {
      const saved: PositionThesis = {
        id: 1,
        traderId: input.traderId,
        symbol: input.symbol.toUpperCase(),
        side: input.side,
        entryPrice: input.entryPrice,
        initialStopLoss: input.initialStopLoss,
        entryBasis: input.entryBasis ?? '',
        addTrigger: input.addTrigger ?? '',
        reduceTarget: input.reduceTarget ?? '',
        invalidation: input.invalidation ?? '',
        timeStopAt: null,
        minProgressR: input.minProgressR ?? 0.3,
        maxAdverseExcursionPct: input.maxAdverseExcursionPct ?? 8,
        peakR: 0,
        worstAdversePct: 0,
        entryRadarScore: null,
        entryOiUsd: null,
        entryTakerBuyRatio: null,
        status: 'active',
        createdAt: new Date(BASE_NOW_MS).toISOString(),
        updatedAt: new Date(BASE_NOW_MS).toISOString(),
      };
      theses.set(saved.symbol, saved);
      return saved;
    },
  };

  const playbookStore: AiNativePlaybookStorePort = {
    upsert(input) {
      if (input.sampleCount < 5) {
        return { ok: false, code: 'insufficient_samples', reason: '至少需要 5 笔样本' };
      }
      const prev = rules.get(input.ruleKey);
      const next: AiNativePlaybookRule = {
        id: rules.size + 1,
        traderId: input.traderId,
        ruleKey: input.ruleKey,
        title: input.title,
        conditionText: input.conditionText,
        guidanceText: input.guidanceText,
        status: 'active',
        version: (prev?.version ?? 0) + 1,
        sampleCount: input.sampleCount,
        counterexamples: 0,
        effectiveWeight: 1,
        evidenceTradeIds: [...(input.evidenceTradeIds ?? [])],
        createdAt: new Date(BASE_NOW_MS).toISOString(),
        updatedAt: new Date(BASE_NOW_MS).toISOString(),
      };
      rules.set(input.ruleKey, next);
      return { ok: true, rule: next, created: !prev };
    },
    recordCounterexample(_traderId, ruleKey) {
      const prev = rules.get(ruleKey);
      if (!prev) return { ok: false, code: 'not_found', reason: '未找到规则' };
      const ce = prev.counterexamples + 1;
      const autoRetired = ce >= 3;
      const next: AiNativePlaybookRule = {
        ...prev,
        counterexamples: ce,
        effectiveWeight: 1 / (1 + ce),
        status: autoRetired ? 'retired' : prev.status,
        version: prev.version + 1,
      };
      rules.set(ruleKey, next);
      return { ok: true, rule: next, autoRetired };
    },
    setStatus(_traderId, ruleKey, status) {
      const prev = rules.get(ruleKey);
      if (!prev) return { ok: false, code: 'not_found', reason: '未找到规则' };
      const next: AiNativePlaybookRule = { ...prev, status, version: prev.version + 1 };
      rules.set(ruleKey, next);
      return { ok: true, rule: next };
    },
  };

  const solBook = buildOrderBookDepthSnapshot(
    'SOLUSDT',
    [
      ['149.98', '150'],
      ['149.90', '300'],
      ['149.50', '500'],
      ['148.80', '800'],
    ],
    [
      ['150.02', '150'],
      ['150.10', '300'],
      ['150.50', '500'],
      ['151.20', '800'],
    ],
    BASE_NOW_MS,
  );

  const defaultModel: ManagedChatModel = {
    async chat() {
      return {
        text: '',
        latencyMs: 5,
        usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 50, reasoningTokens: 0 },
        toolCalls: [
          {
            id: 'fin_1',
            name: 'finalize',
            arguments: JSON.stringify({ marketSummary: 'ok', decisions: [] }),
          },
        ],
      };
    },
  };

  return {
    model: defaultModel,
    getUniverseRows: () => makeUniverseRows(),
    getKlines: async (sym: string, tf: Timeframe, count: number) => {
      const base = sym === 'BTCUSDT' ? 88_000 : sym === 'ETHUSDT' ? 3_100 : sym === 'SOLUSDT' ? 145 : 200;
      const step = sym === 'AAVEUSDT' ? -0.05 : 0.08;
      const ms = tf === '1h' ? 3_600_000 : tf === '4h' ? 14_400_000 : 900_000;
      return makeKlines(count, base, step, ms);
    },
    getOrderBookDepth: async (sym: string) => (sym === 'SOLUSDT' ? solBook : solBook),
    getSymbolInfo: (sym: string) => makeSymbolInfo(sym),
    getMarkPrice: (sym: string) =>
      sym === 'BTCUSDT' ? 90_000 : sym === 'ETHUSDT' ? 3_200 : sym === 'SOLUSDT' ? 150 : 210,
    getPremiumIndex: async (sym: string) => ({
      symbol: sym,
      markPrice: sym === 'SOLUSDT' ? '150.05' : '90000',
      indexPrice: sym === 'SOLUSDT' ? '150.00' : '89990',
      estimatedSettlePrice: '150',
      lastFundingRate: '-0.00035',
      nextFundingTime: BASE_NOW_MS + 120 * 60_000,
      interestRate: '0.0001',
      time: BASE_NOW_MS,
    }),
    getDerivativesFlow: async () => null,
    queryIntelBrief: () => makeIntelBrief(),
    queryTrackRecord: async (_traderId, filter) => ({
      filter,
      count: 6,
      wins: 4,
      losses: 2,
      winRatePct: 66.67,
      avgWinUsd: 4.5,
      avgLossUsd: 2.1,
      profitFactor: 4.286,
      totalNetPnlUsd: 13.8,
      totalFeesUsd: 0.9,
      feeDragPct: 6.1,
      counterfactual: {
        evaluated: 5,
        savedLoss: 3,
        cutWinner: 1,
        neutral: 1,
        avgDelta4hPct: -0.8,
        avgDelta12hPct: -1.4,
      },
      skippedOutcomes: {
        summary: {
          total: 4,
          evaluated4h: 4,
          evaluated12h: 4,
          evaluated24h: 2,
          dodgedLoss: 3,
          missedWinner: 1,
          neutral: 0,
          pending: 0,
          dodgedRatePct: 75,
          missedRatePct: 25,
          avgDelta4hPct: -1.1,
          avgDelta12hPct: -2.0,
          avgDelta24hPct: -2.5,
        },
        recent: [],
      },
      lessons: [
        {
          tradeId: 11,
          symbol: 'SOLUSDT',
          closeReason: 'stop_loss',
          netPnl: -2,
          verifiedByCf: true,
          cfVerdict: 'dodged_loss',
          lesson: '负费率放量突破失败后及时止损躲过后续大跌',
          tags: ['cf:dodged_loss'],
        },
      ],
    }),
    notesStore,
    thesisStore,
    playbookStore,
    now: () => BASE_NOW_MS,
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/*  Tests                                                                      */
/* -------------------------------------------------------------------------- */

test('15 static ToolSpecs are frozen, byte-stable, complete, and Gemini-schema compatible', () => {
  assert.equal(AI_NATIVE_TOOL_SPECS.length, 15);
  assert.equal(AI_NATIVE_READ_ONLY_TOOLS.size, 10);

  const expectedNames = [
    'scan_market',
    'inspect_symbol',
    'get_klines',
    'get_orderbook_depth',
    'get_derivatives_flow',
    'get_sector_breadth',
    'calc_trade_plan',
    'simulate_portfolio',
    'get_intel_brief',
    'query_track_record',
    'update_notes',
    'update_thesis',
    'update_playbook',
    'schedule_next_check',
    'finalize',
  ];
  assert.deepEqual(
    AI_NATIVE_TOOL_SPECS.map((t) => t.name),
    expectedNames,
  );
  assert.equal(Object.isFrozen(AI_NATIVE_TOOL_SPECS), true);
  assert.equal(JSON.stringify(AI_NATIVE_TOOL_SPECS), JSON.stringify(AI_NATIVE_TOOL_SPECS));

  // Verify no array `type` (would trigger Gemini 400) and every root schema transforms cleanly
  const checkNoArrayType = (node: unknown, path: string): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((n, i) => checkNoArrayType(n, `${path}[${i}]`));
      return;
    }
    const rec = node as Record<string, unknown>;
    if ('type' in rec) {
      assert.equal(typeof rec.type, 'string', `${path}.type must be string, not array`);
    }
    for (const [k, v] of Object.entries(rec)) {
      checkNoArrayType(v, `${path}.${k}`);
    }
  };
  for (const spec of AI_NATIVE_TOOL_SPECS) {
    const gemini = toGeminiSchema(spec.parameters) as Record<string, unknown>;
    assert.equal(gemini.type, 'OBJECT', `${spec.name} should convert to OBJECT`);
    assert.ok(gemini.properties && Object.keys(gemini.properties as object).length > 0);
    checkNoArrayType(gemini, spec.name);
  }
});

test('AI_NATIVE_SYSTEM_PROMPT & buildAiNativeBrief (< 12 KB, trailing TP=null, 4 leaderboards, compaction)', () => {
  assert.ok(AI_NATIVE_SYSTEM_PROMPT.includes('calc_trade_plan'));
  assert.ok(AI_NATIVE_SYSTEM_PROMPT.includes('simulate_portfolio'));
  assert.ok(AI_NATIVE_SYSTEM_PROMPT.includes('get_orderbook_depth'));
  assert.ok(AI_NATIVE_SYSTEM_PROMPT.includes('takeProfit: null'));
  assert.ok(AI_NATIVE_SYSTEM_PROMPT.includes('skippedCandidates'));
  assert.ok(AI_NATIVE_SYSTEM_PROMPT.includes('stopLoss'));

  const rule: AiNativePlaybookRule = {
    id: 1,
    traderId: 23,
    ruleKey: 'avoid_thin_chasing',
    title: '小币不市价追高',
    conditionText: '24h 成交额 < 1500万U 且 1h 涨幅 > 5%',
    guidanceText: '改挂限价回踩单，避免吃单滑点吞噬期望',
    status: 'active',
    version: 2,
    sampleCount: 12,
    counterexamples: 1,
    effectiveWeight: 0.5,
    evidenceTradeIds: [1, 2, 3, 4, 5],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  };

  const brief = buildAiNativeBrief({
    nowMs: BASE_NOW_MS,
    cycleNumber: 7,
    triggerReason: 'scheduled_15m',
    account: {
      equityUsd: 100,
      availableMarginUsd: 69,
      openRiskUsd: 5,
      circuitBreaker: {
        dailyLossPct: 2.5,
        maxDailyLossPct: 20,
        drawdownPct: 4,
        maxDrawdownPct: 40,
      },
    },
    universeRows: makeUniverseRows(),
    openPositions: [makeOpenPosition({ takeProfit: null })],
    pendingEntries: [
      {
        symbol: 'AAVEUSDT',
        side: 'long',
        limitPrice: 205,
        notionalUsd: 40,
        stopLoss: 198,
        takeProfit: null,
      },
    ],
    playbookRules: [rule],
    intelBrief: makeIntelBrief(),
  });

  assert.ok(brief.bytes <= MAX_AI_NATIVE_BRIEF_BYTES, `brief ${brief.bytes} > 12KB`);
  const parsed = JSON.parse(brief.text) as Record<string, unknown>;
  assert.equal(parsed.trigger, 'scheduled_15m');
  assert.equal(parsed.timeUtc8, '2026-12-07 12:00');
  const openPos = (parsed.openPositions as Array<Record<string, unknown>>)[0]!;
  assert.equal(openPos.tp, null);
  assert.ok(String(openPos.tpMode).includes('trailing'));
  assert.equal(openPos.r, 1); // entry 3100, mark 3200, sl 3000 => +1R
  const lbs = parsed.leaderboards as Record<string, unknown[]>;
  assert.ok(Array.isArray(lbs.momentum) && lbs.momentum.length > 0);
  assert.ok(Array.isArray(lbs.range_low) && lbs.range_low.length > 0);
  assert.ok(Array.isArray(lbs.funding_extreme) && lbs.funding_extreme.length > 0);
  assert.ok(Array.isArray(lbs.rs_strong) && lbs.rs_strong.length > 0);
  const rulesOut = parsed.playbookRules as Array<Record<string, unknown>>;
  assert.equal(rulesOut[0]!.w, 0.5);
  assert.equal(rulesOut[0]!.n, 12);

  // Forced tight cap compacts strictly <= maxBytes and stays valid JSON
  const tiny = buildAiNativeBrief({
    nowMs: BASE_NOW_MS,
    triggerReason: 'stress',
    account: { equityUsd: 100, availableMarginUsd: 100, openRiskUsd: 0 },
    universeRows: makeUniverseRows(),
    openPositions: [makeOpenPosition()],
    playbookRules: Array.from({ length: 12 }, (_, i) => ({
      ...rule,
      ruleKey: `rule_${i}`,
      conditionText: '测试长文本条件'.repeat(40),
      guidanceText: '测试长文本指引'.repeat(60),
    })),
    intelBrief: makeIntelBrief(),
    maxBytes: 1500,
  });
  assert.ok(tiny.bytes <= 1500);
  assert.equal(tiny.compacted, true);
  assert.doesNotThrow(() => JSON.parse(tiny.text));
});

test('serializeToolResult strictly caps <= 2500 chars and never splits UTF-16 surrogate pairs', () => {
  const bigEmoji = '🚀中文测试行情数据'.repeat(600);
  const out = serializeToolResult({ ok: true, blob: bigEmoji });
  assert.ok(out.length <= MAX_TOOL_RESULT_CHARS, `got length ${out.length}`);
  const parsed = JSON.parse(out) as { ok: boolean; _truncated: boolean; preview: string };
  assert.equal(parsed.ok, true);
  assert.equal(parsed._truncated, true);
  // Check no lone surrogate in serialized string
  for (let i = 0; i < out.length; i += 1) {
    const code = out.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = out.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `lone high surrogate at ${i}`);
      i += 1;
    }
  }
});

test('parallel Promise.allSettled batching overlaps concurrent tools and isolates errors fail-open', async () => {
  let active = 0;
  let peak = 0;
  const deps = makeMockDeps({
    getKlines: async (sym, _tf, count) => {
      if (sym === 'FAILUSDT') {
        throw new Error('upstream boom');
      }
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 35));
      active -= 1;
      return makeKlines(count, 100, 0.1);
    },
  });
  const state = createAiNativeToolCycleState();
  const ctx = {
    traderId: 23,
    equityUsd: 100,
    availableMarginUsd: 100,
    existingRiskUsd: 0,
    openPositions: [],
    nowMs: BASE_NOW_MS,
  };

  const results = await executeAiNativeToolBatch({
    round: 1,
    calls: [
      { id: 'c1', name: 'get_klines', arguments: JSON.stringify({ symbol: 'SOLUSDT', timeframe: '15m', count: 15 }) },
      { id: 'c2', name: 'get_klines', arguments: JSON.stringify({ symbol: 'ETHUSDT', timeframe: '15m', count: 15 }) },
      { id: 'c3', name: 'get_klines', arguments: JSON.stringify({ symbol: 'FAILUSDT', timeframe: '15m', count: 15 }) },
    ],
    deps,
    ctx,
    state,
  });

  assert.equal(peak, 2, 'concurrent tool calls should overlap in Promise.allSettled');
  assert.equal(results[0]!.ok, true);
  assert.equal(results[1]!.ok, true);
  assert.equal(results[2]!.ok, false);
  assert.ok(results[2]!.content.includes('upstream boom'));
  assert.ok(state.discoveredSymbols.has('SOLUSDT'));
  assert.ok(state.discoveredSymbols.has('ETHUSDT'));
});

test('read-only dedup cache deduplicates identical normalized args (across calls and in-flight) without caching writes', async () => {
  let klineFetchCount = 0;
  const deps = makeMockDeps({
    getKlines: async (_sym, _tf, count) => {
      klineFetchCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return makeKlines(count, 150, 0.05);
    },
  });
  const state = createAiNativeToolCycleState();
  const ctx = {
    traderId: 23,
    equityUsd: 100,
    availableMarginUsd: 100,
    existingRiskUsd: 0,
    openPositions: [],
    nowMs: BASE_NOW_MS,
  };

  // Same-batch concurrent duplicate with different key order & symbol case
  const batch = await executeAiNativeToolBatch({
    round: 1,
    calls: [
      { id: 'a1', name: 'get_klines', arguments: '{"symbol":"solusdt","timeframe":"15m","count":20}' },
      { id: 'a2', name: 'get_klines', arguments: '{"count":20,"timeframe":"15m","symbol":"SOLUSDT"}' },
    ],
    deps,
    ctx,
    state,
  });
  assert.equal(klineFetchCount, 1);
  assert.equal(batch[0]!.cached, false);
  assert.equal(batch[1]!.cached, true);

  // Subsequent round duplicate hits readCache
  const round2 = await executeAiNativeTool({
    round: 2,
    call: { id: 'a3', name: 'get_klines', arguments: '{"timeframe":"15m","symbol":"SOLUSDT","count":20}' },
    deps,
    ctx,
    state,
  });
  assert.equal(klineFetchCount, 1);
  assert.equal(round2.cached, true);

  // Write tool `schedule_next_check` is NOT cached: last call wins & clamps 3..60
  const s1 = await executeAiNativeTool({
    round: 2,
    call: {
      id: 'w1',
      name: 'schedule_next_check',
      arguments: JSON.stringify({ delayMinutes: 1, reason: 'too short' }),
    },
    deps,
    ctx,
    state,
  });
  assert.equal(s1.cached, false);
  assert.equal(state.scheduledCheck?.delayMinutes, 3);

  const s2 = await executeAiNativeTool({
    round: 2,
    call: {
      id: 'w2',
      name: 'schedule_next_check',
      arguments: JSON.stringify({ delayMinutes: 120, reason: 'too long', watchSymbols: ['solusdt'] }),
    },
    deps,
    ctx,
    state,
  });
  assert.equal(s2.cached, false);
  assert.equal(state.scheduledCheck?.delayMinutes, 60);
  assert.deepEqual(state.scheduledCheck?.watchSymbols, ['SOLUSDT']);
});

test('scan_market clamps minVol24hUsd floor >= 3M, calc_trade_plan computes live book slippage, simulate_portfolio warns >20%', async () => {
  const discovered: string[] = [];
  const deps = makeMockDeps({
    onSymbolDiscovered: (s) => discovered.push(s),
  });
  const state = createAiNativeToolCycleState();
  const ctx = {
    traderId: 23,
    equityUsd: 100,
    availableMarginUsd: 80,
    existingRiskUsd: 5,
    openPositions: [makeOpenPosition({ notional: 200, markPrice: 3200, stopLoss: 2800 })], // $25 stop risk (>20% already)
    nowMs: BASE_NOW_MS,
  };

  const scanRes = await executeAiNativeTool({
    round: 1,
    call: {
      id: 's1',
      name: 'scan_market',
      arguments: JSON.stringify({ preset: 'momentum', minVol24hUsd: 100_000, limit: 10 }),
    },
    deps,
    ctx,
    state,
  });
  const scanJson = JSON.parse(scanRes.content) as {
    minVol24hUsd: number;
    items: Array<{ s: string }>;
  };
  assert.equal(scanJson.minVol24hUsd, MIN_SCAN_VOL_24H_USD);
  assert.ok(!scanJson.items.some((it) => it.s === 'TINYUSDT'));
  assert.ok(!scanJson.items.some((it) => it.s === 'USDCUSDT'));

  const inspectRes = await executeAiNativeTool({
    round: 1,
    call: { id: 'i1', name: 'inspect_symbol', arguments: JSON.stringify({ symbol: 'SOLUSDT' }) },
    deps,
    ctx,
    state,
  });
  const inspectJson = JSON.parse(inspectRes.content) as {
    ok: boolean;
    volumeProfile: { advisoryOnly: boolean; poc: number };
    vsBtc: { '15m': { correlation: number | null }; '1h': { beta: number | null } };
  };
  assert.equal(inspectJson.ok, true);
  assert.equal(inspectJson.volumeProfile.advisoryOnly, true);
  assert.ok(inspectJson.volumeProfile.poc > 0);
  assert.ok(inspectJson.vsBtc['15m'].correlation !== null);
  assert.ok(discovered.includes('SOLUSDT'));

  const planRes = await executeAiNativeTool({
    round: 1,
    call: {
      id: 'p1',
      name: 'calc_trade_plan',
      arguments: JSON.stringify({
        symbol: 'SOLUSDT',
        side: 'long',
        entryType: 'market',
        stopLoss: 145,
        takeProfit: null,
        riskPct: 3,
        preferredLeverage: 10,
      }),
    },
    deps,
    ctx,
    state,
  });
  const planJson = JSON.parse(planRes.content) as {
    ok: boolean;
    slippageSource: string;
    takeProfit: number | null;
    quantity: number;
    effectiveLeverage: number;
  };
  assert.equal(planJson.ok, true);
  assert.equal(planJson.slippageSource, 'orderbook');
  assert.equal(planJson.takeProfit, null);
  assert.ok(planJson.quantity > 0);
  assert.ok(planJson.effectiveLeverage >= 1 && planJson.effectiveLeverage <= 10);

  const simRes = await executeAiNativeTool({
    round: 1,
    call: {
      id: 'sim1',
      name: 'simulate_portfolio',
      arguments: JSON.stringify({
        proposed: [{ symbol: 'SOLUSDT', side: 'long', notionalUsd: 100, stopLoss: 140 }],
      }),
    },
    deps,
    ctx,
    state,
  });
  const simJson = JSON.parse(simRes.content) as {
    ok: boolean;
    riskWarning: string;
    scenarios: Array<{ btcPct: number }>;
  };
  assert.equal(simJson.ok, true);
  assert.ok(simJson.riskWarning.includes('20%'));
  assert.deepEqual(
    simJson.scenarios.map((s) => s.btcPct),
    [-8, -5, -3, 3, 5, 8],
  );

  // update_playbook enforces sampleCount >= 5 cleanly without throwing
  const pbReject = await executeAiNativeTool({
    round: 1,
    call: {
      id: 'pb1',
      name: 'update_playbook',
      arguments: JSON.stringify({
        action: 'upsert',
        ruleKey: 'tiny_sample',
        title: '噪音规律',
        condition: 'always',
        guidance: 'never',
        sampleCount: 2,
      }),
    },
    deps,
    ctx,
    state,
  });
  assert.equal(pbReject.ok, false);
  assert.equal((JSON.parse(pbReject.content) as { code: string }).code, 'insufficient_samples');

  // get_derivatives_flow fails open cleanly when unavailable
  const derivRes = await executeAiNativeTool({
    round: 1,
    call: { id: 'd1', name: 'get_derivatives_flow', arguments: '{"symbol":"SOLUSDT"}' },
    deps,
    ctx,
    state,
  });
  assert.equal(derivRes.ok, true);
  assert.equal((JSON.parse(derivRes.content) as { available: boolean }).available, false);
});

test('runAiNativeCycle preserves reasoningContent, thinkingBlocks, and Gemini thoughtSignature across rounds', async () => {
  const capturedMessages: ChatMessage[][] = [];
  const capturedToolChoices: Array<ToolChoice | undefined> = [];
  let turn = 0;

  const thinkingBlocks = [{ type: 'thinking', thinking: 'internal chain', signature: 'sig_anth_123' }];

  const model: ManagedChatModel = {
    async chat(messages, options) {
      turn += 1;
      capturedMessages.push(messages.map((m) => ({ ...m, toolCalls: m.toolCalls?.map((c) => ({ ...c })) })));
      capturedToolChoices.push(options?.toolChoice);
      assert.strictEqual(options?.tools, AI_NATIVE_TOOL_SPECS);

      if (turn === 1) {
        return {
          text: '先并行看大盘板块和 SOL 深度。',
          latencyMs: 120,
          ttftMs: 40,
          reasoningContent: 'deepseek-r1-chain-round-1',
          thinkingBlocks,
          usage: { promptTokens: 1000, completionTokens: 200, cachedTokens: 600, reasoningTokens: 80 },
          toolCalls: [
            {
              id: 'tc_1',
              name: 'get_sector_breadth',
              arguments: JSON.stringify({ timeframe: '24h' }),
              thoughtSignature: 'gem_sig_1',
            },
            {
              id: 'tc_2',
              name: 'get_orderbook_depth',
              arguments: JSON.stringify({ symbol: 'SOLUSDT', simNotionalUsd: 60 }),
              thoughtSignature: 'gem_sig_2',
            },
          ],
        };
      }

      if (turn === 2) {
        return {
          text: '更新论点并预约复查，然后 finalize。',
          latencyMs: 150,
          ttftMs: 50,
          reasoningContent: 'deepseek-r1-chain-round-2',
          usage: { promptTokens: 1500, completionTokens: 250, cachedTokens: 1200, reasoningTokens: 90 },
          toolCalls: [
            {
              id: 'tc_3',
              name: 'update_thesis',
              arguments: JSON.stringify({
                symbol: 'SOLUSDT',
                entryBasis: '负费率独立走强',
                invalidation: '跌破 145',
                timeStopHours: 18,
              }),
            },
            {
              id: 'tc_4',
              name: 'schedule_next_check',
              arguments: JSON.stringify({ delayMinutes: 8, reason: '盯紧 152 突破', watchSymbols: ['SOLUSDT'] }),
            },
            {
              id: 'tc_5',
              name: 'finalize',
              arguments: JSON.stringify({
                marketSummary: '大盘偏多，开 SOL 多单（无固定止盈追踪）',
                decisions: [
                  {
                    symbol: 'SOLUSDT',
                    action: 'open_long',
                    playbook: 'independent_alpha',
                    entryType: 'market',
                    leverage: 5,
                    positionSizeUsd: 75,
                    stopLoss: 145,
                    takeProfit: null,
                    confidence: 82,
                    reasoning: '相对 BTC 强势且负费率',
                  },
                ],
                // 故意传 4 个验证严格上限 3 个
                skippedCandidates: [
                  { symbol: 'BTCUSDT', assumedSide: 'long', reason: '盈亏比一般', playbook: 'trend_breakout' },
                  { symbol: 'AAVEUSDT', assumedSide: 'long', reason: '弱势下跌中', playbook: 'range_reversion' },
                  { symbol: 'TAOUSDT', assumedSide: 'long', reason: '正费率偏高', playbook: 'trend_pullback' },
                  { symbol: 'DOGEUSDT', assumedSide: 'long', reason: '超出第4个应丢弃' },
                ],
              }),
            },
          ],
        };
      }

      throw new Error(`unexpected turn ${turn}`);
    },
  };

  const deps = makeMockDeps({ model });
  const result = await runAiNativeCycle(deps, {
    traderId: 23,
    modelId: 'deepseek-v4.1-flash',
    equityUsd: 100,
    availableMarginUsd: 69,
    existingRiskUsd: 5,
    openPositions: [makeOpenPosition({ symbol: 'ETHUSDT', takeProfit: null })],
    pendingSymbols: ['AAVEUSDT'],
    nowMs: BASE_NOW_MS,
  });

  // Verify round-2 messages preserved reasoningContent, thinkingBlocks, and Gemini thoughtSignature verbatim
  const round2Msgs = capturedMessages[1]!;
  const asstMsg = round2Msgs.find((m) => m.role === 'assistant')!;
  assert.equal(asstMsg.reasoningContent, 'deepseek-r1-chain-round-1');
  assert.deepEqual(asstMsg.thinkingBlocks, thinkingBlocks);
  assert.equal(asstMsg.toolCalls?.[0]?.thoughtSignature, 'gem_sig_1');
  assert.equal(asstMsg.toolCalls?.[1]?.thoughtSignature, 'gem_sig_2');
  assert.deepEqual(capturedToolChoices, ['auto', 'auto']);

  // Verify finalize normalization
  assert.equal(result.usedFinalizeTool, true);
  assert.equal(result.roundsUsed, 2);
  assert.equal(result.toolCallsUsed, 4); // 2 read + update_thesis + schedule_next_check (finalize exempt)
  assert.equal(result.skippedCandidates.length, 3);
  assert.deepEqual(
    result.skippedCandidates.map((s) => s.symbol),
    ['BTCUSDT', 'AAVEUSDT', 'TAOUSDT'],
  );
  assert.equal(result.scheduledCheck?.delayMinutes, 8);

  // SOLUSDT open_long preserves takeProfit: null & playbook
  const solDec = result.decisions.find((d) => d.symbol === 'SOLUSDT')!;
  assert.equal(solDec.action, 'open_long');
  assert.equal(solDec.playbook, 'independent_alpha');
  assert.equal(solDec.takeProfit, null);
  assert.equal(solDec.stopLoss, 145);

  // Omitted open position ETHUSDT auto-filled with `hold`, omitted pending AAVEUSDT auto-filled with `wait`
  const ethDec = result.decisions.find((d) => d.symbol === 'ETHUSDT')!;
  assert.equal(ethDec.action, 'hold');
  assert.ok(ethDec.adjustments.includes('auto_filled_hold'));
  const aaveDec = result.decisions.find((d) => d.symbol === 'AAVEUSDT')!;
  assert.equal(aaveDec.action, 'wait');

  // Pending new entry thesis staged cleanly and enriched with side/stopLoss
  const stagedSol = result.pendingThesisUpdates.get('SOLUSDT')!;
  assert.equal(stagedSol.isOpenPosition, false);
  assert.equal(stagedSol.side, 'long');
  assert.equal(stagedSol.initialStopLoss, 145);
  const savedThesis = applyAiNativePendingThesisUpdate(stagedSol, { entryPrice: 150 }, deps.thesisStore!);
  assert.equal(savedThesis?.symbol, 'SOLUSDT');

  // Usage accumulated & cost computed
  assert.equal(result.usage.promptTokens, 2500);
  assert.equal(result.usage.completionTokens, 450);
  assert.equal(result.usage.cachedTokens, 1800);
  assert.equal(result.usage.reasoningTokens, 170);
  assert.ok(result.usage.costUsd !== null && result.usage.costUsd > 0);
  assert.equal(result.ttftMs, 45);
});

test('maxRounds=7 forces toolChoice=finalize on round 7; missing finalize yields degraded fallback holding open positions', async () => {
  const choices: Array<ToolChoice | undefined> = [];
  let turn = 0;

  const model: ManagedChatModel = {
    async chat(_msgs, options) {
      turn += 1;
      choices.push(options?.toolChoice);
      return {
        text: `round ${turn}`,
        latencyMs: 10,
        usage: { promptTokens: 50, completionTokens: 10 },
        toolCalls: [
          {
            id: `r_${turn}`,
            name: 'get_intel_brief',
            arguments: JSON.stringify({ scope: 'news', limit: turn }),
          },
        ],
      };
    },
  };

  let ceCommitted = 0;
  const baseDeps = makeMockDeps({ model });
  const deps: AiNativeEngineDeps = {
    ...baseDeps,
    notesStore: {
      ...baseDeps.notesStore!,
      getNote: () => ({
        id: 1,
        traderId: 23,
        symbol: 'SOLUSDT',
        note: 'old',
        triggerCondition: '150',
        bias: 'long',
        confidence: 70,
        counterexamples: 1,
        effectiveWeight: 0.5,
        lastSeenInPoolAt: '',
        expiresAt: '',
        createdAt: '',
        updatedAt: '',
      }),
      recordCounterexample: () => {
        ceCommitted += 1;
        return { found: true, retired: false, counterexamples: 2 };
      },
    },
  };

  const result = await runAiNativeCycle(deps, {
    traderId: 23,
    equityUsd: 100,
    availableMarginUsd: 69,
    existingRiskUsd: 5,
    openPositions: [makeOpenPosition({ symbol: 'ETHUSDT' })],
    maxRounds: 7,
    maxToolCallsPerCycle: 12,
    nowMs: BASE_NOW_MS,
  });

  assert.equal(result.roundsUsed, 7);
  assert.deepEqual(choices.slice(0, 6), ['auto', 'auto', 'auto', 'auto', 'auto', 'auto']);
  assert.deepEqual(choices[6], { type: 'function', name: 'finalize' });
  assert.equal(result.usedFinalizeTool, false);
  assert.equal(result.degradedReason, 'max_rounds_exceeded');
  assert.equal(result.decisions.length, 1);
  assert.equal(result.decisions[0]!.symbol, 'ETHUSDT');
  assert.equal(result.decisions[0]!.action, 'hold');
  assert.equal(ceCommitted, 0);
});

test('maxToolCallsPerCycle=12 rejects excess batch calls and forces toolChoice=finalize next round', async () => {
  const choices: Array<ToolChoice | undefined> = [];
  let round = 0;

  const model: ManagedChatModel = {
    async chat(messages, options) {
      round += 1;
      choices.push(options?.toolChoice);

      if (round === 1) {
        // Emit 14 distinct tool calls when cap is 12 -> 12 executed, 2 rejected with tool replies
        const calls: ToolCall[] = Array.from({ length: 14 }, (_, i) => ({
          id: `b_${i}`,
          name: 'get_intel_brief',
          arguments: JSON.stringify({ scope: 'all', limit: i + 1 }),
        }));
        return {
          text: 'bulk scan',
          latencyMs: 10,
          usage: { promptTokens: 100, completionTokens: 50 },
          toolCalls: calls,
        };
      }

      // Every single tool call id from round 1 MUST have a matching role:'tool' reply
      const toolReplies = messages.filter((m) => m.role === 'tool');
      assert.equal(toolReplies.length, 14);
      assert.deepEqual(options?.toolChoice, { type: 'function', name: 'finalize' });
      return {
        text: 'done',
        latencyMs: 10,
        usage: { promptTokens: 100, completionTokens: 20 },
        toolCalls: [
          {
            id: 'fin_budget',
            name: 'finalize',
            arguments: JSON.stringify({ marketSummary: '预算已满收口', decisions: [] }),
          },
        ],
      };
    },
  };

  const result = await runAiNativeCycle(makeMockDeps({ model }), {
    traderId: 23,
    equityUsd: 100,
    availableMarginUsd: 100,
    existingRiskUsd: 0,
    openPositions: [],
    maxRounds: 7,
    maxToolCallsPerCycle: 12,
    nowMs: BASE_NOW_MS,
  });

  assert.equal(result.usedFinalizeTool, true);
  assert.equal(result.toolCallsUsed, 12);
  assert.equal(result.roundsUsed, 2);
  assert.deepEqual(choices, ['auto', { type: 'function', name: 'finalize' }]);
  const rejected = result.toolTrace.filter((t) => !t.ok);
  assert.equal(rejected.length, 2);
});

test('nearing timeout deadline (< 15s left) forces toolChoice=finalize immediately', async () => {
  let fakeNow = BASE_NOW_MS;
  const choices: Array<ToolChoice | undefined> = [];
  let turn = 0;

  const model: ManagedChatModel = {
    async chat(_msgs, options) {
      turn += 1;
      choices.push(options?.toolChoice);
      if (turn === 1) {
        // Advance clock by 108s out of 120s -> only 12s left (< 15s reserve)
        fakeNow += 108_000;
        return {
          text: 'slow turn',
          latencyMs: 108_000,
          usage: { promptTokens: 100, completionTokens: 10 },
          toolCalls: [
            { id: 's1', name: 'get_sector_breadth', arguments: JSON.stringify({ timeframe: '24h' }) },
          ],
        };
      }
      return {
        text: 'finalizing under deadline',
        latencyMs: 500,
        usage: { promptTokens: 120, completionTokens: 20 },
        toolCalls: [
          {
            id: 'f1',
            name: 'finalize',
            arguments: JSON.stringify({ marketSummary: '临近超时收口', decisions: [] }),
          },
        ],
      };
    },
  };

  const result = await runAiNativeCycle(
    makeMockDeps({
      model,
      now: () => fakeNow,
    }),
    {
      traderId: 23,
      equityUsd: 100,
      availableMarginUsd: 100,
      existingRiskUsd: 0,
      openPositions: [makeOpenPosition()],
      maxRounds: 7,
      timeoutMs: 120_000,
      finalizeReserveMs: 15_000,
      nowMs: BASE_NOW_MS,
    },
  );

  assert.equal(result.usedFinalizeTool, true);
  assert.equal(result.roundsUsed, 2);
  assert.deepEqual(choices, ['auto', { type: 'function', name: 'finalize' }]);
  assert.equal(result.decisions[0]!.action, 'hold');
});

test('aborted/timed-out model call returns degraded timeout result holding open positions', async () => {
  const model: ManagedChatModel = {
    async chat(_msgs, options) {
      return await new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    },
  };

  const result = await runAiNativeCycle(makeMockDeps({ model, now: () => Date.now() }), {
    traderId: 23,
    equityUsd: 100,
    availableMarginUsd: 69,
    existingRiskUsd: 5,
    openPositions: [makeOpenPosition()],
    timeoutMs: 1_000, // floor in engine
    signal: AbortSignal.timeout(40),
  });

  assert.equal(result.usedFinalizeTool, false);
  assert.ok(result.degradedReason === 'aborted' || result.degradedReason === 'timeout');
  assert.equal(result.decisions.length, 1);
  assert.equal(result.decisions[0]!.action, 'hold');
});

test('open-position update_thesis flushes immediately on hold, defers to pendingThesisUpdates on reduce_position', async () => {
  const flushed: string[] = [];
  const base = makeMockDeps();
  const thesisStore: AiNativeThesisStorePort = {
    getActive: () => null,
    upsertActive(input) {
      flushed.push(input.symbol);
      return base.thesisStore!.upsertActive(input);
    },
  };

  const runWithAction = async (action: 'hold' | 'reduce_position') => {
    flushed.length = 0;
    const model: ManagedChatModel = {
      async chat() {
        return {
          text: '',
          latencyMs: 5,
          usage: { promptTokens: 50, completionTokens: 20 },
          toolCalls: [
            {
              id: 'ut',
              name: 'update_thesis',
              arguments: JSON.stringify({ symbol: 'ETHUSDT', invalidation: '收破 3050' }),
            },
            {
              id: 'fin',
              name: 'finalize',
              arguments: JSON.stringify({
                marketSummary: 'ok',
                decisions: [
                  {
                    symbol: 'ETHUSDT',
                    action,
                    ...(action === 'reduce_position' ? { reducePercent: 50 } : {}),
                    reasoning: 'test',
                  },
                ],
              }),
            },
          ],
        };
      },
    };
    return await runAiNativeCycle(makeMockDeps({ model, thesisStore }), {
      traderId: 23,
      equityUsd: 100,
      availableMarginUsd: 69,
      existingRiskUsd: 5,
      openPositions: [makeOpenPosition({ symbol: 'ETHUSDT' })],
      nowMs: BASE_NOW_MS,
    });
  };

  const holdRes = await runWithAction('hold');
  assert.deepEqual(flushed, ['ETHUSDT']);
  assert.equal(holdRes.pendingThesisUpdates.size, 0);

  const reduceRes = await runWithAction('reduce_position');
  assert.deepEqual(flushed, []);
  assert.equal(reduceRes.pendingThesisUpdates.has('ETHUSDT'), true);
});
