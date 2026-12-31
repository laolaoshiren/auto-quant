/**
 * Telegram Bot API 10.1+ 原生富消息（`sendRichMessage` / `editMessageText.rich_message`）
 * 与语义着色按钮（`InlineKeyboardButton.style`）纯函数构建器。
 *
 * 设计约束：
 *   1. 严格使用显式类型化 `blocks` JSON（避免 HTML 实体解析 400 风险与用户名称注入）；
 *   2. 面向 360–430px 手机窄屏：表格默认 `is_compact` + `is_striped`，严格控制列宽与右对齐数字；
 *   3. 面向手机锁屏/下拉通知：所有主动推送的 `blocks[0]`（标题）与 `blocks[1]`（摘要行）承载全部核心要素；
 *   4. 所有发送路径都必须同时保留经典 HTML `fallbackText`，配合 `isWithinTelegramRichLimits` 与传输层自动降级，确保零消息丢失。
 */

import {
  isAiNative,
  isManagedRiskProfileId,
  isPortfolioQuantProfileId,
  MOMENTUM_SNIPER_PROFILES,
  PORTFOLIO_QUANT_PROFILES,
  portfolioQuantProfileFor,
  type PortfolioQuantProfileId,
  type TraderMode,
  type TraderRiskProfileId,
} from '@aq/shared';

/** Telegram Bot API 9.4+ `InlineKeyboardButton.style` 语义色枚举（省略为默认中性色）。 */
export type TelegramButtonStyle = 'primary' | 'success' | 'danger';

/** Telegram Bot API 10.1+ `RichMessageButton.style`（多出无边框 `link` 轻链）。 */
export type TelegramRichButtonStyle = TelegramButtonStyle | 'link';

/**
 * Telegram 富卡片配色主题（持久化在 `settings.telegram_rich_theme`）：
 * - `'pills'`（默认 · 方案 A）：表格单元格内鲜亮红/绿/蓝原生胶囊（零 `<mark>`，对比度最高）；
 * - `'bar'`（保留 · 方案 D）：标题下方鲜亮 KPI 色条 + 极简干爽表格 + 底部无边框 `link` 轻链。
 */
export type TelegramRichCardTheme = 'pills' | 'bar';

export const TELEGRAM_RICH_THEME_KEY = 'telegram_rich_theme';
export const DEFAULT_TELEGRAM_RICH_THEME: TelegramRichCardTheme = 'pills';
/** 装饰型鲜亮胶囊的无副作用回调数据（`TelegramBotController` 静默 ack，不闪烁 typing）。 */
export const TELEGRAM_NOOP_CALLBACK = 'ui:noop';

export function normalizeTelegramRichTheme(raw: unknown): TelegramRichCardTheme {
  return raw === 'bar' ? 'bar' : 'pills';
}

export function telegramRichThemeLabel(theme: TelegramRichCardTheme): string {
  return theme === 'bar' ? '方案 D · 顶部色条' : '方案 A · 鲜亮胶囊';
}

export type TelegramRichAlign = 'left' | 'center' | 'right';
export type TelegramRichValign = 'top' | 'middle' | 'bottom';

export interface TelegramRichMessageButton {
  text: TelegramRichText;
  style?: TelegramRichButtonStyle;
  callback_data?: string;
  disabled?: Record<string, never>;
}

export type TelegramRichText =
  | string
  | TelegramRichText[]
  | {
      type: 'bold' | 'italic' | 'code' | 'marked' | 'underline' | 'strikethrough';
      text: TelegramRichText;
    }
  | {
      type: 'button';
      button: TelegramRichMessageButton;
    };

export interface TelegramRichTableCell {
  text?: TelegramRichText;
  is_header?: true;
  colspan?: number;
  rowspan?: number;
  align: TelegramRichAlign;
  valign: TelegramRichValign;
}

export interface TelegramRichListItem {
  label?: TelegramRichText;
  blocks: TelegramRichBlock[];
}

