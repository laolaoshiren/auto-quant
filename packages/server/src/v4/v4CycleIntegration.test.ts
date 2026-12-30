import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  applyPortfolioAiAssistConfig,
  buildPortfolioQuantDefaultConfig,
  PORTFOLIO_QUANT_PROFILES,
  type Decision,
  type ExecutionLogEntry,
  type Kline,
  type PositionView,
  type SymbolInfo,
  type V4PortfolioOverview,
} from '@aq/shared';
import { Vault, hashPassword } from '../crypto/vault.js';
import { closeDb, initDb } from '../db/index.js';
import { buildServer, type ApiDependencies } from '../api/server.js';
import type { ExchangeConnection } from '../binance/bootstrap.js';
import type { BalanceService } from '../services/balance.js';
import type { TraderManager } from '../trader/manager.js';
import { RiskEngine } from '../risk/engine.js';
import {
  aiModels,
  orders as orderStore,
  positions as positionStore,
  settings,
  traders,
  trades as tradeStore,
  users,
} from '../store/repositories.js';
import { AutoTrader } from '../trader/autoTrader.js';
import type { MarketDataService } from '../market/service.js';
import type { PlacedOrder } from '../binance/broker.js';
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
import {
  computeFundingShockBlackoutDelayMs,
  runPortfolioQuantCycleForTrader,
} from '../trader/portfolioQuantCycle.js';
import {
  V5_ENTRY_PATIENCE_MS,
  V5_EXIT_PATIENCE_MS,
  type SmartExecutionTelemetryEvent,
} from '../trader/smartExecution.js';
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

    assert.ok(msg.includes('量化组合 #1'));
    // 100 U 小资金平权：自动跳过 BTCUSDT（minNotional=100 > 25U），反样本一律拦截，且分散开仓 ≥ 8 腿
    for (const forbidden of ['BTCUSDT', immatureOnboardSym, shortHistorySym, spikeOnlySym]) {
      assert.equal(
        opened.some((d) => d.symbol === forbidden),
        false,
        `${forbidden} 不得被新开仓`,
      );
    }
    assert.ok(opened.length >= 8 && opened.length <= 14, `expected 8..14 V5 small-cap parity opens, got ${opened.length}`);
    for (const d of opened) {
      assert.equal(d.takeProfit, null, `${d.symbol} V5 不设窄止盈`);
      assert.ok(d.stopLoss !== null && d.stopLoss > 0, `${d.symbol} 必须带波动自适应硬止损`);
      assert.ok(
        d.leverage <= PORTFOLIO_QUANT_PROFILES.adaptive.maxLeverage,
        `${d.symbol} 安全逐仓杠杆应 ≤ ${PORTFOLIO_QUANT_PROFILES.adaptive.maxLeverage}x`,
      );
      assert.equal(d.executionPolicy, 'maker_first', `${d.symbol} 新开应标注 maker_first`);
    }
    const rejected = progress.executionLog.filter((v) => v.status === 'rejected');
    assert.equal(rejected.length, 0, `不应存在风控拒单：${JSON.stringify(rejected)}`);

    const saved = readV4PortfolioState(traderId);
    assert.equal(saved.version, 3);
    assert.ok(saved.lastTrendRebalanceMs > 0);
    assert.ok(saved.lastCarryRebalanceMs > 0);
    assert.ok(saved.lastCsmomRebalanceMs > 0, 'CSMOM 5d 引擎应完成首次刷新');
    assert.ok(saved.lastFlowAttnRebalanceMs > 0, 'FlowAttn 引擎 D 应完成首次刷新');
    assert.equal(saved.lastAppliedProfile, 'adaptive');
    assert.ok(saved.heldCarryLongs.length >= 2, 'Carry 3.0 连续分批应选出多头');
    assert.ok(saved.heldCarryShorts.length >= 2, 'Carry 3.0 连续分批应选出空头');
    assert.ok(Object.keys(saved.prevCarryTrancheWeights).length >= 4, '应持久化 Carry 3.0 重叠分批权重');
    assert.ok(saved.heldCsmomLongs.length >= 2);
    assert.ok(saved.heldCsmomShorts.length >= 2);
    assert.ok(Object.keys(saved.cachedCsmomWeights).length >= 4);
    assert.ok(Object.keys(saved.cachedFlowAttnWeights).length >= 4, '应持久化引擎 D FlowAttn 缓存权重');
    assert.deepEqual(saved.skippedByMinNotional, ['BTCUSDT']);
    assert.ok(saved.regimeSnapshot !== null, '必须持久化观察态市场姿态与 Dual-Pod 控波快照');
    assert.equal(
      saved.regimeSnapshot!.targetVolPct,
      Math.round(PORTFOLIO_QUANT_PROFILES.adaptive.targetPortAnnVol * 100),
    );
    assert.equal(typeof saved.regimeSnapshot!.dirVolScale, 'number');
    assert.equal(typeof saved.regimeSnapshot!.neutVolScale, 'number');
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

    // 第 4 轮：模拟同档位控波参数版本升级（lastAppliedProfile 未变，但 regimeSnapshot.targetVolPct 为旧版值），
    // 验证下个周期自动退出静默巡检并按新目标波动重算调仓，随后下一轮恢复零 REST 静默巡检
    writeV4PortfolioState(traderId, {
      ...switchedSaved,
      regimeSnapshot: {
        ...switchedSaved.regimeSnapshot!,
        targetVolPct: 18, // 模拟旧版本控波值（当前 conservative 为 24%）
      },
    });
    const openedOnSpecUpgrade: Decision[] = [];
    const upgradeProgress = {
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
    const upgradeMsg = await runPortfolioQuantCycleForTrader(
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
          lastCycleNumber: 3,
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
          openedOnSpecUpgrade.push(d);
          return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'opened' };
        },
      },
      {
        cycleNumber: 4,
        config: switchedCfg,
        account: ddAccount,
        highWater: 100,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress: upgradeProgress,
        state: { phase: 'market' },
      },
    );
    assert.equal(upgradeMsg.includes('静默巡检'), false, `同档位控波参数升级后不得继续静默巡检，实际：${upgradeMsg}`);
    assert.ok(openedOnSpecUpgrade.length >= 2, '同档位控波参数升级后应立即按新参数执行调仓');
    assert.equal(
      readV4PortfolioState(traderId).regimeSnapshot!.targetVolPct,
      Math.round(PORTFOLIO_QUANT_PROFILES.conservative.targetPortAnnVol * 100),
    );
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

    // 模拟 25 小时前刷新 Trend+CSMOM（到期刷新），而 Carry 3.0 与 FlowAttn 仅 4 小时前刷新（24h 窗口未到期沿用缓存），
    // 且 ALT1USDT 在 2 小时前已经触发灾难硬止损
    const simulatedTrendMs = nowMs - 25 * 3_600_000;
    const simulatedCarryMs = nowMs - 4 * 3_600_000;
    writeV4PortfolioState(traderId, {
      ...state1,
      lastTrendRebalanceMs: simulatedTrendMs,
      lastCsmomRebalanceMs: simulatedTrendMs,
      lastCarryRebalanceMs: simulatedCarryMs,
      lastFlowAttnRebalanceMs: simulatedCarryMs,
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
      closedAt: new Date(nowMs - 2 * 3_600_000).toISOString(),
    });

    // 第 2 轮：触发 24h 趋势+动量刷新（needCarryRefresh=false, needFlowAttnRefresh=false）
    // ALT1USDT 必须被剔除 Carry 缓存（含 prevCarryTrancheWeights）且不得被重新开多，而 ALT2USDT 仍保留
    const carryCallsBeforeCycle2 = carryHistoryCalls;
    const cycle2 = await runCycle(2);
    assert.equal(carryHistoryCalls, carryCallsBeforeCycle2, '24h 资金费未到期不应重拉资金费历史');
    assert.equal(
      cycle2.openedList.some((d) => d.symbol === 'ALT1USDT'),
      false,
      '本周期已触发 stop_loss 的 ALT1USDT 严禁在 24h 换仓时接飞刀重开',
    );
    const state2 = readV4PortfolioState(traderId);
    assert.equal(state2.cachedCarryWeights['ALT1USDT'], undefined, 'ALT1USDT 应已从 Carry 缓存权重剔除');
    assert.equal(state2.prevCarryTrancheWeights['ALT1USDT'], undefined, 'ALT1USDT 应已从 Carry 分批权重剔除');
    assert.equal(state2.heldCarryLongs.includes('ALT1USDT'), false, 'ALT1USDT 应已移出 Carry 迟滞多头名单');
    assert.ok(
      typeof state2.cachedCarryWeights['ALT2USDT'] === 'number' &&
        state2.cachedCarryWeights['ALT2USDT'] > 0,
      '未止损的 ALT2USDT 权重应保持不变',
    );

    // 第 3 轮：模拟 MOM1USDT（CSMOM 缓存标的）与剩余所有 Carry 缓存标的触发 stop_loss，
    // 验证静默巡检一次性同步剔除 Carry + prevCarryTrancheWeights + CSMOM 缓存，且不提前触发 24h 换仓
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
        closedAt: new Date(nowMs - 1 * 3_600_000).toISOString(),
      });
    }
    const cycle3 = await runCycle(3);
    assert.ok(cycle3.msg.includes('静默巡检'), `第 3 轮应为静默巡检，实际：${cycle3.msg}`);
    const state3 = readV4PortfolioState(traderId);
    assert.equal(Object.keys(state3.cachedCarryWeights).length, 0, '静默巡检应清零已全止损的 Carry 缓存');
    assert.equal(Object.keys(state3.prevCarryTrancheWeights).length, 0, '静默巡检应清零已全止损的 Carry 分批缓存');
    assert.equal(
      state3.cachedCsmomWeights['MOM1USDT'],
      undefined,
      '静默巡检应同步剔除已触发止损的 CSMOM 缓存标的 MOM1USDT',
    );
    assert.equal(state3.heldCsmomLongs.includes('MOM1USDT'), false);

    // 第 4 轮：即使 Carry 缓存为空，因 24h 未到期仍应继续静默巡检
    const cycle4 = await runCycle(4);
    assert.ok(cycle4.msg.includes('静默巡检'), `缓存清空但 24h 未到期仍应静默巡检，实际：${cycle4.msg}`);
    assert.equal(carryHistoryCalls, carryCallsBeforeCycle2, '不得因全止损清零缓存而提前触发 24h 换仓');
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
    assert.equal(upgraded.version, 3);
    assert.equal(upgraded.lastAppliedProfile, 'balanced');
    assert.deepEqual(upgraded.heldCarryLongs, ['SOLUSDT', 'DOGEUSDT']);
    assert.deepEqual(upgraded.heldCarryShorts, ['ADAUSDT', 'XRPUSDT']);
    assert.equal(upgraded.cachedTrendWeights['ETHUSDT'], 0.25);
    assert.equal(upgraded.cachedCarryWeights['SOLUSDT'], 0.2);
    assert.equal(upgraded.lastCsmomRebalanceMs, 0);
    assert.equal(upgraded.lastFlowAttnRebalanceMs, 0);
    assert.deepEqual(upgraded.cachedCsmomWeights, {});
    assert.deepEqual(upgraded.cachedFlowAttnWeights, {});
    assert.deepEqual(upgraded.prevCarryTrancheWeights, {});
    assert.deepEqual(upgraded.prevEngineEWeights, {});
    assert.deepEqual(upgraded.heldTbfaLongs, []);
    assert.deepEqual(upgraded.heldTbfaShorts, []);
    assert.equal(upgraded.crisisClampActive, false);
    assert.equal(upgraded.urgentMarketNotionalUsd, 0);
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

