import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CORE_MAJOR_SYMBOLS,
  CORE_MAJOR_SYMBOL_SET,
  isNonCryptoAsset,
  isStableBaseAsset,
  isMajorSymbol,
  normalizeSymbol,
  baseAssetOf,
} from './symbols.js';

/**
 * `isStableBaseAsset` 的判据与边界。
 *
 * ## 为什么要有这个谓词
 *
 * `USDCUSDT` 这类**标的本身是稳定币**的 USDⓈ-M 永续能通过交易所适配层的过滤 ——
 * `SymbolRegistry` 只看 `quoteAsset === 'USDT'`，而它的计价**恰好**就是 USDT。
 * 于是"候选池里混进一个锚定永续"这件事没有任何一层拦着：名义波动接近 0、
 * 手续费与资金费占绝对主导，放进 8–20 个位置的池子就是挤掉真实机会。
 *
 * `CoinSourceConfigSchema.excludeStablecoins` 因此存在（且默认开）。
 * 它曾经是死配置 —— 默认配置写了这个键，而 schema 里没有它，被 zod 静默丢弃。
 */
test('锚定永续被认出，主流币与活跃山寨不被误杀', () => {
  for (const s of ['USDCUSDT', 'FDUSDUSDT', 'TUSDUSDT', 'USDEUSDT', 'PYUSDUSDT', 'BUSDUSDT']) {
    assert.equal(isStableBaseAsset(s), true, `${s} 应判为稳定币`);
  }
  for (const s of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT', '1000PEPEUSDT']) {
    assert.equal(isStableBaseAsset(s), false, `${s} 不应判为稳定币`);
  }
});

test('大小写与各种写法都被归一化后再判 —— 与 normalizeSymbol 同一套规则', () => {
  assert.equal(isStableBaseAsset('usdcusdt'), true, '小写');
  assert.equal(isStableBaseAsset('USDC_USDT'), true, '下划线');
  assert.equal(isStableBaseAsset('usdc-usdt'), true, '连字符');
  assert.equal(isStableBaseAsset('USDCUSDTPERP'), true, 'PERP 后缀');
  assert.equal(isStableBaseAsset('USDCUSDT.P'), true, '.P 后缀');
});

test('计价资产不是判据 —— USDC 当计价时不得因此剔掉别的标的', () => {
  /*
   * `baseAssetOf()` 剥的是**尾部** USDT，所以 `USDCUSDT` 的 base 是 USDC（标的），
   * 而一个假想的 `BTCUSDC` 的 base 是 BTCUSDC（尾部不是 USDT）。
   * 这条钉住的是：谓词只看**标的**，绝不因为计价侧像稳定币就误判。
   */
  assert.equal(baseAssetOf('USDCUSDT'), 'USDC');
  assert.equal(isStableBaseAsset('BTCUSDT'), false);
  assert.equal(isStableBaseAsset('BTCUSDC'), false, '计价是 USDC 的 BTC 合约不是稳定币');
});

test('★★ 法币外汇对不是稳定币 —— EURUSDT 是真实交易品种，不得被剔除', () => {
  /*
   * ## 这条用例防的是一次真实的误杀（2026-10-14 审查）
   *
   * 名单里曾经有一条 `'EUR', // Stably EUR`。而币安上的 `EURUSDT` 是
   * **Euro / TetherUS** —— 欧元外汇交易对（币安有 FX 永续：EUR/USD、GBP/USD、
   * USD/JPY 等，USDT 结算）。它是**真实的交易品种**，波动率远大于稳定币，
   * 把它剔除等于**直接放弃一个机会**。
   *
   * 而「不误杀真实机会」正是这份白名单的取舍本身（见 `STABLE_BASE_ASSETS`
   * 的注释：名单外放行、宁可放过新型稳定币）。单字母法币代码是**最容易把
   * 这条取舍翻过来**的一类。
   *
   * ⚠️ 这条钉住的是"**法币外汇 ≠ 法币稳定币**"这个区分：
   * `EURUSDT` 的标的（EUR）是**法币本身的价格**，会动；
   * 而 `USDCUSDT` 的标的（USDC）是**锚定 1 美元的代币**，基本不动。
   */
  assert.equal(
    isStableBaseAsset('EURUSDT'),
    false,
    '★★ EURUSDT 是欧元外汇（会动的真实品种），不是稳定币 —— 不得被剔除',
  );
  assert.equal(isStableBaseAsset('GBPUSDT'), false, '同理：英镑外汇');
  assert.equal(isStableBaseAsset('JPYUSDT'), false, '同理：日元外汇');
});

