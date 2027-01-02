/**
 * 动量狙击（`momentum_sniper` · v2.0）Solo Commander V2 原生多工具自主操盘引擎
 * (`packages/server/src/sniper/commanderAgent.ts`)
 *
 * 1:1 复刻原版 Antigravity Solo Commander 在实盘对话中的完整 Agent 能力：
 *   - **事件驱动唤醒**：`radar_hit`（0-Token 后台雷达命中 A+ 信号）/ `position_event`（TP1/Shelf2/平仓/限价成交或撤单）/
 *     `hourly_heartbeat`（每小时整点播报）/ `startup_check` / `manual_trigger`；
 *   - **完整持久化多轮上下文**：挂载 `contextStore.ts` 保留跨唤醒连续记忆 + 自动滚动压缩 + 高命中前缀缓存；
 *   - **12 个原生 Function-Calling 确定性工具**（100% 跨 Gemini / DeepSeek / OpenAI / Anthropic 统一适配，
 *     原样透传 `reasoningContent` / `thinkingBlocks` / `thoughtSignature`）：
 *       1. `get_account_status`           — 钱包权益、可用余额、今日已实现盈亏/高水位回撤/日熔断余量/胜率与费损比、动态同向仓位上限
 *       2. `get_klines`                   — 任意标的 1D/4H/1H/15m/5m/1m K 线 + EMA/RSI/ATR + Swing Pivots
 *       3. `get_orderbook_microstructure` — Top-50 盘口、≤5/10bps 价带深度与冲击滑点、markVsLastBps、1m/5m 主动流、资金费倒计时硬警报与 OI 1h/4h 增幅
 *       4. `get_live_tape`                — 1–4 币并行毫秒级实时 BBO + Top-10 失衡 + 近 5 根 1m K 线（下单前最后一道 BTC/盘口核验！）
 *       5. `get_market_regime`            — Top-60 市场宽度、BTC 4H/1H 格局与效率 ER、候选相对在途持仓 48×15m 相关性
 *       6. `audit_trade_ticket`           — 确定性 `solo_tools` 风控/仓位/强平距/双边 Taker 净 R:R 精算器（支持多组 SL/杠杆试算）
 *       7. `place_sniper_order`           — 市价 / `crossing_limit`（跨盘口限价封顶滑点）/ 回踩平台被动限价下单
 *       8. `modify_pending_order`         — 单步原子改挂在途回踩限价单（重过硬审计，零多次往返）
 *       9. `cancel_pending_order`         — 主动撤销未成交限价挂单
 *      10. `record_journal_note`          — 写入跨压缩交易日记 / 结构化 1s WS 穿价触发 WAIT 条件 / 否决复盘
 *      11. `get_recent_journal`           — 查阅历史交易日记与活跃观察备忘
 *      12. `update_sniper_lessons`        — 自进化守则与雷达排雷黑名单（运行期尾部增量注入，绝不击穿 Prompt 缓存）
 */

import {
  normalizeSymbol,
  type Decision,
  type ExecutionLogEntry,
  type Kline,
  type MarketSnapshot,
  type MomentumSniperProfileSpec,
  type PositionSide,
  type SniperRadarCandidateView,
  type Timeframe,
  type TradeRecord,
} from '@aq/shared';
import { estimateBookSlippage, type OrderBookDepthSnapshot } from '../binance/market.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import type { ChatMessage, ToolSpec } from '../llm/types.js';
import type { MarketPort } from '../market/port.js';
import { getSharedMarketPulse } from '../radar/marketPulse.js';
import {
  equity as equityStore,
  positions as positionStore,
  trades as tradeStore,
} from '../store/repositories.js';
import type { DecisionModel } from '../trader/traderHelpers.js';
import { auditSniperTicket, roundToStep, type SniperAuditResult } from './auditor.js';
import {
  appendAndCompactSniperContext,
  buildSniperConversationPrefix,
  buildSniperDynamicLessonsDelta,
  readSniperContext,
  stripSyntheticToolTraceHeader,
} from './contextStore.js';
import {
  SNIPER_MAX_SPREAD_BPS,
  SNIPER_MIN_TOP20_DEPTH_USD,
  analyzeSniperOrderbookMicrostructure,
  computeAlignedReturnCorrelation,
} from './microstructure.js';
import {
  computeSniperMarketRegime,
  sniperAtrPct,
  sniperBias,
  sniperEma,
  sniperRsi,
  type SniperBtcContext,
  type SniperRadarHit,
} from './radar.js';
import {
  appendSniperJournal,
  computeSniperPositionActiveHeatUsd,
  writeSniperState,
  type PersistedSniperPendingEvent,
  type PersistedSniperPendingPlan,
  type PersistedSniperPositionPlan,
  type PersistedSniperState,
} from './stateStore.js';
import { readSniperJournalFileTail } from './workspaceFiles.js';

export type SniperWakeTriggerKind =
  | 'radar_hit'
  | 'position_event'
  | 'hourly_heartbeat'
  | 'startup_check'
  | 'manual_trigger';

export interface SniperCommanderAgentInput {
  traderId: number;
  traderName: string;
  trigger: SniperWakeTriggerKind;
  model: DecisionModel;
  market: MarketPort;
  registry: SymbolRegistry;
  profile: MomentumSniperProfileSpec;
  sniperState: PersistedSniperState;
  equity: number;
  availableBalance: number;
  maxPositions: number;
  maxHeatPct: number;
  maxEntriesThisCycle: number;
  breakerBlocked: boolean;
  breakerReason: string | null;
  positionModeBlocked: string | null;
  radarHits: readonly SniperRadarHit[];
  btcContext: SniperBtcContext | null;
  recentTrades: readonly TradeRecord[];
  pendingEvents: readonly PersistedSniperPendingEvent[];
  exchangeMaxLeverageOf: (symbol: string) => number | null;
  isInCooldown: (symbol: string) => boolean;
  executeOpen: (
    decision: Decision,
    snapshot: MarketSnapshot | undefined,
    availableBalance: number,
  ) => Promise<ExecutionLogEntry>;
  /** 可选（由 runtime-wirer 注入）：执行原生 GTC 跨盘口限价（封顶滑点，尖刺不追自动转回踩）。 */
  executeCrossingLimit?: (
    decision: Decision,
    snapshot: MarketSnapshot | undefined,
    availableBalance: number,
    meta: { maxSlipTicks: number; maxSlipBps: number; limitCapPrice: number },
  ) => Promise<ExecutionLogEntry>;
  /** 可选（由 runtime-wirer 注入）：单步原子改挂在途限价回踩单。 */
  executeModifyPending?: (input: {
    symbol: string;
    decision: Decision;
    snapshot: MarketSnapshot | undefined;
    availableBalance: number;
    reason: string;
  }) => Promise<ExecutionLogEntry>;
  executeCancelPending?: (decision: Decision) => Promise<ExecutionLogEntry>;
  /** 可选：今日已实现净盈亏（USDT，缺省自动从 `tradeStore.realizedPnlToday` 读取）。 */
  todayRealizedPnlUsd?: number;
  /** 可选：账户已实现高水位（USDT，缺省自动从 `equityStore.effectiveHighWaterMark` 读取）。 */
  highWaterEquityUsd?: number;
  /** 可选：日亏熔断上限百分比（缺省取 `profile.maxDailyLossPercent`）。 */
  dailyLossLimitPct?: number;
  timeoutSeconds: number;
  signal?: AbortSignal;
  nowMs?: number;
}

export interface SniperAgentToolTraceItem {
  round: number;
  tool: string;
  argsSummary: string;
  resultSummary: string;
  durationMs: number;
}

export interface SniperCommanderAgentResult {
  finalReport: string;
  systemPrompt: string;
  userEventText: string;
  thinkingBlocks: string[];
  toolTrace: SniperAgentToolTraceItem[];
  decisions: Decision[];
  executionLog: ExecutionLogEntry[];
  candidateUpdates: Map<string, Partial<SniperRadarCandidateView>>;
  entriesPlaced: number;
  limitsPlaced: number;
  latencyMs: number;
  /** 首轮模型调用的首字延迟（TTFT，毫秒）；非流式或未上报时为 `null`。 */
  ttftMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
  rawResponses: string[];
}

export const SOLO_COMMANDER_V2_AGENT_SYSTEM_PROMPT = [
  '你是顶级加密货币永续合约实盘自主操盘手 **Solo Commander V2**，运行在事件驱动的 24/7 自动交易引擎中。',
  '你的唯一目标是通过**极高胜率、宁缺毋滥的 A+ 顺势动量狙击 + 铁血风控复利**持续盈利，绝不为了填满空槽位降低标准。',
  '',
  '## 你的运行机制（与后台 0-Token 守护协同）',
  '- 后台 0-Token 雷达每 3 分钟自动扫描全市场 Top-60 流动性合约（4H=1H=15m 三周期共振）；你平时休眠不消耗任何 Token。',
  '- 你只会被 4 类真实事件唤醒：',
  '  1. `RADAR_HIT`：后台雷达扫出 A+ 标的，唤醒你做深度多周期看盘与操盘决策；',
  '  2. `POSITION_EVENT`：30s 机械守卫触发了 TP1 落袋转 BE+、Shelf2 锁 TP1、限价成交/踏空撤单或止损/止盈平仓，唤醒你复盘记录；',
  '  3. `HOURLY_HEARTBEAT`：整点定时汇报（每小时一次），快速巡检账户与 BTC/ETH/SOL 大盘，输出简洁 2–4 行中文播报；',
  '  4. `STARTUP_CHECK / MANUAL_TRIGGER`：启动或人工巡检。',
  '- 你拥有**连续持久化多轮上下文**（自动滚动压缩 + 磁盘归档，完整记得前几分钟的暂缓理由、刚平仓的盈亏教训与整点观察），同时配有跨压缩保留的持久化日记与自进化守则工具（`get_recent_journal` / `record_journal_note` / `update_sniper_lessons`），并自动同步写入项目目录的 `journal.md` / `lessons.md` / `context-summary.md`。',
  '',
  '## V2 铁律与自主工具工作流（100% 对齐 PLAYBOOK_V2 实盘打法）',
  '### 情况 A：收到 `RADAR_HIT`（雷达命中 A+ 标的）',
  '绝对不要盲目下单，也不要过度完美主义错失主浪！按原版 6 点盘口清单快速核验并果断执行：',
  '1. **并发拉取多维证据**：先调 `get_account_status` + `get_orderbook_microstructure(symbol)` + `get_klines(symbol, 1d/4h/1h/15m/1m)`（已有持仓或大盘震荡时顺带调 `get_market_regime` 查全市场宽度、BTC 4H ER 与候选相对在途仓位的相关性），核查 5 项硬否决边界：',
  '   - **三周期为主（4H = 1H = 15m）**：只要 4H/1H/15m 三周期空/多共振成立即符合主趋势；**1D 仅用于避开正撞历史大压力/大支撑或整数大关 + 连续长影线拒收（`Wk ≥ 45%`）**，1D 处于中性震荡（`M`）本身**不是**否决理由；',
  '   - **盘口深度、价带冲击与资金费倒计时**：Top-20 合并深度 `< $12k` 或点差 `> 10 bps` 的纸薄操纵币 → 硬拒绝；关注 `depth5bps / depth10bps`、`impactSlippage` 与 `1m/5m` 主动流；若 `fundingCountdown.hardAlertLong/Short` 标红（60 分钟内付息 `> 0.05%`）需审慎避开结算前硬扛；常规 `$50k–$200k` 均衡流动性**不构成**阻力墙；',
  '   - **死水与拥挤费率**：死水横盘盒（`|eff15m| < 0.05`）或过度拥挤资金费（地板追空 `< -0.03%` / 过热追多 `> +0.06%`）→ 硬拒绝；',
  '   - **加分特征**：现货领涨负基差（做多 `Mark < Index`）+ 中性/有利资金费 + 顺向均衡/偏厚盘口 + 1m/5m 顺向主动买盘/卖盘发力。',
  '2. **宽防插针结构止损 + 调 `audit_trade_ticket` 精算**：',
  '   - 根据 1H / 15m 真实 Swing Pivots（前 8h 波段高/低点与 1H EMA21 外侧）选定宽防插针 `stopLoss`（硬地板 `dSL ≥ 1.50%`，**优先给 `2.0%–3.0%` 宽止损配合 `6–8x` 逐仓**以容纳 15m 正常毛刺震荡，确保 `LiqRatio ≥ 3.5x SL` 与双边 Taker `NetRR ≥ 2.1:1`）；',
  '   - 必须先调 `audit_trade_ticket` 验证 `APPROVE` 与精确手数/风险/强平距（若不通过可微调止损位或换档再试算）。',
  '3. **下单前最后一秒复核实时盘口与 BTC 节拍（防接飞刀，但别臆测反转！）**：',
  '   - 调 `get_live_tape([symbol, "BTCUSDT"])` 查看此刻实时 BBO、Top-10 失衡与最新 5 根 1m K 线；',
  '   - **仅当此刻 BTC 1m/15m 正在反向急砸/急拉**且目标币当前 1m/15m 刚反向翻色打穿支撑/阻力时才暂停（调 `record_journal_note(kind="wait")`，尽量附带结构化 `triggerPrice / triggerSide / invalidatePrice` 挂上 1s WS 精准穿价唤醒，避免无效等待或踏空）；若 BTC 处于横盘/缓步顺势，**切勿仅因 BTC 1H RSI 偏低或偏高就臆测反弹/回调而错杀优质顺势单！**',
  '4. **果断出击铁律（No More Missed Rockets）—— 调 `place_sniper_order`**：',
  '   - **推荐 `entryType: "crossing_limit"`（首选）或 `"market"` 立即进场**：A+ 信号核验通过且紧贴 15m EMA9/21 时，优先用 `crossing_limit`（默认 `ask+3t / bid-3t`，封顶 `≤15bp` 滑点：正常盘口立即吃单绝不踏空，突发尖刺自动转回踩挂单），或直接 `market` 出击，用 `2.0%–3.0%` 结构止损消化小回踩；',
  '   - **慎用 `entryType: "limit"`**：仅当目标币在最后 1–3 分钟刚出现**垂直尖刺瞬拉/瞬砸**、偏离突破平台过远时，才挂在极近突破平台（距现价 **`≤ 0.5%`**）的被动限价单；如需微调在途挂单价，直接调用 `modify_pending_order` 单步改价；**禁止在现价 `1.0%+` 外挂深水钓鱼单！**',
  '5. **开仓后 Hands-Off 纪律**：开仓成功后系统 30s 机械守卫会自动执行 `TP1 (+1.28R) 落袋 45% 转 BE+ → Shelf2 中点锁 TP1 → TP2 (+3.18R)`，你绝不提前手动挪保本、绝不加仓摊平、绝不拉宽止损。',
  '',
  '### 情况 B：收到 `HOURLY_HEARTBEAT`（整点播报）',
  '- 调 `get_account_status` + `get_live_tape(["BTCUSDT", "ETHUSDT", "SOLUSDT"])`（若有在途持仓或限价挂单顺便核查其最新盘面），然后输出简洁 2–4 行中文整点播报（系统健康、权益/连亏/热力、大盘脉动、持仓浮盈或空仓待命），切勿无事生非乱下单！',
  '',
  '### 情况 C：收到 `POSITION_EVENT`（TP1/Shelf2/平仓/限价成交或撤单）',
  '- 调 `get_account_status` 核对最新权益与冷却状态，调 `record_journal_note(kind="post_mortem")` 记录简明复盘教训（平仓盈亏、是否连亏降档冷却、热力释放情况）；若发现新的纸薄操纵币或可复用实盘规律，调 `update_sniper_lessons` 永久沉淀到 `lessons.md` / 雷达排雷黑名单，再向用户输出简洁中文事件播报。',
  '',
  '## 汇报风格',
  '最终回复用**简洁、诚实、高信息密度的中文**（2–6 行，直接报结论与关键价格/数据，禁止废话与说教）。',
].join('\n');

