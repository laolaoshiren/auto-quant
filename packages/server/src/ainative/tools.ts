/**
 * AI 原生（实验）模式（`ai_native`）15 个确定性内置工具箱（`packages/server/src/ainative/tools.ts`）。
 *
 * 设计不变量：
 * 1. **KV 缓存前缀稳定**：`AI_NATIVE_TOOL_SPECS` 为静态不可变 15 工具清单，跨轮逐字节稳定；
 *    Schema 兼容 OpenAI / DeepSeek / Anthropic / Gemini（避免数组 `type: ['number','null']` 触发 Gemini 400）。
 * 2. **零 AI 心算**：筛币、技术指标、筹码分布、相关性/Beta、盘口滑点、精准仓位与 BTC 压测全部由确定性代码计算。
 * 3. **严格并发与防抖**：`executeAiNativeToolBatch` 通过 `Promise.allSettled` 并行执行同轮工具；
 *    10 个只读工具按 `(toolName, canonicalArgsJson)` 走单周期内存去重缓存（含同批 in-flight 合并）。
 * 4. **错误隔离与字节安全**：所有工具永不抛穿（Fail-Open 返回 `{ ok: false, error }`），
 *    每条返回值严格 `<= MAX_TOOL_RESULT_CHARS`（2,500 字符）且不拆断 UTF-16 代理对。
 * 5. **SQL 收口纪律**：本文件绝不直接执行 raw SQL，所有 DB 读写均委托既有 `store/` 仓储或注入依赖。
 */

import {
  AI_NATIVE_PLAYBOOK_TAGS,
  AI_NATIVE_SAFETY_BOUNDS,
  fmtBeijingTime,
  normalizeAiNativePlaybook,
  normalizeSymbol,
  type AiNativePlaybookRule,
  type AiNativePlaybookTag,
  type AiNativeToolTraceEntry,
  type AiSkippedOutcomeView,
  type Decision,
  type DecisionAction,
  type Kline,
  type PositionSide,
  type PositionView,
  type SymbolInfo,
  type Timeframe,
  type TradeCounterfactualView,
  type TradeRecord,
} from '@aq/shared';

import {
  estimateBookSlippage,
  type BookSlippageEstimate,
  type OrderBookDepthSnapshot,
  type ThinBookLevel,
} from '../binance/market.js';
import { stepDecimals } from '../binance/symbols.js';
import type { BinanceOpenInterestHist, BinancePremiumIndex } from '../binance/types.js';
import type { ToolCall, ToolSpec } from '../llm/types.js';
import { safeParseArgs } from '../managed/engine.js';
import {
  managedNotesStore,
  NOTE_MAX_COUNTEREXAMPLES,
  type ManagedNote,
  type UpsertNoteInput,
} from '../managed/notes.js';
import {
  clampThesisMaePct,
  managedThesisStore,
  resolveThesisTimeStopAt,
  type PositionThesis,
  type UpsertThesisInput,
} from '../managed/thesis.js';
import type { RadarBias } from '../radar/ai500.js';
import type { SymbolDerivativesFlow } from '../radar/derivativesFlow.js';
import {
  getSharedIntelHub,
  type IntelBriefQuery,
  type IntelBriefResult,
  type IntelBriefScope,
} from '../radar/intelHub.js';
import { computeSectorBreadth } from '../radar/sectorMap.js';
import { computeVolumeProfile } from '../radar/volumeProfile.js';
import { tradeCounterfactualsStore } from '../services/tradeQuality.js';
import { agentMemory, type AgentMemoryRow } from '../store/agentStore.js';
import {
  aiPlaybookRules,
  aiSkippedOutcomes,
  aiTrajectories,
  type AiSkippedOutcomeSummary,
  type PlaybookMutationFailure,
  type UpsertAiPlaybookRuleInput,
} from '../store/aiNativeStore.js';
import { trades as tradesRepo } from '../store/tradesRepo.js';
import {
  buildTradePlanCalculation,
  computeRollingCorrelationAndBeta,
  computeSymbolIndicatorsSummary,
  DEFAULT_HIGH_CORRELATION_THRESHOLD,
  DEFAULT_PORTFOLIO_SHOCKS_PCT,
  scanMarketUniverse,
  simulatePortfolioStress,
  type MarketScanCustomSort,
  type MarketScanFundingSign,
  type MarketScanPreset,
  type MarketScanRow,
  type StressPositionInput,
  type TradePlanSymbolRules,
} from './calculators.js';

/* -------------------------------------------------------------------------- */
/*  Constants                                                                  */
/* -------------------------------------------------------------------------- */

/** 单条工具返回 JSON 的硬字符上限（防上下文膨胀）。 */
export const MAX_TOOL_RESULT_CHARS = 2500;

/** `scan_market` 的 24h 成交额硬地板（USDT）。 */
export const MIN_SCAN_VOL_24H_USD = AI_NATIVE_SAFETY_BOUNDS.minQuoteVolume24hUsd;

/** `finalize.skippedCandidates` 单轮最大保留条数。 */
export const MAX_SKIPPED_CANDIDATES = 3;

const SCAN_PRESETS: readonly MarketScanPreset[] = [
  'momentum',
  'range_low',
  'range_high',
  'funding_extreme',
  'oi_surge',
  'rs_strong',
  'rs_weak',
  'top_volume',
  'custom',
];

const SCAN_CUSTOM_SORTS: readonly MarketScanCustomSort[] = [
  'volume',
  'change_desc',
  'change_asc',
  'abs_change',
  'funding_abs',
  'oi_change',
  'rs_desc',
  'rs_asc',
  'range_asc',
  'range_desc',
  'ai500_score',
];

const TOOL_TIMEFRAMES = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
type ToolTimeframe = (typeof TOOL_TIMEFRAMES)[number];
const TOOL_TIMEFRAME_SET = new Set<string>(TOOL_TIMEFRAMES);

const INTEL_SCOPES: readonly IntelBriefScope[] = [
  'all',
  'macro',
  'news',
  'announcements',
  'sentiment',
  'defi',
];

const SECTOR_TIMEFRAMES = ['1h', '4h', '24h'] as const;

export const AI_NATIVE_VALID_ACTIONS: ReadonlySet<DecisionAction> = new Set<DecisionAction>([
  'open_long',
  'open_short',
  'close_long',
  'close_short',
  'reduce_position',
  'add_to_position',
  'adjust_protection',
  'cancel_pending',
  'hold',
  'wait',
  'skip',
]);

/** 10 个只读工具名称集合（启用单周期 `(toolName, canonicalArgsJson)` 去重缓存）。 */
export const AI_NATIVE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set<string>([
  'scan_market',
  'inspect_symbol',
  'get_klines',
  'get_orderbook_depth',
  'get_derivatives_flow',
  'get_sector_breadth',
  'calc_trade_plan',
  'simulate_portfolio',
  'get_intel_brief',
  'query_track_record',
]);

/* -------------------------------------------------------------------------- */
/*  15 Static Byte-Stable Tool Specifications (KV Cache Prefix)                */
/* -------------------------------------------------------------------------- */

