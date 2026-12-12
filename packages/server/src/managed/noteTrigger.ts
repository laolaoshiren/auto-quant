/**
 * LLM 观察笔记结构化价位触发器与零 Token 触达检测引擎（`packages/server/src/managed/noteTrigger.ts`）
 *
 * 设计目标（纯函数 · 零 I/O · 零 DB 迁移强依赖）：
 *   1. 从中英文自由文本 `triggerCondition` 中精准提取三类可监控价位条件：
 *      - `zone`：回踩/反抽区间（如 `0.0512-0.0522`、`0.0512~0.0522`、`0.0512 至 0.0522`、`0.0512到0.0522`）或单价回踩/反抽位；
 *      - `break_above`：向上突破/站上/收回（如 `收上 0.0543`、`突破 152.4`、`站上 0.9580`、`站回 0.001690`、`上破 2.183`）；
 *      - `break_below`：向下跌破/失守（如 `收破 0.2870`、`跌破 0.0182`、`失守 0.2830`、`下破 1685`）。
 *   2. 严防误提取：屏蔽百分比、量比/ATR/R 倍数、K 线周期与根数、AI500/RSI 指标分数、SL/TP/止损/止盈目标价、否定词（不破/假突破），
 *      并识别失效/删除条件（`isInvalidation: true`），同时支持按 `referencePrice` 过滤偏离 > 35% 的异常数值。
 *   3. 供 `anomalyWake.ts` 与 `autoTrader.ts` 直接调用，实现零 LLM Token 的 3 分钟笔记触达扫描与自动唤醒。
 */

import { normalizeSymbol } from '@aq/shared';

import type { ManagedNote } from './notes.js';

/* -------------------------------------------------------------------------- */
/*  Constants & Public Types                                                   */
/* -------------------------------------------------------------------------- */

/** 默认区间触达容差（百分比点数：0.25 表示 0.25% = 0.0025）。 */
export const DEFAULT_NOTE_ZONE_TOLERANCE_PCT = 0.25;

/** 突破/跌破触发允许的新鲜追近带宽（百分比点数：2.0 表示现价超过突破位 >2% 视为过期已走远，不再反复唤醒）。 */
export const DEFAULT_NOTE_BREAK_PROXIMITY_PCT = 2.0;

/** 仅靠 15m 影线扫入区间时，现价距区间边缘的最大允许偏离（百分比点数：1.2%）。 */
const NOTE_ZONE_WICK_MAX_DRIFT_PCT = 1.2;

/** 传入 referencePrice 时允许的最大价格偏离比例（> 35% 视为数量级误匹配直接丢弃）。 */
export const NOTE_TRIGGER_MAX_REFERENCE_DEVIATION_RATIO = 0.35;

/** 同一区间上下沿允许的最大比值（防把跨量级无关数字误拼成价格区间）。 */
const NOTE_TRIGGER_MAX_ZONE_SPAN_RATIO = 1.35;

/** 退休反例阈值（与 `notes.ts` 的 `NOTE_MAX_COUNTEREXAMPLES` 保持一致）。 */
const NOTE_RETIRED_COUNTEREXAMPLES = 3;

/** 观察笔记价位直连触发允许生效的最低 AI500 总分门禁（对齐 watchThreshold=65 与 RiskEngine `score >= 65`，拦截 <65 弱势/僵尸盘）。 */
export const NOTE_TRIGGER_MIN_AI500_SCORE = 65;

/**
 * 统一校验触达观察笔记价位的候选标的是否满足与 `RiskEngine` 同口径的实时准入条件：
 *   - 轻量预筛（默认 `requireTradable=false`）：AI500 ≥ 65
 *   - 完整准入终筛（`requireTradable=true`，供 `cycle.ts` / `anomalyWake.ts` / `autoTrader.ts`）：
 *     与 `RiskEngine` Switch B 1:1 对齐，必须同向命中三类可执行原型达标（`qualified === true && archetype !== 'compression'`）
 *     或 `score >= strongThreshold`（防 `<strongThreshold` 未达标标的误唤醒 LLM 空转或贴 `★笔记触发已到位` 误导开单被拒）
 *   - 非顺向贴墙（`wallBlocked !== true`）
 *   - 非逆 BTC 4h 宏观格局（`counterMacro !== true`）
 *   - 若笔记带明确方向（long/short），须与标的实时趋势方向不相反
 */
export function isNoteTriggerCandidateEligible(
  cand: {
    score: number;
    bias?: 'long' | 'short' | 'neutral';
    wallBlocked?: boolean;
    counterMacro?: boolean;
    qualified?: boolean;
    archetype?: string;
  },
  noteBias?: 'long' | 'short' | 'neutral',
  options?: {
    strongThreshold?: number;
    requireTradable?: boolean;
  },
): boolean {
  if (cand.wallBlocked === true) return false;
  if (cand.counterMacro === true) return false;
  if (
    noteBias !== undefined &&
    noteBias !== 'neutral' &&
    cand.bias !== undefined &&
    cand.bias !== 'neutral' &&
    cand.bias !== noteBias
  ) {
    return false;
  }
  if (options?.requireTradable === true) {
    const strongThr = options.strongThreshold ?? 75;
    if (cand.qualified === true && cand.archetype !== 'compression') {
      return true;
    }
    return cand.score >= strongThr;
  }
  return cand.score >= NOTE_TRIGGER_MIN_AI500_SCORE;
}

export type NoteTriggerKind = 'zone' | 'break_above' | 'break_below';

export interface ParsedNotePriceTrigger {
  kind: NoteTriggerKind;
  low: number;
  high: number;
  label: string;
  isInvalidation?: boolean;
}

export interface NoteTriggerPriceSnapshot {
  price: number;
  barHigh?: number;
  barLow?: number;
}