export type TelegramRichBlock =
  | { type: 'heading'; size: 1 | 2 | 3 | 4 | 5 | 6; text: TelegramRichText }
  | { type: 'paragraph'; text: TelegramRichText }
  | { type: 'divider' }
  | { type: 'footer'; text: TelegramRichText }
  | { type: 'blockquote'; blocks: TelegramRichBlock[]; credit?: TelegramRichText }
  | { type: 'expandable_blockquote'; blocks: TelegramRichBlock[]; credit?: TelegramRichText }
  | { type: 'details'; summary: TelegramRichText; blocks: TelegramRichBlock[]; is_open?: true }
  | {
      type: 'table';
      cells: TelegramRichTableCell[][];
      is_bordered?: true;
      is_striped?: true;
      is_compact?: true;
      caption?: TelegramRichText;
    }
  | {
      type: 'buttons';
      buttons: TelegramRichMessageButton[];
      align?: TelegramRichAlign;
    }
  | { type: 'list'; items: TelegramRichListItem[] };

export interface TelegramInputRichMessage {
  blocks: TelegramRichBlock[];
  skip_entity_detection?: boolean;
}

/** 预留安全余量的 Rich Message 限制（官方上限 32,768 UTF-8 字符 / 500 块 / 20 列）。 */
export const TELEGRAM_RICH_SAFE_MAX_CHARS = 30_000;
export const TELEGRAM_RICH_SAFE_MAX_BLOCKS = 450;
export const TELEGRAM_RICH_MAX_TABLE_COLS = 20;

/* -------------------------------------------------------------------------- */
/*  RichText & Block Primitives                                                */
/* -------------------------------------------------------------------------- */

export function rtBold(text: TelegramRichText): TelegramRichText {
  return { type: 'bold', text };
}

export function rtCode(text: TelegramRichText): TelegramRichText {
  return { type: 'code', text };
}

export function rtMarked(text: TelegramRichText): TelegramRichText {
  return { type: 'marked', text };
}

/** 根据数值正负返回原生语义色（正绿 / 负红 / 近似零返回 `undefined` 保持克制纯文字）。 */
export function tgPnlButtonStyle(value: number, eps = 0.005): TelegramButtonStyle | undefined {
  if (!Number.isFinite(value) || Math.abs(value) < eps) return undefined;
  return value > 0 ? 'success' : 'danger';
}

/** 方案 A 鲜亮内联彩色胶囊（使用 `callback_data` 避免客户端把 `disabled` 按钮灰化，默认绑定无副作用 `ui:noop`）。 */
export function rtPill(
  text: string,
  style?: TelegramButtonStyle,
  callbackData: string = TELEGRAM_NOOP_CALLBACK,
): TelegramRichText {
  return {
    type: 'button',
    button: {
      text,
      ...(style ? { style } : {}),
      callback_data: callbackData,
    },
  };
}

/**
 * 按当前主题渲染带盈亏极性的单元格文本（零 `<mark>`）：
 * - `pills`（方案 A）：非零盈亏走鲜亮绿/红胶囊，零值保持干爽纯文本；
 * - `bar`（方案 D）：干爽粗体 + 极简 `🟢/🔴/⚪` 圆点（表格行高最紧凑）。
 */
export function rtThemedPnl(
  theme: TelegramRichCardTheme,
  text: string,
  value: number,
  options?: { eps?: number; dotOnBar?: boolean; callbackData?: string },
): TelegramRichText {
  const eps = options?.eps ?? 0.005;
  const style = tgPnlButtonStyle(value, eps);
  if (theme === 'pills') {
    return style ? rtPill(text, style, options?.callbackData ?? TELEGRAM_NOOP_CALLBACK) : text;
  }
  if (options?.dotOnBar === false) {
    return rtBold(text);
  }
  const dot = style === 'success' ? '🟢' : style === 'danger' ? '🔴' : '⚪';
  return rtBold(`${dot} ${text}`);
}

/** 方案 D 独立行内按钮色条 / 无边框 `link` 轻链块（1–8 枚）。 */
export function richButtonRow(
  buttons: ReadonlyArray<TelegramRichMessageButton | null | undefined | false>,
  align: TelegramRichAlign = 'left',
): TelegramRichBlock | null {
  const clean = buttons.filter((b): b is TelegramRichMessageButton => Boolean(b)).slice(0, 8);
  if (clean.length === 0) return null;
  return {
    type: 'buttons',
    align,
    buttons: clean,
  };
}

