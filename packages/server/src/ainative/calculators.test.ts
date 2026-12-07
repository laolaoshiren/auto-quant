import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  defaultStrategyConfig,
  type Decision,
  type Kline,
  type MarketSnapshot,
} from '@aq/shared';

import { roundDownToStep, stepDecimals } from '../binance/symbols.js';
import { atr, ema, last, rsi, sma } from '../market/indicators.js';
import { RiskEngine, type RiskEnvironment } from '../risk/engine.js';
import {
  buildTradePlanCalculation,
  computeRollingCorrelationAndBeta,
  computeSymbolIndicatorsSummary,
  DELISTING_EXCLUDE_WINDOW_MS,
  scanMarketUniverse,
  simulatePortfolioStress,
  type MarketScanRow,
  type TradePlanInput,
} from './calculators.js';

/* -------------------------------------------------------------------------- */
/*  Test fixtures                                                              */
/* -------------------------------------------------------------------------- */

const FIXED_NOW_MS = 1_760_000_000_000;

function makeRow(overrides: Partial<MarketScanRow> & { symbol: string }): MarketScanRow {
  return {
    price: 100,
    quoteVolume24h: 25_000_000,
    changePercent24h: 2.0,
    high24h: 105,
    low24h: 95,
    fundingRate: 0.0001, // 0.01%
    openInterestUsd: 12_000_000,
    ...overrides,
  };
}

function makeBar(
  close: number,
  high = close * 1.01,
  low = close * 0.99,
  volume = 100,
  index = 0,
): Kline {
  return {
    openTime: index * 60_000,
    open: close,
    high,
    low,
    close,
    volume,
    closeTime: (index + 1) * 60_000 - 1,
    quoteVolume: close * volume,
    trades: 10,
    takerBuyBase: volume * 0.5,
    takerBuyQuote: close * volume * 0.5,
  };
}

function closesFromReturns(start: number, returns: readonly number[]): number[] {
  const out = [start];
  let price = start;
  for (const r of returns) {
    price = price * (1 + r);
    out.push(price);
  }
  return out;
}

