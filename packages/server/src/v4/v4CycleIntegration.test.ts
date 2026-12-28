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
import { aiModels, traders, trades as tradeStore } from '../store/repositories.js';
import {
  clearV4PortfolioState,
  readV4PortfolioState,
  writeV4PortfolioState,
} from './index.js';
import { runPortfolioQuantCycleForTrader } from '../trader/portfolioQuantCycle.js';
import type { MarketPort } from '../market/port.js';
import type { BrokerPort } from '../trader/brokerPort.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import type { ExchangePosition } from '../binance/broker.js';

function synthKlines(count: number, basePrice: number, drift: number): Kline[] {
  const out: Kline[] = [];
  let px = basePrice;
  const start = Date.UTC(2026, 0, 1);
  for (let i = 0; i < count; i += 1) {
    const open = px;
    const close = Math.max(0.01, open * (1 + drift + Math.sin(i * 0.5) * 0.008));
    out.push({
      openTime: start + i * 4 * 3_600_000,
      closeTime: start + (i + 1) * 4 * 3_600_000 - 1,
      open,
      high: Math.max(open, close) * 1.005,
      low: Math.min(open, close) * 0.995,
      close,
      volume: 1000,
      quoteVolume: 2_000_000,
      trades: 100,
      takerBuyBase: 500,
      takerBuyQuote: 1_000_000,
    });
    px = close;
  }
  return out;
}

