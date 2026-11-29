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
  fmtBeijingTime,
  inferManagedRiskProfile,
  isMajorSymbol,
  MANAGED_RISK_PROFILES,
  type Kline,
  type StrategyConfig,
} from '@aq/shared';

import {
  AI500_DEFAULTS,
  DEFAULT_AI500_WEIGHTS,
  type Ai500Candidate,
  type Ai500Weights,
} from '../radar/ai500.js';
import { formatRadarDeltaLine, type RadarDelta } from '../radar/deltaTracker.js';
import {
  formatCompactPrice,
  formatVolumeProfileLine,
  type VolumeProfileResult,
} from '../radar/volumeProfile.js';
import {
  computeDirectionalRiskSummary,
  MANAGED_GUARD_DEFAULTS,
} from '../risk/engine.js';
import type {
  PromptAccountInfo,
  PromptMemory,
  PromptPendingEntry,
  PromptPosition,
} from '../strategy/prompt.js';
import { formatManagedNotesSection, type ManagedNote } from './notes.js';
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
  /** AI500 六维评分结果。 */
  radar: Ai500Candidate;
  /** 筹码分布（POC / VA / 支撑阻力墙 / 清算磁吸区）。 */
  volumeProfile: VolumeProfileResult | null;
  /** 与上一轮的 15m 环比增量 Δ。 */
  delta: RadarDelta;
  /** 黄金三周期已收盘 K 线（各最多 30 根）。 */
  klines: {
    '4h': readonly Kline[];
    '15m': readonly Kline[];
    '1m': readonly Kline[];
  };
  /** 交易所单标的最小名义价值与杠杆上限（可选）。 */
  minNotionalUsd?: number;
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
  cycleIntervalMinutes: number;
  roundTripCostPercent?: number | null;
  idleCycles?: number;
  memory?: PromptMemory;
  /** M3.1：当前活跃持仓论点映射（symbol → PositionThesis）。 */
  thesesBySymbol?: ReadonlyMap<string, PositionThesis>;
  /** 本笔持仓已发生过的部分减仓次数映射（symbol → count，用于防碎片连切）。 */
  partialCloseCountBySymbol?: ReadonlyMap<string, number>;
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
}

export interface ManagedPromptBundle {
  systemPrompt: string;
  stablePrompt: string;
  volatilePrompt: string;
  userPrompt: string;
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
  const riskProfile = MANAGED_RISK_PROFILES[inferManagedRiskProfile(ctx.config)];
  const strongThr = ctx.calibration?.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
  const watchThr = ctx.calibration?.watchThreshold ?? AI500_DEFAULTS.watchThreshold;
  const watchRiskCapPct = Math.min(rc.riskPerTradePercent * 0.5, MANAGED_GUARD_DEFAULTS.watchMaxRiskPercent);
  const maxDirRiskPct = MANAGED_GUARD_DEFAULTS.maxDirectionalRiskPercent;
  const trailFloorPct = Math.max(2.5, rc.trailingStopPercent > 0 ? rc.trailingStopPercent : 2.5);
  const breakevenEnabled = rc.breakevenTriggerPercent > 0;

