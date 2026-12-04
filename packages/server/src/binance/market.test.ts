import assert from 'node:assert/strict';
import test from 'node:test';

import { BinanceMarketData } from './market.js';
import type { BinanceRest } from './rest.js';

test('★★★ #154 P2 #16：BinanceMarketData 对 K 线与情绪数据做数组/非有限值过滤，且 fetchClosedKlines 使用校时时钟', async () => {
  const rest = {
    serverNowMs: () => 20_000,
    async publicGet(path: string) {
      if (path === '/fapi/v1/klines') {
        return [
          [1000, '100', '105', '95', '102', '50', 10_000, '5000', 10, '25', '2500', '0'],
          [11000, 'NaN', '105', '95', '102', '50', 15_000, '5000', 10, '25', '2500', '0'], // NaN open -> drop
          [12000, '100', '90', '95', '102', '50', 18_000, '5000', 10, '25', '2500', '0'], // high < low -> drop
          [19000, '102', '106', '101', '104', '30', 25_000, '3000', 5, '15', '1500', '0'], // unfinished (>= serverNowMs 20_000)
        ];
      }
      if (path === '/futures/data/openInterestHist') {
        return { msg: 'unexpected object' }; // non-array -> []
      }
      if (path === '/futures/data/takerlongshortRatio') {
        return [{ buyVol: '10', sellVol: 'bad', timestamp: 1000 }, { buyVol: '10', sellVol: '5', timestamp: Number.NaN }];
      }
      if (path === '/futures/data/globalLongShortAccountRatio') {
        return [
          { longAccount: '0.6', shortAccount: '0.4', timestamp: 1000 },
          { longAccount: 'NaN', shortAccount: '0.5', timestamp: 2000 },
        ];
      }
      return [];
    },
  } as unknown as BinanceRest;

  const market = new BinanceMarketData(rest);

  const closed = await market.fetchClosedKlines('btc_usdt', '5m', 10);
  assert.equal(closed.length, 1, '畸形 K 线与未收盘 K 线均必须被滤除');
  assert.equal(closed[0]!.openTime, 1000);

  assert.deepEqual(await market.openInterestHist('BTCUSDT'), []);

  const taker = await market.takerBuySellVolume('BTCUSDT');
  assert.equal(taker.length, 1);
  assert.equal(taker[0]!.sellVol, 0);

  const ls = await market.longShortRatio('BTCUSDT');
  assert.deepEqual(ls, [{ longAccount: 0.6, shortAccount: 0.4, timestamp: 1000 }]);
});