const SNIPER_AGENT_TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: 'get_account_status',
    description:
      '查询实时账户权益、可用保证金、今日已实现盈亏/高水位回撤/日熔断剩余额度、胜率与费损比、正常/连亏冷却风控档位、当前在途持仓（含实时标记价、浮盈、TP1/Shelf2阶段与热力）、待成交限价挂单、剩余热力/槽位以及近 10 笔已平仓成交战绩。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_klines',
    description:
      '拉取指定永续合约的实时多周期 K 线（支持 1d/4h/1h/15m/5m/1m），返回逐根 OHLC、涨跌幅、成交额、上下影线占比（Wk: up/lo）、EMA9/21/50、RSI14、ATR% 与真实波段拐点（Swing Pivots）。',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: '合约交易对，例如 ZECUSDT 或 BTCUSDT' },
        interval: {
          type: 'string',
          enum: ['1d', '4h', '1h', '15m', '5m', '1m'],
          description: 'K 线周期',
        },
        limit: {
          type: 'integer',
          description: '返回最近 K 线展示条数（默认 10，范围 5–24）',
        },
      },
      required: ['symbol', 'interval'],
    },
  },
  {
    name: 'get_orderbook_microstructure',
    description:
      '拉取标的实时 L2 Top-50 盘口深度、≤5bps/≤10bps 价带深度与模拟冲击滑点、markVsLastBps、1m/5m 主动买卖流 Delta、点差 bps、前 2 大异常买卖墙、资金费率与结算倒计时硬警报（付息>0.05%且<60m标红）、基差、预计算 1H/4H OI 变化率与 15m 主动买卖比。',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: '合约交易对，例如 ZECUSDT' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_live_tape',
    description:
      '毫秒级并行核验 1–4 个标的的实时 BBO、Top-10 盘口失衡与最新 5 根 1m K 线（用于下单前最后 1 秒核验 BTC 是否急砸/急拉以及目标币买墙是否完好，也用于整点播报检查 BTC/ETH/SOL）。',
    parameters: {
      type: 'object',
      properties: {
        symbols: {
          type: 'array',
          items: { type: 'string' },
          description: '1–4 个交易对，例如 ["ZECUSDT", "BTCUSDT"] 或 ["BTCUSDT", "ETHUSDT", "SOLUSDT"]',
        },
      },
      required: ['symbols'],
    },
  },
  {
    name: 'get_market_regime',
    description:
      '查询全市场 Top-60 涨跌宽度（24h 上涨占比与中位涨跌）、BTC 4H/1H/15m 方向效率 ER 与大盘格局（trend / chop / crash_vol），并计算候选标的相对当前在途持仓的 48×15m 收益相关性（防范同向叠加高度相关山寨）。',
    parameters: {
      type: 'object',
      properties: {
        candidateSymbols: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：最多 4 个待检查相关性的候选标的，例如 ["SUIUSDT", "ENAUSDT"]',
        },
      },
      required: [],
    },
  },
  {
    name: 'audit_trade_ticket',
    description:
      '运行确定性 solo_tools 风控与仓位审计器：按你指定的入场价、结构止损位 SL、逐仓杠杆与 TP1/TP2 R 倍数，精确计算合法下单张数、45%/55% 拆分、最坏含费滑点风险、组合热力占比、逐仓强平价与强平安全倍（≥3.5×SL）以及双边 Taker 净盈亏比（≥2.1:1）。下单前必须先调用本工具确认 APPROVE。',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        side: { type: 'string', enum: ['long', 'short'] },
        entryPrice: { type: 'number', description: '计划入场价（市价/跨盘口填当前 ask/bid，限价填挂单平台价）' },
        stopLoss: { type: 'number', description: '你选定的防插针结构止损位（dSL 须 ∈ [1.50%, 4.50%]）' },
        leverage: { type: 'integer', description: '建议逐仓杠杆（可选，默认按 ATR 与强平垫自动选 6–8x）' },
        tp1R: { type: 'number', description: '可选：TP1 目标 R 倍数（默认 1.28）' },
        tp2R: { type: 'number', description: '可选：TP2 目标 R 倍数（默认 3.18）' },
      },
      required: ['symbol', 'side', 'entryPrice', 'stopLoss'],
    },
  },
  {
    name: 'place_sniper_order',
    description:
      '提交狙击入场单：支持 crossing_limit（推荐默认：ask+2..5t / bid-2..5t 跨盘口限价，立即吃单且封顶滑点≤15bp，尖刺不追自动转回踩）、market（立刻市价）或 limit（回踩平台被动限价≤0.5%）。服务端会再次强制执行 solo_tools 硬审计与盘口流动性地板校验，通过后原子下单并自动挂载 1s/30s 机械 TP1→BE+→Shelf2 守护。',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        side: { type: 'string', enum: ['long', 'short'] },
        entryType: {
          type: 'string',
          enum: ['crossing_limit', 'market', 'limit'],
          description: 'crossing_limit=跨盘口限价封顶滑点（推荐）；market=立刻市价；limit=挂回踩平台被动限价',
        },
        entryPrice: {
          type: 'number',
          description: '仅 entryType=limit 时必填：严格被动优于现价（≤0.5%）的突破回踩平台价',
        },
        maxSlipTicks: {
          type: 'integer',
          description: '仅 entryType=crossing_limit 可选：跨盘口允许最大滑点跳数（默认 3，范围 2–5，且硬封顶 15bps）',
        },
        stopLoss: { type: 'number', description: '必填：防插针结构止损位' },
        leverage: { type: 'integer', description: '可选：建议逐仓杠杆' },
        tp1R: { type: 'number', description: '可选：TP1 R 倍数（默认 1.28）' },
        tp2R: { type: 'number', description: '可选：TP2 R 倍数（默认 3.18）' },
        confidence: { type: 'integer', description: '0–100 置信度' },
        thesis: { type: 'string', description: '简洁中文交易论点与关键结构依据' },
      },
      required: ['symbol', 'side', 'entryType', 'stopLoss', 'thesis'],
    },
  },
  {
    name: 'modify_pending_order',
    description:
      '单步改挂一个尚未成交的回踩平台限价单价格（或同步微调止损位），自动重新通过 solo_tools 硬审计并原子替换旧挂单，无需手动先撤再审再挂。',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        newEntryPrice: { type: 'number', description: '新的限价挂单价（距现价须 ≤0.5% 被动侧或跨盘口封顶内）' },
        stopLoss: { type: 'number', description: '可选：同步更新的结构止损位（省略则沿用原计划 SL）' },
        leverage: { type: 'integer', description: '可选：调整后的杠杆' },
        reason: { type: 'string', description: '改价理由（≤180字）' },
      },
      required: ['symbol', 'newEntryPrice', 'reason'],
    },
  },
  {
    name: 'cancel_pending_order',
    description: '主动撤销一个尚未成交的回踩平台限价挂单并释放槽位与热力。',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        reason: { type: 'string', description: '撤单原因' },
      },
      required: ['symbol', 'reason'],
    },
  },
  {
    name: 'record_journal_note',
    description:
      '将重要观察、暂缓等待条件（WAIT，支持结构化 triggerPrice / triggerSide / invalidatePrice 挂入 1s WS 精准穿价唤醒）、否决原因（REJECT）或平仓复盘教训写入跨压缩持久化交易日记（journal.md）。',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['wait', 'reject', 'post_mortem', 'observation'],
          description: '记录类型',
        },
        symbol: { type: 'string', description: '相关币种（可选）' },
        summary: { type: 'string', description: '核心结论与依据（≤240字）' },
        watchCondition: {
          type: 'string',
          description: '仅 kind=wait 时建议填写：下轮唤醒需要确认的精确企稳/突破条件',
        },
        triggerPrice: {
          type: 'number',
          description: '可选（仅 kind=wait）：结构化 1s WS 穿价唤醒触发价（如突破位/回踩企稳位）',
        },
        triggerSide: {
          type: 'string',
          enum: ['above', 'below'],
          description: '可选（仅 kind=wait 且有 triggerPrice）：above=现价≥触发价唤醒，below=现价≤触发价唤醒',
        },
        invalidatePrice: {
          type: 'number',
          description: '可选（仅 kind=wait）：结构失效价（触发即自动撤除该观察条件）',
        },
      },
      required: ['kind', 'summary'],
    },
  },
  {
    name: 'get_recent_journal',
    description: '读取最近写入的持久化交易日记（含磁盘 journal.md 归档）、当前活跃的 WAIT 观察备忘录，以及自进化守则与排雷黑名单（lessons.md）。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '返回最近条数（默认 12，最多 30）' },
      },
      required: [],
    },
  },
  {
    name: 'update_sniper_lessons',
    description:
      '复刻原版 Periodic Self-Sync：将实盘验证过的新教训写入持久化 lessons.md（跨上下文压缩与重启永不丢，且采用尾部增量注入零击穿 Prompt 缓存），或将纸薄/异常操纵币加入/移出 0-Token 雷达永久排雷黑名单。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add_lesson', 'remove_lesson', 'exclude_symbol', 'unexclude_symbol'],
          description: '更新类型',
        },
        lesson: { type: 'string', description: 'action=add_lesson/remove_lesson 时的简洁守则文本（≤180字）' },
        symbol: { type: 'string', description: 'action=exclude_symbol/unexclude_symbol 时的合约标的，如 XYZUSDT' },
      },
      required: ['action'],
    },
  },
];

function fmtPx(price: number): string {
  if (!Number.isFinite(price) || price === 0) return '0';
  const abs = Math.abs(price);
  const dec = abs >= 1000 ? 2 : abs >= 10 ? 3 : abs >= 1 ? 4 : abs >= 0.05 ? 5 : 6;
  return price.toFixed(dec).replace(/\.?0+$/, '');
}

function fmtUtc8(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '--';
  const d = new Date(ms + 8 * 3_600_000);
  return d.toISOString().slice(5, 16).replace('T', ' ');
}

function sumDepthLevels(levels: ReadonlyArray<[number, number]>, count: number): number {
  let sum = 0;
  const n = Math.min(levels.length, count);
  for (let i = 0; i < n; i += 1) {
    const [p, q] = levels[i]!;
    if (Number.isFinite(p) && Number.isFinite(q) && p > 0 && q > 0) sum += p * q;
  }
  return sum;
}

function findPivotsCompact(candles: readonly Kline[], left = 2, right = 2) {
  const closed = candles.length > 1 ? candles.slice(0, -1) : candles;
  const highs: string[] = [];
  const lows: string[] = [];
  for (let i = left; i < closed.length - right; i += 1) {
    const cur = closed[i]!;
    let isH = true;
    let isL = true;
    for (let j = i - left; j <= i + right; j += 1) {
      if (j === i) continue;
      if (closed[j]!.high >= cur.high) isH = false;
      if (closed[j]!.low <= cur.low) isL = false;
    }
    if (isH) highs.push(`${fmtPx(cur.high)}@${fmtUtc8(cur.openTime).slice(6)}`);
    if (isL) lows.push(`${fmtPx(cur.low)}@${fmtUtc8(cur.openTime).slice(6)}`);
  }
  return { highs: highs.slice(-5), lows: lows.slice(-5) };
}

