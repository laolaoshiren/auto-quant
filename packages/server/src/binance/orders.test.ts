import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPaperSlippage,
  BinanceBroker,
  normalizeAlgo,
  normalizeStandard,
  paperSlippageRate,
  parseAdmittedLeverage,
} from './broker.js';
import { roundDownToStep, roundPrice, stepDecimals, SymbolRegistry } from './symbols.js';
import type { BinanceRest } from './rest.js';
import type { BinanceMarketData } from './market.js';
import {
  BinanceApiError,
  type BinanceAlgoOrderResponse,
  type BinanceExchangeInfo,
  type BinanceOrderResponse,
} from './types.js';

/* -------------------------------------------------------------------------- */
/*  Doubles                                                                    */
/* -------------------------------------------------------------------------- */

interface CapturedCall {
  method: string;
  path: string;
  params: Record<string, unknown>;
}

/**
 * A stand-in for `BinanceRest` that records every call instead of making it.
 *
 * The point of these tests is to assert *which endpoint and which parameter
 * names* the broker uses. Sending a conditional order to the wrong endpoint is
 * rejected by Binance with `-4120`, and the practical consequence is an open
 * position with no stop loss — so the routing decision is worth pinning down.
 */
function fakeRest(response: unknown = {}) {
  const calls: CapturedCall[] = [];
  const rest = {
    hasCredentials: true,
    usedWeight1m: 0,
    weightLimitPerMinute: 2400,
    baseUrl: 'https://fapi.binance.com',
    endpoints: { environment: 'production' },
    async syncTime() {
      return 0;
    },
    async publicGet(path: string, params: Record<string, unknown> = {}) {
      calls.push({ method: 'GET', path, params });
      return response;
    },
    async signedRequest(method: string, path: string, params: Record<string, unknown> = {}) {
      calls.push({ method, path, params });
      return Object.keys(params).length === 0 && response === undefined ? {} : response;
    },
    async keyedRequest(method: string, path: string, params: Record<string, unknown> = {}) {
      calls.push({ method, path, params });
      return response;
    },
  };
  return { rest: rest as unknown as BinanceRest, calls };
}

const fakeMarket = {
  async premiumIndex() {
    return [{ symbol: 'BTCUSDT', markPrice: '68000', indexPrice: '68000', lastFundingRate: '0.0001', nextFundingTime: 0, time: 0, estimatedSettlePrice: '0', interestRate: '0' }];
  },
  async ticker24h() {
    return [{ symbol: 'BTCUSDT', lastPrice: '68000' }];
  },
} as unknown as BinanceMarketData;

/** Minimal exchangeInfo with one symbol, enough to build a registry. */
function exchangeInfo(overrides: Partial<{ tickSize: string; stepSize: string; minNotional: string }> = {}): BinanceExchangeInfo {
  return {
    exchangeFilters: [],
    rateLimits: [],
    serverTime: 0,
    symbols: [
      {
        symbol: 'BTCUSDT',
        pair: 'BTCUSDT',
        contractType: 'PERPETUAL',
        deliveryDate: 0,
        status: 'TRADING',
        baseAsset: 'BTC',
        quoteAsset: 'USDT',
        marginAsset: 'USDT',
        pricePrecision: 2,
        quantityPrecision: 3,
        baseAssetPrecision: 8,
        quotePrecision: 8,
        underlyingType: 'COIN',
        orderTypes: [],
        timeInForce: [],
        filters: [
          { filterType: 'PRICE_FILTER', tickSize: overrides.tickSize ?? '0.10' },
          { filterType: 'LOT_SIZE', stepSize: overrides.stepSize ?? '0.001', minQty: '0.001', maxQty: '1000' },
          { filterType: 'MIN_NOTIONAL', notional: overrides.minNotional ?? '50' },
        ],
      },
    ],
  };
}

function broker(response?: unknown) {
  const { rest, calls } = fakeRest(response);
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo());
  return { broker: new BinanceBroker(rest, fakeMarket, registry), calls, registry };
}

/* -------------------------------------------------------------------------- */
/*  Endpoint routing — the -4120 hazard                                        */
/* -------------------------------------------------------------------------- */

test('MARKET orders go to /fapi/v1/order', async () => {
  const { broker: b, calls } = broker({
    orderId: '1', clientOrderId: 'c', symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET',
    status: 'FILLED', avgPrice: '68000', executedQty: '0.01', origQty: '0.01',
    price: '0', cumQty: '0.01', cumQuote: '680', reduceOnly: false, positionSide: 'BOTH',
    stopPrice: '0', closePosition: false, timeInForce: 'GTC', origType: 'MARKET',
    updateTime: 0, workingType: 'MARK_PRICE', priceProtect: false,
  } satisfies BinanceOrderResponse);

  await b.placeOrder({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.01 });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.path, '/fapi/v1/order');
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.params.type, 'MARKET');
});