test('V4 end-to-end cycle: 100 U 小资金自动跳过 BTC，全链路过 RiskEngine 完成开仓与持久化状态', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v4-int-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  try {
    const traderId = 9991;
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

    const nowMs = Date.now();
    const klineMap = new Map<string, Kline[]>();
    const fundingMap = new Map<string, Array<{ fundingTime: number; fundingRate: number }>>();
    syms.forEach((sym, i) => {
      // 前半上涨，后半下跌；资金费从极负到极正线性分布
      klineMap.set(sym, synthKlines(390, prices[sym]!, i < 6 ? +0.0025 : -0.0025));
      fundingMap.set(sym, [
        { fundingTime: nowMs - 8 * 3_600_000, fundingRate: (i - 5.5) * 0.0004 },
        { fundingTime: nowMs - 16 * 3_600_000, fundingRate: (i - 5.5) * 0.0004 },
        { fundingTime: nowMs - 24 * 3_600_000, fundingRate: (i - 5.5) * 0.0004 },
      ]);
    });

    let tickerCalls = 0;
    let premiumCalls = 0;
    const market = {
      ticker24h: async () => {
        tickerCalls += 1;
        return [
          // 混入币安 24h 行情里真实存在的非永续/未登记标的（如股票代币、交割合约），不得抛错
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
          ...syms.map((sym, i) => ({
            symbol: sym,
            lastPrice: String(prices[sym]!),
            quoteVolume: String(500_000_000 - i * 20_000_000),
            priceChangePercent: '1.0',
            highPrice: String(prices[sym]! * 1.02),
            lowPrice: String(prices[sym]! * 0.98),
          })),
        ];
      },
      premiumIndex: async () => {
        premiumCalls += 1;
        return syms.map((sym, i) => ({
          symbol: sym,
          markPrice: String(prices[sym]!),
          lastFundingRate: String((i - 5.5) * 0.0004),
        }));
      },
      fetchClosedKlines: async (sym: string) => klineMap.get(sym) ?? [],
      fundingRateHistory: async (sym: string) => fundingMap.get(sym) ?? [],
    } as unknown as MarketPort;

    const symSet = new Set(syms);
    const registry = {
      get: (sym: string) => (symSet.has(sym) ? { symbol: sym, status: 'TRADING', tickSize: 0.0001 } : undefined),
      minNotional: (sym: string) => {
        if (!symSet.has(sym)) throw new Error(`Unknown or non-tradable futures symbol: ${sym}`);
        return sym === 'BTCUSDT' ? 100 : sym === 'ETHUSDT' ? 20 : 6;
      },
      notionalToQuantity: (_sym: string, notional: number, price: number) =>
        Math.floor((notional / price) * 1000) / 1000,
      roundQuantityUp: (_sym: string, qty: number) => Math.ceil(qty * 1000) / 1000,
    } as unknown as SymbolRegistry;

    const opened: Decision[] = [];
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

    const config = buildPortfolioQuantDefaultConfig('balanced');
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
          name: 'V4 集成测试',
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
          return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'opened' };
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
    // 100 U 账户自动跳过 BTCUSDT（minNotional=100 > 45U），其余多空组合正常通过风控开仓
    assert.equal(opened.some((d) => d.symbol === 'BTCUSDT'), false);
    assert.ok(opened.length >= 4 && opened.length <= 8, `expected 4..8 opens, got ${opened.length}`);
    for (const d of opened) {
      assert.equal(d.takeProfit, null, `${d.symbol} V4 不设窄止盈`);
      assert.ok(d.stopLoss !== null && d.stopLoss > 0, `${d.symbol} 必须带灾难硬止损`);
      assert.ok(d.leverage <= 3, `${d.symbol} 杠杆应 ≤ 3x`);
    }
    const rejected = progress.executionLog.filter((v) => v.status === 'rejected');
    assert.equal(rejected.length, 0, `不应存在风控拒单：${JSON.stringify(rejected)}`);

    const saved = readV4PortfolioState(traderId);
    assert.ok(saved.lastTrendRebalanceMs > 0);
    assert.ok(saved.lastCarryRebalanceMs > 0);
    assert.equal(saved.lastAppliedProfile, 'balanced');
    assert.equal(saved.heldCarryLongs.length, 3);
    assert.equal(saved.heldCarryShorts.length, 3);

    // 紧接着跑第 2 轮（4h 中间周期，未到 24h 趋势/72h 资金费换仓点）：
    // 即使某持仓中途被灾难止损踢出导致空仓，也不得立即接飞刀重新开仓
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
    const tickerBeforePatrol = tickerCalls;
    const premiumBeforePatrol = premiumCalls;
    const patrolMsg = await runPortfolioQuantCycleForTrader(
      {
        trader: {
          id: traderId,
          name: 'V4 集成测试',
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
    assert.equal(patrolProgress.executionLog.length, 0);
    assert.equal(tickerCalls, tickerBeforePatrol, '静默巡检周期不得发 ticker24h 请求（0 权重）');
    assert.equal(premiumCalls, premiumBeforePatrol, '静默巡检周期不得发 premiumIndex 请求（0 权重）');

    // 若操作员热切风险档位（balanced -> conservative），应立即生效调仓
    const switchedCfg = buildPortfolioQuantDefaultConfig('conservative');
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
          name: 'V4 集成测试',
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
          openedOnSwitch.push(d);
          return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'opened' };
        },
      },
      {
        cycleNumber: 3,
        config: switchedCfg,
        account,
        highWater: 100,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress: switchProgress,
        state: { phase: 'market' },
      },
    );
    assert.ok(openedOnSwitch.length >= 4, '热切档位后应立即执行新档位调仓');
    assert.equal(readV4PortfolioState(traderId).lastAppliedProfile, 'conservative');
  } finally {
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V4 止损防接飞刀：资金费缓存标的触发 stop_loss 后，24h 趋势刷新与静默巡检均不得重开且不提前刷新 72h', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v4-sl-guard-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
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
      name: 'V4 止损防接飞刀回归',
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
    // 额外 4 个纯资金费小币（不在 Top12 趋势池内），其中 ALT1/ALT2 极负资金费被 Carry 选为多头
    const carryAlts = ['ALT1USDT', 'ALT2USDT', 'ALT3USDT', 'ALT4USDT'];
    const allSyms = [...majors, ...carryAlts];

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
    };

    const nowMs = Date.now();
    const klineMap = new Map<string, Kline[]>();
    const fundingMap = new Map<string, Array<{ fundingTime: number; fundingRate: number }>>();
    for (const sym of majors) {
      klineMap.set(sym, synthKlines(390, prices[sym]!, +0.0015));
      fundingMap.set(sym, [
        { fundingTime: nowMs - 8 * 3_600_000, fundingRate: 0.0001 },
        { fundingTime: nowMs - 16 * 3_600_000, fundingRate: 0.0001 },
      ]);
    }
    // ALT1/ALT2 极负费率（Carry 多头），ALT3/ALT4 极正费率（Carry 空头）
    const altRates: Record<string, number> = {
      ALT1USDT: -0.004,
      ALT2USDT: -0.0035,
      ALT3USDT: 0.004,
      ALT4USDT: 0.0035,
    };
    for (const sym of carryAlts) {
      klineMap.set(sym, synthKlines(390, prices[sym]!, -0.0005));
      fundingMap.set(sym, [
        { fundingTime: nowMs - 4 * 3_600_000, fundingRate: altRates[sym]! },
        { fundingTime: nowMs - 8 * 3_600_000, fundingRate: altRates[sym]! },
        { fundingTime: nowMs - 12 * 3_600_000, fundingRate: altRates[sym]! },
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
      get: (sym: string) => (symSet.has(sym) ? { symbol: sym, status: 'TRADING', tickSize: 0.0001 } : undefined),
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

    // 第 1 轮：Carry + Trend 双引擎建仓，确认 ALT1USDT 处于 Carry 缓存权重与迟滞名单中
    await runCycle(1);
    const state1 = readV4PortfolioState(traderId);
    assert.ok(
      typeof state1.cachedCarryWeights['ALT1USDT'] === 'number' &&
        state1.cachedCarryWeights['ALT1USDT'] > 0,
      '首轮 ALT1USDT 应进入资金费多头缓存',
    );
    assert.ok(state1.heldCarryLongs.includes('ALT1USDT'));

    // 模拟 25 小时前建仓（24h 趋势已到期需要刷新，72h 资金费未到期沿用缓存），
    // 且 ALT1USDT 在 10 小时前已经触发 -15% 灾难硬止损
    const simulatedCarryMs = nowMs - 25 * 3_600_000;
    writeV4PortfolioState(traderId, {
      ...state1,
      lastTrendRebalanceMs: simulatedCarryMs,
      lastCarryRebalanceMs: simulatedCarryMs,
    });
    tradeStore.insert({
      traderId,
      symbol: 'ALT1USDT',
      side: 'long',
      quantity: 200,
      entryPrice: 0.5,
      exitPrice: 0.425,
      leverage: 2,
      grossPnl: -15,
      entryFee: 0.05,
      exitFee: 0.04,
      fundingFee: 0.5,
      closeReason: 'stop_loss',
      openedAt: new Date(simulatedCarryMs + 1000).toISOString(),
      closedAt: new Date(nowMs - 10 * 3_600_000).toISOString(),
    });

    // 第 2 轮：触发 24h 趋势刷新（needTrendRefresh=true, needCarryRefresh=false）
    // ALT1USDT 必须被剔除缓存、不得被重新开多，且 ALT2USDT（未止损）仍正常保留
    const carryCallsBeforeCycle2 = carryHistoryCalls;
    const cycle2 = await runCycle(2);
    assert.equal(carryHistoryCalls, carryCallsBeforeCycle2, '72h 资金费未到期不应重拉资金费历史');
    assert.equal(
      cycle2.openedList.some((d) => d.symbol === 'ALT1USDT'),
      false,
      '本周期已触发 stop_loss 的 ALT1USDT 严禁在 24h 趋势换仓时接飞刀重开',
    );
    const state2 = readV4PortfolioState(traderId);
    assert.equal(state2.cachedCarryWeights['ALT1USDT'], undefined, 'ALT1USDT 应已从缓存权重剔除');
    assert.equal(state2.heldCarryLongs.includes('ALT1USDT'), false, 'ALT1USDT 应已移出迟滞多头名单');
    assert.ok(
      typeof state2.cachedCarryWeights['ALT2USDT'] === 'number' &&
        state2.cachedCarryWeights['ALT2USDT'] > 0,
      '未止损的 ALT2USDT 权重应保持不变',
    );

    // 第 3 轮：把剩余所有 Carry 缓存标的都模拟为 stop_loss，确认静默巡检全部剔除后仍保持静默，
    // 不会因为 cachedCarryWeights 变空而在 72h 到期前误触发提前换仓
    const remainingCarrySyms = Object.keys(state2.cachedCarryWeights);
    for (const sym of remainingCarrySyms) {
      tradeStore.insert({
        traderId,
        symbol: sym,
        side: state2.cachedCarryWeights[sym]! > 0 ? 'long' : 'short',
        quantity: 10,
        entryPrice: prices[sym]!,
        exitPrice: prices[sym]! * 0.85,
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
    assert.equal(Object.keys(state3.cachedCarryWeights).length, 0, '静默巡检应同步清零已全部止损的缓存');

    // 第 4 轮：即使 cachedCarryWeights 为空，因 72h 未到期仍应继续静默巡检（不重拉 Carry）
    const cycle4 = await runCycle(4);
    assert.ok(cycle4.msg.includes('静默巡检'), `缓存清空但 72h 未到期仍应静默巡检，实际：${cycle4.msg}`);
    assert.equal(carryHistoryCalls, carryCallsBeforeCycle2, '不得因全止损清零缓存而提前触发 72h 换仓');
  } finally {
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
