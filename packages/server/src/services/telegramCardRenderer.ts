/**
 * Telegram 深色金融仪表盘 PNG 卡片渲染器（`packages/server/src/services/telegramCardRenderer.ts`）
 *
 * 设计与工程约束：
 *   1. 纯 SVG 拼装 + `@resvg/resvg-js`（Rust 原生引擎）渲染为 2× 高清 PNG（840px 宽，单图 ~20-60KB，耗时 ~30-60ms，内存 <15MB）；
 *   2. 严禁在 SVG 内使用彩色 Emoji（避免 Linux/Windows 无 Emoji 字体退化为方框），全部图标使用矢量几何图形与圆角徽章；
 *   3. 自动发现宿主机中文字体（Linux `Noto Sans CJK SC` / `WenQuanYi`、Windows `Microsoft YaHei`、macOS `PingFang` 或 `AQ_TG_FONT_PATH`），
 *      无可用字体或渲染异常时返回 `null`，由上层无缝降级为精简 HTML 文字，绝不丢消息或阻塞交易链路。
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createLogger } from '../logger.js';

type ResvgModule = typeof import('@resvg/resvg-js');

let cachedResvgAsync: Promise<ResvgModule> | null = null;
let cachedResvgSync: ResvgModule | null = null;

/** 按需懒加载原生图形库：平时不渲染图片时不加载 `.node` 扩展，减少常驻内存与冷启动耗时。 */
function loadResvgAsync(): Promise<ResvgModule> {
  if (!cachedResvgAsync) {
    cachedResvgAsync = import('@resvg/resvg-js').catch((err) => {
      cachedResvgAsync = null;
      throw err;
    });
  }
  return cachedResvgAsync;
}

function loadResvgSync(): ResvgModule {
  if (!cachedResvgSync) {
    const req = createRequire(import.meta.url);
    cachedResvgSync = req('@resvg/resvg-js') as ResvgModule;
  }
  return cachedResvgSync;
}

const log = createLogger('notify:telegram:card');

const CARD_WIDTH = 840;
const PAD = 28;
const INNER_W = CARD_WIDTH - PAD * 2; // 784

/* -------------------------------------------------------------------------- */
/*  Quill Dark Fintech Palette                                                 */
/* -------------------------------------------------------------------------- */

const C = {
  bg: '#0b0f17',
  bgGlow: '#131d2f',
  surface: '#121a27',
  surfaceAlt: '#0e1521',
  border: '#223044',
  borderSoft: '#192435',
  text: '#f8fafc',
  textSec: '#cbd5e1',
  muted: '#8da0b8',
  dim: '#5b6e87',
  green: '#10b981',
  greenBright: '#34d399',
  greenBg: 'rgba(16, 185, 129, 0.16)',
  greenBorder: 'rgba(16, 185, 129, 0.38)',
  red: '#f43f5e',
  redBright: '#fb7185',
  redBg: 'rgba(244, 63, 94, 0.16)',
  redBorder: 'rgba(244, 63, 94, 0.38)',
  amber: '#f59e0b',
  amberBright: '#fbbf24',
  amberBg: 'rgba(245, 158, 11, 0.16)',
  amberBorder: 'rgba(245, 158, 11, 0.38)',
  sky: '#38bdf8',
  skyBg: 'rgba(56, 189, 248, 0.15)',
  skyBorder: 'rgba(56, 189, 248, 0.36)',
  neutralBg: 'rgba(148, 163, 184, 0.12)',
  neutralBorder: 'rgba(148, 163, 184, 0.25)',
} as const;

/* -------------------------------------------------------------------------- */
/*  Font Discovery & Resvg Rasterizer                                          */
/* -------------------------------------------------------------------------- */

interface ResolvedFontConfig {
  fontFiles: string[];
  defaultFontFamily: string;
  fontFamilyCss: string;
}

let cachedFontConfig: ResolvedFontConfig | null | undefined;

const FONT_CANDIDATES: ReadonlyArray<{ family: string; paths: readonly string[] }> = [
  {
    family: 'Noto Sans CJK SC',
    paths: [
      '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
      '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
      '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
      '/usr/share/fonts/noto-cjk/NotoSansCJK-Bold.ttc',
      '/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc',
      '/usr/share/fonts/google-noto-cjk/NotoSansCJK-Bold.ttc',
    ],
  },
  {
    family: 'WenQuanYi Zen Hei',
    paths: [
      '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
      '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
    ],
  },
  {
    family: 'Microsoft YaHei',
    paths: [
      'C:\\Windows\\Fonts\\msyh.ttc',
      'C:\\Windows\\Fonts\\msyhbd.ttc',
    ],
  },
  {
    family: 'PingFang SC',
    paths: [
      '/System/Library/Fonts/PingFang.ttc',
      '/System/Library/Fonts/STHeiti Medium.ttc',
    ],
  },
];

export function resolveCardFontConfig(): ResolvedFontConfig | null {
  if (cachedFontConfig !== undefined) return cachedFontConfig;

  const customPath = process.env.AQ_TG_FONT_PATH?.trim();
  if (customPath) {
    const files = customPath
      .split(',')
      .map((s) => s.trim())
      .filter((p) => p.length > 0 && existsSync(p));
    if (files.length > 0) {
      const family = process.env.AQ_TG_FONT_FAMILY?.trim() || 'Noto Sans CJK SC';
      cachedFontConfig = {
        fontFiles: files,
        defaultFontFamily: family,
        fontFamilyCss: `'${family}', 'Noto Sans CJK SC', 'Microsoft YaHei', sans-serif`,
      };
      return cachedFontConfig;
    }
  }

  for (const candidate of FONT_CANDIDATES) {
    const found = candidate.paths.filter((p) => existsSync(p));
    if (found.length > 0) {
      cachedFontConfig = {
        fontFiles: found,
        defaultFontFamily: candidate.family,
        fontFamilyCss: `'${candidate.family}', 'Noto Sans CJK SC', 'Microsoft YaHei', sans-serif`,
      };
      return cachedFontConfig;
    }
  }

  cachedFontConfig = null;
  return null;
}

export function resetCardFontCacheForTest(): void {
  cachedFontConfig = undefined;
}