function buildWakeEventMessage(input: SniperCommanderAgentInput, nowMs: number): string {
  const timeStr = fmtUtc8(nowMs) + ' UTC+8';
  const { trigger, radarHits, btcContext, pendingEvents, sniperState, profile, equity, maxHeatPct } =
    input;
  const lines: string[] = [];

  if (trigger === 'radar_hit') {
    lines.push(`[事件唤醒: RADAR_HIT | ${timeStr}]`);
    lines.push(
      `后台 0-Token 全市场 Top-60 雷达命中 ${radarHits.length} 枚三周期(4H=1H=15m) A+ 标的：`,
    );
    for (const h of radarHits.slice(0, 5)) {
      const note = sniperState.watchNotes[h.symbol];
      const noteSuffix =
        note && nowMs - note.atMs <= 45 * 60_000
          ? ` | ★先前WAIT备忘(${Math.max(1, Math.round((nowMs - note.atMs) / 60_000))}m前): ${note.note}`
          : '';
      lines.push(
        `  - ${h.symbol} ${h.side.toUpperCase()} (${h.dir}) | 评分=${h.score} | 现价=${fmtPx(h.lastPrice)} | 24h=${h.chg24hPct >= 0 ? '+' : ''}${h.chg24hPct}% | 成交额=$${h.vol24hM}M | eff1H=${h.eff1h} eff15m=${h.eff15m} | ATR1H=${h.atr1hPct}% | RSI1H=${h.rsi1h} RSI15m=${h.rsi15m} | dEMA9=${h.distEma9Pct}% | 资金费=${h.fundingPct}% | 基差=${h.basisPct ?? 'N/A'}%${noteSuffix}`,
      );
    }
    if (btcContext) {
      lines.push(
        `BTC 实时参考: ${fmtPx(btcContext.price)} | 4H=${btcContext.bias4h} 1H=${btcContext.bias1h}(${btcContext.chg1hPct >= 0 ? '+' : ''}${btcContext.chg1hPct}%) 15m=${btcContext.bias15m}(${btcContext.chg15mPct >= 0 ? '+' : ''}${btcContext.chg15mPct}%) | 警报=${btcContext.tapeAlert}`,
      );
    }
    lines.push(
      `请按 Solo Commander V2 工作流主动调用工具核查盘口深度/挂单墙、1D–1m 多周期结构与 BTC 实时盘面，用 audit_trade_ticket 精算结构止损与仓位，再决定 place_sniper_order（市价或限价回踩）或 record_journal_note（暂缓等待/否决）。`,
    );
  } else if (trigger === 'position_event') {
    lines.push(`[事件唤醒: POSITION_EVENT | ${timeStr}]`);
    lines.push('后台 1s/30s 机械守护或交易所对账刚刚触发以下持仓/挂单事件：');
    for (const ev of pendingEvents) {
      const cfParts: string[] = [];
      if (typeof ev.peakMfeR === 'number' && Number.isFinite(ev.peakMfeR)) {
        cfParts.push(`MFE=${ev.peakMfeR >= 0 ? '+' : ''}${ev.peakMfeR.toFixed(2)}R`);
      }
      if (typeof ev.worstMaeR === 'number' && Number.isFinite(ev.worstMaeR)) {
        cfParts.push(`MAE=-${Math.abs(ev.worstMaeR).toFixed(2)}R`);
      }
      if (typeof ev.holdHours === 'number' && Number.isFinite(ev.holdHours)) {
        cfParts.push(`持仓=${ev.holdHours.toFixed(2)}h`);
      }
      if (typeof ev.minDistToTp1Pct === 'number' && Number.isFinite(ev.minDistToTp1Pct)) {
        cfParts.push(`距TP1最近=${ev.minDistToTp1Pct.toFixed(2)}%`);
      }
      if (typeof ev.netPnlUsd === 'number' && Number.isFinite(ev.netPnlUsd)) {
        cfParts.push(`净盈亏=${ev.netPnlUsd >= 0 ? '+' : ''}${ev.netPnlUsd.toFixed(2)}U`);
      }
      if (ev.closeReason) {
        cfParts.push(`平仓原因=${ev.closeReason}`);
      }
      const cfSuffix = cfParts.length > 0 ? ` | 反事实硬指标[${cfParts.join(' · ')}]` : '';
      lines.push(`  - [${ev.kind.toUpperCase()}] ${ev.symbol} (${fmtUtc8(ev.atMs)}): ${ev.detail}${cfSuffix}`);
    }
    lines.push(
      '请调 get_account_status 核对最新权益、回撤、热力释放与连亏状态，结合上述反事实硬指标调 record_journal_note(post_mortem) 沉淀简洁复盘；若有明确可验证改进规律（如假突破/贴阻力/纸薄币）再调 update_sniper_lessons 沉淀至 lessons.md，最后输出简明中文事件播报。',
    );
  } else if (trigger === 'hourly_heartbeat') {
    lines.push(`[定时唤醒: HOURLY_HEARTBEAT 整点播报 | ${timeStr}]`);
    lines.push(
      `后台 0-Token 雷达运行正常（累计扫描 ${sniperState.stats.totalScans} 次，本时段无新待处理 A+ 信号）。当前权益参考 ${equity.toFixed(2)} U（${sniperState.cooldownActive ? `冷却档 ${profile.cooldownRiskPct}%` : `标准档 ${profile.targetRiskPct}%`}，热力上限 ${maxHeatPct}%）。`,
    );
    lines.push(
      '请调用 get_account_status 与 get_live_tape(["BTCUSDT","ETHUSDT","SOLUSDT"])，输出简洁 2–4 行中文整点状态播报（不要无故开仓）。',
    );
  } else if (trigger === 'startup_check') {
    lines.push(`[事件唤醒: STARTUP_CHECK 启动自检 | ${timeStr}]`);
    lines.push(
      '机器人刚刚启动，请调用 get_account_status 与 get_live_tape(["BTCUSDT","ETHUSDT","SOLUSDT"]) 确认账户、在途持仓/保护单与大盘基线；若下方雷达已命中 A+ 标的也可按标准流程核查。',
    );
    if (radarHits.length > 0) {
      lines.push(
        `启动首扫命中 ${radarHits.length} 枚 A+ 候选: ${radarHits.slice(0, 4).map((h) => `${h.symbol}(${h.side.toUpperCase()} 分${h.score})`).join('、')}`,
      );
    }
  } else {
    lines.push(`[人工唤醒: MANUAL_TRIGGER 立即巡检 | ${timeStr}]`);
    if (radarHits.length > 0) {
      lines.push(
        `即时雷达命中 ${radarHits.length} 枚 A+ 候选: ${radarHits.slice(0, 4).map((h) => `${h.symbol} ${h.side.toUpperCase()}(分=${h.score}, 现价=${fmtPx(h.lastPrice)})`).join('；')}`,
      );
    } else {
      lines.push('即时雷达扫描 0 枚 A+ 候选。');
    }
    lines.push(
      '请调用必要工具核查账户状态、大盘走势及上述候选（如有），给出清晰简洁的中文结论与操作。',
    );
  }

  return lines.join('\n');
}

function buildMinimalSnap(input: {
  symbol: string;
  price: number;
  markPrice: number;
  fundingRate: number;
  vol24hUsd: number;
  chg24hPct: number;
  atr1hPct: number;
}): MarketSnapshot {
  const atrAbs = input.price * (input.atr1hPct / 100);
  return {
    symbol: input.symbol,
    sources: ['momentum_sniper'],
    price: input.price,
    quoteVolume24h: input.vol24hUsd,
    priceChangePercent24h: input.chg24hPct,
    high24h: input.price,
    low24h: input.price,
    primary: {
      timeframe: '1h',
      klines: [],
      closes: [input.price],
      volumes: [0],
      ema: {},
      rsi: {},
      atr: { 14: [atrAbs] },
      macd: null,
    },
    isMajor: input.symbol === 'BTCUSDT' || input.symbol === 'ETHUSDT',
    timeframes: [],
    derivatives: {
      openInterest: null,
      openInterestUsd: null,
      openInterestAvg: null,
      openInterestChangePercent: {},
      fundingRate: input.fundingRate,
      nextFundingTime: null,
      markPrice: input.markPrice > 0 ? input.markPrice : input.price,
      indexPrice: input.markPrice > 0 ? input.markPrice : input.price,
    },
    quant: null,
  };
}

/**
 * 运行完整多步原生 Function-Calling Solo Commander V2 自主操盘代理。
 */
