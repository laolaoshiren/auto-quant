import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import type { Kline } from '@aq/shared';

import {
  BinanceRest,
  getSharedIpRateGovernor,
  resetSharedIpRateGovernorForTest,
  SHARED_IP_MAX_IN_FLIGHT,
  SHARED_IP_TRADING_FAST_LANE_SLOTS,
} from '../binance/rest.js';
import type { BinanceWsOrderTradeEvent } from '../binance/types.js';
import type { GateContractRegistry } from '../gate/account.js';
import { clearGateBookTickerCacheForTest, GateMarket } from '../gate/market.js';
import type { MarketPort } from '../market/port.js';
import {
  clearV4MarketCacheForTest,
  computeNext1hCacheExpiryMs,
  fetch1hKlinesShared,
  fetch4hKlinesShared,
  mergeKlineRingBuffer,
  V4_KLINE_INCREMENTAL_LIMIT,
  V4_KLINE_RING_MAX_BARS,
} from '../v4/marketDataCache.js';
import {
  getSharedMarketStreams,
  isSharedMarketStreamsDisabled,
  MARK_HISTORY_RING_CAPACITY,
  MAX_TARGETED_BOOK_TICKER_STREAMS,
  OrderFillBus,
  resetSharedMarketStreamsForTest,
  SharedMarketStreams,
} from './sharedMarketStreams.js';

afterEach(() => {
  resetSharedMarketStreamsForTest();
  resetSharedIpRateGovernorForTest();
  clearV4MarketCacheForTest();
  clearGateBookTickerCacheForTest();
});

