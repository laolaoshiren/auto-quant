import {
  MOMENTUM_SNIPER_ENGINE_VERSION,
  MOMENTUM_SNIPER_RADAR_INTERVAL_SECONDS,
  PORTFOLIO_QUANT_ENGINE_VERSION,
  StrategyConfigSchema,
  beijingDayStartIso,
  calculateTokenCost,
  extractPromptPositionContext,
  inferMomentumSniperProfile,
  isAiNative,
  isOrderActionFilter,
  isPortfolioAiAssistEnabled,
  isPortfolioEventDefenseEnabled,
  isPortfolioQuantProfileId,
  isSniperAiConfirmEnabled,
  momentumSniperProfileFor,
  normalizeSymbol,
  portfolioQuantProfileFor,
  type AiTrajectoryView,
  type ExecutionLogEntry,
  type IntelHubDefiFlows,
  type IntelHubFearGreed,
  type IntelHubItem,
  type IntelHubSettings,
  type IntelHubSnapshot,
  type IntelHubSourceHealth,
  type PortfolioQuantProfileId,
  type PositionView,
  type SniperBtcContextView,
  type SniperOverview,
  type SniperPendingEntryView,
  type SniperPositionPlanView,
  type SniperTokenStatsView,
  type SniperTokenUsageWindow,
  type SniperWatchNoteView,
  type Trader,
  type TraderTokenBillingSummary,
  type V4AiHistoryEntry,
  type V4AiOverlayAdjustment,
  type V4AiOverlayOverview,
  type V4AllocationOverviewItem,
  type V4EffectiveBudgetShares,
  type V4ExecutionBreakdown,
  type V4ExecutionOverview,
  type V4FundingOverview,
  type V4PortfolioOverview,
  type V4PositionDeviationItem,
  type V4RegimeOverview,
  type V4SleeveAttributionItem,
  type V4SleeveId,
  type V4SleeveOverviewItem,
  type V4SleeveSource,
} from '@aq/shared';
import type { ExchangeConnection } from '../../binance/bootstrap.js';
import { paperAccountState, paperPositionTotals } from '../../binance/paperWallet.js';
import {
  formatTrajectoriesAsJsonl,
  type TrajectoryExportFormat,
  type TrajectoryRewardContext,
} from '../../ainative/reflection.js';
import { env } from '../../env.js';
import type { GateConnection } from '../../gate/connection.js';
import { checkOutboundUrl } from '../../llm/urlGuard.js';
import { createLogger } from '../../logger.js';
import { managedNotesStore } from '../../managed/notes.js';
import { managedRadarStore } from '../../managed/radarStore.js';
import { evaluateTraderManagedReadiness } from '../../managed/readiness.js';
import { managedThesisStore } from '../../managed/thesis.js';
import { managedAttributionStore } from '../../radar/attribution.js';
import { getSharedMarketPulse } from '../../radar/marketPulse.js';
import type {
  IntelHubSettings as RawIntelHubSettings,
  IntelHubSettingsInput,
  IntelHubSnapshot as RawIntelHubSnapshot,
  PaidProviderSlot,
} from '../../radar/intelHub.js';
import {
  aiPlaybookRules,
  aiSkippedOutcomes,
  aiTrajectories,
  PLAYBOOK_MAX_ACTIVE_RULES,
  PLAYBOOK_MAX_COUNTEREXAMPLES,
  PLAYBOOK_MIN_SAMPLE_COUNT,
} from '../../store/aiNativeStore.js';
import {
  aiModels,
  attributedEquity,
  computeTraderStats,
  DECISION_PAGE_DEFAULT,
  decisions,
  decisions as decisionStore,
  equity as equityStore,
  exchanges,
  normalizeMarginMode,
  ORDER_PAGE_DEFAULT,
  orders as orderStore,
  ownUnrealizedPnlOf,
  positions as positionStore,
  resolveExplicitDefaultAiModel,
  settings,
  traders,
  TRADE_PAGE_DEFAULT,
  trades as tradeStore,
} from '../../store/repositories.js';
import {
  isAiManagedUsingPresetModel,
  isAiNativeUsingPresetModel,
} from '../../trader/aiNativeCycle.js';
import { resolveModelTokenPricing } from '../../trader/manager.js';
import { getCachedV4FundingRates } from '../../trader/portfolioQuantCycle.js';
import { runSelfCheck } from '../../trader/selfcheckRunner.js';
import {
  computeEffectiveBudgetSharesFromScaledSleeves,
  computeOpenAccruedFundingSync,
  estimateDailyFundingUsd,
  readV4PortfolioState,
  resolveV4CapitalTier,
  V4_MAX_MIN_NOTIONAL_EQUITY_RATIO,
  warmOpenFundingHistory,
} from '../../v4/index.js';
import {
  SNIPER_CONTEXT_MAX_CHARS,
  SNIPER_CONTEXT_MAX_MESSAGES,
  computeSniperPositionActiveHeatUsd,
  measureSniperContextChars,
  readSniperContext,
  readSniperState,
  reconcileSniperCooldownFromTrades,
} from '../../sniper/index.js';
import {
  backfillSkippedOutcomes,
  backfillTradeCounterfactuals,
  buildTradeQualityReport,
} from '../../services/tradeQuality.js';
import {
  AiNativePlaybookRollbackSchema,
  AiNativePlaybookStatusPatchSchema,
  IntelHubSettingsPatchSchema,
} from '../schemas.js';
import {
  AppError,
  idParamOf,
  type ExchangeAccountState,
  type LiveAccountViewResult,
  type LivePositionsViewResult,
  type RouteContext,
} from './context.js';

const log = createLogger('api');

/**
 * 解析机器人 Token 计费所使用的实际模型名：
 * - `quant`：零 LLM，返回空串；
 * - `ai_managed` / `ai_native` 跟随默认：按「AI 模型」中星标的全局默认 ⭐ 模型解析，不读取占位 `trader.aiModelId`；
 * - 其余显式绑定模型（含 `strategy`）：按 `trader.aiModelId` 解析。
 */
export function resolveBillingModelName(trader: Trader): string {
  if (trader.mode === 'quant') return '';
  if (trader.mode === 'momentum_sniper') {
    let aiEnabled = trader.sniperAiConfirmEnabled === true;
    if (!aiEnabled && trader.agentConfigJson) {
      try {
        const parsed = StrategyConfigSchema.safeParse(JSON.parse(trader.agentConfigJson));
        if (parsed.success) aiEnabled = isSniperAiConfirmEnabled(parsed.data);
      } catch {
        /* 忽略无效 JSON */
      }
    }
    if (!aiEnabled) return '';
    const modelRow = trader.aiModelId !== null ? aiModels.get(trader.aiModelId) : undefined;
    return modelRow?.model ?? '';
  }
  if (trader.mode === 'portfolio_quant') {
    let aiEnabled = trader.portfolioAiAssistEnabled === true;
    if (!aiEnabled && trader.agentConfigJson) {
      try {
        const parsed = StrategyConfigSchema.safeParse(JSON.parse(trader.agentConfigJson));
        if (parsed.success) aiEnabled = isPortfolioAiAssistEnabled(parsed.data);
      } catch {
        /* 忽略无效 JSON */
      }
    }
    if (!aiEnabled) return '';
    const modelRow = trader.aiModelId !== null ? aiModels.get(trader.aiModelId) : undefined;
    return modelRow?.model ?? '';
  }
  if (trader.mode === 'ai_managed' && isAiManagedUsingPresetModel(trader.id)) {
    return resolveExplicitDefaultAiModel()?.model ?? '';
  }
  if (trader.mode === 'ai_native' && isAiNativeUsingPresetModel(trader.id)) {
    return resolveExplicitDefaultAiModel()?.model ?? '';
  }
  const modelRow = trader.aiModelId !== null ? aiModels.get(trader.aiModelId) : undefined;
  return modelRow?.model ?? '';
}