export function richHeading(
  text: TelegramRichText,
  size: 1 | 2 | 3 | 4 | 5 | 6 = 4,
): TelegramRichBlock {
  return { type: 'heading', size, text };
}

export function richParagraph(text: TelegramRichText): TelegramRichBlock {
  return { type: 'paragraph', text };
}

export function richDivider(): TelegramRichBlock {
  return { type: 'divider' };
}

export function richFooter(text: TelegramRichText): TelegramRichBlock {
  return { type: 'footer', text };
}

export function richQuote(
  lines: ReadonlyArray<TelegramRichText | null | undefined | false>,
): TelegramRichBlock | null {
  const clean = lines.filter((l): l is TelegramRichText => Boolean(l));
  if (clean.length === 0) return null;
  return {
    type: 'blockquote',
    blocks: clean.map((text) => ({ type: 'paragraph', text })),
  };
}

export function richDetails(
  summary: TelegramRichText,
  blocks: ReadonlyArray<TelegramRichBlock | null | undefined | false>,
  isOpen = false,
): TelegramRichBlock | null {
  const clean = blocks.filter((b): b is TelegramRichBlock => Boolean(b));
  if (clean.length === 0) return null;
  return {
    type: 'details',
    summary,
    blocks: clean,
    ...(isOpen ? { is_open: true as const } : {}),
  };
}

/** 2 列键值紧凑指标表（左项名 / 右数值，无冗余表头，手机端如金融 App 详情卡片般清爽）。 */
export function richKvTable(
  rows: ReadonlyArray<[string, TelegramRichText] | null | undefined | false>,
  options?: { bordered?: boolean; striped?: boolean; compact?: boolean; caption?: TelegramRichText },
): TelegramRichBlock | null {
  const valid = rows.filter((r): r is [string, TelegramRichText] => Array.isArray(r));
  if (valid.length === 0) return null;
  const cells: TelegramRichTableCell[][] = valid.map(([label, value]) => [
    { text: label, align: 'left', valign: 'middle' },
    { text: value, align: 'right', valign: 'middle' },
  ]);
  return {
    type: 'table',
    cells,
    ...(options?.bordered ? { is_bordered: true as const } : {}),
    ...(options?.striped !== false ? { is_striped: true as const } : {}),
    ...(options?.compact !== false ? { is_compact: true as const } : {}),
    ...(options?.caption ? { caption: options.caption } : {}),
  };
}

export interface RichTableColumn {
  text: string;
  align?: TelegramRichAlign;
}

export interface RichTableCellInput {
  text: TelegramRichText;
  align?: TelegramRichAlign;
  colspan?: number;
}

/** 多列原生数据表（默认 compact + striped，加粗表头，列对齐严格继承表头）。 */
export function richDataTable(
  headers: ReadonlyArray<RichTableColumn>,
  rows: ReadonlyArray<ReadonlyArray<TelegramRichText | RichTableCellInput>>,
  options?: { bordered?: boolean; striped?: boolean; compact?: boolean; caption?: TelegramRichText },
): TelegramRichBlock | null {
  if (headers.length === 0 || rows.length === 0) return null;
  const colAligns: TelegramRichAlign[] = headers.map((h) => h.align ?? 'left');
  const headerRow: TelegramRichTableCell[] = headers.map((h, idx) => ({
    text: rtBold(h.text),
    is_header: true,
    align: colAligns[idx] ?? 'left',
    valign: 'middle',
  }));
  const bodyRows: TelegramRichTableCell[][] = rows.map((row) =>
    row.map((cell, idx) => {
      if (
        typeof cell === 'object' &&
        cell !== null &&
        !Array.isArray(cell) &&
        !('type' in cell) &&
        'text' in cell
      ) {
        return {
          text: cell.text,
          align: cell.align ?? colAligns[idx] ?? 'left',
          valign: 'middle',
          ...(cell.colspan && cell.colspan > 1 ? { colspan: cell.colspan } : {}),
        };
      }
      return {
        text: cell,
        align: colAligns[idx] ?? 'left',
        valign: 'middle',
      };
    }),
  );
  return {
    type: 'table',
    cells: [headerRow, ...bodyRows],
    ...(options?.bordered ? { is_bordered: true as const } : {}),
    ...(options?.striped !== false ? { is_striped: true as const } : {}),
    ...(options?.compact !== false ? { is_compact: true as const } : {}),
    ...(options?.caption ? { caption: options.caption } : {}),
  };
}