function makeOrderTradeEvent(
  overrides: Partial<BinanceWsOrderTradeEvent['o']> & {
    s: string;
    c: string;
    i: string | number;
    X: BinanceWsOrderTradeEvent['o']['X'];
  },
): BinanceWsOrderTradeEvent {
  return {
    e: 'ORDER_TRADE_UPDATE',
    E: Date.now(),
    T: Date.now(),
    o: {
      s: overrides.s,
      c: overrides.c,
      S: overrides.S ?? 'BUY',
      o: overrides.o ?? 'LIMIT',
      f: overrides.f ?? 'GTX',
      q: overrides.q ?? '1',
      p: overrides.p ?? '100',
      ap: overrides.ap ?? '100',
      sp: '0',
      x: overrides.x ?? (overrides.X === 'FILLED' ? 'TRADE' : overrides.X),
      X: overrides.X,
      i: overrides.i,
      l: overrides.l ?? (overrides.X === 'FILLED' ? overrides.q ?? '1' : '0'),
      z: overrides.z ?? (overrides.X === 'FILLED' ? overrides.q ?? '1' : '0'),
      L: overrides.L ?? '100',
      n: overrides.n ?? '0',
      N: overrides.N ?? 'USDT',
      T: Date.now(),
      t: overrides.t ?? '100001',
      b: '0',
      a: '0',
      m: overrides.m ?? true,
      R: false,
      wt: 'MARK_PRICE',
      ot: 'LIMIT',
      ps: 'BOTH',
      cp: false,
      AP: '0',
      cr: '0',
      rp: '0',
      pP: false,
      si: 0,
      ss: 0,
      V: 'NONE',
      pm: 'NONE',
      gtd: 0,
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  1. SharedMarketStreams: env guard, !markPrice@arr@1s, ref-counted BBO     */
/* -------------------------------------------------------------------------- */

test('★★★ SharedMarketStreams 在单测/离线环境下绝不建立外连 WS，且支持离线注入标记价与资金费缓存', async () => {
  assert.equal(isSharedMarketStreamsDisabled({ NODE_TEST_CONTEXT: 'child-v8' }), true);
  assert.equal(isSharedMarketStreamsDisabled({ NODE_ENV: 'test' }), true);
  assert.equal(isSharedMarketStreamsDisabled({ AQ_DISABLE_PUBLIC_DERIVATIVES_FETCH: 'true' }), true);
  assert.equal(isSharedMarketStreamsDisabled({}), false);

  const streams = getSharedMarketStreams();
  // 在 NODE_TEST_CONTEXT 下 start() 必须是零副作用空操作
  await streams.start();
  assert.equal(streams.getStatus().running, false);
  assert.equal(streams.getStatus().markStreamState, 'idle');

  const t0 = 1_700_000_000_000;
  streams.ingestMarkPriceBatch(
    [
      {
        e: 'markPriceUpdate',
        E: t0,
        s: 'BTCUSDT',
        p: '95000.5',
        i: '94995.0',
        P: '95000.0',
        r: '0.00015',
        T: t0 + 3_600_000,
      },
      {
        e: 'markPriceUpdate',
        E: t0,
        s: 'SOLUSDT',
        p: '185.25',
        r: '-0.0004',
        T: t0 + 3_600_000,
      },
    ],
    t0,
  );

  const btc = streams.getMarkInfo('btcusdt', 5_000, t0 + 1_000);
  assert.ok(btc);
  assert.equal(btc.markPrice, 95000.5);
  assert.equal(btc.indexPrice, 94995);
  assert.equal(btc.nextFundingRate, 0.00015);
  assert.equal(btc.nextFundingTime, t0 + 3_600_000);

  // 超过 maxAgeMs 后返回 null（防止陈旧标记价）
  assert.equal(streams.getMarkInfo('BTCUSDT', 5_000, t0 + 5_001), null);
  assert.equal(streams.getAllMarkInfos(5_000, t0 + 2_000).length, 2);

  resetSharedMarketStreamsForTest();
  assert.equal(streams.getMarkInfo('BTCUSDT', 5_000, t0 + 1_000), null);
});

test('★★★ SharedMarketStreams 定向 @bookTicker 引用计数管理严格封顶 <= 65 且推送实时回调', () => {
  const streams = new SharedMarketStreams();

  const symsA = Array.from({ length: 40 }, (_, i) => `COIN${i}USDT`);
  const symsB = Array.from({ length: 40 }, (_, i) => `COIN${i + 30}USDT`); // 10 重叠 + 30 新标的（合计 70 > 65）

  const gotA = streams.acquireBookTickers('bot-1', symsA);
  assert.equal(gotA.length, 40);
  assert.equal(streams.getSubscribedBookTickerSymbols().length, 40);

  const gotB = streams.acquireBookTickers('bot-2', symsB);
  // 10 个已存在重叠标的 + 仅 25 个新标的 = 35 个（全局严格封顶 65！）
  assert.equal(streams.getSubscribedBookTickerSymbols().length, MAX_TARGETED_BOOK_TICKER_STREAMS);
  assert.equal(gotB.length, 35);

  // 释放 bot-1：与 bot-2 共享的 10 个标的不应被退订，独享的 30 个应退订 -> 剩余 35 个
  streams.releaseBookTickers('bot-1');
  assert.equal(streams.getSubscribedBookTickerSymbols().length, 35);
  assert.ok(streams.getSubscribedBookTickerSymbols().includes('COIN35USDT'));
  assert.ok(!streams.getSubscribedBookTickerSymbols().includes('COIN0USDT'));

  // 释放 bot-2：归零
  streams.releaseBookTickers('bot-2');
  assert.equal(streams.getSubscribedBookTickerSymbols().length, 0);

  // 校验 ingestBookTicker + getBookTicker + 实时监听推送
  const pushed: number[] = [];
  const unsub = streams.onBookTickerUpdate('SOLUSDT', (snap) => pushed.push(snap.bidPrice));
  const t0 = 1_700_000_000_000;
  const snap = streams.ingestBookTicker(
    { s: 'SOLUSDT', b: '150.10', B: '220', a: '150.12', A: '180', T: t0 },
    t0,
  );
  assert.ok(snap);
  assert.equal(snap.bidPrice, 150.1);
  assert.equal(snap.askPrice, 150.12);
  assert.equal(snap.bidQty, 220);
  assert.equal(snap.askQty, 180);
  assert.deepEqual(pushed, [150.1]);
  assert.equal(streams.getBookTicker('SOLUSDT', 5_000, t0 + 1_000)?.askPrice, 150.12);
  assert.equal(streams.getBookTicker('SOLUSDT', 5_000, t0 + 6_000), null);
  unsub();
});

/* -------------------------------------------------------------------------- */
/*  2. OrderFillBus: <50ms wakeup, race cache, AbortSignal, settlement fee    */
/* -------------------------------------------------------------------------- */

test('★★★ OrderFillBus 亚 50ms 终态唤醒、先到缓存抗竞态、AbortSignal 瞬醒与 isSettlementAsset 手续费隔离', async () => {
  const bus = new OrderFillBus();

  // Case 1: 异步唤醒延迟 < 50ms，且跨 traderId 严格隔离
  const tStart = Date.now();
  const waitP = bus.waitForOrderTerminal(7, 'cid-live-1', 5_000);
  // 不同 traderId 的同 clientOrderId 不得误唤醒
  bus.publishOrderUpdate(
    99,
    makeOrderTradeEvent({ s: 'SOLUSDT', c: 'cid-live-1', i: '8888', X: 'FILLED', q: '2', z: '2' }),
  );
  setTimeout(() => {
    // 先推一条部分成交（USDT 结算资产）
    bus.publishOrderUpdate(
      7,
      makeOrderTradeEvent({
        s: 'SOLUSDT',
        c: 'cid-live-1',
        i: '9999000000000000001',
        x: 'TRADE',
        X: 'PARTIALLY_FILLED',
        q: '2',
        l: '1',
        z: '1',
        ap: '100',
        n: '0.02',
        N: 'USDT',
        t: '7001',
      }),
    );
    // 重复同一 tradeId 绝不重复累加手续费
    bus.publishOrderUpdate(
      7,
      makeOrderTradeEvent({
        s: 'SOLUSDT',
        c: 'cid-live-1',
        i: '9999000000000000001',
        x: 'TRADE',
        X: 'PARTIALLY_FILLED',
        q: '2',
        l: '1',
        z: '1',
        ap: '100',
        n: '0.02',
        N: 'USDT',
        t: '7001',
      }),
    );
    // 第二笔成交完成全成（USDT 结算资产）
    bus.publishOrderUpdate(
      7,
      makeOrderTradeEvent({
        s: 'SOLUSDT',
        c: 'cid-live-1',
        i: '9999000000000000001',
        x: 'TRADE',
        X: 'FILLED',
        q: '2',
        l: '1',
        z: '2',
        ap: '100',
        n: '0.02',
        N: 'USDT',
        t: '7002',
      }),
    );
  }, 5);

  const res = await waitP;
  const elapsed = Date.now() - tStart;
  assert.ok(res);
  assert.ok(elapsed < 100, `WS 唤醒应极速完成，实际 ${elapsed}ms`);
  assert.equal(res.status, 'FILLED');
  assert.equal(res.orderId, '9999000000000000001');
  assert.equal(res.executedQty, 2);
  assert.ok(Math.abs(res.settlementCommission - 0.04) < 1e-9, 'USDT 手续费应精确累加且去重');
  assert.equal(res.hasForeignCommission, false);

  // Case 2: 非结算资产（BNB）严禁混入 settlementCommission
  bus.publishOrderUpdate(
    7,
    makeOrderTradeEvent({
      s: 'BTCUSDT',
      c: 'cid-bnb-1',
      i: '5555',
      x: 'TRADE',
      X: 'FILLED',
      q: '0.01',
      l: '0.01',
      z: '0.01',
      ap: '90000',
      n: '0.0003',
      N: 'BNB',
      t: '7009',
    }),
  );
  // WS 先于 waitForOrderTerminal 到达时应立刻命中终态缓存
  const preArrived = await bus.waitForOrderTerminal(7, 'cid-bnb-1', 5_000);
  assert.ok(preArrived);
  assert.equal(preArrived.settlementCommission, 0, 'BNB 绝不可混入 USDT settlementCommission');
  assert.equal(preArrived.hasForeignCommission, true);
  assert.ok(Math.abs((preArrived.foreignCommissions.BNB ?? 0) - 0.0003) < 1e-9);

  // Case 3: AbortSignal 瞬时唤醒
  const ac = new AbortController();
  const tAbortStart = Date.now();
  const abortWait = bus.waitForOrderTerminal(7, 'cid-never-fills', 10_000, ac.signal);
  setTimeout(() => ac.abort(), 5);
  const abortedRes = await abortWait;
  assert.equal(abortedRes, null);
  assert.ok(Date.now() - tAbortStart < 200);

  // Case 4: managed order 标记生命周期
  bus.markOrderManaged(7, '9999000000000000001', 'cid-live-1');
  assert.equal(bus.isOrderManaged(7, '9999000000000000001'), true);
  assert.equal(bus.isOrderManaged(7, 'cid-live-1'), true);
  assert.equal(bus.isOrderManaged(8, 'cid-live-1'), false);
  bus.unmarkOrderManaged(7, '9999000000000000001', 'cid-live-1');
  assert.equal(bus.isOrderManaged(7, 'cid-live-1'), false);
});

/* -------------------------------------------------------------------------- */
/*  3. SharedIpRateGovernor: IP-wide 12 cap + 4 fast-lane trading slots       */
/* -------------------------------------------------------------------------- */

test('★★★ SharedIpRateGovernor 跨多实例按 baseUrl 共享权重与 12 并发上限（保留 4 路交易快车道）', async () => {
  resetSharedIpRateGovernorForTest();
  const originalFetch = globalThis.fetch;
  const deferred: Array<{ url: string; resolve: (r: Response) => void }> = [];

  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    return new Promise<Response>((resolve) => {
      deferred.push({ url, resolve });
    });
  }) as typeof globalThis.fetch;

  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
  };

  try {
    const bot1 = new BinanceRest({
      environment: 'production',
      apiKey: 'k1',
      apiSecret: 's1',
      maxInFlight: 6,
      useSharedGovernor: true,
    });
    const bot2 = new BinanceRest({
      environment: 'production',
      apiKey: 'k2',
      apiSecret: 's2',
      maxInFlight: 6,
      useSharedGovernor: true,
    });
    const bot3 = new BinanceRest({
      environment: 'production',
      apiKey: 'k3',
      apiSecret: 's3',
      maxInFlight: 6,
      useSharedGovernor: true,
    });
    const demoBot = new BinanceRest({
      environment: 'demo',
      maxInFlight: 6,
      useSharedGovernor: true,
    });

    const gov = getSharedIpRateGovernor(bot1.baseUrl);
    assert.equal(gov.maxInFlight, SHARED_IP_MAX_IN_FLIGHT);
    assert.equal(gov.fastLaneSlots, SHARED_IP_TRADING_FAST_LANE_SLOTS);
    assert.equal(gov.maxBackgroundInFlight, 8);

    // 3 台生产机器人并发扇出 12 个后台行情请求：全 IP 后台请求必须被限制在 8 路，预留 4 路快车道！
    const bgCalls = [
      ...Array.from({ length: 4 }, (_, i) => bot1.publicGet(`/fapi/v1/klines?b=1&i=${i}`)),
      ...Array.from({ length: 4 }, (_, i) => bot2.publicGet(`/fapi/v1/klines?b=2&i=${i}`)),
      ...Array.from({ length: 4 }, (_, i) => bot3.publicGet(`/fapi/v1/klines?b=3&i=${i}`)),
    ];
    await settle();

    assert.equal(gov.backgroundInFlightCount, 8, '后台行情请求最多只能占 8 路（12 - 4 快车道）');
    assert.equal(gov.inFlightCount, 8);
    assert.equal(deferred.length, 8);

    // 在 4 个后台行情排队的情况下，高优先级下单/撤单请求必须立刻占满 4 路交易快车道发出！
    const priorityCalls = [
      bot1.signedRequest('POST', '/fapi/v1/order', { symbol: 'BTCUSDT' }),
      bot2.signedRequest('DELETE', '/fapi/v1/order', { symbol: 'ETHUSDT' }),
      bot3.signedRequest('POST', '/fapi/v1/algoOrder', { symbol: 'SOLUSDT' }),
      bot3.signedRequest('GET', '/fapi/v1/order', { symbol: 'SOLUSDT' }),
    ];
    await settle();

    assert.equal(gov.priorityInFlightCount, 4, '4 路交易快车道必须零延迟放行');
    assert.equal(gov.inFlightCount, 12, '总并发封顶 12');
    assert.equal(deferred.length, 12);

    // 返回携带权重的响应头：bot1 收到的权重必须立即同步到同 baseUrl 的 bot2 / bot3，但绝不串到 demoBot
    const first = deferred.shift()!;
    first.resolve(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'x-mbx-used-weight-1m': '1234' },
      }),
    );
    await settle();

    assert.equal(bot1.usedWeight1m, 1234);
    assert.equal(bot2.usedWeight1m, 1234, '同 baseUrl 实例必须共享 usedWeight1m');
    assert.equal(bot3.usedWeight1m, 1234);
    assert.equal(demoBot.usedWeight1m, 0, '不同 baseUrl（demo）必须完全隔离');

    // 放行全部挂起请求，校验所有槽位清零
    while (deferred.length > 0) {
      const batch = deferred.splice(0, deferred.length);
      for (const item of batch) {
        item.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      await settle();
    }
    await Promise.all([...bgCalls, ...priorityCalls]);
    assert.equal(gov.inFlightCount, 0);
    assert.equal(gov.backgroundInFlightCount, 0);
    assert.equal(gov.priorityInFlightCount, 0);
    assert.equal(bot1.inFlightCount, 0);
    assert.equal(bot2.inFlightCount, 0);
    assert.equal(bot3.inFlightCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* -------------------------------------------------------------------------- */
/*  4. Incremental Kline Ring-Buffer (marketDataCache.ts) + Gate singleflight */
/* -------------------------------------------------------------------------- */

function makeSeries(startOpenMs: number, intervalMs: number, count: number, baseClose = 100): Kline[] {
  return Array.from({ length: count }, (_, idx) => {
    const openTime = startOpenMs + idx * intervalMs;
    const close = baseClose + idx * 0.1;
    return {
      openTime,
      open: close - 0.05,
      high: close + 0.1,
      low: close - 0.1,
      close,
      volume: 1000,
      closeTime: openTime + intervalMs - 1,
      quoteVolume: 100_000,
      trades: 50,
      takerBuyBase: 500,
      takerBuyQuote: 50_000,
    };
  });
}

test('★★★ marketDataCache 增量 limit=10 环形缓冲（-50% REST 权重）、缺口>=8 冷重拉与 1h 共享缓存隔离', async () => {
  clearV4MarketCacheForTest();
  const FOUR_H = 4 * 3_600_000;
  const ONE_H = 3_600_000;
  const base4h = Math.floor(Date.parse('2026-12-01T00:00:00Z') / FOUR_H) * FOUR_H;

  // 验证纯函数 mergeKlineRingBuffer 去重、升序与截断上限
  const ringA = makeSeries(base4h, FOUR_H, 415);
  const ringB = makeSeries(base4h + 410 * FOUR_H, FOUR_H, 15, 200);
  const merged = mergeKlineRingBuffer(ringA, ringB, V4_KLINE_RING_MAX_BARS);
  assert.equal(merged.length, V4_KLINE_RING_MAX_BARS);
  assert.equal(merged[merged.length - 1]!.close, ringB[ringB.length - 1]!.close);

  const calls: Array<{ interval: string; limit: number }> = [];
  const all4h = makeSeries(base4h, FOUR_H, 410);
  const all1h = makeSeries(base4h, ONE_H, 410);

  const market = {
    klines: async () => [],
    fetchClosedKlines: async (_sym: string, interval: string, limit = 100): Promise<Kline[]> => {
      calls.push({ interval, limit });
      const src = interval === '1h' ? all1h : all4h;
      return src.slice(-limit);
    },
    ticker24h: async () => [],
    premiumIndex: async () => [],
    openInterest: async () => null,
    openInterestHist: async () => [],
    takerBuySellVolume: async () => [],
    longShortRatio: async () => [],
  } as unknown as MarketPort;

  // 1) 冷加载 4h limit=390（返回前 390 根）
  const tCold = all4h[389]!.closeTime + 20_000;
  const coldAll = all4h.slice(0, 390);
  let sliceEnd4h = 390;
  const stepMarket = {
    ...market,
    fetchClosedKlines: async (_sym: string, interval: string, limit = 100): Promise<Kline[]> => {
      calls.push({ interval, limit });
      if (interval === '1h') return all1h.slice(0, 395).slice(-limit);
      return all4h.slice(0, sliceEnd4h).slice(-limit);
    },
  } as unknown as MarketPort;

  const first = await fetch4hKlinesShared(stepMarket, 'binance', 'BTCUSDT', {
    nowMs: tCold,
    limit: 390,
    forceCacheInTest: true,
  });
  assert.equal(first.length, 390);
  assert.equal(first[0]!.openTime, coldAll[0]!.openTime);
  assert.deepEqual(calls[0], { interval: '4h', limit: 390 });

  // 2) 缓存未过期命中（0 REST）
  const cached = await fetch4hKlinesShared(stepMarket, 'binance', 'BTCUSDT', {
    nowMs: tCold + 60_000,
    limit: 390,
    forceCacheInTest: true,
  });
  assert.equal(cached.length, 390);
  assert.equal(calls.length, 1);

  // 3) 跨过 2 根 4h K 线（gap=2 < 8）：必须走 limit=10 增量刷新并无损拼出最新 390 根！
  sliceEnd4h = 392;
  const tWarm = all4h[391]!.closeTime + 20_000;
  const inc = await fetch4hKlinesShared(stepMarket, 'binance', 'BTCUSDT', {
    nowMs: tWarm,
    limit: 390,
    forceCacheInTest: true,
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { interval: '4h', limit: V4_KLINE_INCREMENTAL_LIMIT });
  assert.equal(inc.length, 390);
  assert.equal(inc[inc.length - 1]!.openTime, all4h[391]!.openTime);

  // 4) 跨过 10 根 4h K 线（gap=10 >= 8）：安全退回冷加载 limit=390
  sliceEnd4h = 402;
  const tFar = all4h[401]!.closeTime + 20_000;
  const refetched = await fetch4hKlinesShared(stepMarket, 'binance', 'BTCUSDT', {
    nowMs: tFar,
    limit: 390,
    forceCacheInTest: true,
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], { interval: '4h', limit: 390 });
  assert.equal(refetched[refetched.length - 1]!.openTime, all4h[401]!.openTime);

  // 5) 交易所隔离：gate 绝不命中 binance 缓存
  await fetch4hKlinesShared(stepMarket, 'gate', 'BTCUSDT', {
    nowMs: tFar + 10_000,
    limit: 390,
    forceCacheInTest: true,
  });
  assert.equal(calls.length, 4);

  // 6) NODE_TEST_CONTEXT 默认绕过缓存（不传 forceCacheInTest）
  await fetch4hKlinesShared(stepMarket, 'binance', 'BTCUSDT', {
    nowMs: tFar + 10_000,
    limit: 390,
  });
  assert.equal(calls.length, 5);

  // 7) 1h 共享缓存 + 边界对齐 TTL
  const t1h = Date.parse('2026-12-01T10:05:00Z');
  const exp1h = computeNext1hCacheExpiryMs(t1h);
  assert.equal(exp1h, t1h + 45 * 60_000, '距整点 > 45m 时应封顶 45m');
  const t1hLate = Date.parse('2026-12-01T10:40:00Z');
  assert.equal(computeNext1hCacheExpiryMs(t1hLate), Date.parse('2026-12-01T11:00:15Z'));

  const bars1h = await fetch1hKlinesShared(stepMarket, 'binance', 'ETHUSDT', {
    nowMs: all1h[394]!.closeTime + 20_000,
    limit: 390,
    forceCacheInTest: true,
  });
  assert.equal(bars1h.length, 390);
});

test('★★★ GateMarket.bookTicker 1.5s 短期单飞并发去重与 bypassCache 强制刷新', async () => {
  let calls = 0;
  let clock = 5_000_000;
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const fakeGateRest = {
    serverNowMs: () => clock,
    publicGet: async () => {
      calls += 1;
      if (calls === 1) await gate;
      return {
        bids: [{ p: String(100 + calls), s: 50 }],
        asks: [{ p: String(100.1 + calls), s: 60 }],
      };
    },
  };
  const gMarket = new GateMarket(fakeGateRest as never, {} as GateContractRegistry);

  // 并发 3 次同标的 bookTicker -> 必须单飞去重为 1 次 REST
  const p1 = gMarket.bookTicker('SOLUSDT');
  const p2 = gMarket.bookTicker('solusdt');
  const p3 = gMarket.bookTicker('SOLUSDT');
  releaseFirst();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(calls, 1);
  assert.deepEqual(r1, r2);
  assert.deepEqual(r2, r3);
  assert.equal(r1?.bidPrice, 101);

  // 1.5s 内命中缓存
  clock += 1_000;
  assert.equal((await gMarket.bookTicker('SOLUSDT'))?.bidPrice, 101);
  assert.equal(calls, 1);

  // bypassCache 强制刷新（供 -5022 获取最新盘口）
  const bypassed = await gMarket.bookTicker('SOLUSDT', { bypassCache: true });
  assert.equal(calls, 2);
  assert.equal(bypassed?.bidPrice, 102);

  // 超过 1.5s TTL 自动过期重拉
  clock += 1_600;
  const expired = await gMarket.bookTicker('SOLUSDT');
  assert.equal(calls, 3);
  assert.equal(expired?.bidPrice, 103);
});

test('★★★ SharedMarketStreams 1s 标记价极值水位环形缓冲：毫秒级精确过滤、超容量回卷与过期保护', () => {
  const streams = new SharedMarketStreams();
  const t0 = 1_750_000_000_000;

  // 写入 > MARK_HISTORY_RING_CAPACITY 帧验证循环覆盖零溢出，中间在 t0 + 100s 注入瞬时插针 1.685
  for (let i = 0; i < MARK_HISTORY_RING_CAPACITY + 25; i += 1) {
    const px = i === 100 ? 1.685 : i === 105 ? 1.612 : 1.64;
    streams.ingestMarkPriceBatch([{ s: 'RIVERUSDT', p: String(px) }], t0 + i * 1_000);
  }
  const latestT = t0 + (MARK_HISTORY_RING_CAPACITY + 24) * 1_000;

  // 包含 t0+100s 针尖的 30s 窗口必须捕获 maxMark=1.685 与 minMark=1.612
  const withSpike = streams.getMarkRangeSince('RIVERUSDT', t0 + 95_000, 15_000, latestT);
  assert.ok(withSpike);
  assert.equal(withSpike.maxMark, 1.685);
  assert.equal(withSpike.minMark, 1.612);
  assert.equal(withSpike.lastMark, 1.64);
  assert.equal(withSpike.samples, 20);

  // 起点设在针尖之后（t0+101s）：严禁被建仓前的旧针尖 1.685 误触发
  const afterSpike = streams.getMarkRangeSince('RIVERUSDT', t0 + 101_000, 15_000, latestT);
  assert.ok(afterSpike);
  assert.equal(afterSpike.maxMark, 1.64);
  assert.equal(afterSpike.minMark, 1.612);

  // 最新样本超过 maxAgeMs 时返回 null
  assert.equal(streams.getMarkRangeSince('RIVERUSDT', t0 + 95_000, 15_000, latestT + 16_000), null);
});

test('★★★ SharedMarketStreams 稳态零分配原地更新与 O(1) onMarkPriceUpdate 实时推送', () => {
  const streams = new SharedMarketStreams();
  const t0 = 1_760_000_000_000;
  const receivedBefore: number[] = [];
  const receivedAfter: number[] = [];

  // 帧前订阅：首帧到达即刻收到推送
  const unsubEarly = streams.onMarkPriceUpdate('btcusdt', (info) => {
    receivedBefore.push(info.markPrice);
  });

  streams.ingestMarkPriceBatch(
    [{ s: 'BTCUSDT', p: '90000', i: '90010', r: '0.0001', T: t0 + 3_600_000, E: t0 }],
    t0,
  );
  const firstRef = streams.getMarkInfo('BTCUSDT', 10_000, t0);
  assert.ok(firstRef);
  assert.equal(firstRef.markPrice, 90000);
  assert.deepEqual(receivedBefore, [90000]);

  // 帧后订阅：复用已有 slot 挂载回调
  const unsubLate = streams.onMarkPriceUpdate('BTCUSDT', (info) => {
    receivedAfter.push(info.markPrice);
  });

  // 后续帧必须原地更新同一 MarkPriceInfo 实例（零堆分配）且同步触发两路回调
  streams.ingestMarkPriceBatch(
    [{ s: 'BTCUSDT', p: '91234.5', i: '91240', r: '-0.0002', T: t0 + 3_600_000, E: t0 + 1_000 }],
    t0 + 1_000,
  );
  const secondRef = streams.getMarkInfo('BTCUSDT', 10_000, t0 + 1_000);
  assert.equal(secondRef, firstRef, '稳态标记价帧必须原地更新对象，消除每秒 500 次堆分配');
  assert.equal(secondRef?.markPrice, 91234.5);
  assert.equal(secondRef?.lastFundingRate, -0.0002);
  assert.deepEqual(receivedBefore, [90000, 91234.5]);
  assert.deepEqual(receivedAfter, [91234.5]);

  // 退订后不得再收到推送
  unsubEarly();
  unsubLate();
  streams.ingestMarkPriceBatch([{ s: 'BTCUSDT', p: '92000', E: t0 + 2_000 }], t0 + 2_000);
  assert.deepEqual(receivedBefore, [90000, 91234.5]);
  assert.deepEqual(receivedAfter, [91234.5]);
});
