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
import { clearV4PortfolioState, readV4PortfolioState } from './index.js';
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