function baseTradePlan(overrides: Partial<TradePlanInput> = {}): TradePlanInput {
  return {
    symbol: 'ETHUSDT',
    side: 'long',
    entryType: 'market',
    markPrice: 2000,
    stopLoss: 1960, // 2.0%
    takeProfit: 2120, // 6.0% (3R gross)
    equityUsd: 1000,
    availableMarginUsd: 800,
    existingRiskUsd: 0,
    riskPct: 2,
    symbolRules: {
      tickSize: 0.01,
      stepSize: 0.001,
      minQty: 0.001,
      minNotional: 20,
      maxLeverage: 50,
    },
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/*  1. scanMarketUniverse                                                      */
/* -------------------------------------------------------------------------- */

describe('scanMarketUniverse', () => {
  test('filters out non-USDT, stablecoins, non-crypto assets, delisting candidates, low volume, NaN, and duplicates', () => {
    const rows: MarketScanRow[] = [
      makeRow({ symbol: 'btcusdt', price: 60000, quoteVolume24h: 10_000_000_000, changePercent24h: 2.0 }),
      makeRow({ symbol: 'BTC-USDT', price: 60001, quoteVolume24h: 9_000_000_000, changePercent24h: 2.5 }), // duplicate
      makeRow({ symbol: 'ETHUSDC', quoteAsset: 'USDC', quoteVolume24h: 500_000_000 }), // non-USDT
      makeRow({ symbol: 'BTCBUSD', quoteVolume24h: 500_000_000 }), // non-USDT
      makeRow({ symbol: 'USDT', quoteVolume24h: 500_000_000 }), // bare quote
      makeRow({ symbol: 'USDCUSDT', quoteVolume24h: 800_000_000 }), // stablecoin base
      makeRow({ symbol: 'FDUSDUSDT', quoteVolume24h: 600_000_000 }), // stablecoin base
      makeRow({ symbol: 'NVDAUSDT', quoteVolume24h: 400_000_000 }), // non-crypto equity
      makeRow({ symbol: 'XAUUSDT', quoteVolume24h: 400_000_000 }), // non-crypto commodity
      makeRow({ symbol: 'SOONUSDT', deliveryDate: FIXED_NOW_MS + 2 * 24 * 3600_000 }), // delisting in 2d
      makeRow({ symbol: 'PASTUSDT', deliveryDate: FIXED_NOW_MS - 1000 }), // expired
      makeRow({ symbol: 'FLAGUSDT', isDelisting: true }), // explicit flag
      makeRow({ symbol: 'SETTLEUSDT', status: 'SETTLING' }), // non-TRADING status
      makeRow({ symbol: 'LISTDELISTUSDT' }), // excluded via delistingSymbols
      makeRow({ symbol: 'TINYUSDT', quoteVolume24h: 2_999_999 }), // below default 3M floor
      makeRow({ symbol: 'BADPXUSDT', price: 0 }),
      makeRow({ symbol: 'NANPXUSDT', price: Number.NaN }),
      makeRow({ symbol: 'NANCHGUSDT', changePercent24h: Number.NaN }),
      makeRow({
        symbol: 'SOLUSDT',
        price: 150,
        quoteVolume24h: 500_000_000,
        changePercent24h: 5.5,
        deliveryDate: FIXED_NOW_MS + DELISTING_EXCLUDE_WINDOW_MS + 3600_000, // safe far delivery
        status: 'TRADING',
      }),
      makeRow({
        symbol: 'PERP0USDT',
        price: 10,
        quoteVolume24h: 3_000_000, // exact default boundary
        changePercent24h: -1.0,
        deliveryDate: 0, // standard perp placeholder
      }),
    ];

    const res = scanMarketUniverse(rows, {
      preset: 'top_volume',
      nowMs: FIXED_NOW_MS,
      delistingSymbols: ['listdelist-usdt'],
    });

    assert.equal(res.totalInput, rows.length);
    assert.equal(res.eligibleCount, 3);
    assert.equal(res.btcChange24hPct, 2);
    assert.deepEqual(
      res.items.map((i) => i.symbol),
      ['BTCUSDT', 'SOLUSDT', 'PERP0USDT'],
    );
    assert.equal(res.items[0]?.rsVsBtc24hPct, 0);
    assert.equal(res.items[1]?.rsVsBtc24hPct, 3.5);
    assert.equal(res.items[2]?.rsVsBtc24hPct, -3);
  });

  test('supports all 9 presets with deterministic ordering and exact computed fields', () => {
    const universe: MarketScanRow[] = [
      makeRow({
        symbol: 'BTCUSDT',
        price: 60000,
        high24h: 61000,
        low24h: 59000, // rangePos = 50
        changePercent24h: 2.0,
        quoteVolume24h: 5_000_000_000,
        fundingRate: 0.0001, // 0.01%
        oiChangePct: 1.5,
        ai500Score: 60,
      }),
      makeRow({
        symbol: 'LOWAUSDT',
        price: 91,
        high24h: 110,
        low24h: 90, // rangePos = 5%
        changePercent24h: -6.0,
        quoteVolume24h: 10_000_000,
        fundingRate: -0.0015, // -0.15%
        oiChangePct: 4.0,
        ai500Score: 55,
      }),
      makeRow({
        symbol: 'LOWBUSDT',
        price: 95,
        high24h: 110,
        low24h: 90, // rangePos = 25% (exact boundary)
        changePercent24h: -2.0,
        quoteVolume24h: 40_000_000,
        fundingRate: -0.0002,
        oiChangePct: -3.0,
      }),
      makeRow({
        symbol: 'LOWTIEUSDT',
        price: 91,
        high24h: 110,
        low24h: 90, // rangePos = 5%, higher volume than LOWA -> ranks first
        changePercent24h: -4.0,
        quoteVolume24h: 80_000_000,
        fundingRate: 0.00005,
      }),
      makeRow({
        symbol: 'HIGHAUSDT',
        price: 109,
        high24h: 110,
        low24h: 90, // rangePos = 95%
        changePercent24h: 18.0,
        change1hPct: 3.2,
        change4hPct: 7.4,
        quoteVolume24h: 120_000_000,
        fundingRate: 0.0022, // +0.22% (highest |funding|)
        oiChangePct: 28.5, // highest OI surge
        pulseTag: 'surge_up',
        ai500Score: 88,
        ai500Archetype: 'ignition',
      }),
      makeRow({
        symbol: 'HIGHBUSDT',
        price: 105,
        high24h: 110,
        low24h: 90, // rangePos = 75% (exact boundary)
        changePercent24h: 8.0,
        quoteVolume24h: 50_000_000,
        fundingRatePct: -0.18, // explicit pct overrides fundingRate
        oiChangePct: 12.0,
        ai500Score: 72,
      }),
      makeRow({
        symbol: 'FLATUSDT',
        price: 100,
        high24h: 100,
        low24h: 100, // flat -> rangePos24hPct = null
        changePercent24h: 0.0,
        quoteVolume24h: 15_000_000,
        fundingRate: null,
      }),
      makeRow({
        symbol: 'CLAMPUSDT',
        price: 120,
        high24h: 110,
        low24h: 90, // price > high24h -> clamped to 100%
        changePercent24h: 11.0,
        quoteVolume24h: 20_000_000,
        fundingRate: 0.0003,
        oiChangePct: 9.0,
      }),
    ];

    // 1) range_low: <= 25%, asc, tie-break by volume desc
    const rangeLow = scanMarketUniverse(universe, { preset: 'range_low' });
    assert.deepEqual(
      rangeLow.items.map((i) => i.symbol),
      ['LOWTIEUSDT', 'LOWAUSDT', 'LOWBUSDT'],
    );
    assert.equal(rangeLow.items[0]?.rangePos24hPct, 5);
    assert.equal(rangeLow.items[2]?.rangePos24hPct, 25);

    // 2) range_high: >= 75%, desc (CLAMPUSDT clamped to 100%)
    const rangeHigh = scanMarketUniverse(universe, { preset: 'range_high' });
    assert.deepEqual(
      rangeHigh.items.map((i) => i.symbol),
      ['CLAMPUSDT', 'HIGHAUSDT', 'HIGHBUSDT'],
    );
    assert.equal(rangeHigh.items[0]?.rangePos24hPct, 100);
    assert.equal(rangeHigh.items[1]?.rangePos24hPct, 95);

    // 3) funding_extreme: highest |fundingRatePct|, excludes null
    const funding = scanMarketUniverse(universe, { preset: 'funding_extreme' });
    assert.equal(funding.items.some((i) => i.symbol === 'FLATUSDT'), false);
    assert.deepEqual(
      funding.items.slice(0, 3).map((i) => i.symbol),
      ['HIGHAUSDT', 'HIGHBUSDT', 'LOWAUSDT'],
    );
    assert.equal(funding.items[0]?.fundingRatePct, 0.22);
    assert.equal(funding.items[1]?.fundingRatePct, -0.18);
    assert.equal(funding.items[2]?.fundingRatePct, -0.15);

    // 4) oi_surge: highest oiChangePct, excludes undefined
    const oi = scanMarketUniverse(universe, { preset: 'oi_surge' });
    assert.deepEqual(
      oi.items.map((i) => i.symbol),
      ['HIGHAUSDT', 'HIGHBUSDT', 'CLAMPUSDT', 'LOWAUSDT', 'BTCUSDT', 'LOWBUSDT'],
    );

    // 5) rs_strong & 6) rs_weak
    const rsStrong = scanMarketUniverse(universe, { preset: 'rs_strong', limit: 2 });
    assert.deepEqual(
      rsStrong.items.map((i) => i.symbol),
      ['HIGHAUSDT', 'CLAMPUSDT'],
    );
    assert.equal(rsStrong.items[0]?.rsVsBtc24hPct, 16);

    const rsWeak = scanMarketUniverse(universe, { preset: 'rs_weak', limit: 2 });
    assert.deepEqual(
      rsWeak.items.map((i) => i.symbol),
      ['LOWAUSDT', 'LOWTIEUSDT'],
    );
    assert.equal(rsWeak.items[0]?.rsVsBtc24hPct, -8);

    // 7) momentum: composite |change| + vol + ai500Score puts HIGHAUSDT first
    const mom = scanMarketUniverse(universe, { preset: 'momentum' });
    assert.equal(mom.items[0]?.symbol, 'HIGHAUSDT');
    assert.equal(mom.items[0]?.change1hPct, 3.2);
    assert.equal(mom.items[0]?.change4hPct, 7.4);
    assert.equal(mom.items[0]?.pulseTag, 'surge_up');
    assert.equal(mom.items[0]?.ai500Score, 88);
    assert.equal(mom.items[0]?.ai500Archetype, 'ignition');

    // 8) top_volume: BTCUSDT first; verify flat coin rangePos24hPct is null
    const topVol = scanMarketUniverse(universe, { preset: 'top_volume' });
    assert.equal(topVol.items[0]?.symbol, 'BTCUSDT');
    const flatItem = topVol.items.find((i) => i.symbol === 'FLATUSDT');
    assert.equal(flatItem?.rangePos24hPct, null);

    // 9) custom with sortBy + optional filters
    const custom = scanMarketUniverse(universe, {
      preset: 'custom',
      minChangePct: -10,
      maxChangePct: 10,
      fundingSign: 'neg',
      sortBy: 'change_asc',
    });
    assert.deepEqual(
      custom.items.map((i) => i.symbol),
      ['LOWAUSDT', 'LOWBUSDT', 'HIGHBUSDT'],
    );
  });

  test('applies optional excludeSymbols, minOpenInterestUsd, fundingSign=pos, limit clamping, and retains BTC RS benchmark when BTC is excluded', () => {
    const rows: MarketScanRow[] = [
      makeRow({ symbol: 'BTCUSDT', changePercent24h: 3.0, quoteVolume24h: 9_000_000_000, openInterestUsd: 5_000_000_000 }),
      makeRow({ symbol: 'AUSDT', changePercent24h: 6.0, openInterestUsd: 15_000_000, fundingRate: 0.0002 }),
      makeRow({ symbol: 'BUSDT', changePercent24h: 7.0, openInterestUsd: 5_000_000, fundingRate: 0.0002 }), // OI too low
      makeRow({ symbol: 'CUSDT', changePercent24h: 8.0, openInterestUsd: null, fundingRate: 0.0002 }), // missing OI filtered when minOI > 0
      makeRow({ symbol: 'DUSDT', changePercent24h: 9.0, openInterestUsd: 20_000_000, fundingRate: -0.0002 }), // neg funding
      makeRow({ symbol: 'EUSDT', changePercent24h: 10.0, openInterestUsd: 20_000_000, fundingRate: 0 }), // zero funding != pos
    ];

    const res = scanMarketUniverse(rows, {
      preset: 'rs_strong',
      excludeSymbols: ['btcusdt'],
      minOpenInterestUsd: 10_000_000,
      fundingSign: 'pos',
      limit: 0, // clamped to 1
    });

    assert.equal(res.btcChange24hPct, 3);
    assert.deepEqual(
      res.items.map((i) => i.symbol),
      ['AUSDT'],
    );
    assert.equal(res.items[0]?.rsVsBtc24hPct, 3);

    // Limit upper bound clamped to 20
    const many = Array.from({ length: 30 }, (_, idx) =>
      makeRow({ symbol: `COIN${idx}USDT`, quoteVolume24h: 10_000_000 + idx * 1000 }),
    );
    const capped = scanMarketUniverse(many, { preset: 'top_volume', limit: 50 });
    assert.equal(capped.matchedCount, 30);
    assert.equal(capped.items.length, 20);
  });

  test('handles empty input and missing BTC benchmark gracefully without NaN', () => {
    const empty = scanMarketUniverse([]);
    assert.equal(empty.items.length, 0);
    assert.equal(empty.btcChange24hPct, null);

    const noBtc = scanMarketUniverse(
      [
        makeRow({ symbol: 'SOLUSDT', changePercent24h: 4 }),
        makeRow({ symbol: 'ADAUSDT', changePercent24h: -2 }),
      ],
      { preset: 'rs_strong' },
    );
    assert.equal(noBtc.btcChange24hPct, null);
    assert.equal(noBtc.items[0]?.symbol, 'SOLUSDT');
    assert.equal(noBtc.items[0]?.rsVsBtc24hPct, null);
  });

  test('supports all custom sortBy keys without mutating caller rows', () => {
    const rows: MarketScanRow[] = [
      makeRow({
        symbol: 'AAAUSDT',
        price: 108,
        high24h: 110,
        low24h: 90,
        changePercent24h: 5,
        quoteVolume24h: 20_000_000,
        fundingRate: 0.0001,
        oiChangePct: 2,
        ai500Score: 60,
      }),
      makeRow({
        symbol: 'BBBUSDT',
        price: 92,
        high24h: 110,
        low24h: 90,
        changePercent24h: -12,
        quoteVolume24h: 10_000_000,
        fundingRate: -0.002,
        oiChangePct: 18,
        ai500Score: 85,
      }),
    ];
    const snapshot = JSON.stringify(rows);

    assert.equal(scanMarketUniverse(rows, { preset: 'custom', sortBy: 'abs_change' }).items[0]?.symbol, 'BBBUSDT');
    assert.equal(scanMarketUniverse(rows, { preset: 'custom', sortBy: 'change_desc' }).items[0]?.symbol, 'AAAUSDT');
    assert.equal(scanMarketUniverse(rows, { preset: 'custom', sortBy: 'funding_abs' }).items[0]?.symbol, 'BBBUSDT');
    assert.equal(scanMarketUniverse(rows, { preset: 'custom', sortBy: 'oi_change' }).items[0]?.symbol, 'BBBUSDT');
    assert.equal(scanMarketUniverse(rows, { preset: 'custom', sortBy: 'range_asc' }).items[0]?.symbol, 'BBBUSDT');
    assert.equal(scanMarketUniverse(rows, { preset: 'custom', sortBy: 'range_desc' }).items[0]?.symbol, 'AAAUSDT');
    assert.equal(scanMarketUniverse(rows, { preset: 'custom', sortBy: 'ai500_score' }).items[0]?.symbol, 'BBBUSDT');
    assert.equal(JSON.stringify(rows), snapshot);
  });
});

/* -------------------------------------------------------------------------- */
/*  2. computeRollingCorrelationAndBeta                                        */
/* -------------------------------------------------------------------------- */

describe('computeRollingCorrelationAndBeta', () => {
  test('returns null correlation/beta when fewer than 10 valid return pairs exist', () => {
    const shortA = closesFromReturns(100, [0.01, -0.02, 0.01, 0.03, -0.01, 0.02, -0.01, 0.01, 0.02]); // 9 returns
    const shortB = closesFromReturns(50, [0.01, -0.02, 0.01, 0.03, -0.01, 0.02, -0.01, 0.01, 0.02]);
    assert.deepEqual(computeRollingCorrelationAndBeta(shortA, shortB), {
      correlation: null,
      beta: null,
      sampleCount: 9,
    });

    assert.deepEqual(computeRollingCorrelationAndBeta([], []), {
      correlation: null,
      beta: null,
      sampleCount: 0,
    });

    assert.deepEqual(computeRollingCorrelationAndBeta(shortA, shortB, 0), {
      correlation: null,
      beta: null,
      sampleCount: 0,
    });
  });

  test('computes exact correlation and beta on linear scaled simple returns, aligned from tail', () => {
    const btcTailReturns = [
      0.01, -0.015, 0.02, 0.005, -0.01, 0.018, -0.022, 0.012, -0.004, 0.025, -0.008, 0.014,
    ];
    const symTailReturns = btcTailReturns.map((r) => r * 1.5);

    // Prepend unrelated history with different array lengths to verify tail alignment + windowing
    const btcCloses = [10, 20, 30, 40, ...closesFromReturns(50_000, btcTailReturns)];
    const symCloses = [999, ...closesFromReturns(2_000, symTailReturns)];

    const pos = computeRollingCorrelationAndBeta(symCloses, btcCloses, 12);
    assert.equal(pos.sampleCount, 12);
    assert.equal(pos.correlation, 1);
    assert.equal(pos.beta, 1.5);

    // Negative inverse beta (-0.8)
    const invCloses = closesFromReturns(100, btcTailReturns.map((r) => r * -0.8));
    const neg = computeRollingCorrelationAndBeta(invCloses, btcCloses, 12);
    assert.equal(neg.sampleCount, 12);
    assert.equal(neg.correlation, -1);
    assert.equal(neg.beta, -0.8);
  });

  test('handles flat series, NaN/zero gaps, and avoids -0', () => {
    const returns = [0.01, -0.01, 0.02, -0.02, 0.015, -0.015, 0.01, -0.005, 0.02, -0.01, 0.005, -0.01];
    const btcCloses = closesFromReturns(100, returns);
    const flatCloses = new Array<number>(btcCloses.length).fill(50);

    // Flat symbol vs moving BTC: beta = 0, correlation = null
    const flatSym = computeRollingCorrelationAndBeta(flatCloses, btcCloses, 20);
    assert.equal(flatSym.sampleCount, returns.length);
    assert.equal(flatSym.correlation, null);
    assert.equal(Object.is(flatSym.beta, 0), true);

    // Flat BTC: both null
    const flatBtc = computeRollingCorrelationAndBeta(btcCloses, flatCloses, 20);
    assert.equal(flatBtc.correlation, null);
    assert.equal(flatBtc.beta, null);

    // NaN / zero inside closes are skipped cleanly without propagating NaN
    const noisySym = [...btcCloses];
    noisySym[4] = Number.NaN; // skips transitions 3->4 and 4->5 => 10 remaining valid pairs
    const withNan = computeRollingCorrelationAndBeta(noisySym, btcCloses, 20);
    assert.equal(withNan.sampleCount, 10);
    assert.equal(withNan.correlation, 1);
    assert.equal(withNan.beta, 1);

    // One more invalid drops below 10
    noisySym[8] = 0;
    const tooFew = computeRollingCorrelationAndBeta(noisySym, btcCloses, 20);
    assert.equal(tooFew.sampleCount, 8);
    assert.equal(tooFew.correlation, null);
    assert.equal(tooFew.beta, null);
  });
});

/* -------------------------------------------------------------------------- */
/*  3. computeSymbolIndicatorsSummary                                          */
/* -------------------------------------------------------------------------- */

describe('computeSymbolIndicatorsSummary', () => {
  test('matches market/indicators.ts primitives and computes BB, ER, volRatio, and rangePosPct accurately', () => {
    // 220 strictly upward trending bars with a 3x volume spike on the final bar
    const bars: Kline[] = Array.from({ length: 220 }, (_, i) => {
      const close = 100 + i * 0.5;
      const vol = i === 219 ? 300 : 100;
      return makeBar(close, close + 1, close - 1, vol, i);
    });

    const summaries = computeSymbolIndicatorsSummary({ '1h': bars, empty: [] });
    const s = summaries['1h']!;
    const empty = summaries['empty']!;

    assert.equal(empty.barCount, 0);
    assert.equal(empty.close, null);
    assert.equal(empty.ema20, null);
    assert.equal(empty.rsi14, null);
    assert.equal(empty.bbPosPct, null);
    assert.equal(empty.efficiencyRatio, null);
    assert.equal(empty.volRatio, null);

    const closes = bars.map((b) => b.close);
    assert.equal(s.barCount, 220);
    assert.equal(s.close, 209.5);
    assert.ok(Math.abs(s.ema20! - last(ema(closes, 20))!) < 1e-5);
    assert.ok(Math.abs(s.ema50! - last(ema(closes, 50))!) < 1e-5);
    assert.ok(Math.abs(s.ema200! - last(ema(closes, 200))!) < 1e-5);
    assert.equal(s.rsi14, 100); // monotonic up -> RSI = 100
    assert.ok(Math.abs(s.rsi14! - last(rsi(closes, 14))!) < 1e-6);
    assert.ok(Math.abs(s.atr14! - last(atr(bars, 14))!) < 1e-5);
    assert.ok(s.distEma20Atr !== null && s.distEma20Atr > 0);
    assert.ok(s.atrPct !== null && s.atrPct > 0);

    // Bollinger Bands match SMA(20)
    const expectedMid = last(sma(closes, 20))!;
    assert.ok(Math.abs(s.bbMid! - expectedMid) < 1e-5);
    assert.ok(s.bbUpper! > s.bbMid! && s.bbMid! > s.bbLower!);
    assert.ok(s.bbWidthPct! > 0);
    assert.ok(s.bbPosPct !== null && s.bbPosPct >= 0 && s.bbPosPct <= 100);

    // Monotonic trend has efficiencyRatio === 1
    assert.equal(s.efficiencyRatio, 1);

    // Final bar 300 vs prior 20 bars of 100 -> exact 3.0
    assert.equal(s.volRatio, 3);

    // Trailing 20 bars: indices 200..219 => closes 200..209.5, low 199, high 210.5
    assert.equal(s.recentLow, 199);
    assert.equal(s.recentHigh, 210.5);
    const expectedRangePos = ((209.5 - 199) / (210.5 - 199)) * 100;
    assert.ok(Math.abs(s.rangePosPct! - expectedRangePos) < 0.02);
  });

  test('computes low ER for chop, null BB pos for flat prices, preserves meme-coin precision, and accepts Map input', () => {
    // Pure ping-pong chop (net move 0 over 14 steps -> ER = 0)
    const chopBars = Array.from({ length: 30 }, (_, i) => {
      const close = i % 2 === 0 ? 100 : 102;
      return makeBar(close, 103, 99, 50, i);
    });
    // Flat micro-price meme coin (1000PEPE-like scale ~ 0.00000812)
    const flatMeme = Array.from({ length: 25 }, (_, i) =>
      makeBar(0.00000812, 0.00000812, 0.00000812, 1_000_000, i),
    );

    const mapInput = new Map<string, Kline[]>([
      ['15m', chopBars],
      ['5m', flatMeme],
    ]);
    const res = computeSymbolIndicatorsSummary(mapInput);

    assert.equal(res['15m']?.efficiencyRatio, 0);
    assert.equal(res['15m']?.ema50, null); // warm-up < 50 bars
    assert.equal(res['15m']?.ema200, null);

    // Micro-price preserved without rounding to 0
    assert.equal(res['5m']?.close, 0.00000812);
    assert.equal(res['5m']?.bbMid, 0.00000812);
    assert.equal(res['5m']?.bbWidthPct, 0);
    assert.equal(res['5m']?.bbPosPct, null);
    assert.equal(res['5m']?.rangePosPct, null);
    assert.equal(res['5m']?.efficiencyRatio, 0);
    assert.equal(res['5m']?.volRatio, 1);
  });
});

/* -------------------------------------------------------------------------- */
/*  4. buildTradePlanCalculation                                               */
/* -------------------------------------------------------------------------- */

describe('buildTradePlanCalculation', () => {
  test('computes exact long market trade plan with fee + slippage adjusted sizing and net RR', () => {
    const plan = buildTradePlanCalculation(baseTradePlan());

    assert.equal(plan.seatbeltPass, true);
    assert.deepEqual(plan.blockers, []);
    assert.equal(plan.suggestedFix, undefined);
    assert.equal(plan.entryPrice, 2000);
    assert.equal(plan.stopLoss, 1960);
    assert.equal(plan.takeProfit, 2120);
    assert.equal(plan.slDistPct, 2);
    assert.equal(plan.tpDistPct, 6);

    // Step 6c: slDistPct = 2% -> required liqDist = 5%.
    // At 20x: 100/20 - 0.5 = 4.5% < 5% -> auto-lowered to floor(100 / 5.5) = 18x!
    assert.equal(plan.effectiveLeverage, 18);
    assert.ok(plan.liqToSlMultiple >= 2.5);
    assert.ok(plan.estLiquidationPrice < plan.stopLoss);
    assert.ok(plan.warnings.some((w) => w.includes('18x')));

    // Target risk = $20; netRiskUsd must NEVER exceed targetRiskUsd because qty is floored
    assert.ok(plan.netRiskUsd > 0 && plan.netRiskUsd <= 20);
    assert.ok(plan.netRiskUsd > plan.grossRiskUsd);
    assert.ok(plan.netRiskPctOfEquity <= 2);

    // Verify exact fee & slippage decomposition
    const expectedEntryFee = plan.quantity * 2000 * 0.0005;
    const expectedSlFee = plan.quantity * 1960 * 0.0005;
    const expectedTpFee = plan.quantity * 2120 * 0.0002;
    const expectedSlip = plan.quantity * (2000 + 1960) * 0.0003;
    assert.ok(Math.abs(plan.entryFeeUsd - expectedEntryFee) < 0.0002);
    assert.ok(Math.abs(plan.exitSlFeeUsd - expectedSlFee) < 0.0002);
    assert.ok(Math.abs(plan.exitTpFeeUsd! - expectedTpFee) < 0.0002);
    assert.ok(Math.abs(plan.estSlippageUsd - expectedSlip) < 0.0002);

    // Gross RR is 3.0; fee- & slippage-adjusted net RR must be strictly less than 3.0
    assert.ok(plan.netRewardUsd !== null && plan.netRewardUsd > 0);
    assert.ok(plan.netRiskRewardRatio !== null && plan.netRiskRewardRatio < 3 && plan.netRiskRewardRatio > 2.5);
    assert.ok(plan.feeShareOfRiskPct > 0 && plan.feeShareOfRiskPct < 10);
  });

  test('supports short side, passive limit maker fee savings, and optional takeProfit: null', () => {
    const marketShort = buildTradePlanCalculation(
      baseTradePlan({
        side: 'short',
        entryType: 'market',
        markPrice: 100,
        stopLoss: 103, // 3% above entry
        takeProfit: 94, // 6% below entry
        preferredLeverage: 15,
      }),
    );
    assert.equal(marketShort.seatbeltPass, true);
    // 3% * 2.5 = 7.5%; floor(100 / (7.5 + 0.5)) = 12x
    assert.equal(marketShort.effectiveLeverage, 12);
    assert.ok(marketShort.estLiquidationPrice > marketShort.stopLoss);
    assert.ok(marketShort.liqToSlMultiple >= 2.5);

    // Passive limit short (entryPrice 101 > markPrice 100) pays maker fee & zero entry slippage
    const limitShortNoTp = buildTradePlanCalculation(
      baseTradePlan({
        side: 'short',
        entryType: 'limit',
        markPrice: 100,
        entryPrice: 101,
        stopLoss: 104.03, // 3% above 101
        takeProfit: null,
        preferredLeverage: 10,
      }),
    );
    assert.equal(limitShortNoTp.seatbeltPass, true);
    assert.equal(limitShortNoTp.effectiveLeverage, 10);
    assert.equal(limitShortNoTp.takeProfit, null);
    assert.equal(limitShortNoTp.tpDistPct, null);
    assert.equal(limitShortNoTp.exitTpFeeUsd, null);
    assert.equal(limitShortNoTp.netRewardUsd, null);
    assert.equal(limitShortNoTp.netRiskRewardRatio, null);
    // Passive limit maker fee (0.02%) < taker fee (0.05%) on same unit price
    const expectedMakerEntryFee = limitShortNoTp.quantity * 101 * 0.0002;
    const expectedExitOnlySlip = limitShortNoTp.quantity * 104.03 * 0.0003;
    assert.ok(Math.abs(limitShortNoTp.entryFeeUsd - expectedMakerEntryFee) < 0.0002);
    assert.ok(Math.abs(limitShortNoTp.estSlippageUsd - expectedExitOnlySlip) < 0.0002);
  });

  test('matches RiskEngine Step 6c leverage down-clamp 1:1 across stop distances (zero drift)', () => {
    const engine = new RiskEngine();
    const cfg = defaultStrategyConfig();
    cfg.riskControl.maxPositions = 6;
    cfg.riskControl.btcEthMaxLeverage = 20;
    cfg.riskControl.altcoinMaxLeverage = 20;
    cfg.riskControl.requireStopLoss = true;
    cfg.riskControl.requireTakeProfit = false;
    cfg.riskControl.minConfidence = 0;
    cfg.riskControl.minRiskRewardRatio = 0;
    cfg.riskControl.marginBasedLimit = true;
    cfg.riskControl.maxMarginUsage = 95;
    cfg.riskControl.minStopLossFeeMultiple = 3;
    cfg.riskControl.fallbackRoundTripFeeRate = 0.001;

    const rules = { tickSize: 0.01, stepSize: 0.01, minQty: 0.01, minNotional: 5, maxLeverage: 20 };
    const qtyDecimals = stepDecimals(String(rules.stepSize));

    // Includes the exact 3.82% boundary where 0.4% MMR would falsely permit 10x while RiskEngine requires 9x!
    for (const slPct of [0.8, 1.5, 2.0, 3.0, 3.82, 5.5, 10.0, 15.0]) {
      const entry = 100;
      const stopLoss = Number((entry * (1 - slPct / 100)).toFixed(2));
      const plan = buildTradePlanCalculation({
        symbol: 'SOLUSDT',
        side: 'long',
        entryType: 'market',
        markPrice: entry,
        stopLoss,
        takeProfit: null,
        equityUsd: 1000,
        availableMarginUsd: 950,
        existingRiskUsd: 0,
        riskPct: 2,
        preferredLeverage: 20,
        maxLeverage: 20,
        minLiqToSlMultiple: 2.5,
        maintMarginRate: 0.004,
        symbolRules: rules,
      });

      assert.equal(plan.seatbeltPass, true, `slPct=${slPct} should pass calculator`);

      const snap = { symbol: 'SOLUSDT', price: entry } as MarketSnapshot;
      const env: RiskEnvironment = {
        config: cfg,
        account: { equity: 1000, availableBalance: 950, marginUsed: 0, positionCount: 0 },
        positions: new Map(),
        snapshots: new Map([['SOLUSDT', snap]]),
        minNotionalOf: () => rules.minNotional,
        quantityFor: (_s, notional, px) => roundDownToStep(notional / px, rules.stepSize, qtyDecimals),
        exchangeMaxLeverageOf: () => rules.maxLeverage,
        tickSizeOf: () => rules.tickSize,
        entriesThisCycle: 0,
        entriesLastHour: 0,
        minLiquidationToStopMultiple: 2.5,
      };

      const decision: Decision = {
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'market',
        confidence: 80,
        leverage: 20, // feed raw 20x to verify RiskEngine clamps to the exact same effectiveLeverage
        positionSizeUsd: plan.notionalUsd,
        stopLoss: plan.stopLoss,
        takeProfit: null,
        riskUsd: plan.grossRiskUsd,
        reducePercent: null,
        reduceQuantity: null,
        setupScore: null,
        setupScoreBasis: '',
        reasoning: 'parity test',
        adjustments: [],
      };

      const verdict = engine.review([decision], env);
      assert.equal(verdict.rejected.length, 0, `slPct=${slPct} rejected: ${verdict.rejected[0]?.reason}`);
      assert.equal(verdict.approved.length, 1);
      assert.equal(
        verdict.approved[0]?.leverage,
        plan.effectiveLeverage,
        `leverage mismatch at slPct=${slPct}`,
      );
    }
  });

  test('blocks thin balance, minNotional, minQty, excessive single/total risk, tight fee-violating stop, ultra-wide stop, and breached limit stop', () => {
    // 1) Thin available margin
    const thinMargin = buildTradePlanCalculation(
      baseTradePlan({ equityUsd: 1000, availableMarginUsd: 10, riskPct: 3 }),
    );
    assert.equal(thinMargin.seatbeltPass, false);
    assert.ok(thinMargin.blockers.some((b) => b.includes('可用保证金')));
    assert.ok(thinMargin.suggestedFix);

    // 2) Below minNotional
    const smallNotional = buildTradePlanCalculation(
      baseTradePlan({
        equityUsd: 50,
        availableMarginUsd: 50,
        markPrice: 100,
        stopLoss: 90, // 10% stop -> ~$5 notional
        riskPct: 1,
        symbolRules: { tickSize: 0.01, stepSize: 0.001, minQty: 0.001, minNotional: 20 },
      }),
    );
    assert.equal(smallNotional.seatbeltPass, false);
    assert.ok(smallNotional.blockers.some((b) => b.includes('最小名义')));

    // 3) Below minQty (rounds down to 0)
    const zeroQty = buildTradePlanCalculation(
      baseTradePlan({
        equityUsd: 20,
        availableMarginUsd: 20,
        markPrice: 60000,
        stopLoss: 57000,
        takeProfit: 66000,
        riskPct: 1,
        symbolRules: { tickSize: 0.1, stepSize: 0.001, minQty: 0.001, minNotional: 5 },
      }),
    );
    assert.equal(zeroQty.seatbeltPass, false);
    assert.equal(zeroQty.quantity, 0);
    assert.ok(zeroQty.blockers.some((b) => b.includes('最小下单量')));

    // 4) Single trade risk > maxSingleRiskPct
    const overSingle = buildTradePlanCalculation(baseTradePlan({ riskPct: 6, maxSingleRiskPct: 5 }));
    assert.equal(overSingle.seatbeltPass, false);
    assert.ok(overSingle.blockers.some((b) => b.includes('超过硬上限')));

    // 5) Total portfolio risk > maxTotalRiskPct (20% of 1000 = $200)
    const overTotal = buildTradePlanCalculation(
      baseTradePlan({ existingRiskUsd: 190, riskPct: 2, maxTotalRiskPct: 20 }),
    );
    assert.equal(overTotal.seatbeltPass, false);
    assert.ok(overTotal.blockers.some((b) => b.includes('组合总止损风险')));

    // 6) Stop too tight to cover 3x round-trip fee (0.30%)
    const tightStop = buildTradePlanCalculation(
      baseTradePlan({ markPrice: 1000, stopLoss: 998.5, takeProfit: 1010 }), // 0.15% < 0.30%
    );
    assert.equal(tightStop.seatbeltPass, false);
    assert.ok(tightStop.blockers.some((b) => b.includes('往返手续费')));

    // 7) Stop too wide even for 1x leverage (45% * 2.5 = 112.5% > 99.5%)
    const ultraWide = buildTradePlanCalculation(
      baseTradePlan({ markPrice: 100, stopLoss: 55, takeProfit: 200 }),
    );
    assert.equal(ultraWide.seatbeltPass, false);
    assert.equal(ultraWide.effectiveLeverage, 1);
    assert.ok(ultraWide.blockers.some((b) => b.includes('1x')));

    // 8) Limit order whose stop is already breached by current markPrice
    const breachedLimit = buildTradePlanCalculation(
      baseTradePlan({
        side: 'long',
        entryType: 'limit',
        markPrice: 94,
        entryPrice: 98,
        stopLoss: 95,
        takeProfit: 108,
      }),
    );
    assert.equal(breachedLimit.seatbeltPass, false);
    assert.ok(breachedLimit.blockers.some((b) => b.includes('已失效')));
  });

  test('handles scientific-notation tickSize (1e-7), tick snapping to valid side, and zero/NaN invalid inputs safely', () => {
    const meme = buildTradePlanCalculation({
      symbol: '1000PEPEUSDT',
      side: 'long',
      entryType: 'market',
      markPrice: 0.0000123,
      stopLoss: 0.0000118,
      takeProfit: 0.0000138,
      equityUsd: 500,
      availableMarginUsd: 500,
      existingRiskUsd: 0,
      riskPct: 2,
      symbolRules: {
        tickSize: 1e-7,
        stepSize: 1,
        minQty: 1,
        minNotional: 5,
        maxLeverage: 20,
      },
    });
    assert.equal(meme.seatbeltPass, true);
    assert.equal(meme.entryPrice, 0.0000123);
    assert.equal(meme.stopLoss, 0.0000118);
    assert.equal(meme.takeProfit, 0.0000138);
    assert.ok(meme.quantity > 0);
    assert.ok(meme.estLiquidationPrice > 0 && meme.estLiquidationPrice < meme.stopLoss);

    // Valid raw stop that rounds onto entry gets snapped strictly 1 tick into valid side
    const snapped = buildTradePlanCalculation(
      baseTradePlan({
        markPrice: 100.04, // rounds to 100.0
        stopLoss: 100.01, // raw < 100.04, rounds to 100.0 -> snapped to 99.9
        takeProfit: 100.045, // raw > 100.04, rounds to 100.0 -> snapped to 100.1
        minStopLossFeeMultiple: 0,
        symbolRules: { tickSize: 0.1, stepSize: 0.1, minQty: 0.1, minNotional: 5 },
      }),
    );
    assert.equal(snapped.entryPrice, 100);
    assert.equal(snapped.stopLoss, 99.9);
    assert.equal(snapped.takeProfit, 100.1);

    // Zero / NaN / wrong-side inputs never throw or produce NaN
    const invalidCases: TradePlanInput[] = [
      baseTradePlan({ equityUsd: 0 }),
      baseTradePlan({ markPrice: Number.NaN }),
      baseTradePlan({ stopLoss: 2050 }), // wrong side for long
      baseTradePlan({ takeProfit: 1950 }), // wrong side for long
      baseTradePlan({ symbolRules: { tickSize: 0, stepSize: 0.01, minQty: 0, minNotional: 5 } }),
      baseTradePlan({ riskPct: Number.POSITIVE_INFINITY }),
    ];
    for (const c of invalidCases) {
      const r = buildTradePlanCalculation(c);
      assert.equal(r.seatbeltPass, false);
      assert.ok(r.blockers.length >= 1);
      for (const value of Object.values(r)) {
        if (typeof value === 'number') {
          assert.equal(Number.isFinite(value), true, 'must never emit NaN/Infinity');
        }
      }
    }
  });

  test('warns on marketable limit (taker fees), stricter maintMarginRate, tiny riskPct, high fee share, and negative netRewardUsd', () => {
    // Marketable long limit (entryPrice 101 > markPrice 100) pays taker fee + entry slippage
    const marketable = buildTradePlanCalculation(
      baseTradePlan({
        side: 'long',
        entryType: 'limit',
        markPrice: 100,
        entryPrice: 101,
        stopLoss: 99.8, // 1.19% from entry, but only 0.20% from markPrice < 0.30% -> M1.3 blocker!
        takeProfit: 101.05, // tiny TP -> netRewardUsd <= 0 after taker + maker + slippage
        riskPct: 0.1, // below 0.2% warning
        preferredLeverage: 50, // exceeds maxLeverage 20 warning
      }),
    );
    assert.equal(marketable.seatbeltPass, false);
    assert.ok(marketable.warnings.some((w) => w.includes('Taker')));
    assert.ok(marketable.warnings.some((w) => w.includes('0.20%')));
    assert.ok(marketable.warnings.some((w) => w.includes('20x')));
    assert.ok(marketable.blockers.some((b) => b.includes('立即成交型限价单')));

    // High fee share warning & negative netRewardUsd warning on ultra-tight stop/TP (with fee multiple disabled)
    const highFee = buildTradePlanCalculation(
      baseTradePlan({
        markPrice: 1000,
        stopLoss: 997, // 0.30% stop -> fee ~0.10% / ~0.46% ≈ 21.7% >= 20%
        takeProfit: 1000.5, // +0.05% gross < 0.05% taker + 0.02% maker + 0.03% slip = 0.10%
        riskPct: 2,
        minStopLossFeeMultiple: 0,
      }),
    );
    assert.equal(highFee.seatbeltPass, true);
    assert.ok(highFee.feeShareOfRiskPct >= 20);
    assert.ok(highFee.warnings.some((w) => w.includes('手续费占净风险')));
    assert.ok(highFee.netRewardUsd !== null && highFee.netRewardUsd <= 0);
    assert.ok(highFee.warnings.some((w) => w.includes('止盈净收益')));

    // Caller-supplied stricter maintMarginRate (1.5% > RiskEngine 0.5% floor) clamps leverage further
    const strictMmr = buildTradePlanCalculation(
      baseTradePlan({
        markPrice: 100,
        stopLoss: 96, // 4% * 2.5 = 10%
        takeProfit: null,
        preferredLeverage: 20,
        maintMarginRate: 0.015, // floor(100 / (10 + 1.5)) = 8x (vs 9x at 0.5%)
      }),
    );
    assert.equal(strictMmr.seatbeltPass, true);
    assert.equal(strictMmr.effectiveLeverage, 8);
  });
});

/* -------------------------------------------------------------------------- */
/*  5. simulatePortfolioStress                                                 */
/* -------------------------------------------------------------------------- */

describe('simulatePortfolioStress', () => {
  const btcReturns = [
    0.01, -0.02, 0.015, -0.012, 0.022, -0.018, 0.008, -0.025, 0.019, -0.007, 0.011, -0.014,
  ];
  const ethReturns = btcReturns.map((r, i) => r * 1.2 + (i % 2 === 0 ? 0.0005 : -0.0005));
  const bnbReturns = btcReturns.map((r, i) => r * 1.1 + (i % 3 === 0 ? 0.0004 : -0.0004));
  const uncorrelatedReturns = [
    0.02, 0.015, -0.01, -0.02, 0.005, 0.025, -0.022, -0.008, 0.012, 0.018, -0.015, -0.01,
  ];

  test('detects same-side high-correlation ETH+BNB double-stop amplified_risk scenario', () => {
    const res = simulatePortfolioStress({
      equityUsd: 100,
      openPositions: [
        {
          symbol: 'ETHUSDT',
          side: 'long',
          notionalUsd: 120,
          entryPrice: 2000,
          markPrice: 2000,
          stopLoss: 1938, // -3.1% -> -$3.72
          marginUsed: 12,
          betaToBtc: 1.2,
        },
      ],
      proposed: [
        {
          symbol: 'bnb-usdt',
          side: 'long',
          notionalUsd: 120,
          entryPrice: 600,
          markPrice: 600,
          stopLoss: 581.4, // -3.1% -> -$3.72
          marginUsed: 12,
          betaToBtc: 1.1,
        },
      ],
      returnsBySymbol: new Map([
        ['BTCUSDT', btcReturns],
        ['ethusdt', ethReturns],
        ['BNBUSDT', bnbReturns],
      ]),
    });

    assert.equal(res.totalMarginUsed, 24);
    assert.equal(res.marginUtilizationPct, 24);
    assert.equal(res.totalNotionalUsd, 240);
    assert.equal(res.grossLeverage, 2.4);
    // Net BTC beta notional = 120*1.2 + 120*1.1 = 276
    assert.equal(res.netBtcBetaNotionalUsd, 276);
    assert.equal(res.netBtcBetaRatio, 2.76);

    // High correlation pair flagged as amplified_risk
    assert.equal(res.highCorrelationPairs.length, 1);
    assert.equal(res.highCorrelationPairs[0]?.symbolA, 'ETHUSDT');
    assert.equal(res.highCorrelationPairs[0]?.symbolB, 'BNBUSDT');
    assert.equal(res.highCorrelationPairs[0]?.relation, 'amplified_risk');
    assert.ok(res.highCorrelationPairs[0]!.correlation >= 0.95);

    // Worst-case stop risk = 3.72 + 3.72 = 7.44 (-7.44% double-stop!)
    assert.equal(res.totalWorstCaseStopRiskUsd, 7.44);
    assert.equal(res.totalWorstCaseStopRiskPct, 7.44);

    // Default 6 shocks: [-8, -5, -3, 3, 5, 8]
    assert.deepEqual(
      res.scenarios.map((s) => s.shockPct),
      [-8, -5, -3, 3, 5, 8],
    );

    // At -3% BTC shock: ETH drops -3.6% (stopped at -3.1%), BNB drops -3.3% (stopped at -3.1%) -> DOUBLE STOP!
    const shockNeg3 = res.scenarios.find((s) => s.shockPct === -3)!;
    assert.equal(shockNeg3.stoppedOutCount, 2);
    assert.deepEqual(shockNeg3.stoppedOutSymbols, ['ETHUSDT', 'BNBUSDT']);
    assert.equal(shockNeg3.totalPnlUsd, -7.44);
    assert.equal(shockNeg3.totalPnlPct, -7.44);

    // At -8% BTC shock: still clamped strictly at stopLoss -> -$7.44
    const shockNeg8 = res.scenarios.find((s) => s.shockPct === -8)!;
    assert.equal(shockNeg8.stoppedOutCount, 2);
    assert.equal(shockNeg8.totalPnlUsd, -7.44);

    // At +5% BTC shock: ETH +6% (+$7.20) + BNB +5.5% (+$6.60) = +$13.80
    const shockPos5 = res.scenarios.find((s) => s.shockPct === 5)!;
    assert.equal(shockPos5.stoppedOutCount, 0);
    assert.deepEqual(shockPos5.stoppedOutSymbols, []);
    assert.equal(shockPos5.totalPnlUsd, 13.8);
    assert.equal(shockPos5.totalPnlPct, 13.8);
  });

  test('classifies opposite-side high-correlation pair as hedged and cancels net BTC beta', () => {
    const res = simulatePortfolioStress({
      equityUsd: 100,
      openPositions: [
        {
          symbol: 'ETHUSDT',
          side: 'long',
          notionalUsd: 100,
          entryPrice: 2000,
          markPrice: 2000,
          stopLoss: 1940, // -3%
          marginUsed: 10,
          betaToBtc: 1.0,
        },
      ],
      proposed: [
        {
          symbol: 'BNBUSDT',
          side: 'short',
          notionalUsd: 100,
          entryPrice: 600,
          markPrice: 600,
          stopLoss: 618, // +3%
          marginUsed: 10,
          betaToBtc: 1.0,
        },
      ],
      returnsBySymbol: {
        BTCUSDT: btcReturns,
        ETHUSDT: ethReturns,
        BNBUSDT: bnbReturns,
      },
      shocksPct: [-5, -2, 2, 5],
    });

    assert.equal(res.netBtcBetaNotionalUsd, 0);
    assert.equal(res.netBtcBetaRatio, 0);
    assert.equal(res.highCorrelationPairs.length, 1);
    assert.equal(res.highCorrelationPairs[0]?.relation, 'hedged');

    // Inside stops (-2%): exact hedge -> $0 PnL, 0 stopped out
    const neg2 = res.scenarios.find((s) => s.shockPct === -2)!;
    assert.equal(neg2.stoppedOutCount, 0);
    assert.equal(neg2.totalPnlUsd, 0);

    // Beyond stop (-5%): long ETH stopped at -$3, short BNB wins +$5 -> net +$2, only 1 stopped
    const neg5 = res.scenarios.find((s) => s.shockPct === -5)!;
    assert.equal(neg5.stoppedOutCount, 1);
    assert.deepEqual(neg5.stoppedOutSymbols, ['ETHUSDT']);
    assert.equal(neg5.totalPnlUsd, 2);

    // Beyond stop (+5%): short BNB stopped at -$3, long ETH wins +$5 -> net +$2
    const pos5 = res.scenarios.find((s) => s.shockPct === 5)!;
    assert.equal(pos5.stoppedOutCount, 1);
    assert.deepEqual(pos5.stoppedOutSymbols, ['BNBUSDT']);
    assert.equal(pos5.totalPnlUsd, 2);
  });

  test('auto-derives beta from returnsBySymbol, ignores low-correlation pairs, caps unprotected isolated loss, and handles zero equity / empty / micro-price edge cases', () => {
    const derived = simulatePortfolioStress({
      equityUsd: 200,
      openPositions: [
        {
          symbol: 'ETHUSDT',
          side: 'long',
          notionalUsd: 100,
          entryPrice: 2000,
          markPrice: 2000,
          stopLoss: null, // unprotected -> capped at isolated marginUsed ($15)
          marginUsed: 15,
        },
        {
          symbol: 'SOLUSDT',
          side: 'long',
          notionalUsd: 100,
          entryPrice: 0.000001, // micro-price tolerance check
          markPrice: 0.000001,
          stopLoss: 0.00000097, // -3%
          marginUsed: 10,
          betaToBtc: 1.0,
        },
      ],
      returnsBySymbol: {
        BTCUSDT: btcReturns,
        ETHUSDT: ethReturns, // beta ≈ 1.2
        SOLUSDT: uncorrelatedReturns, // low correlation vs ETH
      },
      shocksPct: [-20, -2.9],
    });

    // Low correlation pair is NOT flagged
    assert.equal(derived.highCorrelationPairs.length, 0);
    // ETH beta auto-derived near 1.2 (not default 1.0)
    assert.ok(derived.netBtcBetaNotionalUsd > 215 && derived.netBtcBetaNotionalUsd < 225);

    // On -20% shock: ETH unprotected raw loss ~-$24 is capped at isolated margin -$15; SOL stopped at -$3
    const crash = derived.scenarios.find((s) => s.shockPct === -20)!;
    assert.equal(crash.totalPnlUsd, -18);
    assert.deepEqual(crash.stoppedOutSymbols, ['SOLUSDT']);

    // On -2.9% shock: micro-price SOL at 0.000000971 MUST NOT falsely trigger stopLoss 0.00000097
    const mild = derived.scenarios.find((s) => s.shockPct === -2.9)!;
    assert.equal(mild.stoppedOutCount, 0);

    // Zero equity / empty positions / NaN rows produce clean zeroes
    const empty = simulatePortfolioStress({
      equityUsd: 0,
      openPositions: [
        {
          symbol: 'BADUSDT',
          side: 'long',
          notionalUsd: Number.NaN,
          entryPrice: 100,
          markPrice: 100,
          stopLoss: 95,
          marginUsed: 10,
        },
      ],
    });
    assert.equal(empty.totalMarginUsed, 0);
    assert.equal(empty.marginUtilizationPct, 0);
    assert.equal(empty.grossLeverage, 0);
    assert.equal(empty.netBtcBetaRatio, 0);
    assert.equal(empty.totalWorstCaseStopRiskPct, 0);
    assert.equal(empty.scenarios.length, 6);
    assert.equal(empty.scenarios[0]?.totalPnlUsd, 0);
  });

  test('flags same-symbol overlap with r=1, does not fabricate profit on already-breached stops, and handles negative beta sign', () => {
    const res = simulatePortfolioStress({
      equityUsd: 100,
      openPositions: [
        {
          symbol: 'BTCUSDT',
          side: 'long',
          notionalUsd: 100,
          entryPrice: 100,
          markPrice: 100,
          stopLoss: 102, // already breached above mark for a long
          marginUsed: 10,
        },
      ],
      proposed: [
        {
          symbol: 'btcusdt',
          side: 'short',
          notionalUsd: 50,
          entryPrice: 100,
          markPrice: 100,
          stopLoss: 105,
          marginUsed: 5,
        },
        {
          symbol: 'INVUSDT',
          side: 'short',
          notionalUsd: 100,
          entryPrice: 10,
          markPrice: 10,
          stopLoss: 11,
          marginUsed: 10,
          betaToBtc: -0.5, // shorting an inverse asset yields +50 net long BTC beta
        },
      ],
      shocksPct: [-4, 4],
    });

    // Net BTC beta = (+100 * 1) + (-50 * 1) + (-100 * -0.5) = +100
    assert.equal(res.netBtcBetaNotionalUsd, 100);
    assert.equal(res.highCorrelationPairs.length, 1);
    assert.equal(res.highCorrelationPairs[0]?.correlation, 1);
    assert.equal(res.highCorrelationPairs[0]?.relation, 'hedged');

    // Already-breached long stop at 102 when mark is 100 must NOT fabricate +$2 profit on +4% or -4% shock
    const pos4 = res.scenarios.find((s) => s.shockPct === 4)!;
    const breachedLongPos = pos4.positions.find((p) => p.symbol === 'BTCUSDT' && p.side === 'long')!;
    assert.equal(breachedLongPos.stoppedOut, true);
    assert.equal(breachedLongPos.pnlUsd, 0);

    const neg4 = res.scenarios.find((s) => s.shockPct === -4)!;
    const breachedLongNeg = neg4.positions.find((p) => p.symbol === 'BTCUSDT' && p.side === 'long')!;
    assert.equal(breachedLongNeg.stoppedOut, true);
    assert.equal(breachedLongNeg.pnlUsd, -4);
  });
});
