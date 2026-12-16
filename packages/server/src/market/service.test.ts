import assert from 'node:assert/strict';
import test from 'node:test';
import type { IndicatorConfig, Kline } from '@aq/shared';
import { SymbolRegistry } from '../binance/symbols.js';
import type { MarketPort } from './port.js';
import { MarketDataService } from './service.js';

function makeRegistry(symbols: string[]): SymbolRegistry {
  return new SymbolRegistry(
    symbols.map((symbol) => ({
      symbol,
      baseAsset: symbol.replace(/USDT$/, ''),
      quoteAsset: 'USDT',
      status: 'TRADING',
      pricePrecision: 2,
      quantityPrecision: 3,
      tickSize: 0.01,
      stepSize: 0.001,
      minQty: 0.001,
      maxQty: 100000,
      minNotional: 5,
      contractSize: 1,
    })),
  );
}

function makeKlines(count: number, takerBuyRatio: number): Kline[] {
  const base = 1_700_000_000_000;
  const out: Kline[] = [];
  for (let i = 0; i < count; i += 1) {
    const volume = 100;
    const takerBuyBase = volume * takerBuyRatio;
    out.push({
      openTime: base + i * 5 * 60_000,
      closeTime: base + (i + 1) * 5 * 60_000,
      open: 100 + i * 0.1,
      high: 101 + i * 0.1,
      low: 99 + i * 0.1,
      close: 100.5 + i * 0.1,
      volume,
      quoteVolume: volume * 100,
      trades: takerBuyRatio > 0 ? 50 : 0,
      takerBuyBase,
      takerBuyQuote: takerBuyBase * 100,
    });
  }
  return out;
}

const BASE_INDICATOR_CONFIG: IndicatorConfig = {
  enableQuantData: true,
  enableOi: false,
  enableFundingRate: true,
  enableOiRanking: false,
  kline: {
    primaryTimeframe: '5m',
    primaryCount: 30,
    selectedTimeframes: ['5m', '15m', '4h'],
  },
  emaPeriods: [20],
  rsiPeriods: [14],
  atrPeriod: 14,
  macd: { fast: 12, slow: 26, signal: 9 },
} as unknown as IndicatorConfig;

test('★★★ P1 #14：screenOpenInterestGrowth 按美元持仓量（sumOpenInterestValue / 币数×价格）过滤，不拿币数比美元门槛', async () => {
  const market: MarketPort = {
    ticker24h: async () => [
      {
        symbol: 'BTCUSDT',
        priceChange: '100',
        priceChangePercent: '1.0',
        weightedAvgPrice: '70000',
        lastPrice: '70000',
        lastQty: '1',
        openPrice: '69900',
        highPrice: '71000',
        lowPrice: '69000',
        volume: '10000',
        quoteVolume: '700000000',
        openTime: 0,
        closeTime: 0,
        count: 0,
      },
      {
        symbol: 'MEMEUSDT',
        priceChange: '0.00001',
        priceChangePercent: '10.0',
        weightedAvgPrice: '0.0001',
        lastPrice: '0.0001',
        lastQty: '1',
        openPrice: '0.00009',
        highPrice: '0.00011',
        lowPrice: '0.00009',
        volume: '100000000000',
        quoteVolume: '100000000',
        openTime: 0,
        closeTime: 0,
        count: 0,
      },
      {
        symbol: 'ETHUSDT',
        priceChange: '50',
        priceChangePercent: '2.0',
        weightedAvgPrice: '3000',
        lastPrice: '3000',
        lastQty: '1',
        openPrice: '2950',
        highPrice: '3100',
        lowPrice: '2900',
        volume: '50000',
        quoteVolume: '150000000',
        openTime: 0,
        closeTime: 0,
        count: 0,
      },
    ],
    premiumIndex: async () => [
      { symbol: 'BTCUSDT', markPrice: '70000', indexPrice: '70000', estimatedSettlePrice: '0', lastFundingRate: '0.0001', nextFundingTime: 0, interestRate: '0', time: 0 },
      { symbol: 'MEMEUSDT', markPrice: '0.0001', indexPrice: '0.0001', estimatedSettlePrice: '0', lastFundingRate: '0.0001', nextFundingTime: 0, interestRate: '0', time: 0 },
      { symbol: 'ETHUSDT', markPrice: '3000', indexPrice: '3000', estimatedSettlePrice: '0', lastFundingRate: '0.0001', nextFundingTime: 0, interestRate: '0', time: 0 },
    ],
    klines: async () => [],
    fetchClosedKlines: async () => [],
    openInterest: async () => null,
    takerBuySellVolume: async () => [],
    longShortRatio: async () => [],
    openInterestHist: async (symbol: string) => {
      if (symbol === 'BTCUSDT') {
        /* 币数 80,000 远小于 5,000,000 门槛，但美元持仓量 56 亿美元远高于门槛 */
        return [
          { symbol, sumOpenInterest: '70000', sumOpenInterestValue: '4900000000', timestamp: 1 },
          { symbol, sumOpenInterest: '80000', sumOpenInterestValue: '5600000000', timestamp: 2 },
        ];
      }
      if (symbol === 'ETHUSDT') {
        /* 缺 sumOpenInterestValue 时回落 sumOpenInterest × markPrice（2000 × 3000 = 600 万美元 > 500 万） */
        return [
          { symbol, sumOpenInterest: '1500', sumOpenInterestValue: '', timestamp: 1 },
          { symbol, sumOpenInterest: '2000', sumOpenInterestValue: '', timestamp: 2 },
        ];
      }
      /* MEMEUSDT：币数 1 亿 > 500 万，但美元价值仅 10,000 美元（远低于 500 万美元门槛），必须被剔除 */
      return [
        { symbol, sumOpenInterest: '50000000', sumOpenInterestValue: '5000', timestamp: 1 },
        { symbol, sumOpenInterest: '100000000', sumOpenInterestValue: '10000', timestamp: 2 },
      ];
    },
  };

  const service = new MarketDataService(market, makeRegistry(['BTCUSDT', 'ETHUSDT', 'MEMEUSDT']));
  const picked = await service.screenOpenInterestGrowth({
    limit: 10,
    windowHours: 4,
    minQuoteVolume24h: 1_000_000,
    minOpenInterestUsd: 5_000_000,
  });

  assert.deepEqual(
    picked,
    ['ETHUSDT', 'BTCUSDT'],
    'BTC/ETH（高美元 OI、低币数）必须通过筛选；MEME（高币数、低美元 OI）必须被剔除',
  );
});

