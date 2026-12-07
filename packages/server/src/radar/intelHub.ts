/**
 * 外部实时情报中枢（`packages/server/src/radar/intelHub.ts`）
 *
 * 工程隔离与安全红线：
 * 1. **100% 走 `fetchGuarded`**：所有外网请求均经过 SSRF / DNS Rebinding 防线，
 *    且强制挂 `AbortController` 超时（`<= 9s`）；自定义 RSS URL 同步做 `checkOutboundUrl` 校验。
 * 2. **纯异步旁路 · Fail-Open**：复用 `getSharedEventRadar().getSnapshot()`（只读），
 *    各新增免费源（Alternative.me 恐慌贪婪、Decrypt/The Block/BlockBeats RSS、DefiLlama 稳定币与公链 TVL）
 *    以及可选插件 `ExternalIntelProvider` 全部独立 `Promise.allSettled`，单源超时或改版绝不阻断其余源或交易主链路。
 * 3. **0ms 内存只读查询**：`queryBrief()` / `getSnapshot()` 仅读内存快照，零网络 IO。
 * 4. **严格有界内存（`< 5 MB`）**：RSS 最多保留 `80` 条（12h 内）、`seenIds` 上限 `500`、
 *    `emittedCriticalEventIds` 去重集上限 `300`。
 * 5. **突发事件去重唤醒**：`onCriticalEvent(listener)` 按事件 ID 永久去重（FIFO 300）+ 全局 `5m` 防抖。
 */

import { createHash } from 'node:crypto';
import {
  CORE_MAJOR_SYMBOL_SET,
  fmtBeijingTime,
  normalizeSymbol,
  type EventRadarItem,
  type EventRadarSnapshot,
  type UpcomingMacroEvent,
} from '@aq/shared';

import type { SymbolRegistry } from '../binance/symbols.js';
import { maskSecret, type Vault } from '../crypto/vault.js';
import { fetchGuarded } from '../llm/http.js';
import { checkOutboundUrl } from '../llm/urlGuard.js';
import { createLogger } from '../logger.js';
import { settings } from '../store/repositories.js';
import { getSharedEventRadar, type EventRadarService } from './eventRadar.js';
import { KNOWN_SECTOR_BASE_ASSETS } from './sectorMap.js';

const log = createLogger('radar:intelHub');

export const INTEL_HUB_SETTINGS_KEY = 'intel_hub_config';

export const FEAR_GREED_URL = 'https://api.alternative.me/fng/?limit=7';
export const DECRYPT_RSS_URL = 'https://decrypt.co/feed';
export const THEBLOCK_RSS_URL = 'https://www.theblock.co/rss.xml';
export const BLOCKBEATS_RSS_URL = 'https://api.theblockbeats.news/v2/rss/newsflash';
export const DEFILLAMA_STABLECOINS_URL = 'https://stablecoins.llama.fi/stablecoins?includePrices=false';
export const DEFILLAMA_CHAINS_URL = 'https://api.llama.fi/v2/chains';

const POLL_INTERVAL_MS = 15 * 60_000;
const BOOT_DELAY_MS = 8_000;
const FETCH_TIMEOUT_MS = 9_000;

export const FEAR_GREED_TTL_MS = 4 * 3_600_000;
export const EXTRA_RSS_TTL_MS = 15 * 60_000;
export const DEFILLAMA_TTL_MS = 2 * 3_600_000;
export const NEWS_MAX_AGE_MS = 12 * 3_600_000;
export const DEFAULT_CRITICAL_DEBOUNCE_MS = 5 * 60_000;

export const MAX_NEWS_ITEMS = 80;
export const MAX_SEEN_NEWS_IDS = 500;
export const MAX_CRITICAL_DEDUP_IDS = 300;
/** 单次外网情报/自定义 RSS 响应体最大字节数（2 MB），防止恶意或异常超大响应撑爆内存。 */
export const MAX_INTEL_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_CUSTOM_RSS_URLS = 8;
const MAX_PROVIDER_CRITICAL_EVENTS = 40;
const MAX_TOP_CHAINS = 8;
const FUTURE_CLOCK_SKEW_MS = 10 * 60_000;

/* -------------------------------------------------------------------------- */
/*  Public Exported Types                                                      */
/* -------------------------------------------------------------------------- */

export type IntelNewsSource =
  | 'coindesk_rss'
  | 'cointelegraph_rss'
  | 'decrypt_rss'
  | 'theblock_rss'
  | 'blockbeats_rss'
  | 'custom_rss'
  | 'provider';

export type IntelSeverity = 'critical' | 'warn' | 'info';

export type PaidProviderSlot = 'cryptopanic' | 'coinglass' | 'webhook';

export type IntelBriefScope = 'all' | 'macro' | 'news' | 'announcements' | 'sentiment' | 'defi';

export interface IntelHubResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export interface IntelHubFetchLike {
  (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<IntelHubResponseLike>;
}

async function readBoundedResponseText(
  res: IntelHubResponseLike,
  maxBytes: number = MAX_INTEL_RESPONSE_BYTES,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const lenHeader = res.headers?.get('content-length');
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, error: `response too large (>${Math.round(maxBytes / 1024)}KB)` };
    }
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, error: `response too large (>${Math.round(maxBytes / 1024)}KB)` };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, text: new TextDecoder('utf-8').decode(merged) };
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { ok: false, error: `response too large (>${Math.round(maxBytes / 1024)}KB)` };
  }
  return { ok: true, text };
}

export interface FearGreedPoint {
  value: number;
  classification: string;
  timestamp: string;
}

export interface FearGreedSnapshot {
  value: number;
  classification: string;
  delta1d: number | null;
  delta7d: number | null;
  history7d: FearGreedPoint[];
  updatedAt: string;
}

export interface IntelNewsItem {
  id: string;
  source: IntelNewsSource;
  sourceLabel: string;
  title: string;
  summary: string;
  url: string | null;
  symbols: string[];
  severity: IntelSeverity;
  publishedAt: string;
  publishedAtBeijing: string;
  publishedAtMs: number;
}

export interface StablecoinSummary {
  symbol: string;
  name: string;
  circulatingUsd: number;
  change1dUsd: number | null;
  change1dPct: number | null;
  change7dUsd: number | null;
  change7dPct: number | null;
}

export interface StablecoinFlowsSnapshot {
  totalCirculatingUsd: number;
  change1dUsd: number | null;
  change1dPct: number | null;
  change7dUsd: number | null;
  change7dPct: number | null;
  topStablecoins: StablecoinSummary[];
  updatedAt: string;
}

export interface ChainTvlSummary {
  name: string;
  tokenSymbol: string | null;
  tvlUsd: number;
  change1dPct: number | null;
  change7dPct: number | null;
}

export interface DefiLlamaSnapshot {
  stablecoins: StablecoinFlowsSnapshot | null;
  topChains: ChainTvlSummary[];
  totalTopChainsTvlUsd: number;
  updatedAt: string;
}

export interface IntelCriticalEvent {
  id: string;
  source: string;
  category: string;
  severity: 'critical';
  title: string;
  detail: string;
  symbols: string[];
  eventAt: string;
  eventAtBeijing: string;
  url: string | null;
}

export type CriticalEventListener = (
  events: readonly IntelCriticalEvent[],
) => void | Promise<void>;

export interface ExternalIntelProviderResult {
  news?: IntelNewsItem[];
  criticalEvents?: IntelCriticalEvent[];
}

export interface ExternalIntelProvider {
  readonly id: string;
  readonly label: string;
  poll(signal: AbortSignal): Promise<ExternalIntelProviderResult>;
}

export interface PaidProviderSlotView {
  enabled: boolean;
  hasApiKey: boolean;
  maskedApiKey: string;
  endpoint: string | null;
}

export interface PaidProviderSlotInput {
  enabled?: boolean;
  /** Omit or pass `undefined` to keep existing encrypted key; pass `''` or `clearApiKey: true` to clear. */
  apiKey?: string;
  clearApiKey?: boolean;
  endpoint?: string | null;
}

export interface IntelHubSourcesConfig {
  eventRadar: boolean;
  fearGreed: boolean;
  extraRss: boolean;
  defiLlama: boolean;
}

export interface IntelHubSettings {
  enabled: boolean;
  sources: IntelHubSourcesConfig;
  customRssUrls: string[];
  criticalWakeupEnabled: boolean;
  criticalDebounceMs: number;
  paidProviders: Record<PaidProviderSlot, PaidProviderSlotView>;
}

export interface IntelHubSettingsInput {
  enabled?: boolean;
  sources?: Partial<IntelHubSourcesConfig>;
  customRssUrls?: string[];
  criticalWakeupEnabled?: boolean;
  criticalDebounceMs?: number;
  paidProviders?: Partial<Record<PaidProviderSlot, PaidProviderSlotInput>>;
}

export interface IntelSourceHealth {
  ok: boolean;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  stale: boolean;
}

export interface IntelHubSnapshot {
  settings: IntelHubSettings;
  eventRadar: EventRadarSnapshot | null;
  fearGreed: FearGreedSnapshot | null;
  news: IntelNewsItem[];
  defi: DefiLlamaSnapshot | null;
  sourcesHealth: Record<'fearGreed' | 'extraRss' | 'defiStablecoins' | 'defiChains' | 'eventRadar', IntelSourceHealth>;
  registeredProviders: Array<{ id: string; label: string; health: IntelSourceHealth }>;
  status: {
    running: boolean;
    lastPollAt: string | null;
    lastCriticalEmitAt: string | null;
    polls: number;
    newsCount: number;
    seenIdsCount: number;
    emittedCriticalCount: number;
  };
}

export interface IntelBriefQuery {
  scope?: IntelBriefScope;
  symbol?: string;
  limit?: number;
}

export interface IntelBriefMacroItem {
  id: string;
  kind: 'active' | 'upcoming';
  severity: IntelSeverity;
  title: string;
  detail: string;
  eventAt: string;
  eventAtBeijing: string;
  minutesUntil?: number;
  forecast?: string;
  previous?: string;
  source: string;
}

export interface IntelBriefAnnouncementItem {
  id: string;
  severity: IntelSeverity;
  category: string;
  tag: string;
  title: string;
  detail: string;
  symbols: string[];
  eventAt: string;
  eventAtBeijing: string;
  source: string;
  evidenceTitle: string;
  url: string | null;
}

export interface IntelBriefResult {
  scope: IntelBriefScope;
  symbol: string | null;
  generatedAt: string;
  generatedAtBeijing: string;
  enabled: boolean;
  macro: IntelBriefMacroItem[];
  announcements: IntelBriefAnnouncementItem[];
  news: IntelNewsItem[];
  sentiment: FearGreedSnapshot | null;
  defi: DefiLlamaSnapshot | null;
  sourcesHealth: IntelHubSnapshot['sourcesHealth'];
}

