import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CORE_MAJOR_SYMBOLS,
  defaultStrategyConfig,
  type Kline,
} from '@aq/shared';

import { SymbolRegistry } from '../binance/symbols.js';
import type { MarketPort } from '../market/port.js';
import type { MarketDataService } from '../market/service.js';
import { runManagedRadarCycle } from '../managed/cycle.js';
import { RadarDeltaTracker } from './deltaTracker.js';
import {
  classifySmartMoneyDivergence,
  DerivativesFlowRestClient,
  DerivativesFlowService,
  ForceOrderLiquidationTracker,
  formatDerivativesFlowLine,
  type DerivativesFlowFetchFn,
  type SymbolDerivativesFlow,
} from './derivativesFlow.js';
import type { RadarUniverseRow } from './ai500.js';

const BASE_MS = Date.UTC(2026, 10, 29, 10, 0, 0);

function makeKlines(count: number, startPrice: number, stepPct: number, intervalMs: number): Kline[] {
  const out: Kline[] = [];
  let p = startPrice;
  for (let i = 0; i < count; i += 1) {
    const open = p;
    const close = open * (1 + stepPct);
    const high = Math.max(open, close) * 1.003;
    const low = Math.min(open, close) * 0.997;
    const qv = 2_000_000 * (i === count - 1 ? 2.4 : 1);
    out.push({
      openTime: BASE_MS - (count - i) * intervalMs,
      closeTime: BASE_MS - (count - i - 1) * intervalMs - 1,
      open,
      high,
      low,
      close,
      volume: qv / close,
      quoteVolume: qv,
      trades: 120,
      takerBuyBase: (qv / close) * 0.57,
      takerBuyQuote: qv * 0.57,
    });
    p = close;
  }
  return out;
}

test('★ P2.2 ForceOrderLiquidationTracker：准确区分 1h/4h 滑动窗口、多空强平语义与过期清理', () => {
  const tracker = new ForceOrderLiquidationTracker();
  const now = BASE_MS;

  tracker.ingest(
    [
      // 30m 前：空头被强平（S='BUY'）$3.8M
      {
        e: 'forceOrder',
        E: now - 30 * 60_000,
        o: { s: 'SOLUSDT', S: 'BUY', p: '190', ap: '190', q: '20000', z: '20000', T: now - 30 * 60_000 },
      },
      // 20m 前：多头被强平（S='SELL'）$1.2M
      {
        e: 'forceOrder',
        E: now - 20 * 60_000,
        o: { s: 'SOLUSDT', S: 'SELL', p: '200', ap: '200', q: '6000', z: '6000', T: now - 20 * 60_000 },
      },
      // 2.5h 前：多头被强平 $2.0M（仅计入 4h，不计入 1h）
      {
        e: 'forceOrder',
        E: now - 150 * 60_000,
        o: { s: 'SOLUSDT', S: 'SELL', p: '100', ap: '100', q: '20000', z: '20000', T: now - 150 * 60_000 },
      },
      // 5h 前：超过 4h 窗口 → 忽略
      {
        e: 'forceOrder',
        E: now - 300 * 60_000,
        o: { s: 'SOLUSDT', S: 'SELL', p: '100', ap: '100', q: '99999', z: '99999', T: now - 300 * 60_000 },
      },
      // 非加密永续与稳定币 → 忽略
      {
        e: 'forceOrder',
        E: now - 10 * 60_000,
        o: { s: 'NVDAUSDT', S: 'BUY', p: '140', ap: '140', q: '1000', z: '1000', T: now - 10 * 60_000 },
      },
      {
        e: 'forceOrder',
        E: now - 10 * 60_000,
        o: { s: 'USDCUSDT', S: 'BUY', p: '1', ap: '1', q: '100000', z: '100000', T: now - 10 * 60_000 },
      },
    ],
    now,
  );

  const snap = tracker.getSnapshot('SOLUSDT', now);
  assert.ok(snap, 'SOLUSDT 应产出强平快照');
  assert.equal(snap.window1h.longLiqUsd, 1_200_000);
  assert.equal(snap.window1h.shortLiqUsd, 3_800_000);
  assert.equal(snap.window1h.count, 2);
  assert.equal(snap.window1h.dominant, 'short_squeeze');

  assert.equal(snap.window4h.longLiqUsd, 3_200_000);
  assert.equal(snap.window4h.shortLiqUsd, 3_800_000);
  assert.equal(snap.window4h.count, 3);
  assert.equal(snap.window4h.dominant, 'balanced');

  assert.equal(tracker.getSnapshot('NVDAUSDT', now), null, '非加密美股永续应忽略');
  assert.equal(tracker.getSnapshot('USDCUSDT', now), null, '稳定币应忽略');

  // 推进 4.5h 后自动清理全部过期记录
  tracker.prune(now + 270 * 60_000);
  assert.equal(tracker.getSnapshot('SOLUSDT', now + 270 * 60_000), null);
  assert.equal(tracker.getStats().trackedSymbols, 0);
});

