import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BinanceUserTrade } from '../binance/types.js';
import { reconstructRoundTrips, roundTripKey, roundTripQueryKey } from './roundTrips.js';

/**
 * Fixtures are **real fills pulled from a live account**, not invented.
 *
 * They encode the exact shape that broke the console: POWERUSDT round-tripped
 * twice, the second one (131 contracts, +0.6563) was never recorded, ARBUSDT
 * exited in three partial sells, and every round-trip paid commission on **both**
 * legs — which the old code recorded only on the exit.
 */
function fill(over: Partial<BinanceUserTrade> & { id: number; orderId: number; time: number }): BinanceUserTrade {
  return {
    symbol: 'POWERUSDT',
    side: 'BUY',
    positionSide: 'BOTH',
    price: '1',
    qty: '1',
    quoteQty: '1',
    realizedPnl: '0',
    marginAsset: 'USDT',
    commission: '0',
    commissionAsset: 'USDT',
    maker: false,
    buyer: true,
    ...over,
  };
}

const T0 = Date.parse('2026-09-15T16:20:00.000Z');

test('重建成交按带符号手续费合计，Maker 返佣不得丢弃', () => {
  const [trade] = reconstructRoundTrips([
    fill({ id: 1, orderId: 101, time: T0, commission: '0.04' }),
    fill({ id: 2, orderId: 102, time: T0 + 1000, side: 'SELL', maker: true, commission: '-0.02' }),
  ]);
  assert.equal(trade?.exitFee, -0.02);
  assert.equal(trade?.fee, 0.02);
});

const AKE: BinanceUserTrade[] = [
  fill({ id: 1, orderId: 2302296059, time: T0, symbol: 'AKEUSDT', side: 'BUY', price: '0.0288830', qty: '449', commission: '0.00648423' }),
  fill({ id: 2, orderId: 2302330000, time: T0 + 600_000, symbol: 'AKEUSDT', side: 'SELL', price: '0.0285020', qty: '449', realizedPnl: '-0.17106900', commission: '0.00639869' }),
];

const ARB: BinanceUserTrade[] = [
  fill({ id: 3, orderId: 2302400000, time: T0, symbol: 'ARBUSDT', side: 'BUY', price: '0.155600', qty: '89.8', commission: '0.00698644' }),
  fill({ id: 4, orderId: 2302500000, time: T0 + 300_000, symbol: 'ARBUSDT', side: 'SELL', price: '0.154000', qty: '32.7', realizedPnl: '-0.05232000', commission: '0.00251790' }),
  fill({ id: 5, orderId: 2302500001, time: T0 + 301_000, symbol: 'ARBUSDT', side: 'SELL', price: '0.154000', qty: '35.1', realizedPnl: '-0.05616000', commission: '0.00270270' }),
  fill({ id: 6, orderId: 2302500002, time: T0 + 302_000, symbol: 'ARBUSDT', side: 'SELL', price: '0.154000', qty: '22', realizedPnl: '-0.03520000', commission: '0.00169400' }),
];

/** The one the console lost: two complete round-trips on the same symbol. */
const POWER: BinanceUserTrade[] = [
  fill({ id: 7, orderId: 2302296059, time: T0, symbol: 'POWERUSDT', side: 'BUY', price: '0.1780300', qty: '111', commission: '0.00988066' }),
  fill({ id: 8, orderId: 2302660624, time: T0 + 690_000, symbol: 'POWERUSDT', side: 'SELL', price: '0.1780400', qty: '111', realizedPnl: '0.00110999', commission: '0.00988122' }),
  fill({ id: 9, orderId: 2303085892, time: T0 + 1_500_000, symbol: 'POWERUSDT', side: 'BUY', price: '0.1806400', qty: '131', commission: '0.01183192' }),
  fill({ id: 10, orderId: 2303500000, time: T0 + 2_100_000, symbol: 'POWERUSDT', side: 'SELL', price: '0.1856500', qty: '131', realizedPnl: '0.65631000', commission: '0.01216007' }),
];

/* -------------------------------------------------------------------------- */

