import assert from 'node:assert/strict';
import test from 'node:test';

import {
  OI_SURGE_MAX_WEIGHT_PER_MINUTE,
  OiSurgePoller,
  OiSurgeTracker,
  type OiSurgeFetchFn,
} from './oiSurge.js';

const BASE_MS = Date.UTC(2026, 11, 10, 12, 0, 0);

test('★ OiSurgeTracker：按合约张数计算 15m/1h OI 增幅，过滤稳定币/非加密/过期样本与低波动标的', () => {
  const tracker = new OiSurgeTracker();

  // SOLUSDT：15m +6%（1000 -> 1060），1h +12%（946.4 -> 1060）
  tracker.ingestSample('SOLUSDT', 946.4, BASE_MS - 60 * 60_000, 120);
  tracker.ingestSample('SOLUSDT', 1000, BASE_MS - 15 * 60_000, 150);
  tracker.ingestSample('SOLUSDT', 1060, BASE_MS, 100); // 价格暴跌，但张数增仓 → 必须按张数算真增仓！

  // ETHUSDT：仅 15m +4%
  tracker.ingestSample('ETHUSDT', 5000, BASE_MS - 15 * 60_000, 3000);
  tracker.ingestSample('ETHUSDT', 5200, BASE_MS, 3050);

  // FLATUSDT：OI 增幅 0.5%（未达阈值）
  tracker.ingestSample('FLATUSDT', 1000, BASE_MS - 60 * 60_000, 10);
  tracker.ingestSample('FLATUSDT', 1003, BASE_MS - 15 * 60_000, 10);
  tracker.ingestSample('FLATUSDT', 1005, BASE_MS, 10);

  // STALEUSDT：20 分钟未更新（超 15m 新鲜窗 → 过滤）
  tracker.ingestSample('STALEUSDT', 1000, BASE_MS - 80 * 60_000, 10);
  tracker.ingestSample('STALEUSDT', 1300, BASE_MS - 20 * 60_000, 10);

  // 非加密 / 稳定币 → 忽略
  tracker.ingestSample('NVDAUSDT', 1000, BASE_MS - 15 * 60_000, 140);
  tracker.ingestSample('NVDAUSDT', 1500, BASE_MS, 140);
  tracker.ingestSample('USDCUSDT', 1000, BASE_MS - 15 * 60_000, 1);
  tracker.ingestSample('USDCUSDT', 2000, BASE_MS, 1);

  const signals = tracker.getTopSurgeSignals({
    limit: 5,
    minSurge15mPct: 3.0,
    minSurge1hPct: 6.0,
    nowMs: BASE_MS,
  });
  assert.deepEqual(
    signals.map((s) => s.symbol),
    ['SOLUSDT', 'ETHUSDT'],
  );
  assert.equal(signals[0]!.surge15mPct, 6);
  assert.equal(signals[0]!.surge1hPct, 12);
  assert.equal(signals[0]!.oiUsd, 106_000);
  assert.equal(signals[1]!.surge15mPct, 4);
  assert.equal(signals[1]!.surge1hPct, null);

  assert.deepEqual(
    tracker.getTopSurgeSymbols({ limit: 1, minSurge15mPct: 3.0, minSurge1hPct: 6.0, nowMs: BASE_MS }),
    ['SOLUSDT'],
  );
});

test('★ OiSurgePoller：严格仅调 /fapi/v1/openInterest（禁 openInterestHist）、硬限速 ≤ 25 weight/min、宇宙上限 100 与 Fail-Open', async () => {
  let fakeNow = BASE_MS;
  const calledUrls: string[] = [];
  let shouldFail = false;

  const mockFetch: OiSurgeFetchFn = async (url) => {
    calledUrls.push(url);
    if (shouldFail) throw new Error('network down');
    const sym = new URL(url).searchParams.get('symbol') ?? 'BTCUSDT';
    return {
      ok: true,
      status: 200,
      async json() {
        return { symbol: sym, openInterest: '12345.6', time: fakeNow };
      },
    };
  };

  // 故意传高于上限的 maxWeightPerMinute=99 与 maxUniverseSymbols=150，验证内部硬封顶
  const poller = new OiSurgePoller({
    fetchImpl: mockFetch,
    now: () => fakeNow,
    maxWeightPerMinute: 99,
    maxUniverseSymbols: 150,
    minQuoteVolume24h: 10_000_000,
  });

  const rows = [
    ...Array.from({ length: 120 }, (_, i) => ({
      symbol: `COIN${i}USDT`,
      quoteVolume24h: 200_000_000 - i * 1_000_000,
      price: 10,
    })),
    { symbol: 'LOWVOLUSDT', quoteVolume24h: 5_000_000, price: 1 },
    { symbol: 'USDCUSDT', quoteVolume24h: 900_000_000, price: 1 },
    { symbol: 'XAUUSDT', quoteVolume24h: 900_000_000, price: 2700 },
  ];
  poller.updateUniverse(rows);
  assert.equal(poller.getStatus().universeSize, 100, '宇宙必须过滤非加密/稳定币/低量并封顶 100');

  // 在同一分钟内尝试连发 35 次：硬限速必须截断在 25 次以内！
  let succeeded = 0;
  for (let i = 0; i < 35; i += 1) {
    fakeNow += 1_000;
    const ok = await poller.pollNext();
    if (ok) succeeded += 1;
  }
  assert.equal(succeeded, OI_SURGE_MAX_WEIGHT_PER_MINUTE);
  assert.equal(calledUrls.length, 25);
  for (const url of calledUrls) {
    assert.match(url, /\/fapi\/v1\/openInterest\?symbol=/, `必须只调低权重 openInterest 接口，实际 ${url}`);
    assert.ok(!url.includes('openInterestHist'), '严禁调用高权重 openInterestHist');
  }

  // 推进 61s 后滑动窗口释放，且模拟异常 Fail-Open 不抛错
  fakeNow += 61_000;
  shouldFail = true;
  const failedGracefully = await poller.pollNext();
  assert.equal(failedGracefully, false);
  assert.equal(poller.getStatus().lastErrorCount, 1);
  assert.ok(poller.getStatus().weightUsedLastMinute <= 25);
});

test('★ OiSurgeTracker：有界内存驱逐（≤ 120 标的 & ≤ 32 样本/标的）', () => {
  const tracker = new OiSurgeTracker();
  for (let s = 0; s < 150; s += 1) {
    const sym = `M${s}USDT`;
    for (let i = 0; i < 40; i += 1) {
      tracker.ingestSample(sym, 1000 + i, BASE_MS + s * 1000 + i * 10_000, 1);
    }
  }
  const stats = tracker.getStats();
  assert.ok(stats.trackedSymbols <= 120, `trackedSymbols 必须有界 ≤120，实际 ${stats.trackedSymbols}`);
  assert.ok(stats.totalSamples <= 120 * 32, `totalSamples 必须有界 ≤3840，实际 ${stats.totalSamples}`);
});