test('STOP_MARKET orders go to /fapi/v1/algoOrder, never /fapi/v1/order', async () => {
  const { broker: b, calls } = broker({
    algoId: '7', clientAlgoId: 'sl-1', algoType: 'CONDITIONAL', orderType: 'STOP_MARKET',
    symbol: 'BTCUSDT', side: 'SELL', positionSide: 'BOTH', timeInForce: 'GTC',
    quantity: '0', algoStatus: 'NEW', triggerPrice: '64000', price: '0',
    closePosition: true, reduceOnly: false, workingType: 'MARK_PRICE', priceProtect: true,
    createTime: 0, updateTime: 0, triggerTime: 0,
  } satisfies BinanceAlgoOrderResponse);

  await b.placeOrder({
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'STOP_MARKET',
    triggerPrice: 64_000,
    closePosition: true,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.path, '/fapi/v1/algoOrder', 'conditional orders must use the Algo API');
  assert.equal(calls[0]!.params.algoType, 'CONDITIONAL');
  assert.equal(calls[0]!.params.triggerPrice, 64_000, 'the Algo API parameter is triggerPrice');
  assert.equal(calls[0]!.params.stopPrice, undefined, 'stopPrice is response-only now');
});

test('TAKE_PROFIT_MARKET orders also go to the Algo API', async () => {
  const { broker: b, calls } = broker({
    algoId: '8', clientAlgoId: 'tp-1', algoType: 'CONDITIONAL', orderType: 'TAKE_PROFIT_MARKET',
    symbol: 'BTCUSDT', side: 'SELL', positionSide: 'BOTH', timeInForce: 'GTC',
    quantity: '0', algoStatus: 'NEW', triggerPrice: '74000', price: '0',
    closePosition: true, reduceOnly: false, workingType: 'MARK_PRICE', priceProtect: true,
    createTime: 0, updateTime: 0, triggerTime: 0,
  } satisfies BinanceAlgoOrderResponse);

  await b.placeOrder({
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'TAKE_PROFIT_MARKET',
    triggerPrice: 74_000,
    closePosition: true,
  });

  assert.equal(calls[0]!.path, '/fapi/v1/algoOrder');
  assert.equal(calls[0]!.params.triggerPrice, 74_000);
});

test('closePosition strips quantity and reduceOnly, which Binance forbids combining', async () => {
  const { broker: b, calls } = broker({
    algoId: '9', clientAlgoId: 'sl-2', algoType: 'CONDITIONAL', orderType: 'STOP_MARKET',
    symbol: 'BTCUSDT', side: 'SELL', positionSide: 'BOTH', timeInForce: 'GTC',
    quantity: '0', algoStatus: 'NEW', triggerPrice: '64000', price: '0',
    closePosition: true, reduceOnly: false, workingType: 'MARK_PRICE', priceProtect: true,
    createTime: 0, updateTime: 0, triggerTime: 0,
  } satisfies BinanceAlgoOrderResponse);

  await b.placeOrder({
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'STOP_MARKET',
    triggerPrice: 64_000,
    closePosition: true,
    quantity: 0.01,
    reduceOnly: true,
  });

  assert.equal(calls[0]!.params.closePosition, true);
  assert.equal(calls[0]!.params.quantity, undefined, 'quantity must not be sent with closePosition');
  assert.equal(calls[0]!.params.reduceOnly, undefined, 'reduceOnly must not be sent with closePosition');
});

test('a sized reduce-only conditional keeps its quantity', async () => {
  const { broker: b, calls } = broker({
    algoId: '10', clientAlgoId: 'tp-2', algoType: 'CONDITIONAL', orderType: 'TAKE_PROFIT_MARKET',
    symbol: 'BTCUSDT', side: 'SELL', positionSide: 'BOTH', timeInForce: 'GTC',
    quantity: '0.005', algoStatus: 'NEW', triggerPrice: '74000', price: '0',
    closePosition: false, reduceOnly: true, workingType: 'MARK_PRICE', priceProtect: true,
    createTime: 0, updateTime: 0, triggerTime: 0,
  } satisfies BinanceAlgoOrderResponse);

  await b.placeOrder({
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'TAKE_PROFIT_MARKET',
    triggerPrice: 74_000,
    quantity: 0.005,
    reduceOnly: true,
  });

  assert.equal(calls[0]!.params.quantity, 0.005);
  assert.equal(calls[0]!.params.reduceOnly, true);
  assert.equal(calls[0]!.params.closePosition, undefined);
});

/* -------------------------------------------------------------------------- */
/*  Cancellation must cover both identity spaces                               */
/* -------------------------------------------------------------------------- */

test('cancelAllOrders cancels regular AND algo orders', async () => {
  const { broker: b, calls } = broker({});

  await b.cancelAllOrders('BTCUSDT');

  const paths = calls.map((c) => c.path);
  assert.ok(paths.includes('/fapi/v1/allOpenOrders'), 'regular orders must be cancelled');
  assert.ok(
    paths.includes('/fapi/v1/algoOpenOrders'),
    'algo orders need their own endpoint — allOpenOrders does not touch them',
  );
});

test('cancelOrder targets the algo endpoint for an algo order', async () => {
  const { broker: b, calls } = broker({ code: '200', msg: 'success' });

  await b.cancelOrder('BTCUSDT', 42, 'algo');

  assert.equal(calls[0]!.path, '/fapi/v1/algoOrder');
  assert.equal(calls[0]!.method, 'DELETE');
  assert.equal(calls[0]!.params.algoId, 42);
});

/* -------------------------------------------------------------------------- */
/*  Normalisation                                                              */
/* -------------------------------------------------------------------------- */

test('normalizeStandard reports terminal state for a filled order', () => {
  const order = normalizeStandard({
    orderId: '1', clientOrderId: 'c', symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET',
    status: 'FILLED', avgPrice: '68000', executedQty: '0.01', origQty: '0.01',
    price: '0', cumQty: '0.01', cumQuote: '680', reduceOnly: false, positionSide: 'BOTH',
    stopPrice: '0', closePosition: false, timeInForce: 'GTC', origType: 'MARKET',
    updateTime: 0, workingType: 'MARK_PRICE', priceProtect: false,
  } satisfies BinanceOrderResponse);

  assert.equal(order.kind, 'order');
  assert.equal(order.id, '1');
  assert.equal(order.avgPrice, 68_000);
  assert.equal(order.executedQty, 0.01);
  assert.equal(order.terminal, true);
});

test('an untriggered algo order is not terminal', () => {
  const order = normalizeAlgo({
    algoId: '5', clientAlgoId: 'sl', algoType: 'CONDITIONAL', orderType: 'STOP_MARKET',
    symbol: 'BTCUSDT', side: 'SELL', positionSide: 'BOTH', timeInForce: 'GTC',
    quantity: '0', algoStatus: 'NEW', triggerPrice: '64000', price: '0',
    closePosition: true, reduceOnly: false, workingType: 'MARK_PRICE', priceProtect: true,
    createTime: 0, updateTime: 0, triggerTime: 0,
  } satisfies BinanceAlgoOrderResponse);

  assert.equal(order.kind, 'algo');
  assert.equal(order.status, 'NEW');
  assert.equal(order.terminal, false);
  assert.equal(order.executedQty, 0);
});

test('TRIGGERED is not terminal — the resulting order still has to fill', () => {
  const order = normalizeAlgo({
    algoId: '6', clientAlgoId: 'sl', algoType: 'CONDITIONAL', orderType: 'STOP_MARKET',
    symbol: 'BTCUSDT', side: 'SELL', positionSide: 'BOTH', timeInForce: 'GTC',
    quantity: '0', algoStatus: 'TRIGGERED', triggerPrice: '64000', price: '0',
    closePosition: true, reduceOnly: false, workingType: 'MARK_PRICE', priceProtect: true,
    createTime: 0, updateTime: 0, triggerTime: 1, actualOrderId: '99', actualPrice: '63990', actualQty: '0.01',
  } satisfies BinanceAlgoOrderResponse);

  assert.equal(order.terminal, false);
  assert.equal(order.avgPrice, 63_990);
  assert.equal(order.executedQty, 0.01);
});

test('FINISHED is terminal for an algo order', () => {
  const order = normalizeAlgo({
    algoId: '6', clientAlgoId: 'sl', algoType: 'CONDITIONAL', orderType: 'STOP_MARKET',
    symbol: 'BTCUSDT', side: 'SELL', positionSide: 'BOTH', timeInForce: 'GTC',
    quantity: '0', algoStatus: 'FINISHED', triggerPrice: '64000', price: '0',
    closePosition: true, reduceOnly: false, workingType: 'MARK_PRICE', priceProtect: true,
    createTime: 0, updateTime: 0, triggerTime: 1,
  } satisfies BinanceAlgoOrderResponse);

  assert.equal(order.terminal, true);
});

/* -------------------------------------------------------------------------- */
/*  Dry-run simulation                                                         */
/* -------------------------------------------------------------------------- */

function dryRunBroker() {
  const { rest, calls } = fakeRest({});
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo());
  return {
    broker: new BinanceBroker(rest, fakeMarket, registry, { dryRun: true }),
    calls,
    registry,
  };
}