test('★★★ P1 #15：K 线缺乏主动买量（如 Gate 全为 0）时 quant 返回 null，不伪造 -100% 净卖出', async () => {
  let ratio = 0;
  const market: MarketPort = {
    ticker24h: async () => [
      {
        symbol: 'BTCUSDT',
        priceChange: '10',
        priceChangePercent: '1.0',
        weightedAvgPrice: '100',
        lastPrice: '100',
        lastQty: '1',
        openPrice: '99',
        highPrice: '102',
        lowPrice: '98',
        volume: '1000',
        quoteVolume: '100000',
        openTime: 0,
        closeTime: 0,
        count: 0,
      },
    ],
    premiumIndex: async () => [
      { symbol: 'BTCUSDT', markPrice: '100', indexPrice: '100', estimatedSettlePrice: '0', lastFundingRate: '0.0001', nextFundingTime: 0, interestRate: '0', time: 0 },
    ],
    klines: async () => makeKlines(30, ratio),
    fetchClosedKlines: async () => makeKlines(30, ratio),
    openInterest: async () => null,
    openInterestHist: async () => [],
    takerBuySellVolume: async () => [],
    longShortRatio: async () => [],
  };

  const service = new MarketDataService(market, makeRegistry(['BTCUSDT']));

  /* Gate 形状：有成交量但所有 K 线 takerBuyBase=0 */
  ratio = 0;
  const gateSnap = await service.buildSnapshot('BTCUSDT', BASE_INDICATOR_CONFIG);
  assert.ok(gateSnap);
  assert.equal(gateSnap.quant, null, '缺主动买入量时 quant 必须为 null，不能伪造 0% 买比 / -100% 净卖出');

  /* 币安形状：有真实 takerBuyBase */
  service.invalidate();
  ratio = 0.6;
  const binanceSnap = await service.buildSnapshot('BTCUSDT', BASE_INDICATOR_CONFIG);
  assert.ok(binanceSnap?.quant);
  assert.ok(Math.abs(binanceSnap.quant.takerBuyRatio1h - 0.6) < 1e-6);
  assert.ok(binanceSnap.quant.netflow1h > 0);
});