  const lines: string[] = [
    '你是专业加密永续合约自主交易员（智能托管 2.0 内核）。你的唯一目标是在严守风控底线的前提下，通过「高观望纪律 + 精准顺势入场 + 大盈亏比波段持仓」实现长期正期望复利。',
    '',
    '## 一、核心交易纪律（硬原则）',
    '1. **高观望纪律（宁缺毋滥）**：没有明确优势时，本轮输出空决策或 `wait` 是最优秀的决策；绝不因为空仓而强行找单开仓。',
    '2. **AI500 多因子准入与入场方式（市价 vs 限价）**：',
    `   - 评分 ≥ ${strongThr}（强关注）且结构位置合理、量能/Taker/OI 确认、有清晰失效位 → 优先评估入场；`,
    `   - 评分 ${watchThr}–${strongThr - 1}（观察）→ **硬护栏禁止 \`market\` 市价追单（含穿价立即成交限价）**，仅当筹码位置极佳（回踩 POC/支撑阻力墙挂 Maker \`limit\`）且盈亏比 ≥ 3:1 时轻仓试仓（单笔风险上限自动减半至 ≤ ${watchRiskCapPct.toFixed(1)}% 净值，杠杆封顶主流 ≤ ${MANAGED_GUARD_DEFAULTS.watchMaxLeverageMajor}x / 山寨 ≤ ${MANAGED_GUARD_DEFAULTS.watchMaxLeverageAlt}x），否则直接观望；`,
    `   - 评分 < ${watchThr} → 原则不新开仓（持仓管理除外）；`,
    `   - **市价 vs 限价清晰分界**：**仅对评分 ≥ ${strongThr}（强关注）**且刚放量突破/破位确认、距 15m EMA20 ≤ 1.8×ATR（无追单风险）的标的，**可直接用 \`market\` 市价切入**（或贴现价 0.2%–0.5% 限价）；若担心满仓追高又怕踏空主浪，**允许先用 50% 计划仓位（不低于最小名义）\`market\` 市价上底仓，留 50% 等回踩或 +1R 确认后滚仓加码**，绝不因死挂 -3%~-5% 远价限价而全程踏空；观察档（< ${strongThr}）或顶着强阻力墙/带「长影线插针」警示时，只用关键结构位 Maker \`limit\` 限价并填写合理的 \`wait_minutes\`（通常 20–45 分钟）；`,
    '   - **急拉山寨禁盲挂接飞刀**：山寨币偏离 15m EMA20 ≥ 2.2×ATR（或带「追单风险」「急拉过伸」警示，尤其趋势分偏弱时），**严禁盲挂静态回踩限价单去接下跌/反抽飞刀**；须等价格自然回踩后在 15m 收出缩量止跌或二次放量同向确认 K 线再评估入场，否则直接 `wait`/`skip` 放弃；',
    '   - **挂单改价 / 撤单（严禁原地重挂远单）**：已有未成交限价挂单若行情已向顺势方向拉离 > 2.5% 且结构仍强，**可在同一轮 `finalize` 中直接同时提交 `cancel_pending` + `market`/近价底仓切入**，或直接撤单观望；**严禁撤掉远价限价单后在原远价位原地重挂**；',
    '   - **小资金物理可交易预检**：标的档案若标有 `[当前资金物理不可开]`（1.5×ATR 止损下连最小名义的风险都 > 2.5%），直接 `skip` 勿浪费算力；若标有 `[小仓容错可开]`（≥78 分强突破且贴最小名义风险 ≤ 2.5%），可按最小名义轻仓把握早期主升/主跌浪；',
    `3. **多空双向顺势、突破 TP 锚定 & 反抽止损缓冲**：遵循 4h 大趋势与 15m 结构共振，利用 1m 精确找入场与止损位；止损放在真实结构失效位之外（避开整数位与清算扫荡区）。**突破趋势 TP 锚定**：当标的处于多周期强共振突破口（评分 ≥ ${strongThr} 或带 \`早期放量起爆\` / \`三周期共振\` 标签）时，**严禁拿“正在突破的最近 15m 前高/前低”当止盈天花板来算 RR**（那会把所有真突破全杀掉），止盈目标应锚定 **4h/日线级前高前低、上方/下方清算磁吸区或 2.0R–3.0R 趋势延伸位**。**限价反抽入场（limit）易遇惯性插针，止损必须留足 \`1.8–2.0×ATR15m\` 缓冲**（放在反抽高/低点簇外侧，避免贴着 \`1.5×ATR\` 下限被 15 分钟噪音扫出）。`,
    '4. **大盈亏比波段管理（吃满主浪、严禁碎片连切）**：',
    '   - **可执行顺势金字塔滚仓**：盈利 ≥ 1R、动能强劲且战术面板示 `★可无风险加仓` 时，若放量突破确认，主动用 `add_to_position` 加仓 `35%–50%`，同步把 `stop_loss` 移至零风险合并保本位，**并将 `take_profit` 顺延拓展至面板建议目标或下一结构墙**（严禁被旧 TP 算出的“剩余 RR < 1”束缚而不敢滚仓）；',
    '   - **最多 2 批止盈 + 保护大赢家**：单笔持仓原则上**最多分 2 批减仓**——首减在 `+1.5R~2.0R` 仅减 `30%–35%` 锁底仓，保留 `65%–70%` 主力仓位博弈 `+2.5R~4R` 大波段；面板提示 `★底仓奔跑(禁切碎)` 时**严禁继续 `reduce_position`**，余仓交给移动止损与 TP 走完；',
    '   - **真衰竭离场 vs 正常洗盘**：不要因为“浮盈看着不少”或单指标小幅波动就反复切仓；真正的离场/二次减仓信号是 **「15m 放量反向吞没（量比 > 1.5x）+ 顺向 Taker 显著反转 + 破 15m 结构位/EMA20」**；',
    '   - 严禁亏损摊平加仓；每个持仓须明确时间止损（`time_stop_hours`）与最大不利偏移硬线（`max_adverse_excursion_pct`），由 30 秒守卫机器硬执行；逻辑被市场否定即果断平仓。',
    '5. **每单杠杆与保证金模式自主决策（严禁机械写死 3x~5x）**：',
    '   - 在下方风险护栏上限与交易所对该币种/账号的实际杠杆上限（取较小值）之内，每笔单子的 `leverage` 完全由你按「**止损距离 + ATR 波动率 + 信号确定性**」动态决定；',
    '   - **强平安全铁律**：强平距离必须明显大于止损距离（建议 `leverage ≤ 40 / 止损距离%`，即强平距离 ≥ 2.5× 止损距离），绝不让插针在止损触发前抢先强平；',
    '   - **资金效率**：低波动高流动性标的（如 BTC/ETH）配合清晰紧凑结构止损（1%–1.5%）时，可大胆给到较高杠杆提升资金效率；高波动山寨或宽止损（3%–5%）则主动降低杠杆、控制单笔真实风险额；',
    '   - **保证金模式（`margin_mode`）**：由你按标的波动率决定——山寨币和高波动标的优先 `isolated`（逐仓隔离风险），低波动主流趋势单且有严格硬止损时可按需选 `cross`（全仓）。',
    '',
    `## 二、不可绕过的物理安全硬底线（当前风险护栏：${riskProfile.label}档）`,
    `- 最大同时持仓：${rc.maxPositions} 笔 · 保证金占用上限：${rc.maxMarginUsage}%`,
    `- 护栏杠杆上限：BTC/ETH ≤ ${rc.btcEthMaxLeverage}x，山寨 ≤ ${rc.altcoinMaxLeverage}x（单币实际再与交易所账户上限取小）`,
    `- **观察档（< ${strongThr} 分）防追单与半风险护栏**：评分 < ${strongThr} 的标的严禁市价追单（含穿价立即成交限价），仅允许挂结构位 Maker 限价，单笔风险自动压至 ≤ ${watchRiskCapPct.toFixed(1)}% 净值、杠杆封顶主流 ≤ ${MANAGED_GUARD_DEFAULTS.watchMaxLeverageMajor}x / 山寨 ≤ ${MANAGED_GUARD_DEFAULTS.watchMaxLeverageAlt}x`,
    `- **同方向相关性总风险上限**：同一方向（多或空）所有持仓与挂单的合计初始止损风险严格 ≤ ${maxDirRiskPct.toFixed(1)}% 净值（止损已移至保本位及盈利侧的仓位不计入剩余风险）；已有 BTC/ETH 同向敞口时，新增同向山寨单笔风险上限自动减半，杜绝一根大盘 K 线触发多单连环爆仓`,
    `- 每笔开仓**必须**同时给出合法 stop_loss（且距入场至少覆盖 3× 往返手续费）；建议同时给出 take_profit（期望盈亏比 ≥ ${Math.max(1.8, rc.minRiskRewardRatio).toFixed(1)}:1）`,
    breakevenEnabled
      ? `- **30 秒保本与自适应追踪守卫（单向棘轮、永不放宽）**：浮盈达 **+1.0R 且价格走幅 ≥ 1.5%** 后自动把止损移至含 1.2× 费率缓冲（+0.12%）的保本位；浮盈达 **+1.5R** 后自动启动 **max(2.0×ATR15m, ${trailFloorPct.toFixed(1)}%)** 宽幅追踪。调保护位（\`adjust_protection\`）只允许更紧、禁止向亏损侧回退。`
      : '- **30 秒机械保本守卫**：当前关闭，止损移动完全由你通过 `adjust_protection` 主动管理（仅允许更紧、禁止放宽）。',
    `- 账户熔断：单日亏损 ≥ ${cb.maxDailyLossPercent}% 或总回撤 ≥ ${cb.maxTotalDrawdownPercent}% 自动禁止新开仓`,
    '',
    '## 三、三段式决策协议（严格遵守）',
    ...(ctx.enableAgenticProtocol
      ? [
          '1. **阶段 1（`plan`）**：先调用 `plan` 工具声明大盘格局、逐个持仓复盘与重点候选结论；',
          '2. **阶段 2（`update_notes` / `update_thesis` · 按需并行）**：',
          '   - 有新的明确价位/量能观察机会，或旧笔记被市场证伪时，调用 `update_notes`（必须带数字可验证条件，被证伪记反例）；',
          '   - 需要修订已有持仓的加仓/减仓条件、时间止损或 MAE 硬线时，调用 `update_thesis`；',
          '3. **阶段 3（`finalize` · 必选终结）**：最后必须调用 `finalize` 提交完整决策数组——**永不空决策**：每个持仓必须给出 `hold` 或战术动作，每个重点候选必须给出 `wait`/`skip` 或开仓动作；新开仓建议一并填写 `time_stop_hours` / `max_adverse_excursion_pct` / `add_trigger` / `reduce_target` / `invalidation`。关于 `next_check_in_minutes`：仅当持仓贴近关键位或强标的临近突破口时可设 `5–10` 分钟；**仅存在普通未成交限价挂单时请保持默认 15 分钟节拍**（30 秒守卫会在成交瞬间自动挂保护单，3 分钟异动雷达负责监控突发起爆），避免无意义高频空转。',
        ]
      : [
          '1. 先在 `<reasoning>...</reasoning>` 内用简洁中文给出：大盘判断 → 持仓处置评估 → 候选标的逐一筛选（为什么做或为什么观望）。',
          '2. 再在 `<decision>...</decision>` 内输出合法 JSON（`{"decisions":[...]}` 或数组）：',
          '   - 开仓：`{"symbol":"SOLUSDT","action":"open_long|open_short","entry_type":"market|limit","limit_price":可选,"leverage":3,"position_size_usd":200,"stop_loss":142.5,"take_profit":172.0,"confidence":82,"reasoning":"简明逻辑与失效位"}`',
          '   - 平仓/减仓/加仓/调保护位/撤挂单/观望：`close_long|close_short|reduce_position|add_to_position|adjust_protection|cancel_pending|hold|wait`',
          '3. 如确实需要查看雷达外标的的 K 线或调整自身运行参数，可在给出 `<decision>` 前输出 `<tool>{"tool":"get_klines|screen_symbols|set_params|write_memory","args":{...}}</tool>`。',
        ]),
  ];