test('dry run fills a market order without ever calling a signed endpoint', async () => {
  const { broker: b, calls } = dryRunBroker();

  const placed = await b.placeOrder({
    symbol: 'BTCUSDT',
    side: 'BUY',
    type: 'MARKET',
    quantity: 0.01,
  });

  assert.equal(placed.kind, 'order');
  assert.equal(placed.status, 'FILLED');
  assert.equal(placed.executedQty, 0.01);
  assert.equal(
    placed.avgPrice,
    applyPaperSlippage(68_000, 'BUY', paperSlippageRate()),
    'the simulated market fill prices at the live mark price plus unfavorable slippage',
  );
  assert.equal(placed.terminal, true);

  const signed = calls.filter((c) => c.path.startsWith('/fapi/v1/order'));
  assert.equal(signed.length, 0, 'dry run must not place real orders');
});

test('dry run leaves a conditional order resting, exactly like the real thing', async () => {
  const { broker: b } = dryRunBroker();

  const placed = await b.placeOrder({
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'STOP_MARKET',
    triggerPrice: 64_000,
    closePosition: true,
  });

  assert.equal(placed.kind, 'algo');
  assert.equal(placed.status, 'NEW');
  assert.equal(placed.terminal, false, 'an untriggered stop is not terminal');
  assert.equal(placed.executedQty, 0);
});

test('dry run leverage and cancellation succeed without touching the exchange', async () => {
  const { broker: b, calls } = dryRunBroker();

  const lev = await b.setLeverage('BTCUSDT', 5);
  assert.equal(lev.ok, true);
  await b.cancelAllOrders('BTCUSDT');

  assert.equal(calls.length, 0, 'no request may leave the process in dry-run mode');
  assert.equal(b.isDryRun, true);
});

/* -------------------------------------------------------------------------- */
/*  Trigger-price precision — the -1111 hazard                                 */
/* -------------------------------------------------------------------------- */

test('a trigger price is snapped to the symbol tick', () => {
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo());
  // BTCUSDT tickSize is 0.10 in the fixture; a raw percentage-derived stop like
  // 67199.99999 is rejected by Binance with -1111 and the position is left
  // unprotected. This is the exact live failure.
  const trigger = registry.roundTriggerPrice('BTCUSDT', 67_199.999_99, 'STOP_MARKET', 'SELL', 68_000);
  assert.equal(trigger, 67_200);
  assert.equal(Number((trigger / 0.1).toFixed(6)) % 1, 0, 'must be an exact multiple of tickSize');
});

test('a trigger that rounds onto the market is stepped back to the safe side', () => {
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo());
  // Rounding 68000.04 to the nearest tick lands on 68000.0, which is not
  // strictly below the mark, and Binance answers -2021.
  const trigger = registry.roundTriggerPrice('BTCUSDT', 68_000.04, 'STOP_MARKET', 'SELL', 68_000);
  assert.ok(trigger < 68_000, `stop must stay below the market, got ${trigger}`);
  assert.equal(Number((trigger / 0.1).toFixed(6)) % 1, 0);
});

test('a take-profit is kept above the market for a long', () => {
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo());
  const trigger = registry.roundTriggerPrice('BTCUSDT', 68_000.02, 'TAKE_PROFIT_MARKET', 'SELL', 68_000);
  assert.ok(trigger > 68_000, `target must stay above the market, got ${trigger}`);
  assert.equal(Number((trigger / 0.1).toFixed(6)) % 1, 0);
});

test('trigger side semantics follow the order type and direction', () => {
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo());

  // STOP: BUY triggers above, SELL below.
  assert.equal(registry.isValidTrigger(68_100, 'STOP_MARKET', 'BUY', 68_000), true);
  assert.equal(registry.isValidTrigger(68_100, 'STOP_MARKET', 'SELL', 68_000), false);
  // TAKE_PROFIT: BUY triggers below, SELL above.
  assert.equal(registry.isValidTrigger(67_900, 'TAKE_PROFIT_MARKET', 'BUY', 68_000), true);
  assert.equal(registry.isValidTrigger(67_900, 'TAKE_PROFIT_MARKET', 'SELL', 68_000), false);
  // Equality is never valid: the order would fire immediately.
  assert.equal(registry.isValidTrigger(68_000, 'STOP_MARKET', 'BUY', 68_000), false);
});

