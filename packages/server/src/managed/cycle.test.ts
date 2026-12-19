import assert from 'node:assert/strict';
import test from 'node:test';

import { CORE_MAJOR_SYMBOLS, defaultStrategyConfig, type Kline } from '@aq/shared';

import { SymbolRegistry } from '../binance/symbols.js';
import type { MarketPort } from '../market/port.js';
import type { MarketDataService } from '../market/service.js';
import type { RadarUniverseRow } from '../radar/ai500.js';
import { RadarDeltaTracker } from '../radar/deltaTracker.js';
import { getSharedDerivativesFlow } from '../radar/derivativesFlow.js';
import { getSharedOiSurge } from '../radar/oiSurge.js';
import {
  GUARANTEED_CORE_MAJOR_PICKS,
  PULSE_MIN_OI_USD,
  PULSE_MIN_QUOTE_VOLUME_24H,
  runManagedRadarCycle,
  TOP_RADAR_PICKS,
} from './cycle.js';

const BASE_MS = Date.UTC(2026, 11, 15, 10, 0, 0);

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
      takerBuyBase: (qv / close) * (stepPct >= 0 ? 0.58 : 0.42),
      takerBuyQuote: qv * (stepPct >= 0 ? 0.58 : 0.42),
    });
    p = close;
  }
  return out;
}

test('★ V3 cycle.ts 常量收拢：聚焦 Top 4 真龙、取消无条件保底慢主流、暗马通道放宽至 $10M / $3M', () => {
  assert.equal(TOP_RADAR_PICKS, 4);
  assert.equal(GUARANTEED_CORE_MAJOR_PICKS, 0);
  assert.equal(PULSE_MIN_QUOTE_VOLUME_24H, 10_000_000);
  assert.equal(PULSE_MIN_OI_USD, 3_000_000);
});

test('★ V3 cycle.ts：强山寨占满 Top 4 不再强塞慢主流，且 OI 飙升与 1h 强平暗马通道放行 $10M/$3M 并更新 OI 宇宙', async () => {
  const sharedOi = getSharedOiSurge();
  const sharedFlow = getSharedDerivativesFlow();
  sharedOi.clear();
  sharedFlow.forceOrderStream.tracker.clear();

  try {
    // 注入 OI 飙升暗马（Vol 12M / OI 3.5M）与 1h 强平暗马（Vol 11M / OI 3.2M）
    sharedOi.tracker.ingestSample('OIHUNTUSDT', 1000, BASE_MS - 15 * 60_000, 3.5);
    sharedOi.tracker.ingestSample('OIHUNTUSDT', 1100, BASE_MS, 3.5); // +10% in 15m
    sharedFlow.forceOrderStream.tracker.ingest(
      [{ o: { s: 'LIQHUNTUSDT', S: 'BUY', ap: '2', z: '120000', q: '120000', p: '2', T: BASE_MS - 5 * 60_000 } }],
      BASE_MS,
    );

    const cfg = defaultStrategyConfig();
    cfg.coinSource.sourceType = 'coinpool';

    const universe: RadarUniverseRow[] = [
      ...CORE_MAJOR_SYMBOLS.map((sym, i) => ({
        symbol: sym,
        price: sym === 'BTCUSDT' ? 95000 : 100 + i * 20,
        quoteVolume24h: 1_500_000_000 - i * 100_000_000,
        changePercent24h: 0.2,
        high24h: sym === 'BTCUSDT' ? 96000 : (100 + i * 20) * 1.02,
        low24h: sym === 'BTCUSDT' ? 94000 : (100 + i * 20) * 0.98,
        fundingRate: 0.0001,
        openInterestUsd: 800_000_000,
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        symbol: `DRAG${i}USDT`,
        price: 10 + i,
        quoteVolume24h: 30_000_000 + i * 2_000_000,
        changePercent24h: 12 + i,
        high24h: (10 + i) * 1.15,
        low24h: (10 + i) * 0.95,
        fundingRate: -0.0002,
        openInterestUsd: 15_000_000,
      })),
      // 暗马 1：Vol 12M (<20M 常规门槛，但 >=10M 暗马通道) & OI 3.5M (<8M，但 >=3M)
      {
        symbol: 'OIHUNTUSDT',
        price: 3.5,
        quoteVolume24h: 12_000_000,
        changePercent24h: 3.0,
        high24h: 3.6,
        low24h: 3.3,
        fundingRate: -0.0001,
        openInterestUsd: 3_500_000,
      },
      // 暗马 2：Vol 11M & OI 3.2M
      {
        symbol: 'LIQHUNTUSDT',
        price: 2.0,
        quoteVolume24h: 11_000_000,
        changePercent24h: 2.5,
        high24h: 2.1,
        low24h: 1.9,
        fundingRate: -0.0001,
        openInterestUsd: 3_200_000,
      },
      // 常规低流动币（无任何暗马提名 → 必须过滤）
      {
        symbol: 'NOISEUSDT',
        price: 1.2,
        quoteVolume24h: 13_000_000,
        changePercent24h: 5.0,
        high24h: 1.3,
        low24h: 1.1,
        fundingRate: 0.0001,
        openInterestUsd: 4_000_000,
      },
    ];

    const scannedSymbols: string[] = [];
    const fakeMarketData = {
      getUniverseOverview: async () => universe,
      getKlines: async (sym: string, tf: '4h' | '15m' | '1m') => {
        if (tf === '15m') scannedSymbols.push(sym);
        const isHot = sym.startsWith('DRAG');
        const step = isHot ? 0.0025 : 0.0001;
        return makeKlines(tf === '4h' ? 45 : tf === '15m' ? 80 : 30, 10, step, tf === '4h' ? 4 * 3600_000 : 15 * 60_000);
      },
    } as unknown as MarketDataService;

    const fakeMarket = {
      openInterest: async (sym: string) => {
        const row = universe.find((r) => r.symbol === sym);
        return row?.openInterestUsd && row.price > 0 ? row.openInterestUsd / row.price : 0;
      },
      openInterestHist: async (sym: string) => {
        const hot = sym.startsWith('DRAG');
        return [100, 101, 102, 103, hot ? 105 : 103, hot ? 110 : 103].map((v) => ({
          sumOpenInterest: String(v),
        }));
      },
    } as unknown as MarketPort;

    const res = await runManagedRadarCycle({
      config: cfg,
      market: fakeMarket,
      marketData: fakeMarketData,
      registry: new SymbolRegistry([]),
      deltaTracker: new RadarDeltaTracker(),
      heldSymbols: [],
      watchedSymbols: [],
      existingSnapshots: [],
      derivativesFlow: { getSymbolFlow: async () => null },
      nowMs: BASE_MS,
    });

    const dossierSyms = res.dossiers.map((d) => d.symbol);
    assert.equal(dossierSyms.length, 4, `TOP_RADAR_PICKS 应收拢至 4，实际 ${dossierSyms.join(',')}`);
    assert.deepEqual(
      dossierSyms.filter((s) => s.startsWith('DRAG')).sort(),
      ['DRAG0USDT', 'DRAG1USDT', 'DRAG2USDT', 'DRAG3USDT'],
      `4 席位应全由高分真龙占据，不再强塞慢主流，实际 ${dossierSyms.join(',')}`,
    );
    assert.ok(scannedSymbols.includes('OIHUNTUSDT'), 'OI 飙升暗马($12M/$3.5M)必须进入深度扫描');
    assert.ok(scannedSymbols.includes('LIQHUNTUSDT'), '1h 强平暗马($11M/$3.2M)必须进入深度扫描');
    assert.ok(!scannedSymbols.includes('NOISEUSDT'), '无暗马提名的 $13M/$4M 常规小币必须被过滤');
    assert.ok(sharedOi.getStatus().universeSize >= 10, 'runManagedRadarCycle 应更新 sharedOiSurge 轮询宇宙');
  } finally {
    sharedOi.clear();
    sharedFlow.forceOrderStream.tracker.clear();
  }
});