export function registerTraderDataRoutes(ctx: RouteContext): void {
  const { app, deps, authed, idOf, getPublicGateMarket } = ctx;
  const {
    liveViewCacheTtlMs,
    liveAccountCache,
    liveAccountInFlight,
    livePositionsCache,
    livePositionsInFlight,
    getLiveViewEpoch,
  } = ctx.liveView;

  /* --- Trader data ------------------------------------------------------- */

  /**
   * **这份 `positions` 是从哪儿来的** —— 前端据此区分「交易所真的没有仓」与「这是模拟仓」。
   *
   * ## 为什么必须有这个字段（用户实测 ×2 的 BUG）
   *
   * 模拟盘（`dry_run=1`）机器人的持仓**只存在于本地台账**：它的成交是本地模拟的，
   * 从来不会真的发到交易所（`broker.ts:663` 的 `if (this.dryRun) return this.simulateStandard(...)`）。
   * 而控制台卡片读的 `/account` 之前一律给交易所读数的 `positions` —— 于是它恒为
   * 空数组，卡片显示「持仓 0 / 保证金占用 0.00 / 当前无持仓」，
   * **而同一张卡里的「浮动」却有值**（那个数字走的是本地台账 + 行情标记价）。
   *
   * 「0 持仓却有浮盈」这个自相矛盾，根子就是这两路数字来源不同而界面上看不出来。
   * 所以修完必须让调用方能判定：**不必猜**。
   *
   * · `'exchange'`     —— 交易所实时读数（实盘机器人在跑）
   * · `'local_mirror'` —— 本机器人自己的**本地台账**（模拟盘；交易所对它本来就不存在这些仓）
   * · `'none'`         —— 这次没有可用的持仓读数（机器人没在跑，或交易所读失败）
   */
  type PositionsSource = 'exchange' | 'local_mirror' | 'none';

  /**
   * **某个机器人此刻是不是纸面模式**（模拟盘）。
   *
   * 判据分两级，**顺序不能反**：
   *
   * 1. `deps.manager.dryRunOf(id)` —— 正在跑的那个实例用的就是它，这是**运行时事实**。
   *    `null` 表示"它没在跑"，此时这个值此刻不存在（不是 `false` —— 见那个方法的说明）。
   * 2. 落库的 `traders.dry_run`（迁移 18）—— 它是**机器人自己的属性**，跨重启有效。
   *    三态：`true` / `false` / `undefined`（从未显式指定过）。
   *
   * ⚠️ `undefined` **不能**当成实盘：那时要回落到进程级的 `env.dryRun` ——
   * 与 `manager.resumePersisted(env.dryRun)` 同一条口径。把它读成 `false`
   * 会让一个"没在跑的模拟盘机器人"被当成实盘去读交易所，于是又回到空持仓。
   */
  const exchangeOfTrader = (trader: Trader | null | undefined): 'binance' | 'gate' => {
    if (!trader || trader.exchangeAccountId === null) return 'binance';
    const acc = exchanges.get(trader.exchangeAccountId);
    return acc?.exchange === 'gate' ? 'gate' : 'binance';
  };

  const isPaperTrader = (traderId: number): boolean => {
    const trader = traders.get(traderId);
    /*
     * Gate 的「模拟」= Gate 官方合约测试网（假钱、真实撮合，见 `gate/broker.ts` 文件头），
     * 没有本地纸面撮合分支；因此 Gate 机器人（无论测试网还是正式网）的账户/持仓真相都在 Gate 侧。
     */
    if (exchangeOfTrader(trader) === 'gate') return false;
    const runtime = deps.manager.dryRunOf(traderId);
    if (runtime !== null) return runtime;
    return trader?.dryRun ?? env.dryRun;
  };

  /**
   * 0ms 同步读取模拟盘开放持仓实时未结资金费（严格复用平仓同源公式 `sumActualPaperFundingFee`），
   * 并在存在冷/过期标的时非阻塞异步预热历史资金费缓存（绝不阻塞 HTTP，绝不作用于实盘避免双计）。
   */
  const readPaperOpenAccruedFunding = (
    trader: Trader | null | undefined,
    localRows: readonly ReturnType<typeof positionStore.open>[number][],
  ) => {
    if (!trader || localRows.length === 0 || !isPaperTrader(trader.id)) {
      return {
        totalAccruedUsd: 0,
        bySymbol: new Map<string, number>(),
        totalSettlements: 0,
        source: 'exact_history' as const,
        missingSymbols: [] as string[],
      };
    }
    const exchangeKey = exchangeOfTrader(trader);
    const res = computeOpenAccruedFundingSync({
      exchangeKey,
      positions: localRows,
    });
    if (
      !process.env.NODE_TEST_CONTEXT &&
      res.missingSymbols.length > 0 &&
      exchangeKey === 'binance' &&
      deps.publicConnection?.market
    ) {
      let oldestOpenedAtMs = Date.now();
      for (const p of localRows) {
        const ms = Date.parse(p.opened_at);
        if (Number.isFinite(ms) && ms > 0 && ms < oldestOpenedAtMs) oldestOpenedAtMs = ms;
      }
      void warmOpenFundingHistory({
        exchangeKey,
        market: deps.publicConnection.market,
        symbols: res.missingSymbols,
        oldestOpenedAtMs,
      }).catch(() => undefined);
    }
    return res;
  };

  /**
   * 本地台账 → `PositionView[]`。
   *
   * ## 为什么抽出来（而不是在调用点各写一份 map）
   *
   * 这条映射有**两个调用点**，而它们只差一件事：**拿不拿得到标记价**。
   *
   * · `/positions` 的"机器人没在跑"那条路**按设计不读交易所**，所以标记价与浮盈
   *   都是**占位零**（见那段「一个会闪烁的表格比一个说读不到的表格更糟」的注释）；
   * · 模拟盘机器人在跑时，标记价可以从**行情**拿到（行情是事实，与哪个机器人无关 ——
   *   与 `ownUnrealizedPnlOf` 借用标记价同一条理由），于是浮盈是真值。
   *
   * 两处各写一份 map 的话，"哪些字段该给什么"迟早会在一边被改而另一边没跟上。
   * 所以这里用**可选的 `markPriceOf`** 表达那唯一的差别：给得出就算真值，
   * 给不出就回落成占位零（与改动前逐字段一致）。
   */
  /*
   * ⚠️⚠️ **模拟盘的保证金模式从开仓单里取**（2026-10-18 修）
   *
   * ## 用户报的问题
   *
   * 持仓页「保证金模式」一列永远显示 `—`（用户截图指出）。
   *
   * ## 根因
   *
   * 真实盘走 `liveExchangeView`，那里的 `marginType` 读自交易所
   * （`/fapi/v2/positionRisk`，实时值）。**而模拟盘走这条 `localPositionsFor`，
   * 它只读本地 `positions` 表 —— 那张表没有 `margin_type` 列**（只有 `margin_used`），
   * 所以 `marginType` 恒为 `undefined`，前端只能显示 `—`。
   *
   * ## 为什么 `#11` 一直是 `—`
   *
   * `#11`（团队测试）= `dry_run = 1` ⇒ 它是**模拟盘**，交易所那边**根本没有持仓**
   * （实测账户 2「gaoshou3」在 `positionRisk` 里返回空）。
   * 所以"实时读交易所"这条路对它永远读不到东西 —— 不是交易所没返回，
   * 而是**这条路径压根不该用它**。
   *
   * ## 取值来源
   *
   * `orders.margin_type` —— 开仓那一刻由服务端记下的值（`setMarginType` 成功后才写）。
   * `orderStore.latestMarginTypeBySymbol()` 取每个标的**最新一条带模式的订单**，
   * 这正是"该标的当前的模式"最接近的事实。
   *
   * ⚠️ 取不到时保持 `undefined`（界面 `—`），**绝不默认成 `'cross'`** ——
   * 与 `normalizeMarginMode()` 的约定一致：认不出就是不知道。
   */
  const paperMarginTypes = (traderId: number): Map<string, string> => {
    try {
      return orderStore.latestMarginTypeBySymbol(traderId);
    } catch {
      /* 读不到就当没有 —— 界面显示 `—`，比显示一个猜的值好。 */
      return new Map<string, string>();
    }
  };

  /**
   * **保护单是否还在挂载中**（2026-10-19 用户要求）。
   *
   * ## 为什么需要它
   *
   * 用户原话：
   * > 「我刚才看到这单开单的时候提示没有止损，后面又有了好像是系统自动补上，
   * >  但是这显示是不是有问题？…显示要正常不要让我产生误会」
   *
   * 市场价开仓到保护单挂好之间有约 2 秒的窗口：
   * ```
   *   t+0s  成交（持仓已存在，stopLoss 在本地也已算好）
   *   t+2s  两张条件单挂上
   * ```
   * 窗口内界面说「无止损」是**把"还不知道"说成了"没有"** —— 两件事不一样。
   *
   * ## 判据
   *
   * ```
   *   开仓不足 60 秒  &&  该标的一条 NEW 保护单都没有  ⇒ 挂载中
   * ```
   * 60 秒远大于实测的 2 秒，留足余量；超过 60 秒还缺，
   * 那就是**真的缺**（由 `ensureStopsOnOpenPositions()` 下一轮补），
   * 这时界面该如实说"无止损"。
   *
   * ⚠️ 只在**本地持仓**上算（模拟盘/未运行机器人）。实盘走交易所挂单列表，
   * 那里本来就是真相，不需要这个猜测。
   */
  const PROTECTION_PENDING_MS = 60_000;
  const protectionPendingOf = (
    traderId: number,
    row: { symbol: string; opened_at: string },
  ): boolean => {
    const age = Date.now() - new Date(row.opened_at).getTime();
    if (!(age >= 0 && age < PROTECTION_PENDING_MS)) return false;
    try {
      /* 有任何一张 NEW 的保护单就不算"挂载中" —— 已经在挂了。 */
      const orderTypes = orderStore.openProtectionTypes(traderId, row.symbol);
      return orderTypes.length === 0;
    } catch {
      /* 读不到订单表时**不猜**：当作不在挂载中，让界面按实际情况显示。 */
      return false;
    }
  };

  const resolveOpenRealized = (
    traderId: number,
    row: ReturnType<typeof positionStore.open>[number] | undefined,
  ): Pick<PositionView, 'realizedPnl' | 'partialClosedQty' | 'partialCloses' | 'scaleIns'> => {
    if (!row) return {};
    const extra: Pick<PositionView, 'realizedPnl' | 'partialClosedQty' | 'partialCloses' | 'scaleIns'> = {};
    try {
      const summary = positionStore.partialCloseSummary(traderId, row);
      if (summary) {
        extra.realizedPnl = summary.realizedPnl;
        extra.partialClosedQty = summary.partialClosedQty;
        extra.partialCloses = summary.partialCloses;
      }
    } catch {
      /* ignore partial close read errors */
    }
    try {
      const scaleIns = orderStore
        .listScaleIns(traderId, row.opened_at)
        .filter((o) => o.symbol === row.symbol)
        .map(({ symbol: _sym, ...rest }) => rest);
      if (scaleIns.length > 0) extra.scaleIns = scaleIns;
    } catch {
      /* ignore scale-in read errors */
    }
    return extra;
  };

  const localPositionsFor = (
    traderId: number,
    markPriceOf?: ReadonlyMap<string, number>,
  ): PositionView[] => {
    const marginBySymbol = paperMarginTypes(traderId);
    const openRows = positionStore.open(traderId);
    const trader = traders.get(traderId);
    const paperFunding = readPaperOpenAccruedFunding(trader, openRows);
    return openRows.map((row) => {
      const mark = markPriceOf?.get(row.symbol);
      const hasMark = typeof mark === 'number' && Number.isFinite(mark) && mark > 0;
      const openRealized = resolveOpenRealized(traderId, row);
      const normSym = normalizeSymbol(row.symbol) || row.symbol;
      const accruedRaw = paperFunding.bySymbol.get(normSym);
      const accruedField =
        typeof accruedRaw === 'number' &&
        Number.isFinite(accruedRaw) &&
        (Math.abs(accruedRaw) > 1e-9 || (paperFunding.source === 'exact_history' && paperFunding.totalSettlements > 0))
          ? { accruedFundingUsd: Number(accruedRaw.toFixed(6)) }
          : {};
      /*
       * ⚠️ **不给标记价时，这里必须与改动前的 `/positions` 回退分支逐字段一致**
       * （`markPrice = entry_price`、浮盈 0、`marginUsed = row.margin_used`、
       * 名义按**入场价**算）。那条路径服务的是"机器人没在跑"，它按设计**不读
       * 交易所、也不读行情** —— 自行推算保证金会静默改掉它的数字。
       */
      if (!hasMark) {
        return {
          id: row.id,
          traderId,
          symbol: row.symbol,
          /*
           * ⚠️ **`side` 必须显式收窄成 `'long' | 'short'`**（`PositionRow.side` 是
           * `string`，而 `PositionView.side` 是联合类型）。
           * 口径与 `autoTrader.ts` 的 `toPositionView()` 完全一致 —— 本表里这一列
           * 只由交易循环写入，取值只有这两个；两处用同一种收法，将来才不会分叉。
           */
          side: row.side === 'long' ? 'long' : 'short',
          quantity: row.quantity,
          entryPrice: row.entry_price,
          markPrice: row.entry_price,
          leverage: row.leverage,
          liquidationPrice: row.liquidation_price,
          unrealizedPnl: 0,
          unrealizedPnlPercent: 0,
          peakPnlPercent: row.peak_pnl_percent,
          marginUsed: row.margin_used,
          /* 模拟盘的保证金模式来自开仓单 —— 见 `localPositionsFor` 函数头那段说明。 */
          marginType: normalizeMarginMode(marginBySymbol.get(row.symbol)) ?? undefined,
          notional: row.quantity * row.entry_price,
          stopLoss: row.stop_loss,
          takeProfit: row.take_profit,
          openedAt: row.opened_at,
          openReasoning: row.open_reasoning,
          ...accruedField,
          ...openRealized,
        };
      }
      const markPrice = mark as number;
      /*
       * 方向由 `side` 承载、数量恒为正 —— 与 `ownUnrealizedPnlOf()` 同一个算式。
       */
      const isLong = row.side === 'long';
      const unrealizedPnl =
        (isLong ? markPrice - row.entry_price : row.entry_price - markPrice) * row.quantity;
      /*
       * 保证金口径：真实占用优先，缺失时按「价 × 量 ÷ 杠杆」推。
       * 与 `liveExchangeView` 里那条（`live.marginUsed`）以及
       * `unrealizedPnlPercent` 的分母保持一致 —— 界面同屏出现这三个数时口径必须相同。
       */
      const marginUsed =
        row.margin_used > 0
          ? row.margin_used
          : (row.entry_price * row.quantity) / Math.max(1, row.leverage);
      return {
        id: row.id,
        traderId,
        symbol: row.symbol,
        side: row.side === 'long' ? 'long' : 'short',
        quantity: row.quantity,
        entryPrice: row.entry_price,
        markPrice,
        leverage: row.leverage,
        liquidationPrice: row.liquidation_price,
        unrealizedPnl,
        unrealizedPnlPercent: marginUsed > 0 ? (unrealizedPnl / marginUsed) * 100 : 0,
        peakPnlPercent: row.peak_pnl_percent,
        marginUsed,
        /* 模拟盘的保证金模式来自开仓单 —— 见 `localPositionsFor` 函数头那段说明。 */
        marginType: normalizeMarginMode(marginBySymbol.get(row.symbol)) ?? undefined,
        notional: row.quantity * markPrice,
        stopLoss: row.stop_loss,
        takeProfit: row.take_profit,
        /* 刚开仓且保护单还没挂好 —— 界面显示「挂单中」而不是「无止损」。 */
        protectionPending: protectionPendingOf(traderId, row),
        openedAt: row.opened_at,
        openReasoning: row.open_reasoning,
        ...accruedField,
        ...openRealized,
      };
    });
  };

  /** 这条只读连接拿到的账户读数形状（`AccountState` 不引新 import）。 */
  const openReadOnlyFor = async (trader: Trader): Promise<ExchangeConnection | GateConnection | null> => {
    if (deps.openReadOnlyConnection) return deps.openReadOnlyConnection();
    /*
     * 优先复用运行中实盘机器人已经建立好的连接：避免每次前端轮询都重建连接、
     * 重复请求 `/fapi/v1/time` 与 600KB `exchangeInfo`。只读查询不会改变连接状态。
     */
    const active = deps.manager.activeLiveConnectionOf?.(trader.id);
    if (active) return active;
    /*
     * 纯模拟盘机器人没有交易所账户（用户 2026-10-27 需求）——
     * 没有凭据行就是"读不到账户事实"，返回 null，由调用方按"读不到"处理
     * （模拟盘的持仓本来就来自本地台账，不依赖这条连接）。
     */
    if (trader.exchangeAccountId === null) return null;
    const row = exchanges.getWithSecret(trader.exchangeAccountId);
    if (!row) return null;
    /*
     * ⚠️ **按交易所分派**（2026-11-11 端到端联调实测）：原来这里无条件走币安 ——
     * Gate 机器人的"账户/持仓"视图会拿 Gate 凭据去打币安端点，回报
     * 「币安错误 -2014：API-key format invalid」，界面上看起来像凭据坏了。
     * 两个连接对象在只读视图用到的三个方法（getAccountState/getPositions/
     * getOpenOrders）形状一致，所以返回类型收成 union 即可。
     */
    if (row.exchange === 'gate') {
      const { connectGate, gateEnvironmentOf } = await import('../../gate/connection.js');
      return connectGate({
        apiKey: row.api_key,
        apiSecret: deps.vault.decrypt(row.api_secret_enc),
        environment: gateEnvironmentOf(row.testnet === 1),
      });
    }
    const { connectExchange } = await import('../../binance/bootstrap.js');
    return connectExchange({
      environment: row.testnet === 1 ? 'demo' : 'production',
      apiKey: row.api_key,
      apiSecret: deps.vault.decrypt(row.api_secret_enc),
      /*
       * ⚠️ **只读视图必须传 `dryRun: false`（2026-11-23 P0 修复）**：
       * 2026-11-09 `BinanceBroker.getPositions`/`getOpenOrders` 加上了 `if (this.dryRun) return []`
       * 守卫后，这里继续传 `dryRun: true` 会把实盘币安机器人的实时持仓与挂单数全部短路为空数组。
       * 本连接只在 `liveExchangeView` 中做只读查询，永不调用任何下单/撤单方法。
       */
      dryRun: false,
      /*
       * 这条连接是**一次性**的：控制台每次轮询都会重建它，只为拿到交易所
       * 真实持仓（而不是本地镜像）。不加这个开关时，`loaded 528 tradable...`
       * 会每 44 秒写一条 —— 30 分钟 41 条，而同期只有 11 个周期。
       */
      quiet: true,
    });
  };

  /**
   * **账户读数（尽力而为）** —— 读不到就 `null`，绝不让它影响持仓那一路。
   *
   * ## 模拟盘读本地钱包，实盘读交易所（用户 2026-10-27 需求）
   *
   * 原来的注释写的是"模拟盘的持仓不来自交易所，但账户余额仍然只能问交易所" ——
   * 那是旧的设计。用户明确要求「模拟盘不应该根据真实钱包的余额，而应该可以
   * 自定义模拟盘的余额」，所以现在模拟盘的账户读数由**本地台账**折算：
   *
   * ```
   *   walletBalance = 模拟起始余额 + 已实现净盈亏
   *   unrealizedPnl = Σ 各持仓按标记价算出的浮盈
   * ```
   *
   * 这与交易循环里 `paperAccountStateOf()` 用的是**同一套数字**，所以控制台看到的
   * 余额与机器人决策时看到的余额不会打架。
   *
   * ⚠️ 纯模拟盘（`exchangeAccountId === null`）**根本没有账户可问** ——
   * 走旧路径会永远返回 `null`，界面上显示成"读不到余额"，看起来像坏了。
   */
  const readAccountBestEffort = async (trader: Trader): Promise<ExchangeAccountState | null> => {
    try {
      if (isPaperTrader(trader.id)) {
        /*
         * 浮盈要按标记价算 —— 与 `paperMarkPrices()` 同一来源（公开行情，
         * 不需要该账户有凭据）。
         */
        const local = positionStore.open(trader.id);
        const marks = await paperMarkPrices(local, exchangeOfTrader(trader));
        const starting = deps.manager.paperStartingBalanceOf(trader.id);
        const realized = tradeStore.lifetimeNetPnl(trader.id);
        /*
         * 折算与控制台/决策同源：`paperPositionTotals()` 是那唯一一份实现
         * （原先这里与 manager 各写一份，其中一份方向判断写错了大小写）。
         */
        const { unrealizedPnl, marginUsed } = paperPositionTotals(local, marks);
        const accruedFunding = readPaperOpenAccruedFunding(trader, local).totalAccruedUsd;
        return paperAccountState({
          startingBalance: starting,
          realizedPnl: realized,
          accruedFunding,
          unrealizedPnl,
          marginUsed,
        });
      }
      const connection = await openReadOnlyFor(trader);
      if (!connection) return null;
      return await connection.broker.getAccountState();
    } catch (error) {
      /*
       * 不静默：账户读数失败要留下原因。
       * 原来这里是空 `catch`，于是"为什么余额是空的"完全无法从日志判断 ——
       * 而这正是模拟盘刚接上本地钱包时最容易出错的地方（字段名、单位、空值）。
       */
      log.warn(`[trader ${trader.id}] 账户读数失败：${(error as Error).message}`);
      return null;
    }
  };

  /**
   * 用**公共行情**给本地台账配标记价（模拟盘专用）。
   *
   * ⚠️ 走 `deps.publicConnection` 而**不是**用凭据建的那条只读连接：标记价是
   * **公开行情**，不需要签名，也不需要该账户有凭据。顺带避免"为了给一个模拟仓
   * 算浮盈而去解密交易所密钥"这种越界。
   *
   * 读不到就让浮盈按 0 计，并由调用方把标的报出来（不静默 —— 见 `ownUnrealizedPnlOf`）。
   */
  const paperMarkPrices = async (
    local: ReadonlyArray<{ symbol: string }>,
    exchange: 'binance' | 'gate' = 'binance',
  ): Promise<Map<string, number>> => {
    const marks = new Map<string, number>();
    if (local.length === 0) return marks;
    const want = new Set(local.map((p) => p.symbol));

    // 币安模拟盘优先直接读进程级 0 REST 权重全市场 WS 实时价，列表与详情页完全同源且零限流压力
    if (exchange === 'binance') {
      const pulse = getSharedMarketPulse();
      for (const sym of want) {
        const wsPrice = pulse.getFreshPrice(sym, 300_000);
        if (wsPrice !== null && wsPrice > 0) marks.set(sym, wsPrice);
      }
      if (marks.size >= want.size) return marks;
    }

    const premiums =
      exchange === 'gate'
        ? await getPublicGateMarket()
            .then(({ market }) => market.premiumIndex())
            .catch(() => [])
        : await deps.publicConnection.market.premiumIndex().catch(() => []);
    for (const premium of premiums) {
      if (!want.has(premium.symbol) || marks.has(premium.symbol)) continue;
      const value = Number(premium.markPrice);
      if (Number.isFinite(value) && value > 0) marks.set(premium.symbol, value);
    }
    return marks;
  };

  /**
   * 将交易所实时持仓与本地台账元数据（止盈止损、峰值浮盈、入场理由）叠加为 `PositionView[]`。
   * `/positions` 与 `/account` 两条路由共用同一套映射逻辑，保证口径完全一致。
   */
  const mapExchangePositions = (
    traderId: number,
    livePositions: Awaited<ReturnType<ExchangeConnection['broker']['getPositions']>>,
  ): PositionView[] => {
    const local = positionStore.open(traderId);
    const bySymbol = new Map(local.map((p) => [p.symbol, p]));
    return livePositions.map((live) => {
      const record = bySymbol.get(live.symbol);
      return {
        id: record?.id ?? 0,
        traderId,
        symbol: live.symbol,
        side: live.side,
        quantity: live.quantity,
        entryPrice: live.entryPrice,
        markPrice: live.markPrice,
        leverage: live.leverage,
        liquidationPrice: live.liquidationPrice,
        unrealizedPnl: live.unrealizedPnl,
        unrealizedPnlPercent: live.unrealizedPnlPercent,
        peakPnlPercent: record?.peak_pnl_percent ?? 0,
        marginUsed: live.marginUsed,
        marginType: normalizeMarginMode(live.marginType) ?? undefined,
        notional: live.notional,
        stopLoss: record?.stop_loss ?? null,
        takeProfit: record?.take_profit ?? null,
        openedAt: record?.opened_at ?? new Date().toISOString(),
        openReasoning: record?.open_reasoning ?? '',
        ...resolveOpenRealized(traderId, record),
      };
    });
  };

  /**
   * 轻量版实时持仓读取（供 `GET /api/traders/:id/positions` 专用）。
   *
   * 相比 `liveExchangeView`：
   *   1. 实盘分支**只调用 `getPositions()`（5 权重）**，不再附带 40 权重的全量
   *      `getOpenOrders()` 与 5 权重的 `getAccountState()` —— 每次轮询直降 90% 权重；
   *   2. 带 `liveViewCacheTtlMs` 短缓存 + 并发合并（in-flight 去重），多标签页/多组件
   *      同时轮询只向交易所发 1 次请求；失败结果永不缓存。
   */
  const livePositionsView = async (traderId: number): Promise<LivePositionsViewResult> => {
    const trader = traders.get(traderId);
    if (!trader || !deps.manager.isRunning(traderId)) {
      return {
        live: false,
        positions: [] as PositionView[],
        positionsSource: 'none' as PositionsSource,
        error: undefined,
      };
    }
    if (isPaperTrader(traderId)) {
      const local = positionStore.open(traderId);
      const marks = await paperMarkPrices(local, exchangeOfTrader(trader));
      return {
        live: true,
        positions: localPositionsFor(traderId, marks),
        positionsSource: 'local_mirror' as PositionsSource,
        error: undefined,
      };
    }
    const now = Date.now();
    if (liveViewCacheTtlMs > 0) {
      const cachedPos = livePositionsCache.get(traderId);
      if (cachedPos && now - cachedPos.at < liveViewCacheTtlMs) {
        return cachedPos.value;
      }
      const cachedAcc = liveAccountCache.get(traderId);
      if (cachedAcc && now - cachedAcc.at < liveViewCacheTtlMs && cachedAcc.value.live) {
        return {
          live: true,
          positions: cachedAcc.value.positions,
          positionsSource: cachedAcc.value.positionsSource,
          error: undefined,
        };
      }
      const inFlight = livePositionsInFlight.get(traderId);
      if (inFlight) return inFlight;
    }

    const startEpoch = getLiveViewEpoch(traderId);
    const run = async (): Promise<LivePositionsViewResult> => {
      try {
        const connection = await openReadOnlyFor(trader);
        if (!connection) {
          return {
            live: false,
            positions: [] as PositionView[],
            positionsSource: 'none' as PositionsSource,
            error: '找不到该凭据',
          };
        }
        const livePositions = await connection.broker.getPositions();
        const exchangePositions = mapExchangePositions(traderId, livePositions);
        const paper = isPaperTrader(traderId);
        const result: LivePositionsViewResult = {
          live: true,
          positions: paper ? localPositionsFor(traderId) : exchangePositions,
          positionsSource: (paper ? 'local_mirror' : 'exchange') as PositionsSource,
          error: undefined,
        };
        // 若请求在途期间发生平仓/停机/对账（epoch 已推进），绝不把陈旧持仓写回缓存
        if (liveViewCacheTtlMs > 0 && getLiveViewEpoch(traderId) === startEpoch) {
          livePositionsCache.set(traderId, { at: Date.now(), value: result });
        }
        return result;
      } catch (error) {
        log.warn(`机器人 #${traderId} 的交易所持仓读数失败，本轮不回退到本地镜像：${(error as Error).message}`);
        return {
          live: false,
          positions: [] as PositionView[],
          positionsSource: 'none' as PositionsSource,
          error: (error as Error).message,
        };
      }
    };

    if (liveViewCacheTtlMs <= 0) return run();
    const pending = run();
    livePositionsInFlight.set(traderId, pending);
    try {
      return await pending;
    } finally {
      if (livePositionsInFlight.get(traderId) === pending) {
        livePositionsInFlight.delete(traderId);
      }
    }
  };

  /**
   * Read the exchange directly for a trader's live account and positions.
   *
   * Uses the running live connection when available (otherwise a read-only connection),
   * with short TTL caching + in-flight deduplication so multiple browser tabs never
   * hammer Binance's 2400 weight/min budget.
   *
   * ⚠️ **一个例外：模拟盘（`dry_run`）机器人。** 交易所对它**不是**真相来源 ——
   * 它的仓位在交易所根本不存在，用它只会得到"空持仓"。见 `PositionsSource` 的说明。
   */
  const liveExchangeView = async (traderId: number): Promise<LiveAccountViewResult> => {
    const trader = traders.get(traderId);
    if (!trader || !deps.manager.isRunning(traderId)) {
      return {
        live: false,
        account: null,
        positions: [] as PositionView[],
        positionsSource: 'none' as PositionsSource,
        error: undefined as string | undefined,
      };
    }
    if (isPaperTrader(traderId)) {
      const local = positionStore.open(traderId);
      const marks = await paperMarkPrices(local, exchangeOfTrader(trader));
      const own = ownUnrealizedPnlOf(local, (symbol) => marks.get(symbol));
      if (own.missingMarkPrice.length > 0) {
        log.warn(
          `[trader ${traderId}] 这些标的有本地持仓但拿不到标记价，其浮盈未计入首页数字：${own.missingMarkPrice.join('、')}`,
        );
      }
      return {
        live: true,
        account: await readAccountBestEffort(trader),
        positions: localPositionsFor(traderId, marks),
        positionsSource: 'local_mirror' as PositionsSource,
        ownUnrealizedPnl: own.unrealizedPnl,
        openOrderCount: positionStore.pending(traderId).length,
        error: undefined as string | undefined,
      };
    }

    if (liveViewCacheTtlMs > 0) {
      const cached = liveAccountCache.get(traderId);
      if (cached && Date.now() - cached.at < liveViewCacheTtlMs) {
        return cached.value;
      }
      const inFlight = liveAccountInFlight.get(traderId);
      if (inFlight) return inFlight;
    }

    const startEpoch = getLiveViewEpoch(traderId);
    const run = async (): Promise<LiveAccountViewResult> => {
      try {
        /*
         * 建一条**只读**交易所连接（或复用运行中连接）。`deps.openReadOnlyConnection` 是**测试用**的
         * 注入口 —— 见 `ApiDependencies` 上那个字段的说明（不传时行为与改动前相同）。
         */
        const connection = await openReadOnlyFor(trader);
        if (!connection)
          return {
            live: false,
            account: null,
            positions: [] as PositionView[],
            positionsSource: 'none' as PositionsSource,
            error: '找不到该凭据',
          };
        const [account, livePositions, liveOrders] = await Promise.all([
          connection.broker.getAccountState(),
          connection.broker.getPositions(),
          /*
           * ⚠️ **挂单数必须由这里给，不能让界面用 WebSocket 镜像去数。**
           * 判断"有没有东西占着保证金"这件事，**必须问交易所，不能问镜像**。
           */
          connection.broker.getOpenOrders(),
        ]);
        const local = positionStore.open(traderId);
        const exchangePositions = mapExchangePositions(traderId, livePositions);
        const markPriceOf = new Map(livePositions.map((live) => [live.symbol, live.markPrice]));
        const missingMark = local.map((p) => p.symbol).filter((symbol) => !markPriceOf.has(symbol));
        if (missingMark.length > 0) {
          const want = new Set(missingMark);
          const premiums = await connection.market.premiumIndex().catch(() => []);
          for (const premium of premiums) {
            if (!want.has(premium.symbol)) continue;
            const value = Number(premium.markPrice);
            if (Number.isFinite(value) && value > 0) markPriceOf.set(premium.symbol, value);
          }
        }
        const own = ownUnrealizedPnlOf(local, (symbol) => markPriceOf.get(symbol));
        if (own.missingMarkPrice.length > 0) {
          log.warn(
            `[trader ${traderId}] 这些标的有本地持仓但拿不到标记价，其浮盈未计入首页数字：${own.missingMarkPrice.join('、')}`,
          );
        }
        const ownUnrealizedPnl = own.unrealizedPnl;
        const paper = isPaperTrader(traderId);
        const positions: PositionView[] = paper
          ? localPositionsFor(traderId, markPriceOf)
          : exchangePositions;
        const openOrderCount = paper ? positionStore.pending(traderId).length : liveOrders.length;
        const result: LiveAccountViewResult = {
          live: true,
          account,
          positions,
          positionsSource: (paper ? 'local_mirror' : 'exchange') as PositionsSource,
          ownUnrealizedPnl,
          openOrderCount,
          error: undefined as string | undefined,
        };
        // 若请求在途期间发生平仓/停机/对账（epoch 已推进），绝不把陈旧账户/持仓写回缓存
        if (liveViewCacheTtlMs > 0 && getLiveViewEpoch(traderId) === startEpoch) {
          const ts = Date.now();
          liveAccountCache.set(traderId, { at: ts, value: result });
          livePositionsCache.set(traderId, {
            at: ts,
            value: {
              live: true,
              positions: result.positions,
              positionsSource: result.positionsSource,
              error: undefined,
            },
          });
        }
        return result;
      } catch (error) {
        log.warn(`机器人 #${traderId} 的交易所读数失败，本轮不回退到本地镜像：${(error as Error).message}`);
        return {
          live: false,
          account: null,
          positions: [] as PositionView[],
          positionsSource: 'none' as PositionsSource,
          error: (error as Error).message,
        };
      }
    };

    if (liveViewCacheTtlMs <= 0) return run();
    const pending = run();
    liveAccountInFlight.set(traderId, pending);
    try {
      return await pending;
    } finally {
      if (liveAccountInFlight.get(traderId) === pending) {
        liveAccountInFlight.delete(traderId);
      }
    }
  };

  /**
   * 统计 + **熔断器的当前读数**。
   *
   * ## 熔断读数为什么挂在响应上、而不是进 `TraderStats`
   *
   * `TraderStats` 是**仓储层**算出来的纯统计（只读数据库）。而熔断读数依赖
   * **运行时真实生效的那份配置**（AI 托管下来自 `traders.agent_config_json`，
   * 与策略表里那份可能不同）与进程内的最新权益 —— 让仓储去重算它，既多两趟查询，
   * 又可能算出与交易循环不一致的答案。
   *
   * ## 它回答的是哪一个问题
   *
   * 熔断生效时交易循环会**跳过整个周期**（连模型都不问），所以操作员看到的是：
   * 状态 running、权益一动不动、决策流里一条 `skipped` —— 而**没有任何一处说
   * "它被熔断了、以及怎么解除"**。这个字段就是那一处。
   *
   * 机器人在**停止**时是 `null`（那时没有内存里的配置可用来判定），
   * 客户端据此不渲染那一行 —— 而不是渲染成"没有熔断"。
   */
  app.get('/api/traders/:id/stats', authed, async (request, reply) => {
    const id = idOf(request);
    /*
     * ⚠️ **不存在的机器人必须回 404，不能回 200 + 全零**（外部 issue #162）。
     *
     * 原来这里不检查存在性：`computeTraderStats()` 走的是 SQL 聚合
     *（`aggregateTrades()` 的 `COUNT(*)` / `SUM(...)`），一个不存在的 id 会得到
     * `COUNT = 0` 与 `SUM = NULL`（被兜底成 0）—— 于是响应是
     * **200 + 权益 0 / 收益 0% / 胜率 0%**。
     *
     * 而同一个资源族的 `/api/traders/:id/account`（下方几行）**是回 404 的**。
     * 两者不一致的后果不是"不好看"：**"权益 0"会被读成"这个机器人亏光了"** ——
     * 一个打错的 id、或一个刚被删掉的机器人，在界面上表现为"账户归零"。
     * 这个项目下的是真实订单，"权益 0"是最需要被当真的一类读数。
     *
     * 对齐 `/account` 的写法（同一句话、同一个状态码），
     * 这样两个端点在"机器人不存在"这件事上给出同一个答案。
     */
    const trader = traders.get(id);
    if (!trader) return reply.code(404).send({ error: '找不到该机器人' });
    const paper = isPaperTrader(id);
    const localForStats = paper ? positionStore.open(id) : [];
    const paperAccruedFunding =
      paper && localForStats.length > 0
        ? readPaperOpenAccruedFunding(trader, localForStats).totalAccruedUsd
        : 0;
    let stats = computeTraderStats(id, paper ? { accruedFunding: paperAccruedFunding } : undefined);

    /*
     * 列表页与详情页浮盈口径实时对齐（2026-12-27 修复）：
     * `computeTraderStats()` 里的 `unrealizedPnl` 来自最近一条 `equity_snapshots` 快照，
     * 对 V4（4 小时一轮）这类低频策略会滞后长达数小时，导致列表页与详情页实时浮盈不一致。
     * 这里在零 REST 权重前提下直接读进程级全市场 WS 实时价重算本机实时浮盈与归属权益，
     * 与 `/account` 详情页共用同一套实时价源与 `ownUnrealizedPnlOf` 公式，做到秒级一致。
     */
    if (
      stats.openPositions > 0 &&
      exchangeOfTrader(trader) === 'binance' &&
      (paper || deps.manager.isRunning(id))
    ) {
      const local = paper ? localForStats : positionStore.open(id);
      const pulse = getSharedMarketPulse();
      const own = ownUnrealizedPnlOf(local, (symbol) => pulse.getFreshPrice(symbol, 300_000) ?? undefined);
      if (local.length > 0 && own.missingMarkPrice.length === 0) {
        const liveEquity = attributedEquity(
          stats.initialEquity,
          stats.realizedPnl,
          own.unrealizedPnl,
          paper ? paperAccruedFunding : 0,
        );
        stats = {
          ...stats,
          unrealizedPnl: own.unrealizedPnl,
          equity: liveEquity,
          totalReturnPercent:
            stats.initialEquity > 0 ? ((liveEquity - stats.initialEquity) / stats.initialEquity) * 100 : 0,
        };
      }
    }

    return {
      ...stats,
      circuitBreaker: deps.manager.readCircuitBreaker(id),
      /*
       * 有效杠杆表盘的刻度。`null` = 读不到，前端显示"不知道"而不是 0 ——
       * 见 `manager.leverageCap()` 的说明。
       */
      maxLeverage: deps.manager.leverageCap(id),
      /*
       * 这个机器人自己在不在纸面模式。
       *
       * 与 `circuitBreaker` 同一个理由挂在响应上，而不是进 `TraderStats`：
       * 它是**运行时**的事实（`dryRun` 是启动参数、不落库），仓储层算不出来。
       *
       * `null` = 它没在运行 —— 客户端据此**不渲染**那一行，而不是渲染成「实盘」。
       * 顶栏那个徽章读的是进程级的 `env.dryRun`，两者可以不一致，所以必须分开说。
       */
      dryRun: deps.manager.dryRunOf(id),
    };
  });

  app.get('/api/traders/:id/positions', authed, async (request, reply) => {
    const id = idOf(request);
    if (!traders.get(id)) return reply.code(404).send({ error: '找不到该机器人' });
    const live = await livePositionsView(id);

    /*
     * ── 读得到交易所就用交易所的；**读不到时不要拿本地镜像冒充** ──────────
     *
     * `live.live === false` 有**两个完全不同的原因**，而它们原来被当成了一回事：
     *
     *   1. **机器人没在跑** —— 此时本地镜像是唯一的真相，必须返回它；
     *   2. **读交易所失败**（网络抖动、限流、连接超时）—— 此时本地镜像**可能已经过期**：
     *      仓位刚在交易所平掉、而对账还没跑，本地那一行还写着 `open`。
     *
     * 第二种情况下把镜像返回出去，界面就会**先显示一个已经不存在的持仓、几秒后又
     * 让它消失**（用户的原话：「会显示不存在的订单（实际是没有的，会出现几秒钟
     * 然后又突然消失）」）。而本地镜像是**回退值**：它的权益、标记价、浮盈全是
     * 占位零（见 `localPositionsFor` 不给标记价的那条回落），也就是说那份"持仓"
     * 从数字上就不可信。
     *
     * ⚠️ **模拟盘（`dry_run`）不在"回退值"那一类里**：它的交易所读数恒为空，
     * 本地台账才是**它自己的真相**。所以 `liveExchangeView` 在那种情况下直接返回
     * 本地台账（`positionsSource: 'local_mirror'`），到这里 `live.live` 已经是 `true` ——
     * 下面那条 503 与"没在跑"的分支都不该被走到。
     *
     * **一个会闪烁的表格比一个说"读不到"的表格更糟** —— 前者让人怀疑整张表，
     * 后者只说明这一次读数没成功。所以这里回 503：前端拿到非 2xx 会**保留上一次
     * 成功的交易所读数**（`usePolled` 的既有行为），界面于是停在"最后一次真实读数"
     * 上，而不是跳到一个本地猜的版本。
     */
    if (live.live) return live.positions;

    if (live.error) {
      reply.code(503);
      return { error: `暂时读不到交易所持仓：${live.error}` };
    }

    /* 机器人没在跑 —— 本地镜像是唯一的真相，照旧返回。 */
    /*
     * ⚠️ **这条路上没有 `marginType`，那是刻意的**（不是漏了）。
     *
     * 保证金模式只存在于**交易所的逐标的配置**里：本地 `positions` 表从来没有这一列，
     * 而这条路径按设计**不读交易所**（机器人停了，读它没有意义）。所以这里给不出值，
     * 结果是 `undefined` → 界面显示 `—`。
     *
     * **不要用币安的默认值把它填成 `'cross'`**：那会让"读不到"与"确实是全仓"在界面上
     * 长得一模一样，而这个界面在别处（`marginUsed`、熔断读数、`dryRun`）已经明确
     * 选择了"不知道就说不知道"。
     */
    return localPositionsFor(id);
  });

  /** Live exchange view, so the console can show truth rather than our mirror. */
  app.get('/api/traders/:id/account', authed, async (request, reply) => {
    const trader = traders.get(idOf(request));
    if (!trader) return reply.code(404).send({ error: '找不到该机器人' });
    return liveExchangeView(trader.id);
  });

  /**
   * 账户上的**外部交易活动** —— 不属于本平台任何机器人的成交。
   *
   * ## 为什么是独立端点而不是塞进 `/account`
   *
   * `/account` 是**实时**读交易所的，而这个结论来自**最近一次对账**
   * （每 10 轮一次深扫）。两者时效性不同、失败方式也不同：交易所读不到时
   * `/account` 报错，而这个检测的结论**仍然有效**（来自上一次成功的对账）。
   * 混在一个响应里会让「哪个是实时、哪个是上次的」变得说不清。
   *
   * 机器人**停止之后**这个端点仍然能返回结论 —— 那正是最需要它的时刻：
   * 操作员看到余额不对，而机器人已经停了、不会再跑对账。
   */
  app.get('/api/traders/:id/foreign-activity', authed, (request, reply) => {
    const trader = traders.get(idOf(request));
    if (!trader) return reply.code(404).send({ error: '找不到该机器人' });
    return readForeignActivityFor(trader.id);
  });

  /**
   * M3.4：智能托管 2.0 雷达评分、活跃持仓论点 `thesis` 与反例衰减笔记只读视图。
   * 仅从本地 SQLite 读取，不触发任何交易所或模型请求。
   */
  app.get('/api/traders/:id/managed-intel', authed, (request, reply) => {
    const trader = traders.get(idOf(request));
    if (!trader) return reply.code(404).send({ error: '找不到该机器人' });
    return {
      radar: managedRadarStore.get(trader.id),
      theses: managedThesisStore.listActive(trader.id),
      notes: managedNotesStore.listActive(trader.id),
      attribution: managedAttributionStore.get(trader.id),
      readiness: evaluateTraderManagedReadiness(trader.id),
      externalEvents: ctx.eventRadar.getActiveEvents(),
    };
  });

  /**
   * 动量狙击（`momentum_sniper` · v2.0）只读态势视图：
   * 0 REST 权重，纯本地 SQLite + 共享内存实时价拼装，返回连亏冷却状态、实时热力、
   * 单仓三段式 TP1/Shelf2/TP2 进度与最近一轮全市场 Top-60 A+ 雷达命中明细。
   */
  app.get('/api/traders/:id/sniper-state', authed, (request, reply) => {
    const trader = traders.get(idOf(request));
    if (!trader) return reply.code(404).send({ error: '找不到该机器人' });

    let parsedAgentCfg: ReturnType<typeof StrategyConfigSchema.safeParse>['data'] | null = null;
    if (trader.agentConfigJson) {
      try {
        const parsed = StrategyConfigSchema.safeParse(JSON.parse(trader.agentConfigJson));
        if (parsed.success) parsedAgentCfg = parsed.data;
      } catch {
        /* 忽略损坏 JSON */
      }
    }

    const profileId = inferMomentumSniperProfile(parsedAgentCfg);
    const spec = momentumSniperProfileFor(profileId);
    const aiConfirmEnabled = isSniperAiConfirmEnabled(parsedAgentCfg);
    const boundModel = aiConfirmEnabled && trader.aiModelId ? aiModels.get(trader.aiModelId) : undefined;
    const sniperState = readSniperState(trader.id);
    const localPositions = positionStore.open(trader.id);
    const pendingPositions = positionStore.pending(trader.id);
    const pulse = getSharedMarketPulse();
    const paper = isPaperTrader(trader.id);
    const stats = computeTraderStats(trader.id);
    const own = ownUnrealizedPnlOf(
      localPositions,
      (symbol) => pulse.getFreshPrice(symbol, 300_000) ?? undefined,
    );
    const liveUnrealized =
      localPositions.length > 0 && own.missingMarkPrice.length === 0
        ? own.unrealizedPnl
        : stats.unrealizedPnl;
    const equityUsd = Math.max(
      1,
      attributedEquity(stats.initialEquity, stats.realizedPnl, liveUnrealized, paper ? 0 : 0) ||
        trader.initialEquity ||
        100,
    );

    const recentTrades = tradeStore.list(trader.id, 40);
    const recon = reconcileSniperCooldownFromTrades(
      recentTrades,
      equityUsd,
      spec.targetRiskPct,
      spec.cooldownRiskPct,
    );
    const cooldownActive = recon.cooldownActive;
    const consecutiveLosses = recon.consecutiveLosses;

    let openHeatUsd = 0;
    let freeRolledCount = 0;
    const positionViews: SniperPositionPlanView[] = [];

    for (const row of localPositions) {
      const sym = normalizeSymbol(row.symbol);
      const side = row.side === 'short' ? 'short' : 'long';
      const isLong = side === 'long';
      const plan = sniperState.positions[sym] ?? null;
      const markPrice = pulse.getFreshPrice(sym, 300_000) ?? row.entry_price;
      const activeHeatUsd = computeSniperPositionActiveHeatUsd({
        side,
        entryPrice: row.entry_price,
        quantity: row.quantity,
        stopLoss: row.stop_loss,
        plan,
      });
      if (activeHeatUsd <= 1e-6) freeRolledCount += 1;
      openHeatUsd += activeHeatUsd;

      const uPnl = (isLong ? markPrice - row.entry_price : row.entry_price - markPrice) * row.quantity;
      const tp1Price = plan?.tp1Price ?? (row.take_profit ?? row.entry_price * (isLong ? 1.025 : 0.975));
      const tp2Price = plan?.tp2Price ?? (row.take_profit ?? row.entry_price * (isLong ? 1.06 : 0.94));
      const shelf2Trigger = plan?.shelf2Trigger ?? (tp1Price + tp2Price) / 2;
      const bePlusSl = plan?.bePlusSl ?? (row.entry_price * (isLong ? 1.0015 : 0.9985));

      const tp1Span = Math.abs(tp1Price - row.entry_price);
      const tp2Span = Math.abs(tp2Price - row.entry_price);
      const favMove = isLong ? markPrice - row.entry_price : row.entry_price - markPrice;
      const progressToTp1Pct =
        plan?.stage === 'TP1_BANKED_BE' || plan?.stage === 'SHELF2_LOCKED_TP1'
          ? 100
          : tp1Span > 0
            ? Math.max(0, Math.min(100, Math.round((favMove / tp1Span) * 100)))
            : 0;
      const progressToTp2Pct =
        tp2Span > 0 ? Math.max(0, Math.min(100, Math.round((favMove / tp2Span) * 100))) : 0;

      positionViews.push({
        symbol: sym,
        side,
        stage: plan?.stage ?? 'INITIAL',
        entryPrice: row.entry_price,
        markPrice,
        initialQty: plan?.initialQty ?? row.quantity,
        currentQty: row.quantity,
        tp1Qty: plan?.tp1Qty ?? 0,
        leverage: row.leverage,
        initialSl: plan?.initialSl ?? (row.stop_loss ?? 0),
        currentSl: row.stop_loss,
        bePlusSl,
        tp1Price,
        shelf2Trigger,
        tp2Price,
        initialRiskUsd: plan?.initialRiskUsd ?? activeHeatUsd,
        activeHeatUsd,
        unrealizedPnlUsd: Number(uPnl.toFixed(4)),
        progressToTp1Pct,
        progressToTp2Pct,
        radarScore: plan?.radarScore ?? 0,
        atr1hPct: plan?.atr1hPct ?? 0,
        basisPct: plan?.basisPct ?? null,
        top20Imb: plan?.top20Imb ?? null,
        openedAt: row.opened_at,
        tp1FilledAt: plan?.tp1FilledAtMs ? new Date(plan.tp1FilledAtMs).toISOString() : null,
        shelf2TrailedAt: plan?.shelf2TrailedAtMs
          ? new Date(plan.shelf2TrailedAtMs).toISOString()
          : null,
      });
    }

    const nowMs = Date.now();
    const pendingEntries: SniperPendingEntryView[] = pendingPositions.map((row) => {
      const sym = normalizeSymbol(row.symbol);
      const side: 'long' | 'short' = row.side === 'short' ? 'short' : 'long';
      const isLong = side === 'long';
      const pPlan = sniperState.pendingPlans[sym] ?? null;
      const markPrice = pulse.getFreshPrice(sym, 300_000) ?? row.entry_price;
      const limitPrice = row.entry_price;
      const initialSl = pPlan?.initialSl ?? (row.stop_loss ?? 0);
      const tp1Price = pPlan?.tp1Price ?? (row.take_profit ?? 0);
      const initialRiskUsd =
        pPlan?.initialRiskUsd ??
        (row.stop_loss ? Math.abs(row.entry_price - row.stop_loss) * row.quantity : 0);
      openHeatUsd += initialRiskUsd;
      const placedAtMs = pPlan?.placedAtMs ?? (Date.parse(row.opened_at) || nowMs);

      const distToFillPct =
        markPrice > 0 && limitPrice > 0
          ? Number(((Math.abs(markPrice - limitPrice) / markPrice) * 100).toFixed(2))
          : null;
      const distToTp1Pct =
        markPrice > 0 && tp1Price > 0
          ? Number(
              ((((isLong ? tp1Price - markPrice : markPrice - tp1Price) / markPrice) * 100)).toFixed(2),
            )
          : null;
      const distToSlPct =
        markPrice > 0 && initialSl > 0
          ? Number(
              ((((isLong ? markPrice - initialSl : initialSl - markPrice) / markPrice) * 100)).toFixed(2),
            )
          : null;

      return {
        symbol: sym,
        side,
        limitPrice,
        markPrice,
        qty: row.quantity,
        leverage: row.leverage,
        initialSl,
        tp1Price,
        tp2Price: pPlan?.tp2Price ?? (row.take_profit ?? 0),
        initialRiskUsd: Number(initialRiskUsd.toFixed(4)),
        thesis: pPlan?.thesis ?? row.open_reasoning ?? '回踩平台限价挂单',
        placedAt: new Date(placedAtMs).toISOString(),
        elapsedMinutes: Math.max(0, Math.round((nowMs - placedAtMs) / 60_000)),
        maxWaitMinutes: pPlan?.maxWaitMinutes ?? 120,
        distToFillPct,
        distToTp1Pct,
        distToSlPct,
      };
    });

    const maxPositions = cooldownActive ? spec.cooldownMaxPositions : spec.maxPositions;
    const targetRiskPct = cooldownActive ? spec.cooldownRiskPct : spec.targetRiskPct;
    const maxRiskPct = cooldownActive ? spec.cooldownMaxRiskPct : spec.maxRiskPct;
    const maxHeatPct = cooldownActive ? spec.cooldownHeatPct : spec.maxHeatPct;
    const openHeatPct = equityUsd > 0 ? Number(((openHeatUsd / equityUsd) * 100).toFixed(2)) : 0;

    const sniperContext = readSniperContext(trader.id);
    const activeChars = measureSniperContextChars(sniperContext);

    const billingModel = resolveBillingModelName(trader);
    const tokenPricing = billingModel ? resolveModelTokenPricing(billingModel) : null;
    const raw24hUsage = decisionStore.tokenUsageStats(
      trader.id,
      new Date(nowMs - 24 * 3_600_000).toISOString(),
    );
    const rawTotalUsage = decisionStore.tokenUsageStats(trader.id);
    const buildTokenWindow = (raw: typeof rawTotalUsage): SniperTokenUsageWindow => {
      const clampedCached = Math.min(raw.cachedTokens, raw.promptTokens);
      const hitRatePct =
        raw.promptTokens > 0 ? Number(((clampedCached / raw.promptTokens) * 100).toFixed(1)) : null;
      const cost = tokenPricing ? calculateTokenCost(raw, tokenPricing) : null;
      return {
        totalCycles: raw.totalCycles,
        meteredCycles: raw.meteredCycles,
        promptTokens: raw.promptTokens,
        cachedTokens: clampedCached,
        completionTokens: raw.completionTokens,
        reasoningTokens: raw.reasoningTokens,
        hitRatePct,
        costUsd: cost ? Number(cost.totalCostUsd.toFixed(6)) : null,
      };
    };
    const tokenStats: SniperTokenStatsView = {
      last24h: buildTokenWindow(raw24hUsage),
      total: buildTokenWindow(rawTotalUsage),
    };

    const SNIPER_WATCH_COOLDOWN_MS = 30 * 60_000;
    const watchNotes: SniperWatchNoteView[] = Object.values(sniperState.watchNotes)
      .filter((n) => n && typeof n.symbol === 'string' && n.symbol.trim().length > 0)
      .sort((a, b) => (b.atMs || 0) - (a.atMs || 0))
      .map((n) => {
        const atMs = Number.isFinite(n.atMs) && n.atMs > 0 ? n.atMs : nowMs;
        const cooldownRemainingSec = Math.max(
          0,
          Math.ceil((atMs + SNIPER_WATCH_COOLDOWN_MS - nowMs) / 1000),
        );
        return {
          symbol: normalizeSymbol(n.symbol) || n.symbol,
          side: n.side === 'short' ? 'short' : 'long',
          note: n.note,
          price: n.price,
          at: new Date(atMs).toISOString(),
          atMs,
          action: n.action === 'reject' ? 'reject' : 'wait',
          triggerPrice:
            typeof n.triggerPrice === 'number' && Number.isFinite(n.triggerPrice) && n.triggerPrice > 0
              ? n.triggerPrice
              : null,
          triggerSide:
            n.triggerSide === 'above' || n.triggerSide === 'below' ? n.triggerSide : null,
          invalidatePrice:
            typeof n.invalidatePrice === 'number' &&
            Number.isFinite(n.invalidatePrice) &&
            n.invalidatePrice > 0
              ? n.invalidatePrice
              : null,
          cooldownRemainingSec,
        };
      });

    const btcContext: SniperBtcContextView | null = sniperState.lastBtcContext
      ? {
          price: sniperState.lastBtcContext.price,
          chg15mPct: sniperState.lastBtcContext.chg15mPct,
          chg1hPct: sniperState.lastBtcContext.chg1hPct,
          bias4h:
            sniperState.lastBtcContext.bias4h === 'B' ||
            sniperState.lastBtcContext.bias4h === 'S' ||
            sniperState.lastBtcContext.bias4h === 'M'
              ? sniperState.lastBtcContext.bias4h
              : 'M',
          bias1h: sniperState.lastBtcContext.bias1h,
          bias15m: sniperState.lastBtcContext.bias15m,
          tapeAlert: sniperState.lastBtcContext.tapeAlert,
        }
      : null;

    const overview: SniperOverview = {
      traderId: trader.id,
      engineVersion: MOMENTUM_SNIPER_ENGINE_VERSION,
      profileId,
      profileLabel: spec.label,
      aiConfirmEnabled,
      aiModelLabel: aiConfirmEnabled ? (boundModel?.model || boundModel?.label || '默认模型') : null,
      radarIntervalSeconds: MOMENTUM_SNIPER_RADAR_INTERVAL_SECONDS,
      reportIntervalMinutes: trader.cycleIntervalMinutes,
      contextMemory: {
        turnCount: Math.floor(sniperContext.messages.length / 2),
        compactedTurnCount: sniperContext.compactedTurnCount,
        hasCompactedSummary: sniperContext.compactedSummary.trim().length > 0,
        totalWakeups: sniperContext.totalWakeups,
        lastWakeTrigger: sniperState.lastWakeTrigger,
        lastWakeAt: sniperState.lastWakeAtMs
          ? new Date(sniperState.lastWakeAtMs).toISOString()
          : null,
        activeChars,
        maxChars: SNIPER_CONTEXT_MAX_CHARS,
        lastCompactedAtMs: sniperContext.lastCompactedAtMs || null,
        activeMessages: sniperContext.messages.length,
        maxMessages: SNIPER_CONTEXT_MAX_MESSAGES,
      },
      tokenStats,
      riskMode: cooldownActive ? 'COOLDOWN_TURBO' : 'NORMAL_TURBO',
      cooldownActive,
      consecutiveLosses,
      equityUsd: Number(equityUsd.toFixed(2)),
      targetRiskPct,
      maxRiskPct,
      openHeatUsd: Number(openHeatUsd.toFixed(2)),
      openHeatPct,
      maxHeatPct,
      openPositionsCount: localPositions.length,
      pendingEntriesCount: pendingEntries.length,
      freeRolledCount,
      maxPositions,
      btcContext,
      positions: positionViews,
      pendingEntries,
      radarCandidates: sniperState.lastRadarCandidates,
      lessons: sniperState.lessons,
      excludedSymbols: sniperState.excludedSymbols,
      watchNotes,
      journal: sniperState.journal.slice(-15).reverse().map((j) => ({
        at: new Date(j.atMs).toISOString(),
        kind: j.kind,
        symbol: j.symbol,
        summary: j.summary,
      })),
      stats: sniperState.stats,
      lastScanAt: sniperState.lastRadarScanAtMs
        ? new Date(sniperState.lastRadarScanAtMs).toISOString()
        : null,
      lastUpdatedAt: sniperState.updatedAtMs
        ? new Date(sniperState.updatedAtMs).toISOString()
        : null,
    };
    return overview;
  });

  /**
   * AutoQuant V5 四引擎分舱控波机构组合量化只读透视视图（兼容存量 v1/v2 状态回退）。
   * 纯本地 SQLite + 0 REST 权重内存 WS 实时价与资金费缓存拼装，毫秒级返回、绝不阻塞 HTTP。
   */
  app.get('/api/traders/:id/v4-state', authed, (request, reply) => {
    const trader = traders.get(idOf(request));
    if (!trader) return reply.code(404).send({ error: '找不到该机器人' });

    const persisted = readV4PortfolioState(trader.id);
    let profileId: PortfolioQuantProfileId =
      persisted.lastAppliedProfile && isPortfolioQuantProfileId(persisted.lastAppliedProfile)
        ? persisted.lastAppliedProfile
        : 'balanced';
    let parsedAgentCfg: ReturnType<typeof StrategyConfigSchema.safeParse>['data'] | null = null;
    if (trader.agentConfigJson) {
      try {
        const rawJson: unknown = JSON.parse(trader.agentConfigJson);
        const rawObj = rawJson as { managedRiskProfile?: unknown };
        if (isPortfolioQuantProfileId(rawObj?.managedRiskProfile)) {
          profileId = rawObj.managedRiskProfile;
        }
        const parsed = StrategyConfigSchema.safeParse(rawJson);
        if (parsed.success) parsedAgentCfg = parsed.data;
      } catch {
        /* 沿用默认/持久化档位 */
      }
    }
    const aiAssistEnabled = isPortfolioAiAssistEnabled(parsedAgentCfg);
    const aiEventDefenseEnabled = isPortfolioEventDefenseEnabled(parsedAgentCfg);
    const aiSnap = aiAssistEnabled ? (persisted.aiOverlaySnapshot ?? null) : null;
    const aiOverlayActive =
      aiSnap !== null && (aiSnap.status === 'applied' || aiSnap.status === 'event_defense');
    const aiAdjBySym = new Map<string, V4AiOverlayAdjustment>();
    if (aiOverlayActive && aiSnap) {
      for (const adj of aiSnap.adjustments) {
        const norm = normalizeSymbol(adj.symbol);
        if (norm) aiAdjBySym.set(norm, adj);
      }
    }
    const boundAiModel =
      aiAssistEnabled && trader.aiModelId ? aiModels.get(trader.aiModelId) : undefined;
    const aiOverlayOverview: V4AiOverlayOverview | undefined = aiAssistEnabled
      ? {
          enabled: true,
          eventDefenseEnabled: aiEventDefenseEnabled,
          modelLabel: aiSnap?.modelLabel || boundAiModel?.model || boundAiModel?.label || '未绑定模型',
          status: aiSnap?.status ?? 'idle',
          portfolioRiskMultiplier: aiSnap?.portfolioRiskMultiplier ?? 1.0,
          marketRegimeVerdict: aiSnap?.marketRegimeVerdict || '待首轮复核',
          summary:
            aiSnap?.summary ||
            '已开启量化组合 AI 投委协同，将在下一次 24h 四引擎持续分批调仓或 4h 高危外部事件触发时介入复核。',
          adjustments: aiSnap?.adjustments ?? [],
          vetoCount: aiSnap?.vetoCount ?? 0,
          cutCount: aiSnap?.cutCount ?? 0,
          boostCount: aiSnap?.boostCount ?? 0,
          latencyMs: aiSnap?.latencyMs ?? 0,
          promptTokens: aiSnap?.promptTokens ?? null,
          completionTokens: aiSnap?.completionTokens ?? null,
          evaluatedAtMs: aiSnap?.evaluatedAtMs ?? 0,
          eventTriggered: aiSnap?.eventTriggered ?? false,
          error: aiSnap?.error ?? null,
        }
      : undefined;
    const spec = portfolioQuantProfileFor(profileId);
    const localPositions = positionStore.open(trader.id);
    const pulse = getSharedMarketPulse();
    const paper = isPaperTrader(trader.id);
    const exchangeKey = exchangeOfTrader(trader);
    const openFunding = paper ? readPaperOpenAccruedFunding(trader, localPositions) : null;
    const openAccruedFundingUsd = openFunding?.totalAccruedUsd ?? 0;

    const stats = computeTraderStats(
      trader.id,
      paper ? { accruedFunding: openAccruedFundingUsd } : undefined,
    );

    const own = ownUnrealizedPnlOf(
      localPositions,
      (symbol) => pulse.getFreshPrice(symbol, 300_000) ?? undefined,
    );
    const liveUnrealized =
      localPositions.length > 0 && own.missingMarkPrice.length === 0
        ? own.unrealizedPnl
        : stats.unrealizedPnl;
    const equityUsd = Math.max(
      1,
      attributedEquity(
        stats.initialEquity,
        stats.realizedPnl,
        liveUnrealized,
        paper ? openAccruedFundingUsd : 0,
      ) ||
        trader.initialEquity ||
        100,
    );
    const capitalTier = resolveV4CapitalTier(equityUsd);

    // 判定当前机器人是否处于 V5 四引擎分舱态（仅真正全新空态或已落盘 V3/FlowAttn/Dual-Pod 字段为 true；
    // 存量 v1/v2 未升级行即使缺失 lastUpdatedAt 只要含任一 v1/v2 权重/时间戳/快照仍严格归类 engineVersion: 2）
    const hasLegacyV12State =
      persisted.lastTrendRebalanceMs > 0 ||
      persisted.lastCarryRebalanceMs > 0 ||
      persisted.lastCsmomRebalanceMs > 0 ||
      persisted.lastAppliedProfile !== null ||
      Object.keys(persisted.cachedTrendWeights).length > 0 ||
      Object.keys(persisted.cachedCarryWeights).length > 0 ||
      Object.keys(persisted.cachedCsmomWeights).length > 0 ||
      persisted.heldCarryLongs.length > 0 ||
      persisted.heldCarryShorts.length > 0 ||
      persisted.heldCsmomLongs.length > 0 ||
      persisted.heldCsmomShorts.length > 0 ||
      persisted.regimeSnapshot !== null ||
      persisted.drawdownState !== null ||
      persisted.executionStats.totalOrders > 0;
    const isFreshEmptyState = !persisted.lastUpdatedAt && !hasLegacyV12State;
    const hasV5State =
      isFreshEmptyState ||
      persisted.lastFlowAttnRebalanceMs > 0 ||
      Object.keys(persisted.cachedFlowAttnWeights).length > 0 ||
      Object.keys(persisted.prevCarryTrancheWeights).length > 0 ||
      Object.keys(persisted.prevEngineEWeights).length > 0 ||
      persisted.heldTbfaLongs.length > 0 ||
      persisted.heldTbfaShorts.length > 0 ||
      persisted.crisisClampActive === true ||
      persisted.scaledSleeves != null ||
      persisted.effectiveBudgetShares != null ||
      persisted.sleeveEffectiveScales != null ||
      Object.keys(persisted.finalTargetWeights ?? {}).length > 0 ||
      persisted.regimeSnapshot?.dirVolScale !== undefined ||
      persisted.regimeSnapshot?.neutVolScale !== undefined ||
      persisted.regimeSnapshot?.crisisBetaClampActive !== undefined ||
      persisted.regimeSnapshot?.corr72h !== undefined;
    const v5Active = hasV5State && spec.flowAttnScale > 0;
    const minNotionalEquityRatio = v5Active ? V4_MAX_MIN_NOTIONAL_EQUITY_RATIO : 0.45;

    // 优先直接读取持久化 `skippedByMinNotional`；仅在首轮尚未持久化或 v1 冷升级尚未落库时兜底
    let skippedByMinNotional = [...persisted.skippedByMinNotional];
    if (skippedByMinNotional.length === 0 && (!persisted.lastUpdatedAt || !persisted.regimeSnapshot)) {
      const recentDecisions = decisionStore.list(trader.id, 8);
      for (const dec of recentDecisions) {
        if (!dec.rawResponse) continue;
        try {
          const payload = JSON.parse(dec.rawResponse) as {
            mode?: string;
            patrolOnly?: boolean;
            summary?: { skippedByMinNotional?: string[] };
          };
          if (payload.mode === 'portfolio_quant' && !payload.patrolOnly) {
            if (Array.isArray(payload.summary?.skippedByMinNotional)) {
              skippedByMinNotional = payload.summary.skippedByMinNotional.filter(
                (s): s is string => typeof s === 'string',
              );
            }
            break;
          }
        } catch {
          /* 忽略非 JSON */
        }
      }
      if (skippedByMinNotional.length === 0 && equityUsd * minNotionalEquityRatio < 100) {
        skippedByMinNotional = ['BTCUSDT'];
      }
    }

    const volScale = persisted.regimeSnapshot?.volScale ?? 1;
    const brakeScale = persisted.drawdownState?.brakeScale ?? 1;
    const aiRiskMult = aiOverlayActive && aiSnap ? aiSnap.portfolioRiskMultiplier : 1;
    const rawRiskScale = volScale * brakeScale * aiRiskMult;
    const effectiveRiskScale =
      Number.isFinite(rawRiskScale) && rawRiskScale > 0 ? rawRiskScale : 1;

    // V5 Dual-Pod 分舱缩放对齐（对齐 portfolioRisk.ts::computeDualPodPortfolioRiskScaling）：
    // - 方向舱 Trend 乘以 dirVolScale * dirDdScale * portCapScale * crisisBetaClampScale * aiRiskMult；
    // - 中性舱 Carry/CSMOM/FlowAttn 乘以 neutVolScale * neutDdScale * portCapScale * aiRiskMult（不受危机 Beta 钳制反填）；
    // - 存量 v1/v2 无 Dual-Pod 字段时严格保持 legacy effectiveRiskScale 逐位一致。
    const snapForPod = persisted.regimeSnapshot;
    const hasDualPodSnapshot =
      v5Active &&
      snapForPod !== null &&
      (snapForPod.dirVolScale !== undefined ||
        snapForPod.neutVolScale !== undefined ||
        snapForPod.crisisBetaClampActive !== undefined ||
        snapForPod.crisisBetaClampScale !== undefined);

    const evalLinearDdBrake = (
      ddPct: number,
      startPct: number,
      endPct: number,
      floorScale: number,
    ): number => {
      const safeFloor = Math.max(0.1, Math.min(1, Number.isFinite(floorScale) ? floorScale : 0.55));
      if (ddPct <= startPct) return 1;
      const span = Math.max(1, endPct - startPct);
      const frac = Math.min(1, (ddPct - startPct) / span);
      return 1 - frac * (1 - safeFloor);
    };

    let dirEffectiveRiskScale = effectiveRiskScale;
    let neutEffectiveRiskScale = effectiveRiskScale;
    if (hasDualPodSnapshot && snapForPod) {
      const hasNeutVol =
        typeof snapForPod.neutVolScale === 'number' &&
        Number.isFinite(snapForPod.neutVolScale) &&
        snapForPod.neutVolScale > 0;
      const neutVolRaw = hasNeutVol ? snapForPod.neutVolScale! : volScale;
      const dirVolRaw =
        typeof snapForPod.dirVolScale === 'number' &&
        Number.isFinite(snapForPod.dirVolScale) &&
        snapForPod.dirVolScale >= 0
          ? snapForPod.dirVolScale
          : volScale;
      // portfolioRisk.ts 中 volScale = neutVolScale * portCapScale (portCapScale <= 1)
      const portCapScale =
        hasNeutVol && Number.isFinite(volScale) && volScale > 0
          ? Math.min(1, Math.max(0.1, volScale / snapForPod.neutVolScale!))
          : 1;
      const crisisActive =
        snapForPod.crisisBetaClampActive === true || persisted.crisisClampActive === true;
      const crisisScale =
        crisisActive &&
        typeof snapForPod.crisisBetaClampScale === 'number' &&
        Number.isFinite(snapForPod.crisisBetaClampScale) &&
        snapForPod.crisisBetaClampScale > 0
          ? Math.min(1, snapForPod.crisisBetaClampScale)
          : 1;

      let dirDdScale = brakeScale;
      let neutDdScale = brakeScale;
      if (persisted.drawdownState !== null) {
        const ddPct = persisted.drawdownState.currentDrawdownPct;
        const expectedPortDd = evalLinearDdBrake(
          ddPct,
          spec.ddBrakeStartPct,
          spec.ddBrakeEndPct,
          spec.ddBrakeFloor,
        );
        if (ddPct > spec.ddBrakeStartPct && Math.abs(expectedPortDd - brakeScale) <= 0.05) {
          dirDdScale = evalLinearDdBrake(
            ddPct,
            spec.ddBrakeStartPct,
            spec.ddBrakeEndPct,
            spec.ddBrakeDirFloor,
          );
          neutDdScale = evalLinearDdBrake(
            ddPct,
            spec.ddBrakeStartPct,
            spec.ddBrakeEndPct,
            spec.ddBrakeNeutFloor,
          );
        }
      }

      const rawDirScale = dirVolRaw * dirDdScale * portCapScale * crisisScale * aiRiskMult;
      const rawNeutScale = neutVolRaw * neutDdScale * portCapScale * aiRiskMult;
      if (Number.isFinite(rawDirScale) && rawDirScale >= 0) {
        dirEffectiveRiskScale = rawDirScale;
      }
      if (Number.isFinite(rawNeutScale) && rawNeutScale > 0) {
        neutEffectiveRiskScale = rawNeutScale;
      }
    }

    const posBySym = new Map(localPositions.map((p) => [p.symbol, p]));
    const persistedScaled = persisted.scaledSleeves ?? null;
    const hasPersistedScaledSleeves = persistedScaled !== null;
    const persistedFinalTargets = persisted.finalTargetWeights ?? {};
    const hasPersistedFinalTargets =
      hasPersistedScaledSleeves && Object.keys(persistedFinalTargets).length > 0;

    const allSyms = new Set<string>(
      hasPersistedScaledSleeves
        ? [
            ...Object.keys(persistedScaled.trend),
            ...Object.keys(persistedScaled.carry),
            ...Object.keys(persistedScaled.csmom),
            ...(v5Active ? Object.keys(persistedScaled.flowAttn) : []),
            ...Object.keys(persistedFinalTargets),
            ...posBySym.keys(),
            ...aiAdjBySym.keys(),
          ]
        : [
            ...Object.keys(persisted.cachedTrendWeights),
            ...Object.keys(persisted.cachedCarryWeights),
            ...Object.keys(persisted.cachedCsmomWeights),
            ...(v5Active ? Object.keys(persisted.cachedFlowAttnWeights) : []),
            ...posBySym.keys(),
          ],
    );

    // 优先 1:1 复用 stateStore 持久化的同源 scaledSleeves / finalTargetWeights（彻底消除 v5.1 高杠杆档目标权重失真）；
    // 仅旧历史库缺失持久化快照时回落旧 Dual-Pod / V4.5 公式以保持向后兼容。
    const rawEntries: Array<{
      symbol: string;
      trendC: number;
      carryC: number;
      csmomC: number;
      flowAttnC: number;
      scaledW: number;
    }> = [];
    let trendNetWeight = 0;
    let trendGrossWeight = 0;
    let carryNetWeight = 0;
    let carryGrossWeight = 0;
    let csmomNetWeight = 0;
    let csmomGrossWeight = 0;
    let flowAttnNetWeight = 0;
    let flowAttnGrossWeight = 0;
    let trendLongCount = 0;
    let trendShortCount = 0;
    let carryLongCount = 0;
    let carryShortCount = 0;
    let csmomLongCount = 0;
    let csmomShortCount = 0;
    let flowAttnLongCount = 0;
    let flowAttnShortCount = 0;
    let fullyOffsetSavedUsd = 0;

    for (const sym of allSyms) {
      const normSym = normalizeSymbol(sym) || sym;
      const symAdj = aiAdjBySym.get(normSym);
      let trendC: number;
      let carryC: number;
      let csmomC: number;
      let flowAttnC: number;
      if (hasPersistedScaledSleeves) {
        trendC = persistedScaled.trend[sym] ?? 0;
        carryC = persistedScaled.carry[sym] ?? 0;
        csmomC = persistedScaled.csmom[sym] ?? 0;
        flowAttnC = v5Active ? (persistedScaled.flowAttn[sym] ?? 0) : 0;
      } else {
        const symMult = symAdj ? symAdj.multiplier : 1;
        const tRaw = (persisted.cachedTrendWeights[sym] ?? 0) * symMult;
        const cRaw = (persisted.cachedCarryWeights[sym] ?? 0) * symMult;
        const mRaw = (persisted.cachedCsmomWeights[sym] ?? 0) * symMult;
        const fRaw = v5Active ? (persisted.cachedFlowAttnWeights[sym] ?? 0) * symMult : 0;
        trendC = tRaw * spec.ctaScale * dirEffectiveRiskScale;
        carryC = cRaw * spec.carryScale * neutEffectiveRiskScale;
        csmomC = mRaw * spec.csmomScale * neutEffectiveRiskScale;
        flowAttnC = v5Active ? fRaw * spec.flowAttnScale * neutEffectiveRiskScale : 0;
      }

      trendNetWeight += trendC;
      trendGrossWeight += Math.abs(trendC);
      if (trendC > 0.005) trendLongCount += 1;
      else if (trendC < -0.005) trendShortCount += 1;

      carryNetWeight += carryC;
      carryGrossWeight += Math.abs(carryC);
      if (carryC > 0.005) carryLongCount += 1;
      else if (carryC < -0.005) carryShortCount += 1;

      csmomNetWeight += csmomC;
      csmomGrossWeight += Math.abs(csmomC);
      if (csmomC > 0.005) csmomLongCount += 1;
      else if (csmomC < -0.005) csmomShortCount += 1;

      if (v5Active) {
        flowAttnNetWeight += flowAttnC;
        flowAttnGrossWeight += Math.abs(flowAttnC);
        if (flowAttnC > 0.005) flowAttnLongCount += 1;
        else if (flowAttnC < -0.005) flowAttnShortCount += 1;
      }

      const scaledW = trendC + carryC + csmomC + flowAttnC;
      const persistedFinalW = hasPersistedFinalTargets ? (persistedFinalTargets[sym] ?? 0) : scaledW;
      if (
        Math.abs(scaledW) < 0.005 &&
        Math.abs(persistedFinalW) < 0.005 &&
        !posBySym.has(sym) &&
        !symAdj
      ) {
        const sumAbs =
          Math.abs(trendC) + Math.abs(carryC) + Math.abs(csmomC) + Math.abs(flowAttnC);
        if (sumAbs > Math.abs(scaledW)) {
          fullyOffsetSavedUsd += (sumAbs - Math.abs(scaledW)) * equityUsd;
        }
        continue;
      }
      rawEntries.push({ symbol: sym, trendC, carryC, csmomC, flowAttnC, scaledW });
    }

    const rawGross = rawEntries.reduce((s, x) => s + Math.abs(x.scaledW), 0);
    const grossScale = hasPersistedFinalTargets
      ? 1
      : rawGross > spec.maxGrossLeverage && rawGross > 0
        ? spec.maxGrossLeverage / rawGross
        : 1;

    let longNotionalUsd = 0;
    let shortNotionalUsd = 0;
    let targetCount = 0;
    let pickedOffsetSavedUsd = 0;

    const allocations: V4AllocationOverviewItem[] = rawEntries
      .map((entry) => {
        const tFinal = entry.trendC * grossScale;
        const cFinal = entry.carryC * grossScale;
        const mFinal = entry.csmomC * grossScale;
        const fFinal = entry.flowAttnC * grossScale;
        const scaledAfterGross = entry.scaledW * grossScale;
        const hitSingleCap = Math.abs(scaledAfterGross) > spec.maxSingleWeight + 1e-4;
        const netW = hasPersistedFinalTargets
          ? (persistedFinalTargets[entry.symbol] ?? 0)
          : Math.sign(scaledAfterGross) * Math.min(Math.abs(scaledAfterGross), spec.maxSingleWeight);
        const targetNotionalUsd = netW * equityUsd;
        if (Math.abs(netW) >= 0.01) targetCount += 1;

        const sumAbs =
          Math.abs(tFinal) + Math.abs(cFinal) + Math.abs(mFinal) + Math.abs(fFinal);
        const netOffsetSavedUsd = Math.max(0, (sumAbs - Math.abs(scaledAfterGross)) * equityUsd);
        pickedOffsetSavedUsd += netOffsetSavedUsd;

        const pos = posBySym.get(entry.symbol);
        const livePx = pulse.getFreshPrice(entry.symbol, 300_000) ?? pos?.entry_price ?? 0;
        const currentNotionalUsd = pos
          ? (pos.side === 'long' ? 1 : -1) * pos.quantity * (livePx > 0 ? livePx : pos.entry_price)
          : 0;
        if (currentNotionalUsd > 0) longNotionalUsd += currentNotionalUsd;
        else if (currentNotionalUsd < 0) shortNotionalUsd += Math.abs(currentNotionalUsd);

        const unrealizedPnlUsd = pos
          ? (pos.side === 'long' ? 1 : -1) *
            ((livePx > 0 ? livePx : pos.entry_price) - pos.entry_price) *
            pos.quantity
          : 0;
        const marginUsedUsd = pos ? pos.margin_used : 0;
        const denom = Math.max(Math.abs(targetNotionalUsd), 1);
        const driftRatio = Math.abs(currentNotionalUsd - targetNotionalUsd) / denom;
        const inDeadband =
          pos !== undefined &&
          Math.abs(targetNotionalUsd) > 0 &&
          Math.sign(currentNotionalUsd) === Math.sign(targetNotionalUsd) &&
          driftRatio <= spec.deadbandRatio;

        const activeSleeves: V4SleeveId[] = [];
        if (Math.abs(cFinal) >= 0.005) activeSleeves.push('carry');
        if (Math.abs(tFinal) >= 0.005) activeSleeves.push('trend');
        if (Math.abs(mFinal) >= 0.005) activeSleeves.push('csmom');
        if (v5Active && Math.abs(fFinal) >= 0.005) activeSleeves.push('flow_attn');

        let source: V4SleeveSource = 'untracked';
        if (activeSleeves.length >= 3) {
          source = 'multi';
        } else if (activeSleeves.length === 2) {
          source =
            activeSleeves.includes('trend') && activeSleeves.includes('carry') ? 'both' : 'multi';
        } else if (activeSleeves.length === 1) {
          source = activeSleeves[0]!;
        }

        const normSym = normalizeSymbol(entry.symbol) || entry.symbol;
        const symAccrued = openFunding?.bySymbol.get(normSym);
        const symAiAdj = aiAdjBySym.get(normSym);
        const stopLossPct =
          pos && pos.stop_loss !== null && pos.stop_loss > 0 && pos.entry_price > 0
            ? Number(((Math.abs(pos.entry_price - pos.stop_loss) / pos.entry_price) * 100).toFixed(1))
            : spec.catastropheStopPct;

        let riskCapNote: string | null = null;
        if (hasPersistedFinalTargets) {
          if (Math.abs(netW) >= spec.maxSingleWeight - 1e-4 && hitSingleCap) {
            riskCapNote = `已触达单币 ${Math.round(spec.maxSingleWeight * 100)}% 上限`;
          } else if (Math.abs(entry.scaledW) >= 0.005 && Math.abs(netW) < 1e-4) {
            riskCapNote = '受持仓槽位 / 最小下单额或 AI 否决截断';
          } else if (
            Math.abs(entry.scaledW) > 0.01 &&
            Math.abs(netW) < Math.abs(entry.scaledW) * 0.95
          ) {
            riskCapNote = `受总杠杆 ${spec.maxGrossLeverage}x / 保证金守恒等比缩放`;
          }
        } else {
          riskCapNote = hitSingleCap
            ? `已触达单币 ${Math.round(spec.maxSingleWeight * 100)}% 上限`
            : grossScale < 0.999
              ? `受总杠杆 ${spec.maxGrossLeverage}x 上限等比缩放`
              : null;
        }

        return {
          symbol: entry.symbol,
          source,
          trendContribution: Number(tFinal.toFixed(4)),
          carryContribution: Number(cFinal.toFixed(4)),
          csmomContribution: Number(mFinal.toFixed(4)),
          ...(v5Active ? { flowAttnContribution: Number(fFinal.toFixed(4)) } : {}),
          activeSleeves,
          netOffsetSavedUsd: Number(netOffsetSavedUsd.toFixed(2)),
          ...(typeof symAccrued === 'number' && Number.isFinite(symAccrued)
            ? { accruedFundingUsd: Number(symAccrued.toFixed(4)) }
            : {}),
          riskCapNote,
          ...(symAiAdj ? { aiAction: symAiAdj.action, aiReason: symAiAdj.reason } : {}),
          stopLossPct,
          netWeight: Number(netW.toFixed(4)),
          targetNotionalUsd: Number(targetNotionalUsd.toFixed(2)),
          currentNotionalUsd: Number(currentNotionalUsd.toFixed(2)),
          driftRatio: Number(driftRatio.toFixed(4)),
          inDeadband,
          marginUsedUsd: Number(marginUsedUsd.toFixed(2)),
          unrealizedPnlUsd: Number(unrealizedPnlUsd.toFixed(4)),
        };
      })
      .filter(
        (item) =>
          Math.abs(item.netWeight) >= 0.005 ||
          Math.abs(item.currentNotionalUsd) > 0 ||
          Boolean(item.aiAction),
      )
      .sort(
        (a, b) =>
          Math.abs(b.currentNotionalUsd || b.targetNotionalUsd) -
          Math.abs(a.currentNotionalUsd || a.targetNotionalUsd),
      );

    const positionDeviations: V4PositionDeviationItem[] = allocations
      .map((item) => {
        const deviationUsd = Number((item.currentNotionalUsd - item.targetNotionalUsd).toFixed(2));
        const absDeviationUsd = Number(Math.abs(deviationUsd).toFixed(2));
        const deviationPct = Number((item.driftRatio * 100).toFixed(1));
        const hasTarget = Math.abs(item.targetNotionalUsd) >= 0.01;
        const hasCurrent = Math.abs(item.currentNotionalUsd) >= 0.01;
        let status: V4PositionDeviationItem['status'];
        if (!hasTarget && hasCurrent) {
          status = 'extra';
        } else if (hasTarget && !hasCurrent) {
          status = 'missing';
        } else if (
          item.driftRatio <= 0.03 &&
          Math.sign(item.currentNotionalUsd) === Math.sign(item.targetNotionalUsd)
        ) {
          status = 'aligned';
        } else if (item.inDeadband) {
          status = 'deadband';
        } else if (
          Math.sign(item.currentNotionalUsd) === Math.sign(item.targetNotionalUsd)
        ) {
          status =
            Math.abs(item.currentNotionalUsd) > Math.abs(item.targetNotionalUsd)
              ? 'overweight'
              : 'underweight';
        } else {
          status = item.targetNotionalUsd > 0 ? 'underweight' : 'overweight';
        }
        return {
          symbol: item.symbol,
          source: item.source,
          targetNotionalUsd: item.targetNotionalUsd,
          currentNotionalUsd: item.currentNotionalUsd,
          deviationUsd,
          absDeviationUsd,
          deviationPct,
          inDeadband: item.inDeadband,
          status,
        };
      })
      .sort((a, b) => b.absDeviationUsd - a.absDeviationUsd);

    const grossNotional = longNotionalUsd + shortNotionalUsd;
    const netNotional = longNotionalUsd - shortNotionalUsd;
    const netOffsetTotalUsd = Number((fullyOffsetSavedUsd + pickedOffsetSavedUsd).toFixed(2));

    const regimeSnap = persisted.regimeSnapshot;
    const ddState = persisted.drawdownState;
    const regimeOverview: V4RegimeOverview | undefined =
      regimeSnap || ddState
        ? {
            regime: regimeSnap?.regime ?? 'balanced_growth',
            regimeLabel: regimeSnap?.regimeLabel || '均衡复合增长',
            postureSummary:
              regimeSnap?.postureSummary ||
              (v5Active
                ? `量化组合四引擎（${PORTFOLIO_QUANT_ENGINE_VERSION}）Dual-Pod 分舱控波就绪，按目标波动稳步复利`
                : '资金费套利 2.0、宏观趋势 2.0 与 5d 跨截面动量三引擎就绪，按事前目标波动稳步复利'),
            riskScale: Number(effectiveRiskScale.toFixed(3)),
            realizedVolPct: regimeSnap?.realizedVolPct ?? null,
            targetVolPct: regimeSnap?.targetVolPct ?? Number((spec.targetPortAnnVol * 100).toFixed(1)),
            volScale: Number((regimeSnap?.volScale ?? 1).toFixed(3)),
            currentDrawdownPct: ddState?.currentDrawdownPct ?? 0,
            drawdownBrakeState: ddState?.brakeState ?? 'normal',
            drawdownBrakeScale: Number((ddState?.brakeScale ?? 1).toFixed(3)),
            drawdownBrakeLabel: ddState?.brakeLabel || '正常 100%',
            netBetaToBtc: regimeSnap?.netBetaToBtc ?? null,
            ...(regimeSnap?.dirVolScale !== undefined && regimeSnap.dirVolScale !== null
              ? { dirVolScale: Number(regimeSnap.dirVolScale.toFixed(3)) }
              : {}),
            ...(regimeSnap?.neutVolScale !== undefined && regimeSnap.neutVolScale !== null
              ? { neutVolScale: Number(regimeSnap.neutVolScale.toFixed(3)) }
              : {}),
            ...(regimeSnap?.crisisBetaClampActive !== undefined || persisted.crisisClampActive
              ? {
                  crisisBetaClampActive:
                    regimeSnap?.crisisBetaClampActive ?? persisted.crisisClampActive,
                }
              : {}),
            ...(regimeSnap?.crisisBetaClampScale !== undefined &&
            regimeSnap.crisisBetaClampScale !== null
              ? { crisisBetaClampScale: Number(regimeSnap.crisisBetaClampScale.toFixed(3)) }
              : {}),
            ...(regimeSnap?.corr72h !== undefined ? { corr72h: regimeSnap.corr72h } : {}),
          }
        : undefined;

    const totalScale = Math.max(
      1e-6,
      spec.carryScale + spec.ctaScale + spec.csmomScale + (v5Active ? spec.flowAttnScale : 0),
    );
    const normalizeBudgetShares = (raw: {
      carry: number;
      trend: number;
      csmom: number;
      flow_attn: number;
    }): V4EffectiveBudgetShares | null => {
      const c = Math.max(0, Number.isFinite(raw.carry) ? raw.carry : 0);
      const t = Math.max(0, Number.isFinite(raw.trend) ? raw.trend : 0);
      const m = Math.max(0, Number.isFinite(raw.csmom) ? raw.csmom : 0);
      const f = v5Active ? Math.max(0, Number.isFinite(raw.flow_attn) ? raw.flow_attn : 0) : 0;
      const sum = c + t + m + f;
      if (!(sum > 1e-6)) return null;
      return {
        carry: Number((c / sum).toFixed(4)),
        trend: Number((t / sum).toFixed(4)),
        csmom: Number((m / sum).toFixed(4)),
        flow_attn: Number((f / sum).toFixed(4)),
      };
    };

    const persistedBudgetRaw = persisted.effectiveBudgetShares
      ? normalizeBudgetShares({
          carry: persisted.effectiveBudgetShares.carry,
          trend: persisted.effectiveBudgetShares.trend,
          csmom: persisted.effectiveBudgetShares.csmom,
          flow_attn: persisted.effectiveBudgetShares.flowAttn,
        })
      : null;
    const derivedFromScaledBudget =
      !persistedBudgetRaw && persistedScaled
        ? (() => {
            const computed = computeEffectiveBudgetSharesFromScaledSleeves(persistedScaled);
            return normalizeBudgetShares({
              carry: computed.carry,
              trend: computed.trend,
              csmom: computed.csmom,
              flow_attn: computed.flowAttn,
            });
          })()
        : null;
    const fallbackBudgetShares: V4EffectiveBudgetShares =
      persistedBudgetRaw ??
      derivedFromScaledBudget ??
      (v5Active
        ? normalizeBudgetShares({
            carry: carryGrossWeight,
            trend: trendGrossWeight,
            csmom: csmomGrossWeight,
            flow_attn: flowAttnGrossWeight,
          }) ??
          (() => {
            const dirB = spec.ctaScale > 0 ? spec.dirVolCapShare : 0;
            const neutB = spec.neutTargetMult;
            const nCarry = spec.carryScale > 0 ? spec.neutBudgetShares.carry : 0;
            const nCsmom = spec.csmomScale > 0 ? spec.neutBudgetShares.csmom : 0;
            const nFlow = spec.flowAttnScale > 0 ? spec.neutBudgetShares.flowAttn : 0;
            const nSum = Math.max(1e-6, nCarry + nCsmom + nFlow);
            return (
              normalizeBudgetShares({
                carry: neutB * (nCarry / nSum),
                trend: dirB,
                csmom: neutB * (nCsmom / nSum),
                flow_attn: neutB * (nFlow / nSum),
              }) ?? {
                carry: Number((spec.carryScale / totalScale).toFixed(4)),
                trend: Number((spec.ctaScale / totalScale).toFixed(4)),
                csmom: Number((spec.csmomScale / totalScale).toFixed(4)),
                flow_attn: Number((spec.flowAttnScale / totalScale).toFixed(4)),
              }
            );
          })()
        : {
            carry: Number((spec.carryScale / totalScale).toFixed(4)),
            trend: Number((spec.ctaScale / totalScale).toFixed(4)),
            csmom: Number((spec.csmomScale / totalScale).toFixed(4)),
            flow_attn: 0,
          });

    const persistedScales = persisted.sleeveEffectiveScales ?? null;
    const carryEffScale = persistedScales
      ? Number(persistedScales.carry.toFixed(3))
      : Number((spec.carryScale * neutEffectiveRiskScale).toFixed(3));
    const trendEffScale = persistedScales
      ? Number(persistedScales.trend.toFixed(3))
      : Number((spec.ctaScale * dirEffectiveRiskScale).toFixed(3));
    const csmomEffScale = persistedScales
      ? Number(persistedScales.csmom.toFixed(3))
      : Number((spec.csmomScale * neutEffectiveRiskScale).toFixed(3));
    const flowAttnEffScale = persistedScales
      ? Number(persistedScales.flowAttn.toFixed(3))
      : Number((spec.flowAttnScale * neutEffectiveRiskScale).toFixed(3));

    const sleeves: V4SleeveOverviewItem[] = [
      {
        id: 'carry',
        label: v5Active ? '资金费套利 3.0' : '资金费套利 2.0',
        shortLabel: '资金费',
        enabled: spec.carryScale > 0,
        budgetShare: fallbackBudgetShares.carry,
        effectiveScale: carryEffScale,
        grossWeight: Number((carryGrossWeight * grossScale).toFixed(4)),
        netWeight: Number((carryNetWeight * grossScale).toFixed(4)),
        longCount: carryLongCount || persisted.heldCarryLongs.length,
        shortCount: carryShortCount || persisted.heldCarryShorts.length,
        rebalanceHours: spec.carryRebalanceHours,
        lastRebalanceMs: persisted.lastCarryRebalanceMs,
        nextRebalanceMs:
          persisted.lastCarryRebalanceMs > 0
            ? persisted.lastCarryRebalanceMs + spec.carryRebalanceHours * 3_600_000
            : 0,
        filterNote: v5Active
          ? '24h 重叠分批 · 资金费夏普 · 防崩盘/死猫跳'
          : '30d 成熟度 · 7d 中位量 · 防崩盘/死猫跳',
      },
      {
        id: 'trend',
        label: v5Active ? '宏观趋势 3.0' : '宏观趋势 2.0',
        shortLabel: '趋势',
        enabled: spec.ctaScale > 0,
        budgetShare: fallbackBudgetShares.trend,
        effectiveScale: trendEffScale,
        grossWeight: Number((trendGrossWeight * grossScale).toFixed(4)),
        netWeight: Number((trendNetWeight * grossScale).toFixed(4)),
        longCount: trendLongCount,
        shortCount: trendShortCount,
        rebalanceHours: spec.trendRebalanceHours,
        lastRebalanceMs: persisted.lastTrendRebalanceMs,
        nextRebalanceMs:
          persisted.lastTrendRebalanceMs > 0
            ? persisted.lastTrendRebalanceMs + spec.trendRebalanceHours * 3_600_000
            : 0,
        filterNote: v5Active
          ? 'Top-12 高流主流 · 连续 EWMAC/Donchian + BTC 先验'
          : 'Top-12 高流主流 · 连续 EWMAC + Donchian',
      },
      {
        id: 'csmom',
        label: '5日横截面动量',
        shortLabel: '动量',
        enabled: spec.csmomScale > 0,
        budgetShare: fallbackBudgetShares.csmom,
        effectiveScale: csmomEffScale,
        grossWeight: Number((csmomGrossWeight * grossScale).toFixed(4)),
        netWeight: Number((csmomNetWeight * grossScale).toFixed(4)),
        longCount: csmomLongCount || persisted.heldCsmomLongs.length,
        shortCount: csmomShortCount || persisted.heldCsmomShorts.length,
        rebalanceHours: spec.csmomRebalanceHours,
        lastRebalanceMs: persisted.lastCsmomRebalanceMs,
        nextRebalanceMs:
          persisted.lastCsmomRebalanceMs > 0
            ? persisted.lastCsmomRebalanceMs + spec.csmomRebalanceHours * 3_600_000
            : 0,
        filterNote: '30d 成熟度 · 7d 中位量 · 2.5K 迟滞轮动',
      },
      ...(v5Active
        ? [
            {
              id: 'flow_attn' as const,
              label: '资金流突破',
              shortLabel: '资金流',
              enabled: spec.flowAttnScale > 0,
              budgetShare: fallbackBudgetShares.flow_attn,
              effectiveScale: flowAttnEffScale,
              grossWeight: Number((flowAttnGrossWeight * grossScale).toFixed(4)),
              netWeight: Number((flowAttnNetWeight * grossScale).toFixed(4)),
              longCount: flowAttnLongCount || persisted.heldTbfaLongs.length,
              shortCount: flowAttnShortCount || persisted.heldTbfaShorts.length,
              rebalanceHours: spec.flowAttnRebalanceHours,
              lastRebalanceMs: persisted.lastFlowAttnRebalanceMs,
              nextRebalanceMs:
                persisted.lastFlowAttnRebalanceMs > 0
                  ? persisted.lastFlowAttnRebalanceMs + spec.flowAttnRebalanceHours * 3_600_000
                  : 0,
              filterNote: 'TBFA 买流加速 + 零 Beta 放量突破',
            },
          ]
        : []),
    ];

    const attrState = persisted.sleeveAttribution;
    const attrActiveDays = Math.max(1, attrState?.dailyBuckets.length ?? 0);
    const sleeveAttrDefs: Array<{
      sleeveId: V4SleeveId;
      storeKey: 'carry' | 'trend' | 'csmom' | 'flowAttn';
      label: string;
    }> = [
      { sleeveId: 'carry', storeKey: 'carry', label: v5Active ? '资金费套利 3.0' : '资金费套利 2.0' },
      { sleeveId: 'trend', storeKey: 'trend', label: v5Active ? '宏观趋势 3.0' : '宏观趋势 2.0' },
      { sleeveId: 'csmom', storeKey: 'csmom', label: '5日横截面动量' },
      ...(v5Active
        ? [{ sleeveId: 'flow_attn' as const, storeKey: 'flowAttn' as const, label: '资金流突破' }]
        : []),
    ];
    const sleeveAttribution: V4SleeveAttributionItem[] = sleeveAttrDefs.map((def) => {
      const bucket = attrState?.sleeves[def.storeKey];
      const gross = bucket?.realizedPnlUsd ?? 0;
      const fundingPnl = bucket?.fundingPnlUsd ?? 0;
      const fee = bucket?.feeUsd ?? 0;
      const net = bucket?.netPnlUsd ?? 0;
      const turnover = bucket?.turnoverUsd ?? 0;
      const tradeCount = bucket?.tradeCount ?? 0;
      const feeToGrossPct =
        Math.abs(gross) > 1e-6 ? Number(((fee / Math.abs(gross)) * 100).toFixed(1)) : null;
      const dailyTurnoverRatio =
        equityUsd > 0 && turnover > 0
          ? Number((turnover / attrActiveDays / equityUsd).toFixed(3))
          : 0;
      return {
        sleeveId: def.sleeveId,
        label: def.label,
        realizedGrossPnlUsd: Number(gross.toFixed(4)),
        realizedNetPnlUsd: Number(net.toFixed(4)),
        fundingPnlUsd: Number(fundingPnl.toFixed(4)),
        feeUsd: Number(fee.toFixed(4)),
        feeToGrossPct,
        turnoverUsd: Number(turnover.toFixed(2)),
        dailyTurnoverRatio,
        tradeCount,
        windowDays: attrState?.windowDays ?? 30,
      };
    });

    const aiHistory: V4AiHistoryEntry[] = (persisted.aiHistory ?? [])
      .slice(-30)
      .reverse()
      .map((item) => ({
        evaluatedAtMs: item.evaluatedAtMs,
        ...(item.evaluatedAtMs > 0
          ? { evaluatedAt: new Date(item.evaluatedAtMs).toISOString() }
          : {}),
        status: item.status,
        eventTriggered: item.mode === 'event_defense' || item.status === 'event_defense',
        portfolioRiskMultiplier: item.portfolioRiskMultiplier,
        marketRegimeVerdict: item.marketRegimeVerdict,
        summary: item.summary,
        vetoCount: item.vetoCount,
        cutCount: item.cutCount,
        boostCount: item.boostCount,
        adjustments: item.adjustments,
        latencyMs: item.latencyMs,
        promptTokens: item.promptTokens,
        completionTokens: item.completionTokens,
      }));

    const realizedFundingUsd = Number((stats.totalFunding ?? 0).toFixed(4));
    const roundedOpenFundingUsd = Number(openAccruedFundingUsd.toFixed(4));
    const cachedFundingRates = getCachedV4FundingRates(exchangeKey);
    const openPositionsWithNotional = localPositions.map((p) => {
      const livePx = pulse.getFreshPrice(p.symbol, 300_000) ?? p.entry_price;
      return {
        symbol: p.symbol,
        side: p.side,
        quantity: p.quantity,
        entry_price: p.entry_price,
        opened_at: p.opened_at,
        notional: p.quantity * (livePx > 0 ? livePx : p.entry_price),
      };
    });
    const estimatedDailyFundingUsd = Number(
      estimateDailyFundingUsd(openPositionsWithNotional, cachedFundingRates).toFixed(4),
    );
    const estimatedAnnualizedCarryPct =
      equityUsd > 0 ? Number((((estimatedDailyFundingUsd * 365) / equityUsd) * 100).toFixed(2)) : 0;

    const fundingOverview: V4FundingOverview = {
      openAccruedFundingUsd: roundedOpenFundingUsd,
      realizedFundingUsd,
      totalNetFundingUsd: Number((roundedOpenFundingUsd + realizedFundingUsd).toFixed(4)),
      estimatedDailyFundingUsd,
      estimatedAnnualizedCarryPct,
      source: openFunding ? openFunding.source : 'exact_history',
      settlementMode: paper ? 'paper_accrual' : 'live_wallet',
    };

    const exec = persisted.executionStats;
    const totalMakerTakerNotional = exec.makerNotionalUsd + exec.takerNotionalUsd;
    const makerEligibleOrders = exec.makerFills + exec.makerPartialFills + exec.takerFallbacks;
    const makerFillRatePct =
      totalMakerTakerNotional > 0
        ? Number(((exec.makerNotionalUsd / totalMakerTakerNotional) * 100).toFixed(1))
        : makerEligibleOrders > 0
          ? Number((((exec.makerFills + exec.makerPartialFills) / makerEligibleOrders) * 100).toFixed(1))
          : exec.lastRebalanceMakerPct;

    const executionOverview: V4ExecutionOverview = {
      makerFirstEnabled: spec.makerFirstEnabled,
      totalOrders: exec.totalOrders,
      makerFills: exec.makerFills + exec.makerPartialFills,
      takerFallbacks: exec.takerFallbacks,
      makerFillRatePct,
      estimatedFeeSavedUsd: Number(exec.estimatedFeeSavedUsd.toFixed(4)),
      lastRebalanceMakerPct: exec.lastRebalanceMakerPct,
    };

    const executionBreakdown: V4ExecutionBreakdown & { skippedOpenCount?: number } = {
      urgentMarketOrders: exec.urgentMarketOrders,
      urgentMarketNotionalUsd: Number(
        (exec.urgentMarketNotionalUsd ?? persisted.urgentMarketNotionalUsd ?? 0).toFixed(2),
      ),
      driftCappedCount: exec.driftCappedCount ?? 0,
      skippedOpenCount: exec.skippedOpenCount ?? 0,
      partialFillCount: exec.makerPartialFills,
      makerFullCount: exec.makerFills,
      takerFallbackCount: exec.takerFallbacks,
      makerNotionalUsd: Number(exec.makerNotionalUsd.toFixed(2)),
      takerNotionalUsd: Number(exec.takerNotionalUsd.toFixed(2)),
    };

    const overview: V4PortfolioOverview = {
      traderId: trader.id,
      profileId: spec.id,
      profileLabel: spec.label,
      maxGrossLeverage: spec.maxGrossLeverage,
      ctaScale: spec.ctaScale,
      carryScale: spec.carryScale,
      csmomScale: spec.csmomScale,
      ...(v5Active ? { flowAttnScale: spec.flowAttnScale } : {}),
      maxSingleWeight: spec.maxSingleWeight,
      catastropheStopPct: spec.catastropheStopPct,
      deadbandRatio: spec.deadbandRatio,
      trendIntervalHours: spec.trendRebalanceHours,
      carryIntervalHours: spec.carryRebalanceHours,
      csmomIntervalHours: spec.csmomRebalanceHours,
      ...(v5Active ? { flowAttnIntervalHours: spec.flowAttnRebalanceHours } : {}),
      lastTrendRebalanceMs: persisted.lastTrendRebalanceMs,
      nextTrendRebalanceMs:
        persisted.lastTrendRebalanceMs > 0
          ? persisted.lastTrendRebalanceMs + spec.trendRebalanceHours * 3_600_000
          : 0,
      lastCarryRebalanceMs: persisted.lastCarryRebalanceMs,
      nextCarryRebalanceMs:
        persisted.lastCarryRebalanceMs > 0
          ? persisted.lastCarryRebalanceMs + spec.carryRebalanceHours * 3_600_000
          : 0,
      lastCsmomRebalanceMs: persisted.lastCsmomRebalanceMs,
      nextCsmomRebalanceMs:
        persisted.lastCsmomRebalanceMs > 0
          ? persisted.lastCsmomRebalanceMs + spec.csmomRebalanceHours * 3_600_000
          : 0,
      ...(v5Active
        ? {
            lastFlowAttnRebalanceMs: persisted.lastFlowAttnRebalanceMs,
            nextFlowAttnRebalanceMs:
              persisted.lastFlowAttnRebalanceMs > 0
                ? persisted.lastFlowAttnRebalanceMs + spec.flowAttnRebalanceHours * 3_600_000
                : 0,
          }
        : {}),
      capitalTier: {
        tierLabel: capitalTier.tierLabel,
        carryK: capitalTier.carryK,
        carryHoldRank: capitalTier.carryHoldRank,
        maxPositions: capitalTier.maxPositions,
        minNotionalCapUsd: Number((equityUsd * minNotionalEquityRatio).toFixed(2)),
      },
      heldCarryLongs: persisted.heldCarryLongs,
      heldCarryShorts: persisted.heldCarryShorts,
      skippedByMinNotional,
      engineVersion: v5Active ? 3 : 2,
      ...(regimeOverview ? { regime: regimeOverview } : {}),
      sleeves,
      effectiveBudgetShares: fallbackBudgetShares,
      sleeveAttribution,
      netOffsetTotalUsd,
      funding: fundingOverview,
      execution: executionOverview,
      executionBreakdown,
      ...(aiOverlayOverview ? { aiOverlay: aiOverlayOverview } : {}),
      ...(aiHistory.length > 0 || aiAssistEnabled ? { aiHistory } : {}),
      positionDeviations,
      metrics: {
        equityUsd: Number(equityUsd.toFixed(2)),
        longNotionalUsd: Number(longNotionalUsd.toFixed(2)),
        shortNotionalUsd: Number(shortNotionalUsd.toFixed(2)),
        grossLeverage: Number((grossNotional / equityUsd).toFixed(2)),
        netExposureRatio: Number((netNotional / equityUsd).toFixed(4)),
        trendNetWeight: Number((trendNetWeight * grossScale).toFixed(4)),
        trendGrossWeight: Number((trendGrossWeight * grossScale).toFixed(4)),
        carryNetWeight: Number((carryNetWeight * grossScale).toFixed(4)),
        carryGrossWeight: Number((carryGrossWeight * grossScale).toFixed(4)),
        csmomNetWeight: Number((csmomNetWeight * grossScale).toFixed(4)),
        csmomGrossWeight: Number((csmomGrossWeight * grossScale).toFixed(4)),
        ...(v5Active
          ? {
              flowAttnNetWeight: Number((flowAttnNetWeight * grossScale).toFixed(4)),
              flowAttnGrossWeight: Number((flowAttnGrossWeight * grossScale).toFixed(4)),
            }
          : {}),
        openCount: localPositions.length,
        targetCount,
      },
      allocations,
      lastUpdatedAt: persisted.lastUpdatedAt || null,
    };
    return overview;
  });

  /**
   * 订单记录，**分页**返回；响应体是 `OrderRecord[]`，**形状没有变**
   * （老客户端与 `docs/API.md` 都照旧）。
   *
   * | 参数 | 说明 |
   * |---|---|
   * | `limit` | 一页多少条。默认 100，上限 `ORDER_PAGE_MAX`（200）——**钳制不报错** |
   * | `before` | 游标：只返回 `id` 比它更小的订单。第一页不传 |
   *
   * 上限的钳制在仓储层（`clampOrderLimit`），所以这里不做验证：
   * 一个手写的 `?limit=999999` 最坏也只是拿到 200 条，而不是把整张订单表
   * 拼成响应 —— 这张表随机器人运行无限增长，正是操作者说的"一次加载上万条卡死"。
   */
  app.get('/api/traders/:id/orders', authed, async (request) => {
    const query = request.query as { limit?: string; before?: string; action?: string };
    const limit = Number(query.limit ?? ORDER_PAGE_DEFAULT);
    // `before` 是非数字/缺失时按"第一页"处理：发不出正确游标的调用方应该拿到
    // 最新的一页，而不是一个 400（与 `limit` 的钳制同一个取舍）。
    const before = Number(query.before);
    const action = isOrderActionFilter(query.action) ? query.action : 'all';
    return orderStore.list(idOf(request), limit, Number.isFinite(before) ? before : null, action);
  });

  /**
   * 跑一次确定性自检（不依赖 LLM，确保模型/网关不可用时自检照常工作）。
   */
  app.post('/api/traders/:id/selfcheck', authed, async (request, reply) => {
    const traderId = idOf(request);
    if (!traders.get(traderId)) {
      return reply.code(404).send({ error: '找不到该机器人' });
    }
    const query = request.query as { windowHours?: string };
    const parsed = Number(query.windowHours ?? 6);
    /* 钳制而不报错 —— 与其它端点同一原则。 */
    const windowHours = Number.isFinite(parsed) ? Math.min(Math.max(1, Math.trunc(parsed)), 168) : 6;

    const result = await runSelfCheck(traderId, { windowHours });
    return {
      windowHours: result.evidence.windowHours,
      deterministic: result.deterministic,
      ai: result.ai,
      evidence: result.evidence,
    };
  });

  app.get('/api/traders/:id/trades', authed, async (request) => {
    const query = request.query as { limit?: string; before?: string; beforeClosedAt?: string };
    const limit = Number(query.limit ?? TRADE_PAGE_DEFAULT);
    const before = Number(query.before);
    const traderId = idOf(request);
    const list = tradeStore.list(
      traderId,
      limit,
      Number.isFinite(before) ? before : null,
      typeof query.beforeClosedAt === 'string' && query.beforeClosedAt.length > 0
        ? query.beforeClosedAt
        : null,
    );
    const fullCloses = list.filter((t) => t.closeReason !== 'manual_partial');
    if (fullCloses.length === 0) return list;
    let minOpen = fullCloses[0]!.openedAt;
    let maxClose = fullCloses[0]!.closedAt;
    for (const t of fullCloses) {
      if (t.openedAt < minOpen) minOpen = t.openedAt;
      if (t.closedAt > maxClose) maxClose = t.closedAt;
    }
    try {
      const adds = orderStore.listScaleIns(traderId, minOpen, maxClose);
      if (adds.length === 0) return list;
      return list.map((t) => {
        if (t.closeReason === 'manual_partial') return t;
        const matched = adds
          .filter((a) => a.symbol === t.symbol && a.createdAt >= t.openedAt && a.createdAt <= t.closedAt)
          .map(({ symbol: _sym, ...rest }) => rest);
        return matched.length > 0 ? { ...t, scaleIns: matched } : t;
      });
    } catch {
      return list;
    }
  });

  /**
   * 决策记录，**分页**返回；响应体是 `DecisionRecord[]`，**形状没有变**
   * （老客户端、`docs/API.md` 与"全部记录"页都照旧）。
   *
   * | 参数 | 说明 |
   * |---|---|
   * | `limit` | 一页多少条。默认 50，上限 `DECISION_PAGE_MAX`（200）——**钳制不报错** |
   * | `before` | 游标：只返回 `id` 比它更小的记录。第一页不传 |
   *
   * 上限的钳制在仓储层（`clampDecisionLimit`），所以这里不做验证：
   * 一个手写的 `?limit=999999` 最坏也只是拿到 200 条，
   * 而不是把整个决策史（含完整提示词）一次性拼成响应。
   */
  app.get('/api/traders/:id/decisions', authed, async (request) => {
    const query = request.query as { limit?: string; before?: string };
    const limit = Number(query.limit ?? DECISION_PAGE_DEFAULT);
    // `before` 是新参数，非数字/缺失一律按"第一页"处理：发不出正确游标的调用方
    // 应该拿到最新的一页，而不是一个 400。
    const before = Number(query.before);
    const records = decisionStore.list(idOf(request), limit, Number.isFinite(before) ? before : null);
    /*
     * ⚠️ **列表绝不返回提示词全文。**
     *
     * 用户 2026-10-07 报"页面加载几十秒"。实测：`decision_records` 只有 910 行，
     * 但 `user_prompt` 一个字段就 **81.6 MB**（单条最大 283 KB）。而这一页返回
     * 30 条，每条约 90 KB → **一次列表 ≈ 2.7 MB JSON**，浏览器下载 + 解析几十秒。
     *
     * 数据库本身不慢（元数据 30 条 4ms、含全文 62ms，索引齐全）——
     * 慢的是**把不该传的东西传到了浏览器**。
     *
     * 提示词只在用户点开「提示词」标签时才需要，那时由
     * `GET /traders/:id/decisions/:recordId` 单条取（详情接口本来就有）。
     */
    return records.map((record) => {
      const hydratedLog = hydrateAdjustmentContextFromPrompt(record.userPrompt, record.executionLog);
      return { ...record, executionLog: hydratedLog, systemPrompt: '', userPrompt: '' };
    });
  });

  app.get('/api/traders/:id/decisions/:recordId', authed, async (request, reply) => {
    const traderId = idOf(request);
    const recordId = idParamOf({ id: (request.params as { recordId?: unknown }).recordId });
    const record = decisionStore.get(recordId);
    if (!record || record.traderId !== traderId) {
      return reply.code(404).send({ error: '找不到该决策记录' });
    }
    return record;
  });

  app.get('/api/traders/:id/token-billing', authed, async (request, reply) => {
    const traderId = idOf(request);
    const trader = traders.get(traderId);
    if (!trader) {
      return reply.code(404).send({ error: '找不到该机器人' });
    }
    const modelName = resolveBillingModelName(trader);
    const pricing = resolveModelTokenPricing(modelName);
    const all = decisionStore.tokenUsageStats(traderId);
    const today = decisionStore.tokenUsageStats(traderId, beijingDayStartIso());
    const allCost = pricing ? calculateTokenCost(all, pricing) : null;
    const todayCost = pricing ? calculateTokenCost(today, pricing) : null;
    const summary: TraderTokenBillingSummary = {
      traderId,
      model: modelName,
      pricing,
      totalCycles: all.totalCycles,
      meteredCycles: all.meteredCycles,
      promptTokens: all.promptTokens,
      cachedTokens: all.cachedTokens,
      completionTokens: all.completionTokens,
      reasoningTokens: all.reasoningTokens,
      totalCostUsd: allCost ? allCost.totalCostUsd : null,
      savedByCacheUsd: allCost ? allCost.savedByCacheUsd : null,
      todayCycles: today.totalCycles,
      todayPromptTokens: today.promptTokens,
      todayCachedTokens: today.cachedTokens,
      todayCompletionTokens: today.completionTokens,
      todayCostUsd: todayCost ? todayCost.totalCostUsd : null,
    };
    return summary;
  });

  app.get('/api/traders/:id/equity', authed, async (request) => {
    /*
     * ⚠️ **`limit` 必须钳成正数。**
     *
     * 原来只做了 `Number.isFinite` 兜底，于是 `?limit=-1` 会原样透传到 SQL ——
     * 而在 SQLite 里 **`LIMIT -1` 的意思是"不限行"**。`equity_snapshots`
     * 又没有保留策略（3 分钟一个周期，半年约 8.6 万行），一次请求就能把
     * 全部历史快照拉回来，压在**驱动交易循环的同一个事件循环**上。
     *
     * 上限与仓储层的窗口（`EQUITY_CURVE_WINDOW`）对齐：再多也没有消费者。
     */
    const raw = Number((request.query as { limit?: string }).limit ?? 500);
    const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 5000) : 500;
    return equityStore.list(idOf(request), limit);
  });

  app.get('/api/traders/:id/trade-quality', authed, async (request, reply) => {
    const traderId = idOf(request);
    const trader = traders.get(traderId);
    if (!trader) {
      return reply.code(404).send({ error: '找不到该机器人' });
    }
    const query = request.query as { days?: string; refresh?: string };
    const rawDays = query.days !== undefined && query.days !== '' ? Number(query.days) : null;
    const days =
      rawDays !== null && Number.isFinite(rawDays) && rawDays > 0
        ? Math.min(365, Math.trunc(rawDays))
        : null;
    const wantsRefresh = query.refresh === '1' || query.refresh === 'true';
    if (wantsRefresh && typeof deps.publicConnection.market?.klinesInRange === 'function') {
      const sinceIso =
        days !== null ? new Date(Date.now() - days * 86_400_000).toISOString() : undefined;
      await backfillTradeCounterfactuals(
        traderId,
        (symbol, startTime, endTime) =>
          deps.publicConnection.market.klinesInRange(symbol, '1h', startTime, endTime, 30),
        { maxTrades: 25, sinceIso, delayMs: 80 },
      ).catch(() => undefined);
      if (isAiNative(trader.mode)) {
        await backfillSkippedOutcomes(
          (symbol, startTime, endTime) =>
            deps.publicConnection.market.klinesInRange(symbol, '1h', startTime, endTime, 30),
          { traderId, maxItems: 25, delayMs: 80 },
        ).catch(() => undefined);
      }
    }
    return buildTradeQualityReport(traderId, { days });
  });

  /* --- ai_native trajectories, playbook & skipped-outcome counterfactuals --- */

  app.get('/api/traders/:id/ai-native/trajectories', authed, async (request, reply) => {
    const traderId = idOf(request);
    if (!traders.get(traderId)) {
      return reply.code(404).send({ error: '找不到该机器人' });
    }
    const query = request.query as {
      limit?: string;
      offset?: string;
      decisionRecordId?: string;
      includeBrief?: string;
    };
    const rawLimit = Number(query.limit ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100) : 20;
    const rawOffset = Number(query.offset ?? 0);
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.trunc(rawOffset) : 0;
    const includeBrief = query.includeBrief === '1' || query.includeBrief === 'true';
    const project = (row: AiTrajectoryView): AiTrajectoryView =>
      includeBrief ? row : { ...row, briefJson: null };

    if (query.decisionRecordId !== undefined && query.decisionRecordId !== '') {
      const drId = Number(query.decisionRecordId);
      if (!Number.isSafeInteger(drId) || drId <= 0) {
        return reply.code(400).send({ error: 'decisionRecordId 必须是正整数。' });
      }
      const match = aiTrajectories.getByDecisionRecordId(drId);
      const items = match && match.traderId === traderId ? [project(match)] : [];
      return { items, total: items.length, limit, offset: 0 };
    }

    const total = aiTrajectories.count(traderId);
    const items = aiTrajectories.list(traderId, { limit, offset }).map(project);
    return { items, total, limit, offset };
  });

  app.get('/api/traders/:id/ai-native/trajectories/export', authed, async (request, reply) => {
    const traderId = idOf(request);
    if (!traders.get(traderId)) {
      return reply.code(404).send({ error: '找不到该机器人' });
    }
    const query = request.query as { format?: string; limit?: string; since?: string };
    const rawFormat = (query.format ?? 'openai_sft').trim().toLowerCase();
    let targetFormat: TrajectoryExportFormat;
    if (rawFormat === 'openai_sft' || rawFormat === 'jsonl') {
      targetFormat = 'openai_sft';
    } else if (rawFormat === 'rl_reward') {
      targetFormat = 'rl_reward';
    } else {
      return reply
        .code(400)
        .send({ error: '不支持的导出格式，仅支持 openai_sft / rl_reward / jsonl。' });
    }

    const rawLimit = Number(query.limit ?? 1000);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), 2000)
      : 1000;

    let sinceIso: string | undefined;
    if (typeof query.since === 'string' && query.since.trim().length > 0) {
      const parsedMs = Date.parse(query.since.trim());
      if (!Number.isFinite(parsedMs)) {
        return reply.code(400).send({ error: 'since 必须是合法的 ISO 时间字符串。' });
      }
      sinceIso = new Date(parsedMs).toISOString();
    }

    const rows = aiTrajectories.listForExport(traderId, { limit, sinceIso, order: 'asc' });
    const rewardInputs = aiTrajectories.loadExportRewardInputs(traderId, sinceIso);
    const rewardMap = buildExportRewardContextMap(rows, rewardInputs);
    const ndjson = formatTrajectoriesAsJsonl(rows, rewardMap, targetFormat);

    reply.header('Content-Type', 'application/x-ndjson; charset=utf-8');
    reply.header(
      'Content-Disposition',
      `attachment; filename="trader-${traderId}-ai-native-${rawFormat}.jsonl"`,
    );
    return reply.send(ndjson.length > 0 ? `${ndjson}\n` : '');
  });

  app.get('/api/traders/:id/ai-native/playbook', authed, async (request, reply) => {
    const traderId = idOf(request);
    if (!traders.get(traderId)) {
      return reply.code(404).send({ error: '找不到该机器人' });
    }
    return {
      rules: aiPlaybookRules.list(traderId),
      maxActiveRules: PLAYBOOK_MAX_ACTIVE_RULES,
      minSampleCount: PLAYBOOK_MIN_SAMPLE_COUNT,
      maxCounterexamples: PLAYBOOK_MAX_COUNTEREXAMPLES,
    };
  });

  app.get('/api/traders/:id/ai-native/playbook/:ruleKey/revisions', authed, async (request, reply) => {
    const traderId = idOf(request);
    if (!traders.get(traderId)) {
      return reply.code(404).send({ error: '找不到该机器人' });
    }
    const ruleKey = String((request.params as { ruleKey?: string }).ruleKey ?? '').trim();
    if (!ruleKey) {
      return reply.code(400).send({ error: '缺少有效的 ruleKey。' });
    }
    return { revisions: aiPlaybookRules.listRevisions(traderId, ruleKey) };
  });

  app.patch('/api/traders/:id/ai-native/playbook/:ruleKey', authed, async (request, reply) => {
    const traderId = idOf(request);
    if (!traders.get(traderId)) {
      return reply.code(404).send({ error: '找不到该机器人' });
    }
    const ruleKey = String((request.params as { ruleKey?: string }).ruleKey ?? '').trim();
    if (!ruleKey) {
      return reply.code(400).send({ error: '缺少有效的 ruleKey。' });
    }
    const parsed = AiNativePlaybookStatusPatchSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '请求参数无效。' });
    }
    const res = aiPlaybookRules.setStatus(traderId, ruleKey, parsed.data.status, {
      changeNote: parsed.data.reason,
    });
    if (!res.ok) {
      return reply
        .code(res.code === 'not_found' ? 404 : 400)
        .send({ error: res.reason, code: res.code });
    }
    return { rule: res.rule };
  });

  app.post('/api/traders/:id/ai-native/playbook/:ruleKey/rollback', authed, async (request, reply) => {
    const traderId = idOf(request);
    if (!traders.get(traderId)) {
      return reply.code(404).send({ error: '找不到该机器人' });
    }
    const ruleKey = String((request.params as { ruleKey?: string }).ruleKey ?? '').trim();
    if (!ruleKey) {
      return reply.code(400).send({ error: '缺少有效的 ruleKey。' });
    }
    const parsed = AiNativePlaybookRollbackSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '请求参数无效。' });
    }
    const res = aiPlaybookRules.rollbackToVersion(traderId, ruleKey, parsed.data.version, {
      changeNote: parsed.data.reason,
    });
    if (!res.ok) {
      return reply
        .code(res.code === 'not_found' ? 404 : 400)
        .send({ error: res.reason, code: res.code });
    }
    return { rule: res.rule, restoredFromVersion: res.restoredFromVersion };
  });

  app.get('/api/traders/:id/ai-native/skipped-outcomes', authed, async (request, reply) => {
    const traderId = idOf(request);
    if (!traders.get(traderId)) {
      return reply.code(404).send({ error: '找不到该机器人' });
    }
    const query = request.query as { limit?: string; offset?: string };
    const rawLimit = Number(query.limit ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50;
    const rawOffset = Number(query.offset ?? 0);
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.trunc(rawOffset) : 0;
    const items = aiSkippedOutcomes.list(traderId, { limit, offset });
    const summary = aiSkippedOutcomes.summarize(traderId);
    return { items, total: summary.total, summary };
  });

  /* --- External Intel Hub (redacted settings, SSRF-guarded RSS/endpoints) --- */

  app.get('/api/intel/hub', authed, async () => {
    const rawSnap = ctx.intelHub.getSnapshot();
    const snapshot = adaptIntelHubSnapshot(rawSnap);
    return { snapshot, settings: snapshot.settings };
  });

  app.patch('/api/intel/hub/settings', authed, ctx.guard(async (body: unknown) => {
      const parsed = IntelHubSettingsPatchSchema.safeParse(body ?? {});
      if (!parsed.success) {
        throw new AppError(parsed.error.issues[0]?.message ?? '情报中枢配置参数无效。', 400);
      }
      const data = parsed.data;
      const input: IntelHubSettingsInput = {};
      if (data.enabled !== undefined) input.enabled = data.enabled;
      if (data.sources !== undefined) {
        input.sources = {
          ...(data.sources.eventRadar !== undefined ? { eventRadar: data.sources.eventRadar } : {}),
          ...(data.sources.fearGreed !== undefined ? { fearGreed: data.sources.fearGreed } : {}),
          ...(data.sources.extraNewsRss !== undefined
            ? { extraRss: data.sources.extraNewsRss }
            : data.sources.extraRss !== undefined
              ? { extraRss: data.sources.extraRss }
              : {}),
          ...(data.sources.defiLlama !== undefined ? { defiLlama: data.sources.defiLlama } : {}),
        };
      }
      if (data.criticalWakeEnabled !== undefined) {
        input.criticalWakeupEnabled = data.criticalWakeEnabled;
      }
      if (data.criticalWakeDebounceMinutes !== undefined) {
        input.criticalDebounceMs = Math.round(data.criticalWakeDebounceMinutes * 60_000);
      }
      if (data.customRssUrls !== undefined) {
        const cleaned: string[] = [];
        const seen = new Set<string>();
        for (const rawUrl of data.customRssUrls) {
          const trimmed = rawUrl.trim();
          if (!trimmed) continue;
          if (!/^https?:\/\//i.test(trimmed)) {
            throw new AppError(`自定义 RSS 地址仅支持 http/https 协议：${trimmed}`, 400);
          }
          const verdict = checkOutboundUrl(trimmed, []);
          if (!verdict.allowed) {
            throw new AppError(
              `自定义 RSS 地址不被允许（${verdict.reason ?? '禁止的内网或保留地址'}）：${trimmed}`,
              400,
            );
          }
          if (!seen.has(trimmed)) {
            seen.add(trimmed);
            cleaned.push(trimmed);
          }
        }
        if (cleaned.length > 8) {
          throw new AppError('最多支持配置 8 条自定义 RSS 地址。', 400);
        }
        input.customRssUrls = cleaned;
      }

      const rawProviders = data.providers ?? data.paidProviders;
      if (rawProviders) {
        const paidPatch: NonNullable<IntelHubSettingsInput['paidProviders']> = {};
        for (const slot of ['cryptopanic', 'coinglass', 'webhook'] as const satisfies readonly PaidProviderSlot[]) {
          const p = rawProviders[slot];
          if (!p) continue;
          const endpointRaw = p.endpoint !== undefined ? p.endpoint : p.endpointUrl;
          let endpointOut: string | null | undefined;
          if (endpointRaw !== undefined) {
            const trimmedEp = typeof endpointRaw === 'string' ? endpointRaw.trim() : '';
            if (!trimmedEp) {
              endpointOut = null;
            } else {
              if (!/^https?:\/\//i.test(trimmedEp)) {
                throw new AppError(`${slot} 端点地址仅支持 http/https 协议。`, 400);
              }
              const verdict = checkOutboundUrl(trimmedEp, []);
              if (!verdict.allowed) {
                throw new AppError(
                  `${slot} 端点地址不被允许（${verdict.reason ?? '禁止的内网或保留地址'}）。`,
                  400,
                );
              }
              endpointOut = trimmedEp;
            }
          }
          paidPatch[slot] = {
            ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
            ...(p.apiKey !== undefined ? { apiKey: p.apiKey } : {}),
            ...(p.clearApiKey !== undefined ? { clearApiKey: p.clearApiKey } : {}),
            ...(endpointOut !== undefined ? { endpoint: endpointOut } : {}),
          };
        }
        input.paidProviders = paidPatch;
      }

      try {
        const saved = ctx.intelHub.saveSettings(input);
        return { settings: adaptIntelHubSettings(saved) };
      } catch (err) {
        throw new AppError((err as Error).message, 400);
      }
    }),
  );

  app.post('/api/intel/hub/refresh', authed, async () => {
    const rawSnap = await ctx.intelHub.pollNow({ force: true });
    return { snapshot: adaptIntelHubSnapshot(rawSnap) };
  });

}