test('a buy limit does not round up and a sell limit does not round down', () => {
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo());
  assert.equal(registry.roundLimitPrice('BTCUSDT', 68_000.07, 'down'), 68_000);
  assert.equal(registry.roundLimitPrice('BTCUSDT', 68_000.01, 'up'), 68_000.1);
});

test('the broker normalises quantity and trigger before sending', async () => {
  const { broker: b, calls } = broker({
    algoId: '11', clientAlgoId: 'sl', algoType: 'CONDITIONAL', orderType: 'STOP_MARKET',
    symbol: 'BTCUSDT', side: 'SELL', positionSide: 'BOTH', timeInForce: 'GTC',
    quantity: '0', algoStatus: 'NEW', triggerPrice: '67200', price: '0',
    closePosition: true, reduceOnly: false, workingType: 'MARK_PRICE', priceProtect: true,
    createTime: 0, updateTime: 0, triggerTime: 0,
  } satisfies BinanceAlgoOrderResponse);

  await b.placeOrder({
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'STOP_MARKET',
    triggerPrice: 67_199.999_99,
    closePosition: true,
  });

  const sent = calls.find((c) => c.path === '/fapi/v1/algoOrder');
  assert.ok(sent, 'the algo endpoint must be called');
  assert.equal(sent.params.triggerPrice, 67_200, 'triggerPrice must be tick-aligned before sending');
});

test('the broker refuses a trigger that would fire immediately', async () => {
  const { broker: b, calls } = broker({});

  await assert.rejects(
    () =>
      b.placeOrder({
        symbol: 'BTCUSDT',
        side: 'SELL',
        type: 'STOP_MARKET',
        triggerPrice: 70_000, // above the 68 000 mark: wrong side for a sell stop
        closePosition: true,
      }),
    /会立即触发/,
  );
  assert.equal(
    calls.filter((c) => c.path === '/fapi/v1/algoOrder').length,
    0,
    'nothing may be sent when the trigger is invalid',
  );
});

test('the broker floors an over-precise quantity before sending', async () => {
  const { broker: b, calls } = broker({
    orderId: '1', clientOrderId: 'c', symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET',
    status: 'FILLED', avgPrice: '68000', executedQty: '0.014', origQty: '0.014',
    price: '0', cumQty: '0.014', cumQuote: '952', reduceOnly: false, positionSide: 'BOTH',
    stopPrice: '0', closePosition: false, timeInForce: 'GTC', origType: 'MARKET',
    updateTime: 0, workingType: 'MARK_PRICE', priceProtect: false,
  } satisfies BinanceOrderResponse);

  await b.placeOrder({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.0147 });

  const sent = calls.find((c) => c.path === '/fapi/v1/order');
  assert.equal(sent?.params.quantity, 0.014, 'quantity must be floored to stepSize 0.001');
});

/* -------------------------------------------------------------------------- */
/*  Filter rounding                                                            */
/* -------------------------------------------------------------------------- */

test('stepDecimals reads the precision implied by a step string', () => {
  assert.equal(stepDecimals('0.001'), 3);
  assert.equal(stepDecimals('0.10'), 1);
  assert.equal(stepDecimals('1'), 0);
  assert.equal(stepDecimals('10'), 0);
  assert.equal(stepDecimals('1.000'), 0);
  assert.equal(stepDecimals('0.00001'), 5);
});

test('quantities are floored, never rounded up', () => {
  // Rounding up would request more than the account can afford (-2019).
  assert.equal(roundDownToStep(0.0079999, 0.001, 3), 0.007);
  assert.equal(roundDownToStep(0.0071, 0.001, 3), 0.007);
  assert.equal(roundDownToStep(1.0, 0.1, 1), 1);
  assert.equal(roundDownToStep(0.2999, 0.1, 1), 0.2, 'a genuinely smaller quantity must floor down');
});

test('floating-point artefacts do not cost a whole lot step', () => {
  // 0.3 / 0.1 evaluates to 2.9999999999999996 in binary floating point. Flooring
  // that naively would round 0.3 down to 0.2 — an entire step lost to a rounding
  // artefact, on every single order. The tiny epsilon in roundDownToStep absorbs
  // this deliberately; it is far below any real exchange lot granularity.
  assert.equal(roundDownToStep(0.3, 0.1, 1), 0.3);
  assert.equal(roundDownToStep(0.7, 0.1, 1), 0.7);
  assert.equal(roundDownToStep(2.1, 0.1, 1), 2.1);
  assert.equal(roundDownToStep(0.06, 0.01, 2), 0.06);
});

test('prices round toward the requested direction', () => {
  assert.equal(roundPrice(64_000.07, 0.1, 1, 'nearest'), 64_000.1);
  assert.equal(roundPrice(64_000.07, 0.1, 1, 'down'), 64_000.0);
  assert.equal(roundPrice(64_000.01, 0.1, 1, 'up'), 64_000.1);
});

test('the registry floors a notional into a tradable quantity', () => {
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo());
  // 1000 / 68000 = 0.01470588…, floored to the 0.001 step.
  assert.equal(registry.notionalToQuantity('BTCUSDT', 1000, 68_000), 0.014);
});

test('the registry returns zero when the notional is below one lot', () => {
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo());
  assert.equal(registry.notionalToQuantity('BTCUSDT', 1, 68_000), 0);
});

test('the registry exposes the per-symbol minimum notional from exchangeInfo', () => {
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo());
  assert.equal(registry.minNotional('BTCUSDT'), 50, 'MIN_NOTIONAL is per-symbol, not a constant 5');
});

test('the registry normalises loosely written symbols', () => {
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo());
  assert.ok(registry.get('btc/usdt'));
  assert.ok(registry.get('BTC-USDT'));
  assert.ok(registry.get('btcusdt'));
  assert.equal(registry.get('BTCUSDT.P')?.symbol, 'BTCUSDT');
  assert.equal(registry.get('NOPEUSDT'), undefined);
});