/** 组装 `InputRichMessage`（默认开启 `skip_entity_detection`，防止 `$` / `/` 被误识别为蓝色链接）。 */
export function buildRichMessage(
  blocks: ReadonlyArray<TelegramRichBlock | null | undefined | false>,
  options?: { skipEntityDetection?: boolean },
): TelegramInputRichMessage {
  const clean = blocks.filter((b): b is TelegramRichBlock => Boolean(b));
  return {
    blocks: clean,
    skip_entity_detection: options?.skipEntityDetection ?? true,
  };
}

/* -------------------------------------------------------------------------- */
/*  Measurement, Limit Guard & Plain-Text Flattening                           */
/* -------------------------------------------------------------------------- */

function flattenRichText(rt: TelegramRichText | undefined): string {
  if (rt === undefined) return '';
  if (typeof rt === 'string') return rt;
  if (Array.isArray(rt)) return rt.map(flattenRichText).join('');
  if (rt.type === 'button') return flattenRichText(rt.button.text);
  return flattenRichText(rt.text);
}

/** 按阅读顺序展平 `InputRichMessage` 为纯文本（用于长度统计、锁屏预览核验与单测断言）。 */
export function flattenRichMessageText(msg: TelegramInputRichMessage): string {
  const lines: string[] = [];
  const walk = (block: TelegramRichBlock): void => {
    switch (block.type) {
      case 'heading':
      case 'paragraph':
      case 'footer':
        lines.push(flattenRichText(block.text));
        break;
      case 'divider':
        lines.push('---');
        break;
      case 'blockquote':
      case 'expandable_blockquote':
        for (const inner of block.blocks) walk(inner);
        if (block.credit) lines.push(flattenRichText(block.credit));
        break;
      case 'details':
        lines.push(flattenRichText(block.summary));
        for (const inner of block.blocks) walk(inner);
        break;
      case 'table':
        if (block.caption) lines.push(flattenRichText(block.caption));
        for (const row of block.cells) {
          lines.push(row.map((c) => flattenRichText(c.text)).join(' | '));
        }
        break;
      case 'buttons':
        lines.push(block.buttons.map((b) => flattenRichText(b.text)).join(' · '));
        break;
      case 'list':
        for (const item of block.items) {
          if (item.label) lines.push(flattenRichText(item.label));
          for (const inner of item.blocks) walk(inner);
        }
        break;
    }
  };
  for (const b of msg.blocks) walk(b);
  return lines.filter((l) => l.length > 0).join('\n');
}

export function measureRichMessage(msg: TelegramInputRichMessage): {
  chars: number;
  blocks: number;
  maxColumns: number;
} {
  let chars = 0;
  let blocks = 0;
  let maxColumns = 0;

  const countText = (rt: TelegramRichText | undefined): void => {
    if (!rt) return;
    chars += flattenRichText(rt).length;
  };

  const walk = (block: TelegramRichBlock): void => {
    blocks += 1;
    switch (block.type) {
      case 'heading':
      case 'paragraph':
      case 'footer':
        countText(block.text);
        break;
      case 'divider':
        break;
      case 'blockquote':
      case 'expandable_blockquote':
        for (const inner of block.blocks) walk(inner);
        countText(block.credit);
        break;
      case 'details':
        countText(block.summary);
        for (const inner of block.blocks) walk(inner);
        break;
      case 'table':
        countText(block.caption);
        for (const row of block.cells) {
          blocks += 1;
          const cols = row.reduce((sum, c) => sum + (c.colspan ?? 1), 0);
          if (cols > maxColumns) maxColumns = cols;
          for (const c of row) countText(c.text);
        }
        break;
      case 'buttons':
        for (const btn of block.buttons) countText(btn.text);
        break;
      case 'list':
        for (const item of block.items) {
          blocks += 1;
          countText(item.label);
          for (const inner of item.blocks) walk(inner);
        }
        break;
    }
  };

  for (const b of msg.blocks) walk(b);
  return { chars, blocks, maxColumns };
}