/* -------------------------------------------------------------------------- */
/*  ai_native export reward join & Intel Hub shared-type adapters              */
/* -------------------------------------------------------------------------- */

function buildExportRewardContextMap(
  rows: readonly AiTrajectoryView[],
  inputs: ReturnType<typeof aiTrajectories.loadExportRewardInputs>,
): Map<number, TrajectoryRewardContext> {
  const out = new Map<number, TrajectoryRewardContext>();
  const skippedByDecisionId = new Map<number, typeof inputs.skipped>();
  for (const s of inputs.skipped) {
    if (s.decisionRecordId !== null) {
      const list = skippedByDecisionId.get(s.decisionRecordId) ?? [];
      list.push(s);
      skippedByDecisionId.set(s.decisionRecordId, list);
    }
  }

  for (const row of rows) {
    const createdMs = Date.parse(row.createdAt);
    const matchedSkipped =
      row.decisionRecordId !== null
        ? (skippedByDecisionId.get(row.decisionRecordId) ?? [])
        : Number.isFinite(createdMs)
          ? inputs.skipped.filter((s) => {
              const sm = Date.parse(s.createdAt);
              return Number.isFinite(sm) && Math.abs(sm - createdMs) <= 60_000;
            })
          : [];

    const matchedTrades: typeof inputs.trades = [];
    const seenTradeIds = new Set<number>();
    const openStopBySymbol = new Map<string, number>();

    if (Number.isFinite(createdMs)) {
      for (const dec of row.decisions) {
        const sym = typeof dec.symbol === 'string' ? dec.symbol.trim().toUpperCase() : '';
        if (!sym) continue;
        const isOpen = dec.action === 'open_long' || dec.action === 'open_short';
        const isClose =
          dec.action === 'close_long' ||
          dec.action === 'close_short' ||
          dec.action === 'reduce_position';
        if (isOpen && typeof dec.stopLoss === 'number' && Number.isFinite(dec.stopLoss) && dec.stopLoss > 0) {
          openStopBySymbol.set(sym, dec.stopLoss);
        }
        for (const t of inputs.trades) {
          if (seenTradeIds.has(t.id) || t.symbol.toUpperCase() !== sym) continue;
          const openedMs = Date.parse(t.openedAt);
          const closedMs = Date.parse(t.closedAt);
          const openMatch =
            isOpen && Number.isFinite(openedMs) && openedMs >= createdMs - 10_000 && openedMs <= createdMs + 15 * 60_000;
          const closeMatch =
            isClose && Number.isFinite(closedMs) && closedMs >= createdMs - 10_000 && closedMs <= createdMs + 5 * 60_000;
          if (openMatch || closeMatch) {
            seenTradeIds.add(t.id);
            matchedTrades.push(t);
          }
        }
      }
    }

    if (matchedTrades.length === 0 && matchedSkipped.length === 0) continue;

    let netPnl: number | null = null;
    let realizedR: number | null = null;
    let cfDelta4hPct: number | null = null;
    let cfDelta12hPct: number | null = null;
    let cfVerdict: string | null = null;

    if (matchedTrades.length > 0) {
      netPnl = Math.round(matchedTrades.reduce((s, t) => s + t.netPnl, 0) * 10_000) / 10_000;
      let totalRiskUsd = 0;
      let pnlWithRisk = 0;
      for (const t of matchedTrades) {
        const sl = openStopBySymbol.get(t.symbol.toUpperCase());
        if (sl !== undefined && t.entryPrice > 0 && t.quantity > 0) {
          const riskUsd = Math.abs(t.entryPrice - sl) * t.quantity;
          if (riskUsd > 0) {
            totalRiskUsd += riskUsd;
            pnlWithRisk += t.netPnl;
          }
        }
      }
      if (totalRiskUsd > 0) {
        realizedR = Math.round((pnlWithRisk / totalRiskUsd) * 1000) / 1000;
      }
      const d4 = matchedTrades.map((t) => t.cfDelta4hPct).filter((v): v is number => v !== null);
      const d12 = matchedTrades.map((t) => t.cfDelta12hPct).filter((v): v is number => v !== null);
      if (d4.length > 0) cfDelta4hPct = Math.round((d4.reduce((a, b) => a + b, 0) / d4.length) * 100) / 100;
      if (d12.length > 0) cfDelta12hPct = Math.round((d12.reduce((a, b) => a + b, 0) / d12.length) * 100) / 100;
      cfVerdict = matchedTrades.find((t) => t.cfVerdict !== null)?.cfVerdict ?? null;
    }

    out.set(row.id, {
      ...(netPnl !== null ? { netPnl } : {}),
      ...(realizedR !== null ? { realizedR } : {}),
      ...(cfDelta4hPct !== null ? { cfDelta4hPct } : {}),
      ...(cfDelta12hPct !== null ? { cfDelta12hPct } : {}),
      ...(cfVerdict !== null ? { cfVerdict } : {}),
      ...(matchedSkipped.length > 0
        ? {
            skippedOutcomes: matchedSkipped.map((s) => ({
              symbol: s.symbol,
              intendedSide: s.intendedSide,
              playbook: s.playbook,
              delta4hPct: s.delta4hPct,
              delta12hPct: s.delta12hPct,
              delta24hPct: s.delta24hPct,
              verdict: s.verdict,
            })),
          }
        : {}),
    });
  }

  return out;
}