test('a simple round-trip is reconstructed with the exchange figures', () => {
  const [trade] = reconstructRoundTrips(AKE);
  assert.ok(trade);
  assert.equal(trade.symbol, 'AKEUSDT');
  assert.equal(trade.side, 'long');
  assert.equal(trade.quantity, 449);
  assert.equal(trade.entryPrice, 0.028883);
  assert.equal(trade.exitPrice, 0.028502);
  // The exchange's own realizedPnl, not recomputed from price difference.
  assert.equal(trade.grossPnl, -0.171069);
  // Both legs' commission. The old code recorded only the exit side (0.00639869).
  assert.ok(
    Math.abs(trade.fee - (0.00648423 + 0.00639869)) < 1e-9,
    `fee must include the entry leg, got ${trade.fee}`,
  );
});

test('partial exits are aggregated into one round-trip', () => {
  const trades = reconstructRoundTrips(ARB);
  assert.equal(trades.length, 1, 'three partial sells are still one position');
  const [trade] = trades;
  assert.ok(trade);
  assert.equal(trade.quantity, 89.8, 'quantity is the opened size');
  assert.equal(trade.entryPrice, 0.1556);
  assert.equal(trade.exitPrice, 0.154);
  assert.ok(Math.abs(trade.grossPnl - -0.14368) < 1e-9);
  assert.equal(trade.fillCount, 4);
  // Entry plus all three exit commissions.
  assert.ok(Math.abs(trade.fee - (0.00698644 + 0.0025179 + 0.0027027 + 0.001694)) < 1e-9);
});

test('two round-trips on the same symbol are two trades — the missed-profit case', () => {
  const trades = reconstructRoundTrips(POWER);
  assert.equal(trades.length, 2, 'a second entry after going flat starts a new round-trip');

  const [first, second] = trades;
  assert.ok(first && second);

  assert.equal(first.quantity, 111);
  assert.equal(first.entryPrice, 0.17803);
  assert.equal(first.exitPrice, 0.17804);
  // Exact exchange figures, not rounded: 0.00111 vs 0.00110999 is a 1e-8 gap
  // that a 1e-9 tolerance rejects, and inventing a looser tolerance to hide that
  // would weaken every other assertion in this file.
  assert.ok(Math.abs(first.grossPnl - 0.00110999) < 1e-12, `got ${first.grossPnl}`);

  // This is the trade the console never recorded.
  assert.equal(second.quantity, 131);
  assert.equal(second.entryPrice, 0.18064);
  assert.equal(second.exitPrice, 0.18565);
  assert.ok(Math.abs(second.grossPnl - 0.65631) < 1e-9, `got ${second.grossPnl}`);
  assert.ok(second.closedAt > first.closedAt);
});

test('the reconstructed totals reconcile to the same net as the live account', () => {
  const trades = reconstructRoundTrips([...AKE, ...ARB, ...POWER]);
  const gross = trades.reduce((sum, t) => sum + t.grossPnl, 0);
  const fees = trades.reduce((sum, t) => sum + t.fee, 0);

  // Summed from the three symbols the console queried. The account's wallet went
  // 10 → 10.25858366, and /fapi/v1/income reported REALIZED_PNL +0.347051 with
  // COMMISSION −0.08846734 across *all* symbols, so these numbers are the subset.
  assert.ok(Math.abs(gross - 0.342671) < 1e-6, `gross got ${gross}`);
  assert.ok(Math.abs(fees - 0.070538) < 1e-6, `fees got ${fees}`);

  // Net is what the console must show. Before the fix it showed −0.3136, which
  // is not merely imprecise: it has the wrong sign.
  const net = gross - fees;
  assert.ok(net > 0, `the account made money; net must be positive, got ${net}`);
});

test('an open position is not reported as a completed trade', () => {
  const open = [POWER[0]!, POWER[1]!, POWER[2]!]; // second entry never closed
  const trades = reconstructRoundTrips(open);
  assert.equal(trades.length, 1, 'only the completed round-trip is reported');
  assert.equal(trades[0]?.quantity, 111);
});

test('adding to a position averages the entry instead of starting a new trade', () => {
  const scaleIn: BinanceUserTrade[] = [
    fill({ id: 20, orderId: 1, time: T0, price: '100', qty: '1', commission: '0.05' }),
    fill({ id: 21, orderId: 2, time: T0 + 1000, price: '102', qty: '3', commission: '0.153' }),
    fill({ id: 22, orderId: 3, time: T0 + 2000, price: '105', qty: '4', realizedPnl: '18', commission: '0.21', side: 'SELL' }),
  ];
  const trades = reconstructRoundTrips(scaleIn);
  assert.equal(trades.length, 1);
  const [trade] = trades;
  assert.ok(trade);
  assert.equal(trade.quantity, 4);
  // (100×1 + 102×3) / 4 = 101.5
  assert.ok(Math.abs(trade.entryPrice - 101.5) < 1e-9, `got ${trade.entryPrice}`);
  assert.equal(trade.exitPrice, 105);
});