export function renderSvgToPng(svg: string): Buffer | null {
  const fontCfg = resolveCardFontConfig();
  if (!fontCfg) {
    log.debug('未找到中文字体文件，Telegram 卡片跳过图片渲染并自动降级为文字版。');
    return null;
  }
  try {
    const { Resvg } = loadResvgSync();
    const resvg = new Resvg(svg, {
      font: {
        fontFiles: fontCfg.fontFiles,
        loadSystemFonts: false,
        defaultFontFamily: fontCfg.defaultFontFamily,
      },
      fitTo: { mode: 'original' },
    });
    const pngData = resvg.render().asPng();
    return Buffer.from(pngData);
  } catch (error) {
    log.warn(`Telegram 卡片 PNG 渲染失败，已自动降级为文字版：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** 异步线程池渲染 SVG → PNG（不阻塞主事件循环与实盘 30s 止损守护）。 */
export async function renderSvgToPngAsync(svg: string): Promise<Buffer | null> {
  const fontCfg = resolveCardFontConfig();
  if (!fontCfg) {
    log.debug('未找到中文字体文件，Telegram 卡片跳过图片渲染并自动降级为文字版。');
    return null;
  }
  try {
    const { renderAsync } = await loadResvgAsync();
    const rendered = await renderAsync(svg, {
      font: {
        fontFiles: fontCfg.fontFiles,
        loadSystemFonts: false,
        defaultFontFamily: fontCfg.defaultFontFamily,
      },
      fitTo: { mode: 'original' },
    });
    return Buffer.from(rendered.asPng());
  } catch (error) {
    log.warn(`Telegram 卡片异步 PNG 渲染失败，已自动降级为文字版：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/*  SVG Text & Primitive Helpers                                               */
/* -------------------------------------------------------------------------- */

function escXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fontCss(): string {
  return resolveCardFontConfig()?.fontFamilyCss ?? `'Noto Sans CJK SC', 'Microsoft YaHei', sans-serif`;
}

function charDisplayUnits(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0x3000 && code <= 0x303f)
  ) {
    return 1.02;
  }
  if (ch === ' ' || ch === '.' || ch === ',' || ch === ':' || ch === '·' || ch === '!' || ch === 'i' || ch === 'l') {
    return 0.34;
  }
  if (code >= 0x41 && code <= 0x5a) return 0.66;
  return 0.56;
}

function measureTextPx(text: string, fontSize: number): number {
  let units = 0;
  for (const ch of text) units += charDisplayUnits(ch);
  return units * fontSize;
}

function truncatePx(text: string, maxPx: number, fontSize: number): string {
  if (measureTextPx(text, fontSize) <= maxPx) return text;
  const ellipsisW = measureTextPx('…', fontSize);
  let acc = 0;
  let out = '';
  for (const ch of text) {
    const w = charDisplayUnits(ch) * fontSize;
    if (acc + w + ellipsisW > maxPx) break;
    acc += w;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

function fmtUsd(v: number, digits = 2): string {
  const safe = !Number.isFinite(v) || Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v;
  return `$${safe.toFixed(digits)}`;
}

function fmtSignedUsd(v: number, digits = 2): string {
  const safe = !Number.isFinite(v) || Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v;
  if (safe === 0) return `$${(0).toFixed(digits)}`;
  const sign = safe > 0 ? '+' : '-';
  return `${sign}$${Math.abs(safe).toFixed(digits)}`;
}

function fmtSignedPct(v: number, digits = 1): string {
  const safe = !Number.isFinite(v) || Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v;
  const sign = safe > 0 ? '+' : safe < 0 ? '-' : '+';
  return `${sign}${Math.abs(safe).toFixed(digits)}%`;
}

function pnlColor(v: number, eps = 0.005): string {
  if (!Number.isFinite(v) || Math.abs(v) < eps) return C.muted;
  return v > 0 ? C.green : C.red;
}

function pnlPillStyle(v: number, eps = 0.005): { bg: string; fg: string; border: string } {
  if (!Number.isFinite(v) || Math.abs(v) < eps) {
    return { bg: C.neutralBg, fg: C.textSec, border: C.neutralBorder };
  }
  return v > 0
    ? { bg: C.greenBg, fg: C.greenBright, border: C.greenBorder }
    : { bg: C.redBg, fg: C.redBright, border: C.redBorder };
}

function statusDotColor(status: string, running: boolean): string {
  if (running && status === 'running') return C.green;
  if (status === 'starting') return C.amber;
  if (status === 'error' || status === 'safe_mode') return C.red;
  return C.dim;
}

function renderPill(
  x: number,
  y: number,
  label: string,
  opts: {
    bg: string;
    fg: string;
    border?: string;
    fontSize?: number;
    height?: number;
    padX?: number;
    rx?: number;
    weight?: number;
  },
): { svg: string; width: number } {
  const fontSize = opts.fontSize ?? 13;
  const height = opts.height ?? 24;
  const padX = opts.padX ?? 10;
  const rx = opts.rx ?? 6;
  const weight = opts.weight ?? 600;
  const width = Math.max(36, Math.ceil(measureTextPx(label, fontSize) + padX * 2));
  const textY = y + height / 2 + fontSize * 0.35;
  const strokeAttr = opts.border ? ` stroke="${opts.border}" stroke-width="1"` : '';
  const svg =
    `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${rx}" fill="${opts.bg}"${strokeAttr}/>` +
    `<text x="${x + width / 2}" y="${textY.toFixed(1)}" text-anchor="middle" fill="${opts.fg}" font-size="${fontSize}" font-weight="${weight}">${escXml(label)}</text>`;
  return { svg, width };
}

function renderRightPill(
  rightX: number,
  y: number,
  label: string,
  opts: {
    bg: string;
    fg: string;
    border?: string;
    fontSize?: number;
    height?: number;
    padX?: number;
    rx?: number;
    weight?: number;
  },
): { svg: string; width: number; leftX: number } {
  const fontSize = opts.fontSize ?? 13;
  const padX = opts.padX ?? 10;
  const width = Math.max(36, Math.ceil(measureTextPx(label, fontSize) + padX * 2));
  const leftX = rightX - width;
  const built = renderPill(leftX, y, label, opts);
  return { svg: built.svg, width: built.width, leftX };
}

function renderStatusDot(cx: number, cy: number, color: string, r = 5): string {
  return (
    `<circle cx="${cx}" cy="${cy}" r="${r + 4}" fill="${color}" fill-opacity="0.22"/>` +
    `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>`
  );
}

function renderSparkline(
  points: readonly number[],
  x: number,
  y: number,
  w: number,
  h: number,
  gradId: string,
): string {
  const valid = points.filter((n) => Number.isFinite(n));
  const box = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="${C.surfaceAlt}" stroke="${C.borderSoft}" stroke-width="1"/>`;
  if (valid.length < 2) {
    const midY = (y + h / 2).toFixed(1);
    return (
      box +
      `<line x1="${x + 14}" y1="${midY}" x2="${x + w - 14}" y2="${midY}" stroke="${C.dim}" stroke-width="1.5" stroke-dasharray="4 4"/>` +
      `<text x="${x + w / 2}" y="${(y + h / 2 - 8).toFixed(1)}" text-anchor="middle" fill="${C.dim}" font-size="11">净值采样中</text>`
    );
  }

  // 下采样至最多 36 个点，曲线顺滑无锯齿
  const maxPts = 36;
  let sampled: number[];
  if (valid.length <= maxPts) {
    sampled = valid;
  } else {
    sampled = [];
    for (let i = 0; i < maxPts; i++) {
      const idx = Math.round((i / (maxPts - 1)) * (valid.length - 1));
      sampled.push(valid[idx]!);
    }
  }

  const first = sampled[0]!;
  const last = sampled[sampled.length - 1]!;
  const strokeColor = last >= first ? C.green : C.red;
  let minV = Math.min(...sampled);
  let maxV = Math.max(...sampled);
  if (Math.abs(maxV - minV) < 1e-9) {
    minV -= 1;
    maxV += 1;
  }

  const padL = 10;
  const padR = 12;
  const padT = 12;
  const padB = 14;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const coords = sampled.map((val, i) => {
    const px = x + padL + (i / (sampled.length - 1)) * plotW;
    const py = y + padT + (1 - (val - minV) / (maxV - minV)) * plotH;
    return [px, py] as const;
  });

  const lineD = coords
    .map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)}`)
    .join(' ');
  const lastPt = coords[coords.length - 1]!;
  const firstPt = coords[0]!;
  const baseY = (y + h - 4).toFixed(1);
  const areaD = `${lineD} L${lastPt[0].toFixed(1)},${baseY} L${firstPt[0].toFixed(1)},${baseY} Z`;

  return (
    box +
    `<defs>` +
    `<linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="${strokeColor}" stop-opacity="0.30"/>` +
    `<stop offset="100%" stop-color="${strokeColor}" stop-opacity="0.01"/>` +
    `</linearGradient>` +
    `</defs>` +
    `<path d="${areaD}" fill="url(#${gradId})"/>` +
    `<path d="${lineD}" fill="none" stroke="${strokeColor}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<circle cx="${lastPt[0].toFixed(1)}" cy="${lastPt[1].toFixed(1)}" r="6" fill="${strokeColor}" fill-opacity="0.25"/>` +
    `<circle cx="${lastPt[0].toFixed(1)}" cy="${lastPt[1].toFixed(1)}" r="3.2" fill="${strokeColor}"/>`
  );
}

function wrapCanvas(
  height: number,
  bodySvg: string,
  options?: { accentGlow?: string; extraDefs?: string },
): string {
  const glowColor = options?.accentGlow ?? '#1e3a5f';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${height}" viewBox="0 0 ${CARD_WIDTH} ${height}">` +
    `<defs>` +
    `<linearGradient id="bgGrad" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="${C.bgGlow}"/>` +
    `<stop offset="45%" stop-color="${C.bg}"/>` +
    `<stop offset="100%" stop-color="#080c12"/>` +
    `</linearGradient>` +
    `<radialGradient id="topGlow" cx="15%" cy="0%" r="70%">` +
    `<stop offset="0%" stop-color="${glowColor}" stop-opacity="0.32"/>` +
    `<stop offset="100%" stop-color="${C.bg}" stop-opacity="0"/>` +
    `</radialGradient>` +
    (options?.extraDefs ?? '') +
    `</defs>` +
    `<g font-family="${escXml(fontCss())}">` +
    `<rect width="${CARD_WIDTH}" height="${height}" fill="url(#bgGrad)"/>` +
    `<rect width="${CARD_WIDTH}" height="${Math.min(height, 260)}" fill="url(#topGlow)"/>` +
    bodySvg +
    `</g>` +
    `</svg>`
  );
}

function renderTopHeader(params: {
  title: string;
  accentColor?: string;
  badge?: { label: string; bg: string; fg: string; border?: string };
  timeText: string;
  rightSubPill?: { label: string; bg: string; fg: string; border?: string };
}): string {
  const accent = params.accentColor ?? C.green;
  const parts: string[] = [];
  parts.push(`<rect x="${PAD}" y="26" width="5" height="28" rx="2.5" fill="${accent}"/>`);
  parts.push(
    `<text x="${PAD + 16}" y="49" fill="${C.text}" font-size="25" font-weight="700">${escXml(params.title)}</text>`,
  );
  if (params.badge) {
    const titleW = measureTextPx(params.title, 25);
    const pill = renderPill(Math.round(PAD + 28 + titleW), 28, params.badge.label, {
      bg: params.badge.bg,
      fg: params.badge.fg,
      border: params.badge.border,
      fontSize: 13,
      height: 24,
    });
    parts.push(pill.svg);
  }

  let cursorRight = CARD_WIDTH - PAD;
  const timePill = renderRightPill(cursorRight, 28, params.timeText, {
    bg: C.surfaceAlt,
    fg: C.muted,
    border: C.borderSoft,
    fontSize: 13,
    height: 24,
    weight: 500,
  });
  parts.push(timePill.svg);
  cursorRight = timePill.leftX - 8;

  if (params.rightSubPill) {
    const rp = renderRightPill(cursorRight, 28, params.rightSubPill.label, {
      bg: params.rightSubPill.bg,
      fg: params.rightSubPill.fg,
      border: params.rightSubPill.border,
      fontSize: 13,
      height: 24,
    });
    parts.push(rp.svg);
  }

  parts.push(`<line x1="${PAD}" y1="72" x2="${CARD_WIDTH - PAD}" y2="72" stroke="${C.borderSoft}" stroke-width="1"/>`);
  return parts.join('');
}

function renderFooter(y: number, rightText = 'AutoQuant · 实时数据'): string {
  return (
    `<text x="${PAD}" y="${y}" fill="${C.dim}" font-size="12" font-weight="500">AutoQuant</text>` +
    `<text x="${CARD_WIDTH - PAD}" y="${y}" text-anchor="end" fill="${C.dim}" font-size="12">${escXml(rightText)}</text>`
  );
}

/* -------------------------------------------------------------------------- */
/*  1. Overview Card (📊 账户总览)                                              */
/* -------------------------------------------------------------------------- */

export interface OverviewCardTrader {
  id: number;
  name: string;
  isLive: boolean;
  modeLabel: string;
  status: string;
  statusLabel: string;
  running: boolean;
  equity: number;
  totalPnl: number;
  returnPct: number;
  unrealizedPnl: number;
  todayNet: number;
  todayTrades: number;
  openCount: number;
  winRatePct: number;
  totalTrades: number;
  sparkline: number[];
}

export interface OverviewCardData {
  timeText: string;
  alertText?: string;
  alertCritical?: boolean;
  rollups: Array<{
    label: string;
    isLive: boolean;
    equity: number;
    totalPnl: number;
    returnPct: number;
    openCount: number;
  }>;
  traders: OverviewCardTrader[];
}

export function buildOverviewCardSvg(data: OverviewCardData): string {
  const parts: string[] = [];
  const runningCount = data.traders.filter((t) => t.running).length;
  parts.push(
    renderTopHeader({
      title: '账户总览',
      timeText: data.timeText,
      rightSubPill:
        data.traders.length > 0
          ? {
              label: `${runningCount}/${data.traders.length} 运行中`,
              bg: runningCount > 0 ? C.greenBg : C.neutralBg,
              fg: runningCount > 0 ? C.greenBright : C.muted,
              border: runningCount > 0 ? C.greenBorder : C.neutralBorder,
            }
          : undefined,
    }),
  );

  let y = 88;

  if (data.alertText) {
    const isCrit = Boolean(data.alertCritical);
    const bg = isCrit ? C.redBg : C.amberBg;
    const border = isCrit ? C.redBorder : C.amberBorder;
    const fg = isCrit ? C.redBright : C.amberBright;
    parts.push(
      `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="36" rx="10" fill="${bg}" stroke="${border}" stroke-width="1"/>` +
        `<circle cx="${PAD + 16}" cy="${y + 18}" r="4.5" fill="${fg}"/>` +
        `<text x="${PAD + 30}" y="${y + 23}" fill="${fg}" font-size="14" font-weight="600">${escXml(truncatePx(data.alertText, INNER_W - 46, 14))}</text>`,
    );
    y += 48;
  }

  for (const r of data.rollups) {
    const pCol = pnlColor(r.totalPnl);
    const tagBg = r.isLive ? C.amberBg : C.skyBg;
    const tagFg = r.isLive ? C.amberBright : C.sky;
    parts.push(
      `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="42" rx="10" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>`,
    );
    const pill = renderPill(PAD + 12, y + 9, r.label, { bg: tagBg, fg: tagFg, fontSize: 13, height: 24 });
    parts.push(pill.svg);
    parts.push(
      `<text x="${PAD + 24 + pill.width}" y="${y + 27}" fill="${C.text}" font-size="18" font-weight="700">${escXml(fmtUsd(r.equity))}</text>` +
        `<text x="${CARD_WIDTH - PAD - 14}" y="${y + 26}" text-anchor="end" fill="${pCol}" font-size="15" font-weight="700">${escXml(`${fmtSignedUsd(r.totalPnl)}  (${fmtSignedPct(r.returnPct)}) · ${r.openCount} 仓`)}</text>`,
    );
    y += 52;
  }

  if (data.traders.length === 0) {
    parts.push(
      `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="110" rx="16" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
        `<text x="${CARD_WIDTH / 2}" y="${y + 62}" text-anchor="middle" fill="${C.muted}" font-size="17">暂无机器人，请先在控制台创建</text>`,
    );
    y += 128;
  } else {
    for (let idx = 0; idx < data.traders.length; idx++) {
      const t = data.traders[idx]!;
      const cardH = 228;
      const accentBar = t.isLive ? C.amber : C.sky;
      const dotCol = statusDotColor(t.status, t.running);

      // 主卡片底板 + 左侧资金属性光条
      parts.push(
        `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="${cardH}" rx="16" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
          `<rect x="${PAD}" y="${y + 16}" width="4" height="${cardH - 32}" rx="2" fill="${accentBar}"/>`,
      );

      // Row 1: 状态点 + 机器人名 + 实盘/模拟徽章 + 模式徽章 + 右侧编号状态
      const headerY = y + 22;
      parts.push(renderStatusDot(PAD + 24, headerY + 11, dotCol, 5));
      const nameStr = truncatePx(t.name, 310, 20);
      parts.push(
        `<text x="${PAD + 40}" y="${headerY + 18}" fill="${C.text}" font-size="20" font-weight="700">${escXml(nameStr)}</text>`,
      );
      let tagX = Math.round(PAD + 50 + measureTextPx(nameStr, 20));
      const acctPill = renderPill(tagX, headerY, t.isLive ? '实盘' : '模拟', {
        bg: t.isLive ? C.amberBg : C.skyBg,
        fg: t.isLive ? C.amberBright : C.sky,
        border: t.isLive ? C.amberBorder : C.skyBorder,
        fontSize: 12,
        height: 22,
        padX: 8,
      });
      parts.push(acctPill.svg);
      tagX += acctPill.width + 8;

      const modePill = renderPill(tagX, headerY, t.modeLabel, {
        bg: C.neutralBg,
        fg: C.textSec,
        border: C.neutralBorder,
        fontSize: 12,
        height: 22,
        padX: 8,
      });
      parts.push(modePill.svg);

      parts.push(
        `<text x="${CARD_WIDTH - PAD - 18}" y="${headerY + 16}" text-anchor="end" fill="${C.muted}" font-size="13">#${t.id} · ${escXml(t.statusLabel)}</text>`,
      );

      // Row 2: 左侧超大净值 & 累计盈亏；右侧真实净值走势 Sparkline
      const heroY = y + 66;
      parts.push(
        `<text x="${PAD + 20}" y="${heroY + 10}" fill="${C.muted}" font-size="12">当前净值 (USDT)</text>` +
          `<text x="${PAD + 20}" y="${heroY + 50}" fill="${C.text}" font-size="36" font-weight="700">${escXml(fmtUsd(t.equity))}</text>`,
      );

      const pnlCol = pnlColor(t.totalPnl);
      const retStyle = pnlPillStyle(t.totalPnl);
      const pnlText = fmtSignedUsd(t.totalPnl);
      parts.push(
        `<text x="${PAD + 20}" y="${heroY + 78}" fill="${C.muted}" font-size="13">累计</text>` +
          `<text x="${PAD + 54}" y="${heroY + 78}" fill="${pnlCol}" font-size="17" font-weight="700">${escXml(pnlText)}</text>`,
      );
      const retPillX = Math.round(PAD + 64 + measureTextPx(pnlText, 17));
      const retPill = renderPill(retPillX, heroY + 60, fmtSignedPct(t.returnPct), {
        bg: retStyle.bg,
        fg: retStyle.fg,
        border: retStyle.border,
        fontSize: 13,
        height: 23,
        padX: 8,
      });
      parts.push(retPill.svg);

      // 右侧走势图
      const sparkW = 248;
      const sparkH = 74;
      const sparkX = CARD_WIDTH - PAD - 18 - sparkW;
      parts.push(renderSparkline(t.sparkline, sparkX, heroY + 4, sparkW, sparkH, `sp_${t.id}_${idx}`));

      // Row 3: 底部 4 列等宽指标条
      const stripY = y + 156;
      const stripW = INNER_W - 36;
      const stripX = PAD + 18;
      parts.push(
        `<rect x="${stripX}" y="${stripY}" width="${stripW}" height="56" rx="11" fill="${C.surfaceAlt}" stroke="${C.borderSoft}" stroke-width="1"/>`,
      );
      const colW = stripW / 4;
      const kpis: Array<{ label: string; value: string; color: string }> = [
        { label: '实时浮盈', value: fmtSignedUsd(t.unrealizedPnl), color: pnlColor(t.unrealizedPnl) },
        {
          label: t.todayTrades > 0 ? `今日 (${t.todayTrades}笔)` : '今日已实现',
          value: fmtSignedUsd(t.todayNet),
          color: pnlColor(t.todayNet),
        },
        {
          label: '当前持仓',
          value: `${t.openCount} 笔`,
          color: t.openCount > 0 ? C.text : C.muted,
        },
        {
          label: '历史胜率',
          value: t.totalTrades > 0 ? `${Math.round(t.winRatePct)}% (${t.totalTrades}笔)` : '暂无平仓',
          color: t.totalTrades > 0 ? C.text : C.muted,
        },
      ];
      for (let c = 0; c < kpis.length; c++) {
        const k = kpis[c]!;
        const kx = stripX + c * colW;
        if (c > 0) {
          parts.push(
            `<line x1="${kx.toFixed(1)}" y1="${stripY + 10}" x2="${kx.toFixed(1)}" y2="${stripY + 46}" stroke="${C.borderSoft}" stroke-width="1"/>`,
          );
        }
        parts.push(
          `<text x="${(kx + 14).toFixed(1)}" y="${stripY + 21}" fill="${C.muted}" font-size="12">${escXml(k.label)}</text>` +
            `<text x="${(kx + 14).toFixed(1)}" y="${stripY + 44}" fill="${k.color}" font-size="16" font-weight="700">${escXml(k.value)}</text>`,
        );
      }

      y += cardH + 14;
    }
  }

  const totalH = y + 26;
  parts.push(renderFooter(totalH - 12, '北京时间 · 实时行情估值'));
  return wrapCanvas(totalH, parts.join(''));
}