test('★ P0-4 getKlines 复切未过期大缓存：先拉 80 根再拉 40 根命中内存切片、零重复请求', async () => {
  let klineCalls = 0;
  const market: MarketPort = {
    ticker24h: async () => [],
    premiumIndex: async () => [],
    klines: async (_s, _tf, limit) => {
      klineCalls += 1;
      return makeKlines(limit ?? 30, 0.55);
    },
    fetchClosedKlines: async (_s, _tf, limit) => {
      klineCalls += 1;
      return makeKlines(limit ?? 30, 0.55);
    },
    openInterest: async () => null,
    openInterestHist: async () => [],
    takerBuySellVolume: async () => [],
    longShortRatio: async () => [],
  };

  const service = new MarketDataService(market, makeRegistry(['BTCUSDT']));
  const bars80 = await service.getKlines('BTCUSDT', '15m', 80);
  assert.equal(bars80.length, 80);
  assert.equal(klineCalls, 1);

  const bars40 = await service.getKlines('BTCUSDT', '15m', 40);
  assert.equal(bars40.length, 40);
  assert.equal(klineCalls, 1, '15s 内请求更小 limit 必须切片复用大缓存');
  assert.equal(bars40[0]!.openTime, bars80[40]!.openTime, '切片必须取尾部最新 40 根');
});

test('★★★ #154 P1 #16 & P2 #16：getUniverse 失败绝不把空快照写入 20s 缓存，getOiRanking 按成交额排序后采样并规范化 symbol', async () => {
  let tickerFail = true;
  let tickerCalls = 0;
  const market: MarketPort = {
    ticker24h: async () => {
      tickerCalls += 1;
      if (tickerFail) throw new Error('upstream 503');
      return [
        {
          symbol: 'LOWVOLUSDT',
          priceChange: '1',
          priceChangePercent: '1.0',
          weightedAvgPrice: '10',
          lastPrice: '10',
          lastQty: '1',
          openPrice: '9.9',
          highPrice: '11',
          lowPrice: '9',
          volume: '100',
          quoteVolume: '1000',
          openTime: 0,
          closeTime: 0,
          count: 0,
        },
        {
          symbol: 'BTCUSDT',
          priceChange: '100',
          priceChangePercent: '2.0',
          weightedAvgPrice: '70000',
          lastPrice: '70000',
          lastQty: '1',
          openPrice: '69900',
          highPrice: '71000',
          lowPrice: '69000',
          volume: '10000',
          quoteVolume: '700000000',
          openTime: 0,
          closeTime: 0,
          count: 0,
        },
      ];
    },
    premiumIndex: async () => [
      { symbol: 'LOWVOLUSDT', markPrice: '10', indexPrice: '10', estimatedSettlePrice: '0', lastFundingRate: '0.0001', nextFundingTime: 0, interestRate: '0', time: 0 },
      { symbol: 'BTCUSDT', markPrice: '70000', indexPrice: '70000', estimatedSettlePrice: '0', lastFundingRate: '0.0002', nextFundingTime: 0, interestRate: '0', time: 0 },
    ],
    klines: async () => makeKlines(10, 0.5),
    fetchClosedKlines: async () => makeKlines(10, 0.5),
    openInterest: async () => null,
    openInterestHist: async (sym) => [
      { symbol: sym, sumOpenInterest: '100', sumOpenInterestValue: '1000', timestamp: 1 },
      { symbol: sym, sumOpenInterest: sym === 'BTCUSDT' ? '120' : '110', sumOpenInterestValue: '1200', timestamp: 2 },
    ],
    takerBuySellVolume: async () => [],
    longShortRatio: async () => [],
  };

  const service = new MarketDataService(market, makeRegistry(['LOWVOLUSDT', 'BTCUSDT']));

  /* 第 1 次 ticker24h 失败：返回空，但绝对不能写入 20s 缓存 */
  const failedOverview = await service.getUniverseOverview();
  assert.equal(failedOverview.length, 0);
  assert.equal(tickerCalls, 1);

  /* 第 2 次恢复正常：立即重新拉取而不是命中 20s 空缓存 */
  tickerFail = false;
  const recoveredOverview = await service.getUniverseOverview();
  assert.equal(tickerCalls, 2, '上次失败不得被缓存 20s，下一次调用须立即恢复');
  assert.equal(recoveredOverview.length, 2);

  /* symbol 规范化查询标记价 & K 线缓存 */
  const markMap = await service.markPricesOf(['btc_usdt', 'BTCUSDT']);
  assert.equal(markMap.get('btc_usdt'), 70000);
  assert.equal(markMap.get('BTCUSDT'), 70000);

  /* getOiRanking 正常返回有限数值 */
  const oiRows = await service.getOiRanking(1);
  assert.equal(oiRows.length, 1);
  assert.equal(oiRows[0]!.symbol, 'BTCUSDT');
});

