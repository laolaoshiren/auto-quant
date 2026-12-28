import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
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
  readV4PortfolioState,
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