const PAID_SLOT_LABELS: Record<PaidProviderSlot, string> = {
  cryptopanic: 'CryptoPanic',
  coinglass: 'CoinGlass',
  webhook: '自定义 Webhook',
};

function adaptIntelHubSettings(raw: RawIntelHubSettings): IntelHubSettings {
  return {
    enabled: raw.enabled,
    sources: {
      eventRadar: raw.sources.eventRadar,
      fearGreed: raw.sources.fearGreed,
      extraNewsRss: raw.sources.extraRss,
      defiLlama: raw.sources.defiLlama,
    },
    customRssUrls: [...raw.customRssUrls],
    criticalWakeEnabled: raw.criticalWakeupEnabled,
    criticalWakeDebounceMinutes: Math.max(1, Math.round(raw.criticalDebounceMs / 60_000)),
    paidProviders: {
      cryptopanic: {
        enabled: raw.paidProviders.cryptopanic.enabled,
        hasApiKey: raw.paidProviders.cryptopanic.hasApiKey,
        label: PAID_SLOT_LABELS.cryptopanic,
        ...(raw.paidProviders.cryptopanic.endpoint
          ? { endpointUrl: raw.paidProviders.cryptopanic.endpoint }
          : {}),
      },
      coinglass: {
        enabled: raw.paidProviders.coinglass.enabled,
        hasApiKey: raw.paidProviders.coinglass.hasApiKey,
        label: PAID_SLOT_LABELS.coinglass,
        ...(raw.paidProviders.coinglass.endpoint
          ? { endpointUrl: raw.paidProviders.coinglass.endpoint }
          : {}),
      },
      webhook: {
        enabled: raw.paidProviders.webhook.enabled,
        hasApiKey: raw.paidProviders.webhook.hasApiKey,
        label: PAID_SLOT_LABELS.webhook,
        ...(raw.paidProviders.webhook.endpoint
          ? { endpointUrl: raw.paidProviders.webhook.endpoint }
          : {}),
      },
    },
  };
}