export interface NoteTriggerMatch {
  note: ManagedNote;
  trigger: ParsedNotePriceTrigger;
  currentPrice: number;
  barLow: number;
  barHigh: number;
  reason: string;
}

export interface EvaluateNotePriceTriggersInput {
  notes: readonly ManagedNote[];
  priceBySymbol: ReadonlyMap<string, NoteTriggerPriceSnapshot>;
  heldSymbols: ReadonlySet<string>;
  pendingSymbols: ReadonlySet<string>;
  cooldownUntilBySymbol: ReadonlyMap<string, number>;
  nowMs: number;
  /** 区间触达容差（百分比点数，默认 `0.25` 表示 `0.25%` = `0.0025`）。 */
  zoneTolerancePct?: number;
  /** 可选回调：当观察笔记被现价穿破结构失效位时通知调用方（如供监控或软淘汰）。 */
  onInvalidated?: (note: ManagedNote, currentPrice: number) => void;
}

/* -------------------------------------------------------------------------- */
/*  Internal Clause Splitting & Non-Price Masking                              */
/* -------------------------------------------------------------------------- */

const INVALIDATION_RE =
  /(?:(?:则|即|就|直接|立即)?(?:删除|作废|失效|证伪|撤销|取消|放弃|废弃|移除|清掉|淘汰)|(?:失效|证伪|反例)(?:条件|位|价|线)?\s*[:：]?|假破位|假突破|突破失败|跌破失败|转观望|不抄底|不摸顶|\b(?:invalidat(?:e|ed|ion)|invalid|delete|cancel|discard|void|abandon)\b)/i;

/** 纯持仓退出/止盈/维持观察子句（无新开仓意图时标记为非开仓触发，避免平仓后的旧持仓笔记误唤醒开新单）。 */
const EXIT_OR_HOLD_ACTION_RE =
  /(?:余仓全平|全部平仓|全部离场|全离场|平仓离场|清仓|全平|余仓减|仅\s*TP|TP\s*顺延|原限价.*持有|继续持有|撤单观望|不加仓)/i;

const ENTRY_ACTION_RE =
  /(?:market|limit|开多|开空|做多|做空|入场|进场|进多|进空|追多|追空|买多|卖空|挂(?:多|空|单)|(?:市价|限价|半仓)[^；;。\n]{0,6}(?:多|空)|多半仓|空半仓)/i;

const CONDITION_OPENER_RE =
  /(?:若|如果|如|一旦|(?:失效|证伪|反例)(?:条件|位|价|线)?\s*[:：]|invalidation\s*[:：]|invalidate\b|delete\s+if\b|cancel\s+if\b)/i;

const PRICE_TOKEN_SRC = String.raw`(?:\$\s*)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)`;
const PRICE_LOOKBEHIND = String.raw`(?<![A-Za-z0-9_+-]|\d\.)`;
const PRICE_LOOKAHEAD = String.raw`(?![A-Za-z0-9_%％xX×]|\.\d)`;

/** 将匹配片段替换成等长空格，防止相邻 token 粘连且保留字符偏移。 */
function maskWithSpaces(text: string, regex: RegExp): string {
  return text.replace(regex, (m) => ' '.repeat(m.length));
}