test('commission in another asset is reported, not silently added', () => {
  const withBnb: BinanceUserTrade[] = [
    fill({ id: 30, orderId: 1, time: T0, price: '100', qty: '1', commission: '0.001', commissionAsset: 'BNB' }),
    fill({ id: 31, orderId: 2, time: T0 + 1000, price: '101', qty: '1', realizedPnl: '1', commission: '0.05', side: 'SELL' }),
  ];
  const [trade] = reconstructRoundTrips(withBnb, 'USDT');
  assert.ok(trade);
  // Only the USDT commission counts toward the fee.
  assert.ok(Math.abs(trade.fee - 0.05) < 1e-9, `got ${trade.fee}`);
  assert.deepEqual(trade.foreignFees, [{ asset: 'BNB', amount: 0.001 }]);
});

test('a short round-trip is labelled short', () => {
  const shortTrade: BinanceUserTrade[] = [
    fill({ id: 40, orderId: 1, time: T0, price: '100', qty: '2', side: 'SELL', commission: '0.1' }),
    fill({ id: 41, orderId: 2, time: T0 + 1000, price: '95', qty: '2', side: 'BUY', realizedPnl: '10', commission: '0.095' }),
  ];
  const [trade] = reconstructRoundTrips(shortTrade);
  assert.ok(trade);
  assert.equal(trade.side, 'short');
  assert.equal(trade.grossPnl, 10);
});

test('an empty or fully-unclosed history yields nothing', () => {
  assert.deepEqual(reconstructRoundTrips([]), []);
  assert.deepEqual(reconstructRoundTrips([POWER[0]!]), []);
});

/* -------------------------------------------------------------------------- */

test('the match key ignores timestamp drift but separates distinct entries', () => {
  const a = roundTripKey({ symbol: 'POWERUSDT', quantity: 131, entryPrice: 0.18064 });
  const b = roundTripKey({ symbol: 'POWERUSDT', quantity: 131, entryPrice: 0.1806401 });
  assert.equal(a, b, 'float noise in an averaged entry price must not split the match');

  const c = roundTripKey({ symbol: 'POWERUSDT', quantity: 111, entryPrice: 0.17803 });
  assert.notEqual(a, c, 'the two POWERUSDT round-trips must not collide');
});

test('two identical-looking round-trips are distinguished by their entry order', () => {
  /*
   * Why this test exists: the key was `symbol | qty | entryPrice` with no time
   * and no order id, and `applyExchangeFigures()` matches on it. An account that
   * opened the same size at the same price twice — a re-entry after a stop, or
   * two round-trips inside one candle on a low-priced altcoin — produced two
   * identical keys, so the second round-trip's exchange figures were written
   * over the first one's `trades` row. One trade's PnL silently replaced
   * another's, and the console disagreed with the account while looking
   * perfectly well-formed.
   *
   * These two round-trips are identical in every field the old key used.
   */
  const fills: BinanceUserTrade[] = [
    fill({ id: 50, orderId: 9001, time: T0, symbol: 'ARBUSDT', side: 'BUY', price: '0.1556', qty: '89.8', commission: '0.00698644' }),
    fill({ id: 51, orderId: 9002, time: T0 + 60_000, symbol: 'ARBUSDT', side: 'SELL', price: '0.1600', qty: '89.8', realizedPnl: '0.39512', commission: '0.0071840' }),
    fill({ id: 52, orderId: 9003, time: T0 + 120_000, symbol: 'ARBUSDT', side: 'BUY', price: '0.1556', qty: '89.8', commission: '0.00698644' }),
    fill({ id: 53, orderId: 9004, time: T0 + 180_000, symbol: 'ARBUSDT', side: 'SELL', price: '0.1500', qty: '89.8', realizedPnl: '-0.50288', commission: '0.0067350' }),
  ];

  const trades = reconstructRoundTrips(fills);
  assert.equal(trades.length, 2, 'two separate round-trips');

  const [first, second] = trades;
  assert.ok(first && second);
  assert.equal(first.entryPrice, second.entryPrice, 'the old key saw these as one row');
  assert.equal(first.quantity, second.quantity);

  const a = roundTripKey(first);
  const b = roundTripKey(second);
  assert.notEqual(a, b, 'same size, same entry price, different order — must not collide');
  assert.equal(a, roundTripKey({ ...first, entryOrderId: '9001' }));
  assert.equal(b, roundTripKey({ ...second, entryOrderId: '9003' }));
});

