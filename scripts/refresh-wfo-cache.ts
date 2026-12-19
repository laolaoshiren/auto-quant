/**
 * 纯公共 Binance Futures K 线与资金费率缓存增量补拉脚本（`scripts/refresh-wfo-cache.ts`）
 *
 * - 零 API Key，仅访问公开 `/fapi/v1/klines` 与 `/fapi/v1/fundingRate`；
 * - 复用源缓存目录（默认 `.local/cache/klines_90d_20261216/`）中的标的集合与既有历史；
 * - 增量拉取至目标截止日期（默认 `2026-12-19`）并原子写入输出目录（默认 `.local/cache/klines_90d_20261219/`）；
 * - 严格分页限速与 429/-1003 退避重试，绝不覆盖源缓存目录、绝不伪造数据。
 *
 * 用法示例：
 *   npx.cmd tsx scripts/refresh-wfo-cache.ts
 *   npx.cmd tsx scripts/refresh-wfo-cache.ts --source-dir <src> --out-dir <out> --target-end 2026-12-19
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Kline } from '@aq/shared';

interface FundingPoint {
  fundingTime: number;
  fundingRate: number;
}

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

interface CliOptions {
  sourceDir: string;
  outDir: string;
  targetEndMs: number;
  pageDelayMs: number;
  symbolDelayMs: number;
  help: boolean;
}

const BINANCE_FAPI_BASE = 'https://fapi.binance.com';
const MAX_KLINES_PER_PAGE = 1500;
const MAX_FUNDING_PER_PAGE = 1000;
const FIFTEEN_MIN_MS = 15 * 60_000;
const FOUR_HOUR_MS = 4 * 3_600_000;

function repoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..');
}

function printUsage(): void {
  console.log(`
WFO 90d 公共行情缓存增量补拉脚本（零 API Key）

用法:
  npx.cmd tsx scripts/refresh-wfo-cache.ts [选项]

选项:
  --source-dir <path>     源缓存目录（默认 .local/cache/klines_90d_20261216）
  --out-dir <path>        输出缓存目录（默认 .local/cache/klines_90d_20261219）
  --target-end <ISO/日期> 目标截止时间（UTC，默认 2026-12-19T23:59:59Z，自动截断至当前已收盘边界）
  --page-delay-ms <ms>    分页请求间隔（默认 150ms，防触发 -1003）
  --symbol-delay-ms <ms>  标的间请求间隔（默认 120ms）
  -h, --help              显示帮助
`.trim());
}

function parseTargetEndMs(raw: string): number {
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T23:59:59.999Z` : raw;
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    throw new Error(`无效的 --target-end 时间：${raw}`);
  }
  return parsed;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  const root = repoRoot();
  let sourceDir = join(root, '.local', 'cache', 'klines_90d_20261216');
  let outDir = join(root, '.local', 'cache', 'klines_90d_20261219');
  let targetEndMs = parseTargetEndMs('2026-12-19');
  let pageDelayMs = 150;
  let symbolDelayMs = 120;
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
    if (arg === '--source-dir' || arg.startsWith('--source-dir=')) {
      sourceDir = resolve(arg.includes('=') ? arg.slice('--source-dir='.length) : readNext(i++, '--source-dir'));
      continue;
    }
    if (arg === '--out-dir' || arg.startsWith('--out-dir=')) {
      outDir = resolve(arg.includes('=') ? arg.slice('--out-dir='.length) : readNext(i++, '--out-dir'));
      continue;
    }
    if (arg === '--target-end' || arg.startsWith('--target-end=')) {
      const raw = arg.includes('=') ? arg.slice('--target-end='.length) : readNext(i++, '--target-end');
      targetEndMs = parseTargetEndMs(raw);
      continue;
    }
    if (arg === '--page-delay-ms' || arg.startsWith('--page-delay-ms=')) {
      const raw = arg.includes('=') ? arg.slice('--page-delay-ms='.length) : readNext(i++, '--page-delay-ms');
      pageDelayMs = Math.max(0, Math.round(Number(raw)));
      if (!Number.isFinite(pageDelayMs)) throw new Error(`无效的 --page-delay-ms：${raw}`);
      continue;
    }
    if (arg === '--symbol-delay-ms' || arg.startsWith('--symbol-delay-ms=')) {
      const raw = arg.includes('=') ? arg.slice('--symbol-delay-ms='.length) : readNext(i++, '--symbol-delay-ms');
      symbolDelayMs = Math.max(0, Math.round(Number(raw)));
      if (!Number.isFinite(symbolDelayMs)) throw new Error(`无效的 --symbol-delay-ms：${raw}`);
      continue;
    }
    throw new Error(`未知参数: ${arg}（使用 --help 查看用法）`);
  }

  // 对齐到已收盘 15m 边界且不超过当前时间
  const nowAligned = Math.floor(Date.now() / FIFTEEN_MIN_MS) * FIFTEEN_MIN_MS - 1;
  targetEndMs = Math.min(targetEndMs, nowAligned);

  return { sourceDir, outDir, targetEndMs, pageDelayMs, symbolDelayMs, help };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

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

async function fetchJsonWithRetry<T>(url: string, maxRetries = 4): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 429 || res.status === 418 || res.status >= 500) {
        const retryAfterSec = Number(res.headers.get('retry-after') ?? 0);
        const body = await res.text().catch(() => '');
        const waitMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(30_000, retryAfterSec * 1000)
            : res.status === 429 || res.status === 418
              ? Math.min(20_000, 1500 * attempt * attempt)
              : 400 * attempt;
        if (attempt < maxRetries) {
          await sleep(waitMs);
          continue;
        }
        throw new Error(`HTTP ${res.status}: ${body.slice(0, 180)}`);
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Binance API HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
      return (await res.json()) as T;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await sleep(500 * attempt);
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function readJsonArray<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  if (Array.isArray(parsed)) return parsed as T[];
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as { klines?: unknown; items?: unknown };
    if (Array.isArray(obj.klines)) return obj.klines as T[];
    if (Array.isArray(obj.items)) return obj.items as T[];
  }
  return [];
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

async function fetchIncrementalKlines(params: {
  symbol: string;
  interval: '15m' | '4h';
  existing: readonly Kline[];
  targetEndMs: number;
  pageDelayMs: number;
}): Promise<{ items: Kline[]; added: number }> {
  const stepMs = params.interval === '15m' ? FIFTEEN_MIN_MS : FOUR_HOUR_MS;
  const byOpen = new Map<number, Kline>();
  let maxExistingOpen = -1;
  for (const k of params.existing) {
    if (k && Number.isFinite(k.openTime) && Number.isFinite(k.close) && k.close > 0) {
      byOpen.set(k.openTime, k);
      if (k.openTime > maxExistingOpen) maxExistingOpen = k.openTime;
    }
  }
  const initialSize = byOpen.size;
  const startCursor =
    maxExistingOpen >= 0 ? maxExistingOpen + stepMs : params.targetEndMs - 90 * 86_400_000;
  let cursor = startCursor;

  while (cursor < params.targetEndMs) {
    const url =
      `${BINANCE_FAPI_BASE}/fapi/v1/klines` +
      `?symbol=${encodeURIComponent(params.symbol)}` +
      `&interval=${params.interval}` +
      `&startTime=${cursor}` +
      `&endTime=${params.targetEndMs}` +
      `&limit=${MAX_KLINES_PER_PAGE}`;
    const rows = await fetchJsonWithRetry<BinanceKlineRow[]>(url);
    if (!Array.isArray(rows) || rows.length === 0) break;

    let maxOpen = cursor;
    for (const row of rows) {
      const k = parseBinanceKlineRow(row);
      if (k.closeTime <= params.targetEndMs && Number.isFinite(k.close) && k.close > 0) {
        byOpen.set(k.openTime, k);
      }
      if (k.openTime > maxOpen) maxOpen = k.openTime;
    }

    if (rows.length < MAX_KLINES_PER_PAGE) break;
    const nextCursor = maxOpen + stepMs;
    if (nextCursor <= cursor) break;
    cursor = nextCursor;
    if (params.pageDelayMs > 0) await sleep(params.pageDelayMs);
  }

  const items = [...byOpen.values()].sort((a, b) => a.openTime - b.openTime);
  return { items, added: Math.max(0, items.length - initialSize) };
}

async function fetchIncrementalFunding(params: {
  symbol: string;
  existing: readonly FundingPoint[];
  targetEndMs: number;
  pageDelayMs: number;
}): Promise<{ items: FundingPoint[]; added: number }> {
  const byTime = new Map<number, FundingPoint>();
  let maxExistingTs = -1;
  for (const p of params.existing) {
    if (p && Number.isFinite(p.fundingTime) && Number.isFinite(p.fundingRate)) {
      byTime.set(p.fundingTime, p);
      if (p.fundingTime > maxExistingTs) maxExistingTs = p.fundingTime;
    }
  }
  const initialSize = byTime.size;
  let cursor =
    maxExistingTs >= 0 ? maxExistingTs + 1 : params.targetEndMs - 90 * 86_400_000;

  while (cursor < params.targetEndMs) {
    const url =
      `${BINANCE_FAPI_BASE}/fapi/v1/fundingRate` +
      `?symbol=${encodeURIComponent(params.symbol)}` +
      `&startTime=${cursor}` +
      `&endTime=${params.targetEndMs}` +
      `&limit=${MAX_FUNDING_PER_PAGE}`;
    const rows = await fetchJsonWithRetry<Array<{ fundingTime: number; fundingRate: string }>>(url);
    if (!Array.isArray(rows) || rows.length === 0) break;

    let maxTs = cursor;
    for (const r of rows) {
      const rate = Number(r.fundingRate);
      if (Number.isFinite(r.fundingTime) && Number.isFinite(rate) && r.fundingTime <= params.targetEndMs) {
        byTime.set(r.fundingTime, { fundingTime: r.fundingTime, fundingRate: rate });
      }
      if (r.fundingTime > maxTs) maxTs = r.fundingTime;
    }

    if (rows.length < MAX_FUNDING_PER_PAGE || maxTs + 1 <= cursor) break;
    cursor = maxTs + 1;
    if (params.pageDelayMs > 0) await sleep(params.pageDelayMs);
  }

  const items = [...byTime.values()].sort((a, b) => a.fundingTime - b.fundingTime);
  return { items, added: Math.max(0, items.length - initialSize) };
}

function listSymbolsFromSource(sourceDir: string): string[] {
  if (!existsSync(sourceDir)) {
    throw new Error(`源缓存目录不存在: ${sourceDir}`);
  }
  const files = readdirSync(sourceDir);
  const symbols = new Set<string>();
  for (const name of files) {
    const match = name.match(/^([A-Z0-9]+)_15m\.json$/);
    if (match?.[1]) symbols.add(match[1]);
  }
  return [...symbols].sort();
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const symbols = listSymbolsFromSource(opts.sourceDir);
  if (symbols.length === 0) {
    throw new Error(`源缓存目录未找到 *_15m.json 标的: ${opts.sourceDir}`);
  }

  mkdirSync(opts.outDir, { recursive: true });
  console.log(
    `[refresh-wfo-cache] 标的=${symbols.length} | 目标截止=${new Date(opts.targetEndMs).toISOString()}`,
  );

  let okCount = 0;
  const failed: Array<{ symbol: string; error: string }> = [];
  let minOpen15m = Infinity;
  let maxClose15m = -Infinity;
  let minFundingTs = Infinity;
  let maxFundingTs = -Infinity;

  for (let i = 0; i < symbols.length; i += 1) {
    const symbol = symbols[i]!;
    try {
      const existing15m = readJsonArray<Kline>(join(opts.sourceDir, `${symbol}_15m.json`));
      const existing4h = readJsonArray<Kline>(join(opts.sourceDir, `${symbol}_4h.json`));
      const existingFunding = readJsonArray<FundingPoint>(join(opts.sourceDir, `${symbol}_funding.json`));

      const r15 = await fetchIncrementalKlines({
        symbol,
        interval: '15m',
        existing: existing15m,
        targetEndMs: opts.targetEndMs,
        pageDelayMs: opts.pageDelayMs,
      });
      if (opts.pageDelayMs > 0) await sleep(opts.pageDelayMs);

      const r4h = await fetchIncrementalKlines({
        symbol,
        interval: '4h',
        existing: existing4h,
        targetEndMs: opts.targetEndMs,
        pageDelayMs: opts.pageDelayMs,
      });
      if (opts.pageDelayMs > 0) await sleep(opts.pageDelayMs);

      const rFund = await fetchIncrementalFunding({
        symbol,
        existing: existingFunding,
        targetEndMs: opts.targetEndMs,
        pageDelayMs: opts.pageDelayMs,
      });

      writeJsonAtomic(join(opts.outDir, `${symbol}_15m.json`), r15.items);
      writeJsonAtomic(join(opts.outDir, `${symbol}_4h.json`), r4h.items);
      writeJsonAtomic(join(opts.outDir, `${symbol}_funding.json`), rFund.items);

      if (r15.items.length > 0) {
        minOpen15m = Math.min(minOpen15m, r15.items[0]!.openTime);
        maxClose15m = Math.max(maxClose15m, r15.items[r15.items.length - 1]!.closeTime);
      }
      if (rFund.items.length > 0) {
        minFundingTs = Math.min(minFundingTs, rFund.items[0]!.fundingTime);
        maxFundingTs = Math.max(maxFundingTs, rFund.items[rFund.items.length - 1]!.fundingTime);
      }

      okCount += 1;
      console.log(
        `  [${i + 1}/${symbols.length}] ${symbol}: 15m=${r15.items.length}(+${r15.added}) 4h=${r4h.items.length}(+${r4h.added}) funding=${rFund.items.length}(+${rFund.added})`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failed.push({ symbol, error: msg });
      console.warn(`  [${i + 1}/${symbols.length}] ${symbol} 失败: ${msg}`);
    }

    if (opts.symbolDelayMs > 0 && i + 1 < symbols.length) {
      await sleep(opts.symbolDelayMs);
    }
  }

  const fmtIso = (ts: number): string => (Number.isFinite(ts) ? new Date(ts).toISOString() : 'N/A');
  console.log('');
  console.log(
    `[refresh-wfo-cache] 完成: 成功 ${okCount}/${symbols.length}, 失败 ${failed.length}`,
  );
  console.log(`[refresh-wfo-cache] 15m 覆盖区间: ${fmtIso(minOpen15m)} ~ ${fmtIso(maxClose15m)}`);
  console.log(`[refresh-wfo-cache] funding 覆盖区间: ${fmtIso(minFundingTs)} ~ ${fmtIso(maxFundingTs)}`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[refresh-wfo-cache] 执行失败: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