function adaptIntelHubSnapshot(raw: RawIntelHubSnapshot): IntelHubSnapshot {
  const settingsView = adaptIntelHubSettings(raw.settings);
  const items: IntelHubItem[] = [];
  const seenIds = new Set<string>();

  if (raw.eventRadar) {
    for (const ev of raw.eventRadar.activeEvents) {
      if (seenIds.has(ev.id)) continue;
      seenIds.add(ev.id);
      const scope: IntelHubItem['scope'] =
        ev.category === 'macro_calendar' || ev.scope === 'macro'
          ? 'macro'
          : ev.source === 'binance_cms'
            ? 'announcements'
            : 'news';
      items.push({
        id: ev.id,
        scope,
        category: ev.category,
        severity: ev.severity,
        source: ev.source,
        title: ev.title,
        summary: ev.detail,
        url: ev.evidenceUrl ?? null,
        symbols: [...ev.symbols],
        publishedAt: ev.eventAt,
        detectedAt: ev.detectedAt,
      });
    }
  }

  for (const n of raw.news) {
    if (seenIds.has(n.id)) continue;
    seenIds.add(n.id);
    items.push({
      id: n.id,
      scope: 'news',
      category: n.source === 'custom_rss' ? 'custom_rss' : 'news',
      severity: n.severity,
      source: n.sourceLabel || n.source,
      title: n.title,
      summary: n.summary,
      url: n.url,
      symbols: [...n.symbols],
      publishedAt: n.publishedAt,
      detectedAt: n.publishedAt,
    });
  }
  items.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));

  const fearGreed: IntelHubFearGreed | null = raw.fearGreed
    ? {
        value: raw.fearGreed.value,
        classification: raw.fearGreed.classification,
        delta1d: raw.fearGreed.delta1d,
        delta7d: raw.fearGreed.delta7d,
        history7d: raw.fearGreed.history7d.map((pt) => ({
          date: pt.timestamp.slice(0, 10),
          value: pt.value,
          classification: pt.classification,
        })),
        updatedAt: raw.fearGreed.updatedAt,
      }
    : null;

  const defiFlows: IntelHubDefiFlows | null =
    raw.defi && (raw.defi.stablecoins || raw.defi.topChains.length > 0)
      ? {
          stablecoinTotalUsd: raw.defi.stablecoins?.totalCirculatingUsd ?? 0,
          stablecoinChange1dUsd: raw.defi.stablecoins?.change1dUsd ?? null,
          stablecoinChange1dPct: raw.defi.stablecoins?.change1dPct ?? null,
          stablecoinChange7dUsd: raw.defi.stablecoins?.change7dUsd ?? null,
          stablecoinChange7dPct: raw.defi.stablecoins?.change7dPct ?? null,
          topStablecoins: (raw.defi.stablecoins?.topStablecoins ?? []).map((s) => ({
            symbol: s.symbol,
            circulatingUsd: s.circulatingUsd,
            change7dPct: s.change7dPct,
          })),
          topChains: raw.defi.topChains.map((c) => ({
            name: c.name,
            tvlUsd: c.tvlUsd,
            change1dPct: c.change1dPct,
            change7dPct: c.change7dPct,
          })),
          updatedAt: raw.defi.updatedAt,
        }
      : null;

  const customRssCount = raw.news.filter((n) => n.source === 'custom_rss').length;
  const extraRssCount = raw.news.length - customRssCount;
  const sources: IntelHubSourceHealth[] = [
    {
      source: 'event_radar',
      ok: raw.sourcesHealth.eventRadar.ok,
      lastSuccessAt: raw.sourcesHealth.eventRadar.lastSuccessAt,
      lastAttemptAt: raw.sourcesHealth.eventRadar.lastAttemptAt,
      lastError: raw.sourcesHealth.eventRadar.lastError,
      itemCount: raw.eventRadar?.activeEvents.length ?? 0,
    },
    {
      source: 'fear_greed',
      ok: raw.sourcesHealth.fearGreed.ok,
      lastSuccessAt: raw.sourcesHealth.fearGreed.lastSuccessAt,
      lastAttemptAt: raw.sourcesHealth.fearGreed.lastAttemptAt,
      lastError: raw.sourcesHealth.fearGreed.lastError,
      itemCount: raw.fearGreed ? raw.fearGreed.history7d.length : 0,
    },
    {
      source: 'extra_news_rss',
      ok: raw.sourcesHealth.extraRss.ok,
      lastSuccessAt: raw.sourcesHealth.extraRss.lastSuccessAt,
      lastAttemptAt: raw.sourcesHealth.extraRss.lastAttemptAt,
      lastError: raw.sourcesHealth.extraRss.lastError,
      itemCount: extraRssCount,
    },
    ...(raw.settings.customRssUrls.length > 0
      ? [
          {
            source: 'custom_rss',
            ok: raw.sourcesHealth.extraRss.ok,
            lastSuccessAt: raw.sourcesHealth.extraRss.lastSuccessAt,
            lastAttemptAt: raw.sourcesHealth.extraRss.lastAttemptAt,
            lastError: raw.sourcesHealth.extraRss.lastError,
            itemCount: customRssCount,
          },
        ]
      : []),
    {
      source: 'defillama_stablecoins',
      ok: raw.sourcesHealth.defiStablecoins.ok,
      lastSuccessAt: raw.sourcesHealth.defiStablecoins.lastSuccessAt,
      lastAttemptAt: raw.sourcesHealth.defiStablecoins.lastAttemptAt,
      lastError: raw.sourcesHealth.defiStablecoins.lastError,
      itemCount: raw.defi?.stablecoins?.topStablecoins.length ?? 0,
    },
    {
      source: 'defillama_chains',
      ok: raw.sourcesHealth.defiChains.ok,
      lastSuccessAt: raw.sourcesHealth.defiChains.lastSuccessAt,
      lastAttemptAt: raw.sourcesHealth.defiChains.lastAttemptAt,
      lastError: raw.sourcesHealth.defiChains.lastError,
      itemCount: raw.defi?.topChains.length ?? 0,
    },
    ...raw.registeredProviders.map((p) => ({
      source: p.id,
      ok: p.health.ok,
      lastSuccessAt: p.health.lastSuccessAt,
      lastAttemptAt: p.health.lastAttemptAt,
      lastError: p.health.lastError,
      itemCount: raw.news.filter((n) => n.source === 'provider' && n.sourceLabel === p.label).length,
    })),
  ];

  return {
    settings: settingsView,
    items,
    upcomingMacro: raw.eventRadar?.upcomingMacro ?? [],
    fearGreed,
    defiFlows,
    sources,
    updatedAt: raw.status.lastPollAt,
  };
}