test('only USDT-margined perpetuals enter the registry', () => {
  const info = exchangeInfo();
  info.symbols.push({
    ...info.symbols[0]!,
    symbol: 'BTCUSDT_250627',
    contractType: 'CURRENT_QUARTER',
  });
  info.symbols.push({
    ...info.symbols[0]!,
    symbol: 'BTCUSD_PERP',
    quoteAsset: 'USD',
  });
  const registry = SymbolRegistry.fromExchangeInfo(info);
  assert.equal(registry.size, 1, 'delivery futures and non-USDT quotes must be excluded');
  assert.ok(registry.get('BTCUSDT'));
  assert.equal(registry.get('BTCUSDT_250627'), undefined);
  assert.equal(registry.get('BTCUSD_PERP'), undefined);
});

/* -------------------------------------------------------------------------- */
/*  取整之后的名义价值 —— -4164 的那个坑                                        */
/* -------------------------------------------------------------------------- */

test('取整后名义跌破交易所下限时，本地拒绝并说清三个数字', async () => {
  /*
   * 实测撞到过：模型提议名义 6 USDT、风控校验「6 ≥ 5」通过，
   * 而按步长向下取整之后真正发出去的名义已经低于 5 —— 交易所拒单：
   * `-4164 Order's notional must be no smaller than 5`。
   *
   * **风控只保证方向与量级，不保证精度** —— 同样的道理在类注释里
   * 已经为触发价写过一次。这个用例把它钉在名义价值上。
   *
   * 为什么本地判定比让交易所拒绝更重要：`-4164` 看不出是取整造成的，
   * 也看不出差多少。这里把实际名义、下限、步长一次说清。
   */
  const registry = SymbolRegistry.fromExchangeInfo(
    exchangeInfo({ stepSize: '1', minNotional: '50' }),
  );
  const { rest, calls } = fakeRest({ orderId: '1' });
  const b = new BinanceBroker(rest, fakeMarket, registry);

  // 数量 0.7 → 按步长 1 向下取整为 0……那就先撞到"取整为 0"。
  // 改用数量 1.7 → 取整为 1，价格 40 → 名义 40 < 50。
  await assert.rejects(
    () => b.placeOrder({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 1.7, price: 40 }),
    (err: Error) => {
      assert.match(err.message, /名义价值不足/, '要说清是名义价值的问题');
      assert.match(err.message, /40/, '要有实际名义');
      assert.match(err.message, /50/, '要有交易所下限');
      return true;
    },
  );
  assert.equal(calls.length, 0, '本地就该拒绝，不能把注定失败的订单发出去');
});

test('取整后名义达标时正常放行', async () => {
  const registry = SymbolRegistry.fromExchangeInfo(
    exchangeInfo({ stepSize: '1', minNotional: '50' }),
  );
  const { rest, calls } = fakeRest({ orderId: '1' });
  const b = new BinanceBroker(rest, fakeMarket, registry);

  // 数量 2 → 取整仍为 2，价格 40 → 名义 80 ≥ 50
  await b.placeOrder({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 2, price: 40 });
  assert.equal(calls.length, 1, '达标的订单必须能发出去');
});

test('closePosition 的单一律豁免 —— 拒掉止损单会让仓位失去保护', async () => {
  /*
   * ⚠️ 这条比上面两条更要紧，方向相反。
   *
   * 币安那句「unless you choose reduce only」就是这个意思：`closePosition: true`
   * 的条件单只用于平掉既有仓位，**不受名义下限约束**。
   *
   * 我们的止损/止盈正是这么挂的。如果这个检查把它们一起拒掉，
   * **仓位会失去保护** —— 那是 §2.6 说的最糟状态，
   * 比「名义太小下不出去」严重得多。
   */
  const registry = SymbolRegistry.fromExchangeInfo(
    exchangeInfo({ stepSize: '1', minNotional: '50', tickSize: '0.10' }),
  );
  const { rest, calls } = fakeRest({ orderId: '1' });
  const b = new BinanceBroker(rest, fakeMarket, registry);

  // 名义 1 × 40 = 40 < 50，但因为是 closePosition，必须放行
  await b.placeOrder({
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'STOP_MARKET',
    quantity: 1,
    triggerPrice: 40,
    closePosition: true,
  });
  assert.equal(calls.length, 1, 'closePosition 的止损单不得被名义检查拦下');
});

test('市价单也要做名义检查 —— 它没有 price/triggerPrice，曾经整段被跳过', async () => {
  /*
   * ⚠️ 这条钉的是一个**"加了检查但检查不生效"**的缺陷。
   *
   * 我第一版写的是：
   *
   *     const refPrice = request.price ?? request.triggerPrice ?? 0;
   *     if (refPrice > 0 && !request.closePosition) { ...检查... }
   *
   * 而**开仓用的是市价单** —— 它既没有 `price` 也没有 `triggerPrice`，
   * 于是 `refPrice` 恒为 0、整个检查被静默跳过。
   *
   * 结果是 `-4164` 仍然反复出现，而我以为已经堵住了。
   * **一次"加了检查但检查不生效"比没有检查更糟** —— 它会让人停止追查。
   *
   * 现在的实现在价格取不到时会去问标记价，所以市价单也走得通这条检查。
   */
  /*
   * 夹具的两个约束都要照顾到，这是两次写错之后才理清的：
   *
   *  · 价格取的是**假行情的标记价**（`premiumIndex` 写死 68000），
   *    不是传进 placeOrder 的那个 —— 市价单本来就没有价格参数
   *  · 夹具的 `minQty` 固定是 `0.001`，所以数量不能小于它（那会撞另一条规则）
   *
   * 于是把 `minNotional` 抬高：0.001 × 68000 = 68 < 100。
   */
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo({ minNotional: '100' }));
  const { rest, calls } = fakeRest({ orderId: '1' });
  const b = new BinanceBroker(rest, fakeMarket, registry);

  // 市价单：不传 price、不传 triggerPrice。
  await assert.rejects(
    () => b.placeOrder({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.001 }),
    (err: Error) => {
      assert.match(err.message, /名义价值不足/, '市价单也必须触发名义检查');
      return true;
    },
  );
  assert.equal(calls.filter((c) => c.path === '/fapi/v1/order').length, 0, '本地就该拦下，不能发出去');
});