export function renderOverviewCard(data: OverviewCardData): Buffer | null {
  return renderSvgToPng(buildOverviewCardSvg(data));
}

/* -------------------------------------------------------------------------- */
/*  2. Positions Card (📈 当前持仓)                                             */
/* -------------------------------------------------------------------------- */

export interface PositionCardItem {
  symbolShort: string;
  isLong: boolean;
  leverage: number;
  entryPriceText: string;
  markPriceText: string;
  entryPrice: number;
  markPrice: number;
  unrealizedPnl: number;
  roePct: number;
  holdText: string;
  stopLoss: number | null;
  stopLossText: string;
  slDistPct: number | null;
  lockStatus: 'profit' | 'breakeven' | 'none' | 'missing';
  takeProfit: number | null;
  takeProfitText: string;
  tpDistPct: number | null;
}

export interface PositionCardGroup {
  traderId: number;
  traderName: string;
  isLive: boolean;
  subtotalUpnl: number;
  items: PositionCardItem[];
}

export interface PositionsCardData {
  timeText: string;
  totalCount: number;
  liveCount: number;
  liveUpnl: number;
  paperCount: number;
  paperUpnl: number;
  groups: PositionCardGroup[];
}

function renderSlTpProgressTrack(
  x: number,
  y: number,
  w: number,
  p: PositionCardItem,
): string {
  // 左侧代表止损端(风险端)，右侧代表止盈端(盈利端)：向右永远代表盈利推进
  const parts: string[] = [];
  const barY = y + 10;
  const barH = 8;
  parts.push(`<rect x="${x}" y="${barY}" width="${w}" height="${barH}" rx="4" fill="#1c2738"/>`);

  const hasSl = p.stopLoss !== null && Number.isFinite(p.stopLoss) && p.stopLoss > 0;
  const hasTp = p.takeProfit !== null && Number.isFinite(p.takeProfit) && p.takeProfit > 0;
  if (!hasSl && !hasTp) {
    parts.push(`<text x="${x + w / 2}" y="${barY + 24}" text-anchor="middle" fill="${C.dim}" font-size="11">未设置止盈止损区间</text>`);
    return parts.join('');
  }

  // 把价格映射到以 entry 为基准的有向收益偏移（盈利为正，亏损为负）
  const dir = p.isLong ? 1 : -1;
  const toSigned = (px: number): number => (p.entryPrice > 0 ? ((px - p.entryPrice) / p.entryPrice) * dir : 0);
  const sEntry = 0;
  const sMark = toSigned(p.markPrice);
  const sSl = hasSl ? toSigned(p.stopLoss!) : Math.min(-0.03, sMark - 0.01);
  const sTp = hasTp ? toSigned(p.takeProfit!) : Math.max(0.06, sMark + 0.02);

  const lo = Math.min(sSl, sEntry, sMark) - 0.002;
  const hi = Math.max(sTp, sEntry, sMark) + 0.002;
  const span = Math.max(1e-6, hi - lo);
  const toX = (s: number): number => x + Math.max(0, Math.min(1, (s - lo) / span)) * w;

  const xEntry = toX(sEntry);
  const xMark = toX(sMark);
  const xSl = hasSl ? toX(sSl) : null;

  // 若已锁盈（SL > entry），用琥珀金标出已锁定盈利带
  if (xSl !== null && sSl > sEntry + 0.0005) {
    const lockW = Math.max(3, xSl - xEntry);
    parts.push(`<rect x="${xEntry.toFixed(1)}" y="${barY}" width="${lockW.toFixed(1)}" height="${barH}" rx="3" fill="${C.amber}" fill-opacity="0.55"/>`);
  }

  // 从入场价到现价的活跃盈亏进度条
  const fillLeft = Math.min(xEntry, xMark);
  const fillW = Math.max(3, Math.abs(xMark - xEntry));
  const activeCol = sMark >= sEntry ? C.green : C.red;
  parts.push(`<rect x="${fillLeft.toFixed(1)}" y="${barY}" width="${fillW.toFixed(1)}" height="${barH}" rx="4" fill="${activeCol}"/>`);

  // 入场锚点竖线
  parts.push(`<line x1="${xEntry.toFixed(1)}" y1="${barY - 3}" x2="${xEntry.toFixed(1)}" y2="${barY + barH + 3}" stroke="${C.textSec}" stroke-width="1.5"/>`);

  // SL 标记竖线
  if (xSl !== null) {
    const slCol = p.lockStatus === 'profit' ? C.amberBright : p.lockStatus === 'breakeven' ? C.sky : C.redBright;
    parts.push(`<line x1="${xSl.toFixed(1)}" y1="${barY - 2}" x2="${xSl.toFixed(1)}" y2="${barY + barH + 2}" stroke="${slCol}" stroke-width="2"/>`);
  }

  // 现价发光圆点
  parts.push(
    `<circle cx="${xMark.toFixed(1)}" cy="${barY + barH / 2}" r="7" fill="${activeCol}" fill-opacity="0.28"/>` +
      `<circle cx="${xMark.toFixed(1)}" cy="${barY + barH / 2}" r="4" fill="${C.text}" stroke="${activeCol}" stroke-width="2"/>`,
  );

  // 左右端与锚点标签（严格防重叠：中间锚点距两端 < 48px 时不重复绘制）
  const isLocked = p.lockStatus === 'profit' || p.lockStatus === 'breakeven';
  const leftCap = isLocked ? '成本' : '止损端';
  parts.push(
    `<text x="${x}" y="${barY + 23}" fill="${C.dim}" font-size="11">${leftCap}</text>` +
      `<text x="${x + w}" y="${barY + 23}" text-anchor="end" fill="${C.dim}" font-size="11">止盈端</text>`,
  );
  if (isLocked && xSl !== null && xSl >= x + 48 && xSl <= x + w - 48) {
    parts.push(
      `<text x="${xSl.toFixed(1)}" y="${barY + 23}" text-anchor="middle" fill="${C.amberBright}" font-size="11">${p.lockStatus === 'profit' ? '锁盈位' : '保本位'}</text>`,
    );
  } else if (!isLocked && xEntry >= x + 48 && xEntry <= x + w - 48) {
    parts.push(
      `<text x="${xEntry.toFixed(1)}" y="${barY + 23}" text-anchor="middle" fill="${C.muted}" font-size="11">成本</text>`,
    );
  }
  return parts.join('');
}

