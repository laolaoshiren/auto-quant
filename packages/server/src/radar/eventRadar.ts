/**
 * AI500 旁路事件排雷 & 宏观情报雷达（`packages/server/src/radar/eventRadar.ts`）
 *
 * 四条不可动摇的工程隔离红线：
 *   1. **纯异步旁路 · Fail-Open**：独立低频轮询（20m/次，宏观日历缓存 6h），写入带严格 TTL 的内存表；
 *      交易主链路只做 0ms 内存读取；断网 / LLM 宕机 / 超时 / 关闭开关时静默返回空，AI500 与交易 100% 不受影响；
 *   2. **严格观察模式（`observe_only`）**：绝不修改 AI500 数学分数、绝不拦截下单、绝不改止损或平仓；
 *      仅在事件有效 TTL 窗口内向 AI500 候选附加紧凑标签、向 `#21 智能托管` 附 1–2 行极简事实提示、向 Telegram 发去重观察提醒；
 *   3. **防幻觉硬校验（Evidence-Anchored）**：
 *      - 宏观高危数据（CPI/FOMC/非农/PCE 等）与币安官方下架/上新公告 100% 确定性解析（0 LLM、0 幻觉）；
 *      - 突发高危 RSS 快讯可选交由轻量 LLM 做结构化研判，但每条产出必须绑定真实原始标题索引，
 *        且提到的每个币种必须在原文标题/摘要中真实出现并属于币安已知合约池，否则直接拒收计入幻觉拦截统计；
 *   4. **无事 0 噪音**：无活跃事件时 Prompt 附加 0 字符、AI500 附加 0 标签；每条事件带严格 TTL（1–12h），过期自动清零。
 */

import { createHash } from 'node:crypto';
import {
  CORE_MAJOR_SYMBOL_SET,
  fmtBeijingTime,
  normalizeSymbol,
  type EventRadarCategory,
  type EventRadarItem,
  type EventRadarSettings,
  type EventRadarSettingsInput,
  type EventRadarSeverity,
  type EventRadarSnapshot,
  type EventRadarSource,
  type UpcomingMacroEvent,
} from '@aq/shared';

import type { SymbolRegistry } from '../binance/symbols.js';
import type { Vault } from '../crypto/vault.js';
import { LlmClient } from '../llm/client.js';
import { fetchGuarded } from '../llm/http.js';
import { createLogger } from '../logger.js';
import type { TelegramNotifier } from '../services/telegramNotifier.js';
import { aiModels, positions as positionStore, settings, traders as traderStore } from '../store/repositories.js';

const log = createLogger('radar:events');

const SETTINGS_KEY = 'event_radar_config';
const POLL_INTERVAL_MS = 20 * 60_000;
const MACRO_CACHE_TTL_MS = 6 * 3_600_000;
const FETCH_TIMEOUT_MS = 9_000;
const MAX_SEEN_HEADLINES = 500;
const MAX_NOTIFIED_EVENT_IDS = 500;
const MAX_RSS_AGE_MS = 4 * 3_600_000;
const MAX_LLM_BATCH_SIZE = 6;
const PROMPT_SUMMARY_MAX_CHARS = 320;

const FAIRECONOMY_THIS_WEEK_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
const FAIRECONOMY_NEXT_WEEK_URL = 'https://nfs.faireconomy.media/ff_calendar_nextweek.json';
const BINANCE_CMS_URL = (catalogId: number, pageSize = 10): string =>
  `https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&catalogId=${catalogId}&pageNo=1&pageSize=${pageSize}`;
const COINDESK_RSS_URL = 'https://www.coindesk.com/arc/outboundfeeds/rss/';
const COINTELEGRAPH_RSS_URL = 'https://cointelegraph.com/rss';

const DEFAULT_SETTINGS: EventRadarSettings = {
  enabled: true,
  llmTriageEnabled: true,
  llmModelId: null,
  telegramNotifyEnabled: true,
  sources: {
    macroCalendar: true,
    binanceAnnouncements: true,
    cryptoNewsRss: true,
  },
};