function parsePriceLiteral(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

function formatTriggerPrice(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const abs = Math.abs(value);
  if (abs === 0) return '0';
  let decimals: number;
  if (abs >= 1000) decimals = 2;
  else if (abs >= 10) decimals = 3;
  else if (abs >= 1) decimals = 4;
  else if (abs >= 0.01) decimals = 5;
  else if (abs >= 0.0001) decimals = 6;
  else decimals = 8;
  return value.toFixed(decimals).replace(/\.?0+$/, '');
}

/**
 * 清理模型文本中的非价格数字干扰项（保持长度对齐）：
 *   1. 日期/时刻/盈亏比（2026-12-01、06:00、1:2.5）
 *   2. 止损/止盈目标价（SL / TP / TP1 / 止损 / 止盈 / 第一目标 / 目标价 及其紧随区间/列表）
 *   3. 百分比与基点（55%、1.2%、50-60%、1.2%-2.5%、15bps、-16pp）
 *   4. 倍数/量比/ATR/R/杠杆（2.0x、1.2-1.8x、1.5×ATR、1.5 ATR、2倍、+1.5R、10x）
 *   5. AI500/RSI/评分/费率/仓位等明确非价格指标数值（AI500 ≥ 75、75 分、量比≥2.0、RSI<30、$20M）
 *   6. K 线周期、根数、时长、序号与技术指标名内嵌数字（15m、4h、1m、3 根、EMA20、ATR14、RSI7）
 */
function maskNonPriceTokens(clause: string): string {
  let out = clause;

  // 1) ISO 日期、时钟时间、比例（1:2.5）
  out = maskWithSpaces(out, /\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g);
  out = maskWithSpaces(out, /\b\d{1,2}:\d{2}(?::\d{2})?\b/g);

  // 2) SL / TP / 止损 / 止盈 / 目标价（含紧随区间如 `TP 0.0560-0.0580` 或斜杠列表 `止盈 0.056/0.060`）
  out = maskWithSpaces(
    out,
    /(?:(?<![A-Za-z])(?:stop[\s_-]?loss|take[\s_-]?profit|SL|TP\d*)(?![A-Za-z])|(?:第一|第二|第三|追踪|移动|保本)?(?:止损|止盈)(?:位|价|线|区间|目标|参考)?|(?:第一|第二|第三)目标(?:位|价)?|目标价)\s*(?:[:：=≈~@<>≤≥]|设在?|放在?|在|至|到|看|约|为|低于|高于|下方|上方|below|above|at|near|to)*\s*(?:\$\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s*(?:[-–—−~～/、]|至|到)\s*(?:\$\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)*(?:\s*[%％])?/gi,
  );

  // 3) 盈亏比冒号形式（放在 SL/TP 后避免干扰 `TP1:0.058`）
  out = maskWithSpaces(out, /(?<![A-Za-z\d.])\d+(?:\.\d+)?\s*:\s*\d+(?:\.\d+)?(?![:\d])/g);

  // 4) 百分比 / 基点 / 百分点（含区间 `50-60%`、`1.2%-2.5%`）
  out = maskWithSpaces(
    out,
    /(?<![\d.])[+-]?\d+(?:\.\d+)?\s*(?:[%％])?\s*[-–—−~～]\s*[+-]?\d+(?:\.\d+)?\s*(?:[%％]|bps?\b|pp\b)/gi,
  );
  out = maskWithSpaces(out, /(?<![\d.])[+-]?\d+(?:\.\d+)?\s*(?:[%％]|bps?\b|pp\b)/gi);

  // 5) 量比/ATR/杠杆/R 倍数（含 `1.2x-1.8x`、`1.2-1.8x`、`1.5×ATR`、`1.5 ATR`、`2倍`、`+1.5R`）
  out = maskWithSpaces(
    out,
    /(?<![\d.])[+-]?\d+(?:\.\d+)?\s*(?:[xX×*]\s*)?[-–—−~～]\s*[+-]?\d+(?:\.\d+)?\s*(?:[xX×*]\s*(?:ATR\d*|量|倍|杠杆)?|倍(?:量|ATR)?|ATR\d*|R\b)/gi,
  );
  out = maskWithSpaces(
    out,
    /(?<![\d.])[+-]?\d+(?:\.\d+)?\s*(?:[xX×*]\s*(?:ATR\d*|量|倍|杠杆)?|倍(?:量|ATR)?|ATR\d*|R\b)/gi,
  );

  // 6) 明确带前缀的非价格指标数值（AI500 ≥ 75、评分≥75、量比≥2.0、缩量<1.2、RSI<30、资金费率、仓位等）
  out = maskWithSpaces(
    out,
    /(?:(?:(?<![A-Za-z])(?:AI500|RSI\d*|ADX\d*|ATR\d*|ER|CVD|vol(?:ume)?[\s_-]?ratio|score|confidence|leverage|funding|R:R|RR|position|size|notional|margin)(?![A-Za-z]))|(?:量比|换手率?|杠杆|评分|得分|分数|置信度|Taker(?:买比|卖比|比率)?|盈亏比|仓位|名义|保证金|资金费率|费率|实体占比|下影占比|上影占比))\s*(?:[:：=≈<>≤≥]|>=|<=|大于|小于|高于|低于|超过|不足|达到?|在)*\s*[+-]?\d+(?:\.\d+)?(?:\s*[-–—−~～至到]\s*[+-]?\d+(?:\.\d+)?)?(?:\s*(?:[%％分倍xX×]|[KMB]\b|USDT\b|USDC\b|USD\b|U\b))?/gi,
  );
  // `缩量<1.2` / `放量≥2.0`（必须紧跟比较符号，避免误伤 `缩量回踩 0.0512`）
  out = maskWithSpaces(
    out,
    /(?:缩量|放量)\s*(?:>=|<=|[<>≤≥])\s*\d+(?:\.\d+)?(?:\s*[xX×倍])?/gi,
  );

  // 7) 金额缩放单位（$20M、100K、1.5B、20M）与 AI500 评分后缀（75 分、70-80分）
  out = maskWithSpaces(out, /\$\s*\d+(?:\.\d+)?\s*[KMB]\b/gi);
  out = maskWithSpaces(out, /\b\d+(?:\.\d+)?\s*[MB]\b/g);

  // 8) K 线周期、中文根数/时长/分数/次数、英文 bars/candles/points
  out = maskWithSpaces(
    out,
    /\b\d+(?:\s*[-–—−~～]\s*\d+)?\s*(?:mins?|minutes?|hrs?|hours?|days?|weeks?|wk|[mhdwHDW])(?![A-Za-z0-9])/g,
  );
  out = maskWithSpaces(
    out,
    /(?<![\d.])\d+(?:\.\d+)?(?:\s*[-–—−~～]\s*\d+(?:\.\d+)?)?\s*(?:根(?:[Kk]线|阳线|阴线|实体)?|条|分钟|小时|天|日|周|月|秒|次|轮|笔|单|档|层|格|分(?!钟)|个?(?:周期|波段|台阶))/g,
  );
  out = maskWithSpaces(
    out,
    /\b\d+(?:\s*[-–—−~～]\s*\d+)?\s*(?:bars?|candles?|periods?|cycles?|times?|pts?|points?|scores?)\b/gi,
  );

  // 9) 指标名内嵌数字（保留均线后括号内的价格如 `EMA20(149.8)`，屏蔽 `EMA20` 本身及 `RSI(14)`/`AI500`/`Top 6`）
  out = maskWithSpaces(out, /\b(?:EMA|SMA|WMA|VWMA|MA|BOLL)\s*\d+\b/gi);
  out = maskWithSpaces(out, /\b(?:RSI|ATR|ADX|CCI|MFI|ROC|AI|Top|Lv)\s*\(?\s*\d+(?:\.\d+)?\s*\)?/gi);

  // 10) 序号/轮次前缀（`#51`、`Cycle #51`、`第2次`、句首 `1)`/`A)`）
  out = maskWithSpaces(out, /(?:Cycle\s*)?#\d+\b/gi);
  out = maskWithSpaces(out, /第\s*\d+\s*(?:次|轮|根|阶段|步)/g);
  out = maskWithSpaces(out, /^\s*(?:方案|计划|Plan)?\s*[A-Da-d1-4]\s*[)）.、:：]/);

  // 11) 否定/假突破描述（如 `不破 0.0505`、`未跌破 0.0505`、`假突破 0.0543`、`假跌破 0.2870`），避免被误抽成突破/跌破触发
  out = maskWithSpaces(
    out,
    /(?:不|未|未能|没|没有|尚未|假|伪)(?:破|跌破|失守|下破|收破|突破|上破|站上|收上|收回|站稳)\s*(?:\$\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s*(?:上方|下方|之上|之下|以上|以下))?/g,
  );

  return out;
}

/**
 * 将自由文本触发条件切分为原子子句，并保留每个子句是否属于失效/删除条件：
 *   - 按 `;`/`；`/`\n`/`。`/`|` 主分隔符切分；
 *   - 抽出括号内的失效说明（如 `（若放量站上 0.2963 则删除）`）；
 *   - 按 `A)`/`B)`/`方案A`/`方案B` 及逗号后的 `若`/`如果`/`失效：` 切分，但绝不把 `若...，则删除` 拆散！
 */
function splitTriggerClauses(rawText: string): Array<{ text: string; isInvalidation: boolean }> {
  const normalized = rawText.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];

  // 第一步：将含失效关键词的括号子句拆为独立分号片段（如 `回踩 0.2936-0.2950（若站上 0.2963 则删除）`）
  const extractedParens: string[] = [];
  const withoutInvalidParens = normalized.replace(/[（(]([^()（）]{3,120})[）)]/g, (full, inner: string) => {
    if (INVALIDATION_RE.test(inner) && /\d/.test(inner)) {
      extractedParens.push(inner.trim());
      return ' ';
    }
    return full;
  });

  const primaryParts = [
    ...withoutInvalidParens.split(/[;；\n。|｜]+/),
    ...extractedParens,
  ]
    .map((s) => s.trim())
    .filter(Boolean);

  const clauses: string[] = [];

  for (const part of primaryParts) {
    // 第二步：按方案标签（如 `，B)` / ` B)` / `，方案B`）切分
    const planSplit = part
      .split(/(?:(?<=^|[\s,，、]))(?=(?:[A-Da-d][)）]|方案\s*[A-D1-4]|计划\s*[A-D1-4]))/g)
      .map((s) => s.replace(/^[,，、\s]+/, '').trim())
      .filter(Boolean);

    for (const seg of planSplit) {
      // 第三步：按逗号后的条件引导词（`若`/`如果`/`一旦`/`失效：`）切分，不拆 `若...，则删除`
      const openerSplit = seg
        .split(new RegExp(`[,，]\\s*(?=${CONDITION_OPENER_RE.source})`, 'i'))
        .map((s) => s.trim())
        .filter(Boolean);

      for (const sub of openerSplit) {
        // 第四步：处理无 `若` 引导的逗号并列失效尾句，例如 `突破 2.183，跌破 2.05 则作废`
        const commaIdx = sub.search(/[,，]/);
        if (commaIdx > 0 && INVALIDATION_RE.test(sub)) {
          const commaParts = sub.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
          if (commaParts.length >= 2) {
            const tail = commaParts[commaParts.length - 1]!;
            const head = commaParts.slice(0, -1).join('，');
            // 仅当尾句自身同时含失效词与数字（价格），且前句不含失效词时才拆分
            if (INVALIDATION_RE.test(tail) && /\d/.test(tail) && !INVALIDATION_RE.test(head) && /\d/.test(head)) {
              clauses.push(head, tail);
              continue;
            }
          }
        }
        clauses.push(sub);
      }
    }
  }

  return clauses.map((text) => ({
    text,
    isInvalidation:
      INVALIDATION_RE.test(text) || (EXIT_OR_HOLD_ACTION_RE.test(text) && !ENTRY_ACTION_RE.test(text)),
  }));
}