test('★★★ P0：klineCache 跨 K 线周期桶边界立即失效（12:14:52 缓存绝不喂给 12:15:03 唤醒的 quant）', async () => {
  let fakeNowMs = Date.parse('2026-12-04T12:14:52.000Z');
  let fetchCalls = 0;

  const market = {
    serverNowMs: () => fakeNowMs,
    ticker24h: async () => [],
    premiumIndex: async () => [],
    klines: async (_s: string, _tf: unknown, limit?: number) => makeKlines(limit ?? 30, 0.55),
    fetchClosedKlines: async (_s: string, _tf: unknown, limit?: number) => {
      fetchCalls += 1;
      const bars = makeKlines(limit ?? 30, 0.55);
      // 标记批次号便于断言拿到的是新桶数据
      bars[bars.length - 1]!.close = 100 + fetchCalls;
      return bars;
    },
    openInterest: async () => null,
    openInterestHist: async () => [],
    takerBuySellVolume: async () => [],
    longShortRatio: async () => [],
  } as unknown as MarketPort;

  const service = new MarketDataService(market, makeRegistry(['BTCUSDT']));

  // 1) 12:14:52 拉取 15m:96
  const preClose = await service.getKlines('BTCUSDT', '15m', 96);
  assert.equal(fetchCalls, 1);
  assert.equal(preClose[preClose.length - 1]!.close, 101);

  // 2) 12:14:58（同一 15m 桶、仅隔 6s）：应命中缓存与更小切片复用
  fakeNowMs = Date.parse('2026-12-04T12:14:58.000Z');
  const sameBucketSlice = await service.getKlines('BTCUSDT', '15m', 60);
  assert.equal(fetchCalls, 1, '同一 15m 桶 15s 内必须复用切片缓存');
  assert.equal(sameBucketSlice[sameBucketSlice.length - 1]!.close, 101);

  // 3) 12:15:03（仅隔 11s < 15s TTL，但已跨过 12:15:00 15m 桶边界！）：精确 key 与切片都必须重新拉取
  fakeNowMs = Date.parse('2026-12-04T12:15:03.000Z');
  const postCloseSlice = await service.getKlines('BTCUSDT', '15m', 60);
  assert.equal(fetchCalls, 2, '跨过 15m 整点后切片复用不得命中 12:14:52 旧桶缓存');
  assert.equal(postCloseSlice[postCloseSlice.length - 1]!.close, 102);

  const postCloseExact = await service.getKlines('BTCUSDT', '15m', 96);
  assert.equal(fetchCalls, 3, '跨过 15m 整点后精确 key 不得命中 12:14:52 旧桶缓存');
  assert.equal(postCloseExact[postCloseExact.length - 1]!.close, 103);

  // 4) 12:15:10（同一新桶内 7s 后）：精确 key 60 命中 102，更大切片 80 复用 96（103），零额外请求
  fakeNowMs = Date.parse('2026-12-04T12:15:10.000Z');
  const reusedExact60 = await service.getKlines('BTCUSDT', '15m', 60);
  assert.equal(fetchCalls, 3, '新桶内 15s 精确 key 应命中缓存');
  assert.equal(reusedExact60[reusedExact60.length - 1]!.close, 102);

  const reusedSlice80 = await service.getKlines('BTCUSDT', '15m', 80);
  assert.equal(fetchCalls, 3, '新桶内 15s 请求 80 根应切片复用 96 根新缓存');
  assert.equal(reusedSlice80[reusedSlice80.length - 1]!.close, 103);

  // 5) 12:15:10 超过整点 5s 后拉取的 15m 闭合 K 线在同桶 2 分钟内（12:16:30）跨机器人/异动雷达仍直接复用，零重复请求
  fakeNowMs = Date.parse('2026-12-04T12:15:10.000Z');
  await service.getKlines('BTCUSDT', '15m', 96);
  // 12:15:03 落在整点 5s 内，TTL 保持 15s；过了 12:15:20 重新拉取进入稳态缓存
  fakeNowMs = Date.parse('2026-12-04T12:15:20.000Z');
  await service.getKlines('BTCUSDT', '15m', 96);
  const afterSteady = fetchCalls;
  fakeNowMs = Date.parse('2026-12-04T12:17:00.000Z');
  await service.getKlines('BTCUSDT', '15m', 96);
  assert.equal(fetchCalls, afterSteady, '同 15m 桶内稳态闭合 K 线在 3 分钟内必须跨机器复用');
  // 跨过 12:30:00 新桶边界仍必须立刻失效重拉
  fakeNowMs = Date.parse('2026-12-04T12:30:02.000Z');
  await service.getKlines('BTCUSDT', '15m', 96);
  assert.equal(fetchCalls, afterSteady + 1, '跨新 15m 桶边界必须立刻失效重拉');
});