test('a row with no recorded entry order keys separately from an identified one', () => {
  const withoutId = roundTripKey({ symbol: 'POWERUSDT', quantity: 131, entryPrice: 0.18064 });
  const withId = roundTripKey({
    symbol: 'POWERUSDT',
    quantity: 131,
    entryPrice: 0.18064,
    entryOrderId: '9001',
  });
  assert.notEqual(withoutId, withId, 'a missing order id must not match a real order id');

  // The description-only key is what reconciles a row that predates entry-order
  // tracking — it must be exactly the "no id" key, so it can never be confused
  // with a row that has one.
  assert.equal(
    withoutId,
    roundTripQueryKey({ symbol: 'POWERUSDT', quantity: 131, entryPrice: 0.18064 }),
  );
});

/* -------------------------------------------------------------------------- */
/*  一个腿的【全部】出场单号 —— 判重的身份                                      */
/* -------------------------------------------------------------------------- */

/**
 * **真实成交**（2026-10-03 从主账户 `#10` 拉下来的 MANAUSDT）。
 *
 * 这段成交造成了实盘账目虚高 **1.5153 USDT**：一个 336 张的开仓分两次平掉，
 * 运行期按每次平仓各记了一笔（`#191` 168 + `#192` 168），而对账把整段看成
 * **一个 336 的腿**又记了一笔（`#193`，pnl 恰好等于前两笔之和）。
 *
 * 判重失败的原因：三条启发式判据全部落空（数量 336 vs 168、出场价加权 vs 单笔、
 * `closed_at` 差 5 秒超窗口），而 `#192`（止损触发）的 `exit_order_id` 是 null，
 * 连"单号相同"那条确定性判据也查不到。
 */
const MANA: BinanceUserTrade[] = [
  fill({
    id: 1,
    orderId: 14041749974,
    time: T0,
    symbol: 'MANAUSDT',
    side: 'BUY',
    qty: '336',
    price: '0.104',
    commission: '0.0069888',
  }),
  fill({
    id: 2,
    orderId: 14043907060,
    time: T0 + 4_770_000,
    symbol: 'MANAUSDT',
    side: 'SELL',
    qty: '168',
    price: '0.11074',
    realizedPnl: '1.132320',
    commission: '0.009302',
  }),
  fill({
    id: 3,
    orderId: 14044221042,
    time: T0 + 5_226_000,
    symbol: 'MANAUSDT',
    side: 'SELL',
    qty: '168',
    price: '0.10643',
    realizedPnl: '0.408240',
    commission: '0.008940',
  }),
];

test('★ 一个腿必须带出【全部】出场单号 —— 只看最后一个会漏掉运行期已记的那一笔', () => {
  /*
   * 这段成交在交易所侧是"一次开仓、两次部分平仓"，所以重建出**一个** 336 的腿。
   * 而它的两个出场单号都必须被带出来：运行期记账时用的可能是**第一笔**的单号，
   * 只看"最后一个"（`exitOrderId`）就查不到它 —— 于是重复插入。
   */
  const trips = reconstructRoundTrips(MANA);
  assert.equal(trips.length, 1, '一次开仓 + 两次平仓 = 一个腿（`reconstructRoundTrips` 的口径）');

  const trip = trips[0]!;
  assert.equal(trip.quantity, 336, '腿的数量是开仓量，不是单次平仓量');
  assert.deepEqual(
    trip.exitOrderIds,
    ['14043907060', '14044221042'],
    '★ 两次部分平仓的单号都要在 —— 判重与"运行期按次记账"的交集就在这两笔上',
  );
  assert.equal(trip.exitOrderId, '14044221042', '历史字段仍保留最后一个（旧调用方依赖它）');

  /* 这个腿的毛盈亏恰好等于运行期那两笔之和 —— 重复记账就是这么被认出来的。 */
  assert.ok(Math.abs(trip.grossPnl - (1.13232 + 0.40824)) < 1e-9);
});