interface StoredPaidSlot {
  enabled: boolean;
  apiKeyEnc: string;
  maskedApiKey: string;
  endpoint: string | null;
}

interface StoredIntelHubConfig {
  enabled: boolean;
  sources: IntelHubSourcesConfig;
  customRssUrls: string[];
  criticalWakeupEnabled: boolean;
  criticalDebounceMs: number;
  paidProviders: Record<PaidProviderSlot, StoredPaidSlot>;
}

const PAID_PROVIDER_SLOTS: readonly PaidProviderSlot[] = ['cryptopanic', 'coinglass', 'webhook'];

function emptyStoredPaidSlot(): StoredPaidSlot {
  return { enabled: false, apiKeyEnc: '', maskedApiKey: '', endpoint: null };
}

function defaultStoredConfig(): StoredIntelHubConfig {
  return {
    enabled: true,
    sources: {
      eventRadar: true,
      fearGreed: true,
      extraRss: true,
      defiLlama: true,
    },
    customRssUrls: [],
    criticalWakeupEnabled: true,
    criticalDebounceMs: DEFAULT_CRITICAL_DEBOUNCE_MS,
    paidProviders: {
      cryptopanic: emptyStoredPaidSlot(),
      coinglass: emptyStoredPaidSlot(),
      webhook: emptyStoredPaidSlot(),
    },
  };
}

function emptyHealth(): IntelSourceHealth {
  return {
    ok: false,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
    stale: true,
  };
}

/* -------------------------------------------------------------------------- */
/*  Stopwords, Crypto Name Maps & Text Sanitization                            */
/* -------------------------------------------------------------------------- */

/** 绝对停用词：永不作为裸 ticker 匹配（常见英文缩写、法币、稳定币、宏观/监管词）。 */
const HARD_TICKER_STOPWORDS = new Set([
  'USD', 'USDT', 'USDC', 'FDUSD', 'BUSD', 'TUSD', 'USDE', 'DAI', 'PYUSD',
  'EUR', 'GBP', 'JPY', 'CNY', 'RMB', 'KRW', 'TRY', 'BRL', 'AUD', 'CAD', 'CHF', 'HKD', 'SGD',
  'SPOT', 'PERP', 'PERPS', 'MARGIN', 'CROSS', 'ISOLATED', 'FUTURES', 'CONTRACT', 'CONTRACTS',
  'PAIR', 'PAIRS', 'TRADING', 'TRADE', 'TRADER', 'MARKET', 'MARKETS', 'PRICE', 'PRICES',
  'REMOVAL', 'DELIST', 'DELISTING', 'NOTICE', 'UPDATE', 'BINANCE', 'COINBASE', 'OKX', 'BYBIT',
  'KRAKEN', 'UPBIT', 'BITGET', 'DERIBIT', 'CME', 'NASDAQ', 'NYSE', 'SP500',
  'THE', 'FOR', 'AND', 'WITH', 'FROM', 'WILL', 'HAS', 'HAVE', 'HAD', 'ARE', 'WAS', 'WERE',
  'NOW', 'OUT', 'OFF', 'INTO', 'OVER', 'UNDER', 'AFTER', 'BEFORE', 'ABOUT', 'MORE', 'MOST',
  'TWO', 'THREE', 'FOUR', 'FIVE', 'TEN', 'NEW', 'ALL', 'ANY', 'BUT', 'CAN', 'MAY', 'ITS', 'HIS',
  'HER', 'OUR', 'WHO', 'WHY', 'HOW', 'WHAT', 'WHEN', 'TOP', 'MAX', 'MIN', 'PRO', 'VIP', 'API',
  'SDK', 'RPC', 'UTC', 'EST', 'EDT', 'PST', 'CST', 'GMT', 'CPI', 'PPI', 'PCE', 'GDP', 'NFP',
  'PMI', 'FOMC', 'FED', 'SEC', 'CFTC', 'DOJ', 'FBI', 'IRS', 'OCC', 'FDIC', 'FINRA', 'MAS',
  'SFC', 'FCA', 'ESMA', 'MICA', 'ETF', 'ETP', 'ETN', 'IPO', 'ICO', 'IEO', 'IDO', 'DAO', 'NFT',
  'NFTS', 'DEFI', 'CEFI', 'TRADFI', 'WEB', 'WEB3', 'RWA', 'DEPIN', 'CEO', 'CTO', 'CFO', 'COO',
  'CIO', 'VC', 'VCS', 'KYC', 'AML', 'APR', 'APY', 'ROI', 'TVL', 'FDV', 'MCAP', 'ATH', 'ATL',
  'PNL', 'DCA', 'OTC', 'AMM', 'DEX', 'CEX', 'MEV', 'EVM', 'SVM', 'ZKP', 'FHE', 'TEE', 'MPC',
  'USA', 'US', 'UK', 'EU', 'CN', 'HK', 'JP', 'KR', 'SG', 'UAE', 'IMF', 'ECB', 'BOJ', 'PBOC',
  'OPEN', 'CLOSE', 'LONG', 'SHORT', 'BUY', 'SELL', 'BULL', 'BEAR', 'NEWS', 'FLASH', 'ALERT',
  'RISK', 'WARN', 'INFO', 'LIVE', 'BREAKING', 'REPORT', 'DATA', 'WEEK', 'DAY', 'YEAR', 'MONTH',
  'COIN', 'COINS', 'CRYPTO', 'CHAIN', 'CHAINS', 'LAYER', 'NETWORK', 'PROTOCOL', 'EXCHANGE',
  'WALLET', 'BRIDGE', 'STAKING', 'YIELD', 'LOAN', 'EARN', 'POOL', 'SWAP', 'VAULT', 'NODE',
  'BLOCK', 'BLOCKS', 'HASH', 'FUND', 'FUNDS', 'BANK', 'BANKS', 'BOND', 'BONDS', 'BILL', 'LAW',
  'HACK', 'HACKED', 'EXPLOIT', 'SCAM', 'STOLEN', 'ATTACK', 'LIST', 'LISTING', 'LAUNCH', 'ADD',
  'SET', 'GET', 'PUT', 'RUN', 'HIT', 'HITS', 'RISE', 'RISES', 'DROP', 'DROPS', 'FALL', 'FALLS',
  'JUMP', 'SURGE', 'CRASH', 'DUMP', 'PUMP', 'HOLD', 'HOLDS', 'LEAD', 'LEADS', 'PUSH', 'BACK',
  'NEXT', 'LAST', 'FIRST', 'BEST', 'REAL', 'TRUE', 'FREE', 'FAST', 'FULL', 'ZERO', 'HALF',
  'HUGE', 'MAJOR', 'KEY', 'CORE', 'BASE', 'MAIN', 'META', 'ALPHA', 'BETA', 'GAMMA', 'DELTA',
  'RSS', 'XML', 'HTTP', 'HTTPS', 'HTML', 'JSON', 'PDF', 'APP', 'IOS', 'GPU', 'CPU', 'LLM',
]);

/**
 * 歧义币种代码：既是真实永续合约 baseAsset，又是高频普通英文词/缩写。
 * 仅允许在原文出现显式标记（`$AI`、`AIUSDT`、`(AI)`）时才打标，避免新闻标题误判！
 */
const AMBIGUOUS_TICKERS = new Set([
  'S', 'W', 'AI', 'IO', 'IP', 'OM', 'BB', 'SC', 'AR', 'OP',
  'NOT', 'ACT', 'ONE', 'HIGH', 'LOW', 'SUPER', 'SAFE', 'MAGIC', 'PEOPLE', 'MEME',
  'TOKEN', 'MOVE', 'MASK', 'HOT', 'ACE', 'RED', 'CAT', 'GOAT', 'SHELL', 'SAND',
  'GRASS', 'FLOW', 'NEAR', 'GAS', 'SUN', 'WIN', 'FUN', 'KEY', 'SKY', 'RAY',
  'ALT', 'BAND', 'TRU', 'MANA', 'PORTAL', 'PIXEL', 'PRIME', 'BIGTIME', 'COOKIE',
  'VIRTUAL', 'RENDER', 'OCEAN', 'TRUMP', 'DOGS', 'PENGU', 'TURBO', 'CAKE', 'SUSHI',
  'COMP', 'RUNE', 'ENS', 'SCR', 'WAL', 'OMNI', 'DASH', 'ZEN', 'ROSE', 'BEAM',
]);

/** 主流/头部山寨币英文全名 → Base Asset 映射。 */
const EN_FULLNAME_TO_BASE: ReadonlyArray<readonly [string, string]> = [
  ['bitcoin', 'BTC'],
  ['ethereum', 'ETH'],
  ['solana', 'SOL'],
  ['ripple', 'XRP'],
  ['binance coin', 'BNB'],
  ['dogecoin', 'DOGE'],
  ['cardano', 'ADA'],
  ['avalanche', 'AVAX'],
  ['chainlink', 'LINK'],
  ['polkadot', 'DOT'],
  ['arbitrum', 'ARB'],
  ['optimism', 'OP'],
  ['aptos', 'APT'],
  ['injective', 'INJ'],
  ['celestia', 'TIA'],
  ['cosmos', 'ATOM'],
  ['filecoin', 'FIL'],
  ['uniswap', 'UNI'],
  ['aave', 'AAVE'],
  ['litecoin', 'LTC'],
  ['bitcoin cash', 'BCH'],
  ['worldcoin', 'WLD'],
  ['toncoin', 'TON'],
  ['near protocol', 'NEAR'],
  ['sui network', 'SUI'],
  ['shiba inu', '1000SHIB'],
  ['pepecoin', '1000PEPE'],
  ['floki inu', '1000FLOKI'],
  ['hyperliquid', 'HYPE'],
  ['stellar', 'XLM'],
  ['hedera', 'HBAR'],
  ['algorand', 'ALGO'],
  ['fantom', 'FTM'],
  ['tron', 'TRX'],
  ['polygon', 'POL'],
  ['bittensor', 'TAO'],
  ['render network', 'RENDER'],
  ['ondo finance', 'ONDO'],
  ['ethena', 'ENA'],
  ['pendle', 'PENDLE'],
  ['jupiter exchange', 'JUP'],
  ['pyth network', 'PYTH'],
  ['starknet', 'STRK'],
  ['zksync', 'ZK'],
  ['layerzero', 'ZRO'],
  ['eigenlayer', 'EIGEN'],
  ['monero', 'XMR'],
  ['zcash', 'ZEC'],
  ['kaspa', 'KAS'],
  ['berachain', 'BERA'],
  ['virtuals protocol', 'VIRTUAL'],
  ['morpho', 'MORPHO'],
  ['lido dao', 'LDO'],
  ['curve finance', 'CRV'],
  ['makerdao', 'MKR'],
  ['dydx', 'DYDX'],
  ['immutable x', 'IMX'],
  ['the sandbox', 'SAND'],
  ['decentraland', 'MANA'],
  ['axie infinity', 'AXS'],
  ['dogwifhat', 'WIF'],
  ['pudgy penguins', 'PENGU'],
  ['arweave', 'AR'],
  ['theta network', 'THETA'],
  ['livepeer', 'LPT'],
];

