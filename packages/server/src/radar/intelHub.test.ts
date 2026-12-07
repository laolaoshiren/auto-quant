import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import type { EventRadarSnapshot } from '@aq/shared';

import {
  BinanceMarketData,
  buildOrderBookDepthSnapshot,
  computeDepthImbalance,
  estimateBookSlippage,
  type OrderBookDepthSnapshot,
} from '../binance/market.js';
import type { BinanceRest } from '../binance/rest.js';
import { Vault } from '../crypto/vault.js';
import { closeDb, initDb } from '../db/index.js';
import { settings } from '../store/repositories.js';
import {
  BLOCKBEATS_RSS_URL,
  DECRYPT_RSS_URL,
  DEFILLAMA_CHAINS_URL,
  DEFILLAMA_STABLECOINS_URL,
  DEFILLAMA_TTL_MS,
  EXTRA_RSS_TTL_MS,
  FEAR_GREED_TTL_MS,
  FEAR_GREED_URL,
  INTEL_HUB_SETTINGS_KEY,
  IntelHubService,
  MAX_CRITICAL_DEDUP_IDS,
  MAX_NEWS_ITEMS,
  MAX_SEEN_NEWS_IDS,
  THEBLOCK_RSS_URL,
  getSharedIntelHub,
  initSharedIntelHub,
  onCriticalEvent,
  parseDefiLlamaChains,
  parseDefiLlamaStablecoins,
  parseFearGreedPayload,
  parseIntelRssFeed,
  queryBrief,
  stopSharedIntelHub,
  stripXmlCdataAndHtml,
  tagNewsSymbols,
  type ExternalIntelProvider,
  type IntelCriticalEvent,
} from './intelHub.js';
import {
  BASE_ASSET_TO_SECTOR,
  SECTOR_BASE_ASSETS,
  SECTOR_IDS,
  SECTOR_LABELS,
  computeSectorBreadth,
  sectorLabelOf,
  sectorOfSymbol,
} from './sectorMap.js';

let workDir = '';
let vault: Vault;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-intel-hub-'));
  initDb(path.join(workDir, 'test.sqlite'));
  vault = new Vault(randomBytes(32));
});

after(async () => {
  await stopSharedIntelHub();
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await stopSharedIntelHub();
  const db = initDb(path.join(workDir, 'test.sqlite'));
  db.exec('DELETE FROM settings;');
});

/* -------------------------------------------------------------------------- */
/*  1. Binance Orderbook Depth & Slippage Simulation                           */
/* -------------------------------------------------------------------------- */

test('BinanceMarketData.orderBookDepth：解析深度/带宽/不平衡度，15s 有界缓存（上限 200），异常 Fail-Open', async () => {
  let fakeNow = 1_000_000;
  let calls = 0;
  let failNext = false;

  const rest = {
    serverNowMs: () => fakeNow,
    async publicGet(urlPath: string, params: Record<string, unknown>) {
      assert.equal(urlPath, '/fapi/v1/depth');
      calls += 1;
      if (failNext) throw new Error('network error');
      const sym = String(params.symbol);
      assert.equal(params.limit, 20);
      return {
        symbol: sym,
        bids: [
          ['99.8', '10'], // within 0.5% (floor 99.5): 998
          ['99.6', '20'], // within 0.5%: 1992  -> 0.5% sum = 2990
          ['99.2', '50'], // within 1.0% (floor 99.0): 4960 -> 1.0% sum = 7950
          ['95.0', '100'], // outside 1.0%
          ['NaN', '10'], // invalid -> drop
          ['99.7', '-5'], // invalid -> drop
        ],
        asks: [
          ['100.2', '10'], // within 0.5% (ceil 100.5): 1002
          ['100.9', '30'], // within 1.0% (ceil 101.0): 3027 -> 1.0% sum = 4029
          ['105.0', '100'], // outside 1.0%
        ],
      };
    },
  } as unknown as BinanceRest;

  const market = new BinanceMarketData(rest);

  const snap1 = await market.orderBookDepth('btc_usdt');
  assert.ok(snap1 !== null);
  assert.equal(snap1.symbol, 'BTCUSDT');
  assert.equal(snap1.bestBid, 99.8);
  assert.equal(snap1.bestAsk, 100.2);
  assert.equal(snap1.midPrice, 100);
  assert.ok(Math.abs(snap1.spreadBps - 40) < 1e-6);
  assert.ok(Math.abs(snap1.bidNotional05Pct - 2990) < 1e-6);
  assert.ok(Math.abs(snap1.askNotional05Pct - 1002) < 1e-6);
  assert.ok(Math.abs(snap1.bidNotional1Pct - 7950) < 1e-6);
  assert.ok(Math.abs(snap1.askNotional1Pct - 4029) < 1e-6);
  const expectedImb = (2990 - 1002) / (2990 + 1002);
  assert.ok(Math.abs(snap1.imbalance05Pct - expectedImb) < 1e-9);
  assert.equal(calls, 1);

  // 10s 内命中缓存，不重复请求
  fakeNow += 10_000;
  const snap2 = await market.orderBookDepth('BTCUSDT', 20);
  assert.equal(snap2, snap1);
  assert.equal(calls, 1);

  // 超过 15s TTL 过期重拉
  fakeNow += 6_000;
  const snap3 = await market.orderBookDepth('BTCUSDT', 20);
  assert.ok(snap3 !== null);
  assert.equal(calls, 2);

  // Fail-Open：请求报错返回 null
  failNext = true;
  fakeNow += 20_000;
  assert.equal(await market.orderBookDepth('ETHUSDT', 20), null);
  failNext = false;

  // 有界缓存上限 200
  for (let i = 0; i < 225; i += 1) {
    await market.orderBookDepth(`SYM${i}USDT`, 20);
  }
  const internalCache = (market as unknown as { depthCache: Map<string, unknown> }).depthCache;
  assert.equal(internalCache.size, 200, 'depthCache 必须严格封顶 200 条');

  // computeDepthImbalance 边界
  assert.equal(computeDepthImbalance(0, 0), 0);
  assert.equal(computeDepthImbalance(100, 0), 1);
  assert.equal(computeDepthImbalance(0, 100), -1);
  assert.equal(computeDepthImbalance(-1, 100), 0);
  assert.equal(computeDepthImbalance(Number.NaN, 100), 0);
});