export interface EventRadarFetchLike {
  (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
}

export interface EventRadarLlmCaller {
  (systemPrompt: string, userPrompt: string): Promise<{ content: string; modelLabel: string }>;
}

export interface RssHeadline {
  id: string;
  source: 'coindesk_rss' | 'cointelegraph_rss';
  title: string;
  summary: string;
  url: string | null;
  publishedAtMs: number;
}

export interface RawMacroCalendarEntry {
  id: string;
  title: string;
  titleCn: string;
  shortLabel: string;
  eventAtMs: number;
  forecast: string;
  previous: string;
}

/* -------------------------------------------------------------------------- */
/*  Stopwords & Canonical Crypto Name Map (Anti-Hallucination Anchor)          */
/* -------------------------------------------------------------------------- */

/** 英文常见大写缩写，绝不可误判成币种代码。 */
const TICKER_STOPWORDS = new Set([
  'USD', 'USDT', 'USDC', 'FDUSD', 'BUSD', 'TUSD', 'EUR', 'GBP', 'JPY', 'CNY', 'TRY', 'BRL', 'AUD',
  'BTC', 'ETH', // 注意：BTC/ETH 在白名单里，下面单独处理，不进 stopword
  'SPOT', 'PERP', 'PERPS', 'MARGIN', 'CROSS', 'ISOLATED', 'FUTURES', 'CONTRACT', 'CONTRACTS',
  'PAIR', 'PAIRS', 'TRADING', 'REMOVAL', 'DELIST', 'DELISTING', 'NOTICE', 'UPDATE', 'BINANCE',
  'NEW', 'ALL', 'THE', 'FOR', 'AND', 'WITH', 'FROM', 'WILL', 'HAS', 'ARE', 'NOT', 'NOW', 'OUT',
  'ONE', 'TWO', 'TOP', 'MAX', 'MIN', 'PRO', 'VIP', 'API', 'UTC', 'EST', 'CST', 'GMT', 'CPI',
  'PPI', 'PCE', 'GDP', 'FOMC', 'FED', 'SEC', 'CFTC', 'DOJ', 'ETF', 'ETP', 'RWA', 'DAO', 'NFT',
  'DEFI', 'WEB', 'CEO', 'CTO', 'CFO', 'KYC', 'AML', 'APR', 'APY', 'ROI', 'TVL', 'ATH', 'ATL',
  'USA', 'US', 'UK', 'EU', 'HK', 'JP', 'KR', 'SG', 'UAE', 'IMF', 'ECB', 'BOJ', 'HIGH', 'LOW',
  'OPEN', 'CLOSE', 'LONG', 'SHORT', 'BUY', 'SELL', 'NEWS', 'ALERT', 'RISK', 'WARN', 'INFO',
  'COIN', 'TOKEN', 'CRYPTO', 'CHAIN', 'NETWORK', 'PROTOCOL', 'EXCHANGE', 'WALLET', 'BRIDGE',
  'LOAN', 'EARN', 'SIMPLE', 'LAUNCHPOOL', 'HODLER', 'ALPHA', 'LIST', 'LISTING', 'ADD', 'LIVE',
]);
// BTC 与 ETH 是真实核心币种，确保绝不在 stopword 中
TICKER_STOPWORDS.delete('BTC');
TICKER_STOPWORDS.delete('ETH');

/** 高频主流/头部山寨币英文全名 → Base Asset 映射（用于原文证据锚点验证）。 */
const COIN_FULLNAME_TO_BASE: ReadonlyArray<readonly [string, string]> = [
  ['bitcoin', 'BTC'],
  ['ethereum', 'ETH'],
  ['ether', 'ETH'],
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
  ['worldcoin', 'WLD'],
  ['toncoin', 'TON'],
  ['near protocol', 'NEAR'],
  ['sui network', 'SUI'],
  ['shiba inu', '1000SHIB'],
  ['pepecoin', '1000PEPE'],
  ['hyperliquid', 'HYPE'],
  ['stellar', 'XLM'],
  ['hedera', 'HBAR'],
  ['algorand', 'ALGO'],
  ['fantom', 'FTM'],
  ['tron', 'TRX'],
  ['polygon', 'POL'],
  ['render', 'RENDER'],
  ['bittensor', 'TAO'],
  ['ondo finance', 'ONDO'],
  ['ethena', 'ENA'],
  ['pendle', 'PENDLE'],
  ['jupiter', 'JUP'],
  ['pyth network', 'PYTH'],
  ['starknet', 'STRK'],
  ['zksync', 'ZK'],
  ['layerzero', 'ZRO'],
  ['eigenlayer', 'EIGEN'],
];

const BASE_TO_FULLNAMES = new Map<string, string[]>();
for (const [name, base] of COIN_FULLNAME_TO_BASE) {
  const arr = BASE_TO_FULLNAMES.get(base) ?? [];
  arr.push(name);
  BASE_TO_FULLNAMES.set(base, arr);
}

/** 仅跟踪真正能引爆加密高杠杆双向插针的顶级美国宏观数据（过滤普通周度噪音）。 */
const HIGH_IMPACT_MACRO_PATTERNS: ReadonlyArray<{
  re: RegExp;
  titleCn: string;
  shortLabel: string;
}> = [
  { re: /\bcore\s+cpi\b/i, titleCn: '美国核心 CPI 通胀数据', shortLabel: '核心CPI' },
  { re: /\bcpi\b/i, titleCn: '美国 CPI 通胀数据', shortLabel: 'CPI' },
  { re: /\bfomc\b|\bfederal\s+funds\s+rate\b/i, titleCn: '美联储 FOMC 利率决议', shortLabel: 'FOMC议息' },
  { re: /\bfed\s+chair\s+powell\b|\bpowell\s+speaks\b/i, titleCn: '美联储主席鲍威尔讲话', shortLabel: '鲍威尔讲话' },
  { re: /\bnon-?farm\s+(employment|payrolls)\b/i, titleCn: '美国非农就业数据', shortLabel: '非农就业' },
  { re: /\bunemployment\s+rate\b/i, titleCn: '美国失业率', shortLabel: '失业率' },
  { re: /\bcore\s+pce\b/i, titleCn: '美国核心 PCE 物价指数', shortLabel: '核心PCE' },
  { re: /\b(core\s+)?ppi\b/i, titleCn: '美国 PPI 生产者物价', shortLabel: 'PPI' },
  { re: /\b(advance|prelim|final)\s+gdp\b|\bgdp\s+q\/q\b/i, titleCn: '美国 GDP 经济数据', shortLabel: '美国GDP' },
];

/** 高信噪比突发黑天鹅/强事件 RSS 预筛正则（未命中的普通行情分析直接跳过，省 95% Token）。 */
const BREAKING_RSS_FILTER_RE =
  /\b(hack(?:ed|s|er)?|exploit(?:ed|s)?|drain(?:ed|s)?|stolen|breach|depeg(?:ged|s)?|insolven(?:t|cy)|bankrupt(?:cy)?|delist(?:ed|ing|s)?|suspend(?:ed|s|ing)?|halt(?:ed|s|ing)?|outage|sec\s+(?:sues|charges|approves|rejects|delays|lawsuit)|lawsuit|indict(?:ed|ment)|sanction(?:ed|s)?|emergency\s+(?:rate|cut|hike)|tariff(?:s)?|rug\s*pull|major\s+unlock|token\s+unlock|liquidation\s+cascade|etf\s+(?:approved|rejected|outflow|inflow))\b/i;

const DETERMINISTIC_HACK_RE =
  /\b(hack(?:ed)?|exploit(?:ed)?|drain(?:ed)?|stolen|breach|depeg(?:ged)?|insolven(?:t|cy)|bankrupt(?:cy)?|network\s+halt|chain\s+halt|outage|rug\s*pull)\b/i;
const DETERMINISTIC_REG_RE =
  /\b(sec\s+(?:sues|charges|lawsuit)|indict(?:ed|ment)|sanction(?:ed)?|delist(?:ed|ing))\b/i;

function shortHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 12);
}

function clampText(text: string, maxLen: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCharCode(code) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeBaseAsset(raw: string): string | null {
  const up = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!up || up.length < 2 || up.length > 12) return null;
  if (up.endsWith('USDT') && up.length > 4) return up.slice(0, -4);
  if (up.endsWith('USDC') && up.length > 4) return up.slice(0, -4);
  return up;
}

/** 校验某 baseAsset（如 `SOL` 或 `1000PEPE`）是否在原文文本中有逐字证据锚点。 */
export function hasEvidenceForAsset(baseAsset: string, evidenceText: string): boolean {
  const base = baseAsset.toUpperCase();
  const stripped1000 = base.startsWith('1000') && base.length > 4 ? base.slice(4) : base;
  const escaped = stripped1000.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 1. 精确 ticker 词边界匹配（含 `$SOL`、`SOLUSDT`、`(SOL)`）
  const tickerRe = new RegExp(`(?:^|[^A-Z0-9])\\$?${escaped}(?:USDT|USDC|PERP)?(?:$|[^A-Z0-9])`, 'i');
  // 为避免短英文常见词如 "OP"、"IN"、"NEAR" 在小写普通句子里误匹配：
  // 长度 <= 4 且不是常见全大写缩写时，优先要求原文出现大写 ticker 或带 `$`/括号/`USDT`
  if (stripped1000.length <= 4) {
    const strictUpperRe = new RegExp(
      `(?:^|[^A-Za-z0-9])(?:\\$${escaped}|${escaped}(?:USDT|USDC|PERP)?|\\(${escaped}\\))(?:$|[^A-Za-z0-9])`,
    );
    if (strictUpperRe.test(evidenceText)) return true;
  } else if (tickerRe.test(evidenceText)) {
    return true;
  }
  // 2. 权威英文全名匹配（如 "Solana", "Ethereum", "Arbitrum"）
  const names = BASE_TO_FULLNAMES.get(base) ?? BASE_TO_FULLNAMES.get(stripped1000) ?? [];
  const lower = evidenceText.toLowerCase();
  for (const name of names) {
    const nameRe = new RegExp(`(?:^|[^a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`, 'i');
    if (nameRe.test(lower)) return true;
  }
  return false;
}