/** 常见中文币名 → Base Asset 映射（适配 BlockBeats 律动等中文快讯）。 */
const ZH_FULLNAME_TO_BASE: ReadonlyArray<readonly [string, string]> = [
  ['比特币', 'BTC'],
  ['以太坊', 'ETH'],
  ['以太币', 'ETH'],
  ['索拉纳', 'SOL'],
  ['币安币', 'BNB'],
  ['瑞波币', 'XRP'],
  ['瑞波', 'XRP'],
  ['狗狗币', 'DOGE'],
  ['艾达币', 'ADA'],
  ['卡尔达诺', 'ADA'],
  ['雪崩协议', 'AVAX'],
  ['雪崩链', 'AVAX'],
  ['波卡', 'DOT'],
  ['莱特币', 'LTC'],
  ['比特现金', 'BCH'],
  ['柴犬币', '1000SHIB'],
  ['世界币', 'WLD'],
  ['波场', 'TRX'],
  ['门罗币', 'XMR'],
  ['大零币', 'ZEC'],
  ['恒星币', 'XLM'],
  ['阿童木', 'ATOM'],
  ['预言机龙头', 'LINK'],
];

const CRITICAL_NEWS_RE =
  /(?:\b(?:hack(?:ed|s|er)?|exploit(?:ed|s)?|drain(?:ed|s)?|stolen|breach|depeg(?:ged|s)?|insolven(?:t|cy)|bankrupt(?:cy)?|delist(?:ed|ing|s)?|network\s+halt|chain\s+halt|outage|rug\s*pull|emergency\s+(?:rate\s+cut|cut|hike|halt)|suspend(?:ed|s)?\s+withdrawals?)\b|黑客攻击|被黑|遭攻击|资金被盗|被盗\d|脱锚|申请破产|破产清算|下架.*合约|合约下架|暂停提币|紧急降息|紧急加息|主网宕机|停机维护)/i;

const WARN_NEWS_RE =
  /(?:\b(?:sec\s+(?:sues|charges|approves|rejects|delays|lawsuit)|cftc\s+(?:sues|charges)|lawsuit|indict(?:ed|ment)|sanction(?:ed|s)?|tariff(?:s)?|major\s+unlock|token\s+unlock|liquidation\s+cascade|etf\s+(?:approved|rejected|outflow|inflow)|fomc|cpi\s+(?:rises|falls|beats|misses|comes))\b|监管起诉|遭起诉|制裁|加征关税|大额解锁|大规模清算|爆仓|ETF\s*(?:获批|通过|遭拒|净流出|净流入))/i;

const MULTIPLIER_ALIASES = ['1000', '1000000', '1M'] as const;

function shortHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 12);
}

function clampText(text: string, maxLen: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`;
}

function round2(value: number): number {
  return Number(value.toFixed(2));
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…')
    .replace(/&rsquo;|&lsquo;/gi, "'")
    .replace(/&rdquo;|&ldquo;/gi, '"')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

/**
 * Strip `<![CDATA[...]]>`, `<script>`/`<style>`, raw/entity-encoded HTML tags,
 * and normalize XML/HTML entities into crisp plain text.
 */
export function stripXmlCdataAndHtml(raw: string): string {
  if (!raw) return '';
  const unwrapped = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  const noScripts = unwrapped
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
  const noRawTags = noScripts.replace(/<[^>]+>/g, ' ');
  const decoded = decodeHtmlEntities(noRawTags);
  // 再次剥离双重转义（如 `&lt;p&gt;...&lt;/p&gt;`）残留的合法 HTML 标签，但保留 `BTC < 100k` 数学比较符
  const noEncodedTags = decoded.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/g, ' ');
  return noEncodedTags.replace(/\s+/g, ' ').trim();
}

function normalizeTitleFingerprint(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

function buildDefaultKnownBaseToSymbolMap(): Map<string, string> {
  const map = new Map<string, string>();
  for (const sym of CORE_MAJOR_SYMBOL_SET) {
    const norm = normalizeSymbol(sym);
    if (norm.endsWith('USDT')) {
      map.set(norm.slice(0, -4), norm);
    }
  }
  for (const base of KNOWN_SECTOR_BASE_ASSETS) {
    if (!map.has(base)) map.set(base, `${base}USDT`);
  }
  return map;
}

const DEFAULT_KNOWN_BASE_MAP = buildDefaultKnownBaseToSymbolMap();

function resolveKnownSymbol(
  base: string,
  knownBaseToSymbol: ReadonlyMap<string, string>,
): string | null {
  // 对常见 1000x 币优先映射到 1000*USDT（若合约池存在 1000PEPE 而非 PEPE）
  if (
    (base === 'PEPE' || base === 'SHIB' || base === 'FLOKI' || base === 'BONK') &&
    knownBaseToSymbol.has(`1000${base}`)
  ) {
    return knownBaseToSymbol.get(`1000${base}`) ?? null;
  }
  const direct = knownBaseToSymbol.get(base);
  if (direct) return direct;
  for (const prefix of MULTIPLIER_ALIASES) {
    const prefixed = knownBaseToSymbol.get(`${prefix}${base}`);
    if (prefixed) return prefixed;
  }
  return null;
}

/**
 * Tag matched Binance USDT perpetual symbols in a news headline/summary using
 * strict stopword avoidance and disambiguation for English-word tickers.
 */
export function tagNewsSymbols(
  text: string,
  knownBaseToSymbol: ReadonlyMap<string, string> = DEFAULT_KNOWN_BASE_MAP,
  maxSymbols = 6,
): string[] {
  if (!text) return [];
  const found = new Set<string>();

  // 1. 显式标记 ticker：`$SOL`、`$AI`、`SOLUSDT`、`1000PEPEUSDT`、`(ARB)`、`（ETH）`、`[OP]`
  const explicitRe =
    /(?:^|[^A-Za-z0-9])(?:\$([A-Z0-9]{1,12})|([A-Z0-9]{1,12})(?:USDT|USDC|PERP)|[(（\[]([A-Z0-9]{1,12})[)）\]])(?=$|[^A-Za-z0-9])/g;
  let m: RegExpExecArray | null;
  while ((m = explicitRe.exec(text)) !== null) {
    const rawBase = (m[1] ?? m[2] ?? m[3] ?? '').toUpperCase();
    if (!rawBase || HARD_TICKER_STOPWORDS.has(rawBase)) continue;
    const resolved = resolveKnownSymbol(rawBase, knownBaseToSymbol);
    if (resolved) found.add(resolved);
  }

  // 2. 裸全大写 ticker（排除绝对停用词与歧义英文词，且长度 >= 2；允许中文字符紧邻）
  const bareUpperRe = /(?:^|[^A-Za-z0-9$])([A-Z][A-Z0-9]{1,11}|1000[A-Z]{2,8}|1000000[A-Z]{2,8}|1M[A-Z]{2,8})(?=$|[^A-Za-z0-9])/g;
  while ((m = bareUpperRe.exec(text)) !== null) {
    const token = m[1]!;
    if (HARD_TICKER_STOPWORDS.has(token) || AMBIGUOUS_TICKERS.has(token)) continue;
    const resolved = resolveKnownSymbol(token, knownBaseToSymbol);
    if (resolved) found.add(resolved);
  }

  // 3. 权威英文全名（词边界匹配）
  const lower = text.toLowerCase();
  for (const [name, base] of EN_FULLNAME_TO_BASE) {
    if (!lower.includes(name)) continue;
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(name)}(?:$|[^a-z0-9])`, 'i');
    if (!re.test(lower)) continue;
    const resolved = resolveKnownSymbol(base, knownBaseToSymbol);
    if (resolved) found.add(resolved);
  }

  // 4. 常见中文币名（适配律动 BlockBeats 等中文快讯）
  for (const [zhName, base] of ZH_FULLNAME_TO_BASE) {
    if (!text.includes(zhName)) continue;
    const resolved = resolveKnownSymbol(base, knownBaseToSymbol);
    if (resolved) found.add(resolved);
  }

  return Array.from(found).slice(0, Math.max(1, maxSymbols));
}

function classifyNewsSeverity(title: string, summary: string): IntelSeverity {
  if (CRITICAL_NEWS_RE.test(title)) return 'critical';
  const combined = `${title} ${summary}`;
  if (WARN_NEWS_RE.test(combined)) return 'warn';
  return 'info';
}

/* -------------------------------------------------------------------------- */
/*  1. Pure Alternative.me Fear & Greed Parser                                 */
/* -------------------------------------------------------------------------- */

export function parseFearGreedPayload(
  rawJson: string,
  nowMs: number = Date.now(),
): FearGreedSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  const rows = (parsed as { data?: unknown })?.data;
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const points: Array<FearGreedPoint & { tsMs: number }> = [];
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawVal = Number(rec.value);
    if (!Number.isFinite(rawVal)) continue;
    const value = Math.max(0, Math.min(100, Math.round(rawVal)));
    const classification = String(rec.value_classification ?? rec.classification ?? '').trim() || classifyFearGreed(value);
    const rawTs = Number(rec.timestamp);
    let tsMs = nowMs;
    if (Number.isFinite(rawTs) && rawTs > 0) {
      tsMs = rawTs < 1e12 ? rawTs * 1000 : rawTs;
    } else if (typeof rec.timestamp === 'string') {
      const parsedDate = Date.parse(rec.timestamp);
      if (Number.isFinite(parsedDate)) tsMs = parsedDate;
    }
    points.push({ value, classification, timestamp: new Date(tsMs).toISOString(), tsMs });
  }

  if (points.length === 0) return null;
  points.sort((a, b) => b.tsMs - a.tsMs);

  const history7d: FearGreedPoint[] = points.slice(0, 7).map(({ value, classification, timestamp }) => ({
    value,
    classification,
    timestamp,
  }));
  const latest = history7d[0]!;
  const prev1 = history7d[1];
  const oldest = history7d.length >= 2 ? history7d[history7d.length - 1] : undefined;

  return {
    value: latest.value,
    classification: latest.classification,
    delta1d: prev1 ? latest.value - prev1.value : null,
    delta7d: oldest ? latest.value - oldest.value : null,
    history7d,
    updatedAt: latest.timestamp,
  };
}