test('★ P2.2 DerivativesFlowRestClient：14m TTL / 自定义 TTL 缓存生效 + globalLongShortAccountRatio 解析 + 超时/错误静默降级 null', async () => {
  let calls = 0;
  let fakeNow = BASE_MS;

  const mockFetch: DerivativesFlowFetchFn = async (url) => {
    calls += 1;
    if (url.includes('topLongShortPositionRatio')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return [
            { symbol: 'SOLUSDT', longShortRatio: '1.5400', longAccount: '0.6063', shortAccount: '0.3937', timestamp: BASE_MS - 45 * 60_000 },
            { symbol: 'SOLUSDT', longShortRatio: '1.6200', longAccount: '0.6183', shortAccount: '0.3817', timestamp: BASE_MS },
          ];
        },
      };
    }
    if (url.includes('globalLongShortAccountRatio')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return [
            { symbol: 'SOLUSDT', longShortRatio: '0.9600', longAccount: '0.4898', shortAccount: '0.5102', timestamp: BASE_MS - 45 * 60_000 },
            { symbol: 'SOLUSDT', longShortRatio: '0.8400', longAccount: '0.4565', shortAccount: '0.5435', timestamp: BASE_MS },
          ];
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return [
          { buySellRatio: '1.1200', buyVol: '1000', sellVol: '892', timestamp: BASE_MS - 45 * 60_000 },
          { buySellRatio: '1.1800', buyVol: '1300', sellVol: '1101', timestamp: BASE_MS },
        ];
      },
    };
  };

  const client = new DerivativesFlowRestClient({
    fetchImpl: mockFetch,
    now: () => fakeNow,
    ttlMs: 5 * 60_000,
    timeoutMs: 500,
  });

  const r1 = await client.getRestMetrics('SOLUSDT', fakeNow);
  assert.equal(calls, 3);
  assert.equal(r1.topTraderPositionRatio?.ratio, 1.62);
  assert.equal(r1.topTraderPositionRatio?.delta, 0.08);
  assert.equal(r1.globalLongShortRatio?.ratio, 0.84);
  assert.equal(r1.globalLongShortRatio?.delta, -0.12);
  assert.equal(r1.takerLongShortRatio?.buySellRatio, 1.18);
  assert.equal(r1.takerLongShortRatio?.delta, 0.06);

  // 2 分钟后仍在 5m TTL 内 → 命中缓存，零网络请求
  fakeNow += 2 * 60_000;
  const r2 = await client.getRestMetrics('SOLUSDT', fakeNow);
  assert.equal(calls, 3, 'TTL 缓存期内不得重复请求');
  assert.equal(r2.topTraderPositionRatio?.ratio, 1.62);
  assert.equal(r2.globalLongShortRatio?.ratio, 0.84);

  // 超过 5 分钟后过期重拉
  fakeNow += 4 * 60_000;
  await client.getRestMetrics('SOLUSDT', fakeNow);
  assert.equal(calls, 6);

  // 超时或网络异常 → 静默降级返回 null，绝不抛错
  const slowFailClient = new DerivativesFlowRestClient({
    fetchImpl: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    timeoutMs: 120,
    now: () => fakeNow,
  });
  const degraded = await slowFailClient.getRestMetrics('BTCUSDT', fakeNow);
  assert.equal(degraded.topTraderPositionRatio, null);
  assert.equal(degraded.globalLongShortRatio, null);
  assert.equal(degraded.takerLongShortRatio, null);
});