test('estimateBookSlippage：正常成交、caution 档、薄盘部分成交、空头卖单与空盘口边界', () => {
  const book: OrderBookDepthSnapshot = buildOrderBookDepthSnapshot(
    'SOLUSDT',
    [
      [99.95, 50], // 4997.5
      [99.8, 50], // 4990
      [99.2, 50], // 4960
    ],
    [
      [100.05, 50], // 5002.5
      [100.2, 50], // 5010
      [100.8, 50], // 5040
    ],
    123456,
  )!;
  assert.equal(book.midPrice, 100);

  // 1) 多头正常成交（全部吃在 ask[0]=100.05，相对 mid=100 滑点 5 bps -> ok）
  const normalLong = estimateBookSlippage(book, 'long', 2_000);
  assert.equal(normalLong.fullyFilled, true);
  assert.equal(normalLong.refPrice, 100);
  assert.ok(Math.abs(normalLong.avgFillPrice - 100.05) < 1e-9);
  assert.ok(Math.abs(normalLong.slippageBps - 5) < 1e-6);
  assert.ok(Math.abs(normalLong.estSlippageUsd - 1) < 1e-6);
  assert.equal(normalLong.thinBookLevel, 'ok');

  // 2) 多头中等深度（跨前两档+部分第三档 -> caution: 12~30 bps）
  const cautionLong = estimateBookSlippage(book, 'long', 11_000);
  assert.equal(cautionLong.fullyFilled, true);
  assert.ok(cautionLong.slippageBps >= 12 && cautionLong.slippageBps < 30, `actual=${cautionLong.slippageBps}`);
  assert.equal(cautionLong.thinBookLevel, 'caution');

  // 3) 薄盘部分成交（请求 50,000 U 超过总卖盘 ~15,052.5 U）
  const partialLong = estimateBookSlippage(book, 'long', 50_000);
  assert.equal(partialLong.fullyFilled, false);
  assert.equal(partialLong.thinBookLevel, 'thin');
  assert.ok(partialLong.avgFillPrice > 100.2 && partialLong.avgFillPrice < 100.8);
  assert.ok(partialLong.estSlippageUsd > 0);

  // 4) 空头卖单（按买盘从高到低吃单）
  const normalShort = estimateBookSlippage(book, 'short', 2_000);
  assert.equal(normalShort.fullyFilled, true);
  assert.ok(Math.abs(normalShort.avgFillPrice - 99.95) < 1e-9);
  assert.ok(Math.abs(normalShort.slippageBps - 5) < 1e-6);
  assert.equal(normalShort.thinBookLevel, 'ok');

  const partialShort = estimateBookSlippage(book, 'short', 25_000);
  assert.equal(partialShort.fullyFilled, false);
  assert.equal(partialShort.thinBookLevel, 'thin');

  // 5) 虽全额成交但滑点 >= 30 bps 亦判 thin
  const wideBook = buildOrderBookDepthSnapshot('TINYUSDT', [[99.5, 100]], [[100.5, 100]], 1)!;
  const wideSlip = estimateBookSlippage(wideBook, 'long', 500);
  assert.equal(wideSlip.fullyFilled, true);
  assert.ok(Math.abs(wideSlip.slippageBps - 50) < 1e-6);
  assert.equal(wideSlip.thinBookLevel, 'thin');

  // 6) 空盘口与 0 名义额边界
  const emptySlip = estimateBookSlippage(
    { bids: [], asks: [], bestBid: 0, bestAsk: 0, midPrice: 0 },
    'long',
    1000,
  );
  assert.equal(emptySlip.fullyFilled, false);
  assert.equal(emptySlip.thinBookLevel, 'thin');
  assert.equal(emptySlip.avgFillPrice, 0);

  const zeroSlip = estimateBookSlippage(book, 'long', 0);
  assert.equal(zeroSlip.fullyFilled, true);
  assert.equal(zeroSlip.slippageBps, 0);
  assert.equal(zeroSlip.thinBookLevel, 'ok');
});

/* -------------------------------------------------------------------------- */
/*  2. 10-Sector Rotation Map & Breadth Calculator                             */
/* -------------------------------------------------------------------------- */