  /*
   * 注意：智能托管 2.0（`ai_managed`）已彻底停用旧 1.0 `AgentRuntime` 后台改参（见 `manager.ts`），
   * 拥有独立的反例衰减笔记（`managed_notes`）、结构化论点（`managed_theses`）与平仓复盘教训（`lessons`）。
   * 此处刻意**不再**把存量 1.0 遗留的 `config.promptSections.entryStandards` 拼到系统提示词尾部 ——
   * 实盘排障发现，旧 1.0 遗留的保守规则（如“不许平移到现价”“绝不许提交半额单”“不许把 TP 外推到最近 15m 结构之外”）
   * 曾覆盖 2.0 突破纪律，导致 MMTUSDT +12% 独立主升浪全程踏空。
   */

  return lines.join('\n');
}

/* -------------------------------------------------------------------------- */
/*  User Prompt (Stable + Volatile, Strict <= 30,000 chars)                    */
/* -------------------------------------------------------------------------- */

function renderStableSection(ctx: ManagedPromptContext): string {
  const sections: string[] = [];
  const mem = ctx.memory;

  // 1) 最近已平仓复盘（最多 6 笔）
  if (mem && mem.recentCloses.length > 0) {
    const recent = mem.recentCloses.slice(0, 6);
    const rows = recent.map((t) => {
      const sideCn = t.side === 'long' ? '多' : '空';
      const net = Number.isFinite(t.netPnl) ? t.netPnl : t.pnl;
      const reason = closeReasonLabel(t.closeReason);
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
        return `- [复盘 ${l.symbol} · ${closeReasonLabel(l.closeReason)} · ${l.netPnl >= 0 ? '+' : ''}${l.netPnl.toFixed(2)}U] ${text.slice(0, 120)}`;
      });
    sections.push(`# 历史复盘教训\n${notes.join('\n')}`);
  }

  // 4) M3.3 反例衰减跨轮观察笔记
  if (ctx.managedNotes && ctx.managedNotes.length > 0) {
    const notesBlock = formatManagedNotesSection(ctx.managedNotes);
    if (notesBlock) sections.push(notesBlock);
  }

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
      const tactics = computePositionTactics({
        position: p,
        thesis,
        radar: dossier?.radar ?? null,
        roundTripFeeRate: feeRate,
        minNotionalUsd: dossier?.minNotionalUsd,
        partialCloseCount: ctx.partialCloseCountBySymbol?.get(p.symbol) ?? 0,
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

function renderDossierBlock(
  d: ManagedSymbolDossier,
  bars: { '4h': number; '15m': number; '1m': number },
  sizingCtx?: {
    equity: number;
    riskPerTradePercent: number;
    minPositionSize: number;
    btcEthMaxLeverage: number;
    altcoinMaxLeverage: number;
  },
  calibration?: ManagedPromptContext['calibration'],
): string {
  const r = d.radar;
  const m = r.metrics;
  const dim = r.dimensions;
  const heldTag = d.isHeld ? ' [持仓中]' : '';
  const tagText = r.tags.length > 0 ? r.tags.join(' | ') : '常规波动';
  const strongThr = calibration?.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
  const watchThr = calibration?.watchThreshold ?? AI500_DEFAULTS.watchThreshold;
  const w: Ai500Weights = { ...DEFAULT_AI500_WEIGHTS, ...(calibration?.weights ?? {}) };

  /*
   * 实盘 #411 排障修复（2026-11-29）：
   * 此前 `合约约束` 直接渲染交易所最小额 `d.minNotionalUsd`（如 $5.00），
   * 而 `RiskEngine` §10 在 `marginBasedLimit=false` 时按 `max(minPositionSize, exchangeMin)`（如 $12.00）校验，
   * 导致模型按 $5 门槛精细计算 $10 限价单后被风控以「低于最低要求 $12.00」误杀。
   * 统一取 `effectiveMinNotional` 与 `effectiveMaxLev` 与风控引擎完全同口径。
   */
  const effectiveMinNotional = Math.max(d.minNotionalUsd ?? 5, sizingCtx?.minPositionSize ?? 0);
  const configMaxLev = sizingCtx
    ? isMajorSymbol(d.symbol)
      ? sizingCtx.btcEthMaxLeverage
      : sizingCtx.altcoinMaxLeverage
    : (d.maxLeverage ?? 10);
  const baseMaxLev = d.maxLeverage ? Math.min(d.maxLeverage, configMaxLev) : configMaxLev;
  const watchLevCap =
    !d.isHeld && r.score < strongThr
      ? isMajorSymbol(d.symbol)
        ? MANAGED_GUARD_DEFAULTS.watchMaxLeverageMajor
        : MANAGED_GUARD_DEFAULTS.watchMaxLeverageAlt
      : baseMaxLev;
  const effectiveMaxLev = Math.min(baseMaxLev, watchLevCap);

  /*
   * 实盘路线④：小资金高波动强币物理可交易预检（直接算清，省掉模型反复心算与白耗算力）
   * - minLegalStopPct = max(1.5 × ATR15m, 0.35%)
   * - 若按正常单笔风险预算算出的名义 < 最小名义门槛：
   *   · 若按最小名义开仓的真实风险 ≤ 2.5% 且评分 ≥ 78（主档强突破）→ 标注「小仓容错可开」；
   *   · 否则风险 > 2.5% → 标注「当前资金物理不可开，建议直接 skip」。
   */
  let tradabilityNote = '';
  if (!d.isHeld && sizingCtx && sizingCtx.equity > 0 && m.atr15mPct > 0) {
    const minNotional = effectiveMinNotional;
    const minLegalStopPct = Math.max(1.5 * m.atr15mPct, 0.35);
    const riskBudgetUsd = (sizingCtx.equity * sizingCtx.riskPerTradePercent) / 100;
    const maxNotionalAtBudget = riskBudgetUsd / (minLegalStopPct / 100);
    if (maxNotionalAtBudget < minNotional) {
      const minRiskPct = ((minNotional * (minLegalStopPct / 100)) / sizingCtx.equity) * 100;
      if (minRiskPct <= 2.5 && r.score >= 78) {
        tradabilityNote = ` · [小仓容错可开: 最小额 ${fmtUsd(minNotional)} 风险约 ${minRiskPct.toFixed(2)}% ≤ 2.5%]`;
      } else if (minRiskPct > 2.5) {
        tradabilityNote = ` · [当前资金物理不可开: 1.5×ATR止损最小风险 ${minRiskPct.toFixed(1)}% > 2.5%，建议直接 skip]`;
      }
    }
  }

  let entryGuardNote = '';
  if (!d.isHeld) {
    const notes: string[] = [];
    if (r.score < strongThr) {
      const watchCap = sizingCtx
        ? Math.min(sizingCtx.riskPerTradePercent * 0.5, MANAGED_GUARD_DEFAULTS.watchMaxRiskPercent)
        : MANAGED_GUARD_DEFAULTS.watchMaxRiskPercent;
      notes.push(`[观察档<${strongThr}: 禁市价追单/仅结构位Maker限价/半风险≤${watchCap.toFixed(1)}%]`);
    }
    if (!isMajorSymbol(d.symbol) && (m.distEma20Atr >= 2.2 || r.tags.some((t) => t.includes('追单风险')))) {
      notes.push(
        `[急拉过伸 ${m.distEma20Atr}×ATR: 禁盲挂静态回踩限价接飞刀，须待15m缩量止跌或二次放量确认]`,
      );
    }
    if (notes.length > 0) {
      entryGuardNote = ` · ${notes.join(' · ')}`;
    }
  }

  const rsLabel =
    m.rsAlpha1hPct !== undefined && m.rsAlpha1hPct !== null
      ? `RS(vs BTC 1h/4h) ${fmtSignedPct(m.rsAlpha1hPct, 1)} / ${fmtSignedPct(m.rsAlpha4hPct, 1)}`
      : `RS(vs BTC 4h) ${fmtSignedPct(m.rsAlpha4hPct, 1)}`;

  const header = [
    `## ${d.symbol}${heldTag} — AI500 **${r.score}/100** (${tierLabel(r.tier, strongThr, watchThr)} · ${biasLabel(r.bias)})`,
    `- 维度拆解：趋势 ${dim.trend}/${w.trend} · 突破量能 ${dim.breakout}/${w.breakout} · OI流 ${dim.oiFlow}/${w.oiFlow} · Taker ${dim.takerFlow}/${w.takerFlow} · 费率 ${dim.funding}/${w.funding} · Alpha/位置 ${dim.alphaPosition}/${w.alphaPosition}`,
    `- 预计算指标：现价 ${formatCompactPrice(m.price)} · 1h ${fmtSignedPct(m.change1hPct, 1)} / 4h ${fmtSignedPct(m.change4hPct, 1)} / 24h ${fmtSignedPct(m.change24hPct, 1)} · ${rsLabel} · 24h额 ${fmtUsd(m.quoteVolume24h)} · 15m量比 ${m.volRatio15m}x · 实体比 ${Math.round(m.bodyRatio15m * 100)}% · ATR15m ${m.atr15mPct}% · 距EMA20 ${m.distEma20Atr}×ATR`,
    `- 资金流与费率：Taker买比 1h=${Math.round(m.takerBuyRatio1h * 100)}% / 4h=${Math.round(m.takerBuyRatio4h * 100)}% (CVD:${m.cvdTrend}) · OI ${m.openInterestUsd ? fmtUsd(m.openInterestUsd) : 'N/A'} (1h ${fmtSignedPct(m.oiChange1hPct, 1)} / 4h ${fmtSignedPct(m.oiChange4hPct, 1)}) · 资金费 ${m.fundingRatePct !== null ? `${m.fundingRatePct >= 0 ? '+' : ''}${m.fundingRatePct.toFixed(4)}%` : 'N/A'}`,
    `- 筹码与清算：${d.volumeProfile ? formatVolumeProfileLine(d.volumeProfile) : '样本不足'}`,
    `- 动能变化：${formatRadarDeltaLine(d.delta)}`,
    `- 信号标签：${tagText}${d.minNotionalUsd || d.maxLeverage || sizingCtx ? ` · 合约约束(最小额 ${fmtUsd(effectiveMinNotional)}, 最大杠杆 ${effectiveMaxLev}x)` : ''}${tradabilityNote}${entryGuardNote}`,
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
  const maxDirPct = MANAGED_GUARD_DEFAULTS.maxDirectionalRiskPercent;

  const parts: string[] = [
    `# 轮次与账户快照（第 #${ctx.cycleNumber} 轮 · ${fmtBeijingTime(ctx.now, 'minute')} UTC+8 · 周期 ${ctx.cycleIntervalMinutes}m）`,
    `- 权益 ${fmtUsd(acc.equity)} · 可用 ${fmtUsd(acc.availableBalance)} · 已用保证金 ${fmtUsd(acc.marginUsed)} (${marginPct.toFixed(1)}%) · 浮盈 ${acc.unrealizedPnl >= 0 ? '+' : ''}${acc.unrealizedPnl.toFixed(2)}U · 持仓/挂单 ${acc.positionCount}/${ctx.config.riskControl.maxPositions}${costText}${idleText}`,
    `- 同向相关性风险占用：多头 ${dirRisk.longRiskPercent.toFixed(2)}%/${maxDirPct.toFixed(1)}%${dirRisk.hasLongMajor ? '(含主流·新同向山寨半风险)' : ''} · 空头 ${dirRisk.shortRiskPercent.toFixed(2)}%/${maxDirPct.toFixed(1)}%${dirRisk.hasShortMajor ? '(含主流·新同向山寨半风险)' : ''}`,
  ];

  if (ctx.btcBenchmarkLine) {
    parts.push(`- 市场基准：${ctx.btcBenchmarkLine}`);
  }

  if (ctx.radarLeaderboard.length > 0) {
    const board = ctx.radarLeaderboard
      .slice(0, 10)
      .map((c) => `${c.symbol}:${c.score}(${c.bias === 'long' ? '多' : c.bias === 'short' ? '空' : '中'})`)
      .join(' · ');
    parts.push(`- 全市场 AI500 雷达榜 Top${Math.min(10, ctx.radarLeaderboard.length)}：${board}`);
  }

  parts.push('', renderPositionsSection(ctx));

  if (dossiers.length > 0) {
    const sizingCtx = {
      equity: acc.equity,
      riskPerTradePercent: ctx.config.riskControl.riskPerTradePercent,
      minPositionSize: ctx.config.riskControl.marginBasedLimit ? 0 : ctx.config.riskControl.minPositionSize,
      btcEthMaxLeverage: ctx.config.riskControl.btcEthMaxLeverage,
      altcoinMaxLeverage: ctx.config.riskControl.altcoinMaxLeverage,
    };
    parts.push(
      '',
      `# 深度展开标的（共 ${dossiers.length} 个：持仓 + AI500 Top 精选）`,
      ...dossiers.map((d) => renderDossierBlock(d, bars, sizingCtx, ctx.calibration)),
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
 * 构建 `ai_managed` 2.0 完整提示词套件，通过逐级压缩保证 `userPrompt.length <= 30,000`。
 */
export function buildManagedPrompts(ctx: ManagedPromptContext): ManagedPromptBundle {
  const systemPrompt = buildManagedSystemPrompt(ctx);
  let stablePrompt = renderStableSection(ctx);

  const levels: Array<{
    maxNonHeld: number;
    bars: { '4h': number; '15m': number; '1m': number };
  }> = [
    { maxNonHeld: 5, bars: { '4h': MANAGED_KLINE_BARS, '15m': MANAGED_KLINE_BARS, '1m': MANAGED_KLINE_BARS } },
    { maxNonHeld: 4, bars: { '4h': 24, '15m': 24, '1m': 20 } },
    { maxNonHeld: 3, bars: { '4h': 20, '15m': 20, '1m': 15 } },
    { maxNonHeld: 3, bars: { '4h': 12, '15m': 12, '1m': 10 } },
    { maxNonHeld: 2, bars: { '4h': 6, '15m': 6, '1m': 0 } },
  ];

  let chosenVolatile = '';
  let chosenDossiers: ManagedSymbolDossier[] = [];
  let chosenBars = levels[0]!.bars;
  let chosenLevel = 0;

  for (let i = 0; i < levels.length; i += 1) {
    const lv = levels[i]!;
    const held = ctx.dossiers.filter((d) => d.isHeld);
    const nonHeld = ctx.dossiers.filter((d) => !d.isHeld).slice(0, lv.maxNonHeld);
    const selected = [...held, ...nonHeld];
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

  return {
    systemPrompt,
    stablePrompt,
    volatilePrompt: chosenVolatile,
    userPrompt,
    stats: {
      userChars: userPrompt.length,
      systemChars: systemPrompt.length,
      expandedSymbols: chosenDossiers.length,
      barsPerTf: chosenBars,
      compactionLevel: chosenLevel,
    },
  };
}