function classifyFearGreed(value: number): string {
  if (value <= 24) return 'Extreme Fear';
  if (value <= 44) return 'Fear';
  if (value <= 55) return 'Neutral';
  if (value <= 74) return 'Greed';
  return 'Extreme Greed';
}

/* -------------------------------------------------------------------------- */
/*  2. Pure Extra RSS / Atom Feed Parser                                       */
/* -------------------------------------------------------------------------- */

const SOURCE_DEFAULT_LABELS: Record<IntelNewsSource, string> = {
  coindesk_rss: 'CoinDesk',
  cointelegraph_rss: 'Cointelegraph',
  decrypt_rss: 'Decrypt',
  theblock_rss: 'The Block',
  blockbeats_rss: 'BlockBeats',
  custom_rss: 'Custom RSS',
  provider: 'External Provider',
};

function extractXmlTag(block: string, tagNames: readonly string[]): string {
  for (const tag of tagNames) {
    const re = new RegExp(`<${escapeRegExp(tag)}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escapeRegExp(tag)}>`, 'i');
    const match = re.exec(block);
    if (match?.[1] !== undefined) return match[1];
  }
  return '';
}

function extractLinkUrl(block: string): string | null {
  // Atom `<link rel="alternate" href="..."/>` or `<link href="..."/>`
  const atomAlt = /<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block);
  const atomHref = atomAlt?.[1] ?? /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block)?.[1];
  const rssLink = extractXmlTag(block, ['link']);
  const candidate = stripXmlCdataAndHtml(rssLink || atomHref || '');
  if (!candidate) return null;
  if (!/^https?:\/\//i.test(candidate)) return null;
  return clampText(candidate, 400);
}

export interface ParseIntelRssOptions {
  sourceLabel?: string;
  knownBaseToSymbol?: ReadonlyMap<string, string>;
  maxAgeMs?: number;
  maxItems?: number;
}

/**
 * Parse RSS 2.0 `<item>` or Atom `<entry>` XML into normalized, deduplicated
 * `IntelNewsItem[]` within `maxAgeMs` (default 12h).
 */
export function parseIntelRssFeed(
  xml: string,
  source: IntelNewsSource,
  nowMs: number,
  options: ParseIntelRssOptions = {},
): IntelNewsItem[] {
  if (!xml || typeof xml !== 'string') return [];
  const maxAgeMs = options.maxAgeMs ?? NEWS_MAX_AGE_MS;
  const maxItems = options.maxItems ?? MAX_NEWS_ITEMS;
  const knownMap = options.knownBaseToSymbol ?? DEFAULT_KNOWN_BASE_MAP;
  const sourceLabel = options.sourceLabel?.trim() || SOURCE_DEFAULT_LABELS[source];

  const blocks: string[] = [];
  const rssItemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m: RegExpExecArray | null;
  while ((m = rssItemRe.exec(xml)) !== null) {
    if (m[1]) blocks.push(m[1]);
  }
  if (blocks.length === 0) {
    const atomEntryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
    while ((m = atomEntryRe.exec(xml)) !== null) {
      if (m[1]) blocks.push(m[1]);
    }
  }

  const out: IntelNewsItem[] = [];
  const localTitleSet = new Set<string>();

  for (const block of blocks) {
    const rawTitle = extractXmlTag(block, ['title']);
    const title = clampText(stripXmlCdataAndHtml(rawTitle), 180);
    if (!title) continue;

    const fp = normalizeTitleFingerprint(title);
    if (!fp || localTitleSet.has(fp)) continue;

    const rawDesc = extractXmlTag(block, ['description', 'summary', 'content:encoded', 'content']);
    const summary = clampText(stripXmlCdataAndHtml(rawDesc), 260);
    const url = extractLinkUrl(block);

    const rawPub = stripXmlCdataAndHtml(
      extractXmlTag(block, ['pubDate', 'dc:date', 'published', 'updated']),
    );
    const parsedPub = rawPub ? Date.parse(rawPub) : Number.NaN;
    const publishedAtMs = Number.isFinite(parsedPub) ? parsedPub : nowMs;
    if (nowMs - publishedAtMs > maxAgeMs || publishedAtMs - nowMs > FUTURE_CLOCK_SKEW_MS) {
      continue;
    }

    localTitleSet.add(fp);
    const symbols = tagNewsSymbols(`${title} ${summary}`, knownMap);
    const severity = classifyNewsSeverity(title, summary);
    const id = `news:${shortHash(`${fp}|${Math.floor(publishedAtMs / (6 * 3_600_000))}`)}`;

    out.push({
      id,
      source,
      sourceLabel,
      title,
      summary,
      url,
      symbols,
      severity,
      publishedAt: new Date(publishedAtMs).toISOString(),
      publishedAtBeijing: fmtBeijingTime(publishedAtMs, 'minute'),
      publishedAtMs,
    });
  }

  out.sort((a, b) => b.publishedAtMs - a.publishedAtMs);
  return out.slice(0, maxItems);
}

/* -------------------------------------------------------------------------- */
/*  3. Pure DefiLlama Parsers (Stablecoins + Top Chains TVL)                   */
/* -------------------------------------------------------------------------- */

function readPeggedUsd(obj: unknown): number | null {
  if (!obj || typeof obj !== 'object') return null;
  const val = Number((obj as Record<string, unknown>).peggedUSD);
  return Number.isFinite(val) && val >= 0 ? val : null;
}

const PREFERRED_STABLES = new Set(['USDT', 'USDC', 'USDE']);

export function parseDefiLlamaStablecoins(
  rawJson: string,
  nowMs: number = Date.now(),
): StablecoinFlowsSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  const assets = (parsed as { peggedAssets?: unknown })?.peggedAssets;
  if (!Array.isArray(assets) || assets.length === 0) return null;

  let totalCirculating = 0;
  let totalForPrevDay = 0;
  let totalPrevDay = 0;
  let hasPrevDay = false;
  let totalForPrevWeek = 0;
  let totalPrevWeek = 0;
  let hasPrevWeek = false;

  const summaries: StablecoinSummary[] = [];

  for (const item of assets) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const pegType = String(rec.pegType ?? 'peggedUSD');
    if (pegType && pegType !== 'peggedUSD') continue;

    const circulatingUsd = readPeggedUsd(rec.circulating);
    if (circulatingUsd === null || circulatingUsd <= 0) continue;

    const prevDayUsd = readPeggedUsd(rec.circulatingPrevDay);
    const prevWeekUsd = readPeggedUsd(rec.circulatingPrevWeek);

    totalCirculating += circulatingUsd;
    if (prevDayUsd !== null && prevDayUsd > 0) {
      totalForPrevDay += circulatingUsd;
      totalPrevDay += prevDayUsd;
      hasPrevDay = true;
    }
    if (prevWeekUsd !== null && prevWeekUsd > 0) {
      totalForPrevWeek += circulatingUsd;
      totalPrevWeek += prevWeekUsd;
      hasPrevWeek = true;
    }

    const symbol = String(rec.symbol ?? '').trim();
    const name = String(rec.name ?? symbol).trim();
    if (!symbol) continue;

    const change1dUsd = prevDayUsd !== null && prevDayUsd > 0 ? round2(circulatingUsd - prevDayUsd) : null;
    const change1dPct =
      prevDayUsd !== null && prevDayUsd > 0
        ? round4(((circulatingUsd - prevDayUsd) / prevDayUsd) * 100)
        : null;
    const change7dUsd = prevWeekUsd !== null && prevWeekUsd > 0 ? round2(circulatingUsd - prevWeekUsd) : null;
    const change7dPct =
      prevWeekUsd !== null && prevWeekUsd > 0
        ? round4(((circulatingUsd - prevWeekUsd) / prevWeekUsd) * 100)
        : null;

    summaries.push({
      symbol,
      name,
      circulatingUsd: round2(circulatingUsd),
      change1dUsd,
      change1dPct,
      change7dUsd,
      change7dPct,
    });
  }

  if (totalCirculating <= 0) return null;

  summaries.sort((a, b) => b.circulatingUsd - a.circulatingUsd);

  // 优先取 USDT / USDC / USDe，不足 3 个时按流通市值补齐
  const preferred: StablecoinSummary[] = [];
  const pickedUpper = new Set<string>();
  for (const s of summaries) {
    const up = s.symbol.toUpperCase();
    if (PREFERRED_STABLES.has(up) && !pickedUpper.has(up)) {
      preferred.push(s);
      pickedUpper.add(up);
    }
  }
  for (const s of summaries) {
    if (preferred.length >= 3) break;
    const up = s.symbol.toUpperCase();
    if (!pickedUpper.has(up)) {
      preferred.push(s);
      pickedUpper.add(up);
    }
  }
  preferred.sort((a, b) => b.circulatingUsd - a.circulatingUsd);

  const change1dUsd = hasPrevDay ? round2(totalForPrevDay - totalPrevDay) : null;
  const change1dPct =
    hasPrevDay && totalPrevDay > 0
      ? round4(((totalForPrevDay - totalPrevDay) / totalPrevDay) * 100)
      : null;
  const change7dUsd = hasPrevWeek ? round2(totalForPrevWeek - totalPrevWeek) : null;
  const change7dPct =
    hasPrevWeek && totalPrevWeek > 0
      ? round4(((totalForPrevWeek - totalPrevWeek) / totalPrevWeek) * 100)
      : null;

  return {
    totalCirculatingUsd: round2(totalCirculating),
    change1dUsd,
    change1dPct,
    change7dUsd,
    change7dPct,
    topStablecoins: preferred.slice(0, 3),
    updatedAt: new Date(nowMs).toISOString(),
  };
}

function readOptionalFiniteNumber(rec: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const k of keys) {
    const raw = rec[k];
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n)) return round4(n);
  }
  return null;
}

export function parseDefiLlamaChains(
  rawJson: string,
  limit: number = MAX_TOP_CHAINS,
): ChainTvlSummary[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const chains: ChainTvlSummary[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = String(rec.name ?? '').trim();
    const tvl = Number(rec.tvl);
    if (!name || !Number.isFinite(tvl) || tvl <= 0) continue;
    const rawSym = typeof rec.tokenSymbol === 'string' ? rec.tokenSymbol.trim() : '';
    const tokenSymbol = rawSym && rawSym !== '-' ? rawSym.toUpperCase() : null;
    const change1dPct = readOptionalFiniteNumber(rec, ['change_1d', 'change1d', 'change1dPct']);
    const change7dPct = readOptionalFiniteNumber(rec, ['change_7d', 'change7d', 'change7dPct']);

    chains.push({
      name,
      tokenSymbol,
      tvlUsd: round2(tvl),
      change1dPct,
      change7dPct,
    });
  }

  chains.sort((a, b) => b.tvlUsd - a.tvlUsd);
  return chains.slice(0, Math.max(1, limit));
}