export function buildPositionsCardSvg(data: PositionsCardData): string {
  const parts: string[] = [];
  const totalUpnl = data.liveUpnl + data.paperUpnl;
  parts.push(
    renderTopHeader({
      title: '当前持仓',
      accentColor: data.totalCount > 0 ? pnlColor(totalUpnl) : C.sky,
      badge: {
        label: `${data.totalCount} 笔`,
        bg: C.neutralBg,
        fg: C.textSec,
        border: C.neutralBorder,
      },
      timeText: data.timeText,
    }),
  );

  let y = 86;

  // 实盘 / 模拟汇总条
  if (data.liveCount > 0 || data.paperCount > 0) {
    let sx = PAD;
    if (data.liveCount > 0) {
      const st = pnlPillStyle(data.liveUpnl);
      const pill = renderPill(sx, y, `实盘浮盈 ${fmtSignedUsd(data.liveUpnl)}`, {
        bg: st.bg,
        fg: st.fg,
        border: st.border,
        fontSize: 13,
        height: 26,
      });
      parts.push(pill.svg);
      sx += pill.width + 10;
    }
    if (data.paperCount > 0) {
      const st = pnlPillStyle(data.paperUpnl);
      const pill = renderPill(sx, y, `模拟浮盈 ${fmtSignedUsd(data.paperUpnl)}`, {
        bg: st.bg,
        fg: st.fg,
        border: st.border,
        fontSize: 13,
        height: 26,
      });
      parts.push(pill.svg);
    }
    y += 38;
  }

  if (data.groups.length === 0) {
    parts.push(
      `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="120" rx="16" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
        `<text x="${CARD_WIDTH / 2}" y="${y + 54}" text-anchor="middle" fill="${C.text}" font-size="18" font-weight="700">当前空仓</text>` +
        `<text x="${CARD_WIDTH / 2}" y="${y + 82}" text-anchor="middle" fill="${C.muted}" font-size="14">所有机器人正在实时监控行情与雷达信号</text>`,
    );
    y += 136;
  } else {
    for (const g of data.groups) {
      // 机器人分组标题行
      const acctPill = renderPill(PAD, y, g.isLive ? '实盘' : '模拟', {
        bg: g.isLive ? C.amberBg : C.skyBg,
        fg: g.isLive ? C.amberBright : C.sky,
        border: g.isLive ? C.amberBorder : C.skyBorder,
        fontSize: 12,
        height: 22,
        padX: 8,
      });
      parts.push(acctPill.svg);
      parts.push(
        `<text x="${PAD + acctPill.width + 10}" y="${y + 17}" fill="${C.text}" font-size="16" font-weight="700">${escXml(truncatePx(g.traderName, 400, 16))}</text>` +
          `<text x="${CARD_WIDTH - PAD}" y="${y + 17}" text-anchor="end" fill="${pnlColor(g.subtotalUpnl)}" font-size="15" font-weight="700">${escXml(`${g.items.length} 仓 · ${fmtSignedUsd(g.subtotalUpnl)}`)}</text>`,
      );
      y += 32;

      for (const p of g.items) {
        const cardH = 148;
        const pCol = pnlColor(p.unrealizedPnl);
        const roeStyle = pnlPillStyle(p.unrealizedPnl);

        parts.push(
          `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="${cardH}" rx="14" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
            `<rect x="${PAD}" y="${y + 14}" width="4" height="${cardH - 28}" rx="2" fill="${pCol}"/>`,
        );

        // Row 1: 币种 + 方向杠杆 + 持仓时长 | 右侧大号浮盈 + ROE 徽章
        const r1Y = y + 20;
        parts.push(
          `<text x="${PAD + 18}" y="${r1Y + 20}" fill="${C.text}" font-size="22" font-weight="700">${escXml(p.symbolShort)}</text>`,
        );
        const dirX = Math.round(PAD + 28 + measureTextPx(p.symbolShort, 22));
        const dirPill = renderPill(dirX, r1Y + 1, `${p.isLong ? '做多' : '做空'} ${p.leverage}x`, {
          bg: p.isLong ? C.greenBg : C.redBg,
          fg: p.isLong ? C.greenBright : C.redBright,
          border: p.isLong ? C.greenBorder : C.redBorder,
          fontSize: 12,
          height: 22,
          padX: 8,
        });
        parts.push(dirPill.svg);
        parts.push(
          `<text x="${dirX + dirPill.width + 12}" y="${r1Y + 17}" fill="${C.muted}" font-size="13">持仓 ${escXml(p.holdText)}</text>`,
        );

        const roePill = renderRightPill(CARD_WIDTH - PAD - 16, r1Y + 1, fmtSignedPct(p.roePct), {
          bg: roeStyle.bg,
          fg: roeStyle.fg,
          border: roeStyle.border,
          fontSize: 13,
          height: 24,
          padX: 9,
        });
        parts.push(roePill.svg);
        parts.push(
          `<text x="${roePill.leftX - 10}" y="${r1Y + 21}" text-anchor="end" fill="${pCol}" font-size="23" font-weight="700">${escXml(fmtSignedUsd(p.unrealizedPnl))}</text>`,
        );

        // Row 2: 左侧开仓→现价，右侧可视化止损↔止盈进度轨
        const r2Y = y + 58;
        parts.push(
          `<text x="${PAD + 18}" y="${r2Y + 16}" fill="${C.muted}" font-size="12">开仓 → 现价</text>` +
            `<text x="${PAD + 18}" y="${r2Y + 37}" fill="${C.textSec}" font-size="16" font-weight="600">${escXml(`${p.entryPriceText}  →  ${p.markPriceText}`)}</text>`,
        );
        parts.push(renderSlTpProgressTrack(PAD + 380, r2Y + 4, INNER_W - 398, p));

        // Row 3: 底部保护单状态条
        const r3Y = y + 108;
        parts.push(
          `<rect x="${PAD + 16}" y="${r3Y}" width="${INNER_W - 32}" height="30" rx="8" fill="${C.surfaceAlt}"/>`,
        );

        let slX = PAD + 26;
        if (p.lockStatus === 'missing') {
          const warnPill = renderPill(slX, r3Y + 4, '未设止损', {
            bg: C.redBg,
            fg: C.redBright,
            border: C.redBorder,
            fontSize: 12,
            height: 22,
          });
          parts.push(warnPill.svg);
        } else {
          const slText = `止损 ${p.stopLossText}`;
          parts.push(
            `<text x="${slX}" y="${r3Y + 20}" fill="${C.textSec}" font-size="13" font-weight="600">${escXml(slText)}</text>`,
          );
          slX += Math.round(measureTextPx(slText, 13) + 10);
          if (p.lockStatus === 'profit' || p.lockStatus === 'breakeven') {
            const isProfitLock = p.lockStatus === 'profit';
            const lockPill = renderPill(slX, r3Y + 5, isProfitLock ? '已锁盈' : '已保本', {
              bg: isProfitLock ? C.amberBg : C.skyBg,
              fg: isProfitLock ? C.amberBright : C.sky,
              border: isProfitLock ? C.amberBorder : C.skyBorder,
              fontSize: 11,
              height: 20,
              padX: 7,
            });
            parts.push(lockPill.svg);
            slX += lockPill.width + 8;
          }
          if (p.slDistPct !== null) {
            parts.push(
              `<text x="${slX}" y="${r3Y + 20}" fill="${C.muted}" font-size="12">距 ${p.slDistPct.toFixed(1)}%</text>`,
            );
          }
        }

        const hasValidTp = p.takeProfit !== null && Number.isFinite(p.takeProfit) && p.takeProfit > 0;
        const tpRight =
          hasValidTp && p.tpDistPct !== null
            ? `止盈 ${p.takeProfitText}  ·  距 ${p.tpDistPct.toFixed(1)}%`
            : hasValidTp
              ? `止盈 ${p.takeProfitText}`
              : '止盈 追踪 / 无固定';
        parts.push(
          `<text x="${CARD_WIDTH - PAD - 26}" y="${r3Y + 20}" text-anchor="end" fill="${C.textSec}" font-size="13" font-weight="600">${escXml(tpRight)}</text>`,
        );

        y += cardH + 12;
      }

      y += 6;
    }
  }

  const totalH = y + 24;
  parts.push(renderFooter(totalH - 12, '实时标价估算 · 保护单核验'));
  return wrapCanvas(totalH, parts.join(''));
}