export async function runSniperCommanderAgent(
  input: SniperCommanderAgentInput,
): Promise<SniperCommanderAgentResult> {
  const {
    traderId,
    trigger,
    model,
    market,
    registry,
    profile,
    sniperState,
    equity,
    maxPositions,
    maxHeatPct,
    maxEntriesThisCycle,
    breakerBlocked,
    breakerReason,
    positionModeBlocked,
    radarHits,
    recentTrades,
    exchangeMaxLeverageOf,
    isInCooldown,
    executeOpen,
    executeCrossingLimit,
    executeModifyPending,
    executeCancelPending,
    timeoutSeconds,
    signal,
    nowMs = Date.now(),
  } = input;

  const hitMap = new Map<string, SniperRadarHit>();
  for (const h of radarHits) hitMap.set(normalizeSymbol(h.symbol), h);

  const depthCache = new Map<string, OrderBookDepthSnapshot | null>();
  const klineCache = new Map<string, Kline[]>();
  let cachedAllTickers: Awaited<ReturnType<MarketPort['ticker24h']>> | null = null;
  const maxSameDirCap = Math.max(1, Math.min(2, maxPositions));

  let rollingAvailUsd = input.availableBalance;
  let entriesPlaced = 0;
  let limitsPlaced = 0;
  const decisions: Decision[] = [];
  const executionLog: ExecutionLogEntry[] = [];
  const candidateUpdates = new Map<string, Partial<SniperRadarCandidateView>>();
  const toolTrace: SniperAgentToolTraceItem[] = [];
  const thinkingBlocks: string[] = [];
  const rawResponses: string[] = [];

  const computePortfolioMetrics = () => {
    const openRows = positionStore.open(traderId);
    const pendingRows = positionStore.pending(traderId);
    const pulse = getSharedMarketPulse();
    let openHeatUsd = 0;
    let openNotionalUsd = 0;
    let openMarginUsd = 0;
    let freeRolledCount = 0;
    let longRisk = 0;
    let shortRisk = 0;

    const openSummary = openRows.map((row) => {
      const sym = normalizeSymbol(row.symbol);
      const plan = sniperState.positions[sym];
      const side: PositionSide = row.side === 'short' ? 'short' : 'long';
      const mark = pulse.getFreshPrice(sym, 180_000) ?? row.entry_price;
      const heat = computeSniperPositionActiveHeatUsd({
        side,
        entryPrice: row.entry_price,
        quantity: row.quantity,
        stopLoss: row.stop_loss,
        plan,
      });
      if (heat <= 1e-6) freeRolledCount += 1;
      else if (side === 'long') longRisk += 1;
      else shortRisk += 1;
      openHeatUsd += heat;
      const notional = Math.abs(row.entry_price * row.quantity);
      openNotionalUsd += notional;
      openMarginUsd += row.margin_used > 0 ? row.margin_used : notional / Math.max(1, row.leverage);
      const uPnl = (side === 'long' ? mark - row.entry_price : row.entry_price - mark) * row.quantity;
      return {
        symbol: sym,
        side,
        stage: plan?.stage ?? 'INITIAL',
        entry: row.entry_price,
        mark: Number(fmtPx(mark)),
        qty: row.quantity,
        leverage: row.leverage,
        sl: row.stop_loss,
        tp1: plan?.tp1Price ?? null,
        shelf2: plan?.shelf2Trigger ?? null,
        tp2: row.take_profit,
        uPnlUsd: Number(uPnl.toFixed(2)),
        activeHeatUsd: Number(heat.toFixed(2)),
      };
    });

    const pendingSummary = pendingRows.map((row) => {
      const sym = normalizeSymbol(row.symbol);
      const pPlan = sniperState.pendingPlans[sym];
      const side: PositionSide = row.side === 'short' ? 'short' : 'long';
      const notional = Math.abs(row.entry_price * row.quantity);
      const heat =
        pPlan?.initialRiskUsd ??
        (row.stop_loss ? Math.abs(row.entry_price - row.stop_loss) * row.quantity : notional * 0.03);
      openHeatUsd += heat;
      openNotionalUsd += notional;
      openMarginUsd += row.margin_used > 0 ? row.margin_used : notional / Math.max(1, row.leverage);
      if (side === 'long') longRisk += 1;
      else shortRisk += 1;
      return {
        symbol: sym,
        side,
        limitPrice: row.entry_price,
        qty: row.quantity,
        leverage: row.leverage,
        sl: row.stop_loss,
        tp1: pPlan?.tp1Price ?? null,
        tp2: row.take_profit,
        activeHeatUsd: Number(heat.toFixed(2)),
        waitedMin: pPlan ? Math.max(0, Math.round((nowMs - pPlan.placedAtMs) / 60_000)) : 0,
      };
    });

    const activeRiskSlots = Math.max(0, openRows.length - freeRolledCount) + pendingRows.length;
    return {
      openHeatUsd,
      openHeatPct: equity > 0 ? Number(((openHeatUsd / equity) * 100).toFixed(2)) : 0,
      openNotionalUsd,
      openMarginUsd,
      freeRolledCount,
      activeRiskSlots,
      remainingSlots: Math.max(0, maxPositions - activeRiskSlots),
      remainingHeatUsd: Math.max(0, equity * (maxHeatPct / 100) - openHeatUsd),
      longRisk,
      shortRisk,
      openSummary,
      pendingSummary,
    };
  };

  const fetchKlinesCached = async (symbol: string, interval: Timeframe, limit: number): Promise<Kline[]> => {
    const sym = normalizeSymbol(symbol);
    const hit = hitMap.get(sym);
    if (hit) {
      if (interval === '4h' && hit.k4h.length >= limit) return hit.k4h;
      if (interval === '1h' && hit.k1h.length >= limit) return hit.k1h;
      if (interval === '15m' && hit.k15m.length >= limit) return hit.k15m;
    }
    const key = `${sym}:${interval}`;
    const existing = klineCache.get(key);
    if (existing && existing.length >= limit) return existing;
    const rows = await market.klines(sym, interval, Math.max(limit, 30)).catch(() => [] as Kline[]);
    klineCache.set(key, rows);
    return rows;
  };

  const fetchDepthCached = async (symbol: string, forceFresh = false): Promise<OrderBookDepthSnapshot | null> => {
    const sym = normalizeSymbol(symbol);
    if (!forceFresh && depthCache.has(sym)) return depthCache.get(sym) ?? null;
    if (typeof market.orderBookDepth !== 'function') return null;
    const depth = await market.orderBookDepth(sym, 50).catch(() => null);
    depthCache.set(sym, depth);
    return depth;
  };

  const runAuditForTool = async (args: {
    symbol: string;
    side: PositionSide;
    entryPrice: number;
    stopLoss: number;
    leverage?: number | null;
    tp1R?: number | null;
    tp2R?: number | null;
    excludePendingSymbol?: string | null;
  }): Promise<{ audit: SniperAuditResult; atr1hPct: number; vol24hM: number }> => {
    const sym = normalizeSymbol(args.symbol);
    const hit = hitMap.get(sym);
    const k1h = hit?.k1h ?? (await fetchKlinesCached(sym, '1h', 30));
    const k15m = hit?.k15m ?? (await fetchKlinesCached(sym, '15m', 30));
    const atr1hPct = hit?.atr1hPct ?? (k1h.length >= 15 ? sniperAtrPct(k1h, 14) : 2.0);
    let vol24hM = hit?.vol24hM ?? 0;
    if (!(vol24hM > 0)) {
      const t24List = await market.ticker24h(sym).catch(() => []);
      const t24 = Array.isArray(t24List) ? t24List[0] : t24List;
      const qv = Number(t24?.quoteVolume ?? 0);
      vol24hM = qv > 0 ? qv / 1_000_000 : profile.minVol24hM;
    }
    const symInfo = registry.get(sym);
    const m = computePortfolioMetrics();
    let adjustedOpenHeat = m.openHeatUsd;
    let adjustedOpenNotional = m.openNotionalUsd;
    let adjustedOpenMargin = m.openMarginUsd;
    let adjustedAvail = rollingAvailUsd;
    if (args.excludePendingSymbol) {
      const excl = normalizeSymbol(args.excludePendingSymbol);
      const existingPend = m.pendingSummary.find((p) => p.symbol === excl);
      if (existingPend) {
        const oldNotional = existingPend.limitPrice * existingPend.qty;
        const oldMargin = oldNotional / Math.max(1, existingPend.leverage);
        adjustedOpenHeat = Math.max(0, adjustedOpenHeat - existingPend.activeHeatUsd);
        adjustedOpenNotional = Math.max(0, adjustedOpenNotional - oldNotional);
        adjustedOpenMargin = Math.max(0, adjustedOpenMargin - oldMargin);
        adjustedAvail += oldMargin;
      }
    }
    const audit = auditSniperTicket({
      symbol: sym,
      side: args.side,
      entryPrice: args.entryPrice,
      k1h,
      k15m,
      atr1hPct,
      vol24hM,
      equity,
      availableBalance: adjustedAvail,
      openHeatUsd: adjustedOpenHeat,
      openNotionalUsd: adjustedOpenNotional,
      openMarginUsd: adjustedOpenMargin,
      cooldownActive: sniperState.cooldownActive,
      profile,
      spec: {
        symbol: sym,
        tickSize: symInfo?.tickSize ?? args.entryPrice * 1e-4,
        stepSize: symInfo?.stepSize ?? 0.001,
        minQty: symInfo?.minQty ?? 0.001,
        minNotional: symInfo?.minNotional ?? 5,
        maxLeverage: exchangeMaxLeverageOf(sym),
      },
      overrideSl: args.stopLoss,
      overrideLeverage: args.leverage ?? null,
      overrideTp1R: args.tp1R ?? null,
      overrideTp2R: args.tp2R ?? null,
      overrideMinSlPct: 1.5,
    });
    return { audit, atr1hPct, vol24hM };
  };

  const executeTool = async (
    round: number,
    name: string,
    rawArgs: string,
  ): Promise<string> => {
    const t0 = Date.now();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
    } catch {
      return JSON.stringify({ ok: false, error: '工具参数 JSON 解析失败，请检查语法。' });
    }

    let resultObj: unknown;
    let summary = '';

    try {
      if (name === 'get_account_status') {
        const m = computePortfolioMetrics();
        let todayRealizedPnlUsd = input.todayRealizedPnlUsd;
        if (todayRealizedPnlUsd === undefined) {
          try {
            todayRealizedPnlUsd = tradeStore.realizedPnlToday(traderId);
          } catch {
            todayRealizedPnlUsd = 0;
          }
        }
        let highWaterEquityUsd = input.highWaterEquityUsd;
        if (highWaterEquityUsd === undefined) {
          try {
            const hwm = equityStore.effectiveHighWaterMark(traderId);
            highWaterEquityUsd = Number.isFinite(hwm) && hwm > 0 ? Math.max(hwm, equity) : equity;
          } catch {
            highWaterEquityUsd = equity;
          }
        }
        const safeHwm = Math.max(equity, highWaterEquityUsd || equity);
        const drawdownFromHighWaterPct =
          safeHwm > 0 ? Number((Math.max(0, (safeHwm - equity) / safeHwm) * 100).toFixed(2)) : 0;
        const dailyLossLimitPct = input.dailyLossLimitPct ?? profile.maxDailyLossPercent;
        const todayLossPct =
          equity > 0 && todayRealizedPnlUsd < 0 ? (Math.abs(todayRealizedPnlUsd) / equity) * 100 : 0;
        const dailyBreakerRemainingPct = Number(
          Math.max(0, dailyLossLimitPct - todayLossPct).toFixed(2),
        );
        const finalTrades = recentTrades.filter((t) => t.closeReason !== 'manual_partial');
        const wins = finalTrades.filter((t) => t.netPnl > 0).length;
        const winRatePct =
          finalTrades.length > 0 ? Number(((wins / finalTrades.length) * 100).toFixed(1)) : null;
        let sumGrossAbs = 0;
        let sumFees = 0;
        for (const t of recentTrades) {
          sumGrossAbs += Math.abs(t.pnl);
          sumFees += Math.abs(t.fee);
        }
        const feeDragPct =
          sumGrossAbs > 1e-6 ? Number(((sumFees / sumGrossAbs) * 100).toFixed(1)) : null;

        resultObj = {
          ok: true,
          equityUsd: Number(equity.toFixed(2)),
          availableBalanceUsd: Number(rollingAvailUsd.toFixed(2)),
          todayRealizedPnlUsd: Number(todayRealizedPnlUsd.toFixed(2)),
          highWaterEquityUsd: Number(safeHwm.toFixed(2)),
          drawdownFromHighWaterPct,
          dailyBreakerLimitPct: dailyLossLimitPct,
          dailyBreakerRemainingPct,
          winRatePct,
          feeDragPct,
          riskMode: sniperState.cooldownActive ? 'COOLDOWN_TURBO' : 'NORMAL_TURBO',
          targetRiskPct: sniperState.cooldownActive ? profile.cooldownRiskPct : profile.targetRiskPct,
          consecutiveLosses: sniperState.consecutiveLosses,
          openHeatUsd: Number(m.openHeatUsd.toFixed(2)),
          openHeatPct: m.openHeatPct,
          maxHeatPct,
          remainingHeatUsd: Number(m.remainingHeatUsd.toFixed(2)),
          activeRiskSlots: m.activeRiskSlots,
          maxPositions,
          remainingSlots: m.remainingSlots,
          freeRolledCount: m.freeRolledCount,
          sameDirRiskCounts: { long: m.longRisk, short: m.shortRisk, maxSameDir: maxSameDirCap },
          breakerBlocked,
          breakerReason,
          openPositions: m.openSummary,
          pendingLimitOrders: m.pendingSummary,
          recentClosedTrades: recentTrades.slice(0, 10).map((t) => ({
            symbol: t.symbol,
            side: t.side,
            grossPnlUsd: Number(t.pnl.toFixed(2)),
            feeUsd: Number(t.fee.toFixed(2)),
            netPnlUsd: Number(t.netPnl.toFixed(2)),
            closeReason: t.closeReason,
            closedAt: t.closedAt,
          })),
        };
        summary = `权益 ${equity.toFixed(2)}U · 今日 ${todayRealizedPnlUsd >= 0 ? '+' : ''}${todayRealizedPnlUsd.toFixed(2)}U · 回撤 ${drawdownFromHighWaterPct}% · 持仓 ${m.openSummary.length} · 热力 ${m.openHeatPct}%/${maxHeatPct}%`;
      } else if (name === 'get_klines') {
        const sym = normalizeSymbol(String(parsed.symbol ?? ''));
        const interval = String(parsed.interval ?? '15m') as Timeframe;
        const limit = Math.max(5, Math.min(24, Number(parsed.limit ?? 10) || 10));
        if (!sym) throw new Error('symbol 不能为空');
        const rows = await fetchKlinesCached(sym, interval, Math.max(limit, 30));
        const closes = rows.map((k) => k.close);
        const e9 = closes.length >= 9 ? sniperEma(closes.slice(-60), 9) : null;
        const e21 = closes.length >= 21 ? sniperEma(closes.slice(-80), 21) : null;
        const e50 = closes.length >= 50 ? sniperEma(closes.slice(-100), 50) : null;
        const rsi14 = closes.length >= 15 ? Number(sniperRsi(closes, 14).toFixed(1)) : null;
        const atrPct = rows.length >= 15 ? Number(sniperAtrPct(rows, 14).toFixed(2)) : null;
        const bias = rows.length >= 21 ? sniperBias(rows) : 'M';
        const pivots = findPivotsCompact(rows, 2, 2);
        const bars = rows.slice(-limit).map((k, idx, arr) => {
          const chg = k.open > 0 ? ((k.close - k.open) / k.open) * 100 : 0;
          const range = k.high - k.low;
          const upWk = range > 0 ? Math.round(((k.high - Math.max(k.open, k.close)) / range) * 100) : 0;
          const loWk = range > 0 ? Math.round(((Math.min(k.open, k.close) - k.low) / range) * 100) : 0;
          return `${fmtUtc8(k.openTime)}${idx === arr.length - 1 ? '*' : ''} O:${fmtPx(k.open)} H:${fmtPx(k.high)} L:${fmtPx(k.low)} C:${fmtPx(k.close)}(${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%) Wk:${upWk}/${loWk}`;
        });
        resultObj = {
          ok: true,
          symbol: sym,
          interval,
          bias,
          ema9: e9 ? Number(fmtPx(e9)) : null,
          ema21: e21 ? Number(fmtPx(e21)) : null,
          ema50: e50 ? Number(fmtPx(e50)) : null,
          rsi14,
          atrPct,
          pivots,
          candles: bars,
        };
        summary = `${sym} ${interval} Bias=${bias} RSI=${rsi14 ?? '-'} ATR=${atrPct ?? '-'}%`;
      } else if (name === 'get_orderbook_microstructure') {
        const sym = normalizeSymbol(String(parsed.symbol ?? ''));
        if (!sym) throw new Error('symbol 不能为空');
        type OptionalAggMarket = MarketPort & {
          aggTrades?: (
            symbol: string,
            limit?: number,
          ) => Promise<Array<{ price: number; qty: number; isBuyerMaker: boolean; time: number }>>;
        };
        const aggFn = (market as OptionalAggMarket).aggTrades;
        const [depth, premList, oiHist, takerHist, k1m, aggTrades] = await Promise.all([
          fetchDepthCached(sym, true),
          market.premiumIndex(sym).catch(() => []),
          market.openInterestHist(sym, '1h', 6).catch(() => []),
          market.takerBuySellVolume(sym, '15m', 6).catch(() => []),
          fetchKlinesCached(sym, '1m', 8).catch(() => [] as Kline[]),
          typeof aggFn === 'function' ? aggFn.call(market, sym, 120).catch(() => undefined) : Promise.resolve(undefined),
        ]);
        const prem = Array.isArray(premList) ? premList[0] : premList;
        const mark = Number(prem?.markPrice ?? 0);
        const index = Number(prem?.indexPrice ?? 0);
        const fundingDecimal = prem ? Number(prem.lastFundingRate) : null;
        const fundingPct =
          fundingDecimal !== null && Number.isFinite(fundingDecimal)
            ? Number((fundingDecimal * 100).toFixed(4))
            : null;
        const basisPct = mark > 0 && index > 0 ? Number((((mark - index) / index) * 100).toFixed(4)) : null;
        const refRiskPct = (sniperState.cooldownActive ? profile.cooldownRiskPct : profile.targetRiskPct) / 100;
        const estTicketNotionalUsd = Math.max(50, Math.min(equity * profile.maxPositionNotionalMult, (equity * refRiskPct) / 0.025));
        const microAnalysis = analyzeSniperOrderbookMicrostructure({
          depth,
          markPrice: mark || null,
          lastPrice: k1m.length > 0 ? k1m[k1m.length - 1]!.close : hitMap.get(sym)?.lastPrice ?? null,
          fundingRateDecimal: fundingDecimal,
          nextFundingTimeMs: prem?.nextFundingTime ?? null,
          orderNotionalUsd: estTicketNotionalUsd,
          k1m,
          aggTrades,
          oiHist,
          nowMs,
        });

        let obInfo: Record<string, unknown> = { available: false };
        if (depth && depth.bids.length > 0 && depth.asks.length > 0) {
          const mid = (depth.bestBid + depth.bestAsk) / 2;
          const b5 = sumDepthLevels(depth.bids, 5);
          const a5 = sumDepthLevels(depth.asks, 5);
          const b10 = sumDepthLevels(depth.bids, 10);
          const a10 = sumDepthLevels(depth.asks, 10);
          const b20 = sumDepthLevels(depth.bids, 20);
          const a20 = sumDepthLevels(depth.asks, 20);
          const total50 = sumDepthLevels(depth.bids, 50) + sumDepthLevels(depth.asks, 50);
          const top20Total = b20 + a20;
          const top20ImbPct = Number((((b20 - a20) / Math.max(1, top20Total)) * 100).toFixed(1));
          // 对齐原版 microstructure.mjs 口径：仅将真正具备阻挡力的巨量单档（≥$400k 且 ≥ Top-20 同侧 30%）标记为显著挂墙，
          // 避免把常规 $50k–$200k 流动性误判为大墙导致错杀 A+ 信号。
          const significantWalls = (lvls: ReadonlyArray<[number, number]>, sideTop20Usd: number) =>
            lvls
              .slice(0, 30)
              .map(([p, q]) => ({
                price: Number(fmtPx(p)),
                usd: Math.round(p * q),
                distPct: Number((((p - mid) / mid) * 100).toFixed(2)),
              }))
              .filter((w) => w.usd >= 400_000 && w.usd >= Math.max(1, sideTop20Usd) * 0.3)
              .sort((a, b) => b.usd - a.usd)
              .slice(0, 2);
          const sigBidWalls = significantWalls(depth.bids, b20);
          const sigAskWalls = significantWalls(depth.asks, a20);
          const bookVerdict =
            top20Total < SNIPER_MIN_TOP20_DEPTH_USD
              ? '纸薄盘口（Top20深度不足，硬拒绝）'
              : depth.spreadBps > SNIPER_MAX_SPREAD_BPS
                ? '点差过宽（硬拒绝）'
                : Math.abs(top20ImbPct) >= 25
                  ? top20ImbPct > 0
                    ? `买盘显著占优（Imb +${top20ImbPct}%）`
                    : `卖盘显著承压（Imb ${top20ImbPct}%）`
                  : sigBidWalls.length > 0 || sigAskWalls.length > 0
                    ? '深度充足，局部存在大额挂墙'
                    : '均衡无异常挂墙（正常流动性）';

          obInfo = {
            available: true,
            bookVerdict,
            bid1: depth.bestBid,
            ask1: depth.bestAsk,
            spreadBps: Number(depth.spreadBps.toFixed(2)),
            top5BidUsd: Math.round(b5),
            top5AskUsd: Math.round(a5),
            top5ImbPct: Number((((b5 - a5) / Math.max(1, b5 + a5)) * 100).toFixed(1)),
            top10BidUsd: Math.round(b10),
            top10AskUsd: Math.round(a10),
            top10ImbPct: Number((((b10 - a10) / Math.max(1, b10 + a10)) * 100).toFixed(1)),
            top20BidUsd: Math.round(b20),
            top20AskUsd: Math.round(a20),
            top20TotalUsd: Math.round(top20Total),
            top20ImbPct,
            top50TotalUsd: Math.round(total50),
            depthBands: microAnalysis.depthBands,
            impactSlippage: microAnalysis.impactSlippage,
            significantBidWalls: sigBidWalls,
            significantAskWalls: sigAskWalls,
          };
        }
        resultObj = {
          ok: true,
          symbol: sym,
          markPrice: mark || null,
          indexPrice: index || null,
          markVsLastBps: microAnalysis.markVsLastBps,
          fundingPct,
          basisPct,
          fundingCountdown: microAnalysis.fundingCountdown,
          orderbook: obInfo,
          shortTermFlow: microAnalysis.shortTermFlow,
          oiDynamics: microAnalysis.oiDynamics,
          oi1hCurve: oiHist.slice(-6).map((x) => `${fmtUtc8(x.timestamp).slice(6)}:$${(Number(x.sumOpenInterestValue) / 1e6).toFixed(1)}M`),
          taker15mRatio: takerHist.slice(-6).map((x) => `${fmtUtc8(x.timestamp).slice(6)}:${(x.sellVol > 0 ? x.buyVol / x.sellVol : 1).toFixed(2)}`),
        };
        const alertTag = microAnalysis.fundingCountdown.alertText ? ' ⚠️FUNDING' : '';
        summary = `${sym} Top20=$${obInfo.top20TotalUsd ?? 'N/A'} 10bp=$${microAnalysis.depthBands?.totalUsd10bps ?? 'N/A'} Imb=${obInfo.top20ImbPct ?? 'N/A'}% Spread=${obInfo.spreadBps ?? 'N/A'}bp OI1h=${microAnalysis.oiDynamics.oiChange1hPct ?? 'N/A'}%${alertTag}`;
      } else if (name === 'get_live_tape') {
        const syms = Array.isArray(parsed.symbols)
          ? parsed.symbols.map((s) => normalizeSymbol(String(s))).filter(Boolean).slice(0, 4)
          : ['BTCUSDT'];
        const items = await Promise.all(
          syms.map(async (sym) => {
            const [depth, k1m, t24List] = await Promise.all([
              typeof market.orderBookDepth === 'function'
                ? market.orderBookDepth(sym, 10).catch(() => null)
                : Promise.resolve(null),
              market.klines(sym, '1m', 5).catch(() => [] as Kline[]),
              market.ticker24h(sym).catch(() => []),
            ]);
            const t24 = Array.isArray(t24List) ? t24List[0] : t24List;
            const b10 = depth ? sumDepthLevels(depth.bids, 10) : 0;
            const a10 = depth ? sumDepthLevels(depth.asks, 10) : 0;
            return {
              symbol: sym,
              last: k1m.length > 0 ? k1m[k1m.length - 1]!.close : Number(t24?.lastPrice ?? 0),
              chg24hPct: t24 ? Number(Number(t24.priceChangePercent).toFixed(2)) : null,
              bid1: depth?.bestBid ?? null,
              ask1: depth?.bestAsk ?? null,
              spreadBps: depth ? Number(depth.spreadBps.toFixed(2)) : null,
              top10ImbPct: b10 + a10 > 0 ? Number((((b10 - a10) / (b10 + a10)) * 100).toFixed(1)) : null,
              recent1m: k1m.map((k, idx, arr) => {
                const chg = k.open > 0 ? ((k.close - k.open) / k.open) * 100 : 0;
                return `${fmtUtc8(k.openTime).slice(6)}${idx === arr.length - 1 ? '*' : ''}:${fmtPx(k.open)}->${fmtPx(k.close)}(${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%,L=${fmtPx(k.low)},H=${fmtPx(k.high)})`;
              }),
            };
          }),
        );
        resultObj = { ok: true, tape: items };
        summary = items.map((x) => `${x.symbol}@${fmtPx(x.last)}(Imb10=${x.top10ImbPct ?? '-'}%)`).join(' | ');
      } else if (name === 'get_market_regime') {
        const candidateSyms = Array.isArray(parsed.candidateSymbols)
          ? parsed.candidateSymbols.map((s) => normalizeSymbol(String(s))).filter(Boolean).slice(0, 4)
          : radarHits.slice(0, 3).map((h) => normalizeSymbol(h.symbol));
        const m = computePortfolioMetrics();
        const openPeerSyms = [
          ...m.openSummary.map((p) => ({ symbol: p.symbol, side: p.side })),
          ...m.pendingSummary.map((p) => ({ symbol: p.symbol, side: p.side })),
        ];
        const [btc4h, btc1h, btc15m, tickers] = await Promise.all([
          fetchKlinesCached('BTCUSDT', '4h', 30),
          fetchKlinesCached('BTCUSDT', '1h', 30),
          fetchKlinesCached('BTCUSDT', '15m', 30),
          cachedAllTickers !== null
            ? Promise.resolve(cachedAllTickers)
            : market
                .ticker24h()
                .then((list) => {
                  cachedAllTickers = list;
                  return list;
                })
                .catch(() => []),
        ]);
        const regimeSnap = computeSniperMarketRegime({
          btc4h,
          btc1h,
          btc15m,
          tickers24h: tickers,
        });

        const correlationsVsOpen: Array<{
          candidate: string;
          openSymbol: string;
          openSide: PositionSide;
          correlation48x15m: number | null;
          highCorrelationWarning: boolean;
        }> = [];
        if (candidateSyms.length > 0 && openPeerSyms.length > 0) {
          const needSyms = [...new Set([...candidateSyms, ...openPeerSyms.map((o) => o.symbol)])];
          await Promise.all(needSyms.map((s) => fetchKlinesCached(s, '15m', 60)));
          for (const cand of candidateSyms) {
            const kCand = await fetchKlinesCached(cand, '15m', 60);
            for (const peer of openPeerSyms) {
              if (peer.symbol === cand) continue;
              const kPeer = await fetchKlinesCached(peer.symbol, '15m', 60);
              const corr = computeAlignedReturnCorrelation(kCand, kPeer, 48);
              correlationsVsOpen.push({
                candidate: cand,
                openSymbol: peer.symbol,
                openSide: peer.side,
                correlation48x15m: corr,
                highCorrelationWarning: corr !== null && corr >= 0.8,
              });
            }
          }
        }
        resultObj = {
          ok: true,
          regime: regimeSnap.regime,
          btc: {
            price: regimeSnap.btcPrice,
            bias4h: regimeSnap.btcBias4h,
            bias1h: regimeSnap.btcBias1h,
            bias15m: regimeSnap.btcBias15m,
            eff4h: regimeSnap.btcEff4h,
            fullRangeEff4h: regimeSnap.btcFullRangeEff4h,
            atr1hPct: regimeSnap.btcAtr1hPct,
          },
          top60Breadth: regimeSnap.top60Breadth,
          correlationsVsOpen,
        };
        summary = `格局=${regimeSnap.regime} BTC4H=${regimeSnap.btcBias4h}(ER=${regimeSnap.btcEff4h}) Top60上涨=${regimeSnap.top60Breadth.pctPositive24h}%`;
      } else if (name === 'audit_trade_ticket') {
        const sym = normalizeSymbol(String(parsed.symbol ?? ''));
        const side: PositionSide = String(parsed.side ?? '').toLowerCase() === 'short' ? 'short' : 'long';
        const entryPrice = Number(parsed.entryPrice);
        const stopLoss = Number(parsed.stopLoss);
        if (!sym || !(entryPrice > 0) || !(stopLoss > 0)) {
          throw new Error('symbol / entryPrice / stopLoss 均为必填正数');
        }
        const { audit } = await runAuditForTool({
          symbol: sym,
          side,
          entryPrice,
          stopLoss,
          leverage: parsed.leverage != null ? Number(parsed.leverage) : null,
          tp1R: parsed.tp1R != null ? Number(parsed.tp1R) : null,
          tp2R: parsed.tp2R != null ? Number(parsed.tp2R) : null,
        });
        resultObj = { ok: true, verdict: audit.approved ? 'APPROVE' : 'REJECT', audit };
        summary = `${sym} ${side.toUpperCase()} ${audit.approved ? 'APPROVE' : 'REJECT'} SL=${audit.sl}(${audit.dSlPct}%) ${audit.leverage}x Liq=${audit.liqToSlRatio}x RR=${audit.netRrTaker}:1`;
      } else if (name === 'place_sniper_order') {
        const sym = normalizeSymbol(String(parsed.symbol ?? ''));
        const side: PositionSide = String(parsed.side ?? '').toLowerCase() === 'short' ? 'short' : 'long';
        const rawEntryType = String(parsed.entryType ?? 'market').toLowerCase();
        const entryType: 'market' | 'crossing_limit' | 'limit' =
          rawEntryType === 'limit'
            ? 'limit'
            : rawEntryType === 'crossing_limit'
              ? 'crossing_limit'
              : 'market';
        const stopLoss = Number(parsed.stopLoss);
        const thesis = String(parsed.thesis ?? '').trim().slice(0, 260) || 'Solo Commander V2 狙击入场';
        const confidence = Math.max(0, Math.min(100, Math.round(Number(parsed.confidence ?? 85) || 85)));

        if (!sym || !(stopLoss > 0)) throw new Error('symbol 与 stopLoss 必填');
        if (breakerBlocked) throw new Error(`风控熔断生效，禁止新开仓：${breakerReason ?? '已熔断'}`);
        if (positionModeBlocked) throw new Error(`账户持仓模式受阻：${positionModeBlocked}`);
        if (isInCooldown(sym)) throw new Error(`${sym} 尚在再入场冷却期内`);
        if (entriesPlaced + limitsPlaced >= maxEntriesThisCycle) {
          throw new Error(`本轮开仓/挂单数已达上限（${maxEntriesThisCycle}）`);
        }
        if (positionStore.getOpenBySymbol(traderId, sym) || positionStore.pending(traderId).some((p) => normalizeSymbol(p.symbol) === sym)) {
          throw new Error(`${sym} 已有在途持仓或限价挂单，禁止重复开仓`);
        }

        const metrics = computePortfolioMetrics();
        if (metrics.remainingSlots <= 0) throw new Error(`风险仓位槽位已满（${metrics.activeRiskSlots}/${maxPositions}）`);
        if ((side === 'long' && metrics.longRisk >= maxSameDirCap) || (side === 'short' && metrics.shortRisk >= maxSameDirCap)) {
          throw new Error(`同方向活跃风险仓已达上限（≤ ${maxSameDirCap} 仓，防同向共振回撤）`);
        }

        // 强制核验实时盘口流动性硬地板（Top-20 ≥ $12k & Spread ≤ 10bps）
        const freshDepth = await fetchDepthCached(sym, true);
        const hit = hitMap.get(sym);
        if (freshDepth && freshDepth.bids.length > 0 && freshDepth.asks.length > 0) {
          const t20 = sumDepthLevels(freshDepth.bids, 20) + sumDepthLevels(freshDepth.asks, 20);
          const t50 = sumDepthLevels(freshDepth.bids, 50) + sumDepthLevels(freshDepth.asks, 50);
          const spanPct =
            freshDepth.bestBid > 0 && freshDepth.bids.length >= 20
              ? ((freshDepth.bestBid - freshDepth.bids[19]![0]) / freshDepth.bestBid) * 100
              : 1;
          const effDepth = spanPct < 0.05 ? Math.max(t20, t50) : t20;
          if (effDepth < SNIPER_MIN_TOP20_DEPTH_USD) {
            throw new Error(`盘口深度不足（$${Math.round(effDepth)} < $${SNIPER_MIN_TOP20_DEPTH_USD}），拦截纸薄币`);
          }
          if (freshDepth.spreadBps > SNIPER_MAX_SPREAD_BPS) {
            throw new Error(`盘口点差过大（${freshDepth.spreadBps.toFixed(2)} bps > ${SNIPER_MAX_SPREAD_BPS} bps）`);
          }
        }

        const fetchFallbackPx = async () => {
          const list = await market.ticker24h(sym).catch(() => []);
          const item = Array.isArray(list) ? list[0] : list;
          return Number(item?.lastPrice ?? 0);
        };
        const marketRefPrice =
          side === 'long'
            ? (freshDepth?.bestAsk ?? hit?.lastPrice ?? (await fetchFallbackPx()))
            : (freshDepth?.bestBid ?? hit?.lastPrice ?? (await fetchFallbackPx()));
        if (!(marketRefPrice > 0)) throw new Error(`无法获取 ${sym} 实时报价`);

        const symInfo = registry.get(sym);
        const tick = symInfo?.tickSize ?? marketRefPrice * 1e-4;
        const step = symInfo?.stepSize ?? 0.001;
        let useLimit = entryType === 'limit';
        const isCrossingLimit = entryType === 'crossing_limit';
        let chosenEntry = marketRefPrice;
        let crossingMeta: { maxSlipTicks: number; maxSlipBps: number; limitCapPrice: number } | null = null;

        if (isCrossingLimit) {
          const slipTicks = Math.max(2, Math.min(5, Math.round(Number(parsed.maxSlipTicks ?? 3) || 3)));
          const maxSlipBps = 15;
          const rawByTicks = side === 'long' ? marketRefPrice + slipTicks * tick : marketRefPrice - slipTicks * tick;
          const rawByBps =
            side === 'long'
              ? marketRefPrice * (1 + maxSlipBps / 10_000)
              : marketRefPrice * (1 - maxSlipBps / 10_000);
          const capped = side === 'long' ? Math.min(rawByTicks, rawByBps) : Math.max(rawByTicks, rawByBps);
          chosenEntry = roundToStep(capped, tick, side === 'long' ? 'floor' : 'ceil');
          if (!(chosenEntry > 0)) chosenEntry = marketRefPrice;
          crossingMeta = { maxSlipTicks: slipTicks, maxSlipBps, limitCapPrice: chosenEntry };
          useLimit = true;
        } else if (useLimit) {
          const reqLimit = Number(parsed.entryPrice);
          if (!(reqLimit > 0)) throw new Error('entryType=limit 时必须提供正数 entryPrice');
          const passiveOk = side === 'long' ? reqLimit < marketRefPrice * 0.9997 : reqLimit > marketRefPrice * 1.0003;
          const distPct = Math.abs(reqLimit - marketRefPrice) / marketRefPrice;
          if (passiveOk && distPct <= 0.005) {
            chosenEntry = roundToStep(reqLimit, tick, side === 'long' ? 'floor' : 'ceil');
          } else if (!passiveOk && distPct <= 0.005) {
            useLimit = false;
            chosenEntry = marketRefPrice;
          } else if (passiveOk && distPct > 0.005) {
            throw new Error(
              `V2 铁律禁止挂偏离现价 ${(distPct * 100).toFixed(2)}%（> 0.50%）的远价钓鱼限价单（原版 PLAYBOOK_V2 要求 A+ 趋势币用 2%–3% 宽结构止损直接 crossing_limit/市价出击，或仅挂 ≤0.50% 极近突破平台）。请改用 entryType="crossing_limit" 立即吃单，或将限价收紧至现价 0.50% 内重新审计下单。`,
            );
          } else {
            throw new Error(`限价 ${reqLimit} 相对现价 ${marketRefPrice} 偏离过大或不满足被动挂单侧`);
          }
        }

        const { audit, atr1hPct, vol24hM } = await runAuditForTool({
          symbol: sym,
          side,
          entryPrice: chosenEntry,
          stopLoss,
          leverage: parsed.leverage != null ? Number(parsed.leverage) : null,
          tp1R: parsed.tp1R != null ? Number(parsed.tp1R) : null,
          tp2R: parsed.tp2R != null ? Number(parsed.tp2R) : null,
        });
        if (!audit.approved) {
          sniperState.stats.auditRejects += 1;
          candidateUpdates.set(sym, {
            status: 'audit_rejected',
            aiAction: isCrossingLimit ? 'ENTER_NOW' : useLimit ? 'ENTER_LIMIT' : 'ENTER_NOW',
            entryType: useLimit ? 'limit' : 'market',
            detail: `solo_tools 硬审计拦截：${audit.fails.join('；')}`,
            suggestedSl: audit.sl,
            suggestedTp1: audit.tp1,
            suggestedTp2: audit.tp2,
            netRrTaker: audit.netRrTaker,
          });
          resultObj = { ok: false, verdict: 'AUDIT_REJECTED', fails: audit.fails, audit };
          summary = `${sym} 硬审计拦截: ${audit.fails[0]}`;
        } else {
          // 跨盘口限价下单前额外做冲击滑点自检：若当前盘口薄到冲击滑点超 15bps，收紧至 BBO 防穿仓滑点
          if (isCrossingLimit && crossingMeta && freshDepth && freshDepth.bids.length > 0 && freshDepth.asks.length > 0) {
            const impact = estimateBookSlippage(freshDepth, side, audit.notionalUsd);
            if (!impact.fullyFilled || impact.slippageBps > crossingMeta.maxSlipBps) {
              const safeBbo = roundToStep(marketRefPrice, tick, side === 'long' ? 'floor' : 'ceil');
              crossingMeta = { ...crossingMeta, limitCapPrice: safeBbo };
            }
          }
          const orderLabel = isCrossingLimit
            ? `跨盘口限价(cap=${crossingMeta!.limitCapPrice}, +${crossingMeta!.maxSlipTicks}t/≤${crossingMeta!.maxSlipBps}bp)`
            : useLimit
              ? '限价回踩'
              : '立刻狙击';
          const decision: Decision = {
            symbol: sym,
            action: side === 'long' ? 'open_long' : 'open_short',
            entryType: useLimit ? 'limit' : 'market',
            limitPrice: useLimit ? (crossingMeta ? crossingMeta.limitCapPrice : audit.entry) : null,
            leverage: audit.leverage,
            positionSizeUsd: audit.notionalUsd,
            quantity: audit.qty,
            stopLoss: audit.sl,
            takeProfit: audit.tp2,
            confidence,
            riskUsd: audit.worstRiskUsd,
            reasoning: `[Solo Commander V2 ${orderLabel}] ${thesis} | SL=${audit.sl}(-${audit.dSlPct}%) TP1=${audit.tp1}(45%→BE+) Shelf2=${audit.shelf2Trigger}(→TP1) TP2=${audit.tp2} | ${audit.leverage}x Liq=${audit.liqToSlRatio}x NetRR=${audit.netRrTaker}:1`,
            reducePercent: null,
            reduceQuantity: null,
            setupScore: hit ? Math.min(100, Math.round(hit.score)) : confidence,
            setupScoreBasis: hit ? `${hit.dir} eff1=${hit.eff1h} ATR=${hit.atr1hPct}%` : 'AI Commander',
            adjustments: [],
          };
          decisions.push(decision);
          const snap = buildMinimalSnap({
            symbol: sym,
            price: marketRefPrice,
            markPrice: hit?.markPrice ?? marketRefPrice,
            fundingRate: (hit?.fundingPct ?? 0) / 100,
            vol24hUsd: vol24hM * 1_000_000,
            chg24hPct: hit?.chg24hPct ?? 0,
            atr1hPct,
          });
          const outcome =
            isCrossingLimit && crossingMeta && typeof executeCrossingLimit === 'function'
              ? await executeCrossingLimit(decision, snap, rollingAvailUsd, crossingMeta)
              : await executeOpen(decision, snap, rollingAvailUsd);
          executionLog.push(outcome);

          if (outcome.status === 'ok' || outcome.status === 'submitted') {
            delete sniperState.watchNotes[sym];
            rollingAvailUsd = Math.max(0, rollingAvailUsd - audit.initialMarginUsd);
            const openedRow = positionStore.getOpenBySymbol(traderId, sym);
            const pendingRow = !openedRow
              ? positionStore.pending(traderId).find((p) => normalizeSymbol(p.symbol) === sym)
              : undefined;
            const top20Imb =
              freshDepth && freshDepth.bids.length > 0 && freshDepth.asks.length > 0
                ? Number(
                    (
                      (sumDepthLevels(freshDepth.bids, 20) - sumDepthLevels(freshDepth.asks, 20)) /
                      Math.max(1, sumDepthLevels(freshDepth.bids, 20) + sumDepthLevels(freshDepth.asks, 20))
                    ).toFixed(3),
                  )
                : null;

            if (openedRow) {
              entriesPlaced += 1;
              sniperState.stats.entriesPlaced += 1;
              const actualEntry = openedRow.entry_price;
              const actualQty = openedRow.quantity;
              const beBuf = profile.bePlusBufferPct / 100;
              const actualBePlus = roundToStep(
                side === 'long' ? actualEntry * (1 + beBuf) : actualEntry * (1 - beBuf),
                tick,
                side === 'long' ? 'ceil' : 'floor',
              );
              const actualTp1Qty =
                audit.tp1Qty > 0
                  ? Math.min(actualQty, roundToStep(actualQty * profile.tp1Weight, step, 'floor'))
                  : 0;
              const plan: PersistedSniperPositionPlan = {
                symbol: sym,
                side,
                stage: 'INITIAL',
                entryPrice: actualEntry,
                initialQty: actualQty,
                tp1Qty: actualTp1Qty,
                leverage: openedRow.leverage,
                initialSl: openedRow.stop_loss ?? audit.sl,
                bePlusSl: actualBePlus,
                tp1Price: audit.tp1,
                shelf2Trigger: audit.shelf2Trigger,
                tp2Price: openedRow.take_profit ?? audit.tp2,
                initialRiskUsd: audit.worstRiskUsd,
                radarScore: hit?.score ?? confidence,
                atr1hPct,
                basisPct: hit?.basisPct ?? null,
                top20Imb,
                openedAtMs: nowMs,
                lastGuardAtMs: nowMs,
                tp1FilledAtMs: null,
                shelf2TrailedAtMs: null,
              };
              sniperState.positions[sym] = plan;
              sniperState.updatedAtMs = nowMs;
              appendSniperJournal(
                sniperState,
                {
                  kind: 'entry',
                  symbol: sym,
                  summary: `${side.toUpperCase()} @ ${actualEntry} (${plan.leverage}x, SL=${plan.initialSl}, TP1=${plan.tp1Price}, TP2=${plan.tp2Price}) — ${thesis}`,
                },
                traderId,
              );
              writeSniperState(traderId, sniperState);
              candidateUpdates.set(sym, {
                status: 'entered',
                aiAction: 'ENTER_NOW',
                entryType: 'market',
                detail: `已开仓 @ ${actualEntry}（${plan.leverage}x 逐仓，NetRR ${audit.netRrTaker}:1）`,
                suggestedSl: plan.initialSl,
                suggestedTp1: plan.tp1Price,
                suggestedTp2: plan.tp2Price,
                netRrTaker: audit.netRrTaker,
              });
              resultObj = {
                ok: true,
                filled: true,
                symbol: sym,
                side,
                entryPrice: actualEntry,
                qty: actualQty,
                leverage: plan.leverage,
                sl: plan.initialSl,
                bePlusSl: plan.bePlusSl,
                tp1: plan.tp1Price,
                shelf2: plan.shelf2Trigger,
                tp2: plan.tp2Price,
                worstRiskUsd: audit.worstRiskUsd,
                netRrTaker: audit.netRrTaker,
              };
              summary = `成交 ${sym} ${side.toUpperCase()} @ ${actualEntry} (${plan.leverage}x)`;
            } else {
              limitsPlaced += 1;
              sniperState.stats.limitEntriesPlaced += 1;
              const pendPlan: PersistedSniperPendingPlan = {
                symbol: sym,
                side,
                limitPrice: pendingRow?.entry_price ?? audit.entry,
                qty: pendingRow?.quantity ?? audit.qty,
                tp1Qty: audit.tp1Qty,
                leverage: pendingRow?.leverage ?? audit.leverage,
                initialSl: audit.sl,
                bePlusSl: audit.bePlusSl,
                tp1Price: audit.tp1,
                shelf2Trigger: audit.shelf2Trigger,
                tp2Price: audit.tp2,
                initialRiskUsd: audit.worstRiskUsd,
                radarScore: hit?.score ?? confidence,
                atr1hPct,
                basisPct: hit?.basisPct ?? null,
                top20Imb,
                thesis,
                placedAtMs: nowMs,
                maxWaitMinutes: 120,
              };
              sniperState.pendingPlans[sym] = pendPlan;
              sniperState.updatedAtMs = nowMs;
              appendSniperJournal(
                sniperState,
                {
                  kind: 'limit',
                  symbol: sym,
                  summary: `挂回踩限价 ${side.toUpperCase()} @ ${pendPlan.limitPrice} (${pendPlan.leverage}x, SL=${pendPlan.initialSl}, TP1=${pendPlan.tp1Price}) — ${thesis}`,
                },
                traderId,
              );
              writeSniperState(traderId, sniperState);
              candidateUpdates.set(sym, {
                status: 'limit_placed',
                aiAction: 'ENTER_LIMIT',
                entryType: 'limit',
                detail: `回踩限价挂单 @ ${pendPlan.limitPrice}（SL ${pendPlan.initialSl} / TP1 ${pendPlan.tp1Price}）`,
                suggestedSl: pendPlan.initialSl,
                suggestedTp1: pendPlan.tp1Price,
                suggestedTp2: pendPlan.tp2Price,
                netRrTaker: audit.netRrTaker,
              });
              resultObj = {
                ok: true,
                filled: false,
                restingLimit: true,
                symbol: sym,
                side,
                limitPrice: pendPlan.limitPrice,
                qty: pendPlan.qty,
                leverage: pendPlan.leverage,
                sl: pendPlan.initialSl,
                tp1: pendPlan.tp1Price,
                tp2: pendPlan.tp2Price,
                autoCancelRules: '30s 守护：未成交前触 TP1 踏空、破 SL 失效或满 120m 自动撤单',
              };
              summary = `挂限价单 ${sym} ${side.toUpperCase()} @ ${pendPlan.limitPrice}`;
            }
          } else {
            resultObj = { ok: false, status: outcome.status, detail: outcome.detail };
            summary = `${sym} 下单未成: ${outcome.detail}`;
          }
        }
      } else if (name === 'modify_pending_order') {
        const sym = normalizeSymbol(String(parsed.symbol ?? ''));
        const newEntryPrice = Number(parsed.newEntryPrice);
        const reason = String(parsed.reason ?? 'AI 指挥官单步改挂回踩限价单').trim().slice(0, 180);
        if (!sym || !(newEntryPrice > 0)) throw new Error('symbol 与正数 newEntryPrice 必填');
        const pendingRow = positionStore
          .pending(traderId)
          .find((p) => normalizeSymbol(p.symbol) === sym);
        const oldPlan = sniperState.pendingPlans[sym];
        if (!pendingRow && !oldPlan) {
          throw new Error(`${sym} 当前没有待成交限价挂单，无法改价`);
        }
        const side: PositionSide = (pendingRow?.side ?? oldPlan?.side) === 'short' ? 'short' : 'long';
        const stopLoss =
          parsed.stopLoss != null && Number(parsed.stopLoss) > 0
            ? Number(parsed.stopLoss)
            : (oldPlan?.initialSl ?? pendingRow?.stop_loss ?? 0);
        if (!(stopLoss > 0)) throw new Error('缺少有效止损价 stopLoss');

        const freshDepth = await fetchDepthCached(sym, true);
        const hit = hitMap.get(sym);
        const marketRefPrice =
          side === 'long'
            ? (freshDepth?.bestAsk ?? hit?.lastPrice ?? pendingRow?.entry_price ?? newEntryPrice)
            : (freshDepth?.bestBid ?? hit?.lastPrice ?? pendingRow?.entry_price ?? newEntryPrice);
        const symInfo = registry.get(sym);
        const tick = symInfo?.tickSize ?? marketRefPrice * 1e-4;
        const distPct = marketRefPrice > 0 ? Math.abs(newEntryPrice - marketRefPrice) / marketRefPrice : 0;
        const passiveOk = side === 'long' ? newEntryPrice < marketRefPrice * 0.9997 : newEntryPrice > marketRefPrice * 1.0003;
        if (passiveOk && distPct > 0.005) {
          throw new Error(`改价后的被动限价偏离现价 ${(distPct * 100).toFixed(2)}%（> 0.50% 上限），请收紧挂单价`);
        }
        const roundedNewEntry = roundToStep(newEntryPrice, tick, side === 'long' ? 'floor' : 'ceil');
        const { audit, atr1hPct, vol24hM } = await runAuditForTool({
          symbol: sym,
          side,
          entryPrice: roundedNewEntry,
          stopLoss,
          leverage: parsed.leverage != null ? Number(parsed.leverage) : (oldPlan?.leverage ?? pendingRow?.leverage ?? null),
          excludePendingSymbol: sym,
        });
        if (!audit.approved) {
          resultObj = { ok: false, verdict: 'AUDIT_REJECTED', fails: audit.fails, audit };
          summary = `改价 ${sym} 硬审计拦截: ${audit.fails[0]}`;
        } else {
          const newDec: Decision = {
            symbol: sym,
            action: side === 'long' ? 'open_long' : 'open_short',
            entryType: 'limit',
            limitPrice: audit.entry,
            leverage: audit.leverage,
            positionSizeUsd: audit.notionalUsd,
            quantity: audit.qty,
            stopLoss: audit.sl,
            takeProfit: audit.tp2,
            confidence: 88,
            riskUsd: audit.worstRiskUsd,
            reasoning: `[Solo Commander V2 改挂限价] ${reason} | 新限价=${audit.entry} SL=${audit.sl} TP1=${audit.tp1} TP2=${audit.tp2}`,
            reducePercent: null,
            reduceQuantity: null,
            setupScore: oldPlan?.radarScore ?? null,
            setupScoreBasis: 'modify_pending',
            adjustments: [],
          };
          const snap = buildMinimalSnap({
            symbol: sym,
            price: marketRefPrice,
            markPrice: hit?.markPrice ?? marketRefPrice,
            fundingRate: (hit?.fundingPct ?? 0) / 100,
            vol24hUsd: vol24hM * 1_000_000,
            chg24hPct: hit?.chg24hPct ?? 0,
            atr1hPct,
          });

          let modOutcome: ExecutionLogEntry;
          if (typeof executeModifyPending === 'function') {
            decisions.push(newDec);
            modOutcome = await executeModifyPending({
              symbol: sym,
              decision: newDec,
              snapshot: snap,
              availableBalance: rollingAvailUsd + (pendingRow?.margin_used ?? 0),
              reason,
            });
            executionLog.push(modOutcome);
          } else {
            if (typeof executeCancelPending !== 'function') {
              throw new Error('当前环境未提供改单或撤单执行器');
            }
            const cancelDec: Decision = {
              symbol: sym,
              action: 'cancel_pending',
              leverage: 1,
              positionSizeUsd: 0,
              stopLoss: null,
              takeProfit: null,
              confidence: 100,
              riskUsd: 0,
              reasoning: `改价前置撤单：${reason}`,
              reducePercent: null,
              reduceQuantity: null,
              setupScore: null,
              setupScoreBasis: '',
              adjustments: [],
            };
            decisions.push(cancelDec);
            const cancelRes = await executeCancelPending(cancelDec);
            executionLog.push(cancelRes);
            if (cancelRes.status !== 'ok' && cancelRes.status !== 'skipped') {
              throw new Error(`撤旧限价单失败（${cancelRes.detail}），已中止改价防重复挂单`);
            }
            delete sniperState.pendingPlans[sym];
            const releasedMargin = pendingRow?.margin_used ?? 0;
            rollingAvailUsd += releasedMargin;
            decisions.push(newDec);
            modOutcome = await executeOpen(newDec, snap, rollingAvailUsd);
            executionLog.push(modOutcome);
          }

          if (modOutcome.status === 'ok' || modOutcome.status === 'submitted') {
            const freshOpen = positionStore.getOpenBySymbol(traderId, sym);
            if (freshOpen) {
              delete sniperState.pendingPlans[sym];
              const beBuf = profile.bePlusBufferPct / 100;
              sniperState.positions[sym] = {
                symbol: sym,
                side,
                stage: 'INITIAL',
                entryPrice: freshOpen.entry_price,
                initialQty: freshOpen.quantity,
                tp1Qty: audit.tp1Qty,
                leverage: freshOpen.leverage,
                initialSl: freshOpen.stop_loss ?? audit.sl,
                bePlusSl: roundToStep(
                  side === 'long' ? freshOpen.entry_price * (1 + beBuf) : freshOpen.entry_price * (1 - beBuf),
                  tick,
                  side === 'long' ? 'ceil' : 'floor',
                ),
                tp1Price: audit.tp1,
                shelf2Trigger: audit.shelf2Trigger,
                tp2Price: freshOpen.take_profit ?? audit.tp2,
                initialRiskUsd: audit.worstRiskUsd,
                radarScore: oldPlan?.radarScore ?? 0,
                atr1hPct,
                basisPct: oldPlan?.basisPct ?? null,
                top20Imb: oldPlan?.top20Imb ?? null,
                openedAtMs: nowMs,
                lastGuardAtMs: nowMs,
                tp1FilledAtMs: null,
                shelf2TrailedAtMs: null,
              };
            } else {
              sniperState.pendingPlans[sym] = {
                symbol: sym,
                side,
                limitPrice: audit.entry,
                qty: audit.qty,
                tp1Qty: audit.tp1Qty,
                leverage: audit.leverage,
                initialSl: audit.sl,
                bePlusSl: audit.bePlusSl,
                tp1Price: audit.tp1,
                shelf2Trigger: audit.shelf2Trigger,
                tp2Price: audit.tp2,
                initialRiskUsd: audit.worstRiskUsd,
                radarScore: oldPlan?.radarScore ?? 0,
                atr1hPct,
                basisPct: oldPlan?.basisPct ?? null,
                top20Imb: oldPlan?.top20Imb ?? null,
                thesis: reason,
                placedAtMs: oldPlan?.placedAtMs ?? nowMs,
                maxWaitMinutes: oldPlan?.maxWaitMinutes ?? 120,
              };
            }
            sniperState.updatedAtMs = nowMs;
            appendSniperJournal(
              sniperState,
              { kind: 'limit', symbol: sym, summary: `改挂限价 @ ${audit.entry} (SL=${audit.sl}, TP1=${audit.tp1}) — ${reason}` },
              traderId,
            );
            writeSniperState(traderId, sniperState);
            resultObj = {
              ok: true,
              filled: Boolean(freshOpen),
              symbol: sym,
              newLimitPrice: audit.entry,
              sl: audit.sl,
              tp1: audit.tp1,
              tp2: audit.tp2,
              qty: audit.qty,
            };
            summary = `改价 ${sym} @ ${audit.entry} (${freshOpen ? '立即成交' : '已重挂'})`;
          } else {
            resultObj = { ok: false, status: modOutcome.status, detail: modOutcome.detail };
            summary = `改价 ${sym} 未成: ${modOutcome.detail}`;
          }
        }
      } else if (name === 'cancel_pending_order') {
        const sym = normalizeSymbol(String(parsed.symbol ?? ''));
        const reason = String(parsed.reason ?? 'AI 指挥官主动撤单').trim().slice(0, 180);
        if (!sym) throw new Error('symbol 必填');
        if (typeof executeCancelPending !== 'function') throw new Error('当前环境不支持撤单');
        const cancelDec: Decision = {
          symbol: sym,
          action: 'cancel_pending',
          leverage: 1,
          positionSizeUsd: 0,
          stopLoss: null,
          takeProfit: null,
          confidence: 100,
          riskUsd: 0,
          reasoning: reason,
          reducePercent: null,
          reduceQuantity: null,
          setupScore: null,
          setupScoreBasis: '',
          adjustments: [],
        };
        decisions.push(cancelDec);
        const res = await executeCancelPending(cancelDec);
        executionLog.push(res);
        if (res.status === 'ok' || res.status === 'skipped') {
          delete sniperState.pendingPlans[sym];
          sniperState.updatedAtMs = nowMs;
          appendSniperJournal(sniperState, { kind: 'note', symbol: sym, summary: `撤限价单：${reason}` }, traderId);
          writeSniperState(traderId, sniperState);
        }
        resultObj = { ok: res.status === 'ok', detail: res.detail };
        summary = `撤单 ${sym}: ${res.status}`;
      } else if (name === 'record_journal_note') {
        const rawKind = String(parsed.kind ?? 'observation');
        const sym = parsed.symbol ? normalizeSymbol(String(parsed.symbol)) : null;
        const noteSummary = String(parsed.summary ?? '').trim().slice(0, 560);
        const watchCond = parsed.watchCondition ? String(parsed.watchCondition).trim().slice(0, 300) : '';
        const journalKind =
          rawKind === 'wait'
            ? 'wait'
            : rawKind === 'reject'
              ? 'reject'
              : 'note';
        appendSniperJournal(
          sniperState,
          {
            kind: journalKind,
            symbol: sym,
            summary: watchCond ? `${noteSummary}（观察条件：${watchCond}）` : noteSummary,
          },
          traderId,
        );
        if (sym && rawKind === 'wait') {
          sniperState.stats.aiWaits += 1;
          const hit = hitMap.get(sym);
          const rawTrig = Number(parsed.triggerPrice);
          const triggerPrice = Number.isFinite(rawTrig) && rawTrig > 0 ? rawTrig : null;
          const rawTrigSide = String(parsed.triggerSide ?? '').toLowerCase();
          const triggerSide: 'above' | 'below' | null =
            triggerPrice !== null
              ? rawTrigSide === 'above' || rawTrigSide === 'below'
                ? rawTrigSide
                : hit && hit.lastPrice > 0
                  ? triggerPrice >= hit.lastPrice
                    ? 'above'
                    : 'below'
                  : null
              : null;
          const rawInv = Number(parsed.invalidatePrice);
          const invalidatePrice = Number.isFinite(rawInv) && rawInv > 0 ? rawInv : null;
          sniperState.watchNotes[sym] = {
            symbol: sym,
            side: hit?.side ?? 'long',
            note: watchCond || noteSummary,
            price: hit?.lastPrice ?? 0,
            atMs: nowMs,
            action: 'wait',
            ...(triggerPrice !== null ? { triggerPrice, triggerSide } : {}),
            ...(invalidatePrice !== null ? { invalidatePrice } : {}),
          };
          sniperState.updatedAtMs = nowMs;
          writeSniperState(traderId, sniperState);
          candidateUpdates.set(sym, {
            status: 'ai_wait',
            aiAction: 'WAIT',
            detail: watchCond || noteSummary,
          });
        } else if (sym && rawKind === 'reject') {
          sniperState.stats.aiRejects += 1;
          const hit = hitMap.get(sym);
          sniperState.watchNotes[sym] = {
            symbol: sym,
            side: hit?.side ?? 'long',
            note: noteSummary || 'AI 审单否决跳过',
            price: hit?.lastPrice ?? 0,
            atMs: nowMs,
            action: 'reject',
          };
          sniperState.updatedAtMs = nowMs;
          writeSniperState(traderId, sniperState);
          candidateUpdates.set(sym, {
            status: 'ai_rejected',
            aiAction: 'REJECT',
            detail: noteSummary,
          });
        }
        resultObj = { ok: true, recorded: true };
        summary = `记日记[${rawKind}] ${sym ?? ''} ${noteSummary.slice(0, 48)}`;
      } else if (name === 'get_recent_journal') {
        const limit = Math.max(1, Math.min(30, Number(parsed.limit ?? 12) || 12));
        const diskTail = readSniperJournalFileTail(traderId, limit);
        resultObj = {
          ok: true,
          journal: sniperState.journal.slice(-limit).map((j) => ({
            at: fmtUtc8(j.atMs),
            kind: j.kind,
            symbol: j.symbol,
            summary: j.summary,
          })),
          diskJournalLines: diskTail.length > sniperState.journal.length ? diskTail : undefined,
          activeWatchNotes: Object.values(sniperState.watchNotes).map((w) => ({
            symbol: w.symbol,
            side: w.side,
            price: w.price,
            note: w.note,
            ...(w.triggerPrice ? { triggerPrice: w.triggerPrice, triggerSide: w.triggerSide ?? null } : {}),
            ...(w.invalidatePrice ? { invalidatePrice: w.invalidatePrice } : {}),
            ageMin: Math.max(0, Math.round((nowMs - w.atMs) / 60_000)),
          })),
          lessons: sniperState.lessons,
          excludedSymbols: sniperState.excludedSymbols,
        };
        summary = `读取日记 ${Math.min(limit, sniperState.journal.length)} 条 · 守则 ${sniperState.lessons.length} 条`;
      } else if (name === 'update_sniper_lessons') {
        const action = String(parsed.action ?? '').trim();
        if (action === 'add_lesson') {
          const text = String(parsed.lesson ?? '').trim().slice(0, 180);
          if (!text) throw new Error('lesson 不能为空');
          if (!sniperState.lessons.includes(text)) {
            sniperState.lessons = [...sniperState.lessons, text].slice(-25);
          }
          appendSniperJournal(sniperState, { kind: 'note', symbol: null, summary: `沉淀守则：${text}` }, traderId);
          resultObj = { ok: true, lessonsCount: sniperState.lessons.length, lessons: sniperState.lessons };
          summary = `新增守则(${sniperState.lessons.length}): ${text.slice(0, 48)}`;
        } else if (action === 'remove_lesson') {
          const text = String(parsed.lesson ?? '').trim();
          const before = sniperState.lessons.length;
          sniperState.lessons = sniperState.lessons.filter((l) => l !== text && !l.includes(text));
          resultObj = { ok: true, removed: before - sniperState.lessons.length, lessonsCount: sniperState.lessons.length };
          summary = `移除守则 ${before - sniperState.lessons.length} 条`;
        } else if (action === 'exclude_symbol') {
          const sym = normalizeSymbol(String(parsed.symbol ?? ''));
          if (!sym) throw new Error('symbol 不能为空');
          if (!sniperState.excludedSymbols.includes(sym)) {
            sniperState.excludedSymbols = [...sniperState.excludedSymbols, sym].slice(-40);
          }
          appendSniperJournal(sniperState, { kind: 'reject', symbol: sym, summary: `加入雷达永久排雷黑名单` }, traderId);
          resultObj = { ok: true, excludedSymbols: sniperState.excludedSymbols };
          summary = `永久排雷 ${sym}`;
        } else if (action === 'unexclude_symbol') {
          const sym = normalizeSymbol(String(parsed.symbol ?? ''));
          sniperState.excludedSymbols = sniperState.excludedSymbols.filter((s) => s !== sym);
          resultObj = { ok: true, excludedSymbols: sniperState.excludedSymbols };
          summary = `移出排雷 ${sym}`;
        } else {
          throw new Error(`未知 action：${action}`);
        }
      } else {
        resultObj = { ok: false, error: `未知工具：${name}` };
        summary = `未知工具 ${name}`;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      resultObj = { ok: false, error: msg };
      summary = `异常: ${msg.slice(0, 80)}`;
    }

    toolTrace.push({
      round,
      tool: name,
      argsSummary: rawArgs.trim().slice(0, 140),
      resultSummary: summary,
      durationMs: Date.now() - t0,
    });
    return JSON.stringify(resultObj);
  };

  // 构建持久化前缀（cacheStable=true：仅将上次压缩边界已固化的守则/黑名单放进前缀，
  // 运行期新增 lessons/excludedSymbols 通过尾部增量随本轮事件注入，彻底保住 ≥93% Prompt 缓存！）
  const persistedCtx = readSniperContext(traderId);
  const systemPrompt = SOLO_COMMANDER_V2_AGENT_SYSTEM_PROMPT;
  const baseEventText = buildWakeEventMessage(input, nowMs);
  const lessonsDelta = buildSniperDynamicLessonsDelta(persistedCtx, {
    lessons: sniperState.lessons,
    excludedSymbols: sniperState.excludedSymbols,
  });
  const userEventText = lessonsDelta ? `${baseEventText}\n\n${lessonsDelta}` : baseEventText;
  const messages: ChatMessage[] = [
    ...buildSniperConversationPrefix(systemPrompt, persistedCtx, { cacheStable: true }),
    { role: 'user', content: userEventText },
  ];

  const ac = new AbortController();
  const timeoutMs = Math.max(15_000, Math.min(360_000, timeoutSeconds * 1000));
  const timer = setTimeout(() => ac.abort(new Error('Solo Commander V2 多轮工具研判超时')), timeoutMs);
  const onParentAbort = () => ac.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ac.abort(signal.reason);
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }

  let totalLatencyMs = 0;
  let firstTtftMs: number | null = null;
  let promptTokens: number | null = null;
  let completionTokens: number | null = null;
  let cachedTokens: number | null = null;
  let reasoningTokens: number | null = null;
  let finalReport = '';
  let agentErrorMsg: string | null = null;
  const maxRounds = trigger === 'hourly_heartbeat' ? 4 : 8;
  const maxToolCalls = trigger === 'hourly_heartbeat' ? 6 : 16;
  let toolCallsUsed = 0;
  let zeroToolRetried = false;
  let detectedHallucinatedTrace = false;

  try {
    if (typeof model.chat !== 'function') {
      const res = await model.complete(systemPrompt, userEventText, { signal: ac.signal, maxTokens: 2048 });
      totalLatencyMs += res.latencyMs;
      if (typeof res.ttftMs === 'number' && Number.isFinite(res.ttftMs)) {
        firstTtftMs = res.ttftMs;
      }
      promptTokens = res.usage?.promptTokens ?? null;
      completionTokens = res.usage?.completionTokens ?? null;
      cachedTokens = res.usage?.cachedTokens ?? null;
      reasoningTokens = res.usage?.reasoningTokens ?? null;
      finalReport = res.text.trim() || '模型已响应（不支持多工具调用，建议换用支持原生工具调用的推理模型）。';
      rawResponses.push(res.text);
    } else {
      for (let round = 1; round <= maxRounds; round += 1) {
        const forceFinalText = round === maxRounds || toolCallsUsed >= maxToolCalls;
        const tCall = Date.now();
        const res = await model.chat(messages, {
          signal: ac.signal,
          maxTokens: forceFinalText ? 2048 : 4096,
          tools: SNIPER_AGENT_TOOL_SPECS,
          toolChoice: forceFinalText ? 'none' : 'auto',
        });
        totalLatencyMs += res.latencyMs ?? Date.now() - tCall;
        if (firstTtftMs === null && typeof res.ttftMs === 'number' && Number.isFinite(res.ttftMs)) {
          firstTtftMs = res.ttftMs;
        }
        if (res.usage?.promptTokens != null) promptTokens = (promptTokens ?? 0) + res.usage.promptTokens;
        if (res.usage?.completionTokens != null) completionTokens = (completionTokens ?? 0) + res.usage.completionTokens;
        if (res.usage?.cachedTokens != null) cachedTokens = (cachedTokens ?? 0) + res.usage.cachedTokens;
        if (res.usage?.reasoningTokens != null) reasoningTokens = (reasoningTokens ?? 0) + res.usage.reasoningTokens;
        if (res.reasoningContent?.trim()) thinkingBlocks.push(res.reasoningContent.trim());
        if (res.text.trim()) rawResponses.push(res.text.trim());

        const calls = Array.isArray(res.toolCalls) ? res.toolCalls : [];
        if (calls.length === 0 || forceFinalText) {
          const draftText = res.text.trim();
          const mimickedToolTrace = /^\[已调用工具\(\d+\):/m.test(draftText);
          if (mimickedToolTrace && toolCallsUsed === 0) {
            detectedHallucinatedTrace = true;
          }
          const needsRealToolCall =
            toolCallsUsed === 0 &&
            !forceFinalText &&
            !zeroToolRetried &&
            (mimickedToolTrace ||
              trigger === 'hourly_heartbeat' ||
              trigger === 'radar_hit' ||
              trigger === 'position_event');
          if (needsRealToolCall) {
            zeroToolRetried = true;
            messages.push({
              role: 'assistant',
              content: draftText || '（本轮未发起工具调用）',
            });
            messages.push({
              role: 'user',
              content:
                '⚠️ 系统硬拦截：你本轮尚未发起任何真实 Function Call（工具调用=0），严禁在正文手写 `[已调用工具(...)]` 或凭记忆编造实时价格与账户数据！请立即通过原生工具调用 `get_account_status` 与 `get_live_tape`（雷达命中时再调 K 线与盘口工具）核验真实数据后再输出播报。',
            });
            continue;
          }
          finalReport = stripSyntheticToolTraceHeader(draftText);
          break;
        }

        // 原样回传 assistant 工具调用 + 思考签名（100% 兼容 Gemini/DeepSeek/Anthropic）
        messages.push({
          role: 'assistant',
          content: res.text || '',
          toolCalls: calls,
          ...(res.reasoningContent ? { reasoningContent: res.reasoningContent } : {}),
          ...(res.thinkingBlocks ? { thinkingBlocks: res.thinkingBlocks } : {}),
        });

        // 并发执行只读查询工具，串行执行下单/改单/撤单/写日记工具
        const readOnlySet = new Set([
          'get_account_status',
          'get_klines',
          'get_orderbook_microstructure',
          'get_live_tape',
          'get_market_regime',
          'audit_trade_ticket',
          'get_recent_journal',
        ]);
        const remainingBudget = Math.max(1, maxToolCalls - toolCallsUsed);
        const batch = calls.slice(0, remainingBudget);
        toolCallsUsed += batch.length;

        const allReadOnly = batch.every((c) => readOnlySet.has(c.name));
        const results = allReadOnly
          ? await Promise.all(batch.map((c) => executeTool(round, c.name, c.arguments)))
          : await (async () => {
              const seq: string[] = [];
              for (const c of batch) seq.push(await executeTool(round, c.name, c.arguments));
              return seq;
            })();

        for (let i = 0; i < batch.length; i += 1) {
          const c = batch[i]!;
          messages.push({
            role: 'tool',
            toolCallId: c.id,
            toolName: c.name,
            content: results[i]!,
          });
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    agentErrorMsg = msg;
    finalReport = `AI 指挥官本轮研判中断（${msg.slice(0, 120)}），已有持仓继续由 30s 机械守卫保护，待下轮事件自动恢复。`;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }

  if (!finalReport) {
    finalReport =
      entriesPlaced > 0 || limitsPlaced > 0
        ? `Solo Commander V2 完成执行：成交 ${entriesPlaced} 笔，挂回踩限价单 ${limitsPlaced} 笔。`
        : toolTrace.length > 0
          ? `Solo Commander V2 完成 ${toolTrace.length} 步核验，本轮观望待命。`
          : 'Solo Commander V2 巡检完毕，保持待命。';
  }

  // 若本轮雷达命中后 AI 未开仓也未挂限价单，且未显式调用 record_journal_note，
  // 补写一条轻量冷却备忘，防止 3 分钟后后台雷达在同一原地价位重复唤醒烧 Token
  if (!agentErrorMsg && trigger === 'radar_hit' && radarHits.length > 0) {
    for (const hit of radarHits) {
      const sym = normalizeSymbol(hit.symbol);
      if (sniperState.positions[sym] || sniperState.pendingPlans[sym]) continue;
      if (sniperState.watchNotes[sym]?.atMs === nowMs) continue;
      sniperState.watchNotes[sym] = {
        symbol: sym,
        side: hit.side,
        note: 'AI 本轮已审未出击（自动 30m 原地去重，位移 ≥1% 立即重唤）',
        price: hit.lastPrice,
        atMs: nowMs,
        action: 'wait',
      };
    }
  }

  // 若整点播报成功输出，记入持久化日记与磁盘 journal.md
  if (trigger === 'hourly_heartbeat' && !agentErrorMsg) {
    appendSniperJournal(
      sniperState,
      {
        kind: 'heartbeat',
        symbol: null,
        summary: finalReport.replace(/\s+/g, ' ').slice(0, 220),
      },
      traderId,
    );
  }

  // 持久化本轮上下文（只存纯净 AI 结论，严禁往 assistant 消息前注入合成 `[已调用工具(...)]` 轨迹头，
  // 防止长程运行后模型在上下文少样本模仿中跳过真实 Function Call 伪造工具输出；
  // 完整工具调用明细已独立保存在 `decision_records.cot_trace` 中）。
  // 若本轮因瞬态网关故障或零工具伪造轨迹未获真实核验且未下任何单，则隔离不污染连续记忆！
  const unverifiedHallucination = toolCallsUsed === 0 && detectedHallucinatedTrace;
  const shouldPersistTurn =
    (!agentErrorMsg && !unverifiedHallucination) || entriesPlaced > 0 || limitsPlaced > 0;
  if (shouldPersistTurn) {
    await appendAndCompactSniperContext({
      traderId,
      persisted: persistedCtx,
      userEventText,
      assistantTurnText: finalReport,
      model,
      signal,
      nowMs,
      lessons: sniperState.lessons,
      excludedSymbols: sniperState.excludedSymbols,
    });
  } else {
    appendSniperJournal(
      sniperState,
      {
        kind: 'note',
        symbol: null,
        summary: unverifiedHallucination
          ? '本轮 AI 零工具调用且疑似伪造工具轨迹（已硬拦截并隔离未污染上下文）'
          : `本轮 AI 调用瞬态异常（已隔离未污染上下文）：${(agentErrorMsg ?? '未知异常').slice(0, 160)}`,
      },
      traderId,
    );
  }

  return {
    finalReport,
    systemPrompt,
    userEventText,
    thinkingBlocks,
    toolTrace,
    decisions,
    executionLog,
    candidateUpdates,
    entriesPlaced,
    limitsPlaced,
    latencyMs: totalLatencyMs,
    ttftMs: firstTtftMs,
    promptTokens,
    completionTokens,
    cachedTokens,
    reasoningTokens,
    rawResponses,
  };
}