/**
 * 读最近一次对账检测到的外部交易活动**与账本差额**。
 *
 * 返回 `rounds: 0` 而不是 `null`：**「检测过，没有外部活动」和
 * 「从来没检测过」对操作员的含义不同** —— 前者是"账户干净"，
 * 后者是"我们还不知道"。用 `detectedAt` 区分。
 *
 * ## ⚠️ 2026-10-14：补上 `ledgerGap`（用户报"列表页和详情页数据对不上"）
 *
 * ### 现象
 *
 * 列表页「盈亏」显示 **+4.84**（本地记账），详情页「账户余额」显示 **92.34**
 * （交易所真实值），两者差 **12.55** —— 而界面上**没有任何地方解释这个差**。
 *
 * ### 根因：两个数字口径不同，而界面没说
 *
 * ```
 *   本地记账（trades 净额合计）   = 起始 + 已实现净额 = 104.89  ← 列表页
 *   交易所真实权益               = 92.34                        ← 详情页
 *   差额（ledger_check.gap）     = 12.55                        ← 只在后端台账里
 * ```
 *
 * 差额的来源是**对账重建的已知缺陷**（窗口起点落在持仓中间 → 开/平判反，
 * 见 `reconstructRoundTrips()` 的说明）—— 系统**每轮都在检测它**，
 * 但那个数字**只进了 `ledger_check:` 台账与给模型看的提示词**，
 * 没有进任何界面。于是操作员看到两个数字对不上，而**无处可知为什么**。
 *
 * ### 为什么在这里补，而不是新开端点
 *
 * 这个端点本来就是为"账户余额不对"建的（见上面那段注释），
 * 而 `gap` 正是那个问题的**量化答案**。分成两个端点会让
 * 「外部活动」与「账本差额」这两件相关的事在界面上被拆到两处。
 *
 * ⚠️ 读不到时**不带这个字段**（不是 `0`）—— 「我们不知道」和「账没问题」
 * 对操作员的含义完全不同（同 `readForeignActivity` 的说明）。
 */
