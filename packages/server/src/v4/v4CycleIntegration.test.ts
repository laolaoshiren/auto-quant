import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  applyPortfolioAiAssistConfig,
  buildPortfolioQuantDefaultConfig,
  type Decision,
  type ExecutionLogEntry,
  type Kline,
  type PositionView,
} from '@aq/shared';
import { closeDb, initDb } from '../db/index.js';
import { RiskEngine } from '../risk/engine.js';
import {
  aiModels,
  settings,
  traders,
  trades as tradeStore,
} from '../store/repositories.js';
import {
  clearV4MarketCacheForTest,
  clearV4OpenFundingCacheForTest,
  clearV4PortfolioState,
  computeOpenAccruedFundingSync,
  readV4PortfolioState,
  V4_OPEN_FUNDING_FAILURE_BACKOFF_MS,
  warmOpenFundingHistory,
  writeV4PortfolioState,
} from './index.js';
import { runPortfolioQuantCycleForTrader } from '../trader/portfolioQuantCycle.js';
import type { SmartExecutionTelemetryEvent } from '../trader/smartExecution.js';
import type { MarketPort } from '../market/port.js';
import type { BrokerPort } from '../trader/brokerPort.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import type { ExchangePosition } from '../binance/broker.js';

function synthKlines(
  count: number,
  basePrice: number,
  drift: number,
  options?: {
    quoteVolumePerBar?: number;
    spikeLastDayQuoteVolume?: number;
    amp?: number;
  },
): Kline[] {
  const out: Kline[] = [];
  let px = basePrice;
  const start = Date.UTC(2025, 6, 1);
  const qvDefault = options?.quoteVolumePerBar ?? 2_500_000;
  const amp = options?.amp ?? 0.008;
  for (let i = 0; i < count; i += 1) {
    const open = px;
    const close = Math.max(0.01, open * (1 + drift + Math.sin(i * 0.5) * amp));
    const isLastDay = i >= count - 6;
    const qv =
      isLastDay && options?.spikeLastDayQuoteVolume !== undefined
        ? options.spikeLastDayQuoteVolume
        : qvDefault;
    out.push({
      openTime: start + i * 4 * 3_600_000,
      closeTime: start + (i + 1) * 4 * 3_600_000 - 1,
      open,
      high: Math.max(open, close) * 1.006,
      low: Math.min(open, close) * 0.994,
      close,
      volume: 1000,
      quoteVolume: qv,
      trades: 100,
      takerBuyBase: 500,
      takerBuyQuote: qv * 0.5,
    });
    px = close;
  }
  return out;
}