/* -------------------------------------------------------------------------- */
/*  Symbol Normalization Helper for Filtering                                  */
/* -------------------------------------------------------------------------- */

function buildSymbolMatchSet(symbol: string): Set<string> {
  const norm = normalizeSymbol(symbol);
  const out = new Set<string>();
  if (!norm) return out;
  const full = norm.endsWith('USDT') ? norm : `${norm}USDT`;
  const base = full.slice(0, -4);
  out.add(full);
  const stripped = base.replace(/^(?:1000000|10000|1000|1M)/, '');
  if (stripped && stripped !== base) {
    out.add(`${stripped}USDT`);
  } else {
    for (const prefix of MULTIPLIER_ALIASES) {
      out.add(`${prefix}${base}USDT`);
    }
  }
  return out;
}

function eventMatchesSymbol(symbols: readonly string[], matchSet: ReadonlySet<string>): boolean {
  if (matchSet.size === 0) return true;
  for (const s of symbols) {
    if (matchSet.has(normalizeSymbol(s))) return true;
  }
  return false;
}

function sanitizeCustomRssUrls(raw: readonly string[] | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    const verdict = checkOutboundUrl(trimmed, []);
    if (!verdict.allowed) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_CUSTOM_RSS_URLS) break;
  }
  return out;
}

function safeHostnameLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return 'Custom RSS';
  }
}

/* -------------------------------------------------------------------------- */
/*  IntelHubService                                                            */
/* -------------------------------------------------------------------------- */

export interface IntelHubServiceDeps {
  vault?: Vault;
  registry?: Pick<SymbolRegistry, 'all'>;
  eventRadar?: Pick<EventRadarService, 'getSnapshot'> | null;
  fetchImpl?: IntelHubFetchLike;
  nowFn?: () => number;
}

export class IntelHubService {
  private readonly fetchImpl: IntelHubFetchLike;
  private readonly nowFn: () => number;

  private running = false;
  private polling = false;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private abortController: AbortController | null = null;

  private fearGreed: FearGreedSnapshot | null = null;
  private fearGreedFetchedAtMs = 0;

  private newsItems: IntelNewsItem[] = [];
  private extraRssFetchedAtMs = 0;
  private seenNewsIdQueue: string[] = [];
  private seenNewsIdSet = new Set<string>();

  private stablecoins: StablecoinFlowsSnapshot | null = null;
  private stablecoinsFetchedAtMs = 0;
  private topChains: ChainTvlSummary[] = [];
  private chainsFetchedAtMs = 0;

  private providers = new Map<string, ExternalIntelProvider>();
  private providerHealth = new Map<string, IntelSourceHealth>();
  private providerCriticalEvents = new Map<string, IntelCriticalEvent & { seenAtMs: number }>();

  private criticalListeners = new Set<CriticalEventListener>();
  private emittedCriticalQueue: string[] = [];
  private emittedCriticalIds = new Set<string>();
  private lastCriticalEmitAtMs = 0;

  private health: IntelHubSnapshot['sourcesHealth'] = {
    fearGreed: emptyHealth(),
    extraRss: emptyHealth(),
    defiStablecoins: emptyHealth(),
    defiChains: emptyHealth(),
    eventRadar: emptyHealth(),
  };

  private lastPollAt: string | null = null;
  private polls = 0;

  constructor(private readonly deps: IntelHubServiceDeps = {}) {
    this.nowFn = deps.nowFn ?? (() => Date.now());
    this.fetchImpl =
      deps.fetchImpl ??
      ((url, init) =>
        fetchGuarded(url, {
          method: init?.method ?? 'GET',
          headers: init?.headers,
          signal: init?.signal,
        }));
  }

  /* ---------------------------- Settings (Vault) --------------------------- */

  private loadStoredConfig(): StoredIntelHubConfig {
    const def = defaultStoredConfig();
    try {
      const raw = settings.get(INTEL_HUB_SETTINGS_KEY);
      if (!raw) return def;
      const parsed = JSON.parse(raw) as Partial<StoredIntelHubConfig>;
      const paidProviders = { ...def.paidProviders };
      for (const slot of PAID_PROVIDER_SLOTS) {
        const s = parsed.paidProviders?.[slot];
        if (s && typeof s === 'object') {
          paidProviders[slot] = {
            enabled: Boolean(s.enabled),
            apiKeyEnc: typeof s.apiKeyEnc === 'string' ? s.apiKeyEnc : '',
            maskedApiKey: typeof s.maskedApiKey === 'string' ? s.maskedApiKey : '',
            endpoint: typeof s.endpoint === 'string' && s.endpoint.trim() ? s.endpoint.trim() : null,
          };
        }
      }
      const rawDebounce = Number(parsed.criticalDebounceMs);
      const criticalDebounceMs =
        Number.isFinite(rawDebounce) && rawDebounce >= 10_000 && rawDebounce <= 3_600_000
          ? Math.trunc(rawDebounce)
          : DEFAULT_CRITICAL_DEBOUNCE_MS;
      return {
        enabled: parsed.enabled ?? def.enabled,
        sources: {
          eventRadar: parsed.sources?.eventRadar ?? def.sources.eventRadar,
          fearGreed: parsed.sources?.fearGreed ?? def.sources.fearGreed,
          extraRss: parsed.sources?.extraRss ?? def.sources.extraRss,
          defiLlama: parsed.sources?.defiLlama ?? def.sources.defiLlama,
        },
        customRssUrls: sanitizeCustomRssUrls(parsed.customRssUrls),
        criticalWakeupEnabled: parsed.criticalWakeupEnabled ?? def.criticalWakeupEnabled,
        criticalDebounceMs,
        paidProviders,
      };
    } catch {
      return def;
    }
  }

  private toPublicSettings(stored: StoredIntelHubConfig): IntelHubSettings {
    const paidProviders = {} as Record<PaidProviderSlot, PaidProviderSlotView>;
    for (const slot of PAID_PROVIDER_SLOTS) {
      const item = stored.paidProviders[slot];
      paidProviders[slot] = {
        enabled: item.enabled,
        hasApiKey: item.apiKeyEnc.length > 0,
        maskedApiKey: item.apiKeyEnc.length > 0 ? item.maskedApiKey || '****' : '',
        endpoint: item.endpoint,
      };
    }
    return {
      enabled: stored.enabled,
      sources: { ...stored.sources },
      customRssUrls: [...stored.customRssUrls],
      criticalWakeupEnabled: stored.criticalWakeupEnabled,
      criticalDebounceMs: stored.criticalDebounceMs,
      paidProviders,
    };
  }

  /** Return redacted settings (never leaks plaintext or ciphertext API keys). */
  getSettings(): IntelHubSettings {
    return this.toPublicSettings(this.loadStoredConfig());
  }

  /** Persist settings into `settings` table under `intel_hub_config` (Vault-encrypting paid keys). */
  saveSettings(input: IntelHubSettingsInput): IntelHubSettings {
    const prev = this.loadStoredConfig();
    const nextPaid: Record<PaidProviderSlot, StoredPaidSlot> = {
      cryptopanic: { ...prev.paidProviders.cryptopanic },
      coinglass: { ...prev.paidProviders.coinglass },
      webhook: { ...prev.paidProviders.webhook },
    };

    if (input.paidProviders) {
      for (const slot of PAID_PROVIDER_SLOTS) {
        const patch = input.paidProviders[slot];
        if (!patch) continue;
        const cur = { ...nextPaid[slot] };
        if (patch.enabled !== undefined) cur.enabled = Boolean(patch.enabled);
        if (patch.endpoint !== undefined) {
          const ep = typeof patch.endpoint === 'string' ? patch.endpoint.trim() : '';
          if (!ep) {
            cur.endpoint = null;
          } else {
            const verdict = checkOutboundUrl(ep, []);
            if (!verdict.allowed) {
              throw new Error(`Invalid endpoint for ${slot}: ${verdict.reason ?? 'blocked'}`);
            }
            cur.endpoint = ep;
          }
        }
        if (patch.clearApiKey || patch.apiKey === '') {
          cur.apiKeyEnc = '';
          cur.maskedApiKey = '';
        } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim().length > 0) {
          if (!this.deps.vault) {
            throw new Error(`Vault is required to encrypt paid provider API key (${slot})`);
          }
          const secret = patch.apiKey.trim();
          cur.apiKeyEnc = this.deps.vault.encryptOptional(secret);
          cur.maskedApiKey = maskSecret(secret);
        }
        nextPaid[slot] = cur;
      }
    }

    const rawDebounce =
      input.criticalDebounceMs !== undefined ? Number(input.criticalDebounceMs) : prev.criticalDebounceMs;
    const criticalDebounceMs =
      Number.isFinite(rawDebounce) && rawDebounce >= 10_000 && rawDebounce <= 3_600_000
        ? Math.trunc(rawDebounce)
        : prev.criticalDebounceMs;

    const next: StoredIntelHubConfig = {
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : prev.enabled,
      sources: {
        eventRadar:
          input.sources?.eventRadar !== undefined
            ? Boolean(input.sources.eventRadar)
            : prev.sources.eventRadar,
        fearGreed:
          input.sources?.fearGreed !== undefined
            ? Boolean(input.sources.fearGreed)
            : prev.sources.fearGreed,
        extraRss:
          input.sources?.extraRss !== undefined
            ? Boolean(input.sources.extraRss)
            : prev.sources.extraRss,
        defiLlama:
          input.sources?.defiLlama !== undefined
            ? Boolean(input.sources.defiLlama)
            : prev.sources.defiLlama,
      },
      customRssUrls:
        input.customRssUrls !== undefined
          ? sanitizeCustomRssUrls(input.customRssUrls)
          : prev.customRssUrls,
      criticalWakeupEnabled:
        input.criticalWakeupEnabled !== undefined
          ? Boolean(input.criticalWakeupEnabled)
          : prev.criticalWakeupEnabled,
      criticalDebounceMs,
      paidProviders: nextPaid,
    };