test('★ P2.2 formatDerivativesFlowLine：紧凑单行格式化输出与缺省降级', () => {
  const service = new DerivativesFlowService();
  service.forceOrderStream.tracker.ingest(
    [
      { o: { s: 'SOLUSDT', S: 'SELL', ap: '200', z: '6000', q: '6000', p: '200', T: BASE_MS - 10 * 60_000 } },
      { o: { s: 'SOLUSDT', S: 'BUY', ap: '200', z: '19000', q: '19000', p: '200', T: BASE_MS - 5 * 60_000 } },
    ],
    BASE_MS,
  );
  const liq = service.forceOrderStream.getSnapshot('SOLUSDT', BASE_MS);
  const flow: SymbolDerivativesFlow = {
    symbol: 'SOLUSDT',
    liquidations: liq,
    topTraderPositionRatio: {
      ratio: 1.62,
      delta: 0.08,
      longAccountPct: 61.83,
      shortAccountPct: 38.17,
      timestampMs: BASE_MS,
    },
    takerLongShortRatio: {
      buySellRatio: 1.18,
      delta: 0.06,
      buyVol: 1300,
      sellVol: 1101,
      timestampMs: BASE_MS,
    },
    fetchedAtMs: BASE_MS,
  };

  const line = formatDerivativesFlowLine(flow);
  assert.equal(
    line,
    '强平1h 多$1.2M/空$3.8M(轧空) · 大户多空比 1.62(+0.08) · 主动买卖比 1.18(+0.06)',
  );
  assert.equal(formatDerivativesFlowLine(null), null);
  assert.equal(
    formatDerivativesFlowLine({
      symbol: 'EMPTYUSDT',
      liquidations: null,
      topTraderPositionRatio: null,
      takerLongShortRatio: null,
      fetchedAtMs: BASE_MS,
    }),
    null,
  );

  // 含散户多空比 → 合成「聪明钱 vs 散户背离」紧凑结构行
  const bullDivLine = formatDerivativesFlowLine({
    ...flow,
    globalLongShortRatio: {
      ratio: 0.84,
      delta: -0.12,
      longAccountPct: 45.65,
      shortAccountPct: 54.35,
      timestampMs: BASE_MS,
    },
  });
  assert.equal(
    bullDivLine,
    '强平1h 多$1.2M/空$3.8M(轧空) · 大户多空比 1.62(+0.08) · 散户多空比 0.84(-0.12) · 聪明钱多/散户空(看多背离) · 主动买卖比 1.18(+0.06)',
  );

  assert.equal(
    classifySmartMoneyDivergence(
      { ratio: 0.82, delta: -0.11, longAccountPct: 45, shortAccountPct: 55, timestampMs: BASE_MS },
      { ratio: 1.45, delta: 0.14, longAccountPct: 59, shortAccountPct: 41, timestampMs: BASE_MS },
    ),
    'bearish_divergence',
  );
  const bearDivLine = formatDerivativesFlowLine({
    symbol: 'DOGEUSDT',
    liquidations: null,
    topTraderPositionRatio: { ratio: 0.82, delta: -0.11, longAccountPct: 45, shortAccountPct: 55, timestampMs: BASE_MS },
    globalLongShortRatio: { ratio: 1.45, delta: 0.14, longAccountPct: 59, shortAccountPct: 41, timestampMs: BASE_MS },
    takerLongShortRatio: null,
    fetchedAtMs: BASE_MS,
  });
  assert.equal(
    bearDivLine,
    '大户多空比 0.82(-0.11) · 散户多空比 1.45(+0.14) · 聪明钱空/散户多(看空背离)',
  );
});

test('★ V3 getTopLiquidationSymbols：零网络请求复用强平滑动窗，按近 1h 总额降序并过滤稳定币/非加密/过期标的', () => {
  const tracker = new ForceOrderLiquidationTracker();
  const now = BASE_MS;
  tracker.ingest(
    [
      { o: { s: 'SOLUSDT', S: 'BUY', ap: '200', z: '10000', q: '10000', p: '200', T: now - 10 * 60_000 } }, // $2.0M
      { o: { s: 'PEPEUSDT', S: 'SELL', ap: '1', z: '5000000', q: '5000000', p: '1', T: now - 5 * 60_000 } }, // $5.0M
      { o: { s: 'TINYUSDT', S: 'BUY', ap: '10', z: '2000', q: '2000', p: '10', T: now - 5 * 60_000 } }, // $20K (<50K)
      { o: { s: 'OLDUSDT', S: 'BUY', ap: '100', z: '50000', q: '50000', p: '100', T: now - 2 * 3600_000 } }, // 仅 4h 内，不在 1h 内
      { o: { s: 'USDCUSDT', S: 'BUY', ap: '1', z: '9999999', q: '9999999', p: '1', T: now - 2 * 60_000 } },
      { o: { s: 'NVDAUSDT', S: 'BUY', ap: '140', z: '99999', q: '99999', p: '140', T: now - 2 * 60_000 } },
    ],
    now,
  );
  assert.deepEqual(tracker.getTopLiquidationSymbols({ limit: 5, minTotalUsd1h: 50_000, nowMs: now }), [
    'PEPEUSDT',
    'SOLUSDT',
  ]);
  assert.deepEqual(tracker.getTopLiquidationSymbols({ limit: 1, minTotalUsd1h: 50_000, nowMs: now }), [
    'PEPEUSDT',
  ]);
  assert.deepEqual(tracker.getTopLiquidationSymbols({ limit: 5, minTotalUsd1h: 3_000_000, nowMs: now }), [
    'PEPEUSDT',
  ]);
});