/** 从文本中确定性抽取属于已知永续合约池的 USDT 符号。 */
export function extractAnchoredSymbols(
  text: string,
  knownBaseToSymbol: ReadonlyMap<string, string>,
): string[] {
  const found = new Set<string>();
  const upperMatches = text.match(/\b\$?[A-Z0-9]{2,12}(?:USDT|USDC)?\b/g) ?? [];
  for (const tok of upperMatches) {
    const clean = tok.replace(/^\$/, '');
    const base = normalizeBaseAsset(clean);
    if (!base || TICKER_STOPWORDS.has(base)) continue;
    const sym = knownBaseToSymbol.get(base) ?? knownBaseToSymbol.get(`1000${base}`);
    if (sym && hasEvidenceForAsset(base, text)) {
      found.add(sym);
    }
  }
  const lower = text.toLowerCase();
  for (const [name, base] of COIN_FULLNAME_TO_BASE) {
    const sym = knownBaseToSymbol.get(base);
    if (!sym) continue;
    const nameRe = new RegExp(`(?:^|[^a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`, 'i');
    if (nameRe.test(lower)) {
      found.add(sym);
    }
  }
  return Array.from(found).slice(0, 6);
}

/* -------------------------------------------------------------------------- */
/*  1. Deterministic Macro Calendar Parser (0 LLM, 0 Hallucination)            */
/* -------------------------------------------------------------------------- */

export function parseFaireconomyMacroEntries(rawJson: string): RawMacroCalendarEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const entries: RawMacroCalendarEntry[] = [];
  const seen = new Set<string>();

  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (String(row.country ?? '').toUpperCase() !== 'USD') continue;
    if (String(row.impact ?? '').toLowerCase() !== 'high') continue;
    const title = String(row.title ?? '').trim();
    const dateStr = String(row.date ?? '').trim();
    const eventAtMs = Date.parse(dateStr);
    if (!title || !Number.isFinite(eventAtMs)) continue;

    const matched = HIGH_IMPACT_MACRO_PATTERNS.find((p) => p.re.test(title));
    if (!matched) continue;

    // 同一时刻多个高危数据（例如非农 + 失业率同在 21:30）保留各自原始记录，后续按时间窗口聚合
    const id = `macro:${shortHash(`${dateStr}|${title}`)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({
      id,
      title,
      titleCn: matched.titleCn,
      shortLabel: matched.shortLabel,
      eventAtMs,
      forecast: String(row.forecast ?? '').trim(),
      previous: String(row.previous ?? '').trim(),
    });
  }

  entries.sort((a, b) => a.eventAtMs - b.eventAtMs);
  return entries;
}

/**
 * 将已缓存的宏观日历条目映射为「当前活跃高危窗事件（T-90m ~ T+30m）」与「未来 24h 预告列表」。
 * 同一公布时刻的多项数据（如 21:30 非农 + 失业率）自动合并为 1 条精炼事件，绝不重复刷屏。
 */
export function buildMacroEventsFromEntries(
  entries: readonly RawMacroCalendarEntry[],
  nowMs: number,
): { activeEvents: EventRadarItem[]; upcomingMacro: UpcomingMacroEvent[] } {
  const upcomingMacro: UpcomingMacroEvent[] = [];
  const activeByTimestamp = new Map<number, RawMacroCalendarEntry[]>();

  for (const e of entries) {
    const diffMs = e.eventAtMs - nowMs;
    const minutesUntil = Math.round(diffMs / 60_000);

    // 未来 24h（含已公布 30m 内）纳入网页预告列表
    if (minutesUntil >= -30 && minutesUntil <= 24 * 60) {
      upcomingMacro.push({
        id: e.id,
        title: e.title,
        titleCn: e.titleCn,
        eventAt: new Date(e.eventAtMs).toISOString(),
        minutesUntil,
        forecast: e.forecast,
        previous: e.previous,
      });
    }

    // 严格仅在公布前 90 分钟 → 公布后 30 分钟激活（其余时段 0 噪音）
    if (diffMs <= 90 * 60_000 && diffMs >= -30 * 60_000) {
      const bucket = activeByTimestamp.get(e.eventAtMs) ?? [];
      bucket.push(e);
      activeByTimestamp.set(e.eventAtMs, bucket);
    }
  }

  const activeEvents: EventRadarItem[] = [];
  for (const [eventAtMs, group] of activeByTimestamp.entries()) {
    const diffMin = Math.round((eventAtMs - nowMs) / 60_000);
    const isCritical = diffMin <= 30 && diffMin >= -10;
    const labels = Array.from(new Set(group.map((g) => g.shortLabel))).slice(0, 3);
    const joinedShort = labels.join('+');
    const bjHm = fmtBeijingTime(eventAtMs, 'hm');
    const timingText =
      diffMin > 0
        ? `${diffMin}m后公布`
        : diffMin === 0
          ? '正在公布'
          : `已公布${Math.abs(diffMin)}m`;
    const forecastNotes = group
      .map((g) =>
        g.forecast || g.previous
          ? `${g.shortLabel}(预${g.forecast || '—'}/前${g.previous || '—'})`
          : g.shortLabel,
      )
      .slice(0, 2)
      .join(' · ');

    activeEvents.push({
      id: `macro:${eventAtMs}:${shortHash(labels.join('|'))}`,
      category: 'macro_calendar',
      severity: isCritical ? 'critical' : 'warn',
      scope: 'macro',
      symbols: [],
      tag: `⚠宏观:${joinedShort}(${timingText})`,
      title: clampText(`${bjHm} ${joinedShort}（${timingText}）`, 42),
      detail: clampText(
        `${forecastNotes} · 高危数据窗口防双向插针（观察参考，不硬拦）`,
        96,
      ),
      source: 'faireconomy',
      evidenceTitle: group.map((g) => g.title).join(' / '),
      evidenceUrl: 'https://www.forexfactory.com/calendar',
      verifiedBy: 'deterministic',
      eventAt: new Date(eventAtMs).toISOString(),
      expiresAt: new Date(eventAtMs + 30 * 60_000).toISOString(),
      detectedAt: new Date(nowMs).toISOString(),
    });
  }

  return { activeEvents, upcomingMacro };
}

/* -------------------------------------------------------------------------- */
/*  2. Deterministic Binance Official Announcements Parser (0 LLM)             */
/* -------------------------------------------------------------------------- */

interface BinanceArticle {
  id: number;
  code: string;
  title: string;
  releaseDate: number;
}

export function parseBinanceCmsArticles(rawJson: string): BinanceArticle[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  const catalogs = (parsed as { data?: { catalogs?: Array<{ articles?: unknown[] }> } })?.data?.catalogs;
  if (!Array.isArray(catalogs)) return [];
  const out: BinanceArticle[] = [];
  for (const cat of catalogs) {
    if (!Array.isArray(cat?.articles)) continue;
    for (const a of cat.articles) {
      if (!a || typeof a !== 'object') continue;
      const rec = a as Record<string, unknown>;
      const id = Number(rec.id);
      const code = String(rec.code ?? '').trim();
      const title = String(rec.title ?? '').trim();
      const releaseDate = Number(rec.releaseDate);
      if (Number.isFinite(id) && title && Number.isFinite(releaseDate) && releaseDate > 0) {
        out.push({ id, code, title, releaseDate });
      }
    }
  }
  return out;
}

export function parseBinanceAnnouncementEvents(
  catalogId: 161 | 48 | 49,
  rawJson: string,
  knownBaseToSymbol: ReadonlyMap<string, string>,
  nowMs: number,
): EventRadarItem[] {
  const articles = parseBinanceCmsArticles(rawJson);
  const items: EventRadarItem[] = [];

  for (const art of articles) {
    const ageMs = nowMs - art.releaseDate;
    if (ageMs < -60_000) continue;

    const url = art.code
      ? `https://www.binance.com/en/support/announcement/detail/${encodeURIComponent(art.code)}`
      : null;

    if (catalogId === 161) {
      // 官方下架公告：12 小时窗口
      const ttlMs = 12 * 3_600_000;
      if (ageMs > ttlMs) continue;
      const isFuturesDelist = /futures|perpetual|usd[sⓈ]-?m|coin-?m|contract/i.test(art.title);
      const symbols = extractAnchoredSymbols(art.title, knownBaseToSymbol);
      // 下架公告即使命中现货币（只要属于我们永续合约池），也是重大风险提示
      if (symbols.length === 0 && !isFuturesDelist) continue;

      const symLabel = symbols.slice(0, 3).map((s) => s.replace(/USDT$/, '')).join('/');
      items.push({
        id: `bn:delist:${art.id}`,
        category: 'exchange_delist',
        severity: isFuturesDelist || symbols.length > 0 ? 'critical' : 'warn',
        scope: symbols.length > 0 ? 'symbol' : 'macro',
        symbols,
        tag: isFuturesDelist ? '🚨合约下架' : '⚠下架风险',
        title: clampText(
          `币安下架公告${symLabel ? `：${symLabel}` : ''}`,
          42,
        ),
        detail: clampText(art.title, 96),
        source: 'binance_cms',
        evidenceTitle: art.title,
        evidenceUrl: url,
        verifiedBy: 'deterministic',
        eventAt: new Date(art.releaseDate).toISOString(),
        expiresAt: new Date(art.releaseDate + ttlMs).toISOString(),
        detectedAt: new Date(nowMs).toISOString(),
      });
      continue;
    }

    if (catalogId === 48) {
      // 官方上新公告：仅关注永续合约/现货新上线（4 小时窗口）
      const ttlMs = 4 * 3_600_000;
      if (ageMs > ttlMs) continue;
      if (!/perpetual|futures|will list|usd[sⓈ]-?m/i.test(art.title)) continue;
      const symbols = extractAnchoredSymbols(art.title, knownBaseToSymbol);
      if (symbols.length === 0) continue;
      const symLabel = symbols.slice(0, 3).map((s) => s.replace(/USDT$/, '')).join('/');
      items.push({
        id: `bn:list:${art.id}`,
        category: 'exchange_listing',
        severity: 'info',
        scope: 'symbol',
        symbols,
        tag: '⚡币安上新',
        title: clampText(`币安上新催化：${symLabel}`, 42),
        detail: clampText(art.title, 96),
        source: 'binance_cms',
        evidenceTitle: art.title,
        evidenceUrl: url,
        verifiedBy: 'deterministic',
        eventAt: new Date(art.releaseDate).toISOString(),
        expiresAt: new Date(art.releaseDate + ttlMs).toISOString(),
        detectedAt: new Date(nowMs).toISOString(),
      });
      continue;
    }

    if (catalogId === 49) {
      // 最新官方公告：仅关注合约杠杆/保证金紧急调整、停服维护、下架
      const ttlMs = 6 * 3_600_000;
      if (ageMs > ttlMs) continue;
      const isUrgent =
        /delist|suspend|maintenance|leverage\s+and\s+margin\s+tiers|settlement\s+frequency|funding\s+rate/i.test(
          art.title,
        );
      if (!isUrgent) continue;
      const symbols = extractAnchoredSymbols(art.title, knownBaseToSymbol);
      const isMaintenance = /maintenance|suspend/i.test(art.title);
      if (symbols.length === 0 && !isMaintenance) continue;
      const symLabel = symbols.slice(0, 3).map((s) => s.replace(/USDT$/, '')).join('/');
      items.push({
        id: `bn:news:${art.id}`,
        category: /delist/i.test(art.title) ? 'exchange_delist' : 'catalyst',
        severity: isMaintenance || /delist/i.test(art.title) ? 'warn' : 'info',
        scope: symbols.length > 0 ? 'symbol' : 'macro',
        symbols,
        tag: isMaintenance ? '⚠交易所维护' : '⚠合约规则调整',
        title: clampText(`币安公告${symLabel ? `：${symLabel}` : ''}`, 42),
        detail: clampText(art.title, 96),
        source: 'binance_cms',
        evidenceTitle: art.title,
        evidenceUrl: url,
        verifiedBy: 'deterministic',
        eventAt: new Date(art.releaseDate).toISOString(),
        expiresAt: new Date(art.releaseDate + ttlMs).toISOString(),
        detectedAt: new Date(nowMs).toISOString(),
      });
    }
  }

  return items;
}