test('sectorMap：10 大板块无重复映射（>=120 标的）、乘数前缀归一与 computeSectorBreadth 统计准确', () => {
  assert.equal(SECTOR_IDS.length, 10);
  for (const id of [...SECTOR_IDS, 'other'] as const) {
    assert.ok(SECTOR_LABELS[id].length > 0);
    assert.equal(sectorLabelOf(id), SECTOR_LABELS[id]);
  }

  // 验证互斥无重复且覆盖 >= 120 标的
  const seen = new Set<string>();
  for (const sector of SECTOR_IDS) {
    for (const asset of SECTOR_BASE_ASSETS[sector]) {
      assert.equal(seen.has(asset), false, `重复板块映射标的：${asset}`);
      seen.add(asset);
    }
  }
  assert.ok(BASE_ASSET_TO_SECTOR.size >= 120, `实际映射数 ${BASE_ASSET_TO_SECTOR.size} < 120`);

  // 常见合约与 1000x / 1M 乘数前缀识别
  assert.equal(sectorOfSymbol('BTCUSDT'), 'majors');
  assert.equal(sectorOfSymbol('1000PEPEUSDT'), 'meme');
  assert.equal(sectorOfSymbol('1000PEPE'), 'meme');
  assert.equal(sectorOfSymbol('1000SHIBUSDT'), 'meme');
  assert.equal(sectorOfSymbol('1000FLOKIUSDT'), 'meme');
  assert.equal(sectorOfSymbol('1000BONKUSDT'), 'meme');
  assert.equal(sectorOfSymbol('1MBABYDOGEUSDT'), 'meme');
  assert.equal(sectorOfSymbol('1000000MOGUSDT'), 'meme');
  assert.equal(sectorOfSymbol('1000AAVEUSDT'), 'defi'); // 剥离 1000 前缀兜底
  assert.equal(sectorOfSymbol('TAOUSDT'), 'ai');
  assert.equal(sectorOfSymbol('ARBUSDT'), 'l2');
  assert.equal(sectorOfSymbol('ONDOUSDT'), 'rwa');
  assert.equal(sectorOfSymbol('IMXUSDT'), 'gaming');
  assert.equal(sectorOfSymbol('LINKUSDT'), 'infra');
  assert.equal(sectorOfSymbol('ZECUSDT'), 'privacy');
  assert.equal(sectorOfSymbol('UNKNOWNXYZUSDT'), 'other');

  const breadth = computeSectorBreadth([
    { symbol: '1000PEPEUSDT', changePct: 12.5, quoteVolumeUsd: 500_000_000 },
    { symbol: '1000PEPEUSDT', changePct: -99, quoteVolumeUsd: 1 }, // 重复标的忽略
    { symbol: 'WIFUSDT', changePct: 7.5, quoteVolumeUsd: 200_000_000 },
    { symbol: 'DOGEUSDT', changePct: 1.0, quoteVolumeUsd: 800_000_000 },
    { symbol: 'BTCUSDT', changePct: 2.0, quoteVolumeUsd: 5_000_000_000 },
    { symbol: 'ETHUSDT', changePct: 0.05, quoteVolumeUsd: 3_000_000_000 }, // flat (<= 0.1)
    { symbol: 'AAVEUSDT', changePct: -6.2, quoteVolumeUsd: 150_000_000 }, // crash (<= -5)
    { symbol: 'UNIUSDT', changePct: -2.0, quoteVolumeUsd: 120_000_000 },
    { symbol: 'FOOBARUSDT', changePct: 30.0, quoteVolumeUsd: 5_000_000 }, // other 排最后
    { symbol: 'BADUSDT', changePct: Number.NaN, quoteVolumeUsd: 100 }, // NaN 忽略
  ]);

  assert.equal(breadth.total, 8);
  assert.equal(breadth.upCount, 5);
  assert.equal(breadth.downCount, 2);
  assert.equal(breadth.flatCount, 1);
  assert.equal(breadth.surgeCount, 3); // 12.5, 7.5, 30.0
  assert.equal(breadth.crashCount, 1); // -6.2
  assert.equal(breadth.advanceRatioPct, 62.5);
  // sorted: [-6.2, -2.0, 0.05, 1.0, 2.0, 7.5, 12.5, 30.0] -> median = (1 + 2)/2 = 1.5
  assert.equal(breadth.medianChangePct, 1.5);

  // meme 平均涨幅 (12.5+7.5+1)/3 = 7.0 居首，other 虽然 +30% 但固定排最后
  assert.equal(breadth.sectors[0]!.sector, 'meme');
  assert.equal(breadth.sectors[0]!.avgChangePct, 7);
  assert.equal(breadth.sectors[0]!.medianChangePct, 7.5);
  assert.equal(breadth.sectors[0]!.totalVolUsd, 1_500_000_000);
  assert.deepEqual(
    breadth.sectors[0]!.leaders.map((x) => x.symbol),
    ['1000PEPEUSDT', 'WIFUSDT'],
  );
  assert.deepEqual(
    breadth.sectors[0]!.laggards.map((x) => x.symbol),
    ['DOGEUSDT', 'WIFUSDT'],
  );
  assert.equal(breadth.sectors[breadth.sectors.length - 1]!.sector, 'other');
});

/* -------------------------------------------------------------------------- */
/*  3. RSS XML/CDATA Parsing, Deduplication & Stopword Avoidance               */
/* -------------------------------------------------------------------------- */