/* -------------------------------------------------------------------------- */
/*  Trigger Extraction Regexes                                                 */
/* -------------------------------------------------------------------------- */

const NEGATION_LOOKBEHIND = String.raw`(?<!不|未|未能|没|没有|尚未|非|假|伪|勿|别|防|避免|拒绝)`;

const OPTIONAL_ANCHOR_BRIDGE = String.raw`(?:[\s]*(?:前高|前低|日高|日低|区间上沿|区间下沿|价值区上沿|价值区下沿|上沿|下沿|颈线|支撑位?|阻力位?|压力位?|关键位|均线|趋势线|中轴|边界|POC|VAH|VAL|VWAP|OB|FVG|至|到|在|于|位|线|价|点|level|zone|support|resistance|high|low|to|at|near|around|into)){0,3}[\s:：≈~@（(]*`;

// 1) 区间回踩/反抽：0.0512-0.0522 / 0.0512~0.0522 / 0.0512 至 0.0522 / 0.0512到0.0522 / 0.0512 to 0.0522
const ZONE_RANGE_RE = new RegExp(
  `${PRICE_LOOKBEHIND}${PRICE_TOKEN_SRC}\\s*(?:[-–—−~～]|至|到|\\bto\\b)\\s*${PRICE_TOKEN_SRC}${PRICE_LOOKAHEAD}`,
  'gi',
);

// 2) 向下跌破/失守（须优先于通用 `突破`，避免 `向下突破` 被误判为向上）
const BREAK_BELOW_PREFIX_RE = new RegExp(
  `${NEGATION_LOOKBEHIND}(?:` +
    `向下突破|向下跌破|有效跌破|放量跌破|带量跌破|收盘跌破|收跌破|放量下破|放量收破|有效下破|实体收破|实体跌破|` +
    `收破|跌破|失守|下破|砸破|击穿|跌穿|打穿|穿破|破位|收下|收盘破|` +
    `(?:收盘|收|价格|现价)\\s*(?:低于|<=|≤|<)|` +
    `\\b(?:breaks?\\s+below|breakdown(?:\\s+below)?|closes?\\s+below|drops?\\s+below|falls?\\s+below|loses?)\\b` +
    `)${OPTIONAL_ANCHOR_BRIDGE}${PRICE_TOKEN_SRC}${PRICE_LOOKAHEAD}`,
  'gi',
);