function readForeignActivityFor(traderId: number): {
  rounds: number;
  net: number;
  symbols: string[];
  firstAt: string | null;
  lastAt: string | null;
  detectedAt: string | null;
  /** 平台账本与交易所流水的差额（`undefined` = 没读到，不代表 0）。 */
  ledgerGap?: number;
  /** 对账检查的时刻（`undefined` = 从没跑过对账）。 */
  ledgerCheckedAt?: string;
} {
  const empty = {
    rounds: 0,
    net: 0,
    symbols: [] as string[],
    firstAt: null,
    lastAt: null,
    detectedAt: null,
  };
  /*
   * ⚠️ 账本差额**独立读**（同 `readForeignActivity` 的做法）：
   * 两个台账是分别写的，任一个缺失不该让另一个也丢。
   */
  const gap = (() => {
    try {
      const raw = settings.get(`ledger_check:${traderId}`);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as { gap?: number; incomeReadFailed?: boolean; checkedAt?: string };
      /*
       * ⚠️ 读流水失败那一轮的 `gap` 是**假差额**（等于整个 platformNet）——
       * 与 `readForeignActivity` 里同一条判据，不能只修一处。
       */
      if (parsed.incomeReadFailed) return {};
      return {
        ...(typeof parsed.gap === 'number' ? { ledgerGap: parsed.gap } : {}),
        ...(typeof parsed.checkedAt === 'string' ? { ledgerCheckedAt: parsed.checkedAt } : {}),
      };
    } catch {
      return {};
    }
  })();
  try {
    const raw = settings.get(`foreign_activity:${traderId}`);
    if (!raw) return { ...empty, ...gap };
    const parsed = JSON.parse(raw) as Partial<ReturnType<typeof readForeignActivityFor>>;
    return {
      rounds: typeof parsed.rounds === "number" ? parsed.rounds : 0,
      net: typeof parsed.net === "number" ? parsed.net : 0,
      symbols: Array.isArray(parsed.symbols) ? parsed.symbols : [],
      firstAt: typeof parsed.firstAt === "string" ? parsed.firstAt : null,
      lastAt: typeof parsed.lastAt === "string" ? parsed.lastAt : null,
      detectedAt: typeof parsed.detectedAt === "string" ? parsed.detectedAt : null,
      ...gap,
    };
  } catch {
    return { ...empty, ...gap };
  }
}