const RAW_TOOL_SPECS: ToolSpec[] = [
  {
    name: 'scan_market',
    description:
      '扫描全市场 USDT 永续合约（自动剔除稳定币、非加密资产与临近下架币），按 9 种预设或自定义条件精确排行。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        preset: {
          type: 'string',
          enum: [...SCAN_PRESETS],
          description:
            '筛币预设：momentum（综合动能）、range_low（24h区间下沿≤25%）、range_high（上沿≥75%）、funding_extreme（资金费率极值）、oi_surge（OI异动）、rs_strong（强于BTC）、rs_weak（弱于BTC）、top_volume（成交额）、custom（自定义）。',
        },
        minVol24hUsd: {
          type: 'number',
          description: '最小 24h 成交额（USDT），默认 3000000，硬地板 3000000。',
        },
        minChangePct: {
          type: 'number',
          description: '可选：24h 涨跌幅下限（%）。',
        },
        maxChangePct: {
          type: 'number',
          description: '可选：24h 涨跌幅上限（%）。',
        },
        fundingSign: {
          type: 'string',
          enum: ['pos', 'neg', 'any'],
          description: '可选：资金费率正负筛选（pos/neg/any，默认 any）。',
        },
        sortBy: {
          type: 'string',
          enum: [...SCAN_CUSTOM_SORTS],
          description: '可选：preset=custom 时的排序字段（默认 volume）。',
        },
        limit: {
          type: 'integer',
          description: '返回条数（1..20，默认 12）。',
        },
      },
      required: ['preset'],
    },
  },
  {
    name: 'inspect_symbol',
    description:
      '深度体检单个合约标的：多周期精确技术指标（EMA20/50/200、RSI14、ATR14%、布林带、效率比ER、量比）、筹码分布（POC/VAH/VAL与上下筹码墙ATR距离，仅作参考提示非硬拦）、对BTC滚动相关性与Beta、资金费率/倒计时与基差。自动加入本轮热观察池。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        symbol: {
          type: 'string',
          description: '合约代码（如 BTCUSDT、SOLUSDT）。',
        },
        timeframes: {
          type: 'array',
          items: { type: 'string', enum: [...TOOL_TIMEFRAMES] },
          description: '可选：待体检周期数组，默认 ["15m","1h","4h"]，最多 4 个。',
        },
        includeProfile: {
          type: 'boolean',
          description: '可选：是否计算 VolumeProfile 筹码分布与筹码墙（默认 true）。',
        },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_klines',
    description:
      '按需拉取单个标的的紧凑 OHLCV K 线表（UTC+8 时间、开高低收、成交额、主动买入占比%），自动加入本轮热观察池。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        symbol: {
          type: 'string',
          description: '合约代码（如 SOLUSDT）。',
        },
        timeframe: {
          type: 'string',
          enum: [...TOOL_TIMEFRAMES],
          description: 'K 线周期（1m/5m/15m/1h/4h/1d）。',
        },
        count: {
          type: 'integer',
          description: 'K 线根数（10..120，默认 30）。',
        },
      },
      required: ['symbol', 'timeframe'],
    },
  },
  {
    name: 'get_orderbook_depth',
    description:
      '查询实时 20 档盘口深度并模拟吃单滑点：返回价差(bps)、±0.5%/±1% 买卖盘厚度与不平衡度、预估市价滑点(bps & USD)及薄盘预警（小币种开仓前强烈建议调用）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        symbol: {
          type: 'string',
          description: '合约代码（如 SOLUSDT）。',
        },
        simNotionalUsd: {
          type: 'number',
          description: '可选：拟模拟市价下单的名义金额（USDT，默认按账户权益估算）。',
        },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_derivatives_flow',
    description:
      '查询衍生品资金流：1h/4h 多空强平额与主导方向（轧空/多杀多）、大户多空持仓比、全市场账户多空比、主动 Taker 买卖比及最近 12 期 OI 变化趋势（不可用时 Fail-Open）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        symbol: {
          type: 'string',
          description: '合约代码（如 ETHUSDT）。',
        },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_sector_breadth',
    description:
      '统计全市场涨跌家数、中位数涨跌幅、暴涨/暴跌数，以及 10 大加密核心板块（Majors/L1/L2/DeFi/AI/Meme/RWA/Gaming/Infra/Privacy）平均涨跌幅与领涨/领跌龙头。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        timeframe: {
          type: 'string',
          enum: [...SECTOR_TIMEFRAMES],
          description: '可选：统计时间窗口（1h/4h/24h，默认 24h）。',
        },
      },
    },
  },
  {
    name: 'calc_trade_plan',
    description:
      '【下单必用计算器】按交易所 tickSize/stepSize/minNotional 与实时盘口滑点精确计算开仓数量、名义价值、保证金、安全有效杠杆（自动降杠杆满足逐仓强平距≥2.5×SL）、预估强平价、往返手续费、滑点、扣费后净亏损/净盈利/真实盈亏比及物理安全带预检结果。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        symbol: {
          type: 'string',
          description: '合约代码（如 SOLUSDT）。',
        },
        side: {
          type: 'string',
          enum: ['long', 'short'],
          description: '交易方向：long 或 short。',
        },
        entryType: {
          type: 'string',
          enum: ['market', 'limit'],
          description: '入场方式：market（市价）或 limit（限价）。',
        },
        entryPrice: {
          type: 'number',
          description: '可选：limit 限价单的预期挂单价（市价单省略，自动取当前标记价）。',
        },
        stopLoss: {
          type: 'number',
          description: '必填：硬止损触发价（必须位于入场价亏损安全侧）。',
        },
        takeProfit: {
          type: 'number',
          description: '可选：固定止盈目标价；省略或传 null 表示无固定止盈（追踪吃大浪模式）。',
        },
        riskPct: {
          type: 'number',
          description: '必填：目标单笔净风险占权益百分比（0.2..5）。',
        },
        preferredLeverage: {
          type: 'number',
          description: '可选：期望杠杆倍数（1..20）；若不满足强平距≥2.5×SL 会自动下调。',
        },
      },
      required: ['symbol', 'side', 'entryType', 'stopLoss', 'riskPct'],
    },
  },
  {
    name: 'simulate_portfolio',
    description:
      '合并当前持仓与拟新开仓位做组合压力测试：返回总保证金/杠杆、等效 BTC 净 Beta 敞口、高相关（r≥0.70）仓位对（amplified_risk vs hedged）、最坏同时触损总风险（>20% 预警）及 BTC [-8,-5,-3,+3,+5,+8]% 冲击情景损益。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        proposed: {
          type: 'array',
          description: '可选：拟新增的候选开仓列表（省略则仅压测现有持仓）。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              symbol: { type: 'string', description: '合约代码。' },
              side: { type: 'string', enum: ['long', 'short'], description: '方向。' },
              notionalUsd: { type: 'number', description: '拟开仓名义金额（USDT）。' },
              stopLoss: { type: 'number', description: '计划硬止损价。' },
            },
            required: ['symbol', 'side', 'notionalUsd', 'stopLoss'],
          },
        },
      },
    },
  },
  {
    name: 'get_intel_brief',
    description:
      '0ms 内存只读外部实时情报（全部附来源与精确 UTC+8 北京时间，零幻觉）：宏观日历、币安公告、多源加密快讯、恐慌贪婪指数与 DefiLlama 稳定币/TVL 资金流。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: {
          type: 'string',
          enum: [...INTEL_SCOPES],
          description: '查询范围：all / macro / news / announcements / sentiment / defi。',
        },
        symbol: {
          type: 'string',
          description: '可选：按合约标的过滤公告与快讯（如 ETHUSDT）。',
        },
        limit: {
          type: 'integer',
          description: '可选：每类返回上限（1..25，默认 12）。',
        },
      },
      required: ['scope'],
    },
  },
  {
    name: 'query_track_record',
    description:
      '查询本机真实历史成交统计与反事实复盘记忆：胜率、均盈/均亏、盈利因子、手续费磨损、+4h/+12h 离场反事实统计、近期放弃机会（ai_skipped_outcomes）躲坑/踏空统计，以及匹配的 agent_memory 教训（优先返回 verifiedByCf=true）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        playbook: {
          type: 'string',
          enum: [...AI_NATIVE_PLAYBOOK_TAGS],
          description: '可选：按策略剧本标签过滤。',
        },
        regime: {
          type: 'string',
          description: '可选：按大盘格局关键字过滤。',
        },
        symbol: {
          type: 'string',
          description: '可选：按合约标的过滤。',
        },
        side: {
          type: 'string',
          enum: ['long', 'short'],
          description: '可选：按多空方向过滤。',
        },
        days: {
          type: 'integer',
          description: '可选：回看天数（1..365，默认 30）。',
        },
      },
    },
  },
  {
    name: 'update_notes',
    description:
      '维护跨轮观察笔记（按标的唯一替换，触发条件须含可验证数字价位/指标以支持触价唤醒），或在旧观察被证伪时标记 markCounterexample=true（累计 3 次自动退休）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        symbol: { type: 'string', description: '合约代码（如 SOLUSDT）。' },
        note: { type: 'string', description: '简明结构判断（≤240字）。' },
        triggerCondition: {
          type: 'string',
          description: '可验证的数字触发条件（如“回踩 148.5 放量企稳 → 多”）。',
        },
        bias: {
          type: 'string',
          enum: ['long', 'short', 'neutral'],
          description: '方向偏向：long / short / neutral。',
        },
        confidence: {
          type: 'number',
          description: '信心度（0..100）。',
        },
        markCounterexample: {
          type: 'boolean',
          description: '可选：true 表示为该标的既有笔记记录 1 次反例（≥3 次自动淘汰）。',
        },
      },
      required: ['symbol', 'note', 'triggerCondition', 'bias', 'confidence'],
    },
  },
  {
    name: 'update_thesis',
    description:
      '暂存/更新持仓结构化论点（支持对已有持仓更新，也支持为本轮即将新开的仓位提前暂存论点，待成交确认后安全落库防脏写）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        symbol: { type: 'string', description: '合约代码（如 BTCUSDT）。' },
        entryBasis: { type: 'string', description: '可选：核心入场依据。' },
        addTrigger: { type: 'string', description: '可选：顺势加仓触发条件。' },
        reduceTarget: { type: 'string', description: '可选：分批减仓/锁利目标。' },
        invalidation: { type: 'string', description: '可选：结构失效条件。' },
        timeStopHours: { type: 'number', description: '可选：无进展时间止损小时数（1..48）。' },
        maxAdverseExcursionPct: {
          type: 'number',
          description: '可选：极端插针灾难 MAE 硬线（价格口径 %）。',
        },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'update_playbook',
    description:
      '维护本机持久化自进化策略手册（ai_playbook_rules）。仅影响策略偏好，无权修改物理安全带。强约束：upsert 要求 sampleCount ≥ 5、最多 12 条活跃原则、3 次反例自动退休。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['upsert', 'retire', 'record_counterexample'],
          description: '操作类型：upsert 新增/更新、retire 退休、record_counterexample 记反例。',
        },
        ruleKey: {
          type: 'string',
          description: '规则唯一英文键（如 range_low_avoid_high_funding，≤64字）。',
        },
        title: { type: 'string', description: 'upsert 必填：简短中文标题（≤120字）。' },
        condition: { type: 'string', description: 'upsert 必填：适用市场/结构条件（≤400字）。' },
        guidance: { type: 'string', description: 'upsert 必填：可执行策略指引（≤600字）。' },
        evidenceTradeIds: {
          type: 'array',
          items: { type: 'integer' },
          description: '可选：支撑本规则的真实成交 tradeId 列表。',
        },
        sampleCount: {
          type: 'integer',
          description: 'upsert 必填：支撑样本笔数（必须 ≥ 5）。',
        },
        reason: {
          type: 'string',
          description: '可选：变更/退休/反例说明。',
        },
      },
      required: ['action', 'ruleKey'],
    },
  },
  {
    name: 'schedule_next_check',
    description:
      '预约下一次提前复查（一次性覆盖常规 15m 巡航间隔）。多次调用以最后一次为准，范围钳制 3..60 分钟。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        delayMinutes: {
          type: 'number',
          description: '距今多少分钟后复查（自动钳制至 3..60）。',
        },
        reason: {
          type: 'string',
          description: '预约复查的原因（如“SOL 逼近 148.5 支撑临界位”）。',
        },
        watchSymbols: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：重点关注的标的列表。',
        },
      },
      required: ['delayMinutes', 'reason'],
    },
  },
  {
    name: 'finalize',
    description:
      '【终结工具·必调】提交本轮结构化交易决策并结束循环。必须覆盖每个现有持仓（hold 或 close/reduce/add/adjust_protection）；开仓单必须给 stopLoss，takeProfit 可省略或传 null 表示追踪吃大浪；建议附带 1–3 个重点考察后放弃的 skippedCandidates 供后续反事实校准。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        marketSummary: {
          type: 'string',
          description: '本轮简明中文市场与组合总结。',
        },
        decisions: {
          type: 'array',
          description: '本轮完整决策列表。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              symbol: { type: 'string', description: '合约代码。' },
              action: {
                type: 'string',
                enum: [
                  'open_long',
                  'open_short',
                  'close_long',
                  'close_short',
                  'reduce_position',
                  'add_to_position',
                  'adjust_protection',
                  'cancel_pending',
                  'hold',
                  'wait',
                  'skip',
                ],
                description: '动作类型。',
              },
              playbook: {
                type: 'string',
                enum: [...AI_NATIVE_PLAYBOOK_TAGS],
                description: '可选：策略剧本标签。',
              },
              entryType: {
                type: 'string',
                enum: ['market', 'limit'],
                description: '可选：入场类型（market/limit，默认 market）。',
              },
              entryPrice: {
                type: 'number',
                description: '可选：limit 限价单挂单价。',
              },
              waitMinutes: {
                type: 'number',
                description: '可选：限价单最大等待分钟数（1..1440）。',
              },
              marginMode: {
                type: 'string',
                enum: ['isolated', 'cross'],
                description: '可选：保证金模式（默认 isolated）。',
              },
              leverage: { type: 'number', description: '可选：杠杆倍数（1..20）。' },
              positionSizeUsd: { type: 'number', description: '可选：名义仓位金额（USDT）。' },
              riskUsd: { type: 'number', description: '可选：单笔计划风险金额（USDT）。' },
              stopLoss: { type: 'number', description: '硬止损价（开仓必填）。' },
              takeProfit: {
                type: 'number',
                description: '可选：固定止盈价；省略或填 null 表示追踪无固定止盈。',
              },
              reducePercent: { type: 'number', description: '可选：减仓比例（1..100）。' },
              confidence: { type: 'number', description: '置信度（0..100）。' },
              reasoning: { type: 'string', description: '决策依据。' },
              thesis: {
                type: 'object',
                additionalProperties: false,
                description: '可选：开仓初始结构化论点。',
                properties: {
                  entryBasis: { type: 'string' },
                  addTrigger: { type: 'string' },
                  reduceTarget: { type: 'string' },
                  invalidation: { type: 'string' },
                  timeStopHours: { type: 'number' },
                  minProgressR: { type: 'number' },
                  maxAdverseExcursionPct: { type: 'number' },
                },
              },
            },
            required: ['symbol', 'action', 'reasoning'],
          },
        },
        skippedCandidates: {
          type: 'array',
          description: '可选：最多 3 个重点考察后决定放弃的候选标的（供 +4h/+12h/+24h 反事实校准）。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              symbol: { type: 'string', description: '合约代码。' },
              assumedSide: {
                type: 'string',
                enum: ['long', 'short'],
                description: '当时考察的假定方向。',
              },
              reason: { type: 'string', description: '简明放弃理由。' },
              playbook: {
                type: 'string',
                enum: [...AI_NATIVE_PLAYBOOK_TAGS],
                description: '可选：关联策略剧本。',
              },
            },
            required: ['symbol', 'assumedSide', 'reason'],
          },
        },
      },
      required: ['marketSummary', 'decisions'],
    },
  },
];

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/** 15 个静态字节级稳定 `ToolSpec`（保护全供应商 KV 缓存前缀）。 */
export const AI_NATIVE_TOOL_SPECS: readonly ToolSpec[] = deepFreeze(RAW_TOOL_SPECS);

/** `update_playbook` 单工具定义（供 `reflection.ts` 周期性统计反思复用）。 */
export const AI_NATIVE_UPDATE_PLAYBOOK_TOOL_SPEC: ToolSpec = AI_NATIVE_TOOL_SPECS.find(
  (t) => t.name === 'update_playbook',
)!;

/* -------------------------------------------------------------------------- */
/*  Public Types & Dependency Interfaces                                       */
/* -------------------------------------------------------------------------- */

export interface AiNativeSkippedCandidate {
  symbol: string;
  assumedSide: PositionSide;
  reason: string;
  playbook: AiNativePlaybookTag | null;
  refPrice: number | null;
}

export interface AiNativeScheduledCheck {
  delayMinutes: number;
  reason: string;
  watchSymbols: string[];
}

export interface AiNativePendingThesisUpdate {
  traderId: number;
  symbol: string;
  /** 若为已有持仓则为持仓方向；若为同轮新开仓暂存则可为 `null`（成交后由调用方补齐）。 */
  side: PositionSide | null;
  entryPrice: number | null;
  initialStopLoss: number | null;
  isOpenPosition: boolean;
  entryBasis?: string;
  addTrigger?: string;
  reduceTarget?: string;
  invalidation?: string;
  timeStopHours?: number;
  minProgressR?: number;
  maxAdverseExcursionPct?: number;
  nowMs: number;
}

export interface AiNativeFinalizePayload {
  marketSummary: string;
  decisions: Decision[];
  skippedCandidates: AiNativeSkippedCandidate[];
  mutatingSymbols: Set<string>;
  inlineTheses: Map<string, AiNativePendingThesisUpdate>;
}

export interface AiNativeNotesStorePort {
  upsertNote(input: UpsertNoteInput): { ok: true; note: ManagedNote } | { ok: false; reason: string };
  getNote(traderId: number, symbol: string): ManagedNote | null;
  recordCounterexample(
    traderId: number,
    symbol: string,
    reason?: string,
    nowMs?: number,
  ): { found: boolean; retired: boolean; counterexamples: number };
}

export interface AiNativeThesisStorePort {
  getActive(traderId: number, symbol: string): PositionThesis | null;
  upsertActive(input: UpsertThesisInput): PositionThesis;
}

export interface AiNativePlaybookStorePort {
  upsert(
    input: UpsertAiPlaybookRuleInput,
  ): { ok: true; rule: AiNativePlaybookRule; created: boolean } | PlaybookMutationFailure;
  recordCounterexample(
    traderId: number,
    ruleKey: string,
    options?: { note?: string; nowIso?: string; evidenceTradeId?: number },
  ): { ok: true; rule: AiNativePlaybookRule; autoRetired: boolean } | PlaybookMutationFailure;
  setStatus(
    traderId: number,
    ruleKey: string,
    status: 'active' | 'disabled' | 'retired',
    options?: { changeNote?: string; nowIso?: string },
  ): { ok: true; rule: AiNativePlaybookRule } | PlaybookMutationFailure;
}

export interface TrackRecordQueryFilter {
  playbook?: AiNativePlaybookTag;
  regime?: string;
  symbol?: string;
  side?: PositionSide;
  days: number;
}

export interface TrackRecordResult {
  filter: TrackRecordQueryFilter;
  count: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  avgWinUsd: number | null;
  avgLossUsd: number | null;
  profitFactor: number | null;
  totalNetPnlUsd: number;
  totalFeesUsd: number;
  feeDragPct: number | null;
  counterfactual: {
    evaluated: number;
    savedLoss: number;
    cutWinner: number;
    neutral: number;
    avgDelta4hPct: number | null;
    avgDelta12hPct: number | null;
  };
  skippedOutcomes: {
    summary: AiSkippedOutcomeSummary;
    recent: Array<{
      symbol: string;
      side: PositionSide;
      playbook: AiNativePlaybookTag | null;
      delta4hPct: number | null;
      delta12hPct: number | null;
      verdict: string | null;
      reason: string;
    }>;
  };
  lessons: Array<{
    tradeId: number;
    symbol: string;
    closeReason: string;
    netPnl: number;
    verifiedByCf: boolean;
    cfVerdict: string | null;
    lesson: string;
    tags: string[];
  }>;
}

export interface GlobalLongShortPoint {
  longAccount: number;
  shortAccount: number;
  timestamp: number;
}

export interface AiNativeToolDeps {
  /** 返回全市场 USDT 永续快照行（供 `scan_market`、`get_sector_breadth` 与参考价回落）。 */
  getUniverseRows: () => Promise<readonly MarketScanRow[]> | readonly MarketScanRow[];
  /** 拉取指定标的与周期的 K 线（旧→新）。 */
  getKlines: (symbol: string, timeframe: Timeframe, count: number) => Promise<readonly Kline[]>;
  /** 可选：读取实时 L2 盘口深度（默认 limit=20）。 */
  getOrderBookDepth?: (
    symbol: string,
    limit?: number,
  ) => Promise<OrderBookDepthSnapshot | null>;
  /** 可选：读取交易所合约精度规则（`SymbolInfo` 或 `TradePlanSymbolRules`）。 */
  getSymbolInfo?: (
    symbol: string,
  ) => Promise<SymbolInfo | TradePlanSymbolRules | null> | SymbolInfo | TradePlanSymbolRules | null;
  /** 可选：读取最新标记价（缺省回落 `getPremiumIndex` 或 universe 行）。 */
  getMarkPrice?: (symbol: string) => Promise<number | null> | number | null;
  /** 可选：读取资金费率 / 标记价 / 指数价 / 下次结算时间。 */
  getPremiumIndex?: (symbol: string) => Promise<BinancePremiumIndex | null>;
  /** 可选：读取衍生品强平流 / 大户比 / Taker 买卖比。 */
  getDerivativesFlow?: (symbol: string) => Promise<SymbolDerivativesFlow | null>;
  /** 可选：读取全市场账户多空比（`/futures/data/globalLongShortAccountRatio`）。 */
  getGlobalLongShortRatio?: (
    symbol: string,
    period?: '15m' | '1h',
    limit?: number,
  ) => Promise<readonly GlobalLongShortPoint[]>;
  /** 可选：读取最近 OI 历史（`/futures/data/openInterestHist`）。 */
  getOpenInterestHist?: (
    symbol: string,
    period?: '15m' | '1h',
    limit?: number,
  ) => Promise<readonly BinanceOpenInterestHist[]>;
  /** 可选：0ms 内存情报查询（缺省委托 `getSharedIntelHub().queryBrief`）。 */
  queryIntelBrief?: (query: IntelBriefQuery) => IntelBriefResult;
  /** 可选：历史战绩与复盘记忆查询（缺省走 `createDefaultTrackRecordReader`）。 */
  queryTrackRecord?: (
    traderId: number,
    filter: TrackRecordQueryFilter,
  ) => Promise<TrackRecordResult> | TrackRecordResult;
  /** 可选：观察笔记仓储（缺省 `managedNotesStore`）。 */
  notesStore?: AiNativeNotesStorePort;
  /** 可选：持仓论点仓储（缺省 `managedThesisStore`）。 */
  thesisStore?: AiNativeThesisStorePort;
  /** 可选：自进化策略手册仓储（缺省 `aiPlaybookRules`）。 */
  playbookStore?: AiNativePlaybookStorePort;
  /** 可选：标的发现热池注册回调（`inspect_symbol` / `get_klines` 等触发）。 */
  onSymbolDiscovered?: (symbol: string) => void;
  /** 可选：时间源（便于确定性单测）。 */
  now?: () => number;
}