export function renderPositionsCard(data: PositionsCardData): Buffer | null {
  return renderSvgToPng(buildPositionsCardSvg(data));
}

/* -------------------------------------------------------------------------- */
/*  3. Diagnostics Card (🩺 交易诊断)                                          */
/* -------------------------------------------------------------------------- */

export interface DiagnosticsCardData {
  traderId: number;
  traderName: string;
  isLive: boolean;
  modeLabel: string;
  timeText: string;
  totalTrades: number;
  wins: number;
  losses: number;
  netPnl: number;
  winRatePct: number;
  payoffRatio: number;
  profitFactor: number;
  totalFee: number;
  feeDragPct: number;
  counterfactual?: {
    evaluatedCount: number;
    savedLossCount: number;
    cutWinnerCount: number;
    neutralCount: number;
  };
  notes: Array<{ level: 'bad' | 'warn' | 'good' | 'info'; text: string }>;
}

export function buildDiagnosticsCardSvg(data: DiagnosticsCardData): string {
  const parts: string[] = [];
  parts.push(
    renderTopHeader({
      title: `交易诊断 · ${truncatePx(data.traderName, 340, 25)}`,
      accentColor: data.totalTrades > 0 ? pnlColor(data.netPnl) : C.sky,
      badge: {
        label: data.isLive ? '实盘' : '模拟',
        bg: data.isLive ? C.amberBg : C.skyBg,
        fg: data.isLive ? C.amberBright : C.sky,
        border: data.isLive ? C.amberBorder : C.skyBorder,
      },
      timeText: data.timeText,
      rightSubPill: {
        label: `${data.modeLabel} · #${data.traderId}`,
        bg: C.neutralBg,
        fg: C.textSec,
        border: C.neutralBorder,
      },
    }),
  );

  let y = 88;

  if (data.totalTrades === 0) {
    parts.push(
      `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="120" rx="16" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
        `<text x="${CARD_WIDTH / 2}" y="${y + 54}" text-anchor="middle" fill="${C.text}" font-size="18" font-weight="700">暂无已平仓样本</text>` +
        `<text x="${CARD_WIDTH / 2}" y="${y + 82}" text-anchor="middle" fill="${C.muted}" font-size="14">产生平仓成交后自动生成胜率、盈亏比与归因诊断</text>`,
    );
    y += 136;
  } else {
    // 4 宫格 KPI 卡片
    const gap = 12;
    const tileW = (INNER_W - gap * 3) / 4;
    const tileH = 96;
    const feeCol = data.feeDragPct >= 35 ? C.red : data.feeDragPct >= 20 ? C.amber : C.green;
    const pfText = data.profitFactor >= 99 ? '∞' : data.profitFactor.toFixed(2);
    const tiles = [
      {
        label: '已实现净盈亏',
        value: fmtSignedUsd(data.netPnl),
        sub: `共 ${data.totalTrades} 笔成交`,
        color: pnlColor(data.netPnl),
      },
      {
        label: '交易胜率',
        value: `${data.winRatePct.toFixed(1)}%`,
        sub: `${data.wins} 胜 · ${data.losses} 负`,
        color: data.winRatePct >= 50 ? C.green : C.amber,
      },
      {
        label: '盈亏比',
        value: `${data.payoffRatio.toFixed(2)}:1`,
        sub: `PF ${pfText}`,
        color: data.profitFactor >= 1.2 ? C.green : data.profitFactor >= 1 ? C.amber : C.red,
      },
      {
        label: '手续费吞噬',
        value: `${data.feeDragPct.toFixed(1)}%`,
        sub: `累计 ${fmtUsd(data.totalFee)}`,
        color: feeCol,
      },
    ];

    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i]!;
      const tx = PAD + i * (tileW + gap);
      parts.push(
        `<rect x="${tx.toFixed(1)}" y="${y}" width="${tileW.toFixed(1)}" height="${tileH}" rx="14" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
          `<text x="${(tx + 14).toFixed(1)}" y="${y + 24}" fill="${C.muted}" font-size="12">${escXml(tile.label)}</text>` +
          `<text x="${(tx + 14).toFixed(1)}" y="${y + 58}" fill="${tile.color}" font-size="24" font-weight="700">${escXml(tile.value)}</text>` +
          `<text x="${(tx + 14).toFixed(1)}" y="${y + 81}" fill="${C.dim}" font-size="12">${escXml(tile.sub)}</text>`,
      );
    }
    y += tileH + 14;

    // 胜负分布可视化条
    const barCardH = 66;
    const barX = PAD + 18;
    const barW = INNER_W - 36;
    const winRatio = Math.max(0, Math.min(1, data.wins / Math.max(1, data.totalTrades)));
    const winW = Math.round(barW * winRatio);
    parts.push(
      `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="${barCardH}" rx="14" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
        `<text x="${barX}" y="${y + 24}" fill="${C.textSec}" font-size="13" font-weight="600">胜负分布</text>` +
        `<text x="${CARD_WIDTH - PAD - 18}" y="${y + 24}" text-anchor="end" fill="${C.muted}" font-size="13">${data.wins} 胜 (${data.winRatePct.toFixed(1)}%) · ${data.losses} 负</text>` +
        `<rect x="${barX}" y="${y + 38}" width="${barW}" height="12" rx="6" fill="${C.red}" fill-opacity="0.72"/>`,
    );
    if (winW > 0) {
      parts.push(
        `<rect x="${barX}" y="${y + 38}" width="${Math.max(8, winW)}" height="12" rx="6" fill="${C.green}"/>`,
      );
    }
    y += barCardH + 14;
  }

  // 反事实统计条（如有样本）
  if (data.counterfactual && data.counterfactual.evaluatedCount > 0) {
    const cf = data.counterfactual;
    const cfH = 66;
    const barX = PAD + 18;
    const barW = INNER_W - 36;
    const total = Math.max(1, cf.savedLossCount + cf.neutralCount + cf.cutWinnerCount);
    const wSaved = Math.round((cf.savedLossCount / total) * barW);
    const wCut = Math.round((cf.cutWinnerCount / total) * barW);
    const wNeutral = Math.max(0, barW - wSaved - wCut);
    parts.push(
      `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="${cfH}" rx="14" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
        `<text x="${barX}" y="${y + 24}" fill="${C.textSec}" font-size="13" font-weight="600">反事实回溯 (${cf.evaluatedCount} 笔)</text>` +
        `<text x="${CARD_WIDTH - PAD - 18}" y="${y + 24}" text-anchor="end" fill="${C.muted}" font-size="13">躲坑 ${cf.savedLossCount} · 中性 ${cf.neutralCount} · 早下车 ${cf.cutWinnerCount}</text>` +
        `<rect x="${barX}" y="${y + 38}" width="${barW}" height="12" rx="6" fill="${C.surfaceAlt}"/>`,
    );
    let cx = barX;
    if (wSaved > 0) {
      parts.push(`<rect x="${cx}" y="${y + 38}" width="${wSaved}" height="12" rx="4" fill="${C.green}"/>`);
      cx += wSaved;
    }
    if (wNeutral > 0) {
      parts.push(`<rect x="${cx}" y="${y + 38}" width="${wNeutral}" height="12" fill="${C.dim}"/>`);
      cx += wNeutral;
    }
    if (wCut > 0) {
      parts.push(`<rect x="${cx}" y="${y + 38}" width="${wCut}" height="12" rx="4" fill="${C.amber}"/>`);
    }
    y += cfH + 14;
  }

  // 重点观察清单
  if (data.notes.length > 0) {
    const rowH = 34;
    const panelH = 44 + data.notes.length * rowH + 10;
    parts.push(
      `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="${panelH}" rx="14" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
        `<text x="${PAD + 18}" y="${y + 28}" fill="${C.textSec}" font-size="14" font-weight="700">重点观察与风控线索</text>`,
    );
    let ny = y + 48;
    for (const n of data.notes) {
      const dotCol =
        n.level === 'bad' ? C.red : n.level === 'warn' ? C.amber : n.level === 'good' ? C.green : C.sky;
      parts.push(
        `<circle cx="${PAD + 24}" cy="${ny + 10}" r="4.5" fill="${dotCol}"/>` +
          `<text x="${PAD + 38}" y="${ny + 15}" fill="${C.text}" font-size="14">${escXml(truncatePx(n.text, INNER_W - 56, 14))}</text>`,
      );
      ny += rowH;
    }
    y += panelH + 14;
  }

  const totalH = y + 24;
  parts.push(renderFooter(totalH - 12, '已平仓统计 · 含双边手续费'));
  return wrapCanvas(totalH, parts.join(''));
}

export function renderDiagnosticsCard(data: DiagnosticsCardData): Buffer | null {
  return renderSvgToPng(buildDiagnosticsCardSvg(data));
}

/* -------------------------------------------------------------------------- */
/*  4. Recent Trades Card (📋 最近成交)                                        */
/* -------------------------------------------------------------------------- */

export interface RecentTradeCardRow {
  symbolShort: string;
  isLong: boolean;
  leverage: number;
  netPnl: number;
  fee: number;
  reasonLabel: string;
  traderName: string;
  timeText: string;
}

export interface RecentTradesCardData {
  timeText: string;
  sumNet: number;
  wins: number;
  losses: number;
  rows: RecentTradeCardRow[];
}

export function buildRecentTradesCardSvg(data: RecentTradesCardData): string {
  const parts: string[] = [];
  const sumStyle = pnlPillStyle(data.sumNet);
  parts.push(
    renderTopHeader({
      title: '最近成交',
      accentColor: data.rows.length > 0 ? pnlColor(data.sumNet) : C.sky,
      badge:
        data.rows.length > 0
          ? {
              label: `近 ${data.rows.length} 笔 · ${data.wins}胜${data.losses}负`,
              bg: C.neutralBg,
              fg: C.textSec,
              border: C.neutralBorder,
            }
          : undefined,
      timeText: data.timeText,
      rightSubPill:
        data.rows.length > 0
          ? {
              label: `合计 ${fmtSignedUsd(data.sumNet)}`,
              bg: sumStyle.bg,
              fg: sumStyle.fg,
              border: sumStyle.border,
            }
          : undefined,
    }),
  );

  let y = 88;
  if (data.rows.length === 0) {
    parts.push(
      `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="110" rx="16" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
        `<text x="${CARD_WIDTH / 2}" y="${y + 62}" text-anchor="middle" fill="${C.muted}" font-size="17">暂无已平仓成交记录</text>`,
    );
    y += 126;
  } else {
    const rowH = 74;
    const panelH = data.rows.length * rowH + 16;
    parts.push(
      `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="${panelH}" rx="16" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>`,
    );

    let ry = y + 8;
    for (let i = 0; i < data.rows.length; i++) {
      const r = data.rows[i]!;
      const col = pnlColor(r.netPnl);
      if (i > 0) {
        parts.push(
          `<line x1="${PAD + 18}" y1="${ry}" x2="${CARD_WIDTH - PAD - 18}" y2="${ry}" stroke="${C.borderSoft}" stroke-width="1"/>`,
        );
      }
      // 左侧盈亏色条
      parts.push(`<rect x="${PAD + 12}" y="${ry + 15}" width="4" height="44" rx="2" fill="${col}"/>`);

      // 第 1 行：币种 + 方向杠杆 + 平仓原因徽章
      parts.push(
        `<text x="${PAD + 28}" y="${ry + 33}" fill="${C.text}" font-size="19" font-weight="700">${escXml(r.symbolShort)}</text>`,
      );
      let tagX = Math.round(PAD + 38 + measureTextPx(r.symbolShort, 19));
      const dirPill = renderPill(tagX, ry + 15, `${r.isLong ? '做多' : '做空'} ${r.leverage}x`, {
        bg: r.isLong ? C.greenBg : C.redBg,
        fg: r.isLong ? C.greenBright : C.redBright,
        border: r.isLong ? C.greenBorder : C.redBorder,
        fontSize: 12,
        height: 22,
        padX: 8,
      });
      parts.push(dirPill.svg);
      tagX += dirPill.width + 8;

      const reasonPill = renderPill(tagX, ry + 15, r.reasonLabel, {
        bg: C.neutralBg,
        fg: C.textSec,
        border: C.neutralBorder,
        fontSize: 12,
        height: 22,
        padX: 8,
      });
      parts.push(reasonPill.svg);

      // 第 2 行：机器人名 · 时间 · 手续费
      const metaLine = `${truncatePx(r.traderName, 200, 13)}  ·  ${r.timeText}  ·  双边费 ${fmtUsd(r.fee)}`;
      parts.push(
        `<text x="${PAD + 28}" y="${ry + 57}" fill="${C.muted}" font-size="13">${escXml(metaLine)}</text>`,
      );

      // 右侧净盈亏金额
      parts.push(
        `<text x="${CARD_WIDTH - PAD - 20}" y="${ry + 44}" text-anchor="end" fill="${col}" font-size="22" font-weight="700">${escXml(fmtSignedUsd(r.netPnl))}</text>`,
      );

      ry += rowH;
    }

    y += panelH + 14;
  }

  const totalH = y + 24;
  parts.push(renderFooter(totalH - 12, '金额为扣除双边手续费与资金费后的净盈亏'));
  return wrapCanvas(totalH, parts.join(''));
}