// 3) 向上突破/站上/收回
const BREAK_ABOVE_PREFIX_RE = new RegExp(
  `${NEGATION_LOOKBEHIND}(?:` +
    `向上突破|有效突破|放量突破|带量突破|强势突破|收盘突破|放量站上|收盘站上|放量收上|放量收回|有效站上|有效收复|` +
    `收上|突破|站上|站回|站稳|上破|收回|收复|收稳|冲破|涨破|拉破|攻破|升破|越过|` +
    `(?:收盘|收|价格|现价)\\s*(?:高于|>=|≥|>)|` +
    `\\b(?:breaks?\\s+above|breakout(?:\\s+above)?|closes?\\s+above|reclaims?|crosses?\\s+above)\\b` +
    `)${OPTIONAL_ANCHOR_BRIDGE}${PRICE_TOKEN_SRC}${PRICE_LOOKAHEAD}`,
  'gi',
);

// 4) 单价回踩/反抽/测试位（如 `回踩 POC 149.8`、`反抽 0.9165 限价空`）
const SINGLE_ZONE_RE = new RegExp(
  `${NEGATION_LOOKBEHIND}(?:` +
    `缩量回踩|放量反抽|回踩|反抽|回调|回撤|回落至|回落到|反弹至|反弹到|回测|测试|触及|触碰|抵达|到达|埋伏|` +
    `\\b(?:retests?|pullback(?:\\s+to)?|bounce(?:\\s+to)?|retrace(?:\\s+to)?|touch(?:es)?)\\b` +
    `)${OPTIONAL_ANCHOR_BRIDGE}${PRICE_TOKEN_SRC}${PRICE_LOOKAHEAD}`,
  'gi',
);

// 5) 后置方向词（如 `收盘在 0.0543 上方`、`若 0.2963 上方企稳则删除`、`收盘在 0.2870 下方`）
const BREAK_ABOVE_POSTFIX_RE = new RegExp(
  `${NEGATION_LOOKBEHIND}(?:收盘在|收盘于|收在|收于|收盘|涨至|涨到|拉至|重回|若|如果|如|一旦|价格|现价|站稳在?)\\s*${PRICE_LOOKBEHIND}${PRICE_TOKEN_SRC}${PRICE_LOOKAHEAD}\\s*(?:上方|之上|以上)`,
  'gi',
);

const BREAK_BELOW_POSTFIX_RE = new RegExp(
  `${NEGATION_LOOKBEHIND}(?:收盘在|收盘于|收在|收于|收盘|跌至|跌到|落至|砸至|若|如果|如|一旦|价格|现价)\\s*${PRICE_LOOKBEHIND}${PRICE_TOKEN_SRC}${PRICE_LOOKAHEAD}\\s*(?:下方|之下|以下)`,
  'gi',
);

interface Span {
  start: number;
  end: number;
}

function overlapsAny(span: Span, consumed: readonly Span[]): boolean {
  return consumed.some((c) => span.start < c.end && span.end > c.start);
}

function isWithinReferenceDeviation(low: number, high: number, referencePrice?: number | null): boolean {
  if (referencePrice === null || referencePrice === undefined) return true;
  if (!Number.isFinite(referencePrice) || referencePrice <= 0) return true;
  const mid = (low + high) / 2;
  const deviation = Math.abs(mid - referencePrice) / referencePrice;
  return deviation <= NOTE_TRIGGER_MAX_REFERENCE_DEVIATION_RATIO + 1e-9;
}

function inferZonePrefix(clauseBefore: string): string {
  const recent = clauseBefore.slice(-18);
  if (/反抽|反弹|bounce/i.test(recent)) return '反抽区间';
  if (/回踩|回调|回撤|回测|retest|pullback/i.test(recent)) return '回踩区间';
  return '区间';
}

function extractCompactVerb(matchText: string, fallback: string): string {
  const trimmed = matchText.trim();
  const chinese = trimmed.match(
    /收上|突破|站上|站回|站稳|上破|收回|收复|收稳|冲破|收破|跌破|失守|下破|砸破|击穿|跌穿|破位|回踩|反抽|回调|回撤|回测|测试|触及/,
  );
  if (chinese) return chinese[0];
  return fallback;
}

/* -------------------------------------------------------------------------- */
/*  Public Pure API                                                            */
/* -------------------------------------------------------------------------- */

/**
 * 从中英文观察笔记触发条件文本中解析结构化价位触发器（零 I/O 纯函数）。
 *
 * @param triggerCondition 笔记中的 `triggerCondition` 文本
 * @param referencePrice 可选参考现价；传入 > 0 时自动过滤偏离 > 35% 的离谱误匹配
 */