/* -------------------------------------------------------------------------- */
/*  3. Breaking RSS Parser + Evidence-Anchored LLM Triage Gate                 */
/* -------------------------------------------------------------------------- */

export function parseRssHeadlines(
  xml: string,
  source: 'coindesk_rss' | 'cointelegraph_rss',
  nowMs: number,
  maxAgeMs: number = MAX_RSS_AGE_MS,
): RssHeadline[] {
  const out: RssHeadline[] = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;

  while ((match = itemRe.exec(xml)) !== null) {
    const block = match[1] ?? '';
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(block);
    const linkMatch = /<link[^>]*>([\s\S]*?)<\/link>/i.exec(block);
    const pubMatch = /<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i.exec(block);
    const descMatch = /<description[^>]*>([\s\S]*?)<\/description>/i.exec(block);

    const title = decodeXmlEntities(titleMatch?.[1] ?? '');
    if (!title) continue;
    const summary = clampText(decodeXmlEntities(descMatch?.[1] ?? ''), 240);
    const url = decodeXmlEntities(linkMatch?.[1] ?? '') || null;
    const pubMs = pubMatch?.[1] ? Date.parse(decodeXmlEntities(pubMatch[1])) : NaN;
    const publishedAtMs = Number.isFinite(pubMs) ? pubMs : nowMs;
    if (nowMs - publishedAtMs > maxAgeMs || publishedAtMs - nowMs > 10 * 60_000) continue;

    // 高信噪比突发关键词预筛，未命中普通资讯直接跳过
    if (!BREAKING_RSS_FILTER_RE.test(`${title} ${summary}`)) continue;

    out.push({
      id: `${source}:${shortHash(`${title}|${Math.floor(publishedAtMs / 3_600_000)}`)}`,
      source,
      title,
      summary,
      url,
      publishedAtMs,
    });
  }

  out.sort((a, b) => b.publishedAtMs - a.publishedAtMs);
  return out.slice(0, 12);
}