test('★ V3 cycle.ts：全池无达标山寨时主流币凭真实分数自然兜底补位', async () => {
  const sharedOi = getSharedOiSurge();
  const sharedFlow = getSharedDerivativesFlow();
  sharedOi.clear();
  sharedFlow.forceOrderStream.tracker.clear();

  try {
    const cfg = defaultStrategyConfig();
    cfg.coinSource.sourceType = 'coinpool';
    const universe: RadarUniverseRow[] = CORE_MAJOR_SYMBOLS.map((sym, i) => ({
      symbol: sym,
      price: sym === 'BTCUSDT' ? 95000 : 100 + i * 20,
      quoteVolume24h: 1_500_000_000 - i * 100_000_000,
      changePercent24h: 3.0,
      high24h: 105,
      low24h: 95,
      fundingRate: 0.0001,
      openInterestUsd: 800_000_000,
    }));

    const fakeMarketData = {
      getUniverseOverview: async () => universe,
      getKlines: async (_sym: string, tf: '4h' | '15m' | '1m') =>
        makeKlines(tf === '4h' ? 45 : tf === '15m' ? 80 : 30, 100, 0.0004, tf === '4h' ? 4 * 3600_000 : 15 * 60_000),
    } as unknown as MarketDataService;

    const fakeMarket = {
      openInterest: async () => 1_000_000,
      openInterestHist: async () =>
        [100, 100, 100, 100, 101, 102].map((v) => ({ sumOpenInterest: String(v) })),
    } as unknown as MarketPort;

    const res = await runManagedRadarCycle({
      config: cfg,
      market: fakeMarket,
      marketData: fakeMarketData,
      registry: new SymbolRegistry([]),
      deltaTracker: new RadarDeltaTracker(),
      heldSymbols: [],
      watchedSymbols: [],
      existingSnapshots: [],
      derivativesFlow: { getSymbolFlow: async () => null },
      nowMs: BASE_MS,
    });

    assert.equal(res.dossiers.length, 4);
    assert.ok(
      res.dossiers.every((d) => (CORE_MAJOR_SYMBOLS as readonly string[]).includes(d.symbol)),
      '无达标山寨时主流币应自然兜底补位 Top 4',
    );
  } finally {
    sharedOi.clear();
    sharedFlow.forceOrderStream.tracker.clear();
  }
});
