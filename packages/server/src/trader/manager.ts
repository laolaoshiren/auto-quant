import {
  MOMENTUM_SNIPER_ENGINE_VERSION,
  PORTFOLIO_QUANT_ENGINE_VERSION,
  StrategyConfigSchema,
  buildAiNativeDefaultConfig,
  buildMomentumSniperDefaultConfig,
  buildPortfolioQuantDefaultConfig,
  clampAiManagedHardLimits,
  clampAiNativeConfig,
  clampMomentumSniperConfig,
  clampPortfolioQuantConfig,
  defaultStrategyConfig,
  isAiDriven,
  isAiNative,
  isMomentumSniper,
  isPortfolioAiAssistEnabled,
  isPortfolioQuant,
  isSniperAiConfirmEnabled,
  normalizeLlmProtocol,
  resolveFallbackTokenPricing,
  usesManagedRadar,
  type CircuitBreakerReading,
  type StrategyConfig,
  type StrategyRecord,
  type TokenPricingPerMillion,
  type TraderStatus,
} from '@aq/shared';
import { connectExchange, preflight, type ExchangeConnection, type PreflightCheck } from '../binance/bootstrap.js';
import { BinanceBroker } from '../binance/broker.js';
import type { BinanceEnvironment } from '../binance/endpoints.js';
import type { AccountState } from '../binance/account.js';
import { connectGate, gateEnvironmentOf, gateStartupChecks, type GateConnection } from '../gate/connection.js';
import { BinanceUserDataStream } from '../binance/ws.js';
import type { Vault } from '../crypto/vault.js';
import { createLogger } from '../logger.js';
import { env } from '../env.js';
import { MarketDataService } from '../market/service.js';
import { paperAccountState, paperPositionTotals } from '../binance/paperWallet.js';
import { LlmClient } from '../llm/client.js';
import type { ChatResult } from '../llm/types.js';
import { discoverModels } from '../llm/discovery.js';
import {
  aiModels,
  equity,
  exchanges,
  positions,
  resolveExplicitDefaultAiModel,
  runtimeLogs,
  settings,
  strategies,
  trades as tradeStore,
  traders,
} from '../store/repositories.js';
import { eventBus } from '../events.js';
import { checkConfigReachability } from '../risk/reachability.js';
import { createTradeReviewer } from '../managed/tradeReview.js';
import { AutoTrader, type DecisionModel } from './autoTrader.js';
import {
  checkAiNativeLiveAckError,
  isAiManagedUsingPresetModel,
  isAiNativeUsingPresetModel,
} from './aiNativeCycle.js';
import { ModelsDevStore, type ModelsDevLookup } from '../llm/modelsDev.js';
import { getTelegramNotifier } from '../services/telegramNotifier.js';
import {
  getSharedMarketStreams,
  startSharedMarketStreams,
  stopSharedMarketStreams,
} from '../radar/sharedMarketStreams.js';
import { computeOpenAccruedFundingSync } from '../v4/fundingAccrual.js';
import { runSelfCheck } from './selfcheckRunner.js';

const log = createLogger('manager');

/** 持久化机器人本次连续运行的起始时刻（ISO），仅在操作员主动启停时更新，跨服务重启保留。 */
const TRADER_STARTED_AT_PREFIX = 'trader_started_at:';

/**
 * 将 `LlmClient.chat()` 返回的 `ChatResult` 适配为 `DecisionModel.chat()` 返回形态，
 * 原样透传 `toolCalls` / `reasoningContent` / `thinkingBlocks` 等多轮工具调用必需字段。
 */
export function adaptClientChatResult(result: ChatResult) {
  return {
    text: result.text,
    latencyMs: result.latencyMs,
    ...(typeof result.ttftMs === 'number' && Number.isFinite(result.ttftMs)
      ? { ttftMs: result.ttftMs }
      : {}),
    usage: {
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      cachedTokens: result.usage.cachedTokens,
      reasoningTokens: result.usage.reasoningTokens,
    },
    ...(result.toolCalls !== undefined ? { toolCalls: result.toolCalls } : {}),
    ...(result.reasoningContent !== undefined
      ? { reasoningContent: result.reasoningContent }
      : {}),
    ...(result.thinkingBlocks !== undefined
      ? { thinkingBlocks: result.thinkingBlocks }
      : {}),
  };
}

/**
 * ══════════════════════════════════════════════════════════════════════════════
 *  **models.dev 模型档案 store（进程级单例）**（2026-10-14 接上）
 * ══════════════════════════════════════════════════════════════════════════════
 *
 * ## 它补什么
 *
 * 运行时 `GET /v1/models` **拿不到定价（`cost`）与知识截止（`knowledge`）** ——
 * `modelDiscovery.ts` 文件头的表格已经把这两个缺口写清楚了。
 * models.dev 用官方目录补上它们，以及 `tool_call` / `structured_output` /
 * `canonical_model_id`。
 *
 * ## 为什么是单例，而不是"每个机器人一个"
 *
 * ```
 *   · 快照是 5.6MB（gzip 0.54MB）—— 每个机器人存一份纯属浪费
 *   · 刷新循环要带 ETag 做条件请求 —— 多个 store 会各自拉一遍
 *   · 索引是纯数据（8,831 条），没有"每机器人不同"的部分
 * ```
 * ⚠️ 所以它放在**模块级**，在第一次装配时懒加载。
 *
 * ## 为什么 `load()` 是同步的、且失败不抛
 *
 * `discoverFromGateway` 在**装配路径**上（机器人启动时），而
 * "启动时要等一次网络"是这个项目明确要避免的形态。
 * 所以：
 * ```
 *   启动 → load() 同步读本地快照（有就有，没有就没有）→ 立刻可用
 *   后台 → 每日刷新一次（带 ETag，304 就跳过）
 * ```
 * ⚠️ 读不到快照时返回 `null`，`buildCatalog` 会把它当成"这次不补参数" ——
 * **不是错误**，机器人照常启动（与 `pluginProvidersPath` 读不到时同源）。
 *
 * ## 为什么刷新失败【绝不】清空
 *
 * 旧快照比"没有快照"好得多：定价与知识截止在一周内几乎不变，
 * 而"因为一次网络抖动就把参数全丢"会让调度器立刻失去依据。
 * 见 `ModelsDevStore.refresh` 的三态语义（`updated` / `not_modified` / `failed`）。
 */
let modelsDevStoreSingleton: ModelsDevStore | null = null;

/**
 * 取 models.dev 的查询函数（首次调用时同步装载快照并挂上刷新循环）。
 *
 * ⚠️ 返回 `null` 是**正常情况**（还没拉到过快照）—— 调用方照样传下去，
 * `buildCatalog` 会按"不补参数"处理。
 */
function modelsDevLookup(): ModelsDevLookup | null {
  if (modelsDevStoreSingleton === null) {
    const store = new ModelsDevStore({ dataDir: env.dataDir });
    const index = store.load();
    if (index === null) {
      /*
       * ⚠️ **不在这里同步拉网络** —— 那是启动路径，会拖慢机器人启动。
       * 直接挂上刷新循环：它会在后台拉第一次，拉到之后下一次装配就能用上。
       */
      log.info('models.dev 本地快照不存在，将在后台首次拉取（本次装配不补参数）。');
    } else {
      log.info(`models.dev 快照已装载：${index.byLeafName.size} 个叶子名。`);
    }
    store.startRefreshLoop();
    modelsDevStoreSingleton = store;
  }
  return modelsDevStoreSingleton.lookup();
}

/**
 * 解析模型的 Token 估算单价（USD / 1M tokens）：
 * 1. 免费模型名（`*-free`）直接按 `$0` 计；
 * 2. 优先使用运行期已装载的 `models.dev` 目录实时单价；
 * 3. 未命中时退回共享的内置参考价表；仍不认识则返回 `null`（不编造）。
 */
export function resolveModelTokenPricing(
  modelName: string | null | undefined,
  lookupOverride?: ModelsDevLookup | null,
): TokenPricingPerMillion | null {
  const raw = (modelName ?? '').trim();
  if (!raw) return null;
  if (/(?:^|[-/])free(?:$|[-/])/i.test(raw)) {
    return {
      input: 0,
      cacheRead: 0,
      output: 0,
      source: '免费通道',
      free: true,
    };
  }
  const lookup = lookupOverride !== undefined ? lookupOverride : modelsDevLookup();
  const match = lookup?.(raw);
  const cost = match?.entry.cost;
  if (
    cost &&
    Number.isFinite(cost.input) &&
    Number.isFinite(cost.output) &&
    cost.input >= 0 &&
    cost.output >= 0
  ) {
    const isFree = cost.input === 0 && cost.output === 0;
    return {
      input: cost.input,
      cacheRead: isFree ? 0 : (cost.cacheRead > 0 ? cost.cacheRead : cost.input),
      output: cost.output,
      source: `models.dev (${match.entry.canonicalId ?? match.entry.id ?? raw})`,
      ...(isFree ? { free: true } : {}),
    };
  }
  return resolveFallbackTokenPricing(raw);
}

/**
 * 一次调用的输出上限**下限**（token）—— 保证推理有地方可写。
 *
 * ## 为什么需要它（实盘实测，不是推测）
 *
 * provider 的 `max_tokens` 在不同端点上的行为**并不一致**，但有一种明确有害：
 * **推理与正文共享同一个额度**。而本系统的提示词很大（实测 `prompt_tokens`
 * 51161–278504、平均 107114），`reasoningEffort` 又是 `high` ——
 * **推理量随提示词规模一起涨**。
 *
 * 实测那台机器人（`ai_models.max_tokens = 16384`）：
 *
 *     #235   in 51521   out 16384   reasoning 16384   ← 推理吃满，正文 0
 *     #234   in 105846  out 30567   reasoning 28590   ← 推理 28590 > 16384
 *
 * `#235` 那一轮**正文一个字都没剩下**，而它仍然被记成 `success=1` ——
 * 从操作台上看只是"这一轮没什么可做的"。库里有 **8 次** `completion_tokens`
 * 正好等于 16384，也就是 **8 次把输出预算全部花在思考上**。
 *
 * ## 为什么是 131072（128k）
 *
 * 实测（直接对 `/chat/completions` 探边界）：这个 provider 接受 `max_tokens`
 * 到 **393,216**（传 `1000000` 被拒："the valid range of max_tokens is
 * [1, 393216]"）。而观测到的推理峰值只有 28,590 —— 65,536 本来也有余量。
 *
 * 取 131,072 是因为**下一步会提高思考档位**（`reasoning_effort` 实测支持
 * `low|medium|high|xhigh|max`，现在用的是 `high`）：档位越高推理越长，
 * 而推理与正文共享这个额度。128k 给"最难的那次决策"留出空间。
 *
 * ## 为什么不直接设成 provider 的上限（393,216）
 *
 * 那个数是**这个 provider** 的硬限。换一个 provider 可能低得多，而**设超上限
 * 会让整次调用以 400 失败**（决策直接没了）。128k 是一个跨 provider 相对安全
 * 的值，且远超实际需要。真正的空间约束在输入侧（见 `PROMPT_UTILISATION`）。
 *
 * ## 为什么是"下限"而不是直接覆盖
 *
 * 值可能来自数据库（控制台不暴露这个字段，但迁移与脚本可以写）。
 * 用一个下限意味着：**更高的配置照旧生效，更低的会被抬上来** ——
 * 而"更低"在当前契约下没有任何正当理由。
 *
 * 它**不增加正常开销**：`max_tokens` 是上限而不是预扣，模型不会因为它变大
 * 就多说废话。
 */
const MIN_MAX_TOKENS_FOR_REASONING = 131_072;

/**
 * **构造 `LlmClient` 时真正生效的 `maxTokens`**（抬到 `MIN_MAX_TOKENS_FOR_REASONING` 下限）。
 *
 * ⚠️ 交给交易循环的 `outputBudgetTokens` 必须用**同一个值**，而不是原始的
 * `ai_models.max_tokens`：空正文重试会把 `boostedOutputBudgetFor(outputBudgetTokens)`
 * 作为单次调用的 `maxTokens` 覆盖传下去（client 里 `override ?? this.maxTokens`）。
 * 若基准是原始值（建表默认 4096、常见 16384），重试预算会从实际的 131072
 * **被压到 16384/65536** —— 重试反而比失败那次预算更小，几乎必然再次截断
 * （2026-11-10 审查 #4）。
 */
export function clientMaxTokensFor(rowMaxTokens: number): number {
  return Math.max(rowMaxTokens, MIN_MAX_TOKENS_FOR_REASONING);
}

/**
 * 成交推送之后，隔多久去对一次账。
 *
 * 一笔平仓会连着推若干帧（部分成交、最后成交），而一次对账要为每个相关标的
 * 问一遍 `/fapi/v1/userTrades`。5 秒足够把「同一次平仓」的全部帧收进同一次对账，
 * 又短到操作员在界面上看不出延迟。
 */
const FILL_RECONCILE_DEBOUNCE_MS = 5_000;

/* -------------------------------------------------------------------------- */
/*  AI 模型的健康快照                                                          */
/* -------------------------------------------------------------------------- */

/**
 * 一个 AI 模型**最近一次调用**的结果。
 *
 * ## 为什么它必须存在（实测：控制台上什么都看不到）
 *
 * 2026-09-29 实测：网关连着 **12 次**回
 *
 * ```text
 * You have insufficient credits to make this request.
 * Please purchase more credits to continue using the service.   （HTTP 400）
 * ```
 *
 * 而**控制台上完全看不出来** —— 页面那片「AI 模型」的字段还是那个样子，
 * 用户只能去服务器上翻 `server.log` 才知道机器人已经断了十几分钟没做决策。
 *
 * 一个"正在运行、状态正常"的界面，配上一条只会写日志的失败路径，
 * 就是这次要修的东西：**把`模型是否还能用`变成界面上的一个事实。**
 */
export interface LlmHealth {
  ok: boolean;
  /** 最近一次调用的时间（ISO）。 */
  at: string;
  latencyMs?: number;
  /** 失败时的原因（已经截断，避免把整段 HTML 错误页塞进数据库）。 */
  error?: string;
}