test('市价单名义达标时正常放行 —— 检查不能把合法订单也拦掉', async () => {
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo({ minNotional: '50' }));
  const { rest, calls } = fakeRest({ orderId: '1' });
  const b = new BinanceBroker(rest, fakeMarket, registry);

  // 0.001 × 68000 = 68 ≥ 50
  await b.placeOrder({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.001 });
  assert.equal(calls.filter((c) => c.path === '/fapi/v1/order').length, 1, '达标的市价单必须能发出去');
});

/* -------------------------------------------------------------------------- */
/*  交易所自己说出来的杠杆上限                                                    */
/* -------------------------------------------------------------------------- */

test('★ 从「杠杆不允许」的报错里挖出交易所承认的上限', () => {
  /*
   * ## 为什么需要挖这个数字
   *
   * `leverageBracket` 只能给出 **symbol 那一层**的上界 —— 实测这个账户：
   * BTC 150x、山寨 75x。而**账户级那一层它不反映**（子账户、开户未满 30 天
   * 之类的限制都在那里）。
   *
   * 所以那句报错是账户真实上限**唯一**的来源：拿到它就能一步降到位，
   * 拿不到就只能二分盲降。
   */
  assert.equal(
    parseAdmittedLeverage('Current symbol max leverage limit is 5x'),
    5,
    '`-4209` 的消息里带着数字，必须挖出来',
  );
  assert.equal(parseAdmittedLeverage('Leverage limit is 20x'), 20);
  assert.equal(parseAdmittedLeverage('maximum is 75x'), 75);
  /*
   * ★ `-4421`：子账户的账户级硬限制（2026-10-02 实测漏处理）。
   *
   * 线上原话：
   *
   *     open_long ETHUSDT 执行失败：币安错误 -4421：
   *     Subaccounts are restricted from using leverage greater than 5x.
   *
   * 而它说的是 `greater than 5x` —— 老正则只认 `limit is / maximum is / allows`，
   * 于是解析不出来，只能走逐级折半（20 → 10 → 5）：**两次注定被拒的往返**。
   */
  assert.equal(
    parseAdmittedLeverage('Subaccounts are restricted from using leverage greater than 5x.'),
    5,
    '★ `-4421` 的消息里明说了上限，必须挖出来 —— 别去折半猜',
  );

  /* 反面：挖不到就返回 null，由调用方退回降级 —— **不许猜**。 */
  assert.equal(
    parseAdmittedLeverage('Change leverage failed'),
    null,
    '`-4203` 只给一句英文时不能猜一个数字出来',
  );
  assert.equal(parseAdmittedLeverage(undefined), null);
  assert.equal(parseAdmittedLeverage(''), null);
  /*
   * 别把消息里别的数字当成杠杆：这句里有个 30，而它不是杠杆上限。
   * 宁可返回 null（走降级），也不要拿错数字去设一个交易所不认的值。
   */
  assert.equal(
    parseAdmittedLeverage('Account must be at least 30 days old'),
    null,
    '没有"limit is N x"那种句式时不得乱认数字',
  );
});


/* -------------------------------------------------------------------------- */
/*  Mark price unavailable                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 一台「两个行情源都取不到价」的 market：`getMarkPrice()` 于是返回 0。
 *
 * 这不是刁钻的夹具 —— `premiumIndex` 与 `ticker24h` 是**两次独立的网络请求**，
 * 任何一次瞬时故障都会让标记价读不到，而那正是一台 7x24 在线的服务上最常发生的扰动。
 */
const priceblindMarket = {
  async premiumIndex() {
    throw new Error('premiumIndex 故障');
  },
  async ticker24h() {
    throw new Error('ticker24h 故障');
  },
} as unknown as BinanceMarketData;

test('★ 标记价取不到时，条件单放行（而不是被误判成「会立即触发」）', async () => {
  const { rest, calls } = fakeRest({
    algoId: '9', clientAlgoId: 'sl-2', algoType: 'CONDITIONAL', orderType: 'STOP_MARKET',
    symbol: 'BTCUSDT', side: 'SELL', positionSide: 'BOTH', quantity: '0.01',
    /* ⚠️ `timeInForce` 是必填（`BinanceAlgoOrderResponse`）——
     * 漏了它 typecheck 会红。这条 fixture 曾漏过一次，CI 与另一位贡献者都抓到了。 */
    algoStatus: 'NEW', timeInForce: 'GTC', triggerPrice: '67000', price: '0', closePosition: true, reduceOnly: false,
    workingType: 'MARK_PRICE', priceProtect: true, createTime: 0, updateTime: 0, triggerTime: 0,
  } satisfies BinanceAlgoOrderResponse);
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo());
  const b = new BinanceBroker(rest, priceblindMarket, registry);

  const placed = await b.placeOrder({
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'STOP_MARKET',
    quantity: 0.01,
    triggerPrice: 67_000, // 远低于 68000，本来就是合法的一侧
    closePosition: true,
  });

  assert.equal(placed.kind, 'algo', '条件单必须被送到 Algo 端点，而不是在本地被拒');
  assert.equal(placed.status, 'NEW');
  assert.equal(
    calls.some((c) => c.path.includes('/fapi/v1/algoOrder')),
    true,
    '订单已经发出：取不到标记价时由交易所做权威判定（-2021），不由本地臆断',
  );
});

test('★★★ #154 P2 #13：Binance LIMIT 缺少或非正 price 入口拦阻，BUY 限价先向下取整再复验 minNotional', async () => {
  const registry = SymbolRegistry.fromExchangeInfo(exchangeInfo({ tickSize: '1', minNotional: '100' }));
  const { rest, calls } = fakeRest({ orderId: '1' });
  const b = new BinanceBroker(rest, fakeMarket, registry);

  for (const badPrice of [undefined, 0, -5, Number.NaN]) {
    await assert.rejects(
      () =>
        b.placeOrder({
          symbol: 'BTCUSDT',
          side: 'BUY',
          type: 'LIMIT',
          quantity: 1,
          price: badPrice,
        }),
      /缺少有效的正限价/,
    );
  }

  const regStrict = SymbolRegistry.fromExchangeInfo(
    exchangeInfo({ tickSize: '5', stepSize: '1', minNotional: '102' }),
  );
  const { rest: restStrict, calls: callsStrict } = fakeRest({ orderId: '1' });
  const bStrict = new BinanceBroker(restStrict, fakeMarket, regStrict);
  await assert.rejects(
    () =>
      bStrict.placeOrder({
        symbol: 'BTCUSDT',
        side: 'BUY',
        type: 'LIMIT',
        quantity: 1,
        price: 103, // 取整前 1 * 103 = 103 >= 102，BUY 按 tick=5 向下取整得 100，100 < 102 必须被拒
      }),
    /名义价值不足/,
    'BUY LIMIT 必须按取整后的限价重算 minNotional',
  );
  assert.equal(calls.length + callsStrict.length, 0);
});