test('★ Track 2 双轨 cycle 编排：脱离旧 100M 门槛、6 主流常驻且前 2 必展开、剔除美股、forcedSymbols 必展开、挂出 derivativesFlowBySymbol', async () => {
  const cfg = defaultStrategyConfig();
  // 故意保留旧的 100M 门槛，验证 cycle.ts 已彻底脱离继承！
  cfg.coinSource.minQuoteVolume24h = 100_000_000;
  cfg.coinSource.sourceType = 'coinpool';

  const universe: RadarUniverseRow[] = [
    // 6 核心主流币（即使涨跌平淡也必须全部进初筛，且得分前 2 强制进 dossiers）
    ...CORE_MAJOR_SYMBOLS.map((sym, i) => ({
      symbol: sym,
      price: sym === 'BTCUSDT' ? 95000 : 100 + i * 20,
      quoteVolume24h: 1_500_000_000 - i * 100_000_000,
      changePercent24h: sym === 'SOLUSDT' ? 9.5 : 0.4,
      high24h: sym === 'BTCUSDT' ? 96000 : (100 + i * 20) * 1.04,
      low24h: sym === 'BTCUSDT' ? 94000 : (100 + i * 20) * 0.96,
      fundingRate: 0.0001,
      openInterestUsd: 800_000_000,
    })),
    // 5 个合格轨 2 山寨（Vol 25M–40M < 100M 旧门槛，但 ≥ 20M & OI ≥ 8M → 必须被扫描）
    ...Array.from({ length: 5 }, (_, i) => ({
      symbol: `ALT${i}USDT`,
      price: 10 + i,
      quoteVolume24h: 25_000_000 + i * 3_000_000,
      changePercent24h: 11 + i,
      high24h: (10 + i) * 1.12,
      low24h: (10 + i) * 0.98,
      fundingRate: -0.0002,
      openInterestUsd: 12_000_000,
    })),
    // 非加密美股/黄金永续（成交额极高，必须被剔除）
    {
      symbol: 'NVDAUSDT',
      price: 140,
      quoteVolume24h: 900_000_000,
      changePercent24h: 12,
      high24h: 145,
      low24h: 128,
      fundingRate: -0.0003,
      openInterestUsd: 200_000_000,
    },
    {
      symbol: 'XAUUSDT',
      price: 2700,
      quoteVolume24h: 800_000_000,
      changePercent24h: 6,
      high24h: 2720,
      low24h: 2550,
      fundingRate: -0.0002,
      openInterestUsd: 300_000_000,
    },
    // 低 OI 垃圾币（Vol=30M 但 OI=3M < 8M → 必须过滤）
    {
      symbol: 'LOWOIUSDT',
      price: 1.5,
      quoteVolume24h: 30_000_000,
      changePercent24h: 15,
      high24h: 1.6,
      low24h: 1.3,
      fundingRate: -0.0002,
      openInterestUsd: 3_000_000,
    },
    // 异动唤醒强制展开标的（即使分数不高也绝不蒸发）
    {
      symbol: 'WAKEUSDT',
      price: 2.5,
      quoteVolume24h: 22_000_000,
      changePercent24h: 1.0,
      high24h: 2.6,
      low24h: 2.45,
      fundingRate: 0.0001,
      openInterestUsd: 9_000_000,
    },
  ];

  const klinesBySym = new Map<string, { k15: Kline[]; k4h: Kline[]; k1m: Kline[] }>();
  for (const row of universe) {
    const isAltStrong = row.symbol.startsWith('ALT');
    const step = isAltStrong ? 0.0022 : row.symbol === 'SOLUSDT' ? 0.0018 : 0.0002;
    klinesBySym.set(row.symbol, {
      k15: makeKlines(80, row.price * 0.92, step, 15 * 60_000),
      k4h: makeKlines(45, row.price * 0.85, step * 2, 4 * 3600_000),
      k1m: makeKlines(30, row.price * 0.99, step / 4, 60_000),
    });
  }

  const fakeMarketData = {
    getUniverseOverview: async () => universe,
    getKlines: async (sym: string, tf: '4h' | '15m' | '1m') => {
      const entry = klinesBySym.get(sym);
      if (!entry) return [];
      return tf === '4h' ? entry.k4h : tf === '15m' ? entry.k15 : entry.k1m;
    },
  } as unknown as MarketDataService;

  const fakeMarket = {
    openInterest: async (sym: string) => {
      const row = universe.find((r) => r.symbol === sym);
      return row?.openInterestUsd && row.price > 0 ? row.openInterestUsd / row.price : 0;
    },
    openInterestHist: async (sym: string) => {
      const strong = sym.startsWith('ALT') || sym === 'SOLUSDT';
      return [100, 101, 102, 103, strong ? 105 : 103.2, strong ? 109 : 103.3].map((v) => ({
        sumOpenInterest: String(v),
      }));
    },
  } as unknown as MarketPort;

  const result = await runManagedRadarCycle({
    config: cfg,
    market: fakeMarket,
    marketData: fakeMarketData,
    registry: new SymbolRegistry([]),
    deltaTracker: new RadarDeltaTracker(),
    heldSymbols: [],
    forcedSymbols: ['WAKEUSDT'],
    watchedSymbols: [],
    existingSnapshots: [],
    derivativesFlow: {
      getSymbolFlow: async (sym, ts) => ({
        symbol: sym,
        liquidations: null,
        topTraderPositionRatio: {
          ratio: 1.45,
          delta: 0.05,
          longAccountPct: 59.18,
          shortAccountPct: 40.82,
          timestampMs: ts ?? BASE_MS,
        },
        takerLongShortRatio: null,
        fetchedAtMs: ts ?? BASE_MS,
      }),
    },
    nowMs: BASE_MS,
  });

  const dossierSyms = result.dossiers.map((d) => d.symbol);

  assert.ok(dossierSyms.includes('WAKEUSDT'), `forcedSymbols 必须无条件展开进 dossiers，实际 ${dossierSyms.join(',')}`);
  assert.ok(
    dossierSyms.some((s) => s.startsWith('ALT')),
    `脱离 100M 旧门槛后，25M-40M 优质山寨必须入选 dossiers，实际 ${dossierSyms.join(',')}`,
  );
  assert.ok(!dossierSyms.includes('NVDAUSDT') && !dossierSyms.includes('XAUUSDT'), '美股与黄金永续绝不得混入 dossiers');
  assert.ok(!dossierSyms.includes('LOWOIUSDT'), '低于 $8M OI 的山寨必须被拦截');
  // 1 个 forced + Top 4 真龙雷达高分（取消无条件强塞慢主流）= 5 个展开标的
  assert.equal(dossierSyms.length, 5, `预期 1 个 forced + 4 个 Top 雷达候选共 5 个，实际 ${dossierSyms.length}: ${dossierSyms.join(',')}`);
  assert.equal(result.derivativesFlowBySymbol.size, dossierSyms.length, '每个展开标的都应挂出衍生品流数据');
  assert.equal(result.derivativesFlowBySymbol.get('WAKEUSDT')?.topTraderPositionRatio?.ratio, 1.45);
});