/** 读某个模型最近的调用健康度。没有记录时返回 `null`（= 还没调用过）。 */
export function readLlmHealth(aiModelId: number): LlmHealth | null {
  const raw = settings.get(`llm_health:${aiModelId}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<LlmHealth>;
    if (typeof parsed?.ok !== 'boolean' || typeof parsed?.at !== 'string') return null;
    return {
      ok: parsed.ok,
      at: parsed.at,
      latencyMs: typeof parsed.latencyMs === 'number' ? parsed.latencyMs : undefined,
      error: typeof parsed.error === 'string' ? parsed.error : undefined,
    };
  } catch {
    /* 坏了就当没有记录 —— 它只是给界面看的，不值得阻断任何事。 */
    return null;
  }
}

export function recordLlmHealth(aiModelId: number, health: LlmHealth): void {
  settings.set(`llm_health:${aiModelId}`, JSON.stringify(health));
}

/* -------------------------------------------------------------------------- */
/*  启动守卫                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 启动一台机器人之前的三道守卫 —— **做成纯函数是为了能被单测钉住**。
 *
 * ## 为什么要把它们从 `startTrader()` 里抠出来
 *
 * `trader/manager.ts` 有一千六百多行、管着启动 / 停止 / 开机恢复，而它**一行行为测试都没有**
 * （测试里只有 `import type`）。启动路径会真读库、真连交易所，夹具成本很高 ——
 * 于是**恰恰是最该有覆盖的那几条守卫，一条都没被覆盖**。而它们各自都对应一次真实事故：
 *
 *   1. **全局熔断**（`GLOBAL_TRADING_DISABLED`）：它原来只装在 `/start` 与 `/run-once`
 *      两个路由上，而**开机恢复没有看它** —— 操作员设了开关并重启（env 只能靠重启改），
 *      原本 running 的机器人**照样用 `dryRun=false` 恢复实盘交易**，而启动日志还写着
 *      「任何机器人都无法启动」——一句**事实错误**的话，让人以为已经止血。
 *   2. **机器人不存在**：一个被删掉的 id 仍然能点"启动"，失败信息必须说清是"找不到"，
 *      而不是别的什么。
 *   3. **重复启动**：同一台机器人被启动两次会走两条完整的启动流程（重复对账、重复下单）。
 *      占位（`this.starting`）必须**第一个 await 之前**就写进去，否则并发 start 会双双通过检查。
 *
 * 项目自己的风格要求就是"导出的纯函数优先于需要打桩的对象"（§5.4）—— 这里照它办。
 * **判定顺序与错误文案都与原来一字不差**：这只是提取，不是改行为。
 */
/**
 * 启动流程的看门狗（毫秒）。
 *
 * 超过这个时间还没进入 `running`，就把状态落到 `error` 并释放 `starting` 占位 ——
 * 见 `startTraderAsync` 里的说明。**"永远停在启动中"会让操作员既看不到结论、
 * 又点不动按钮**，比一个明确的失败更糟。
 */
const START_WATCHDOG_MS = 90_000;

/**
 * 模拟盘没有填起始余额时的默认本金（USDT）。
 *
 * 为什么不是 0：0 余额会让每一笔开仓都被「保证金不足」拒掉，而界面上看起来
 * 只是「机器人一直不交易」—— 与仓库里反复记录的那类"静默失能"同一个形状。
 * 1000 与 `simulate.ts` 的夹具、`seedDemoData.ts` 的常见档位一致。
 */
const DEFAULT_PAPER_BALANCE = 1000;

/**
 * 连接缓存的键：**同一台机器人的"模拟盘"与"实盘"是两条不同的连接。**
 *
 * 见 `connectionFor` 里那段说明 —— 键里少了 `dryRun` 会让模拟盘启动复用到实盘连接，
 * 日志写模拟、订单真实成交（2026-10-11 审查发现的 P0）。
 */
/**
 * 一次交易所连接：**币安或 Gate**。
 *
 * 两种连接的 `broker` 形状相同（都满足 `trader/brokerPort.ts` 的 `BrokerPort`），
 * `market` 都满足 `market/port.ts` 的 `MarketPort`，`registry` 都是**同一个**
 * `SymbolRegistry` —— 所以交易循环、行情服务、对账/手工平仓这些路径**不需要**
 * 按交易所分叉。只有"预检"这一步要分叉（币安读 `BinanceRest`，Gate 读
 * `GateRest`，见 `attemptStart`），以及币安独有的用户数据流（Gate 的 WS 属于
 * 阶段 3，见 `attemptStart` 里 `startUserStream` 的调用点）。
 */
export type AnyExchangeConnection = ExchangeConnection | GateConnection;

/**
 * 这条连接是不是 Gate 的。
 *
 * 用 `exchange` 字段判别（而不是 `instanceof GateBroker`）：它不依赖具体类，
 * 且未来新增交易所时判别方式不用改。
 */
export function isGateConnection(
  connection: AnyExchangeConnection,
): connection is GateConnection {
  return (connection as GateConnection).exchange === 'gate';
}

/**
 * `exchange_accounts.exchange` → 连接类型。**唯一的按交易所分派处。**
 *
 * 返回值里带 `'unsupported'` 而不是默认到币安：见 `createExchangeConnection`
 * 末尾那段说明 —— 回落会让 A 交易所的凭据去 B 交易所下单。
 */
export function accountExchangeKind(exchange: string): 'binance' | 'gate' | 'unsupported' {
  if (exchange === 'gate') return 'gate';
  if (exchange === 'binance') return 'binance';
  return 'unsupported';
}

export interface CreateConnectionInput {
  traderId: number;
  /** `exchange_accounts.exchange` 的原始值（分派依据）。 */
  exchange: string;
  apiKey: string;
  apiSecret: string;
  /**
   * 账户的**测试网标记** —— 连接环境只由它决定（不是全局 env，也不是 `dryRun`）。
   */
  testnet: boolean;
  dryRun: boolean;
  /** 币安模拟盘的本地账户读数；Gate 走测试网真实撮合，没有这个。 */
  paperAccount?: () => AccountState | Promise<AccountState>;
  wsHostOverride?: string;
}

/** 连接构造器的注入点（单测用桩；生产用 `DEFAULT_CONNECTION_FACTORIES`）。 */
export interface ExchangeConnectionFactories {
  binance: typeof connectExchange;
  gate: typeof connectGate;
}

export const DEFAULT_CONNECTION_FACTORIES: ExchangeConnectionFactories = {
  binance: connectExchange,
  gate: connectGate,
};

/**
 * **按交易所创建连接**（导出的纯分派入口，单测直接调用它，不必启动 Manager）。
 *
 * `connectionFor()` 负责缓存与"无账户的纯模拟盘"分支；"账户 → 连接"这一段
 * 抽到这里，是为了让它能在**不碰数据库、不发网络请求**的情况下被测（注入桩工厂）。
 */
export async function createExchangeConnection(
  input: CreateConnectionInput,
  factories: ExchangeConnectionFactories = DEFAULT_CONNECTION_FACTORIES,
): Promise<AnyExchangeConnection> {
  const kind = accountExchangeKind(input.exchange);

  if (kind === 'gate') {
    /*
     * ⚠️ **Gate 的「模拟盘」是官方测试网，不是币安那种本地模拟**。
     *
     * 见 `gate/broker.ts` 开头：Gate 用真实撮合、假钱，`GateBroker.isDryRun`
     * 恒为 false。于是"模拟盘启动 + 正式网账户"= **拿真钱下单**。
     * 所以这里硬性拒绝：要么给测试网账户，要么按实盘启动。宁可不启动，
     * 也不能让操作员以为它在纸面上试。
     */
    if (input.dryRun && !input.testnet) {
      throw new Error(
        'Gate 账户不支持本地模拟盘：它的「模拟」是 Gate 官方测试网（真实撮合、假钱）。' +
          '请给这台机器人绑定一个勾选了「测试网」的 Gate 账户，或按实盘启动。',
      );
    }
    return factories.gate({
      apiKey: input.apiKey,
      apiSecret: input.apiSecret,
      /* ⚠️ 环境由**账户的 testnet 字段**决定 —— 不是全局 env，也不是 dryRun。 */
      environment: gateEnvironmentOf(input.testnet),
    });
  }

  if (kind === 'binance') {
    return factories.binance({
      environment: input.testnet ? 'demo' : 'production',
      apiKey: input.apiKey,
      apiSecret: input.apiSecret,
      dryRun: input.dryRun,
      /* 模拟盘（绑定了真实账户也一样）的账户读数走本地台账 —— 见 `connectionFor` 原注释。 */
      ...(input.dryRun && input.paperAccount ? { paperAccount: input.paperAccount } : {}),
      quiet: true,
      ...(input.wsHostOverride ? { wsHostOverride: input.wsHostOverride } : {}),
    });
  }

  /*
   * 兜底必须**显式报错**，绝不能回落到币安：那会拿 A 交易所的凭据去 B 交易所下单。
   * 类型上 `ExchangeId` 目前只有两个值，这里是防御库内旧行 / 手工 SQL 数据。
   */
  throw new Error(
    `暂不支持的交易所「${input.exchange}」—— 目前只接了 binance 与 gate。` +
      '不会回落到币安：拿别的交易所的凭据去币安下单是危险的行为。',
  );
}

/**
 * 无绑定账户的纯模拟盘公开行情环境：与 `index.ts` 的 `publicConnection` 保持同一环境口径。
 *
 * 禁止硬编码 `'demo'`：`demo-fapi.binance.com` 存在数十个主网已下架（`SETTLING`）的僵尸合约
 * （如 `QUICKUSDT`）与 4×–100× 虚假测试网成交量，会令 AI500 选币失真、并与主网 WS 脉冲流脑裂。
 * `production` 公开行情（`/fapi/v1/*`）无需任何 API Key，配合 `dryRun: true` 与 `paperAccount`
 * 100% 本地撮合记账，零实盘下单风险。
 */
export function resolvePaperPublicEnvironment(binanceUseTestnet: boolean): BinanceEnvironment {
  return binanceUseTestnet ? 'demo' : 'production';
}

function connectionCacheKey(traderId: number, dryRun: boolean): string {
  return `${traderId}:${dryRun ? 'paper' : 'live'}`;
}

/** 把某台机器人**两种模式**的连接都从缓存里去掉（停止 / 失败 / 清理时用）。 */
function dropConnections(store: Map<string, AnyExchangeConnection>, traderId: number): void {
  store.delete(connectionCacheKey(traderId, true));
  store.delete(connectionCacheKey(traderId, false));
}

export function startGuard(input: {
  traderId: number;
  globalTradingDisabled: boolean;
  traderExists: boolean;
  running: boolean;
  starting: boolean;
  shuttingDown?: boolean;
}): { ok: true } | { ok: false; error: string } {
  if (input.globalTradingDisabled) {
    return {
      ok: false,
      error: 'GLOBAL_TRADING_DISABLED 已设置 —— 拒绝启动任何机器人（这是全局熔断，不是这一台的问题）。',
    };
  }
  if (input.shuttingDown) {
    return {
      ok: false,
      error: '服务器正在停机清理中，拒绝启动新机器人。',
    };
  }
  if (!input.traderExists) {
    return { ok: false, error: `找不到机器人 ${input.traderId}` };
  }
  if (input.running || input.starting) {
    return {
      ok: false,
      error: input.starting ? '该机器人正在启动中' : '该机器人已经在运行中',
    };
  }
  return { ok: true };
}

/**
 * 开机恢复的重试节奏（F2 + F4）。
 *
 * 为什么需要重试：`startTrader()` 的失败以前是**终局**的。启动时一次网络抖动、
 * 一次 LLM 提供商的 5xx、一次交易所 503，就把机器人写成 `error`，
 * 而 `resumePersisted()` 只恢复 `running` / `safe_mode` —— 于是它**永远**
 * 停在 error 上，静默地什么都不做，直到有人注意到控制台并手动点一次启动。
 * 一个"必须无人值守跑几周"的系统不能有这种闩锁。
 *
 * 为什么是这几个数：
 *  · 第一次尝试不等待 —— 绝大多数启动是正常的，冒烟路径不能变慢。
 *  · 退避 5s → 15s → 45s → 90s（上限 90s）。单次失败最常见的成因（DNS 抖动、
 *    网关 502）在十几秒内就会自愈，所以早期退避要短；而一次失败的 LLM/交易所
 *    调用本身可能已经等了 15–120s，所以上限不宜太小，否则总预算被一次慢失败吃掉。
 *  · 4 次重试 / 约 2.5 分钟的总预算。它必须**明显短于**最短的合法
 *    `cycleIntervalMinutes`（schema 允许的最小值是 1 分钟）乘以一个"人还能忍"的
 *    倍数，否则"启动中"会变成一种新的静默状态；同时它又要长到能穿过一次
 *    分钟级的提供商抽风。
 */
const BOOT_RETRY_BACKOFF_MS = [5_000, 15_000, 45_000, 90_000];

/**
 * 这些启动失败**不重试**：重试改变不了结果，只会让"机器人起不来"这件事
 * 延迟几分钟才浮出水面，并在此期间反复把同样的错误发进日志和事件流。
 *
 * 判据是"人需要做点什么"：填凭据、入金、改配置。
 */
const PERMANENT_START_FAILURES = [
  /还没有配置 API Key/,
  /还没有存储 API Key/,
  /没有合约交易权限/,
  /可用余额为 0/,
  /找不到交易所账户/,
  /找不到策略/,
  /找不到 AI 模型/,
  /找不到机器人/,
  /还没有配置/,
  /同一实盘钱包/,
];

function isPermanentStartFailure(message: string): boolean {
  return PERMANENT_START_FAILURES.some((pattern) => pattern.test(message));
}

/* -------------------------------------------------------------------------- */
/*  Manager                                                                    */
/* -------------------------------------------------------------------------- */

export interface StartConflictPosition {
  traderId: number;
  traderName: string;
  symbol: string;
  side: 'long' | 'short';
  quantity: number;
  entryPrice: number;
  leverage: number;
  status: 'open' | 'pending';
  stopLoss: number | null;
  takeProfit: number | null;
}

export interface StartConflict {
  kind: 'active_peer' | 'stopped_peer_positions';
  peerTraderId: number;
  peerTraderName: string;
  positions?: StartConflictPosition[];
}

export interface StartResult {
  ok: boolean;
  error?: string;
  preflight: PreflightCheck[];
  /** 同实盘钱包互斥或旧机遗留未平持仓冲突明细（供控制台弹窗引导一键停旧或一键过户）。 */
  conflict?: StartConflict;
  /** 本次启动前已执行一键过户的原机器人 ID 列表（供路由层顺手失效旧机实时视图缓存）。 */
  handedOffFromTraderIds?: number[];
  /**
   * 这次结果是**操作员的「停止」叠在启动过程中**产生的，而不是启动自己失败。
   *
   * ⚠️ 必须区分这两者：`attemptStart()` 的两个取消分支已经自己把状态写成
   * `stopped` 并返回失败，而外层 `startTraderAsync` 原来只看 `ok`，
   * **无条件再写一次 `error`** —— 一次显式的停止就此变成"待恢复的故障"。
   * 而 `resumePersisted()` 会恢复 `error`、刻意不恢复 `stopped`
   * （后者是人的决定）。所以那次覆盖的代价是：**下一次部署/重启把刚被叫停的
   * 机器人重新拉起并下单** —— 正是本文件反复声明绝不允许的那件事。
   *
   * 不能改用 `cancelledStarts.has(id)` 判断：那面旗子在 `startTrader` 的
   * `finally` 里就被收掉了（语义是"进行中的启动被取消"），而这里的 `.then`
   * 在它之后运行 —— 用旗子等于什么都没看见。
   */
  cancelled?: boolean;
}

const SELF_CHECK_TIMEOUT_SECONDS = 120;

/**
 * **从"停摆判定"产出要记的日志**（纯函数 · 2026-10-17 · t99）。
 *
 * ## 为什么抽出来
 *
 * 与 `selfcheck.ts` 同一条理由：**判断逻辑是最该被断言的部分**，而它不该需要
 * 一整个 `TraderManager` 实例（那要真库、真交易所连接）才测得到。
 * 抽成纯函数之后，"实盘升级为 error / 模拟盘降为 warn / 消息必须带哪些事实"
 * 都能直接断言，并且能反向守着"**不许另造第二套阈值**"（见下）。
 *
 * ## ⚠️ 阈值是**传进来的**，不是这里写死的
 *
 * `multiplier` / `graceMs` 由调用方从 `api/server.ts` 导入后传入 ——
 * 它们就是 `/api/health` 判 `ok:false` 用的**同一批常量**。
 * 测试传一组"不是 2/300"的值就能证明这里没有硬编码：
 * **如果哪天有人把它写回 `× 2`，那条用例会红。**
 *
 * ## 分两级：只对会影响真实资金的事发强信号
 *
 * `dry_run=0` → `error`；其余（模拟盘、或不知道）→ `warn`。
 * `dryRun` 的解析口径与 `resumePersisted` / `attemptStart` 一致：
 * `row.dryRun ?? envDryRun`（机器人自己记的优先，没有才回落进程级环境变量）。
 *
 * ## 消息形状（**稳定、可检索**）
 *
 * ```
 *   [停摆] #10「赚大钱」实盘 · 已 36 分钟没有完成一轮决策（判据：周期 15 分钟 × 2
 *          与 300 秒起步宽限取较大者）· 连续失败 9 轮 · 最近错误：<前 300 字符>
 * ```
 * 前缀固定，字段顺序固定 —— 排查时 `grep '\[停摆\]'` 能把这一类全捞出来，
 * 而且四个事实（trader_id / 停摆时长 / 连续失败轮数 / 最近错误）都在同一行上。
 */
export function buildStaleNotices(input: {
  stale: ReadonlyArray<{
    traderId: number;
    staleForMs: number | null;
    awaitingFirstCycle: boolean;
    /*
     * ⚠️ **`t114` 之后这两个字段由判定函数一并带出**（`evaluateTraderHealth`）：
     *   · `thresholdMs` —— 这个机器人**这一次**用的阈值（分布驱动，因机器人而异）
     *   · `cycleInProgress` —— 是否有"足够新的 pending 行"（真在跑）
     * 都是可选的：老调用方（测试夹具）不传时文案退回"周期 × 倍数 与 宽限取较大者"。
     * ⚠️ `cycleInProgress === true` 的条目**不该出现在 `stale` 里**
     *（判定函数已经排除它）；这里再多一道防御，见下面。
     */
    thresholdMs?: number;
    cycleInProgress?: boolean;
  }>;
  rows: ReadonlyArray<{
    id: number;
    name: string;
    cycleIntervalMinutes: number;
    dryRun?: boolean;
    consecutiveFailures: number;
    lastError: string | null;
  }>;
  envDryRun: boolean;
  multiplier: number;
  graceMs: number;
}): Array<{ traderId: number; level: 'error' | 'warn'; message: string }> {
  const byId = new Map(input.rows.map((row) => [row.id, row]));
  const out: Array<{ traderId: number; level: 'error' | 'warn'; message: string }> = [];

  for (const entry of input.stale) {
    const row = byId.get(entry.traderId);
    /* 判定里有、库里读不到（并发删除）→ 跳过，不去编一条没有名字的记录。 */
    if (row === undefined) continue;
    /*
     * ⚠️ **防御**：判定函数已经把"一轮在跑"的排除了。这里再挡一次，
     * 是因为**"误报一条停摆"的代价今天已经量过**（`t114`：响了两次，
     * 两次 `#10` 都在正常工作）。多一道守卫比多一条假警报便宜。
     */
    if (entry.cycleInProgress === true) continue;

    const realMoney = (row.dryRun ?? input.envDryRun) === false;
    const level: 'error' | 'warn' = realMoney ? 'error' : 'warn';
    const minutes = Math.round((entry.staleForMs ?? 0) / 60_000);
    const errorSnippet = (row.lastError ?? '（没有错误信息）').slice(0, 300);

    /*
     * 判据描述：优先用判定函数带回来的**这一个机器人自己的阈值**
     *（分布驱动之后它因机器人而异）；没有时退回"周期 × 倍数 与 宽限取较大者"。
     */
    const rule =
      entry.thresholdMs !== undefined
        ? `${Math.round(entry.thresholdMs / 60_000)} 分钟（周期 ${row.cycleIntervalMinutes} 分钟 × ${input.multiplier}` +
          `、${Math.round(input.graceMs / 1000)} 秒起步宽限、与实测轮次 P95 × 2 取较大者）`
        : `周期 ${row.cycleIntervalMinutes} 分钟 × ${input.multiplier}` +
          ` 与 ${Math.round(input.graceMs / 1000)} 秒起步宽限取较大者`;

    const message =
      `[停摆] #${entry.traderId}「${row.name}」${realMoney ? '实盘' : '模拟盘'} · ` +
      `已 ${minutes} 分钟没有完成一轮决策（判据：${rule}）· ` +
      `连续失败 ${row.consecutiveFailures} 轮 · 最近错误：${errorSnippet}`;

    out.push({ traderId: entry.traderId, level, message });
  }
  return out;
}

export interface TraderManagerOptions {
  /** 可选：读取模拟盘当前仍处于 `open` 状态的持仓已结算未平资金费（缺省 0；供 Wave 2C 接入 `v4/fundingAccrual.ts`）。 */
  getOpenAccruedFunding?: (
    traderId: number,
    openPositions: readonly ReturnType<typeof positions.open>[number][],
  ) => number;
}

export class TraderManager {
  private readonly running = new Map<number, AutoTrader>();
  /**
   * 正在启动中的机器人（**跨 await 的互斥锁**）。
   *
   * `this.running.has(id)` 是**同步**判断，而 `this.running.set(id, autoTrader)`
   * 发生在一长串 `await` 之后（连交易所、校时、`exchangeInfo`、LLM `testConnection`、
   * 拉 N 个标的的标记价）。中间任何时刻到达的第二个 `POST /start` 都会看到
   * "还没在运行" → **两个 `AutoTrader` 先后 `start()` 成功、后者覆盖前者**：
   * 两个循环用同一份凭据重复下单、重复写同一批数据库行，而且其中一个
   * `stopTrader` 根本停不掉（`running` 里只剩后写入的那一个）。
   *
   * 双击按钮、脚本重试、或者"操作员点启动时恰好有一次开机退避重试在等"，
   * 都能凑成这个组合。所以启动必须**先占位、再干活**。
   */
  private readonly starting = new Set<number>();
  /** 同实盘交易所账户的启动期互斥占位（`exchangeAccountId → traderId`），跨 await 防止并发点启动双开。 */
  private readonly startingLiveAccounts = new Map<number, number>();
  private readonly connections = new Map<string, AnyExchangeConnection>();
  /**
   * 跨纯模拟盘币安机器人共享的单一公开只读底层连接（按 `environment:wsHost` 分桶）。
   * 10+ 台纯模拟盘机器人共享 1 份 `BinanceRest`/`BinanceMarketData`/`SymbolRegistry`，
   * 各自持独立轻量 `BinanceBroker(dryRun: true, paperAccount)` 隔离钱包余额，杜绝重复拉取 `/time` 与 600KB `exchangeInfo`。
   */
  private readonly sharedPaperPublicConnections = new Map<string, Promise<ExchangeConnection>>();
  /**
   * 跨机器人共享的公开行情服务（按 `exchange:environment` 分桶）。
   *
   * 全市场 `ticker/24hr`（40 权重）、`premiumIndex`（10 权重）与 K 线都是公开事实，
   * 与账户无关；同交易所同环境下多个机器人共用一份带 TTL + 在途去重的
   * `MarketDataService`，避免 N 台机器人各自重复烧全市场权重。
   */
  private readonly sharedMarketData = new Map<string, MarketDataService>();
  private readonly userStreams = new Map<number, BinanceUserDataStream>();
  /**
   * 成交触发的即时对账，按机器人去抖 —— 见 `scheduleFillReconcile()`。
   */
  private readonly fillReconcileTimers = new Map<number, NodeJS.Timeout>();
  private stopping = false;
  /**
   * 进程/全量停机锁（仅在 `stopAll()` 执行排空期间为 true）。
   *
   * 区别于 `this.stopping`（停机完成后仍保持 true 以中止残余退避重试）：
   * 在 `stopAll()` 正在排空期间禁止任何并发 `startTrader()` 覆写 `this.stopping = false`
   * 并打破全进程停机保护。
   */
  private shutdownInProgress = false;
  /**
   * 正在排空停机的机器人（`stopTrader` 已同步从 `running` 摘除让 UI 立刻看到 `stopped`，
   * 但底层 `autoTrader.stop()` 仍在异步排空在途周期）。新启动必须等待旧排空结束后再继续，
   * 防止双实例并存同时下单。
   */
  private readonly stoppingTraders = new Map<number, Promise<void>>();
  /**
   * 正在执行中的手动停机后操作（`reconcileTrader` / `closePosition` / `closeAllPositions`）串行锁。
   * 避免多个一次性 `AutoTrader` 并发各自新建 `exchangeWriteQueue` 产生双写锁，并与 `stoppingTraders` 互斥。
   */
  private readonly manualOps = new Map<number, Promise<void>>();
  /**
   * 每个机器人的生命周期代次号（每次 `stopTrader` 与每次新启动自增）。
   * `stopTrader` 异步排空完毕清理 `researchRefresher` / `userStreams` / `connections` 时，
   * 仅当当前代次仍等于本次停机代次时才执行清理，绝不拆毁新实例已建好的连接。
   */
  private readonly traderGenerations = new Map<number, number>();
  /**
   * 被明确取消启动的机器人（操作员点了停止、或进程正在关闭）。
   *
   * 开机恢复会在退避后重试启动，而"点了停止"是比"我想让它跑"更强的意图：
   * 没有这个集合时，`stopTrader()` 之后退避到期的重试仍然会把机器人拉起来。
   */
  private readonly cancelledStarts = new Set<number>();
  /**
   * 每个正在运行的机器人是什么时候被启动的（本地时钟）。
   *
   * 给 `/api/health` 用：一个已经跑起来但还没写 `last_cycle_at` 的机器人，
   * 它的启动宽限期必须从**它自己**启动那一刻算起。用一个全局的「进程已运行多久」
   * 会让运行两小时后才启动的机器人在卡死时被白白宽限两小时；按「第一次看到
   * null」算则更糟 —— 一个永远跑不完第一轮的机器人每次探测都能重新获得宽限，
   * 于是**永远不会**被判为卡住，而它恰恰是这个检查要抓的东西。
   */
  private readonly startedAt = new Map<number, number>();
  private getOpenAccruedFunding?: TraderManagerOptions['getOpenAccruedFunding'];

  constructor(private readonly vault: Vault, options?: TraderManagerOptions) {
    this.getOpenAccruedFunding =
      options?.getOpenAccruedFunding ??
      ((traderId, openPositions) => {
        if (openPositions.length === 0) return 0;
        const trader = traders.get(traderId);
        const exchangeKey =
          trader?.exchangeAccountId !== null && trader?.exchangeAccountId !== undefined
            ? (exchanges.get(trader.exchangeAccountId)?.exchange ?? 'binance')
            : 'binance';
        return computeOpenAccruedFundingSync({
          exchangeKey,
          positions: openPositions,
        }).totalAccruedUsd;
      });
  }

  /** 挂载或更新模拟盘未平仓实时未结资金费提供者（仅作用于模拟盘钱包与归属权益，不影响实盘）。 */
  setOpenAccruedFundingProvider(
    provider: TraderManagerOptions['getOpenAccruedFunding'],
  ): void {
    this.getOpenAccruedFunding = provider;
  }

  /** 读取单台模拟盘机器人当前所有未平仓位的已结算累计资金费（无提供者或空仓时恒返回 0）。 */
  paperOpenAccruedFundingOf(
    traderId: number,
    openPositions: readonly ReturnType<typeof positions.open>[number][] = positions.open(traderId),
  ): number {
    if (openPositions.length === 0 || typeof this.getOpenAccruedFunding !== 'function') return 0;
    try {
      const value = this.getOpenAccruedFunding(traderId, openPositions);
      return Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  }

  /**
   * 读出策略配置，非法则回退到默认值。
   *
   * `null` 记录 = 不依赖策略（AI 托管），同样给默认值。
   *
   * ⚠️ **回退必须留一条 warn**：`config_json` 是用户可编辑的旧行，校验失败时
   * 静默换成默认值等于把用户的策略偷偷换掉，而页面上看不出任何异常。
   */
  private configOf(
    strategyRecord: StrategyRecord | undefined | null,
  ): StrategyConfig {
    const parsed = strategyRecord ? StrategyConfigSchema.safeParse(strategyRecord.config) : null;
    if (strategyRecord && !parsed?.success) {
      log.warn(`策略「${strategyRecord.name}」校验未通过，非法字段已回退为默认值`);
    }
    return parsed?.success ? parsed.data : defaultStrategyConfig();
  }

  /**
   * Subscribe to the exchange's user-data stream for alerting.
   *
   * Deliberately **advisory only**: it logs and surfaces events but never trades.
   * All position state is still derived from the REST reconciliation that runs
   * every cycle, so a dropped or mis-routed socket cannot silently desynchronise
   * the bot — it can only delay a notification. That separation is what makes it
   * safe to attach a streaming dependency to a system that must run unattended.
   */
  /**
   * **写状态并推送**（2026-10-13 加）—— 修一个真实的"自相矛盾"。
   *
   * ## 用户报的现象
   *
   * > 「明显BUG，运行状态一边停止，一边是运行中」
   *
   * 截图里同时出现：页头徽章「**运行中**」，而按钮是「**启动**」。
   *
   * ## 根因：`manager.ts` 里 9 处 `traders.setStatus` **全都只写数据库、不推送**
   *
   * ```
   *   autoTrader.ts（正确）:
   *     setStatus() { traderStore.setStatus(...); eventBus.publish({type:'trader_status'}) }
   *
   *   manager.ts（9 处，错）:
   *     traders.setStatus(traderId, 'stopped', null);   ← 无推送
   * ```
   *
   * 于是点"停止"之后：
   * ```
   *   REST 重新拉取 → trader.status = 'stopped' → 按钮变「启动」   ✅
   *   WebSocket 从未收到 stopped 推送 → liveStatus 仍是旧的 running
   *                                     → 徽章显示「运行中」      ❌
   * ```
   * **两个数据源说的是两件事**，界面就自相矛盾了。
   *
   * ## 为什么之前没被发现
   *
   * 前端的 `status = liveStatus ?? trader?.status` **假设"推送总是比 REST 新"** ——
   * 而这里的情况恰好相反：**推送压根没发**，于是 REST 是对的、推送是陈旧的。
   *
   * ⚠️ 修法放在**服务端**（而不是让前端去猜哪个更新）：推送缺了就是缺了，
   * 前端无论怎么合并都补不出一个从未发出的通知。
   */
  private setTraderStatus(traderId: number, status: TraderStatus, error: string | null = null): void {
    traders.setStatus(traderId, status, error);
    eventBus.publish({
      type: 'trader_status',
      traderId,
      status,
      ...(error === null ? {} : { detail: error }),
    });
  }

  /**
   * 把一条**已连上**的用户数据流登记到 `userStreams` —— 前提是这台机器人此刻仍在运行。
   *
   * ⚠️ `stream.start()` 是网络往返（建 listenKey + 连 WebSocket）。这期间操作员点了
   * 「停止」时，`stopTrader` 去 `userStreams` 里找不到这条流，于是不会停它；
   * 原来这里照样 `set` 进去 —— 一个已停止机器人的 keepalive/WebSocket 一直活着、
   * 持续写日志，下次启动还会被新流**直接覆盖**而永久泄漏（2026-11-10 审查 #7）。
   *
   * 所以：已取消 / 正在关机 / 已不在 `running` → 就地停掉这条流、不登记，返回 false。
   * 若 map 里还有一条旧流（不该有，但覆盖就是泄漏），先把旧的停掉。
   */
  private async adoptUserStream(
    traderId: number,
    stream: Pick<BinanceUserDataStream, 'stop'>,
  ): Promise<boolean> {
    const previous = this.userStreams.get(traderId);
    if (previous && previous !== stream) {
      this.userStreams.delete(traderId);
      await previous.stop().catch(() => undefined);
    }
    /* 判定与登记之间不能有 await —— 否则又留出一个"停止落在中间"的窗口。 */
    if (this.stopping || this.cancelledStarts.has(traderId) || !this.running.has(traderId)) {
      getSharedMarketStreams().orderFillBus.setUserStreamLive(traderId, false);
      await stream.stop().catch(() => undefined);
      return false;
    }
    this.userStreams.set(traderId, stream as BinanceUserDataStream);
    return true;
  }

  private async startUserStream(traderId: number, connection: ExchangeConnection): Promise<void> {
    if (!connection.rest.hasCredentials) return;

    const emit = (level: 'info' | 'warn' | 'error', message: string): void => {
      runtimeLogs.write(traderId, level, 'binance:userdata', message);
      eventBus.publish({
        type: 'log',
        traderId,
        level,
        message,
        /* 来源单独传 —— 界面用中文标签渲染，原始码仍存库供筛选。 */
        scope: 'binance:userdata',
        timestamp: new Date().toISOString(),
      });
    };

    const stream = new BinanceUserDataStream(connection.rest, connection.endpoints, {
      onMarginCall: (event) => {
        const detail = event.p
          .map((p) => `${p.s} ${p.ps} 数量=${p.pa} 维持保证金=${p.mm}`)
          .join('; ');
        emit(
          'error',
          `收到追加保证金通知（MARGIN CALL）——账户已接近强平。钱包余额 ${event.cw}。持仓：${detail}`,
        );
      },
      onOrderUpdate: (event) => {
        const streams = getSharedMarketStreams();
        streams.publishOrderUpdate(traderId, event);
        const o = event.o;
        // Only surface the transitions an operator cares about.
        if (o.X === 'FILLED' || o.X === 'CANCELED' || o.X === 'EXPIRED') {
          emit('info', `订单 ${o.s} ${o.S} ${o.o} ${o.X} 数量=${o.z}@${o.ap}`);
        }
        /*
         * 成交 → 立刻把账本对齐。
         *
         * Smart Execution 2.0 主动托管中的订单由 `OrderFillBus` 亚 50ms 唤醒并由执行器直接结算，
         * 跳过冗余 5s 去抖对账以避免并发 REST 权重浪费；其余订单（SL/TP 触发、限价挂单、手工单等）照常触发即时对账。
         */
        const isManagedSmartOrder =
          streams.orderFillBus.isOrderManaged(traderId, String(o.i)) ||
          (typeof o.c === 'string' &&
            o.c.length > 0 &&
            streams.orderFillBus.isOrderManaged(traderId, o.c));
        if (o.X === 'FILLED' && !isManagedSmartOrder) this.scheduleFillReconcile(traderId);
      },
      onStateChange: (state) => {
        if (state === 'live') {
          getSharedMarketStreams().orderFillBus.setUserStreamLive(traderId, true);
        } else if (state === 'reconnecting' || state === 'closed') {
          getSharedMarketStreams().orderFillBus.setUserStreamLive(traderId, false);
        }
      },
      onListenKeyExpired: () => {
        emit('warn', '用户数据流的 listenKey 已过期，已重新创建并重连。');
      },
      onReconnected: (reason) => {
        getSharedMarketStreams().orderFillBus.setUserStreamLive(traderId, true);
        emit('info', `用户数据流已重连（${reason}）。`);
        /*
         * ⚠️ **重连（以及首次连接）之后立刻对齐一次。**
         *
         * 断线期间可能漏掉成交推送 —— 重连不等于"什么都没发生"。实测 `20:55`
         * 那次 watchdog 强制重连之后，`21:17` 与 `21:27` 两笔保本止损在交易所
         * 成交，而账本整整 26 分钟毫无反应（当时还没有 `scheduleFillReconcile`，
         * 两个成因叠在一起，于是界面显示的是**已经不存在的事**）。
         *
         * 连接重建是**唯一**能补上"断线窗口"的时刻：那段窗口里的帧永远不会再来，
         * 只能靠读交易所补齐。
         *
         * 首次连接也走这条路径（`reason` 是 `startup`）—— 那正是想要的：进程刚
         * 起来，账本最需要立刻确认一次。它与 `AutoTrader.start()` 里那一遍重复，
         * 但对账幂等且串行，多跑一遍只是几次 API 调用。
         */
        this.scheduleFillReconcile(traderId);
      },
      onAccountConfigUpdate: (event) => {
        if (event.ac) emit('info', `${event.ac.s} 的杠杆已调整为 ${event.ac.l}x`);
      },
    });

    try {
      await stream.start();
      if (!(await this.adoptUserStream(traderId, stream))) return;
      emit('info', '已订阅交易所用户数据流（订单、持仓与保证金告警）。');
    } catch (error) {
      // Alerting is a nice-to-have; never let it block a trader from starting.
      log.warn(`无法启动用户数据流：${(error as Error).message}`);
      emit('warn', `无法订阅用户数据流：${(error as Error).message}`);
    }
  }

  /**
   * 交易所刚推来一条成交 —— 排一次即时对账。
   *
   * ## 这一条把「纯告警」的注释改了
   *
   * `startUserStream()` 上面写着用户数据流是 "advisory only … a dropped socket
   * can only delay a notification"。那个说法有一个没被兑现的前提：**既然成交
   * 推送已经到了手上，账本就没有理由再等下一个周期**。实测两笔保本止损在
   * 21:17 与 21:27 触发，控制台到 21:43 仍显示「持仓 0、委托全部待对账」、
   * 历史成交里没有这两笔 —— 操作员看到的是一份停在上一个周期的账，而它说的
   * 是**已经不存在的事**。
   *
   * ## 仍然可以断
   *
   * 套接字掉线只是退回原来的行为（下一个周期对账），不会更差；对账本身是幂等
   * 且串行的（`applyExchangeFill` 会等周期跑完），所以这里加的**只是一个触发**，
   * 没有改动任何记账语义。这正是让一个流式依赖可以挂在一个必须无人值守的系统上
   * 的前提。
   */
  private scheduleFillReconcile(traderId: number): void {
    // 已经排上了就合并 —— 同一笔成交会推好几帧，没必要对账好几遍。
    if (this.fillReconcileTimers.has(traderId)) return;

    const timer = setTimeout(() => {
      this.fillReconcileTimers.delete(traderId);
      const autoTrader = this.running.get(traderId);
      if (!autoTrader) return;
      void autoTrader
        .applyExchangeFill()
        .catch((error) => {
          log.warn(
            `机器人 #${traderId} 成交后即时对账失败（下一个周期仍会补上）：${(error as Error).message}`,
          );
        });
    }, FILL_RECONCILE_DEBOUNCE_MS);

    /*
     * 不因为这个定时器把进程吊在退出前：它是**可丢弃的** ——
     * 丢掉只是退回"下一个周期对账"，而不是丢掉一次成交。
     */
    timer.unref();
    this.fillReconcileTimers.set(traderId, timer);
  }

  /** 取消一个还没到点的即时对账（机器人被停掉、或进程正在关闭）。 */
  private cancelFillReconcile(traderId: number): void {
    const timer = this.fillReconcileTimers.get(traderId);
    if (!timer) return;
    clearTimeout(timer);
    this.fillReconcileTimers.delete(traderId);
  }

  isRunning(traderId: number): boolean {
    return this.running.has(traderId);
  }

  /**
   * 返回运行中实盘机器人的已建立连接，供只读控制台视图复用（避免每次 HTTP 轮询
   * 重新调用 `connectExchange` 拉取 `/time` 与 600KB `exchangeInfo`）。
   * 模拟盘或未运行的机器人返回 `null`。
   */
  activeLiveConnectionOf(traderId: number): AnyExchangeConnection | null {
    if (!this.running.has(traderId)) return null;
    if (this.dryRunOf(traderId) !== false) return null;
    return this.connections.get(connectionCacheKey(traderId, false)) ?? null;
  }

  /** 按 `(exchange, environment)` 复用一份共享公开行情服务。 */
  private marketDataFor(connection: AnyExchangeConnection): MarketDataService {
    const key = isGateConnection(connection)
      ? `gate:${connection.environment}`
      : `binance:${connection.environment}`;
    const existing = this.sharedMarketData.get(key);
    if (existing) return existing;
    const created = new MarketDataService(connection.market, connection.registry);
    this.sharedMarketData.set(key, created);
    return created;
  }

  /**
   * 这台机器人是否**正在启动途中**（建连接 / 预检 / 探测模型，尚未进入 `running`）。
   *
   * 启动要等十几秒，这段时间里 `isRunning()` 是 false —— 只看它的守卫
   *（编辑、删除）会把"启动中"当成"已停止"放行（2026-11-11 审查）。
   */
  isStarting(traderId: number): boolean {
    return this.starting.has(traderId);
  }

  /**
   * 交易所凭据变了（换 Key / Secret / 切测试网 / 删除）→ 丢掉**引用它的、
   * 当前没在跑的**机器人的缓存连接（2026-11-11 审查）。
   *
   * `connectionFor` 命中缓存就直接返回，不比对凭据与环境。而未运行机器人的
   * 对账 / 手工平仓 / 全部平仓都会建一条连接并留在缓存里（开机对账会给每台
   * 绑了账户的机器人都建一条）。凭据路由原来只失效余额缓存 —— 于是换完 Key
   * 或切到测试网之后，操作员对一台已停止的机器人点"平仓"，订单仍发往
   * **旧账户、旧环境**。那恰好是紧急退出时走的路径。
   *
   * 运行中 / 启动中的不动：它们的 broker 正被交易循环持有，换掉缓存对象
   * 并不会换掉它手里那条，只会让两边不一致（它们停止时本来就会清）。
   *
   * @returns 被清掉缓存的机器人数量
   */
  invalidateConnectionsForAccount(exchangeAccountId: number): number {
    let dropped = 0;
    for (const trader of traders.list()) {
      if (trader.exchangeAccountId !== exchangeAccountId) continue;
      if (
        this.running.has(trader.id) ||
        this.starting.has(trader.id) ||
        this.stoppingTraders.has(trader.id) ||
        this.manualOps.has(trader.id)
      ) {
        continue;
      }
      dropConnections(this.connections, trader.id);
      dropped += 1;
    }
    return dropped;
  }

  /**
   * 某个机器人此刻是不是在纸面模式下跑。
   *
   * `null` = **它没在运行**，所以这个值此刻不存在 —— 与 `circuitBreakerReading()`
   * 同一条约定：**"不知道"不能渲染成 `false`**（那会被读成"它在花真钱"）。
   *
   * 类型上 `isDryRun` 是 `boolean`，但 `deps.broker` 在测试里是替身、
   * 不一定实现了那个 getter —— 所以按 `unknown` 收，读不到就老实说读不到。
   */
  dryRunOf(traderId: number): boolean | null {
    const trader = this.running.get(traderId);
    if (!trader) return null;
    const value: unknown = trader.isDryRun;
    return typeof value === 'boolean' ? value : null;
  }

  /**
   * **这个机器人现在该用模拟盘还是实盘**（2026-10-21 修）。
   *
   * ## 为什么需要它（而不是直接用 `dryRunOf`）
   *
   * `dryRunOf()` 只对**运行中**的机器人有效 —— 它读的是内存里的实例。
   * 而手工平仓/全部平仓/对账这三条路径**恰恰是为"已停止的机器人"准备的**
   *（它们会建一次性实例），那时 `dryRunOf()` 返回 `null`。
   *
   * 那三处原来的写法是把 `false` **硬编码**进 `connectionFor()`：
   * ```ts
   * const connection = await this.connectionFor(traderId, acctId, false);
   * ```
   * ⇒ 模拟盘机器人被停止后，它的**虚拟持仓**会被拿去真实交易所平仓。
   *
   * ## 实盘症状（2026-10-21 用户报告）
   *
   * ```
   *   #11（dry_run=1）点了「全部平仓」
   *   → 「SOLUSDT 手工平仓失败：币安错误 -2022：ReduceOnly Order is rejected」
   *   → 界面报「2 个平仓失败，敞口还在，请立即处理」
   * ```
   * `-2022` 的含义是"没有可减的仓位" —— 因为账户上**根本没有**那些仓位
   *（它们是本地的模拟记录）。所以那次没有损失，**但那是运气**：
   * 如果账户上恰巧有同名仓位（别的机器人或手工开的），模拟盘会把它平掉。
   *
   * ## 口径
   *
   * 与 `resumePersisted` / `attemptStart` 一致：
   * ```
   *   运行中的实例（最准） → 数据库里机器人自己记的 → 进程级 env（最后回落）
   * ```
   * ⚠️ **`env.dryRun` 只能做最后回落** —— 它是**进程级**开关，用它去覆盖
   * 单个机器人的选择曾经造成过 `#11` 被实盘恢复的事故（见本文件顶部那段）。
   */
  private effectiveDryRun(traderId: number, trader: { dryRun?: boolean | null }): boolean {
    const running = this.dryRunOf(traderId);
    if (running !== null) return running;
    return trader.dryRun ?? env.dryRun;
  }

  /**
   * **启动代数**：每个机器人最近一次启动的序号。
   *
   * 用途只有一个：让"上一次启动的看门狗/回调"能判断自己是否已经过期，
   * 从而不去覆盖后来者的状态（见 `startTraderAsync`）。
   */
  private readonly startGeneration = new Map<number, number>();
  private readonly startWatchdogs = new Map<number, NodeJS.Timeout>();

  runningIds(): number[] {
    return [...this.running.keys()];
  }

  /** 正在运行的机器人的启动时刻，供健康检查计算启动宽限期。 */
  runningSince(): ReadonlyMap<number, number> {
    return this.startedAt;
  }

  statusOf(traderId: number): TraderStatus {
    return this.running.get(traderId)?.currentStatus ?? 'stopped';
  }

  /**
   * **下一轮决策的预定触发时刻**（epoch 毫秒），没有排程时 `null`。
   *
   * 由 `AutoTrader.nextCycleAt` 提供 —— 它记的是**定时器真正被排到的那一刻**，
   * 已经把"模型要求的间隔"和"失败短重试"都算进去了。界面据此显示倒计时，
   * **不自己推算**（推算会忽略那两件事，从而显示错误的时间）。
   */
  nextCycleAtOf(traderId: number): number | null {
    return this.running.get(traderId)?.nextCycleAt ?? null;
  }

  /**
   * **模拟盘账户读数** —— 由本地台账折算，不碰交易所。
   *
   * ## 余额怎么来（用户 2026-10-27 需求）
   *
   * 用户原话：「模拟盘不应该根据真实钱包的余额，而应该可以自定义模拟盘的余额」。
   *
   * ```
   *   walletBalance = 起始余额 + 已实现净盈亏
   *   unrealizedPnl = Σ 各持仓按标记价算出的浮盈
   *   marginUsed    = Σ 各持仓占用的保证金
   * ```
   *
   * 三个数**全部**来自本地台账，逐笔可核对 —— 与「账是可核对的」那条口径一致。
   *
   * ## 为什么浮盈要按**标记价**实时算
   *
   * 持仓行里存的是入场价与数量，浮盈必须用当前标记价才准。这里走
   * `this.running` 里那个 AutoTrader 的行情服务；机器人还没起来时（比如对账路径）
   * 拿不到标记价，就**按 0 计** —— 宁可少算浮盈，也不要凭空造一个价格。
   * 调用方（`connectionFor`）只在**运行中**才会读到这个函数，所以那种情况很少。
   *
   * ## 起始余额的回落顺序
   *
   *   `paper_starting_balance` → `initial_equity` → 默认 1000
   *
   * 老机器人（迁移前创建的）两个字段都可能为 0，回落给一个能开仓的默认值，
   * 而不是 0 —— 0 余额会让每一笔开仓都被「保证金不足」拒掉，看起来像功能坏了。
   */
  /**
   * 这台机器人**模拟盘本金的权威值**（`paper_starting_balance` → `initial_equity` → 默认）。
   *
   * 公开给 API 层：控制台的「账户」页要显示与机器人决策时**完全一样**的余额，
   * 否则两边会各算一套、然后对不上。回落顺序与 `paperAccountStateOf` 必须一致 ——
   * 所以只在这里实现一次，两处都调它。
   */
  paperStartingBalanceOf(traderId: number): number {
    const trader = traders.get(traderId);
    const explicit = trader?.paperStartingBalance ?? 0;
    if (explicit > 0) return explicit;
    const fallback = trader?.initialEquity ?? 0;
    if (fallback > 0) return fallback;
    return DEFAULT_PAPER_BALANCE;
  }

  private paperAccountStateOf(traderId: number): ReturnType<typeof paperAccountState> {
    const startingBalance = this.paperStartingBalanceOf(traderId);
    const realizedPnl = tradeStore.lifetimeNetPnl(traderId);

    /*
     * 浮盈与保证金：只有运行中的机器人拿得到标记价。
     *
     * ⚠️ 折算抽到 `paperPositionTotals()`（binance/paperWallet.ts）里，
     * 与控制台读数是**同一个函数** —— 原先这里与 api/server.ts 各写一份，
     * 而这里把方向判断写成了大写 `'LONG'`（库里存的是小写），
     * 于是模拟盘多头浮盈符号恒反、且与控制台读数互相矛盾（2026-11-09 修）。
     */
    const live = this.running.get(traderId);
    const marks = live ? live.paperMarkPrices() : new Map<string, number>();
    const openPositions = positions.open(traderId);
    const { unrealizedPnl, marginUsed } = paperPositionTotals(openPositions, marks);
    const accruedFunding = this.paperOpenAccruedFundingOf(traderId, openPositions);

    return paperAccountState({
      startingBalance,
      realizedPnl,
      accruedFunding,
      unrealizedPnl,
      marginUsed,
    });
  }

  /**
   * Resolve an exchange account into a live connection, reusing it if present.
   *
   * ## `exchangeAccountId === null` —— 纯模拟盘机器人（用户 2026-10-27 需求）
   *
   * 模拟盘不需要真实账户：它不下真实订单（`BinanceBroker` 的 dryRun 分支全程本地
   * 模拟），余额由本地台账折算（`binance/paperWallet.ts`）。所以这里在**没有账户**
   * 且 `dryRun` 为真时，建一条**只有公开行情**的连接（`connectExchange` 本来就允许
   * 不传凭据 —— 它只做校时与 `exchangeInfo`，都不需要签名）。
   *
   * 再给 broker 挂上 `paperAccount`：`getAccountState()` 从此读本地台账，
   * 而不是发一次签名的 `/fapi/v3/account`。
   *
   * ⚠️ **`dryRun` 为假时无账户一律拒绝**：那是"要下真单却没有凭据"，
   * 必须明确报错，绝不能静默降级成模拟盘（那会让操作员以为在下真单）。
   */
  private async connectionFor(
    traderId: number,
    exchangeAccountId: number | null,
    dryRun: boolean,
  ): Promise<AnyExchangeConnection> {
    /*
     * ⚠️ **缓存键必须带上 `dryRun`（2026-10-11 审查发现的 P0）。**
     *
     * 原来键只有 `traderId`，命中就直接返回 —— **完全不比对 `dryRun`**。后果：
     *
     *   1. 开机数秒后对全部机器人做对账，那是按**实盘**建的连接；
     *   2. 之后操作员按默认的「模拟盘」启动同一台机器人；
     *   3. 它拿到的是第 1 步那条**实盘**连接 —— 日志写"模拟盘"，**订单真实成交**。
     *
     * 这是"一个字段说模拟、另一个字段在下真单"，比任何账目偏差都严重：
     * 操作员以为在纸面上试，钱已经动了。
     *
     * 键改成 `traderId:paper|live`：两种模式各持一条连接，互不冒充。
     * 同一台机器人的两种模式**本来就不该共享**连接对象 ——
     * 它的 `dryRun` 是构造时定死的，不是可切换的开关。
     */
    const cacheKey = connectionCacheKey(traderId, dryRun);
    const existing = this.connections.get(cacheKey);
    if (existing) return existing;

    /* --- 纯模拟盘：没有账户，跨多台模拟盘机器人共享 1 条公开只读连接 + 独立本地钱包 --- */
    if (exchangeAccountId === null) {
      if (!dryRun) {
        throw new Error(
          '这台机器人没有绑定交易所账户，只能以模拟盘运行。' +
            '要跑实盘，请先在「交易所」页添加凭证并在创建/编辑时绑定。',
        );
      }
      const paperEnv = resolvePaperPublicEnvironment(env.binanceUseTestnet);
      const wsHostOverride = process.env.BINANCE_WS_HOST || undefined;
      const base = await this.getSharedPaperPublicConnection(paperEnv, wsHostOverride);
      const broker = new BinanceBroker(base.rest, base.market, base.registry, {
        dryRun: true,
        paperAccount: () => this.paperAccountStateOf(traderId),
      });
      const connection: ExchangeConnection = {
        environment: base.environment,
        endpoints: base.endpoints,
        rest: base.rest,
        market: base.market,
        registry: base.registry,
        broker,
        clockOffsetMs: base.clockOffsetMs,
        ...(base.degraded !== undefined ? { degraded: base.degraded } : {}),
      };
      this.connections.set(cacheKey, connection);
      return connection;
    }

    const account = exchanges.getWithSecret(exchangeAccountId);
    if (!account) throw new Error(`找不到交易所账户 ${exchangeAccountId}`);

    /*
     * ══════════════════════════════════════════════════════════════════════
     *  **按交易所分派连接**（2026-11-11 Gate 接线）
     * ══════════════════════════════════════════════════════════════════════
     *
     * 原来这里写死 `connectExchange(...)` —— 于是给一个 Gate 账户启动机器人，
     * 会拿 Gate 的 key 去请求币安（签名必然失败，而错误信息还是币安口径的）。
     *
     * 现在交给 `createExchangeConnection()`：按 `exchange_accounts.exchange`
     * 造对应连接；**环境分别来自账户的 `testnet` 字段**（币安 demo/production、
     * Gate testnet/live），不是全局 env，也不是 `dryRun`。
     *
     * ⚠️ 模拟盘即使**绑定了真实账户**，账户读数也走本地台账 —— 否则模拟盘会看到
     * 真金白银的余额，而它下的单在交易所根本不存在，两边永远对不上。
     * 这正是用户说的「模拟盘不应该根据真实钱包的余额」。
     * （`paperAccount` 只有币安分支会用到；Gate 的"模拟"是测试网，见
     * `gate/connection.ts` 与 `createExchangeConnection` 的说明。）
     */
    const connection = await createExchangeConnection({
      traderId,
      exchange: account.exchange,
      apiKey: account.api_key,
      apiSecret: this.vault.decrypt(account.api_secret_enc),
      testnet: account.testnet === 1,
      dryRun,
      paperAccount: () => this.paperAccountStateOf(traderId),
      ...(process.env.BINANCE_WS_HOST ? { wsHostOverride: process.env.BINANCE_WS_HOST } : {}),
    });

    this.connections.set(cacheKey, connection);
    return connection;
  }

  /**
   * 把连接收窄成**交易循环能直接用的形状**。
   *
   * ## 为什么现在对 Gate 也放行（2026-11-11）
   *
   * 之前这里把 Gate 明确拒绝，因为 `AutoTrader` 的依赖是币安的具体类型
   *（`registry: SymbolRegistry` 同步、`market: BinanceMarketData` 具体类），而
   * Gate 的对应物是异步 `GateContractRegistry` + `GateMarket`。
   *
   * 现在两层都对齐了：
   *   · `registry`：`GateConnection.registry` 就是**同一个** `SymbolRegistry`
   *     （由 `gate/symbols.ts` 在连接创建时把 Gate 合约映射进来）；
   *   · `market`：两个实现都满足 `market/port.ts` 的 `MarketPort`；
   *   · `broker`：两个实现都满足 `trader/brokerPort.ts` 的 `BrokerPort`。
   *
   * ⇒ 对账 / 手工平仓 / 撤销挂单这些"跨交易所通用"的路径不再需要分叉 ——
   * 用同一条连接组装同一个 `AutoTrader` 即可。
   */
  /**
   * 为无绑定凭据的纯模拟盘币安机器人返回进程共享的单一公开只读连接（单飞去重 + 失败自动淘汰）。
   */
  private getSharedPaperPublicConnection(
    environment: BinanceEnvironment,
    wsHostOverride?: string,
  ): Promise<ExchangeConnection> {
    const key = `${environment}:${wsHostOverride ?? ''}`;
    const existing = this.sharedPaperPublicConnections.get(key);
    if (existing) return existing;
    const pending = connectExchange({
      environment,
      dryRun: true,
      quiet: true,
      ...(wsHostOverride ? { wsHostOverride } : {}),
    }).catch((err) => {
      if (this.sharedPaperPublicConnections.get(key) === pending) {
        this.sharedPaperPublicConnections.delete(key);
      }
      throw err;
    });
    this.sharedPaperPublicConnections.set(key, pending);
    return pending;
  }

  private requireTradingConnection(
    connection: AnyExchangeConnection,
    _purpose: string,
  ): AnyExchangeConnection {
    return connection;
  }

  /**
   * Build the model client for a trader and confirm it actually answers.
   *
   * The probe is deliberately part of start-up: a rejected API key would
   * otherwise only surface as a failed trading cycle every N minutes, which is
   * a slow and confusing way to learn that a key is wrong.
   */
  /**
   * 问 provider 要一次这个模型的上下文长度，**写回数据库**。
   *
   * 调用点是 `buildModel()`：只在 `input_token_limit` 为空时才走这里，所以
   * 正常路径下它一辈子只跑一次。见那段注释里"为什么必须在这里补"。
   *
   * 全程不抛：任何失败都只记一条 warn 并保持保守预算 —— **读不到上下文长度
   * 不该让机器人起不来**。
   */
  private async discoverContextLength(
    aiModelId: number,
    row: {
      provider: string;
      protocol?: string | null;
      model: string;
      label: string;
      base_url: string | null;
      api_key_enc: string | null;
    },
  ): Promise<void> {
    const apiKey = this.vault.decryptOptional(row.api_key_enc);
    if (!apiKey && row.provider !== 'custom') return;

    const result = await discoverModels({
      provider: row.provider as never,
      protocol: normalizeLlmProtocol(row.protocol, row.provider),
      apiKey,
      ...(row.base_url ? { baseUrl: row.base_url } : {}),
    });
    if (!result.ok) {
      log.warn(
        `模型「${row.label}」的上下文长度未知，且无法从 provider 发现（${result.message}）——` +
          '**提示词预算将退回保守值**，这会白白浪费上下文（1M 的模型只能用 6 万）。',
      );
      return;
    }

    const match = result.models.find((m) => m.id === row.model);
    if (!match?.contextLength) {
      log.warn(
        `模型「${row.label}」（${row.model}）不在 provider 返回的 ${result.models.length} 个模型里，` +
          '或者它没有 `context_length` 字段 —— 提示词预算退回保守值。',
      );
      return;
    }

    aiModels.update(aiModelId, { inputTokenLimit: match.contextLength });
    log.info(
      `模型「${row.label}」的上下文长度已自动发现：${match.contextLength} tokens —— ` +
        '提示词预算按它重算（换模型后不需要手工填任何东西）。',
    );
  }

  private async buildModel(
    aiModelId: number,
    traderId?: number,
  ): Promise<{ client: LlmClient; config: ReturnType<typeof aiModels.get> }> {
    const row = aiModels.getWithSecret(aiModelId);
    if (!row) throw new Error(`找不到 AI 模型 ${aiModelId}`);

    const apiKey = this.vault.decryptOptional(row.api_key_enc);
    if (!apiKey && row.provider !== 'custom') {
      throw new Error(`AI 模型「${row.label}」还没有存储 API Key`);
    }

    /*
     * ── 补上这个模型的上下文长度（它是提示词预算的唯一依据）────────────────
     *
     * ## 为什么必须在这里补，而不是在创建模型时
     *
     * `promptTokenBudget(inputTokenLimit)` 把**模型能吃的上下文**换算成提示词预算
     * （1M 的模型 → 80 万；见那段注释）。而 `input_token_limit` 这一列**创建端点
     * 从来不写它** —— `POST /api/ai-models` 只填了 temperature / maxTokens /
     * timeout / maxRetries，于是它一直是建表时的默认值 **0**。
     *
     * 而 `promptTokenBudget(0)` 会退回保守的 **6 万**。也就是说：
     *
     *   · 用户换一个 1M 上下文的新模型 → **预算仍停在 6 万**，九成上下文白给；
     *   · 而且**没有任何症状** —— 机器人照常跑，只是看不见那么多标的。
     *
     * 用户的要求原话是：「**如果后续我更换其他模型（上下文/思考等参数有变动，
     * 得保证系统可用性，会自己调节等等）**」。所以这里做成**自愈**的：
     * 这一列为空时，去问 provider 要一次（`/models` 的 `context_length`）
     * 并**写回数据库** —— 下一次启动就不必再问。
     *
     * ## 为什么失败不阻断启动
     *
     * 拉模型列表是一次网络请求，而它失败的原因（网关不稳、该端点不返回
     * `context_length`、Key 权限不含 models 读取）都与"这台机器人能不能交易"
     * 无关。**读不到就退回保守预算**，而不是让机器人起不来 —— 与
     * `getMaxLeverage()` 读不到档位时的处理同一个原则。
     */
    if (!(row.input_token_limit > 0)) {
      await this.discoverContextLength(aiModelId, row).catch(() => undefined);
    }

    const client = new LlmClient({
      provider: row.provider as never,
      protocol: normalizeLlmProtocol(row.protocol, row.provider),
      apiKey,
      model: row.model,
      ...(row.base_url ? { baseUrl: row.base_url } : {}),
      temperature: row.temperature,
      /*
       * ⚠️ **抬到下限**：推理与正文共享这个额度，而推理量随提示词规模增长 ——
       * 16384 的文件已实测被推理吃满、正文 0（见常量上的说明）。
       */
      maxTokens: clientMaxTokensFor(row.max_tokens),
      timeoutSeconds: row.timeout_seconds,
      maxRetries: row.max_retries,
      /*
       * **思考等级 `high` —— 实测这是这个模型的最优档，不是"保守值"。**
       *
       * `row` 上没有这一列 —— 它是**所有模型共用的策略**，不是每个模型各配一个。
       *
       * ## 为什么是 high 而不是更高的档（实测，不是推理）
       *
       * 这个 provider 的 `reasoning_effort` 支持
       * `low | medium | high | xhigh | max`（传 `none`/`minimal` 会被 400：
       * "expected one of ..."）。用户提出的问题是：
       * **"开启/关闭思考会不会影响最终决策的质量"** —— 于是直接量它。
       *
       * 两组题（7 道，全部有唯一正确答案、需要多步推导，且取自这个项目真实
       * 遇到的约束：多约束取小、取整损失、扣成本后的盈亏比、保本守卫的连锁后果）：
       *
       *     档位     正确率(简单4题)  正确率(难题3题)  难题推理token  难题平均耗时
       *     low         4/4              3/3            14,294        22.8s
       *     medium      4/4              3/3             7,736        12.8s
       *     high        4/4              3/3             4,906         8.5s
       *     xhigh       4/4              3/3            13,880        21.5s
       *     max         4/4              3/3            10,397        16.3s
       *
       * **五个档位的正确率完全一样**，而 `high` 的推理量最少、耗时最短。
       * 提高档位是**纯开销**（推理涨 2–3 倍、耗时涨 2.5 倍，答案一字不差）；
       * 而**降到 `low` 反而更慢**（14,294 vs 4,906）—— "低档更省"是错的直觉。
       *
       * ## 这个结论的边界（不要把它当万能）
       *
       * 考的都是**有确定答案的计算与约束判断**。真实决策里还有主观部分
       * （趋势结构、信号强弱），那些题量不出来。但**安全关键的那一半**
       * —— 算仓位、判约束、算风险 —— `high` 已经到顶。
       *
       * ⚠️ 不是所有 provider 都认这个参数，所以 `LlmClient` 里有一层降级：
       * 第一次带上，被 400 拒绝就立刻去掉重来一次，并把这次经历记进日志。
       * **一个可选的思考等级，不该让整条决策链失败。**
       */
      reasoningEffort: 'high',
      ...(traderId !== undefined ? { traderId } : {}),
    });

    const probe = await client.testConnection();
    if (!probe.ok) {
      /*
       * ⚠️ **模型不可达不再阻止启动（2026-10-10，用户定的原则）。**
       *
       * 用户的原话：「模型用尽也不应该让我卡在启动\停止页面上，**切换不切换是用户来决定**，
       * 模型用尽那你**启动以后页面上提示就行**了」。
       *
       * 原来这里是 `throw` —— 于是一个额度用尽的模型会让「启动」直接失败：
       * 操作员既起不来、又被卡在那一页上，还得自己琢磨为什么。
       * 而**换不换模型是操作员的决定**，系统不该替他做，
       * 更不该用"起不来"这种形式**逼**他做。
       *
       * 现在只记事实：`recordLlmHealth` 写进 `llm_health:<id>`，界面上的「最近错误」
       * 读的就是它。启动照常继续 —— 模型不可用时那一轮决策会失败，
       * 而**失败显示在页面上**，那才是操作员需要看到的形态。
       * （之后每次模型调用的成败由下面 `tracked.chat` 持续记录。）
       */
      log.warn(`AI 模型「${row.label}」探测失败，但启动继续：${probe.message}`);
      recordLlmHealth(aiModelId, {
        ok: false,
        at: new Date().toISOString(),
        latencyMs: probe.latencyMs,
        error: probe.message.slice(0, 300),
      });
    } else {
      log.info(
        `AI 模型「${row.label}」（${row.provider}/${row.model}）响应正常，耗时 ${probe.latencyMs}ms`,
      );
    }

    /*
     * ⚠️ **把每次调用的成败记下来 —— 否则它只活在日志里。**
     *
     * 见 `LlmHealth` 的注释：网关连着 12 次回"余额不足"时，界面上一个字都没有。
     * 这里用 `Object.create(client)` 而不是展开（`{...client}`）—— 展开只复制
     * **自有属性**，而 `chat` / `testConnection` 都在原型上，展开会把它们丢掉。
     */
    const tracked = Object.create(client) as LlmClient;
    tracked.chat = async (...args: Parameters<LlmClient['chat']>) => {
      try {
        const result = await client.chat(...args);
        recordLlmHealth(aiModelId, {
          ok: true,
          at: new Date().toISOString(),
          latencyMs: result.latencyMs,
        });
        return result;
      } catch (error) {
        recordLlmHealth(aiModelId, {
          ok: false,
          at: new Date().toISOString(),
          error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        });
        throw error;
      }
    };

    return { client: tracked, config: aiModels.get(aiModelId) };
  }

  /* ---------------------------------------------------------------------- */
  /*  Start / stop                                                           */
  /* ---------------------------------------------------------------------- */

  /**
   * Start one trader, optionally retrying a **transient** failure with backoff.
   *
   * Retrying lives here rather than in `resumePersisted()` so there is exactly one
   * retry loop in the lifecycle: the boot path and any future automatic caller get
   * the same policy, and an operator-initiated start stays instant because the
   * operator is present and can see the error themselves.
   */
  async startTrader(
    traderId: number,
    dryRun: boolean,
    options: { retryTransient?: boolean; resuming?: boolean } = {},
  ): Promise<StartResult> {
    /*
     * ⚠️ **全局熔断必须在"生命周期的最底层"判定，而不是只装在 HTTP 路由上。**
     *
     * `GLOBAL_TRADING_DISABLED` 原来只有两处判定：`/start` 与 `/run-once` 路由。
     * 而开机恢复走的是 `resumePersisted()` → `startTrader()`，**中间没有任何开关判定**
     * —— 于是操作员设了 `GLOBAL_TRADING_DISABLED=true` 并重启（改 env 只能靠重启，
     * 这是唯一的变更途径）之后，**所有原本 running 的机器人会照常用 `dryRun=false`
     * 恢复实盘交易**，而 `index.ts` 还会打印「任何机器人都无法启动」——
     * 一句**事实错误**的日志，让操作员以为已经止血。
     *
     * 放在这里而不是只补在 `resumePersisted()`：这是所有启动路径的唯一收口
     * （路由、开机恢复、以及任何未来的自动调用者），一行判定就能让开关真的生效。
     *
     * ⚠️ 三道守卫的**判定与文案**现在都在 `startGuard()` 里（纯函数，有单测钉住）——
     * 改这里之前先看那个函数上面的说明。
     */
    const trader = traders.get(traderId);
    const guard = startGuard({
      traderId,
      globalTradingDisabled: env.globalTradingDisabled,
      traderExists: trader !== undefined,
      running: this.running.has(traderId),
      starting: this.starting.has(traderId),
      shuttingDown: this.shutdownInProgress,
    });
    if (!guard.ok) {
      if (env.globalTradingDisabled) {
        log.warn(`机器人 ${traderId} 的启动被拒绝：GLOBAL_TRADING_DISABLED 已设置。`);
      }
      return { ok: false, error: guard.error, preflight: [] };
    }

    if (!trader) return { ok: false, error: `找不到机器人 ${traderId}`, preflight: [] };

    const liveAckErr = checkAiNativeLiveAckError(trader, dryRun);
    if (liveAckErr) {
      log.warn(`机器人 #${traderId} 实盘启动被安全门禁拦截：未完成 ai_native 实盘风险确认。`);
      return { ok: false, error: liveAckErr, preflight: [] };
    }

    const liveAccountId = !dryRun && trader.exchangeAccountId !== null ? trader.exchangeAccountId : null;
    if (liveAccountId !== null) {
      const peer = this.activeLivePeerOnAccount(liveAccountId, traderId);
      if (peer) {
        return {
          ok: false,
          error:
            `同一实盘钱包同时只能运行 1 个机器人：当前「${peer.name}」正在${peer.state === 'starting' ? '启动' : '运行'}中，请先停止它再切换。`,
          preflight: [],
          conflict: {
            kind: 'active_peer',
            peerTraderId: peer.id,
            peerTraderName: peer.name,
          },
        };
      }
      this.startingLiveAccounts.set(liveAccountId, traderId);
    }

    /*
     * 占位必须在**第一个 await 之前**，否则并发 start 会双双通过上面那道检查
     * （见 `starting` 的说明）。`finally` 保证任何出口都释放 —— 启动失败时
     * 也要能重来，否则一次网络抖动就会让这台机器人**再也点不起来**。
     */
    this.starting.add(traderId);
    /*
     * 清除上一次 `stopTrader()` 残留的取消旗标（与 `startTraderAsync` 对齐）：
     *   · 必须在 `await pendingStop` **之前**清，这样"停 → 启"不会误吃上一次停止的旗标；
     *   · 若在 `await pendingStop` 期间操作员**再次**点停止，新的 `cancelledStarts.add()`
     *     仍会在 await 之后被下面的检查精准捕获。
     */
    this.cancelledStarts.delete(traderId);
    try {
      /*
       * 若该机器人正处于上一次 `stopTrader()` 的异步排空中，必须等旧实例彻底停稳后再继续，
       * 防止两个 `AutoTrader` 并行下单或旧停机流程在后台拆毁新实例的连接。
       */
      while (this.stoppingTraders.has(traderId) || this.manualOps.has(traderId)) {
        const pendingStop = this.stoppingTraders.get(traderId);
        if (pendingStop) {
          await pendingStop.catch(() => undefined);
        }
        const pendingManual = this.manualOps.get(traderId);
        if (pendingManual) {
          await pendingManual.catch(() => undefined);
        }
      }
      if (this.shutdownInProgress || this.stopping) {
        return { ok: false, error: '服务器正在停机清理中，拒绝启动新机器人。', preflight: [] };
      }
      if (this.cancelledStarts.has(traderId)) {
        this.setTraderStatus(traderId, 'stopped', null);
        return { ok: false, error: '启动过程中被操作员取消。', preflight: [], cancelled: true };
      }
      this.traderGenerations.set(traderId, (this.traderGenerations.get(traderId) ?? 0) + 1);
      this.stopping = false;
      const retry = options.retryTransient === true;

      for (let attempt = 0; ; attempt += 1) {
        const outcome = await this.attemptStart(traderId, trader, dryRun);
        if (outcome.result.ok) {
          try {
            const key = `${TRADER_STARTED_AT_PREFIX}${traderId}`;
            const existing = settings.get(key)?.trim();
            if (!options.resuming) {
              settings.set(key, new Date().toISOString());
            } else if (!existing) {
              const firstSnap = equity.list(traderId, 5000)[0]?.timestamp;
              settings.set(key, firstSnap ?? new Date().toISOString());
            }
          } catch {
            /* 运行起始时间写库失败不影响交易循环 */
          }
          return outcome.result;
        }

        const message = outcome.result.error ?? '未知错误';
        const canRetry =
          retry &&
          !outcome.permanent &&
          !this.cancelledStarts.has(traderId) &&
          !this.stopping &&
          attempt < BOOT_RETRY_BACKOFF_MS.length;

        if (!canRetry) return this.markOperatorCancel(traderId, outcome.result);

        const waitMs = BOOT_RETRY_BACKOFF_MS[attempt] ?? 90_000;
        log.warn(
          `机器人 ${traderId} 启动失败（第 ${attempt + 1} 次）：${message}；${Math.round(waitMs / 1000)}s 后重试`,
        );
        runtimeLogs.write(
          traderId,
          'warn',
          'manager',
          `启动失败，${Math.round(waitMs / 1000)} 秒后自动重试（第 ${attempt + 1}/${BOOT_RETRY_BACKOFF_MS.length} 次）：${message}`,
        );
        await this.waitForRetry(waitMs, traderId);
        if (this.cancelledStarts.has(traderId) || this.stopping) {
          return this.markOperatorCancel(traderId, outcome.result);
        }
      }
    } finally {
      this.starting.delete(traderId);
      if (liveAccountId !== null && this.startingLiveAccounts.get(liveAccountId) === traderId) {
        this.startingLiveAccounts.delete(liveAccountId);
      }
      /*
       * 启动循环已经结束 —— 把那面"取消启动"的旗子**收掉**。
       *
       * `cancelledStarts` 原来只增不减（4 处 `add`、0 处 `delete`），于是
       * "这个机器人被要求停止启动"这条信息会**永久留在集合里**，而它正是
       * `startTrader` 判断能不能重试的依据之一（`!this.cancelledStarts.has(id)`）
       * —— 一旦某个机器人被停止过一次，它以后就再也不会被开机重试恢复。
       *
       * 集合的语义是"**进行中**的启动被取消了"，所以生命周期只能到这里为止。
       */
      this.cancelledStarts.delete(traderId);
    }
  }

  /**
   * 失败结果若是**操作员的「停止」**造成的（而不是进程关闭），带上 `cancelled: true`。
   *
   * 必须在 `finally` 收掉 `cancelledStarts` **之前**判定 —— 之后调用方
   * （`resumePersisted` / `startTraderAsync`）只能靠 `result.cancelled` 区分
   * "被叫停"与"启动失败"（2026-11-10 审查 #5：退避等待中被停止，原来返回的
   * 上一轮失败结果不带 `cancelled`，开机恢复随即把它覆写成 `error`，
   * 下次重启又被拉起）。
   *
   * 进程关闭（`stopping`）**不**算操作员取消：那时写 `error` 正是"下次重启要恢复"的意图。
   */
  private markOperatorCancel(traderId: number, result: StartResult): StartResult {
    if (result.ok || result.cancelled || this.stopping) return result;
    if (!this.cancelledStarts.has(traderId)) return result;
    return { ...result, cancelled: true };
  }

  /**
   * 等待下一次重试，但**可以被取消**。
   *
   * 用 1 秒的短切片而不是一次 `setTimeout(waitMs)`：退避最长 90 秒，
   * 而中间任何时刻操作员都可能点"停止"或进程收到 SIGTERM。一次性的长
   * 定时器会让这两个信号都要等满退避才生效 —— 期间机器人还会被启动起来。
   */
  private async waitForRetry(waitMs: number, traderId: number): Promise<void> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (this.stopping || this.cancelledStarts.has(traderId)) return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, deadline - Date.now())));
    }
  }

  private async attemptStart(
    traderId: number,
    trader: NonNullable<ReturnType<typeof traders.get>>,
    dryRun: boolean,
  ): Promise<{ result: StartResult; permanent: boolean }> {
    const checks: PreflightCheck[] = [];

    try {
      /* --- Connection + preflight --------------------------------------- */
      /*
       * ⚠️ **启动前先丢掉这台机器人的缓存连接**（2026-11-11 审查）。
       *
       * 未运行时的对账 / 手工平仓会建一条连接并留在缓存里，而在「交易所」页
       * 换 API Key、Secret 或切测试网只失效了余额缓存、不碰这里 —— 于是换完
       * 凭据再启动，拿到的仍是**旧凭据、旧环境**的那条连接（切到测试网后
       * 仍在主网下单）。`stopTrader` 会清缓存，但"从未启动过"和"开机后
       * 被对账过"的机器人走不到那里。
       *
       * 此刻它不在 `running` 里（`startTrader` 用 `starting` 互斥），
       * 被丢掉的只是一次性调用留下的缓存对象；代价是启动多建一次连接。
       */
      dropConnections(this.connections, traderId);
      const connection = await this.connectionFor(traderId, trader.exchangeAccountId, dryRun);
      /*
       * ══════════════════════════════════════════════════════════════════════
       *  **启动预检：币安与 Gate 各用各的**（2026-11-11 Gate 放开启动）
       * ══════════════════════════════════════════════════════════════════════
       *
       * 两种连接的 broker/market/registry **形状已经对齐**（`BrokerPort` /
       * `MarketPort` / 同一个 `SymbolRegistry`），所以下面组装交易循环的代码
       * 对两者是同一份。只有预检必须分叉：币安那套 `preflight()` 读
       * `BinanceRest` 的签名/权重/持仓模式 API，Gate 的 REST 形状不同。
       *
       * ⚠️ Gate 的"正式网 + dryRun"守卫**不在这里** —— 它在
       * `createExchangeConnection()`（建连接之前）就拒绝了：Gate 的"模拟盘"
       * 就是官方测试网，拿正式网账户跑 dryRun 会**真钱下单**。
       */
      if (isGateConnection(connection)) {
        const gateChecks = await gateStartupChecks(connection);
        checks.push(...gateChecks);
        const blockingGate = gateChecks.filter((c) => !c.ok && c.blocking);
        if (blockingGate.length > 0) {
          dropConnections(this.connections, traderId);
          const message = blockingGate.map((c) => `${c.name}: ${c.detail}`).join(' ');
          this.setTraderStatus(traderId, 'error', message);
          return {
            result: { ok: false, error: message, preflight: checks },
            permanent: isPermanentStartFailure(message),
          };
        }
      } else {
        const connectivity = await preflight(connection, { requireCredentials: !dryRun });
        checks.push(...connectivity);

        const blocking = connectivity.filter((c) => !c.ok && c.blocking);
        if (blocking.length > 0) {
          dropConnections(this.connections, traderId);
          const message = blocking.map((c) => `${c.name}: ${c.detail}`).join(' ');
          this.setTraderStatus(traderId, 'error', message);
          return {
            result: { ok: false, error: message, preflight: checks },
            permanent: isPermanentStartFailure(message),
          };
        }
      }

      /* --- Strategy（**可选**）-------------------------------------------- */
      /*
       * ⚠️ **AI 托管的机器人不依赖策略。**
       *
       * 它的参数整份存在 `agent_config_json` 里（由 AI 自己写），策略对它
       * **完全不生效** —— 见下面 `effectiveConfig` 与 `M6`/`M7` 的说明。
       * 所以这里**不能**因为"策略不存在"就抛错：那会让"把默认策略删掉"直接变成
       * "AI 托管机器人启动不了"，而用户的要求恰恰是
       * 「就算策略工坊里面默认策略 — 稳健就算删除、没有任何策略，都不影响智能托管模式」。
       *
       * 这里原来的写法是 `if (!strategyRecord) throw`，而 `strategies.get()` 对
       * `null` 会返回 `undefined` —— 于是报错信息还会是「找不到策略 null」。
       *
       * 固定策略模式下策略仍然**必须**有，但那条约束由**创建/编辑的 API** 把关，
       * 并且这里给一个说人话的错误，而不是让它在别处以奇怪的方式失败。
       */
      const strategyRecord =
        trader.strategyId === null ? undefined : strategies.get(trader.strategyId);
      /*
       * ⚠️ **判据必须是"这个模式是不是 AI 驱动"，不能写死 `'ai_managed'`**
       *（2026-10-12 实测踩到）。
       *
       * 原来的写法是 `trader.mode !== 'ai_managed'`。加了 `ai_team` 之后，
       * 一个新模式的机器人**会被当成"按固定策略运行"**，于是启动时抛
       * 「它引用的策略已不存在」—— 而 AI 团队模式的参数整份由团队自己管，
       * **本来就不该有策略**。实测症状（#11 启动即 error）：
       *
       *     #11 [团队测试] ai_team status=error
       *     last_error=这个机器人按固定策略运行，但它引用的策略已不存在…
       *
       * 而共享包里**早就导出了 `AI_DRIVEN_MODES`** 就是为了这个 ——
       * 让"哪些模式由 AI 驱动"只有一个定义处，而不是散在各层的字符串比较里。
       * 我上一轮在 API 层用了它，却**漏了这里** —— 于是同一个 bug 换个地方又出现。
       */
      if (!isAiDriven(trader.mode) && !strategyRecord) {
        throw new Error(
          '这个机器人按固定策略运行，但它引用的策略已不存在 —— 请为它重新选择一个策略，或改成 AI 托管模式。',
        );
      }
      const config: StrategyConfig = isPortfolioQuant(trader.mode)
        ? buildPortfolioQuantDefaultConfig()
        : isMomentumSniper(trader.mode)
          ? buildMomentumSniperDefaultConfig()
          : isAiNative(trader.mode)
            ? buildAiNativeDefaultConfig()
            : this.configOf(strategyRecord);

      /* --- Model -------------------------------------------------------- */
      /*
       * ⚠️ **把 `config` 一起解构出来**（2026-10-17）：它的 `maxTokens` 就是构造
       * `LlmClient` 时用的那个输出预算，而交易循环的**空正文重试**要靠它放大预算
       *（`DecisionModel.outputBudgetTokens`）。不传的话，那 4 倍放大**不生效** ——
       * 见 `autoTrader.ts` 的 `emptyContentRetryPlan()` 与它上面那段说明。
       *
       * 别名 `modelConfig` 是必需的：上面几行的 `config` 是**策略配置**
       *（`StrategyConfig`），两者同名会直接编译不过。
       */
      let client: LlmClient;
      let modelConfig: ReturnType<typeof aiModels.get>;
      const v4ParsedAgentCfg = (() => {
        if ((!isPortfolioQuant(trader.mode) && !isMomentumSniper(trader.mode)) || !trader.agentConfigJson) {
          return null;
        }
        try {
          const parsed = StrategyConfigSchema.safeParse(JSON.parse(trader.agentConfigJson));
          return parsed.success ? parsed.data : null;
        } catch {
          return null;
        }
      })();
      const v4UsesAiAssist =
        trader.mode === 'portfolio_quant' && isPortfolioAiAssistEnabled(v4ParsedAgentCfg);
      const sniperUsesAiConfirm =
        trader.mode === 'momentum_sniper' && isSniperAiConfirmEnabled(v4ParsedAgentCfg);

      if (
        trader.mode === 'quant' ||
        (trader.mode === 'portfolio_quant' && !v4UsesAiAssist) ||
        (trader.mode === 'momentum_sniper' && !sniperUsesAiConfirm)
      ) {
        const isV4 = trader.mode === 'portfolio_quant';
        const isSniper = trader.mode === 'momentum_sniper';
        const quantNoopError = (): never => {
          throw new Error(
            isV4
              ? '量化组合模式（portfolio_quant）禁止调用 LLM 客户端'
              : isSniper
                ? '动量狙击模式（momentum_sniper）未开启 AI 终审，禁止调用 LLM 客户端'
                : '纯量化模式（quant）禁止调用 LLM 客户端',
          );
        };
        client = {
          complete: async () => quantNoopError(),
          chat: async () => quantNoopError(),
          testConnection: async () => ({
            ok: true,
            message: isV4
              ? `量化组合四引擎（${PORTFOLIO_QUANT_ENGINE_VERSION} · 零 LLM）`
              : isSniper
                ? `动量狙击（${MOMENTUM_SNIPER_ENGINE_VERSION} · 零 LLM）`
                : '纯量化确定性引擎（零 LLM）',
            latencyMs: 0,
          }),
        } as unknown as LlmClient;
        checks.push({
          name: isSniper ? '动量狙击引擎' : '量化引擎',
          severity: 'ok',
          ok: true,
          detail: isV4
            ? `量化组合四引擎（${PORTFOLIO_QUANT_ENGINE_VERSION}）全天候分舱控波已就绪（资金费套利 3.0 + 宏观趋势 3.0 + 5日横截面动量 + 资金流突破 · 零 LLM · 零 Token 消耗）。`
            : isSniper
              ? `动量狙击（${MOMENTUM_SNIPER_ENGINE_VERSION}）已就绪：Top-60 三周期 A+ 雷达 + 6 点盘口过滤 + 逐仓结构止损 + TP1 45% 落袋转 BE+ / Shelf2 锁 TP1（零 LLM · 零 Token 消耗）。`
              : '纯量化确定性引擎已就绪（复用 AI500 v3 雷达与 4 切分 WFO 护栏 · 零 LLM · 零 Token 消耗）。',
          blocking: false,
        });
      } else if (v4UsesAiAssist || sniperUsesAiConfirm) {
        const modeTitle = sniperUsesAiConfirm ? '动量狙击 AI 指挥官操盘' : '量化组合 AI 投委协同';
        const targetModelId =
          aiModels.get(trader.aiModelId)?.id ?? resolveExplicitDefaultAiModel()?.id ?? null;
        if (targetModelId !== null) {
          const built = await this.buildModel(targetModelId, trader.id);
          client = built.client;
          modelConfig = built.config;
          checks.push({
            name: modeTitle,
            severity: 'ok',
            ok: true,
            detail: sniperUsesAiConfirm
              ? `动量狙击（${MOMENTUM_SNIPER_ENGINE_VERSION}）已启用事件驱动 AI 指挥官（模型 ${built.config?.model ?? 'AI'} · 后台 3m 0-Token 雷达命中或持仓事件即时唤醒 + 每 ${trader.cycleIntervalMinutes}m 整点播报 + 持久化连续上下文 + 9 工具自主研判）。`
              : `量化组合四引擎（${PORTFOLIO_QUANT_ENGINE_VERSION}）已启用可选 AI 投委协同（模型 ${built.config?.model ?? 'AI'} · 仅换仓与高危事件复核，异常自动 Fail-Open 回退纯量化）。`,
            blocking: false,
          });
        } else {
          const detail = sniperUsesAiConfirm
            ? '动量狙击 AI 指挥官操盘未找到有效 AI 模型，请绑定模型或设置全局默认模型（或关闭 AI 切回纯算法对照）。'
            : '量化组合 AI 投委协同未找到有效 AI 模型，将自动 Fail-Open 回退为纯数学四引擎运行。';
          checks.push({
            name: modeTitle,
            severity: 'warn',
            ok: true,
            detail,
            blocking: false,
          });
          const missingError = (): never => {
            throw new Error(detail);
          };
          client = {
            complete: async () => missingError(),
            chat: async () => missingError(),
            testConnection: async () => ({ ok: false, message: detail, latencyMs: 0 }),
          } as unknown as LlmClient;
        }
      } else if (trader.mode === 'ai_managed' && isAiManagedUsingPresetModel(trader.id)) {
        const defaultModel = resolveExplicitDefaultAiModel();
        if (defaultModel) {
          const built = await this.buildModel(defaultModel.id, trader.id);
          client = built.client;
          modelConfig = built.config;
          const via = defaultModel.providerName || defaultModel.label;
          checks.push({
            name: '语言模型',
            severity: 'ok',
            ok: true,
            detail: `智能托管模式已绑定全局默认模型 ${defaultModel.model}（${via}）。`,
            blocking: false,
          });
        } else {
          const detail =
            '智能托管模式未启用：尚未配置全局默认 AI 模型，请前往「设置 → AI 模型」添加厂商并星标默认模型，或在机器人配置中指定模型。';
          checks.push({
            name: '语言模型',
            severity: 'error',
            ok: false,
            detail,
            blocking: false,
          });
          runtimeLogs.write(trader.id, 'error', 'manager', detail);
          log.warn(`机器人 #${trader.id} ${detail}`);
          const missingError = (): never => {
            throw new Error(detail);
          };
          client = {
            complete: async () => missingError(),
            chat: async () => missingError(),
            testConnection: async () => ({ ok: false, message: detail, latencyMs: 0 }),
          } as unknown as LlmClient;
        }
      } else if (trader.mode === 'ai_native' && isAiNativeUsingPresetModel(trader.id)) {
        const defaultModel = resolveExplicitDefaultAiModel();
        if (defaultModel) {
          const built = await this.buildModel(defaultModel.id, trader.id);
          client = built.client;
          modelConfig = built.config;
          const via = defaultModel.providerName || defaultModel.label;
          checks.push({
            name: '语言模型',
            severity: 'ok',
            ok: true,
            detail: `AI 原生模式已绑定全局默认模型 ${defaultModel.model}（${via}）。`,
            blocking: false,
          });
        } else {
          const detail =
            'AI 原生默认模型未就绪：请先前往「设置 → AI 模型」添加厂商并星标默认模型，或在机器人配置中指定模型。';
          checks.push({
            name: '语言模型',
            severity: 'error',
            ok: false,
            detail,
            blocking: false,
          });
          runtimeLogs.write(trader.id, 'error', 'manager', detail);
          log.warn(`机器人 #${trader.id} ${detail}`);
          const missingError = (): never => {
            throw new Error(detail);
          };
          client = {
            complete: async () => missingError(),
            chat: async () => missingError(),
            testConnection: async () => ({ ok: false, message: detail, latencyMs: 0 }),
          } as unknown as LlmClient;
        }
      } else {
        const built = await this.buildModel(trader.aiModelId, trader.id);
        client = built.client;
        modelConfig = built.config;
        checks.push({
          name: '语言模型',
          severity: 'ok',
          ok: true,
          detail: '模型已成功响应探测请求。',
          blocking: false,
        });
      }

      /*
       * ── AI 团队模式的**模型出口**（2026-10-12 新增，与智能托管完全隔离）──
       *
       * ## 为什么在这里分叉，而不是改动那个已有的 `model`
       *
       * 用户硬约束：「这次更新是一个全新的项目，和现在智能托管是 2 个东西……
       * **不要影响我现在实盘跑的机器人**」。
       *
       * 所以 `ai_team` 走**另一条构造路径**，而 `strategy` / `ai_managed`
       * 用的那个 `model` 对象**一个字节都不变** —— 后者上面挂着用户的真金白银。
       *
       * ## 出口怎么来的
       *
       * 团队模式需要"一个网关 + 动态模型名"（magpie 是 705 个模型共用一套
       * baseUrl/key）。而 `ai_models` 表是"一条记录 = 一个供应商 + 一个模型"。
       *
       * 所以复用那条记录当**网关出口**：它的 baseUrl/key 就是网关的，
       * 模型名由角色路由在运行时决定（见 `magpieGateway.ts` 的文件头说明）。
       * **这样用户不用学新配置概念** —— 他已经在「AI 模型」里配过 magpie 了。
       */
      /* --- Assemble ----------------------------------------------------- */
      const marketData = this.marketDataFor(connection);

      // A trader created before its exchange credential existed (or created with
      // a hand-typed baseline) would otherwise show a meaningless return
      // percentage forever. Seed it from the real wallet balance on first start.
      if (trader.initialEquity <= 0) {
        const live = await connection.broker.getAccountState().catch(() => null);
        if (live && live.walletBalance > 0) {
          traders.update(traderId, { initialEquity: live.walletBalance });
          const message = `起始权益已从交易所读取：${live.walletBalance.toFixed(2)} USDT`;
          runtimeLogs.write(traderId, 'info', 'manager', message);
          eventBus.publish({
            type: 'log',
            traderId,
            level: 'info',
            message,
            scope: 'manager',
            timestamp: new Date().toISOString(),
          });
        }
      }

      /*
       * --- Config reachability ----------------------------------------------
       *
       * 这个配置在这个账户规模下**究竟能不能开出仓来**。
       *
       * ⚠️ 这条检查是实测逼出来的：机器人空转了 60 多个周期一笔单没开，
       * 而每轮周期都"成功"、日志干净、状态显示 running ——
       * **唯一的现象是"什么都不发生"**。
       *
       * 根因是两条互相矛盾的配置，数字上完全不显眼：
       * 山寨币名义上限 4.55 USDT < 币安最小名义 5 USDT，任何仓位都不成立。
       *
       * 放进预检是因为**这是操作员一定会看到的地方** ——
       * 而"参数不可达"与"市场不好"在控制台上长得一模一样：
       * 前者是配置错误，后者才是策略判断。混为一谈的代价是几十轮空转。
       *
       * ⚠️ **位置很要紧**：必须在读到真实权益之后。放在前面的话它会拿
       * `initialEquity`（可能是 0）去算，于是**这个检查本身会给出错误结论** ——
       * 一个用来防错的东西自己出错，比没有它更糟。
       *
       * **不阻断启动**：某一类标的不可达时另一类可能仍然可交易
       * （实测里 BTC/ETH 可以、山寨币不行）。阻断会让一个还能工作的机器人启动不了。
       */
      /*
       * ⚠️ **必须用「生效配置」，不是策略配置。**
       *
       * AI 托管机器人的参数存在 `agent_config_json`（由 AI 自己写），
       * 策略里的那份**不生效**。第一次实现时我用了策略配置，于是预检报出：
       *
       *     山寨币开不出仓位：名义上限 9.11 × 0.5 = 4.56，低于 minPositionSize=12
       *
       * 而 AI 早把 minPositionSize 调成 5、比例调成 1 —— **那两个数字在生效配置里
       * 根本不存在**。也就是说这个检查**报了一个不存在的问题，同时漏掉了真正的问题**。
       *
       * 一个用来防错的检查自己给出错误结论，比没有它更糟：它会让操作员去修一个
       * 不存在的问题，同时对真问题视而不见。
       */
      const effectiveConfig = (() => {
        const raw = traders.get(traderId)?.agentConfigJson;
        /*
         * ⚠️ **用 `isAiDriven` 而不是写死 `'ai_managed'`。**
         *
         * 这里是"AI 模式下用 `agent_config_json` 当生效配置"的读取点。
         * 写死单模式名的话，`ai_team` 会读不到自己的配置 —— 而它的参数同样
         * 存在那一列（AI 自己管）。**症状是"AI 配的参数没生效"，
         * 而界面上看不出任何异常。**
         */
        if (isAiDriven(trader.mode) && typeof raw === 'string' && raw.length > 0) {
          try {
            const parsedAi = StrategyConfigSchema.safeParse(JSON.parse(raw));
            if (parsedAi.success) {
              return usesManagedRadar(trader.mode)
                ? clampAiManagedHardLimits(parsedAi.data)
                : isPortfolioQuant(trader.mode)
                  ? clampPortfolioQuantConfig(parsedAi.data)
                  : isMomentumSniper(trader.mode)
                    ? clampMomentumSniperConfig(parsedAi.data)
                    : isAiNative(trader.mode)
                      ? clampAiNativeConfig(parsedAi.data)
                      : parsedAi.data;
            }
          } catch {
            // 坏 JSON 与 schema 不通过走同一条回落路径。
          }
          // 与 `AutoTrader.refreshAgentState()` 的回落保持一致：坏 AI 配置时用策略配置。
          log.warn(`机器人 #${traderId} 的 AI 配置无法解析，可达性检查按策略配置进行。`);
        }
        return config;
      })();

      const reachEquity = await connection.broker
        .getAccountState()
        .then((s) => s.walletBalance)
        .catch(() => trader.initialEquity);
      /*
       * 候选池的**真实**交易所约束。
       *
       * 全部取自 `registry`（它解析的就是 `fapi/v1/exchangeInfo`），
       * **不接受任何推测的数字** —— 我上一版在这里编了一个
       * `EXCHANGE_MIN_NOTIONAL_USD = 5`，而真值按标的不同（BTC 50、ETH 20、山寨 5），
       * 于是体检恰好漏掉了唯一真正不可达的那一类。
       *
       * 用**配置里的候选池**而不是"全部合约"：体检要回答的是
       * "照这个配置能交易哪些标的"，所以标的集合必须与配置一致。
       */
      const universe = new Set<string>([...effectiveConfig.coinSource.staticCoins]);
      /*
       * ⚠️ **动态候选池在启动时**无法**评估 —— 这里原来写的是
       * `...(useCoinPool ? [] : [])`，两个分支都是空数组。**
       *
       * 那个写法读起来像"忘了写"，它其实是有意的（启动时还没有行情）。
       * 但**有意降级写成了看不出意图的样子**，于是下一个人只会看到两个空分支。
       * 现在把它变成一个有名有姓的事实，后面的报告按它决定措辞。
       */
      const usesDynamicUniverse =
        effectiveConfig.coinSource.sourceType !== 'static' ||
        effectiveConfig.coinSource.useCoinPool ||
        effectiveConfig.coinSource.useOITop;
      const constraints = [...universe]
        .flatMap((symbol) => {
          try {
            const info = connection.registry.require(symbol);
            return [
              {
                symbol,
                minNotional: info.minNotional,
                stepSize: info.stepSize,
                price: 0, // 下面用实时标记价填 —— 价格影响取整后的有效下限。
                isMajor: connection.registry.isMajor(symbol),
              },
            ];
          } catch {
            return [];
          }
        });

      /*
       * 价格必须用**实时标记价**：取整后的有效下限依赖它
       * （HYPE 在 80 时下限 5 会取整到 5.60，在 100 时是 5.00）。
       * 拿不到价格的标的一并跳过 —— 用 0 会除零，用一个旧价会给出错误结论。
       */
      const priced = (
        await Promise.all(
          constraints.map(async (c) => {
            const price = await connection.broker.getMarkPrice(c.symbol).catch(() => 0);
            return price > 0 ? { ...c, price } : null;
          }),
        )
      ).filter((c): c is NonNullable<typeof c> => c !== null);

      const reach = checkConfigReachability({
        equity: reachEquity,
        maxMarginUsagePercent: effectiveConfig.riskControl.maxMarginUsage,
        ratios: {
          major: effectiveConfig.riskControl.btcEthMaxPositionValueRatio,
          altcoin: effectiveConfig.riskControl.altcoinMaxPositionValueRatio,
        },
        minPositionSize: effectiveConfig.riskControl.minPositionSize,
        maxLeverage: {
          major: effectiveConfig.riskControl.btcEthMaxLeverage,
          altcoin: effectiveConfig.riskControl.altcoinMaxLeverage,
        },
        symbols: priced,
      });

      /*
       * 报告形式是"**哪些标的能交易**"而不是"某一类可行吗" ——
       * 后者（"BTC 不行、SOL 行"）没法直接用于决策，前者可以。
       */
      /*
       * ⚠️ 报告里必须说清**评了哪些标的**。
       *
       * 实测撞到过：这里只评了 `staticCoins`（BTC/ETH），而配置里
       * `useCoinPool: true` —— **动态币池那些真正能交易的山寨币根本没被评估**。
       * 于是预检对操作员说"一个都开不出来"，而实际上 SOL/HYPE 是可以的。
       *
       * 启动时拿不到动态币池（它需要先拉行情），**但报告必须诚实说明范围** ——
       * 否则操作员会据此做出错误决定。这与我前面几处犯的错是同一类：
       * **一个说得太满的检查，比一个范围明确的检查更糟。**
       */
      const poolNote = effectiveConfig.coinSource.useCoinPool
        ? `（只评了静态列表；动态币池需要行情，启动时不评估 —— 里面可能有可交易的标的）`
        : '';
      /*
       * ── 「一个都没评到」不等于「都不可交易」 ──────────────────────────────
       *
       * `checkConfigReachability` 的 `ok` 定义是 `tradable.length > 0` ——
       * 那在"评了 N 个、0 个能开"时是对的（有结论：规模不够），但
       * **在"一个都没评"时是错的**：它什么都没看，却产出了
       * 「当前配置下没有可交易的标的」这句总结。
       *
       * 实盘就是这个形状：AI 的配置用动态币池、`staticCoins` 为空 —— 于是
       * `universe` 是空集，而日志每轮报一次"没有可交易的标的"。
       * 那句话会让人去改一个**根本没错**的配置。
       *
       * 所以分两种：
       *   · **用动态池** → `ok`（中性）：这是"未评估"，不是"不可达"；
       *   · **纯静态且列表为空** → 才是真的配置错误（它确实不会交易任何东西）。
       */
      const nothingEvaluated = universe.size === 0;
      checks.push({
        name: '可交易标的',
        severity: nothingEvaluated || reach.ok ? 'ok' : 'warn',
        ok: nothingEvaluated || reach.ok,
        detail: nothingEvaluated
          ? usesDynamicUniverse
            ? '这次没有评估任何标的：配置用的是动态候选池，而它要等到启动后拉到行情才能确定。' +
              '**这不代表没有可交易的标的** —— 真正的候选池在第一个周期才成型。'
            : '配置里一个标的都没有（静态列表为空，也没开动态候选池）—— 这个机器人不会交易任何东西。'
          : reach.summary + poolNote,
        blocking: false,
      });
      // 被挡下的逐个列出（最多 5 个）—— 操作员需要知道是哪些、为什么。
      for (const v of reach.blocked.slice(0, 5)) {
        checks.push({
          name: `不可交易（${v.symbol}）`,
          severity: 'warn',
          ok: false,
          detail: v.reason,
          blocking: false,
        });
      }
      /*
       * ⚠️ **`nothingEvaluated` 时不报"没有可交易的标的"。**
       *
       * 那句总结在"评了 N 个、0 个能开"时是**结论**；在"一个都没评"时是**臆断** ——
       * 而它每轮都会出现在日志里，把人引去改一个根本没错的配置。实盘上正是如此：
       * AI 的配置用动态币池、静态列表为空，于是日志一直在报那句话。
       *
       * 只有**纯静态且列表为空**才是真的配置错误 —— 那种情况单独说，措辞也不同。
       */
      if (!reach.ok && !nothingEvaluated) {
        log.warn(`机器人 #${traderId} 当前配置下没有可交易的标的：${reach.summary}`);
      } else if (nothingEvaluated && !usesDynamicUniverse) {
        log.warn(
          `机器人 #${traderId} 的配置里没有任何候选标的（静态列表为空、也没开动态候选池）—— 它不会交易任何东西。`,
        );
      }

      const model: DecisionModel = {
        /*
         * ⚠️ **当前输出预算**（2026-10-17）：思维链模型的 `reasoning_content` 与正文
         * **共享** `max_tokens`，而 `budgetFor()` 的 4 倍放大**只覆盖 `ModelRouter`
         * 那条路（ai_team）** —— `ai_managed` 直连 `client.complete`，从来没享受过它。
         *
         * 于是"预算被思维链吃光 → `finish_reason=length` + **正文为空**"在 `ai_managed`
         * 上没有兜底：用同一份预算再问一次**必然还是空**（那是结构性截断，不是偶发）。
         *
         * 这里把**构造 `client` 时那个模型记录的 `maxTokens`** 交给交易循环，
         * 它才能在空正文重试时放大预算（`autoTrader.ts` 的 `emptyContentRetryPlan()`）。
         *
         * `?.` 是必要的：`aiModels.get()` 的返回类型可空（`buildModel` 内部已确认
         * 那一行存在，但类型上仍要收一次）。传 `undefined` = **不放大**（行为与改动前
         * 完全一致），所以这里读不到也不会有副作用。
         */
        /*
         * ⚠️ 基准必须是 `client` **实际生效**的预算（`clientMaxTokensFor`，已抬到下限），
         * 不是原始 `row.max_tokens` —— 否则空正文重试会把预算**缩小**（审查 #4）。
         * 团队模式走路由模型、不用这个 `client`，保持原值以免改变团队行为。
         */
        outputBudgetTokens:
          modelConfig === undefined ? undefined : clientMaxTokensFor(modelConfig.maxTokens),
        complete: async (systemPrompt, userPrompt, options) => {
          const result = await client.complete(systemPrompt, userPrompt, options);
          return {
            text: result.text,
            latencyMs: result.latencyMs,
            ...(typeof result.ttftMs === 'number' && Number.isFinite(result.ttftMs)
              ? { ttftMs: result.ttftMs }
              : {}),
            usage: {
              promptTokens: result.usage.promptTokens,
              completionTokens: result.usage.completionTokens,
              /*
               * 把这两个数一路带到落库 —— 见 `autoTrader` 里 `progress` 上的说明。
               * **适配层漏掉它们，前面所有的工作都白做**：数据在最后一跳丢掉，
               * 而界面上什么都不会显示。
               */
              cachedTokens: result.usage.cachedTokens,
              reasoningTokens: result.usage.reasoningTokens,
            },
            /*
             * 原生工具调用（标准 function calling）—— **必须在最后一跳透传**。
             * 漏掉它，上游 agent 循环就只看得到 text，于是退回文本协议。
             */
            ...(result.toolCalls !== undefined ? { toolCalls: result.toolCalls } : {}),
          };
        },
        chat: async (messages, options) => {
          const result = await client.chat(messages, options);
          return adaptClientChatResult(result);
        },
      };

      // 智能托管 2.0 轻量平仓复盘通道（异步单次调用，将因果教训写入 agent_memory，不改参数、绝不阻塞平仓主链路）
      const tradeReviewer = createTradeReviewer({
        traderId,
        enabled: () => traders.get(traderId)?.mode === 'ai_managed',
        model,
      });

      /*
       * BUG-1 修复：传入已解析并钳制过 `agent_config_json` 的 `effectiveConfig`（而非默认 `config`），
       * 杜绝服务重启后在首轮决策运行前的窗口期内，30s 保护守卫误用 `defaultStrategyConfig()`
       * 复活已关闭的 `drawdownGuard` 强平波段底仓。
       */
      const autoTrader = new AutoTrader({
        trader,
        config: effectiveConfig,
        registry: connection.registry,
        market: connection.market,
        marketData,
        broker: connection.broker,
        model,
        // 显式透传实际生效模型（含全局默认 ⭐ 模型）的上下文窗口，避免跟随默认时误读占位 `trader.aiModelId` 的旧窗口。
        ...(modelConfig?.inputTokenLimit && modelConfig.inputTokenLimit > 0
          ? { modelInputTokenLimit: modelConfig.inputTokenLimit }
          : {}),
        ...(this.getOpenAccruedFunding
          ? { getOpenAccruedFunding: this.getOpenAccruedFunding }
          : {}),
        agent: {
          configOverride: () => null,
          triggerReview: () => ({ accepted: false, note: '智能托管 2.0 已停用旧后台改参审视。' }),
          settleOnly: () => undefined,
          reviewTrade: (t) => tradeReviewer.reviewTrade(t),
        },
      });

      /*
       * ══════════════════════════════════════════════════════════════════════
       *  ⚠️⚠️ **启动飞行中点「停止」必须真的生效**（外部 issue #143，真实资金）
       * ══════════════════════════════════════════════════════════════════════
       *
       * ## 原来这里没有任何取消检查
       *
       * `attemptStart()` 的窗口是**几秒到几十秒**（建连接、校时、`exchangeInfo`、
       * 模型探测、拉持仓对账）。操作员在这个窗口里点「停止」时：
       *
       * ```
       *   stopTrader()                   ← 第一句 cancelledStarts.add(traderId)
       *     this.running.get(traderId)   ← undefined（实例还没被写进去）
       *     → 走 else：只写一个 'stopped' 状态就返回
       *   …
       *   attemptStart() 仍在 await 中
       *     this.running.set(...)        ← 照常把实例放进去
       *     await autoTrader.start()     ← 照常起循环，**用真钱开始下单**
       * ```
       *
       * 结果是**界面显示已停止、而机器人真的开单** —— 比"按钮反应慢"严重得多，
       * 它给出的是**已停止的假象**。而 `startTrader` 的 `finally` 还会
       * `cancelledStarts.delete()`，连这条停止意图的痕迹都不留。
       *
       * ## 两道守卫，位置各有用意
       *
       *   · **第一道（下面，`running.set` 之前）**：取消已经发生就别把实例放进
       *     `running` —— 否则 `statusOf()` 会读到一个从没启动过的"运行中"实例。
       *   · **第二道（`autoTrader.start()` 之后）**：启动本身也要等（首轮周期、
       *     用户数据流），期间操作员仍可能点停止 —— 那就立刻把它停掉。
       *
       * `permanent: true` 很关键：`startTrader` 的重试判据是
       * `!outcome.permanent && !cancelledStarts.has(id) && …`，若这里返回 false，
       * "停止"会被重试机制重新拉起来 —— 等于**停止请求被系统否决**。
       */
      if (this.cancelledStarts.has(traderId) || this.stopping) {
        const isOperatorCancel = this.cancelledStarts.has(traderId) && !this.stopping;
        dropConnections(this.connections, traderId);
        if (isOperatorCancel) {
          this.setTraderStatus(traderId, 'stopped', null);
          runtimeLogs.write(
            traderId,
            'info',
            'manager',
            '启动过程中收到「停止」—— 已放弃本次启动，不会起交易循环。',
          );
          return {
            result: { ok: false, error: '启动过程中被操作员取消。', preflight: checks, cancelled: true },
            permanent: true,
          };
        }
        // 服务器停机/重启中断启动：绝不把数据库状态改写为 stopped，否则重启后永不自动恢复
        return {
          result: { ok: false, error: '服务器正在停机清理，中止本次启动。', preflight: checks },
          permanent: true,
        };
      }

      this.running.set(traderId, autoTrader);
      this.startedAt.set(traderId, Date.now());
      await autoTrader.start();

      /*
       * 第二道：`start()` 本身也要花时间（首轮周期可能已经在下单路上）。
       * 期间收到的停止要立刻兑现 —— 否则同样是"界面已停、实际在跑"。
       *
       * ⚠️ **`persist` 必须传 `true`**（默认值）：这是**操作员点的停止**，
       * 不是进程关闭。`stop(reason, false)` 那个分支的文档写明它专给进程关闭用 ——
       * 因为 `resumePersisted()` 只恢复 `running` / `safe_mode` / `error`，
       * **刻意不恢复 `stopped`**（那被当作人的决定）。传 `false` 会把操作员的
       * 停止意图丢掉，下一次部署或重启就把这台机器人又拉起来。
       */
      if (this.cancelledStarts.has(traderId) || this.stopping) {
        const isOperatorCancel = this.cancelledStarts.has(traderId) && !this.stopping;
        await autoTrader.stop(
          isOperatorCancel ? '操作员在启动过程中请求停止' : '服务器关闭，中止启动',
          isOperatorCancel,
        );
        this.running.delete(traderId);
        this.startedAt.delete(traderId);
        dropConnections(this.connections, traderId);
        if (isOperatorCancel) {
          this.setTraderStatus(traderId, 'stopped', null);
          runtimeLogs.write(
            traderId,
            'info',
            'manager',
            '启动完成后立刻收到「停止」—— 交易循环已停下。',
          );
          return {
            result: { ok: false, error: '启动完成后被操作员取消。', preflight: checks, cancelled: true },
            permanent: true,
          };
        }
        return {
          result: { ok: false, error: '服务器正在停机清理，中止本次启动。', preflight: checks },
          permanent: true,
        };
      }

      /*
       * 用户数据流：**只有币安接了这一层**（Gate 的 WS 属于阶段 3）。
       *
       * Gate 没有这个流不影响交易循环：成交推送只是"提前知道成交"的加速器，
       * 真正的对账由每个周期的 `reconcile*` 与 `/reconcile` 端点保证
       *（见 `startUserStream` 上方那段"advisory only"的说明）。
       * ⚠️ 不要为了"两边一样"给 Gate 硬塞一个 `BinanceUserDataStream` ——
       * 那会拿 Gate 的 rest 去请求币安的 listenKey 端点，必然失败且噪声很大。
       */
      if (!isGateConnection(connection)) {
        // Attached after the trader is live, so a stream failure can never prevent
        // the trading loop from starting. Paper traders never attach to live account WS.
        if (!dryRun) {
          await this.startUserStream(traderId, connection);
        }
        void startSharedMarketStreams(connection.endpoints).catch((err) => {
          log.warn(`启动共享行情流失败（自动回退 REST）：${(err as Error).message}`);
        });
      }

      /*
       * 第三道：`startUserStream()` 也是网络往返（listenKey + WebSocket）。
       * 期间收到的停止已由 `stopTrader()` 停掉交易循环并写好 `stopped`，
       * 流本身由 `adoptUserStream()` 拒绝登记；这里只是**不能再往下走**——
       * 否则会落 dryRun、写「机器人已启动」并返回 ok:true，与已停止的事实矛盾
       * （2026-11-10 审查 #7）。
       *
       * 进程关闭（`stopping`）不走这里：清理归 `stopAll()`，流已由 `adoptUserStream()`
       * 拒绝登记，其余行为保持不变。
       */
      if (this.cancelledStarts.has(traderId) && !this.stopping) {
        if (this.running.get(traderId) === autoTrader) {
          await autoTrader.stop('操作员在启动过程中请求停止', true);
          this.running.delete(traderId);
          this.startedAt.delete(traderId);
        }
        const leftover = this.userStreams.get(traderId);
        if (leftover) {
          this.userStreams.delete(traderId);
          getSharedMarketStreams().orderFillBus.setUserStreamLive(traderId, false);
          await leftover.stop().catch(() => undefined);
        }
        dropConnections(this.connections, traderId);
        this.setTraderStatus(traderId, 'stopped', null);
        runtimeLogs.write(
          traderId,
          'info',
          'manager',
          '启动收尾（订阅用户数据流）期间收到「停止」—— 已放弃本次启动。',
        );
        return {
          result: { ok: false, error: '启动完成后被操作员取消。', preflight: checks, cancelled: true },
          permanent: true,
        };
      }

      const mode = dryRun ? '模拟盘' : '实盘';
      /*
       * ══════════════════════════════════════════════════════════════════════
       *  ⚠️⚠️ **把这次用的 `dryRun` 落库**（2026-10-13 实测安全修复）
       * ══════════════════════════════════════════════════════════════════════
       *
       * ## 为什么必须落库
       *
       * 否则服务重启后，`resumePersisted` 只能拿到**一个进程级的值**，
       * 于是"操作员用它启动时选模拟盘"这件事**在重启后丢失** ——
       * 测试机器人被静默恢复成实盘（线上 `#11` 真的发生过）。
       *
       * ## ⚠️ 落库失败不能让启动失败
       *
       * 机器人**已经在跑了**（上面 `autoTrader.start()` 已完成）——
       * 此时抛异常会让调用方以为"没启动"，而实际在跑。
       * 那比"下次重启时回落到 env"糟得多。
       * 所以这一条单独包 try/catch，失败只记日志。
       */
      try {
        traders.setDryRun(traderId, dryRun);
      } catch (error) {
        log.warn(
          `机器人 ${traderId} 的纸面模式未能落库（不影响本次运行，但重启后会回落到进程开关）：` +
            `${(error as Error).message}`,
        );
      }
      runtimeLogs.write(traderId, 'info', 'manager', `机器人已启动（${mode}）`);
      eventBus.publish({
        type: 'log',
        traderId,
        level: 'info',
        message: `机器人已启动（${mode}）`,
        scope: 'manager',
        timestamp: new Date().toISOString(),
      });

      return { result: { ok: true, preflight: checks }, permanent: false };
    } catch (error) {
      const message = (error as Error).message;
      log.error(`启动机器人 ${traderId} 失败：${message}`);
      this.running.delete(traderId);
      dropConnections(this.connections, traderId);
      if (this.cancelledStarts.has(traderId) && !this.stopping) {
        /*
         * 操作员在启动过程中已点击「停止」：即使建连/初始化抛错，也保持 stopped，
         * 避免落成 error 后在下次服务重启时被 resumePersisted() 意外复活下单。
         */
        this.setTraderStatus(traderId, 'stopped', null);
        return {
          result: { ok: false, error: message, preflight: checks, cancelled: true },
          permanent: true,
        };
      }
      this.setTraderStatus(traderId, 'error', message);
      return {
        result: { ok: false, error: message, preflight: checks },
        permanent: isPermanentStartFailure(message),
      };
    }
  }

  /**
   * Stop a trader's loop **and wait for the cycle already in flight**.
   *
   * `AutoTrader.stop()` now drains the running cycle (see its comment: a cycle
   * that dies mid-way between "entry filled" and "stop placed" leaves an
   * unprotected leveraged position). The map entry is deliberately kept until the
   * drain finishes, so a concurrent `startTrader` cannot slip a second instance
   * in behind this one while it is still writing.
   */
  /**
   * **启动机器人 —— 同步返回，真正的启动在后台继续。**
   *
   * ## 为什么需要它（2026-10-10，用户报的卡顿）
   *
   * 用户的原话：「机器人启动\停止，用户点击以后应该是瞬间完成（起码 UI 页面上
   * 用户感觉是瞬间完成，现在运行中的机器人运行\停止会卡住很久）」。
   *
   * 原来的 `/start` 直接 `await startTrader(...)`：它要先建交易所连接、拉持仓、
   * 对账、再 `this.running.set(...)` —— 这几步实测要几秒到几十秒，而期间
   * `statusOf()` 仍是 `stopped`（那个 id 还没进 `running`）。于是界面表现成
   * **点了启动、什么都没发生**，直到全部完成才跳一下。
   *
   * 现在：**守卫同步判完 → 状态立刻置为 `starting` 并返回**，真正的启动在后台跑；
   * 失败时由启动路径自己写 `error` 状态（那条路径本来就有），界面靠推送看到结果。
   *
   * 守卫**不重复实现**：这里调的就是 `startGuard`，与 `startTrader` 同一个纯函数。
   */
  startTraderAsync(traderId: number, dryRun: boolean): StartResult {
    const trader = traders.get(traderId);
    const guard = startGuard({
      traderId,
      globalTradingDisabled: env.globalTradingDisabled,
      traderExists: trader !== undefined,
      running: this.running.has(traderId),
      starting: this.starting.has(traderId),
      shuttingDown: this.shutdownInProgress,
    });
    if (!guard.ok) return { ok: false, error: guard.error, preflight: [] };
    if (!trader) return { ok: false, error: `找不到机器人 ${traderId}`, preflight: [] };

    const liveAckErr = checkAiNativeLiveAckError(trader, dryRun);
    if (liveAckErr) {
      return { ok: false, error: liveAckErr, preflight: [] };
    }

    if (!dryRun && trader.exchangeAccountId !== null) {
      const peer = this.activeLivePeerOnAccount(trader.exchangeAccountId, traderId);
      if (peer) {
        return {
          ok: false,
          error:
            `同一实盘钱包同时只能运行 1 个机器人：当前「${peer.name}」正在${peer.state === 'starting' ? '启动' : '运行'}中，请先停止它再切换。`,
          preflight: [],
          conflict: {
            kind: 'active_peer',
            peerTraderId: peer.id,
            peerTraderName: peer.name,
          },
        };
      }
    }

    /*
     * ⚠️ **清掉上一轮「停止」留下的取消旗标**（2026-11-10 回归实测的真实 BUG）。
     *
     * `stopTrader()` 第一句就 `cancelledStarts.add(traderId)`，而这面旗子只在
     * `startTrader()` 的 **finally** 里删除。于是"启动 → 停止 → **立刻再点启动**"时：
     *
     * ```
     *   stopTrader()          ← cancelledStarts.add(id)
     *   startTraderAsync()    ← 新启动
     *   attemptStart()        ← 守卫看到【上一轮停止】留下的旗标
     *     → 判定"启动过程中收到停止"，静默取消，状态保持 stopped
     * ```
     *
     * 实测症状（浏览器回归 B2）：详情页点「启动」后**什么都没发生** ——
     * 接口返回 `ok:true`（异步接受了），前端只看到状态仍是 stopped，
     * 日志里只有一行「启动过程中收到「停止」—— 已放弃本次启动」。
     * 更常见的是"每次停止之后的下一次启动必被取消"，因为旗标会一直留到
     * 下一次 `startTrader` 退出才被删。
     *
     * 语义：**这里是一次新的、显式的启动请求**，操作员最新的意图就是启动；
     * 上一轮的停止意图已经兑现（`running` 早已被 stopTrader 删掉）。
     * 如果停止是在**这次启动开始之后**才点的，`stopTrader` 会重新 `add` 这面旗子
     * （下面 `void this.startTrader(...)` 之前没有 await，不存在把新停止信号
     * 抹掉的窗口），"飞行中停止"的守卫保持不变。
     */
    this.cancelledStarts.delete(traderId);

    /*
     * ⚠️ **这里不能先 `starting.add` 再调 `startTrader`** —— `startTrader` 自己的
     * 守卫会看到"已经在启动了"而拒绝，启动永远起不来。
     * 所以只写状态（界面立刻变），占位交给 `startTrader` 自己加：
     * 中间**没有 await**，两次调用在同一个同步块里，不存在并发窗口。
     */
    /*
     * **启动代数** —— 每次启动自增。看门狗与回调据此判断"我还是不是当前那一代"，
     * 避免一次陈旧的启动（或它的看门狗）去覆盖后来者的状态（2026-10-11 审查发现）。
     */
    const generation = (this.startGeneration.get(traderId) ?? 0) + 1;
    this.startGeneration.set(traderId, generation);

    this.setTraderStatus(traderId, 'starting', null);

    /*
     * ⚠️ **"卡在启动中"本身是个 bug，必须有兜底（2026-10-10 实测）。**
     *
     * 用户点启动后界面停在「正在启动中」，而且**再点也点不动** —— 因为
     * `startTrader` 的 `starting` 占位一直没释放，守卫就一直回
     * 「该机器人正在启动中」。根因是启动流程里某一步没有返回
     *（模型不可用那条路上有长重试），而**状态与占位都跟着它一起悬住**。
     *
     * 所以加一道看门狗：无论如何，启动要么进 `running`，要么落到 `error`
     * 并释放占位。**"永远停在启动中"不是一种可接受的状态** ——
     * 操作员既看不到结论，也失去了重试的能力。
     */
    const prevWatchdog = this.startWatchdogs.get(traderId);
    if (prevWatchdog) clearTimeout(prevWatchdog);
    const startWatchdog = setTimeout(() => {
      if (this.startWatchdogs.get(traderId) === startWatchdog) {
        this.startWatchdogs.delete(traderId);
      }
      /* 已经有更新的一次启动接管或操作员已点停止 → 这个陈旧看门狗什么都不做。 */
      if (this.startGeneration.get(traderId) !== generation) return;
      if (this.cancelledStarts.has(traderId) || this.stopping) return;
      if (this.running.has(traderId)) return;
      const message =
        `启动仍在进行中，已超过 ${Math.round(START_WATCHDOG_MS / 1000)} 秒未完成` +
        '（可能是 AI 模型不可用导致的长重试）。请等待它结束；若持续不结束请看服务器日志。';
      log.error(`机器人 ${traderId} ${message}`);
      this.setTraderStatus(traderId, 'error', message);
    }, START_WATCHDOG_MS);
    this.startWatchdogs.set(traderId, startWatchdog);
    /* 别让这个定时器拖住进程退出。 */
    startWatchdog.unref?.();

    const clearWatchdog = () => {
      clearTimeout(startWatchdog);
      if (this.startWatchdogs.get(traderId) === startWatchdog) {
        this.startWatchdogs.delete(traderId);
      }
    };

    void this.startTrader(traderId, dryRun)
      .then((result) => {
        clearWatchdog();
        if (this.startGeneration.get(traderId) !== generation) return;
        if (result.ok) return;
        if (this.stopping || this.shutdownInProgress) return;
        if (result.cancelled) {
          /* 兜底确保 DB 状态落为 stopped，防止取消竞态下残留 starting/error 导致重启后复活下单。 */
          this.setTraderStatus(traderId, 'stopped', null);
          log.info(`机器人 ${traderId} 的启动已被取消，状态保持 stopped（不记为 error）。`);
          return;
        }
        log.warn(`机器人 ${traderId} 启动失败：${result.error ?? '未知错误'}`);
        /* 失败必须落到 `error` —— 否则状态会停在 `starting` 上（见看门狗）。 */
        this.setTraderStatus(traderId, 'error', result.error ?? '启动失败');
      })
      .catch((error: unknown) => {
        clearWatchdog();
        if (this.startGeneration.get(traderId) !== generation) return;
        const message = (error as Error).message;
        log.error(`机器人 ${traderId} 启动时抛错：${message}`);
        this.setTraderStatus(traderId, 'error', message);
      });
    return { ok: true, preflight: [] };
  }

  /** 查找同一实盘交易所钱包下正在运行或启动中的其它实盘机器人（模拟盘/纯纸面盘豁免）。 */
  private activeLivePeerOnAccount(
    accountId: number,
    excludeTraderId: number,
  ): { id: number; name: string; state: 'running' | 'starting' } | null {
    const reserved = this.startingLiveAccounts.get(accountId);
    if (reserved !== undefined && reserved !== excludeTraderId) {
      const row = traders.get(reserved);
      return { id: reserved, name: row?.name ?? `#${reserved}`, state: 'starting' };
    }
    for (const [id] of this.running) {
      if (id === excludeTraderId) continue;
      const row = traders.get(id);
      if (!row || row.exchangeAccountId !== accountId) continue;
      if (this.effectiveDryRun(id, row)) continue;
      return { id, name: row.name, state: 'running' };
    }
    for (const id of this.starting) {
      if (id === excludeTraderId) continue;
      const row = traders.get(id);
      if (!row || row.exchangeAccountId !== accountId) continue;
      if (this.effectiveDryRun(id, row)) continue;
      return { id, name: row.name, state: 'starting' };
    }
    return null;
  }

  /** 等待同一实盘钱包下正在异步停机排空的其它实盘机器人彻底停稳。 */
  private async waitForPeerStopDrainsOnAccount(accountId: number, excludeTraderId: number): Promise<void> {
    for (;;) {
      const pending: Promise<void>[] = [];
      for (const [id, drain] of this.stoppingTraders) {
        if (id === excludeTraderId) continue;
        const row = traders.get(id);
        if (!row || row.exchangeAccountId !== accountId) continue;
        if (this.effectiveDryRun(id, row)) continue;
        pending.push(drain.catch(() => undefined));
      }
      if (pending.length === 0) break;
      await Promise.all(pending);
    }
  }

  /**
   * 实盘启动前置闸门（单钱包单活 + 停机旧机遗留仓位自动清理 / 显式一键过户）并异步拉起机器人。
   *
   * - 模拟盘（`dryRun = true`）或无交易所账户机器人直接走 `startTraderAsync`，零额外开销；
   * - 同实盘钱包已有运行/启动中的实盘机器人 → 返回 `conflict.kind = 'active_peer'`；
   * - 同实盘钱包仅有已停机机器人且留有 DB `open`/`pending` 行：
   *   1) 先自动替旧机跑一次对账，将在交易所已平掉的僵死行干净记账结清；
   *   2) 若交易所仍有真实未平仓位/挂单：
   *      · `handoffPositions !== true` → 返回 `conflict.kind = 'stopped_peer_positions'` 供操作员确认；
   *      · `handoffPositions === true` → 原子过户持仓/保护单/论点给当前机器人并立即启动。
   */
  async prepareAndStartTraderAsync(
    traderId: number,
    dryRun: boolean,
    options: { handoffPositions?: boolean } = {},
  ): Promise<StartResult> {
    const trader = traders.get(traderId);
    const guard = startGuard({
      traderId,
      globalTradingDisabled: env.globalTradingDisabled,
      traderExists: trader !== undefined,
      running: this.running.has(traderId),
      starting: this.starting.has(traderId),
      shuttingDown: this.shutdownInProgress,
    });
    if (!guard.ok) return { ok: false, error: guard.error, preflight: [] };
    if (!trader) return { ok: false, error: `找不到机器人 ${traderId}`, preflight: [] };

    const liveAckErr = checkAiNativeLiveAckError(trader, dryRun);
    if (liveAckErr) {
      return { ok: false, error: liveAckErr, preflight: [] };
    }

    if (dryRun || trader.exchangeAccountId === null) {
      return this.startTraderAsync(traderId, dryRun);
    }

    const accountId = trader.exchangeAccountId;
    if (this.startingLiveAccounts.get(accountId) === traderId) {
      return { ok: false, error: '该机器人正在启动中，请稍候。', preflight: [] };
    }
    const immediatePeer = this.activeLivePeerOnAccount(accountId, traderId);
    if (immediatePeer) {
      return {
        ok: false,
        error:
          `同一实盘钱包同时只能运行 1 个机器人：当前「${immediatePeer.name}」正在${immediatePeer.state === 'starting' ? '启动' : '运行'}中，请先停止它再切换。`,
        preflight: [],
        conflict: {
          kind: 'active_peer',
          peerTraderId: immediatePeer.id,
          peerTraderName: immediatePeer.name,
        },
      };
    }

    // 同步抢占该实盘钱包的启动锁，防止两次并发点击跨 await 双开，并清掉旧取消旗标。
    this.cancelledStarts.delete(traderId);
    this.startingLiveAccounts.set(accountId, traderId);
    let handedOffFromTraderIds: number[] | undefined;
    let handedToAsyncStart = false;
    try {
      await this.waitForPeerStopDrainsOnAccount(accountId, traderId);
      if (this.cancelledStarts.has(traderId) || this.shutdownInProgress) {
        return { ok: false, cancelled: true, error: '启动已在准备阶段被取消。', preflight: [] };
      }

      // 等完停机排空后再确认一次没有别的实盘机器人抢先启动
      const peerAfterWait = this.activeLivePeerOnAccount(accountId, traderId);
      if (peerAfterWait) {
        return {
          ok: false,
          error:
            `同一实盘钱包同时只能运行 1 个机器人：当前「${peerAfterWait.name}」正在${peerAfterWait.state === 'starting' ? '启动' : '运行'}中，请先停止它再切换。`,
          preflight: [],
          conflict: {
            kind: 'active_peer',
            peerTraderId: peerAfterWait.id,
            peerTraderName: peerAfterWait.name,
          },
        };
      }

      let peerRows = positions.openByOtherTradersOnAccount(accountId, traderId);
      if (peerRows.length > 0) {
        // 先替已停机旧机跑一遍对账，将在交易所其实已经平掉的僵死持仓干净结清
        const peerIds = [...new Set(peerRows.map((r) => r.trader_id))];
        for (const peerId of peerIds) {
          if (this.running.has(peerId) || this.starting.has(peerId)) continue;
          try {
            await this.reconcileTrader(peerId);
          } catch (error) {
            log.warn(
              `启动前清理已停机机器人 #${peerId} 的遗留持仓对账失败（将按既有记录拦截/提示）：${(error as Error).message}`,
            );
          }
        }
        if (this.cancelledStarts.has(traderId) || this.shutdownInProgress) {
          return { ok: false, cancelled: true, error: '启动已在准备阶段被取消。', preflight: [] };
        }
        peerRows = positions.openByOtherTradersOnAccount(accountId, traderId);
      }

      if (peerRows.length > 0) {
        if (!options.handoffPositions) {
          const uniquePeerNames = [...new Set(peerRows.map((r) => r.trader_name))];
          const uniqueSymbols = [...new Set(peerRows.map((r) => r.symbol))];
          const conflictPositions: StartConflictPosition[] = peerRows.map((r) => ({
            traderId: r.trader_id,
            traderName: r.trader_name,
            symbol: r.symbol,
            side: r.side,
            quantity: r.quantity,
            entryPrice: r.entry_price,
            leverage: r.leverage,
            status: r.status === 'pending' ? 'pending' : 'open',
            stopLoss: r.stop_loss,
            takeProfit: r.take_profit,
          }));
          return {
            ok: false,
            error:
              `同一实盘钱包的已停机机器人「${uniquePeerNames.join('、')}」仍持有 ${peerRows.length} 笔未平持仓/挂单（${uniqueSymbols.join('、')}）。请先平仓，或确认「一键过户持仓并启动」由当前机器人无缝接管。`,
            preflight: [],
            conflict: {
              kind: 'stopped_peer_positions',
              peerTraderId: peerRows[0]!.trader_id,
              peerTraderName: peerRows[0]!.trader_name,
              positions: conflictPositions,
            },
          };
        }

        const handoff = positions.handoffFromAccountPeers({
          accountId,
          targetTraderId: traderId,
          targetTraderName: trader.name,
          excludedTraderIds: [...this.running.keys(), ...this.starting.keys()],
        });
        if (handoff.transferred.length > 0) {
          handedOffFromTraderIds = handoff.sourceTraders.map((s) => s.traderId);
          for (const src of handoff.sourceTraders) {
            runtimeLogs.write(
              src.traderId,
              'info',
              'manager',
              `已将 ${src.symbols.length} 笔未平持仓/挂单（${src.symbols.join('、')}）原样过户交接给「${trader.name}」。`,
            );
          }
          const srcLabels = handoff.sourceTraders.map((s) => `「${s.traderName}」`).join('、');
          const allSymbols = [...new Set(handoff.transferred.map((t) => t.symbol))];
          runtimeLogs.write(
            traderId,
            'info',
            'manager',
            `已从 ${srcLabels} 过户接管 ${handoff.transferred.length} 笔持仓/挂单（${allSymbols.join('、')}），保留原入场价与交易所保护单并继续管理。`,
          );
        }
      }

      // 释放前置占位前紧接同步进入 startTraderAsync（中间无 await，startTrader 会立即重新占位）
      if (this.startingLiveAccounts.get(accountId) === traderId) {
        this.startingLiveAccounts.delete(accountId);
      }
      handedToAsyncStart = true;
      const started = this.startTraderAsync(traderId, dryRun);
      return handedOffFromTraderIds && handedOffFromTraderIds.length > 0
        ? { ...started, handedOffFromTraderIds }
        : started;
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        preflight: [],
      };
    } finally {
      if (!handedToAsyncStart && this.startingLiveAccounts.get(accountId) === traderId) {
        this.startingLiveAccounts.delete(accountId);
      }
    }
  }

  async stopTrader(traderId: number): Promise<void> {
    // Record the operator's intent before doing any async work, so a boot retry
    // parked in `waitForRetry()` aborts instead of starting the trader seconds
    // after it was told to stop.
    this.cancelledStarts.add(traderId);
    /* 立即递增启动代次并清掉未到点的 90s 启动看门狗，防止停机后状态被篡改为 error 并在重启后复活。 */
    this.startGeneration.set(traderId, (this.startGeneration.get(traderId) ?? 0) + 1);
    const pendingWatchdog = this.startWatchdogs.get(traderId);
    if (pendingWatchdog) {
      clearTimeout(pendingWatchdog);
      this.startWatchdogs.delete(traderId);
    }
    const stopGen = (this.traderGenerations.get(traderId) ?? 0) + 1;
    this.traderGenerations.set(traderId, stopGen);
    const autoTrader = this.running.get(traderId);
    const previousDrain = this.stoppingTraders.get(traderId);

    /*
     * 先把 UI 可见状态定为 `stopped`（从 `running` 摘除 + 写库），保证点击停止立刻翻态；
     * 同时把异步排空 Promise 登记进 `stoppingTraders`，并按 `stopGen` 代次保护清理：
     *   · 新启动的 `startTrader()` 看到 `stoppingTraders` 时必须等旧停机排空完毕再启动，杜绝双实例；
     *   · 清理 `researchRefresher`/`userStreams`/`connections` 前校验当前代次仍等于 `stopGen`，
     *     确保绝不会拆毁后续新实例已建好的连接。
     */
    this.running.delete(traderId);
    this.startedAt.delete(traderId);
    try {
      settings.set(`${TRADER_STARTED_AT_PREFIX}${traderId}`, '');
    } catch {
      /* 清理运行起始时间失败不影响停机 */
    }
    if (autoTrader) {
      /* 掐断在途的 AI 请求 —— 这是"停止"要立即生效的那部分。 */
      autoTrader.abortInFlightCycle();
    }
    this.setTraderStatus(traderId, 'stopped', null);

    const drainPromise = (async () => {
      if (previousDrain) {
        await previousDrain.catch(() => undefined);
      }
      if (autoTrader) {
        await autoTrader.stop();
      }
      this.cancelFillReconcile(traderId);
      if (this.traderGenerations.get(traderId) === stopGen) {
        const stream = this.userStreams.get(traderId);
        if (stream) {
          getSharedMarketStreams().orderFillBus.setUserStreamLive(traderId, false);
          await stream.stop().catch(() => undefined);
          if (this.traderGenerations.get(traderId) === stopGen) {
            this.userStreams.delete(traderId);
          }
        }
        if (this.traderGenerations.get(traderId) === stopGen) {
          dropConnections(this.connections, traderId);
        }
      }
      runtimeLogs.write(traderId, 'info', 'manager', '机器人已停止');
    })();

    this.stoppingTraders.set(traderId, drainPromise);
    try {
      await drainPromise;
    } finally {
      if (this.stoppingTraders.get(traderId) === drainPromise) {
        this.stoppingTraders.delete(traderId);
      }
    }
  }

  /**
   * Run one cycle immediately, without waiting for the timer.
   *
   * Exposed so an operator can force a re-evaluation (for example right after
   * changing a strategy, or before stepping away from the machine) rather than
   * waiting out the interval.
   */
  async runCycleNow(traderId: number): Promise<string> {
    const autoTrader = this.running.get(traderId);
    if (!autoTrader) throw new Error('该机器人当前未在运行。');
    return autoTrader.runOnce();
  }

  /**
   * 熔断器**此刻**的读数 —— 让控制台能回答"它为什么一单都不开"。
   *
   * 机器人**没在运行**时返回 `null`：这个数必须用一份**在内存里的**配置来重算，
   * 而 AI 托管下那份配置来自 `traders.agent_config_json`（与策略表里那份可能不同）。
   * 从数据库另拼一份会算出与交易循环不一致的答案 —— 宁可让调用方知道"不知道"。
   */
  readCircuitBreaker(traderId: number): CircuitBreakerReading | null {
    return this.running.get(traderId)?.circuitBreakerReading() ?? null;
  }

  /**
   * 将在线修改的安全配置同步到正在运行的 `AutoTrader` 实例（若未运行则无操作）。
   * 下一轮决策立即读到新配置，不影响当前已有持仓与挂单。
   */
  applyLiveUpdate(
    traderId: number,
    patch: {
      name?: string;
      cycleIntervalMinutes?: number;
      initialEquity?: number;
      strategyId?: number | null;
      config?: StrategyConfig;
      note?: string;
    },
  ): boolean {
    const running = this.running.get(traderId);
    if (!running) return false;
    running.applyLiveConfigUpdate(patch);
    return true;
  }

  /**
   * 这台机器人**生效**的杠杆上限 —— 控制台用它当有效杠杆表盘的刻度。
   *
   * ## 为什么必须走「生效配置」
   *
   * AI 托管机器人的参数存在 `agent_config_json`（AI 自己写），策略表里那份
   * **不生效**。这个坑在可达性检查里已经记过一次：那个检查用策略配置算出了
   * 「名义上限 9.11 × 0.5 = 4.56，低于 minPositionSize=12」，而 AI 早把比例
   * 调成了 1 —— **报了一个不存在的问题，同时漏掉真问题**。刻度取错上限，
   * 指针就会停在一个没有意义的位置上。
   *
   * ## 为什么取两者中较大的那个
   *
   * `btcEthMaxLeverage` 与 `altcoinMaxLeverage` 是两个独立上限，而表盘要表达的是
   * **这台机器人的敞口天花板**，不是某一个标的的限制 —— 所以取大的那个。
   *
   * 返回 `null` 表示读不到。调用方应当显示"不知道"，**不要回落成 0**：
   * 0 会让表盘看起来像"完全没加杠杆"，而那恰好是最容易被误读成安全的状态。
   */
  leverageCap(traderId: number): number | null {
    const trader = traders.get(traderId);
    if (!trader) return null;
    /*
     * ⚠️ **AI 托管不需要策略。**
     *
     * 下面那一段本来就会优先用 `agent_config_json`，但它上面有一道
     * `if (!record) return null` —— 于是"策略被删掉"会让杠杆表盘整个变成
     * 「不知道」，而 AI 托管的杠杆上限在它自己的配置里，根本不缺。
     *
     * 所以：没有策略时，AI 托管用默认配置兜底（随后立刻被 `agent_config_json`
     * 覆盖）；固定策略模式仍然返回 `null`（那种情况下确实读不到）。
     */
    const record = trader.strategyId === null ? undefined : strategies.get(trader.strategyId);
    if (!record && !isAiDriven(trader.mode)) return null;
    let config: StrategyConfig =
      record?.config ??
      (isPortfolioQuant(trader.mode)
        ? buildPortfolioQuantDefaultConfig()
        : isMomentumSniper(trader.mode)
          ? buildMomentumSniperDefaultConfig()
          : isAiNative(trader.mode)
            ? buildAiNativeDefaultConfig()
            : StrategyConfigSchema.parse({}));
    const raw = trader.agentConfigJson;
    if (isAiDriven(trader.mode) && typeof raw === 'string' && raw.length > 0) {
      try {
        const parsed = StrategyConfigSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          config = usesManagedRadar(trader.mode)
            ? clampAiManagedHardLimits(parsed.data)
            : isPortfolioQuant(trader.mode)
              ? clampPortfolioQuantConfig(parsed.data)
              : isMomentumSniper(trader.mode)
                ? clampMomentumSniperConfig(parsed.data)
                : isAiNative(trader.mode)
                  ? clampAiNativeConfig(parsed.data)
                  : parsed.data;
        }
      } catch {
        // 坏 JSON 与 schema 不通过都回落到策略配置 —— 与可达性检查保持一致。
      }
    }
    return Math.max(config.riskControl.btcEthMaxLeverage, config.riskControl.altcoinMaxLeverage);
  }

  /**
   * Reconcile one trader's ledger against the exchange **without trading**.
   *
   * Needed because the interesting failure is precisely the one a cycle cannot
   * cover: a position whose exchange-side stop or target fired while the trader
   * was stopped. Waiting for a cycle to fix it means the console shows the wrong
   * PnL for as long as the trader stays stopped — which is exactly when someone
   * is looking at it.
   *
   * Deliberately built with a **stub model**: reconciliation reads the exchange's
   * fill history and never consults an LLM, so making that structural means a
   * broken API key can never block the books from being corrected.
   */
  /** 等待指定机器人正在进行的停机排空收尾，避免排空结束前提前构造一次性并发实例。 */
  private async waitForStopDrain(traderId: number): Promise<void> {
    const pendingStop = this.stoppingTraders.get(traderId);
    if (pendingStop) {
      await pendingStop.catch(() => undefined);
    }
  }

  /** 按机器人维度串行化一次性手工对账/平仓操作，避免各自持有独立写锁队列造成双实例竞争。 */
  private async withManualOpLock<T>(traderId: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.manualOps.get(traderId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => undefined).then(() => gate);
    this.manualOps.set(traderId, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.manualOps.get(traderId) === chained) {
        this.manualOps.delete(traderId);
      }
    }
  }

  async reconcileTrader(
    traderId: number,
  ): Promise<{
    recovered: number;
    corrected: number;
    /**
     * 尝试修正的笔数与其中"因边界存疑保留本地"的笔数 —— 见
     * `AutoTrader.reconcileTradeHistory()` 的返回值说明。
     *
     * ⚠️ 这两个数必须一路透传到操作员看得见的那条日志：只报 `corrected` 时，
     * 一个恒定的假数字（"每次都是修正 50 笔"）会把"每一轮都在重复尝试同一批
     * 判不出来的回合"这件事藏起来。
     */
    correctedAttempted: number;
    correctedKept: number;
    funding: number;
  }> {
    const trader = traders.get(traderId);
    if (!trader) throw new Error('机器人不存在。');

    /*
     * **纯模拟盘机器人没有交易所侧可对账**（PR #185 的传播缺口，2026-11-09 补）。
     *
     * 它的成交、持仓与盈亏全部来自本地模拟（`BinanceBroker` 的 dryRun 分支），
     * 交易所流水里从来没有它的单 —— 这个端点本来的职责（"从
     * `/fapi/v1/userTrades` 补齐进程未运行时发生的平仓"）对它没有任何输入。
     *
     * 而原来会继续往下走，于是对着一条**永远走不通**的路径报错：
     *
     *   · 机器人从未启动过（`dry_run = NULL`）且环境是实盘时，
     *     `effectiveDryRun()` 返回 false → `connectionFor(null, false)` 抛出
     *     「没有绑定交易所账户，只能以模拟盘运行」→ 操作员点「对账」得到 400，
     *     功能看起来是坏的；
     *   · 机器人正在跑时，`runReconcile()` 会去查交易所成交流水 —— 同样没有可查的东西。
     *
     * 所以直接返回"没有可对账的东西"。这与 `autoTrader` 在总账校验里对
     * `exchangeAccountId === null` 的处理一致（那里也直接跳过交易所侧比较）。
     */
    if (trader.exchangeAccountId === null) {
      return { recovered: 0, corrected: 0, correctedAttempted: 0, correctedKept: 0, funding: 0 };
    }

    /*
     * When the trader is live, reconcile **through the live instance**.
     *
     * Building a second `AutoTrader` here used to run a full ledger pass
     * concurrently with the trading cycle: both read the same `trades` rows and
     * the same positions, and both could book the same close — or one could close
     * a local row the other had just corrected. `runReconcile()` waits for the
     * in-flight cycle, so there is only ever one writer.
     *
     * The stub-model construction below is still used for a trader that is not
     * running, which is the case this endpoint exists for (a position closed
     * while the bot was down), and keeps the structural guarantee that
     * reconciliation never depends on an LLM.
     */
    return this.withManualOpLock(traderId, async () => {
      await this.waitForStopDrain(traderId);

      const live = this.running.get(traderId);
      if (live) return live.runReconcile();

      const connection = this.requireTradingConnection(
        await this.connectionFor(traderId, trader.exchangeAccountId, this.effectiveDryRun(traderId, trader)),
        '对账',
      );
      /* `null` = 不依赖策略（AI 托管）；这里本来就已容错，只是要接受空值。 */
      const strategyRecord =
        trader.strategyId === null ? undefined : strategies.get(trader.strategyId);
      const parsed = strategyRecord
        ? StrategyConfigSchema.safeParse(strategyRecord.config)
        : null;
      const config: StrategyConfig = parsed?.success
        ? parsed.data
        : StrategyConfigSchema.parse({});

      const autoTrader = new AutoTrader({
        trader,
        config,
        registry: connection.registry,
        market: connection.market,
        marketData: this.marketDataFor(connection),
        broker: connection.broker,
        model: {
          complete: () => Promise.reject(new Error('对账不调用模型')),
        },
      });

      return autoTrader.reconcileTradeHistory();
    });
  }
  /**
   * 操作员手工平掉一个持仓。**无论机器人在跑还是已停止，都必须能用。**
   *
   * ## 为什么不复用 `this.running` 里的实例就够了
   *
   * 机器人停止时 `running` 里没有实例，而**"已停止的机器人有持仓"恰恰是最需要
   * 手工平仓的场景** —— 它不会再自己了结，仓位会一直挂在那里。
   *
   * 所以形状照 `reconcileTrader`：
   *   · 运行中 → 走实例（只有一个写者）
   *   · 已停止 → 建一个**不调模型**的桩实例，只为拿到 broker 与记账能力
   *
   * ## 一个必须处理的冲突
   *
   * 机器人正在跑的时候手工平仓，**下一个周期它可能会立刻重新开一个同样的仓**
   * （它有额度、也认为那个标的有机会）。**那不是 bug，是它的工作。**
   * 但操作员需要知道这件事 —— 所以返回值里带一个 `stillRunning` 标记，
   * 由界面提示"机器人仍在运行，它可能重新开仓；要它别开请先停止"。
   *
   * @returns 成交结果与"机器人是否仍在运行"
   */
  async closePosition(
    traderId: number,
    symbol: string,
  ): Promise<{ avgPrice: number; fee: number; stillRunning: boolean }> {
    const trader = traders.get(traderId);
    if (!trader) throw new Error('机器人不存在。');
    return this.withManualOpLock(traderId, async () => {
      await this.waitForStopDrain(traderId);
      return this.closePositionLocked(traderId, symbol);
    });
  }

  private async closePositionLocked(
    traderId: number,
    symbol: string,
  ): Promise<{ avgPrice: number; fee: number; stillRunning: boolean }> {
    const trader = traders.get(traderId);
    if (!trader) throw new Error('机器人不存在。');

    const running = this.running.get(traderId);
    if (running) {
      const result = await running.closeManually(symbol);
      if (!result) throw new Error(`本地没有 ${symbol} 的持仓。`);
      return { ...result, stillRunning: true };
    }

    /*
     * 已停止：建一个一次性实例。
     *
     * 模型换成"永远拒绝"的桩 —— 手工平仓绝不该调用 LLM：
     * 那会让"按一个按钮"变成"等一次模型请求"，而且在模型故障时根本用不了。
     * **操作员的退出路径不能依赖任何外部服务。**
     */
    const connection = this.requireTradingConnection(
      await this.connectionFor(traderId, trader.exchangeAccountId, this.effectiveDryRun(traderId, trader)),
      '手工平仓',
    );
    /* `null` = 不依赖策略（AI 托管）—— 手工平仓同理，绝不能因为策略没了就用不了。 */
    const strategyRecord =
      trader.strategyId === null ? undefined : strategies.get(trader.strategyId);
    const config: StrategyConfig = this.configOf(strategyRecord);

    const autoTrader = new AutoTrader({
      trader,
      config,
      registry: connection.registry,
      market: connection.market,
      marketData: this.marketDataFor(connection),
      broker: connection.broker,
      model: {
        complete: () => Promise.reject(new Error('手工平仓不调用模型')),
      },
    });

    const result = await autoTrader.closeManually(symbol);
    if (!result) throw new Error(`本地没有 ${symbol} 的持仓。`);
    return { ...result, stillRunning: false };
  }
  /**
   * 平掉该机器人的**全部**持仓，**并撤掉它全部还没成交的挂单**。
   *
   * ## 为什么不做成"把 `__all__` 当币种传下去"
   *
   * 第一版就是那么做的：界面把哨兵 `'__all__'` 当参数发给单币种平仓接口，
   * 于是错误信息变成了「本地没有 __ALL__ 的持仓」—— **内部标记漏到了界面上**。
   *
   * 正确做法是在这里展开成真实币种，**逐个走同一套顺序**
   * （先撤单 → 市价平 → 记账，见 `closeManually`），
   * 并把**实际平掉的币种列表**返回给界面。
   *
   * ## ⚠️ 挂单也是敞口 —— 这一半原来是漏的（2026-10-02 用户报告）
   *
   * 用户的原话：「全部平仓功能似乎不作用于委托挂单」。
   *
   * 核实后确认成立：这里原来只遍历 `positions.open()`（**已成交持仓**），
   * 而 `closeManually()` 在没有持仓时第一句就 `return null` —— 于是
   * **一个只有挂单、没有持仓的机器人点"全部平仓"，什么都不发生**。
   *
   * 而挂单本来就是敞口：它一旦成交就变成持仓，**份额已经许出去了**。
   * 操作员按这个按钮的意思就是"把敞口收回来"，所以撤挂单是它的一部分，
   * 不是附加功能。
   *
   * 撤单的语义走 `AutoTrader.cancelAllPendingEntries()`（与模型撤单同一个判据：
   * **撤单失败时查清那张单是"没了"还是"成了"**，已成交的不关本地记录 —— 那是真仓位）。
   *
   * ## 一个失败不该阻断其余的
   *
   * 平仓是操作员的退出手段。**某一个标的平不掉，不该让其他标的也平不掉** ——
   * 所以逐个 try/catch，把失败的理由带回去，继续平下一个。
   */
  async closeAllPositions(
    traderId: number,
  ): Promise<{
    closed: string[];
    cancelledPending: number;
    failed: Array<{ symbol: string; error: string }>;
    stillRunning: boolean;
  }> {
    const trader = traders.get(traderId);
    if (!trader) throw new Error('机器人不存在。');

    return this.withManualOpLock(traderId, async () => {
      await this.waitForStopDrain(traderId);

      const failed: Array<{ symbol: string; error: string }> = [];

      /*
       * ① 先撤挂单。**放在平仓之前** —— 与 `closeManually` 里"先撤单再平仓"
       * 同一个顺序理由：一个挂单在平仓之后成交，就留下一个没有本地记录的仓位。
       */
      let cancelledPending = 0;
      try {
        const running = this.running.get(traderId);
        if (running) {
          cancelledPending = await running.cancelAllPendingEntries();
        } else {
          /*
           * 已停止：建一个一次性实例（与 `closePosition` 同一条路径）。
           * 模型换成"永远拒绝"的桩 —— 撤单绝不该调用 LLM。
           */
          const connection = this.requireTradingConnection(
            await this.connectionFor(traderId, trader.exchangeAccountId, this.effectiveDryRun(traderId, trader)),
            '撤销挂单',
          );
          const strategyRecord =
            trader.strategyId === null ? undefined : strategies.get(trader.strategyId);
          const config: StrategyConfig = isPortfolioQuant(trader.mode)
            ? buildPortfolioQuantDefaultConfig()
            : isMomentumSniper(trader.mode)
              ? buildMomentumSniperDefaultConfig()
              : isAiNative(trader.mode)
                ? buildAiNativeDefaultConfig()
                : this.configOf(strategyRecord);
          const autoTrader = new AutoTrader({
            trader,
            config,
            registry: connection.registry,
            market: connection.market,
            marketData: this.marketDataFor(connection),
            broker: connection.broker,
            model: { complete: () => Promise.reject(new Error('撤单不调用模型')) },
          });
          cancelledPending = await autoTrader.cancelAllPendingEntries();
        }
      } catch (error) {
        failed.push({ symbol: '(挂单)', error: (error as Error).message });
      }

      /* ② 再平已成交的持仓（复用锁内路径，避免与 withManualOpLock 重入死锁）。 */
      const symbols = [...new Set(positions.open(traderId).map((p) => p.symbol))];
      const closed: string[] = [];

      for (const symbol of symbols) {
        try {
          const result = await this.closePositionLocked(traderId, symbol);
          if (result) closed.push(symbol);
        } catch (error) {
          failed.push({ symbol, error: (error as Error).message });
        }
      }

      return { closed, cancelledPending, failed, stillRunning: this.running.has(traderId) };
    });
  }



  /**
   * Reconcile every trader's ledger, sequentially.
   *
   * Sequential on purpose: each pass reads fills and the income ledger from the
   * same API key, and firing a dozen of them at once at boot would spend the
   * rate-limit budget that live trading needs.
   *
   * One trader failing must not stop the others — a single bad credential would
   * otherwise leave every other book uncorrected.
   */
  async reconcileAllTraders(): Promise<{
    traders: number;
    recovered: number;
    corrected: number;
    correctedAttempted: number;
    correctedKept: number;
  }> {
    let recovered = 0;
    let corrected = 0;
    let correctedAttempted = 0;
    let correctedKept = 0;
    let count = 0;

    for (const trader of traders.list()) {
      try {
        const result = await this.reconcileTrader(trader.id);
        recovered += result.recovered;
        corrected += result.corrected;
        correctedAttempted += result.correctedAttempted;
        correctedKept += result.correctedKept;
        count += 1;
      } catch (error) {
        log.warn(`机器人「${trader.name}」启动对账跳过：${(error as Error).message}`);
      }
    }

    /*
     * ⚠️ **这条是操作员真正看到的那条**（启动时 + 控制台「立即对账」）。
     *
     * 2026-10-17 之前它写的是「修正 ${corrected} 笔」，而 `corrected` 当时数的是
     * "调用过 `applyExchangeFigures` 几次" —— 那些调用**每一笔都可能被内部整笔拒绝**
     * （重建腿边界不可信 ⇒ 保留本地口径）。于是它长期显示一个恒定的
     * 「修正 50 笔」，而账本一个字都没变（用户原话：「每次都是修正 50 笔」）。
     *
     * ## ⚠️ 为什么"只改日志"也值得单独一个提交（这段理由必须留着）
     *
     * 这次改动**不改变账本数字**（被拒的行仍然被拒）—— 它只修"报告"，不改"判定"。
     * 换句话说：
     *
     * > **这不是新故障，而是把一直存在的故障第一次说明白。**
     *
     * 报告与实际动作不符，本身就是一类缺陷（"报了一个没有发生的动作"），
     * 而它的代价恰恰是**让真正的问题不可见**：一个恒定的「修正 50 笔」读起来像
     * "对账在正常工作"，于是没有人会去追「为什么每一轮都要修正同样那 50 笔」。
     * 先把真相说出来，再决定要不要动判定 —— 两者是不同严重度的问题，不要混在一个提交里。
     *
     * 现在三个数分开：尝试 / 生效 / 判不出来。第三种必须显式出现 ——
     * 它不是失败，而是"需要人来判断的边界"，且下一轮还会撞上同一批。
     */
    if (recovered > 0 || corrected > 0 || correctedKept > 0) {
      log.warn(
        `启动对账完成：${count} 个机器人，补录 ${recovered} 笔，` +
          `尝试修正 ${correctedAttempted} 笔（生效 ${corrected} 笔 · 因边界存疑保留本地 ${correctedKept} 笔）`,
      );
    } else {
      log.info(`启动对账完成：${count} 个机器人，账目无需修正`);
    }
    if (correctedKept > 0 && corrected === 0) {
      log.warn(
        `启动对账：尝试修正 ${correctedAttempted} 笔，**一笔都没真的生效** —— ` +
          '全部因"重建腿边界存疑"保留本地口径。这通常意味着成交历史的窗口起点落在持仓中间' +
          '（重建把开/平判反、整条序列错位），或这些行本来就是对的而重建是错的；' +
          '请对照交易所成交明细核查，不要当成已经修好了。',
      );
    }
    return { traders: count, recovered, corrected, correctedAttempted, correctedKept };
  }

  /** Stop everything — used on shutdown, and by the global kill switch. */
  async stopAll(reason = '服务器正在关闭'): Promise<void> {
    if (this.shutdownInProgress || this.stopping) return;
    this.shutdownInProgress = true;
    try {
      /*
       * Cancel every in-flight boot retry *before* anything else.
       */
      for (const trader of traders.list()) this.cancelledStarts.add(trader.id);
      this.stopping = true;
      /* 停掉自检循环 —— 关闭时不该再开新的查询。 */
      if (this.selfCheckTimer) {
        clearInterval(this.selfCheckTimer);
        this.selfCheckTimer = null;
      }

      await Promise.all(
        [...this.userStreams.entries()].map(async ([id, stream]) => {
          getSharedMarketStreams().orderFillBus.setUserStreamLive(id, false);
          try {
            await stream.stop();
          } catch (error) {
            log.warn(`停止机器人 ${id} 的用户数据流失败：${(error as Error).message}`);
          }
        }),
      );
      this.userStreams.clear();
      /*
       * 还没到点的即时对账一并丢掉：机器人已经不再运行，`applyExchangeFill()`
       * 的第一行就会返回。
       */
      for (const id of [...this.fillReconcileTimers.keys()]) this.cancelFillReconcile(id);

      await Promise.all(
        [...this.running.entries()].map(async ([id, trader]) => {
          try {
            await trader.stop(reason, false);
          } catch (error) {
            log.warn(`停止机器人 ${id} 失败：${(error as Error).message}`);
          }
        }),
      );
      /* 等待已有单台 stopTrader 排空结束，避免关闭数据库时仍有在途写入。 */
      await Promise.all([...this.stoppingTraders.values()].map((p) => p.catch(() => undefined)));
      await stopSharedMarketStreams().catch((error) => {
        log.warn(`停止共享行情流失败：${(error as Error).message}`);
      });
      this.running.clear();
      this.startedAt.clear();
      this.connections.clear();
      this.sharedPaperPublicConnections.clear();
      this.sharedMarketData.clear();
      log.info('所有机器人已停止');
    } finally {
      this.shutdownInProgress = false;
    }
  }

  /**
   * Resume every trader that was running before a restart.
   *
   * Called on boot so an unattended host that reboots comes back up trading
   * rather than silently sitting idle.
   */
  async resumePersisted(dryRun: boolean): Promise<void> {
    /*
     * `error` is recovered too, and that is the whole point of F2.
     *
     * A transient failure at boot wrote `error` and nothing ever looked at it
     * again: `resumePersisted()` only resumed `running` / `safe_mode`, so the bot
     * stayed down until a human clicked start. The status is written into the
     * database, which means it *survives the restart that would have fixed the
     * underlying blip* — the most common shape of this latch.
     *
     * `stopped` is still excluded: that status is an operator decision, and
     * starting it would be this code overriding a human.
     *
     * ## ⚠️ `starting` 也必须恢复（外部 issue #147）
     *
     * `starting` **会落库** —— `attemptStart()` 在真正起交易循环之前先
     * `setTraderStatus(traderId, 'starting', null)`（`:3095`，同步写库），
     * 而那之后还要建连接、校时、拉 exchangeInfo、探测模型（**几秒到几十秒**）。
     *
     * 进程若恰好死在那个窗口里（部署重启、OOM、断电）：
     *
     *   · `stopAll()` 只遍历 `this.running`，而这一台**还没进去** → DB 留成 `starting`；
     *   · 看门狗是**内存定时器**，进程一死就没了；
     *   · 本集合不认 `starting` → 不恢复；
     *   · `api/server.ts` 把非 running 的状态覆写成 `'stopped'` → 界面显示**「已停止」**；
     *   · `failedTraders()` 只收 `error` → 不告警。
     *
     * 于是它**既不恢复、也不告警**，而界面上那个"已停止"看起来
     * **就像有人手动停的** —— 没人会去查它为什么停。
     *
     * 加它**不会覆盖任何人的决定**：`starting` 只可能因进程死亡而残留 ——
     * 只要进程活着，看门狗必把它推到 `running` 或 `error`
     *（`startTraderAsync` 的 `.then` / `.catch` 两条路径都写状态）。
     * 这与 `stopped`（人的决定）有本质区别，所以不能一起放宽。
     */
    const resumable = new Set(['running', 'safe_mode', 'error', 'starting']);

    /*
     * 全局熔断期间**不恢复任何机器人**，而且不要把它们标成 `error` ——
     * 那是"启动失败"的语义，会被下一次重启当成待恢复的故障，也会在界面上
     * 误导操作员去排查一个不存在的问题。这里只留一条 warn，然后什么都不做。
     * （真正的收口在 `startTrader()` 里，这一条只是别让状态被写坏。）
     */
    if (env.globalTradingDisabled) {
      log.warn('GLOBAL_TRADING_DISABLED 已设置 —— 跳过开机恢复，不会启动任何机器人。');
      return;
    }

    for (const trader of traders.list()) {
      if (!resumable.has(trader.status)) continue;
      /*
       * ⚠️ **只在这一台被取消时跳过它，在真的停机时才 break —— 而且绝不让
       * 一台机器人的失败拖垮后面的全部。**
       *
       * 2026-10-03 实盘事故：这次循环原来是
       *
       *     if (this.cancelledStarts.has(trader.id) || this.stopping) break;
       *     const result = await this.startTrader(trader.id, dryRun, { retryTransient: true });
       *
       * 两个问题叠在一起：
       *
       *   · `cancelledStarts` 里有**任意一台**的取消，就 `break` 掉整个循环 ——
       *     而它的语义只是"这一台别启动了"（见 `startTrader` 的取消钩子）；
       *   · `startTrader` 的调用**没有 try/catch**，它一抛异常，循环就带着堆栈退出。
       *
       * 后果（实测）：`#9`「AI托管测试」排在前（id 小）并在启动途中出问题，
       * 循环中断，**排在后面的 `#10`「赚大钱」一个日志都没留下**。而 `#10` 是
       * 主账户上的实盘机器人，持有 3 个仓位、6 张保护单 —— **它静默停摆 8 小时**
       * （09:07 最后一轮 → 17:11 人工发现）。这恰好就是这段代码上面那段注释
       * 自己警告过的代价："一个持有杠杆仓位的机器人静默停摆是钱的问题"。
       *
       * 所以：**一台失败 = 标记它 + 继续下一台。**
       * `stopping` 是**全局**停机信号，只有它还配得上 `break`。
       */
      if (this.cancelledStarts.has(trader.id)) continue;
      if (this.stopping) break;

      /*
       * ⚠️ **循环用的是开头那份 `traders.list()` 快照**，而恢复是串行的（每台带
       * 退避重试，可能几分钟）—— 排在后面的机器人在界面上显示「已停止」，
       * 操作员这期间可能已经手动启动或停止了它（2026-11-10 审查 #6）。
       *
       *   · 已在运行 / 启动中：`startTrader` 的守卫会拒绝（ok:false），原来被当成
       *     "恢复失败"写成 `error` + 「需要人工处理」—— 机器人明明在跑。
       *   · 已被操作员停成 `stopped`：那是人的决定，不该再拉起。
       *
       * 所以轮到它时**重新看一次实时状态**再决定。这里到 `startTrader` 的占位
       * 之间没有 await，不会再留竞争窗口。
       */
      if (
        this.running.has(trader.id) ||
        this.starting.has(trader.id) ||
        this.stoppingTraders.has(trader.id) ||
        this.manualOps.has(trader.id)
      ) {
        continue;
      }
      const current = traders.get(trader.id);
      if (!current || !resumable.has(current.status)) continue;

      const recovering = trader.status === 'error';
      log.info(
        recovering
          ? `重启后发现处于 error 状态的机器人「${trader.name}」，正在尝试恢复（原因：${trader.lastError ?? '未知'}）`
          : `重启后正在恢复机器人「${trader.name}」`,
      );

      /*
       * **所有恢复都给重试预算**（原来只有 `error` 状态给）。
       *
       * 原来的理由是一句成本权衡：一个"关机时健康"的机器人应该直接回来，给它
       * 2.5 分钟的重试循环会拖慢后面每一个。**那次实测把这个权衡推翻了**：
       *
       *     22:12:37 重启后正在恢复机器人「AI托管测试」（状态是 running，不是 error）
       *     22:12:49 LLM 第 1/2 次重试 … Cannot reach commandcode: fetch failed
       *     22:13:10 机器人「AI托管测试」恢复失败并已放弃重试
       *     22:14:30 同一个地址恢复正常（0.03 秒 200）
       *
       * 也就是说：**LLM 网关抖了约 100 秒，机器人被永久停在 error**，直到操作员
       * 手动点一次启动。而 `error` 状态下"没人点就永远不跑"正是这段注释开头
       * （F2）要修的那个闩锁 —— 它只是绕了个圈子又回来了。
       *
       * 代价仍然被两层挡着：
       *   · `isPermanentStartFailure()` 的原因（找不到账户、Key 没权限…）**立即放弃**，
       *     不会为它等满预算；
       *   · 重试是**可取消的**（`waitForRetry` 按 1 秒切片），停机不受影响。
       *
       * 而收益的不对称很大：启动慢 2.5 分钟是体验问题，**一个持有杠杆仓位的机器人
       * 静默停摆**是钱的问题。
       */
      /*
       * ⚠️ **整个恢复体包在 try/catch 里** —— `startTrader` 在成功路径上返回
       * `{ok:false}`，但**异常路径同样存在**（网络层、数据库层、任何未预期的 throw），
       * 而它一个异常就会让**后面所有机器人**都得不到恢复。见上面那段 2026-10-03 的说明。
       */
      let result: { ok: boolean; error?: string; cancelled?: boolean };
      try {
        /*
         * ══════════════════════════════════════════════════════════════════════
         *  ⚠️⚠️ **每台机器人用【它自己】的 dryRun，不是那个进程级参数**
         *      （2026-10-13 实测安全修复）
         * ══════════════════════════════════════════════════════════════════════
         *
         * ## 事故：测试机器人被重启**静默恢复成实盘**
         *
         * 用户要求"测试必须 `dryRun: true`"，`#11` 也确实以模拟盘启动 ——
         * **直到下一次部署重启服务**：
         * ```
         *   resumePersisted(env.dryRun)   ← 一个进程级开关，恢复【所有】机器人
         *   → env.dryRun = false（服务器 .env 的 DRY_RUN=false）
         *   → #11 被用 false 恢复 → 实盘 🚨
         * ```
         * 线上 `runtime_logs` 证据：`#11 …「机器人已启动（实盘）」`。
         * 它当时 `orders=0`（全 skip）才没造成损失 —— **那是运气，不是保护**。
         *
         * ## 为什么之前是对的、现在错了
         *
         * "一个进程级开关恢复所有机器人"在**所有机器人共用一个开关**时自洽。
         * 而 `#11` 这类**测试机器人必须与实盘 `#10` 用不同的值** ——
         * 那个前提被打破了。
         *
         * ## 修法
         *
         * ```
         *   trader.dryRun === undefined  → 回落到传入的 env 值（既有机器人不变）
         *   trader.dryRun === true/false → 用它（操作员当时的显式选择）
         * ```
         * ⚠️ 这**不是**"恢复时重新读一次 env" —— 那正是错的：
         * 操作员当时的意图必须被记住，哪怕 env 变了。
         */
        const effectiveDryRun = trader.dryRun ?? dryRun;
        if (trader.dryRun !== undefined && trader.dryRun !== dryRun) {
          log.info(
            `机器人「${trader.name}」按它自己记录的纸面模式恢复（dryRun=${effectiveDryRun}）` +
              `—— 与本次进程的 ${dryRun} 不同。`,
          );
        }
        result = await this.startTrader(trader.id, effectiveDryRun, { retryTransient: true, resuming: true });
      } catch (error) {
        result = { ok: false, error: (error as Error).message };
        log.error(
          `机器人「${trader.name}」的恢复过程抛出异常 —— 已跳过它并继续恢复其余机器人：` +
            `${(error as Error).message}`,
        );
      }
      if (result.ok) continue;

      /*
       * ⚠️ **恢复途中被操作员点了「停止」—— 那不是失败**（2026-11-10 审查 #5）。
       *
       * 原来这里无条件写 `error`：界面显示故障告警而不是操作员要的「已停止」，
       * 而 `error` 在可恢复集合里 —— **下一次部署/重启会把这台被叫停的机器人
       * 重新拉起并用真钱下单**。与 `startTraderAsync` 的 `.then` 同一判据：
       * 只能看 `result.cancelled`（`cancelledStarts` 已在 `startTrader` 的 finally 收掉）。
       *
       * 再把状态钉回 `stopped`：启动失败分支可能在 `stopTrader` 写完 `stopped`
       * 之后又写了 `error`，不能让它留在可恢复集合里。
       * 进程关闭（`stopping`）不走这里 —— 那时写 `error` 正是"下次重启恢复"的意图。
       */
      if (result.cancelled && !this.stopping) {
        if (traders.get(trader.id)?.status !== 'stopped') {
          this.setTraderStatus(trader.id, 'stopped', null);
        }
        log.info(`机器人「${trader.name}」在开机恢复过程中被操作员停止 —— 保持 stopped，不记为失败。`);
        continue;
      }

      /*
       * Give up **visibly**. The point of F2 is that this state must not be
       * silent, so it goes to three places the operator actually looks: the
       * process log, the console's rolling log pane, and the trader row itself
       * (`status='error'` + `lastError`, which `TradersPage` renders).
       */
      const detail = `启动恢复失败，已停止自动重试，需要人工处理：${result.error ?? '未知错误'}`;
      this.setTraderStatus(trader.id, 'error', detail);
      runtimeLogs.write(trader.id, 'error', 'manager', detail);
      eventBus.publish({
        type: 'log',
        traderId: trader.id,
        level: 'error',
        message: `机器人「${trader.name}」${detail}`,
        scope: 'manager',
        timestamp: new Date().toISOString(),
      });
      log.error(`机器人「${trader.name}」恢复失败并已放弃重试：${result.error}`);
    }

    /* 开机恢复完成后启动自检循环（用户需求 #6 的"持续观察"）。 */
    this.startSelfCheckLoop();
  }

  /**
   * **自检的定时循环**（用户需求 #6 的"持续观察"）。
   *
   * ## 为什么必须定时，不能只靠手动触发
   *
   * 用户的原话：
   *
   * > 「你迭代更新系统得搞智能体团队**持续观察、测试**……
   * >  **不要有任何 BUG，也不要老让我来测试和发现问题，你要自己发现问题自己解决**」
   *
   * 手动触发（`POST /api/traders/:id/selfcheck`）只在**我想起来的时候**跑 ——
   * 那不叫持续观察。而这个系统的运行方式是 7×24 无人值守，
   * 问题最可能在**没人看的时候**发生。
   *
   * ## 为什么是 30 分钟
   *
   * 判据是"多久能发现"与"噪音"的权衡：
   *   · 太密（如 1 分钟）→ 日志里全是"未发现异常"，真问题被淹没；
   *   · 太疏（如 6 小时）→ 裸奔仓位可能挂几个小时没人知道。
   *
   * 30 分钟对**裸奔仓位**这类风险偏长，但那类风险另有更快的兜底
   *（启动对账会补挂保护单）。自检在这里的角色是**兜底的第二层**，
   * 不是唯一防线。
   *
   * ## 只跑确定性层
   *
   * 不调模型 —— 于是它**不花额度、不依赖网关**，可以无条件常开。
   * AI 层将来会挂在这个循环上（见 `runSelfCheck` 的 `ask` 参数）。
   */
  /**
   * **构造自检的 AI 层**（用户需求 #6 里"AI 自检"的那一半）。
   *
   * ## 确定性层与 AI 层的分工
   *
   * | 层 | 抓什么 | 需要模型吗 |
   * |---|---|---|
   * | 确定性 | 裸奔仓位、连续失败、错误刷屏、实验积压 | **不需要** |
   * | **AI（本方法）** | **把线索连起来** | 需要 |
   *
   * 确定性层只能发现"某一项越过了阈值"。而真实故障往往是**几条线索合起来**
   * 才成立的，例如：
   *
   *   · 降级次数高 **+** 延迟升高 **+** 某个 provider 的错误集中
   *     → **首选额度可能耗尽了**；
   *   · 新闻材料为空 **+** 搜索端点 401
   *     → **搜索密钥过期了**（而不是"市场没消息"）；
   *   · 团队调用数少于角色数 **+** 某个阶段没有日志
   *     → **某个角色静默失败了**。
   *
   * 这三条都是**我在过去几轮里人工发现的** —— 而用户明确要求
   * 「不要老让我来测试和发现问题，**你要自己发现问题自己解决**」。
   *
   * ## 用 `system_engineer` 这个角色
   *
   * 它就是用户理想组织里的「**维护系统的程序员**」——
   * 组织架构表里此前标着"规划中"，这个方法让它**真的在岗**。
   *
   * ## 用 T3（最强档）
   *
   * 自检要读日志与数字，而"把几条线索连起来"正是最需要判断力的活。
   * 它每 30 分钟才跑一次 —— 成本可忽略（用户也说了不用考虑费用）。
   *
   * ## 拿不到网关时返回 `undefined`
   *
   * 于是自检**退回确定性层**（而不是整体失败）。这是刻意的：
   * **网关挂掉的时候恰恰最需要自检**，那时更不该因为"AI 层不可用"而什么都不做。
   */
  private buildSelfCheckAsk(): ((prompt: string) => Promise<string>) | undefined {
    /*
     * 2026-11-24 用户指示关闭自检的 AI 层（只保留确定性规则自检）：
     * 自检 AI 层走旧团队候选链（workbuddy-ai / opencode-zen-free），每 30 分钟
     * 在全局日志刷出一串 429 报错，且与当前智能托管预设模型路线不一致。
     * 仅在显式设置 `SELF_CHECK_AI_ENABLED=true` 时才启用。
     */
    if (process.env.SELF_CHECK_AI_ENABLED !== 'true') return undefined;

    let resolved: {
      provider: string;
      protocol: 'openai' | 'anthropic' | 'gemini';
      model: string;
      baseUrl: string;
      apiKey: string;
    } | null = null;

    try {
      const explicitDefault = resolveExplicitDefaultAiModel();
      if (explicitDefault) {
        const row = aiModels.getWithSecret(explicitDefault.id);
        if (row) {
          const apiKey = this.vault.decryptOptional(row.api_key_enc);
          if (apiKey || row.provider === 'custom') {
            resolved = {
              provider: row.provider,
              protocol: normalizeLlmProtocol(row.protocol, row.provider),
              model: row.model,
              baseUrl: row.base_url,
              apiKey,
            };
          }
        }
      }
    } catch {
      resolved = null;
    }

    if (resolved === null) return undefined;

    const selfCheckClient = new LlmClient({
      provider: resolved.provider as never,
      protocol: resolved.protocol,
      model: resolved.model,
      ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
      apiKey: resolved.apiKey,
      temperature: 0.1,
      maxTokens: 2_048,
      timeoutSeconds: SELF_CHECK_TIMEOUT_SECONDS,
      maxRetries: 1,
    });

    return async (prompt: string): Promise<string> => {
      const result = await selfCheckClient.complete(
        '你是这套自动交易系统的自检分析员，负责从运行证据里发现缺陷。只依据给出的证据，不要猜测证据里没有的东西。',
        prompt,
      );
      return result.text;
    };
  }

  private startSelfCheckLoop(): void {
    if (this.selfCheckTimer) return;
    /*
     * 间隔可由 `SELF_CHECK_INTERVAL_MINUTES` 覆盖（默认 30 分钟）。
     *
     * 为什么留这个口子：**自检的合适频率取决于部署形态**
     *（机器人多、日志大时该稀疏些；排查期想密集些）。
     * 而且它让"验证这个循环真的在跑"变得可行 ——
     * 否则要等 30 分钟才能看到一次效果。
     *
     * 钳制在 1–1440 分钟：0 或负数会让 `setInterval` 疯狂空转。
     */
    const raw = Number(process.env.SELF_CHECK_INTERVAL_MINUTES ?? '');
    const minutes = Number.isFinite(raw) && raw >= 1 ? Math.min(raw, 1440) : 30;

    const timer = setInterval(() => {
      void this.runSelfCheckSweep();
    }, minutes * 60_000);
    /*
     * 不因为这个定时器把进程吊在退出前 —— 它是**可丢弃的**：
     * 丢掉只是少跑一次自检，不是丢数据。
     */
    timer.unref();
    this.selfCheckTimer = timer;
    /*
     * ══════════════════════════════════════════════════════════════════════════
     *  ⚠️ **启动时立即跑一次**（2026-10-14 加）
     * ══════════════════════════════════════════════════════════════════════════
     *
     * `setInterval` 只在**一个完整间隔之后**才第一次触发。对自检本身那没问题
     *（它是"定期体检"），但对**结清陈旧委托**是问题：
     * ```
     *   部署重启 → 自检循环注册 → 等 30 分钟才第一次 sweep
     *   → 而"结清"就挂在那次 sweep 里
     *   → 部署后半小时内，界面上那几十条"已挂单"仍然在骗人
     * ```
     * 实测：部署后 14 分钟查，#11 的 `NEW` 从 36 涨到 **40**（还在新增），
     * 而结清日志一条都没有 —— 因为 sweep 还没跑过第一次。
     *
     * 而"启动时"恰好是**最该跑一次**的时刻：
     * ```
     *   · 重启前可能留下一批未结清的委托行（进程被杀时正跑到一半）
     *   · 而重启本身就是"决策周期中断"的最大来源
     * ```
     *
     * ⚠️ 用 `void` 异步触发（不阻塞启动）：自检要读交易所，慢几秒不该挡住服务起来。
     * ⚠️ 与定时器共用 `runSelfCheckSweep` 的重入守卫（`selfCheckSweepRunning`），
     * 所以即使两次撞在一起也只会跑一遍。
     */
    void this.runSelfCheckSweep();
    log.info(`自检循环已启动（每 ${minutes} 分钟一次，启动时已先跑一遍）。`);
  }

  /**
   * **停摆审计** —— 把 `/api/health` 已经算出来的 `staleTraders` 落成一条可检索的记录。
   *
   * ## 为什么不新建一套判据
   *
   * `evaluateTraderHealth`（`api/server.ts:437`）就是那个端点在用的纯函数，
   * 判据 = `max(周期 × STALE_CYCLE_MULTIPLIER, STARTUP_GRACE_MS)`，而且它多一道
   * 前提：**该机器人确实由当前进程持有**（否则库里一个残留的 `running` 会被误报 ——
   * 外部 issue #119 就是这个问题）。自己再写一套阈值，迟早与它分叉，而分叉那天没人发现。
   * 连**阈值常量也一起 import**，所以文案里写的是同一个 `2` 与同一个 `300 秒`。
   *
   * ⚠️ **动态导入而不是静态**：`api/server.ts:57` 从本文件导入（`TraderManager` /
   * `readLlmHealth`），静态反向导入会成环。动态导入在本文件已有先例
   * （`refreshResearch` 里对 harness 的那句），而且动态导入拿到的是**已求值完**的模块，
   * `const` 导出不会踩 TDZ。
   *
   * ## 为什么分两级（实盘 / 模拟盘）
   *
   * 用户要的是"**只对会影响真实资金的事发强信号**"。`dry_run=0` 停摆 5.5 小时是钱；
   * 模拟盘停摆同样值得留痕，但不该把真事的强度稀释掉 —— 所以前者 `error`、后者 `warn`。
   * `dry_run` 的解析口径与 `resumePersisted` / `attemptStart` 一致：
   * `trader.dryRun ?? env.dryRun`（机器人自己记的优先，没有才回落进程级环境变量）。
   *
   * ## 为什么"进入记一次、恢复记一次"
   *
   * 这个状态**每 30 分钟的 sweep 都成立**。按事件每轮记一次的结果是日志被同一句话填满 ——
   * 而本项目反复记过那条："**一个每轮都响的告警等于没有告警**"（`emitOnChange` 的注释）。
   * 所以只在**进入**与**解除**各记一条；**持续时长以控制台的常驻横幅为准**
   * （横幅每次轮询都拿最新的 `staleForMs`）。
   *
   * ⚠️ 极端情形下最多晚一个 sweep（30 分钟）才写进日志 —— 实时性由控制台横幅承担，
   * 这一条是**留痕**，不是通道。两者分工写在 `runSelfCheckSweep` 的调用点上。
   */
  private async auditStaleTraders(): Promise<void> {
    const { evaluateTraderHealth, healthContext, STALE_CYCLE_MULTIPLIER, STARTUP_GRACE_MS } =
      await import('../api/server.js');
    const rows = traders.list();
    /*
     * ⚠️ **必须传 `healthContext()`，否则横幅与日志会各说各话**（2026-10-17 · t114）。
     *
     * 这个 context 里有"最近轮次时长分布"与"最新一行是不是**新鲜的** pending"——
     * 正是 `/api/health` 用来区分"一轮正在跑"与"真卡住"的两份证据。
     * 不传的话阈值会退回老的 30 分钟：**横幅不再误报，而 `[停摆]` 日志照样误报**，
     * 那正是 `t99` 之前付出过代价的"两个真相互相矛盾"。
     */
    const verdict = evaluateTraderHealth(rows, Date.now(), this.runningSince(), healthContext());
    const staleIds = new Set(verdict.stale.map((entry) => entry.traderId));

    /* ① 先处理"恢复"：清掉状态位，并留一条"什么时候恢复的"（与"什么时候开始"对称）。 */
    for (const id of [...this.staleNotices.keys()]) {
      if (staleIds.has(id)) continue;
      this.staleNotices.delete(id);
      const row = rows.find((r) => r.id === id);
      const message = `[停摆恢复] #${id}「${row?.name ?? '?'}」已重新完成决策周期 —— 停摆状态解除。`;
      log.info(message, { traderId: id, raw: message });
    }

    /*
     * ② 进入停摆：**文案与级别由纯函数产出**（`buildStaleNotices`），
     * 这里只负责"去重 + 落日志"。抽出去的理由与 `selfcheck.ts` 一样：
     * 判断逻辑是最该被断言的部分，而它不需要一整个 manager 实例才能测。
     */
    for (const notice of buildStaleNotices({
      stale: verdict.stale,
      rows,
      envDryRun: env.dryRun,
      multiplier: STALE_CYCLE_MULTIPLIER,
      graceMs: STARTUP_GRACE_MS,
    })) {
      /* 状态位用级别当值：实盘↔模拟盘之间切换也要重新记一条。 */
      if (this.staleNotices.get(notice.traderId) === notice.level) continue;
      this.staleNotices.set(notice.traderId, notice.level);
      log[notice.level](notice.message, { traderId: notice.traderId, raw: notice.message });
      if (notice.level === 'error') {
        getTelegramNotifier()?.notifyCriticalAlert(
          `stale:${notice.traderId}`,
          `实盘机器人疑似停摆（#${notice.traderId}）`,
          notice.message,
          undefined,
          { traderId: notice.traderId, dryRun: false },
        );
      }
    }
  }

  /**
   * **停摆状态位**（键 = traderId，值 = 记过的级别）。
   *
   * 只有一个用途：让 `auditStaleTraders` 在"**进入**停摆"与"**解除**"时各记一条，
   * 而不是每个 sweep 都重复同一句话（见该方法的说明）。
   * 进程重启后它自然为空 —— 而重启本身就该重新记一条。
   */
  private readonly staleNotices = new Map<number, 'error' | 'warn'>();

  /** 给所有**在跑**的机器人各跑一次自检。 */
  private async runSelfCheckSweep(): Promise<void> {
    /* 上一遍还没跑完就跳过 —— 自检不该自己叠起来。 */
    if (this.selfCheckSweepRunning) return;
    this.selfCheckSweepRunning = true;
    try {
      /*
       * ⚠️ **只查在跑的机器人**。
       *
       * 停掉的机器人"长时间没有成功决策"是**正常**的（操作员关了它），
       * 查它只会产生噪音 —— 而噪音会让人开始忽略自检。
       *（`selfcheck.ts` 里也有这道前提，两处都挡：这里省掉无谓的查询，
       *  那里保证即使被调用也不会误报。）
       */
      const ids = [...this.running.keys()];
      /*
       * AI 层**只构造一次**（懒加载）—— 每次扫都新建一个路由器会丢掉
       * `createMagpieCallFactory` 里的客户端缓存。
       *
       * 构造失败（网关读不到）时保持 `undefined`，于是自检退回确定性层 ——
       * 见 `buildSelfCheckAsk()` 的说明。
       */
      if (this.selfCheckAsk === undefined && !this.selfCheckAskTried) {
        this.selfCheckAskTried = true;
        this.selfCheckAsk = this.buildSelfCheckAsk();
        if (this.selfCheckAsk !== undefined) {
          log.info('自检的 AI 层已就绪。');
        }
      }

      /*
       * ══════════════════════════════════════════════════════════════════════════
       *  ⭐ **把"停摆"这个已有信号推到人眼前**（2026-10-17 · t99）
       * ══════════════════════════════════════════════════════════════════════════
       *
       * ## 现场（真实资金，本批最贵的一次教训）
       *
       * `#10`「赚大钱」（`dry_run=0`）**连续失败 9 轮 / 331 分钟 ≈ 5.5 小时**，零决策。
       * 而系统**知道**这件事：
       *
       * ```
       *   /api/health → {"ok":false,
       *     "staleTraders":[{"id":10,"name":"赚大钱","staleForMs":2144782,…}],
       *     "reason":"有 1 个正在运行的机器人已超过各自周期的 2 倍仍未完成一轮决策。"}
       * ```
       *
       * **问题不是"没有信号"，而是信号在没人看的地方**：`ok:false` 只发给容器编排器
       *（本部署是 systemd，没人读它），而控制台**连 `staleTraders` 这个字段都没有**。
       * 队长是在做"部署后回读"时**偶然**发现那 5.5 小时的。
       *
       * ## 这一步做什么（范围刻意很小）
       *
       * **不新建第二套判据** —— 直接复用 `/api/health` 判 `ok:false` 用的那个纯函数
       * `evaluateTraderHealth`（判据 = `周期 × 2` 与 `300s` 起步宽限取较大者，且要求
       * 该机器人**确实由当前进程持有**）。另造一个阈值迟早与它分叉，而分叉那天没人会发现。
       *
       * 然后为每一个停摆的机器人留一条**形状稳定、可检索**的记录（见
       * `auditStaleTraders`），并按"**只对会影响真实资金的事发强信号**"分两级：
       * `dry_run=0` → `error`；模拟盘 → `warn`。
       *
       * ⚠️ 它放在 per-trader 循环**之前**：后面那串要读交易所、还要调模型（最慢的部分），
       * 停摆检测不该排在它们后面才跑。
       * ⚠️ 它**只读**（读库 + 读内存里的运行态），不下单、不改状态 ——
       * 与 `settleStaleOrderRecords` 那种"改账"的动作不同。
       */
      await this.auditStaleTraders();
      void getTelegramNotifier()
        ?.maybeSendDailyReport()
        .catch(() => undefined);

      for (const id of ids) {
        /*
         * ══════════════════════════════════════════════════════════════════════
         *  ⭐ **结清"交易所已不再挂着"的本地委托行**（2026-10-14 线上 BUG）
         * ══════════════════════════════════════════════════════════════════════
         *
         * ## 事故：委托列表在骗人（本地 36 条"已挂单"，交易所 0 条）
         *
         * 线上 `#11`（团队模式）实测：
         * ```
         *   本地 orders status='NEW'       : 36 条
         *   交易所 /fapi/v1/openOrders     :  0 条
         *   交易所 /fapi/v1/openAlgoOrders :  0 条（9 个标的逐个查）
         * ```
         * 用户看到的是「当前委托 28 · 已挂单（待对账）」，而**交易所一张都没有**。
         *
         * ## 为什么它原来不生效
         *
         * 结清逻辑（`settleStaleOrders`）挂在**决策周期的对账**那一步里 ——
         * 而团队模式的决策又慢又长，那个周期路径经常走不到（实测 `#11` 的
         * 对账只跑过 2 次）。**逻辑是对的，只是从未被执行。**
         *
         * ## 为什么放在自检循环里
         *
         * 这个循环是**独立于决策周期**的 30 分钟节奏，而且它的前提是
         * "只查在跑的机器人" —— 正好是"会有新委托产生"的那批。
         * 换句话说：**它一定会跑**，而决策周期不一定。
         *
         * ⚠️ 它只改账（把交易所已不挂着的本地行写成终态），不撤单、不下单 ——
         * 所以放在这里没有并发风险（见 `settleStaleOrderRecords` 的说明）。
         * ⚠️ 放在自检**之前**：自检会读委托状态并据此报告异常，
         * 先结清能让它读到的是**事实**而不是陈旧的行。
         */
        try {
          const trader = this.running.get(id);
          if (trader !== undefined) {
            const settled = await trader.settleStaleOrderRecords();
            if (settled > 0) {
              log.info(`自检前结清 #${id} 的 ${settled} 条陈旧委托记录（交易所侧已不挂着）。`);
            }
          }
        } catch (error) {
          /* 结清失败不该影响自检 —— 它是记账修复，不是自检的输入。 */
          log.warn(`结清 #${id} 的陈旧委托记录失败：${(error as Error).message}`);
        }

        try {
          const result = await runSelfCheck(id, this.selfCheckAsk === undefined ? {} : { ask: this.selfCheckAsk });
          /*
           * 只在**有非 info 的发现**时写一条汇总 —— 否则每 30 分钟一条
           * "未发现异常"会把日志刷满。
           */
          const notable = result.deterministic.filter((f) => f.severity !== 'info');
          if (notable.length > 0) {
            log.warn(
              `自检 #${id}：${notable.length} 项需要注意 —— ${notable.map((f) => f.title).join('；')}`,
            );
          }
        } catch (error) {
          /* 一个机器人自检失败不该影响其它机器人。 */
          log.warn(`自检 #${id} 失败：${(error as Error).message}`);
        }
      }
    } finally {
      this.selfCheckSweepRunning = false;
    }
  }

  /**
   * **自检循环的定时器**（见 `startSelfCheckLoop()`）。
   *
   * `null` = 循环没在跑。用 `unref()` 挂上，所以它**不会**把进程吊在退出前。
   */
  private selfCheckTimer: NodeJS.Timeout | null = null;

  /**
   * 上一遍自检扫过还没结束 —— 用它防止**自检自己叠起来**。
   *
   * 扫一遍要给每个在跑的机器人查日志、决策记录、持仓，最坏情况可能超过
   * 一个间隔（例如机器人很多、日志表很大）。叠起来只会让负载雪上加霜。
   */
  private selfCheckSweepRunning = false;

  /**
   * 自检的 AI 层（懒构造一次，见 `buildSelfCheckAsk()`）。
   *
   * `undefined` = 网关不可用 → 自检只用确定性层。
   */
  private selfCheckAsk: ((prompt: string) => Promise<string>) | undefined;

  /**
   * 是否已经**尝试过**构造 AI 层。
   *
   * ⚠️ 必须与 `selfCheckAsk` 分开记 —— 否则"构造失败"（`undefined`）
   * 会让下一次扫描再试一遍，形成"每 30 分钟重试一次"的隐性循环。
   * 而网关不可用是**持续性**状态，重试没有意义（它自己恢复时会重启进程）。
   */
  private selfCheckAskTried = false;

  /**
   * 处于 `error` 且**没有**在运行的机器人 —— 也就是"自动恢复已经放弃"的那一批。
   *
   * 给 `/api/system` 用。它存在的理由是 F2 的另一半：放弃重试这件事本身必须是
   * 可见的。只看 `runningIds()` 的话，一个启动失败的机器人和一个被操作员
   * 主动停掉的机器人长得一模一样。
   */
  failedTraders(): Array<{ id: number; name: string; lastError: string | null }> {
    return traders
      .list()
      .filter((trader) => trader.status === 'error' && !this.running.has(trader.id))
      .map((trader) => ({ id: trader.id, name: trader.name, lastError: trader.lastError }));
  }
}