    settings.set(INTEL_HUB_SETTINGS_KEY, JSON.stringify(next));
    if (
      input.customRssUrls !== undefined &&
      JSON.stringify(prev.customRssUrls) !== JSON.stringify(next.customRssUrls)
    ) {
      this.extraRssFetchedAtMs = 0;
    }
    return this.toPublicSettings(next);
  }

  /** Decrypt an optional stored paid provider API key for plugin consumption. */
  getPaidProviderApiKey(slot: PaidProviderSlot): string {
    if (!this.deps.vault) return '';
    const stored = this.loadStoredConfig();
    const enc = stored.paidProviders[slot]?.apiKeyEnc;
    if (!enc) return '';
    try {
      return this.deps.vault.decryptOptional(enc);
    } catch {
      return '';
    }
  }

  /* --------------------------- Pluggable Providers ------------------------- */

  registerProvider(provider: ExternalIntelProvider): void {
    const id = provider.id.trim();
    if (!id) throw new Error('ExternalIntelProvider.id must be non-empty');
    this.providers.set(id, provider);
    if (!this.providerHealth.has(id)) {
      this.providerHealth.set(id, emptyHealth());
    }
  }

  unregisterProvider(id: string): boolean {
    this.providerHealth.delete(id);
    return this.providers.delete(id);
  }

  /* ------------------------ Critical Event Callbacks ----------------------- */

  /**
   * Subscribe to deduplicated, 5-minute-debounced critical event bursts.
   * Returns an unsubscribe callback.
   */
  onCriticalEvent(listener: CriticalEventListener): () => void {
    this.criticalListeners.add(listener);
    return () => {
      this.criticalListeners.delete(listener);
    };
  }

  private rememberCriticalEventId(id: string): void {
    if (this.emittedCriticalIds.has(id)) return;
    this.emittedCriticalIds.add(id);
    this.emittedCriticalQueue.push(id);
    while (this.emittedCriticalQueue.length > MAX_CRITICAL_DEDUP_IDS) {
      const oldest = this.emittedCriticalQueue.shift();
      if (oldest) this.emittedCriticalIds.delete(oldest);
    }
  }

  /**
   * Collect current `severity === 'critical'` events across `eventRadar`, extra RSS,
   * and registered providers, filter already-emitted IDs (bounded Set max 300),
   * apply global 5-minute debounce, and notify subscribers Fail-Open.
   */
  checkAndEmitCriticalEvents(nowMs: number = this.nowFn()): IntelCriticalEvent[] {
    const cfg = this.loadStoredConfig();
    if (!cfg.enabled || !cfg.criticalWakeupEnabled) return [];

    this.pruneState(nowMs);
    const candidates = new Map<string, IntelCriticalEvent>();

    if (cfg.sources.eventRadar) {
      const radarSnap = this.readEventRadarSnapshot(nowMs);
      if (radarSnap) {
        for (const ev of radarSnap.activeEvents) {
          if (ev.severity !== 'critical') continue;
          candidates.set(ev.id, {
            id: ev.id,
            source: ev.source,
            category: ev.category,
            severity: 'critical',
            title: ev.title,
            detail: ev.detail,
            symbols: [...ev.symbols],
            eventAt: ev.eventAt,
            eventAtBeijing: fmtBeijingTime(ev.eventAt, 'minute'),
            url: ev.evidenceUrl,
          });
        }
      }
    }

    if (cfg.sources.extraRss) {
      for (const item of this.newsItems) {
        if (item.severity !== 'critical') continue;
        if (nowMs - item.publishedAtMs > NEWS_MAX_AGE_MS) continue;
        candidates.set(item.id, {
          id: item.id,
          source: item.source,
          category: 'breaking_news',
          severity: 'critical',
          title: item.title,
          detail: item.summary || item.title,
          symbols: [...item.symbols],
          eventAt: item.publishedAt,
          eventAtBeijing: item.publishedAtBeijing,
          url: item.url,
        });
      }
    }

    for (const ev of this.providerCriticalEvents.values()) {
      if (nowMs - ev.seenAtMs > NEWS_MAX_AGE_MS) continue;
      candidates.set(ev.id, {
        id: ev.id,
        source: ev.source,
        category: ev.category,
        severity: 'critical',
        title: ev.title,
        detail: ev.detail,
        symbols: [...ev.symbols],
        eventAt: ev.eventAt,
        eventAtBeijing: ev.eventAtBeijing,
        url: ev.url,
      });
    }

    const unseen: IntelCriticalEvent[] = [];
    for (const ev of candidates.values()) {
      if (!this.emittedCriticalIds.has(ev.id)) {
        unseen.push(ev);
      }
    }
    if (unseen.length === 0) return [];

    // 全局防抖（默认 5 分钟）：冷却期内暂不唤醒，事件保留未标记状态待冷却后送达（不丢失也不刷屏）
    if (
      this.lastCriticalEmitAtMs > 0 &&
      nowMs - this.lastCriticalEmitAtMs < cfg.criticalDebounceMs
    ) {
      return [];
    }

    unseen.sort((a, b) => Date.parse(b.eventAt) - Date.parse(a.eventAt));
    for (const ev of unseen) {
      this.rememberCriticalEventId(ev.id);
    }
    this.lastCriticalEmitAtMs = nowMs;

    for (const listener of this.criticalListeners) {
      try {
        const res = listener(unseen);
        if (res && typeof (res as Promise<void>).catch === 'function') {
          void (res as Promise<void>).catch((err: unknown) => {
            log.debug(`critical event listener rejected: ${(err as Error)?.message ?? String(err)}`);
          });
        }
      } catch (err) {
        log.debug(`critical event listener threw: ${(err as Error)?.message ?? String(err)}`);
      }
    }

    return unseen;
  }

  /* ------------------------------- Lifecycle ------------------------------- */

  start(): void {
    if (this.running) return;
    this.running = true;
    this.bootTimer = setTimeout(() => {
      this.bootTimer = null;
      void this.pollNow().catch((err) => {
        log.debug(`intelHub 首轮预热跳过（不影响交易）：${(err as Error).message}`);
      });
    }, BOOT_DELAY_MS);
    this.bootTimer.unref();

    this.timer = setInterval(() => {
      void this.pollNow().catch((err) => {
        log.debug(`intelHub 定时刷新跳过（不影响交易）：${(err as Error).message}`);
      });
    }, POLL_INTERVAL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.bootTimer) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.abortController?.abort();
    this.abortController = null;
  }

  /* ----------------------------- Internal Helpers -------------------------- */

  private buildKnownBaseToSymbolMap(): Map<string, string> {
    const map = new Map<string, string>();
    const infos = this.deps.registry?.all() ?? [];
    for (const info of infos) {
      const sym = normalizeSymbol(info.symbol);
      if (!sym || !sym.endsWith('USDT')) continue;
      map.set(sym.slice(0, -4), sym);
    }
    for (const [base, sym] of DEFAULT_KNOWN_BASE_MAP.entries()) {
      if (!map.has(base)) map.set(base, sym);
    }
    return map;
  }

  private readEventRadarSnapshot(nowMs: number): EventRadarSnapshot | null {
    const radar = this.deps.eventRadar !== undefined ? this.deps.eventRadar : getSharedEventRadar();
    if (!radar) {
      this.health.eventRadar = {
        ok: false,
        lastAttemptAt: this.health.eventRadar.lastAttemptAt,
        lastSuccessAt: this.health.eventRadar.lastSuccessAt,
        lastError: 'eventRadar 未初始化',
        stale: true,
      };
      return null;
    }
    try {
      const snap = radar.getSnapshot(nowMs);
      this.health.eventRadar = {
        ok: snap.settings.enabled && snap.status.lastError === null,
        lastAttemptAt: snap.status.lastPollAt,
        lastSuccessAt: snap.status.lastPollAt,
        lastError: snap.status.lastError,
        stale: !snap.status.lastPollAt,
      };
      return snap;
    } catch (err) {
      this.health.eventRadar = {
        ok: false,
        lastAttemptAt: new Date(nowMs).toISOString(),
        lastSuccessAt: this.health.eventRadar.lastSuccessAt,
        lastError: clampText((err as Error).message, 80),
        stale: true,
      };
      return null;
    }
  }

  private async fetchTextWithTimeout(
    url: string,
    parentSignal?: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const verdict = checkOutboundUrl(url, []);
    if (!verdict.allowed) {
      return { ok: false, error: verdict.reason ?? 'outbound URL blocked' };
    }
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    const activeParent = parentSignal ?? this.abortController?.signal;
    if (activeParent?.aborted) {
      return { ok: false, error: 'aborted' };
    }
    activeParent?.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    timer.unref?.();
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; AutoQuantIntelHub/1.0)',
          accept: 'application/json, application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        return { ok: false, error: `HTTP ${res.status}` };
      }
      return await readBoundedResponseText(res, MAX_INTEL_RESPONSE_BYTES);
    } catch (err) {
      return { ok: false, error: clampText((err as Error)?.message || 'fetch failed', 80) };
    } finally {
      clearTimeout(timer);
      activeParent?.removeEventListener('abort', onParentAbort);
    }
  }

  private rememberSeenNewsId(id: string): void {
    if (this.seenNewsIdSet.has(id)) return;
    this.seenNewsIdSet.add(id);
    this.seenNewsIdQueue.push(id);
    while (this.seenNewsIdQueue.length > MAX_SEEN_NEWS_IDS) {
      const oldest = this.seenNewsIdQueue.shift();
      if (oldest) this.seenNewsIdSet.delete(oldest);
    }
  }

  private mergeNewsItems(incoming: readonly IntelNewsItem[], nowMs: number): void {
    const byId = new Map<string, IntelNewsItem>();
    const seenFingerprints = new Set<string>();

    for (const existing of this.newsItems) {
      if (nowMs - existing.publishedAtMs > NEWS_MAX_AGE_MS) continue;
      byId.set(existing.id, existing);
      seenFingerprints.add(normalizeTitleFingerprint(existing.title));
    }

    for (const item of incoming) {
      if (!item.title || nowMs - item.publishedAtMs > NEWS_MAX_AGE_MS) continue;
      const fp = normalizeTitleFingerprint(item.title);
      if (byId.has(item.id) || this.seenNewsIdSet.has(item.id) || (fp && seenFingerprints.has(fp))) {
        continue;
      }
      this.rememberSeenNewsId(item.id);
      byId.set(item.id, item);
      if (fp) seenFingerprints.add(fp);
    }

    const merged = Array.from(byId.values());
    merged.sort((a, b) => b.publishedAtMs - a.publishedAtMs);
    this.newsItems = merged.slice(0, MAX_NEWS_ITEMS);
  }

  private pruneState(nowMs: number): void {
    if (this.newsItems.length > 0) {
      this.newsItems = this.newsItems
        .filter((item) => nowMs - item.publishedAtMs <= NEWS_MAX_AGE_MS)
        .slice(0, MAX_NEWS_ITEMS);
    }
    for (const [id, ev] of this.providerCriticalEvents.entries()) {
      if (nowMs - ev.seenAtMs > NEWS_MAX_AGE_MS) {
        this.providerCriticalEvents.delete(id);
      }
    }
    while (this.providerCriticalEvents.size > MAX_PROVIDER_CRITICAL_EVENTS) {
      const oldest = this.providerCriticalEvents.keys().next().value;
      if (oldest === undefined) break;
      this.providerCriticalEvents.delete(oldest);
    }
  }

  /* ----------------------------- Source Polling ---------------------------- */

  /** Run one Fail-Open poll cycle across all enabled & TTL-expired sources. */
  async pollNow(options?: { force?: boolean }): Promise<IntelHubSnapshot> {
    const nowMs = this.nowFn();
    const cfg = this.loadStoredConfig();
    this.pruneState(nowMs);
    if (!cfg.enabled || this.polling) {
      return this.getSnapshot(nowMs);
    }

    this.polling = true;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const force = Boolean(options?.force);

    try {
      const knownMap = this.buildKnownBaseToSymbolMap();
      const tasks: Promise<void>[] = [];

      // 1. Alternative.me Fear & Greed (TTL 4h)
      if (
        cfg.sources.fearGreed &&
        (force ||
          this.fearGreedFetchedAtMs === 0 ||
          nowMs - this.fearGreedFetchedAtMs >= FEAR_GREED_TTL_MS)
      ) {
        tasks.push(this.pollFearGreed(nowMs, signal));
      }

      // 2. Extra RSS feeds: Decrypt + The Block + BlockBeats + customRssUrls (TTL 15m)
      if (
        cfg.sources.extraRss &&
        (force ||
          this.extraRssFetchedAtMs === 0 ||
          nowMs - this.extraRssFetchedAtMs >= EXTRA_RSS_TTL_MS)
      ) {
        tasks.push(this.pollExtraRss(cfg.customRssUrls, knownMap, nowMs, signal));
      }

      // 3. DefiLlama stablecoins (TTL 2h) & top chains TVL (TTL 2h) — independent!
      if (
        cfg.sources.defiLlama &&
        (force ||
          this.stablecoinsFetchedAtMs === 0 ||
          nowMs - this.stablecoinsFetchedAtMs >= DEFILLAMA_TTL_MS)
      ) {
        tasks.push(this.pollDefiStablecoins(nowMs, signal));
      }
      if (
        cfg.sources.defiLlama &&
        (force ||
          this.chainsFetchedAtMs === 0 ||
          nowMs - this.chainsFetchedAtMs >= DEFILLAMA_TTL_MS)
      ) {
        tasks.push(this.pollDefiChains(nowMs, signal));
      }

      // 4. Optional pluggable ExternalIntelProviders
      for (const provider of this.providers.values()) {
        tasks.push(this.pollExternalProvider(provider, nowMs, signal));
      }

      await Promise.allSettled(tasks);

      this.polls += 1;
      this.lastPollAt = new Date(nowMs).toISOString();
      this.checkAndEmitCriticalEvents(nowMs);
    } catch (err) {
      log.debug(`intelHub poll cycle isolated error: ${(err as Error).message}`);
    } finally {
      this.polling = false;
      this.abortController = null;
    }

    return this.getSnapshot(this.nowFn());
  }

  private async pollFearGreed(nowMs: number, signal: AbortSignal): Promise<void> {
    const attemptIso = new Date(nowMs).toISOString();
    this.health.fearGreed.lastAttemptAt = attemptIso;
    const res = await this.fetchTextWithTimeout(FEAR_GREED_URL, signal);
    if (!res.ok) {
      this.health.fearGreed.ok = false;
      this.health.fearGreed.lastError = res.error;
      this.health.fearGreed.stale = true;
      return;
    }
    const parsed = parseFearGreedPayload(res.text, nowMs);
    if (!parsed) {
      this.health.fearGreed.ok = false;
      this.health.fearGreed.lastError = 'invalid payload';
      this.health.fearGreed.stale = true;
      return;
    }
    this.fearGreed = parsed;
    this.fearGreedFetchedAtMs = nowMs;
    this.health.fearGreed = {
      ok: true,
      lastAttemptAt: attemptIso,
      lastSuccessAt: attemptIso,
      lastError: null,
      stale: false,
    };
  }

  private async pollExtraRss(
    customRssUrls: readonly string[],
    knownMap: ReadonlyMap<string, string>,
    nowMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    const attemptIso = new Date(nowMs).toISOString();
    this.health.extraRss.lastAttemptAt = attemptIso;

    const feeds: Array<{ url: string; source: IntelNewsSource; label: string }> = [
      { url: DECRYPT_RSS_URL, source: 'decrypt_rss', label: 'Decrypt' },
      { url: THEBLOCK_RSS_URL, source: 'theblock_rss', label: 'The Block' },
      { url: BLOCKBEATS_RSS_URL, source: 'blockbeats_rss', label: 'BlockBeats' },
      ...customRssUrls.map((url) => ({
        url,
        source: 'custom_rss' as const,
        label: safeHostnameLabel(url),
      })),
    ];

    const settled = await Promise.allSettled(
      feeds.map(async (feed) => {
        const res = await this.fetchTextWithTimeout(feed.url, signal);
        if (!res.ok) return { feed, ok: false as const, error: res.error, items: [] as IntelNewsItem[] };
        const items = parseIntelRssFeed(res.text, feed.source, nowMs, {
          sourceLabel: feed.label,
          knownBaseToSymbol: knownMap,
          maxAgeMs: NEWS_MAX_AGE_MS,
          maxItems: MAX_NEWS_ITEMS,
        });
        return { feed, ok: true as const, error: null, items };
      }),
    );

    let successCount = 0;
    const errors: string[] = [];
    const collected: IntelNewsItem[] = [];

    for (const r of settled) {
      if (r.status === 'fulfilled') {
        if (r.value.ok) {
          successCount += 1;
          collected.push(...r.value.items);
        } else {
          errors.push(`${r.value.feed.label}: ${r.value.error}`);
        }
      } else {
        errors.push(clampText(String(r.reason), 60));
      }
    }

    if (successCount > 0) {
      this.mergeNewsItems(collected, nowMs);
      this.extraRssFetchedAtMs = nowMs;
      this.health.extraRss = {
        ok: true,
        lastAttemptAt: attemptIso,
        lastSuccessAt: attemptIso,
        lastError: errors.length > 0 ? clampText(errors.join('; '), 120) : null,
        stale: false,
      };
    } else {
      this.health.extraRss.ok = false;
      this.health.extraRss.lastError = clampText(errors.join('; ') || 'all RSS feeds failed', 120);
      this.health.extraRss.stale = true;
    }
  }

  private async pollDefiStablecoins(nowMs: number, signal: AbortSignal): Promise<void> {
    const attemptIso = new Date(nowMs).toISOString();
    this.health.defiStablecoins.lastAttemptAt = attemptIso;
    const res = await this.fetchTextWithTimeout(DEFILLAMA_STABLECOINS_URL, signal);
    if (!res.ok) {
      this.health.defiStablecoins.ok = false;
      this.health.defiStablecoins.lastError = res.error;
      this.health.defiStablecoins.stale = true;
      return;
    }
    const parsed = parseDefiLlamaStablecoins(res.text, nowMs);
    if (!parsed) {
      this.health.defiStablecoins.ok = false;
      this.health.defiStablecoins.lastError = 'invalid payload';
      this.health.defiStablecoins.stale = true;
      return;
    }
    this.stablecoins = parsed;
    this.stablecoinsFetchedAtMs = nowMs;
    this.health.defiStablecoins = {
      ok: true,
      lastAttemptAt: attemptIso,
      lastSuccessAt: attemptIso,
      lastError: null,
      stale: false,
    };
  }

  private async pollDefiChains(nowMs: number, signal: AbortSignal): Promise<void> {
    const attemptIso = new Date(nowMs).toISOString();
    this.health.defiChains.lastAttemptAt = attemptIso;
    const res = await this.fetchTextWithTimeout(DEFILLAMA_CHAINS_URL, signal);
    if (!res.ok) {
      this.health.defiChains.ok = false;
      this.health.defiChains.lastError = res.error;
      this.health.defiChains.stale = true;
      return;
    }
    const parsed = parseDefiLlamaChains(res.text, MAX_TOP_CHAINS);
    if (parsed.length === 0) {
      this.health.defiChains.ok = false;
      this.health.defiChains.lastError = 'empty or invalid payload';
      this.health.defiChains.stale = true;
      return;
    }
    this.topChains = parsed;
    this.chainsFetchedAtMs = nowMs;
    this.health.defiChains = {
      ok: true,
      lastAttemptAt: attemptIso,
      lastSuccessAt: attemptIso,
      lastError: null,
      stale: false,
    };
  }

  private async pollExternalProvider(
    provider: ExternalIntelProvider,
    nowMs: number,
    parentSignal: AbortSignal,
  ): Promise<void> {
    const attemptIso = new Date(nowMs).toISOString();
    const prev = this.providerHealth.get(provider.id) ?? emptyHealth();
    prev.lastAttemptAt = attemptIso;
    this.providerHealth.set(provider.id, prev);

    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    timer.unref?.();

    try {
      const result = await provider.poll(controller.signal);
      if (Array.isArray(result?.news) && result.news.length > 0) {
        this.mergeNewsItems(result.news.slice(0, MAX_NEWS_ITEMS), nowMs);
      }
      if (Array.isArray(result?.criticalEvents)) {
        for (const ev of result.criticalEvents.slice(0, MAX_PROVIDER_CRITICAL_EVENTS)) {
          if (!ev?.id || !ev.title) continue;
          this.providerCriticalEvents.set(ev.id, { ...ev, severity: 'critical', seenAtMs: nowMs });
        }
        this.pruneState(nowMs);
      }
      this.providerHealth.set(provider.id, {
        ok: true,
        lastAttemptAt: attemptIso,
        lastSuccessAt: attemptIso,
        lastError: null,
        stale: false,
      });
    } catch (err) {
      this.providerHealth.set(provider.id, {
        ok: false,
        lastAttemptAt: attemptIso,
        lastSuccessAt: prev.lastSuccessAt,
        lastError: clampText((err as Error)?.message || 'provider failed', 80),
        stale: true,
      });
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }

  /* ------------------------- 0ms Memory Read APIs -------------------------- */

  private buildDefiSnapshot(): DefiLlamaSnapshot | null {
    if (!this.stablecoins && this.topChains.length === 0) return null;
    const latestMs = Math.max(this.stablecoinsFetchedAtMs, this.chainsFetchedAtMs);
    const totalTopChainsTvlUsd = round2(
      this.topChains.reduce((acc, c) => acc + c.tvlUsd, 0),
    );
    return {
      stablecoins: this.stablecoins,
      topChains: this.topChains.map((c) => ({ ...c })),
      totalTopChainsTvlUsd,
      updatedAt: latestMs > 0 ? new Date(latestMs).toISOString() : new Date(this.nowFn()).toISOString(),
    };
  }

  private computeHealthView(nowMs: number): IntelHubSnapshot['sourcesHealth'] {
    return {
      fearGreed: {
        ...this.health.fearGreed,
        stale:
          this.fearGreedFetchedAtMs === 0 ||
          nowMs - this.fearGreedFetchedAtMs > FEAR_GREED_TTL_MS * 1.5,
      },
      extraRss: {
        ...this.health.extraRss,
        stale:
          this.extraRssFetchedAtMs === 0 ||
          nowMs - this.extraRssFetchedAtMs > EXTRA_RSS_TTL_MS * 2,
      },
      defiStablecoins: {
        ...this.health.defiStablecoins,
        stale:
          this.stablecoinsFetchedAtMs === 0 ||
          nowMs - this.stablecoinsFetchedAtMs > DEFILLAMA_TTL_MS * 1.5,
      },
      defiChains: {
        ...this.health.defiChains,
        stale:
          this.chainsFetchedAtMs === 0 ||
          nowMs - this.chainsFetchedAtMs > DEFILLAMA_TTL_MS * 1.5,
      },
      eventRadar: { ...this.health.eventRadar },
    };
  }

  /** 0ms memory-only full snapshot (safe to call on HTTP route or diagnostics). */
  getSnapshot(nowMs: number = this.nowFn()): IntelHubSnapshot {
    const stored = this.loadStoredConfig();
    this.pruneState(nowMs);
    const radarSnap = stored.enabled && stored.sources.eventRadar ? this.readEventRadarSnapshot(nowMs) : null;

    const visibleNews = stored.enabled
      ? stored.sources.extraRss
        ? [...this.newsItems]
        : this.newsItems.filter((item) => item.source === 'provider')
      : [];

    return {
      settings: this.toPublicSettings(stored),
      eventRadar: radarSnap,
      fearGreed: stored.enabled && stored.sources.fearGreed ? this.fearGreed : null,
      news: visibleNews,
      defi: stored.enabled && stored.sources.defiLlama ? this.buildDefiSnapshot() : null,
      sourcesHealth: this.computeHealthView(nowMs),
      registeredProviders: Array.from(this.providers.values()).map((p) => ({
        id: p.id,
        label: p.label,
        health: { ...(this.providerHealth.get(p.id) ?? emptyHealth()) },
      })),
      status: {
        running: this.running,
        lastPollAt: this.lastPollAt,
        lastCriticalEmitAt:
          this.lastCriticalEmitAtMs > 0 ? new Date(this.lastCriticalEmitAtMs).toISOString() : null,
        polls: this.polls,
        newsCount: this.newsItems.length,
        seenIdsCount: this.seenNewsIdSet.size,
        emittedCriticalCount: this.emittedCriticalIds.size,
      },
    };
  }

  /**
   * 0ms memory-only scoped intelligence query for `ai_native` brief builder
   * and the `get_intel_brief` tool.
   */
  queryBrief(query: IntelBriefQuery = {}, nowMs: number = this.nowFn()): IntelBriefResult {
    const scope: IntelBriefScope = query.scope ?? 'all';
    const rawLimit = typeof query.limit === 'number' && Number.isFinite(query.limit) ? query.limit : 12;
    const limit = Math.max(1, Math.min(50, Math.trunc(rawLimit)));
    const normalizedSymbol =
      typeof query.symbol === 'string' && query.symbol.trim()
        ? (() => {
            const norm = normalizeSymbol(query.symbol);
            return norm ? (norm.endsWith('USDT') ? norm : `${norm}USDT`) : null;
          })()
        : null;
    const symbolMatchSet = normalizedSymbol ? buildSymbolMatchSet(normalizedSymbol) : new Set<string>();

    const stored = this.loadStoredConfig();
    this.pruneState(nowMs);
    const radarSnap =
      stored.enabled && stored.sources.eventRadar ? this.readEventRadarSnapshot(nowMs) : null;
    const sourcesHealth = this.computeHealthView(nowMs);

    const generatedAt = new Date(nowMs).toISOString();
    const generatedAtBeijing = fmtBeijingTime(nowMs, 'minute');

    if (!stored.enabled) {
      return {
        scope,
        symbol: normalizedSymbol,
        generatedAt,
        generatedAtBeijing,
        enabled: false,
        macro: [],
        announcements: [],
        news: [],
        sentiment: null,
        defi: null,
        sourcesHealth,
      };
    }

    const wantMacro = scope === 'all' || scope === 'macro';
    const wantAnnouncements = scope === 'all' || scope === 'announcements';
    const wantNews = scope === 'all' || scope === 'news';
    const wantSentiment = scope === 'all' || scope === 'sentiment';
    const wantDefi = scope === 'all' || scope === 'defi';

    const macro: IntelBriefMacroItem[] = [];
    const announcements: IntelBriefAnnouncementItem[] = [];
    const radarNews: IntelNewsItem[] = [];

    if (radarSnap) {
      if (wantMacro) {
        for (const ev of radarSnap.activeEvents) {
          if (ev.category !== 'macro_calendar') continue;
          macro.push({
            id: ev.id,
            kind: 'active',
            severity: ev.severity,
            title: ev.title,
            detail: ev.detail,
            eventAt: ev.eventAt,
            eventAtBeijing: fmtBeijingTime(ev.eventAt, 'minute'),
            source: ev.source,
          });
        }
        for (const up of radarSnap.upcomingMacro) {
          macro.push(mapUpcomingMacro(up));
        }
      }

      if (wantAnnouncements) {
        for (const ev of radarSnap.activeEvents) {
          if (
            ev.source !== 'binance_cms' &&
            ev.category !== 'exchange_delist' &&
            ev.category !== 'exchange_listing'
          ) {
            continue;
          }
          if (normalizedSymbol && !eventMatchesSymbol(ev.symbols, symbolMatchSet)) continue;
          announcements.push(mapAnnouncementItem(ev));
        }
      }

      if (wantNews) {
        for (const ev of radarSnap.activeEvents) {
          if (ev.source !== 'coindesk_rss' && ev.source !== 'cointelegraph_rss') continue;
          const tsMs = Date.parse(ev.eventAt);
          radarNews.push({
            id: ev.id,
            source: ev.source,
            sourceLabel: SOURCE_DEFAULT_LABELS[ev.source],
            title: ev.evidenceTitle || ev.title,
            summary: ev.detail,
            url: ev.evidenceUrl,
            symbols: [...ev.symbols],
            severity: ev.severity,
            publishedAt: ev.eventAt,
            publishedAtBeijing: fmtBeijingTime(ev.eventAt, 'minute'),
            publishedAtMs: Number.isFinite(tsMs) ? tsMs : nowMs,
          });
        }
      }
    }

    let news: IntelNewsItem[] = [];
    if (wantNews) {
      const localNews = stored.sources.extraRss
        ? this.newsItems
        : this.newsItems.filter((item) => item.source === 'provider');
      const combined = [...radarNews, ...localNews];
      const dedupByFp = new Set<string>();
      const unique: IntelNewsItem[] = [];
      combined.sort((a, b) => b.publishedAtMs - a.publishedAtMs);
      for (const item of combined) {
        if (normalizedSymbol && !eventMatchesSymbol(item.symbols, symbolMatchSet)) continue;
        const fp = normalizeTitleFingerprint(item.title);
        if (fp && dedupByFp.has(fp)) continue;
        if (fp) dedupByFp.add(fp);
        unique.push(item);
        if (unique.length >= limit) break;
      }
      news = unique;
    }

    return {
      scope,
      symbol: normalizedSymbol,
      generatedAt,
      generatedAtBeijing,
      enabled: true,
      macro: macro.slice(0, limit),
      announcements: announcements.slice(0, limit),
      news,
      sentiment: wantSentiment && stored.sources.fearGreed ? this.fearGreed : null,
      defi: wantDefi && stored.sources.defiLlama ? this.buildDefiSnapshot() : null,
      sourcesHealth,
    };
  }
}