test('★ P1-6 skipRest=true 命中 5m 内存 REST 缓存且零网络请求，过期后安全返回 null', async () => {
  let calls = 0;
  let fakeNow = BASE_MS;
  const svc = new DerivativesFlowService({
    fetchImpl: async (url) => {
      calls += 1;
      if (url.includes('topLongShortPositionRatio')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ symbol: 'ETHUSDT', longShortRatio: '1.35', longAccount: '0.57', shortAccount: '0.43', timestamp: fakeNow }];
          },
        };
      }
      if (url.includes('globalLongShortAccountRatio')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ symbol: 'ETHUSDT', longShortRatio: '0.92', longAccount: '0.48', shortAccount: '0.52', timestamp: fakeNow }];
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return [{ buySellRatio: '1.22', buyVol: '100', sellVol: '82', timestamp: fakeNow }];
        },
      };
    },
    now: () => fakeNow,
    ttlMs: 5 * 60_000,
  });

  // 首次全量拉取预热缓存
  const warm = await svc.getSymbolFlow('ETHUSDT', fakeNow);
  assert.equal(calls, 3);
  assert.equal(warm?.topTraderPositionRatio?.ratio, 1.35);
  assert.equal(warm?.globalLongShortRatio?.ratio, 0.92);

  // 2m 后 skipRest=true 应零 I/O 直接读出缓存
  fakeNow += 2 * 60_000;
  const cached = await svc.getSymbolFlow('ETHUSDT', fakeNow, { skipRest: true });
  assert.equal(calls, 3, 'skipRest=true 绝不可触发网络请求');
  assert.equal(cached?.topTraderPositionRatio?.ratio, 1.35);
  assert.equal(cached?.globalLongShortRatio?.ratio, 0.92);
  assert.equal(cached?.takerLongShortRatio?.buySellRatio, 1.22);

  // 6m 后缓存过期，skipRest=true 仍不发网络请求，安全返回 null
  fakeNow += 4 * 60_000;
  const expired = await svc.getSymbolFlow('ETHUSDT', fakeNow, { skipRest: true });
  assert.equal(calls, 3);
  assert.equal(expired?.topTraderPositionRatio ?? null, null);
  assert.equal(expired?.globalLongShortRatio ?? null, null);
  assert.equal(expired?.takerLongShortRatio ?? null, null);
});