export function parseNotePriceTriggers(
  triggerCondition: string,
  referencePrice?: number | null,
): ParsedNotePriceTrigger[] {
  if (!triggerCondition || typeof triggerCondition !== 'string') return [];

  const clauses = splitTriggerClauses(triggerCondition);
  const results: ParsedNotePriceTrigger[] = [];
  const seen = new Set<string>();

  const pushTrigger = (trigger: ParsedNotePriceTrigger): void => {
    if (!Number.isFinite(trigger.low) || !Number.isFinite(trigger.high)) return;
    if (trigger.low <= 0 || trigger.high <= 0) return;
    const low = Math.min(trigger.low, trigger.high);
    const high = Math.max(trigger.low, trigger.high);
    if (high / low > NOTE_TRIGGER_MAX_ZONE_SPAN_RATIO) return;
    if (!isWithinReferenceDeviation(low, high, referencePrice)) return;

    const dedupeKey = `${trigger.kind}:${low}:${high}:${trigger.isInvalidation ? '1' : '0'}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    const out: ParsedNotePriceTrigger = {
      kind: trigger.kind,
      low,
      high,
      label: trigger.label,
    };
    if (trigger.isInvalidation) {
      out.isInvalidation = true;
    }
    results.push(out);
  };

  for (const clause of clauses) {
    const masked = maskNonPriceTokens(clause.text);
    const consumed: Span[] = [];
    const invPrefix = clause.isInvalidation ? '失效：' : '';
    let clauseHasEntryZone = false;

    // 1) 区间回踩/反抽（优先级最高，先占位防单价规则重复提取端点）
    for (const match of masked.matchAll(ZONE_RANGE_RE)) {
      const idx = match.index ?? 0;
      const span: Span = { start: idx, end: idx + match[0].length };
      if (overlapsAny(span, consumed)) continue;

      const rawA = match[1]!;
      const rawB = match[2]!;
      const a = parsePriceLiteral(rawA);
      const b = parsePriceLiteral(rawB);
      if (a === null || b === null) continue;
      const low = Math.min(a, b);
      const high = Math.max(a, b);
      if (high / low > NOTE_TRIGGER_MAX_ZONE_SPAN_RATIO) continue;

      consumed.push(span);
      const prefix = inferZonePrefix(clause.text.slice(0, idx));
      const lowStr = a <= b ? rawA.replace(/,/g, '') : rawB.replace(/,/g, '');
      const highStr = a <= b ? rawB.replace(/,/g, '') : rawA.replace(/,/g, '');
      if (!clause.isInvalidation) clauseHasEntryZone = true;
      pushTrigger({
        kind: 'zone',
        low,
        high,
        label: `${invPrefix}${prefix} ${lowStr}-${highStr}`,
        isInvalidation: clause.isInvalidation || undefined,
      });
    }

    // 2) 单价回踩/反抽（置于突破之前：若同一子句已存在回踩/反抽主触发，后续“且次根站回 X”属二次确认而非独立追破触发）
    for (const match of masked.matchAll(SINGLE_ZONE_RE)) {
      const idx = match.index ?? 0;
      const span: Span = { start: idx, end: idx + match[0].length };
      if (overlapsAny(span, consumed)) continue;

      const rawPrice = match[1]!;
      const price = parsePriceLiteral(rawPrice);
      if (price === null) continue;

      consumed.push(span);
      const verb = extractCompactVerb(match[0], '回踩');
      if (!clause.isInvalidation) clauseHasEntryZone = true;
      pushTrigger({
        kind: 'zone',
        low: price,
        high: price,
        label: `${invPrefix}${verb} ${rawPrice.replace(/,/g, '')}`,
        isInvalidation: clause.isInvalidation || undefined,
      });
    }

    // 若本条入场子句已有回踩/反抽区间主条件（如 `回踩 0.695-0.702 ... 且次根站回 0.710`），
    // 不再把同句的二次站回/收回确认价误拆成独立 `break_above/break_below`，避免价格尚未回踩就反复误唤醒。
    if (clauseHasEntryZone) continue;

    // 3) 向下跌破/失守
    for (const match of masked.matchAll(BREAK_BELOW_PREFIX_RE)) {
      const idx = match.index ?? 0;
      const span: Span = { start: idx, end: idx + match[0].length };
      if (overlapsAny(span, consumed)) continue;

      const rawPrice = match[1]!;
      const price = parsePriceLiteral(rawPrice);
      if (price === null) continue;

      consumed.push(span);
      const verb = extractCompactVerb(match[0], '跌破');
      pushTrigger({
        kind: 'break_below',
        low: price,
        high: price,
        label: `${invPrefix}${verb} ${rawPrice.replace(/,/g, '')}`,
        isInvalidation: clause.isInvalidation || undefined,
      });
    }

    // 4) 向上突破/站上/收回
    for (const match of masked.matchAll(BREAK_ABOVE_PREFIX_RE)) {
      const idx = match.index ?? 0;
      const span: Span = { start: idx, end: idx + match[0].length };
      if (overlapsAny(span, consumed)) continue;

      const rawPrice = match[1]!;
      const price = parsePriceLiteral(rawPrice);
      if (price === null) continue;

      consumed.push(span);
      const verb = extractCompactVerb(match[0], '突破');
      pushTrigger({
        kind: 'break_above',
        low: price,
        high: price,
        label: `${invPrefix}${verb} ${rawPrice.replace(/,/g, '')}`,
        isInvalidation: clause.isInvalidation || undefined,
      });
    }

    // 5) 后置方向词（如 `收盘在 0.0543 上方`、`收盘在 0.2870 下方`）
    for (const match of masked.matchAll(BREAK_ABOVE_POSTFIX_RE)) {
      const idx = match.index ?? 0;
      const span: Span = { start: idx, end: idx + match[0].length };
      if (overlapsAny(span, consumed)) continue;

      const rawPrice = match[1]!;
      const price = parsePriceLiteral(rawPrice);
      if (price === null) continue;

      consumed.push(span);
      pushTrigger({
        kind: 'break_above',
        low: price,
        high: price,
        label: `${invPrefix}站上 ${rawPrice.replace(/,/g, '')}`,
        isInvalidation: clause.isInvalidation || undefined,
      });
    }

    for (const match of masked.matchAll(BREAK_BELOW_POSTFIX_RE)) {
      const idx = match.index ?? 0;
      const span: Span = { start: idx, end: idx + match[0].length };
      if (overlapsAny(span, consumed)) continue;

      const rawPrice = match[1]!;
      const price = parsePriceLiteral(rawPrice);
      if (price === null) continue;

      consumed.push(span);
      pushTrigger({
        kind: 'break_below',
        low: price,
        high: price,
        label: `${invPrefix}跌破 ${rawPrice.replace(/,/g, '')}`,
        isInvalidation: clause.isInvalidation || undefined,
      });
    }
  }

  return results;
}

function normalizeSymbolKey(symbol: string): string {
  const norm = normalizeSymbol(symbol);
  return norm || symbol.trim().toUpperCase();
}

function isNoteExpiredOrRetired(note: ManagedNote, nowMs: number): boolean {
  if (!Number.isFinite(note.effectiveWeight) || note.effectiveWeight <= 0) return true;
  if (Number.isFinite(note.counterexamples) && note.counterexamples >= NOTE_RETIRED_COUNTEREXAMPLES) {
    return true;
  }
  const expiresAtMs = Date.parse(note.expiresAt);
  if (Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs) return true;
  return false;
}

function buildMatchReason(
  symbol: string,
  trigger: ParsedNotePriceTrigger,
  currentPrice: number,
  barLow: number,
  barHigh: number,
  hitByCurrentPrice: boolean,
): string {
  const priceStr = formatTriggerPrice(currentPrice);
  const wickSuffix = hitByCurrentPrice
    ? ''
    : `，15m影线 ${formatTriggerPrice(barLow)}-${formatTriggerPrice(barHigh)}`;

  if (trigger.kind === 'zone') {
    if (trigger.low !== trigger.high) {
      const zoneWord = trigger.label.includes('反抽') ? '反抽区间' : '回踩区间';
      const rangeStr = `${formatTriggerPrice(trigger.low)}-${formatTriggerPrice(trigger.high)}`;
      return `观察笔记触发：${symbol} 触达${zoneWord} ${rangeStr}（现价 ${priceStr}${wickSuffix}）`;
    }
    const zoneWord = trigger.label.includes('反抽') ? '反抽位' : '回踩位';
    return `观察笔记触发：${symbol} 触达${zoneWord} ${formatTriggerPrice(trigger.low)}（现价 ${priceStr}${wickSuffix}）`;
  }

  if (trigger.kind === 'break_above') {
    return `观察笔记触发：${symbol} 向上突破 ${formatTriggerPrice(trigger.low)}（现价 ${priceStr}${wickSuffix}）`;
  }

  return `观察笔记触发：${symbol} 向下跌破 ${formatTriggerPrice(trigger.high)}（现价 ${priceStr}${wickSuffix}）`;
}

function isOppositeBreakoutForBias(
  trigger: ParsedNotePriceTrigger,
  bias: ManagedNote['bias'],
): boolean {
  // 方向反向突破安全兜底：多头笔记中的 `break_below` 或空头笔记中的 `break_above`
  // （常见于文本截断丢掉尾部「→ 放弃」的反例子句）绝不可作为开仓触发，一律视作结构失效位。
  return (
    (bias === 'long' && trigger.kind === 'break_below') ||
    (bias === 'short' && trigger.kind === 'break_above')
  );
}

/**
 * 纯函数判定观察笔记的失效位（显式失效条件或方向反向突破位）是否已被现价突破作废。
 */
export function isNoteInvalidatedByPrice(
  note: Pick<ManagedNote, 'triggerCondition' | 'bias'>,
  currentPrice: number,
): boolean {
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return false;
  const triggers = parseNotePriceTriggers(note.triggerCondition, currentPrice);
  return triggers.some((trigger) => {
    if (!trigger.isInvalidation && !isOppositeBreakoutForBias(trigger, note.bias)) return false;
    if (trigger.kind === 'break_above') return currentPrice >= trigger.low;
    if (trigger.kind === 'break_below') return currentPrice <= trigger.high;
    return currentPrice >= trigger.low && currentPrice <= trigger.high;
  });
}

/**
 * 零 LLM 成本评估活跃观察笔记的价位触发条件是否已被最新行情 / 15m K 线触达。
 *
 * - 跳过已持仓、已挂单、冷却中、已过期（`expiresAt <= nowMs`）或 `effectiveWeight <= 0` 的笔记；
 * - 仅匹配非失效（`!trigger.isInvalidation`）触发条件；
 * - 按 `note.effectiveWeight * note.confidence` 降序返回命中结果（单条笔记最多命中一条最佳触发）。
 */
export function evaluateNotePriceTriggers(input: EvaluateNotePriceTriggersInput): NoteTriggerMatch[] {
  const tolPct =
    input.zoneTolerancePct !== undefined && Number.isFinite(input.zoneTolerancePct)
      ? Math.max(0, input.zoneTolerancePct)
      : DEFAULT_NOTE_ZONE_TOLERANCE_PCT;
  const tol = tolPct / 100;

  const heldNorm = new Set<string>();
  for (const s of input.heldSymbols) heldNorm.add(normalizeSymbolKey(s));

  const pendingNorm = new Set<string>();
  for (const s of input.pendingSymbols) pendingNorm.add(normalizeSymbolKey(s));

  const cooldownNorm = new Map<string, number>();
  for (const [s, until] of input.cooldownUntilBySymbol) {
    const key = normalizeSymbolKey(s);
    const prev = cooldownNorm.get(key);
    if (prev === undefined || until > prev) cooldownNorm.set(key, until);
  }

  const priceNorm = new Map<string, NoteTriggerPriceSnapshot>();
  for (const [s, snap] of input.priceBySymbol) {
    priceNorm.set(normalizeSymbolKey(s), snap);
  }

  const matches: NoteTriggerMatch[] = [];

  for (const note of input.notes) {
    const sym = normalizeSymbolKey(note.symbol);
    if (!sym) continue;
    if (heldNorm.has(sym) || pendingNorm.has(sym)) continue;

    const cooldownUntil = cooldownNorm.get(sym);
    if (cooldownUntil !== undefined && cooldownUntil > input.nowMs) continue;

    if (isNoteExpiredOrRetired(note, input.nowMs)) continue;

    const snap = input.priceBySymbol.get(note.symbol) ?? priceNorm.get(sym);
    if (!snap || !Number.isFinite(snap.price) || snap.price <= 0) continue;

    const currentPrice = snap.price;
    const rawLow =
      snap.barLow !== undefined && Number.isFinite(snap.barLow) && snap.barLow > 0
        ? snap.barLow
        : currentPrice;
    const rawHigh =
      snap.barHigh !== undefined && Number.isFinite(snap.barHigh) && snap.barHigh > 0
        ? snap.barHigh
        : currentPrice;
    const barLow = Math.min(rawLow, rawHigh);
    const barHigh = Math.max(rawLow, rawHigh);

    const triggers = parseNotePriceTriggers(note.triggerCondition, currentPrice);

    // 先检查失效/作废价位（仅以现价判定，防单根插针误判失效）：一旦现价已穿破结构失效位，整条观察笔记作废不再触发唤醒
    const invalidated = triggers.some((trigger) => {
      if (!trigger.isInvalidation && !isOppositeBreakoutForBias(trigger, note.bias)) return false;
      if (trigger.kind === 'break_above') return currentPrice >= trigger.low;
      if (trigger.kind === 'break_below') return currentPrice <= trigger.high;
      return currentPrice >= trigger.low && currentPrice <= trigger.high;
    });
    if (invalidated) {
      input.onInvalidated?.(note, currentPrice);
      continue;
    }

    let chosen: { trigger: ParsedNotePriceTrigger; hitByCurrentPrice: boolean } | null = null;

    for (const trigger of triggers) {
      if (trigger.isInvalidation || isOppositeBreakoutForBias(trigger, note.bias)) continue;

      let hitByCurrentPrice = false;
      let hitByBar = false;

      if (trigger.kind === 'zone') {
        const zoneLow = trigger.low * (1 - tol);
        const zoneHigh = trigger.high * (1 + tol);
        const wickMaxDrift = NOTE_ZONE_WICK_MAX_DRIFT_PCT / 100;
        hitByCurrentPrice = currentPrice >= zoneLow && currentPrice <= zoneHigh;
        // 仅靠 15m 影线触发时要求影线真实进入 [low, high]（不叠加外扩容差）且现价未远偏区间 >1.2%
        hitByBar =
          barHigh >= trigger.low &&
          barLow <= trigger.high &&
          currentPrice >= trigger.low * (1 - wickMaxDrift) &&
          currentPrice <= trigger.high * (1 + wickMaxDrift);
      } else if (trigger.kind === 'break_above') {
        const breakProx = DEFAULT_NOTE_BREAK_PROXIMITY_PCT / 100;
        // 仅触发新鲜/临近突破（现价位于突破位 0%..+2% 内，或当根 15m K 线刚向上穿破该价位），
        // 彻底拦截价格早已涨离 +4.5% / +24.5% 的陈旧笔记反复刷屏唤醒。
        hitByCurrentPrice =
          currentPrice >= trigger.low && currentPrice <= trigger.low * (1 + breakProx);
        hitByBar =
          barLow <= trigger.low * 1.005 &&
          barHigh >= trigger.low &&
          currentPrice >= trigger.low * 0.995 &&
          currentPrice <= trigger.low * (1 + breakProx * 1.5);
      } else {
        const breakProx = DEFAULT_NOTE_BREAK_PROXIMITY_PCT / 100;
        hitByCurrentPrice =
          currentPrice <= trigger.high && currentPrice >= trigger.high * (1 - breakProx);
        hitByBar =
          barHigh >= trigger.high * 0.995 &&
          barLow <= trigger.high &&
          currentPrice <= trigger.high * 1.005 &&
          currentPrice >= trigger.high * (1 - breakProx * 1.5);
      }

      if (!hitByCurrentPrice && !hitByBar) continue;

      // 单笔记有多条方案同时命中时，优先选择当前价正处于触发态的那一条，其次按文案顺序（A 方案优先）
      if (!chosen || (hitByCurrentPrice && !chosen.hitByCurrentPrice)) {
        chosen = { trigger, hitByCurrentPrice };
        if (hitByCurrentPrice) break;
      }
    }

    if (chosen) {
      matches.push({
        note,
        trigger: chosen.trigger,
        currentPrice,
        barLow,
        barHigh,
        reason: buildMatchReason(
          sym,
          chosen.trigger,
          currentPrice,
          barLow,
          barHigh,
          chosen.hitByCurrentPrice,
        ),
      });
    }
  }

  matches.sort((a, b) => {
    const scoreA = a.note.effectiveWeight * a.note.confidence;
    const scoreB = b.note.effectiveWeight * b.note.confidence;
    if (scoreB !== scoreA) return scoreB - scoreA;
    if (b.note.effectiveWeight !== a.note.effectiveWeight) {
      return b.note.effectiveWeight - a.note.effectiveWeight;
    }
    if (b.note.confidence !== a.note.confidence) {
      return b.note.confidence - a.note.confidence;
    }
    const updA = Date.parse(a.note.updatedAt) || 0;
    const updB = Date.parse(b.note.updatedAt) || 0;
    if (updB !== updA) return updB - updA;
    return a.note.symbol.localeCompare(b.note.symbol);
  });

  return matches;
}

/**
 * 提取所有包含有效（非失效）价位触发条件的活跃笔记标的，
 * 供 `anomalyWake` 自动纳入 3 分钟轻量扫描池。
 */
export function extractNoteWatchedSymbolsWithTriggers(
  notes: readonly ManagedNote[],
  nowMs = Date.now(),
): Set<string> {
  const watched = new Set<string>();
  for (const note of notes) {
    if (isNoteExpiredOrRetired(note, nowMs)) continue;
    const triggers = parseNotePriceTriggers(note.triggerCondition);
    const hasEntryTrigger = triggers.some(
      (t) =>
        !t.isInvalidation &&
        !(note.bias === 'long' && t.kind === 'break_below') &&
        !(note.bias === 'short' && t.kind === 'break_above'),
    );
    if (hasEntryTrigger) {
      const sym = normalizeSymbolKey(note.symbol);
      if (sym) watched.add(sym);
    }
  }
  return watched;
}