/** 纯规则安全兜底：即使关闭 LLM 或 LLM 宕机，仍能对明确黑客/停机/监管重击产出限时观察事件。 */
export function extractDeterministicNewsEvents(
  headlines: readonly RssHeadline[],
  knownBaseToSymbol: ReadonlyMap<string, string>,
  nowMs: number,
): EventRadarItem[] {
  const items: EventRadarItem[] = [];
  const ttlMs = 3 * 3_600_000;

  for (const h of headlines) {
    const combined = `${h.title} ${h.summary}`;
    const isHack = DETERMINISTIC_HACK_RE.test(h.title);
    const isReg = !isHack && DETERMINISTIC_REG_RE.test(h.title);
    if (!isHack && !isReg) continue;

    const symbols = extractAnchoredSymbols(combined, knownBaseToSymbol);
    if (symbols.length === 0 && !/\b(binance|coinbase|tether|usdt|usdc|sec|fomc|fed)\b/i.test(h.title)) {
      continue;
    }

    const symLabel = symbols.slice(0, 2).map((s) => s.replace(/USDT$/, '')).join('/');
    items.push({
      id: `rss:det:${shortHash(h.id)}`,
      category: isHack ? 'security_hack' : 'regulatory',
      severity: isHack ? 'critical' : 'warn',
      scope: symbols.length > 0 ? 'symbol' : 'macro',
      symbols,
      tag: isHack ? '🚨安全黑天鹅' : '⚠监管事件',
      title: clampText(
        `${isHack ? '突发安全风险' : '监管/合规预警'}${symLabel ? `：${symLabel}` : ''}`,
        42,
      ),
      detail: clampText(h.title, 96),
      source: h.source,
      evidenceTitle: h.title,
      evidenceUrl: h.url,
      verifiedBy: 'deterministic',
      eventAt: new Date(h.publishedAtMs).toISOString(),
      expiresAt: new Date(h.publishedAtMs + ttlMs).toISOString(),
      detectedAt: new Date(nowMs).toISOString(),
    });
  }

  return items;
}

const ALLOWED_LLM_CATEGORIES = new Set<EventRadarCategory>([
  'macro_calendar',
  'exchange_delist',
  'exchange_listing',
  'security_hack',
  'regulatory',
  'catalyst',
]);
const ALLOWED_LLM_SEVERITIES = new Set<EventRadarSeverity>(['critical', 'warn', 'info']);

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;
  try {
    const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * 防幻觉硬验证门（Evidence-Anchored Verification Gate）：
 * 1. 每条 LLM 结论必须通过 `headlineIndex` 绑定到输入批次中的真实原文标题；
 * 2. LLM 输出的每个 `symbol` 必须同时满足：① 在币安已知永续合约池内；② 在该条新闻原文中有逐字/全名锚点；
 *    任何凭空捏造的币种或无效索引直接拒收，并计入 `rejectedHallucinations`。
 */
export function verifyLlmTriageItems(
  rawLlmContent: string,
  batchHeadlines: readonly RssHeadline[],
  knownBaseToSymbol: ReadonlyMap<string, string>,
  nowMs: number,
): { verified: EventRadarItem[]; rejectedHallucinations: number; parseOk: boolean } {
  const parsed = extractJsonObject(rawLlmContent);
  if (!parsed || !Array.isArray(parsed.items)) {
    return { verified: [], rejectedHallucinations: 0, parseOk: false };
  }

  const verified: EventRadarItem[] = [];
  let rejectedHallucinations = 0;

  for (const rawItem of parsed.items) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const rec = rawItem as Record<string, unknown>;
    if (rec.relevant === false) continue;

    if (
      typeof rec.headlineIndex !== 'number' ||
      !Number.isInteger(rec.headlineIndex) ||
      rec.headlineIndex < 0 ||
      rec.headlineIndex >= batchHeadlines.length
    ) {
      rejectedHallucinations += 1;
      continue;
    }
    const idx = rec.headlineIndex;
    const sourceHeadline = batchHeadlines[idx]!;
    const evidenceText = `${sourceHeadline.title} ${sourceHeadline.summary}`;

    const category = String(rec.category ?? '') as EventRadarCategory;
    const severity = String(rec.severity ?? '') as EventRadarSeverity;
    if (!ALLOWED_LLM_CATEGORIES.has(category) || !ALLOWED_LLM_SEVERITIES.has(severity)) {
      rejectedHallucinations += 1;
      continue;
    }

    const rawSymbols = Array.isArray(rec.symbols) ? rec.symbols : [];
    const verifiedSymbols: string[] = [];
    let hadUnanchoredSymbol = false;
    for (const s of rawSymbols) {
      if (typeof s !== 'string') continue;
      const base = normalizeBaseAsset(s);
      if (!base || TICKER_STOPWORDS.has(base)) {
        hadUnanchoredSymbol = true;
        continue;
      }
      const mapped = knownBaseToSymbol.get(base) ?? knownBaseToSymbol.get(`1000${base}`);
      if (!mapped || !hasEvidenceForAsset(base, evidenceText)) {
        hadUnanchoredSymbol = true;
        continue;
      }
      if (!verifiedSymbols.includes(mapped)) verifiedSymbols.push(mapped);
    }

    if (hadUnanchoredSymbol) {
      rejectedHallucinations += 1;
    }

    // 若 LLM 声明这是单币事件（提供了 symbols），但所有币种都被原文证据拒收 → 整条拒收防幻觉！
    if (rawSymbols.length > 0 && verifiedSymbols.length === 0) {
      continue;
    }

    const scope: 'macro' | 'symbol' = verifiedSymbols.length > 0 ? 'symbol' : 'macro';
    // 宏观类仅接受 warn/critical，过滤普通行业水新闻
    if (scope === 'macro' && severity === 'info') continue;

    const rawTtl = Number(rec.ttlHours);
    const ttlHours = Number.isFinite(rawTtl) ? Math.max(1, Math.min(6, rawTtl)) : 3;
    const titleCn = clampText(String(rec.titleCn ?? '').trim(), 42);
    const detailCn = clampText(String(rec.detailCn ?? '').trim(), 96);
    if (!titleCn) continue;

    const tagPrefix =
      category === 'security_hack'
        ? '🚨安全事件'
        : category === 'exchange_delist'
          ? '⚠下架风险'
          : category === 'regulatory'
            ? '⚠监管预警'
            : category === 'macro_calendar'
              ? '⚠宏观突发'
              : '⚡事件催化';

    verified.push({
      id: `rss:llm:${shortHash(sourceHeadline.id)}`,
      category,
      severity,
      scope,
      symbols: verifiedSymbols.slice(0, 4),
      tag: tagPrefix,
      title: titleCn,
      detail: detailCn || clampText(sourceHeadline.title, 96),
      source: sourceHeadline.source,
      evidenceTitle: sourceHeadline.title,
      evidenceUrl: sourceHeadline.url,
      verifiedBy: 'llm_evidence_verified',
      eventAt: new Date(sourceHeadline.publishedAtMs).toISOString(),
      expiresAt: new Date(sourceHeadline.publishedAtMs + ttlHours * 3_600_000).toISOString(),
      detectedAt: new Date(nowMs).toISOString(),
    });
  }

  return { verified, rejectedHallucinations, parseOk: true };
}

const LLM_TRIAGE_SYSTEM_PROMPT = [
  '你是加密永续合约风控事件筛选器（严格事实抽取，宁缺毋滥）。',
  '只筛选真正可能在未来 1–6 小时引发剧烈插针、暴雷或重磅催化的事件（黑客盗币/脱锚/交易所下架停服/重磅监管起诉/突发宏观黑天鹅/重磅 ETF 或币安上新）。',
  '普通行情复盘、价格预测、KOL 观点、项目方营销软文一律标 relevant:false。',
  '硬规则：绝不可臆测原文未提及的币种！必须只输出纯 JSON：',
  '{"items":[{"headlineIndex":0,"relevant":true,"category":"security_hack|exchange_delist|regulatory|macro_calendar|catalyst","severity":"critical|warn|info","symbols":["SOLUSDT"],"titleCn":"<=28字中文标题","detailCn":"<=60字事实摘要","ttlHours":3}]}',
].join('\n');

