/**
 * 智能托管 2.0 历史 K 线 CLI 回测沙箱脚本（`scripts/backtest-managed.ts`）
 *
 * 功能：
 *   1. 自动分页拉取 Binance Futures 公开 `/fapi/v1/klines`（无需 API Key）；
 *   2. 将历史 K 线缓存至 `.dsh/cache/klines/`（已 gitignored），二次运行秒级完成；
 *   3. 调用零前视偏差回放引擎 `compareReplayProfiles`，并排对比旧保守 vs 新平衡 vs 新进取
 *      vs AI500 全档位单调性审计，并打印清晰中文对比报表。
 *
 * 用法示例：
 *   npx tsx scripts/backtest-managed.ts --days 30 --symbols BTCUSDT,ETHUSDT,SOLUSDT,XMRUSDT,ZECUSDT --equity 50
 *   npx tsx scripts/backtest-managed.ts --days 60 --equity 100 --no-cache
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Kline } from '@aq/shared';

import {
  buildDefaultReplayProfiles,
  compareReplayProfiles,
  formatReplayComparisonTable,
  type ReplayDataset,
  type ReplaySymbolSeries,
} from '../packages/server/src/backtest/managedReplay.js';

/* -------------------------------------------------------------------------- */
/*  CLI Argument Parsing                                                       */
/* -------------------------------------------------------------------------- */

interface CliOptions {
  days: number;
  symbols: string[];
  equity: number;
  noCache: boolean;
  help: boolean;
}

const DEFAULT_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XMRUSDT', 'ZECUSDT'];
const BINANCE_FAPI_BASE = 'https://fapi.binance.com';
const MAX_KLINES_PER_PAGE = 1500;
const FIFTEEN_MIN_MS = 15 * 60_000;
const FOUR_HOUR_MS = 4 * 3_600_000;
const WARMUP_15M_BARS = 96;
const WARMUP_4H_BARS = 60;

function printUsage(): void {
  console.log(`
智能托管 2.0 历史 K 线零前视回测沙箱

用法:
  npx tsx scripts/backtest-managed.ts [选项]

选项:
  --days <7..90>       回测天数（默认 30，范围 7–90）
  --symbols <CSV>      逗号分隔合约列表（默认 BTCUSDT,ETHUSDT,SOLUSDT,XMRUSDT,ZECUSDT）
  --equity <USDT>      起始账户净值（默认 50）
  --no-cache           跳过 .dsh/cache/klines/ 本地缓存并重新从 Binance 拉取
  -h, --help           显示帮助信息
`.trim());
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let days = 30;
  let symbols = [...DEFAULT_SYMBOLS];
  let equity = 50;
  let noCache = false;
  let help = false;

  const readNext = (i: number, flag: string): string => {
    const val = argv[i + 1];
    if (!val || val.startsWith('-')) {
      throw new Error(`参数 ${flag} 缺少值`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--no-cache') {
      noCache = true;
      continue;
    }
    if (arg === '--days' || arg.startsWith('--days=')) {
      const raw = arg.includes('=') ? arg.slice('--days='.length) : readNext(i++, '--days');
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed < 7 || parsed > 90) {
        throw new Error(`--days 必须在 7–90 之间，收到: ${raw}`);
      }
      days = Math.round(parsed);
      continue;
    }
    if (arg === '--symbols' || arg.startsWith('--symbols=')) {
      const raw = arg.includes('=') ? arg.slice('--symbols='.length) : readNext(i++, '--symbols');
      const list = raw
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter((s) => s.length > 0);
      if (list.length === 0) {
        throw new Error('--symbols 至少需要一个合约标的');
      }
      symbols = [...new Set(list)];
      continue;
    }
    if (arg === '--equity' || arg.startsWith('--equity=')) {
      const raw = arg.includes('=') ? arg.slice('--equity='.length) : readNext(i++, '--equity');
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`--equity 必须大于 0，收到: ${raw}`);
      }
      equity = parsed;
      continue;
    }
    throw new Error(`未知参数: ${arg}（使用 --help 查看用法）`);
  }

  return { days, symbols, equity, noCache, help };
}

/* -------------------------------------------------------------------------- */
/*  Binance Public Futures Klines Paginated Fetcher + Local Cache              */
/* -------------------------------------------------------------------------- */

type BinanceKlineRow = [
  number,
  string,
  string,
  string,
  string,
  string,
  number,
  string,
  number,
  string,
  string,
  string,
];