export function renderRecentTradesCard(data: RecentTradesCardData): Buffer | null {
  return renderSvgToPng(buildRecentTradesCardSvg(data));
}

/* -------------------------------------------------------------------------- */
/*  5. Traders Control Card (🤖 机器人列表)                                     */
/* -------------------------------------------------------------------------- */

export interface TradersControlCardItem {
  id: number;
  name: string;
  isLive: boolean;
  modeLabel: string;
  cycleMinutes: number;
  status: string;
  statusLabel: string;
  running: boolean;
  equity: number;
  totalPnl: number;
  returnPct: number;
  openCount: number;
}

export interface TradersControlCardData {
  timeText: string;
  runningCount: number;
  totalCount: number;
  items: TradersControlCardItem[];
}

export function buildTradersControlCardSvg(data: TradersControlCardData): string {
  const parts: string[] = [];
  parts.push(
    renderTopHeader({
      title: '机器人管理',
      accentColor: data.runningCount > 0 ? C.green : C.dim,
      badge: {
        label: `${data.runningCount} 运行中 / 共 ${data.totalCount} 台`,
        bg: data.runningCount > 0 ? C.greenBg : C.neutralBg,
        fg: data.runningCount > 0 ? C.greenBright : C.muted,
        border: data.runningCount > 0 ? C.greenBorder : C.neutralBorder,
      },
      timeText: data.timeText,
    }),
  );

  let y = 88;
  if (data.items.length === 0) {
    parts.push(
      `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="110" rx="16" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
        `<text x="${CARD_WIDTH / 2}" y="${y + 62}" text-anchor="middle" fill="${C.muted}" font-size="17">暂无机器人，请先在控制台创建</text>`,
    );
    y += 126;
  } else {
    for (const t of data.items) {
      const cardH = 98;
      const dotCol = statusDotColor(t.status, t.running);
      const accentBar = t.isLive ? C.amber : C.sky;
      parts.push(
        `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="${cardH}" rx="14" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
          `<rect x="${PAD}" y="${y + 14}" width="4" height="${cardH - 28}" rx="2" fill="${accentBar}"/>`,
      );

      parts.push(renderStatusDot(PAD + 24, y + 32, dotCol, 5));
      const nameStr = truncatePx(t.name, 290, 20);
      parts.push(
        `<text x="${PAD + 40}" y="${y + 39}" fill="${C.text}" font-size="20" font-weight="700">${escXml(nameStr)}</text>`,
      );
      let tagX = Math.round(PAD + 50 + measureTextPx(nameStr, 20));
      const acctPill = renderPill(tagX, y + 21, t.isLive ? '实盘' : '模拟', {
        bg: t.isLive ? C.amberBg : C.skyBg,
        fg: t.isLive ? C.amberBright : C.sky,
        border: t.isLive ? C.amberBorder : C.skyBorder,
        fontSize: 12,
        height: 22,
        padX: 8,
      });
      parts.push(acctPill.svg);
      tagX += acctPill.width + 8;
      const modePill = renderPill(tagX, y + 21, `${t.modeLabel} · ${t.cycleMinutes}m`, {
        bg: C.neutralBg,
        fg: C.textSec,
        border: C.neutralBorder,
        fontSize: 12,
        height: 22,
        padX: 8,
      });
      parts.push(modePill.svg);

      parts.push(
        `<text x="${PAD + 40}" y="${y + 72}" fill="${C.muted}" font-size="14">#${t.id}  ·  ${escXml(t.statusLabel)}  ·  当前持仓 ${t.openCount} 笔</text>`,
      );

      // 右侧净值 + 收益率
      const pCol = pnlColor(t.totalPnl);
      parts.push(
        `<text x="${CARD_WIDTH - PAD - 18}" y="${y + 42}" text-anchor="end" fill="${C.text}" font-size="24" font-weight="700">${escXml(fmtUsd(t.equity))}</text>` +
          `<text x="${CARD_WIDTH - PAD - 18}" y="${y + 72}" text-anchor="end" fill="${pCol}" font-size="14" font-weight="600">${escXml(`${fmtSignedUsd(t.totalPnl)} (${fmtSignedPct(t.returnPct)})`)}</text>`,
      );

      y += cardH + 12;
    }
  }

  const totalH = y + 24;
  parts.push(renderFooter(totalH - 12, '点下方按钮可发起安全启停（含二次确认）'));
  return wrapCanvas(totalH, parts.join(''));
}