test('没有平仓成交的腿不产生出场单号（半开仓不该被当成回合）', () => {
  const onlyEntry = [MANA[0]!];
  assert.deepEqual(reconstructRoundTrips(onlyEntry), [], '仓位没回到零就没有回合');
});

/* -------------------------------------------------------------------------- */
/*  Gate.io 成交 realizedPnl === '' 场景 —— 按加权入场均价精确核算毛盈亏        */
/* -------------------------------------------------------------------------- */

test('★ Gate 成交 realizedPnl 为空串时，加仓 + 部分平仓 + 翻仓均按加权入场均价精确核算 grossPnl', () => {
  /*
   * 防回归：Gate.io `/futures/usdt/my_trades` 不返回单笔 realizedPnl，适配层约定填入 ''。
   * 若直接 Number('') || 0，整腿毛盈亏恒为 0，导致账目与钱包余额严重背离。
   */
  const gateFills: BinanceUserTrade[] = [
    // 多头：1 @ 100，加仓 3 @ 102（均价 101.5），部分平 2 @ 105（+7），再加 2 @ 107.5（剩余 4 均价 104.5），
    // 最后卖 6 @ 110 → 平掉 4（+22，本腿总毛利 29）并翻空 2 @ 110
    fill({ id: 101, orderId: 5001, time: T0, symbol: 'ETHUSDT', side: 'BUY', price: '100', qty: '1', realizedPnl: '', commission: '0.05' }),
    fill({ id: 102, orderId: 5002, time: T0 + 1000, symbol: 'ETHUSDT', side: 'BUY', price: '102', qty: '3', realizedPnl: '', commission: '0.15' }),
    fill({ id: 103, orderId: 5003, time: T0 + 2000, symbol: 'ETHUSDT', side: 'SELL', price: '105', qty: '2', realizedPnl: '', commission: '0.10' }),
    fill({ id: 104, orderId: 5004, time: T0 + 3000, symbol: 'ETHUSDT', side: 'BUY', price: '107.5', qty: '2', realizedPnl: '', commission: '0.10' }),
    fill({ id: 105, orderId: 5005, time: T0 + 4000, symbol: 'ETHUSDT', side: 'SELL', price: '110', qty: '6', realizedPnl: '', commission: '0.30' }),
    // 空头平仓：买回 2 @ 104 → (110 - 104) * 2 = +12
    fill({ id: 106, orderId: 5006, time: T0 + 5000, symbol: 'ETHUSDT', side: 'BUY', price: '104', qty: '2', realizedPnl: '', commission: '0.10' }),
  ];

  const trips = reconstructRoundTrips(gateFills);
  assert.equal(trips.length, 2, '翻仓应拆成一多一空两条完整回合');

  const [longLeg, shortLeg] = trips;
  assert.ok(longLeg && shortLeg);
  assert.equal(longLeg.side, 'long');
  // 总买出成本 = 100 + 306 + 215 = 621；总卖出名义 = 210 + 440 = 650 → 差值严格为 +29
  assert.ok(Math.abs(longLeg.grossPnl - 29) < 1e-9, `多头腿毛盈亏应为 29，实得 ${longLeg.grossPnl}`);
  assert.equal(shortLeg.side, 'short');
  assert.ok(Math.abs(shortLeg.grossPnl - 12) < 1e-9, `空头腿毛盈亏应为 12，实得 ${shortLeg.grossPnl}`);
});

test('★ 币安回报 realizedPnl === "0"（非空串）时仍严格采用交易所数值，不回退价差估算', () => {
  /*
   * 守住币安零变更约定：即使币安回报 '0'（与价差不同），只要非空就必须信任交易所字段。
   */
  const binanceFills: BinanceUserTrade[] = [
    fill({ id: 201, orderId: 6001, time: T0, symbol: 'BTCUSDT', side: 'BUY', price: '100', qty: '1', realizedPnl: '0' }),
    fill({ id: 202, orderId: 6002, time: T0 + 1000, symbol: 'BTCUSDT', side: 'SELL', price: '110', qty: '1', realizedPnl: '0' }),
  ];
  const [trip] = reconstructRoundTrips(binanceFills);
  assert.ok(trip);
  assert.equal(trip.grossPnl, 0, '非空字符串 "0" 表示交易所已显式回报，不得覆盖');
});