test('V5 四引擎全量换仓：Carry 3.0 24h 重叠分批 + Trend 3.0 + CSMOM + 引擎 D FlowAttn + Dual-Pod 分舱 + 危机反向 Beta 钳制 + 黑窗与紧急市价分离统计', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v5-full-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  clearV4MarketCacheForTest();
  clearV4OpenFundingCacheForTest();
  try {
    const traderId = 9996;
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
      'APTUSDT',
      'ARBUSDT',
      'OPUSDT',
      'NEARUSDT',
      'FILUSDT',
      'ATOMUSDT',
      'INJUSDT',
      'TIAUSDT',
    ];
    const nowMs = Date.now();
    const klineMap = new Map<string, Kline[]>();
    const fundingMap = new Map<string, Array<{ fundingTime: number; fundingRate: number }>>();
    const prices: Record<string, number> = {};

    // 构造 390 根 4h K 线：前 372 根单边上升让 Trend 3.0 呈正 BTC Beta，
    // 最后 18 根（72h）全市场高度同向暴跌（corr72h > 0.72 且 btcRet72h < -4%）触发 Post-Merge Crisis Beta Clamp；
    // 同时给前半标的最近 72h 极强 takerBuyQuote + 上涨放量（触发 TBFA + Engine E 引擎 D 信号）
    const start = Date.UTC(2025, 6, 1);
    syms.forEach((sym, idx) => {
      const basePx = idx === 0 ? 80000 : 10 + idx * 4;
      let px = basePx;
      const bars: Kline[] = [];
      for (let i = 0; i < 390; i += 1) {
        const isCrisisTail = i >= 372;
        const isFlowTail = i >= 360;
        const drift = isCrisisTail
          ? -0.0045 - (idx % 3) * 0.0002
          : idx < 12
            ? 0.0024
            : -0.0012;
        const open = px;
        const wave = isCrisisTail
          ? Math.sin(i * 1.1) * 0.006
          : Math.sin(i * 0.4 + idx * 0.25) * 0.007;
        const close = Math.max(0.01, open * (1 + drift + wave));
        const qv = isFlowTail
          ? idx < 10
            ? 12_000_000
            : 1_800_000
          : 3_000_000;
        const tbq = isFlowTail
          ? idx < 10
            ? qv * 0.85
            : qv * 0.15
          : qv * 0.5;
        bars.push({
          openTime: start + i * 4 * 3_600_000,
          closeTime: start + (i + 1) * 4 * 3_600_000 - 1,
          open,
          high: Math.max(open, close) * 1.005,
          low: Math.min(open, close) * 0.995,
          close,
          volume: 1000,
          quoteVolume: qv,
          trades: 100,
          takerBuyBase: 500,
          takerBuyQuote: tbq,
        });
        px = close;
      }
      prices[sym] = px;
      klineMap.set(sym, bars);
      const rate = (idx - 9.5) * 0.00025;
      fundingMap.set(
        sym,
        Array.from({ length: 21 }, (_, k) => ({
          fundingTime: nowMs - (21 - k) * 8 * 3_600_000,
          fundingRate: rate,
        })),
      );
    });

    const market = {
      ticker24h: async () =>
        syms.map((sym, i) => ({
          symbol: sym,
          lastPrice: String(prices[sym]!),
          quoteVolume: String(600_000_000 - i * 15_000_000),
          priceChangePercent: '-2.0',
          highPrice: String(prices[sym]! * 1.03),
          lowPrice: String(prices[sym]! * 0.97),
        })),
      premiumIndex: async () =>
        syms.map((sym, i) => ({
          symbol: sym,
          markPrice: String(prices[sym]!),
          lastFundingRate: String((i - 9.5) * 0.00025),
        })),
      fetchClosedKlines: async (sym: string) => klineMap.get(sym) ?? [],
      fundingRateHistory: async (sym: string) => fundingMap.get(sym) ?? [],
    } as unknown as MarketPort;

    const symSet = new Set(syms);
    const registry = {
      get: (sym: string) =>
        symSet.has(sym)
          ? { symbol: sym, status: 'TRADING', tickSize: 0.0001, onboardDate: nowMs - 200 * 86_400_000 }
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
    const broker = { getAccountState: async () => account } as unknown as BrokerPort;
    const config = buildPortfolioQuantDefaultConfig('adaptive');
    const smartEventsQueue: SmartExecutionTelemetryEvent[] = [];
    const batchCalls: Array<{
      phase: 'exit' | 'entry';
      count: number;
      patienceMs?: number;
      availableMarginUsd?: number;
      insideWriteLock: boolean;
    }> = [];
    let writeLockDepth = 0;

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

    await runPortfolioQuantCycleForTrader(
      {
        trader: {
          id: traderId,
          name: 'V5 四引擎全量测试',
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
        broker,
        registry,
        risk: new RiskEngine(),
        positionModeBlocked: null,
        setPositionModeBlocked: () => {},
        emit: () => {},
        withExchangeWriteLock: async (work) => {
          writeLockDepth += 1;
          try {
            return await work();
          } finally {
            writeLockDepth -= 1;
          }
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
        executeOpen: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeSmartBatch: async (b) => {
          batchCalls.push({
            phase: b.phase,
            count: b.decisions.length,
            patienceMs: b.patienceMs,
            availableMarginUsd: b.availableMarginUsd,
            insideWriteLock: writeLockDepth > 0,
          });
          // 注入 1 笔 Maker 满成 + 1 笔紧急市价，验证紧急市价不拉低 Maker 成交率
          smartEventsQueue.push(
            {
              symbol: b.decisions[0]!.symbol,
              action: b.decisions[0]!.action,
              purpose: 'entry',
              policy: 'maker_first',
              makerQty: 1,
              takerQty: 0,
              makerNotionalUsd: 200,
              takerNotionalUsd: 0,
              urgentMarketNotionalUsd: 0,
              estimatedFeeSavedUsd: 0.06,
              outcome: 'maker_full',
              atMs: Date.now(),
            },
            {
              symbol: 'FLIPUSDT',
              action: 'close_long',
              purpose: 'exit',
              policy: 'market',
              makerQty: 0,
              takerQty: 1,
              makerNotionalUsd: 0,
              takerNotionalUsd: 0,
              urgentMarketNotionalUsd: 300,
              estimatedFeeSavedUsd: 0,
              outcome: 'urgent_market',
              atMs: Date.now(),
            },
          );
          return b.decisions.map((d) => ({
            decision: d,
            outcome: { action: d.action, symbol: d.symbol, status: 'ok' as const, detail: 'batch ok' },
          }));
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
        highWater: 1000,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress,
        state: { phase: 'market' },
      },
    );

    const saved = readV4PortfolioState(traderId);
    assert.equal(saved.version, 3);
    assert.ok(saved.lastCarryRebalanceMs > 0);
    assert.ok(saved.lastTrendRebalanceMs > 0);
    assert.ok(saved.lastCsmomRebalanceMs > 0);
    assert.ok(saved.lastFlowAttnRebalanceMs > 0, '第 4 引擎 FlowAttn 必须完成刷新并落库');
    assert.ok(Object.keys(saved.prevCarryTrancheWeights).length >= 4, 'Carry 3.0 24h 重叠分批权重必须持久化');
    assert.ok(Object.keys(saved.cachedFlowAttnWeights).length >= 4, 'FlowAttn 缓存权重必须持久化');
    assert.ok(Object.keys(saved.prevEngineEWeights).length >= 4, 'Engine E 平滑状态权重必须持久化');
    assert.ok(saved.heldTbfaLongs.length >= 2 && saved.heldTbfaShorts.length >= 2, 'TBFA 迟滞名单必须持久化');
    assert.ok(saved.regimeSnapshot !== null);
    assert.ok((saved.regimeSnapshot!.dirVolScale ?? 0) > 0, 'Dual-Pod 方向舱波动缩放必须落库');
    assert.ok((saved.regimeSnapshot!.neutVolScale ?? 0) > 0, 'Dual-Pod 中性舱波动缩放必须落库');
    assert.ok((saved.regimeSnapshot!.corr72h ?? 0) > 0.72, `极端共振暴跌下 corr72h 应 > 0.72，实得 ${saved.regimeSnapshot!.corr72h}`);
    assert.equal(saved.regimeSnapshot!.crisisBetaClampActive, true, '必须触发并持久化合并后危机反向 Beta 钳制');
    assert.equal(saved.crisisClampActive, true, '顶层 crisisClampActive 必须同步为 true');
    assert.ok(
      (saved.regimeSnapshot!.crisisBetaClampScale ?? 1) < 1,
      `危机钳制乘数应 < 1，实得 ${saved.regimeSnapshot!.crisisBetaClampScale}`,
    );

    // 验证并发批量入口被锁外调用，且 Phase 2 传入 40s 耐心与保证金池
    assert.equal(batchCalls.length, 1);
    assert.equal(batchCalls[0]!.phase, 'entry');
    assert.equal(batchCalls[0]!.patienceMs, V5_ENTRY_PATIENCE_MS);
    assert.equal(batchCalls[0]!.availableMarginUsd, 1000);
    assert.equal(batchCalls[0]!.insideWriteLock, false, 'executeSmartBatch 绝不得在持写锁状态下被调用');

    // 验证 urgentMarketNotionalUsd 独立统计且不拖累 Maker 成交率（200 Maker / 0 Taker = 100%）
    assert.equal(saved.executionStats.makerNotionalUsd, 200);
    assert.equal(saved.executionStats.takerNotionalUsd, 0);
    assert.equal(saved.executionStats.urgentMarketNotionalUsd, 300);
    assert.equal(saved.urgentMarketNotionalUsd, 300);
    assert.equal(saved.executionStats.lastRebalanceMakerPct, 100);

    // 验证资金费冲击黑窗纯函数：8h 整点前 10s 且 |nextFundingRate|=8bp -> 触发等待 20s；非黑窗或 <5bp -> 0ms
    const t8h = Date.UTC(2026, 5, 1, 8, 0, 0);
    const shockPre = computeFundingShockBlackoutDelayMs(
      t8h - 10_000,
      ['SOLUSDT'],
      () => ({ nextFundingRate: -0.0008 }),
    );
    assert.equal(shockPre.delayMs, 20_000);
    assert.deepEqual(shockPre.shockSymbols, ['SOLUSDT']);
    const shockPost = computeFundingShockBlackoutDelayMs(
      t8h + 12_000,
      ['SOLUSDT'],
      () => ({ nextFundingRate: 0.0006 }),
    );
    assert.equal(shockPost.delayMs, 8_000);
    const mildRate = computeFundingShockBlackoutDelayMs(
      t8h - 5_000,
      ['SOLUSDT'],
      () => ({ nextFundingRate: 0.0002 }),
    );
    assert.equal(mildRate.delayMs, 0, '低于 5bp 不应触发黑窗等待');
    const outsideWindow = computeFundingShockBlackoutDelayMs(
      t8h + 45_000,
      ['SOLUSDT'],
      () => ({ nextFundingRate: 0.0015 }),
    );
    assert.equal(outsideWindow.delayMs, 0, '黑窗外不应触发等待');
    assert.equal(V5_EXIT_PATIENCE_MS, 35_000);
  } finally {
    clearV4MarketCacheForTest();
    clearV4OpenFundingCacheForTest();
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V5 可选 AI 投委协同跨四引擎集成：FlowAttn 独有标的亦可被精准 veto 且纯数学四引擎缓存零污染', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v5-ai-4sleeve-'));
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
      'FLOWONLYUSDT',
      'APTUSDT',
      'ARBUSDT',
      'OPUSDT',
    ];
    const nowMs = Date.now();
    const start = Date.UTC(2025, 6, 1);
    const klineMap = new Map<string, Kline[]>();
    const prices: Record<string, number> = {};
    syms.forEach((sym, idx) => {
      const basePx = 15 + idx * 3;
      let px = basePx;
      const bars: Kline[] = [];
      for (let i = 0; i < 390; i += 1) {
        const isFlowTail = i >= 360;
        const drift = sym === 'FLOWONLYUSDT' ? 0.0001 : idx < 8 ? 0.002 : -0.002;
        const open = px;
        const close = Math.max(0.01, open * (1 + drift + Math.sin(i * 0.5) * (sym === 'FLOWONLYUSDT' && isFlowTail ? 0.025 : 0.007)));
        const qv = sym === 'FLOWONLYUSDT' && isFlowTail ? 25_000_000 : 3_000_000;
        const tbq = sym === 'FLOWONLYUSDT' && isFlowTail ? qv * 0.92 : qv * (idx < 8 ? 0.55 : 0.45);
        bars.push({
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
          takerBuyQuote: tbq,
        });
        px = close;
      }
      prices[sym] = px;
      klineMap.set(sym, bars);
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
          lastFundingRate: sym === 'FLOWONLYUSDT' ? '0.0000' : i < 8 ? '-0.0005' : '0.0005',
        })),
      fetchClosedKlines: async (sym: string) => klineMap.get(sym) ?? [],
      fundingRateHistory: async (sym: string) => {
        const idx = syms.indexOf(sym);
        const rate = sym === 'FLOWONLYUSDT' ? 0 : idx < 8 ? -0.0005 : 0.0005;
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
        onboardDate: nowMs - 180 * 24 * 3_600_000,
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
        availableBalance: 1000,
        marginUsed: 0,
        openOrderMargin: 0,
        unrealizedPnl: 0,
      }),
    } as unknown as BrokerPort;

    const mRow = aiModels.create({
      provider: 'custom',
      label: 'v5-ic-model',
      model: 'v5-ic-test',
      baseUrl: 'https://example.invalid/v1',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 16384,
      timeoutSeconds: 60,
      maxRetries: 0,
    });
    const traderRow = traders.create({
      name: 'V5 四引擎 AI 协同测试',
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
    const opened: Decision[] = [];
    await runPortfolioQuantCycleForTrader(
      {
        trader: traderRow,
        isDryRun: true,
        status: 'running',
        model: {
          outputBudgetTokens: 131_072,
          complete: async () => ({
            text: JSON.stringify({
              portfolioRiskMultiplier: 0.8,
              marketRegimeVerdict: '四引擎精准否决测试',
              summary: '精准否决 FLOWONLYUSDT。',
              adjustments: [
                {
                  symbol: 'FLOWONLYUSDT',
                  action: 'veto',
                  evidenceTag: 'coin_news',
                  reason: '验证第 4 引擎独有标的受 AI 有界钳制',
                },
              ],
            }),
            latencyMs: 120,
            usage: { promptTokens: 800, completionTokens: 120 },
          }),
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
          opened.push(d);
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

    const saved = readV4PortfolioState(traderRow.id);
    assert.ok(
      typeof saved.cachedFlowAttnWeights['FLOWONLYUSDT'] === 'number' &&
        saved.cachedFlowAttnWeights['FLOWONLYUSDT'] > 0,
      'FLOWONLYUSDT 必须在纯数学第 4 引擎 FlowAttn 缓存中保留原权重',
    );
    assert.equal(
      opened.some((d) => d.symbol === 'FLOWONLYUSDT'),
      false,
      '被 AI 投委 veto 的第 4 引擎独有标的 FLOWONLYUSDT 不得被开仓',
    );
    assert.equal(saved.aiOverlaySnapshot?.vetoCount, 1);
  } finally {
    clearV4MarketCacheForTest();
    clearV4OpenFundingCacheForTest();
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V5 AutoTrader 运行时安全修复：P0 撤后不明仍建仓挂 STOP_MARKET（0 裸仓）+ 模拟盘市价加仓记模拟 takerFee', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v5-autotrader-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  try {
    const modelRow = aiModels.create({
      provider: 'custom',
      label: 'dummy',
      model: 'dummy',
      baseUrl: 'https://example.invalid/v1',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 1024,
      timeoutSeconds: 30,
      maxRetries: 0,
    });
    const traderRow = traders.create({
      name: 'V5 AutoTrader P0 安全回归',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      paperStartingBalance: 1000,
      mode: 'portfolio_quant',
      dryRun: true,
    });
    const traderId = traderRow.id;
    const placedStops: Array<{ symbol: string; triggerPrice?: number }> = [];
    let orderSeq = 0;

    const broker = {
      isDryRun: true,
      getAccountState: async () => ({
        equity: 1000,
        walletBalance: 1000,
        availableBalance: 900,
        marginUsed: 100,
        openOrderMargin: 0,
        unrealizedPnl: 0,
      }),
      getMarkPrice: async () => 100,
      getPositions: async () => [],
      getOpenOrders: async () => [],
      getOpenAlgoOrders: async () => [],
      getUserTrades: async () => [],
      getIncome: async () => [],
      setMarginType: async () => true,
      setLeverage: async (_s: string, lev: number) => ({ ok: true, leverage: lev }),
      cancelAllOrders: async () => {},
      cancelOrder: async () => true,
      placeOrder: async (req: {
        symbol: string;
        side: 'BUY' | 'SELL';
        type: string;
        quantity?: number;
        triggerPrice?: number;
      }): Promise<PlacedOrder> => {
        orderSeq += 1;
        if (req.type === 'STOP_MARKET') {
          placedStops.push({ symbol: req.symbol, triggerPrice: req.triggerPrice });
          return {
            kind: 'algo',
            id: `SL-${orderSeq}`,
            clientId: `sl-${orderSeq}`,
            symbol: req.symbol,
            side: req.side,
            type: 'STOP_MARKET',
            status: 'NEW',
            avgPrice: 0,
            executedQty: 0,
            triggerPrice: req.triggerPrice,
            terminal: false,
            raw: {} as never,
          };
        }
        return {
          kind: 'order',
          id: `MKT-${orderSeq}`,
          clientId: `mkt-${orderSeq}`,
          symbol: req.symbol,
          side: req.side,
          type: req.type,
          status: 'FILLED',
          avgPrice: 100,
          executedQty: req.quantity ?? 0,
          terminal: true,
          raw: {} as never,
        };
      },
      waitForFill: async (p: PlacedOrder) => p,
    } as unknown as BrokerPort;

    const registry = {
      get: (sym: string) => ({
        symbol: sym,
        status: 'TRADING',
        tickSize: 0.01,
        stepSize: 0.01,
        minQty: 0.01,
        minNotional: 5,
      }),
      minNotional: () => 5,
      notionalToQuantity: (_s: string, notional: number, price: number) =>
        Math.floor((notional / price) * 100) / 100,
      roundQuantity: (_s: string, qty: number) => Math.floor(qty * 100) / 100,
      roundQuantityUp: (_s: string, qty: number) => Math.ceil(qty * 100) / 100,
      roundLimitPrice: (_s: string, px: number) => Math.round(px * 100) / 100,
      roundTriggerPrice: (_s: string, px: number) => Math.round(px * 100) / 100,
      roundPriceValue: (_s: string, px: number) => Math.round(px * 100) / 100,
      isValidTrigger: () => true,
    } as unknown as SymbolRegistry;

    const auto = new AutoTrader({
      trader: traderRow,
      config: buildPortfolioQuantDefaultConfig('adaptive'),
      registry,
      market: { bookTicker: async () => ({ bidPrice: 99.99, askPrice: 100.01 }) } as unknown as MarketPort,
      marketData: { markPricesOf: async () => new Map([['SOLUSDT', 100]]) } as unknown as MarketDataService,
      broker,
      model: { complete: async () => { throw new Error('no llm'); } },
    });

    // 1) P0 零裸仓修复：executeOpen 收到 ambiguous=true 且 filledQty > 0，仍必须建仓并挂出 STOP_MARKET
    const openOutcome = await (
      auto as unknown as {
        executeOpen(
          d: Decision,
          snap: unknown,
          maxMarginUsd: number | undefined,
          preExecuted: { smartResult: unknown; quantity: number },
        ): Promise<ExecutionLogEntry>;
      }
    ).executeOpen(
      {
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 3,
        positionSizeUsd: 100,
        quantity: 1,
        executionPolicy: 'maker_first',
        stopLoss: 82,
        takeProfit: null,
        confidence: 100,
        riskUsd: 18,
        reducePercent: null,
        reduceQuantity: null,
        setupScore: null,
        setupScoreBasis: 'V4_OPEN',
        adjustments: [],
        reasoning: 'V5 P0 ambiguity test',
      },
      { symbol: 'SOLUSDT', price: 100 },
      undefined,
      {
        quantity: 1,
        smartResult: {
          orderId: 'AMB-1',
          firstFilledOrderId: 'AMB-1',
          filledOrderIds: ['AMB-1'],
          filledQty: 0.6,
          avgPrice: 100,
          makerQty: 0.6,
          takerQty: 0,
          makerNotionalUsd: 60,
          takerNotionalUsd: 0,
          urgentMarketNotionalUsd: 0,
          totalFee: 0.012,
          estimatedFeeSavedUsd: 0.018,
          outcome: 'maker_partial_only',
          status: 'PARTIALLY_FILLED',
          ambiguous: true,
          ambiguousReason: 'SOLUSDT GTX 撤后不明测试',
        },
      },
    );
    assert.equal(openOutcome.status, 'ok');
    assert.ok(openOutcome.detail.includes('撤后状态不明'), 'detail 应清晰标注撤后不明保护状态');
    const openedPos = positionStore.getOpenBySymbol(traderId, 'SOLUSDT');
    assert.ok(openedPos !== undefined, 'ambiguous && filledQty > 0 必须建仓');
    assert.equal(openedPos!.quantity, 0.6);
    assert.ok(openedPos!.stop_order_id !== null, 'ambiguous && filledQty > 0 必须立即挂出 STOP_MARKET');
    assert.equal(placedStops.length, 1);

    // 2) 模拟盘 executeAdd 市价加仓必须记录模拟 takerFee > 0（不再误记 0）
    const addOutcome = await (
      auto as unknown as { executeAdd(d: Decision): Promise<ExecutionLogEntry> }
    ).executeAdd({
      symbol: 'SOLUSDT',
      action: 'add_to_position',
      leverage: 3,
      positionSizeUsd: 100,
      quantity: 1,
      executionPolicy: 'market',
      stopLoss: 82,
      takeProfit: null,
      confidence: 100,
      riskUsd: 18,
      reducePercent: null,
      reduceQuantity: null,
      setupScore: null,
      setupScoreBasis: 'V4_ADD',
      adjustments: [],
      reasoning: 'V5 dry-run market add fee test',
    });
    assert.equal(addOutcome.status, 'ok');
    const recentOrders = orderStore.list(traderId, 20);
    const addOrder = recentOrders.find(
      (o) => o.symbol === 'SOLUSDT' && o.purpose === 'entry' && o.type === 'MARKET',
    );
    assert.ok(addOrder !== undefined, '模拟盘市价加仓必须落入 orders 表');
    const expectedTakerFee =
      1 * 100 * (buildPortfolioQuantDefaultConfig('adaptive').riskControl.fallbackRoundTripFeeRate / 2);
    assert.ok(
      Math.abs((addOrder!.fee ?? 0) - expectedTakerFee) < 1e-9 && (addOrder!.fee ?? 0) > 0,
      `模拟盘市价加仓应记录模拟 takerFee=${expectedTakerFee}，实得 ${addOrder!.fee}`,
    );

    // 3) activeMakerLegs 抢占取消：手工平仓 closeManually 必须 0ms 中止同标的活跃 GTX 控制器并等待排空
    let preempted = false;
    const legCtrl = new AbortController();
    const regFn = (
      auto as unknown as {
        registerActiveMakerLeg(sym: string, ctrl: AbortController): () => void;
      }
    ).registerActiveMakerLeg.bind(auto);
    const unregister = regFn('SOLUSDT', legCtrl);
    legCtrl.signal.addEventListener('abort', () => {
      preempted = true;
      unregister();
    });
    await auto.closeManually('SOLUSDT');
    assert.equal(preempted, true, 'closeManually 必须 0ms 抢占取消同标的活跃 Maker GTX 腿');
  } finally {
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V5 Wave 2D P1 回归：closeManually / 30s 守卫先抢占并排空活跃 Maker 加仓腿（零死锁）+ executeAdd 无本地仓但已有残余成交时紧急市价清仓', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v5-preempt-drain-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  try {
    const modelRow = aiModels.create({
      provider: 'custom',
      label: 'dummy-p1',
      model: 'dummy-p1',
      baseUrl: 'https://example.invalid/v1',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 1024,
      timeoutSeconds: 30,
      maxRetries: 0,
    });
    const liveTrader = traders.create({
      name: 'V5 抢占排空与纵深防御实盘回归',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      paperStartingBalance: 1000,
      mode: 'portfolio_quant',
      dryRun: false,
    });
    const traderId = liveTrader.id;

    const registry = {
      get: (sym: string) => ({
        symbol: sym,
        status: 'TRADING',
        tickSize: 0.01,
        stepSize: 0.01,
        minQty: 0.01,
        minNotional: 5,
      }),
      minNotional: () => 5,
      notionalToQuantity: (_s: string, notional: number, price: number) =>
        Math.floor((notional / price) * 100) / 100,
      roundQuantity: (_s: string, qty: number) => Math.floor(qty * 100) / 100,
      roundQuantityUp: (_s: string, qty: number) => Math.ceil(qty * 100) / 100,
      roundLimitPrice: (_s: string, px: number) => Math.round(px * 100) / 100,
      roundTriggerPrice: (_s: string, px: number) => Math.round(px * 100) / 100,
      roundPriceValue: (_s: string, px: number) => Math.round(px * 100) / 100,
      isValidTrigger: () => true,
    } as unknown as SymbolRegistry;

    // ------------------------------------------------------------------
    // Part A：closeManually 抢占并排空活跃 Maker add_to_position（部分成交 0.5）
    // 验证：1) 零死锁（onLegSettled 成功拿写锁完成加仓结算）；
    //       2) closeManually 等排空后再拿写锁，平掉合并后的完整 2.5（而非旧 2.0）！
    // ------------------------------------------------------------------
    positionStore.insert({
      traderId,
      symbol: 'SOLUSDT',
      side: 'long',
      quantity: 2,
      entryPrice: 100,
      leverage: 2,
      liquidationPrice: 55,
      marginUsed: 100,
      stopLoss: 85,
      takeProfit: null,
      stopOrderId: 'SL-SOL-1',
      tpOrderId: null,
      openReasoning: 'V5_OPEN',
      entryOrderId: 'OPEN-SOL-1',
    });

    const timeline: string[] = [];
    let liveSolQty = 2;
    let gtxCanceled = false;
    let notifyGtxPlaced!: () => void;
    const gtxPlacedReady = new Promise<void>((resolve) => {
      notifyGtxPlaced = resolve;
    });
    const flattenOrders: Array<{ symbol: string; side: string; quantity: number; reduceOnly?: boolean }> = [];
    let failEmergencyFlatten = false;
    const emittedLogs: Array<{ level: string; message: string }> = [];

    const liveBroker = {
      isDryRun: false,
      getAccountState: async () => ({
        equity: 1000,
        walletBalance: 1000,
        availableBalance: 900,
        marginUsed: 100,
        openOrderMargin: 0,
        unrealizedPnl: 0,
      }),
      getMarkPrice: async (sym: string) => (sym === 'BTCUSDT' ? 68_000 : 100),
      getPositions: async (sym?: string): Promise<ExchangePosition[]> => {
        if (sym === 'BTCUSDT') {
          return [
            {
              symbol: 'BTCUSDT',
              side: 'long',
              quantity: 0.02,
              entryPrice: 68_000,
              markPrice: 68_000,
              unrealizedPnl: 0,
              unrealizedPnlPercent: 0,
              leverage: 2,
              liquidationPrice: 35_000,
              marginType: 'isolated',
              marginUsed: 680,
              notional: 1360,
            },
          ];
        }
        return liveSolQty > 0
          ? [
              {
                symbol: 'SOLUSDT',
                side: 'long',
                quantity: liveSolQty,
                entryPrice: 100,
                markPrice: 100,
                unrealizedPnl: 0,
                unrealizedPnlPercent: 0,
                leverage: 2,
                liquidationPrice: 55,
                marginType: 'isolated',
                marginUsed: liveSolQty * 50,
                notional: liveSolQty * 100,
              },
            ]
          : [];
      },
      getOpenOrders: async () => [],
      getOpenAlgoOrders: async () => [
        {
          algoId: 'SL-SOL-1',
          clientAlgoId: 'sl-sol-1',
          algoType: 'CONDITIONAL',
          orderType: 'STOP_MARKET',
          symbol: 'SOLUSDT',
          side: 'SELL',
          positionSide: 'BOTH',
          timeInForce: 'GTC',
          quantity: '0',
          algoStatus: 'NEW',
          triggerPrice: '85',
          price: '0',
          closePosition: true,
          reduceOnly: false,
          workingType: 'MARK_PRICE',
          priceProtect: true,
          createTime: Date.now(),
          updateTime: Date.now(),
          triggerTime: 0,
        },
      ],
      getAlgoOrder: async () => null,
      getOrder: async (_sym: string, id: string) => {
        if (id === 'ADD-GTX-1') {
          if (gtxCanceled) {
            timeline.push('gtx_post_cancel_verified_partial_0.5');
            return {
              orderId: id,
              clientOrderId: 'add-gtx-1',
              symbol: 'SOLUSDT',
              side: 'BUY',
              status: 'CANCELED',
              executedQty: '0.5',
              cumQty: '0.5',
              avgPrice: '100.00',
              origQty: '1',
              price: '100.00',
              type: 'LIMIT',
              origType: 'LIMIT',
              timeInForce: 'GTX',
              reduceOnly: false,
              closePosition: false,
              positionSide: 'BOTH',
              stopPrice: '0',
              cumQuote: '50',
              updateTime: Date.now(),
              workingType: 'MARK_PRICE',
              priceProtect: false,
            };
          }
          return {
            orderId: id,
            clientOrderId: 'add-gtx-1',
            symbol: 'SOLUSDT',
            side: 'BUY',
            status: 'NEW',
            executedQty: '0',
            cumQty: '0',
            avgPrice: '0',
            origQty: '1',
            price: '100.00',
            type: 'LIMIT',
            origType: 'LIMIT',
            timeInForce: 'GTX',
            reduceOnly: false,
            closePosition: false,
            positionSide: 'BOTH',
            stopPrice: '0',
            cumQuote: '0',
            updateTime: Date.now(),
            workingType: 'MARK_PRICE',
            priceProtect: false,
          };
        }
        return null;
      },
      cancelOrder: async (_sym: string, id: string) => {
        if (id === 'ADD-GTX-1') {
          // 模拟真实撤单网络延迟 25ms，期间挂单在撤单瞬间部分成交了 0.5
          await new Promise((r) => setTimeout(r, 25));
          gtxCanceled = true;
          liveSolQty = 2.5;
          timeline.push('gtx_canceled_with_partial_0.5');
        }
        return true;
      },
      cancelAllOrders: async () => {},
      setMarginType: async () => true,
      setLeverage: async (_s: string, lev: number) => ({ ok: true, leverage: lev }),
      getUserTrades: async () => [],
      getIncome: async () => [],
      placeOrder: async (req: {
        symbol: string;
        side: 'BUY' | 'SELL';
        type: string;
        quantity?: number;
        price?: number;
        triggerPrice?: number;
        reduceOnly?: boolean;
      }): Promise<PlacedOrder> => {
        if (req.type === 'LIMIT') {
          timeline.push('gtx_placed');
          setTimeout(() => notifyGtxPlaced(), 0);
          return {
            kind: 'order',
            id: 'ADD-GTX-1',
            clientId: 'add-gtx-1',
            symbol: req.symbol,
            side: req.side,
            type: 'LIMIT',
            status: 'NEW',
            avgPrice: 0,
            executedQty: 0,
            price: req.price,
            terminal: false,
            raw: {} as never,
          };
        }
        if (req.type === 'MARKET' && req.reduceOnly) {
          if (failEmergencyFlatten) {
            throw new Error('exchange temporary 503');
          }
          const qty = req.quantity ?? 0;
          flattenOrders.push({
            symbol: req.symbol,
            side: req.side,
            quantity: qty,
            reduceOnly: req.reduceOnly,
          });
          if (req.symbol === 'SOLUSDT') {
            const localQtyAtManualClose = positionStore.getOpenBySymbol(traderId, 'SOLUSDT')?.quantity ?? 0;
            timeline.push(`manual_flatten_qty_${qty}_local_${localQtyAtManualClose}`);
            liveSolQty = Math.max(0, liveSolQty - qty);
          }
          return {
            kind: 'order',
            id: `MKT-FLATTEN-${flattenOrders.length}`,
            clientId: `mkt-flatten-${flattenOrders.length}`,
            symbol: req.symbol,
            side: req.side,
            type: 'MARKET',
            status: 'FILLED',
            avgPrice: req.symbol === 'BTCUSDT' ? 68_000 : 100,
            executedQty: qty,
            terminal: true,
            raw: {} as never,
          };
        }
        return {
          kind: 'algo',
          id: 'SL-NEW',
          clientId: 'sl-new',
          symbol: req.symbol,
          side: req.side,
          type: req.type,
          status: 'NEW',
          avgPrice: 0,
          executedQty: 0,
          triggerPrice: req.triggerPrice,
          terminal: false,
          raw: {} as never,
        };
      },
      waitForFill: async (p: PlacedOrder) => p,
    } as unknown as BrokerPort;

    const autoLive = new AutoTrader({
      trader: liveTrader,
      config: buildPortfolioQuantDefaultConfig('adaptive'),
      registry,
      market: {
        bookTicker: async () => ({ bidPrice: 100.0, askPrice: 100.05, bidQty: 50, askQty: 50 }),
      } as unknown as MarketPort,
      marketData: { markPricesOf: async () => new Map([['SOLUSDT', 100]]) } as unknown as MarketDataService,
      broker: liveBroker,
      model: { complete: async () => { throw new Error('no llm'); } },
      exchangeKey: 'gate', // 顺带验证非币安无 WS 路径
    });
    const origEmit = (autoLive as unknown as { emit(l: string, m: string): void }).emit.bind(autoLive);
    (autoLive as unknown as { emit(l: string, m: string): void }).emit = (l: string, m: string) => {
      emittedLogs.push({ level: l, message: m });
      origEmit(l, m);
    };

    const t0 = Date.now();
    const batchPromise = (
      autoLive as unknown as {
        executeV5SmartBatch(input: {
          phase: 'entry' | 'exit';
          decisions: readonly Decision[];
          snapshots: Map<string, unknown>;
          availableMarginUsd?: number;
          freshHighWater: number;
          config: ReturnType<typeof buildPortfolioQuantDefaultConfig>;
          patienceMs?: number;
        }): Promise<Array<{ decision: Decision; outcome: ExecutionLogEntry }>>;
      }
    ).executeV5SmartBatch({
      phase: 'entry',
      decisions: [
        {
          symbol: 'SOLUSDT',
          action: 'add_to_position',
          leverage: 2,
          positionSizeUsd: 100,
          quantity: 1,
          executionPolicy: 'maker_first',
          stopLoss: 85,
          takeProfit: null,
          confidence: 100,
          riskUsd: 15,
          reducePercent: null,
          reduceQuantity: null,
          setupScore: null,
          setupScoreBasis: 'V4_ADD',
          adjustments: [],
          reasoning: 'V5 concurrent maker add race test',
        },
      ],
      snapshots: new Map([['SOLUSDT', { symbol: 'SOLUSDT', price: 100 }]]),
      availableMarginUsd: 500,
      freshHighWater: 1000,
      config: buildPortfolioQuantDefaultConfig('adaptive'),
      patienceMs: 5_000,
    });

    await gtxPlacedReady;
    // 在 Maker 加仓腿正锁外挂单等待时并发触发手工平仓：必须 0 死锁排空加仓部分成交 0.5 后再一次性平掉 2.5！
    const [manualRes, batchRes] = await Promise.all([
      autoLive.closeManually('SOLUSDT'),
      batchPromise,
    ]);
    const elapsedA = Date.now() - t0;

    assert.ok(elapsedA < 2_000, `抢占 + 排空不得触发 5s 超时或死锁，实耗时 ${elapsedA}ms`);
    assert.ok(manualRes !== null);
    assert.equal(batchRes[0]!.outcome.status, 'ok', '被抢占但部分成交 0.5 的加仓腿应在手工平仓拿锁前完成结算');
    assert.equal(positionStore.getOpenBySymbol(traderId, 'SOLUSDT'), undefined, 'SOLUSDT 应已彻底平仓结清');
    assert.equal(liveSolQty, 0, '交易所侧应 0 残余仓位');
    assert.equal(flattenOrders.length, 1);
    assert.equal(
      flattenOrders[0]!.quantity,
      2.5,
      `closeManually 必须平掉合并部分加仓成交后的完整 2.5（而非旧 2.0），实得 ${flattenOrders[0]!.quantity}`,
    );
    assert.ok(
      timeline.indexOf('gtx_post_cancel_verified_partial_0.5') <
        timeline.indexOf('manual_flatten_qty_2.5_local_2.5'),
      `顺序不变量：必须先完成撤单复核与加仓结算，再进入手工平仓！实际时间线：${timeline.join(' -> ')}`,
    );

    // ------------------------------------------------------------------
    // Part B：executeAdd 纵深防御（!local && preExecuted.filledQty > 0）
    // ------------------------------------------------------------------
    // B1：紧急市价平仓成功，严禁静默返回 failed 留下无止损裸仓
    flattenOrders.length = 0;
    emittedLogs.length = 0;
    const addOrphanRes = await (
      autoLive as unknown as {
        executeAdd(
          d: Decision,
          pre: { smartResult: unknown; quantity: number; effectiveLeverage: number; side?: 'BUY' | 'SELL' },
        ): Promise<ExecutionLogEntry>;
      }
    ).executeAdd(
      {
        symbol: 'BTCUSDT',
        action: 'add_to_position',
        leverage: 2,
        positionSizeUsd: 1360,
        quantity: 0.02,
        executionPolicy: 'maker_first',
        stopLoss: 62_000,
        takeProfit: null,
        confidence: 100,
        riskUsd: 50,
        reducePercent: null,
        reduceQuantity: null,
        setupScore: null,
        setupScoreBasis: 'V4_ADD',
        adjustments: [],
        reasoning: 'orphan partial add defense-in-depth',
      },
      {
        quantity: 0.02,
        effectiveLeverage: 2,
        side: 'BUY',
        smartResult: {
          orderId: 'ORPHAN-ADD-1',
          firstFilledOrderId: 'ORPHAN-ADD-1',
          filledOrderIds: ['ORPHAN-ADD-1'],
          filledQty: 0.02,
          avgPrice: 68_000,
          makerQty: 0.02,
          takerQty: 0,
          makerNotionalUsd: 1360,
          takerNotionalUsd: 0,
          urgentMarketNotionalUsd: 0,
          totalFee: 0.272,
          estimatedFeeSavedUsd: 0.4,
          outcome: 'maker_partial_only',
          status: 'CANCELED',
        },
      },
    );
    assert.equal(addOrphanRes.status, 'failed');
    assert.match(addOrphanRes.detail, /紧急市价平仓/);
    assert.equal(flattenOrders.length, 1, '发现 !local && filledQty > 0 时必须立即下紧急市价平仓单');
    assert.deepEqual(flattenOrders[0], {
      symbol: 'BTCUSDT',
      side: 'SELL',
      quantity: 0.02,
      reduceOnly: true,
    });
    assert.ok(
      emittedLogs.some((e) => e.level === 'error' && e.message.includes('[P0零裸仓保护]')),
      '必须发出高危告警日志',
    );

    // B2：若紧急平仓也失败，必须发出 [P0严重告警] 标记急需对账与人工核查
    failEmergencyFlatten = true;
    emittedLogs.length = 0;
    const addOrphanFailRes = await (
      autoLive as unknown as {
        executeAdd(
          d: Decision,
          pre: { smartResult: unknown; quantity: number; effectiveLeverage: number; side?: 'BUY' | 'SELL' },
        ): Promise<ExecutionLogEntry>;
      }
    ).executeAdd(
      {
        symbol: 'BTCUSDT',
        action: 'add_to_position',
        leverage: 2,
        positionSizeUsd: 1360,
        quantity: 0.02,
        executionPolicy: 'maker_first',
        stopLoss: 62_000,
        takeProfit: null,
        confidence: 100,
        riskUsd: 50,
        reducePercent: null,
        reduceQuantity: null,
        setupScore: null,
        setupScoreBasis: 'V4_ADD',
        adjustments: [],
        reasoning: 'orphan partial add flatten failure alert',
      },
      {
        quantity: 0.02,
        effectiveLeverage: 2,
        side: 'BUY',
        smartResult: {
          orderId: 'ORPHAN-ADD-2',
          firstFilledOrderId: 'ORPHAN-ADD-2',
          filledOrderIds: ['ORPHAN-ADD-2'],
          filledQty: 0.02,
          avgPrice: 68_000,
          makerQty: 0.02,
          takerQty: 0,
          makerNotionalUsd: 1360,
          takerNotionalUsd: 0,
          urgentMarketNotionalUsd: 0,
          totalFee: 0.272,
          estimatedFeeSavedUsd: 0.4,
          outcome: 'maker_partial_only',
          status: 'CANCELED',
        },
      },
    );
    assert.equal(addOrphanFailRes.status, 'failed');
    assert.match(addOrphanFailRes.detail, /紧急平仓失败/);
    assert.ok(
      emittedLogs.some((e) => e.level === 'error' && e.message.includes('[P0严重告警]')),
      '紧急平仓失败时必须发出 [P0严重告警]',
    );

    // ------------------------------------------------------------------
    // Part C：30s 守卫 runGuardTick 锁外抢占 + 排空活跃模拟盘 Maker 腿（零死锁）
    // ------------------------------------------------------------------
    const paperTrader = traders.create({
      name: 'V5 30s守卫排空模拟回归',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      paperStartingBalance: 1000,
      mode: 'portfolio_quant',
      dryRun: true,
    });
    positionStore.insert({
      traderId: paperTrader.id,
      symbol: 'ETHUSDT',
      side: 'long',
      quantity: 1,
      entryPrice: 2000,
      leverage: 2,
      liquidationPrice: 1100,
      marginUsed: 1000,
      stopLoss: 1900,
      takeProfit: null,
      stopOrderId: 'DRY-SL-ETH',
      tpOrderId: null,
      openReasoning: 'V5_OPEN',
      entryOrderId: 'DRY-OPEN-ETH',
    });

    let ethMark = 1850; // 已跌穿 1900 止损，触发 30s 模拟盘止损结算
    const paperBroker = {
      ...liveBroker,
      isDryRun: true,
      getMarkPrice: async () => ethMark,
      getPositions: async () => [],
    } as unknown as BrokerPort;
    const autoPaper = new AutoTrader({
      trader: paperTrader,
      config: buildPortfolioQuantDefaultConfig('adaptive'),
      registry,
      market: {
        bookTicker: async () => ({ bidPrice: 1850, askPrice: 1851, bidQty: 50, askQty: 50 }),
      } as unknown as MarketPort,
      marketData: { markPricesOf: async () => new Map([['ETHUSDT', ethMark]]) } as unknown as MarketDataService,
      broker: paperBroker,
      model: { complete: async () => { throw new Error('no llm'); } },
    });
    // 将运行标志置 true 以便直接调用 runGuardTick
    (autoPaper as unknown as { running: boolean }).running = true;

    const guardOrder: string[] = [];
    const ethCtrl = new AbortController();
    const unregEth = (
      autoPaper as unknown as {
        registerActiveMakerLeg(sym: string, ctrl: AbortController): () => void;
      }
    ).registerActiveMakerLeg('ETHUSDT', ethCtrl);
    // 模拟被抢占的 Maker 腿在排空阶段需要获取 withExchangeWriteLock（如 onLegSettled），证明 0 死锁！
    ethCtrl.signal.addEventListener('abort', () => {
      guardOrder.push('eth_maker_aborted');
      void (
        autoPaper as unknown as { withExchangeWriteLock<T>(fn: () => Promise<T>): Promise<T> }
      )
        .withExchangeWriteLock(async () => {
          await new Promise((r) => setTimeout(r, 15));
          guardOrder.push('eth_maker_settled_inside_lock');
        })
        .finally(() => {
          unregEth();
        });
    });

    const tGuard0 = Date.now();
    await (autoPaper as unknown as { runGuardTick(): Promise<void> }).runGuardTick();
    const guardElapsed = Date.now() - tGuard0;

    assert.ok(guardElapsed < 2_000, `runGuardTick 锁外抢占排空绝不可死锁或超时，实耗时 ${guardElapsed}ms`);
    assert.deepEqual(
      guardOrder,
      ['eth_maker_aborted', 'eth_maker_settled_inside_lock'],
      '被 30s 守卫抢占的 Maker 腿必须在守卫进入写锁前完成锁内结算',
    );
    assert.equal(positionStore.getOpenBySymbol(paperTrader.id, 'ETHUSDT'), undefined, 'ETHUSDT 应已被 30s 守卫按止损结算平仓');
    const paperTrades = tradeStore.list(paperTrader.id, 10);
    assert.ok(paperTrades.some((t) => t.symbol === 'ETHUSDT' && t.closeReason === 'stop_loss'));
  } finally {
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('量化组合 v5.0 实盘级回归：minRiskBudgetRatio=0 放行稳健档分散小额对冲腿 + stepSize 最小张数名义纳入 safeMinNotionalOf 防 0 张拒单', async () => {
  const risk = new RiskEngine();
  const consCfg = buildPortfolioQuantDefaultConfig('conservative');
  const snap = {
    symbol: 'DOGEUSDT',
    price: 0.15,
    markPrice: 0.15,
    indexPrice: 0.15,
    fundingRate: 0.0001,
    openInterest: 1e8,
    change24hPercent: 0,
    volume24hUsd: 2e8,
    candles: { '4h': [] },
    indicators: {},
  };
  const smallLeg: Decision = {
    symbol: 'DOGEUSDT',
    action: 'open_short',
    positionSizeUsd: 18,
    leverage: 3,
    stopLoss: 0.15 * 1.16,
    takeProfit: null,
    confidence: 90,
    riskUsd: 2.88,
    reducePercent: null,
    reduceQuantity: null,
    setupScore: null,
    setupScoreBasis: 'V4_OPEN',
    adjustments: [],
    reasoning: '1000U 稳健档 16 币分散空头腿（单币止损风险 0.29% 权益）',
  };
  const baseEnv = {
    config: consCfg,
    account: { equity: 1000, availableBalance: 900, marginUsed: 100, positionCount: 5 },
    positions: new Map(),
    snapshots: new Map([['DOGEUSDT', snap as never]]),
    minNotionalOf: () => 5,
    quantityFor: (_s: string, usd: number, px: number) => Math.floor(usd / px),
    quantityUpFor: (_s: string, q: number) => Math.floor(q) + 1,
    entriesThisCycle: 0,
    entriesLastHour: 0,
    roundTripFeeRate: 0.001,
    exchangeMaxLeverageOf: () => 20,
    tickSizeOf: () => 0.0001,
    minLiquidationToStopMultiple: 1.4,
  };

  // 生产 .env 开启 AQ_ENFORCE_RISK_BUDGET=true，必须在此模式下实测 §9b
  const prevEnforce = process.env.AQ_ENFORCE_RISK_BUDGET;
  process.env.AQ_ENFORCE_RISK_BUDGET = 'true';
  try {
    // 1) 未传 minRiskBudgetRatio（默认 0.5）或传旧值 0.05 时会被单笔风险预算下限误拒
    const rejectedLegacy = risk.review([smallLeg], { ...baseEnv, minRiskBudgetRatio: 0.05 });
    assert.equal(rejectedLegacy.approved.length, 0);
    assert.equal(rejectedLegacy.rejected.length, 1);
    assert.ok(rejectedLegacy.rejected[0]!.reason.includes('只有风险预算'));

    // 2) 量化组合传 minRiskBudgetRatio: 0 后放行该合法分散腿，同时仍严守 0 张与强平安全底线
    const approvedPortfolio = risk.review([smallLeg], { ...baseEnv, minRiskBudgetRatio: 0 });
    assert.equal(
      approvedPortfolio.approved.length,
      1,
      `minRiskBudgetRatio=0 应放行稳健档分散小额腿: ${JSON.stringify(approvedPortfolio.rejected)}`,
    );
    assert.equal(approvedPortfolio.rejected.length, 0);
  } finally {
    if (prevEnforce === undefined) delete process.env.AQ_ENFORCE_RISK_BUDGET;
    else process.env.AQ_ENFORCE_RISK_BUDGET = prevEnforce;
  }

  // 3) 100U 稳健档遇到 stepSize=1、单价 $9（MIN_NOTIONAL=5 但 1 张即 $9）的 AVAXUSDT：
  // safeMinNotionalOf 必须计入 stepSize * markPrice，绝不出现“按交易所最小变动单位取整后为 0 张”的风控拒单
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v5-lotfloor-'));
  try {
    initDb(path.join(tmpDir, 'test.sqlite'));
    const traderModel = aiModels.create({
      provider: 'openai',
      label: 'm-lotfloor',
      model: 'gpt-test',
      apiKeyEnc: '',
      baseUrl: '',
      temperature: 0.2,
      maxTokens: 2048,
      timeoutSeconds: 30,
      maxRetries: 1,
    });
    const trader = traders.create({
      name: '100U 稳健 lot-floor 回归',
      mode: 'portfolio_quant',
      dryRun: true,
      paperStartingBalance: 100,
      initialEquity: 100,
      cycleIntervalMinutes: 240,
      aiModelId: traderModel.id,
      strategyId: null,
      exchangeAccountId: null,
    });
    traders.setAgentConfig(trader.id, JSON.stringify(consCfg));

    const nowMs = Date.now();
    const syms = [
      'BTCUSDT',
      'ETHUSDT',
      'SOLUSDT',
      'BNBUSDT',
      'XRPUSDT',
      'DOGEUSDT',
      'ADAUSDT',
      'AVAXUSDT',
      'SUIUSDT',
      'LINKUSDT',
      'LTCUSDT',
      'ARBUSDT',
      'OPUSDT',
      'NEARUSDT',
      'APTUSDT',
      'AAVEUSDT',
    ];
    const priceMap = new Map<string, number>([
      ['BTCUSDT', 90000],
      ['ETHUSDT', 3000],
      ['SOLUSDT', 150],
      ['BNBUSDT', 600],
      ['XRPUSDT', 2.0],
      ['DOGEUSDT', 0.15],
      ['ADAUSDT', 0.5],
      ['AVAXUSDT', 9.0],
      ['SUIUSDT', 2.0],
      ['LINKUSDT', 15.0],
      ['LTCUSDT', 80.0],
      ['ARBUSDT', 0.5],
      ['OPUSDT', 1.0],
      ['NEARUSDT', 3.0],
      ['APTUSDT', 5.0],
      ['AAVEUSDT', 200.0],
    ]);
    const symbolInfoMap = new Map<string, SymbolInfo>();
    for (const s of syms) {
      const isAvax = s === 'AVAXUSDT';
      symbolInfoMap.set(s, {
        symbol: s,
        baseAsset: s.replace('USDT', ''),
        quoteAsset: 'USDT',
        status: 'TRADING',
        pricePrecision: 4,
        quantityPrecision: isAvax ? 0 : 3,
        tickSize: 0.0001,
        stepSize: isAvax ? 1 : 0.001,
        minQty: isAvax ? 1 : 0.001,
        maxQty: 1_000_000,
        minNotional: s === 'BTCUSDT' ? 100 : 5,
        contractSize: 1,
        deliveryDate: 0,
        onboardDate: nowMs - 120 * 24 * 3_600_000,
      });
    }

    const registry = {
      get: (s: string) => symbolInfoMap.get(s),
      minNotional: (s: string) => symbolInfoMap.get(s)?.minNotional ?? 5,
      notionalToQuantity: (s: string, usd: number, px: number) => {
        const info = symbolInfoMap.get(s)!;
        const raw = usd / px;
        const qty = Math.floor(raw / info.stepSize) * info.stepSize;
        return qty >= info.minQty ? Number(qty.toFixed(info.quantityPrecision)) : 0;
      },
      roundQuantityUp: (s: string, q: number) => {
        const info = symbolInfoMap.get(s)!;
        return Number(((Math.floor(q / info.stepSize + 1e-9) + 1) * info.stepSize).toFixed(info.quantityPrecision));
      },
    } as unknown as SymbolRegistry;

    const klines4h = new Map<string, Kline[]>();
    const fundingMap = new Map<string, Array<{ symbol: string; fundingRate: string; fundingTime: number }>>();
    for (let i = 0; i < syms.length; i += 1) {
      const s = syms[i]!;
      const basePx = priceMap.get(s)!;
      const drift = i % 2 === 0 ? -0.0004 : 0.0003;
      const bars: Kline[] = [];
      let p = basePx;
      for (let b = 0; b < 200; b += 1) {
        const openTime = nowMs - (200 - b) * 4 * 3_600_000;
        const nextP = p * (1 + drift + Math.sin(b * 0.3 + i) * 0.006);
        bars.push({
          openTime,
          closeTime: openTime + 4 * 3_600_000 - 1,
          open: p,
          high: Math.max(p, nextP) * 1.005,
          low: Math.min(p, nextP) * 0.995,
          close: nextP,
          volume: 1_000_000 / basePx,
          quoteVolume: 20_000_000,
          trades: 5000,
          takerBuyBase: 500_000 / basePx,
          takerBuyQuote: (i % 2 === 0 ? 0.42 : 0.58) * 20_000_000,
        });
        p = nextP;
      }
      klines4h.set(s, bars);
      fundingMap.set(
        s,
        Array.from({ length: 21 }, (_, k) => ({
          symbol: s,
          fundingRate: String(i % 2 === 0 ? 0.00035 : -0.00025),
          fundingTime: nowMs - (21 - k) * 8 * 3_600_000,
        })),
      );
    }

    const market = {
      ticker24h: async () =>
        syms.map((s) => ({
          symbol: s,
          lastPrice: String(priceMap.get(s)!),
          quoteVolume: '120000000',
          priceChangePercent: '0',
        })),
      premiumIndex: async () =>
        syms.map((s, idx) => ({
          symbol: s,
          markPrice: String(priceMap.get(s)!),
          indexPrice: String(priceMap.get(s)!),
          lastFundingRate: String(idx % 2 === 0 ? 0.00035 : -0.00025),
          nextFundingTime: nowMs + 4 * 3_600_000,
        })),
      fetchClosedKlines: async (s: string) => klines4h.get(s) ?? [],
      fundingRateHistory: async (s: string) => fundingMap.get(s) ?? [],
    } as unknown as MarketPort;

    const executed: Decision[] = [];
    const account = {
      equity: 100,
      availableBalance: 100,
      marginUsed: 0,
      openOrderMargin: 0,
      unrealizedPnl: 0,
      walletBalance: 100,
    };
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
    await runPortfolioQuantCycleForTrader(
      {
        trader,
        isDryRun: true,
        status: 'running',
        positionModeBlocked: null,
        setPositionModeBlocked: () => undefined,
        registry,
        market,
        broker: {
          getAccountState: async () => account,
        } as unknown as BrokerPort,
        risk,
        emit: () => undefined,
        withExchangeWriteLock: async <T,>(fn: () => Promise<T>) => fn(),
        effectivePositions: async (): Promise<ExchangePosition[]> => [],
        reconcilePositions: async () => undefined,
        toPositionView: (): PositionView => {
          throw new Error('no existing positions');
        },
        resolveCircuitBreakerHighWater: async () => 100,
        recordEquity: async () => undefined,
        exchangeMaxLeverageOf: () => 20,
        executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeAdd: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeOpen: async (d) => {
          executed.push(d);
          return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' };
        },
      },
      {
        cycleNumber: 1,
        config: consCfg,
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

    const zeroLotRejects = progress.executionLog.filter(
      (x) => x.status === 'rejected' && x.detail.includes('取整后为 0 张'),
    );
    const riskFloorRejects = progress.executionLog.filter(
      (x) => x.status === 'rejected' && x.detail.includes('只有风险预算'),
    );
    assert.equal(zeroLotRejects.length, 0, `不应出现 0 张拒单: ${JSON.stringify(zeroLotRejects)}`);
    assert.equal(riskFloorRejects.length, 0, `不应出现单笔风险下限拒单: ${JSON.stringify(riskFloorRejects)}`);
    assert.ok(executed.length >= 4, `100U 稳健档应成功开仓多腿，实际=${executed.length}`);
  } finally {
    clearV4OpenFundingCacheForTest();
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V5 GET /api/traders/:id/v4-state：返回 engineVersion=3、第 4 引擎 flow_attn、Dual-Pod 遥测与四引擎内部轧差省费', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v5-api-state-'));
  const staticDir = path.join(tmpDir, 'web');
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<html></html>');
  initDb(path.join(tmpDir, 'test.sqlite'));
  clearV4OpenFundingCacheForTest();
  let app: Awaited<ReturnType<typeof buildServer>> | null = null;
  try {
    users.create('v5_owner', hashPassword('v5-pass-123456'), 'owner');
    const modelRow = aiModels.create({
      provider: 'custom',
      label: 'v5-dummy',
      model: 'v5-dummy',
      baseUrl: 'https://example.invalid/v1',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 16384,
      timeoutSeconds: 60,
      maxRetries: 0,
    });
    const bot = traders.create({
      name: 'V5 API 遥测测试机',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      paperStartingBalance: 1000,
      mode: 'portfolio_quant',
      dryRun: true,
    });
    const nowMs = Date.now();
    // 构造 SOLUSDT 跨四引擎净额对冲场景：Carry +0.30, Trend +0.20, CSMOM +0.10, FlowAttn -0.40 -> 存在显著四引擎内部轧差
    writeV4PortfolioState(bot.id, {
      version: 3,
      lastTrendRebalanceMs: nowMs - 3_600_000,
      lastCarryRebalanceMs: nowMs - 3_600_000,
      lastCsmomRebalanceMs: nowMs - 3_600_000,
      lastFlowAttnRebalanceMs: nowMs - 3_600_000,
      lastAppliedProfile: 'adaptive',
      heldCarryLongs: ['SOLUSDT'],
      heldCarryShorts: ['ADAUSDT'],
      heldCsmomLongs: ['SOLUSDT'],
      heldCsmomShorts: ['XRPUSDT'],
      heldTbfaLongs: ['AVAXUSDT'],
      heldTbfaShorts: ['SOLUSDT'],
      cachedTrendWeights: { SOLUSDT: 0.25 },
      cachedCarryWeights: { SOLUSDT: 0.30, ADAUSDT: -0.30 },
      cachedCsmomWeights: { SOLUSDT: 0.20, XRPUSDT: -0.20 },
      cachedFlowAttnWeights: { AVAXUSDT: 0.40, SOLUSDT: -0.40 },
      prevCarryTrancheWeights: { SOLUSDT: 0.30, ADAUSDT: -0.30 },
      prevEngineEWeights: { AVAXUSDT: 0.35, SOLUSDT: -0.35 },
      crisisClampActive: true,
      urgentMarketNotionalUsd: 150,
      regimeSnapshot: {
        regime: 'defensive',
        regimeLabel: '危机防御',
        postureSummary: '触发危机反向 Beta 钳制',
        meanAbsTrendSignal: 0.52,
        realizedVolPct: 38.4,
        targetVolPct: 40,
        volScale: 1.05,
        netBetaToBtc: 0.11,
        dirVolScale: 0.62,
        neutVolScale: 1.48,
        crisisBetaClampActive: true,
        crisisBetaClampScale: 0.45,
        corr72h: 0.785,
        computedAtMs: nowMs,
      },
      drawdownState: {
        highWaterEquityUsd: 1050,
        currentDrawdownPct: 4.8,
        brakeState: 'normal',
        brakeScale: 1,
        brakeLabel: '正常 100%',
        updatedAtMs: nowMs,
      },
      executionStats: {
        totalOrders: 10,
        makerFills: 8,
        makerPartialFills: 0,
        takerFallbacks: 1,
        urgentMarketOrders: 1,
        makerNotionalUsd: 800,
        takerNotionalUsd: 100,
        urgentMarketNotionalUsd: 150,
        estimatedFeeSavedUsd: 0.24,
        lastRebalanceMakerPct: 88.9,
        updatedAtMs: nowMs,
      },
      skippedByMinNotional: [],
      lastUpdatedAt: new Date(nowMs).toISOString(),
    });

    const deps: ApiDependencies = {
      vault: new Vault(randomBytes(32)),
      webDistDir: staticDir,
      manager: {
        runningSince: () => new Map<number, number>(),
        runningIds: () => [],
        statusOf: () => 'stopped',
        nextCycleAtOf: () => null,
        isRunning: () => false,
        isStarting: () => false,
        dryRunOf: () => null,
        readCircuitBreaker: () => null,
        leverageCap: () => null,
        paperMarkPricesOf: () => null,
        activeConnectionOf: () => null,
        paperAccruedFundingOf: () => 0,
      } as unknown as TraderManager,
      balance: {
        invalidate: () => undefined,
        invalidateAll: () => undefined,
        getAll: async () => new Map(),
        get: async () => ({ ok: false as const, error: 'stub' }),
        walletBalanceOf: async () => 1000,
      } as unknown as BalanceService,
      publicConnection: {
        environment: 'demo',
        market: { premiumIndex: async () => [] },
        registry: { size: 0, list: () => [] },
      } as unknown as ExchangeConnection,
      jwtSecret: 'v5-test-jwt-secret-placeholder-123456',
    };
    app = await buildServer(deps);
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'v5_owner', password: 'v5-pass-123456' },
    });
    assert.equal(loginRes.statusCode, 200);
    const token = (loginRes.json() as { token: string }).token;

    const res = await app.inject({
      method: 'GET',
      url: `/api/traders/${bot.id}/v4-state`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 200, res.payload);
    const overview = res.json() as V4PortfolioOverview;

    assert.equal(overview.engineVersion, 3);
    assert.deepEqual(
      overview.sleeves?.map((s) => s.id),
      ['carry', 'trend', 'csmom', 'flow_attn'],
    );
    const flowSleeve = overview.sleeves?.find((s) => s.id === 'flow_attn');
    assert.ok(flowSleeve);
    assert.equal(flowSleeve!.label, '资金流突破');
    assert.equal(flowSleeve!.shortLabel, '资金流');
    assert.equal(flowSleeve!.rebalanceHours, 24);
    assert.equal(flowSleeve!.filterNote, 'TBFA 买流加速 + 零 Beta 放量突破');
    assert.equal(overview.flowAttnIntervalHours, 24);
    assert.ok((overview.lastFlowAttnRebalanceMs ?? 0) > 0);
    assert.equal(overview.regime?.dirVolScale, 0.62);
    assert.equal(overview.regime?.neutVolScale, 1.48);
    assert.equal(overview.regime?.crisisBetaClampActive, true);
    assert.equal(overview.regime?.crisisBetaClampScale, 0.45);
    assert.equal(overview.regime?.corr72h, 0.785);
    assert.ok((overview.metrics.flowAttnGrossWeight ?? 0) > 0);
    assert.ok((overview.netOffsetTotalUsd ?? 0) > 100, '四引擎多空内部轧差应准确计入 FlowAttn 反向对冲节省');

    const avaxAlloc = overview.allocations.find((a) => a.symbol === 'AVAXUSDT');
    assert.ok(avaxAlloc);
    assert.equal(avaxAlloc!.source, 'flow_attn');
    assert.ok((avaxAlloc!.flowAttnContribution ?? 0) > 0);

    const solAlloc = overview.allocations.find((a) => a.symbol === 'SOLUSDT');
    assert.ok(solAlloc);
    assert.ok(solAlloc!.activeSleeves?.includes('flow_attn'));
    assert.ok((solAlloc!.flowAttnContribution ?? 0) < 0);
    assert.ok((solAlloc!.netOffsetSavedUsd ?? 0) > 100);
  } finally {
    if (app) await app.close();
    clearV4OpenFundingCacheForTest();
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