export function renderTradersControlCard(data: TradersControlCardData): Buffer | null {
  return renderSvgToPng(buildTradersControlCardSvg(data));
}

/* -------------------------------------------------------------------------- */
/*  6. Daily / Today Report Card (☀️ 今日简报 / 每日早报)                       */
/* -------------------------------------------------------------------------- */

export interface DailyReportCardItem {
  id: number;
  name: string;
  isLive: boolean;
  modeLabel: string;
  status: string;
  statusLabel: string;
  running: boolean;
  periodNet: number;
  periodTrades: number;
  periodWinRatePct: number;
  periodFee: number;
  equity: number;
  totalPnl: number;
  returnPct: number;
  openCount: number;
}

export interface DailyReportCardData {
  title: string;
  periodLabel: string;
  periodBadge: string;
  timeText: string;
  items: DailyReportCardItem[];
}

export function buildDailyReportCardSvg(data: DailyReportCardData): string {
  const parts: string[] = [];
  const totalPeriodNet = data.items.reduce((s, x) => s + x.periodNet, 0);
  parts.push(
    renderTopHeader({
      title: data.title,
      accentColor: C.amber,
      badge: {
        label: data.periodBadge,
        bg: C.amberBg,
        fg: C.amberBright,
        border: C.amberBorder,
      },
      timeText: data.timeText,
    }),
  );

  let y = 88;
  const liveItems = data.items.filter((i) => i.isLive);
  const paperItems = data.items.filter((i) => !i.isLive);

  if (data.items.length === 0) {
    parts.push(
      `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="110" rx="16" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
        `<text x="${CARD_WIDTH / 2}" y="${y + 62}" text-anchor="middle" fill="${C.muted}" font-size="17">本周期暂无活跃机器人或成交记录</text>`,
    );
    y += 126;
  } else {
    const groups: Array<{ label: string; isLive: boolean; items: DailyReportCardItem[] }> = [];
    if (liveItems.length > 0) groups.push({ label: '实盘账户', isLive: true, items: liveItems });
    if (paperItems.length > 0) groups.push({ label: '模拟账户', isLive: false, items: paperItems });

    for (const g of groups) {
      const grpPill = renderPill(PAD, y, g.label, {
        bg: g.isLive ? C.amberBg : C.skyBg,
        fg: g.isLive ? C.amberBright : C.sky,
        border: g.isLive ? C.amberBorder : C.skyBorder,
        fontSize: 12,
        height: 22,
      });
      parts.push(grpPill.svg);
      y += 32;

      for (const item of g.items) {
        const cardH = 132;
        const pCol = pnlColor(item.periodNet);
        const dotCol = statusDotColor(item.status, item.running);
        parts.push(
          `<rect x="${PAD}" y="${y}" width="${INNER_W}" height="${cardH}" rx="14" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
            `<rect x="${PAD}" y="${y + 14}" width="4" height="${cardH - 28}" rx="2" fill="${g.isLive ? C.amber : C.sky}"/>`,
        );

        // Header
        parts.push(renderStatusDot(PAD + 24, y + 28, dotCol, 5));
        const nameStr = truncatePx(item.name, 340, 19);
        parts.push(
          `<text x="${PAD + 40}" y="${y + 34}" fill="${C.text}" font-size="19" font-weight="700">${escXml(nameStr)}</text>`,
        );
        const mPill = renderPill(Math.round(PAD + 50 + measureTextPx(nameStr, 19)), y + 17, item.modeLabel, {
          bg: C.neutralBg,
          fg: C.textSec,
          border: C.neutralBorder,
          fontSize: 12,
          height: 22,
          padX: 8,
        });
        parts.push(mPill.svg);
        parts.push(
          `<text x="${CARD_WIDTH - PAD - 18}" y="${y + 33}" text-anchor="end" fill="${C.muted}" font-size="13">#${item.id} · ${escXml(item.statusLabel)} · ${item.openCount} 仓</text>`,
        );

        // 下半区 3 列：周期净盈亏（大字） | 当前净值 | 累计表现
        const boxY = y + 54;
        const boxX = PAD + 18;
        const boxW = INNER_W - 36;
        parts.push(
          `<rect x="${boxX}" y="${boxY}" width="${boxW}" height="64" rx="10" fill="${C.surfaceAlt}" stroke="${C.borderSoft}" stroke-width="1"/>`,
        );

        const c1 = boxX;
        const c2 = boxX + 310;
        const c3 = boxX + 490;
        parts.push(
          `<line x1="${c2}" y1="${boxY + 10}" x2="${c2}" y2="${boxY + 54}" stroke="${C.borderSoft}" stroke-width="1"/>` +
            `<line x1="${c3}" y1="${boxY + 10}" x2="${c3}" y2="${boxY + 54}" stroke="${C.borderSoft}" stroke-width="1"/>`,
        );

        const periodMeta =
          item.periodTrades > 0
            ? `${item.periodTrades} 笔 · 胜率 ${item.periodWinRatePct}% · 费 ${fmtUsd(item.periodFee)}`
            : '本周期无平仓';
        parts.push(
          `<text x="${c1 + 14}" y="${boxY + 20}" fill="${C.muted}" font-size="12">${escXml(data.periodLabel)}</text>` +
            `<text x="${c1 + 14}" y="${boxY + 46}" fill="${pCol}" font-size="22" font-weight="700">${escXml(fmtSignedUsd(item.periodNet))}</text>` +
            `<text x="${c2 - 12}" y="${boxY + 46}" text-anchor="end" fill="${C.dim}" font-size="11">${escXml(periodMeta)}</text>`,
        );

        parts.push(
          `<text x="${c2 + 14}" y="${boxY + 20}" fill="${C.muted}" font-size="12">当前净值</text>` +
            `<text x="${c2 + 14}" y="${boxY + 46}" fill="${C.text}" font-size="20" font-weight="700">${escXml(fmtUsd(item.equity))}</text>`,
        );

        parts.push(
          `<text x="${c3 + 14}" y="${boxY + 20}" fill="${C.muted}" font-size="12">累计盈亏</text>` +
            `<text x="${c3 + 14}" y="${boxY + 46}" fill="${pnlColor(item.totalPnl)}" font-size="17" font-weight="700">${escXml(`${fmtSignedUsd(item.totalPnl)} (${fmtSignedPct(item.returnPct)})`)}</text>`,
        );

        y += cardH + 12;
      }
      y += 6;
    }
  }

  const totalH = y + 24;
  parts.push(renderFooter(totalH - 12, `北京时间 · 本周期合计 ${fmtSignedUsd(totalPeriodNet)}`));
  return wrapCanvas(totalH, parts.join(''), { accentGlow: '#52340b' });
}

export function renderDailyReportCard(data: DailyReportCardData): Buffer | null {
  return renderSvgToPng(buildDailyReportCardSvg(data));
}

/* -------------------------------------------------------------------------- */
/*  7. Position Open Push Card (开仓推送卡片)                                   */
/* -------------------------------------------------------------------------- */

export interface PositionOpenCardData {
  traderName: string;
  isLive: boolean;
  symbolShort: string;
  isLong: boolean;
  leverage: number;
  entryPriceText: string;
  notionalUsd: number;
  marginUsed?: number;
  stopLossText: string;
  slPct: number | null;
  takeProfitText: string;
  tpPct: number | null;
  rr: number | null;
  equity: number;
  timeText: string;
}