function mapUpcomingMacro(up: UpcomingMacroEvent): IntelBriefMacroItem {
  const severity: IntelSeverity =
    up.minutesUntil <= 30 && up.minutesUntil >= -10
      ? 'critical'
      : up.minutesUntil <= 90 && up.minutesUntil >= -30
        ? 'warn'
        : 'info';
  const fpText =
    up.forecast || up.previous ? `预 ${up.forecast || '—'} / 前 ${up.previous || '—'}` : up.title;
  return {
    id: up.id,
    kind: 'upcoming',
    severity,
    title: up.titleCn || up.title,
    detail: fpText,
    eventAt: up.eventAt,
    eventAtBeijing: fmtBeijingTime(up.eventAt, 'minute'),
    minutesUntil: up.minutesUntil,
    forecast: up.forecast,
    previous: up.previous,
    source: 'faireconomy',
  };
}

function mapAnnouncementItem(ev: EventRadarItem): IntelBriefAnnouncementItem {
  return {
    id: ev.id,
    severity: ev.severity,
    category: ev.category,
    tag: ev.tag,
    title: ev.title,
    detail: ev.detail,
    symbols: [...ev.symbols],
    eventAt: ev.eventAt,
    eventAtBeijing: fmtBeijingTime(ev.eventAt, 'minute'),
    source: ev.source,
    evidenceTitle: ev.evidenceTitle,
    url: ev.evidenceUrl,
  };
}