/**
 * `/api/traders/:id/decisions` 列表接口为节省带宽会裁掉 `userPrompt` 全文。
 * 对升级前的历史 `adjust_protection` / `add_to_position` / `reduce_position` 记录，
 * 裁剪前先从 `userPrompt` 的「当前持仓」行提取调整前 `previousStopLoss`/`previousTakeProfit`/`entryPrice`
 * 回填到对应执行日志项，使决策流与单轮审计详情页展现完全一致且不增加响应体积。
 */
const HYDRATE_ACTIONS = new Set(['adjust_protection', 'add_to_position', 'reduce_position']);

function hydrateAdjustmentContextFromPrompt(
  userPrompt: string | null | undefined,
  log: ExecutionLogEntry[],
): ExecutionLogEntry[] {
  if (!userPrompt || log.length === 0) return log;
  let needsHydrate = false;
  for (const entry of log) {
    if (
      entry.status !== 'data' &&
      HYDRATE_ACTIONS.has(entry.action) &&
      entry.previousStopLoss === undefined &&
      entry.previousTakeProfit === undefined &&
      entry.entryPrice === undefined
    ) {
      needsHydrate = true;
      break;
    }
  }
  if (!needsHydrate) return log;

  return log.map((entry) => {
    if (
      entry.status === 'data' ||
      !HYDRATE_ACTIONS.has(entry.action) ||
      entry.previousStopLoss !== undefined ||
      entry.previousTakeProfit !== undefined ||
      entry.entryPrice !== undefined
    ) {
      return entry;
    }
    const ctx = extractPromptPositionContext(userPrompt, entry.symbol);
    return ctx ? { ...entry, ...ctx } : entry;
  });
}