export function isWithinTelegramRichLimits(msg: TelegramInputRichMessage): boolean {
  if (!Array.isArray(msg.blocks) || msg.blocks.length === 0) return false;
  const m = measureRichMessage(msg);
  return (
    m.chars > 0 &&
    m.chars <= TELEGRAM_RICH_SAFE_MAX_CHARS &&
    m.blocks > 0 &&
    m.blocks <= TELEGRAM_RICH_SAFE_MAX_BLOCKS &&
    m.maxColumns <= TELEGRAM_RICH_MAX_TABLE_COLS
  );
}

/* -------------------------------------------------------------------------- */
/*  Mobile Naming, Model Tag & Compact Labels                                  */
/* -------------------------------------------------------------------------- */

function trimLabel(raw: string, maxChars: number): string {
  const s = raw.trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(2, maxChars - 1))}…`;
}

/**
 * 为多台机器人生成**绝不重名**的紧凑短名（用于切换按钮与窄屏表格）。
 *
 * 痛点修复：当多台赛马机器人共享前缀（如 `AI 原生 · DS4.1 Flash` / `AI 原生 · MiniMax M4` /
 * `AI 原生 · Hy4 Flash`）时，旧 `tgShortBotName` 会把三台都截成「AI 原生」导致无法区分。
 * 本函数仅在发生前缀碰撞时自动改取后段区分名（如 `DS4.1 Flash` / `MiniMax M4` / `Hy4 Flash`），
 * 仍碰撞则追加 `#id`；无碰撞的机器人保持原短名（如 `印钞机`、`纯量化对照`）。
 */