test('V4.5 end-to-end 3-sleeve cycle: adaptive 旗舰档、30d成熟度/7d中位量、100U跳BTC、Maker遥测持久化、零权重巡检与热切档位', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v45-int-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  clearV4MarketCacheForTest();
  clearV4OpenFundingCacheForTest();
  try {
    const traderId = 9991;
    clearV4PortfolioState(traderId);

    const matureSyms = [
      'BTCUSDT',
      'ETHUSDT',
      'SOLUSDT',
      'BNBUSDT',
      'XRPUSDT',
      'DOGEUSDT',
      'ADAUSDT',
      'AVAXUSDT',
      'LINKUSDT',
      'LTCUSDT',
      'BCHUSDT',
      'SUIUSDT',
      'APTUSDT',
    ];
    // 三个反样本：次新 onboardDate(<30d)、K线不足 180 根、单日量尖峰但 7d 中位量不足 $10M
    const immatureOnboardSym = 'NEWCOINUSDT';
    const shortHistorySym = 'SHORTBARUSDT';
    const spikeOnlySym = 'SPIKEVOLUSDT';
    const allTradable = [...matureSyms, immatureOnboardSym, shortHistorySym, spikeOnlySym];

    const prices: Record<string, number> = {
      BTCUSDT: 80000,
      ETHUSDT: 2500,
      SOLUSDT: 150,
      BNBUSDT: 600,
      XRPUSDT: 2.0,
      DOGEUSDT: 0.2,
      ADAUSDT: 0.8,
      AVAXUSDT: 30,
      LINKUSDT: 18,
      LTCUSDT: 90,
      BCHUSDT: 400,
      SUIUSDT: 3.0,
      APTUSDT: 8.5,
      NEWCOINUSDT: 1.5,
      SHORTBARUSDT: 2.2,
      SPIKEVOLUSDT: 4.0,
    };

    const nowMs = Date.now();
    const klineMap = new Map<string, Kline[]>();
    const fundingMap = new Map<string, Array<{ fundingTime: number; fundingRate: number }>>();
    matureSyms.forEach((sym, i) => {
      // 前半上涨，后半下跌；资金费从极负到极正线性分布
      klineMap.set(sym, synthKlines(390, prices[sym]!, i < 7 ? +0.0022 : -0.002));
      fundingMap.set(sym, [
        { fundingTime: nowMs - 8 * 3_600_000, fundingRate: (i - 6) * 0.0004 },
        { fundingTime: nowMs - 16 * 3_600_000, fundingRate: (i - 6) * 0.0004 },
        { fundingTime: nowMs - 24 * 3_600_000, fundingRate: (i - 6) * 0.0004 },
      ]);
    });
    // 反样本 K 线与资金费（故意给极诱人资金费与动量，验证必须被宇宙 2.0 过滤掉）
    klineMap.set(immatureOnboardSym, synthKlines(390, prices[immatureOnboardSym]!, +0.005));
    fundingMap.set(immatureOnboardSym, [
      { fundingTime: nowMs - 8 * 3_600_000, fundingRate: -0.009 },
    ]);
    klineMap.set(shortHistorySym, synthKlines(120, prices[shortHistorySym]!, +0.005));
    fundingMap.set(shortHistorySym, [
      { fundingTime: nowMs - 8 * 3_600_000, fundingRate: -0.009 },
    ]);
    // 单日尖峰 24h=$50M，但前 6 天每天仅 $1.2M → 7d 中位日均量 = $1.2M < $10M，必须被淘汰
    klineMap.set(
      spikeOnlySym,
      synthKlines(390, prices[spikeOnlySym]!, +0.005, {
        quoteVolumePerBar: 200_000, // 6 * 200k = $1.2M/天
        spikeLastDayQuoteVolume: 10_000_000, // 最后一天尖峰 $60M
      }),
    );
    fundingMap.set(spikeOnlySym, [
      { fundingTime: nowMs - 8 * 3_600_000, fundingRate: -0.009 },
    ]);

    let tickerCalls = 0;
    let premiumCalls = 0;
    let klineCalls = 0;
    let fundingCalls = 0;
    const market = {
      ticker24h: async () => {
        tickerCalls += 1;
        return [
          {
            symbol: 'LGELECTRONICSUSDT',
            lastPrice: '50',
            quoteVolume: '999999999',
            priceChangePercent: '2.0',
            highPrice: '51',
            lowPrice: '49',
          },
          {
            symbol: 'AMZNUSDT',
            lastPrice: '210',
            quoteVolume: '999999999',
            priceChangePercent: '1.5',
            highPrice: '212',
            lowPrice: '208',
          },
          ...allTradable.map((sym, i) => ({
            symbol: sym,
            lastPrice: String(prices[sym]!),
            quoteVolume: String(500_000_000 - i * 15_000_000),
            priceChangePercent: '1.0',
            highPrice: String(prices[sym]! * 1.02),
            lowPrice: String(prices[sym]! * 0.98),
          })),
        ];
      },
      premiumIndex: async () => {
        premiumCalls += 1;
        return allTradable.map((sym, i) => ({
          symbol: sym,
          markPrice: String(prices[sym]!),
          lastFundingRate: String((i - 6) * 0.0004),
        }));
      },
      fetchClosedKlines: async (sym: string) => {
        klineCalls += 1;
        return klineMap.get(sym) ?? [];
      },
      fundingRateHistory: async (sym: string) => {
        fundingCalls += 1;
        return fundingMap.get(sym) ?? [];
      },
    } as unknown as MarketPort;

    const symSet = new Set(allTradable);
    const oldOnboard = nowMs - 200 * 24 * 3_600_000;
    const registry = {
      get: (sym: string) =>
        symSet.has(sym)
          ? {
              symbol: sym,
              status: 'TRADING',
              tickSize: 0.0001,
              onboardDate:
                sym === immatureOnboardSym ? nowMs - 10 * 24 * 3_600_000 : oldOnboard,
            }
          : undefined,
      minNotional: (sym: string) => {
        if (!symSet.has(sym)) throw new Error(`Unknown or non-tradable futures symbol: ${sym}`);
        return sym === 'BTCUSDT' ? 100 : sym === 'ETHUSDT' ? 20 : 6;
      },
      notionalToQuantity: (_sym: string, notional: number, price: number) =>
        Math.floor((notional / price) * 1000) / 1000,
      roundQuantityUp: (_sym: string, qty: number) => Math.ceil(qty * 1000) / 1000,
    } as unknown as SymbolRegistry;

    const opened: Decision[] = [];
    const smartEventsQueue: SmartExecutionTelemetryEvent[] = [];
    const account = {
      equity: 100,
      walletBalance: 100,
      availableBalance: 100,
      unrealizedPnl: 0,
      marginUsed: 0,
      openOrderMargin: 0,
    };

    const broker = {
      getAccountState: async () => account,
    } as unknown as BrokerPort;

    // 默认即 V4.5 旗舰 adaptive 档
    const config = buildPortfolioQuantDefaultConfig();
    assert.equal(config.managedRiskProfile, 'adaptive');
    const progress = {
      systemPrompt: '',
      userPrompt: '',
      cotTrace: '',
      rawResponse: '',
      decisions: [] as Decision[],
      candidateSymbols: [] as string[],
      executionLog: [] as ExecutionLogEntry[],
      aiLatencyMs: 0,
      error: null as string | null,
    };

    const msg = await runPortfolioQuantCycleForTrader(
      {
        trader: {
          id: traderId,
          name: 'V4.5 旗舰集成测试',
          exchangeAccountId: null,
          aiModelId: 1,
          strategyId: null,
          cycleIntervalMinutes: 240,
          initialEquity: 100,
          paperStartingBalance: 100,
          status: 'running',
          lastCycleAt: null,
          lastCycleNumber: 0,
          lastError: null,
          consecutiveFailures: 0,
          agentConfigJson: JSON.stringify(config),
          mode: 'portfolio_quant',
          dryRun: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        isDryRun: true,
        status: 'running',
        market,
        broker,
        registry,
        risk: new RiskEngine(),
        positionModeBlocked: null,
        setPositionModeBlocked: () => {},
        emit: () => {},
        withExchangeWriteLock: async (work) => work(),
        effectivePositions: async (): Promise<ExchangePosition[]> => [],
        toPositionView: (): PositionView => {
          throw new Error('no existing positions');
        },
        resolveCircuitBreakerHighWater: async () => 100,
        exchangeMaxLeverageOf: () => 20,
        reconcilePositions: async () => {},
        recordEquity: async () => {},
        executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'closed' }),
        executeAdd: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'added' }),
        executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'reduced' }),
        executeOpen: async (d) => {
          opened.push(d);
          const isMaker = opened.length % 2 === 1;
          smartEventsQueue.push({
            symbol: d.symbol,
            action: d.action,
            purpose: 'entry',
            policy: d.executionPolicy ?? 'maker_first',
            makerQty: isMaker ? 1 : 0,
            takerQty: isMaker ? 0 : 1,
            makerNotionalUsd: isMaker ? d.positionSizeUsd : 0,
            takerNotionalUsd: isMaker ? 0 : d.positionSizeUsd,
            estimatedFeeSavedUsd: isMaker ? d.positionSizeUsd * 0.0003 : 0,
            outcome: isMaker ? 'maker_full' : 'taker_fallback',
            atMs: Date.now(),
          });
          return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'opened' };
        },
        drainSmartExecutionEvents: () => {
          const out = [...smartEventsQueue];
          smartEventsQueue.length = 0;
          return out;
        },
      },
      {
        cycleNumber: 1,
        config,
        account,
        highWater: 100,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress,
        state: { phase: 'market' },
      },
    );

    assert.ok(msg.includes('V4组合量化 #1'));
    // 100 U 账户自动跳过 BTCUSDT（minNotional=100 > 45U），且反样本（次新/短历史/单日量尖峰）一律拦截
    for (const forbidden of ['BTCUSDT', immatureOnboardSym, shortHistorySym, spikeOnlySym]) {
      assert.equal(
        opened.some((d) => d.symbol === forbidden),
        false,
        `${forbidden} 不得被新开仓`,
      );
    }
    assert.ok(opened.length >= 4 && opened.length <= 8, `expected 4..8 opens, got ${opened.length}`);
    for (const d of opened) {
      assert.equal(d.takeProfit, null, `${d.symbol} V4.5 不设窄止盈`);
      assert.ok(d.stopLoss !== null && d.stopLoss > 0, `${d.symbol} 必须带波动自适应硬止损`);
      assert.ok(d.leverage <= 3, `${d.symbol} 杠杆应 ≤ 3x`);
      assert.equal(d.executionPolicy, 'maker_first', `${d.symbol} 新开应标注 maker_first`);
    }
    const rejected = progress.executionLog.filter((v) => v.status === 'rejected');
    assert.equal(rejected.length, 0, `不应存在风控拒单：${JSON.stringify(rejected)}`);

    const saved = readV4PortfolioState(traderId);
    assert.equal(saved.version, 2);
    assert.ok(saved.lastTrendRebalanceMs > 0);
    assert.ok(saved.lastCarryRebalanceMs > 0);
    assert.ok(saved.lastCsmomRebalanceMs > 0, 'CSMOM 5d 引擎应完成首次刷新');
    assert.equal(saved.lastAppliedProfile, 'adaptive');
    assert.equal(saved.heldCarryLongs.length, 3);
    assert.equal(saved.heldCarryShorts.length, 3);
    assert.equal(saved.heldCsmomLongs.length, 3);
    assert.equal(saved.heldCsmomShorts.length, 3);
    assert.ok(Object.keys(saved.cachedCsmomWeights).length >= 6);
    assert.deepEqual(saved.skippedByMinNotional, ['BTCUSDT']);
    assert.ok(saved.regimeSnapshot !== null, '必须持久化观察态市场姿态与控波快照');
    assert.equal(saved.regimeSnapshot!.targetVolPct, 40);
    assert.ok(saved.drawdownState !== null, '必须持久化平滑回撤制动高水位状态');
    assert.equal(saved.drawdownState!.brakeState, 'normal');
    assert.equal(saved.executionStats.totalOrders, opened.length);
    assert.ok(saved.executionStats.makerFills > 0);
    assert.ok(saved.executionStats.takerFallbacks > 0);
    assert.ok(saved.executionStats.estimatedFeeSavedUsd > 0);
    assert.ok(
      saved.executionStats.lastRebalanceMakerPct !== null &&
        saved.executionStats.lastRebalanceMakerPct > 0,
    );

    // 第 2 轮（4h 中间周期）：零 REST 权重静默巡检
    const openedInPatrol: Decision[] = [];
    const patrolProgress = {
      systemPrompt: '',
      userPrompt: '',
      cotTrace: '',
      rawResponse: '',
      decisions: [] as Decision[],
      candidateSymbols: [] as string[],
      executionLog: [] as ExecutionLogEntry[],
      aiLatencyMs: 0,
      error: null as string | null,
    };
    const beforePatrol = { tickerCalls, premiumCalls, klineCalls, fundingCalls };
    const patrolMsg = await runPortfolioQuantCycleForTrader(
      {
        trader: {
          id: traderId,
          name: 'V4.5 旗舰集成测试',
          exchangeAccountId: null,
          aiModelId: 1,
          strategyId: null,
          cycleIntervalMinutes: 240,
          initialEquity: 100,
          paperStartingBalance: 100,
          status: 'running',
          lastCycleAt: null,
          lastCycleNumber: 1,
          lastError: null,
          consecutiveFailures: 0,
          agentConfigJson: JSON.stringify(config),
          mode: 'portfolio_quant',
          dryRun: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        isDryRun: true,
        status: 'running',
        market,
        broker,
        registry,
        risk: new RiskEngine(),
        positionModeBlocked: null,
        setPositionModeBlocked: () => {},
        emit: () => {},
        withExchangeWriteLock: async (work) => work(),
        effectivePositions: async (): Promise<ExchangePosition[]> => [],
        toPositionView: (): PositionView => {
          throw new Error('no existing positions');
        },
        resolveCircuitBreakerHighWater: async () => 100,
        exchangeMaxLeverageOf: () => 20,
        reconcilePositions: async () => {},
        recordEquity: async () => {},
        executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'closed' }),
        executeAdd: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'added' }),
        executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'reduced' }),
        executeOpen: async (d) => {
          openedInPatrol.push(d);
          return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'opened' };
        },
      },
      {
        cycleNumber: 2,
        config,
        account,
        highWater: 100,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress: patrolProgress,
        state: { phase: 'market' },
      },
    );
    assert.ok(patrolMsg.includes('静默巡检'), `中间周期应进入静默巡检，实际：${patrolMsg}`);
    assert.equal(openedInPatrol.length, 0, '中间 4h 周期不得在未换仓时盲目重新开仓');
    assert.equal(tickerCalls, beforePatrol.tickerCalls, '静默巡检不得发 ticker24h 请求');
    assert.equal(premiumCalls, beforePatrol.premiumCalls, '静默巡检不得发 premiumIndex 请求');
    assert.equal(klineCalls, beforePatrol.klineCalls, '静默巡检不得发 fetchClosedKlines 请求');
    assert.equal(fundingCalls, beforePatrol.fundingCalls, '静默巡检不得发 fundingRateHistory 请求');

    // 第 3 轮：热切档位（adaptive -> conservative）并模拟 20% 回撤，验证平滑回撤制动触发且立即生效
    const switchedCfg = buildPortfolioQuantDefaultConfig('conservative');
    const ddAccount = {
      equity: 80,
      walletBalance: 80,
      availableBalance: 80,
      unrealizedPnl: 0,
      marginUsed: 0,
      openOrderMargin: 0,
    };
    const openedOnSwitch: Decision[] = [];
    const switchProgress = {
      systemPrompt: '',
      userPrompt: '',
      cotTrace: '',
      rawResponse: '',
      decisions: [] as Decision[],
      candidateSymbols: [] as string[],
      executionLog: [] as ExecutionLogEntry[],
      aiLatencyMs: 0,
      error: null as string | null,
    };
    await runPortfolioQuantCycleForTrader(
      {
        trader: {
          id: traderId,
          name: 'V4.5 旗舰集成测试',
          exchangeAccountId: null,
          aiModelId: 1,
          strategyId: null,
          cycleIntervalMinutes: 240,
          initialEquity: 100,
          paperStartingBalance: 100,
          status: 'running',
          lastCycleAt: null,
          lastCycleNumber: 2,
          lastError: null,
          consecutiveFailures: 0,
          agentConfigJson: JSON.stringify(switchedCfg),
          mode: 'portfolio_quant',
          dryRun: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        isDryRun: true,
        status: 'running',
        market,
        broker: { getAccountState: async () => ddAccount } as unknown as BrokerPort,
        registry,
        risk: new RiskEngine(),
        positionModeBlocked: null,
        setPositionModeBlocked: () => {},
        emit: () => {},
        withExchangeWriteLock: async (work) => work(),
        effectivePositions: async (): Promise<ExchangePosition[]> => [],
        toPositionView: (): PositionView => {
          throw new Error('no existing positions');
        },
        resolveCircuitBreakerHighWater: async () => 100,
        exchangeMaxLeverageOf: () => 20,
        reconcilePositions: async () => {},
        recordEquity: async () => {},
        executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'closed' }),
        executeAdd: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'added' }),
        executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'reduced' }),
        executeOpen: async (d) => {
          openedOnSwitch.push(d);
          return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'opened' };
        },
      },
      {
        cycleNumber: 3,
        config: switchedCfg,
        account: ddAccount,
        highWater: 100,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress: switchProgress,
        state: { phase: 'market' },
      },
    );
    assert.ok(openedOnSwitch.length >= 2, '热切档位后应立即执行新档位调仓');
    const switchedSaved = readV4PortfolioState(traderId);
    assert.equal(switchedSaved.lastAppliedProfile, 'conservative');
    assert.ok(switchedSaved.drawdownState !== null);
    assert.equal(switchedSaved.drawdownState!.currentDrawdownPct, 20);
    assert.ok(
      switchedSaved.drawdownState!.brakeScale < 0.7,
      `20% 回撤在稳健档(10%->22%->0.50)应触发平滑深度减速，实际 brakeScale=${switchedSaved.drawdownState!.brakeScale}`,
    );
    assert.equal(switchedSaved.regimeSnapshot!.regime, 'defensive');
  } finally {
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V4.5 三引擎止损防接飞刀：Carry/CSMOM 缓存标的触发 stop_loss 后，24h 换仓与静默巡检均同步剔除且不提前刷新 72h', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v45-sl-guard-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  clearV4MarketCacheForTest();
  try {
    const modelId = aiModels.create({
      provider: 'deepseek',
      label: 'v4-dummy',
      model: 'deepseek-v4.1-flash',
      baseUrl: 'https://example.invalid',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 1024,
      timeoutSeconds: 30,
      maxRetries: 0,
    }).id;
    const traderRow = traders.create({
      name: 'V4.5 三引擎止损防接飞刀回归',
      exchangeAccountId: null,
      aiModelId: modelId,
      strategyId: null,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      paperStartingBalance: 1000,
      mode: 'portfolio_quant',
      dryRun: true,
    });
    const traderId = traderRow.id;
    clearV4PortfolioState(traderId);

    const majors = [
      'BTCUSDT',
      'ETHUSDT',
      'SOLUSDT',
      'BNBUSDT',
      'XRPUSDT',
      'DOGEUSDT',
      'ADAUSDT',
      'AVAXUSDT',
      'LINKUSDT',
      'LTCUSDT',
      'BCHUSDT',
      'SUIUSDT',
    ];
    // 4 个纯资金费小币（中性动量 drift=0.0005 位于全池中段，保证仅入选 Carry 而不入选 CSMOM 极值）
    // + 4 个极端动量小币（MOM1/MOM2 领涨做多，MOM3/MOM4 领跌做空）
    const carryAlts = ['ALT1USDT', 'ALT2USDT', 'ALT3USDT', 'ALT4USDT'];
    const momAlts = ['MOM1USDT', 'MOM2USDT', 'MOM3USDT', 'MOM4USDT'];
    const allSyms = [...majors, ...carryAlts, ...momAlts];

    const prices: Record<string, number> = {
      BTCUSDT: 80000,
      ETHUSDT: 2500,
      SOLUSDT: 150,
      BNBUSDT: 600,
      XRPUSDT: 2.0,
      DOGEUSDT: 0.2,
      ADAUSDT: 0.8,
      AVAXUSDT: 30,
      LINKUSDT: 18,
      LTCUSDT: 90,
      BCHUSDT: 400,
      SUIUSDT: 3.0,
      ALT1USDT: 0.5,
      ALT2USDT: 0.8,
      ALT3USDT: 1.2,
      ALT4USDT: 1.5,
      MOM1USDT: 5.0,
      MOM2USDT: 6.0,
      MOM3USDT: 7.0,
      MOM4USDT: 8.0,
    };

    const nowMs = Date.now();
    const klineMap = new Map<string, Kline[]>();
    const fundingMap = new Map<string, Array<{ fundingTime: number; fundingRate: number }>>();
    majors.forEach((sym, i) => {
      // 主流币分布在中等动量区间
      klineMap.set(sym, synthKlines(390, prices[sym]!, (i - 5.5) * 0.0003));
      fundingMap.set(sym, [
        { fundingTime: nowMs - 8 * 3_600_000, fundingRate: 0.0001 },
        { fundingTime: nowMs - 16 * 3_600_000, fundingRate: 0.0001 },
      ]);
    });
    const altRates: Record<string, number> = {
      ALT1USDT: -0.0045,
      ALT2USDT: -0.004,
      ALT3USDT: 0.0045,
      ALT4USDT: 0.004,
    };
    for (const sym of carryAlts) {
      klineMap.set(sym, synthKlines(390, prices[sym]!, 0.0001));
      fundingMap.set(sym, [
        { fundingTime: nowMs - 4 * 3_600_000, fundingRate: altRates[sym]! },
        { fundingTime: nowMs - 8 * 3_600_000, fundingRate: altRates[sym]! },
        { fundingTime: nowMs - 12 * 3_600_000, fundingRate: altRates[sym]! },
      ]);
    }
    const momDrifts: Record<string, number> = {
      MOM1USDT: +0.005,
      MOM2USDT: +0.0045,
      MOM3USDT: -0.003,
      MOM4USDT: -0.0028,
    };
    for (const sym of momAlts) {
      klineMap.set(sym, synthKlines(390, prices[sym]!, momDrifts[sym]!));
      fundingMap.set(sym, [
        { fundingTime: nowMs - 8 * 3_600_000, fundingRate: 0.0001 },
        { fundingTime: nowMs - 16 * 3_600_000, fundingRate: 0.0001 },
      ]);
    }

    let carryHistoryCalls = 0;
    const market = {
      ticker24h: async () =>
        allSyms.map((sym, i) => ({
          symbol: sym,
          lastPrice: String(prices[sym]!),
          quoteVolume: String(500_000_000 - i * 10_000_000),
          priceChangePercent: '0.5',
          highPrice: String(prices[sym]! * 1.02),
          lowPrice: String(prices[sym]! * 0.98),
        })),
      premiumIndex: async () =>
        allSyms.map((sym) => ({
          symbol: sym,
          markPrice: String(prices[sym]!),
          lastFundingRate: String(altRates[sym] ?? 0.0001),
        })),
      fetchClosedKlines: async (sym: string) => klineMap.get(sym) ?? [],
      fundingRateHistory: async (sym: string) => {
        carryHistoryCalls += 1;
        return fundingMap.get(sym) ?? [];
      },
    } as unknown as MarketPort;

    const symSet = new Set(allSyms);
    const registry = {
      get: (sym: string) =>
        symSet.has(sym)
          ? { symbol: sym, status: 'TRADING', tickSize: 0.0001, onboardDate: nowMs - 180 * 86_400_000 }
          : undefined,
      minNotional: (sym: string) => (sym === 'BTCUSDT' ? 100 : sym === 'ETHUSDT' ? 20 : 6),
      notionalToQuantity: (_sym: string, notional: number, price: number) =>
        Math.floor((notional / price) * 1000) / 1000,
      roundQuantityUp: (_sym: string, qty: number) => Math.ceil(qty * 1000) / 1000,
    } as unknown as SymbolRegistry;

    const account = {
      equity: 1000,
      walletBalance: 1000,
      availableBalance: 1000,
      unrealizedPnl: 0,
      marginUsed: 0,
      openOrderMargin: 0,
    };
    const broker = { getAccountState: async () => account } as unknown as BrokerPort;
    const config = buildPortfolioQuantDefaultConfig('balanced');

    const runCycle = async (cycleNumber: number) => {
      const openedList: Decision[] = [];
      const progress = {
        systemPrompt: '',
        userPrompt: '',
        cotTrace: '',
        rawResponse: '',
        decisions: [] as Decision[],
        candidateSymbols: [] as string[],
        executionLog: [] as ExecutionLogEntry[],
        aiLatencyMs: 0,
        error: null as string | null,
      };
      const msg = await runPortfolioQuantCycleForTrader(
        {
          trader: { ...traderRow, agentConfigJson: JSON.stringify(config) },
          isDryRun: true,
          status: 'running',
          market,
          broker,
          registry,
          risk: new RiskEngine(),
          positionModeBlocked: null,
          setPositionModeBlocked: () => {},
          emit: () => {},
          withExchangeWriteLock: async (work) => work(),
          effectivePositions: async (): Promise<ExchangePosition[]> => [],
          toPositionView: (): PositionView => {
            throw new Error('no existing positions');
          },
          resolveCircuitBreakerHighWater: async () => 1000,
          exchangeMaxLeverageOf: () => 20,
          reconcilePositions: async () => {},
          recordEquity: async () => {},
          executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'closed' }),
          executeAdd: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'added' }),
          executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'reduced' }),
          executeOpen: async (d) => {
            openedList.push(d);
            return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'opened' };
          },
        },
        {
          cycleNumber,
          config,
          account,
          highWater: 1000,
          dailyRealizedPnl: 0,
          livePositions: [],
          localPositions: [],
          entriesLastHour: 0,
          progress,
          state: { phase: 'market' },
        },
      );
      return { msg, openedList, progress };
    };

    // 第 1 轮：Carry + Trend + CSMOM 三引擎建仓
    await runCycle(1);
    const state1 = readV4PortfolioState(traderId);
    assert.ok(
      typeof state1.cachedCarryWeights['ALT1USDT'] === 'number' &&
        state1.cachedCarryWeights['ALT1USDT'] > 0,
      '首轮 ALT1USDT 应进入资金费多头缓存',
    );
    assert.ok(state1.heldCarryLongs.includes('ALT1USDT'));
    assert.ok(
      typeof state1.cachedCsmomWeights['MOM1USDT'] === 'number' &&
        state1.cachedCsmomWeights['MOM1USDT'] > 0,
      '首轮 MOM1USDT 应进入 CSMOM 动量多头缓存',
    );

    // 模拟 25 小时前建仓（24h 趋势+动量到期刷新，72h 资金费未到期沿用缓存），
    // 且 ALT1USDT 在 10 小时前已经触发灾难硬止损
    const simulatedCarryMs = nowMs - 25 * 3_600_000;
    writeV4PortfolioState(traderId, {
      ...state1,
      lastTrendRebalanceMs: simulatedCarryMs,
      lastCsmomRebalanceMs: simulatedCarryMs,
      lastCarryRebalanceMs: simulatedCarryMs,
    });
    tradeStore.insert({
      traderId,
      symbol: 'ALT1USDT',
      side: 'long',
      quantity: 200,
      entryPrice: 0.5,
      exitPrice: 0.4,
      leverage: 2,
      grossPnl: -20,
      entryFee: 0.05,
      exitFee: 0.04,
      fundingFee: 0.5,
      closeReason: 'stop_loss',
      openedAt: new Date(simulatedCarryMs + 1000).toISOString(),
      closedAt: new Date(nowMs - 10 * 3_600_000).toISOString(),
    });

    // 第 2 轮：触发 24h 趋势+动量刷新（needCarryRefresh=false）
    // ALT1USDT 必须被剔除 Carry 缓存、不得被重新开多，且 ALT2USDT 仍保留
    const carryCallsBeforeCycle2 = carryHistoryCalls;
    const cycle2 = await runCycle(2);
    assert.equal(carryHistoryCalls, carryCallsBeforeCycle2, '72h 资金费未到期不应重拉资金费历史');
    assert.equal(
      cycle2.openedList.some((d) => d.symbol === 'ALT1USDT'),
      false,
      '本周期已触发 stop_loss 的 ALT1USDT 严禁在 24h 换仓时接飞刀重开',
    );
    const state2 = readV4PortfolioState(traderId);
    assert.equal(state2.cachedCarryWeights['ALT1USDT'], undefined, 'ALT1USDT 应已从 Carry 缓存权重剔除');
    assert.equal(state2.heldCarryLongs.includes('ALT1USDT'), false, 'ALT1USDT 应已移出 Carry 迟滞多头名单');
    assert.ok(
      typeof state2.cachedCarryWeights['ALT2USDT'] === 'number' &&
        state2.cachedCarryWeights['ALT2USDT'] > 0,
      '未止损的 ALT2USDT 权重应保持不变',
    );

    // 第 3 轮：模拟 MOM1USDT（CSMOM 缓存标的）与剩余所有 Carry 缓存标的触发 stop_loss，
    // 验证静默巡检一次性同步剔除 Carry + CSMOM 缓存，且不提前触发 72h 换仓
    const csmomStopTime = new Date(state2.lastCsmomRebalanceMs + 5_000).toISOString();
    tradeStore.insert({
      traderId,
      symbol: 'MOM1USDT',
      side: 'long',
      quantity: 20,
      entryPrice: 5.0,
      exitPrice: 4.0,
      leverage: 2,
      grossPnl: -20,
      entryFee: 0.02,
      exitFee: 0.02,
      fundingFee: 0,
      closeReason: 'stop_loss',
      openedAt: new Date(state2.lastCsmomRebalanceMs + 1000).toISOString(),
      closedAt: csmomStopTime,
    });
    const remainingCarrySyms = Object.keys(state2.cachedCarryWeights);
    for (const sym of remainingCarrySyms) {
      tradeStore.insert({
        traderId,
        symbol: sym,
        side: state2.cachedCarryWeights[sym]! > 0 ? 'long' : 'short',
        quantity: 10,
        entryPrice: prices[sym]!,
        exitPrice: prices[sym]! * 0.8,
        leverage: 2,
        grossPnl: -5,
        entryFee: 0.02,
        exitFee: 0.02,
        fundingFee: 0,
        closeReason: 'stop_loss',
        openedAt: new Date(simulatedCarryMs + 1000).toISOString(),
        closedAt: new Date(nowMs - 2 * 3_600_000).toISOString(),
      });
    }
    const cycle3 = await runCycle(3);
    assert.ok(cycle3.msg.includes('静默巡检'), `第 3 轮应为静默巡检，实际：${cycle3.msg}`);
    const state3 = readV4PortfolioState(traderId);
    assert.equal(Object.keys(state3.cachedCarryWeights).length, 0, '静默巡检应清零已全止损的 Carry 缓存');
    assert.equal(
      state3.cachedCsmomWeights['MOM1USDT'],
      undefined,
      '静默巡检应同步剔除已触发止损的 CSMOM 缓存标的 MOM1USDT',
    );
    assert.equal(state3.heldCsmomLongs.includes('MOM1USDT'), false);

    // 第 4 轮：即使 Carry 缓存为空，因 72h 未到期仍应继续静默巡检
    const cycle4 = await runCycle(4);
    assert.ok(cycle4.msg.includes('静默巡检'), `缓存清空但 72h 未到期仍应静默巡检，实际：${cycle4.msg}`);
    assert.equal(carryHistoryCalls, carryCallsBeforeCycle2, '不得因全止损清零缓存而提前触发 72h 换仓');
  } finally {
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V4.5 v1 -> v2 状态向后兼容：存量 v1 SQLite JSON 无损升维并正常运行周期', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v45-compat-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  try {
    const traderId = 9993;
    const nowMs = Date.now();
    // 写入典型线上存量 V4.0 version: 1 JSON（无 csmom / regime / drawdown / executionStats 字段）
    settings.set(
      `v4_portfolio_state:${traderId}`,
      JSON.stringify({
        version: 1,
        lastTrendRebalanceMs: nowMs - 2 * 3_600_000,
        lastCarryRebalanceMs: nowMs - 2 * 3_600_000,
        lastAppliedProfile: 'balanced',
        heldCarryLongs: ['SOLUSDT', 'DOGEUSDT'],
        heldCarryShorts: ['ADAUSDT', 'XRPUSDT'],
        cachedTrendWeights: { ETHUSDT: 0.25 },
        cachedCarryWeights: { SOLUSDT: 0.2, ADAUSDT: -0.2 },
        lastUpdatedAt: new Date(nowMs - 2 * 3_600_000).toISOString(),
      }),
    );

    const upgraded = readV4PortfolioState(traderId);
    assert.equal(upgraded.version, 2);
    assert.equal(upgraded.lastAppliedProfile, 'balanced');
    assert.deepEqual(upgraded.heldCarryLongs, ['SOLUSDT', 'DOGEUSDT']);
    assert.deepEqual(upgraded.heldCarryShorts, ['ADAUSDT', 'XRPUSDT']);
    assert.equal(upgraded.cachedTrendWeights['ETHUSDT'], 0.25);
    assert.equal(upgraded.cachedCarryWeights['SOLUSDT'], 0.2);
    assert.equal(upgraded.lastCsmomRebalanceMs, 0);
    assert.deepEqual(upgraded.cachedCsmomWeights, {});
    assert.equal(upgraded.regimeSnapshot, null);
    assert.equal(upgraded.drawdownState, null);
    assert.equal(upgraded.executionStats.totalOrders, 0);
    assert.deepEqual(upgraded.skippedByMinNotional, []);
  } finally {
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V4.5 P1 #3/#4 冷升级回归：v1->v2 同相协同刷新 Trend+CSMOM、缓存 Carry 拉齐 K 线、剔除未持仓 <30d/短K线币、保留 skippedByMinNotional', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v45-cold-upgrade-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  clearV4MarketCacheForTest();
  clearV4OpenFundingCacheForTest();
  try {
    const traderId = 9994;
    clearV4PortfolioState(traderId);

    const majors = [
      'BTCUSDT',
      'ETHUSDT',
      'SOLUSDT',
      'BNBUSDT',
      'XRPUSDT',
      'DOGEUSDT',
      'ADAUSDT',
      'AVAXUSDT',
      'LINKUSDT',
      'LTCUSDT',
      'BCHUSDT',
      'SUIUSDT',
    ];
    // MATURECACHEDUSDT：合法成熟币，但 24h 量排在 Top-65 之外（此处模拟为低 24h 量不入 Stage A 高量筛选），
    // 验证非 Carry 刷新周期仍必须为缓存 Carry 标的补拉 4h K 线；
    // IMMATUREV1USDT：<30d 次新币，残留于 v1 cachedCarryWeights 且当前未持仓，验证被剔除绝不新开仓；
    // SHORTBARV1USDT：4h K 线仅 100 根（<180），残留于 v1 cachedCarryWeights 且未持仓，验证被剔除。
    const matureCached = 'MATURECACHEDUSDT';
    const immatureCached = 'IMMATUREV1USDT';
    const shortBarCached = 'SHORTBARV1USDT';
    const allSyms = [...majors, matureCached, immatureCached, shortBarCached];
    const nowMs = Date.now();

    // 写入存量 v1 状态：2h 前刚刷新过 Trend 与 Carry（均未到 24h/72h），lastCsmomRebalanceMs=0
    settings.set(
      `v4_portfolio_state:${traderId}`,
      JSON.stringify({
        version: 1,
        lastTrendRebalanceMs: nowMs - 2 * 3_600_000,
        lastCarryRebalanceMs: nowMs - 2 * 3_600_000,
        lastAppliedProfile: 'balanced',
        heldCarryLongs: [matureCached, immatureCached, shortBarCached],
        heldCarryShorts: ['ADAUSDT'],
        cachedTrendWeights: { ETHUSDT: 0.25 },
        cachedCarryWeights: {
          [matureCached]: 0.18,
          [immatureCached]: 0.18,
          [shortBarCached]: 0.18,
          ADAUSDT: -0.25,
        },
        lastUpdatedAt: new Date(nowMs - 2 * 3_600_000).toISOString(),
      }),
    );

    const prices: Record<string, number> = {
      BTCUSDT: 80000,
      ETHUSDT: 2500,
      SOLUSDT: 150,
      BNBUSDT: 600,
      XRPUSDT: 2.0,
      DOGEUSDT: 0.2,
      ADAUSDT: 0.8,
      AVAXUSDT: 30,
      LINKUSDT: 18,
      LTCUSDT: 90,
      BCHUSDT: 400,
      SUIUSDT: 3.0,
      [matureCached]: 1.2,
      [immatureCached]: 2.0,
      [shortBarCached]: 3.0,
    };

    const fetchedKlineSyms = new Set<string>();
    const klineMap = new Map<string, Kline[]>();
    majors.forEach((sym, i) => {
      klineMap.set(sym, synthKlines(390, prices[sym]!, i < 6 ? +0.0025 : -0.0022));
    });
    klineMap.set(matureCached, synthKlines(390, prices[matureCached]!, +0.0004));
    klineMap.set(immatureCached, synthKlines(390, prices[immatureCached]!, +0.003));
    klineMap.set(shortBarCached, synthKlines(100, prices[shortBarCached]!, +0.003));

    const market = {
      ticker24h: async () =>
        allSyms.map((sym, i) => ({
          symbol: sym,
          lastPrice: String(prices[sym]!),
          // matureCached 给 $1M（低于 Stage A 0.4×$10M 门槛，不在 preScreenedSet 中，全靠缓存 K 线并集拉取）
          quoteVolume: sym === matureCached ? '1000000' : String(500_000_000 - i * 10_000_000),
          priceChangePercent: '1.0',
          highPrice: String(prices[sym]! * 1.02),
          lowPrice: String(prices[sym]! * 0.98),
        })),
      premiumIndex: async () =>
        allSyms.map((sym) => ({
          symbol: sym,
          markPrice: String(prices[sym]!),
          lastFundingRate: '0.0001',
        })),
      fetchClosedKlines: async (sym: string) => {
        fetchedKlineSyms.add(sym);
        return klineMap.get(sym) ?? [];
      },
      fundingRateHistory: async () => [],
    } as unknown as MarketPort;

    const symSet = new Set(allSyms);
    const registry = {
      get: (sym: string) =>
        symSet.has(sym)
          ? {
              symbol: sym,
              status: 'TRADING',
              tickSize: 0.0001,
              onboardDate:
                sym === immatureCached
                  ? nowMs - 10 * 24 * 3_600_000
                  : nowMs - 180 * 24 * 3_600_000,
            }
          : undefined,
      minNotional: (sym: string) => (sym === 'BTCUSDT' ? 100 : sym === 'ETHUSDT' ? 20 : 6),
      notionalToQuantity: (_sym: string, notional: number, price: number) =>
        Math.floor((notional / price) * 1000) / 1000,
      roundQuantityUp: (_sym: string, qty: number) => Math.ceil(qty * 1000) / 1000,
    } as unknown as SymbolRegistry;

    const opened: Decision[] = [];
    const account = {
      equity: 1000,
      walletBalance: 1000,
      availableBalance: 1000,
      unrealizedPnl: 0,
      marginUsed: 0,
      openOrderMargin: 0,
    };
    const config = buildPortfolioQuantDefaultConfig('balanced');
    const makeProgress = () => ({
      systemPrompt: '',
      userPrompt: '',
      cotTrace: '',
      rawResponse: '',
      decisions: [] as Decision[],
      candidateSymbols: [] as string[],
      executionLog: [] as ExecutionLogEntry[],
      aiLatencyMs: 0,
      error: null as string | null,
    });

    await runPortfolioQuantCycleForTrader(
      {
        trader: {
          id: traderId,
          name: 'V4.5 冷升级回归',
          exchangeAccountId: null,
          aiModelId: 1,
          strategyId: null,
          cycleIntervalMinutes: 240,
          initialEquity: 1000,
          paperStartingBalance: 1000,
          status: 'running',
          lastCycleAt: null,
          lastCycleNumber: 1,
          lastError: null,
          consecutiveFailures: 0,
          agentConfigJson: JSON.stringify(config),
          mode: 'portfolio_quant',
          dryRun: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        isDryRun: true,
        status: 'running',
        market,
        broker: { getAccountState: async () => account } as unknown as BrokerPort,
        registry,
        risk: new RiskEngine(),
        positionModeBlocked: null,
        setPositionModeBlocked: () => {},
        emit: () => {},
        withExchangeWriteLock: async (work) => work(),
        effectivePositions: async (): Promise<ExchangePosition[]> => [],
        toPositionView: (): PositionView => {
          throw new Error('no positions');
        },
        resolveCircuitBreakerHighWater: async () => 1000,
        exchangeMaxLeverageOf: () => 20,
        reconcilePositions: async () => {},
        recordEquity: async () => {},
        executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeAdd: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeOpen: async (d) => {
          opened.push(d);
          return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' };
        },
      },
      {
        cycleNumber: 2,
        config,
        account,
        highWater: 1000,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress: makeProgress(),
        state: { phase: 'market' },
      },
    );

    // P1 #4 验证：冷升级首轮协同刷新 Trend + CSMOM，相位永久对齐且立即产出非零 meanAbsTrendSignal
    const afterUpgrade = readV4PortfolioState(traderId);
    assert.ok(afterUpgrade.lastCsmomRebalanceMs > 0);
    assert.equal(
      afterUpgrade.lastTrendRebalanceMs,
      afterUpgrade.lastCsmomRebalanceMs,
      '冷升级必须把 Trend 与 CSMOM 锁定在同一 24h 相位',
    );
    assert.ok(
      (afterUpgrade.regimeSnapshot?.meanAbsTrendSignal ?? 0) > 0,
      '冷升级首轮即应计算出真实 meanAbsTrendSignal，不得为 0',
    );

    // P1 #3 验证：缓存 Carry 成熟币（哪怕跌出 Stage A 24h 量门槛）仍补拉了 4h K 线；
    // 未持仓的 <30d 次新币与 <180 根短历史币全部从 cachedCarryWeights 剔除且绝不新开仓
    assert.equal(
      fetchedKlineSyms.has(matureCached),
      true,
      '非 Carry 刷新周期也必须为未刷新缓存 Carry 成熟标的拉取 4h K 线',
    );
    assert.equal(
      afterUpgrade.cachedCarryWeights[immatureCached],
      undefined,
      '<30d 未持仓缓存币必须被剔除',
    );
    assert.equal(
      afterUpgrade.cachedCarryWeights[shortBarCached],
      undefined,
      '<180 根 4h K 线的未持仓缓存币必须被剔除',
    );
    assert.equal(opened.some((d) => d.symbol === immatureCached), false, '严禁对 <30d 缓存次新币新开仓');
    assert.equal(opened.some((d) => d.symbol === shortBarCached), false, '严禁对 <180 根 K 线缓存币新开仓');
    assert.ok(
      typeof afterUpgrade.cachedCarryWeights[matureCached] === 'number',
      '通过成熟度与 180 根 K 线检验的缓存 Carry 成熟币应保留',
    );

    // P1 #3 skippedByMinNotional 保留验证：仅触发 Trend 刷新（CSMOM/Carry 均未到期）时，
    // 不得把此前全市场记录的 BIGALTUSDT 从 skippedByMinNotional 抹掉
    writeV4PortfolioState(traderId, {
      ...afterUpgrade,
      lastTrendRebalanceMs: nowMs - 25 * 3_600_000, // 仅 Trend 到期
      lastCsmomRebalanceMs: nowMs - 2 * 3_600_000, // CSMOM 未到期
      lastCarryRebalanceMs: nowMs - 2 * 3_600_000, // Carry 未到期
      skippedByMinNotional: ['BIGALTUSDT', 'BTCUSDT'],
    });
    clearV4MarketCacheForTest();
    const smallAccount = { ...account, equity: 100, walletBalance: 100, availableBalance: 100 };
    await runPortfolioQuantCycleForTrader(
      {
        trader: {
          id: traderId,
          name: 'V4.5 Trend-only 保留 skipped',
          exchangeAccountId: null,
          aiModelId: 1,
          strategyId: null,
          cycleIntervalMinutes: 240,
          initialEquity: 100,
          paperStartingBalance: 100,
          status: 'running',
          lastCycleAt: null,
          lastCycleNumber: 2,
          lastError: null,
          consecutiveFailures: 0,
          agentConfigJson: JSON.stringify(config),
          mode: 'portfolio_quant',
          dryRun: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        isDryRun: true,
        status: 'running',
        market,
        broker: { getAccountState: async () => smallAccount } as unknown as BrokerPort,
        registry,
        risk: new RiskEngine(),
        positionModeBlocked: null,
        setPositionModeBlocked: () => {},
        emit: () => {},
        withExchangeWriteLock: async (work) => work(),
        effectivePositions: async (): Promise<ExchangePosition[]> => [],
        toPositionView: (): PositionView => {
          throw new Error('no positions');
        },
        resolveCircuitBreakerHighWater: async () => 100,
        exchangeMaxLeverageOf: () => 20,
        reconcilePositions: async () => {},
        recordEquity: async () => {},
        executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeAdd: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeOpen: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
      },
      {
        cycleNumber: 3,
        config,
        account: smallAccount,
        highWater: 100,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress: makeProgress(),
        state: { phase: 'market' },
      },
    );
    const afterTrendOnly = readV4PortfolioState(traderId);
    assert.ok(
      afterTrendOnly.skippedByMinNotional.includes('BIGALTUSDT'),
      `Trend-only 刷新不得覆盖保留的全市场 skippedByMinNotional，实际：${JSON.stringify(afterTrendOnly.skippedByMinNotional)}`,
    );
    assert.ok(afterTrendOnly.skippedByMinNotional.includes('BTCUSDT'));
  } finally {
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V4.5 P1 #5 停机响应与逐腿写锁 + 90s Maker 预算切换市价回归', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v45-stop-lock-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  clearV4MarketCacheForTest();
  try {
    const traderId = 9995;
    clearV4PortfolioState(traderId);

    const syms = [
      'BTCUSDT',
      'ETHUSDT',
      'SOLUSDT',
      'BNBUSDT',
      'XRPUSDT',
      'DOGEUSDT',
      'ADAUSDT',
      'AVAXUSDT',
      'LINKUSDT',
      'LTCUSDT',
      'BCHUSDT',
      'SUIUSDT',
    ];
    const nowMs = Date.now();
    const klineMap = new Map<string, Kline[]>();
    const prices: Record<string, number> = {
      BTCUSDT: 80000,
      ETHUSDT: 2500,
      SOLUSDT: 150,
      BNBUSDT: 600,
      XRPUSDT: 2.0,
      DOGEUSDT: 0.2,
      ADAUSDT: 0.8,
      AVAXUSDT: 30,
      LINKUSDT: 18,
      LTCUSDT: 90,
      BCHUSDT: 400,
      SUIUSDT: 3.0,
    };
    syms.forEach((sym, i) => {
      klineMap.set(sym, synthKlines(390, prices[sym]!, i < 6 ? +0.0025 : -0.0022));
    });

    const market = {
      ticker24h: async () =>
        syms.map((sym, i) => ({
          symbol: sym,
          lastPrice: String(prices[sym]!),
          quoteVolume: String(500_000_000 - i * 10_000_000),
          priceChangePercent: '1.0',
          highPrice: String(prices[sym]! * 1.02),
          lowPrice: String(prices[sym]! * 0.98),
        })),
      premiumIndex: async () =>
        syms.map((sym, i) => ({
          symbol: sym,
          markPrice: String(prices[sym]!),
          lastFundingRate: String((i - 6) * 0.0004),
        })),
      fetchClosedKlines: async (sym: string) => klineMap.get(sym) ?? [],
      fundingRateHistory: async (sym: string) => {
        const idx = syms.indexOf(sym);
        return [{ fundingTime: nowMs - 8 * 3_600_000, fundingRate: (idx - 6) * 0.0004 }];
      },
    } as unknown as MarketPort;

    const symSet = new Set(syms);
    const registry = {
      get: (sym: string) =>
        symSet.has(sym)
          ? { symbol: sym, status: 'TRADING', tickSize: 0.0001, onboardDate: nowMs - 180 * 86_400_000 }
          : undefined,
      minNotional: (sym: string) => (sym === 'BTCUSDT' ? 100 : 6),
      notionalToQuantity: (_sym: string, notional: number, price: number) =>
        Math.floor((notional / price) * 1000) / 1000,
      roundQuantityUp: (_sym: string, qty: number) => Math.ceil(qty * 1000) / 1000,
    } as unknown as SymbolRegistry;

    const account = {
      equity: 1000,
      walletBalance: 1000,
      availableBalance: 1000,
      unrealizedPnl: 0,
      marginUsed: 0,
      openOrderMargin: 0,
    };
    const config = buildPortfolioQuantDefaultConfig('balanced');

    // Case A: 第 2 腿完成后触发 isStopping() -> 立即跳过剩余调仓腿，且写锁按腿逐笔获取而非整轮霸占
    let stopFlag = false;
    let lockAcquires = 0;
    const openedA: Decision[] = [];
    const progressA = {
      systemPrompt: '',
      userPrompt: '',
      cotTrace: '',
      rawResponse: '',
      decisions: [] as Decision[],
      candidateSymbols: [] as string[],
      executionLog: [] as ExecutionLogEntry[],
      aiLatencyMs: 0,
      error: null as string | null,
    };
    await runPortfolioQuantCycleForTrader(
      {
        trader: {
          id: traderId,
          name: 'V4.5 Stop 响应回归',
          exchangeAccountId: null,
          aiModelId: 1,
          strategyId: null,
          cycleIntervalMinutes: 240,
          initialEquity: 1000,
          paperStartingBalance: 1000,
          status: 'running',
          lastCycleAt: null,
          lastCycleNumber: 0,
          lastError: null,
          consecutiveFailures: 0,
          agentConfigJson: JSON.stringify(config),
          mode: 'portfolio_quant',
          dryRun: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        isDryRun: true,
        status: 'running',
        market,
        broker: { getAccountState: async () => account } as unknown as BrokerPort,
        registry,
        risk: new RiskEngine(),
        positionModeBlocked: null,
        setPositionModeBlocked: () => {},
        emit: () => {},
        withExchangeWriteLock: async (work) => {
          lockAcquires += 1;
          return work();
        },
        effectivePositions: async (): Promise<ExchangePosition[]> => [],
        toPositionView: (): PositionView => {
          throw new Error('no positions');
        },
        resolveCircuitBreakerHighWater: async () => 1000,
        exchangeMaxLeverageOf: () => 20,
        reconcilePositions: async () => {},
        recordEquity: async () => {},
        executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeAdd: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeOpen: async (d) => {
          openedA.push(d);
          if (openedA.length >= 2) stopFlag = true;
          return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' };
        },
        isStopping: () => stopFlag,
      },
      {
        cycleNumber: 1,
        config,
        account,
        highWater: 1000,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress: progressA,
        state: { phase: 'market' },
      },
    );

    assert.equal(openedA.length, 2, '收到 isStopping 后不得继续执行第 3 腿及之后调仓');
    assert.ok(
      progressA.executionLog.some((e) => e.status === 'skipped' && e.detail.includes('停机')),
      '被中止的剩余腿应记为 skipped',
    );
    assert.ok(
      lockAcquires >= 4,
      `写锁必须按腿分段释放（审单 + 2 腿 + 结账 ≥ 4 次），实得 ${lockAcquires}`,
    );

    // Case B: makerPatienceBudgetMs = 0 -> 所有非紧急腿立即降级为 market 执行
    clearV4PortfolioState(traderId);
    const openedB: Decision[] = [];
    await runPortfolioQuantCycleForTrader(
      {
        trader: {
          id: traderId,
          name: 'V4.5 Maker Budget 回归',
          exchangeAccountId: null,
          aiModelId: 1,
          strategyId: null,
          cycleIntervalMinutes: 240,
          initialEquity: 1000,
          paperStartingBalance: 1000,
          status: 'running',
          lastCycleAt: null,
          lastCycleNumber: 0,
          lastError: null,
          consecutiveFailures: 0,
          agentConfigJson: JSON.stringify(config),
          mode: 'portfolio_quant',
          dryRun: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        isDryRun: true,
        status: 'running',
        market,
        broker: { getAccountState: async () => account } as unknown as BrokerPort,
        registry,
        risk: new RiskEngine(),
        positionModeBlocked: null,
        setPositionModeBlocked: () => {},
        emit: () => {},
        withExchangeWriteLock: async (work) => work(),
        effectivePositions: async (): Promise<ExchangePosition[]> => [],
        toPositionView: (): PositionView => {
          throw new Error('no positions');
        },
        resolveCircuitBreakerHighWater: async () => 1000,
        exchangeMaxLeverageOf: () => 20,
        reconcilePositions: async () => {},
        recordEquity: async () => {},
        executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeAdd: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeOpen: async (d) => {
          openedB.push(d);
          return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' };
        },
        makerPatienceBudgetMs: 0,
      },
      {
        cycleNumber: 2,
        config,
        account,
        highWater: 1000,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress: {
          systemPrompt: '',
          userPrompt: '',
          cotTrace: '',
          rawResponse: '',
          decisions: [],
          candidateSymbols: [],
          executionLog: [],
          aiLatencyMs: 0,
          error: null,
        },
        state: { phase: 'market' },
      },
    );
    assert.ok(openedB.length >= 4);
    assert.equal(
      openedB.every((d) => d.executionPolicy === 'market'),
      true,
      'Maker 耐心预算耗尽后剩余调仓腿应切换为 market',
    );
  } finally {
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V4.5 P2 #8b fundingAccrual：60s 失败冷却防轮询轰炸 + 40d 回看封顶防 1h 资金费静默截断', async () => {
  clearV4OpenFundingCacheForTest();
  try {
    let calls = 0;
    let shouldFail = true;
    let lastStartTime = 0;
    const market = {
      fundingRateHistory: async (_sym: string, startTime: number) => {
        calls += 1;
        lastStartTime = startTime;
        if (shouldFail) throw new Error('502 bad gateway');
        return [{ fundingTime: startTime + 3_600_000, fundingRate: 0.0001 }];
      },
    } as unknown as MarketPort;

    const t0 = Date.UTC(2026, 6, 1, 12, 0, 0);
    const opened55dAgo = t0 - 55 * 24 * 3_600_000;

    // 第 1 次预热失败 -> 进入 60s 退避
    const fail1 = await warmOpenFundingHistory({
      exchangeKey: 'binance',
      market,
      symbols: ['SOLUSDT'],
      oldestOpenedAtMs: opened55dAgo,
      nowMs: t0,
    });
    assert.equal(fail1.failed, 1);
    assert.equal(calls, 1);

    // 40 天封顶验证（1h 资金费 × 40d = 960 < limit=1000，不截断）
    assert.equal(lastStartTime, t0 - 40 * 24 * 3_600_000);

    // 10s 后仍在冷却窗：computeOpenAccruedFundingSync 不应触发 missingSymbols 重试，且 warm 不打 REST
    const duringBackoff = computeOpenAccruedFundingSync({
      exchangeKey: 'binance',
      positions: [
        {
          symbol: 'SOLUSDT',
          side: 'short',
          quantity: 10,
          entryPrice: 100,
          openedAt: new Date(opened55dAgo).toISOString(),
        },
      ],
      nowMs: t0 + 10_000,
    });
    assert.equal(duringBackoff.source, 'estimated');
    assert.deepEqual(duringBackoff.missingSymbols, [], '60s 冷却期内不得通过 missingSymbols 反复轰炸');

    const skippedWarm = await warmOpenFundingHistory({
      exchangeKey: 'binance',
      market,
      symbols: ['SOLUSDT'],
      oldestOpenedAtMs: opened55dAgo,
      nowMs: t0 + 10_000,
    });
    assert.equal(skippedWarm.failed, 1);
    assert.equal(calls, 1, '60s 冷却期内直接跳过网络请求');

    // 超过 60s 冷却恢复后成功拉取，且 55 天老仓达到 40d 覆盖封顶后不再无限触发 missingSymbols
    shouldFail = false;
    const tAfter = t0 + V4_OPEN_FUNDING_FAILURE_BACKOFF_MS + 1_000;
    const recovered = await warmOpenFundingHistory({
      exchangeKey: 'binance',
      market,
      symbols: ['SOLUSDT'],
      oldestOpenedAtMs: opened55dAgo,
      nowMs: tAfter,
    });
    assert.equal(recovered.warmed, 1);
    assert.equal(calls, 2);

    const settled = computeOpenAccruedFundingSync({
      exchangeKey: 'binance',
      positions: [
        {
          symbol: 'SOLUSDT',
          side: 'short',
          quantity: 10,
          entryPrice: 100,
          openedAt: new Date(opened55dAgo).toISOString(),
        },
      ],
      nowMs: tAfter,
    });
    assert.equal(settled.source, 'exact_history');
    assert.deepEqual(settled.missingSymbols, [], '已覆盖至 40d 封顶的老仓不得陷入无限补拉循环');
  } finally {
    clearV4OpenFundingCacheForTest();
  }
});

test('V4.5 可选 AI 投委协同端到端集成：关闭时零 LLM 调用，开启时精准否决单币且不污染纯数学缓存权重', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v45-ai-overlay-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  clearV4MarketCacheForTest();
  clearV4OpenFundingCacheForTest();
  try {
    const syms = [
      'BTCUSDT',
      'ETHUSDT',
      'SOLUSDT',
      'BNBUSDT',
      'XRPUSDT',
      'DOGEUSDT',
      'ADAUSDT',
      'AVAXUSDT',
      'LINKUSDT',
      'LTCUSDT',
      'BCHUSDT',
      'SUIUSDT',
    ];
    const nowMs = Date.now();
    const klineMap = new Map<string, Kline[]>();
    const prices: Record<string, number> = {};
    syms.forEach((sym, i) => {
      const px = 10 + i * 5;
      prices[sym] = px;
      klineMap.set(sym, synthKlines(390, px, i < 6 ? +0.0025 : -0.0022));
    });

    const market = {
      ticker24h: async () =>
        syms.map((sym, i) => ({
          symbol: sym,
          lastPrice: String(prices[sym]!),
          quoteVolume: String(500_000_000 - i * 10_000_000),
          priceChangePercent: '1.0',
          highPrice: String(prices[sym]! * 1.02),
          lowPrice: String(prices[sym]! * 0.98),
        })),
      premiumIndex: async () =>
        syms.map((sym, i) => ({
          symbol: sym,
          markPrice: String(prices[sym]!),
          lastFundingRate: i < 6 ? '-0.0004' : '0.0005',
        })),
      fetchClosedKlines: async (sym: string) => klineMap.get(sym) ?? [],
      fundingRateHistory: async (sym: string) => {
        const idx = syms.indexOf(sym);
        const rate = idx < 6 ? -0.0004 : 0.0005;
        return Array.from({ length: 21 }, (_, k) => ({
          fundingTime: nowMs - (21 - k) * 8 * 3_600_000,
          fundingRate: rate,
        }));
      },
    } as unknown as MarketPort;

    const registry = {
      get: (sym: string) => ({
        symbol: sym,
        status: 'TRADING',
        tickSize: 0.01,
        stepSize: 0.01,
        minQty: 0.01,
        minNotional: 10,
        onboardDate: nowMs - 120 * 24 * 3_600_000,
      }),
      minNotional: () => 10,
      notionalToQuantity: (_s: string, notional: number, price: number) =>
        Math.round((notional / price) * 100) / 100,
      roundQuantityUp: (_s: string, qty: number) => Math.ceil(qty * 100) / 100,
    } as unknown as SymbolRegistry;

    const broker = {
      getAccountState: async () => ({
        equity: 1000,
        walletBalance: 1000,
        availableBalance: 900,
        marginUsed: 100,
        unrealizedPnl: 0,
      }),
    } as unknown as BrokerPort;

    const mRow = aiModels.create({
      provider: 'custom',
      label: 'ds4.1f',
      model: 'workbuddy/deepseek-v4.1-flash',
      baseUrl: 'https://example.invalid/v1',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 16384,
      timeoutSeconds: 60,
      maxRetries: 1,
    });

    // 1. 纯数学 V4.5（默认 portfolioAiAssist 关闭）-> 0 LLM 调用
    const pureTrader = traders.create({
      name: 'V4 纯数学对照',
      exchangeAccountId: null,
      aiModelId: mRow.id,
      strategyId: null,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      paperStartingBalance: 1000,
      mode: 'portfolio_quant',
      dryRun: true,
    });
    let llmCallsPure = 0;
    const pureOpened: Decision[] = [];
    await runPortfolioQuantCycleForTrader(
      {
        trader: pureTrader,
        isDryRun: true,
        status: 'running',
        model: {
          complete: async () => {
            llmCallsPure += 1;
            throw new Error('纯数学模式绝不应调用 LLM');
          },
        },
        modelLabel: mRow.model,
        market,
        broker,
        registry,
        risk: new RiskEngine(),
        positionModeBlocked: null,
        setPositionModeBlocked: () => {},
        emit: () => {},
        withExchangeWriteLock: async (w) => w(),
        effectivePositions: async (): Promise<ExchangePosition[]> => [],
        toPositionView: (): PositionView => {
          throw new Error('no open');
        },
        resolveCircuitBreakerHighWater: async () => 1000,
        exchangeMaxLeverageOf: () => 20,
        reconcilePositions: async () => {},
        recordEquity: async () => {},
        executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeAdd: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeOpen: async (d) => {
          pureOpened.push(d);
          return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' };
        },
      },
      {
        cycleNumber: 1,
        config: buildPortfolioQuantDefaultConfig('adaptive'),
        account: {
          equity: 1000,
          walletBalance: 1000,
          availableBalance: 1000,
          marginUsed: 0,
          openOrderMargin: 0,
          unrealizedPnl: 0,
        },
        highWater: 1000,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress: {
          systemPrompt: '',
          userPrompt: '',
          cotTrace: '',
          rawResponse: '',
          decisions: [],
          candidateSymbols: [],
          executionLog: [],
          aiLatencyMs: 0,
          error: null,
        },
        state: { phase: 'market' },
      },
    );
    assert.equal(llmCallsPure, 0, '未开启 AI 协同时严禁调用任何 LLM');
    assert.ok(pureOpened.some((d) => d.symbol === 'BTCUSDT'), '纯数学基线应开出 BTCUSDT');

    // 2. 开启可选 AI 投委协同 -> 调用 1 次模型，否决 BTCUSDT，同时不破坏持久化纯数学缓存权重
    const aiTrader = traders.create({
      name: 'V4 AI 协同测试',
      exchangeAccountId: null,
      aiModelId: mRow.id,
      strategyId: null,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      paperStartingBalance: 1000,
      mode: 'portfolio_quant',
      dryRun: true,
    });
    const aiCfg = applyPortfolioAiAssistConfig(buildPortfolioQuantDefaultConfig('adaptive'), {
      enabled: true,
      eventDefenseEnabled: true,
    });
    let llmCallsAi = 0;
    const aiOpened: Decision[] = [];
    const aiProgress = {
      systemPrompt: '',
      userPrompt: '',
      cotTrace: '',
      rawResponse: '',
      decisions: [] as Decision[],
      candidateSymbols: [] as string[],
      executionLog: [] as ExecutionLogEntry[],
      aiLatencyMs: 0,
      promptTokens: null as number | null,
      completionTokens: null as number | null,
      error: null as string | null,
    };
    await runPortfolioQuantCycleForTrader(
      {
        trader: aiTrader,
        isDryRun: true,
        status: 'running',
        model: {
          outputBudgetTokens: 131_072,
          complete: async () => {
            llmCallsAi += 1;
            return {
              text: JSON.stringify({
                portfolioRiskMultiplier: 0.85,
                marketRegimeVerdict: '宏观前适度降险',
                summary: '否决 BTCUSDT 并压降总风险至 0.85x。',
                adjustments: [
                  {
                    symbol: 'BTCUSDT',
                    action: 'veto',
                    evidenceTag: 'macro_event',
                    reason: '测试精准否决',
                  },
                ],
              }),
              latencyMs: 320,
              usage: { promptTokens: 1100, completionTokens: 210 },
            };
          },
        },
        modelLabel: mRow.model,
        market,
        broker,
        registry,
        risk: new RiskEngine(),
        positionModeBlocked: null,
        setPositionModeBlocked: () => {},
        emit: () => {},
        withExchangeWriteLock: async (w) => w(),
        effectivePositions: async (): Promise<ExchangePosition[]> => [],
        toPositionView: (): PositionView => {
          throw new Error('no open');
        },
        resolveCircuitBreakerHighWater: async () => 1000,
        exchangeMaxLeverageOf: () => 20,
        reconcilePositions: async () => {},
        recordEquity: async () => {},
        executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeAdd: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeOpen: async (d) => {
          aiOpened.push(d);
          return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' };
        },
      },
      {
        cycleNumber: 1,
        config: aiCfg,
        account: {
          equity: 1000,
          walletBalance: 1000,
          availableBalance: 1000,
          marginUsed: 0,
          openOrderMargin: 0,
          unrealizedPnl: 0,
        },
        highWater: 1000,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress: aiProgress,
        state: { phase: 'market' },
      },
    );

    assert.equal(llmCallsAi, 1);
    assert.equal(
      aiOpened.some((d) => d.symbol === 'BTCUSDT'),
      false,
      '被 AI 投委 veto 的 BTCUSDT 不得被开仓',
    );
    assert.ok(aiOpened.length >= 2, '其余正常标的仍按 V4.5 三引擎建仓');
    assert.equal(aiProgress.promptTokens, 1100);
    assert.equal(aiProgress.completionTokens, 210);
    const saved = readV4PortfolioState(aiTrader.id);
    assert.equal(saved.aiOverlaySnapshot?.status, 'applied');
    assert.equal(saved.aiOverlaySnapshot?.portfolioRiskMultiplier, 0.85);
    assert.equal(saved.aiOverlaySnapshot?.vetoCount, 1);
    assert.ok(
      typeof saved.cachedTrendWeights['BTCUSDT'] === 'number',
      '纯数学缓存权重必须保留原值，防跨周期叠加衰变且关闭 AI 可立即无损回退',
    );
  } finally {
    clearV4MarketCacheForTest();
    clearV4OpenFundingCacheForTest();
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