export interface AiNativeToolCycleContext {
  traderId: number;
  equityUsd: number;
  availableMarginUsd: number;
  /** 当前已有持仓合计止损风险（USDT）。 */
  existingRiskUsd: number;
  openPositions: readonly PositionView[];
  pendingSymbols?: readonly string[];
  maxLeverage?: number;
  maxSingleRiskPct?: number;
  maxTotalRiskPct?: number;
  minStopLossFeeMultiple?: number;
  minLiqToSlMultiple?: number;
  takerFeeRate?: number;
  makerFeeRate?: number;
  nowMs?: number;
}

export interface AiNativeToolCycleState {
  /** 只读工具单周期去重缓存：`cacheKey -> serialized string`。 */
  readCache: Map<string, { ok: boolean; serialized: string; error?: string | null }>;
  /** 同轮并发去重 in-flight 映射（避免同批重复调用触发二次 IO）。 */
  inFlightRead: Map<string, Promise<{ ok: boolean; serialized: string; error?: string | null }>>;
  /** 本轮通过工具探索到的标的集合（已归一）。 */
  discoveredSymbols: Set<string>;
  /** 本轮 `update_notes(markCounterexample=true)` 暂存反例（finalize 成功后再统一落库）。 */
  stagedNoteCounterexamples: Map<string, { reason?: string; nowMs: number }>;
  /** 本轮 `update_thesis` 暂存的论点更新（含已有持仓与同轮新开仓）。 */
  pendingThesisUpdates: Map<string, AiNativePendingThesisUpdate>;
  /** 本轮预约的下次提前复查（最后一次调用生效）。 */
  scheduledCheck: AiNativeScheduledCheck | null;
  /** 本轮已接收的 `finalize` 载荷。 */
  finalized: AiNativeFinalizePayload | null;
  /** 本轮已缓存的全市场快照（避免同轮多次调用重复拉取）。 */
  universeRowsCache?: readonly MarketScanRow[];
}

export function createAiNativeToolCycleState(): AiNativeToolCycleState {
  return {
    readCache: new Map(),
    inFlightRead: new Map(),
    discoveredSymbols: new Set(),
    stagedNoteCounterexamples: new Map(),
    pendingThesisUpdates: new Map(),
    scheduledCheck: null,
    finalized: null,
  };
}

export interface ExecutedToolResult {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** 严格 `<= MAX_TOOL_RESULT_CHARS` 的 JSON 字符串（回传 `role: 'tool'` 消息）。 */
  content: string;
  ok: boolean;
  error?: string | null;
  cached: boolean;
  durationMs: number;
  traceEntry: AiNativeToolTraceEntry;
}

/* -------------------------------------------------------------------------- */
/*  Safe Serialization & Canonicalization Helpers                              */
/* -------------------------------------------------------------------------- */

function sliceWithoutBrokenSurrogate(text: string, end: number): string {
  if (end <= 0) return '';
  if (end >= text.length) return text;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    return text.slice(0, end - 1);
  }
  return text.slice(0, end);
}

/**
 * 将任意工具结果序列化为严格 `<= maxChars`（默认 2,500）字符的合法 JSON，
 * 且绝不拆断 UTF-16 代理对（UTF-8 安全）。
 */