test('★★★ #154 P1 #14：Binance 下单超时/5xx/重复 clientOrderId 自动按 origClientOrderId / clientAlgoId 恢复真实订单', async () => {
  const calls: Array<{ method: string; path: string; params: Record<string, unknown> }> = [];
  const rest = {
    hasCredentials: true,
    serverNowMs: () => 1_700_000_000_000,
    async signedRequest(method: string, path: string, params: Record<string, unknown> = {}) {
      calls.push({ method, path, params });
      if (method === 'POST' && path === '/fapi/v1/order') {
        throw new BinanceApiError(-1007, 'Timeout waiting for response', 504, null, path);
      }
      if (method === 'GET' && path === '/fapi/v1/order' && params.origClientOrderId === 'cid-std-1') {
        return {
          orderId: '8389766285736312345',
          clientOrderId: 'cid-std-1',
          symbol: 'BTCUSDT',
          side: 'BUY',
          type: 'MARKET',
          status: 'FILLED',
          avgPrice: '68000',
          executedQty: '0.01',
          origQty: '0.01',
        } satisfies Partial<BinanceOrderResponse>;
      }
      if (method === 'POST' && path === '/fapi/v1/algoOrder') {
        throw new Error('network reset during send');
      }
      if (method === 'GET' && path === '/fapi/v1/algoOrder' && params.clientAlgoId === 'cid-algo-1') {
        return {
          algoId: '9876543210987654321',
          clientAlgoId: 'cid-algo-1',
          algoType: 'CONDITIONAL',
          orderType: 'STOP_MARKET',
          symbol: 'BTCUSDT',
          side: 'SELL',
          positionSide: 'BOTH',
          quantity: '0.01',
          algoStatus: 'NEW',
          timeInForce: 'GTC',
          triggerPrice: '66000',
          price: '0',
          closePosition: true,
          reduceOnly: false,
          workingType: 'MARK_PRICE',
          priceProtect: true,
          createTime: 0,
          updateTime: 0,
          triggerTime: 0,
        } satisfies BinanceAlgoOrderResponse;
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  } as unknown as BinanceRest;

  const reg = SymbolRegistry.fromExchangeInfo(exchangeInfo());
  const b = new BinanceBroker(rest, fakeMarket, reg);

  const std = await b.placeOrder({
    symbol: 'BTCUSDT',
    side: 'BUY',
    type: 'MARKET',
    quantity: 0.01,
    clientOrderId: 'cid-std-1',
  });
  assert.equal(std.id, '8389766285736312345');
  assert.equal(std.status, 'FILLED');

  const algo = await b.placeOrder({
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'STOP_MARKET',
    triggerPrice: 66_000,
    closePosition: true,
    clientOrderId: 'cid-algo-1',
  });
  assert.equal(algo.id, '9876543210987654321');
  assert.equal(algo.kind, 'algo');
});

test('★★★ #154 P1 #18/#19 & 高危方法：getOrder 区分 -2013 与 500、getUserTrades 透传/分段 startTime、ensureOneWayMode/setLeverage/cancelAllOrders', async () => {
  const calls: Array<{ method: string; path: string; params: Record<string, unknown> }> = [];
  const DAY = 24 * 60 * 60 * 1000;
  const fixedNow = 1_700_900_000_000;
  let orderQueryMode: 'not_found' | 'server_err' = 'not_found';
  let dualMode = true;
  let cancelAlgoShouldFail = false;

  const rest = {
    hasCredentials: true,
    serverNowMs: () => fixedNow,
    async signedRequest(method: string, path: string, params: Record<string, unknown> = {}) {
      calls.push({ method, path, params });
      if (method === 'GET' && path === '/fapi/v1/order') {
        if (orderQueryMode === 'not_found') {
          throw new BinanceApiError(-2013, 'Order does not exist.', 400, null, path);
        }
        throw new BinanceApiError(-1000, 'Internal error', 500, null, path);
      }
      if (method === 'GET' && path === '/fapi/v1/userTrades') {
        return [
          {
            symbol: 'BTCUSDT',
            id: Number(params.startTime ?? 1),
            orderId: '10',
            side: 'BUY',
            positionSide: 'BOTH',
            price: '68000',
            qty: '0.01',
            quoteQty: '680',
            realizedPnl: '0',
            commission: '0.1',
            commissionAsset: 'USDT',
            time: Number(params.startTime ?? 1),
            maker: false,
            buyer: true,
          },
        ];
      }
      if (method === 'GET' && path === '/fapi/v1/positionSide/dual') {
        return { dualSidePosition: dualMode };
      }
      if (method === 'GET' && path === '/fapi/v2/positionRisk') return [];
      if (method === 'GET' && path === '/fapi/v1/openOrders') return [];
      if (method === 'GET' && path === '/fapi/v1/openAlgoOrders') return [];
      if (method === 'POST' && path === '/fapi/v1/positionSide/dual') {
        dualMode = false;
        return { code: 200, msg: 'success' };
      }
      if (method === 'POST' && path === '/fapi/v1/marginType') {
        throw new BinanceApiError(-4046, 'No need to change margin type.', 400, null, path);
      }
      if (method === 'POST' && path === '/fapi/v1/leverage') {
        const lev = Number(params.leverage);
        if (lev > 5) {
          throw new BinanceApiError(-4421, 'Subaccounts are restricted from using leverage greater than 5x.', 400, null, path);
        }
        return { symbol: 'BTCUSDT', leverage: lev };
      }
      if (method === 'DELETE' && path === '/fapi/v1/allOpenOrders') return {};
      if (method === 'DELETE' && path === '/fapi/v1/algoOpenOrders') {
        if (cancelAlgoShouldFail) throw new BinanceApiError(-1000, 'algo cancel down', 500, null, path);
        throw new BinanceApiError(-2011, 'Unknown order sent.', 400, null, path);
      }
      return {};
    },
  } as unknown as BinanceRest;

  const b = new BinanceBroker(rest, fakeMarket, SymbolRegistry.fromExchangeInfo(exchangeInfo()));

  /* getOrder: -2013 返回 null，500 必须抛错 */
  orderQueryMode = 'not_found';
  assert.equal(await b.getOrder('BTCUSDT', '999'), null);
  orderQueryMode = 'server_err';
  await assert.rejects(() => b.getOrder('BTCUSDT', '999'), /Internal error/);

  /* getUserTrades: <7d 单次透传 startTime；>7d 分段切片并按时间升序合并 */
  const recentFrom = fixedNow - 2 * DAY;
  const recent = await b.getUserTrades('BTCUSDT', 25, recentFrom);
  assert.equal(recent.length, 1);
  assert.equal(calls.at(-1)?.params.startTime, recentFrom);

  const callsBeforeLong = calls.length;
  const longFrom = fixedNow - 10 * DAY;
  const longTrades = await b.getUserTrades('BTCUSDT', 50, longFrom);
  assert.equal(calls.slice(callsBeforeLong).filter((c) => c.path === '/fapi/v1/userTrades').length, 2, '>7d 窗口须自动切分请求');
  assert.equal(longTrades.length, 2);
  assert.ok(longTrades[0]!.time < longTrades[1]!.time);

  /* P0-4 回归：跨 7 天合并成交超出 limit 时必须截尾保留最新成交，绝不可 .slice(0, limit) 丢弃最新成交 */
  const threeChunkFrom = fixedNow - 16 * DAY;
  const allThree = await b.getUserTrades('BTCUSDT', 50, threeChunkFrom);
  assert.equal(allThree.length, 3);
  const newestTwo = await b.getUserTrades('BTCUSDT', 2, threeChunkFrom);
  assert.equal(newestTwo.length, 2);
  assert.deepEqual(
    newestTwo.map((t) => t.time),
    allThree.slice(-2).map((t) => t.time),
    '超过 limit 时必须截尾保留最新的 2 条成交，绝不可截头留最老成交',
  );

  /* ensureOneWayMode + setMarginType + setLeverage(-4421 降级) + cancelAllOrders */
  const oneWay = await b.ensureOneWayMode();
  assert.equal(oneWay.changed, true);
  assert.equal(await b.setMarginType('BTCUSDT', 'CROSSED'), true);

  const levRes = await b.setLeverage('BTCUSDT', 20);
  assert.equal(levRes.ok, true);
  assert.equal(levRes.leverage, 5, '-4421 提示 5x 上限时应直接按 5x 成功落地');

  cancelAlgoShouldFail = false;
  await b.cancelAllOrders('BTCUSDT');
  cancelAlgoShouldFail = true;
  await assert.rejects(() => b.cancelAllOrders('BTCUSDT'), /挂单失败/);
});

test('★★★ 2026-12-11 回归：setLeverage 在持仓状态下同杠杆幂等成功、降杠杆直连交易所落地、禁静默提杠杆', async () => {
  const leveragePosts: number[] = [];
  const rest = {
    async signedRequest(method: string, path: string, params: Record<string, unknown> = {}) {
      if (method === 'GET' && path === '/fapi/v2/positionRisk') {
        return [
          {
            symbol: 'BTWUSDT',
            positionAmt: '11',
            entryPrice: '2.4838',
            markPrice: '2.83',
            unRealizedProfit: '3.8',
            liquidationPrice: '2.15',
            leverage: '7',
            marginType: 'isolated',
            isolatedMargin: '3.9',
            positionInitialMargin: '3.9',
            notional: '31.13',
          },
        ];
      }
      if (method === 'POST' && path === '/fapi/v1/leverage') {
        const lev = Number(params.leverage);
        leveragePosts.push(lev);
        return { symbol: 'BTWUSDT', leverage: lev };
      }
      return {};
    },
  } as unknown as BinanceRest;
  const fakeMarket = {
    async getMarkPrice() { return 2.83; },
    async getTicker() { return { lastPrice: 2.83, bidPrice: 2.829, askPrice: 2.831 }; },
  } as unknown as ConstructorParameters<typeof BinanceBroker>[1];
  const b = new BinanceBroker(rest, fakeMarket, SymbolRegistry.fromExchangeInfo(exchangeInfo()));

  // 1) 同杠杆 7x：幂等 ok:true，不发多余 POST
  const same = await b.setLeverage('BTWUSDT', 7);
  assert.equal(same.ok, true);
  assert.equal(same.leverage, 7);
  assert.equal(leveragePosts.length, 0);

  // 2) 降杠杆 7x → 5x：允许真正调 Binance 降杠杆
  const down = await b.setLeverage('BTWUSDT', 5);
  assert.equal(down.ok, true);
  assert.equal(down.leverage, 5);
  assert.deepEqual(leveragePosts, [5]);

  // 3) 提杠杆 7x → 10x：持仓期间硬拦截，绝不静默拉近强平价
  const up = await b.setLeverage('BTWUSDT', 10);
  assert.equal(up.ok, false);
  assert.equal(up.leverage, 7);
  assert.match(up.note ?? '', /禁止提高杠杆/);
  assert.deepEqual(leveragePosts, [5]);
});

/*
 * 上面的用例钉住的是一个**真实缺陷**：`isValidTrigger()` 的第一行是
 * `!(marketPrice > 0) → false`，而 `getMarkPrice()` 失败时返回 0，于是
 * `placeOrder()` 对**任何**合法触发价都抛「会立即触发」。那是一个网络故障，
 * 却会让 `autoTrader` 在 `requireStopLoss` 下把一笔健康持仓**不必要的紧急全平**
 * —— 真实滑点 + taker 手续费，而审计里记的还是误导性的原因。
 * 同一个函数 24 行之上的名义检查早就写着「拿不到标记价时放行而不是拒绝」
 * （`if (refPrice > 0 && …)`），条件单分支漏掉了这层一致性。
 */