export function buildPositionOpenCardSvg(data: PositionOpenCardData): string {
  const accent = data.isLong ? C.green : C.red;
  const dirLabel = data.isLong ? '开多' : '开空';
  const height = 286;
  const parts: string[] = [];

  // 主卡片
  parts.push(
    `<rect x="${PAD}" y="22" width="${INNER_W}" height="228" rx="18" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
      `<rect x="${PAD}" y="38" width="6" height="196" rx="3" fill="${accent}"/>`,
  );

  // 顶部行：方向徽章 + 币种杠杆 + 占用保证金 | 右侧机器人名与时间
  const dirPill = renderPill(PAD + 24, 42, dirLabel, {
    bg: data.isLong ? C.greenBg : C.redBg,
    fg: data.isLong ? C.greenBright : C.redBright,
    border: data.isLong ? C.greenBorder : C.redBorder,
    fontSize: 16,
    height: 32,
    padX: 12,
    rx: 8,
    weight: 700,
  });
  parts.push(dirPill.svg);

  const symStr = `${data.symbolShort}  ${data.leverage}x`;
  parts.push(
    `<text x="${PAD + 36 + dirPill.width}" y="68" fill="${C.text}" font-size="28" font-weight="700">${escXml(symStr)}</text>`,
  );
  const marginUsd =
    typeof data.marginUsed === 'number' && Number.isFinite(data.marginUsed) && data.marginUsed > 0
      ? data.marginUsed
      : data.notionalUsd / Math.max(1, data.leverage);
  const marginX = Math.round(PAD + 50 + dirPill.width + measureTextPx(symStr, 28));
  const marginPill = renderPill(marginX, 45, `保证金 ${fmtUsd(marginUsd)}`, {
    bg: C.neutralBg,
    fg: C.textSec,
    border: C.neutralBorder,
    fontSize: 13,
    height: 26,
  });
  parts.push(marginPill.svg);

  const acctPill = renderRightPill(CARD_WIDTH - PAD - 20, 44, data.isLive ? '实盘' : '模拟', {
    bg: data.isLive ? C.amberBg : C.skyBg,
    fg: data.isLive ? C.amberBright : C.sky,
    border: data.isLive ? C.amberBorder : C.skyBorder,
    fontSize: 12,
    height: 24,
  });
  parts.push(acctPill.svg);
  parts.push(
    `<text x="${acctPill.leftX - 10}" y="61" text-anchor="end" fill="${C.textSec}" font-size="15" font-weight="600">${escXml(truncatePx(data.traderName, 200, 15))}</text>`,
  );

  // 中部 4 列核心价位
  const gridY = 96;
  const gridX = PAD + 22;
  const gridW = INNER_W - 44;
  const colW = gridW / 4;
  parts.push(
    `<rect x="${gridX}" y="${gridY}" width="${gridW}" height="82" rx="12" fill="${C.surfaceAlt}" stroke="${C.borderSoft}" stroke-width="1"/>`,
  );

  const cols = [
    { label: '开仓均价', value: data.entryPriceText, sub: '已成交', color: C.text },
    {
      label: '保护止损',
      value: data.stopLossText,
      sub: data.slPct !== null ? `距离 -${data.slPct.toFixed(1)}%` : '未设止损',
      color: data.slPct !== null ? C.redBright : C.amberBright,
    },
    {
      label: '目标止盈',
      value: data.tpPct !== null ? data.takeProfitText : '追踪 / 无固定',
      sub:
        data.tpPct !== null
          ? `+${data.tpPct.toFixed(1)}%${data.rr !== null ? ` · ${data.rr.toFixed(1)}R` : ''}`
          : '追踪止盈',
      color: data.tpPct !== null ? C.greenBright : C.muted,
    },
    { label: '当前权益', value: fmtUsd(data.equity), sub: '实时账户', color: C.text },
  ];

  for (let i = 0; i < cols.length; i++) {
    const col = cols[i]!;
    const cx = gridX + i * colW;
    if (i > 0) {
      parts.push(
        `<line x1="${cx.toFixed(1)}" y1="${gridY + 12}" x2="${cx.toFixed(1)}" y2="${gridY + 70}" stroke="${C.borderSoft}" stroke-width="1"/>`,
      );
    }
    parts.push(
      `<text x="${(cx + 14).toFixed(1)}" y="${gridY + 23}" fill="${C.muted}" font-size="12">${escXml(col.label)}</text>` +
        `<text x="${(cx + 14).toFixed(1)}" y="${gridY + 51}" fill="${col.color}" font-size="19" font-weight="700">${escXml(col.value)}</text>` +
        `<text x="${(cx + 14).toFixed(1)}" y="${gridY + 70}" fill="${C.dim}" font-size="12">${escXml(col.sub)}</text>`,
    );
  }

  // 底部盈亏比视觉条
  const barY = 198;
  const barW = gridW;
  const riskShare = data.rr !== null && data.rr > 0 ? 1 / (1 + data.rr) : 0.35;
  const riskW = Math.max(40, Math.min(barW - 40, Math.round(barW * riskShare)));
  parts.push(
    `<text x="${gridX}" y="${barY + 6}" fill="${C.muted}" font-size="12">风险回报结构</text>` +
      `<text x="${gridX + barW}" y="${barY + 6}" text-anchor="end" fill="${C.textSec}" font-size="12">${data.rr !== null ? `1R 风险 : ${data.rr.toFixed(2)}R 目标` : '开仓执行完毕'}</text>` +
      `<rect x="${gridX}" y="${barY + 16}" width="${riskW - 2}" height="10" rx="5" fill="${C.red}" fill-opacity="0.78"/>` +
      `<rect x="${gridX + riskW + 2}" y="${barY + 16}" width="${barW - riskW - 2}" height="10" rx="5" fill="${C.green}" fill-opacity="0.82"/>`,
  );

  parts.push(renderFooter(height - 12, `开仓通知 · ${data.timeText}`));
  return wrapCanvas(height, parts.join(''), { accentGlow: data.isLong ? '#064e3b' : '#581226' });
}

export function renderPositionOpenCard(data: PositionOpenCardData): Buffer | null {
  return renderSvgToPng(buildPositionOpenCardSvg(data));
}

/* -------------------------------------------------------------------------- */
/*  8. Trade Closed Push Poster Card (平仓战报海报卡)                            */
/* -------------------------------------------------------------------------- */

export interface TradeClosedCardData {
  traderName: string;
  isLive: boolean;
  symbolShort: string;
  isLong: boolean;
  leverage: number;
  netPnl: number;
  fee: number;
  reasonLabel: string;
  holdText: string;
  equity?: number;
  timeText: string;
}

export function buildTradeClosedCardSvg(data: TradeClosedCardData): string {
  const isWin = data.netPnl >= 0;
  const accent = isWin ? C.green : C.red;
  const height = 296;
  const parts: string[] = [];

  parts.push(
    `<rect x="${PAD}" y="22" width="${INNER_W}" height="238" rx="18" fill="${C.surface}" stroke="${C.border}" stroke-width="1"/>` +
      `<rect x="${PAD}" y="38" width="6" height="206" rx="3" fill="${accent}"/>`,
  );

  // 顶部栏：平仓盈利/触发止损 徽章 + 机器人名 + 实盘/模拟
  const badgePill = renderPill(PAD + 24, 42, isWin ? '平仓落袋' : '止损离场', {
    bg: isWin ? C.greenBg : C.redBg,
    fg: isWin ? C.greenBright : C.redBright,
    border: isWin ? C.greenBorder : C.redBorder,
    fontSize: 14,
    height: 28,
    padX: 12,
    weight: 700,
  });
  parts.push(badgePill.svg);

  const reasonPill = renderPill(PAD + 34 + badgePill.width, 44, data.reasonLabel, {
    bg: C.neutralBg,
    fg: C.textSec,
    border: C.neutralBorder,
    fontSize: 13,
    height: 24,
  });
  parts.push(reasonPill.svg);

  const acctPill = renderRightPill(CARD_WIDTH - PAD - 20, 44, data.isLive ? '实盘' : '模拟', {
    bg: data.isLive ? C.amberBg : C.skyBg,
    fg: data.isLive ? C.amberBright : C.sky,
    border: data.isLive ? C.amberBorder : C.skyBorder,
    fontSize: 12,
    height: 24,
  });
  parts.push(acctPill.svg);
  parts.push(
    `<text x="${acctPill.leftX - 10}" y="61" text-anchor="end" fill="${C.textSec}" font-size="15" font-weight="600">${escXml(truncatePx(data.traderName, 220, 15))}</text>`,
  );

  // 中间 Hero：超大净盈亏金额 + 右侧币种方向杠杆
  parts.push(
    `<text x="${PAD + 24}" y="148" fill="${accent}" font-size="52" font-weight="700">${escXml(fmtSignedUsd(data.netPnl))}</text>`,
  );
  parts.push(
    `<text x="${CARD_WIDTH - PAD - 22}" y="128" text-anchor="end" fill="${C.text}" font-size="26" font-weight="700">${escXml(data.symbolShort)}</text>` +
      `<text x="${CARD_WIDTH - PAD - 22}" y="154" text-anchor="end" fill="${C.muted}" font-size="15" font-weight="600">${data.isLong ? '做多' : '做空'} · ${data.leverage}x 杠杆</text>`,
  );

  // 底部 3 列数据条
  const barY = 178;
  const barX = PAD + 22;
  const barW = INNER_W - 44;
  const cols = [
    { label: '持仓时长', value: data.holdText, color: C.text },
    { label: '双边手续费', value: fmtUsd(data.fee), color: C.textSec },
    {
      label: '最新账户权益',
      value: data.equity !== undefined && Number.isFinite(data.equity) ? fmtUsd(data.equity) : '—',
      color: C.text,
    },
  ];
  const colW = barW / cols.length;
  parts.push(
    `<rect x="${barX}" y="${barY}" width="${barW}" height="64" rx="12" fill="${C.surfaceAlt}" stroke="${C.borderSoft}" stroke-width="1"/>`,
  );
  for (let i = 0; i < cols.length; i++) {
    const col = cols[i]!;
    const cx = barX + i * colW;
    if (i > 0) {
      parts.push(
        `<line x1="${cx.toFixed(1)}" y1="${barY + 12}" x2="${cx.toFixed(1)}" y2="${barY + 52}" stroke="${C.borderSoft}" stroke-width="1"/>`,
      );
    }
    parts.push(
      `<text x="${(cx + 16).toFixed(1)}" y="${barY + 23}" fill="${C.muted}" font-size="12">${escXml(col.label)}</text>` +
        `<text x="${(cx + 16).toFixed(1)}" y="${barY + 49}" fill="${col.color}" font-size="19" font-weight="700">${escXml(col.value)}</text>`,
    );
  }

  parts.push(renderFooter(height - 12, `平仓战报 · ${data.timeText}`));
  return wrapCanvas(height, parts.join(''), { accentGlow: isWin ? '#065f46' : '#6b1228' });
}

export function renderTradeClosedCard(data: TradeClosedCardData): Buffer | null {
  return renderSvgToPng(buildTradeClosedCardSvg(data));
}