test('与 isMajorSymbol 互不重叠 —— BTC/ETH 永远不是稳定币', () => {
  for (const s of ['BTCUSDT', 'ETHUSDT']) {
    assert.equal(isMajorSymbol(s), true);
    assert.equal(isStableBaseAsset(s), false, '同一符号不会被两个谓词同时命中');
  }
});

test('normalizeSymbol 的既有行为未被本次改动影响', () => {
  assert.equal(normalizeSymbol('btc/usdt'), 'BTCUSDT');
  assert.equal(normalizeSymbol('BTC_USDT'), 'BTCUSDT');
  assert.equal(normalizeSymbol('BTCUSDT.P'), 'BTCUSDT');
});

test('CORE_MAJOR_SYMBOLS 包含 6 大核心主流币且不被稳定币或非加密过滤误杀', () => {
  assert.deepEqual(
    [...CORE_MAJOR_SYMBOLS],
    ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT'],
  );
  for (const sym of CORE_MAJOR_SYMBOLS) {
    assert.equal(CORE_MAJOR_SYMBOL_SET.has(sym), true);
    assert.equal(isStableBaseAsset(sym), false);
    assert.equal(isNonCryptoAsset(sym), false);
  }
});

test('isNonCryptoAsset 准确识别美股/ETF/黄金/原油/股指永续，不误杀加密标的', () => {
  const nonCrypto = [
    'SOXLUSDT',
    'SOXSUSDT',
    'NVDAUSDT',
    'TSLAUSDT',
    'AAPLUSDT',
    'AMZNUSDT',
    'MSFTUSDT',
    'GOOGUSDT',
    'METAUSDT',
    'MSTRUSDT',
    'COINUSDT',
    'CRCLUSDT',
    'SNDKUSDT',
    'SKHYNIXUSDT',
    'SKHYUSDT',
    'SAMSUNGUSDT',
    'LGELECTRONICSUSDT',
    'SNXXUSDT',
    'DRAMUSDT',
    'SPCXUSDT',
    'MINIMAXUSDT',
    'ZHIPUUSDT',
    'KORUUSDT',
    'EWYUSDT',
    'XAUUSDT',
    'XAGUSDT',
    'PAXGUSDT',
    'XAUTUSDT',
    'SPXUSDT',
    'NDXUSDT',
    'OILUSDT',
    'USOUSDT',
    'BZUSDT',
    'CLUSDT',
    'nvda-usdt',
    'XAUUSDT.P',
  ];
  for (const sym of nonCrypto) {
    assert.equal(isNonCryptoAsset(sym), true, `${sym} 应判为非加密资产`);
  }

  const crypto = [
    'BTCUSDT',
    'ETHUSDT',
    'SOLUSDT',
    'BNBUSDT',
    'XRPUSDT',
    'DOGEUSDT',
    'XMRUSDT',
    'ZECUSDT',
    'SUIUSDT',
    'AVAXUSDT',
    'CYBERUSDT',
    'TIAUSDT',
    'IDUSDT',
    '1000PEPEUSDT',
  ];
  for (const sym of crypto) {
    assert.equal(isNonCryptoAsset(sym), false, `${sym} 是真实加密标的，不得被过滤`);
  }
});
