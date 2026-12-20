/**
 * 智能托管 2.0 精简结构化 Prompt 渲染器（`packages/server/src/managed/prompt.ts`）
 *
 * 设计目标（对齐 `docs/AI-MANAGED-2.0-SPEC.md`）：
 *   1. **高信噪比红线**：单轮 User Prompt 严格 ≤ 30,000 字符（目标 16,000–26,000 字符），
 *      彻底告别过去 15.5 万字噪音灌注，将 DeepSeek v4.1-flash 推理延迟压进秒级。
 *   2. **只展开核心标的**：仅完整展开「当前持仓 + AI500 雷达 Top 3–5 高分起爆候选」，
 *      其余标的折叠为 1 行全市场雷达榜概览。
 *   3. **黄金三周期契约**：每个展开标的固定给 **`4h`（大趋势）+ `15m`（结构与突破）+ `1m`（精准入场与止损位）**
 *      各 30 根干净 OHLCV（超预算时自动逐级压缩，确保绝不突破 30,000 字符硬上限）。
 *   4. **结论前置、拒绝心算**：AI500 六维明细、POC/VA/上下筹码墙、清算磁吸区、15m 环比增量 Δ、
 *      持仓 R 倍数/成本止损偏移全部预先算好直接喂给模型。
 *   5. **前缀缓存友好**：拆分为 `stablePrompt`（变动频率低的账户规则/记忆/近期复盘）与
 *      `volatilePrompt`（每轮实时行情/持仓/雷达），保持 DeepSeek 前缀缓存高命中率。
 */

import {
  closeReasonLabel,
  computeEffectiveSlotCapacity,
  CORE_MAJOR_SYMBOL_SET,
  fmtBeijingTime,
  inferManagedRiskProfile,
  isMajorSymbol,
  MANAGED_RISK_PROFILES,
  normalizeSymbol,
  type Kline,
  type StrategyConfig,
} from '@aq/shared';

import {
  AI500_ARCHETYPE_LABELS,
  AI500_DEFAULTS,
  DEFAULT_AI500_WEIGHTS,
  type Ai500Archetype,
  type Ai500Candidate,
  type Ai500Weights,
} from '../radar/ai500.js';
import { formatRadarDeltaLine, type RadarDelta } from '../radar/deltaTracker.js';
import {
  formatDerivativesFlowLine,
  type SymbolDerivativesFlow,
} from '../radar/derivativesFlow.js';
import {
  formatCompactPrice,
  formatVolumeProfileLine,
  type VolumeProfileResult,
} from '../radar/volumeProfile.js';
import { resolveManagedBreakevenParams } from '../risk/breakeven.js';
import {
  formatDynamicRiskThrottleNote,
  type DirectionLossCooldownMap,
  type DynamicRiskThrottleResult,
} from '../risk/drawdownThrottle.js';
import {
  computeDirectionalRiskSummary,
  MANAGED_GUARD_DEFAULTS,
  resolveManagedStyleGuardSpec,
} from '../risk/engine.js';
import type {
  PromptAccountInfo,
  PromptMemory,
  PromptPendingEntry,
  PromptPosition,
} from '../strategy/prompt.js';
import type { MarketRegimeV2Result } from './eventGate.js';
import { formatManagedNotesSection, type ManagedNote } from './notes.js';
import { isNoteInvalidatedByPrice } from './noteTrigger.js';
import { computePositionTactics, formatPositionTacticsLines } from './tactics.js';
import type { PositionThesis } from './thesis.js';

/* -------------------------------------------------------------------------- */
/*  Constants & Public Types                                                   */
/* -------------------------------------------------------------------------- */

/** 硬性 Prompt 字符红线（`docs/AI-MANAGED-2.0-SPEC.md` §1）。 */
export const MANAGED_PROMPT_CHAR_LIMIT = 30_000;

/** 黄金三周期契约：每周期默认 30 根已收盘 OHLCV。 */
export const MANAGED_KLINE_BARS = 30;

export interface ManagedSymbolDossier {
  symbol: string;
  /** 是否为当前持仓标的（持仓优先级最高，绝不可被裁剪）。 */
  isHeld: boolean;
  /** 是否为当前待成交限价挂单标的（压缩分级时必须保护）。 */
  isPending?: boolean;
  /** 是否为异动唤醒强制展开标的（压缩分级时必须保护）。 */
  isForced?: boolean;
  /** 是否为本轮观察笔记价位直连触发标的（压缩分级时必须保护并在档案头标注）。 */
  isNoteTriggered?: boolean;
  /** 是否为双轨核心主流保底标的（压缩分级时至少保护 2 个核心主流币）。 */
  isCoreMajor?: boolean;
  /** AI500 六维评分结果。 */
  radar: Ai500Candidate;
  /** 筹码分布（POC / VA / 支撑阻力墙 / 清算磁吸区）。 */
  volumeProfile: VolumeProfileResult | null;
  /** 与上一轮的 15m 环比增量 Δ。 */
  delta: RadarDelta;
  /** 黄金三周期已收盘 K 线（各最多 30 根；默认渲染 4h=16 / 15m=24 / 1m=20）。 */
  klines: {
    '4h': readonly Kline[];
    '15m': readonly Kline[];
    '1m': readonly Kline[];
  };
  /** 交易所单标的最小名义价值、步长与杠杆上限（可选）。 */
  minNotionalUsd?: number;
  stepSize?: number;
  minQty?: number;
  maxLeverage?: number;
}

export interface ManagedPromptContext {
  traderName: string;
  cycleNumber: number;
  now: Date;
  config: StrategyConfig;
  account: PromptAccountInfo;
  positions: readonly PromptPosition[];
  pendingEntries: readonly PromptPendingEntry[];
  /** 已排序并展开的标的档案（含持仓 + Top 3–5 雷达高分标的）。 */
  dossiers: readonly ManagedSymbolDossier[];
  /** 全市场雷达 Top 10 极简榜单（仅 1 行概览，让模型看见次优梯队但不占字数）。 */
  radarLeaderboard: readonly Ai500Candidate[];
  /** 市场基准 BTC 概览行（例如 `BTCUSDT 68200 · 1h +0.4% · 4h +1.2% · 24h +2.1%`）。 */
  btcBenchmarkLine: string | null;
  /** 开关 D：BTC 4h 宏观 Regime 单行摘要（可选；非空时在变动段顶部呈现大盘宏观方向与逆势降权提示）。 */
  macroRegimeSummary?: string | null;
  /** 旁路事件排雷雷达（严格观察模式）：有活跃事件时给 1 行简短事实提示，平时为 null（0 字符噪音）。 */
  externalEventSummary?: string | null;
  /** 旁路事件排雷雷达按合约映射的简短限时标签（例如 `SOLUSDT → ⚠下架风险:...`）。 */
  externalEventTagsBySymbol?: ReadonlyMap<string, string>;
  /** 异动唤醒强制展开标的列表（可选，与 dossier.isForced 共同确保压缩分级不被裁掉）。 */
  forcedSymbols?: readonly string[];
  /** 本轮观察笔记价位已触达标的集合（可选，与 dossier.isNoteTriggered 共同保护压缩并在档案头标注）。 */
  noteTriggeredSymbols?: ReadonlySet<string> | readonly string[];
  /** 当前处于平仓后再入冷却期的标的集合（可选，避免模型向冷却期标的徒劳提交开仓）。 */
  cooldownSymbols?: ReadonlySet<string> | readonly string[];
  cycleIntervalMinutes: number;
  roundTripCostPercent?: number | null;
  idleCycles?: number;
  memory?: PromptMemory;
  /** M3.1：当前活跃持仓论点映射（symbol → PositionThesis）。 */
  thesesBySymbol?: ReadonlyMap<string, PositionThesis>;
  /** 本笔持仓已发生过的部分减仓次数映射（symbol → count，用于防碎片连切）。 */
  partialCloseCountBySymbol?: ReadonlyMap<string, number>;
  /** 本笔持仓已成交的金字塔加仓次数映射（symbol → count，达档位上限后不再诱导加仓）。 */
  addCountBySymbol?: ReadonlyMap<string, number>;
  /** 本笔持仓最近一次加仓的成交价与时间戳（symbol → { price, atMs }，防连环同价叠仓）。 */
  lastAddBySymbol?: ReadonlyMap<string, { price: number; atMs: number }>;
  /** M3.3：活跃反例衰减观察笔记列表。 */
  managedNotes?: readonly ManagedNote[];
  /** M3.4：是否开启原生 function-calling 三段式决策协议提示。 */
  enableAgenticProtocol?: boolean;
  /** BUG-8 修复：透传当前生效的归因校准权重与强/观察阈值，避免 Prompt 与雷达分级自相矛盾。 */
  calibration?: {
    strongThreshold?: number;
    watchThreshold?: number;
    weights?: Partial<Ai500Weights>;
  };
  /** P2.2：展开标的对应的实时衍生品强平流 + 大户多空比 + 主动买卖量比映射。 */
  derivativesFlowBySymbol?: ReadonlyMap<string, SymbolDerivativesFlow>;
  /** 机构级动态回撤与连亏自适应风险降档状态（满档时 scale=1.0 不渲染额外文本）。 */
  dynamicRiskThrottle?: DynamicRiskThrottleResult | null;
  /** 同方向连亏实时冷却状态（显式透传给变动段：冷却中提示精确剩余分钟与解禁时间，已解禁则显式声明以防模型误读历史拒单自封）。 */
  directionCooldown?: DirectionLossCooldownMap | null;
  /** 外部宏观情绪/事件排雷单行摘要（可选；有值时渲染在 volatilePrompt 顶部宏观栏，无值时 0 字符噪音）。 */
  intelSummary?: string | null;
  /** 全市场 4 态格局单行摘要（可选；有值时渲染在 volatilePrompt 顶部宏观栏，无值时 0 字符噪音）。 */
  marketRegimeV2Summary?: string | null;
  /** 全市场 4 态格局 V2 结构化结果（可选；`dead_chop` 显示硬暂停提示，`< 1` 系数同步缩放单笔与同向风险上限）。 */
  marketRegimeV2?: MarketRegimeV2Result | null;
}