/* -------------------------------------------------------------------------- */
/*  Process-Wide Shared Singleton                                              */
/* -------------------------------------------------------------------------- */

let sharedIntelHub: IntelHubService | null = null;

export function initSharedIntelHub(deps: IntelHubServiceDeps = {}): IntelHubService {
  if (sharedIntelHub) {
    void sharedIntelHub.stop();
  }
  sharedIntelHub = new IntelHubService(deps);
  return sharedIntelHub;
}

/** Return the shared process-wide `IntelHubService` (lazily created without starting timers). */
export function getSharedIntelHub(): IntelHubService {
  if (!sharedIntelHub) {
    sharedIntelHub = new IntelHubService();
  }
  return sharedIntelHub;
}

export async function stopSharedIntelHub(): Promise<void> {
  if (sharedIntelHub) {
    await sharedIntelHub.stop();
    sharedIntelHub = null;
  }
}

/** Convenience 0ms query delegating to `getSharedIntelHub().queryBrief(...)`. */
export function queryBrief(query: IntelBriefQuery = {}, nowMs?: number): IntelBriefResult {
  return getSharedIntelHub().queryBrief(query, nowMs);
}

/** Convenience subscription delegating to `getSharedIntelHub().onCriticalEvent(...)`. */
export function onCriticalEvent(listener: CriticalEventListener): () => void {
  return getSharedIntelHub().onCriticalEvent(listener);
}