test('RSS/Atom 解析：剥离 CDATA/HTML/双重转义、去重、12h 过期过滤与严格停用词防误标', () => {
  assert.equal(
    stripXmlCdataAndHtml(
      '<![CDATA[<p>BTC &lt; 100k &amp; <b>SOL</b> rises&#x2019;s</p><script>alert(1)</script>&lt;em&gt;note&lt;/em&gt;]]>',
    ),
    'BTC < 100k & SOL rises’s note',
  );

  // 严格停用词与歧义英文词不得误判
  assert.deepEqual(
    tagNewsSymbols('SEC ETF CPI FOMC FED CEO NOT likely to MOVE NEW AI TOKEN for MEME coins near HIGH'),
    [],
  );
  // 显式符号 ($AI / MOVEUSDT / (OP)) 精准命中
  assert.deepEqual(
    tagNewsSymbols('$AI and MOVEUSDT rally while (OP) holds support').sort(),
    ['AIUSDT', 'MOVEUSDT', 'OPUSDT'],
  );
  // 中文快讯 + 1000x 币种映射
  assert.deepEqual(
    tagNewsSymbols('律动快讯：比特币突破新高，索拉纳与以太坊及柴犬币同步走强').sort(),
    ['1000SHIBUSDT', 'BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
  );
  assert.deepEqual(tagNewsSymbols('PEPE breaks out after major listing'), ['1000PEPEUSDT']);

  const nowMs = Date.parse('2026-12-07T02:00:00.000Z');
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel>
      <item>
        <title><![CDATA[Major <b>Arbitrum</b> Bridge Exploited for $40M &amp; Halted]]></title>
        <link>https://decrypt.co/arb-exploit</link>
        <pubDate>${new Date(nowMs - 30 * 60_000).toUTCString()}</pubDate>
        <description><![CDATA[<p>Attackers drained pools on ARB network.</p>]]></description>
      </item>
      <item>
        <title>Major Arbitrum Bridge Exploited for $40M and Halted</title>
        <link>https://decrypt.co/arb-exploit-dup-note</link>
        <pubDate>${new Date(nowMs - 25 * 60_000).toUTCString()}</pubDate>
        <description>Different punctuation check.</description>
      </item>
      <item>
        <title>Major Arbitrum Bridge Exploited for $40M &amp; Halted!</title>
        <link>https://decrypt.co/arb-exploit-dup</link>
        <pubDate>${new Date(nowMs - 20 * 60_000).toUTCString()}</pubDate>
        <description>Same title fingerprint should dedup.</description>
      </item>
      <item>
        <title>Stale Bitcoin Story From Yesterday</title>
        <link>https://decrypt.co/stale</link>
        <pubDate>${new Date(nowMs - 14 * 3_600_000).toUTCString()}</pubDate>
        <description>Should be dropped (>12h).</description>
      </item>
      <item>
        <title>Future Timestamp Story</title>
        <link>https://decrypt.co/future</link>
        <pubDate>${new Date(nowMs + 60 * 60_000).toUTCString()}</pubDate>
        <description>Should be dropped (>10m skew).</description>
      </item>
    </channel></rss>`;

  const parsed = parseIntelRssFeed(rssXml, 'decrypt_rss', nowMs);
  assert.equal(parsed.length, 2, '过期/未来/同指纹标题应被过滤');
  assert.equal(parsed[0]!.sourceLabel, 'Decrypt');
  assert.equal(parsed[1]!.title, 'Major Arbitrum Bridge Exploited for $40M & Halted');
  assert.equal(parsed[1]!.severity, 'critical');
  assert.deepEqual(parsed[1]!.symbols, ['ARBUSDT']);
  assert.match(parsed[1]!.publishedAtBeijing, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

  // Atom <entry> 兼容
  const atomXml = `<?xml version="1.0" encoding="utf-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <entry>
        <title>SEC Approves New SOL Futures ETF</title>
        <link rel="alternate" href="https://feeds.example.org/sol-etf"/>
        <updated>${new Date(nowMs - 15 * 60_000).toISOString()}</updated>
        <summary><![CDATA[<span>Institutional inflow expected for Solana.</span>]]></summary>
      </entry>
    </feed>`;
  const atomItems = parseIntelRssFeed(atomXml, 'custom_rss', nowMs, {
    sourceLabel: 'feeds.example.org',
  });
  assert.equal(atomItems.length, 1);
  assert.equal(atomItems[0]!.url, 'https://feeds.example.org/sol-etf');
  assert.equal(atomItems[0]!.severity, 'warn');
  assert.deepEqual(atomItems[0]!.symbols, ['SOLUSDT']);
});

/* -------------------------------------------------------------------------- */
/*  4. Fear & Greed + DefiLlama Parsers                                        */
/* -------------------------------------------------------------------------- */

test('parseFearGreedPayload：解析 7 日曲线、delta1d/delta7d、值钳制与非法输入降级', () => {
  const baseSec = Math.floor(Date.parse('2026-12-07T00:00:00.000Z') / 1000);
  const raw = JSON.stringify({
    name: 'Fear and Greed Index',
    data: [
      { value: '28', value_classification: 'Fear', timestamp: String(baseSec - 86400 * 6) },
      { value: '45', value_classification: 'Fear', timestamp: String(baseSec) },
      { value: '39', value_classification: 'Fear', timestamp: String(baseSec - 86400) },
      { value: '120', value_classification: 'Extreme Greed', timestamp: String(baseSec - 86400 * 2) },
    ],
  });
  const fg = parseFearGreedPayload(raw);
  assert.ok(fg !== null);
  assert.equal(fg.value, 45);
  assert.equal(fg.classification, 'Fear');
  assert.equal(fg.delta1d, 6); // 45 - 39
  assert.equal(fg.delta7d, 17); // 45 - 28
  assert.equal(fg.history7d.length, 4);
  assert.equal(fg.history7d[2]!.value, 100, '超出 100 的值必须钳制到 100');

  const single = parseFearGreedPayload(
    JSON.stringify({ data: [{ value: '50', value_classification: 'Neutral', timestamp: String(baseSec) }] }),
  );
  assert.ok(single !== null);
  assert.equal(single.delta1d, null);
  assert.equal(single.delta7d, null);

  assert.equal(parseFearGreedPayload('not-json'), null);
  assert.equal(parseFearGreedPayload('{"data":[]}'), null);
});

test('parseDefiLlamaStablecoins & parseDefiLlamaChains：稳定币净流入、Top3 USDT/USDC/USDe 与缺失 delta 容错', () => {
  const nowMs = Date.parse('2026-12-07T02:00:00.000Z');
  const stableRaw = JSON.stringify({
    peggedAssets: [
      {
        name: 'Tether',
        symbol: 'USDT',
        pegType: 'peggedUSD',
        circulating: { peggedUSD: 140_000_000_000 },
        circulatingPrevDay: { peggedUSD: 139_000_000_000 },
        circulatingPrevWeek: { peggedUSD: 136_000_000_000 },
      },
      {
        name: 'USD Coin',
        symbol: 'USDC',
        pegType: 'peggedUSD',
        circulating: { peggedUSD: 40_000_000_000 },
        circulatingPrevDay: { peggedUSD: 40_500_000_000 },
        circulatingPrevWeek: { peggedUSD: 39_000_000_000 },
      },
      {
        name: 'Dai',
        symbol: 'DAI',
        pegType: 'peggedUSD',
        circulating: { peggedUSD: 6_000_000_000 },
        // 故意缺 prevDay/prevWeek 验证优雅处理
      },
      {
        name: 'Ethena USDe',
        symbol: 'USDe',
        pegType: 'peggedUSD',
        circulating: { peggedUSD: 5_000_000_000 },
        circulatingPrevDay: { peggedUSD: 4_800_000_000 },
        circulatingPrevWeek: { peggedUSD: 4_500_000_000 },
      },
      {
        name: 'Euro Tether',
        symbol: 'EURT',
        pegType: 'peggedEUR', // 非 USD 跳过
        circulating: { peggedEUR: 500_000_000 },
      },
    ],
  });

  const stables = parseDefiLlamaStablecoins(stableRaw, nowMs);
  assert.ok(stables !== null);
  assert.equal(stables.totalCirculatingUsd, 191_000_000_000);
  assert.equal(stables.change1dUsd, 700_000_000); // +1B -0.5B +0.2B
  assert.equal(stables.change7dUsd, 5_500_000_000); // +4B +1B +0.5B
  assert.ok(stables.change1dPct !== null && stables.change1dPct > 0);
  assert.deepEqual(
    stables.topStablecoins.map((s) => s.symbol),
    ['USDT', 'USDC', 'USDe'],
    '应优先选出 USDT / USDC / USDe',
  );
  assert.equal(parseDefiLlamaStablecoins('{bad'), null);

  const chainsRaw = JSON.stringify(
    Array.from({ length: 12 }, (_, i) => ({
      name: `Chain-${i}`,
      tokenSymbol: i === 0 ? 'ETH' : i === 1 ? '-' : `C${i}`,
      tvl: (i + 1) * 1_000_000_000,
      ...(i === 11 ? { change_1d: 3.25, change_7d: -1.5 } : {}),
    })),
  );
  const chains = parseDefiLlamaChains(chainsRaw);
  assert.equal(chains.length, 8);
  assert.equal(chains[0]!.name, 'Chain-11');
  assert.equal(chains[0]!.tvlUsd, 12_000_000_000);
  assert.equal(chains[0]!.change1dPct, 3.25);
  assert.equal(chains[0]!.change7dPct, -1.5);
  assert.equal(chains[1]!.change1dPct, null, '缺失 delta 字段时优雅返回 null');
  assert.equal(chains[1]!.change7dPct, null);
  assert.deepEqual(parseDefiLlamaChains('not-array'), []);
});

/* -------------------------------------------------------------------------- */
/*  5. IntelHubService: Fail-Open, TTL, Settings/Vault, Providers, Memory Caps */
/* -------------------------------------------------------------------------- */

test('IntelHubService：部分源故障 Fail-Open、独立 TTL 缓存、Vault 加密插槽与自定义 RSS SSRF 过滤', async () => {
  let fakeNow = Date.parse('2026-12-07T02:00:00.000Z');
  const hitCounts = new Map<string, number>();
  let failFearGreed = true;

  const hub = new IntelHubService({
    vault,
    nowFn: () => fakeNow,
    eventRadar: null,
    fetchImpl: async (url) => {
      hitCounts.set(url, (hitCounts.get(url) ?? 0) + 1);
      if (url === FEAR_GREED_URL) {
        if (failFearGreed) return { ok: false, status: 503, text: async () => '' };
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              data: [
                { value: '62', value_classification: 'Greed', timestamp: String(Math.floor(fakeNow / 1000)) },
                { value: '55', value_classification: 'Neutral', timestamp: String(Math.floor(fakeNow / 1000) - 86400) },
              ],
            }),
        };
      }
      if (url === DECRYPT_RSS_URL) {
        return {
          ok: true,
          status: 200,
          text: async () => `
            <rss><channel><item>
              <title>Bitcoin Open Interest Climbs to New High</title>
              <link>https://decrypt.co/btc-oi</link>
              <pubDate>${new Date(fakeNow - 10 * 60_000).toUTCString()}</pubDate>
              <description>BTC perpetual futures show steady demand.</description>
            </item></channel></rss>`,
        };
      }
      if (url === THEBLOCK_RSS_URL) {
        throw new Error('simulated timeout');
      }
      if (url === BLOCKBEATS_RSS_URL) {
        return {
          ok: true,
          status: 200,
          text: async () => `
            <rss><channel><item>
              <title><![CDATA[律动快讯：索拉纳生态 TVL 单日增长]]></title>
              <link>https://www.theblockbeats.info/flash/1</link>
              <pubDate>${new Date(fakeNow - 5 * 60_000).toUTCString()}</pubDate>
              <description><![CDATA[SOL 链上交易量回暖]]></description>
            </item></channel></rss>`,
        };
      }
      if (url === 'https://feeds.example.org/custom.xml') {
        return {
          ok: true,
          status: 200,
          text: async () => `
            <rss><channel><item>
              <title>Custom Feed: AAVE Governance Upgrade</title>
              <link>https://feeds.example.org/aave</link>
              <pubDate>${new Date(fakeNow - 2 * 60_000).toUTCString()}</pubDate>
              <description>AAVE v4 roadmap update.</description>
            </item></channel></rss>`,
        };
      }
      if (url === DEFILLAMA_STABLECOINS_URL) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              peggedAssets: [
                {
                  name: 'Tether',
                  symbol: 'USDT',
                  pegType: 'peggedUSD',
                  circulating: { peggedUSD: 130_000_000_000 },
                  circulatingPrevDay: { peggedUSD: 129_500_000_000 },
                },
              ],
            }),
        };
      }
      if (url === DEFILLAMA_CHAINS_URL) {
        return { ok: true, status: 200, text: async () => '{corrupt-json' };
      }
      return { ok: false, status: 404, text: async () => '' };
    },
  });

  // 配置自定义 RSS（应过滤内网/SSRF 地址）与 Vault 加密付费 Key 插槽
  const saved = hub.saveSettings({
    customRssUrls: [
      'http://127.0.0.1:8080/internal.xml',
      'http://169.254.169.254/latest/meta-data/',
      'file:///etc/passwd',
      'https://feeds.example.org/custom.xml',
    ],
    paidProviders: {
      cryptopanic: { enabled: true, apiKey: 'demo-cryptopanic-test-key-not-real' },
      coinglass: { enabled: false },
      webhook: { enabled: false, endpoint: 'https://hooks.example.org/intel' },
    },
  });
  assert.deepEqual(saved.customRssUrls, ['https://feeds.example.org/custom.xml']);
  assert.equal(saved.paidProviders.cryptopanic.hasApiKey, true);
  assert.ok(saved.paidProviders.cryptopanic.maskedApiKey.includes('…'));
  assert.equal(hub.getPaidProviderApiKey('cryptopanic'), 'demo-cryptopanic-test-key-not-real');

  // 确认落库 SQLite 绝无明文 Key
  const rawStored = settings.get(INTEL_HUB_SETTINGS_KEY) ?? '';
  assert.equal(rawStored.includes('demo-cryptopanic-test-key-not-real'), false);
  assert.ok(rawStored.includes('v1:'));

  // 不传 apiKey 时保留原加密 Key；传 clearApiKey 时清除
  hub.saveSettings({ paidProviders: { cryptopanic: { enabled: false } } });
  assert.equal(hub.getPaidProviderApiKey('cryptopanic'), 'demo-cryptopanic-test-key-not-real');
  hub.saveSettings({ paidProviders: { cryptopanic: { clearApiKey: true } } });
  assert.equal(hub.getPaidProviderApiKey('cryptopanic'), '');

  // 无 Vault 实例时拒绝保存明文付费 Key
  const hubNoVault = new IntelHubService({ nowFn: () => fakeNow });
  assert.throws(() =>
    hubNoVault.saveSettings({ paidProviders: { coinglass: { apiKey: 'demo-should-reject' } } }),
  );

  // 注册 1 个正常 provider + 1 个抛错 provider（Fail-Open）
  const goodProvider: ExternalIntelProvider = {
    id: 'mock-good',
    label: 'Mock Good',
    async poll() {
      return {
        news: [
          {
            id: 'prov:1',
            source: 'provider',
            sourceLabel: 'Mock Good',
            title: 'Provider Alert: LINK CCIP Integration',
            summary: 'Chainlink expands cross-chain support.',
            url: 'https://feeds.example.org/link',
            symbols: ['LINKUSDT'],
            severity: 'info',
            publishedAt: new Date(fakeNow - 60_000).toISOString(),
            publishedAtBeijing: '2026-12-07 09:59',
            publishedAtMs: fakeNow - 60_000,
          },
        ],
      };
    },
  };
  const badProvider: ExternalIntelProvider = {
    id: 'mock-bad',
    label: 'Mock Bad',
    async poll() {
      throw new Error('provider boom');
    },
  };
  hub.registerProvider(goodProvider);
  hub.registerProvider(badProvider);

  // 首轮轮询：F&G 503、The Block 超时、Chains JSON 损坏，其余源全部正常落盘
  const snap1 = await hub.pollNow();
  assert.equal(snap1.fearGreed, null);
  assert.equal(snap1.sourcesHealth.fearGreed.ok, false);
  assert.equal(snap1.sourcesHealth.fearGreed.lastError, 'HTTP 503');
  assert.equal(snap1.sourcesHealth.extraRss.ok, true);
  assert.ok(snap1.sourcesHealth.extraRss.lastError?.includes('The Block'));
  assert.equal(snap1.news.length, 4); // Decrypt + BlockBeats + Custom + GoodProvider
  assert.equal(snap1.defi?.stablecoins?.totalCirculatingUsd, 130_000_000_000);
  assert.deepEqual(snap1.defi?.topChains, []);
  assert.equal(snap1.sourcesHealth.defiChains.ok, false);
  assert.equal(snap1.registeredProviders.find((p) => p.id === 'mock-bad')?.health.ok, false);
  assert.equal(snap1.registeredProviders.find((p) => p.id === 'mock-good')?.health.ok, true);

  // TTL 校验：+5m 时已成功的 RSS 与 Stablecoins 不应重复拉取；失败的 F&G 恢复后应拉取成功
  failFearGreed = false;
  const rssHitsBefore = hitCounts.get(DECRYPT_RSS_URL)!;
  const stableHitsBefore = hitCounts.get(DEFILLAMA_STABLECOINS_URL)!;
  fakeNow += 5 * 60_000;
  const snap2 = await hub.pollNow();
  assert.equal(hitCounts.get(DECRYPT_RSS_URL), rssHitsBefore);
  assert.equal(hitCounts.get(DEFILLAMA_STABLECOINS_URL), stableHitsBefore);
  assert.equal(snap2.fearGreed?.value, 62);
  assert.equal(snap2.fearGreed?.delta1d, 7);

  // +15m 后仅刷新 RSS，不刷新 2h DefiLlama 与 4h F&G
  const fgHitsBefore = hitCounts.get(FEAR_GREED_URL)!;
  fakeNow += EXTRA_RSS_TTL_MS;
  await hub.pollNow();
  assert.equal(hitCounts.get(DECRYPT_RSS_URL), rssHitsBefore + 1);
  assert.equal(hitCounts.get(DEFILLAMA_STABLECOINS_URL), stableHitsBefore);
  assert.equal(hitCounts.get(FEAR_GREED_URL), fgHitsBefore);

  // +2h 后刷新 Stablecoins，仍不刷新 4h F&G
  fakeNow += DEFILLAMA_TTL_MS;
  await hub.pollNow();
  assert.equal(hitCounts.get(DEFILLAMA_STABLECOINS_URL), stableHitsBefore + 1);
  assert.equal(hitCounts.get(FEAR_GREED_URL), fgHitsBefore);

  // +4h 后刷新 F&G
  fakeNow += FEAR_GREED_TTL_MS;
  await hub.pollNow();
  assert.equal(hitCounts.get(FEAR_GREED_URL), fgHitsBefore + 1);

  assert.equal(hub.unregisterProvider('mock-bad'), true);
});

test('IntelHubService：严格有界内存上限（news<=80、seenIds<=500、emittedCriticalIds<=300）', async () => {
  let fakeNow = Date.parse('2026-12-07T02:00:00.000Z');
  let batchNo = 0;

  const hub = new IntelHubService({
    nowFn: () => fakeNow,
    eventRadar: null,
    fetchImpl: async (url) => {
      if (url === DECRYPT_RSS_URL) {
        batchNo += 1;
        const itemsXml = Array.from(
          { length: 120 },
          (_, i) => `
          <item>
            <title>Unique Headline Batch ${batchNo} Item ${i} BTC Update</title>
            <link>https://decrypt.co/b${batchNo}-i${i}</link>
            <pubDate>${new Date(fakeNow - i * 1000).toUTCString()}</pubDate>
            <description>Summary ${i}</description>
          </item>`,
        ).join('');
        return { ok: true, status: 200, text: async () => `<rss><channel>${itemsXml}</channel></rss>` };
      }
      return { ok: false, status: 503, text: async () => '' };
    },
  });

  // 跑 8 批 x 80 = 640 条唯一新闻，验证 news 封顶 80、seenIds 封顶 500
  for (let i = 0; i < 8; i += 1) {
    await hub.pollNow({ force: true });
    fakeNow += 1_000;
  }
  const snap = hub.getSnapshot(fakeNow);
  assert.equal(snap.news.length, MAX_NEWS_ITEMS);
  assert.equal(snap.status.seenIdsCount, MAX_SEEN_NEWS_IDS);

  // 验证 emittedCriticalIds 封顶 300
  const svcAny = hub as unknown as {
    rememberCriticalEventId: (id: string) => void;
    emittedCriticalIds: Set<string>;
  };
  for (let i = 0; i < 360; i += 1) {
    svcAny.rememberCriticalEventId(`crit-${i}`);
  }
  assert.equal(svcAny.emittedCriticalIds.size, MAX_CRITICAL_DEDUP_IDS);
  assert.equal(svcAny.emittedCriticalIds.has('crit-0'), false);
  assert.equal(svcAny.emittedCriticalIds.has('crit-359'), true);
});

/* -------------------------------------------------------------------------- */
/*  6. queryBrief Scope & Symbol Filtering + onCriticalEvent Dedup & Debounce  */
/* -------------------------------------------------------------------------- */

function makeMockRadarSnapshot(
  nowMs: number,
  activeEvents: EventRadarSnapshot['activeEvents'],
): EventRadarSnapshot {
  return {
    mode: 'observe_only',
    settings: {
      enabled: true,
      llmTriageEnabled: false,
      llmModelId: null,
      telegramNotifyEnabled: false,
      sources: { macroCalendar: true, binanceAnnouncements: true, cryptoNewsRss: true },
    },
    activeEvents,
    upcomingMacro: [
      {
        id: 'macro-up-1',
        title: 'CPI m/m',
        titleCn: '美国 CPI 通胀数据',
        eventAt: new Date(nowMs + 4 * 3_600_000).toISOString(),
        minutesUntil: 240,
        forecast: '0.3%',
        previous: '0.2%',
      },
    ],
    status: {
      running: true,
      lastPollAt: new Date(nowMs - 60_000).toISOString(),
      lastLlmAt: null,
      llmModelLabel: null,
      lastError: null,
      stats: {
        polls: 1,
        llmCalls: 0,
        llmRejectedHallucinations: 0,
        deterministicCount: activeEvents.length,
        telegramNotified: 0,
      },
    },
  };
}

test('queryBrief：0ms 内存按 scope / symbol / limit 过滤并聚合 eventRadar（只读）', async () => {
  const nowMs = Date.parse('2026-12-07T02:00:00.000Z');
  const radarSnap = makeMockRadarSnapshot(nowMs, [
    {
      id: 'macro-act-1',
      category: 'macro_calendar',
      severity: 'warn',
      scope: 'macro',
      symbols: [],
      tag: '⚠宏观:CPI',
      title: '21:30 CPI（60m后公布）',
      detail: 'CPI(预0.3%/前0.2%)',
      source: 'faireconomy',
      evidenceTitle: 'CPI m/m',
      evidenceUrl: 'https://www.forexfactory.com/calendar',
      verifiedBy: 'deterministic',
      eventAt: new Date(nowMs + 60 * 60_000).toISOString(),
      expiresAt: new Date(nowMs + 90 * 60_000).toISOString(),
      detectedAt: new Date(nowMs).toISOString(),
    },
    {
      id: 'bn-delist-sol',
      category: 'exchange_delist',
      severity: 'warn',
      scope: 'symbol',
      symbols: ['SOLUSDT'],
      tag: '⚠合约规则调整',
      title: '币安公告：SOL',
      detail: 'Binance updates SOLUSDT margin tiers',
      source: 'binance_cms',
      evidenceTitle: 'Binance updates SOLUSDT margin tiers',
      evidenceUrl: 'https://www.binance.com/en/support/announcement/detail/sol1',
      verifiedBy: 'deterministic',
      eventAt: new Date(nowMs - 30 * 60_000).toISOString(),
      expiresAt: new Date(nowMs + 5 * 3_600_000).toISOString(),
      detectedAt: new Date(nowMs).toISOString(),
    },
    {
      id: 'cd-news-1',
      category: 'catalyst',
      severity: 'info',
      scope: 'symbol',
      symbols: ['1000PEPEUSDT'],
      tag: '⚡事件催化',
      title: 'PEPE 交易量激增',
      detail: 'PEPE spot volume surges',
      source: 'coindesk_rss',
      evidenceTitle: 'PEPE Spot Volume Surges Across Major Venues',
      evidenceUrl: 'https://www.coindesk.com/pepe-surge',
      verifiedBy: 'deterministic',
      eventAt: new Date(nowMs - 10 * 60_000).toISOString(),
      expiresAt: new Date(nowMs + 3 * 3_600_000).toISOString(),
      detectedAt: new Date(nowMs).toISOString(),
    },
  ]);

  const hub = initSharedIntelHub({
    nowFn: () => nowMs,
    eventRadar: { getSnapshot: () => radarSnap },
    fetchImpl: async (url) => {
      if (url === FEAR_GREED_URL) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              data: [{ value: '71', value_classification: 'Greed', timestamp: String(Math.floor(nowMs / 1000)) }],
            }),
        };
      }
      if (url === DECRYPT_RSS_URL) {
        return {
          ok: true,
          status: 200,
          text: async () => `
            <rss><channel>
              <item>
                <title>Solana DEX Volume Breaks Record</title>
                <link>https://decrypt.co/sol-dex</link>
                <pubDate>${new Date(nowMs - 5 * 60_000).toUTCString()}</pubDate>
                <description>SOL leads daily DEX volume.</description>
              </item>
              <item>
                <title>Ethereum Layer 2 Fees Drop</title>
                <link>https://decrypt.co/eth-l2</link>
                <pubDate>${new Date(nowMs - 15 * 60_000).toUTCString()}</pubDate>
                <description>ETH blob fees fall.</description>
              </item>
            </channel></rss>`,
        };
      }
      if (url === DEFILLAMA_CHAINS_URL) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify([{ name: 'Ethereum', tokenSymbol: 'ETH', tvl: 65_000_000_000 }]),
        };
      }
      return { ok: false, status: 503, text: async () => '' };
    },
  });

  await hub.pollNow();
  assert.equal(getSharedIntelHub(), hub);

  // scope = 'all'（同时测顶层便捷函数 queryBrief）
  const all = queryBrief({ scope: 'all' }, nowMs);
  assert.equal(all.enabled, true);
  assert.equal(all.macro.length, 2);
  assert.equal(all.announcements.length, 1);
  assert.equal(all.news.length, 3); // CoinDesk + 2 Decrypt
  assert.equal(all.sentiment?.value, 71);
  assert.equal(all.defi?.topChains.length, 1);

  // scope = 'macro'
  const macroOnly = hub.queryBrief({ scope: 'macro' }, nowMs);
  assert.equal(macroOnly.macro.length, 2);
  assert.equal(macroOnly.news.length, 0);
  assert.equal(macroOnly.announcements.length, 0);
  assert.equal(macroOnly.sentiment, null);
  assert.equal(macroOnly.defi, null);

  // scope = 'announcements' + symbol
  assert.equal(hub.queryBrief({ scope: 'announcements', symbol: 'SOL' }, nowMs).announcements.length, 1);
  assert.equal(hub.queryBrief({ scope: 'announcements', symbol: 'ETHUSDT' }, nowMs).announcements.length, 0);

  // scope = 'news' + symbol（含 pepe -> 1000PEPEUSDT 匹配）+ limit
  const solNews = hub.queryBrief({ scope: 'news', symbol: 'SOLUSDT' }, nowMs);
  assert.equal(solNews.news.length, 1);
  assert.ok(solNews.news[0]!.title.includes('Solana'));

  const pepeNews = hub.queryBrief({ scope: 'news', symbol: 'pepe' }, nowMs);
  assert.equal(pepeNews.news.length, 1);
  assert.deepEqual(pepeNews.news[0]!.symbols, ['1000PEPEUSDT']);

  assert.equal(hub.queryBrief({ scope: 'news', limit: 2 }, nowMs).news.length, 2);

  // scope = 'sentiment' / 'defi'
  const sentOnly = hub.queryBrief({ scope: 'sentiment' }, nowMs);
  assert.equal(sentOnly.sentiment?.value, 71);
  assert.equal(sentOnly.defi, null);

  const defiOnly = hub.queryBrief({ scope: 'defi' }, nowMs);
  assert.equal(defiOnly.defi?.topChains[0]!.name, 'Ethereum');
  assert.equal(defiOnly.sentiment, null);

  // 总开关关闭时立即返回空快照
  hub.saveSettings({ enabled: false });
  const disabled = hub.queryBrief({ scope: 'all' }, nowMs);
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.news, []);
  assert.equal(disabled.sentiment, null);
  assert.equal(disabled.defi, null);
});

test('onCriticalEvent：按事件 ID 去重、全局 5 分钟防抖、监听异常隔离与退订', async () => {
  let fakeNow = Date.parse('2026-12-07T02:00:00.000Z');
  const currentEvents: EventRadarSnapshot['activeEvents'] = [
    {
      id: 'crit-e1',
      category: 'exchange_delist',
      severity: 'critical',
      scope: 'symbol',
      symbols: ['SOLUSDT'],
      tag: '🚨合约下架',
      title: '紧急公告 E1',
      detail: 'Delist notice E1',
      source: 'binance_cms',
      evidenceTitle: 'Delist notice E1',
      evidenceUrl: null,
      verifiedBy: 'deterministic',
      eventAt: new Date(fakeNow).toISOString(),
      expiresAt: new Date(fakeNow + 12 * 3_600_000).toISOString(),
      detectedAt: new Date(fakeNow).toISOString(),
    },
  ];

  const hub = initSharedIntelHub({
    nowFn: () => fakeNow,
    eventRadar: { getSnapshot: (t) => makeMockRadarSnapshot(t ?? fakeNow, currentEvents) },
    fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }),
  });

  const received: IntelCriticalEvent[][] = [];
  // 注册一个会抛错的 listener 验证隔离
  hub.onCriticalEvent(() => {
    throw new Error('broken listener');
  });
  const unsub = onCriticalEvent((batch) => {
    received.push([...batch]);
  });

  // t = 0: E1 首次触发
  const emitted0 = hub.checkAndEmitCriticalEvents(fakeNow);
  assert.deepEqual(emitted0.map((e) => e.id), ['crit-e1']);
  assert.equal(received.length, 1);

  // t = +1m: 同一 E1 去重，不重复触发
  fakeNow += 60_000;
  assert.deepEqual(hub.checkAndEmitCriticalEvents(fakeNow), []);
  assert.equal(received.length, 1);

  // t = +2m: 新事件 E2 到达，仍在 5 分钟全局防抖窗口内 → 暂不触发
  fakeNow += 60_000;
  currentEvents.push({
    ...currentEvents[0]!,
    id: 'crit-e2',
    title: '紧急公告 E2',
    eventAt: new Date(fakeNow).toISOString(),
  });
  assert.deepEqual(hub.checkAndEmitCriticalEvents(fakeNow), []);
  assert.equal(received.length, 1);

  // t = +6m（距 t=0 已满 6m >= 5m）：仅触发未发送的 E2，绝不重发 E1
  fakeNow += 4 * 60_000;
  const emitted6 = hub.checkAndEmitCriticalEvents(fakeNow);
  assert.deepEqual(emitted6.map((e) => e.id), ['crit-e2']);
  assert.equal(received.length, 2);

  // t = +12m: 无新事件，不触发
  fakeNow += 6 * 60_000;
  assert.deepEqual(hub.checkAndEmitCriticalEvents(fakeNow), []);
  assert.equal(received.length, 2);

  // 退订后不再收到 E3
  unsub();
  currentEvents.push({
    ...currentEvents[0]!,
    id: 'crit-e3',
    title: '紧急公告 E3',
    eventAt: new Date(fakeNow).toISOString(),
  });
  const emittedAfterUnsub = hub.checkAndEmitCriticalEvents(fakeNow);
  assert.deepEqual(emittedAfterUnsub.map((e) => e.id), ['crit-e3']);
  assert.equal(received.length, 2);

  await hub.stop();
});

test('安全守卫结构断言：intelHub.ts 所有外网请求统一经由 fetchGuarded，零裸 fetch', () => {
  const src = readFileSync(new URL('./intelHub.ts', import.meta.url), 'utf8');
  const codeOnly = src
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');

  assert.match(codeOnly, /from '\.\.\/llm\/http\.js'/);
  assert.match(codeOnly, /fetchGuarded\(/);
  assert.equal(/(?<![\w.])(?:await\s+)?(?:undici)?[Ff]etch\(/.test(codeOnly), false);
});

test('IntelHubService：响应体超过 2MB 硬上限时 Fail-Open 截断拒绝（header / stream / text）', async () => {
  const nowMs = Date.parse('2026-12-07T04:00:00.000Z');
  const hugeChunk = new Uint8Array(600 * 1024);
  let mode: 'header' | 'stream' | 'text' = 'header';
  const hub = new IntelHubService({
    nowFn: () => nowMs,
    eventRadar: null,
    fetchImpl: async (url) => {
      if (url === FEAR_GREED_URL) {
        if (mode === 'header') {
          return {
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(3 * 1024 * 1024) : null) },
            text: async () => '{}',
          };
        }
        if (mode === 'stream') {
          let emitted = 0;
          const body = new ReadableStream<Uint8Array>({
            pull(ctrl) {
              emitted += 1;
              if (emitted <= 5) ctrl.enqueue(hugeChunk);
              else ctrl.close();
            },
          });
          return { ok: true, status: 200, body, text: async () => '' };
        }
        return { ok: true, status: 200, text: async () => 'x'.repeat(2 * 1024 * 1024 + 64) };
      }
      return { ok: false, status: 503, text: async () => '' };
    },
  });

  for (const m of ['header', 'stream', 'text'] as const) {
    mode = m;
    const snap = await hub.pollNow({ force: true });
    assert.equal(snap.fearGreed, null);
    assert.equal(snap.sourcesHealth.fearGreed.ok, false);
    assert.match(snap.sourcesHealth.fearGreed.lastError ?? '', /response too large/, `mode=${m}`);
  }
});