function parseBinanceKlineRow(row: BinanceKlineRow): Kline {
  return {
    openTime: row[0],
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]),
    closeTime: row[6],
    quoteVolume: Number(row[7]),
    trades: row[8],
    takerBuyBase: Number(row[9]),
    takerBuyQuote: Number(row[10]),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJsonWithRetry<T>(url: string, maxRetries = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 429 || res.status === 418 || res.status >= 500) {
        const text = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Binance API 错误 HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      return (await res.json()) as T;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await sleep(300 * attempt);
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function fetchPaginatedKlines(
  symbol: string,
  interval: '15m' | '4h',
  startTimeMs: number,
  endTimeMs: number,
): Promise<Kline[]> {
  const stepMs = interval === '15m' ? FIFTEEN_MIN_MS : FOUR_HOUR_MS;
  const byOpenTime = new Map<number, Kline>();
  let cursor = startTimeMs;
  const nowMs = Date.now();

  while (cursor < endTimeMs) {
    const url =
      `${BINANCE_FAPI_BASE}/fapi/v1/klines` +
      `?symbol=${encodeURIComponent(symbol)}` +
      `&interval=${interval}` +
      `&startTime=${cursor}` +
      `&endTime=${endTimeMs}` +
      `&limit=${MAX_KLINES_PER_PAGE}`;

    const rows = await fetchJsonWithRetry<BinanceKlineRow[]>(url);
    if (!Array.isArray(rows) || rows.length === 0) break;

    let maxOpen = cursor;
    for (const row of rows) {
      const k = parseBinanceKlineRow(row);
      if (k.closeTime < nowMs && Number.isFinite(k.close) && k.close > 0) {
        byOpenTime.set(k.openTime, k);
      }
      if (k.openTime > maxOpen) maxOpen = k.openTime;
    }

    if (rows.length < MAX_KLINES_PER_PAGE) break;
    const nextCursor = maxOpen + stepMs;
    if (nextCursor <= cursor) break;
    cursor = nextCursor;
    await sleep(120);
  }

  return [...byOpenTime.values()].sort((a, b) => a.openTime - b.openTime);
}

interface CachePayload {
  symbol: string;
  interval: '15m' | '4h';
  days: number;
  fetchedAt: string;
  klines: Kline[];
}

function repoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..');
}

async function loadOrFetchKlines(params: {
  cacheDir: string;
  symbol: string;
  interval: '15m' | '4h';
  days: number;
  startTimeMs: number;
  endTimeMs: number;
  noCache: boolean;
}): Promise<{ klines: Kline[]; fromCache: boolean }> {
  const dayKey = new Date(params.endTimeMs).toISOString().slice(0, 10);
  const cachePath = join(
    params.cacheDir,
    `${params.symbol}_${params.interval}_${params.days}d_${dayKey}.json`,
  );

  if (!params.noCache) {
    try {
      const raw = readFileSync(cachePath, 'utf8');
      const parsed = JSON.parse(raw) as CachePayload;
      if (Array.isArray(parsed.klines) && parsed.klines.length > 0) {
        return { klines: parsed.klines, fromCache: true };
      }
    } catch {
      /* 缓存未命中，回退到远端拉取。 */
    }
  }

  const klines = await fetchPaginatedKlines(
    params.symbol,
    params.interval,
    params.startTimeMs,
    params.endTimeMs,
  );
  mkdirSync(params.cacheDir, { recursive: true });
  const payload: CachePayload = {
    symbol: params.symbol,
    interval: params.interval,
    days: params.days,
    fetchedAt: new Date().toISOString(),
    klines,
  };
  writeFileSync(cachePath, JSON.stringify(payload), 'utf8');
  return { klines, fromCache: false };
}

/* -------------------------------------------------------------------------- */
/*  Main Entrypoint                                                            */
/* -------------------------------------------------------------------------- */

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const cacheDir = join(repoRoot(), '.dsh', 'cache', 'klines');
  // 对齐到最近一根已收盘的 15m 边界，保证同日缓存一致且不含未收盘 K 线
  const nowAligned = Math.floor(Date.now() / FIFTEEN_MIN_MS) * FIFTEEN_MIN_MS - 1;
  const endTimeMs = nowAligned;
  const windowStartMs = endTimeMs - opts.days * 86_400_000;
  const start15mMs = windowStartMs - WARMUP_15M_BARS * FIFTEEN_MIN_MS;
  const start4hMs = windowStartMs - WARMUP_4H_BARS * FOUR_HOUR_MS;

  console.log(
    `[backtest] 准备数据：${opts.days} 天 | 标的=${opts.symbols.join(',')} | 初始净值=$${opts.equity} | 缓存=${opts.noCache ? '关闭' : cacheDir}`,
  );

  const seriesList: ReplaySymbolSeries[] = [];
  for (const symbol of opts.symbols) {
    const [r15, r4h] = await Promise.all([
      loadOrFetchKlines({
        cacheDir,
        symbol,
        interval: '15m',
        days: opts.days,
        startTimeMs: start15mMs,
        endTimeMs,
        noCache: opts.noCache,
      }),
      loadOrFetchKlines({
        cacheDir,
        symbol,
        interval: '4h',
        days: opts.days,
        startTimeMs: start4hMs,
        endTimeMs,
        noCache: opts.noCache,
      }),
    ]);

    console.log(
      `  · ${symbol}: 15m=${r15.klines.length}根(${r15.fromCache ? 'cache' : 'live'}), 4h=${r4h.klines.length}根(${r4h.fromCache ? 'cache' : 'live'})`,
    );
    if (r15.klines.length < WARMUP_15M_BARS + 4) {
      console.warn(`  ! 警告：${symbol} 15m K 线不足（${r15.klines.length} 根），可能无法触发开仓。`);
    }
    seriesList.push({
      symbol,
      klines15m: r15.klines,
      klines4h: r4h.klines,
    });
  }

  const dataset: ReplayDataset = {
    label: `Binance USDⓈ-M ${opts.days}d (${opts.symbols.length} symbols, 起始 $${opts.equity})`,
    symbols: seriesList,
  };

  const profiles = buildDefaultReplayProfiles(opts.equity);
  const t0 = Date.now();
  const comparison = compareReplayProfiles(dataset, profiles);
  const elapsedMs = Date.now() - t0;

  console.log('');
  console.log(formatReplayComparisonTable(comparison));
  console.log('');
  console.log(`[backtest] 回放完成（耗时 ${elapsedMs}ms，零 LLM 成本，严格零前视偏差）`);
}

main().catch((err) => {
  console.error(`[backtest] 执行失败: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
