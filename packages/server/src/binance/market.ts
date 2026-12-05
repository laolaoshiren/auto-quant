import type { Kline, Timeframe } from '@aq/shared';
import { createLogger } from '../logger.js';
import type { BinanceRest } from './rest.js';
import { normalizeSymbol } from './symbols.js';
import type {
  BinanceKlineTuple,
  BinanceOpenInterest,
  BinanceOpenInterestHist,
  BinancePremiumIndex,
  BinanceTicker24h,
} from './types.js';

const log = createLogger('binance:market');

/** Public market-data endpoints. No credentials required. */
export class BinanceMarketData {
  constructor(private readonly rest: BinanceRest) {}

  /** 按币安服务端时钟偏移校正后的当前毫秒时间戳（供 K 线分桶缓存与纯量化收盘对齐复用）。 */
  serverNowMs(): number {
    const fn = (this.rest as { serverNowMs?: () => number }).serverNowMs;
    if (typeof fn === 'function') {
      const t = fn.call(this.rest);
      if (Number.isFinite(t) && t > 0) return t;
    }
    return Date.now();
  }

  /**
   * Candlesticks. Binance caps `limit` at 1500 and returns them oldest-first.
   *
   * The final candle is *in progress*; callers that compute indicators must
   * decide explicitly whether to drop it (we do, see `fetchClosedKlines`).
   */
  async klines(symbol: string, interval: Timeframe, limit = 100): Promise<Kline[]> {
    const rows = await this.rest.publicGet<BinanceKlineTuple[]>('/fapi/v1/klines', {
      symbol: normalizeSymbol(symbol),
      interval,
      limit: Math.min(limit, 1500),
    });
    if (!Array.isArray(rows)) return [];
    const out: Kline[] = [];
    for (const row of rows) {
      const parsed = parseBinanceKline(row);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  /** 按起止时间戳拉取历史 K 线（用于平仓后 +4h/+12h 反事实复盘回验）。 */
  async klinesInRange(
    symbol: string,
    interval: Timeframe,
    startTime: number,
    endTime: number,
    limit = 24,
  ): Promise<Kline[]> {
    const rows = await this.rest.publicGet<BinanceKlineTuple[]>('/fapi/v1/klines', {
      symbol: normalizeSymbol(symbol),
      interval,
      startTime: Math.max(0, Math.trunc(startTime)),
      endTime: Math.max(0, Math.trunc(endTime)),
      limit: Math.min(Math.max(1, Math.trunc(limit)), 1500),
    });
    if (!Array.isArray(rows)) return [];
    const out: Kline[] = [];
    for (const row of rows) {
      const parsed = parseBinanceKline(row);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  /**
   * 按起止时间戳拉取历史 8h 资金费率序列（用于纯量化 WFO 回测还原真实持仓资金费现金流）。
   */
  async fundingRateHistory(
    symbol: string,
    startTime: number,
    endTime: number,
    limit = 1000,
  ): Promise<Array<{ fundingTime: number; fundingRate: number }>> {
    try {
      const rows = await this.rest.publicGet<
        Array<{ symbol: string; fundingRate: string; fundingTime: number }>
      >('/fapi/v1/fundingRate', {
        symbol: normalizeSymbol(symbol),
        startTime: Math.max(0, Math.trunc(startTime)),
        endTime: Math.max(0, Math.trunc(endTime)),
        limit: Math.min(Math.max(1, Math.trunc(limit)), 1000),
      });
      if (!Array.isArray(rows)) return [];
      const out: Array<{ fundingTime: number; fundingRate: number }> = [];
      for (const r of rows) {
        if (!r || typeof r !== 'object') continue;
        const fundingTime = Number(r.fundingTime);
        const fundingRate = Number(r.fundingRate);
        if (!Number.isFinite(fundingTime) || !Number.isFinite(fundingRate)) continue;
        out.push({ fundingTime, fundingRate });
      }
      out.sort((a, b) => a.fundingTime - b.fundingTime);
      return out;
    } catch (error) {
      log.debug(`fundingRateHistory failed for ${symbol}: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * Klines with the live, unfinished candle removed.
   *
   * Feeding a partial candle into EMA/RSI/MACD makes indicators jitter on every
   * poll and produces phantom crossovers, so every indicator path uses this.
   */
  async fetchClosedKlines(symbol: string, interval: Timeframe, limit = 100): Promise<Kline[]> {
    const rows = await this.klines(symbol, interval, limit + 1);
    if (rows.length === 0) return [];
    const serverNowFn = (this.rest as { serverNowMs?: () => number }).serverNowMs;
    const now = typeof serverNowFn === 'function' ? serverNowFn.call(this.rest) : Date.now();
    return rows.filter((k) => k.closeTime < now);
  }

  async ticker24h(symbol?: string): Promise<BinanceTicker24h[]> {
    const response = await this.rest.publicGet<BinanceTicker24h[] | BinanceTicker24h>(
      '/fapi/v1/ticker/24hr',
      symbol ? { symbol: normalizeSymbol(symbol) } : {},
    );
    const list = Array.isArray(response) ? response : response && typeof response === 'object' ? [response] : [];
    return list.filter(
      (row): row is BinanceTicker24h =>
        Boolean(row && typeof row === 'object' && typeof row.symbol === 'string' && row.symbol.length > 0),
    );
  }

  /**
   * Mark price, index price and the current funding rate.
   * With no symbol, Binance returns the whole universe in one weighted call.
   */
  async premiumIndex(symbol?: string): Promise<BinancePremiumIndex[]> {
    const response = await this.rest.publicGet<BinancePremiumIndex[] | BinancePremiumIndex>(
      '/fapi/v1/premiumIndex',
      symbol ? { symbol: normalizeSymbol(symbol) } : {},
    );
    const list = Array.isArray(response) ? response : response && typeof response === 'object' ? [response] : [];
    return list.filter(
      (row): row is BinancePremiumIndex =>
        Boolean(row && typeof row === 'object' && typeof row.symbol === 'string' && row.symbol.length > 0),
    );
  }

  async openInterest(symbol: string): Promise<number | null> {
    try {
      const response = await this.rest.publicGet<BinanceOpenInterest>('/fapi/v1/openInterest', {
        symbol: normalizeSymbol(symbol),
      });
      const value = Number(response.openInterest);
      return Number.isFinite(value) ? value : null;
    } catch (error) {
      log.debug(`openInterest failed for ${symbol}: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Historical open interest. Only the last 30 days are available and the
   * granularity is limited (`5m`, `15m`, `30m`, `1h`, `2h`, `4h`, `6h`, `12h`,
   * `1d`). Requesting more than 500 points in one call is rejected.
   */
  async openInterestHist(
    symbol: string,
    period: '5m' | '15m' | '30m' | '1h' | '2h' | '4h' | '6h' | '12h' | '1d' = '1h',
    limit = 48,
  ): Promise<BinanceOpenInterestHist[]> {
    try {
      const rows = await this.rest.publicGet<BinanceOpenInterestHist[]>('/futures/data/openInterestHist', {
        symbol: normalizeSymbol(symbol),
        period,
        limit: Math.min(limit, 500),
      });
      if (!Array.isArray(rows)) return [];
      return rows.filter(
        (r) =>
          Boolean(r && typeof r === 'object') &&
          Number.isFinite(Number(r.sumOpenInterest)) &&
          Number.isFinite(Number(r.timestamp)),
      );
    } catch (error) {
      log.debug(`openInterestHist failed for ${symbol}: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * Taker buy/sell volume, used as a free stand-in for paid order-flow feeds.
   * Returns rows oldest-first.
   */
  async takerBuySellVolume(
    symbol: string,
    period: '5m' | '15m' | '30m' | '1h' | '2h' | '4h' | '6h' | '12h' | '1d' = '1h',
    limit = 24,
  ): Promise<Array<{ buyVol: number; sellVol: number; timestamp: number }>> {
    try {
      // Payload: [{ buySellRatio, buyVol, sellVol, timestamp }, ...]
      const rows = await this.rest.publicGet<
        Array<{ buySellRatio: string; buyVol: string; sellVol: string; timestamp: number }>
      >('/futures/data/takerlongshortRatio', {
        symbol: normalizeSymbol(symbol),
        period,
        limit: Math.min(limit, 500),
      });
      if (!Array.isArray(rows)) return [];
      const out: Array<{ buyVol: number; sellVol: number; timestamp: number }> = [];
      for (const r of rows) {
        if (!r || typeof r !== 'object') continue;
        const ts = Number(r.timestamp);
        if (!Number.isFinite(ts)) continue;
        const buyVol = Number(r.buyVol);
        const sellVol = Number(r.sellVol);
        out.push({
          buyVol: Number.isFinite(buyVol) && buyVol >= 0 ? buyVol : 0,
          sellVol: Number.isFinite(sellVol) && sellVol >= 0 ? sellVol : 0,
          timestamp: ts,
        });
      }
      return out;
    } catch (error) {
      log.debug(`takerBuySellVolume failed for ${symbol}: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * Long/short account ratio — a useful sentiment input that costs one call.
   */
  async longShortRatio(
    symbol: string,
    period: '5m' | '15m' | '30m' | '1h' | '2h' | '4h' | '6h' | '12h' | '1d' = '1h',
    limit = 24,
  ): Promise<Array<{ longAccount: number; shortAccount: number; timestamp: number }>> {
    try {
      const rows = await this.rest.publicGet<
        Array<{ longAccount: string; shortAccount: string; timestamp: number }>
      >('/futures/data/globalLongShortAccountRatio', {
        symbol: normalizeSymbol(symbol),
        period,
        limit: Math.min(limit, 500),
      });
      if (!Array.isArray(rows)) return [];
      const out: Array<{ longAccount: number; shortAccount: number; timestamp: number }> = [];
      for (const r of rows) {
        if (!r || typeof r !== 'object') continue;
        const longAccount = Number(r.longAccount);
        const shortAccount = Number(r.shortAccount);
        const timestamp = Number(r.timestamp);
        if (!Number.isFinite(longAccount) || !Number.isFinite(shortAccount) || !Number.isFinite(timestamp)) {
          continue;
        }
        out.push({ longAccount, shortAccount, timestamp });
      }
      return out;
    } catch (error) {
      log.debug(`longShortRatio failed for ${symbol}: ${(error as Error).message}`);
      return [];
    }
  }
}

function parseBinanceKline(row: unknown): Kline | null {
  if (!Array.isArray(row) || row.length < 11) return null;
  const openTime = Number(row[0]);
  const open = Number(row[1]);
  const high = Number(row[2]);
  const low = Number(row[3]);
  const close = Number(row[4]);
  const volume = Number(row[5]);
  const closeTime = Number(row[6]);
  const quoteVolume = Number(row[7]);
  const trades = Number(row[8]);
  const takerBuyBase = Number(row[9]);
  const takerBuyQuote = Number(row[10]);

  if (
    !Number.isFinite(openTime) ||
    !Number.isFinite(closeTime) ||
    openTime <= 0 ||
    closeTime < openTime ||
    !Number.isFinite(open) ||
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    !Number.isFinite(close) ||
    open <= 0 ||
    high <= 0 ||
    low <= 0 ||
    close <= 0 ||
    high < low ||
    !Number.isFinite(volume) ||
    volume < 0 ||
    !Number.isFinite(quoteVolume) ||
    quoteVolume < 0 ||
    !Number.isFinite(trades) ||
    trades < 0 ||
    !Number.isFinite(takerBuyBase) ||
    takerBuyBase < 0 ||
    !Number.isFinite(takerBuyQuote) ||
    takerBuyQuote < 0
  ) {
    return null;
  }

  return {
    openTime,
    open,
    high,
    low,
    close,
    volume,
    closeTime,
    quoteVolume,
    trades,
    takerBuyBase,
    takerBuyQuote,
  };
}

/** Positional kline tuple → named object. */
export function toKline(row: BinanceKlineTuple): Kline {
  return {
    openTime: Number(row[0]),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]),
    closeTime: Number(row[6]),
    quoteVolume: Number(row[7]),
    trades: Number(row[8]),
    takerBuyBase: Number(row[9]),
    takerBuyQuote: Number(row[10]),
  };
}