function buildLlmTriageUserPrompt(headlines: readonly RssHeadline[]): string {
  const rows = headlines.map(
    (h, idx) => `[${idx}] (${h.source}) ${h.title}${h.summary ? ` — ${h.summary.slice(0, 140)}` : ''}`,
  );
  return `请严格基于以下原始标题筛选高危/重磅事件（无重大事件返回 {"items":[]}）：\n${rows.join('\n')}`;
}

/* -------------------------------------------------------------------------- */
/*  EventRadarService                                                          */
/* -------------------------------------------------------------------------- */

const SEVERITY_ORDER: Record<EventRadarSeverity, number> = {
  critical: 0,
  warn: 1,
  info: 2,
};

export interface EventRadarServiceDeps {
  vault: Vault;
  registry?: Pick<SymbolRegistry, 'all'>;
  telegramNotifier?: Pick<TelegramNotifier, 'notifyMarketEvent'> | null;
  fetchImpl?: EventRadarFetchLike;
  llmCaller?: EventRadarLlmCaller;
  nowFn?: () => number;
}

export class EventRadarService {
  private readonly fetchImpl: EventRadarFetchLike;
  private readonly nowFn: () => number;
  private running = false;
  private polling = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;

  private macroEntries: RawMacroCalendarEntry[] = [];
  private macroFetchedAtMs = 0;
  private dynamicEvents = new Map<string, EventRadarItem>();
  private seenHeadlineIds: string[] = [];
  private seenHeadlineSet = new Set<string>();
  private notifiedEventIdQueue: string[] = [];
  private notifiedEventIds = new Set<string>();

  private lastPollAt: string | null = null;
  private lastLlmAt: string | null = null;
  private llmModelLabel: string | null = null;
  private lastError: string | null = null;
  private stats = {
    polls: 0,
    llmCalls: 0,
    llmRejectedHallucinations: 0,
    deterministicCount: 0,
    telegramNotified: 0,
  };