export interface ManagedPromptBundle {
  systemPrompt: string;
  stablePrompt: string;
  volatilePrompt: string;
  userPrompt: string;
  /** 本轮最终实际渲染进 Prompt（通过压缩后仍保留完整 K 线档案）的标的列表，供 `engine.ts` 精确防重复拉 K。 */
  renderedDossierSymbols: string[];
  /** 本轮实际进入 Prompt 的标的与 K 线周期集合（反映 Lv5/Lv6 `1m=0` 及 3 万字裁剪结果）。 */
  renderedKlineTfsBySymbol?: Record<string, ('4h' | '15m' | '1m')[]>;
  stats: {
    userChars: number;
    systemChars: number;
    expandedSymbols: number;
    barsPerTf: { '4h': number; '15m': number; '1m': number };
    compactionLevel: number;
  };
}

/* -------------------------------------------------------------------------- */
/*  Formatting Helpers                                                         */
/* -------------------------------------------------------------------------- */

function fmtUsd(v: number): string {
  if (!Number.isFinite(v)) return '$0.00';
  if (Math.abs(v) >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (Math.abs(v) >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (Math.abs(v) >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(2)}`;
}

function fmtSignedPct(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'N/A';
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`;
}

function fmtShortTime(ms: number, includeDate: boolean): string {
  return fmtBeijingTime(ms, includeDate ? 'mdhm' : 'hm');
}

function fmtVolShort(quoteVol: number): string {
  if (!Number.isFinite(quoteVol) || quoteVol <= 0) return '0';
  if (quoteVol >= 1e6) return `${(quoteVol / 1e6).toFixed(1)}M`;
  if (quoteVol >= 1e3) return `${(quoteVol / 1e3).toFixed(0)}K`;
  return quoteVol.toFixed(0);
}

/**
 * 渲染紧凑 OHLCV 表：每根 K 线 1 行 `t,O,H,L,C,V,tb%`（约 38–46 字符）。
 */
function renderKlineTable(
  tf: '4h' | '15m' | '1m',
  klines: readonly Kline[],
  maxBars: number,
): string {
  if (klines.length === 0 || maxBars <= 0) return `[${tf}] 无数据`;
  const slice = klines.slice(-maxBars);
  const includeDate = tf === '4h';
  const lines: string[] = [`[${tf} ×${slice.length}] t(UTC+8),O,H,L,C,V,tb%`];
  for (const k of slice) {
    const tbPct =
      k.quoteVolume > 0 && Number.isFinite(k.takerBuyQuote)
        ? Math.round(Math.max(0, Math.min(1, k.takerBuyQuote / k.quoteVolume)) * 100)
        : k.volume > 0 && Number.isFinite(k.takerBuyBase)
          ? Math.round(Math.max(0, Math.min(1, k.takerBuyBase / k.volume)) * 100)
          : 50;
    lines.push(
      `${fmtShortTime(k.openTime, includeDate)},${formatCompactPrice(k.open)},${formatCompactPrice(k.high)},${formatCompactPrice(k.low)},${formatCompactPrice(k.close)},${fmtVolShort(k.quoteVolume)},${tbPct}%`,
    );
  }
  return lines.join('\n');
}

function biasLabel(bias: Ai500Candidate['bias']): string {
  return bias === 'long' ? '多头顺势' : bias === 'short' ? '空头顺势' : '中性震荡';
}

function tierLabel(
  tier: Ai500Candidate['tier'],
  strongThr: number = AI500_DEFAULTS.strongThreshold,
  watchThr: number = AI500_DEFAULTS.watchThreshold,
): string {
  return tier === 'strong'
    ? `★强关注(≥${strongThr})`
    : tier === 'watch'
      ? `○观察(${watchThr}-${strongThr - 1})`
      : `·偏弱(<${watchThr})`;
}

/* -------------------------------------------------------------------------- */
/*  System Prompt (Static & Cacheable)                                         */
/* -------------------------------------------------------------------------- */

export function buildManagedSystemPrompt(ctx: ManagedPromptContext): string {
  const rc = ctx.config.riskControl;
  const cb = ctx.config.circuitBreaker;
  const profileId = inferManagedRiskProfile(ctx.config);
  const riskProfile = MANAGED_RISK_PROFILES[profileId];
  const styleGuard = resolveManagedStyleGuardSpec(ctx.config);
  const strongThr = ctx.calibration?.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
  const watchThr = ctx.calibration?.watchThreshold ?? AI500_DEFAULTS.watchThreshold;
  const maxDirRiskPct = styleGuard.maxDirectionalRiskPercent;
  const beParams = resolveManagedBreakevenParams(ctx.config, rc.trailingStopPercent);
  const fmtR = (v: number): string => v.toFixed(2).replace(/\.00$/, '.0').replace(/(\.\d)0$/, '$1');
  const breakevenEnabled = rc.breakevenTriggerPercent > 0;
  const isAggressive = riskProfile.id === 'aggressive';
  const pyramidMinR = isAggressive ? 1 : 1.5;
  const maxAdds = riskProfile.maxAddsPerPosition;
  const singleRatioStr = `${riskProfile.maxSingleNotionalEquityRatio.toFixed(1)}×`;
  const minStopPctStr = `${riskProfile.minInitialStopPct.toFixed(1)}%`;
  const minStopAtrStr = `${riskProfile.minInitialStopAtr15m.toFixed(1)}×ATR15m`;
  const maxStopPctStr = `${riskProfile.maxInitialStopPct.toFixed(1)}%`;
  const recStopAtrStr = isAggressive ? '1.8–2.5×ATR15m' : '2.6–3.0×ATR15m';
  const breathAtrStr = isAggressive ? '1.0×ATR15m' : '1.2×ATR15m';
  const tpRangeStr = isAggressive ? '3.0R–4.5R' : '3.5R–5.0R';
  const minStopFormula = `max(${minStopPctStr}, ${minStopAtrStr})`;
  const corrThrStr = riskProfile.sameSideCorrelationThreshold.toFixed(2);
  const slotSummary =
    riskProfile.freeRollBonusSlots > 0
      ? `常规 ${rc.maxPositions} 仓（保本解锁 +${riskProfile.freeRollBonusSlots} 奖励槽，硬上限 ${rc.maxPositions + riskProfile.freeRollBonusSlots}）`
      : `常规 ${rc.maxPositions} 仓（严防高相关共振）`;
  const chopShort =
    riskProfile.chopLowErMaxPositions < rc.maxPositions
      ? `低效震荡(ER<0.25)限${riskProfile.chopLowErMaxPositions}仓`
      : `低效震荡保持${rc.maxPositions}仓`;
  const ext24hShort =
    riskProfile.extreme24hRiskScale < 1
      ? `24h≥18%且ATR≥1.8%风险×${riskProfile.extreme24hRiskScale.toFixed(2)}`
      : '24h高动量不砍半';

  const lines: string[] = [
    '你是专业加密永续合约猎手交易员（智能托管 2.0 内核）。核心使命：严守物理安全底线，**聚焦最强真龙，首破确认果断 `market` 满额出击；顺势赢单交由 30s 机械保本/锁利/宽追踪奔跑吃满 3R–5R，严禁因微幅波动把顺势赢单切成 `+0.3U` 碎肉减仓**。',
    '',
    '## 一、猎手准则与准入',
    `1. **AI500 v3 多原型软分层 · 精选准入硬护栏**（强关注 ≥ ${strongThr} / 观察 ${watchThr}–${strongThr - 1}）：满足其一才评估开仓：(a) 同向强关注(≥${strongThr}且非\`compression\`)或可执行原型(\`ignition\`/\`pullback\`/\`squeeze\`)达标(\`qualified\`)；(b) 观察笔记价位直连触发(\`★笔记触发已到位\`且≥${strongThr}，后台3m零Token监控)。\`波动压缩 compression\` 仅蓄势预警，优先记观察笔记，等放量破位再入。`,
    '2. **贴墙空间硬护栏**：仅以标题栏 `⚠贴墙`（占比≥5%强墙距`<0.8×ATR`）为准硬拦新开仓；弱阻力/弱支撑及顺向清算磁吸（连环强平燃料）不算硬墙，勿自行手算贴墙错失主浪。',
    '3. **BTC 4h 宏观 Regime**：顺应 `bull_trend`/`bear_trend`/`range_chop`；逆明确趋势默认硬拦截（未开硬拦降权 `0.5×`）。',
    '',
    '## 二、入场执行与持盈纪律',
    '4. **全面禁被动 `LIMIT` 接飞刀 · 满额市价出击**：全面禁止挂被动 `limit` 限价单新开仓（风控硬拦）。达标信号一律**按 100% 单笔风险预算一次打齐**直接 `market` 切入（严禁砍半成50%底仓）；系统执行市价滑点漂移门禁与 IOC 上限（主流0.25%/山寨0.30%）。未到位或非首破透支（≥3.5×ATR/`⚠贴边极值`，早期放量起爆且实体≥50%、无插针警示、|24h|<25%已豁免）则 `wait`+`update_notes`；撤旧远价挂单严禁原地重挂。',
    `5. **反恐慌割肉**：浮亏且硬止损未触发时，风控默认硬拦截 \`model_decision\` 提前割肉；AI500 回落绝不构成恐慌割肉依据。${isAggressive ? '进取档享 8h 死鱼换仓权（≥8h 在 -0.25R～+0.35R 且微亏≤1%，遇 AI500≥80 龙头可 `close` 换仓）。' : ''}`,
    `6. **金字塔滚仓（最多加仓 ${maxAdds} 次）与远端 Maker 止盈**：盈利达 **≥ ${pyramidMinR}R** 且示 \`★可无风险加仓\`、放量突破且合并止损保留 ≥ ${breathAtrStr} 呼吸空间时，可 \`add_to_position\` 加 35%–50%（合并名义≤权益 ${singleRatioStr}），同步移保本并顺延 \`take_profit\` 至 **4h/日线级前高前低** 或 ${tpRangeStr}（3.5R–5.0R 远端结构位）。止盈挂 Maker \`LIMIT reduceOnly\`（\`take_profit\` 是 100% 全仓止盈挂单，勿早封 2.0R）。单仓最多分 2 批止盈；仅真正滞涨/放量反包/逼近强墙才减仓落袋，禁亏损摊平。`,
    '',
    `## 三、物理安全硬底线（${riskProfile.label}档）`,
    `- **仓位与风险**：${slotSummary} · 单仓总名义 ≤ 权益 ${singleRatioStr} · 保证金上限 ${rc.maxMarginUsage}% · 杠杆 BTC/ETH≤${rc.btcEthMaxLeverage}x / 山寨≤${rc.altcoinMaxLeverage}x（优先 \`isolated\`）。单笔风险 **${rc.riskPerTradePercent}%**（${riskProfile.label}档标准 ${riskProfile.riskPerTradePercent}% / 同向 ${riskProfile.maxDirectionalRiskPercent.toFixed(1)}%），**同方向相关性总风险上限 ${maxDirRiskPct.toFixed(1)}%**${styleGuard.allowMajorAltHalving ? '（已有同向主流则新山寨减半）' : ''}。`,
    `- **止损与强平**：必带 \`stop_loss\`（≥3×往返费、风控硬底线 ≥ ${minStopFormula}、**硬上限 ≤ ${maxStopPctStr}**、避开近端 POC 内侧，推荐 ${recStopAtrStr}）与远端 \`take_profit\`（RR≥${rc.minRiskRewardRatio.toFixed(1)}:1）。**强平距 ≥ 2.5×SL**。`,
    breakevenEnabled
      ? `- **30s 三段式守卫（单向棘轮）**：\`+${fmtR(beParams.breakevenTriggerR)}R 且价格走幅 ≥ ${beParams.minBreakevenPriceMovePct}%\` 保本(+${beParams.breakevenFeeBufferPct}%缓冲) → \`+${fmtR(beParams.profitLockTriggerR)}R\` 锁 \`+${fmtR(beParams.profitLockFloorR)}R\` → \`+${fmtR(beParams.trailTriggerR)}R\` 启动 \`max(${beParams.trailAtrMultiplier.toFixed(1)}×ATR15m, ${beParams.trailFloorPct.toFixed(1)}%)\` 宽追踪。**进入该宽幅追踪区后由机械守卫接管止损，严禁再用 \`adjust_protection\` 将止损手动收紧至回撤地板以内**（仅允许拓展 TP）。`
      : '- **30s 保本守卫**：已关闭，仅允许单向收紧 `adjust_protection`。',
    `- **护栏与熔断（动态 CPPI 降档）**：${chopShort} · 48根相关性 r≥${corrThrStr} 风险×0.50 · ${ext24hShort} · 同向连亏5笔冷却2h。单日亏≥${cb.maxDailyLossPercent}% 或总回撤≥${cb.maxTotalDrawdownPercent}% 禁开仓；熔断线35%/60%或连亏3/5笔自动平滑缩容单笔与同向预算至 80%/65%。`,
    ...(ctx.enableAgenticProtocol
      ? [
          '',
          '## 四、极速输出协议',
          '- 常规轮次（无需 `get_klines`）**单轮直接调用 `finalize`**（按需并行 `update_notes`/`update_thesis`），不强制先调 `plan`；严禁空决策。',
          '- `wait`/`skip` 的 `reasoning` 一句话 ≤40字，`summary` ≤120字；`next_check_in_minutes` 默认 15m（仅临近突破口设 5–10m；仅存在普通未成交限价挂单时请保持默认 15 分钟节拍）。',
        ]
      : [
          '',
          '## 四、输出协议',
          '- 输出简明 `<reasoning>...</reasoning>` 与 `<decision>{"decisions":[...]}</decision>`；`wait`/`skip` 一句话 ≤40字。',
        ]),
  ];

  /*
   * 注意：智能托管 2.0（`ai_managed`）已彻底停用旧 1.0 `AgentRuntime` 后台改参（见 `manager.ts`），
   * 此处刻意不再把存量 1.0 遗留的 `config.promptSections.entryStandards` 拼到系统提示词尾部，
   * 避免旧规则覆盖 2.0 突破纪律。
   */

  return lines.join('\n');
}

/* -------------------------------------------------------------------------- */
/*  User Prompt (Stable + Volatile, Strict <= 30,000 chars)                    */
/* -------------------------------------------------------------------------- */

function renderStableSection(ctx: ManagedPromptContext): string {
  const sections: string[] = [];
  const mem = ctx.memory;

  // 0) 紧凑 1 行近期绩效自省（胜率、盈亏比/PF、手续费占总毛利比）
  if (mem && mem.performance && mem.performance.totalTrades > 0) {
    const perf = mem.performance;
    const winRatePct = (perf.wins / perf.totalTrades) * 100;
    const totalWinUsd = perf.wins * perf.avgWin;
    const totalLossUsd = perf.losses * perf.avgLoss;
    const pfStr = totalLossUsd > 0 ? (totalWinUsd / totalLossUsd).toFixed(2) : totalWinUsd > 0 ? '∞' : '0.00';
    const payoffStr =
      perf.realizedPayoffRatio !== null && Number.isFinite(perf.realizedPayoffRatio)
        ? perf.realizedPayoffRatio.toFixed(2)
        : perf.wins > 0
          ? '∞'
          : '0.00';
    const feeShareNote =
      perf.grossPnl > 0
        ? `占总毛利 ${((perf.totalFees / perf.grossPnl) * 100).toFixed(0)}%`
        : totalWinUsd > 0
          ? `占盈利额 ${((perf.totalFees / totalWinUsd) * 100).toFixed(0)}%（总毛利为负）`
          : '总毛利为负且无盈利单';
    sections.push(
      `# 近期绩效自省（${perf.windowHours}h · ${perf.totalTrades} 笔）\n` +
        `- 胜率 ${winRatePct.toFixed(0)}%（${perf.wins}胜${perf.losses}负） · 盈亏比 ${payoffStr} / PF ${pfStr} · 净盈亏 ${perf.netPnl >= 0 ? '+' : ''}${perf.netPnl.toFixed(2)}U · 手续费 $${perf.totalFees.toFixed(2)}（${feeShareNote}）`,
    );
  }

  // 1) 最近已平仓复盘（最多 6 笔）
  if (mem && mem.recentCloses.length > 0) {
    const recent = mem.recentCloses.slice(0, 6);
    const rows = recent.map((t) => {
      const sideCn = t.side === 'long' ? '多' : '空';
      const net = Number.isFinite(t.netPnl) ? t.netPnl : t.pnl;
      const reason = closeReasonLabel(t.closeReason, net);
      return `- ${t.symbol} ${sideCn} ${t.leverage}x · 净${net >= 0 ? '+' : ''}${net.toFixed(2)}U (${fmtSignedPct(t.pnlPercent, 1)}) · ${reason}`;
    });
    sections.push(`# 最近平仓（最近 ${recent.length} 笔）\n${rows.join('\n')}`);
  }

  // 2) 最近风控拒绝（最多 4 条，避免重复犯错）
  if (mem && mem.recentRejections.length > 0) {
    const rows = mem.recentRejections
      .slice(0, 4)
      .map((r) => `- ${r.symbol} ($${r.positionSizeUsd.toFixed(0)})：${r.reason.slice(0, 100)}`);
    sections.push(`# 近期风控拦截提醒\n${rows.join('\n')}`);
  }

  // 3) 跨轮复盘教训（严格限流，最多 4 条 × 120 字）
  if (mem && mem.lessons.length > 0) {
    const notes = mem.lessons
      .slice(0, 4)
      .map((l) => {
        const text = l.lesson.replace(/\s+/g, ' ').trim();
        return `- [复盘 ${l.symbol} · ${closeReasonLabel(l.closeReason, l.netPnl)} · ${l.netPnl >= 0 ? '+' : ''}${l.netPnl.toFixed(2)}U] ${text.slice(0, 120)}`;
      });
    sections.push(`# 历史复盘教训\n${notes.join('\n')}`);
  }

  // 注：M3.3 `managed_notes` 每轮均可能由模型修订，已迁至 `volatilePrompt` 顶部，
  // 彻底消除 Turn 1 跨轮前缀缓存抖动，保持 `stablePrompt` 在平仓/拒单之外逐字节稳定。
  return sections.join('\n\n');
}

function renderPositionsSection(ctx: ManagedPromptContext): string {
  const lines: string[] = ['# 当前持仓战术面板与挂单'];
  const dossierBySymbol = new Map(ctx.dossiers.map((d) => [d.symbol, d]));
  const feeRate =
    ctx.roundTripCostPercent !== undefined &&
    ctx.roundTripCostPercent !== null &&
    Number.isFinite(ctx.roundTripCostPercent) &&
    ctx.roundTripCostPercent > 0
      ? ctx.roundTripCostPercent / 100
      : 0.001;

  if (ctx.positions.length === 0) {
    lines.push('- 当前无持仓（空仓等待高质量信号）。');
  } else {
    for (const item of ctx.positions) {
      const p = item.position;
      const sideCn = p.side === 'long' ? '多' : '空';
      const pnlSign = p.unrealizedPnl >= 0 ? '+' : '';
      const pricePnlPct =
        p.entryPrice > 0
          ? ((p.side === 'long' ? p.markPrice - p.entryPrice : p.entryPrice - p.markPrice) /
              p.entryPrice) *
            100
          : 0;
      const holdMin = Math.round(item.holdingMinutes);
      const holdStr = holdMin >= 60 ? `${(holdMin / 60).toFixed(1)}h` : `${holdMin}m`;
      const thesis = ctx.thesesBySymbol?.get(p.symbol) ?? null;
      const dossier = dossierBySymbol.get(p.symbol) ?? null;
      const riskProfileId = inferManagedRiskProfile(ctx.config);
      const effectivePosMinNotional =
        ctx.account.equity > 0 && ctx.account.equity < 300
          ? (dossier?.minNotionalUsd ?? 5)
          : dossier?.minNotionalUsd;
      const lastAdd = ctx.lastAddBySymbol?.get(p.symbol);
      const tactics = computePositionTactics({
        position: p,
        thesis,
        radar: dossier?.radar ?? null,
        roundTripFeeRate: feeRate,
        minNotionalUsd: effectivePosMinNotional,
        stepSize: dossier?.stepSize ?? null,
        minQty: dossier?.minQty ?? null,
        partialCloseCount: ctx.partialCloseCountBySymbol?.get(p.symbol) ?? 0,
        addCount: ctx.addCountBySymbol?.get(p.symbol) ?? 0,
        ...(lastAdd ? { lastAddPrice: lastAdd.price, lastAddAtMs: lastAdd.atMs } : {}),
        riskProfile: riskProfileId,
        nowMs: ctx.now.getTime(),
      });
      lines.push(
        `- **${p.symbol} ${sideCn} ${p.leverage}x** | 名义 ${fmtUsd(p.notional)} · 均价 ${formatCompactPrice(p.entryPrice)} → 现价 ${formatCompactPrice(p.markPrice)} (${fmtSignedPct(pricePnlPct, 2)}) · 浮盈 ${pnlSign}${p.unrealizedPnl.toFixed(2)}U (${fmtSignedPct(p.unrealizedPnlPercent, 1)} ROE) · 持仓 ${holdStr} · SL=${p.stopLoss ? formatCompactPrice(p.stopLoss) : '未设'} · TP=${p.takeProfit ? formatCompactPrice(p.takeProfit) : '未设'}`,
      );
      lines.push(...formatPositionTacticsLines(tactics, thesis));
    }
  }

  if (ctx.pendingEntries.length > 0) {
    lines.push('**待成交限价挂单：**');
    for (const pe of ctx.pendingEntries) {
      const sideCn = pe.side === 'long' ? '多' : '空';
      lines.push(
        `- ${pe.symbol} 限价${sideCn} @ ${formatCompactPrice(pe.limitPrice)} · 已等 ${Math.round(pe.waitingMinutes)}m · SL=${pe.stopLoss ? formatCompactPrice(pe.stopLoss) : '无'} · TP=${pe.takeProfit ? formatCompactPrice(pe.takeProfit) : '无'}`,
      );
    }
  }

  return lines.join('\n');
}

const LEADERBOARD_ARCHETYPE_SHORT: Readonly<Record<Ai500Archetype, string>> = {
  ignition: '起爆',
  pullback: '回踩',
  squeeze: '挤压',
  compression: '压缩',
  none: '',
};

/**
 * 与 `RiskEngine` 筹码峰防守墙护栏（`engine.ts:2781-2800`）1:1 同口径计算非持仓候选的禁设止损区间，
 * 杜绝模型误将多单止损放在下方近端 POC 上方缓冲窗内（或空单止损放在上方近端 POC 下方缓冲窗内）而遭拒单。
 */
export function formatPocStopGuardHint(
  price: number,
  poc: number | null | undefined,
  bias: 'long' | 'short' | 'neutral',
  atr15mPct: number | null | undefined,
): string {
  if (
    bias === 'neutral' ||
    !Number.isFinite(price) ||
    price <= 0 ||
    typeof poc !== 'number' ||
    !Number.isFinite(poc) ||
    poc <= 0
  ) {
    return '';
  }
  const wallProximityPct =
    typeof atr15mPct === 'number' && Number.isFinite(atr15mPct) && atr15mPct > 0
      ? Math.min(2.5, Math.max(0.8, atr15mPct))
      : 1.5;
  if (bias === 'long' && poc < price) {
    const upper = poc + price * (wallProximityPct / 100);
    return ` · 禁设多单止损带 [${formatCompactPrice(poc)}..${formatCompactPrice(upper)}]（须 < ${formatCompactPrice(poc)} 筹码峰外侧或留 >${wallProximityPct.toFixed(2)}% 距）`;
  }
  if (bias === 'short' && poc > price) {
    const lower = poc - price * (wallProximityPct / 100);
    return ` · 禁设空单止损带 [${formatCompactPrice(lower)}..${formatCompactPrice(poc)}]（须 > ${formatCompactPrice(poc)} 筹码峰外侧或留 >${wallProximityPct.toFixed(2)}% 距）`;
  }
  return '';
}

const EARLY_BREAKOUT_REJECT_TAG_RE = /长上影插针警惕|长下影插针警惕|放量反砸警惕/;

/**
 * 判定是否为健康早期真突破（首破）：满足时全面豁免 `[⚠贴边极值]` 与 `[急拉过伸]`，
 * 避免「低分拦截 ↔ 过伸/贴边吓退」自相矛盾死结误杀龙头起爆第一棒。
 */
export function isEarlyBreakoutExempt(input: {
  archetype?: Ai500Archetype;
  tags?: readonly string[];
  bodyRatio15m?: number;
  change24hPct: number;
}): boolean {
  const tags = input.tags ?? [];
  const isEarlyTag =
    input.archetype === 'ignition' ||
    tags.some((t) => t.includes('早期放量起爆') || t.includes('蓄势放量突破'));
  if (!isEarlyTag) return false;
  if (typeof input.bodyRatio15m !== 'number' || !Number.isFinite(input.bodyRatio15m) || input.bodyRatio15m < 0.5) {
    return false;
  }
  if (tags.some((t) => EARLY_BREAKOUT_REJECT_TAG_RE.test(t))) return false;
  if (!Number.isFinite(input.change24hPct) || Math.abs(input.change24hPct) >= 25) return false;
  return true;
}

/**
 * 预计算非持仓候选的「15m/1m 贴边追尾提示」与「24h 极端加速半仓警示」（纯函数），
 * 遏制模型在放量尖顶/地板棒尾市价追单，同时完整保留缩量回踩切入与早期真突破。
 */
export function formatTailChaseHints(input: {
  bias: 'long' | 'short' | 'neutral';
  price: number;
  klines15m: readonly Kline[];
  klines1m: readonly Kline[];
  atr15mPct: number;
  change24hPct: number;
  extreme24hRiskScale?: number;
  archetype?: Ai500Archetype;
  tags?: readonly string[];
  bodyRatio15m?: number;
}): string[] {
  const { bias, price, klines15m, klines1m, atr15mPct, change24hPct } = input;
  const extremeScale = input.extreme24hRiskScale ?? 0.5;
  if (bias === 'neutral' || !Number.isFinite(price) || price <= 0) return [];
  const hints: string[] = [];
  const isLong = bias === 'long';
  const signed24h = isLong ? change24hPct : -change24hPct;

  if (extremeScale < 1 && Number.isFinite(signed24h) && signed24h >= 18 && Number.isFinite(atr15mPct) && atr15mPct >= 1.8) {
    hints.push(
      `[⚠24h极端加速(${fmtSignedPct(change24hPct, 1)}·ATR ${atr15mPct.toFixed(2)}%): 防穿仓滑点风控自动半仓×${extremeScale}，禁地板/尖顶追尾，仅限反抽/回踩确认切入]`,
    );
  }

  if (isEarlyBreakoutExempt(input)) {
    return hints;
  }

  const rangeExtremePct = (bars: readonly Kline[], take: number): number | null => {
    if (bars.length < 4) return null;
    const slice = bars.slice(-take);
    let hi = -Infinity;
    let lo = Infinity;
    for (const k of slice) {
      if (Number.isFinite(k.high) && k.high > hi) hi = k.high;
      if (Number.isFinite(k.low) && k.low < lo) lo = k.low;
    }
    if (!(hi > lo)) return null;
    const pos = isLong ? (price - lo) / (hi - lo) : (hi - price) / (hi - lo);
    return Math.max(0, Math.min(100, Math.round(pos * 100)));
  };

  const pos15m = rangeExtremePct(klines15m, 12);
  const pos1m = rangeExtremePct(klines1m, 15);
  if (pos15m !== null && pos1m !== null && pos15m >= 92 && pos1m >= 92) {
    hints.push(
      `[⚠贴边极值: 现价处近15m ${pos15m}% / 1m ${pos1m}%${isLong ? '尖顶' : '地板'}端，禁在放量棒尾市价追单，须 wait 写观察笔记等缩量回踩确认再切]`,
    );
  }
  return hints;
}

export function computeMinLegalOrderNotional(input: {
  price: number;
  minNotionalUsd: number;
  stepSize?: number;
  minQty?: number;
}): number {
  const { price, minNotionalUsd, stepSize, minQty } = input;
  const baseMin = Number.isFinite(minNotionalUsd) && minNotionalUsd > 0 ? minNotionalUsd : 0;
  if (!(price > 0) || !Number.isFinite(price)) return baseMin;
  const rawMinQty = Math.max(
    minQty !== undefined && Number.isFinite(minQty) && minQty > 0 ? minQty : 0,
    baseMin > 0 ? baseMin / price : 0,
  );
  if (stepSize !== undefined && Number.isFinite(stepSize) && stepSize > 0) {
    // 与 RiskEngine `quantityUpFor` / `roundQuantityUp` 1:1 对齐：按合约步长向上取整至最小合法下单额
    // 例如 BTC @ $45,510（stepSize=0.001、minNotional=$50）：0.001 仅 $45.51 不合法，真实最小合法额为 0.002 = $91.02
    const steps = Math.max(1, Math.ceil(rawMinQty / stepSize - 1e-12));
    return Math.max(baseMin, steps * stepSize * price);
  }
  return Math.max(baseMin, rawMinQty * price);
}

function renderDossierBlock(
  d: ManagedSymbolDossier,
  bars: { '4h': number; '15m': number; '1m': number },
  sizingCtx?: {
    equity: number;
    riskPerTradePercent: number;
    minPositionSize: number;
    btcEthMaxLeverage: number;
    altcoinMaxLeverage: number;
    maxSingleNotionalEquityRatio: number;
    minInitialStopAtr15m: number;
    minInitialStopPct: number;
    maxInitialStopPct: number;
    extreme24hRiskScale: number;
  },
  calibration?: ManagedPromptContext['calibration'],
  derivativesFlow?: SymbolDerivativesFlow | null,
  isNoteTriggered = false,
  cooldownMinutes = 0,
  externalEventTag?: string | null,
  activeDirectionCooldown?: { side: 'long' | 'short'; remainMin: number; unlockTime: string } | null,
): string {
  const r = d.radar;
  const m = r.metrics;
  const dim = r.dimensions;
  const heldTag = d.isHeld ? ' [持仓中]' : '';
  const tagText = r.tags.length > 0 ? r.tags.join(' | ') : '常规波动';
  const strongThr = calibration?.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
  const watchThr = calibration?.watchThreshold ?? AI500_DEFAULTS.watchThreshold;
  const rawMax = DEFAULT_AI500_WEIGHTS;

  /*
   * 与 `RiskEngine` 完全同口径：
   * - `equity < 300` 小资金解封时直接采用真实交易所最小名义 `exchangeMin`（不再被人为 $12 抬高）；
   * - 杠杆取「交易所授信与档位上限」的较小值，不再被旧观察档 8x/10x 压死。
   */
  const exchangeMin = d.minNotionalUsd ?? 5;
  const effectiveMinNotional =
    sizingCtx && sizingCtx.equity > 0 && sizingCtx.equity < 300
      ? exchangeMin
      : Math.max(exchangeMin, sizingCtx?.minPositionSize ?? 0);
  const minLegalNotional = computeMinLegalOrderNotional({
    price: m.price,
    minNotionalUsd: effectiveMinNotional,
    stepSize: d.stepSize,
    minQty: d.minQty,
  });
  const configMaxLev = sizingCtx
    ? isMajorSymbol(d.symbol)
      ? sizingCtx.btcEthMaxLeverage
      : sizingCtx.altcoinMaxLeverage
    : (d.maxLeverage ?? 10);
  const effectiveMaxLev = d.maxLeverage ? Math.min(d.maxLeverage, configMaxLev) : configMaxLev;

  let tradabilityNote = '';
  if (!d.isHeld && sizingCtx && sizingCtx.equity > 0 && m.atr15mPct > 0) {
    const minNotional = minLegalNotional;
    const minLegalStopPct = Math.max(sizingCtx.minInitialStopAtr15m * m.atr15mPct, sizingCtx.minInitialStopPct);
    const maxStopPct = sizingCtx.maxInitialStopPct;
    const poc = d.volumeProfile?.poc;
    let stopWindowPinched = false;
    if (minLegalStopPct > maxStopPct) {
      tradabilityNote = ` · [止损底线超硬上限/POC夹缝·建议 skip: min ${minLegalStopPct.toFixed(2)}% > 上限 ${maxStopPct.toFixed(1)}%]`;
      stopWindowPinched = true;
    } else if (
      r.bias !== 'neutral' &&
      typeof poc === 'number' &&
      Number.isFinite(poc) &&
      poc > 0 &&
      m.price > 0 &&
      ((r.bias === 'long' && poc < m.price) || (r.bias === 'short' && poc > m.price))
    ) {
      const wallProximityPct =
        Number.isFinite(m.atr15mPct) && m.atr15mPct > 0
          ? Math.min(2.5, Math.max(0.8, m.atr15mPct))
          : 1.5;
      const pocDistPct = (Math.abs(m.price - poc) / m.price) * 100;
      const banLow = Math.max(0, pocDistPct - wallProximityPct);
      const banHigh = pocDistPct;
      const leftWidth = Math.max(0, Math.min(maxStopPct, banLow) - minLegalStopPct);
      const rightWidth = Math.max(0, maxStopPct - Math.max(minLegalStopPct, banHigh));
      const remainingStopWindowPct = leftWidth + rightWidth;
      if (remainingStopWindowPct < 0.25) {
        tradabilityNote = ` · [止损底线超硬上限/POC夹缝·建议 skip: POC缓冲后合法止损窗仅 ${remainingStopWindowPct.toFixed(2)}% < 0.25%]`;
        stopWindowPinched = true;
      }
    }
    if (!stopWindowPinched) {
      // sizingCtx.riskPerTradePercent 已乘入当前 CPPI 动态缩放系数，严格与 RiskEngine 预算上限 1:1 对齐
      const riskTolerancePct = sizingCtx.riskPerTradePercent;
      const riskBudgetUsd = (sizingCtx.equity * riskTolerancePct) / 100;
      const maxSingleNotional = sizingCtx.equity * sizingCtx.maxSingleNotionalEquityRatio;
      const maxNotionalAtBudget = Math.min(riskBudgetUsd / (minLegalStopPct / 100), maxSingleNotional);
      if (maxNotionalAtBudget < minNotional) {
        const stepSuffix =
          minLegalNotional > effectiveMinNotional + 0.05 ? `步长最小合法额 ${fmtUsd(minLegalNotional)}` : `交易所最小额 ${fmtUsd(minNotional)}`;
        if (maxSingleNotional < minNotional) {
          tradabilityNote = ` · [当前资金物理不可开: 单仓名义上限 ${fmtUsd(maxSingleNotional)}(${sizingCtx.maxSingleNotionalEquityRatio.toFixed(1)}×权益) < ${stepSuffix}，建议直接 skip]`;
        } else {
          const minRiskPct = ((minNotional * (minLegalStopPct / 100)) / sizingCtx.equity) * 100;
          if (minRiskPct > riskTolerancePct) {
            tradabilityNote = ` · [当前资金物理不可开: ${stepSuffix} 在 ≥max(${sizingCtx.minInitialStopPct.toFixed(1)}%,${sizingCtx.minInitialStopAtr15m.toFixed(1)}×ATR) 止损下最小风险 ${minRiskPct.toFixed(1)}% > 有效单笔预算 ${riskTolerancePct.toFixed(2)}%，建议直接 skip]`;
          }
        }
      }
    }
  }

  let entryGuardNote = '';
  if (!d.isHeld) {
    const notes: string[] = [];
    if (cooldownMinutes > 0) {
      notes.push(`[再入冷却中: 平仓后 ${cooldownMinutes}m 内禁止再入场，请 wait 勿提交开仓]`);
    }
    if (activeDirectionCooldown && r.bias === activeDirectionCooldown.side) {
      const dirCn = activeDirectionCooldown.side === 'long' ? '做多' : '做空';
      notes.push(
        `[${dirCn}同向连亏冷却中: 剩余 ${activeDirectionCooldown.remainMin}m（约 ${activeDirectionCooldown.unlockTime} UTC+8 解禁），风控硬拦截新开${dirCn}，请 wait 勿试探提交]`,
      );
    }
    if (r.wallBlocked === true) {
      notes.push('[顺向贴墙无空间: 距墙 < 0.8×ATR，风控硬拦截新开仓，请待突破或回踩拉开空间]');
    }
    if (m.fundingRatePct !== null && Number.isFinite(m.fundingRatePct)) {
      if (m.fundingRatePct <= -MANAGED_GUARD_DEFAULTS.maxAdverseShortFundingRatePct - 1e-9) {
        notes.push(`[⛔极端负费率(${m.fundingRatePct.toFixed(3)}%)·风控硬禁开空]`);
      } else if (m.fundingRatePct >= MANAGED_GUARD_DEFAULTS.maxAdverseLongFundingRatePct + 1e-9) {
        notes.push(`[⛔极端正费率(+${m.fundingRatePct.toFixed(3)}%)·风控硬禁开多]`);
      }
    }
    // 与 RiskEngine Switch B（f1eebe5f）1:1 对齐：观察笔记仅在 score >= strongThr 时解锁 compression 突破，
    // 绝不豁免低分未达标弱币；不得因 isNoteTriggered 隐藏本应展示的「风控硬拦截」红牌。
    const isNoteQualified = isNoteTriggered && r.score >= strongThr;
    if (r.archetype === 'compression' && !isNoteQualified) {
      notes.push(
        isNoteTriggered
          ? `[波动压缩蓄势预警: 仅蓄势预警且评分 ${r.score}<${strongThr}，笔记触发不豁免低分，风控硬拦截新开仓]`
          : '[波动压缩蓄势预警: 仅蓄势预警，风控硬拦截直接开仓，请记观察笔记等放量破位再入]',
      );
    } else if (r.qualified !== true && r.score < strongThr) {
      notes.push(
        `[未达强关注(${r.score}<${strongThr})且原型未达标: 风控硬拦截新开仓，请 wait 或记观察笔记勿试探提交]`,
      );
    } else if ((r.archetype === 'ignition' || r.archetype === 'squeeze') && !r.wallBlocked && !isNoteTriggered) {
      notes.push('[动量切入: 禁挂被动回踩限价，确认直接 market 或 wait 记观察笔记]');
    }
    const earlyBreakoutExempt = isEarlyBreakoutExempt({
      archetype: r.archetype,
      tags: r.tags,
      bodyRatio15m: m.bodyRatio15m,
      change24hPct: m.change24hPct,
    });
    if (
      !isMajorSymbol(d.symbol) &&
      !earlyBreakoutExempt &&
      (m.distEma20Atr >= 3.5 || r.tags.some((t) => t.includes('追单风险')))
    ) {
      notes.push(
        `[急拉过伸 ${m.distEma20Atr}×ATR: 高位连续透支或插针风险，待15m缩量止跌或二次放量确认]`,
      );
    }
    const tailChaseHints = formatTailChaseHints({
      bias: r.bias,
      price: m.price,
      klines15m: d.klines['15m'],
      klines1m: d.klines['1m'],
      atr15mPct: m.atr15mPct,
      change24hPct: m.change24hPct,
      extreme24hRiskScale: sizingCtx?.extreme24hRiskScale,
      archetype: r.archetype,
      tags: r.tags,
      bodyRatio15m: m.bodyRatio15m,
    });
    if (tailChaseHints.length > 0) {
      notes.push(...tailChaseHints);
    }
    if (notes.length > 0) {
      entryGuardNote = ` · ${notes.join(' · ')}`;
    }
  }

  const rsLabel =
    m.rsAlpha1hPct !== undefined && m.rsAlpha1hPct !== null
      ? `RS(vs BTC 1h/4h) ${fmtSignedPct(m.rsAlpha1hPct, 1)} / ${fmtSignedPct(m.rsAlpha4hPct, 1)}`
      : `RS(vs BTC 4h) ${fmtSignedPct(m.rsAlpha4hPct, 1)}`;
  const derivLine = formatDerivativesFlowLine(derivativesFlow);

  const headerMeta: string[] = [
    d.isHeld ? '已持仓·AI500仅选币参考(回落禁据此平仓)' : tierLabel(r.tier, strongThr, watchThr),
    biasLabel(r.bias),
  ];
  if (r.archetype && r.archetype !== 'none') {
    const archLabel = AI500_ARCHETYPE_LABELS[r.archetype];
    const archScorePart =
      typeof r.archetypeScore === 'number' && Number.isFinite(r.archetypeScore) && r.archetypeScore > 0
        ? `(${Math.round(r.archetypeScore)})`
        : '';
    const archQualPart =
      !d.isHeld && r.archetype !== 'compression'
        ? r.qualified === true
          ? '✓达标'
          : '·未达标'
        : '';
    headerMeta.push(`原型:${archLabel}${archScorePart}${archQualPart}`);
  }
  if (typeof r.crossSectionPercentile === 'number' && Number.isFinite(r.crossSectionPercentile)) {
    headerMeta.push(`P${Math.round(r.crossSectionPercentile)}`);
  }
  if (r.wallBlocked === true) {
    const wallAtrNum =
      r.headroomToWallAtr !== undefined &&
      r.headroomToWallAtr !== null &&
      Number.isFinite(r.headroomToWallAtr)
        ? r.headroomToWallAtr.toFixed(1)
        : '';
    if (d.isHeld) {
      if (wallAtrNum) {
        headerMeta.push(`近端筹码 ${wallAtrNum}×ATR(非平仓依据)`);
      }
    } else {
      headerMeta.push(`⚠贴墙${wallAtrNum ? `(${wallAtrNum}×ATR)` : ''}`);
    }
  } else if (
    r.headroomToWallAtr !== undefined &&
    r.headroomToWallAtr !== null &&
    Number.isFinite(r.headroomToWallAtr)
  ) {
    headerMeta.push(`空间 ${r.headroomToWallAtr.toFixed(1)}×ATR`);
  }
  const noteBadge = isNoteTriggered
    ? r.qualified === true || r.score >= strongThr
      ? ' · ★笔记触发已到位'
      : ` · 笔记价位触达(评分${r.score}<${strongThr}未达标·禁开仓)`
    : '';
  const eventBadge = externalEventTag ? ` · [${externalEventTag}]` : '';

  const pocStopHint = !d.isHeld
    ? formatPocStopGuardHint(m.price, d.volumeProfile?.poc, r.bias, m.atr15mPct)
    : '';

  const header = [
    `## ${d.symbol}${heldTag} — AI500 **${r.score}/100** (${headerMeta.join(' · ')})${noteBadge}${eventBadge}`,
    `- 维度拆解：趋势 ${dim.trend}/${rawMax.trend} · 突破量能 ${dim.breakout}/${rawMax.breakout} · OI流 ${dim.oiFlow}/${rawMax.oiFlow} · Taker ${dim.takerFlow}/${rawMax.takerFlow} · 费率 ${dim.funding}/${rawMax.funding} · Alpha/位置 ${dim.alphaPosition}/${rawMax.alphaPosition}`,
    `- 预计算指标：现价 ${formatCompactPrice(m.price)} · 1h ${fmtSignedPct(m.change1hPct, 1)} / 4h ${fmtSignedPct(m.change4hPct, 1)} / 24h ${fmtSignedPct(m.change24hPct, 1)} · ${rsLabel} · 24h额 ${fmtUsd(m.quoteVolume24h)} · 15m量比 ${m.volRatio15m}x · 实体比 ${Math.round(m.bodyRatio15m * 100)}% · ATR15m ${m.atr15mPct}% · 距EMA20 ${m.distEma20Atr}×ATR`,
    `- 资金流与费率：Taker买比 1h=${Math.round(m.takerBuyRatio1h * 100)}% / 4h=${Math.round(m.takerBuyRatio4h * 100)}% (CVD:${m.cvdTrend}) · OI ${m.openInterestUsd ? fmtUsd(m.openInterestUsd) : 'N/A'} (1h ${fmtSignedPct(m.oiChange1hPct, 1)} / 4h ${fmtSignedPct(m.oiChange4hPct, 1)}) · 资金费 ${m.fundingRatePct !== null ? `${m.fundingRatePct >= 0 ? '+' : ''}${m.fundingRatePct.toFixed(4)}%` : 'N/A'}`,
    ...(derivLine ? [`- 衍生品强平与大户：${derivLine}`] : []),
    `- 筹码与清算：${d.volumeProfile ? formatVolumeProfileLine(d.volumeProfile) : '样本不足'}${pocStopHint}`,
    `- 动能变化：${formatRadarDeltaLine(d.delta)}`,
    `- 信号标签：${tagText}${d.minNotionalUsd || d.maxLeverage || sizingCtx ? ` · 合约约束(最小额 ${fmtUsd(effectiveMinNotional)}${minLegalNotional > effectiveMinNotional + 0.05 ? `/步长实需 ${fmtUsd(minLegalNotional)}` : ''}, 最大杠杆 ${effectiveMaxLev}x)` : ''}${tradabilityNote}${entryGuardNote}`,
  ];

  const klineBlocks: string[] = [];
  if (bars['4h'] > 0 && d.klines['4h'].length > 0) {
    klineBlocks.push(renderKlineTable('4h', d.klines['4h'], bars['4h']));
  }
  if (bars['15m'] > 0 && d.klines['15m'].length > 0) {
    klineBlocks.push(renderKlineTable('15m', d.klines['15m'], bars['15m']));
  }
  if (bars['1m'] > 0 && d.klines['1m'].length > 0) {
    klineBlocks.push(renderKlineTable('1m', d.klines['1m'], bars['1m']));
  }

  return [...header, ...klineBlocks].join('\n');
}

function renderVolatileSection(
  ctx: ManagedPromptContext,
  dossiers: readonly ManagedSymbolDossier[],
  bars: { '4h': number; '15m': number; '1m': number },
): string {
  const acc = ctx.account;
  const marginPct = acc.equity > 0 ? (acc.marginUsed / acc.equity) * 100 : 0;
  const costText =
    ctx.roundTripCostPercent !== undefined &&
    ctx.roundTripCostPercent !== null &&
    Number.isFinite(ctx.roundTripCostPercent)
      ? ` · 双边成本 ≈${ctx.roundTripCostPercent.toFixed(3)}%`
      : '';
  const idleText =
    ctx.idleCycles !== undefined && ctx.idleCycles >= 3 ? ` · 已连续观望 ${ctx.idleCycles} 轮` : '';

  const dirRisk = computeDirectionalRiskSummary(
    ctx.positions.map((item) => item.position),
    ctx.pendingEntries.map((pe) => ({
      symbol: pe.symbol,
      side: pe.side,
      entryPrice: pe.limitPrice,
      stopLoss: pe.stopLoss,
      quantity: pe.quantity,
    })),
    acc.equity,
    ctx.config.riskControl.fallbackStopLossPercent,
  );
  const styleGuard = resolveManagedStyleGuardSpec(ctx.config);
  const dynamicScale =
    ctx.dynamicRiskThrottle &&
    Number.isFinite(ctx.dynamicRiskThrottle.scale) &&
    ctx.dynamicRiskThrottle.scale > 0 &&
    ctx.dynamicRiskThrottle.scale < 1
      ? ctx.dynamicRiskThrottle.scale
      : 1;
  const regimeV2Scale =
    ctx.marketRegimeV2 &&
    Number.isFinite(ctx.marketRegimeV2.riskScale) &&
    ctx.marketRegimeV2.riskScale > 0 &&
    ctx.marketRegimeV2.riskScale < 1
      ? ctx.marketRegimeV2.riskScale
      : 1;
  const effectiveScale = dynamicScale * regimeV2Scale;
  const maxDirPct = styleGuard.maxDirectionalRiskPercent * effectiveScale;
  const majorSuffix = styleGuard.allowMajorAltHalving ? '(含主流·新同向山寨半风险)' : '(含主流)';
  const throttleNote = ctx.dynamicRiskThrottle
    ? formatDynamicRiskThrottleNote(
        ctx.dynamicRiskThrottle,
        ctx.config.riskControl.riskPerTradePercent,
        styleGuard.maxDirectionalRiskPercent,
      )
    : null;

  const knownPriceBySym = new Map<string, number>();
  for (const item of ctx.positions) {
    const pos = item.position;
    const sym = normalizeSymbol(pos.symbol);
    if (sym && Number.isFinite(pos.markPrice) && pos.markPrice > 0) knownPriceBySym.set(sym, pos.markPrice);
  }
  for (const r of ctx.radarLeaderboard) {
    const sym = normalizeSymbol(r.symbol);
    if (sym && !knownPriceBySym.has(sym) && Number.isFinite(r.metrics.price) && r.metrics.price > 0) {
      knownPriceBySym.set(sym, r.metrics.price);
    }
  }
  for (const d of ctx.dossiers) {
    const sym = normalizeSymbol(d.symbol);
    if (sym && Number.isFinite(d.radar.metrics.price) && d.radar.metrics.price > 0) {
      knownPriceBySym.set(sym, d.radar.metrics.price);
    }
  }
  const activeValidNotes = (ctx.managedNotes ?? []).filter((n) => {
    const p = knownPriceBySym.get(normalizeSymbol(n.symbol));
    return p === undefined ? true : !isNoteInvalidatedByPrice(n, p);
  });

  const notesBlock =
    activeValidNotes.length > 0
      ? formatManagedNotesSection(activeValidNotes)
      : '';

  const nowMs = ctx.now.getTime();
  const resolveActiveDirCd = (side: 'long' | 'short') => {
    const entry = ctx.directionCooldown?.[side];
    if (!entry || !Number.isFinite(entry.untilMs) || entry.untilMs <= nowMs) return null;
    const remainMin = Math.max(1, Math.ceil((entry.untilMs - nowMs) / 60_000));
    const unlockTime = fmtBeijingTime(entry.untilMs, 'hm');
    return { side, consecutiveLosses: entry.consecutiveLosses, remainMin, unlockTime };
  };
  const activeLongCd = resolveActiveDirCd('long');
  const activeShortCd = resolveActiveDirCd('short');
  let directionCooldownLine: string | null = null;
  if (activeLongCd || activeShortCd) {
    const activeParts = [activeLongCd, activeShortCd]
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .map((x) => {
        const dirCn = x.side === 'long' ? '做多' : '做空';
        const oppCn = x.side === 'long' ? '做空' : '做多';
        return `${dirCn}方向冷却中（连亏 ${x.consecutiveLosses} 笔，剩余 ${x.remainMin} 分钟，预计 ${x.unlockTime} UTC+8 解禁；禁新开${dirCn}，反向${oppCn}与持仓管理不受影响）`;
      });
    directionCooldownLine = `- 同向连亏冷却状态（实时硬护栏口径，以本行实时状态为准、忽略历史拒单残余分钟数）：${activeParts.join('；')}`;
  } else if (ctx.directionCooldown !== undefined && ctx.directionCooldown !== null) {
    directionCooldownLine =
      '- 同向连亏冷却状态：多空均未冷却（已解禁，可正常评估新开仓；若历史拒单曾提示冷却剩余分钟数，以本行实时状态为准）';
  }

  const slotInfo = computeEffectiveSlotCapacity(
    ctx.config.riskControl.maxPositions,
    styleGuard.freeRollBonusSlots,
    ctx.positions.map((p) => p.position),
  );
  const parts: string[] = [
    ...(notesBlock ? [notesBlock, ''] : []),
    `# 轮次与账户快照（第 #${ctx.cycleNumber} 轮 · ${fmtBeijingTime(ctx.now, 'minute')} UTC+8 · 周期 ${ctx.cycleIntervalMinutes}m）`,
    `- 权益 ${fmtUsd(acc.equity)} · 可用 ${fmtUsd(acc.availableBalance)} · 已用保证金 ${fmtUsd(acc.marginUsed)} (${marginPct.toFixed(1)}%) · 浮盈 ${acc.unrealizedPnl >= 0 ? '+' : ''}${acc.unrealizedPnl.toFixed(2)}U · 持仓/挂单 ${acc.positionCount}/${slotInfo.effectiveMaxPositions}${slotInfo.bonusSlots > 0 ? `（含 ${slotInfo.bonusSlots} 个保本奖励槽）` : ''}${costText}${idleText}`,
    `- 同向相关性风险占用：多头 ${dirRisk.longRiskPercent.toFixed(2)}%/${maxDirPct.toFixed(1)}%${dirRisk.hasLongMajor ? majorSuffix : ''} · 空头 ${dirRisk.shortRiskPercent.toFixed(2)}%/${maxDirPct.toFixed(1)}%${dirRisk.hasShortMajor ? majorSuffix : ''}`,
    ...(throttleNote ? [`- ${throttleNote}`] : []),
    ...(directionCooldownLine ? [directionCooldownLine] : []),
  ];

  if (ctx.btcBenchmarkLine) {
    parts.push(`- 市场基准：${ctx.btcBenchmarkLine}`);
  }

  if (ctx.macroRegimeSummary && ctx.macroRegimeSummary.trim().length > 0) {
    parts.push(`- BTC 4h 宏观 Regime：${ctx.macroRegimeSummary.trim()}`);
  }

  const regimeV2LineText =
    ctx.marketRegimeV2Summary && ctx.marketRegimeV2Summary.trim().length > 0
      ? ctx.marketRegimeV2Summary.trim()
      : (ctx.marketRegimeV2?.summary?.trim() ?? '');
  if (regimeV2LineText.length > 0) {
    const regimeV2ActionNote =
      ctx.marketRegimeV2?.regime === 'dead_chop'
        ? ' [⛔硬门控已激活：风控硬暂停新开仓，仅维护已有持仓]'
        : regimeV2Scale < 1
          ? ` [风险系数×${regimeV2Scale}：风控已同步下调单笔与同向风险上限]`
          : '';
    parts.push(`- 全市场格局 V2：${regimeV2LineText}${regimeV2ActionNote}`);
  }

  if (ctx.intelSummary && ctx.intelSummary.trim().length > 0) {
    parts.push(`- 宏观情绪与事件排雷：${ctx.intelSummary.trim()}`);
  }

  if (ctx.externalEventSummary && ctx.externalEventSummary.trim().length > 0) {
    parts.push(
      `- 外部事件观察（限时参考·不拦截，请结合盘面自主判断）：${ctx.externalEventSummary.trim()}`,
    );
  }

  const noteTriggeredSet = new Set(
    Array.from(ctx.noteTriggeredSymbols ?? [])
      .map((s) => normalizeSymbol(s))
      .filter(Boolean),
  );
  const cooldownSet = new Set(
    Array.from(ctx.cooldownSymbols ?? [])
      .map((s) => normalizeSymbol(s))
      .filter(Boolean),
  );
  const cooldownMin = Math.max(0, Math.round(ctx.config.throttle.reentryCooldownMinutes ?? 0));

  if (ctx.radarLeaderboard.length > 0) {
    const board = ctx.radarLeaderboard
      .slice(0, 10)
      .map((c) => {
        const dirCn = c.bias === 'long' ? '多' : c.bias === 'short' ? '空' : '中';
        const archShort = c.archetype ? LEADERBOARD_ARCHETYPE_SHORT[c.archetype] : '';
        const wallMark = c.wallBlocked === true ? '·⚠墙' : '';
        return `${c.symbol}:${c.score}(${dirCn}${archShort ? `·${archShort}` : ''}${wallMark})`;
      })
      .join(' · ');
    parts.push(`- 全市场 AI500 雷达榜 Top${Math.min(10, ctx.radarLeaderboard.length)}：${board}`);
  }

  parts.push('', renderPositionsSection(ctx));

  if (dossiers.length > 0) {
    const activeProfileSpec = MANAGED_RISK_PROFILES[inferManagedRiskProfile(ctx.config)];
    const sizingCtx = {
      equity: acc.equity,
      riskPerTradePercent: ctx.config.riskControl.riskPerTradePercent * effectiveScale,
      minPositionSize: ctx.config.riskControl.marginBasedLimit ? 0 : ctx.config.riskControl.minPositionSize,
      btcEthMaxLeverage: ctx.config.riskControl.btcEthMaxLeverage,
      altcoinMaxLeverage: ctx.config.riskControl.altcoinMaxLeverage,
      maxSingleNotionalEquityRatio: activeProfileSpec.maxSingleNotionalEquityRatio,
      minInitialStopAtr15m: activeProfileSpec.minInitialStopAtr15m,
      minInitialStopPct: activeProfileSpec.minInitialStopPct,
      maxInitialStopPct: activeProfileSpec.maxInitialStopPct,
      extreme24hRiskScale: activeProfileSpec.extreme24hRiskScale,
    };
    parts.push(
      '',
      `# 深度展开标的（共 ${dossiers.length} 个：持仓 + AI500 Top 精选）`,
      ...dossiers.map((d) => {
        const dirCd =
          d.radar.bias === 'long'
            ? activeLongCd
            : d.radar.bias === 'short'
              ? activeShortCd
              : null;
        return renderDossierBlock(
          d,
          bars,
          sizingCtx,
          ctx.calibration,
          ctx.derivativesFlowBySymbol?.get(d.symbol) ?? null,
          d.isNoteTriggered === true || noteTriggeredSet.has(normalizeSymbol(d.symbol)),
          cooldownSet.has(normalizeSymbol(d.symbol)) ? cooldownMin : 0,
          ctx.externalEventTagsBySymbol?.get(normalizeSymbol(d.symbol)) ?? null,
          dirCd,
        );
      }),
    );
  } else {
    parts.push('', '# 深度展开标的', '本轮无达标候选标的，请保持观望。');
  }

  return parts.join('\n');
}

/* -------------------------------------------------------------------------- */
/*  Public Entrypoint with Strict <= 30,000 Char Enforcement                   */
/* -------------------------------------------------------------------------- */

/**
 * 压缩分级保护器：在任意压缩档位下绝不裁掉：
 *   1) 当前持仓（`isHeld`）
 *   2) 待成交限价挂单（`isPending` 或出现在 `ctx.pendingEntries`）
 *   3) 异动唤醒强制展开标的（`isForced` 或出现在 `ctx.forcedSymbols`）
 *   4) 观察笔记价位直连触发标的（非冷却期，上限 2 个）
 * 主流币不再固定占坑（`neededMajors = 0`），仅在持仓/挂单/强制唤醒/笔记触发，
 * 或全池无达标山寨候选兜底时才被保护。
 */
function selectDossiersForCompaction(
  ctx: ManagedPromptContext,
  maxNonHeld: number,
): ManagedSymbolDossier[] {
  const pendingSet = new Set(ctx.pendingEntries.map((pe) => normalizeSymbol(pe.symbol)));
  const forcedSet = new Set((ctx.forcedSymbols ?? []).map((s) => normalizeSymbol(s)).filter(Boolean));
  const noteTriggeredSet = new Set(
    Array.from(ctx.noteTriggeredSymbols ?? [])
      .map((s) => normalizeSymbol(s))
      .filter(Boolean),
  );
  const cooldownSet = new Set(
    Array.from(ctx.cooldownSymbols ?? [])
      .map((s) => normalizeSymbol(s))
      .filter(Boolean),
  );
  const isMajorDossier = (d: ManagedSymbolDossier): boolean =>
    d.isCoreMajor === true || CORE_MAJOR_SYMBOL_SET.has(normalizeSymbol(d.symbol));
  const isTradableQualified = (d: ManagedSymbolDossier): boolean =>
    !cooldownSet.has(normalizeSymbol(d.symbol)) &&
    d.radar.wallBlocked !== true &&
    d.radar.counterMacro !== true &&
    d.radar.archetype !== 'compression' &&
    (d.radar.tier === 'strong' || d.radar.qualified === true);

  const held: ManagedSymbolDossier[] = [];
  const pending: ManagedSymbolDossier[] = [];
  const explicitForced: ManagedSymbolDossier[] = [];
  const passiveNoteTriggered: ManagedSymbolDossier[] = [];
  const restNonHeld: ManagedSymbolDossier[] = [];

  for (const d of ctx.dossiers) {
    const sym = normalizeSymbol(d.symbol);
    if (d.isHeld) {
      held.push(d);
    } else if (d.isPending === true || pendingSet.has(sym)) {
      pending.push(d);
    } else if (d.isForced === true || forcedSet.has(sym)) {
      explicitForced.push(d);
    } else if ((d.isNoteTriggered === true || noteTriggeredSet.has(sym)) && !cooldownSet.has(sym)) {
      passiveNoteTriggered.push(d);
    } else {
      restNonHeld.push(d);
    }
  }

  let coveredMajors = [...held, ...pending, ...explicitForced, ...passiveNoteTriggered].filter(
    isMajorDossier,
  ).length;
  const protectedMajors: ManagedSymbolDossier[] = [];
  const protectedMajorSet = new Set<string>();
  const neededMajors = 0;
  const hasQualifiedAlt = restNonHeld.some((d) => !isMajorDossier(d) && isTradableQualified(d));
  const targetMajors = hasQualifiedAlt ? neededMajors : Math.max(neededMajors, Math.max(0, 2 - coveredMajors));

  if (targetMajors > 0) {
    // 仅在无达标山寨兜底时保护显式标记 isCoreMajor 的主流币，再顺延其余核心主流币
    const candidates = [
      ...restNonHeld.filter((d) => d.isCoreMajor === true),
      ...restNonHeld.filter((d) => d.isCoreMajor !== true && isMajorDossier(d)),
    ];
    for (const d of candidates) {
      if (protectedMajors.length >= targetMajors) break;
      const sym = normalizeSymbol(d.symbol);
      if (protectedMajorSet.has(sym)) continue;
      protectedMajorSet.add(sym);
      protectedMajors.push(d);
      coveredMajors += 1;
    }
  }

  // 保护最多 3 个全市场可交易强关注/原型达标高分候选（按 AI500 分数降序），严防慢主流挤掉真龙头
  const regularPool = restNonHeld.filter((d) => !protectedMajorSet.has(normalizeSymbol(d.symbol)));
  const leaderCap = Math.min(3, Math.max(0, maxNonHeld));
  const topQualifiedLeaders = regularPool
    .filter(isTradableQualified)
    .sort((a, b) => b.radar.score - a.radar.score)
    .slice(0, leaderCap);
  const leaderSet = new Set(topQualifiedLeaders.map((d) => normalizeSymbol(d.symbol)));
  const remainingRegular = regularPool.filter((d) => !leaderSet.has(normalizeSymbol(d.symbol)));
  const nonCooldownRemaining = remainingRegular.filter(
    (d) => !cooldownSet.has(normalizeSymbol(d.symbol)),
  );
  const cooldownRemaining = remainingRegular.filter((d) =>
    cooldownSet.has(normalizeSymbol(d.symbol)),
  );

  // 被动笔记触发保护上限 2 个
  const protectedNotePicks = passiveNoteTriggered.slice(0, 2);
  const overflowNotePicks = passiveNoteTriggered.slice(2);

  const protectedNonHeld = [
    ...pending,
    ...explicitForced,
    ...protectedNotePicks,
    ...topQualifiedLeaders,
    ...protectedMajors,
  ];
  const extraSlots = Math.max(0, maxNonHeld - protectedNonHeld.length);
  const tailPool = [...nonCooldownRemaining, ...overflowNotePicks, ...cooldownRemaining];
  const selectedNonHeld = [...protectedNonHeld, ...tailPool.slice(0, extraSlots)];
  return [...held, ...selectedNonHeld];
}

/**
 * 构建 `ai_managed` 2.0 完整提示词套件，通过逐级压缩保证 `userPrompt.length <= 30,000`
 * （常规默认展开「持仓 + 挂单 + 强制/笔记触发 + 最多 3 个高分候选」，K 线 `{4h:16, 15m:24, 1m:20}`）。
 */
export function buildManagedPrompts(ctx: ManagedPromptContext): ManagedPromptBundle {
  const systemPrompt = buildManagedSystemPrompt(ctx);
  let stablePrompt = renderStableSection(ctx);

  const levels: Array<{
    maxNonHeld: number;
    bars: { '4h': number; '15m': number; '1m': number };
  }> = [
    { maxNonHeld: 3, bars: { '4h': 16, '15m': 24, '1m': 20 } },
    { maxNonHeld: 3, bars: { '4h': 12, '15m': 18, '1m': 14 } },
    { maxNonHeld: 3, bars: { '4h': 10, '15m': 14, '1m': 10 } },
    { maxNonHeld: 2, bars: { '4h': 8, '15m': 12, '1m': 8 } },
    { maxNonHeld: 2, bars: { '4h': 6, '15m': 6, '1m': 0 } },
    { maxNonHeld: 0, bars: { '4h': 4, '15m': 4, '1m': 0 } },
  ];

  let chosenVolatile = '';
  let chosenDossiers: ManagedSymbolDossier[] = [];
  let chosenBars = levels[0]!.bars;
  let chosenLevel = 0;

  for (let i = 0; i < levels.length; i += 1) {
    const lv = levels[i]!;
    const selected = selectDossiersForCompaction(ctx, lv.maxNonHeld);
    const volatile = renderVolatileSection(ctx, selected, lv.bars);
    const combinedLen = (stablePrompt.length > 0 ? stablePrompt.length + 2 : 0) + volatile.length;

    chosenVolatile = volatile;
    chosenDossiers = selected;
    chosenBars = lv.bars;
    chosenLevel = i;

    if (combinedLen <= MANAGED_PROMPT_CHAR_LIMIT) break;
  }

  // 极端兜底（例如同时持有 10 个标的且记忆极长）：裁减稳定段并截断，确保硬红线绝对不被突破
  let userPrompt =
    stablePrompt.length > 0 ? `${stablePrompt}\n\n${chosenVolatile}` : chosenVolatile;
  if (userPrompt.length > MANAGED_PROMPT_CHAR_LIMIT) {
    const stableCap = Math.max(0, Math.min(stablePrompt.length, 2000));
    if (stablePrompt.length > stableCap) {
      stablePrompt = `${stablePrompt.slice(0, stableCap)}…`;
    }
    const maxVolLen = MANAGED_PROMPT_CHAR_LIMIT - (stablePrompt.length > 0 ? stablePrompt.length + 2 : 0);
    if (chosenVolatile.length > maxVolLen) {
      chosenVolatile = `${chosenVolatile.slice(0, Math.max(0, maxVolLen - 24))}\n…(已按3万字硬上限裁剪)`;
    }
    userPrompt = stablePrompt.length > 0 ? `${stablePrompt}\n\n${chosenVolatile}` : chosenVolatile;
  }

  const renderedKlineTfsBySymbol: Record<string, ('4h' | '15m' | '1m')[]> = {};
  for (const d of chosenDossiers) {
    const tfs: ('4h' | '15m' | '1m')[] = [];
    if (chosenBars['4h'] > 0 && d.klines['4h'].length > 0) tfs.push('4h');
    if (chosenBars['15m'] > 0 && d.klines['15m'].length > 0) tfs.push('15m');
    if (chosenBars['1m'] > 0 && d.klines['1m'].length > 0) tfs.push('1m');
    renderedKlineTfsBySymbol[d.symbol] = tfs;
  }

  return {
    systemPrompt,
    stablePrompt,
    volatilePrompt: chosenVolatile,
    userPrompt,
    renderedDossierSymbols: chosenDossiers.map((d) => d.symbol),
    renderedKlineTfsBySymbol,
    stats: {
      userChars: userPrompt.length,
      systemChars: systemPrompt.length,
      expandedSymbols: chosenDossiers.length,
      barsPerTf: chosenBars,
      compactionLevel: chosenLevel,
    },
  };
}