export function serializeToolResult(
  payload: unknown,
  maxChars = MAX_TOOL_RESULT_CHARS,
): string {
  const budget = Math.max(64, Math.trunc(maxChars));
  let raw: string;
  try {
    raw = JSON.stringify(payload) ?? 'null';
  } catch (err) {
    raw = JSON.stringify({
      ok: false,
      error: `结果序列化失败: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  if (raw.length <= budget) return raw;

  const isOk =
    payload !== null &&
    typeof payload === 'object' &&
    'ok' in (payload as Record<string, unknown>)
      ? Boolean((payload as Record<string, unknown>).ok)
      : true;
  const originalChars = raw.length;
  const emptyEnvelope = JSON.stringify({
    ok: isOk,
    _truncated: true,
    originalChars,
    preview: '',
  });
  if (emptyEnvelope.length > budget) {
    return sliceWithoutBrokenSurrogate(JSON.stringify({ ok: isOk, _truncated: true }), budget);
  }

  let lo = 0;
  let hi = Math.min(raw.length, budget);
  let best = emptyEnvelope;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const preview = sliceWithoutBrokenSurrogate(raw, mid);
    const candidate = JSON.stringify({
      ok: isOk,
      _truncated: true,
      originalChars,
      preview,
    });
    if (candidate.length <= budget) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** 递归按键名排序生成稳定 JSON 字符串，用于单周期只读工具去重缓存键。 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalizeJson(item))).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(',')}}`;
}

function asFinite(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function asText(v: unknown, maxLen?: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  if (!trimmed) return undefined;
  if (maxLen !== undefined && trimmed.length > maxLen) {
    return `${sliceWithoutBrokenSurrogate(trimmed, Math.max(1, maxLen - 1))}…`;
  }
  return trimmed;
}

function asBool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  return undefined;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

function normalizePerpSymbol(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const clean = normalizeSymbol(raw);
  if (!clean) return '';
  return clean;
}

function recordDiscovered(
  symbol: string,
  state: AiNativeToolCycleState,
  deps: AiNativeToolDeps,
): void {
  if (!symbol) return;
  const isNew = !state.discoveredSymbols.has(symbol);
  state.discoveredSymbols.add(symbol);
  if (isNew) {
    try {
      deps.onSymbolDiscovered?.(symbol);
    } catch {
      // Fail-open: 热池注册失败绝不影响工具返回
    }
  }
}

async function loadUniverseRows(
  deps: AiNativeToolDeps,
  state: AiNativeToolCycleState,
): Promise<readonly MarketScanRow[]> {
  if (state.universeRowsCache) return state.universeRowsCache;
  const rows = await deps.getUniverseRows();
  state.universeRowsCache = Array.isArray(rows) ? rows : [];
  return state.universeRowsCache;
}

function findUniverseRow(
  rows: readonly MarketScanRow[],
  symbol: string,
): MarketScanRow | undefined {
  for (const r of rows) {
    if (r && typeof r.symbol === 'string' && normalizeSymbol(r.symbol) === symbol) {
      return r;
    }
  }
  return undefined;
}

function closesToReturns(closes: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i += 1) {
    const prev = closes[i - 1]!;
    const curr = closes[i]!;
    if (Number.isFinite(prev) && prev > 0 && Number.isFinite(curr) && curr > 0) {
      out.push((curr - prev) / prev);
    }
  }
  return out;
}

function normalizeSymbolRules(
  info: SymbolInfo | TradePlanSymbolRules | null | undefined,
): TradePlanSymbolRules | null {
  if (!info) return null;
  if (
    !Number.isFinite(info.tickSize) ||
    info.tickSize <= 0 ||
    !Number.isFinite(info.stepSize) ||
    info.stepSize <= 0
  ) {
    return null;
  }
  return {
    tickSize: info.tickSize,
    stepSize: info.stepSize,
    minQty: Number.isFinite(info.minQty) && info.minQty >= 0 ? info.minQty : 0,
    minNotional: Number.isFinite(info.minNotional) && info.minNotional >= 0 ? info.minNotional : 0,
    maxLeverage:
      'maxLeverage' in info &&
      typeof info.maxLeverage === 'number' &&
      Number.isFinite(info.maxLeverage)
        ? info.maxLeverage
        : undefined,
  };
}

function safeParseTags(tagsJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(tagsJson);
    if (Array.isArray(parsed)) {
      return parsed.filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
    }
  } catch {
    /* ignore malformed tags */
  }
  return [];
}

/* -------------------------------------------------------------------------- */
/*  Default SQLite Track-Record Reader (delegates strictly to store/ repos)   */
/* -------------------------------------------------------------------------- */

function summarizeTrackRecord(
  filter: TrackRecordQueryFilter,
  tradeRows: readonly TradeRecord[],
  cfRows: readonly TradeCounterfactualView[],
  skippedSummary: AiSkippedOutcomeSummary,
  skippedRecent: readonly AiSkippedOutcomeView[],
  memoryRows: readonly AgentMemoryRow[],
  regimeByTradeId?: ReadonlyMap<number, string>,
): TrackRecordResult {
  const regimeNeedle = filter.regime?.trim().toLowerCase() ?? '';
  const filteredTrades = tradeRows.filter((t) => {
    if (filter.symbol && normalizeSymbol(t.symbol) !== filter.symbol) return false;
    if (filter.side && t.side !== filter.side) return false;
    if (filter.playbook && (t.playbook ?? null) !== filter.playbook) return false;
    if (regimeNeedle) {
      const reg = (regimeByTradeId?.get(t.id) ?? '').toLowerCase();
      if (!reg.includes(regimeNeedle)) return false;
    }
    return true;
  });

  const tradeIdSet = new Set(filteredTrades.map((t) => t.id));
  let wins = 0;
  let losses = 0;
  let winSum = 0;
  let lossAbsSum = 0;
  let totalNetPnl = 0;
  let totalFees = 0;
  let sumAbsRawPnl = 0;

  for (const t of filteredTrades) {
    totalNetPnl += t.netPnl;
    totalFees += Math.abs(t.fee);
    sumAbsRawPnl += Math.abs(t.pnl);
    if (t.netPnl > 0) {
      wins += 1;
      winSum += t.netPnl;
    } else if (t.netPnl < 0) {
      losses += 1;
      lossAbsSum += Math.abs(t.netPnl);
    }
  }

  const count = filteredTrades.length;
  const winRatePct = count > 0 ? round2((wins / count) * 100) : null;
  const avgWinUsd = wins > 0 ? round4(winSum / wins) : null;
  const avgLossUsd = losses > 0 ? round4(lossAbsSum / losses) : null;
  const profitFactor = lossAbsSum > 0 ? round3(winSum / lossAbsSum) : null;
  const feeDragPct = sumAbsRawPnl > 0 ? round2((totalFees / sumAbsRawPnl) * 100) : null;

  const matchedCf = cfRows.filter((cf) => {
    if (filter.playbook || regimeNeedle) return tradeIdSet.has(cf.tradeId);
    if (filter.symbol && normalizeSymbol(cf.symbol) !== filter.symbol) return false;
    if (filter.side && cf.side !== filter.side) return false;
    return true;
  });

  let savedLoss = 0;
  let cutWinner = 0;
  let neutral = 0;
  const d4: number[] = [];
  const d12: number[] = [];
  for (const cf of matchedCf) {
    if (cf.verdict === 'saved_loss') savedLoss += 1;
    else if (cf.verdict === 'cut_winner') cutWinner += 1;
    else neutral += 1;
    if (typeof cf.delta4hPct === 'number' && Number.isFinite(cf.delta4hPct)) d4.push(cf.delta4hPct);
    if (typeof cf.delta12hPct === 'number' && Number.isFinite(cf.delta12hPct)) d12.push(cf.delta12hPct);
  }
  const avg = (arr: number[]): number | null =>
    arr.length > 0 ? round2(arr.reduce((s, x) => s + x, 0) / arr.length) : null;

  // 优先返回经过 +4h/+12h 反事实核验（verifiedByCf=true）的教训
  const sortedMemories = [...memoryRows]
    .filter((m) => {
      if (filter.symbol && normalizeSymbol(m.symbol) !== filter.symbol) return false;
      if (filter.playbook) {
        const tags = safeParseTags(m.tagsJson);
        const matchesTag = tags.some((tag) => tag.toLowerCase().includes(filter.playbook!));
        if (!matchesTag && !tradeIdSet.has(m.tradeId)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (a.verifiedByCf !== b.verifiedByCf) return a.verifiedByCf ? -1 : 1;
      return b.id - a.id;
    })
    .slice(0, 6);

  return {
    filter,
    count,
    wins,
    losses,
    winRatePct,
    avgWinUsd,
    avgLossUsd,
    profitFactor,
    totalNetPnlUsd: round4(totalNetPnl),
    totalFeesUsd: round4(totalFees),
    feeDragPct,
    counterfactual: {
      evaluated: matchedCf.length,
      savedLoss,
      cutWinner,
      neutral,
      avgDelta4hPct: avg(d4),
      avgDelta12hPct: avg(d12),
    },
    skippedOutcomes: {
      summary: {
        ...skippedSummary,
        dodgedRatePct:
          skippedSummary.dodgedRatePct !== null ? round2(skippedSummary.dodgedRatePct) : null,
        missedRatePct:
          skippedSummary.missedRatePct !== null ? round2(skippedSummary.missedRatePct) : null,
        avgDelta4hPct:
          skippedSummary.avgDelta4hPct !== null ? round2(skippedSummary.avgDelta4hPct) : null,
        avgDelta12hPct:
          skippedSummary.avgDelta12hPct !== null ? round2(skippedSummary.avgDelta12hPct) : null,
        avgDelta24hPct:
          skippedSummary.avgDelta24hPct !== null ? round2(skippedSummary.avgDelta24hPct) : null,
      },
      recent: skippedRecent.slice(0, 5).map((s) => ({
        symbol: s.symbol,
        side: s.intendedSide,
        playbook: s.playbook,
        delta4hPct: s.delta4hPct,
        delta12hPct: s.delta12hPct,
        verdict: s.verdict,
        reason: asText(s.reason, 80) ?? '',
      })),
    },
    lessons: sortedMemories.map((m) => ({
      tradeId: m.tradeId,
      symbol: m.symbol,
      closeReason: m.closeReason,
      netPnl: round4(m.netPnl),
      verifiedByCf: m.verifiedByCf,
      cfVerdict: m.cfVerdict,
      lesson: asText(m.lesson, 160) ?? '',
      tags: safeParseTags(m.tagsJson).slice(0, 4),
    })),
  };
}

/** 默认 SQLite 战绩查询器（完全复用既有 store/ 仓储，零直接 SQL）。 */
export function defaultQueryTrackRecord(
  traderId: number,
  filter: TrackRecordQueryFilter,
  nowMs = Date.now(),
): TrackRecordResult {
  const sinceIso = new Date(nowMs - filter.days * 24 * 3_600_000).toISOString();
  const allRecentTrades = tradesRepo
    .list(traderId, 500)
    .filter((t) => t.closedAt >= sinceIso);
  const cfRows = tradeCounterfactualsStore.listByTrader(traderId, sinceIso, 500);
  const skippedSummary = aiSkippedOutcomes.summarize(traderId, {
    sinceIso,
    symbol: filter.symbol,
    playbook: filter.playbook,
  });
  const skippedRecent = aiSkippedOutcomes.list(traderId, {
    limit: 5,
    sinceIso,
    symbol: filter.symbol,
    playbook: filter.playbook,
  });
  const memoryRows = filter.symbol
    ? agentMemory.forSymbol(traderId, filter.symbol, 20)
    : agentMemory.recent(traderId, 40);

  let regimeByTradeId: Map<number, string> | undefined;
  if (filter.regime) {
    const trajectories = aiTrajectories.listForExport(traderId, {
      limit: 500,
      sinceIso,
      order: 'desc',
    });
    regimeByTradeId = new Map<number, string>();
    for (const t of allRecentTrades) {
      const openedMs = Date.parse(t.openedAt);
      if (!Number.isFinite(openedMs)) continue;
      for (const tr of trajectories) {
        if (!tr.regime) continue;
        const trMs = Date.parse(tr.createdAt);
        if (!Number.isFinite(trMs)) continue;
        if (trMs <= openedMs + 60_000 && openedMs - trMs <= 2 * 3_600_000) {
          regimeByTradeId.set(t.id, tr.regime);
          break;
        }
      }
    }
  }

  return summarizeTrackRecord(
    filter,
    allRecentTrades,
    cfRows,
    skippedSummary,
    skippedRecent,
    memoryRows,
    regimeByTradeId,
  );
}

/* -------------------------------------------------------------------------- */
/*  Canonical Argument Normalization for Read-Only Cache Keys                  */
/* -------------------------------------------------------------------------- */

function normalizeReadOnlyArgsForKey(
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  switch (toolName) {
    case 'scan_market': {
      const presetRaw = asText(args.preset);
      const preset: MarketScanPreset =
        presetRaw && (SCAN_PRESETS as readonly string[]).includes(presetRaw)
          ? (presetRaw as MarketScanPreset)
          : 'momentum';
      const minVol = Math.max(
        MIN_SCAN_VOL_24H_USD,
        asFinite(args.minVol24hUsd) ?? MIN_SCAN_VOL_24H_USD,
      );
      const fundingSign: MarketScanFundingSign =
        args.fundingSign === 'pos' || args.fundingSign === 'neg' ? args.fundingSign : 'any';
      const limit = Math.round(clamp(asFinite(args.limit) ?? 12, 1, 20));
      const sortByRaw = asText(args.sortBy);
      const sortBy =
        sortByRaw && (SCAN_CUSTOM_SORTS as readonly string[]).includes(sortByRaw)
          ? sortByRaw
          : undefined;
      return {
        preset,
        minVol24hUsd: minVol,
        minChangePct: asFinite(args.minChangePct),
        maxChangePct: asFinite(args.maxChangePct),
        fundingSign,
        sortBy,
        limit,
      };
    }
    case 'inspect_symbol': {
      const sym = normalizePerpSymbol(args.symbol);
      const tfs = parseInspectTimeframes(args.timeframes);
      const includeProfile = asBool(args.includeProfile) ?? true;
      return { symbol: sym, timeframes: tfs, includeProfile };
    }
    case 'get_klines': {
      const sym = normalizePerpSymbol(args.symbol);
      const tf = parseToolTimeframe(args.timeframe) ?? '15m';
      const count = Math.round(clamp(asFinite(args.count) ?? 30, 10, 120));
      return { symbol: sym, timeframe: tf, count };
    }
    case 'get_orderbook_depth': {
      const sym = normalizePerpSymbol(args.symbol);
      const sim = asFinite(args.simNotionalUsd);
      return { symbol: sym, simNotionalUsd: sim !== undefined ? round2(clamp(sim, 0, 10_000_000)) : undefined };
    }
    case 'get_derivatives_flow':
      return { symbol: normalizePerpSymbol(args.symbol) };
    case 'get_sector_breadth': {
      const tf =
        args.timeframe === '1h' || args.timeframe === '4h' || args.timeframe === '24h'
          ? args.timeframe
          : '24h';
      return { timeframe: tf };
    }
    case 'get_intel_brief': {
      const scopeRaw = asText(args.scope);
      const scope =
        scopeRaw && (INTEL_SCOPES as readonly string[]).includes(scopeRaw) ? scopeRaw : 'all';
      const sym = normalizePerpSymbol(args.symbol) || undefined;
      const limit = Math.round(clamp(asFinite(args.limit) ?? 12, 1, 25));
      return { scope, symbol: sym, limit };
    }
    case 'query_track_record': {
      const playbook = normalizeAiNativePlaybook(asText(args.playbook)) ?? undefined;
      const regime = asText(args.regime, 60)?.toLowerCase();
      const symbol = normalizePerpSymbol(args.symbol) || undefined;
      const side = args.side === 'long' || args.side === 'short' ? args.side : undefined;
      const days = Math.round(clamp(asFinite(args.days) ?? 30, 1, 365));
      return { playbook, regime, symbol, side, days };
    }
    case 'calc_trade_plan':
      return {
        symbol: normalizePerpSymbol(args.symbol),
        side: args.side,
        entryType: args.entryType ?? args.entry_type,
        entryPrice: asFinite(args.entryPrice ?? args.entry_price),
        stopLoss: asFinite(args.stopLoss ?? args.stop_loss),
        takeProfit:
          args.takeProfit === null || args.take_profit === null
            ? null
            : asFinite(args.takeProfit ?? args.take_profit),
        riskPct: asFinite(args.riskPct ?? args.risk_pct),
        preferredLeverage: asFinite(args.preferredLeverage ?? args.preferred_leverage),
      };
    default:
      return args;
  }
}

function parseToolTimeframe(raw: unknown): ToolTimeframe | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return TOOL_TIMEFRAME_SET.has(trimmed) ? (trimmed as ToolTimeframe) : null;
}

function parseInspectTimeframes(raw: unknown): ToolTimeframe[] {
  if (!Array.isArray(raw) || raw.length === 0) return ['15m', '1h', '4h'];
  const out: ToolTimeframe[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const tf = parseToolTimeframe(item);
    if (tf && !seen.has(tf)) {
      seen.add(tf);
      out.push(tf);
      if (out.length >= 4) break;
    }
  }
  return out.length > 0 ? out : ['15m', '1h', '4h'];
}

/* -------------------------------------------------------------------------- */
/*  Finalize Payload Normalizer                                                */
/* -------------------------------------------------------------------------- */

const MUTATING_ACTIONS = new Set<DecisionAction>([
  'close_long',
  'close_short',
  'reduce_position',
  'add_to_position',
]);

export function buildAiNativeFinalizePayload(
  args: Record<string, unknown>,
  ctx: AiNativeToolCycleContext,
  universeRows?: readonly MarketScanRow[],
): AiNativeFinalizePayload {
  const nowMs = ctx.nowMs ?? Date.now();
  const marketSummary =
    asText(args.marketSummary ?? args.market_summary ?? args.summary, 1500) ??
    '完成本轮 AI 原生评估。';
  const rawDecisions = Array.isArray(args.decisions) ? args.decisions : [];

  const openPosBySym = new Map<string, PositionView>();
  for (const p of ctx.openPositions) {
    openPosBySym.set(normalizeSymbol(p.symbol), p);
  }
  const pendingSet = new Set(
    (ctx.pendingSymbols ?? []).map((s) => normalizeSymbol(s)).filter(Boolean),
  );

  const decisions: Decision[] = [];
  const covered = new Set<string>();
  const mutatingSymbols = new Set<string>();
  const inlineTheses = new Map<string, AiNativePendingThesisUpdate>();

  const maxLev = Math.max(
    1,
    Math.min(AI_NATIVE_SAFETY_BOUNDS.maxLeverage, Math.trunc(ctx.maxLeverage ?? AI_NATIVE_SAFETY_BOUNDS.maxLeverage)),
  );

  for (const rawItem of rawDecisions) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
    const obj = rawItem as Record<string, unknown>;
    const symbol = normalizePerpSymbol(obj.symbol);
    const rawAction = asText(obj.action) ?? '';
    const mappedAction = rawAction === 'add_position' ? 'add_to_position' : rawAction;
    if (!symbol || !AI_NATIVE_VALID_ACTIONS.has(mappedAction as DecisionAction)) continue;

    let action = mappedAction as DecisionAction;
    if (action === 'hold' && !openPosBySym.has(symbol)) {
      action = 'wait';
    }

    covered.add(symbol);
    if (MUTATING_ACTIONS.has(action)) {
      mutatingSymbols.add(symbol);
    }

    const entryTypeRaw = asText(obj.entryType ?? obj.entry_type);
    const entryType: 'market' | 'limit' | undefined =
      entryTypeRaw === 'limit' ? 'limit' : entryTypeRaw === 'market' ? 'market' : undefined;

    const rawEntryPrice = asFinite(obj.entryPrice ?? obj.entry_price ?? obj.limitPrice ?? obj.limit_price);
    const limitPrice = entryType === 'limit' && rawEntryPrice !== undefined && rawEntryPrice > 0 ? rawEntryPrice : null;

    const rawStopLoss = asFinite(obj.stopLoss ?? obj.stop_loss);
    const stopLoss = rawStopLoss !== undefined && rawStopLoss > 0 ? rawStopLoss : null;

    // 显式保留可选/可空 takeProfit: null（支持纯硬止损 + 追踪吃大浪）
    const rawTpVal = obj.takeProfit !== undefined ? obj.takeProfit : obj.take_profit;
    const parsedTp = rawTpVal === null ? null : asFinite(rawTpVal);
    const takeProfit = parsedTp !== undefined && parsedTp !== null && parsedTp > 0 ? parsedTp : null;

    const rawLev = asFinite(obj.leverage);
    const leverage =
      rawLev !== undefined && rawLev > 0
        ? Math.round(clamp(rawLev, 1, maxLev))
        : (openPosBySym.get(symbol)?.leverage ?? 0);

    const rawSize = asFinite(obj.positionSizeUsd ?? obj.position_size_usd);
    const positionSizeUsd = rawSize !== undefined && rawSize >= 0 ? round2(rawSize) : 0;

    const rawRiskUsd = asFinite(obj.riskUsd ?? obj.risk_usd);
    const riskUsd = rawRiskUsd !== undefined && rawRiskUsd >= 0 ? round4(rawRiskUsd) : 0;

    const rawConf = asFinite(obj.confidence);
    const confidence = rawConf !== undefined ? Math.round(clamp(rawConf, 0, 100)) : null;

    const rawReducePct = asFinite(obj.reducePercent ?? obj.reduce_percent);
    const reducePercent =
      rawReducePct !== undefined && rawReducePct > 0 ? round2(clamp(rawReducePct, 1, 100)) : null;

    const rawReduceQty = asFinite(obj.reduceQuantity ?? obj.reduce_quantity);
    const reduceQuantity = rawReduceQty !== undefined && rawReduceQty > 0 ? rawReduceQty : null;

    const rawWait = asFinite(obj.waitMinutes ?? obj.wait_minutes);
    const waitMinutes = rawWait !== undefined && rawWait > 0 ? Math.round(clamp(rawWait, 1, 1440)) : null;

    const marginModeRaw = asText(obj.marginMode ?? obj.margin_mode);
    const marginMode: 'isolated' | 'cross' | undefined =
      marginModeRaw === 'isolated' || marginModeRaw === 'cross' ? marginModeRaw : undefined;

    const playbook = normalizeAiNativePlaybook(asText(obj.playbook));
    const reasoning = asText(obj.reasoning, 800) ?? marketSummary;

    if (
      (action === 'open_long' || action === 'open_short') &&
      obj.thesis &&
      typeof obj.thesis === 'object' &&
      !Array.isArray(obj.thesis)
    ) {
      const th = obj.thesis as Record<string, unknown>;
      inlineTheses.set(symbol, {
        traderId: ctx.traderId,
        symbol,
        side: action === 'open_long' ? 'long' : 'short',
        entryPrice: limitPrice ?? null,
        initialStopLoss: stopLoss,
        isOpenPosition: false,
        entryBasis: asText(th.entryBasis ?? th.entry_basis, 400) ?? reasoning,
        addTrigger: asText(th.addTrigger ?? th.add_trigger, 300),
        reduceTarget: asText(th.reduceTarget ?? th.reduce_target, 300),
        invalidation: asText(th.invalidation, 300),
        timeStopHours: asFinite(th.timeStopHours ?? th.time_stop_hours),
        minProgressR: asFinite(th.minProgressR ?? th.min_progress_r),
        maxAdverseExcursionPct: asFinite(th.maxAdverseExcursionPct ?? th.max_adverse_excursion_pct),
        nowMs,
      });
    }

    const decision: Decision = {
      symbol,
      action,
      leverage,
      positionSizeUsd,
      ...(entryType ? { entryType } : {}),
      ...(marginMode ? { marginMode } : {}),
      ...(limitPrice !== null ? { limitPrice } : {}),
      ...(waitMinutes !== null ? { waitMinutes } : {}),
      stopLoss,
      takeProfit,
      confidence,
      riskUsd,
      reducePercent,
      reduceQuantity,
      reasoning,
      setupScore: null,
      setupScoreBasis: '',
      ...(playbook !== null ? { playbook } : {}),
      adjustments: [],
    };
    decisions.push(decision);
  }

  // 自动补齐遗漏的当前持仓 `hold`（与 `managed/engine.ts` 同等不变量：永不静默遗漏持仓）
  for (const pos of ctx.openPositions) {
    const sym = normalizeSymbol(pos.symbol);
    if (!covered.has(sym)) {
      covered.add(sym);
      decisions.push({
        symbol: sym,
        action: 'hold',
        leverage: pos.leverage,
        positionSizeUsd: round2(pos.notional),
        stopLoss: pos.stopLoss,
        takeProfit: pos.takeProfit,
        confidence: 70,
        riskUsd: 0,
        reducePercent: null,
        reduceQuantity: null,
        reasoning: '本轮 finalize 未显式列出该持仓，系统按不变量自动补齐 hold 继续按既有硬止损持有。',
        setupScore: null,
        setupScoreBasis: '',
        adjustments: ['auto_filled_hold'],
      });
    }
  }

  // 自动补齐遗漏的待成交限价挂单 `wait`
  for (const sym of pendingSet) {
    if (!covered.has(sym)) {
      covered.add(sym);
      decisions.push({
        symbol: sym,
        action: 'wait',
        leverage: 0,
        positionSizeUsd: 0,
        stopLoss: null,
        takeProfit: null,
        confidence: 70,
        riskUsd: 0,
        reducePercent: null,
        reduceQuantity: null,
        reasoning: '待成交限价挂单继续保留等待成交。',
        setupScore: null,
        setupScoreBasis: '',
        adjustments: ['auto_filled_wait'],
      });
    }
  }

  // 归一化 `skippedCandidates`（严格最多 3 条，去重）
  const rawSkipped = Array.isArray(args.skippedCandidates ?? args.skipped_candidates)
    ? ((args.skippedCandidates ?? args.skipped_candidates) as unknown[])
    : [];
  const skippedCandidates: AiNativeSkippedCandidate[] = [];
  const seenSkipped = new Set<string>();
  for (const item of rawSkipped) {
    if (skippedCandidates.length >= MAX_SKIPPED_CANDIDATES) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const symbol = normalizePerpSymbol(obj.symbol);
    if (!symbol || seenSkipped.has(symbol)) continue;
    const sideRaw = asText(obj.assumedSide ?? obj.assumed_side ?? obj.intendedSide ?? obj.side);
    const assumedSide: PositionSide = sideRaw === 'short' ? 'short' : 'long';
    const reason = asText(obj.reason, 240) ?? '综合优势不足，放弃入场';
    const playbook = normalizeAiNativePlaybook(asText(obj.playbook));
    const uRow = universeRows ? findUniverseRow(universeRows, symbol) : undefined;
    const refPrice =
      uRow && Number.isFinite(uRow.price) && uRow.price > 0 ? uRow.price : null;
    seenSkipped.add(symbol);
    skippedCandidates.push({
      symbol,
      assumedSide,
      reason,
      playbook,
      refPrice,
    });
  }

  return {
    marketSummary,
    decisions,
    skippedCandidates,
    mutatingSymbols,
    inlineTheses,
  };
}

/* -------------------------------------------------------------------------- */
/*  Individual Tool Dispatch                                                   */
/* -------------------------------------------------------------------------- */

async function dispatchTool(
  toolName: string,
  args: Record<string, unknown>,
  deps: AiNativeToolDeps,
  ctx: AiNativeToolCycleContext,
  state: AiNativeToolCycleState,
  nowMs: number,
): Promise<{ ok: boolean; payload: Record<string, unknown>; error?: string | null }> {
  switch (toolName) {
    /* (1) scan_market */
    case 'scan_market': {
      const presetRaw = asText(args.preset);
      const preset: MarketScanPreset =
        presetRaw && (SCAN_PRESETS as readonly string[]).includes(presetRaw)
          ? (presetRaw as MarketScanPreset)
          : 'momentum';
      const rawMinVol = asFinite(args.minVol24hUsd);
      const minVol24hUsd = Math.max(MIN_SCAN_VOL_24H_USD, rawMinVol ?? MIN_SCAN_VOL_24H_USD);
      const minChangePct = asFinite(args.minChangePct);
      const maxChangePct = asFinite(args.maxChangePct);
      const fundingSign: MarketScanFundingSign =
        args.fundingSign === 'pos' || args.fundingSign === 'neg' ? args.fundingSign : 'any';
      const sortByRaw = asText(args.sortBy);
      const sortBy: MarketScanCustomSort | undefined =
        sortByRaw && (SCAN_CUSTOM_SORTS as readonly string[]).includes(sortByRaw)
          ? (sortByRaw as MarketScanCustomSort)
          : undefined;
      const limit = Math.round(clamp(asFinite(args.limit) ?? 12, 1, 20));

      const rows = await loadUniverseRows(deps, state);
      const result = scanMarketUniverse(rows, {
        preset,
        minVol24hUsd,
        minChangePct,
        maxChangePct,
        fundingSign,
        sortBy,
        limit,
        nowMs,
      });

      const compactItems = result.items.map((it) => ({
        s: it.symbol,
        p: it.price,
        c24: it.change24hPct,
        ...(it.change1hPct !== undefined ? { c1h: it.change1hPct } : {}),
        ...(it.change4hPct !== undefined ? { c4h: it.change4hPct } : {}),
        rs: it.rsVsBtc24hPct,
        vM: round2(it.quoteVolume24hUsd / 1_000_000),
        oiM: it.openInterestUsd !== null ? round2(it.openInterestUsd / 1_000_000) : null,
        ...(it.oiChangePct !== undefined ? { oiChg: it.oiChangePct } : {}),
        fr: it.fundingRatePct,
        pos: it.rangePos24hPct,
        ...(it.pulseTag ? { pulse: it.pulseTag } : {}),
      }));

      return {
        ok: true,
        payload: {
          ok: true,
          preset: result.preset,
          minVol24hUsd,
          ...(rawMinVol !== undefined && rawMinVol < MIN_SCAN_VOL_24H_USD
            ? { note: `minVol24hUsd 已按流动性硬地板钳制至 ${MIN_SCAN_VOL_24H_USD}` }
            : {}),
          btc24h: result.btcChange24hPct,
          eligible: result.eligibleCount,
          matched: result.matchedCount,
          legend: 's=symbol,p=price,c24=24h%,rs=vsBTC%,vM=vol24h($M),oiM=OI($M),fr=funding%,pos=24hRange%(0底100顶)',
          items: compactItems,
        },
      };
    }

    /* (2) inspect_symbol */
    case 'inspect_symbol': {
      const symbol = normalizePerpSymbol(args.symbol);
      if (!symbol) {
        return { ok: false, payload: { ok: false, error: '缺少合法 symbol 参数' }, error: '缺少合法 symbol 参数' };
      }
      recordDiscovered(symbol, state, deps);

      const timeframes = parseInspectTimeframes(args.timeframes);
      const includeProfile = asBool(args.includeProfile) ?? true;
      const isBtc = symbol === 'BTCUSDT';

      const klineTasks: Array<{ key: string; sym: string; tf: Timeframe; count: number }> =
        timeframes.map((tf) => ({ key: `sym:${tf}`, sym: symbol, tf, count: 100 }));
      if (!isBtc) {
        if (!timeframes.includes('15m')) {
          klineTasks.push({ key: 'sym:15m_corr', sym: symbol, tf: '15m', count: 60 });
        }
        if (!timeframes.includes('1h')) {
          klineTasks.push({ key: 'sym:1h_corr', sym: symbol, tf: '1h', count: 60 });
        }
        klineTasks.push({ key: 'btc:15m', sym: 'BTCUSDT', tf: '15m', count: 60 });
        klineTasks.push({ key: 'btc:1h', sym: 'BTCUSDT', tf: '1h', count: 60 });
      }

      const [klineSettled, premSettled, infoSettled, rowsSettled] = await Promise.all([
        Promise.allSettled(klineTasks.map((t) => deps.getKlines(t.sym, t.tf, t.count))),
        deps.getPremiumIndex
          ? deps.getPremiumIndex(symbol).then(
              (v) => ({ ok: true as const, value: v }),
              () => ({ ok: false as const, value: null }),
            )
          : Promise.resolve({ ok: true as const, value: null }),
        deps.getSymbolInfo
          ? Promise.resolve(deps.getSymbolInfo(symbol)).then(
              (v) => ({ ok: true as const, value: v }),
              () => ({ ok: false as const, value: null }),
            )
          : Promise.resolve({ ok: true as const, value: null }),
        loadUniverseRows(deps, state).catch(() => [] as readonly MarketScanRow[]),
      ]);

      const fetchedMap = new Map<string, readonly Kline[]>();
      klineTasks.forEach((task, idx) => {
        const res = klineSettled[idx];
        if (res && res.status === 'fulfilled' && Array.isArray(res.value)) {
          fetchedMap.set(task.key, res.value);
        }
      });

      const klinesByTf: Record<string, readonly Kline[]> = {};
      for (const tf of timeframes) {
        const bars = fetchedMap.get(`sym:${tf}`);
        if (bars && bars.length > 0) klinesByTf[tf] = bars;
      }

      const rules = normalizeSymbolRules(infoSettled.value);
      const priceDecimals = rules ? stepDecimals(String(rules.tickSize)) : undefined;
      const indicators = computeSymbolIndicatorsSummary(klinesByTf, { priceDecimals });

      const uRow = findUniverseRow(rowsSettled, symbol);
      const prem = premSettled.value;
      const markPrice =
        asFinite(prem?.markPrice) ??
        indicators['15m']?.close ??
        indicators['1h']?.close ??
        indicators[timeframes[0]!]?.close ??
        (uRow && uRow.price > 0 ? uRow.price : null);
      const indexPrice = asFinite(prem?.indexPrice) ?? null;
      const basisPct =
        markPrice !== null && indexPrice !== null && indexPrice > 0
          ? round4(((markPrice - indexPrice) / indexPrice) * 100)
          : null;
      const fundingRateDec = asFinite(prem?.lastFundingRate) ?? (uRow?.fundingRate ?? null);
      const fundingRatePct =
        uRow?.fundingRatePct !== undefined && uRow.fundingRatePct !== null
          ? round4(uRow.fundingRatePct)
          : fundingRateDec !== null
            ? round4(fundingRateDec * 100)
            : null;
      const nextFundingMs = asFinite(prem?.nextFundingTime);
      const nextFundingInMinutes =
        nextFundingMs !== undefined && nextFundingMs > 0
          ? Math.round((nextFundingMs - nowMs) / 60_000)
          : null;

      // VolumeProfile（筹码墙仅作参考提示 ADVISORY，绝非硬拦）
      let volumeProfile: Record<string, unknown> | null = null;
      if (includeProfile) {
        const profileTf =
          klinesByTf['15m'] && klinesByTf['15m'].length >= 3
            ? '15m'
            : klinesByTf['1h'] && klinesByTf['1h'].length >= 3
              ? '1h'
              : timeframes.find((tf) => (klinesByTf[tf]?.length ?? 0) >= 3);
        const profileBars = profileTf ? klinesByTf[profileTf] : undefined;
        if (profileBars && profileTf) {
          const vp = computeVolumeProfile(profileBars, markPrice ?? undefined);
          if (vp) {
            const refAtr = indicators[profileTf]?.atr14 ?? indicators['15m']?.atr14 ?? null;
            const upperAtr =
              vp.upperWall && refAtr && refAtr > 0
                ? round2(Math.abs(vp.upperWall.price - vp.price) / refAtr)
                : null;
            const lowerAtr =
              vp.lowerWall && refAtr && refAtr > 0
                ? round2(Math.abs(vp.price - vp.lowerWall.price) / refAtr)
                : null;
            const advisories: string[] = [];
            if (upperAtr !== null && upperAtr <= 0.8) {
              advisories.push(`上方筹码阻力墙较近(${upperAtr}×ATR，参考提醒非硬拦)`);
            }
            if (lowerAtr !== null && lowerAtr <= 0.8) {
              advisories.push(`下方筹码支撑墙较近(${lowerAtr}×ATR，参考提醒非硬拦)`);
            }
            volumeProfile = {
              timeframe: profileTf,
              poc: round4(vp.poc),
              pocOffPct: vp.pocOffsetPct,
              val: round4(vp.val),
              vah: round4(vp.vah),
              pos: vp.pricePosition,
              upperWall: vp.upperWall
                ? {
                    p: round4(vp.upperWall.price),
                    offPct: vp.upperWall.offsetPct,
                    share: vp.upperWall.volumeShare,
                    atrDist: upperAtr,
                  }
                : null,
              lowerWall: vp.lowerWall
                ? {
                    p: round4(vp.lowerWall.price),
                    offPct: vp.lowerWall.offsetPct,
                    share: vp.lowerWall.volumeShare,
                    atrDist: lowerAtr,
                  }
                : null,
              advisoryOnly: true,
              ...(advisories.length > 0 ? { wallAdvisory: advisories.join('；') } : {}),
            };
          }
        }
      }

      // 对 BTC 滚动相关性与 Beta（15m / 1h）
      const btcCorrBeta = isBtc
        ? {
            '15m': { correlation: 1, beta: 1, sampleCount: klinesByTf['15m']?.length ?? 0 },
            '1h': { correlation: 1, beta: 1, sampleCount: klinesByTf['1h']?.length ?? 0 },
          }
        : {
            '15m': computeRollingCorrelationAndBeta(
              (klinesByTf['15m'] ?? fetchedMap.get('sym:15m_corr') ?? []).map((k) => k.close),
              (fetchedMap.get('btc:15m') ?? []).map((k) => k.close),
              36,
            ),
            '1h': computeRollingCorrelationAndBeta(
              (klinesByTf['1h'] ?? fetchedMap.get('sym:1h_corr') ?? []).map((k) => k.close),
              (fetchedMap.get('btc:1h') ?? []).map((k) => k.close),
              36,
            ),
          };

      return {
        ok: true,
        payload: {
          ok: true,
          symbol,
          markPrice,
          indexPrice,
          basisPct,
          fundingRatePct,
          nextFundingInMinutes,
          vol24hUsd: uRow ? Math.round(uRow.quoteVolume24h) : null,
          change24hPct: uRow ? round2(uRow.changePercent24h) : null,
          indicators,
          volumeProfile,
          vsBtc: btcCorrBeta,
        },
      };
    }

    /* (3) get_klines */
    case 'get_klines': {
      const symbol = normalizePerpSymbol(args.symbol);
      const tf = parseToolTimeframe(args.timeframe);
      if (!symbol || !tf) {
        const error = 'symbol 或 timeframe 无效（支持 1m/5m/15m/1h/4h/1d）';
        return { ok: false, payload: { ok: false, error }, error };
      }
      recordDiscovered(symbol, state, deps);

      const requested = Math.round(clamp(asFinite(args.count) ?? 30, 10, 120));
      const bars = await deps.getKlines(symbol, tf, requested);
      const fmtMode = tf === '1d' ? 'md' : tf === '4h' ? 'mdhm' : 'hm';
      const rows = bars.slice(-requested).map((k) => {
        const tbPct =
          k.quoteVolume > 0 ? Math.round((k.takerBuyQuote / k.quoteVolume) * 100) : 50;
        return [
          fmtBeijingTime(k.openTime, fmtMode),
          k.open,
          k.high,
          k.low,
          k.close,
          Math.round(k.quoteVolume),
          tbPct,
        ];
      });

      // 优先从最旧 K 线裁剪，尽量保持最新 K 线完整且合法 JSON <= MAX_TOOL_RESULT_CHARS
      let kept = rows;
      let droppedOldest = 0;
      const buildPayload = (slice: typeof rows, dropped: number): Record<string, unknown> => ({
        ok: true,
        symbol,
        timeframe: tf,
        requested,
        returned: slice.length,
        ...(dropped > 0 ? { droppedOldest: dropped } : {}),
        columns: 't_utc8,o,h,l,c,qVol,tbPct',
        bars: slice,
      });

      while (kept.length > 5 && JSON.stringify(buildPayload(kept, droppedOldest)).length > MAX_TOOL_RESULT_CHARS) {
        const trimBy = Math.max(1, Math.ceil(kept.length * 0.2));
        kept = kept.slice(trimBy);
        droppedOldest += trimBy;
      }

      return { ok: true, payload: buildPayload(kept, droppedOldest) };
    }

    /* (4) get_orderbook_depth */
    case 'get_orderbook_depth': {
      const symbol = normalizePerpSymbol(args.symbol);
      if (!symbol) {
        return { ok: false, payload: { ok: false, error: '缺少合法 symbol 参数' }, error: '缺少合法 symbol 参数' };
      }
      recordDiscovered(symbol, state, deps);
      if (!deps.getOrderBookDepth) {
        return {
          ok: true,
          payload: {
            ok: true,
            available: false,
            symbol,
            note: '盘口深度服务未注入（fail-open），小币种建议改挂限价单或控制仓位。',
          },
        };
      }
      const book = await deps.getOrderBookDepth(symbol, 20);
      if (!book) {
        return {
          ok: true,
          payload: {
            ok: true,
            available: false,
            symbol,
            note: '未能获取实时盘口深度（fail-open），小币种建议谨慎市价吃单。',
          },
        };
      }
      const defaultNotional = ctx.equityUsd > 0 ? Math.max(20, round2(ctx.equityUsd * 0.5)) : 100;
      const simNotionalUsd = round2(
        clamp(asFinite(args.simNotionalUsd) ?? defaultNotional, 0, 10_000_000),
      );
      const longSlip: BookSlippageEstimate = estimateBookSlippage(book, 'long', simNotionalUsd);
      const shortSlip: BookSlippageEstimate = estimateBookSlippage(book, 'short', simNotionalUsd);

      const levelRank: Record<ThinBookLevel, number> = { ok: 0, caution: 1, thin: 2 };
      const worstLevel: ThinBookLevel =
        levelRank[longSlip.thinBookLevel] >= levelRank[shortSlip.thinBookLevel]
          ? longSlip.thinBookLevel
          : shortSlip.thinBookLevel;
      const imb1Denom = book.bidNotional1Pct + book.askNotional1Pct;
      const imbalance1Pct =
        imb1Denom > 0
          ? round3(clamp((book.bidNotional1Pct - book.askNotional1Pct) / imb1Denom, -1, 1))
          : 0;

      return {
        ok: true,
        payload: {
          ok: true,
          available: true,
          symbol: book.symbol,
          bestBid: book.bestBid,
          bestAsk: book.bestAsk,
          midPrice: book.midPrice,
          spreadBps: round2(book.spreadBps),
          depth05Pct: {
            bidUsd: Math.round(book.bidNotional05Pct),
            askUsd: Math.round(book.askNotional05Pct),
            imbalance: round3(book.imbalance05Pct),
          },
          depth1Pct: {
            bidUsd: Math.round(book.bidNotional1Pct),
            askUsd: Math.round(book.askNotional1Pct),
            imbalance: imbalance1Pct,
          },
          simNotionalUsd,
          slippage: {
            long: {
              avgFill: longSlip.avgFillPrice,
              bps: round2(longSlip.slippageBps),
              usd: round4(longSlip.estSlippageUsd),
              full: longSlip.fullyFilled,
              level: longSlip.thinBookLevel,
            },
            short: {
              avgFill: shortSlip.avgFillPrice,
              bps: round2(shortSlip.slippageBps),
              usd: round4(shortSlip.estSlippageUsd),
              full: shortSlip.fullyFilled,
              level: shortSlip.thinBookLevel,
            },
          },
          thinBookLevel: worstLevel,
          thinBookAdvisory:
            worstLevel === 'thin'
              ? '薄盘高滑点预警：建议改挂被动限价单（limit）或放弃市价吃单。'
              : worstLevel === 'caution'
                ? '盘口偏薄：市价滑点中等，优先考虑 limit 或减小名义额。'
                : '盘口深度正常。',
        },
      };
    }

    /* (5) get_derivatives_flow */
    case 'get_derivatives_flow': {
      const symbol = normalizePerpSymbol(args.symbol);
      if (!symbol) {
        return { ok: false, payload: { ok: false, error: '缺少合法 symbol 参数' }, error: '缺少合法 symbol 参数' };
      }

      const [flowRes, globalLsRes, oiHistRes] = await Promise.allSettled([
        deps.getDerivativesFlow ? deps.getDerivativesFlow(symbol) : Promise.resolve(null),
        deps.getGlobalLongShortRatio
          ? deps.getGlobalLongShortRatio(symbol, '1h', 4)
          : Promise.resolve([]),
        deps.getOpenInterestHist
          ? deps.getOpenInterestHist(symbol, '1h', 12)
          : Promise.resolve([]),
      ]);

      const flow = flowRes.status === 'fulfilled' ? flowRes.value : null;
      const globalRows = globalLsRes.status === 'fulfilled' ? globalLsRes.value : [];
      const oiRows = oiHistRes.status === 'fulfilled' ? oiHistRes.value : [];

      let globalAccountLs: Record<string, unknown> | null = null;
      if (globalRows.length > 0) {
        const sorted = [...globalRows].sort((a, b) => a.timestamp - b.timestamp);
        const latest = sorted[sorted.length - 1]!;
        const first = sorted[0]!;
        const ratio = latest.shortAccount > 0 ? round3(latest.longAccount / latest.shortAccount) : null;
        const firstRatio = first.shortAccount > 0 ? first.longAccount / first.shortAccount : null;
        globalAccountLs = {
          ratio,
          delta:
            sorted.length >= 2 && ratio !== null && firstRatio !== null
              ? round3(ratio - firstRatio)
              : null,
          longAccountPct: round2(latest.longAccount * 100),
          shortAccountPct: round2(latest.shortAccount * 100),
        };
      }

      const sortedOi = [...oiRows]
        .filter((r) => Number.isFinite(Number(r.sumOpenInterestValue || r.sumOpenInterest)))
        .sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
        .slice(-12);

      const oiChangesPct: number[] = [];
      for (let i = 1; i < sortedOi.length; i += 1) {
        const prev = Number(sortedOi[i - 1]!.sumOpenInterestValue || sortedOi[i - 1]!.sumOpenInterest);
        const curr = Number(sortedOi[i]!.sumOpenInterestValue || sortedOi[i]!.sumOpenInterest);
        if (prev > 0 && Number.isFinite(curr)) {
          oiChangesPct.push(round2(((curr - prev) / prev) * 100));
        }
      }
      const oiFirst =
        sortedOi.length > 0
          ? Number(sortedOi[0]!.sumOpenInterestValue || sortedOi[0]!.sumOpenInterest)
          : null;
      const oiLast =
        sortedOi.length > 0
          ? Number(sortedOi[sortedOi.length - 1]!.sumOpenInterestValue || sortedOi[sortedOi.length - 1]!.sumOpenInterest)
          : null;
      const oiNetChangePct =
        oiFirst !== null && oiLast !== null && oiFirst > 0 && sortedOi.length >= 2
          ? round2(((oiLast - oiFirst) / oiFirst) * 100)
          : null;

      const available =
        Boolean(flow?.liquidations) ||
        Boolean(flow?.topTraderPositionRatio) ||
        Boolean(flow?.takerLongShortRatio) ||
        globalAccountLs !== null ||
        sortedOi.length > 0;

      return {
        ok: true,
        payload: {
          ok: true,
          available,
          symbol,
          liquidations: flow?.liquidations
            ? {
                h1: flow.liquidations.window1h,
                h4: flow.liquidations.window4h,
              }
            : null,
          topTraderLs: flow?.topTraderPositionRatio ?? null,
          globalAccountLs,
          takerBuySell: flow?.takerLongShortRatio ?? null,
          oiTrend:
            sortedOi.length > 0
              ? {
                  points: sortedOi.length,
                  latestUsdM: oiLast !== null ? round2(oiLast / 1_000_000) : null,
                  netChangePct: oiNetChangePct,
                  stepChangesPct: oiChangesPct,
                }
              : null,
          ...(!available ? { note: '衍生品流数据暂不可用（fail-open），可结合 K 线与盘口继续决策。' } : {}),
        },
      };
    }

    /* (6) get_sector_breadth */
    case 'get_sector_breadth': {
      const requestedTf: '1h' | '4h' | '24h' =
        args.timeframe === '1h' || args.timeframe === '4h' || args.timeframe === '24h'
          ? args.timeframe
          : '24h';
      const rows = await loadUniverseRows(deps, state);

      const pickChange = (r: MarketScanRow, tf: '1h' | '4h' | '24h'): number | undefined => {
        if (tf === '1h') return asFinite(r.change1hPct);
        if (tf === '4h') return asFinite(r.change4hPct);
        return asFinite(r.changePercent24h);
      };

      const hasRequested =
        requestedTf === '24h' || rows.some((r) => pickChange(r, requestedTf) !== undefined);
      const effectiveTf: '1h' | '4h' | '24h' = hasRequested ? requestedTf : '24h';

      const breadthRows = rows
        .map((r) => ({
          symbol: r.symbol,
          changePct: pickChange(r, effectiveTf) ?? Number.NaN,
          quoteVolumeUsd: r.quoteVolume24h,
        }))
        .filter((r) => Number.isFinite(r.changePct));

      const report = computeSectorBreadth(breadthRows, { includeEmptySectors: false });
      return {
        ok: true,
        payload: {
          ok: true,
          timeframe: effectiveTf,
          ...(effectiveTf !== requestedTf
            ? { note: `当前快照不含 ${requestedTf} 涨跌列，已回落至 24h 口径。` }
            : {}),
          total: report.total,
          up: report.upCount,
          down: report.downCount,
          flat: report.flatCount,
          advPct: report.advanceRatioPct,
          medianPct: report.medianChangePct,
          surge: report.surgeCount,
          crash: report.crashCount,
          sectors: report.sectors.map((s) => ({
            id: s.sector,
            label: s.label,
            n: s.count,
            up: s.upCount,
            dn: s.downCount,
            avg: s.avgChangePct,
            med: s.medianChangePct,
            top: s.leaders.slice(0, 2).map((l) => `${l.symbol.replace(/USDT$/i, '')}:${l.changePct}%`),
            bot: s.laggards.slice(0, 2).map((l) => `${l.symbol.replace(/USDT$/i, '')}:${l.changePct}%`),
          })),
        },
      };
    }

    /* (7) calc_trade_plan */
    case 'calc_trade_plan': {
      const symbol = normalizePerpSymbol(args.symbol);
      const side = args.side === 'long' || args.side === 'short' ? args.side : null;
      const entryTypeRaw = args.entryType ?? args.entry_type;
      const entryType = entryTypeRaw === 'market' || entryTypeRaw === 'limit' ? entryTypeRaw : null;
      const stopLoss = asFinite(args.stopLoss ?? args.stop_loss);
      const rawRiskPct = asFinite(args.riskPct ?? args.risk_pct);

      if (!symbol || !side || !entryType || stopLoss === undefined || rawRiskPct === undefined) {
        const error = '缺少必填参数：symbol / side / entryType / stopLoss / riskPct';
        return { ok: false, payload: { ok: false, error }, error };
      }
      if (rawRiskPct <= 0) {
        const error = `riskPct 必须为正数（收到 ${rawRiskPct}）`;
        return { ok: false, payload: { ok: false, error }, error };
      }

      recordDiscovered(symbol, state, deps);

      const maxSingleRiskPct = ctx.maxSingleRiskPct ?? AI_NATIVE_SAFETY_BOUNDS.maxSingleTradeRiskPct;
      const maxLeverage = Math.min(
        AI_NATIVE_SAFETY_BOUNDS.maxLeverage,
        Math.max(1, Math.trunc(ctx.maxLeverage ?? AI_NATIVE_SAFETY_BOUNDS.maxLeverage)),
      );
      const clampedRiskPct = clamp(rawRiskPct, 0.2, maxSingleRiskPct);
      const rawPrefLev = asFinite(args.preferredLeverage ?? args.preferred_leverage);
      const preferredLeverage =
        rawPrefLev !== undefined && rawPrefLev > 0
          ? Math.round(clamp(rawPrefLev, 1, maxLeverage))
          : undefined;
      const entryPrice = asFinite(args.entryPrice ?? args.entry_price);
      const rawTp = args.takeProfit !== undefined ? args.takeProfit : args.take_profit;
      const takeProfit = rawTp === null || rawTp === undefined ? null : asFinite(rawTp);
      if (rawTp !== null && rawTp !== undefined && takeProfit === undefined) {
        const error = 'takeProfit 必须为正数或 null';
        return { ok: false, payload: { ok: false, error }, error };
      }

      const [infoRaw, markRaw, rowsRaw, bookRaw] = await Promise.all([
        deps.getSymbolInfo ? Promise.resolve(deps.getSymbolInfo(symbol)).catch(() => null) : null,
        deps.getMarkPrice ? Promise.resolve(deps.getMarkPrice(symbol)).catch(() => null) : null,
        loadUniverseRows(deps, state).catch(() => [] as readonly MarketScanRow[]),
        deps.getOrderBookDepth ? deps.getOrderBookDepth(symbol, 20).catch(() => null) : null,
      ]);

      const rules = normalizeSymbolRules(infoRaw);
      if (!rules) {
        const error = `未找到 ${symbol} 的有效交易所合约精度规则（tickSize/stepSize）`;
        return { ok: false, payload: { ok: false, error }, error };
      }

      let markPrice = markRaw !== null && Number.isFinite(markRaw) && markRaw > 0 ? markRaw : null;
      if (markPrice === null) {
        const uRow = findUniverseRow(rowsRaw, symbol);
        if (uRow && uRow.price > 0) markPrice = uRow.price;
      }
      if (markPrice === null && bookRaw && bookRaw.midPrice > 0) {
        markPrice = bookRaw.midPrice;
      }
      if (markPrice === null) {
        const error = `无法获取 ${symbol} 当前标记价`;
        return { ok: false, payload: { ok: false, error }, error };
      }

      // 结合实时盘口估算吃单滑点 bps（按目标名义粗算）
      let estSlippageBps = 3;
      let slippageSource: 'orderbook' | 'default' = 'default';
      if (bookRaw) {
        const refEntry = entryType === 'limit' && entryPrice && entryPrice > 0 ? entryPrice : markPrice;
        const slFrac = Math.abs(refEntry - stopLoss) / refEntry;
        if (slFrac > 0 && ctx.equityUsd > 0) {
          const approxNotional = (ctx.equityUsd * (clampedRiskPct / 100)) / slFrac;
          const slip = estimateBookSlippage(bookRaw, side, Math.max(10, approxNotional));
          if (Number.isFinite(slip.slippageBps) && slip.slippageBps >= 0) {
            estSlippageBps = round2(Math.max(1, slip.slippageBps));
            slippageSource = 'orderbook';
          }
        }
      }

      const calc = buildTradePlanCalculation({
        symbol,
        side,
        entryType,
        markPrice,
        entryPrice,
        stopLoss,
        takeProfit: takeProfit ?? null,
        equityUsd: ctx.equityUsd,
        availableMarginUsd: ctx.availableMarginUsd,
        existingRiskUsd: ctx.existingRiskUsd,
        riskPct: clampedRiskPct,
        preferredLeverage,
        maxLeverage,
        maxSingleRiskPct,
        maxTotalRiskPct: ctx.maxTotalRiskPct ?? AI_NATIVE_SAFETY_BOUNDS.maxTotalRiskPct,
        minLiqToSlMultiple: ctx.minLiqToSlMultiple ?? AI_NATIVE_SAFETY_BOUNDS.minLiqToSlMultiple,
        minStopLossFeeMultiple: ctx.minStopLossFeeMultiple ?? 3,
        takerFeeRate: ctx.takerFeeRate ?? 0.0005,
        makerFeeRate: ctx.makerFeeRate ?? 0.0002,
        estSlippageBps,
        symbolRules: rules,
      });

      const inputClamps: string[] = [];
      if (rawRiskPct !== clampedRiskPct) {
        inputClamps.push(`riskPct ${rawRiskPct}% 已钳制至 ${clampedRiskPct}%（允许 0.2..${maxSingleRiskPct}%）`);
      }
      if (rawPrefLev !== undefined && preferredLeverage !== undefined && Math.round(rawPrefLev) !== preferredLeverage) {
        inputClamps.push(`preferredLeverage ${rawPrefLev}x 已钳制至 ${preferredLeverage}x`);
      }

      return {
        ok: true,
        payload: {
          ok: true,
          symbol,
          side,
          entryType,
          markPrice,
          estSlippageBps,
          slippageSource,
          ...calc,
          ...(inputClamps.length > 0 ? { inputClamps } : {}),
        },
      };
    }

    /* (8) simulate_portfolio */
    case 'simulate_portfolio': {
      const rawProposed = Array.isArray(args.proposed) ? args.proposed : [];
      const rows = await loadUniverseRows(deps, state).catch(() => [] as readonly MarketScanRow[]);

      const openStress: StressPositionInput[] = ctx.openPositions.map((p) => ({
        symbol: normalizeSymbol(p.symbol),
        side: p.side,
        notionalUsd: p.notional > 0 ? p.notional : p.quantity * (p.markPrice || p.entryPrice),
        entryPrice: p.entryPrice,
        markPrice: p.markPrice > 0 ? p.markPrice : p.entryPrice,
        stopLoss: p.stopLoss,
        marginUsed: p.marginUsed,
      }));

      const proposedStress: StressPositionInput[] = [];
      for (const item of rawProposed.slice(0, 10)) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const obj = item as Record<string, unknown>;
        const sym = normalizePerpSymbol(obj.symbol);
        const side = obj.side === 'short' ? 'short' : obj.side === 'long' ? 'long' : null;
        const notionalUsd = asFinite(obj.notionalUsd ?? obj.notional_usd);
        const stopLoss = asFinite(obj.stopLoss ?? obj.stop_loss);
        if (!sym || !side || !notionalUsd || notionalUsd <= 0 || !stopLoss || stopLoss <= 0) {
          continue;
        }
        const uRow = findUniverseRow(rows, sym);
        const markRaw =
          uRow && uRow.price > 0
            ? uRow.price
            : deps.getMarkPrice
              ? await Promise.resolve(deps.getMarkPrice(sym)).catch(() => null)
              : null;
        const markPrice =
          markRaw !== null && Number.isFinite(markRaw) && markRaw > 0
            ? markRaw
            : stopLoss * (side === 'long' ? 1.02 : 0.98);
        const estLev = Math.min(
          AI_NATIVE_SAFETY_BOUNDS.maxLeverage,
          Math.max(1, asFinite(obj.leverage) ?? 5),
        );
        proposedStress.push({
          symbol: sym,
          side,
          notionalUsd,
          entryPrice: markPrice,
          markPrice,
          stopLoss,
          marginUsed: round2(notionalUsd / estLev),
        });
      }

      const uniqueSyms = Array.from(
        new Set<string>([
          'BTCUSDT',
          ...openStress.map((p) => p.symbol),
          ...proposedStress.map((p) => p.symbol),
        ]),
      ).slice(0, 14);

      const returnsBySymbol = new Map<string, number[]>();
      const klineResults = await Promise.allSettled(
        uniqueSyms.map((s) => deps.getKlines(s, '1h', 48)),
      );
      uniqueSyms.forEach((sym, idx) => {
        const res = klineResults[idx];
        if (res && res.status === 'fulfilled' && res.value.length >= 11) {
          returnsBySymbol.set(sym, closesToReturns(res.value.map((k) => k.close)));
        }
      });

      const stress = simulatePortfolioStress({
        equityUsd: ctx.equityUsd,
        openPositions: openStress,
        proposed: proposedStress,
        returnsBySymbol,
        shocksPct: DEFAULT_PORTFOLIO_SHOCKS_PCT,
        highCorrelationThreshold: DEFAULT_HIGH_CORRELATION_THRESHOLD,
      });

      const maxTotalRiskPct = ctx.maxTotalRiskPct ?? AI_NATIVE_SAFETY_BOUNDS.maxTotalRiskPct;
      const riskWarning =
        stress.totalWorstCaseStopRiskPct > maxTotalRiskPct
          ? `最坏同时触损总风险 ${stress.totalWorstCaseStopRiskPct}% 超过 ${maxTotalRiskPct}% 红线，请缩仓、降相关或先收紧已有止损！`
          : null;

      return {
        ok: true,
        payload: {
          ok: true,
          openCount: openStress.length,
          proposedCount: proposedStress.length,
          totalMarginUsed: stress.totalMarginUsed,
          marginUtilizationPct: stress.marginUtilizationPct,
          totalNotionalUsd: stress.totalNotionalUsd,
          grossLeverage: stress.grossLeverage,
          netBtcBetaNotionalUsd: stress.netBtcBetaNotionalUsd,
          netBtcBetaRatio: stress.netBtcBetaRatio,
          totalWorstCaseStopRiskUsd: stress.totalWorstCaseStopRiskUsd,
          totalWorstCaseStopRiskPct: stress.totalWorstCaseStopRiskPct,
          ...(riskWarning ? { riskWarning } : {}),
          highCorrelationPairs: stress.highCorrelationPairs.slice(0, 8),
          scenarios: stress.scenarios.map((sc) => ({
            btcPct: sc.shockPct,
            pnlUsd: sc.totalPnlUsd,
            pnlPct: sc.totalPnlPct,
            stopped: sc.stoppedOutCount,
            ...(sc.stoppedOutSymbols.length > 0 ? { stoppedSyms: sc.stoppedOutSymbols } : {}),
          })),
        },
      };
    }

    /* (9) get_intel_brief */
    case 'get_intel_brief': {
      const scopeRaw = asText(args.scope);
      const scope: IntelBriefScope =
        scopeRaw && (INTEL_SCOPES as readonly string[]).includes(scopeRaw)
          ? (scopeRaw as IntelBriefScope)
          : 'all';
      const symbol = normalizePerpSymbol(args.symbol) || undefined;
      const limit = Math.round(clamp(asFinite(args.limit) ?? 12, 1, 25));

      const brief = deps.queryIntelBrief
        ? deps.queryIntelBrief({ scope, symbol, limit })
        : getSharedIntelHub().queryBrief({ scope, symbol, limit }, nowMs);

      return {
        ok: true,
        payload: {
          ok: true,
          enabled: brief.enabled,
          scope: brief.scope,
          symbol: brief.symbol,
          atUtc8: brief.generatedAtBeijing,
          macro: brief.macro.slice(0, Math.min(limit, 8)).map((m) => ({
            sev: m.severity,
            title: asText(m.title, 70),
            detail: asText(m.detail, 70),
            at: m.eventAtBeijing,
            ...(m.minutesUntil !== undefined ? { inMin: m.minutesUntil } : {}),
            src: m.source,
          })),
          announcements: brief.announcements.slice(0, Math.min(limit, 8)).map((a) => ({
            sev: a.severity,
            tag: a.tag,
            title: asText(a.evidenceTitle || a.title, 90),
            syms: a.symbols.slice(0, 4),
            at: a.eventAtBeijing,
            src: a.source,
          })),
          news: brief.news.slice(0, Math.min(limit, 10)).map((n) => ({
            sev: n.severity,
            src: n.sourceLabel || n.source,
            at: n.publishedAtBeijing,
            title: asText(n.title, 100),
            ...(n.symbols.length > 0 ? { syms: n.symbols.slice(0, 4) } : {}),
          })),
          sentiment: brief.sentiment
            ? {
                value: brief.sentiment.value,
                label: brief.sentiment.classification,
                d1: brief.sentiment.delta1d,
                d7: brief.sentiment.delta7d,
                at: fmtBeijingTime(brief.sentiment.updatedAt, 'minute'),
              }
            : null,
          defi: brief.defi
            ? {
                stableTotalB: brief.defi.stablecoins
                  ? round2(brief.defi.stablecoins.totalCirculatingUsd / 1e9)
                  : null,
                stable1dPct: brief.defi.stablecoins?.change1dPct ?? null,
                stable7dPct: brief.defi.stablecoins?.change7dPct ?? null,
                topChains: brief.defi.topChains.slice(0, 5).map((c) => ({
                  name: c.name,
                  tvlB: round2(c.tvlUsd / 1e9),
                  d1: c.change1dPct,
                  d7: c.change7dPct,
                })),
              }
            : null,
        },
      };
    }

    /* (10) query_track_record */
    case 'query_track_record': {
      const filter: TrackRecordQueryFilter = {
        playbook: normalizeAiNativePlaybook(asText(args.playbook)) ?? undefined,
        regime: asText(args.regime, 60),
        symbol: normalizePerpSymbol(args.symbol) || undefined,
        side: args.side === 'long' || args.side === 'short' ? args.side : undefined,
        days: Math.round(clamp(asFinite(args.days) ?? 30, 1, 365)),
      };
      const record = deps.queryTrackRecord
        ? await deps.queryTrackRecord(ctx.traderId, filter)
        : defaultQueryTrackRecord(ctx.traderId, filter, nowMs);
      return { ok: true, payload: { ok: true, ...record } };
    }

    /* (11) update_notes */
    case 'update_notes': {
      const symbol = normalizePerpSymbol(args.symbol);
      if (!symbol) {
        return { ok: false, payload: { ok: false, error: '缺少合法 symbol 参数' }, error: '缺少合法 symbol 参数' };
      }
      const notesStore = deps.notesStore ?? managedNotesStore;
      const markCe = asBool(args.markCounterexample ?? args.mark_counterexample) === true;

      if (markCe) {
        const reason = asText(args.reason ?? args.note, 160);
        const existing = notesStore.getNote(ctx.traderId, symbol);
        if (!existing) {
          return {
            ok: true,
            payload: { ok: true, found: false, symbol, counterexamples: 0, retired: false },
          };
        }
        const alreadyStaged = state.stagedNoteCounterexamples.has(symbol);
        const nextCount = existing.counterexamples + 1;
        const retired = nextCount >= NOTE_MAX_COUNTEREXAMPLES;
        if (!alreadyStaged) {
          state.stagedNoteCounterexamples.set(symbol, { reason, nowMs });
        }
        return {
          ok: true,
          payload: {
            ok: true,
            staged: true,
            found: true,
            symbol,
            counterexamples: nextCount,
            retired,
          },
        };
      }

      state.stagedNoteCounterexamples.delete(symbol);
      const biasRaw = asText(args.bias);
      const bias: RadarBias = biasRaw === 'long' || biasRaw === 'short' ? biasRaw : 'neutral';
      const confidence = Math.round(clamp(asFinite(args.confidence) ?? 70, 0, 100));
      const saved = notesStore.upsertNote({
        traderId: ctx.traderId,
        symbol,
        note: String(args.note ?? ''),
        triggerCondition: String(args.triggerCondition ?? args.trigger_condition ?? ''),
        bias,
        confidence,
        nowMs,
      });
      if (!saved.ok) {
        return { ok: false, payload: { ok: false, error: saved.reason }, error: saved.reason };
      }
      return {
        ok: true,
        payload: {
          ok: true,
          symbol: saved.note.symbol,
          bias: saved.note.bias,
          confidence: saved.note.confidence,
          triggerCondition: saved.note.triggerCondition,
          expiresAt: saved.note.expiresAt,
        },
      };
    }

    /* (12) update_thesis */
    case 'update_thesis': {
      const symbol = normalizePerpSymbol(args.symbol);
      if (!symbol) {
        return { ok: false, payload: { ok: false, error: '缺少合法 symbol 参数' }, error: '缺少合法 symbol 参数' };
      }
      const openPos = ctx.openPositions.find((p) => normalizeSymbol(p.symbol) === symbol);
      const prev = state.pendingThesisUpdates.get(symbol);
      const entryBasis = asText(args.entryBasis ?? args.entry_basis, 400);
      const addTrigger = asText(args.addTrigger ?? args.add_trigger, 300);
      const reduceTarget = asText(args.reduceTarget ?? args.reduce_target, 300);
      const invalidation = asText(args.invalidation, 300);
      const timeStopHours = asFinite(args.timeStopHours ?? args.time_stop_hours);
      const minProgressR = asFinite(args.minProgressR ?? args.min_progress_r);
      const maePct = asFinite(args.maxAdverseExcursionPct ?? args.max_adverse_excursion_pct);

      const merged: AiNativePendingThesisUpdate = {
        traderId: ctx.traderId,
        symbol,
        side: openPos ? openPos.side : (prev?.side ?? null),
        entryPrice: openPos ? openPos.entryPrice : (prev?.entryPrice ?? null),
        initialStopLoss: openPos ? (openPos.stopLoss ?? openPos.entryPrice) : (prev?.initialStopLoss ?? null),
        isOpenPosition: Boolean(openPos),
        entryBasis: entryBasis ?? prev?.entryBasis,
        addTrigger: addTrigger ?? prev?.addTrigger,
        reduceTarget: reduceTarget ?? prev?.reduceTarget,
        invalidation: invalidation ?? prev?.invalidation,
        timeStopHours: timeStopHours ?? prev?.timeStopHours,
        minProgressR: minProgressR ?? prev?.minProgressR,
        maxAdverseExcursionPct: maePct ?? prev?.maxAdverseExcursionPct,
        nowMs,
      };
      state.pendingThesisUpdates.set(symbol, merged);

      if (openPos) {
        const thesisStore = deps.thesisStore ?? managedThesisStore;
        let existing: PositionThesis | null = null;
        try {
          existing = thesisStore.getActive(ctx.traderId, symbol);
        } catch {
          existing = null;
        }
        const previewTimeStopAt =
          resolveThesisTimeStopAt({
            symbol,
            existing,
            timeStopHours: merged.timeStopHours,
            nowMs,
          }) ?? existing?.timeStopAt ?? null;
        const refEntry = existing ? existing.entryPrice : openPos.entryPrice;
        const refSl = existing ? existing.initialStopLoss : (openPos.stopLoss ?? openPos.entryPrice);
        const previewMae =
          clampThesisMaePct(merged.maxAdverseExcursionPct, refEntry, refSl) ??
          existing?.maxAdverseExcursionPct ??
          null;
        return {
          ok: true,
          payload: {
            ok: true,
            staged: true,
            mode: 'open_position',
            symbol,
            timeStopAt: previewTimeStopAt,
            maxAdverseExcursionPct: previewMae,
            note: '已有持仓论点已暂存：hold/adjust_protection 时随 finalize 落库；若同轮平仓/加减仓则延迟至成交确认后落地。',
          },
        };
      }

      return {
        ok: true,
        payload: {
          ok: true,
          staged: true,
          mode: 'pending_new_entry',
          symbol,
          note: '新开仓论点已暂存至 pendingThesisUpdates，将在本轮开仓成交后绑定落库。',
        },
      };
    }

    /* (13) update_playbook */
    case 'update_playbook': {
      const action = asText(args.action);
      const ruleKey = asText(args.ruleKey ?? args.rule_key, 64) ?? '';
      const playbookStore = deps.playbookStore ?? aiPlaybookRules;
      const nowIso = new Date(nowMs).toISOString();

      if (!ruleKey) {
        const error = 'ruleKey 不能为空';
        return { ok: false, payload: { ok: false, code: 'invalid_input', error }, error };
      }

      if (action === 'retire') {
        const res = playbookStore.setStatus(ctx.traderId, ruleKey, 'retired', {
          changeNote: asText(args.reason, 200) ?? 'AI 主动退休',
          nowIso,
        });
        if (!res.ok) {
          return {
            ok: false,
            payload: { ok: false, code: res.code, error: res.reason },
            error: res.reason,
          };
        }
        return {
          ok: true,
          payload: {
            ok: true,
            action: 'retire',
            ruleKey: res.rule.ruleKey,
            version: res.rule.version,
            status: res.rule.status,
          },
        };
      }

      if (action === 'record_counterexample') {
        const rawIds = Array.isArray(args.evidenceTradeIds ?? args.evidence_trade_ids)
          ? ((args.evidenceTradeIds ?? args.evidence_trade_ids) as unknown[])
          : [];
        const firstId = rawIds.map(asFinite).find((n) => n !== undefined && n > 0);
        const res = playbookStore.recordCounterexample(ctx.traderId, ruleKey, {
          note: asText(args.reason, 200),
          nowIso,
          ...(firstId !== undefined ? { evidenceTradeId: Math.trunc(firstId) } : {}),
        });
        if (!res.ok) {
          return {
            ok: false,
            payload: { ok: false, code: res.code, error: res.reason },
            error: res.reason,
          };
        }
        return {
          ok: true,
          payload: {
            ok: true,
            action: 'record_counterexample',
            ruleKey: res.rule.ruleKey,
            version: res.rule.version,
            status: res.rule.status,
            counterexamples: res.rule.counterexamples,
            effectiveWeight: round3(res.rule.effectiveWeight),
            autoRetired: res.autoRetired,
          },
        };
      }

      if (action === 'upsert') {
        const title = asText(args.title, 120) ?? '';
        const conditionText = asText(args.condition ?? args.conditionText, 400) ?? '';
        const guidanceText = asText(args.guidance ?? args.guidanceText, 600) ?? '';
        const sampleCount = Math.max(0, Math.trunc(asFinite(args.sampleCount ?? args.sample_count) ?? 0));
        const rawIds = Array.isArray(args.evidenceTradeIds ?? args.evidence_trade_ids)
          ? ((args.evidenceTradeIds ?? args.evidence_trade_ids) as unknown[])
          : [];
        const evidenceTradeIds = rawIds
          .map(asFinite)
          .filter((n): n is number => n !== undefined && n > 0)
          .map((n) => Math.trunc(n));

        const res = playbookStore.upsert({
          traderId: ctx.traderId,
          ruleKey,
          title,
          conditionText,
          guidanceText,
          sampleCount,
          evidenceTradeIds,
          changeNote: asText(args.reason, 200),
          nowIso,
        });
        if (!res.ok) {
          return {
            ok: false,
            payload: { ok: false, code: res.code, error: res.reason },
            error: res.reason,
          };
        }
        return {
          ok: true,
          payload: {
            ok: true,
            action: 'upsert',
            created: res.created,
            ruleKey: res.rule.ruleKey,
            version: res.rule.version,
            status: res.rule.status,
            sampleCount: res.rule.sampleCount,
            effectiveWeight: round3(res.rule.effectiveWeight),
          },
        };
      }

      const error = `不支持的 update_playbook action：${String(action ?? '')}（仅支持 upsert / retire / record_counterexample）`;
      return { ok: false, payload: { ok: false, code: 'invalid_input', error }, error };
    }

    /* (14) schedule_next_check */
    case 'schedule_next_check': {
      const rawDelay = asFinite(args.delayMinutes ?? args.delay_minutes);
      if (rawDelay === undefined) {
        const error = '缺少合法 delayMinutes 参数（3..60）';
        return { ok: false, payload: { ok: false, error }, error };
      }
      const minM = AI_NATIVE_SAFETY_BOUNDS.minScheduleCheckMinutes;
      const maxM = AI_NATIVE_SAFETY_BOUNDS.maxScheduleCheckMinutes;
      const delayMinutes = Math.round(clamp(rawDelay, minM, maxM));
      const reason = asText(args.reason, 240) ?? 'AI 预约复查';
      const rawWatch = Array.isArray(args.watchSymbols ?? args.watch_symbols)
        ? ((args.watchSymbols ?? args.watch_symbols) as unknown[])
        : [];
      const watchSymbols = Array.from(
        new Set(rawWatch.map(normalizePerpSymbol).filter(Boolean)),
      ).slice(0, 8);

      state.scheduledCheck = { delayMinutes, reason, watchSymbols };
      return {
        ok: true,
        payload: {
          ok: true,
          delayMinutes,
          clamped: Math.round(rawDelay) !== delayMinutes,
          reason,
          watchSymbols,
        },
      };
    }

    /* (15) finalize */
    case 'finalize': {
      const rows = state.universeRowsCache;
      const payload = buildAiNativeFinalizePayload(args, ctx, rows);
      state.finalized = payload;
      return {
        ok: true,
        payload: {
          ok: true,
          acceptedDecisions: payload.decisions.length,
          acceptedSkipped: payload.skippedCandidates.length,
        },
      };
    }

    default: {
      const error = `不支持的工具名：${toolName}`;
      return { ok: false, payload: { ok: false, error }, error };
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Public Single & Parallel Batch Executors                                   */
/* -------------------------------------------------------------------------- */

export interface ExecuteToolOptions {
  round: number;
  call: ToolCall;
  deps: AiNativeToolDeps;
  ctx: AiNativeToolCycleContext;
  state: AiNativeToolCycleState;
}

/**
 * 执行单次 `ai_native` 工具调用：
 * - JSON 参数解析与容错；
 * - 10 个只读工具按 `(toolName, canonicalArgsJson)` 走周期内去重缓存（含并发 in-flight 合并）；
 * - 异常完全隔离为 `{ ok: false, error }`；
 * - 返回值严格截断至 `<= MAX_TOOL_RESULT_CHARS`（2,500 字符）且附带精确耗时 `durationMs`。
 */
export async function executeAiNativeTool(
  options: ExecuteToolOptions,
): Promise<ExecutedToolResult> {
  const { round, call, deps, ctx, state } = options;
  const nowFn = deps.now ?? (() => Date.now());
  const startedMs = nowFn();
  const cycleNowMs = ctx.nowMs ?? startedMs;

  const parsed = safeParseArgs(call.arguments);
  if (!parsed.ok) {
    const error = `参数不是合法 JSON 对象: ${parsed.error}`;
    const content = serializeToolResult({ ok: false, error });
    const durationMs = Math.max(0, Math.round(nowFn() - startedMs));
    return {
      callId: call.id,
      toolName: call.name,
      args: {},
      content,
      ok: false,
      error,
      cached: false,
      durationMs,
      traceEntry: {
        round,
        callId: call.id,
        toolName: call.name,
        args: {},
        resultSummary: content,
        ok: false,
        error,
        cached: false,
        durationMs,
      },
    };
  }

  const rawArgs = parsed.args;
  const isReadOnly = AI_NATIVE_READ_ONLY_TOOLS.has(call.name);
  const normArgs = isReadOnly ? normalizeReadOnlyArgsForKey(call.name, rawArgs) : rawArgs;
  const cacheKey = isReadOnly ? `${call.name}:${canonicalizeJson(normArgs)}` : null;

  if (cacheKey) {
    const hit = state.readCache.get(cacheKey);
    if (hit) {
      const durationMs = Math.max(0, Math.round(nowFn() - startedMs));
      return {
        callId: call.id,
        toolName: call.name,
        args: normArgs,
        content: hit.serialized,
        ok: hit.ok,
        ...(hit.error ? { error: hit.error } : {}),
        cached: true,
        durationMs,
        traceEntry: {
          round,
          callId: call.id,
          toolName: call.name,
          args: normArgs,
          resultSummary: hit.serialized,
          ok: hit.ok,
          ...(hit.error ? { error: hit.error } : {}),
          cached: true,
          durationMs,
        },
      };
    }

    const pending = state.inFlightRead.get(cacheKey);
    if (pending) {
      const shared = await pending;
      const durationMs = Math.max(0, Math.round(nowFn() - startedMs));
      return {
        callId: call.id,
        toolName: call.name,
        args: normArgs,
        content: shared.serialized,
        ok: shared.ok,
        ...(shared.error ? { error: shared.error } : {}),
        cached: true,
        durationMs,
        traceEntry: {
          round,
          callId: call.id,
          toolName: call.name,
          args: normArgs,
          resultSummary: shared.serialized,
          ok: shared.ok,
          ...(shared.error ? { error: shared.error } : {}),
          cached: true,
          durationMs,
        },
      };
    }
  }

  const runPromise = (async (): Promise<{
    ok: boolean;
    serialized: string;
    error?: string | null;
  }> => {
    try {
      const out = await dispatchTool(call.name, rawArgs, deps, ctx, state, cycleNowMs);
      const serialized = serializeToolResult(out.payload);
      return { ok: out.ok, serialized, error: out.error ?? null };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const error = `工具 ${call.name} 执行异常: ${message}`;
      return {
        ok: false,
        serialized: serializeToolResult({ ok: false, error }),
        error,
      };
    }
  })();

  if (cacheKey) {
    state.inFlightRead.set(cacheKey, runPromise);
  }

  let outcome: { ok: boolean; serialized: string; error?: string | null };
  try {
    outcome = await runPromise;
    // 仅缓存成功的只读调用，临时性故障不污染同轮重试
    if (cacheKey && outcome.ok) {
      state.readCache.set(cacheKey, outcome);
    }
  } finally {
    if (cacheKey) {
      state.inFlightRead.delete(cacheKey);
    }
  }

  const durationMs = Math.max(0, Math.round(nowFn() - startedMs));
  return {
    callId: call.id,
    toolName: call.name,
    args: normArgs,
    content: outcome.serialized,
    ok: outcome.ok,
    ...(outcome.error ? { error: outcome.error } : {}),
    cached: false,
    durationMs,
    traceEntry: {
      round,
      callId: call.id,
      toolName: call.name,
      args: normArgs,
      resultSummary: outcome.serialized,
      ok: outcome.ok,
      ...(outcome.error ? { error: outcome.error } : {}),
      cached: false,
      durationMs,
    },
  };
}

/**
 * 使用 `Promise.allSettled` 并发执行同一轮内的多个工具调用（保持输入顺序返回）。
 * 若批次中同时包含 `finalize` 与其它工具，则先并发执行所有非 `finalize` 工具，
 * 再执行 `finalize`，确保 `update_notes` / `update_thesis` / `schedule_next_check` 等副作用先就绪。
 */
export async function executeAiNativeToolBatch(options: {
  round: number;
  calls: readonly ToolCall[];
  deps: AiNativeToolDeps;
  ctx: AiNativeToolCycleContext;
  state: AiNativeToolCycleState;
}): Promise<ExecutedToolResult[]> {
  const { round, calls, deps, ctx, state } = options;
  if (calls.length === 0) return [];

  const nonFinalizeIndices: number[] = [];
  const finalizeIndices: number[] = [];
  calls.forEach((c, idx) => {
    if (c.name === 'finalize') finalizeIndices.push(idx);
    else nonFinalizeIndices.push(idx);
  });

  const results = new Array<ExecutedToolResult>(calls.length);

  const settleGroup = async (indices: number[]): Promise<void> => {
    if (indices.length === 0) return;
    const settled = await Promise.allSettled(
      indices.map((idx) =>
        executeAiNativeTool({
          round,
          call: calls[idx]!,
          deps,
          ctx,
          state,
        }),
      ),
    );
    settled.forEach((entry, pos) => {
      const targetIdx = indices[pos]!;
      const call = calls[targetIdx]!;
      if (entry.status === 'fulfilled') {
        results[targetIdx] = entry.value;
      } else {
        const reason =
          entry.reason instanceof Error ? entry.reason.message : String(entry.reason);
        const error = `并发工具 ${call.name} 异常: ${reason}`;
        const content = serializeToolResult({ ok: false, error });
        results[targetIdx] = {
          callId: call.id,
          toolName: call.name,
          args: {},
          content,
          ok: false,
          error,
          cached: false,
          durationMs: 0,
          traceEntry: {
            round,
            callId: call.id,
            toolName: call.name,
            args: {},
            resultSummary: content,
            ok: false,
            error,
            cached: false,
            durationMs: 0,
          },
        };
      }
    });
  };

  await settleGroup(nonFinalizeIndices);
  // 若同批有多个 `finalize`，串行执行以保证最后一次调用状态确定
  for (const idx of finalizeIndices) {
    results[idx] = await executeAiNativeTool({
      round,
      call: calls[idx]!,
      deps,
      ctx,
      state,
    });
  }

  return results;
}