  constructor(private readonly deps: EventRadarServiceDeps) {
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

  getSettings(): EventRadarSettings {
    try {
      const raw = settings.get(SETTINGS_KEY);
      if (!raw) {
        return { ...DEFAULT_SETTINGS, sources: { ...DEFAULT_SETTINGS.sources } };
      }
      const parsed = JSON.parse(raw) as Partial<EventRadarSettings>;
      return {
        enabled: parsed.enabled ?? DEFAULT_SETTINGS.enabled,
        llmTriageEnabled: parsed.llmTriageEnabled ?? DEFAULT_SETTINGS.llmTriageEnabled,
        llmModelId:
          typeof parsed.llmModelId === 'number' && Number.isInteger(parsed.llmModelId) && parsed.llmModelId > 0
            ? parsed.llmModelId
            : null,
        telegramNotifyEnabled: parsed.telegramNotifyEnabled ?? DEFAULT_SETTINGS.telegramNotifyEnabled,
        sources: {
          macroCalendar: parsed.sources?.macroCalendar ?? DEFAULT_SETTINGS.sources.macroCalendar,
          binanceAnnouncements:
            parsed.sources?.binanceAnnouncements ?? DEFAULT_SETTINGS.sources.binanceAnnouncements,
          cryptoNewsRss: parsed.sources?.cryptoNewsRss ?? DEFAULT_SETTINGS.sources.cryptoNewsRss,
        },
      };
    } catch {
      return { ...DEFAULT_SETTINGS, sources: { ...DEFAULT_SETTINGS.sources } };
    }
  }

  saveSettings(input: EventRadarSettingsInput): EventRadarSettings {
    const next: EventRadarSettings = {
      enabled: Boolean(input.enabled),
      llmTriageEnabled: Boolean(input.llmTriageEnabled),
      llmModelId:
        typeof input.llmModelId === 'number' && Number.isInteger(input.llmModelId) && input.llmModelId > 0
          ? input.llmModelId
          : null,
      telegramNotifyEnabled: Boolean(input.telegramNotifyEnabled),
      sources: {
        macroCalendar: Boolean(input.sources?.macroCalendar),
        binanceAnnouncements: Boolean(input.sources?.binanceAnnouncements),
        cryptoNewsRss: Boolean(input.sources?.cryptoNewsRss),
      },
    };
    settings.set(SETTINGS_KEY, JSON.stringify(next));
    return this.getSettings();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    // 启动 5 秒后首轮非阻塞预热，避免抢占交易所连接与机器人恢复窗口
    this.bootTimer = setTimeout(() => {
      this.bootTimer = null;
      void this.pollNow().catch((err) => {
        log.debug(`事件排雷首轮扫描跳过（不影响交易）：${(err as Error).message}`);
      });
    }, 5_000);
    this.bootTimer.unref();
    this.timer = setInterval(() => {
      void this.pollNow().catch((err) => {
        log.debug(`事件排雷定时扫描跳过（不影响交易）：${(err as Error).message}`);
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

  private buildKnownBaseToSymbolMap(): Map<string, string> {
    const map = new Map<string, string>();
    const infos = this.deps.registry?.all() ?? [];
    for (const info of infos) {
      const sym = normalizeSymbol(info.symbol);
      if (!sym || !sym.endsWith('USDT')) continue;
      const base = sym.slice(0, -4);
      map.set(base, sym);
    }
    // 兜底保证主流与常见头部币在单测或无 registry 场景下可识别
    for (const sym of CORE_MAJOR_SYMBOL_SET) {
      const base = sym.slice(0, -4);
      if (!map.has(base)) map.set(base, sym);
    }
    for (const [, base] of COIN_FULLNAME_TO_BASE) {
      if (!map.has(base)) map.set(base, `${base}USDT`);
    }
    return map;
  }

  private async fetchTextWithTimeout(
    url: string,
    extraHeaders?: Record<string, string>,
  ): Promise<string | null> {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    this.abortController?.signal.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; AutoQuantEventRadar/1.0)',
          accept: 'application/json, application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
          ...extraHeaders,
        },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return await res.text();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      this.abortController?.signal.removeEventListener('abort', onParentAbort);
    }
  }

  private rememberHeadline(id: string): void {
    if (this.seenHeadlineSet.has(id)) return;
    this.seenHeadlineSet.add(id);
    this.seenHeadlineIds.push(id);
    while (this.seenHeadlineIds.length > MAX_SEEN_HEADLINES) {
      const oldest = this.seenHeadlineIds.shift();
      if (oldest) this.seenHeadlineSet.delete(oldest);
    }
  }

  private rememberNotifiedEvent(id: string): void {
    if (this.notifiedEventIds.has(id)) return;
    this.notifiedEventIds.add(id);
    this.notifiedEventIdQueue.push(id);
    while (this.notifiedEventIdQueue.length > MAX_NOTIFIED_EVENT_IDS) {
      const oldest = this.notifiedEventIdQueue.shift();
      if (oldest) this.notifiedEventIds.delete(oldest);
    }
  }

  private resolveLlmCaller(cfg: EventRadarSettings): EventRadarLlmCaller | null {
    if (this.deps.llmCaller) return this.deps.llmCaller;
    const allModels = aiModels.list();
    if (allModels.length === 0) return null;
    const chosen =
      (cfg.llmModelId !== null ? allModels.find((m) => m.id === cfg.llmModelId) : undefined) ??
      allModels.find((m) => /flash|mini|lite|fast|haiku|chat/i.test(`${m.label} ${m.model}`)) ??
      allModels[0];
    if (!chosen) return null;

    const rawRow = aiModels.getWithSecret(chosen.id);
    const apiKey = this.deps.vault.decryptOptional(rawRow?.api_key_enc ?? '');
    if (!apiKey && chosen.provider !== 'custom') return null;

    const modelLabel = `${chosen.label} (${chosen.model})`;
    return async (systemPrompt, userPrompt) => {
      const client = new LlmClient({
        provider: chosen.provider,
        model: chosen.model,
        apiKey,
        baseUrl: chosen.baseUrl || undefined,
        temperature: 0.1,
        maxTokens: 1200,
        timeoutSeconds: 20,
        maxRetries: 0,
      });
      const res = await client.chat([
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ]);
      return { content: res.text, modelLabel };
    };
  }

  private upsertDynamicEvent(item: EventRadarItem, nowMs: number): void {
    const expMs = Date.parse(item.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) return;
    this.dynamicEvents.set(item.id, item);
  }

  private pruneExpired(nowMs: number): void {
    for (const [id, item] of this.dynamicEvents.entries()) {
      const expMs = Date.parse(item.expiresAt);
      if (!Number.isFinite(expMs) || expMs <= nowMs) {
        this.dynamicEvents.delete(id);
      }
    }
  }

  private getHeldSymbolSet(): Set<string> {
    const held = new Set<string>();
    try {
      for (const t of traderStore.list()) {
        for (const p of positionStore.open(t.id)) {
          const sym = normalizeSymbol(p.symbol);
          if (sym) held.add(sym);
        }
      }
    } catch {
      /* 单测或未初始化表时安全忽略 */
    }
    return held;
  }

  private maybeDispatchTelegramAlerts(events: readonly EventRadarItem[], cfg: EventRadarSettings): void {
    if (!cfg.enabled || !cfg.telegramNotifyEnabled || !this.deps.telegramNotifier) return;
    const heldSymbols = this.getHeldSymbolSet();

    for (const ev of events) {
      if (this.notifiedEventIds.has(ev.id)) continue;
      // 严格克制推送：只推高危宏观倒计时（T-30m）、币安下架公告、或命中持仓/主流币的 critical 安全/黑天鹅事件
      const hitsHeldOrMajor = ev.symbols.some(
        (s) => heldSymbols.has(s) || CORE_MAJOR_SYMBOL_SET.has(s),
      );
      const shouldPush =
        (ev.category === 'macro_calendar' && ev.severity === 'critical') ||
        (ev.category === 'exchange_delist' && ev.severity === 'critical') ||
        (ev.severity === 'critical' && (ev.scope === 'macro' || hitsHeldOrMajor));

      if (!shouldPush) continue;
      this.rememberNotifiedEvent(ev.id);
      const queued = this.deps.telegramNotifier.notifyMarketEvent(ev);
      if (queued) {
        this.stats.telegramNotified += 1;
      }
    }
  }

  /** 执行一次完整后台扫描（支持手动触发与定时调用，内部防重入、永不抛穿）。 */
  async pollNow(options?: { forceMacroRefresh?: boolean }): Promise<EventRadarSnapshot> {
    const nowMs = this.nowFn();
    const cfg = this.getSettings();
    this.pruneExpired(nowMs);
    if (!cfg.enabled) {
      return this.getSnapshot(nowMs);
    }
    if (this.polling) {
      return this.getSnapshot(nowMs);
    }

    this.polling = true;
    this.abortController = new AbortController();
    const errors: string[] = [];

    try {
      const knownBaseToSymbol = this.buildKnownBaseToSymbolMap();

      // 1. 宏观经济日历（每 6h 刷新一次，纯 JSON 确定性解析，0 LLM）
      if (
        cfg.sources.macroCalendar &&
        (options?.forceMacroRefresh ||
          this.macroFetchedAtMs === 0 ||
          nowMs - this.macroFetchedAtMs >= MACRO_CACHE_TTL_MS)
      ) {
        const thisWeekRaw = await this.fetchTextWithTimeout(FAIRECONOMY_THIS_WEEK_URL);
        if (thisWeekRaw) {
          const merged = [...parseFaireconomyMacroEntries(thisWeekRaw)];
          // 周五–周日一并预拉下周日历，避免跨周盲区
          const utcDay = new Date(nowMs).getUTCDay();
          if (utcDay === 5 || utcDay === 6 || utcDay === 0) {
            const nextWeekRaw = await this.fetchTextWithTimeout(FAIRECONOMY_NEXT_WEEK_URL);
            if (nextWeekRaw) {
              const seenIds = new Set(merged.map((e) => e.id));
              for (const item of parseFaireconomyMacroEntries(nextWeekRaw)) {
                if (!seenIds.has(item.id)) merged.push(item);
              }
            }
          }
          merged.sort((a, b) => a.eventAtMs - b.eventAtMs);
          this.macroEntries = merged;
          this.macroFetchedAtMs = nowMs;
        } else {
          errors.push('宏观日历暂不可达');
        }
      }

      // 2. 币安官方公告（下架 161 + 上新 48 + 重要公告 49，纯确定性解析，0 LLM）
      if (cfg.sources.binanceAnnouncements) {
        const catalogs: Array<161 | 48 | 49> = [161, 48, 49];
        const results = await Promise.all(
          catalogs.map(async (catId) => ({
            catId,
            raw: await this.fetchTextWithTimeout(BINANCE_CMS_URL(catId, 10)),
          })),
        );
        let anyBnOk = false;
        for (const { catId, raw } of results) {
          if (!raw) continue;
          anyBnOk = true;
          const parsed = parseBinanceAnnouncementEvents(catId, raw, knownBaseToSymbol, nowMs);
          for (const ev of parsed) {
            this.upsertDynamicEvent(ev, nowMs);
            this.stats.deterministicCount += 1;
          }
        }
        if (!anyBnOk) errors.push('币安公告暂不可达');
      }

      // 3. 突发黑天鹅 RSS（CoinDesk + Cointelegraph）+ 可选原文证据锚定 LLM 研判
      if (cfg.sources.cryptoNewsRss) {
        const [cdXml, ctXml] = await Promise.all([
          this.fetchTextWithTimeout(COINDESK_RSS_URL),
          this.fetchTextWithTimeout(COINTELEGRAPH_RSS_URL),
        ]);
        const headlines: RssHeadline[] = [];
        if (cdXml) headlines.push(...parseRssHeadlines(cdXml, 'coindesk_rss', nowMs));
        if (ctXml) headlines.push(...parseRssHeadlines(ctXml, 'cointelegraph_rss', nowMs));
        if (!cdXml && !ctXml) errors.push('加密快讯 RSS 暂不可达');

        const unseen = headlines.filter((h) => !this.seenHeadlineSet.has(h.id)).slice(0, MAX_LLM_BATCH_SIZE);
        if (unseen.length > 0) {
          let llmHandled = false;
          if (cfg.llmTriageEnabled) {
            const caller = this.resolveLlmCaller(cfg);
            if (caller) {
              try {
                this.stats.llmCalls += 1;
                const llmRes = await caller(LLM_TRIAGE_SYSTEM_PROMPT, buildLlmTriageUserPrompt(unseen));
                this.lastLlmAt = new Date(nowMs).toISOString();
                this.llmModelLabel = llmRes.modelLabel;
                const { verified, rejectedHallucinations, parseOk } = verifyLlmTriageItems(
                  llmRes.content,
                  unseen,
                  knownBaseToSymbol,
                  nowMs,
                );
                this.stats.llmRejectedHallucinations += rejectedHallucinations;
                if (parseOk) {
                  for (const ev of verified) {
                    this.upsertDynamicEvent(ev, nowMs);
                  }
                  llmHandled = true;
                } else {
                  errors.push('LLM 研判输出非合法 JSON/疑似截断，已降级确定性规则');
                }
              } catch (err) {
                // Fail-Open：LLM 异常绝不抛穿，静默退回确定性规则兜底
                errors.push(`LLM 研判降级：${clampText((err as Error).message, 60)}`);
              }
            }
          }

          if (!llmHandled) {
            const detEvents = extractDeterministicNewsEvents(unseen, knownBaseToSymbol, nowMs);
            for (const ev of detEvents) {
              this.upsertDynamicEvent(ev, nowMs);
              this.stats.deterministicCount += 1;
            }
          }

          for (const h of unseen) {
            this.rememberHeadline(h.id);
          }
        }
      }

      this.stats.polls += 1;
      this.lastPollAt = new Date(nowMs).toISOString();
      this.lastError = errors.length > 0 ? errors.join('；') : null;

      const active = this.getActiveEvents(nowMs);
      this.maybeDispatchTelegramAlerts(active, cfg);
      if (active.length > 0) {
        log.info(
          `事件排雷当前活跃 ${active.length} 条（观察模式）：${active.slice(0, 3).map((e) => e.title).join(' ｜ ')}`,
        );
      }
    } catch (err) {
      this.lastError = clampText((err as Error).message, 120);
      log.debug(`事件排雷扫描异常（已隔离降级）：${this.lastError}`);
    } finally {
      this.polling = false;
      this.abortController = null;
    }

    return this.getSnapshot(this.nowFn());
  }

  /** 零延迟内存读取当前所有未过期事件（开关关闭时恒返回空数组）。 */
  getActiveEvents(nowMs: number = this.nowFn()): EventRadarItem[] {
    const cfg = this.getSettings();
    if (!cfg.enabled) return [];
    this.pruneExpired(nowMs);
    const { activeEvents: macroActive } = cfg.sources.macroCalendar
      ? buildMacroEventsFromEntries(this.macroEntries, nowMs)
      : { activeEvents: [] };

    const merged = [...macroActive, ...this.dynamicEvents.values()].filter((e) => {
      const exp = Date.parse(e.expiresAt);
      return Number.isFinite(exp) && exp > nowMs;
    });
    merged.sort(
      (a, b) =>
        SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
        Date.parse(b.eventAt) - Date.parse(a.eventAt),
    );
    return merged;
  }

  /** 零延迟查询单个合约当前活跃排雷标签（供 AI500 雷达快照附挂；无事返回空数组）。 */
  getSymbolEventTags(symbol: string, nowMs: number = this.nowFn()): string[] {
    const norm = normalizeSymbol(symbol);
    if (!norm) return [];
    const active = this.getActiveEvents(nowMs);
    if (active.length === 0) return [];
    const tags: string[] = [];
    for (const ev of active) {
      if (ev.scope === 'symbol' && ev.symbols.includes(norm)) {
        if (!tags.includes(ev.tag)) tags.push(ev.tag);
      }
      if (tags.length >= 2) break;
    }
    return tags;
  }

  /**
   * 为 `#21 智能托管` 构造极简外部事件上下文：
   * - **无活跃事件时返回 `null`（0 字符，绝不给模型加任何噪音）**；
   * - 有活跃宏观事件或命中当前持仓/候选标的时，仅返回 1 行 ≤ 320 字符的客观事实摘要 + 逐标的紧凑标签。
   */
  buildPromptEventContext(
    relevantSymbols: readonly string[],
    nowMs: number = this.nowFn(),
  ): { summaryLine: string; perSymbolTag: Map<string, string> } | null {
    const active = this.getActiveEvents(nowMs);
    if (active.length === 0) return null;

    const relSet = new Set(relevantSymbols.map((s) => normalizeSymbol(s)).filter(Boolean));
    const perSymbolTag = new Map<string, string>();
    const headlineBits: string[] = [];

    for (const ev of active) {
      if (ev.scope === 'symbol') {
        const hitSyms = ev.symbols.filter((s) => relSet.has(s));
        if (hitSyms.length === 0) continue;
        for (const s of hitSyms) {
          if (!perSymbolTag.has(s)) {
            perSymbolTag.set(s, `${ev.tag}:${clampText(ev.title, 18)}`);
          }
        }
        const icon = ev.severity === 'critical' ? '🚨' : ev.severity === 'warn' ? '⚠️' : '⚡';
        headlineBits.push(`${icon} [${hitSyms.map((s) => s.replace(/USDT$/, '')).join('/')}] ${ev.title}`);
      } else {
        const icon = ev.severity === 'critical' ? '🚨' : '⚠️';
        headlineBits.push(`${icon} ${ev.title}`);
      }
      if (headlineBits.length >= 3) break;
    }

    if (headlineBits.length === 0) return null;
    const summaryLine = clampText(headlineBits.join('；'), PROMPT_SUMMARY_MAX_CHARS);
    return { summaryLine, perSymbolTag };
  }

  getSnapshot(nowMs: number = this.nowFn()): EventRadarSnapshot {
    const cfg = this.getSettings();
    const { upcomingMacro } = cfg.sources.macroCalendar
      ? buildMacroEventsFromEntries(this.macroEntries, nowMs)
      : { upcomingMacro: [] };
    return {
      mode: 'observe_only',
      settings: cfg,
      activeEvents: this.getActiveEvents(nowMs),
      upcomingMacro: upcomingMacro.slice(0, 8),
      status: {
        running: this.running,
        lastPollAt: this.lastPollAt,
        lastLlmAt: this.lastLlmAt,
        llmModelLabel: this.llmModelLabel,
        lastError: this.lastError,
        stats: { ...this.stats },
      },
    };
  }
}

/* -------------------------------------------------------------------------- */
/*  Process-Wide Shared Singleton                                              */
/* -------------------------------------------------------------------------- */

let sharedEventRadar: EventRadarService | null = null;

export function initSharedEventRadar(deps: EventRadarServiceDeps): EventRadarService {
  sharedEventRadar = new EventRadarService(deps);
  return sharedEventRadar;
}

export function getSharedEventRadar(): EventRadarService | null {
  return sharedEventRadar;
}

export async function stopSharedEventRadar(): Promise<void> {
  if (sharedEventRadar) {
    await sharedEventRadar.stop();
    sharedEventRadar = null;
  }
}