export function tgDisambiguatedBotNames(
  items: ReadonlyArray<{ id: number; name: string }>,
  maxChars = 11,
): Map<number, string> {
  const segments = items.map((item) => {
    const parts = item.name
      .split(/[·|｜/—]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const primary = parts[0] ?? item.name.trim();
    const secondary = parts.length > 1 ? parts.slice(1).join(' ') : '';
    return { id: item.id, primary, secondary, full: item.name.trim() };
  });

  const primaryCounts = new Map<string, number>();
  for (const seg of segments) {
    primaryCounts.set(seg.primary, (primaryCounts.get(seg.primary) ?? 0) + 1);
  }

  const draft = segments.map((seg) => {
    const collided = (primaryCounts.get(seg.primary) ?? 0) > 1;
    const chosen = collided && seg.secondary ? seg.secondary : seg.primary;
    return { id: seg.id, label: trimLabel(chosen || `#${seg.id}`, maxChars) };
  });

  const finalCounts = new Map<string, number>();
  for (const d of draft) {
    finalCounts.set(d.label, (finalCounts.get(d.label) ?? 0) + 1);
  }

  const out = new Map<number, string>();
  for (const d of draft) {
    if ((finalCounts.get(d.label) ?? 0) > 1) {
      const idTag = ` #${d.id}`;
      out.set(d.id, `${trimLabel(d.label, Math.max(2, maxChars - idTag.length))}${idTag}`);
    } else {
      out.set(d.id, d.label);
    }
  }
  return out;
}

function prettifyModelLeaf(rawModel: string): { label: string; tiny: string; isFree: boolean } {
  const trimmed = rawModel.trim();
  const slashIdx = trimmed.lastIndexOf('/');
  const leaf = slashIdx >= 0 && slashIdx < trimmed.length - 1 ? trimmed.slice(slashIdx + 1) : trimmed;
  const lower = leaf.toLowerCase();
  const isFree = lower.includes('free');

  if (lower === 'deepseek-v4.1-flash') return { label: 'DS4.1 Flash', tiny: 'DS4.1', isFree };
  if (lower === 'deepseek-v4.1') return { label: 'DS4.1', tiny: 'DS4.1', isFree };
  if (lower.startsWith('deepseek-')) {
    const rest = leaf.slice('deepseek-'.length).toUpperCase();
    return { label: trimLabel(`DS ${rest}`, 13), tiny: trimLabel(`DS${rest}`, 8), isFree };
  }
  if (lower === 'minimax-m4') return { label: 'MiniMax M4', tiny: 'M4', isFree };
  if (lower === 'hy4flash-free') return { label: 'Hy4 Free', tiny: 'Hy4免费', isFree: true };
  if (lower.includes('hy4flash')) return { label: 'Hy4 Flash', tiny: 'Hy4', isFree };
  return {
    label: trimLabel(leaf || '未知模型', 14),
    tiny: trimLabel(leaf || '—', 8),
    isFree,
  };
}

/** 解析 V4.5 / V5 组合量化四档（严格 4 档无 turbo）的 Telegram 展示标签（缺省安全回落 `balanced`，零飘移存量机器人）。 */
export function tgPortfolioQuantProfileLabel(
  profile?: TraderRiskProfileId | string | null,
): {
  id: PortfolioQuantProfileId;
  label: string;
  shortLabel: string;
  tiny: string;
} {
  const spec = portfolioQuantProfileFor(profile);
  const tinyMap: Record<PortfolioQuantProfileId, string> = {
    adaptive: '组合·动态',
    conservative: '组合·稳健',
    balanced: '组合·平衡',
    aggressive: '组合·进取',
  };
  return {
    id: spec.id,
    label: spec.label,
    shortLabel: spec.shortLabel,
    tiny: tinyMap[spec.id],
  };
}

/** 解析机器人展示模型短签（与前端 `resolveTraderModelDisplay` 保持同一口径）。 */
export function tgCompactModelTag(params: {
  mode: TraderMode;
  modelId?: string | null;
  defaultModelId?: string | null;
  aiNativeUsePresetModel?: boolean;
  aiManagedUsePresetModel?: boolean;
  managedRiskProfile?: TraderRiskProfileId | string | null;
  portfolioAiAssistEnabled?: boolean;
  sniperAiConfirmEnabled?: boolean;
}): { label: string; tiny: string; isFree: boolean } {
  if (params.mode === 'momentum_sniper') {
    if (params.sniperAiConfirmEnabled === true) {
      const m =
        params.modelId && params.modelId.trim().length > 0
          ? prettifyModelLeaf(params.modelId)
          : params.defaultModelId && params.defaultModelId.trim().length > 0
            ? prettifyModelLeaf(params.defaultModelId)
            : { label: 'AI 终审', tiny: '狙击+AI', isFree: false };
      return {
        label: `动量狙击+AI · ${m.label}`,
        tiny: `狙击·${m.tiny}`,
        isFree: m.isFree,
      };
    }
    if (isManagedRiskProfileId(params.managedRiskProfile)) {
      const spec = MOMENTUM_SNIPER_PROFILES[params.managedRiskProfile];
      return {
        label: `0 Token · 动量狙击 · ${spec.shortLabel}`,
        tiny: `狙击·${spec.shortLabel}`,
        isFree: true,
      };
    }
    return { label: '0 Token · 动量狙击', tiny: '动量狙击', isFree: true };
  }
  if (params.mode === 'portfolio_quant') {
    if (params.portfolioAiAssistEnabled === true) {
      const m =
        params.modelId && params.modelId.trim().length > 0
          ? prettifyModelLeaf(params.modelId)
          : params.defaultModelId && params.defaultModelId.trim().length > 0
            ? prettifyModelLeaf(params.defaultModelId)
            : { label: 'AI 协同', tiny: '组合+AI', isFree: false };
      return {
        label: `量化组合+AI · ${m.label}`,
        tiny: `组合·${m.tiny}`,
        isFree: m.isFree,
      };
    }
    if (isPortfolioQuantProfileId(params.managedRiskProfile)) {
      const spec = PORTFOLIO_QUANT_PROFILES[params.managedRiskProfile];
      const meta = tgPortfolioQuantProfileLabel(spec.id);
      return {
        label: `0 Token · 量化组合 · ${spec.label}`,
        tiny: meta.tiny,
        isFree: true,
      };
    }
    return { label: '0 Token · 量化组合', tiny: '量化组合', isFree: true };
  }
  if (params.mode === 'quant') {
    return { label: '0 Token', tiny: '0 Token', isFree: true };
  }
  const fallbackDefault =
    params.defaultModelId && params.defaultModelId.trim().length > 0
      ? params.defaultModelId.trim()
      : null;
  const unsetTag = { label: '未设默认', tiny: '未设', isFree: false };
  if (params.mode === 'ai_managed' && params.aiManagedUsePresetModel !== false) {
    return fallbackDefault ? prettifyModelLeaf(fallbackDefault) : unsetTag;
  }
  if (isAiNative(params.mode) && params.aiNativeUsePresetModel === true) {
    return fallbackDefault ? prettifyModelLeaf(fallbackDefault) : unsetTag;
  }
  if (params.modelId && params.modelId.trim().length > 0) {
    return prettifyModelLeaf(params.modelId);
  }
  if (isAiNative(params.mode) || params.mode === 'ai_managed') {
    return fallbackDefault ? prettifyModelLeaf(fallbackDefault) : unsetTag;
  }
  return { label: '默认模型', tiny: '默认', isFree: false };
}

/** 窄屏 4 列成交表使用的 2 字紧凑平仓结果标签（避免 375px 手机折行）。 */
export function tgCompactCloseLabel(closeReason: string, netPnl: number): string {
  const r = closeReason.toLowerCase();
  if (r.includes('partial')) return '分批';
  if (r.includes('take_profit') || r === 'tp') return '止盈';
  if (r.includes('stop_loss') || r === 'sl' || r.includes('trailing')) {
    if (netPnl > 0.05) return '锁盈';
    if (netPnl >= -0.2) return '保本';
    return '止损';
  }
  if (r.includes('liquidat')) return '强平';
  if (r.includes('manual')) return '手动';
  if (r.includes('time')) return '超时';
  return netPnl > 0.05 ? '获利' : netPnl >= -0.2 ? '保本' : '平仓';
}

/* -------------------------------------------------------------------------- */
/*  Inline Keyboard Style & Error Classification Helpers                       */
/* -------------------------------------------------------------------------- */

export interface StyledInlineButtonLike {
  text: string;
  callback_data: string;
  style?: TelegramButtonStyle;
}

export function hasStyledInlineButtons(markup: unknown): boolean {
  if (!markup || typeof markup !== 'object' || !('inline_keyboard' in markup)) return false;
  const rows = (markup as { inline_keyboard?: unknown }).inline_keyboard;
  if (!Array.isArray(rows)) return false;
  return rows.some(
    (row) =>
      Array.isArray(row) &&
      row.some((btn) => Boolean(btn && typeof btn === 'object' && 'style' in btn && (btn as { style?: unknown }).style)),
  );
}

/** 移除 `inline_keyboard` 上所有 `style` 字段（用于旧版/受限网关拒绝 `style` 时的无损重试）。 */
export function stripInlineButtonStyles<T>(markup: T): T {
  if (!markup || typeof markup !== 'object' || !('inline_keyboard' in markup)) {
    return markup;
  }
  const rows = (markup as unknown as { inline_keyboard: StyledInlineButtonLike[][] }).inline_keyboard;
  return {
    inline_keyboard: rows.map((row) =>
      row.map(({ text, callback_data }) => ({ text, callback_data })),
    ),
  } as unknown as T;
}

export function isTelegramNotModifiedError(error?: string): boolean {
  return Boolean(error && error.toLowerCase().includes('message is not modified'));
}

export function isTelegramStyleError(error?: string): boolean {
  if (!error) return false;
  const lower = error.toLowerCase();
  return lower.includes('style') || lower.includes('reply_markup') || lower.includes('inline keyboard button');
}

/** 判断 `editMessageText` 失败是否属于"原消息本身不可编辑"（如图片卡/已删除），此时不应做同 messageId 降级重试。 */
export function isTelegramUneditableError(error?: string): boolean {
  if (!error) return false;
  const lower = error.toLowerCase();
  return (
    lower.includes('message to edit not found') ||
    lower.includes("message can't be edited") ||
    lower.includes('there is no text in the message')
  );
}