test('★★★ #153 P2 #7：乱序强平事件按时间有序落队可完整 prune，且默认暖缓存跨 15m 周期供 skipRest 复用并在 14m 后主扫刷新', async () => {
  // 1) ForceOrder 乱序入队后，prune() 必须准确清掉已过期事件
  const tracker = new ForceOrderLiquidationTracker();
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  const nearly4hAgo = now - (4 * 3600_000 - 15_000);
  // 先来一条更新的 10s 前事件，再乱序到达一条接近 4h 边界的旧事件
  tracker.ingest(
    [
      { o: { s: 'BTCUSDT', S: 'BUY', p: '95000', ap: '95000', z: '1', q: '1', T: now - 10_000 } },
      { o: { s: 'BTCUSDT', S: 'SELL', p: '95000', ap: '95000', z: '2', q: '2', T: nearly4hAgo } },
    ],
    now,
  );
  // 推进 30 秒，nearly4hAgo 超出 4h 窗，但 now-10s 仍在 4h 内 → 乱序旧记录必须被 prune 掉
  tracker.prune(now + 30_000);
  const snap = tracker.getSnapshot('BTCUSDT', now + 30_000);
  assert.ok(snap !== null);
  assert.equal(snap.window4h.longLiqUsd, 0, '乱序入队的过期卖单强平必须被 prune 清除');
  assert.equal(snap.window4h.shortLiqUsd, 95_000);

  // 2) 默认服务：t=0 拉取后，t=16m 时 Step 3 skipRest=true 命中 20m 暖缓存（零请求），Step 4 常规拉取已过 14m 刷新新数据
  let reqs = 0;
  let clock = now;
  const svc = new DerivativesFlowService({
    fetchImpl: async (url) => {
      reqs += 1;
      const isSecondWave = reqs > 3;
      if (url.includes('topLongShortPositionRatio')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ symbol: 'SOLUSDT', longShortRatio: isSecondWave ? '1.75' : '1.40', timestamp: clock }];
          },
        };
      }
      if (url.includes('globalLongShortAccountRatio')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ symbol: 'SOLUSDT', longShortRatio: isSecondWave ? '0.88' : '1.05', timestamp: clock }];
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return [{ buySellRatio: isSecondWave ? '1.30' : '1.15', timestamp: clock }];
        },
      };
    },
    now: () => clock,
  });

  await svc.getSymbolFlow('SOLUSDT', clock);
  assert.equal(reqs, 3);

  clock += 16 * 60_000;
  const step3Warm = await svc.getSymbolFlow('SOLUSDT', clock, { skipRest: true });
  assert.equal(reqs, 3, '16m 时 skipRest=true 仍在 20m 暖缓存窗内，不发网络请求');
  assert.equal(step3Warm?.topTraderPositionRatio?.ratio, 1.4);
  assert.equal(step3Warm?.globalLongShortRatio?.ratio, 1.05);

  const step4Refreshed = await svc.getSymbolFlow('SOLUSDT', clock);
  assert.equal(reqs, 6, '超过 14m 主 TTL 后，Step 4 全量调用必须正常刷新');
  assert.equal(step4Refreshed?.topTraderPositionRatio?.ratio, 1.75);
  assert.equal(step4Refreshed?.globalLongShortRatio?.ratio, 0.88);
});
