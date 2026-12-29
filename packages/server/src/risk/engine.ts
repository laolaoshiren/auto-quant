import {
  AI_NATIVE_SAFETY_BOUNDS,
  computeEffectiveSlotCapacity,
  inferManagedRiskProfile,
  isCloseAction,
  isAdjustAction,
  isCancelPendingAction,
  isResizeAction,
  isMajorSymbol,
  isOpenAction,
  MANAGED_RISK_PROFILES,
  type CircuitBreakerKind,
  type Decision,
  type MarketSnapshot,
  type PositionView,
  type StrategyConfig,
} from '@aq/shared';

import {
  MIN_PYRAMID_ADD_INTERVAL_MS,
  MIN_PYRAMID_STEP_ATR15M,
  MIN_PYRAMID_STEP_PCT,
} from '../managed/tactics.js';

/* -------------------------------------------------------------------------- */
/*  Environment the engine reasons about                                       */
/* -------------------------------------------------------------------------- */

export interface RiskAccount {
  equity: number;
  availableBalance: number;
  marginUsed: number;
  positionCount: number;
}

/**
 * Everything the risk engine needs. Note that this deliberately contains *no*
 * model output: the engine's job is to judge proposals against facts.
 */
export interface RiskEnvironment {
  config: StrategyConfig;
  account: RiskAccount;
  /** Open positions keyed by symbol. */
  positions: ReadonlyMap<string, PositionView>;
  /**
   * 还挂着的**限价入场单**的标的（`positions.status = 'pending'`）。
   *
   * ⚠️ **它们不是持仓，所以不在 `positions` 里 —— 但风控判"同标的重入"时必须看见它们。**
   *
   * `positionStore.open()` 刻意不返回 `pending`（它不是持仓），于是原来的风控
   * 对"这个标的已经有一张单在等成交"一无所知。实测形态：
   *
   *     周期 N   ：open_long BTCUSDT（limit）→ 挂单成功，本地一行 `pending`
   *     周期 N+1 ：模型对同一标的再提 open_long → 解析层与风控层都看不见 pending
   *                → 市价单真的发出去 → 交易所两份敞口
   *                → 成交后 `positionStore.insert` 撞唯一索引
   *                  （`idx_positions_open_symbol` 只覆盖 `status='open'`）
   *                → 被记成 REJECTED，账本只留一行
   *
   * **可选**：不传时引擎退回旧行为（只按 `positions` 判），所以新增调用点
   * 可以逐个接；但每一条真实会下单的路径都应当传（主路径见 `autoTrader.ts`）。
   */
  pendingSymbols?: ReadonlySet<string>;
  /**
   * 各待成交限价挂单当前锁定的保证金（按 symbol 索引，单位 USDT）。
   *
   * 币安 `account.marginUsed` 已包含 `totalOpenOrderInitialMargin`，`availableBalance`
   * 也已扣除挂单初始保证金。同轮里模型先发 `cancel_pending` 再发新的 `open_*` 时，
   * 必须把被撤挂单锁定的保证金归还给滚动预算（`marginUsed` 扣减、`availableBalance` 增加），
   * 否则后续新开仓仍按"旧挂单还锁着钱"算，触发「剩余可用保证金不足」误拒。
   */
  pendingMarginBySymbol?: ReadonlyMap<string, number>;
  /** Current market snapshot keyed by symbol, used for fallback stop distances. */
  snapshots: ReadonlyMap<string, MarketSnapshot>;
  /** Exchange-imposed minimum notional for a symbol. */
  minNotionalOf(symbol: string): number;
  /** Rounds a notional to a tradable quantity; returns 0 when unrepresentable. */
  quantityFor(symbol: string, notionalUsd: number, price: number): number;
  /**
   * 把数量**向上**对齐到交易所的最小变动单位 —— 「上取一档」那个方向。
   *
   * ## 为什么风控需要这个方向
   *
   * 取整必须向下（多买一点就是多冒一点风险），但**向下之后恰好掉到最低名义之下**
   * 属于"差一档"，不是"这笔不成立"。直接拒会白白放掉机会 —— 实测 ETHUSDT 那一笔
   * 差 $0.53，而上取一档只比模型要的多 0.7%。
   *
   * **可选**：不实现时引擎退回旧行为（到门槛之下就拒），所以这个口子可以逐个实现
   * 慢慢接。接到之后**该不该进位仍由引擎判**（它要连带检查名义比例与保证金上限）。
   */
  quantityUpFor?(symbol: string, quantity: number): number;
  /** New entries already taken during the current cycle. */
  entriesThisCycle: number;
  /** New entries taken in the trailing hour. */
  entriesLastHour: number;
  /**
   * 这个标的**往返一次**的手续费占名义价值的比例（小数：0.001 = 0.10%）。
   *
   * 由调用方从**成交记录实测**给出（`trades.performanceSince()` 的 Σ手续费 / Σ名义价值），
   * 而不是写死一个常量 —— 不同标的、不同 VIP 等级的真实费率不同，而写死的数字要么
   * 在某处过松、要么在另一处把本来能做的交易全拒掉。
   *
   * 省略或传 null 时回落到 `riskControl.fallbackRoundTripFeeRate`（只在"这个机器人
   * 还没有任何成交"时会发生）。引擎自己不去查库：仓储负责行字段转换，风控只裁决事实
   * （§5.4），这个字段就是把那个事实递进来的口子。
   */
  roundTripFeeRate?: number | null;
  /**
   * 交易所**实际允许**的最大杠杆（该标的）。
   *
   * ## 为什么它必须从外面递进来
   *
   * `risk.btcEthMaxLeverage` / `altcoinMaxLeverage` 是**我们自己配的上限** —— 而
   * 交易所那边还有一个**独立的**上限，两者取小才是真正能设的值：
   *
   *   · **子账户**：普通用户 2025-08-12 之后新建的子账户，合约杠杆**不超过 5x**（官方 FAQ）；
   *   · **开户未满 30 天**：不超过 20x；
   *   · **名义价值分档**：每个 symbol 有按仓位大小分的档位，档位越高允许的杠杆越低。
   *
   * 在此之前引擎完全不知道这件事：配置写 20x，它就照 20x 批，然后 `setLeverage`
   * 被交易所拒（`-4203` / `-4205` / `-4209`），而**模型那边收到的是一句它无法
   * 预先算出来的拒绝**。
   *
   * ## 为什么是回调而不是一个 Map
   *
   * 与 `minNotionalOf` / `quantityFor` 同一个理由：**引擎只裁决事实，不查数据源**
   * （§5.4）。谁来提供这个数字（缓存、交易所、降级值）是调用方的事。
   *
   * 返回 `null` 表示"不知道" —— 那时**只用配置的上限**，行为与以前完全一致。
   * 这是刻意的：读不到档位不该让交易停下来。
   */
  exchangeMaxLeverageOf?(symbol: string): number | null;
  /**
   * 交易所价格最小变动单位（tickSize）。
   * 供 `reviewAdjust` / `followupStopProblem` 按 `max(tick * 0.51, refStop * 5e-5)` 计算舍入容差，
   * 消除低精度币种（TRUMP / ADA / PUMP）1-tick 尾差误拒。省略或返回 null 时回退 `refStop * 5e-5`。
   */
  tickSizeOf?(symbol: string): number | null;
  /**
   * 开关 A：逐仓保守强平距相对初始止损距的最小倍数（默认 `2.5`，即 `liqDistPct ≥ 2.5×SL`）。
   * 设为 `0` 可在离线回测对照组中显式关闭以验证未装护栏时的强平模拟；实盘/默认始终启用 `2.5`。
   */
  minLiquidationToStopMultiple?: number;
  /**
   * §9b 单笔风险预算下限比例（默认 `0.5` = 50%）。
   * 智能托管 2.0 允许 50% 计划底仓市价试仓（经步长取整可能落到 48%–49.9%），传入 `0.35` 避免误拒。
   */
  minRiskBudgetRatio?: number;
  /**
   * 智能托管 2.0 策略风格护栏层（仅 `ai_managed` 传入；固定策略 `strategy` 不传，逐字节不受影响）：
   *   - 与「物理安全硬底线层」（杠杆/保证金/止损/交易所最小额/防重入/强平距 ≥ 2.5×SL）严格解耦；
   *   - 正常态与 CPPI 回撤期均强制对单笔初始止损风险执行硬封顶（`riskPerTradePercent × min(1, dynamicRiskScale)`）；
   *   - 同方向相关性总初始止损风险上限按当前配置档位驱动（稳健 5% / 平衡 5.5% / 进取 9%），
   *     同向主流关联山寨半风险仅在稳健档（`allowMajorAltHalving === true`）生效；
   *   - 观察/弱势档（`< strongThreshold`）默认开启硬护栏（`enforceWatchTierGuard = true`, `watchTierMode = 'block'`），
   *     精准拦截 `watch/skip` 负期望入场，保留 `strong ≥ 75` 的近价 `LIMIT` 与市价入场。
   */
  managedGuard?: ManagedEntryGuardContext;
  /**
   * AI 原生（实验）模式（`ai_native`）物理安全带上下文（仅 `managedGuard` 未设置时生效）：
   *   - 跳过智能托管 Step 0c 策略风格手铐（BTC 4h 逆势拦截 / `<75` 评分 / 3 原型 / 筹码墙硬拦 / 禁被动 LIMIT）；
   *   - 仅强制不可绕过的物理安全带：24h 成交额 ≥ $3M、强制硬止损 `stopLoss`、可选 `takeProfit: null`、
   *     单笔止损风险 ≤ 5.0%、组合总止损风险 ≤ 20.0%、逐仓强平距 ≥ 2.5×SL、SL 适度放宽亦不得越界。
   */
  aiNativeGuard?: AiNativeRiskGuardContext;
}

export interface AiNativeRiskGuardContext {
  enabled: true;
  /** 单笔最大止损风险（% 权益；默认 `5`，硬封顶 `<= 5`）。 */
  maxSingleTradeRiskPct?: number;
  /** 组合总止损风险上限（% 权益；默认 `20`，硬封顶 `<= 20`）。 */
  maxTotalRiskPct?: number;
  /** 24h 最低成交额流动性地板（USDT；默认 `3_000_000`，硬地板 `>= 3_000_000`）。 */
  minQuoteVolume24hUsd?: number;
  /** 可选：当前标的 24h 成交额（USDT；用于单标的风控校验/测试）。 */
  symbolQuoteVolume24hUsd?: number;
  /** 可选：多标的 24h 成交额映射（USDT；优先于 `symbolQuoteVolume24hUsd` 与 `snapshot.quoteVolume24h`）。 */
  quoteVolume24hBySymbol?: ReadonlyMap<string, number>;
  /** 可选：当前组合已占用总止损风险（% 权益；与实算 `positions + pendingExposures` 取大）。 */
  currentTotalOpenRiskPct?: number;
  /** 可选：当前待成交限价挂单（及同批刚放行新仓）的风险敞口明细。 */
  pendingExposures?: readonly DirectionalExposureItem[];
  /** 是否允许无固定止盈（`takeProfit: null`，默认 `true`）。 */
  allowOptionalTakeProfit?: boolean;
}

function resolveAiNativeGuardBounds(guard: AiNativeRiskGuardContext): {
  maxSingleTradeRiskPct: number;
  maxTotalRiskPct: number;
  minQuoteVolume24hUsd: number;
  allowOptionalTakeProfit: boolean;
} {
  const b = AI_NATIVE_SAFETY_BOUNDS;
  const rawSingle = guard.maxSingleTradeRiskPct;
  const maxSingleTradeRiskPct =
    typeof rawSingle === 'number' && Number.isFinite(rawSingle) && rawSingle > 0
      ? Math.min(b.maxSingleTradeRiskPct, Math.max(0.1, rawSingle))
      : b.maxSingleTradeRiskPct;
  const rawTotal = guard.maxTotalRiskPct;
  const maxTotalRiskPct =
    typeof rawTotal === 'number' && Number.isFinite(rawTotal) && rawTotal > 0
      ? Math.min(b.maxTotalRiskPct, Math.max(0.1, rawTotal))
      : b.maxTotalRiskPct;
  const rawVol = guard.minQuoteVolume24hUsd;
  const minQuoteVolume24hUsd =
    typeof rawVol === 'number' && Number.isFinite(rawVol) && rawVol > 0
      ? Math.max(b.minQuoteVolume24hUsd, rawVol)
      : b.minQuoteVolume24hUsd;
  return {
    maxSingleTradeRiskPct,
    maxTotalRiskPct,
    minQuoteVolume24hUsd,
    allowOptionalTakeProfit: guard.allowOptionalTakeProfit !== false,
  };
}

function activeAiNativeGuardOf(env: RiskEnvironment): AiNativeRiskGuardContext | undefined {
  if (env.managedGuard !== undefined) return undefined;
  return env.aiNativeGuard?.enabled === true ? env.aiNativeGuard : undefined;
}

export interface DirectionalExposureItem {
  symbol: string;
  side: 'long' | 'short';
  entryPrice: number;
  stopLoss: number | null;
  quantity: number;
}

export interface DirectionalRiskSummary {
  longRiskUsd: number;
  shortRiskUsd: number;
  longRiskPercent: number;
  shortRiskPercent: number;
  hasLongMajor: boolean;
  hasShortMajor: boolean;
  longCount: number;
  shortCount: number;
}

export interface ManagedRadarGuardEntry {
  score: number;
  tier: 'strong' | 'watch' | 'skip';
  bias?: 'long' | 'short' | 'neutral';
  archetype?: 'ignition' | 'pullback' | 'squeeze' | 'compression' | 'none';
  archetypeScore?: number;
  headroomToWallAtr?: number | null;
  wallBlocked?: boolean;
  qualified?: boolean;
  /** 可选 15m ATR%（如 1.8 = 1.8%），供初始止损、加仓与调保护的 ATR 护栏使用。 */
  atr15mPct?: number | null;
  /** 可选近端筹码峰 POC 价格，用于拦截贴在防守墙内侧的无效初始止损。 */
  poc?: number | null;
  /** 可选 4h / 24h 涨跌幅 %（带符号，用于 24h 极端加速段防穿仓缩仓护栏）。 */
  change4hPct?: number | null;
  change24hPct?: number | null;
  distEma20Atr?: number | null;
  /** 可选当前资金费率（小数，如 -0.0035 = -0.35%，用于极端逆向资金费硬护栏）。 */
  fundingRate?: number | null;
}

export interface ManagedWideTrailFloor {
  peakR: number;
  trailTriggerR: number;
  minTrailDistPct: number;
  trailAtrMultiplier: number;
  trailFloorPct: number;
}

export interface ManagedEntryGuardContext {
  /** 本轮 AI500 雷达各标的评分、原型与空间状态（symbol → ManagedRadarGuardEntry）。不在 map 内不误拦。 */
  radarBySymbol: ReadonlyMap<string, ManagedRadarGuardEntry>;
  /** 可选按标的缓存的 15m ATR%（覆盖已掉出雷达榜的持仓标的），用于 1.2×ATR 防贴脸扫损护栏。 */
  atr15mBySymbol?: ReadonlyMap<string, number>;
  /** 已进入 ≥ trailTriggerR 机械宽追踪区的持仓回撤地板，禁止手动 adjust_protection 收紧覆盖 30 秒宽追踪守卫。 */
  wideTrailFloorBySymbol?: ReadonlyMap<string, ManagedWideTrailFloor>;
  /** 强关注准入红线（默认 75，与当前校准阈值同步）。在 `enforceWatchTierGuard` 启用时生效。 */
  strongThreshold: number;
  /** 本轮已触达观察笔记结构价位的标的集合（配合 radar.score >= 65 允许软分层放行）。 */
  noteTriggeredSymbols?: ReadonlySet<string>;
  /** 可选观察笔记方向映射（symbol → long/short/neutral），防多头观察笔记豁免反向开空。 */
  noteTriggeredBiasBySymbol?: ReadonlyMap<string, 'long' | 'short' | 'neutral'>;
  /** 可选：为 true 时若标的不在 `radarBySymbol` 中直接 fail-closed 硬拦截新开仓（防 get_klines 池外热加绕过 AI500 护栏）。 */
  requireRadarEntryForOpen?: boolean;
  /**
   * 是否允许智能托管 2.0 挂被动 `LIMIT` 限价单新开仓（默认 `false`，全面禁用限价接飞刀）。
   * 实盘 70 回合验证 LIMIT PF=0.50（净亏 -$14.30）且 30d 三折 OOS 市价大幅跑赢被动限价；
   * 仅当显式传入 `true`（或 `watchTierMode === 'half_risk'` 兼容模式）时放行近价被动限价。
   */
  allowPassiveLimitEntry?: boolean;
  /**
   * 是否对 `< strongThreshold` 观察/弱势档启用强制硬护栏。
   * 默认 `true`（Switch B）：精准拦截 `watch/skip` 负期望入场，保留 `strong ≥ 75` 近价 LIMIT。
   * 显式传 `false` 可关闭观察档拦截。
   */
  enforceWatchTierGuard?: boolean;
  /**
   * 观察/弱势档（`< strongThreshold`）护栏处理模式（默认 `'block'`）：
   * - `'block'`：直接硬拦截新开仓（仅放行 `strong ≥ strongThreshold`，不封杀 `strong` 档近价 LIMIT）；
   * - `'half_risk'`：保留原有禁市价追单/禁穿价限价 + 杠杆封顶 + 半仓风险限制，供显式配置使用。
   */
  watchTierMode?: 'block' | 'half_risk';
  /** 观察档单笔最大初始止损风险占比（% 权益，默认 1.0%，与 riskPerTradePercent/2 取小；仅 half_risk 模式生效）。 */
  watchMaxRiskPercent?: number;
  /** 观察档最大杠杆封顶：主流 BTC/ETH（默认 10x；仅 half_risk 模式生效）。 */
  watchMaxLeverageMajor?: number;
  /** 观察档最大杠杆封顶：山寨（默认 8x；仅 half_risk 模式生效）。 */
  watchMaxLeverageAlt?: number;
  /** 同方向所有持仓+挂单合计初始止损风险上限（% 权益；缺省自动按配置档位读取 5% / 5.5% / 9%）。 */
  maxDirectionalRiskPercent?: number;
  /**
   * 机构级动态回撤/连亏风险缩放系数（CPPI，默认 `1.0`；警戒档 `0.80` / 防御档 `0.65`）。
   * 处于 `(0, 1)` 时自动同步缩容单笔最大止损风险预算与同方向总风险上限，防止满仓直撞熔断墙。
   */
  dynamicRiskScale?: number;
  /** 可选动态降档中文标签（如 `深度防御 65%`），用于调整/拒单日志可读性。 */
  dynamicRiskLabel?: string;
  /**
   * 开关 D（BTC 4h Macro Regime）逆势单笔风险缩放乘数（位于 `(0, 1)` 时作用于单笔风险上限 `activeRiskCapUsd`）。
   * 省略或 `>= 1` 表示顺势/中性不降险。
   */
  macroRegimeRiskMultiplier?: number;
  /** 开关 D 宏观状态中文标签（如 `BTC 4h 空头趋势`），用于调整/拒单日志可读性。 */
  macroRegimeLabel?: string;
  /**
   * 开关 D 宏观趋势方向（`'up'` = 多头趋势，`'down'` = 空头趋势，`'flat'` = 震荡中性）。
   * 当提供此字段时，`blockCounterMacroRegime` 与 `macroRegimeRiskMultiplier` 仅对逆势方向生效
   * （例如 `'down'` 时仅作用于 `open_long`、放行顺势 `open_short`；`'flat'` 时多空均放行）。
   * 省略时保持向后兼容：按调用方已预判定为逆势处理。
   */
  macroTrendDirection?: 'up' | 'down' | 'flat';
  /** 开关 D 逆势硬拦截开关：为 `true` 且非加仓（`!options.isAdd`）时硬拒绝逆势新开仓。 */
  blockCounterMacroRegime?: boolean;
  /** 当前待成交限价挂单（及同批次刚放行新仓）的风险敞口明细。 */
  pendingExposures?: readonly DirectionalExposureItem[];
  /** 是否允许在浮亏且硬止损仍有效时由 AI 主动 `close_long`/`close_short` 提前割肉（默认 `false`，硬拦截）。 */
  allowLosingManualClose?: boolean;
  /** 可选初始止损最小 `ATR15m` 倍数（默认 `2.4`，对齐 90d 4 宇宙 WFO 复验 `2.6–3.0×ATR` 宽高原与纯量化 `2.8×ATR` 基线）。 */
  minInitialStopAtr15m?: number;
  /**
   * 可选初始止损最小百分比地板（默认 `1.5` = 1.5%，与 `quant/decider.ts` 和 `managedReplay.ts` 1:1 对齐；
   * 显式传 `0` 关闭）。消除低波主流币 `<1.5%` 极窄止损把名义价值放大至数倍权益并被手续费/正常影线频繁扫出。
   */
  minInitialStopPct?: number;
  /**
   * 可选初始止损最大百分比硬上限（稳健/平衡 6.0%，进取 4.5%；显式传 `0` 关闭）。
   * 防止过宽止损强行把杠杆压低至 5x、仓位缩水并把止盈拉到难以触达的位置。
   */
  maxInitialStopPct?: number;
  /**
   * 可选保本无风险奖励槽数量（进取档为 1）：任一持仓止损已移至保本/盈利侧时自动解锁额外槽位。
   */
  freeRollBonusSlots?: number;
  /**
   * 可选单仓最大名义价值占账户权益倍数（默认 `1.8`，90d 4 宇宙 WFO 验证 1.5×–2.0× 宽高原全胜；
   * 显式传 `0` 关闭）。开仓与加仓合并总额同口径封顶，彻底消除低波窄损/连加叠仓造成的过山车波动与手续费黑洞。
   */
  maxSingleNotionalEquityRatio?: number;
  /**
   * 可选单笔持仓最多允许的金字塔加仓次数（默认 `1`；`Infinity` 表示不限）。
   * 防止反复连加 2–3 次抬高合并均价，把大波段赢家磨成微利或亏损。
   */
  maxAddsPerPosition?: number;
  /** 当前持仓各标的已成交金字塔加仓次数（symbol → count，供 `maxAddsPerPosition` 校验）。 */
  addCountBySymbol?: ReadonlyMap<string, number>;
  /** 当前持仓各标的最近一次加仓成交价与时间戳（symbol → { price, atMs }，防连环同价位叠仓）。 */
  lastAddBySymbol?: ReadonlyMap<string, { price: number; atMs: number }>;
  /** 24h 顺向极端加速防穿仓缩仓门槛（默认 `18` = 18%，配合 `extreme24hMinAtr15mPct = 1.8` 触发单笔风险 `×0.50`）。 */
  extreme24hScaleThresholdPct?: number;
  extreme24hMinAtr15mPct?: number;
  extreme24hRiskScale?: number;
  /** 可选震荡态动态最大并发持仓数上限（如 BTC 4h `range_chop` 且 `ER < 0.25` 时收紧至 `1`）。 */
  effectiveMaxPositions?: number;
  /** 触发 `effectiveMaxPositions` 时的中文说明标签。 */
  chopRegimeLabel?: string;
  /** 候选标的相对当前已持同向仓位的最大 48 根 15m 滚动收益 Pearson 相关系数。 */
  sameSideCorrelationBySymbol?: ReadonlyMap<string, { long?: number; short?: number }>;
  /** 同向高相关缩仓阈值（默认 `0.70`）。 */
  sameSideCorrelationThreshold?: number;
  /** 同向高相关触发时的单笔风险缩放乘数（默认 `0.50`，WFO 4/4 切分验证有效）。 */
  sameSideCorrelationScale?: number;
  /** 同方向连亏冷却截止时间（按方向独立拦截新开仓，不影响反向与持仓管理）。 */
  directionCooldown?: {
    long?: { consecutiveLosses: number; untilMs: number };
    short?: { consecutiveLosses: number; untilMs: number };
  };
  /** 可选当前时间戳（毫秒），供同方向冷却校验注入测试时钟。 */
  nowMs?: number;
  /** 极端负资金费禁开空阈值（%；0 表示关闭，默认 0.20）。 */
  maxAdverseShortFundingRatePct?: number;
  /** 极端正资金费禁开多阈值（%；0 表示关闭，默认 0.25）。 */
  maxAdverseLongFundingRatePct?: number;
  /** 全市场格局 V2 状态（`dead_chop` 硬拦截新开仓，不影响已有持仓管理、平仓或减仓）。 */
  marketRegimeV2?: 'trend_bull' | 'trend_bear' | 'range_active' | 'dead_chop';
  /** 全市场格局 V2 风险缩放乘数（`0 < x < 1` 时与 `managedReplay.ts` 1:1 缩放单笔与同向风险上限）。 */
  marketRegimeV2RiskScale?: number;
  /** 触发全市场格局 V2 拦截或缩仓时的中文说明标签。 */
  marketRegimeV2Label?: string;
  /**
   * 可选交易剧本（缺省等同 `'trend'`）：
   * - `'sweep_reversion'`（震荡扫流动性回收）：新开仓（`!options.isAdd`）时初始止损下限按震荡几何放宽至
   *   `max(0.8%, 1.0×ATR15m)`、上限 `4.5%`、最小盈亏比 `1.6`（仍严守手续费倍数与强平距 ≥ 2.5×SL 等硬底线）；
   * - `'trend'` 或缺省：原有全部护栏 100% 保持不变。
   */
  playbook?: 'trend' | 'sweep_reversion';
}

export const MANAGED_GUARD_DEFAULTS = {
  enforceWatchTierGuard: true,
  watchTierMode: 'block',
  watchMaxRiskPercent: 1.0,
  watchMaxLeverageMajor: 10,
  watchMaxLeverageAlt: 8,
  maxDirectionalRiskPercent: 3.0,
  minInitialStopAtr15m: 2.4,
  minInitialStopPct: 1.5,
  maxInitialStopPct: 6.0,
  freeRollBonusSlots: 0,
  maxSingleNotionalEquityRatio: 1.8,
  maxAddsPerPosition: 1,
  extreme24hScaleThresholdPct: 18,
  extreme24hMinAtr15mPct: 1.8,
  extreme24hRiskScale: 0.5,
  sameSideCorrelationThreshold: 0.7,
  sameSideCorrelationScale: 0.5,
  maxAdverseShortFundingRatePct: 0.20,
  maxAdverseLongFundingRatePct: 0.25,
} as const;

/**
 * 智能托管策略风格层：解析当前配置生效的同方向相关性风险上限与关联半风险开关。
 */
export function resolveManagedStyleGuardSpec(
  config: StrategyConfig,
  managedGuard?: ManagedEntryGuardContext,
): {
  profileId: ReturnType<typeof inferManagedRiskProfile>;
  maxDirectionalRiskPercent: number;
  dynamicRiskScale: number;
  regimeV2RiskScale: number;
  allowMajorAltHalving: boolean;
  enforceWatchTierGuard: boolean;
  watchTierMode: 'block' | 'half_risk';
  maxSingleNotionalEquityRatio: number;
  minInitialStopAtr15m: number;
  minInitialStopPct: number;
  maxInitialStopPct: number;
  freeRollBonusSlots: number;
  maxAddsPerPosition: number;
  extreme24hRiskScale: number;
  sameSideCorrelationThreshold: number;
} {
  const profileId = inferManagedRiskProfile(config);
  const spec = MANAGED_RISK_PROFILES[profileId];
  const explicitDirCap = managedGuard?.maxDirectionalRiskPercent;
  const baseMaxDirectionalRiskPercent =
    explicitDirCap !== undefined && Number.isFinite(explicitDirCap) && explicitDirCap > 0
      ? explicitDirCap
      : spec.maxDirectionalRiskPercent;
  const rawScale = managedGuard?.dynamicRiskScale;
  const dynamicRiskScale =
    rawScale !== undefined && Number.isFinite(rawScale) && rawScale > 0 && rawScale < 1
      ? rawScale
      : 1;
  const rawRegimeV2Scale = managedGuard?.marketRegimeV2RiskScale;
  const regimeV2RiskScale =
    rawRegimeV2Scale !== undefined &&
    Number.isFinite(rawRegimeV2Scale) &&
    rawRegimeV2Scale > 0 &&
    rawRegimeV2Scale < 1
      ? rawRegimeV2Scale
      : 1;
  const enforceWatchTierGuard =
    managedGuard?.enforceWatchTierGuard ?? MANAGED_GUARD_DEFAULTS.enforceWatchTierGuard;
  const watchTierMode: 'block' | 'half_risk' =
    managedGuard?.watchTierMode ?? MANAGED_GUARD_DEFAULTS.watchTierMode;
  return {
    profileId,
    maxDirectionalRiskPercent: baseMaxDirectionalRiskPercent * dynamicRiskScale * regimeV2RiskScale,
    dynamicRiskScale,
    regimeV2RiskScale,
    allowMajorAltHalving: spec.allowMajorAltHalving,
    enforceWatchTierGuard,
    watchTierMode,
    maxSingleNotionalEquityRatio: spec.maxSingleNotionalEquityRatio,
    minInitialStopAtr15m: spec.minInitialStopAtr15m,
    minInitialStopPct: spec.minInitialStopPct,
    maxInitialStopPct: spec.maxInitialStopPct,
    freeRollBonusSlots: spec.freeRollBonusSlots,
    maxAddsPerPosition: spec.maxAddsPerPosition,
    extreme24hRiskScale: spec.extreme24hRiskScale,
    sameSideCorrelationThreshold: spec.sameSideCorrelationThreshold,
  };
}

/**
 * 计算单笔持仓/挂单当前剩余初始止损风险（USDT）。
 * 止损已移至保本位或盈利侧的仓位剩余下行风险为 0，不再占用同向相关性额度。
 */
export function computeExposureStopRiskUsd(
  item: Pick<DirectionalExposureItem, 'side' | 'entryPrice' | 'stopLoss' | 'quantity'>,
  fallbackStopLossPercent: number,
): number {
  if (!(item.entryPrice > 0) || !(item.quantity > 0)) return 0;
  if (item.stopLoss !== null && Number.isFinite(item.stopLoss) && item.stopLoss > 0) {
    const riskPerUnit =
      item.side === 'long'
        ? Math.max(0, item.entryPrice - item.stopLoss)
        : Math.max(0, item.stopLoss - item.entryPrice);
    return riskPerUnit * item.quantity;
  }
  const fb =
    Number.isFinite(fallbackStopLossPercent) && fallbackStopLossPercent > 0
      ? fallbackStopLossPercent
      : 2.5;
  return item.entryPrice * item.quantity * (fb / 100);
}

/**
 * 汇总多/空两个方向当前的合计初始止损风险与主流币（BTC/ETH）同向敞口状态。
 * 风控引擎与智能托管 2.0 Prompt 共享此单一真相，确保模型看到的剩余额度与代码硬校验零偏差。
 */
export function computeDirectionalRiskSummary(
  positions: Iterable<Pick<PositionView, 'symbol' | 'side' | 'entryPrice' | 'stopLoss' | 'quantity'>>,
  pendingExposures: Iterable<DirectionalExposureItem>,
  equity: number,
  fallbackStopLossPercent: number,
): DirectionalRiskSummary {
  let longRiskUsd = 0;
  let shortRiskUsd = 0;
  let hasLongMajor = false;
  let hasShortMajor = false;
  let longCount = 0;
  let shortCount = 0;

  const accumulate = (
    item: Pick<DirectionalExposureItem, 'symbol' | 'side' | 'entryPrice' | 'stopLoss' | 'quantity'>,
  ): void => {
    const riskUsd = computeExposureStopRiskUsd(item, fallbackStopLossPercent);
    if (item.side === 'long') {
      longRiskUsd += riskUsd;
      longCount += 1;
      if (isMajorSymbol(item.symbol)) hasLongMajor = true;
    } else {
      shortRiskUsd += riskUsd;
      shortCount += 1;
      if (isMajorSymbol(item.symbol)) hasShortMajor = true;
    }
  };

  for (const pos of positions) accumulate(pos);
  for (const pe of pendingExposures) accumulate(pe);

  const safeEquity = Number.isFinite(equity) && equity > 0 ? equity : 0;
  return {
    longRiskUsd,
    shortRiskUsd,
    longRiskPercent: safeEquity > 0 ? (longRiskUsd / safeEquity) * 100 : 0,
    shortRiskPercent: safeEquity > 0 ? (shortRiskUsd / safeEquity) * 100 : 0,
    hasLongMajor,
    hasShortMajor,
    longCount,
    shortCount,
  };
}

export interface RiskRejection {
  decision: Decision;
  reason: string;
}

export interface RiskVerdict {
  approved: Decision[];
  rejected: RiskRejection[];
}

/**
 * `adjust_protection` 经风控审核放行后的扩展决策形态（100% 向后兼容 `Decision`）：
 * - `stopLoss` / `takeProfit` 保留回填后的完整保护位供既有消费方读取；
 * - `stopChanged` / `targetChanged` 严格按 `tickSize` 容差标明哪一侧发生实质变更，
 *   供执行层跳过未改动侧撤单，杜绝无意义双边强撤与保护空窗。
 */
export interface ApprovedAdjust extends Decision {
  action: 'adjust_protection';
  stopChanged: boolean;
  targetChanged: boolean;
}

export function isApprovedAdjust(decision: Decision): decision is ApprovedAdjust {
  return (
    decision.action === 'adjust_protection' &&
    typeof (decision as Partial<ApprovedAdjust>).stopChanged === 'boolean' &&
    typeof (decision as Partial<ApprovedAdjust>).targetChanged === 'boolean'
  );
}

/** 统一保护位 tick 容差：消除低精度币种（TRUMP / ADA / PUMP）半 tick 舍入尾差误拒，同时严拒 ≥1 tick 真实放宽。 */
export function priceTickTolerance(refPrice: number, tickSize: number | null | undefined): number {
  const safeTick =
    typeof tickSize === 'number' && Number.isFinite(tickSize) && tickSize > 0 ? tickSize : 0;
  const safeRef = Number.isFinite(refPrice) && refPrice > 0 ? refPrice : 0;
  return Math.max(safeTick * 0.51, safeRef * 5e-5);
}

/** Symbols treated as BTC/ETH-class for the looser leverage and size caps. */

function num(value: number | null | undefined, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/* -------------------------------------------------------------------------- */
/*  Risk engine                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The hard risk layer.
 *
 * This is the component the whole design hinges on: the model proposes, the
 * runtime disposes. Every limit here is enforced after the model has spoken and
 * cannot be argued with, because the model's output is untrusted input like any
 * other. Each intervention is recorded on the decision so the account owner can
 * see exactly where the runtime overruled the model.
 */
export class RiskEngine {
  /**
   * 审核「加仓」—— 在一个已有持仓上再买一部分。
   *
   * ## 为什么不重写一份判据，而是复用 `reviewOpen`
   *
   * 加仓要守的上限与开仓**完全一样**（杠杆、名义上限、保证金占用、
   * 止损距离、盈亏比、节流）。重写一份意味着**同一批规则有两个实现**，
   * 而它们迟早会分叉 —— 那时同一笔交易在开仓时合格、在加仓时不合格，
   * 而操作员看不出为什么。
   *
   * 所以这里只做**一件事**：把"已有敞口"从额度里扣掉，
   * 然后把扣剩下的额度交给 `reviewOpen` 去判。
   *
   * ## 三个必须扣掉的东西
   *
   *   1. **持仓数**（`positionCount - 1`）—— 这一仓已经占着一个名额，
   *      不扣的话第二次加仓就会被"已达最大持仓数"挡住
   *   2. **保证金**（`marginUsed` 已由调用方传入真实值）—— 加仓要与已有仓位
   *      共享同一个 `maxMarginUsage` 预算
   *   3. **名义价值上限** —— 这里最容易被忽略：`maxNotionalByRatio` 是
   *      **单个仓位**的上限，所以加仓后 `已有 + 新增` 不能超过它。
   *      `reviewOpen` 只会拿"新增"去比，所以本方法先把新增削到剩余额度。
   */
  private reviewAdd(
    decision: Decision,
    env: RiskEnvironment,
  ): { ok: true; decision: Decision } | { ok: false; reason: string } {
    const position = env.positions.get(decision.symbol);
    if (!position) {
      return { ok: false, reason: `${decision.symbol} 没有持仓，不能加仓（要新开请用 open_long/open_short）。` };
    }

    /* P1-6：加仓执行层仅支持市价单；若模型提限价加仓必须显式拒单，杜绝静默变市价。 */
    if (decision.entryType === 'limit') {
      return {
        ok: false,
        reason: `${decision.symbol} 加仓当前仅支持市价单，禁止限价加仓（避免限价指令被执行层静默转为市价成交）。`,
      };
    }

    /*
     * 方向沿用已有持仓方向 —— `add_to_position` 本身不带多空后缀，语义就是同向加仓。
     * ⚠️ 历史 bug：曾错写成 `decision.action === 'add_to_position'`（恒为 true），
     * 导致所有空头加仓 100% 被误判为"方向不符"而拒绝。
     */
    const wantsLong = position.side === 'long';

    const snapshot = env.snapshots.get(decision.symbol);
    const price = snapshot?.price ?? position.markPrice;
    if (!Number.isFinite(price) || !(price > 0)) {
      return { ok: false, reason: `${decision.symbol} 没有可用价格，无法计算加仓额度。` };
    }
    if (
      !Number.isFinite(env.account.equity) ||
      env.account.equity <= 0 ||
      !Number.isFinite(env.account.marginUsed) ||
      env.account.marginUsed < 0 ||
      !Number.isFinite(env.account.availableBalance) ||
      !Number.isFinite(env.account.positionCount) ||
      env.account.positionCount < 0
    ) {
      return { ok: false, reason: '账户风控数据包含非有限值或非法负数，拒绝加仓。' };
    }
    if (
      !Number.isFinite(position.notional) ||
      position.notional < 0 ||
      !Number.isFinite(position.quantity) ||
      position.quantity <= 0
    ) {
      return { ok: false, reason: `${decision.symbol} 持仓规模数据无效，拒绝加仓。` };
    }

    /*
     * ⚠️ **加仓的保证金必须按持仓的真实杠杆算**（2026-11-10 修复）。
     *
     * 执行层加仓不调 `setLeverage`（交易所上一个标的只有一个杠杆），保证金按
     * `local.leverage` 实扣。提前算出真实杠杆，使 `marginBasedLimit` 下的名义额度
     * 与 `reviewOpen` §9 的保证金约束口径完全一致。
     */
    const risk = env.config.riskControl;
    const addLeverage = position.leverage > 0 ? position.leverage : decision.leverage;
    const configuredMaxLev = isMajorSymbol(decision.symbol)
      ? risk.btcEthMaxLeverage
      : risk.altcoinMaxLeverage;
    const exchangeMaxLev = env.exchangeMaxLeverageOf?.(decision.symbol) ?? null;
    const maxLeverage =
      exchangeMaxLev !== null && exchangeMaxLev > 0
        ? Math.min(configuredMaxLev, exchangeMaxLev)
        : configuredMaxLev;
    const effectiveLeverage =
      addLeverage > 0
        ? Math.min(Math.round(addLeverage), maxLeverage)
        : Math.min(risk.defaultLeverage, maxLeverage);

    /* 同一持仓金字塔加仓次数硬上限（稳健/平衡 1 次，进取 2 次）。 */
    const addProfileSpec = MANAGED_RISK_PROFILES[inferManagedRiskProfile(env.config)];
    if (env.managedGuard !== undefined) {
      const maxAdds =
        env.managedGuard.maxAddsPerPosition !== undefined &&
        Number.isFinite(env.managedGuard.maxAddsPerPosition)
          ? Math.max(0, Math.floor(env.managedGuard.maxAddsPerPosition))
          : env.managedGuard.maxAddsPerPosition === Number.POSITIVE_INFINITY
            ? Number.POSITIVE_INFINITY
            : addProfileSpec.maxAddsPerPosition;
      const existingAdds = env.managedGuard.addCountBySymbol?.get(decision.symbol) ?? 0;
      if (Number.isFinite(maxAdds) && existingAdds >= maxAdds) {
        return {
          ok: false,
          reason:
            `金字塔加仓次数已达上限（智能托管硬护栏）：${decision.symbol} 本笔持仓已加仓 ${existingAdds}/${maxAdds} 次，` +
            `禁止高位继续叠仓抬高均价与放大手续费，请继续 hold 交由宽追踪与远端止盈管理。`,
        };
      }
      if (existingAdds >= 1) {
        const lastAdd = env.managedGuard.lastAddBySymbol?.get(decision.symbol);
        const nowMs = env.managedGuard.nowMs ?? Date.now();
        if (
          lastAdd &&
          Number.isFinite(lastAdd.atMs) &&
          lastAdd.atMs > 0 &&
          nowMs - lastAdd.atMs < MIN_PYRAMID_ADD_INTERVAL_MS
        ) {
          const remainMin = Math.max(
            1,
            Math.ceil((MIN_PYRAMID_ADD_INTERVAL_MS - (nowMs - lastAdd.atMs)) / 60_000),
          );
          const minIntervalMin = Math.round(MIN_PYRAMID_ADD_INTERVAL_MS / 60_000);
          return {
            ok: false,
            reason:
              `连环加仓冷却拦截（智能托管硬护栏）：${decision.symbol} 距上次加仓未满 ${minIntervalMin} 分钟` +
              `（还需等待 ${remainMin} 分钟），禁止短时连续叠仓抬高均价并压缩止损呼吸空间。`,
          };
        }
        if (lastAdd && Number.isFinite(lastAdd.price) && lastAdd.price > 0 && price > 0) {
          const atr15mPct =
            env.managedGuard.radarBySymbol.get(decision.symbol)?.atr15mPct ??
            env.managedGuard.atr15mBySymbol?.get(decision.symbol) ??
            null;
          const favorableStepPct =
            (((wantsLong ? price - lastAdd.price : lastAdd.price - price) / lastAdd.price) * 100);
          const minStepPct = Math.max(
            MIN_PYRAMID_STEP_PCT,
            typeof atr15mPct === 'number' && Number.isFinite(atr15mPct) && atr15mPct > 0
              ? atr15mPct * MIN_PYRAMID_STEP_ATR15M
              : 0,
          );
          if (favorableStepPct + 1e-9 < minStepPct) {
            return {
              ok: false,
              reason:
                `同价位叠仓拦截（智能托管硬护栏）：${decision.symbol} 现价 ${price} 相对上次加仓价 ${lastAdd.price} ` +
                `仅顺向推进 ${favorableStepPct.toFixed(2)}%（要求 ≥ ${minStepPct.toFixed(2)}%，即 max(${MIN_PYRAMID_STEP_PCT.toFixed(1)}%, ${MIN_PYRAMID_STEP_ATR15M.toFixed(1)}×ATR15m)），` +
                `禁止在原地重复叠仓锁死呼吸空间。`,
            };
          }
        }
      }
    }

    /* 单仓名义上限减去已有敞口，剩下的才是这次能加的。适配 marginBasedLimit 口径，同时严守智能托管单仓名义硬上限。 */
    const useMarginLimit = risk.marginBasedLimit === true;
    const maxRatio = isMajorSymbol(decision.symbol)
      ? risk.btcEthMaxPositionValueRatio
      : risk.altcoinMaxPositionValueRatio;
    let cap: number;
    let room: number;
    if (useMarginLimit) {
      const maxAllowedMargin = env.account.equity * (risk.maxMarginUsage / 100);
      const marginHeadroom = Math.max(0, maxAllowedMargin - env.account.marginUsed);
      const spendable = Math.min(marginHeadroom, Math.max(0, env.account.availableBalance));
      room = spendable * Math.max(effectiveLeverage, 1);
      cap = position.notional + room;
    } else {
      cap = env.account.equity * maxRatio;
      room = cap - position.notional;
    }

    let cappedByManagedNotionalRatio = false;
    let managedSingleRatio = 0;
    if (env.managedGuard !== undefined) {
      managedSingleRatio =
        env.managedGuard.maxSingleNotionalEquityRatio !== undefined &&
        Number.isFinite(env.managedGuard.maxSingleNotionalEquityRatio) &&
        env.managedGuard.maxSingleNotionalEquityRatio >= 0
          ? env.managedGuard.maxSingleNotionalEquityRatio
          : addProfileSpec.maxSingleNotionalEquityRatio;
      if (managedSingleRatio > 0 && env.account.equity > 0) {
        const managedCap = env.account.equity * managedSingleRatio;
        const managedRoom = managedCap - position.notional;
        if (managedRoom < room) {
          room = managedRoom;
          cap = managedCap;
          cappedByManagedNotionalRatio = true;
        }
      }
    }

    const exchangeMinForRoom = Math.max(0, env.minNotionalOf(decision.symbol));
    if (
      !Number.isFinite(risk.maxMarginUsage) ||
      risk.maxMarginUsage < 0 ||
      !Number.isFinite(maxRatio) ||
      maxRatio < 0 ||
      !Number.isFinite(room) ||
      !(room > 0) ||
      (cappedByManagedNotionalRatio && exchangeMinForRoom > 0 && room < exchangeMinForRoom)
    ) {
      return {
        ok: false,
        reason: cappedByManagedNotionalRatio
          ? `${decision.symbol} 当前敞口 $${position.notional.toFixed(2)} 已逼近/达到单仓名义硬上限 ` +
            `$${cap.toFixed(2)}（权益 ${managedSingleRatio.toFixed(1)}×，剩余空间 $${Math.max(0, room).toFixed(2)}），禁止继续加仓放大波动与手续费。`
          : useMarginLimit
            ? `${decision.symbol} 可用保证金或保证金占用已达上限（当前敞口 $${position.notional.toFixed(2)}），没有加仓空间。`
            : `${decision.symbol} 的敞口 $${position.notional.toFixed(2)} 已达单仓上限 ` +
              `$${cap.toFixed(2)}（权益的 ${maxRatio} 倍），没有加仓空间。`,
      };
    }

    /*
     * ⚠️ **漏填金额时不能默认"加满"。**
     *
     * 原来写的是 `requested > 0 ? Math.min(requested, room) : room` —— 模型只要
     * 漏掉 `position_size_usd`（提示词只说"带上 position_size_usd"，没说漏了会怎样），
     * 这笔加仓就被顶到单仓名义上限的剩余额度。**默认值的方向与安全相反**，
     * 而漏填恰恰是模型出错时的样子。
     *
     * 对照新开仓：`reviewOpen` 遇到没给金额时取 `min(上限, 权益 × 10%)` —— 保守的
     * 那一边。加仓用同一个兜底，"模型忘记填金额"在两个动作上得到同一种待遇，
     * 操作员只需要记住一条规则。
     */
    const requested = num(decision.positionSizeUsd, 0);
    const missingAmount = !(requested > 0);
    const fallback = Math.min(room, env.account.equity * 0.1);
    const capped = missingAmount ? fallback : Math.min(requested, room);
    const adjustments = [
      ...(requested > room
        ? [
            useMarginLimit
              ? `加仓名义已从 $${requested.toFixed(2)} 削到 $${capped.toFixed(2)}（保证金上限剩余额度）。`
              : `加仓名义已从 $${requested.toFixed(2)} 削到 $${capped.toFixed(2)}（单仓上限剩余额度）。`,
          ]
        : []),
      ...(missingAmount
        ? [
            `模型没有给出加仓金额，已按权益的 10%（$${fallback.toFixed(2)}）执行，` +
              `而不是可用的剩余额度 $${room.toFixed(2)} —— 漏填不等于要加满。`,
          ]
        : []),
    ];

    /* P1-6 已在入口拦截 limit 加仓，此处加仓成交参考价恒为市价 price。 */
    const addEntryPrice = price;
    const oldStopForRisk = position.stopLoss;
    const oldStopValidForRisk =
      oldStopForRisk !== null &&
      oldStopForRisk > 0 &&
      (wantsLong ? oldStopForRisk < addEntryPrice : oldStopForRisk > addEntryPrice);
    const proposedStopForRisk =
      decision.stopLoss !== null &&
      decision.stopLoss > 0 &&
      (wantsLong ? decision.stopLoss < addEntryPrice : decision.stopLoss > addEntryPrice)
        ? decision.stopLoss
        : null;
    const effectiveAddStopForRisk =
      oldStopValidForRisk && proposedStopForRisk !== null
        ? wantsLong
          ? Math.max(oldStopForRisk, proposedStopForRisk)
          : Math.min(oldStopForRisk, proposedStopForRisk)
        : (proposedStopForRisk ?? (oldStopValidForRisk ? oldStopForRisk : null));

    const prospectiveAddedQty = addEntryPrice > 0 ? capped / addEntryPrice : 0;
    const prospectiveTotalQty = position.quantity + prospectiveAddedQty;
    const prospectiveMergedEntry =
      prospectiveTotalQty > 0
        ? (position.quantity * position.entryPrice + prospectiveAddedQty * addEntryPrice) /
          prospectiveTotalQty
        : position.entryPrice;

    /*
     * 零风险金字塔加仓判定：
     * 仅当本次加仓后的有效合并止损位于合并均价的保本/盈利侧（`mergedAtBreakeven`）时，
     * 整笔合并仓位才真正不产生新增同向下行风险，方可豁免同向相关性风险额度占用；
     * 若仅原仓位已保本但高位大幅加仓拉高均价而未同步抬高止损，会产生真实新增下行风险，绝不可豁免。
     */
    const mergedAtBreakeven =
      effectiveAddStopForRisk !== null &&
      (wantsLong
        ? effectiveAddStopForRisk >= prospectiveMergedEntry - 1e-9
        : effectiveAddStopForRisk <= prospectiveMergedEntry + 1e-9);
    const isZeroRiskAdd = mergedAtBreakeven;

    /*
     * 止血 A（防贴脸扫损呼吸空间护栏）：
     * 实盘取证（HYPEUSDT #116 / MANTRAUSDT #112）：在 +0.9R 1m 尖顶追买滚仓并将合并止损贴到现价下方
     * 0.04–0.5×ATR 噪音区，导致 30 分钟内正常回踩一口扫光整单仅赚 +$0.03（倒交手续费）。
     * 智能托管模式下强制校验加仓后合并止损距现价 ≥ 1.2×ATR15m，从物理层杜绝高位追买锁死在噪音区。
     */
    if (env.managedGuard !== undefined && effectiveAddStopForRisk !== null && addEntryPrice > 0) {
      const addStyleSpec = resolveManagedStyleGuardSpec(env.config, env.managedGuard);
      const minBreathAtr = addStyleSpec.profileId === 'aggressive' ? 1.0 : 1.2;
      const pyramidMinR = addStyleSpec.profileId === 'aggressive' ? 1.0 : 1.5;
      const atr15mPct =
        env.managedGuard.radarBySymbol.get(decision.symbol)?.atr15mPct ??
        env.managedGuard.atr15mBySymbol?.get(decision.symbol) ??
        null;
      if (typeof atr15mPct === 'number' && Number.isFinite(atr15mPct) && atr15mPct > 0) {
        const addStopDistPct = (Math.abs(addEntryPrice - effectiveAddStopForRisk) / addEntryPrice) * 100;
        const addStopDistAtr = addStopDistPct / atr15mPct;
        if (addStopDistAtr + 1e-9 < minBreathAtr) {
          return {
            ok: false,
            reason:
              `滚仓防贴脸扫损拦截（呼吸空间护栏）：${decision.symbol} 加仓后合并止损 ${effectiveAddStopForRisk} ` +
              `距现价 ${addEntryPrice} 仅 ${addStopDistAtr.toFixed(2)}×ATR15m（${addStopDistPct.toFixed(2)}% < ${minBreathAtr.toFixed(1)}×ATR15m=${(atr15mPct * minBreathAtr).toFixed(2)}%），` +
              `高位追买加仓会把整单锁进正常波动扫损区。请待浮盈 ≥ +${pyramidMinR.toFixed(1)}R 且合并止损留足 ≥ ${minBreathAtr.toFixed(1)}×ATR15m 空间后再滚仓。`,
          };
        }
      }
    }

    const aiNativeAddGuard = activeAiNativeGuardOf(env);
    const inheritedStopForAdd =
      aiNativeAddGuard !== undefined &&
      (decision.stopLoss === null || !(decision.stopLoss > 0)) &&
      oldStopValidForRisk
        ? oldStopForRisk
        : decision.stopLoss;

    let verdict = this.reviewOpen(
      {
        ...decision,
        action: wantsLong ? 'open_long' : 'open_short',
        positionSizeUsd: capped,
        leverage: addLeverage,
        stopLoss: inheritedStopForAdd,
      },
      {
        ...env,
        /* 这一仓已占着名额 —— 不扣掉的话加仓会被"最大持仓数"挡住。 */
        account: { ...env.account, positionCount: Math.max(0, env.account.positionCount - 1) },
        /* 加仓不占新的"开仓节流"额度的一部分吗？占 —— 它确实是一笔新的入场。 */
      },
      /*
       * ⚠️ **加仓必须豁免"同标的重入"里"已有持仓"那一半、整仓风险预算下限与人为 minPositionSize。**
       *
       * 加仓的语义就是"在已有持仓上再买一部分"，不豁免的话这条新判据会把
       * 每一笔加仓都拦死。`pending` 那一半**不豁免**：同标的既有持仓又有挂单
       * 本身就是缺口留下的异常状态，这时再加仓会让两笔敞口叠加，
       * 绕过上面按 `position.notional` 算的单仓名义上限。
       * 同时 `isAdd: true` 豁免整仓单笔风险预算下限与人为 `minPositionSize`（仅守 `exchangeMin`）；
       * 当 `isZeroRiskAdd === true` 时进一步豁免同向相关性风险额度占用。
       */
      {
        allowExistingPosition: true,
        isAdd: true,
        skipDirectionalRiskGuard: isZeroRiskAdd,
        mergedEntryPriceForLiq: prospectiveMergedEntry,
        effectiveStopForLiq: effectiveAddStopForRisk,
      },
    );

    if (!verdict.ok) return verdict;

    /*
     * 降杠杆时（Step 3/6c 压低了杠杆）原仓位在逐仓模式下也会按新杠杆重算所需保证金：
     * 必须把原仓位补足差额 `repriceDelta` 从可用保证金/保证金上限中先行扣减后再复核加仓，
     * 使风控批内扣减、加仓名义上限与执行层 `setLeverage` 保持严格一致。
     */
    const currentExistingLev = position.leverage > 0 ? position.leverage : effectiveLeverage;
    if (
      currentExistingLev > 0 &&
      verdict.decision.leverage < currentExistingLev &&
      position.notional > 0
    ) {
      const currentExistingMargin =
        Number.isFinite(position.marginUsed) && position.marginUsed > 0
          ? position.marginUsed
          : position.notional / currentExistingLev;
      const newExistingMargin = position.notional / Math.max(verdict.decision.leverage, 1);
      const repriceDelta = Math.max(0, newExistingMargin - currentExistingMargin);
      if (repriceDelta > 1e-9) {
        const maxAllowedMargin = env.account.equity * (risk.maxMarginUsage / 100);
        const adjustedMarginUsed = env.account.marginUsed + repriceDelta;
        if (env.account.availableBalance + 1e-9 < repriceDelta) {
          return {
            ok: false,
            reason:
              `${decision.symbol} 需降杠杆至 ${verdict.decision.leverage}x（满足强平距约束），` +
              `但可用余额 $${env.account.availableBalance.toFixed(2)} 不足以补足原仓位追加保证金 $${repriceDelta.toFixed(2)}。`,
          };
        }
        if (adjustedMarginUsed > maxAllowedMargin + 1e-9) {
          return {
            ok: false,
            reason:
              `${decision.symbol} 需降杠杆至 ${verdict.decision.leverage}x（满足强平距约束），` +
              `补足原仓位保证金后占用 $${adjustedMarginUsed.toFixed(2)} 将超过上限 $${maxAllowedMargin.toFixed(2)}（${risk.maxMarginUsage}%）。`,
          };
        }
        const adjustedAvail = Math.max(0, env.account.availableBalance - repriceDelta);
        let cappedAfterReprice = capped;
        if (useMarginLimit) {
          const marginHeadroomAfter = Math.max(0, maxAllowedMargin - adjustedMarginUsed);
          const spendableAfter = Math.min(marginHeadroomAfter, adjustedAvail);
          const roomAfter = spendableAfter * Math.max(verdict.decision.leverage, 1);
          if (!(roomAfter > 0)) {
            return {
              ok: false,
              reason: `${decision.symbol} 降杠杆补足原仓位保证金后可用保证金不足，没有加仓空间。`,
            };
          }
          cappedAfterReprice = Math.min(capped, roomAfter);
        }
        const prospectiveAddedQtyAfter = addEntryPrice > 0 ? cappedAfterReprice / addEntryPrice : 0;
        const prospectiveTotalQtyAfter = position.quantity + prospectiveAddedQtyAfter;
        const prospectiveMergedEntryAfter =
          prospectiveTotalQtyAfter > 0
            ? (position.quantity * position.entryPrice + prospectiveAddedQtyAfter * addEntryPrice) /
              prospectiveTotalQtyAfter
            : position.entryPrice;
        verdict = this.reviewOpen(
          {
            ...decision,
            action: wantsLong ? 'open_long' : 'open_short',
            positionSizeUsd: cappedAfterReprice,
            leverage: addLeverage,
            stopLoss: inheritedStopForAdd,
          },
          {
            ...env,
            account: {
              ...env.account,
              positionCount: Math.max(0, env.account.positionCount - 1),
              marginUsed: adjustedMarginUsed,
              availableBalance: adjustedAvail,
            },
          },
          {
            allowExistingPosition: true,
            isAdd: true,
            skipDirectionalRiskGuard: isZeroRiskAdd,
            mergedEntryPriceForLiq: prospectiveMergedEntryAfter,
            effectiveStopForLiq: effectiveAddStopForRisk,
          },
        );
        if (!verdict.ok) return verdict;
      }
    }

    /*
     * ⚠️ **加仓不能放松已有保护**（2026-11-10 修复）。
     *
     * `reviewOpen` 第 4/5 步会给缺失的止损/止盈填兜底值，所以它返回的
     * `stopLoss` 永远不是 null —— 执行层 `decision.stopLoss ?? local.stop_loss`
     * 的"沿用旧的"分支因此不可达：一个已上移到保本/移动止损的多头止损 108，
     * 会被一次加仓换成按现价 2.5% 兜底的 107.25；模型显式给更低的止损也照单全收。
     * 止盈同理被兜底值覆盖。
     *
     * 规则（与 `reviewAdjust` 的棘轮同一口径，只收紧）：
     *   · 止损取**更紧**的那个：多头 max(新, 旧)、空头 min(新, 旧)。
     *     `reviewOpen` 已按新止损（更宽或相等）核过风险，取更紧只会让风险更小。
     *     旧止损已在现价错误一侧（不该发生）时不采用它，交给新止损。
     *   · 模型没给止盈时沿用持仓原止盈（在正确一侧才用），不被兜底值覆盖。
     */
    const isLongPos = position.side === 'long';
    const protectAdjustments: string[] = [];
    let addStop = verdict.decision.stopLoss;
    const oldStop = position.stopLoss;
    const oldStopValid =
      oldStop !== null && oldStop > 0 && (isLongPos ? oldStop < price : oldStop > price);
    if (oldStopValid && addStop !== null && addStop > 0) {
      const looser = isLongPos ? addStop < oldStop : addStop > oldStop;
      if (looser) {
        protectAdjustments.push(
          `加仓不放松止损：新止损 ${addStop} 比现有止损 ${oldStop} 更宽，已保留现有止损。`,
        );
        addStop = oldStop;
      }
    }
    /*
     * 止血 A 兜底闭环：若模型未给 stopLoss 而由 reviewOpen 兜底生成了更紧的 fallback 止损，
     * 或棘轮取整后与前检值不同，在最终 addStop 上再核验一次 ≥ minBreathAtr×ATR15m（进取 1.0 / 稳健·平衡 1.2）呼吸空间，杜绝绕过。
     */
    if (
      env.managedGuard !== undefined &&
      addStop !== null &&
      addStop > 0 &&
      addStop !== effectiveAddStopForRisk &&
      addEntryPrice > 0
    ) {
      const addFallbackStyleSpec = resolveManagedStyleGuardSpec(env.config, env.managedGuard);
      const minBreathAtr = addFallbackStyleSpec.profileId === 'aggressive' ? 1.0 : 1.2;
      const atr15mPct =
        env.managedGuard.radarBySymbol.get(decision.symbol)?.atr15mPct ??
        env.managedGuard.atr15mBySymbol?.get(decision.symbol) ??
        null;
      if (typeof atr15mPct === 'number' && Number.isFinite(atr15mPct) && atr15mPct > 0) {
        const finalDistPct = (Math.abs(addEntryPrice - addStop) / addEntryPrice) * 100;
        const finalDistAtr = finalDistPct / atr15mPct;
        if (finalDistAtr + 1e-9 < minBreathAtr) {
          return {
            ok: false,
            reason:
              `滚仓防贴脸扫损拦截（呼吸空间护栏）：${decision.symbol} 最终生效止损 ${addStop} ` +
              `距现价 ${addEntryPrice} 仅 ${finalDistAtr.toFixed(2)}×ATR15m（${finalDistPct.toFixed(2)}% < ${minBreathAtr.toFixed(1)}×ATR15m=${(atr15mPct * minBreathAtr).toFixed(2)}%），` +
              `禁止贴脸滚仓。`,
          };
        }
      }
    }
    let addTarget = verdict.decision.takeProfit;
    const modelGaveTarget = decision.takeProfit !== null && decision.takeProfit > 0;
    const oldTarget = position.takeProfit;
    if (
      !modelGaveTarget &&
      oldTarget !== null &&
      oldTarget > 0 &&
      (isLongPos ? oldTarget > price : oldTarget < price)
    ) {
      addTarget = oldTarget;
      protectAdjustments.push(`模型没有给出新止盈，沿用持仓原止盈 ${oldTarget}。`);
    }

    /*
     * 把动作改回 `add_to_position` —— `reviewOpen` 返回的 decision 里
     * action 被换成了 `open_long` / `open_short`，而执行层靠 action 分支。
     * 忘了改回去的话，一笔加仓会被当成**新开一个仓位**去执行，
     * 而那个标的已经有仓了 —— 交易所那一侧会变成加仓（同向），
     * 但本地会插入第二行持仓，账目从此错位。
     */
    return {
      ok: true,
      decision: {
        ...verdict.decision,
        action: 'add_to_position',
        stopLoss: addStop,
        takeProfit: addTarget,
        adjustments: [...verdict.decision.adjustments, ...adjustments, ...protectAdjustments],
      },
    };
  }

  /**
   * 审核「减仓」—— 平掉已有持仓的一部分。
   *
   * ## 它为什么比加仓简单得多
   *
   * 减仓**只降低风险**：敞口变小、保证金释放、爆仓价变远。
   * 唯一需要守的两条是"有仓可减"和"减的量合法"（大于零、不超过持仓）。
   *
   * ## 参考价必须写进 decision
   *
   * 执行层按 `positionSizeUsd` 换算数量。减仓的"名义价值"= 要减掉的那部分的名义，
   * 所以这里按**现价 × 要减的数量**算出来 —— 让执行层不需要再去猜数量。
   */
  private reviewReduce(
    decision: Decision,
    env: RiskEnvironment,
  ): { ok: true; decision: Decision } | { ok: false; reason: string } {
    const position = env.positions.get(decision.symbol);
    if (!position) {
      return { ok: false, reason: `${decision.symbol} 没有持仓，无法减仓。` };
    }

    const snapshot = env.snapshots.get(decision.symbol);
    const price = snapshot?.price ?? position.markPrice;
    if (!Number.isFinite(price) || !(price > 0)) {
      return { ok: false, reason: `${decision.symbol} 没有可用价格，无法计算减仓数量。` };
    }
    if (!Number.isFinite(position.quantity) || !(position.quantity > 0)) {
      return { ok: false, reason: `${decision.symbol} 持仓数量无效，无法计算减仓数量。` };
    }

    const reduceQty = num(decision.reduceQuantity, 0);
    const reducePercent = num(decision.reducePercent, 0);

    let fraction = 0;
    if (reduceQty > 0) {
      fraction = reduceQty / position.quantity;
    } else if (reducePercent > 0) {
      fraction = reducePercent / 100;
    } else {
      return {
        ok: false,
        reason: '减仓要给出 reduce_percent（1–100）或 reduce_quantity，两个都没给。',
      };
    }

    if (!Number.isFinite(fraction) || !(fraction > 0)) {
      return { ok: false, reason: '减仓比例必须大于 0。' };
    }
    if (fraction >= 1) {
      return {
        ok: false,
        reason: '减仓比例不能达到 100% —— 要全部平掉请用 close_long / close_short。',
      };
    }

    /*
     * P1-4：按交易所实际步长（stepSize）量化真实可减数量 `actualCutQty`，
     * 并在风控层拦截 `actualCutQty <= 0`（如 BTC 0.002 × 30% → 0）或 `actualCutQty >= position.quantity`
     * 以及减完后低于最小下单量的残仓，避免放行后执行层静默跳过或留下无法保护的碎片残仓。
     */
    const cutQty = position.quantity * fraction;
    const actualCutQty = env.quantityFor(decision.symbol, cutQty * price, price);
    if (!Number.isFinite(actualCutQty) || !(actualCutQty > 0)) {
      return {
        ok: false,
        reason:
          `本次减仓 ${(fraction * 100).toFixed(0)}%（理论数量 ${cutQty}）按交易所步长（stepSize）向下取整后实际可减数量为 0 —— ` +
          '持仓过小或减仓比例过低，无法按最小变动单位拆分；请调大减仓比例、直接全部平仓（close_long / close_short）或继续持有。',
      };
    }
    if (actualCutQty >= position.quantity - 1e-12) {
      return {
        ok: false,
        reason:
          `按交易所步长取整后的实际减仓数量 ${actualCutQty} 已达到或超过当前持仓 ${position.quantity} —— ` +
          '部分减仓等同全平，请改用 close_long / close_short 全部平仓。',
      };
    }
    const remaining = position.quantity - actualCutQty;
    const minQty = env.quantityFor(decision.symbol, env.minNotionalOf(decision.symbol), price);
    if (minQty > 0 && actualCutQty < minQty) {
      return {
        ok: false,
        reason:
          `本次减仓 ${(fraction * 100).toFixed(0)}%（实际取整数量 ${actualCutQty}）低于该标的最小下单量 ${minQty} —— ` +
          '避免碎片化微幅切仓；请调大减仓比例、直接全部平仓（close_long / close_short）或继续持有守 TP/移动止损。',
      };
    }
    if (minQty > 0 && remaining < minQty) {
      return {
        ok: false,
        reason:
          `减仓 ${actualCutQty}（约 ${(fraction * 100).toFixed(0)}%）之后只剩 ${remaining}，低于该标的的最小下单量 ${minQty} —— ` +
          '那样剩下的残仓既挂不了保护单也减不动。要么少减一点，要么直接全部平掉。',
      };
    }

    /*
     * ⚠️ **减仓顺带的止损/止盈必须过与 `reviewAdjust` 同一套校验**（2026-11-10 修复）。
     *
     * 解析器对所有动作都保留 `stop_loss` / `take_profit`，执行层减仓后按
     * `decision.stopLoss ?? local.stop_loss` 重挂保护。以前这里原样透传，于是：
     *   · 多头止损已上移到 108、模型顺手写 100 → 交易所止损被放松，棘轮被绕过；
     *   · 写在现价错误一侧 → 交易所拒单（会立即触发）→ §2.6 把剩余仓位整个平掉。
     *
     * 减仓本身只降风险，所以**不因保护位不合格而拒绝减仓**：不合格的那一个丢弃
     * （置 null = 执行层沿用持仓原保护），并记一条 adjustment 说清。
     */
    const protectAdjustments: string[] = [];
    let stopLoss = decision.stopLoss;
    if (stopLoss !== null) {
      const problem = this.followupStopProblem(stopLoss, price, position, env);
      if (problem) {
        protectAdjustments.push(`减仓附带的止损 ${stopLoss} 未采用（${problem}），沿用持仓原止损。`);
        stopLoss = null;
      } else if (position.stopLoss !== null && position.stopLoss > 0) {
        /* 落在 tick 舍入容差内的微小反向尾差自动吸附到原止损，不放宽保护。 */
        const isLong = position.side === 'long';
        if ((isLong && stopLoss < position.stopLoss) || (!isLong && stopLoss > position.stopLoss)) {
          stopLoss = position.stopLoss;
        }
      }
    }
    let takeProfit = decision.takeProfit;
    if (takeProfit !== null) {
      const isLong = position.side === 'long';
      const wrongSide = !(takeProfit > 0) || (isLong ? !(takeProfit > price) : !(takeProfit < price));
      if (wrongSide) {
        protectAdjustments.push(
          `减仓附带的止盈 ${takeProfit} 未采用（${isLong ? '多头止盈必须在现价之上' : '空头止盈必须在现价之下'}，现价 ${price}），沿用持仓原止盈。`,
        );
        takeProfit = null;
      }
    }

    return {
      ok: true,
      decision: {
        ...decision,
        stopLoss,
        takeProfit,
        /* 执行层按实际量化后的可减数量与名义下单，与滚动持仓口径严格一致。 */
        quantity: actualCutQty,
        positionSizeUsd: actualCutQty * price,
        leverage: position.leverage,
        adjustments: [...decision.adjustments, ...protectAdjustments],
      },
    };
  }

  /**
   * 对"已有持仓上的新止损"做与 `reviewAdjust` 相同的三条判断：
   * 在保护一侧、距离盖过往返成本的若干倍、只能朝有利方向移（棘轮，含统一 tickSize 容差）。
   * 合格返回 null，不合格返回原因。
   */
  private followupStopProblem(
    stop: number,
    price: number,
    position: { symbol?: string; side: string; stopLoss: number | null },
    env: RiskEnvironment,
  ): string | null {
    const isLong = position.side === 'long';
    if (!(stop > 0)) return '止损价必须大于 0';
    if (isLong && !(stop < price)) return `多头止损必须在现价 ${price} 之下`;
    if (!isLong && !(stop > price)) return `空头止损必须在现价 ${price} 之上`;

    const risk = env.config.riskControl;
    const feeMultiple = risk.minStopLossFeeMultiple;
    const observed = env.roundTripFeeRate;
    const roundTripFeeRate =
      typeof observed === 'number' && Number.isFinite(observed) && observed > 0
        ? observed
        : risk.fallbackRoundTripFeeRate;
    const distancePercent = (Math.abs(price - stop) / price) * 100;
    const minPercent = roundTripFeeRate * feeMultiple * 100;
    if (feeMultiple > 0 && distancePercent + 1e-9 < minPercent) {
      return `止损距离 ${distancePercent.toFixed(3)}% 低于往返成本的 ${feeMultiple} 倍（${minPercent.toFixed(3)}%）`;
    }

    const old = position.stopLoss;
    if (old !== null && old > 0) {
      const tick = position.symbol ? (env.tickSizeOf?.(position.symbol) ?? null) : null;
      const tol = priceTickTolerance(old, tick);
      if (isLong && stop < old - tol) return `多头止损只能往上移（当前 ${old}）`;
      if (!isLong && stop > old + tol) return `空头止损只能往下移（当前 ${old}）`;
    }
    return null;
  }

  /**
   * 审核「调整保护位」。
   *
   * ## 它为什么需要独立审核，而不是直接放行
   *
   * 这个动作**不改变持仓数量、不占用保证金**，所以它看起来"无害"。
   * 但它能造成两种很坏的后果：
   *
   *   1. **把止损移到错误的一侧** —— 多头止损放到现价之上，
   *      交易所会立刻触发它，等于市价平仓（而模型以为自己只是"设了个止损"）
   *   2. **把止损设得离现价太近** —— 下一根 K 线的正常波动就扫掉它，
   *      于是这笔交易的结局由噪音决定，而不是由判断决定
   *
   * 两个都是 §2.1「模型提议、运行时裁决」要拦的东西：
   * **模型的意图可能是对的（"这笔该保护一下"），而它填的数字可能不成立。**
   *
   * ## 与 `reviewOpen` 共用同一批评据
   *
   * 止损必须在正确一侧、距离必须 ≥ 往返成本的若干倍 —— 这两条在开仓时
   * 已经有一份实现（第 6 条与 `minStopLossFeeMultiple`）。**这里用同一份判断**
   * （同一套 `roundTripFeeRate` 回退逻辑），否则同一个止损在开仓时合格、
   * 移动时不合格，而操作员看不出为什么。
   */
  private reviewAdjust(
    decision: Decision,
    env: RiskEnvironment,
  ): { ok: true; decision: ApprovedAdjust } | { ok: false; reason: string } {
    const position = env.positions.get(decision.symbol);
    if (!position) {
      return { ok: false, reason: `${decision.symbol} 没有持仓，无法调整保护位。` };
    }

    const snapshot = env.snapshots.get(decision.symbol);
    const price = snapshot?.price ?? position.markPrice ?? position.entryPrice;
    if (!Number.isFinite(price) || !(price > 0)) {
      return { ok: false, reason: `${decision.symbol} 拿不到现价，无法判断保护位是否有效。` };
    }

    const isLong = position.side === 'long';
    const stop = decision.stopLoss;
    const target = decision.takeProfit;

    if (stop === null && target === null) {
      return { ok: false, reason: '要调整保护位，但止损和止盈两个都没给。' };
    }

    /*
     * 止损必须在**保护**的一侧。
     *
     * 多头止损 ≥ 现价 意味着"价格一碰就平" —— 那不是保护，是立刻市价平仓。
     * 空头止损 ≤ 现价同理。
     */
    if (stop !== null) {
      /* 先校验有限且 > 0，防止 0/负数/NaN/Infinity 绕过检查。 */
      if (!Number.isFinite(stop) || !(stop > 0)) {
        return { ok: false, reason: `止损价 ${stop} 必须大于 0。` };
      }
      if (isLong && !(stop < price)) {
        return { ok: false, reason: `多头止损 ${stop} 必须在现价 ${price} 之下。` };
      }
      if (!isLong && !(stop > price)) {
        return { ok: false, reason: `空头止损 ${stop} 必须在现价 ${price} 之上。` };
      }

      /* 距离必须盖过往返成本 —— 与开仓同一把尺子、同一套回退。 */
      const risk = env.config.riskControl;
      const feeMultiple = risk.minStopLossFeeMultiple;
      const observed = env.roundTripFeeRate;
      const roundTripFeeRate =
        typeof observed === 'number' && Number.isFinite(observed) && observed > 0
          ? observed
          : risk.fallbackRoundTripFeeRate;

      const distancePercent = (Math.abs(price - stop) / price) * 100;
      const minPercent = roundTripFeeRate * feeMultiple * 100;

      /* 容差 1e-9：恰好等于 K × 手续费时必须通过 —— 与 `reviewOpen` 一致。 */
      if (feeMultiple > 0 && distancePercent + 1e-9 < minPercent) {
        return {
          ok: false,
          reason:
            `止损距离 ${distancePercent.toFixed(3)}% 低于往返成本的 ${feeMultiple} 倍` +
            `（${minPercent.toFixed(3)}%）—— 这么近的止损会被正常波动扫掉，` +
            '结局由噪音决定而不是由判断决定。',
        };
      }
    }

    /* 止盈同样必须在目标一侧，否则它一挂上就成交；先校验 > 0 防空头 0/负数穿透 `< price`。 */
    if (target !== null) {
      if (!Number.isFinite(target) || !(target > 0)) {
        return { ok: false, reason: `止盈价 ${target} 必须大于 0。` };
      }
      if (isLong && !(target > price)) {
        return { ok: false, reason: `多头止盈 ${target} 必须在现价 ${price} 之上。` };
      }
      if (!isLong && !(target < price)) {
        return { ok: false, reason: `空头止盈 ${target} 必须在现价 ${price} 之下。` };
      }
    }

    /*
     * **移动方向必须对仓位有利，且仅当至少一侧发生实质变更时才放行。**
     *
     * P1-1：使用统一容差 `tol = Math.max((tick ?? 0) * 0.51, ref * 5e-5)`，
     * 消除低精度币种（TRUMP / ADA / PUMP）1-tick 舍入尾差误拒，同时严拒真实放宽。
     * P1-3：严格按 `tol` 标明 `stopChanged` / `targetChanged`，避免把未改动的 null 侧
     * 伪装成已改动导致无意义撤挂；若两侧均无实质变更则直接拒单。
     */
    const aiNativeGuard = activeAiNativeGuardOf(env);
    const aiNativeBounds = aiNativeGuard ? resolveAiNativeGuardBounds(aiNativeGuard) : null;
    const adjustNotes: string[] = [];

    if (
      aiNativeGuard !== undefined &&
      stop === null &&
      (position.stopLoss === null || !(position.stopLoss > 0))
    ) {
      return {
        ok: false,
        reason: `${decision.symbol} 当前缺少有效硬止损，AI 原生模式禁止无止损调整保护位（请同时提供有效 stopLoss）。`,
      };
    }

    const tick = env.tickSizeOf?.(decision.symbol) ?? null;

    const validateAiNativeStopSafety = (
      candidateStop: number,
      label: string,
    ): { ok: true; riskPct: number } | { ok: false; reason: string } => {
      if (!aiNativeGuard || !aiNativeBounds) return { ok: true, riskPct: 0 };
      if (!Number.isFinite(env.account.equity) || env.account.equity <= 0) {
        return { ok: false, reason: '账户权益无效或为 0，拒绝调整止损。' };
      }
      if (
        !Number.isFinite(position.quantity) ||
        position.quantity <= 0 ||
        !Number.isFinite(position.entryPrice) ||
        position.entryPrice <= 0
      ) {
        return { ok: false, reason: `${decision.symbol} 持仓规模或入场均价无效，拒绝放宽止损。` };
      }
      const risk = env.config.riskControl;
      const newRiskUsd = computeExposureStopRiskUsd(
        {
          side: position.side,
          entryPrice: position.entryPrice,
          stopLoss: candidateStop,
          quantity: position.quantity,
        },
        risk.fallbackStopLossPercent,
      );
      const newSingleRiskPct = (newRiskUsd / env.account.equity) * 100;
      if (newSingleRiskPct > aiNativeBounds.maxSingleTradeRiskPct + 1e-9) {
        return {
          ok: false,
          reason:
            `${label}被拒（AI 原生单笔风险硬上限）：新止损 ${candidateStop} 将使单笔止损风险达 ` +
            `$${newRiskUsd.toFixed(2)}（占权益 ${newSingleRiskPct.toFixed(2)}% > 上限 ${aiNativeBounds.maxSingleTradeRiskPct.toFixed(1)}%）。`,
        };
      }
      const dirSummary = computeDirectionalRiskSummary(
        env.positions.values(),
        aiNativeGuard.pendingExposures ?? [],
        env.account.equity,
        risk.fallbackStopLossPercent,
      );
      const computedTotalUsd = dirSummary.longRiskUsd + dirSummary.shortRiskUsd;
      const oldPosRiskUsd = computeExposureStopRiskUsd(position, risk.fallbackStopLossPercent);
      const deltaRiskUsd = newRiskUsd - oldPosRiskUsd;
      const providedTotalUsd =
        typeof aiNativeGuard.currentTotalOpenRiskPct === 'number' &&
        Number.isFinite(aiNativeGuard.currentTotalOpenRiskPct) &&
        aiNativeGuard.currentTotalOpenRiskPct >= 0
          ? (env.account.equity * aiNativeGuard.currentTotalOpenRiskPct) / 100
          : 0;
      const nextTotalUsd = Math.max(0, Math.max(computedTotalUsd, providedTotalUsd) + deltaRiskUsd);
      const nextTotalPct = (nextTotalUsd / env.account.equity) * 100;
      if (deltaRiskUsd > 1e-9 && nextTotalPct > aiNativeBounds.maxTotalRiskPct + 1e-9) {
        return {
          ok: false,
          reason:
            `${label}被拒（AI 原生组合总风险硬上限）：新止损 ${candidateStop} 将使组合总止损风险升至 ` +
            `$${nextTotalUsd.toFixed(2)}（占权益 ${nextTotalPct.toFixed(2)}% > 上限 ${aiNativeBounds.maxTotalRiskPct.toFixed(1)}%）。`,
        };
      }
      if (newRiskUsd > 0) {
        const slDistFromEntryPct =
          (Math.abs(position.entryPrice - candidateStop) / position.entryPrice) * 100;
        const lev = position.leverage > 0 ? position.leverage : 1;
        const baseLiqMult =
          env.minLiquidationToStopMultiple !== undefined &&
          Number.isFinite(env.minLiquidationToStopMultiple)
            ? env.minLiquidationToStopMultiple
            : AI_NATIVE_SAFETY_BOUNDS.minLiqToSlMultiple;
        const minLiqMult = Math.max(AI_NATIVE_SAFETY_BOUNDS.minLiqToSlMultiple, baseLiqMult);
        const requiredLiqDistPct = slDistFromEntryPct * minLiqMult;
        const liqDistPct = 100 / lev - 0.5;
        if (liqDistPct + 1e-9 < requiredLiqDistPct) {
          return {
            ok: false,
            reason:
              `${label}被拒（强平距 ≥ ${minLiqMult}×SL 硬约束）：新止损 ${candidateStop} 距入场价 ` +
              `${slDistFromEntryPct.toFixed(2)}% 需保守强平距 ≥ ${requiredLiqDistPct.toFixed(2)}%，` +
              `但当前 ${lev}x 逐仓保守强平距仅 ${liqDistPct.toFixed(2)}%。`,
          };
        }
      }
      return { ok: true, riskPct: newSingleRiskPct };
    };

    let effectiveStop = stop;
    let stopChanged = false;
    if (effectiveStop !== null) {
      if (position.stopLoss !== null && position.stopLoss > 0) {
        const tolStop = priceTickTolerance(position.stopLoss, tick);
        if (isLong && effectiveStop < position.stopLoss) {
          if (position.stopLoss - effectiveStop <= tolStop) {
            effectiveStop = position.stopLoss;
          } else if (aiNativeGuard !== undefined) {
            const check = validateAiNativeStopSafety(effectiveStop, '放宽多头止损');
            if (!check.ok) return check;
            adjustNotes.push(
              `AI 原生允许在安全带内适度放宽多头止损：${position.stopLoss} → ${effectiveStop}（风险 ${check.riskPct.toFixed(2)}% ≤ ${aiNativeBounds!.maxSingleTradeRiskPct.toFixed(1)}%）。`,
            );
          } else {
            return {
              ok: false,
              reason:
                `多头止损只能往上移（当前 ${position.stopLoss}，你给的是 ${effectiveStop}）` +
                '—— 往下移是主动扩大风险。',
            };
          }
        } else if (!isLong && effectiveStop > position.stopLoss) {
          if (effectiveStop - position.stopLoss <= tolStop) {
            effectiveStop = position.stopLoss;
          } else if (aiNativeGuard !== undefined) {
            const check = validateAiNativeStopSafety(effectiveStop, '放宽空头止损');
            if (!check.ok) return check;
            adjustNotes.push(
              `AI 原生允许在安全带内适度放宽空头止损：${position.stopLoss} → ${effectiveStop}（风险 ${check.riskPct.toFixed(2)}% ≤ ${aiNativeBounds!.maxSingleTradeRiskPct.toFixed(1)}%）。`,
            );
          } else {
            return {
              ok: false,
              reason:
                `空头止损只能往下移（当前 ${position.stopLoss}，你给的是 ${effectiveStop}）` +
                '—— 往上移是主动扩大风险。',
            };
          }
        }
        if (Math.abs(effectiveStop - position.stopLoss) <= tolStop) {
          effectiveStop = position.stopLoss;
          stopChanged = false;
        } else {
          stopChanged = true;
        }
      } else {
        if (aiNativeGuard !== undefined) {
          const check = validateAiNativeStopSafety(effectiveStop, '补设止损');
          if (!check.ok) return check;
        }
        stopChanged = true;
      }
    }

    let effectiveTarget = target;
    let targetChanged = false;
    if (effectiveTarget !== null) {
      if (position.takeProfit !== null && position.takeProfit > 0) {
        const tolTarget = priceTickTolerance(position.takeProfit, tick);
        if (Math.abs(effectiveTarget - position.takeProfit) <= tolTarget) {
          effectiveTarget = position.takeProfit;
          targetChanged = false;
        } else {
          targetChanged = true;
        }
      } else {
        targetChanged = true;
      }
    }

    if (!stopChanged && !targetChanged) {
      return {
        ok: false,
        reason:
          `止损与止盈均无实质变更（当前止损 ${position.stopLoss ?? '无'} / 止盈 ${position.takeProfit ?? '无'}，` +
          '请求差异均在 tick 容差内），拒绝无意义撤挂保护单。',
      };
    }

    /*
     * 止血 A（防贴脸扫损呼吸空间护栏）：
     * 智能托管模式下，模型通过 adjust_protection 将止损移至保本/盈利侧时，
     * 必须距当前现价保留 ≥ 1.2×ATR15m 呼吸空间，杜绝将 +1R~+1.5R 赢家止损塞进 0.04–0.5×ATR 噪音区秒扫成微利。
     */
    if (env.managedGuard !== undefined && stopChanged && effectiveStop !== null && price > 0) {
      const movingIntoBreakevenOrProfit = isLong
        ? effectiveStop >= position.entryPrice * 0.999
        : effectiveStop <= position.entryPrice * 1.001;
      if (movingIntoBreakevenOrProfit) {
        const stopDistPct = (Math.abs(price - effectiveStop) / price) * 100;
        const wideTrailFloor = env.managedGuard.wideTrailFloorBySymbol?.get(decision.symbol);
        if (
          wideTrailFloor !== undefined &&
          Number.isFinite(wideTrailFloor.minTrailDistPct) &&
          wideTrailFloor.minTrailDistPct > 0 &&
          stopDistPct + 1e-9 < wideTrailFloor.minTrailDistPct
        ) {
          return {
            ok: false,
            reason:
              `宽幅追踪保护拦截：${decision.symbol} 已进入 ≥ ${wideTrailFloor.trailTriggerR}R 机械宽追踪区（峰值 ${wideTrailFloor.peakR.toFixed(2)}R），` +
              `拟移止损 ${effectiveStop} 距现价 ${price} 仅 ${stopDistPct.toFixed(2)}%` +
              `（低于宽追踪回撤地板 max(${wideTrailFloor.trailAtrMultiplier.toFixed(1)}×ATR15m, ${wideTrailFloor.trailFloorPct.toFixed(1)}%) = ${wideTrailFloor.minTrailDistPct.toFixed(2)}%）。` +
              `宽追踪区间禁止手动收紧覆盖 30 秒机械追踪守卫（允许仅拓展 take_profit）。`,
          };
        }

        const adjStyleSpec = resolveManagedStyleGuardSpec(env.config, env.managedGuard);
        const minBreathAtr = adjStyleSpec.profileId === 'aggressive' ? 1.0 : 1.2;
        const atr15mPct =
          env.managedGuard.radarBySymbol.get(decision.symbol)?.atr15mPct ??
          env.managedGuard.atr15mBySymbol?.get(decision.symbol) ??
          null;
        if (typeof atr15mPct === 'number' && Number.isFinite(atr15mPct) && atr15mPct > 0) {
          const stopDistAtr = stopDistPct / atr15mPct;
          if (stopDistAtr + 1e-9 < minBreathAtr) {
            return {
              ok: false,
              reason:
                `防贴脸扫损拦截（呼吸空间护栏）：${decision.symbol} 拟移止损 ${effectiveStop} ` +
                `距现价 ${price} 仅 ${stopDistAtr.toFixed(2)}×ATR15m（${stopDistPct.toFixed(2)}% < ${minBreathAtr.toFixed(1)}×ATR15m=${(atr15mPct * minBreathAtr).toFixed(2)}%），` +
                `极易被 15m 正常噪音秒扫成微利保本。请留足 ≥ ${minBreathAtr.toFixed(1)}×ATR15m 呼吸空间后再上移止损。`,
            };
          }
        }
      }
    }

    return {
      ok: true,
      decision: {
        ...decision,
        action: 'adjust_protection',
        stopLoss: effectiveStop ?? position.stopLoss,
        takeProfit: effectiveTarget ?? position.takeProfit,
        stopChanged,
        targetChanged,
        /* 调保护不动数量与杠杆 —— 固定成持仓的真实值，免得下游误读。 */
        positionSizeUsd: position.notional,
        leverage: position.leverage,
        ...(adjustNotes.length > 0 ? { adjustments: [...decision.adjustments, ...adjustNotes] } : {}),
      },
    };
  }

  /**
   * Review a full batch of decisions.
   *
   * Closes are always evaluated first and are almost never blocked — reducing
   * exposure is the safe direction, and refusing to close is how a bot turns a
   * small loss into a liquidation. Opens are evaluated against the live budget,
   * which shrinks as earlier opens in the same batch consume margin.
   */
  review(decisions: Decision[], env: RiskEnvironment): RiskVerdict {
    const approved: Decision[] = [];
    const rejected: RiskRejection[] = [];

    // A running view of the budget so that several opens in one batch cannot
    // collectively exceed the account's limits — and conversely, cancels/closes
    // earlier in the same batch release their locked margin for subsequent opens.
    let positionCount = env.account.positionCount;
    let marginUsed = env.account.marginUsed;
    let availableBalance = env.account.availableBalance;
    let entriesThisCycle = env.entriesThisCycle;
    /*
     * 本批**已经放行**的开仓标的。
     *
     * `env.positions` 是进入本批时的快照，不会因为上面刚批了一笔就更新 ——
     * 于是同一批里对同一标的的第二次 open 会一路放行到执行层，然后撞唯一索引。
     * 这个集合补的就是这个缺口（见 `reviewOpen` 第 0b 步）。
     */
    const openedSymbolsThisBatch = new Set<string>();

    /*
     * 滚动的持仓副本：同一批里先批准了平仓 / 减仓 / 加仓 / 调保护，后续决策必须
     * 看见更新后的 notional / quantity / stopLoss / takeProfit，防止同批多条加仓
     * 或多条减仓复用进入本批时的静态快照而穿透单仓上限或扣穿持仓数量。
     */
    const rollingPositions = new Map<string, PositionView>(env.positions);
    /*
     * 滚动的未成交限价挂单集合与保证金表：同一轮里模型先发 `cancel_pending` 再发新的 `open_*`
     * （撤旧挂单改新价 / 改市价进场）是合法且高频的战术调整。`ordered` 已保证 `cancel_pending`
     * 排在最前审核与执行；这里同步从 `rollingPending` 移除并释放名额与锁定保证金，
     * 避免新开仓被误杀为「同标的重入」或「剩余可用保证金不足」。
     */
    const rollingPending = new Set<string>(env.pendingSymbols ?? []);
    const rollingPendingMargin = new Map<string, number>(env.pendingMarginBySymbol ?? []);
    const rollingAddCounts = new Map<string, number>(env.managedGuard?.addCountBySymbol ?? []);
    const rollingLastAdds = new Map<string, { price: number; atMs: number }>(
      env.managedGuard?.lastAddBySymbol ?? [],
    );
    const baseAiNativeGuard = activeAiNativeGuardOf(env);
    const rollingPendingExposures = new Map<string, DirectionalExposureItem>(
      (env.managedGuard?.pendingExposures ?? baseAiNativeGuard?.pendingExposures ?? []).map((item) => [
        item.symbol,
        item,
      ]),
    );
    let rollingProvidedAiNativeRiskUsd: number | null =
      baseAiNativeGuard !== undefined &&
      typeof baseAiNativeGuard.currentTotalOpenRiskPct === 'number' &&
      Number.isFinite(baseAiNativeGuard.currentTotalOpenRiskPct) &&
      baseAiNativeGuard.currentTotalOpenRiskPct >= 0 &&
      Number.isFinite(env.account.equity) &&
      env.account.equity > 0
        ? (env.account.equity * baseAiNativeGuard.currentTotalOpenRiskPct) / 100
        : null;
    const batchOpenedExposures: DirectionalExposureItem[] = [];
    const fallbackSlPct = env.config.riskControl.fallbackStopLossPercent;
    const makeRollingAiNativeGuard = (): AiNativeRiskGuardContext | undefined => {
      if (!baseAiNativeGuard) return undefined;
      return {
        ...baseAiNativeGuard,
        pendingExposures: [...rollingPendingExposures.values(), ...batchOpenedExposures],
        ...(rollingProvidedAiNativeRiskUsd !== null && env.account.equity > 0
          ? { currentTotalOpenRiskPct: (rollingProvidedAiNativeRiskUsd / env.account.equity) * 100 }
          : {}),
      };
    };

    const styleSpecForOrder = env.managedGuard
      ? resolveManagedStyleGuardSpec(env.config, env.managedGuard)
      : null;
    const openDecisions = decisions.filter((d) => isOpenAction(d.action));
    /*
     * 稳健档 `allowMajorAltHalving` 启用时，同批可能出现 `[ALT, BTC]` 顺序提交：
     * 先审主流币（BTC/ETH）再审山寨币，使 `batchOpenedExposures` 对同向主流敞口的感知与数组输入顺序无关，
     * 彻底堵住 `[ALT, BTC]` 绕过同向山寨半风险护栏；若主流币本身被拒，山寨币也不会被误减半。
     */
    const orderedOpens = styleSpecForOrder?.allowMajorAltHalving
      ? [
          ...openDecisions.filter((d) => isMajorSymbol(d.symbol)),
          ...openDecisions.filter((d) => !isMajorSymbol(d.symbol)),
        ]
      : openDecisions;

    const ordered = [
      ...decisions.filter((d) => isCancelPendingAction(d.action)),
      ...decisions.filter((d) => isCloseAction(d.action)),
      /*
       * 调保护位与减仓排在加仓/开仓之前 —— 与 `ACTION_PRIORITY` 同一个理由：
       * **先把手里的仓位弄安全，再优先给已有赢家顺势滚仓（add_to_position），最后再开新仓（open_*）。**
       *
       * ⚠️ **每一个动作都必须落进这个数组的某一个桶里。**
       * 我加这两个动作时只把它们从"其他"那个桶里排除掉，**忘了给它们自己的桶** ——
       * 于是加仓/减仓的决策被整个丢掉：既不放行、也不拒绝，
       * 而模型以为它做了什么。这正是我在 `isResizeAction` 注释里警告过的失效模式，
       * 而它以另一种形式又发生了一次。
       */
      ...decisions.filter((d) => isAdjustAction(d.action)),
      ...decisions.filter((d) => d.action === 'reduce_position'),
      ...decisions.filter((d) => d.action === 'add_to_position'),
      ...orderedOpens,
      ...decisions.filter(
        (d) =>
          !isCancelPendingAction(d.action) &&
          !isCloseAction(d.action) &&
          !isOpenAction(d.action) &&
          !isAdjustAction(d.action) &&
          !isResizeAction(d.action),
      ),
    ];

    for (const decision of ordered) {
      /*
       * ⚠️ **撤单排在最前面，而且总是通过。**
       *
       * 它**只降低风险**：撤掉一张挂着的入场单，等于释放一个已经承诺出去的敞口
       * （那张单成交就会变成持仓）。与 `reduce_position` 同类 —— 不需要过那批
       * "增加风险"的上限（持仓数、保证金、节流）。
       *
       * **必须放在 `isOpenAction` 那条兜底之前**：那个链式分派的最后一个分支
       * 是"当成开仓"，而 `cancel_pending` 掉进去会被当成一笔开仓去审、
       * 甚至真的被当成开仓执行。这个文件里已经为同一个坑写过两次注释。
       */
      if (isCancelPendingAction(decision.action)) {
        approved.push({ ...decision, adjustments: decision.adjustments });
        const removedPending = rollingPendingExposures.get(decision.symbol);
        rollingPendingExposures.delete(decision.symbol);
        if (removedPending && rollingProvidedAiNativeRiskUsd !== null) {
          rollingProvidedAiNativeRiskUsd = Math.max(
            0,
            rollingProvidedAiNativeRiskUsd - computeExposureStopRiskUsd(removedPending, fallbackSlPct),
          );
        }
        if (rollingPending.delete(decision.symbol)) {
          positionCount = Math.max(0, positionCount - 1);
          const releasedMargin = rollingPendingMargin.get(decision.symbol) ?? 0;
          rollingPendingMargin.delete(decision.symbol);
          if (Number.isFinite(releasedMargin) && releasedMargin > 0) {
            marginUsed = Math.max(0, marginUsed - releasedMargin);
            availableBalance += releasedMargin;
          }
        }
        continue;
      }

      if (isCloseAction(decision.action)) {
        const existing = rollingPositions.get(decision.symbol);
        const verdict = this.reviewClose(decision, { ...env, positions: rollingPositions });
        if (verdict.ok) {
          approved.push(verdict.decision);
          rollingPositions.delete(decision.symbol);
          if (existing && rollingProvidedAiNativeRiskUsd !== null) {
            rollingProvidedAiNativeRiskUsd = Math.max(
              0,
              rollingProvidedAiNativeRiskUsd - computeExposureStopRiskUsd(existing, fallbackSlPct),
            );
          }
          positionCount = Math.max(0, positionCount - 1);
          const releasedMargin =
            existing && Number.isFinite(existing.marginUsed) && existing.marginUsed > 0
              ? existing.marginUsed
              : existing && existing.leverage > 0
                ? existing.notional / existing.leverage
                : 0;
          if (Number.isFinite(releasedMargin) && releasedMargin > 0) {
            marginUsed = Math.max(0, marginUsed - releasedMargin);
            availableBalance += releasedMargin;
          }
        } else {
          rejected.push({ decision, reason: verdict.reason });
        }
        continue;
      }

      if (isAdjustAction(decision.action)) {
        const verdict = this.reviewAdjust(decision, {
          ...env,
          positions: rollingPositions,
          aiNativeGuard: makeRollingAiNativeGuard(),
        });
        if (verdict.ok) {
          approved.push(verdict.decision);
          const existing = rollingPositions.get(decision.symbol);
          if (existing) {
            const updatedPos = {
              ...existing,
              stopLoss: verdict.decision.stopLoss,
              takeProfit: verdict.decision.takeProfit,
            };
            if (rollingProvidedAiNativeRiskUsd !== null) {
              const oldRisk = computeExposureStopRiskUsd(existing, fallbackSlPct);
              const newRisk = computeExposureStopRiskUsd(updatedPos, fallbackSlPct);
              rollingProvidedAiNativeRiskUsd = Math.max(
                0,
                rollingProvidedAiNativeRiskUsd + (newRisk - oldRisk),
              );
            }
            rollingPositions.set(decision.symbol, updatedPos);
          }
        } else {
          rejected.push({ decision, reason: verdict.reason });
        }
        continue;
      }

      /*
       * 加仓 / 减仓。
       *
       * 加仓**占用额度**（它是新的一笔入场），所以要通过与开仓同一批上限；
       * 减仓只释放风险，不占额度。
       * 两者都并入 `marginUsed` 与 `rollingPositions` 的滚动视图 —— 同一批里先加仓再算别的仓位时，
       * 那笔保证金与新增名义必须已经被算进去。
       */
      if (decision.action === 'add_to_position') {
        const rollingManagedGuard: ManagedEntryGuardContext | undefined = env.managedGuard
          ? {
              ...env.managedGuard,
              addCountBySymbol: rollingAddCounts,
              lastAddBySymbol: rollingLastAdds,
              pendingExposures: [...rollingPendingExposures.values(), ...batchOpenedExposures],
            }
          : undefined;
        const verdict = this.reviewAdd(decision, {
          ...env,
          positions: rollingPositions,
          pendingSymbols: rollingPending,
          managedGuard: rollingManagedGuard,
          aiNativeGuard: makeRollingAiNativeGuard(),
          account: { ...env.account, positionCount, marginUsed, availableBalance },
          entriesThisCycle,
          entriesLastHour: env.entriesLastHour + Math.max(0, entriesThisCycle - env.entriesThisCycle),
        });
        if (verdict.ok) {
          approved.push(verdict.decision);
          entriesThisCycle += 1;
          rollingAddCounts.set(decision.symbol, (rollingAddCounts.get(decision.symbol) ?? 0) + 1);
          const existing = rollingPositions.get(decision.symbol);
          const snapshot = env.snapshots.get(decision.symbol);
          const price = snapshot?.price ?? existing?.markPrice ?? 0;
          const addFillPrice =
            verdict.decision.entryType === 'limit' && (verdict.decision.limitPrice ?? 0) > 0
              ? (verdict.decision.limitPrice as number)
              : price;
          rollingLastAdds.set(decision.symbol, {
            price: addFillPrice,
            atMs: env.managedGuard?.nowMs ?? Date.now(),
          });
          const effectiveLev = Math.max(verdict.decision.leverage, 1);
          const addedMargin =
            addFillPrice > 0
              ? verdict.decision.positionSizeUsd / effectiveLev
              : 0;
          const oldExistingMargin =
            existing && Number.isFinite(existing.marginUsed) && existing.marginUsed > 0
              ? existing.marginUsed
              : existing && existing.leverage > 0
                ? existing.notional / existing.leverage
                : 0;
          const repriceDelta =
            existing &&
            existing.leverage > 0 &&
            verdict.decision.leverage < existing.leverage &&
            existing.notional > 0
              ? Math.max(0, existing.notional / effectiveLev - oldExistingMargin)
              : 0;
          const totalChargedMargin = addedMargin + repriceDelta;
          if (totalChargedMargin > 0) {
            marginUsed += totalChargedMargin;
            availableBalance = Math.max(0, availableBalance - totalChargedMargin);
          }
          if (existing) {
            const addedQty =
              typeof verdict.decision.quantity === 'number' && verdict.decision.quantity > 0
                ? verdict.decision.quantity
                : addFillPrice > 0
                  ? verdict.decision.positionSizeUsd / addFillPrice
                  : 0;
            const totalQty = existing.quantity + addedQty;
            const mergedEntryPrice =
              totalQty > 0 && addFillPrice > 0
                ? (existing.quantity * existing.entryPrice + addedQty * addFillPrice) / totalQty
                : existing.entryPrice;
            const mergedPos = {
              ...existing,
              leverage: verdict.decision.leverage,
              entryPrice: mergedEntryPrice,
              quantity: totalQty,
              notional: existing.notional + verdict.decision.positionSizeUsd,
              marginUsed:
                repriceDelta > 0
                  ? oldExistingMargin + repriceDelta + addedMargin
                  : existing.marginUsed + addedMargin,
              stopLoss: verdict.decision.stopLoss,
              takeProfit: verdict.decision.takeProfit,
            };
            if (rollingProvidedAiNativeRiskUsd !== null) {
              const oldRisk = computeExposureStopRiskUsd(existing, fallbackSlPct);
              const newRisk = computeExposureStopRiskUsd(mergedPos, fallbackSlPct);
              rollingProvidedAiNativeRiskUsd = Math.max(
                0,
                rollingProvidedAiNativeRiskUsd + (newRisk - oldRisk),
              );
            }
            rollingPositions.set(decision.symbol, mergedPos);
          }
        } else {
          rejected.push({ decision, reason: verdict.reason });
        }
        continue;
      }

      if (decision.action === 'reduce_position') {
        const verdict = this.reviewReduce(decision, { ...env, positions: rollingPositions });
        if (verdict.ok) {
          approved.push(verdict.decision);
          /* 减仓释放保证金并扣减滚动持仓 —— 让同一批里后面的减仓/开仓看得见真实余量。 */
          const existing = rollingPositions.get(decision.symbol);
          const snapshot = env.snapshots.get(decision.symbol);
          const price = snapshot?.price ?? existing?.markPrice ?? 0;
          const releasedMargin =
            price > 0 ? verdict.decision.positionSizeUsd / Math.max(verdict.decision.leverage, 1) : 0;
          if (releasedMargin > 0) {
            marginUsed = Math.max(0, marginUsed - releasedMargin);
            availableBalance += releasedMargin;
          }
          if (existing) {
            const reducedQty = price > 0 ? verdict.decision.positionSizeUsd / price : 0;
            const reducedPos = {
              ...existing,
              quantity: Math.max(0, existing.quantity - reducedQty),
              notional: Math.max(0, existing.notional - verdict.decision.positionSizeUsd),
              marginUsed: Math.max(0, existing.marginUsed - releasedMargin),
              stopLoss: verdict.decision.stopLoss ?? existing.stopLoss,
              takeProfit: verdict.decision.takeProfit ?? existing.takeProfit,
            };
            if (rollingProvidedAiNativeRiskUsd !== null) {
              const oldRisk = computeExposureStopRiskUsd(existing, fallbackSlPct);
              const newRisk = computeExposureStopRiskUsd(reducedPos, fallbackSlPct);
              rollingProvidedAiNativeRiskUsd = Math.max(
                0,
                rollingProvidedAiNativeRiskUsd + (newRisk - oldRisk),
              );
            }
            rollingPositions.set(decision.symbol, reducedPos);
          }
        } else {
          rejected.push({ decision, reason: verdict.reason });
        }
        continue;
      }

      if (isOpenAction(decision.action)) {
        const rollingManagedGuard: ManagedEntryGuardContext | undefined = env.managedGuard
          ? {
              ...env.managedGuard,
              pendingExposures: [...rollingPendingExposures.values(), ...batchOpenedExposures],
            }
          : undefined;
        const verdict = this.reviewOpen(decision, {
          ...env,
          positions: rollingPositions,
          pendingSymbols: rollingPending,
          managedGuard: rollingManagedGuard,
          aiNativeGuard: makeRollingAiNativeGuard(),
          account: { ...env.account, positionCount, marginUsed, availableBalance },
          entriesThisCycle,
          entriesLastHour: env.entriesLastHour + Math.max(0, entriesThisCycle - env.entriesThisCycle),
        }, {
          reservedSymbols: openedSymbolsThisBatch,
        });
        if (verdict.ok) {
          approved.push(verdict.decision);
          positionCount += 1;
          entriesThisCycle += 1;
          /* 本批后面若再提同一标的，`reviewOpen` 0b 会据这个集合拒绝。 */
          openedSymbolsThisBatch.add(decision.symbol);
          // Charge the prospective margin so the next open in this batch sees it.
          const snapshot = env.snapshots.get(decision.symbol);
          const price = snapshot?.price ?? 0;
          const approvedEntryPrice =
            verdict.decision.entryType === 'limit' && (verdict.decision.limitPrice ?? 0) > 0
              ? (verdict.decision.limitPrice as number)
              : price;
          const approvedQty =
            typeof verdict.decision.quantity === 'number' && verdict.decision.quantity > 0
              ? verdict.decision.quantity
              : approvedEntryPrice > 0
                ? verdict.decision.positionSizeUsd / approvedEntryPrice
                : 0;
          if (approvedEntryPrice > 0 && approvedQty > 0) {
            const addedExp: DirectionalExposureItem = {
              symbol: verdict.decision.symbol,
              side: verdict.decision.action === 'open_long' ? 'long' : 'short',
              entryPrice: approvedEntryPrice,
              stopLoss: verdict.decision.stopLoss,
              quantity: approvedQty,
            };
            batchOpenedExposures.push(addedExp);
            if (rollingProvidedAiNativeRiskUsd !== null) {
              rollingProvidedAiNativeRiskUsd += computeExposureStopRiskUsd(addedExp, fallbackSlPct);
            }
          }
          if (price > 0) {
            const chargedMargin = verdict.decision.positionSizeUsd / Math.max(verdict.decision.leverage, 1);
            marginUsed += chargedMargin;
            availableBalance = Math.max(0, availableBalance - chargedMargin);
          }
        } else {
          rejected.push({ decision, reason: verdict.reason });
        }
        continue;
      }

      // hold / wait carry no risk.
      approved.push(decision);
    }

    return { approved, rejected };
  }

  /* ---------------------------------------------------------------------- */
  /*  Closes                                                                 */
  /* ---------------------------------------------------------------------- */

  private reviewClose(
    decision: Decision,
    env: RiskEnvironment,
  ): { ok: true; decision: Decision } | { ok: false; reason: string } {
    const position = env.positions.get(decision.symbol);
    if (!position) {
      return { ok: false, reason: `${decision.symbol} 当前没有可平仓的持仓。` };
    }

    if (decision.action === 'close_long' && position.side !== 'long') {
      return {
        ok: false,
        reason: `${decision.symbol} 当前是空头持仓，不能用 close_long 平仓（请用 close_short）。`,
      };
    }
    if (decision.action === 'close_short' && position.side !== 'short') {
      return {
        ok: false,
        reason: `${decision.symbol} 当前是多头持仓，不能用 close_short 平仓（请用 close_long）。`,
      };
    }

    const { minHoldMinutes } = env.config.throttle;
    if (Number.isFinite(minHoldMinutes) && minHoldMinutes > 0) {
      const heldMinutes = (Date.now() - new Date(position.openedAt).getTime()) / 60_000;
      if (Number.isFinite(heldMinutes) && heldMinutes < minHoldMinutes) {
        return {
          ok: false,
          reason: `未满足最小持仓时间：已持仓 ${heldMinutes.toFixed(1)} 分钟，要求 ${minHoldMinutes} 分钟。`,
        };
      }
    }

    /*
     * 智能托管 2.0 反恐慌割肉硬门禁：
     * 实盘 144 笔反事实统计显示，AI 在浮亏阶段主动 `model_decision` 提前平仓显著负期望（22 笔净亏 -$14.43），
     * 而交易所硬止损与系统 `thesis_mae_stop`、盈利态 `manual_partial` 均明显更优。
     * 仅当硬止损存在且尚未被现价击穿时拦截；若无有效硬止损或现价已越过止损线，放行兜底平仓避免裸奔锁死。
     */
    if (env.managedGuard !== undefined && env.managedGuard.allowLosingManualClose !== true) {
      const currentPrice = env.snapshots.get(decision.symbol)?.price ?? 0;
      const entryPrice = position.entryPrice;
      const stopLoss = position.stopLoss;
      const isLong = position.side === 'long';
      const hasIntactHardStop =
        stopLoss !== null &&
        Number.isFinite(stopLoss) &&
        stopLoss > 0 &&
        currentPrice > 0 &&
        (isLong ? stopLoss < currentPrice : stopLoss > currentPrice);
      const isUnrealizedLoss =
        currentPrice > 0 &&
        entryPrice > 0 &&
        (isLong ? currentPrice < entryPrice : currentPrice > entryPrice);
      if (hasIntactHardStop && isUnrealizedLoss) {
        const lossPct = (Math.abs(currentPrice - entryPrice) / entryPrice) * 100;
        const closeStyleSpec = resolveManagedStyleGuardSpec(env.config, env.managedGuard);
        const nowMs = env.managedGuard.nowMs ?? Date.now();
        const heldMinutes = (nowMs - new Date(position.openedAt).getTime()) / 60_000;
        const initialRiskDist =
          stopLoss !== null &&
          Number.isFinite(stopLoss) &&
          stopLoss > 0 &&
          (isLong ? stopLoss < entryPrice : stopLoss > entryPrice)
            ? Math.abs(entryPrice - stopLoss)
            : 0;
        const lossWithinQuarterR =
          initialRiskDist > 0 ? Math.abs(currentPrice - entryPrice) / initialRiskDist <= 0.25 + 1e-9 : true;
        const isDeadFishRotation =
          closeStyleSpec.profileId === 'aggressive' &&
          Number.isFinite(heldMinutes) &&
          heldMinutes >= 480 &&
          lossPct <= 1.0 + 1e-9 &&
          lossWithinQuarterR;
        if (!isDeadFishRotation) {
          return {
            ok: false,
            reason:
              `浮亏禁止提前恐慌割肉（智能托管硬护栏）：${decision.symbol} 当前价 ${currentPrice} 较开仓价 ${entryPrice} 浮亏 ${lossPct.toFixed(2)}%，` +
              `交易所硬止损 ${stopLoss} 尚未触发。请继续 hold 交由硬止损与系统 thesis_mae_stop 管理（盈利态锁利/滚仓/拓宽止盈不受影响）。`,
          };
        }
      }
    }

    return { ok: true, decision };
  }

  /* ---------------------------------------------------------------------- */
  /*  Opens                                                                  */
  /* ---------------------------------------------------------------------- */

  private reviewOpen(
    decision: Decision,
    env: RiskEnvironment,
    options: {
      /**
       * 允许该标的**已经有持仓**（= 这是加仓，不是新开）。
       *
       * 只有 `reviewAdd` 会传它：加仓的定义就是"在已有持仓上再买一部分"，
       * 不豁免的话它会先被"同标的重入"这条判据全部拦死。
       * 新开仓的调用方一律不传 —— 默认拒绝，避免漏改一处就放行一条危险路径。
       */
      allowExistingPosition?: boolean;
      /**
       * 标记本笔调用来自加仓（`reviewAdd`）。
       * 加仓分批规模通常小于整仓单笔风险预算，豁免 §9b 整仓风险预算下限与人为 `minPositionSize`（仅守 `exchangeMin`）。
       */
      isAdd?: boolean;
      /**
       * 零风险加仓豁免：原有仓位或本次加仓已将合并止损移至保本/盈利侧时，不占用新增同向相关性风险额度。
       */
      skipDirectionalRiskGuard?: boolean;
      /**
       * **本批次里已经放行过开仓的标的**（由 `review()` 逐笔累加）。
       *
       * 同一批里模型对同一标的提两次 `open_long` 时，`env.positions` 还是
       * 进入本批之前的那份快照 —— 只看它的话，第二笔会一路放行到执行层，
       * 然后撞唯一索引。这个集合补上"本批已经开出去的那一笔"。
       */
      reservedSymbols?: ReadonlySet<string>;
      /**
       * 加仓合并后的预期均价，用于 Step 6c 强平距（`liqDistPct ≥ 2.5×SL`）按真实合并持仓口径计算，
       * 避免顺势盈利滚仓时按高位现价虚算止损距导致误降杠杆并触发持仓改杠杆冲突。
       */
      mergedEntryPriceForLiq?: number;
      /** 加仓后按棘轮收紧后的有效止损价，配合 `mergedEntryPriceForLiq` 核验真实强平距。 */
      effectiveStopForLiq?: number | null;
    } = {},
  ): { ok: true; decision: Decision } | { ok: false; reason: string } {
    const { config, account } = env;
    const risk = config.riskControl;
    const symbol = decision.symbol;
    const isLong = decision.action === 'open_long';
    const adjustments: string[] = [];

    /* --- 0. Preconditions ------------------------------------------------ */
    if (!Number.isFinite(account.equity) || account.equity <= 0) {
      return { ok: false, reason: '账户权益无效或为 0，无法计算仓位大小。' };
    }
    if (
      !Number.isFinite(account.marginUsed) ||
      account.marginUsed < 0 ||
      !Number.isFinite(account.availableBalance) ||
      !Number.isFinite(account.positionCount) ||
      account.positionCount < 0
    ) {
      return {
        ok: false,
        reason: '账户保证金、可用余额或持仓数包含非有限值或非法负数，拒绝开仓。',
      };
    }

    /*
     * --- 0b. 同标的重入：已有持仓，或已有一张还没成交的挂单 --------------
     *
     * ⚠️ **这条判据必须在这里，而不是只靠解析层。**
     *
     * 解析层（`strategy/parser.ts`）只拦"已有**已成交**持仓时再 open"：
     * 它拿到的 `openPositions` 来自 `positionStore.open()`，而 `pending`
     * （还没成交的限价入场单）**不在里面**。真实发生过的序列：
     *
     *     周期 N   ：模型提 open_long BTCUSDT（limit）→ 挂单成功 → 本地一行 pending
     *     周期 N+1 ：模型对同一标的再提 open_long → 解析层看不到 pending，放行
     *                → 风控只看 positionCount，也放行
     *                → 市价单真的发出去，交易所那侧两份敞口
     *                → 成交后 `positionStore.insert` 撞唯一索引
     *                  （`idx_positions_open_symbol` 只覆盖 `status='open'`）
     *                → 抛错被 `executeOpen` 的 catch 记成 REJECTED，账本只留一行
     *
     * 两张限价单的情形更硬：`promote()` 的
     * `UPDATE … WHERE symbol=? AND status='pending'` 会把**两行一起**改成 open，
     * 同样撞那个唯一索引。所以这里的拒绝是**最后一道**、也是唯一覆盖所有
     * 下单路径（市价 / 限价 / 加仓）的一道。
     *
     * 三个分句按"根因"分别给出可区分的理由（运维要能在日志里一眼定位）：
     *   ① 已有持仓      → 这是重复入场，要反手先平仓
     *   ② 已有 pending  → 这是"账上看不见的第二笔"，先等成交或撤单
     *   ③ 本批已放行    → 同一批里的重复提案，执行层会插两行
     *
     * 顺序上先报"已有持仓"：它是唯一索引直接冲突的那一半，也是最该先修的意图。
     */
    if (!options.allowExistingPosition) {
      const existing = env.positions.get(symbol);
      if (existing) {
        return {
          ok: false,
          reason:
            `同标的重入被拒：${symbol} 已有${existing.side === 'long' ? '多头' : '空头'}持仓` +
            `（${existing.quantity} @ ${existing.entryPrice}）。每个标的只允许一个仓位 —— ` +
            `要反手请先用 close_${existing.side} 平掉再开，不要在同一标的上叠加第二笔入场。`,
        };
      }
    }

    if (env.pendingSymbols?.has(symbol)) {
      return {
        ok: false,
        reason:
          `同标的重入被拒：${symbol} 还有一张**未成交的限价入场单**（status=pending，不是持仓）。` +
          `再开一笔会在那张单成交后撞上"每个标的只允许一个持仓"的唯一约束 —— ` +
          `交易所会有两份敞口而本地账本只留得下一行。` +
          `要继续等它成交就不要再开；要换方向或换价位请先 cancel_pending 撤掉那张挂单。`,
      };
    }

    if (options.reservedSymbols?.has(symbol)) {
      return {
        ok: false,
        reason:
          `同标的重入被拒：${symbol} 在本批次里已经放行过一笔开仓，这笔是重复提案。` +
          `同一批对同一标的开两次会在执行层插入两行持仓、在交易所留下两份敞口 —— ` +
          `每个标的只允许一笔入场，请只保留其中一笔。`,
      };
    }

    const snapshot = env.snapshots.get(symbol);
    if (!snapshot || !Number.isFinite(snapshot.price) || !(snapshot.price > 0)) {
      return { ok: false, reason: `${symbol} 没有可用价格，拒绝在无价格依据的情况下盲目下单。` };
    }
    const price = snapshot.price;

    /*
     * ⚠️ **这笔交易真正的入场价 —— 挂单时是挂单价，不是当前市价。**
     *
     * ## 这是一个真实的 bug，实测代价是"限价入场一次都没成功过"
     *
     * `#116` 的原始记录：
     *
     *     模型提的：open_long BNBUSDT  entry_type=limit  limit_price=800.5
     *               止损 793.5   止盈 821.5
     *     实际结果：rejected — 盈亏比 1:1.82 低于要求的 1:3
     *
     * 算一下就清楚了（当时市价 ≈803.4）：
     *
     * | 按哪个价算 | 上行 / 下行 | 盈亏比 |
     * | --- | --- | --- |
     * | **挂单价 800.5**（模型的本意）| 21.0 / **7.0** | **1:3.00** ✅ 刚好达标 |
     * | 当前市价 803.4（修之前用的）| 18.1 / 9.9 | 1:1.82 ❌ 被拒 |
     *
     * **模型做对了**：它写了 `entry_type: limit` + `limit_price`，而风控没有按
     * 那个价衡量风险收益。于是**限价入场这条链路自上线以来一次都没成功过** ——
     * 每一次都被这条判据拦下，而拦它的理由（"盈亏比不够"）**是基于一个这笔交易
     * 根本不会成交的价位算出来的**。
     *
     * ## 为什么按挂单价算才是对的
     *
     * 挂单价**就是**这笔交易的入场价 —— 那张单要么在那个价位成交、要么不成交。
     * 用当前市价去衡量它，等于在问"如果我现在市价进，风险收益如何" ——
     * **而那不是模型提的这笔交易。**
     *
     * 限价单的意义正是"等一个更好的价位"：那个更好的价位**会改善**盈亏比
     * （止损距离变近、或止盈距离变远）。用市价算就把这个改善抹掉了。
     */
    if (
      decision.entryType === 'limit' &&
      decision.limitPrice !== undefined &&
      decision.limitPrice !== null &&
      (!Number.isFinite(decision.limitPrice) || decision.limitPrice <= 0)
    ) {
      return {
        ok: false,
        reason: `${symbol} 限价单挂单价无效（${String(decision.limitPrice)}），拒绝开仓。`,
      };
    }
    const entryPrice =
      decision.entryType === 'limit' &&
      typeof decision.limitPrice === 'number' &&
      Number.isFinite(decision.limitPrice) &&
      decision.limitPrice > 0
        ? decision.limitPrice
        : price;

    /* --- 0c. 智能托管策略风格层：Switch D 宏观逆势拦截 + Switch B 观察/弱势档(<75)护栏 --- */
    const managedGuard = env.managedGuard;
    const aiNativeGuard = activeAiNativeGuardOf(env);
    const aiNativeBounds = aiNativeGuard ? resolveAiNativeGuardBounds(aiNativeGuard) : null;

    /* --- 0d. AI 原生（实验）流动性硬地板（Fail-Closed：缺失/0/非有限成交额一律拒绝新开仓） --- */
    if (aiNativeGuard !== undefined && aiNativeBounds !== null && !options.isAdd) {
      const symbolVol =
        aiNativeGuard.quoteVolume24hBySymbol?.get(symbol) ??
        aiNativeGuard.symbolQuoteVolume24hUsd ??
        snapshot.quoteVolume24h;
      if (typeof symbolVol !== 'number' || !Number.isFinite(symbolVol) || symbolVol <= 0) {
        return {
          ok: false,
          reason: `流动性硬地板拦截（AI 原生安全带）：${symbol} 24h 成交额数据缺失，安全带拒绝开仓。`,
        };
      }
      if (symbolVol < aiNativeBounds.minQuoteVolume24hUsd) {
        return {
          ok: false,
          reason:
            `流动性硬地板拦截（AI 原生安全带）：${symbol} 24h 成交额 $${Math.round(symbolVol).toLocaleString('en-US')} ` +
            `低于最低要求 $${Math.round(aiNativeBounds.minQuoteVolume24hUsd).toLocaleString('en-US')} USDT，拒绝新开仓。`,
        };
      }
    }
    const managedStyleSpec = managedGuard
      ? resolveManagedStyleGuardSpec(config, managedGuard)
      : null;
    const isSweepReversion = managedGuard?.playbook === 'sweep_reversion' && !options.isAdd;

    const isCounterMacroRegime =
      managedGuard?.macroTrendDirection === undefined
        ? true
        : managedGuard.macroTrendDirection === 'up'
          ? !isLong
          : managedGuard.macroTrendDirection === 'down'
            ? isLong
            : false;

    if (managedGuard?.blockCounterMacroRegime === true && isCounterMacroRegime && !options.isAdd) {
      const macroLabel = managedGuard.macroRegimeLabel ?? 'BTC 4h 反向趋势';
      return {
        ok: false,
        reason:
          `BTC 4h 宏观 Regime 逆势拦截（硬护栏）：当前宏观状态为 ${macroLabel}，` +
          `禁止逆势新开${isLong ? '多' : '空'}单（${symbol}）；请顺应 4h 宏观方向交易或等待宏观状态切换。`,
      };
    }

    if (managedGuard?.marketRegimeV2 === 'dead_chop' && !options.isAdd) {
      const regimeLabel = managedGuard.marketRegimeV2Label ?? '死水横盘(dead_chop)';
      return {
        ok: false,
        reason:
          `全市场格局 V2 死水横盘拦截（硬护栏）：当前市场处于 ${regimeLabel}，` +
          `暂停新开${isLong ? '多' : '空'}单（${symbol}）以避免磨损；已有持仓管理、平仓与减仓不受影响。`,
      };
    }

    const radarEntry = !options.isAdd ? managedGuard?.radarBySymbol.get(symbol) : undefined;
    if (managedGuard !== undefined && !options.isAdd) {
      const rawFunding = radarEntry?.fundingRate ?? snapshot.derivatives.fundingRate;
      if (typeof rawFunding === 'number' && Number.isFinite(rawFunding)) {
        const fundingPct = rawFunding * 100;
        const maxShortPct =
          managedGuard.maxAdverseShortFundingRatePct !== undefined &&
          Number.isFinite(managedGuard.maxAdverseShortFundingRatePct)
            ? Math.max(0, managedGuard.maxAdverseShortFundingRatePct)
            : MANAGED_GUARD_DEFAULTS.maxAdverseShortFundingRatePct;
        const maxLongPct =
          managedGuard.maxAdverseLongFundingRatePct !== undefined &&
          Number.isFinite(managedGuard.maxAdverseLongFundingRatePct)
            ? Math.max(0, managedGuard.maxAdverseLongFundingRatePct)
            : MANAGED_GUARD_DEFAULTS.maxAdverseLongFundingRatePct;
        if (!isLong && maxShortPct > 0 && fundingPct <= -maxShortPct - 1e-9) {
          return {
            ok: false,
            reason:
              `极端负资金费硬拦截（防资金费抽血护栏）：${symbol} 当前资金费率 ${fundingPct.toFixed(4)}% ≤ -${maxShortPct.toFixed(2)}%` +
              `（极易触发 1h/4h 高频结算，单日空头持仓成本可达 1.2%–8%+），禁止新开空单；请观望或等待费率回落至 > -${maxShortPct.toFixed(2)}% 后再评估。`,
          };
        }
        if (isLong && maxLongPct > 0 && fundingPct >= maxLongPct + 1e-9) {
          return {
            ok: false,
            reason:
              `极端正资金费硬拦截（防资金费抽血护栏）：${symbol} 当前资金费率 +${fundingPct.toFixed(4)}% ≥ +${maxLongPct.toFixed(2)}%` +
              `（多头过度拥挤且高频结算成本极高），禁止新开多单；请观望或等待费率回落至 < +${maxLongPct.toFixed(2)}% 后再评估。`,
          };
        }
      }
    }
    const enforceWatchGuard =
      !options.isAdd && managedStyleSpec !== null && managedStyleSpec.enforceWatchTierGuard;
    const watchTierMode = managedStyleSpec?.watchTierMode ?? MANAGED_GUARD_DEFAULTS.watchTierMode;

    if (
      enforceWatchGuard &&
      watchTierMode === 'block' &&
      managedGuard?.requireRadarEntryForOpen === true &&
      radarEntry === undefined
    ) {
      return {
        ok: false,
        reason:
          `未评级标的硬拦截（AI500 准入底线）：${symbol} 缺少本轮 AI500 雷达评分与原型数据，` +
          `禁止未经过雷达/流动性/贴墙评估的标的直接开仓（请待其进入完整 AI500 评分池后再决策）。`,
      };
    }

    if (radarEntry?.wallBlocked === true) {
      const roomText =
        radarEntry.headroomToWallAtr !== undefined &&
        radarEntry.headroomToWallAtr !== null &&
        Number.isFinite(radarEntry.headroomToWallAtr)
          ? `${radarEntry.headroomToWallAtr.toFixed(1)}×ATR`
          : '< 0.8×ATR';
      return {
        ok: false,
        reason:
          `顺向贴墙无空间（空间硬护栏）：${symbol} 顺向距最近筹码墙仅 ${roomText}（< 0.8×ATR），` +
          `顺向盈亏比空间不足，禁止新开仓；请等待有效突破站稳或回踩拉开空间后再评估。`,
      };
    }

    const strongThr = managedGuard?.strongThreshold ?? 75;
    const orderSide: 'long' | 'short' = isLong ? 'long' : 'short';
    const isOppositeRadarBias =
      radarEntry?.bias !== undefined &&
      radarEntry.bias !== 'neutral' &&
      radarEntry.bias !== orderSide;
    const isTradableArchetype =
      radarEntry?.archetype === 'ignition' ||
      radarEntry?.archetype === 'pullback' ||
      radarEntry?.archetype === 'squeeze';
    const isCompressionOnly = radarEntry?.archetype === 'compression';
    const triggeredNoteBias = managedGuard?.noteTriggeredBiasBySymbol?.get(symbol);
    const isOppositeNoteBias =
      triggeredNoteBias !== undefined &&
      triggeredNoteBias !== 'neutral' &&
      triggeredNoteBias !== orderSide;
    const isNoteTriggeredQualified =
      radarEntry !== undefined &&
      managedGuard?.noteTriggeredSymbols?.has(symbol) === true &&
      radarEntry.score >= strongThr &&
      !isOppositeNoteBias &&
      !isOppositeRadarBias;
    const hasTradableArchetypeQualified =
      radarEntry !== undefined &&
      radarEntry.qualified === true &&
      isTradableArchetype &&
      !isOppositeRadarBias;

    /*
     * 波动压缩预警硬拦截（24 币 4 切分 90d WFO + 28d 真实 OI 交叉验证）：
     * - `compression` 仅属窄幅箱体蓄势预警，尚未放量破位，默认 block 模式下禁止直接开仓（除非命中笔记触发）；
     * - 在 `maxPositions = 2` 精选组合下，4 切分（含 12 个全新未见山寨 Set B）一致证明：
     *   `score ≥ strongThr(75)` 且同向的顺滑主趋势（即便未命中单棒起爆原型、archetype='none'）具备显著正期望（PF 1.18–1.34），
     *   故放行同向 `strong ≥ 75`（`!isCompressionOnly && !isOppositeRadarBias`），而低分 `< 75` 无原型标的仍由下方 Switch B 拦截。
     */
    if (
      enforceWatchGuard &&
      watchTierMode === 'block' &&
      radarEntry !== undefined &&
      isCompressionOnly &&
      !isNoteTriggeredQualified
    ) {
      return {
        ok: false,
        reason:
          `波动压缩蓄势预警拦截（AI500 准入护栏）：${symbol} 当前 AI500 评分 ${radarEntry.score}，原型为 波动压缩(compression·仅蓄势预警)` +
          `（尚未放量突破箱体，亦未触发观察笔记价位）。` +
          `请直接 wait 或用 update_notes 记下箱体上下沿放量突破价位，待突破确认或触达笔记价位后再入场。`,
      };
    }

    const isSoftQualified =
      radarEntry !== undefined &&
      ((radarEntry.score >= strongThr && !isCompressionOnly && !isOppositeRadarBias) ||
        hasTradableArchetypeQualified ||
        isNoteTriggeredQualified);
    const isWatchOrWeak = enforceWatchGuard && radarEntry !== undefined && !isSoftQualified;
    if (isWatchOrWeak) {
      const tierText = radarEntry.tier === 'watch' ? '观察档(watch)' : '偏弱档(skip)';
      const oppositeBiasNote = isOppositeRadarBias
        ? radarEntry.qualified === true && isTradableArchetype
          ? `，雷达原型达标方向为${radarEntry.bias === 'long' ? '做多(long)' : '做空(short)'}与当前开${isLong ? '多' : '空'}方向相反，不能借反向 qualified 豁免准入`
          : radarEntry.score >= strongThr
            ? `，雷达方向为${radarEntry.bias === 'long' ? '做多(long)' : '做空(short)'}与当前开${isLong ? '多' : '空'}方向相反，不能借反向强关注评分豁免准入`
            : ''
        : '';
      if (watchTierMode === 'block') {
        return {
          ok: false,
          reason:
            `低分观察/弱势档硬拦截（Switch B）：${symbol} 当前 AI500 评分 ${radarEntry.score}${radarEntry.score < strongThr ? ` < ${strongThr}` : `（门槛 ${strongThr}）`}` +
            `（${tierText}${oppositeBiasNote || '，未命中三类交易原型（起爆/回踩/挤压）达标且未达强关注门槛'}），禁止新开仓；仅放行同向强关注(≥${strongThr} 且非波动压缩)、同向命中 AI500 v3 三类可执行原型（起爆/回踩/挤压）达标(qualified) 或笔记触发且同向评分 ≥ ${strongThr} 的标的（观察笔记仅用于 0 Token 唤醒与解锁达标 compression 突破，不再豁免低分弱币）。`,
        };
      }
      const isLimitOrder = decision.entryType === 'limit' && (decision.limitPrice ?? 0) > 0;
      if (!isLimitOrder) {
        return {
          ok: false,
          reason:
            `观察档禁市价追单（硬护栏）：${symbol} 当前 AI500 评分 ${radarEntry.score} < ${strongThr}（${tierText}${oppositeBiasNote}），` +
            `禁止使用 market 市价追突破/破位（震荡市极易追在扫损点并承受双边 Taker 手续费）。` +
            `请改用 limit 挂关键结构位（POC/支撑阻力墙）的 Maker 限价单，或等待评分升至 ≥ ${strongThr} 再入场。`,
        };
      }
      const crossesMarket = price > 0 && (isLong ? entryPrice >= price : entryPrice <= price);
      if (crossesMarket) {
        return {
          ok: false,
          reason:
            `观察档禁穿价立即成交限价（硬护栏）：${symbol} 当前 AI500 评分 ${radarEntry.score} < ${strongThr}（${tierText}${oppositeBiasNote}），` +
            `挂单价 ${entryPrice} 已穿透当前市价 ${price}（等价市价追单）。请改挂真正回踩/反抽结构位的 Maker 限价单，或放弃观望。`,
        };
      }
    }

    /* --- 0c. 智能托管限价反逆向选择（止血 A：全面禁被动 LIMIT 接飞刀 + 兼容远价上限） --- */
    /*
     * 实盘 70 回合 + 30d 三折 OOS 交叉实证：
     *   - 实盘 LIMIT 43 笔 PF=0.50（净亏 -$14.30）vs MARKET 19 笔毛利为正；
     *   - 30d OOS 市价切入全程跑赢被动限价 +4.05pp ~ +15.57pp；
     *   - 默认 ai_managed 2.0（watchTierMode === 'block' 且未显式开启 allowPassiveLimitEntry）
     *     全面禁止新开仓挂被动 LIMIT 单，改用「观察笔记后台 3 分钟价位唤醒 + 确认后 market 按完整预算切入」。
     *   - 固定策略模式（managedGuard === undefined）与 Maker LIMIT reduceOnly 止盈单不受任何影响。
     */
    if (
      managedGuard !== undefined &&
      decision.entryType === 'limit' &&
      (decision.limitPrice ?? 0) > 0 &&
      price > 0
    ) {
      const effectiveWatchMode = managedGuard.watchTierMode ?? MANAGED_GUARD_DEFAULTS.watchTierMode;
      const allowPassiveLimit =
        effectiveWatchMode !== 'block' || managedGuard.allowPassiveLimitEntry === true;
      if (!allowPassiveLimit) {
        return {
          ok: false,
          reason:
            `智能托管 2.0 禁限价接刀（防逆向选择硬护栏）：${symbol} 禁止挂限价单（${entryPrice} vs 现价 ${price}）新开仓` +
            `（实盘 LIMIT PF=0.50 存在严重逆向选择：真主浪不回头全踏空、假突破砸穿必接满扫损）。` +
            `若当前结构与价位已到位，请直接用 market 按 100% 单笔预算切入；若认为当前价位偏高需等回调/反抽，` +
            `请直接 wait 并用 update_notes 写明触发价位，待后台 3 分钟触达确认后再用 market 切入。`,
        };
      }
      const isPassiveLimit = isLong ? entryPrice < price : entryPrice > price;
      if (isPassiveLimit) {
        const isMomentumArchetype =
          radarEntry?.archetype === 'ignition' || radarEntry?.archetype === 'squeeze';
        const isNoteTriggered = managedGuard.noteTriggeredSymbols?.has(symbol) === true;
        if (isMomentumArchetype && !isNoteTriggered) {
          const archetypeCn =
            radarEntry.archetype === 'ignition' ? '早期起爆(ignition)' : '挤压回收(squeeze)';
          return {
            ok: false,
            reason:
              `动量原型禁被动限价拦截（防逆向选择硬护栏）：${symbol} 当前命中 ${archetypeCn} 动量信号，` +
              `挂被动回踩限价单（${entryPrice} vs 现价 ${price}）存在严重逆向选择（真主浪不回头全踏空、假突破回头全成交接飞刀）。` +
              `若顺势突破已确认且未极端过伸，请直接用 market 按完整预算切入；若认为当前位置偏高需等结构回踩，请直接 wait 记观察笔记等 3 分钟价位触发后再出手。`,
          };
        }
        const limitOffsetPct = (Math.abs(price - entryPrice) / price) * 100;
        const maxLimitOffsetPct = isMajorSymbol(symbol) ? 1.2 : 1.8;
        if (limitOffsetPct > maxLimitOffsetPct) {
          return {
            ok: false,
            reason:
              `远价限价拦截（防踏空硬护栏）：${symbol} 挂单价 ${entryPrice} 偏离当前市价 ${price} 达 ${limitOffsetPct.toFixed(2)}%` +
              `（超过${isMajorSymbol(symbol) ? '主流' : '山寨'}上限 ${maxLimitOffsetPct.toFixed(1)}%）。` +
              `实盘偏离 >2% 的远价挂单极难成交却白占仓位名额与同向风险额度：` +
              `若顺势突破已确认，请直接用 market 按完整预算切入；若等小幅回踩，请将挂单价收近至偏离 ≤ ${maxLimitOffsetPct.toFixed(1)}%；` +
              `若认为必须大回调 3%+ 才敢接，请直接 wait 记观察笔记等价格真的回落再出手。`,
          };
        }
      }
    }

    /* --- 0d. 同方向连亏短冷却（仅 ai_managed 新开仓，独立于反向） ---------- */
    if (managedGuard !== undefined && !options.isAdd && managedGuard.directionCooldown) {
      const dirCd = isLong ? managedGuard.directionCooldown.long : managedGuard.directionCooldown.short;
      const nowMs = managedGuard.nowMs ?? Date.now();
      if (dirCd && Number.isFinite(dirCd.untilMs) && nowMs < dirCd.untilMs) {
        const remainMin = Math.max(1, Math.ceil((dirCd.untilMs - nowMs) / 60_000));
        return {
          ok: false,
          reason:
            `同方向连亏冷却拦截（智能托管硬护栏）：最近连续 ${dirCd.consecutiveLosses} 笔${isLong ? '做多' : '做空'}实质止损，` +
            `还需等待 ${remainMin} 分钟才允许新开${isLong ? '多' : '空'}单（反向机会与现有持仓管理不受影响）。`,
        };
      }
    }

    /* --- 1. Position slots ----------------------------------------------- */
    const chopMaxPositions =
      managedGuard?.effectiveMaxPositions !== undefined &&
      Number.isFinite(managedGuard.effectiveMaxPositions) &&
      managedGuard.effectiveMaxPositions > 0
        ? Math.floor(managedGuard.effectiveMaxPositions)
        : null;
    const isChopTightened = chopMaxPositions !== null && chopMaxPositions < risk.maxPositions;
    const baseEffectiveMax =
      chopMaxPositions !== null ? Math.min(risk.maxPositions, chopMaxPositions) : risk.maxPositions;
    const slotInfo =
      managedGuard !== undefined && !isChopTightened
        ? computeEffectiveSlotCapacity(
            baseEffectiveMax,
            managedGuard.freeRollBonusSlots ?? managedStyleSpec?.freeRollBonusSlots ?? 0,
            [...env.positions.values()],
          )
        : { effectiveMaxPositions: baseEffectiveMax, freeRolledCount: 0, bonusSlots: 0 };
    const effectiveMaxPositions = slotInfo.effectiveMaxPositions;
    if (!Number.isFinite(effectiveMaxPositions) || account.positionCount >= effectiveMaxPositions) {
      const chopSuffix = isChopTightened
        ? `（${managedGuard?.chopRegimeLabel ?? 'BTC 4h 低效震荡态'}临时收紧至 ${chopMaxPositions} 仓，单边趋势恢复后自动放回 ${risk.maxPositions} 仓）`
        : slotInfo.bonusSlots > 0
          ? `（含 ${slotInfo.bonusSlots} 个保本无风险奖励槽）`
          : '';
      return {
        ok: false,
        reason: `已达最大同时持仓数（${account.positionCount}/${effectiveMaxPositions}）${chopSuffix}。`,
      };
    }

    /* --- 2. Confidence --------------------------------------------------- */
    /*
     * ⚠️ **`null` 与 `0` 的拒绝理由必须不同。**
     *
     * 实测：模型输出的 JSON 里压根没有 `confidence`，而解析器当时填的是 `0` ——
     * 于是拒绝理由写着「置信度 0 低于要求的最低值 68」。**那句话是错的**：
     * 它会让人（和模型自己）去调低门槛，而真正的问题是这个字段从没被填过。
     *
     * 现在两者分开说：
     *   · `null` → **"你没有给出置信度"** —— 这是格式问题，调门槛没有用；
     *   · 数字   → 照旧报出实际值与门槛，那才是"真的不够自信"。
     *
     * 结果一样是拒绝（不知道把握就不该开仓），但**原因不同、该做的动作也不同**。
     * 一条把格式问题说成"信心不足"的错误理由，会让两边都往错的方向修。
     */
    if (decision.confidence === null) {
      return {
        ok: false,
        reason:
          `这一条决策没有给出置信度（\`confidence\` 字段缺失），无法判断你的把握 —— 因此不予开仓。` +
          `请在每个决策里都带上 0-100 的整数置信度；漏填不会被当作"很有把握"。`,
      };
    }
    if (
      !Number.isFinite(decision.confidence) ||
      !Number.isFinite(risk.minConfidence) ||
      decision.confidence < risk.minConfidence
    ) {
      return {
        ok: false,
        reason: Number.isFinite(decision.confidence)
          ? `置信度 ${decision.confidence} 低于要求的最低值 ${risk.minConfidence}。`
          : `置信度无效（${String(decision.confidence)}），无法判断把握 —— 因此不予开仓。`,
      };
    }

    /* --- 3. Leverage clamp ----------------------------------------------- */
    /*
     * ⚠️ **两个上限取小**：我们自己配的，与交易所实际允许的。
     *
     * 原来只看配置那一个 —— 于是配置写 20x 就照 20x 批，然后 `setLeverage` 被
     * 交易所拒（子账户是 5x、名义价值分档还会更低）。而模型收到的是一句
     * **它无法预先算出来的**拒绝。
     *
     * `exchangeMaxLeverageOf` 返回 null（读不到）时退回旧行为 —— **读不到档位
     * 不该让交易停下来**。
     */
    const configuredMax = isMajorSymbol(symbol) ? risk.btcEthMaxLeverage : risk.altcoinMaxLeverage;
    const exchangeMax = env.exchangeMaxLeverageOf?.(symbol) ?? null;
    const watchLevCap = isWatchOrWeak
      ? isMajorSymbol(symbol)
        ? (managedGuard?.watchMaxLeverageMajor ?? MANAGED_GUARD_DEFAULTS.watchMaxLeverageMajor)
        : (managedGuard?.watchMaxLeverageAlt ?? MANAGED_GUARD_DEFAULTS.watchMaxLeverageAlt)
      : null;
    let maxLeverage =
      exchangeMax !== null && exchangeMax > 0 ? Math.min(configuredMax, exchangeMax) : configuredMax;
    if (watchLevCap !== null && watchLevCap > 0) {
      maxLeverage = Math.min(maxLeverage, watchLevCap);
    }
    if (aiNativeGuard !== undefined) {
      maxLeverage = Math.min(maxLeverage, AI_NATIVE_SAFETY_BOUNDS.maxLeverage);
    }
    if (
      !Number.isFinite(configuredMax) ||
      configuredMax <= 0 ||
      !Number.isFinite(maxLeverage) ||
      maxLeverage <= 0
    ) {
      return { ok: false, reason: `${symbol} 杠杆上限配置无效，拒绝开仓。` };
    }
    let leverage = Math.round(num(decision.leverage, 0));
    if (leverage <= 0) {
      leverage = Math.min(risk.defaultLeverage, maxLeverage);
      if (!Number.isFinite(leverage) || leverage <= 0) {
        return { ok: false, reason: `${symbol} 默认杠杆配置无效，拒绝开仓。` };
      }
      adjustments.push(`模型未给出杠杆，已使用默认值 ${leverage}x。`);
    }
    if (leverage > maxLeverage) {
      const capReason =
        watchLevCap !== null && maxLeverage === watchLevCap && watchLevCap < configuredMax
          ? `（观察档 <${strongThr} 分杠杆封顶 ${watchLevCap}x）。`
          : exchangeMax !== null && exchangeMax < configuredMax
            ? `（交易所对该标的实际允许的上限；配置里写的是 ${configuredMax}x）。`
            : '。';
      adjustments.push(`杠杆已从 ${leverage}x 压到上限 ${maxLeverage}x${capReason}`);
      leverage = maxLeverage;
    }

    /* --- 4. Stop loss ---------------------------------------------------- */
    if (decision.stopLoss !== null && !Number.isFinite(decision.stopLoss)) {
      return { ok: false, reason: `${symbol} 止损价无效（${String(decision.stopLoss)}），拒绝开仓。` };
    }
    let stopLoss = decision.stopLoss;
    if (stopLoss === null || !(stopLoss > 0)) {
      if (aiNativeGuard !== undefined) {
        return {
          ok: false,
          reason: `${symbol} 未提供有效硬止损（stopLoss）：AI 原生模式强制每笔开仓明确设置 stopLoss，禁止无止损裸奔。`,
        };
      }
      if (risk.requireStopLoss && risk.fallbackStopLossPercent <= 0) {
        return { ok: false, reason: '未提供止损，且兜底止损已被禁用。' };
      }
      /*
       * ⚠️ 兜底比例按 `entryPrice` —— 挂单时这个止损是相对**挂单价**设的，
       * 而它成交也只会发生在那个价位。按市价设会让止损距离与设计不符。
       */
      const distance = entryPrice * (risk.fallbackStopLossPercent / 100);
      stopLoss = isLong ? entryPrice - distance : entryPrice + distance;
      adjustments.push(
        `模型未给出止损，已按配置的 ${risk.fallbackStopLossPercent}% 兜底比例设为 ${stopLoss.toFixed(6)}。`,
      );
    }

    /* --- 5. Take profit -------------------------------------------------- */
    if (decision.takeProfit !== null && !Number.isFinite(decision.takeProfit)) {
      return { ok: false, reason: `${symbol} 止盈价无效（${String(decision.takeProfit)}），拒绝开仓。` };
    }
    let takeProfit: number | null = decision.takeProfit;
    const effectiveRequireTakeProfit =
      aiNativeBounds !== null ? !aiNativeBounds.allowOptionalTakeProfit : risk.requireTakeProfit;
    if (takeProfit === null || !(takeProfit > 0)) {
      if (effectiveRequireTakeProfit) {
        if (risk.fallbackTakeProfitPercent <= 0) {
          return { ok: false, reason: '未提供止盈，且兜底止盈已被禁用。' };
        }
        const distance = entryPrice * (risk.fallbackTakeProfitPercent / 100);
        // 空头兜底止盈下限为入场价的 5%，避免 fallbackTakeProfitPercent ≥ 100 时算出 ≤ 0 的非法价格
        takeProfit = isLong ? entryPrice + distance : Math.max(entryPrice * 0.05, entryPrice - distance);
        adjustments.push(
          `模型未给出止盈，已按配置的 ${risk.fallbackTakeProfitPercent}% 兜底比例设为 ${takeProfit.toFixed(6)}。`,
        );
      } else {
        /* 策略显式关闭强制止盈（requireTakeProfit=false）时，允许无固定止盈的趋势追踪单。 */
        takeProfit = null;
      }
    }

    /* --- 6. Protection must sit on the correct side ---------------------- */
    /*
     * ⚠️ **方向校验按 `entryPrice`，理由与风险距离一样**：挂单那笔交易的失效位
     * 是相对**挂单价**说的。按市价判会把一笔正确的挂单判成"止损在错误的一侧"
     * —— 而那与"这笔亏不亏钱"毫无关系。
     *
     * 错误文案里说的是"未低于当前价" —— 现在它说的是**入场价**，措辞也跟着改。
     */
    if (!(stopLoss > 0)) {
      return {
        ok: false,
        reason: `止损价无效（${stopLoss}），必须为正数。`,
      };
    }
    if (isLong && !(stopLoss < entryPrice)) {
      return {
        ok: false,
        reason: `多头止损无效：止损价 ${stopLoss} 未低于入场价 ${entryPrice}。`,
      };
    }
    if (!isLong && !(stopLoss > entryPrice)) {
      return {
        ok: false,
        reason: `空头止损无效：止损价 ${stopLoss} 未高于入场价 ${entryPrice}。`,
      };
    }
    if (takeProfit !== null) {
      if (!(takeProfit > 0)) {
        return {
          ok: false,
          reason: `止盈价无效（${takeProfit}），必须为正数。`,
        };
      }
      if (isLong && !(takeProfit > entryPrice)) {
        return {
          ok: false,
          reason: `多头止盈无效：止盈价 ${takeProfit} 未高于入场价 ${entryPrice}。`,
        };
      }
      if (!isLong && !(takeProfit < entryPrice)) {
        return {
          ok: false,
          reason: `空头止盈无效：止盈价 ${takeProfit} 未低于入场价 ${entryPrice}。`,
        };
      }
    }

    /*
     * M1.3（2026-11-24）：限价入场防穿透止损校验。
     * 若当前市价本身已经穿越计划止损位，说明挂单论点在挂出前就已失效，
     * 必须直接拒单，绝不可允许挂出"成交即无保护强平"的限价单。
     */
    const isLimitEntry = decision.entryType === 'limit' && (decision.limitPrice ?? 0) > 0;
    if (isLimitEntry && price > 0) {
      if (isLong && price <= stopLoss) {
        return {
          ok: false,
          reason: `限价多单止损已失效：当前市价 ${price} 已低于或触及计划止损价 ${stopLoss}，挂单存在成交即无保护强平风险。`,
        };
      }
      if (!isLong && price >= stopLoss) {
        return {
          ok: false,
          reason: `限价空单止损已失效：当前市价 ${price} 已高于或触及计划止损价 ${stopLoss}，挂单存在成交即无保护强平风险。`,
        };
      }
    }

    /* --- 6b. 止损距离必须覆盖往返手续费（提案 §5） ------------------------ */
    /*
     * 一笔止损比往返手续费还近的交易，**即使方向做对了也是亏的**：价格必须先走完
     * 成本，才开始为账户挣钱。原来的风控只有 `minRiskRewardRatio`（要求盈亏比），
     * 而它有个漏洞 —— 一笔盈亏比达标但止损距离小于往返成本的交易，是数学上必亏的：
     * 止损幅度等于手续费时，胜率再高也只是在给交易所打工。
     *
     * 这条规则会拒掉一批"看起来没问题"的交易，而那正是目的：它把"手续费"从模型的
     * 一个考虑项，变成一条由代码强制执行的入场边界。**它只新增拒绝，不放宽任何
     * 既有上限**（§4.2）。
     *
     * 标记成 6b 而不是新增一段 14：源码里的这些数字标记与 `docs/MODULES.md`、
     * `docs/AGENTS.md` 的「14 步检查（源码标记 0–13）」一一对应，重编号会让那两份
     * 文档失准，而本次改动不允许改文档。校验本身是完整的一步，不是附属条件。
     */
    const feeMultiple = risk.minStopLossFeeMultiple;
    const observedFeeRate = env.roundTripFeeRate;
    const roundTripFeeRate =
      typeof observedFeeRate === 'number' && Number.isFinite(observedFeeRate) && observedFeeRate > 0
        ? observedFeeRate
        : risk.fallbackRoundTripFeeRate;
    /*
     * ⚠️ **风险距离与止损幅度都按"这笔交易真正的入场价"算**（见上面 `entryPrice`）。
     *
     * 挂单价与市价不同时，两者的差距会直接改变"止损够不够远"以及"盈亏比够不够"。
     * 用市价算会让一笔按 800.5 挂单的交易，被按 803.4 去评判 ——
     * 而它永远不会在 803.4 成交。
     */
    const riskDistance = Math.abs(entryPrice - stopLoss);
    const stopDistancePercent = (riskDistance / entryPrice) * 100;
    const minStopDistancePercent = roundTripFeeRate * feeMultiple * 100;

    /*
     * 容差 1e-9：止损幅度**恰好**等于 K × 手续费时必须通过。取"至少 K 倍"的字面意思，
     * 不额外收紧 —— 一个比宣称更严的门槛会让照做的人莫名其妙被拒，那比没有规则更糟。
     */
    if (feeMultiple > 0 && stopDistancePercent + 1e-9 < minStopDistancePercent) {
      const feeSource =
        observedFeeRate === null || observedFeeRate === undefined ? '配置的兜底费率' : '近期成交实测';
      return {
        ok: false,
        reason:
          `止损距离 ${stopDistancePercent.toFixed(3)}%（${price} → ${stopLoss}）不足往返手续费的 ${feeMultiple} 倍：` +
          /*
           * 最小幅度用 4 位小数，实际幅度用 3 位。
           *
           * 实测费率常常不是整数（模拟账户里就是 0.1001%），于是最小幅度是 0.3003% ——
           * 两者都只显示 3 位时会打印成"止损距离 0.300% …… 至少要有 0.300%"，读起来
           * 像一条自相矛盾的规则。数字的精度在这里是给人看的，多一位就没有歧义。
           */
          `按${feeSource}，往返成本约 ${(roundTripFeeRate * 100).toFixed(4)}%，止损幅度至少要有 ${minStopDistancePercent.toFixed(4)}%。` +
          '止损比交易成本还近的交易，方向做对了也是亏的。',
      };
    }
    /*
     * M1.3：若限价单本身已穿市价（会立即成交），按当前市价算的止损缓冲也必须满足
     * 最低手续费倍数门槛，防止挂单立即成交后距离止损过近被滑点打穿。
     */
    const limitImmediatelyMarketable =
      isLimitEntry && price > 0 && (isLong ? entryPrice >= price : entryPrice <= price);
    if (limitImmediatelyMarketable && feeMultiple > 0) {
      const marketStopPercent = (Math.abs(price - stopLoss) / price) * 100;
      if (marketStopPercent + 1e-9 < minStopDistancePercent) {
        return {
          ok: false,
          reason:
            `立即成交型限价单止损缓冲不足：按当前市价 ${price} 到止损 ${stopLoss} 仅 ${marketStopPercent.toFixed(3)}%，` +
            `低于最低安全缓冲 ${minStopDistancePercent.toFixed(4)}%。`,
        };
      }
    }
    if (feeMultiple > 0) {
      adjustments.push(
        `止损距离 ${stopDistancePercent.toFixed(3)}% ≥ 往返成本 ${(roundTripFeeRate * 100).toFixed(4)}% 的 ${feeMultiple} 倍。`,
      );
    }

    /*
     * 初始止损 ATR 噪声底线（仅 ai_managed 新开仓，按标的实时 ATR15m 自适应，不误伤低波主流币）：
     * - 实盘 80 笔归因显示初始止损 <1.0% 的贴脸窄止损（如 HYPE 0.75% / ADA 0.32%）PF 仅 0.30、
     *   单独吃掉 35% 全账户手续费且 12 分钟内即被正常波动扫出；
     * - 4 切分 OOS（Full-24 / Set A / Set B / 28d OI）进一步证伪过紧止损：1.5×ATR15m 在 Full-24 亏 -67.8%、
     *   在全新 Set B 亏 -79.5%（PF 0.79），而 2.0–2.5×ATR15m 为全正高原（峰值 2.0×ATR 均 PF 1.26 / 均 Sharpe 2.39）。
     * - 硬底线与保本/追踪呼吸空间统一对齐为 1.2×ATR15m（兼顾结构极紧回踩与低波主流），Prompt 锚定 2.0–2.5×ATR15m。
     */
    if (managedGuard !== undefined && !options.isAdd) {
      const minInitStopAtr =
        managedGuard.minInitialStopAtr15m !== undefined &&
        Number.isFinite(managedGuard.minInitialStopAtr15m) &&
        managedGuard.minInitialStopAtr15m > 0
          ? managedGuard.minInitialStopAtr15m
          : isSweepReversion
            ? 1.0
            : (managedStyleSpec?.minInitialStopAtr15m ?? MANAGED_GUARD_DEFAULTS.minInitialStopAtr15m);
      const minInitStopPct =
        managedGuard.minInitialStopPct !== undefined &&
        Number.isFinite(managedGuard.minInitialStopPct) &&
        managedGuard.minInitialStopPct >= 0
          ? managedGuard.minInitialStopPct
          : isSweepReversion
            ? 0.8
            : (managedStyleSpec?.minInitialStopPct ?? MANAGED_GUARD_DEFAULTS.minInitialStopPct);
      if (minInitStopPct > 0 && stopDistancePercent + 1e-9 < minInitStopPct) {
        return {
          ok: false,
          reason:
            `初始止损过窄拦截（${minInitStopPct.toFixed(1)}% 最小波动底线）：${symbol} 初始止损距离 ${stopDistancePercent.toFixed(2)}% ` +
            `< ${minInitStopPct.toFixed(2)}%。过窄止损会把名义价值放大至数倍权益并让手续费/滑点吞噬大比例风险预算，` +
            `请将止损放到真实结构失效位之外（≥ max(${minInitStopPct.toFixed(1)}%, ${minInitStopAtr.toFixed(1)}×ATR15m)）或直接观望。`,
        };
      }
      const entryAtr15mPct =
        radarEntry?.atr15mPct ?? managedGuard.atr15mBySymbol?.get(symbol) ?? null;
      if (typeof entryAtr15mPct === 'number' && Number.isFinite(entryAtr15mPct) && entryAtr15mPct > 0) {
        const stopDistAtr = stopDistancePercent / entryAtr15mPct;
        if (stopDistAtr + 1e-9 < minInitStopAtr) {
          const recAtrHint = isSweepReversion
            ? '≥ 1.0×ATR15m（且 ≤ 4.5%）'
            : managedStyleSpec?.profileId === 'aggressive'
              ? '1.8–2.5×ATR15m（且 ≤ 4.5%）'
              : '2.6–3.0×ATR15m';
          return {
            ok: false,
            reason:
              `初始止损过窄拦截（${minInitStopAtr.toFixed(1)}×ATR 噪声底线）：${symbol} 初始止损距离 ${stopDistancePercent.toFixed(2)}% ` +
              `仅 ${stopDistAtr.toFixed(2)}×ATR15m（< ${minInitStopAtr.toFixed(1)}×ATR15m=${(entryAtr15mPct * minInitStopAtr).toFixed(2)}%）。` +
              `窄于 ${minInitStopAtr.toFixed(1)}×ATR 的止损极易在正常 15m 影线波动中被扫损并放大手续费磨损，请把止损放到真实结构失效位之外（推荐 ${recAtrHint}，系统会按止损宽距自动反算杠杆，不放大单笔亏损额）或直接观望。`,
          };
        }
      }

      const maxInitStopPct =
        managedGuard.maxInitialStopPct !== undefined &&
        Number.isFinite(managedGuard.maxInitialStopPct) &&
        managedGuard.maxInitialStopPct >= 0
          ? managedGuard.maxInitialStopPct
          : isSweepReversion
            ? 4.5
            : (managedStyleSpec?.maxInitialStopPct ?? MANAGED_GUARD_DEFAULTS.maxInitialStopPct);
      if (maxInitStopPct > 0 && stopDistancePercent > maxInitStopPct + 1e-9) {
        const recHint = isSweepReversion
          ? '≥ max(0.8%, 1.0×ATR15m) 且 ≤ 4.5%'
          : managedStyleSpec?.profileId === 'aggressive'
            ? '1.8–2.5×ATR15m 且 ≤ 4.5%'
            : '2.0–3.0×ATR15m 且 ≤ 6.0%';
        return {
          ok: false,
          reason:
            `初始止损过宽拦截（${maxInitStopPct.toFixed(1)}% 硬上限）：${symbol} 初始止损距离 ${stopDistancePercent.toFixed(2)}% > ${maxInitStopPct.toFixed(1)}%。` +
            `过宽止损会强行把杠杆压低、仓位缩水并把止盈拉至难以触达的位置；请将止损收窄至真实近端结构位内（推荐 ${recHint}），若该币波动过大无合理止损位请直接 wait。`,
        };
      }

      /* 筹码峰 POC 防守墙内侧止损拦截：防止空单止损藏在上方近端阻力峰下方、多单止损藏在下方近端支撑峰上方被一键扫损。 */
      const poc = radarEntry?.poc ?? null;
      if (typeof poc === 'number' && Number.isFinite(poc) && poc > 0 && entryPrice > 0) {
        const wallProximityPct =
          typeof entryAtr15mPct === 'number' && Number.isFinite(entryAtr15mPct) && entryAtr15mPct > 0
            ? Math.min(2.5, Math.max(0.8, entryAtr15mPct))
            : 1.5;
        const tuckedInsideShortWall = !isLong && poc > entryPrice && stopLoss <= poc;
        const tuckedInsideLongWall = isLong && poc < entryPrice && stopLoss >= poc;
        if (tuckedInsideShortWall || tuckedInsideLongWall) {
          const gapPct = (Math.abs(poc - stopLoss) / entryPrice) * 100;
          if (gapPct <= wallProximityPct) {
            return {
              ok: false,
              reason:
                `止损落入筹码峰防守墙内侧（智能托管硬护栏）：${symbol} ${isLong ? '多单' : '空单'}止损 ${stopLoss} 位于近端 POC ${poc} ${isLong ? '上方' : '下方'}内侧（仅差 ${gapPct.toFixed(2)}% ≤ 缓冲窗 ${wallProximityPct.toFixed(2)}%），` +
                `极易被插针扫损后再按原方向运行。请将止损外移至 POC ${poc} 之外并留出噪声缓冲，或直接观望。`,
            };
          }
        }
      }
    }

    /* --- 6c. 逐仓保守强平距硬校验（liqDistPct ≥ 2.5 × SL） --------------- */
    const baseMinLiqMultiple =
      env.minLiquidationToStopMultiple !== undefined &&
      Number.isFinite(env.minLiquidationToStopMultiple)
        ? env.minLiquidationToStopMultiple
        : 2.5;
    const minLiqMultiple =
      aiNativeGuard !== undefined
        ? Math.max(AI_NATIVE_SAFETY_BOUNDS.minLiqToSlMultiple, baseMinLiqMultiple)
        : baseMinLiqMultiple;
    const mergedLiqRef =
      options.isAdd &&
      typeof options.mergedEntryPriceForLiq === 'number' &&
      Number.isFinite(options.mergedEntryPriceForLiq) &&
      options.mergedEntryPriceForLiq > 0
        ? options.mergedEntryPriceForLiq
        : null;
    const liqCheckStopLoss =
      mergedLiqRef !== null &&
      typeof options.effectiveStopForLiq === 'number' &&
      Number.isFinite(options.effectiveStopForLiq) &&
      options.effectiveStopForLiq > 0
        ? isLong
          ? Math.max(stopLoss, options.effectiveStopForLiq)
          : Math.min(stopLoss, options.effectiveStopForLiq)
        : stopLoss;
    const liqStopDistancePercent =
      mergedLiqRef !== null
        ? Math.max(
            0,
            ((isLong ? mergedLiqRef - liqCheckStopLoss : liqCheckStopLoss - mergedLiqRef) /
              mergedLiqRef) *
              100,
          )
        : stopDistancePercent;
    if (minLiqMultiple > 0 && liqStopDistancePercent > 0 && leverage > 0) {
      const requiredLiqDistPct = liqStopDistancePercent * minLiqMultiple;
      const liqDistPct = 100 / leverage - 0.5;
      if (liqDistPct + 1e-9 < requiredLiqDistPct) {
        const maxSafeLev = Math.floor(100 / (requiredLiqDistPct + 0.5));
        if (maxSafeLev < 1) {
          return {
            ok: false,
            reason:
              `止损距离 ${liqStopDistancePercent.toFixed(2)}% 过宽，即使 1x 杠杆逐仓保守强平距（99.50%）` +
              `也无法满足 ≥ ${minLiqMultiple}×SL（需 ≥ ${requiredLiqDistPct.toFixed(2)}%）硬约束，拒绝开仓。`,
          };
        }
        if (maxSafeLev < leverage) {
          adjustments.push(
            `为满足强平距 ≥ ${minLiqMultiple}×SL 硬约束已降杠杆：杠杆由 ${leverage}x 降至 ${maxSafeLev}x` +
              `（原逐仓保守强平距 ${liqDistPct.toFixed(2)}% < ${minLiqMultiple}×SL ${requiredLiqDistPct.toFixed(2)}%）。`,
          );
          leverage = maxSafeLev;
        }
      }
    }

    /* --- 7. Reward:risk -------------------------------------------------- */
    /*
     * ⚠️ **分子分母都按 `entryPrice`** —— 与上面 `riskDistance` 同一口径。
     *
     * 混用（一个按市价、一个按挂单价）会算出一个**毫无意义**的比值，
     * 而它可能恰好落在门槛两侧的任意一边。
     */
    if (takeProfit !== null) {
      const rewardDistance = Math.abs(takeProfit - entryPrice);
      const rewardRisk = riskDistance > 0 ? rewardDistance / riskDistance : 0;
      const effectiveMinRr = isSweepReversion ? 1.6 : risk.minRiskRewardRatio;
      if (
        !Number.isFinite(effectiveMinRr) ||
        !Number.isFinite(rewardRisk) ||
        rewardRisk + 1e-9 < effectiveMinRr
      ) {
        return {
          ok: false,
          reason: `盈亏比 1:${rewardRisk.toFixed(2)} 低于要求的 1:${effectiveMinRr}。`,
        };
      }
    }

    /* --- 8. Notional ----------------------------------------------------- */
    /*
     * ══════════════════════════════════════════════════════════════════════
     *  ⭐ **以"自身保证金"为上限**（2026-10-13 用户要求）
     * ══════════════════════════════════════════════════════════════════════
     *
     * ## 用户的原话
     *
     * > 「**不要限制单笔上限**（由于系统【逐仓】运行，所以一笔交易最多亏损保证金，
     * >  所以用户会自己控制，不需要系统限制最大止损金额），
     * >  改成**以自身保证金为限制**」
     *
     * ## 为什么原来的上限是一个真瓶颈（实测数据）
     *
     * 原口径：`maxNotionalByRatio = 权益 × ratio`，实测 `#11` 的
     * `altcoinMaxPositionValueRatio = 1` → **上限只有 20.75 USDT**。
     * 而交易所对多数标的的最小名义是 5–50 —— 于是**根本没有可做的空间**。
     *
     * 逐仓下这个上限是**多余的**：一笔的最大亏损 = 它自己的保证金
     *（强平不会动别的仓位），所以"能亏多少"由**划了多少保证金**决定，
     * 而不是由"权益的多少倍"决定。
     *
     * ## 新口径：可用保证金 × 杠杆
     *
     * ```
     *   maxNotionalByMargin = 可用余额（或权益） × 该标的的杠杆上限
     * ```
     * 实测：20.75 × 12 = **249 USDT** —— 比原来的 20.75 宽 12 倍。
     *
     * ⚠️ **这不是"没有上限"**：上限仍然是**你账上的钱**（物理边界），
     * 而且 `maxMarginUsage`（保证金占用上限）与最小名义两个约束照旧。
     * 变的只是"上限怎么算" —— 从一个人为的比例换成你自己的资金。
     *
     * ⚠️ **默认关闭**（`marginBasedLimit: false`）——
     * 既有机器人（尤其实盘 `#10`）的行为**逐字节不变**。
     */
    const useMarginLimit = risk.marginBasedLimit === true;
    const maxRatio = isMajorSymbol(symbol) ? risk.btcEthMaxPositionValueRatio : risk.altcoinMaxPositionValueRatio;
    /*
     * 杠杆上限：与下面算保证金时用的是同一个值（逐仓 + 该标的的上限）。
     * ⚠️ 必须在 `maxNotionalByRatio` **之前**取到 —— 否则新口径用不了它。
     */
    const leverageCap = isMajorSymbol(symbol) ? risk.btcEthMaxLeverage : risk.altcoinMaxLeverage;
    const safeAvailableBalance = Number.isFinite(account.availableBalance) ? account.availableBalance : 0;
    const maxNotionalByMargin = Math.max(0, safeAvailableBalance) * leverageCap;
    const maxNotionalByRatio = useMarginLimit ? maxNotionalByMargin : account.equity * maxRatio;
    if (!Number.isFinite(maxNotionalByRatio) || maxNotionalByRatio < 0) {
      return { ok: false, reason: `${symbol} 名义价值上限计算无效，拒绝开仓。` };
    }

    let notional = num(decision.positionSizeUsd, 0);

    if (notional <= 0) {
      // Derive from the stated risk budget when available — this is the most
      // faithful reading of the model's intent.
      const riskUsd = num(decision.riskUsd, 0);
      if (riskUsd > 0 && riskDistance > 0) {
        /* 用 entryPrice 而非市价 price：确保最终 (notional / entryPrice) * |entryPrice - stopLoss| === riskUsd。 */
        notional = (riskUsd / riskDistance) * entryPrice;
        adjustments.push(
          `按模型给出的风险金额 $${riskUsd.toFixed(2)} 反推仓位，名义价值 $${notional.toFixed(2)}。`,
        );
      } else {
        notional = Math.min(maxNotionalByRatio, account.equity * 0.1);
        adjustments.push(
          `模型未给出仓位大小，已默认使用 $${notional.toFixed(2)} 名义价值（权益的 10%）。`,
        );
      }
    }

    if (notional > maxNotionalByRatio) {
      adjustments.push(
        useMarginLimit
          ? `名义价值已从 $${notional.toFixed(2)} 降至 $${maxNotionalByRatio.toFixed(2)}（以可用保证金 × ${leverageCap}x 为上限）。`
          : `名义价值已从 $${notional.toFixed(2)} 降至 $${maxNotionalByRatio.toFixed(2)}（上限为权益的 ${maxRatio} 倍）。`,
      );
      notional = maxNotionalByRatio;
    }

    /* --- 9. Margin budget ------------------------------------------------ */
    const requiredMargin = notional / leverage;
    const maxAllowedMargin = account.equity * (risk.maxMarginUsage / 100);
    const marginHeadroom = Math.max(0, maxAllowedMargin - account.marginUsed);
    const spendable = Math.min(marginHeadroom, Math.max(0, account.availableBalance));

    /*
     * 可用保证金或余额已经见底（或为非有限值）时，必须在此直接拒绝，绝不可静默把 notional 归零后
     * 落入 §9b 报出误导性的「单笔风险 $0.00 —— 仓位太小」。
     */
    if (
      !Number.isFinite(risk.maxMarginUsage) ||
      !Number.isFinite(maxAllowedMargin) ||
      !Number.isFinite(marginHeadroom) ||
      !Number.isFinite(spendable) ||
      spendable <= 0
    ) {
      const reason =
        !Number.isFinite(marginHeadroom) || marginHeadroom <= 0
          ? `保证金占用已达上限（已用 $${account.marginUsed.toFixed(2)} / 上限 $${maxAllowedMargin.toFixed(2)}，${risk.maxMarginUsage}%），无法再开新仓。`
          : `可用余额不足（$${Math.max(0, account.availableBalance).toFixed(2)}），无法再开新仓。`;
      return { ok: false, reason };
    }

    let marginClamped = false;
    if (!Number.isFinite(requiredMargin) || requiredMargin > spendable) {
      const reducedNotional = spendable * leverage;
      adjustments.push(
        `名义价值已从 $${notional.toFixed(2)} 降至 $${reducedNotional.toFixed(2)}，以适配可用保证金（$${spendable.toFixed(2)}）。`,
      );
      notional = reducedNotional;
      marginClamped = true;
    }

    /* --- 9a. 智能托管策略风格层：正常态/CPPI 单笔风险硬封顶 + Switch D 宏观缩放 + 同向相关性上限（稳健 5%/平衡 5.5%/进取 9%） --- */
    let activeRiskCapUsd: number | null = null;
    const riskCapLabels: string[] = [];
    if (managedGuard && managedStyleSpec && stopDistancePercent > 0) {
      // 正常态 + 动态回撤/连亏降档（CPPI）单笔风险硬封顶（零风险滚仓豁免）：
      // 无论 dynamicRiskScale 是否 < 1，始终强制约束单笔初始止损风险 ≤ riskPerTradePercent × min(1, dynamicRiskScale)，
      // 彻底消灭正常态（scale=1）单笔超额冒 6% 权益风险的漏洞。
      if (!options.skipDirectionalRiskGuard) {
        const clampedScale = Math.min(1, managedStyleSpec.dynamicRiskScale);
        const effectiveSingleRiskPct = risk.riskPerTradePercent * clampedScale;
        const singleCapUsd = (account.equity * effectiveSingleRiskPct) / 100;
        if (singleCapUsd > 0) {
          activeRiskCapUsd =
            activeRiskCapUsd === null ? singleCapUsd : Math.min(activeRiskCapUsd, singleCapUsd);
          if (clampedScale < 0.999) {
            const scaleLabel =
              managedGuard.dynamicRiskLabel ?? `${Math.round(clampedScale * 100)}%`;
            riskCapLabels.push(
              `动态回撤降档(${scaleLabel})单笔风险上限 ${effectiveSingleRiskPct.toFixed(2)}%`,
            );
          } else {
            riskCapLabels.push(`单笔风险硬上限 ${effectiveSingleRiskPct.toFixed(2)}%`);
          }
        }

        // Switch D（BTC 4h Macro Regime）逆势风险乘数：仅逆势时作用于单笔风险上限 activeRiskCapUsd
        const rawMacroMult = managedGuard.macroRegimeRiskMultiplier;
        if (
          isCounterMacroRegime &&
          typeof rawMacroMult === 'number' &&
          Number.isFinite(rawMacroMult) &&
          rawMacroMult > 0 &&
          rawMacroMult < 1 &&
          activeRiskCapUsd !== null &&
          activeRiskCapUsd > 0
        ) {
          activeRiskCapUsd = activeRiskCapUsd * rawMacroMult;
          const macroCapPct = (activeRiskCapUsd / account.equity) * 100;
          const macroLabel = managedGuard.macroRegimeLabel ?? 'BTC 4h 逆势';
          riskCapLabels.push(
            `宏观Regime(${macroLabel})乘数×${rawMacroMult}（单笔上限 ${macroCapPct.toFixed(2)}%）`,
          );
        }
        // 全市场格局 V2 风险缩放乘数（与 managedReplay.ts 1:1 对齐）
        const regimeV2Scale = managedStyleSpec.regimeV2RiskScale;
        if (regimeV2Scale < 1 && activeRiskCapUsd !== null && activeRiskCapUsd > 0) {
          activeRiskCapUsd = activeRiskCapUsd * regimeV2Scale;
          const regimeCapPct = (activeRiskCapUsd / account.equity) * 100;
          const regimeLabel = managedGuard.marketRegimeV2Label ?? '全市场格局 V2';
          riskCapLabels.push(
            `全市场格局V2(${regimeLabel})乘数×${regimeV2Scale}（单笔上限 ${regimeCapPct.toFixed(2)}%）`,
          );
        }
        // 同向高相关收益缩仓（WFO 4/4 切分验证：滚动 48 根 15m 收益 Pearson r ≥ 0.70 时单笔风险 ×0.50）
        const corrEntry = managedGuard.sameSideCorrelationBySymbol?.get(symbol);
        const sameSideCorr = isLong ? corrEntry?.long : corrEntry?.short;
        const corrThreshold =
          managedGuard.sameSideCorrelationThreshold !== undefined &&
          Number.isFinite(managedGuard.sameSideCorrelationThreshold)
            ? managedGuard.sameSideCorrelationThreshold
            : managedStyleSpec.sameSideCorrelationThreshold;
        const rawCorrScale =
          managedGuard.sameSideCorrelationScale !== undefined &&
          Number.isFinite(managedGuard.sameSideCorrelationScale)
            ? managedGuard.sameSideCorrelationScale
            : MANAGED_GUARD_DEFAULTS.sameSideCorrelationScale;
        if (
          typeof sameSideCorr === 'number' &&
          Number.isFinite(sameSideCorr) &&
          sameSideCorr >= corrThreshold &&
          rawCorrScale > 0 &&
          rawCorrScale < 1 &&
          activeRiskCapUsd !== null &&
          activeRiskCapUsd > 0
        ) {
          activeRiskCapUsd = activeRiskCapUsd * rawCorrScale;
          const corrCapPct = (activeRiskCapUsd / account.equity) * 100;
          riskCapLabels.push(
            `同向高相关缩仓(r=${sameSideCorr.toFixed(2)}≥${corrThreshold.toFixed(2)})×${rawCorrScale}（单笔上限 ${corrCapPct.toFixed(2)}%）`,
          );
        }

        // 24h 极端加速段防穿仓缩仓：顺向 24h 已暴走 ≥ 18% 且高波动 ATR15m ≥ 1.8% 时自动半仓（不封杀真主浪，仅防山寨 STOP_MARKET 穿仓滑点暴亏）
        if (!options.isAdd && radarEntry && activeRiskCapUsd !== null && activeRiskCapUsd > 0) {
          const raw24h = radarEntry.change24hPct;
          const rawAtr = radarEntry.atr15mPct ?? managedGuard.atr15mBySymbol?.get(symbol) ?? null;
          const ext24hThr =
            managedGuard.extreme24hScaleThresholdPct !== undefined &&
            Number.isFinite(managedGuard.extreme24hScaleThresholdPct)
              ? managedGuard.extreme24hScaleThresholdPct
              : MANAGED_GUARD_DEFAULTS.extreme24hScaleThresholdPct;
          const extAtrThr =
            managedGuard.extreme24hMinAtr15mPct !== undefined &&
            Number.isFinite(managedGuard.extreme24hMinAtr15mPct)
              ? managedGuard.extreme24hMinAtr15mPct
              : MANAGED_GUARD_DEFAULTS.extreme24hMinAtr15mPct;
          const extScale =
            managedGuard.extreme24hRiskScale !== undefined &&
            Number.isFinite(managedGuard.extreme24hRiskScale)
              ? managedGuard.extreme24hRiskScale
              : managedStyleSpec.extreme24hRiskScale;
          if (
            typeof raw24h === 'number' &&
            Number.isFinite(raw24h) &&
            typeof rawAtr === 'number' &&
            Number.isFinite(rawAtr) &&
            ext24hThr > 0 &&
            extAtrThr > 0 &&
            extScale > 0 &&
            extScale < 1
          ) {
            const signed24h = isLong ? raw24h : -raw24h;
            if (signed24h >= ext24hThr && rawAtr >= extAtrThr) {
              activeRiskCapUsd = activeRiskCapUsd * extScale;
              const extCapPct = (activeRiskCapUsd / account.equity) * 100;
              riskCapLabels.push(
                `24h极端加速防滑点缩仓(顺向${signed24h.toFixed(1)}%≥${ext24hThr}%·ATR${rawAtr.toFixed(2)}%)×${extScale}（单笔上限 ${extCapPct.toFixed(2)}%）`,
              );
            }
          }
        }
      }

      // 观察档半仓风险限制（仅 watchTierMode === 'half_risk' 时会走到此处）
      if (isWatchOrWeak && radarEntry) {
        const watchRiskCapPct = Math.min(
          risk.riskPerTradePercent * 0.5,
          managedGuard.watchMaxRiskPercent ?? MANAGED_GUARD_DEFAULTS.watchMaxRiskPercent,
        );
        if (watchRiskCapPct > 0) {
          const capUsd = (account.equity * watchRiskCapPct) / 100;
          activeRiskCapUsd = activeRiskCapUsd === null ? capUsd : Math.min(activeRiskCapUsd, capUsd);
          riskCapLabels.push(`观察档(${radarEntry.score}<${strongThr})风险减半上限 ${watchRiskCapPct.toFixed(2)}%`);
        }
      }

      // 同方向所有持仓+挂单合计初始止损风险上限（按档位：稳健 5% / 平衡 5.5% / 进取 9%）；
      // 零风险加仓（原仓位或合并止损已到保本/盈利侧）不占用新增同向风险额度。
      if (!options.skipDirectionalRiskGuard) {
        const dirSummary = computeDirectionalRiskSummary(
          env.positions.values(),
          managedGuard.pendingExposures ?? [],
          account.equity,
          risk.fallbackStopLossPercent,
        );
        const existingDirRiskUsd = isLong ? dirSummary.longRiskUsd : dirSummary.shortRiskUsd;
        const existingDirRiskPct = isLong ? dirSummary.longRiskPercent : dirSummary.shortRiskPercent;
        const hasSameDirMajor = isLong ? dirSummary.hasLongMajor : dirSummary.hasShortMajor;
        const maxDirPct = managedStyleSpec.maxDirectionalRiskPercent;
        const maxDirUsd = (account.equity * maxDirPct) / 100;
        const remainingDirUsd = Math.max(0, maxDirUsd - existingDirRiskUsd);

        if (existingDirRiskUsd > 0 && remainingDirUsd <= 1e-9) {
          return {
            ok: false,
            reason:
              `同向相关性风险已满（护栏）：当前${isLong ? '多头' : '空头'}已有敞口初始止损风险 $${existingDirRiskUsd.toFixed(2)}` +
              `（占权益 ${existingDirRiskPct.toFixed(2)}% ≥ 上限 ${maxDirPct.toFixed(1)}%），禁止继续叠加同向风险。` +
              `请等待现有同向仓位止损移至保本、减仓，或改选反向/观望。`,
          };
        }
        if (maxDirUsd > 0) {
          activeRiskCapUsd =
            activeRiskCapUsd === null ? remainingDirUsd : Math.min(activeRiskCapUsd, remainingDirUsd);
          riskCapLabels.push(
            existingDirRiskUsd > 0
              ? `同向相关性剩余额度 ${((remainingDirUsd / account.equity) * 100).toFixed(2)}%（已占 ${existingDirRiskPct.toFixed(2)}%/${maxDirPct.toFixed(1)}%）`
              : `同向总风险上限 ${maxDirPct.toFixed(1)}%`,
          );
        }
        if (
          !options.isAdd &&
          managedStyleSpec.allowMajorAltHalving &&
          !isMajorSymbol(symbol) &&
          hasSameDirMajor
        ) {
          const altCorrelatedCapPct = risk.riskPerTradePercent * 0.5;
          const altCorrelatedCapUsd = (account.equity * altCorrelatedCapPct) / 100;
          if (altCorrelatedCapUsd > 0) {
            activeRiskCapUsd =
              activeRiskCapUsd === null
                ? altCorrelatedCapUsd
                : Math.min(activeRiskCapUsd, altCorrelatedCapUsd);
            riskCapLabels.push(`已有同向主流敞口，稳健档同向山寨风险减半上限 ${altCorrelatedCapPct.toFixed(2)}%`);
          }
        }
      }
    } else if (aiNativeGuard && aiNativeBounds && stopDistancePercent > 0 && !options.skipDirectionalRiskGuard) {
      const singleCapUsd = (account.equity * aiNativeBounds.maxSingleTradeRiskPct) / 100;
      let effectiveSingleCapUsd = singleCapUsd;
      if (options.isAdd) {
        const existingPos = env.positions.get(symbol);
        if (existingPos) {
          const oldStop = existingPos.stopLoss;
          const tighterStop =
            oldStop !== null && oldStop > 0
              ? isLong
                ? Math.max(oldStop, stopLoss)
                : Math.min(oldStop, stopLoss)
              : stopLoss;
          const existingPosRiskUsd = computeExposureStopRiskUsd(
            {
              side: existingPos.side,
              entryPrice: existingPos.entryPrice,
              stopLoss: tighterStop,
              quantity: existingPos.quantity,
            },
            risk.fallbackStopLossPercent,
          );
          effectiveSingleCapUsd = Math.max(0, singleCapUsd - existingPosRiskUsd);
          if (effectiveSingleCapUsd <= 1e-9) {
            return {
              ok: false,
              reason:
                `单笔止损风险已满（AI 原生安全带）：${symbol} 现有持仓止损风险 $${existingPosRiskUsd.toFixed(2)}` +
                `（已达上限 ${aiNativeBounds.maxSingleTradeRiskPct.toFixed(1)}% = $${singleCapUsd.toFixed(2)}），禁止继续加仓。`,
            };
          }
        }
      }
      if (effectiveSingleCapUsd > 0) {
        activeRiskCapUsd =
          activeRiskCapUsd === null
            ? effectiveSingleCapUsd
            : Math.min(activeRiskCapUsd, effectiveSingleCapUsd);
        riskCapLabels.push(
          `AI 原生单笔风险硬上限 ${aiNativeBounds.maxSingleTradeRiskPct.toFixed(2)}%`,
        );
      }

      const dirSummary = computeDirectionalRiskSummary(
        env.positions.values(),
        aiNativeGuard.pendingExposures ?? [],
        account.equity,
        risk.fallbackStopLossPercent,
      );
      const computedTotalRiskUsd = dirSummary.longRiskUsd + dirSummary.shortRiskUsd;
      const providedTotalRiskUsd =
        typeof aiNativeGuard.currentTotalOpenRiskPct === 'number' &&
        Number.isFinite(aiNativeGuard.currentTotalOpenRiskPct) &&
        aiNativeGuard.currentTotalOpenRiskPct >= 0
          ? (account.equity * aiNativeGuard.currentTotalOpenRiskPct) / 100
          : 0;
      const existingTotalRiskUsd = Math.max(computedTotalRiskUsd, providedTotalRiskUsd);
      const existingTotalRiskPct =
        account.equity > 0 ? (existingTotalRiskUsd / account.equity) * 100 : 0;
      const maxTotalUsd = (account.equity * aiNativeBounds.maxTotalRiskPct) / 100;
      const remainingTotalUsd = Math.max(0, maxTotalUsd - existingTotalRiskUsd);

      if (remainingTotalUsd <= 1e-9) {
        return {
          ok: false,
          reason:
            `组合总止损风险已满（AI 原生安全带）：当前合计敞口止损风险 $${existingTotalRiskUsd.toFixed(2)}` +
            `（占权益 ${existingTotalRiskPct.toFixed(2)}% ≥ 上限 ${aiNativeBounds.maxTotalRiskPct.toFixed(1)}%），禁止继续开仓。`,
        };
      }
      activeRiskCapUsd =
        activeRiskCapUsd === null ? remainingTotalUsd : Math.min(activeRiskCapUsd, remainingTotalUsd);
      riskCapLabels.push(
        existingTotalRiskUsd > 0
          ? `组合总风险剩余额度 ${((remainingTotalUsd / account.equity) * 100).toFixed(2)}%（已占 ${existingTotalRiskPct.toFixed(2)}%/${aiNativeBounds.maxTotalRiskPct.toFixed(1)}%）`
          : `组合总风险硬上限 ${aiNativeBounds.maxTotalRiskPct.toFixed(1)}%`,
      );
    }

    let riskCapNotional: number | null = null;
    let riskGuardClamped = false;
    if (activeRiskCapUsd !== null && stopDistancePercent > 0) {
      riskCapNotional = (activeRiskCapUsd / stopDistancePercent) * 100;
    }
    // 智能托管单仓名义硬封顶（90d 4 宇宙 WFO 4/4 胜：单仓名义 ≤ 权益 1.8×，防低波窄止损放大名义与手续费）
    if (managedGuard !== undefined && !options.isAdd && account.equity > 0) {
      const maxSingleRatio =
        managedGuard.maxSingleNotionalEquityRatio !== undefined &&
        Number.isFinite(managedGuard.maxSingleNotionalEquityRatio) &&
        managedGuard.maxSingleNotionalEquityRatio >= 0
          ? managedGuard.maxSingleNotionalEquityRatio
          : (managedStyleSpec?.maxSingleNotionalEquityRatio ??
            MANAGED_GUARD_DEFAULTS.maxSingleNotionalEquityRatio);
      if (maxSingleRatio > 0) {
        const singleNotionalCap = account.equity * maxSingleRatio;
        if (riskCapNotional === null || singleNotionalCap < riskCapNotional) {
          riskCapNotional = singleNotionalCap;
          riskCapLabels.push(`单仓名义上限 ${maxSingleRatio.toFixed(1)}×权益($${singleNotionalCap.toFixed(2)})`);
        }
      }
    }
    if (riskCapNotional !== null && notional > riskCapNotional) {
      adjustments.push(
        `名义价值已从 $${notional.toFixed(2)} 降至 $${riskCapNotional.toFixed(2)}（硬护栏：${riskCapLabels.join('；')}）。`,
      );
      notional = riskCapNotional;
      riskGuardClamped = true;
    }

    /* --- 9b. 单笔风险预算下限（固定策略模式专用；智能托管模式由 managedGuard 跳过防误杀窄止损主流单） --- */
    /*
     * 移到 §9 之后的原因：
     *   1) 模型可能省略 positionSizeUsd 而由 §8 按 riskUsd 或 10% 权益反推，在 §7.5 提前检查会误杀合法决策；
     *   2) 若 positionSizeUsd 为 NaN 或被 §8/§9 裁小，这里基于清洗后的最终 notional 检查，防 NaN 绕过或缩水后漏检；
     *   3) 加仓（options.isAdd）豁免整仓风险预算下限；
     *   4) 智能托管模式（managedGuard 存在）跳过 §9b 风险预算下限硬拒，避免窄止损主流顺势单（ETH/ZEC 等）在杠杆/保证金约束下被误杀。
     */
    if (
      !options.isAdd &&
      env.managedGuard === undefined &&
      aiNativeGuard === undefined &&
      process.env.AQ_ENFORCE_RISK_BUDGET === 'true' &&
      stopDistancePercent > 0
    ) {
      const baseRiskBudgetUsd = (env.account.equity * risk.riskPerTradePercent) / 100;
      const riskBudgetUsd =
        activeRiskCapUsd !== null
          ? Math.min(baseRiskBudgetUsd, activeRiskCapUsd)
          : baseRiskBudgetUsd;
      if (Number.isFinite(riskBudgetUsd) && riskBudgetUsd > 0) {
        const safeNotional = Number.isFinite(notional) ? notional : 0;
        const stopRiskUsd = (safeNotional * stopDistancePercent) / 100;
        const minBudgetRatio =
          env.minRiskBudgetRatio !== undefined &&
          Number.isFinite(env.minRiskBudgetRatio) &&
          env.minRiskBudgetRatio >= 0 &&
          env.minRiskBudgetRatio <= 1
            ? env.minRiskBudgetRatio
            : 0.5;
        const minAcceptableUsd = riskBudgetUsd * minBudgetRatio;
        if (
          minBudgetRatio > 0 &&
          (!Number.isFinite(stopRiskUsd) || stopRiskUsd + 1e-9 < minAcceptableUsd)
        ) {
          const suggestedNotionalUsd = (riskBudgetUsd / stopDistancePercent) * 100;
          const reason = marginClamped
            ? `剩余可用保证金不足（仅剩 $${spendable.toFixed(2)}，最多开名义 $${safeNotional.toFixed(0)}），` +
              `导致单笔风险 $${stopRiskUsd.toFixed(2)} 低于风险预算下限（$${minAcceptableUsd.toFixed(2)}，建议先平仓释放保证金）。`
            : `单笔风险 $${stopRiskUsd.toFixed(2)} 只有风险预算（$${riskBudgetUsd.toFixed(2)}）的 ` +
              `${((stopRiskUsd / riskBudgetUsd) * 100).toFixed(0)}% —— 仓位太小，净盈亏对账户几乎不可见。` +
              `按止损距离 ${stopDistancePercent.toFixed(3)}% 反推，名义应 ≥ $${suggestedNotionalUsd.toFixed(0)}（当前 $${safeNotional.toFixed(0)}）。`;
          return {
            ok: false,
            reason,
          };
        }
      }
    }

    /* --- 10. Minimums（物理安全硬底线层：交易所最小名义 vs 人为 minPositionSize） --- */
    /*
     * ⚠️ **`marginBasedLimit` / 加仓（`isAdd`） / 智能托管小资金（`< $300`）不再受人为 `minPositionSize` 卡死，
     * 仅守交易所物理下限 `exchangeMin`。**
     * 固定策略模式（无 `managedGuard` 且 `marginBasedLimit: false` 且非加仓）仍然执行 `max(minPositionSize, exchangeMin)` —— 逐字节不变。
     */
    const exchangeMin = env.minNotionalOf(symbol);
    const smallManagedAccount =
      (env.managedGuard !== undefined || aiNativeGuard !== undefined) && account.equity < 300;
    const bypassArtificialMin = useMarginLimit || options.isAdd === true || smallManagedAccount;
    const effectiveMin = useMarginLimit ? exchangeMin : bypassArtificialMin ? exchangeMin : Math.max(risk.minPositionSize, exchangeMin);
    if (
      !Number.isFinite(exchangeMin) ||
      exchangeMin < 0 ||
      !Number.isFinite(effectiveMin) ||
      !Number.isFinite(notional)
    ) {
      return {
        ok: false,
        reason: `${symbol} 最小名义门槛或仓位名义价值无效（非有限值），拒绝开仓。`,
      };
    }
    if (notional < effectiveMin) {
      if (riskGuardClamped && riskCapLabels.length > 0) {
        return {
          ok: false,
          reason:
            `受护栏限制（${riskCapLabels.join('；')}），允许最大名义 $${notional.toFixed(2)} ` +
            `低于${bypassArtificialMin ? '交易所下限' : '最低要求'} $${effectiveMin.toFixed(2)} —— ` +
            `请放弃该低性价比/高相关提案，等待强关注标的或同向仓位移动止损至保本后再开。`,
        };
      }
      return {
        ok: false,
        reason:
          bypassArtificialMin
            ? `仓位名义价值 $${notional.toFixed(2)} 低于交易所下限 $${effectiveMin.toFixed(2)}（低于它发不出去）。`
            : `仓位名义价值 $${notional.toFixed(2)} 低于最低要求 $${effectiveMin.toFixed(2)}。`,
      };
    }
    if (!Number.isFinite(marginHeadroom) || marginHeadroom <= 0) {
      return {
        ok: false,
        reason: `保证金占用已达 ${risk.maxMarginUsage}% 上限，没有空间开新仓。`,
      };
    }

    /* --- 11. Enforce entry throttling ------------------------------------ */
    if (
      !Number.isFinite(env.entriesThisCycle) ||
      !Number.isFinite(config.throttle.maxEntriesPerCycle) ||
      env.entriesThisCycle >= config.throttle.maxEntriesPerCycle
    ) {
      return {
        ok: false,
        reason: `开仓节流：本周期已开 ${env.entriesThisCycle} 仓（上限 ${config.throttle.maxEntriesPerCycle}）。`,
      };
    }
    if (
      !Number.isFinite(env.entriesLastHour) ||
      !Number.isFinite(config.throttle.maxEntriesPerHour) ||
      env.entriesLastHour >= config.throttle.maxEntriesPerHour
    ) {
      return {
        ok: false,
        reason: `开仓节流：最近一小时内已开 ${env.entriesLastHour} 仓（上限 ${config.throttle.maxEntriesPerHour}）。`,
      };
    }

    /* --- 12. Tradability ------------------------------------------------- */
    /*
     * ⚠️ **这里必须用 `entryPrice`（限价单 = 挂单价），不是市价。**
     *
     * 实测（三次真实失败，2026-09-24 ~ 09-26）：
     *
     *     LTCUSDT 报 $20 名义、市价 71.05 → 算出 0.281 张 = $19.97 ≥ $20 ✅ 引擎放行
     *     而实际挂单价 72.55 → 0.275 × 72.55 = **$19.9513 < $20** → 交易所拒绝
     *
     *     错误原文：「LTCUSDT 的名义价值不足：0.275 × 72.55 = 19.9513 USDT，
     *                低于交易所下限 20 USDT。」
     *
     * 也就是说：**引擎按市价放行、交易所按挂单价拒绝** —— 同一个函数里两个口径，
     * 而唯一的后果就是这笔交易白丢一次机会。第 13 步（钳制保护位）早就统一用
     * `entryPrice` 了（见上面的长注释），第 12 步漏了。
     */
    let quantity = env.quantityFor(symbol, notional, entryPrice);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return {
        ok: false,
        reason: `${symbol} 按交易所最小变动单位取整后为 0 张，请调大 position_size_usd。`,
      };
    }

    // Re-derive the notional from the actually-tradable quantity so that every
    // recorded figure matches what the exchange will really fill.
    let finalNotional = quantity * entryPrice;

    /*
     * ⚠️ **向下取整掉到最低名义之下时，先试一档向上 —— 不要直接拒。**
     *
     * 取整方向必须向下（多买一点就是多冒一点风险），但**向下之后恰好掉到门槛之下**
     * 属于"差一档"，不是"这笔不成立"。直接拒会白白放掉一次机会。
     *
     * 实测（用户的原话：「仅仅差了 0.53，这是不是模型计算问题？这种系统是否给
     * 一定容错帮他补齐？（不然导致错失机会？）」）：ETHUSDT 报 $22.00 名义、
     * 价格 2768.18、`stepSize` 0.001 —— `$22 / 2768.18 = 0.007947`，
     * **向下取整 0.007 = $19.47**，差 $0.53 没够到 $20 的门槛，整笔被拒。
     * 而**上取一档是 0.008 = $22.15** —— 只比模型要的多 0.7%。
     *
     * ## 这不是放宽风控
     *
     * 进位后的名义**必须仍然落在这一步之前就已经算好的两个上限之内**：
     * `maxNotionalByRatio`（名义比例上限）与 `spendable`（可用保证金）。
     * 也就是说它只是"在允许的空间里把数量凑到能下单"，一条约束都没动。
     * 而门槛本身（`effectiveMin`）也一个字没改 —— 越过不了就还是拒。
     */
    if (finalNotional < effectiveMin && env.quantityUpFor) {
      const bumped = env.quantityUpFor(symbol, quantity);
      const bumpedNotional = bumped * entryPrice;
      const withinRatio = bumpedNotional <= maxNotionalByRatio + 1e-9;
      const withinMargin = bumpedNotional / leverage <= spendable + 1e-9;
      const withinRiskCap = riskCapNotional === null || bumpedNotional <= riskCapNotional + 1e-9;
      if (bumped > quantity && withinRatio && withinMargin && withinRiskCap) {
        adjustments.push(
          `数量从 ${quantity} 上取一档到 ${bumped}（名义 $${finalNotional.toFixed(2)} → ` +
            `$${bumpedNotional.toFixed(2)}），以越过最低名义 $${effectiveMin.toFixed(2)}。`,
        );
        quantity = bumped;
        finalNotional = bumpedNotional;
      } else if (bumped > quantity) {
        const ratioCap = maxNotionalByRatio;
        const marginCap = spendable * leverage;
        const riskCap = riskCapNotional ?? Number.POSITIVE_INFINITY;
        const cap = Math.min(ratioCap, marginCap, riskCap);
        const capLabel =
          riskCap <= ratioCap && riskCap <= marginCap
            ? `护栏风险上限（${riskCapLabels.join('；')}）`
            : ratioCap <= marginCap
              ? '名义比例上限'
              : '可用保证金上限';
        return {
          ok: false,
          reason:
            `取整后的数量（${quantity}）价值 $${finalNotional.toFixed(2)}，低于最低要求 $${effectiveMin.toFixed(2)}；` +
            `而上一档数量（${bumped}）价值 $${bumpedNotional.toFixed(2)}，会超过${capLabel} $${cap.toFixed(2)}。` +
            `**这个标的在当前账户规模下不存在任何合规的数量 —— 不要再对它提案，` +
            `换一个价格量级更合适的标的，或者先给账户增加资金。**`,
        };
      }
    }

    if (!Number.isFinite(finalNotional) || finalNotional < effectiveMin) {
      return {
        ok: false,
        reason: `取整后的数量（${quantity}）价值 $${finalNotional.toFixed(2)}，低于最低要求 $${effectiveMin.toFixed(2)}。`,
      };
    }
    if (Math.abs(finalNotional - notional) > 1e-9) {
      adjustments.push(
        `名义价值已调整为 $${finalNotional.toFixed(2)} 以匹配交易所最小下单单位（数量 ${quantity}）。`,
      );
    }

    /* --- 13. Snap both protection levels to a valid side of the entry ------ */
    /*
     * ⚠️ **钳制的基准价必须是 `entryPrice`（这笔交易真正会成交的价），不是市价。**
     *
     * 第 6 / 6b / 7 步（方向、止损侧、盈亏比）用的都是 `entryPrice` ——
     * 限价单取挂单价，因为**那张单要么在挂单价成交、要么不成交**。
     * 而这里原来传的是 `price`（永远等于当前市价），于是同一个函数里
     * 出现了两个口径，后果是**静默推翻刚刚校验过的盈亏比**：
     *
     *     空头限价卖 98、市价 100、止损 99、止盈 96、要求 R:R ≥ 2
     *       第 7 步（按 98 算）：下行 1 / 上行 2 = 1:2  → 通过 ✅
     *       第 13 步（按 100 算）：clampStopLoss(99, 100, false) = max(99, 100.0001) = 100.0001
     *                            → 止损被静默挪远一倍，实际盈亏比变成 1:1，而且
     *                              **没有任何一条 `adjustments` 留下痕迹**（违反 §2.1）
     *
     * 对称地，多头限价买 102、市价 100、止损 101 会被放宽到 99.9999。
     * 用统一的 `entryPrice` 之后，"钳制"只在**取整把保护位推到了入场价的错误
     * 一侧**时才起作用 —— 那正是这个函数唯一该做的事。
     */
    const roundedStop = clampStopLoss(stopLoss, entryPrice, isLong);
    const roundedTarget = takeProfit !== null ? clampTakeProfit(takeProfit, entryPrice, isLong) : null;

    // 风险金额同样按 entryPrice 计量：它才是这笔交易的入场价（第 7 步的口径）。
    const finalRiskUsd = Math.abs(entryPrice - roundedStop) * quantity;
    const riskPercentOfEquity = account.equity > 0 ? (finalRiskUsd / account.equity) * 100 : 0;

    return {
      ok: true,
      decision: {
        ...decision,
        leverage,
        positionSizeUsd: finalNotional,
        stopLoss: roundedStop,
        takeProfit: roundedTarget,
        riskUsd: finalRiskUsd,
        /*
         * ⚠️ **把算好的数量交出去 —— 下单路径必须用它，不要再自己算一遍。**
         *
         * 详见 `Decision.quantity` 的注释：两处各算一遍就会分叉，而分叉的代价
         * 已经实测过（引擎按市价放行、下单按挂单价取整 → 名义不够 → 整笔被拒）。
         */
        quantity,
        adjustments: [
          ...decision.adjustments,
          ...adjustments,
          `本笔交易风险 $${finalRiskUsd.toFixed(2)}（占权益 ${riskPercentOfEquity.toFixed(2)}%）。`,
        ],
      },
    };
  }
}

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Keep the stop on the safe side of the entry after rounding.
 *
 * A long stop that lands *above* the entry, or a short stop below it, would be
 * triggered immediately on entry. These helpers clamp in the safe direction
 * only — the take-profit needs the mirror-image clamp, and conflating the two
 * silently inverts the target for every trade.
 */
function clampStopLoss(value: number, price: number, isLong: boolean): number {
  const rounded = Number(value.toPrecision(12));
  return isLong ? Math.min(rounded, price * 0.999999) : Math.max(rounded, price * 1.000001);
}

/** Mirror of `clampStopLoss`: a target must stay beyond the entry, never inside it. */
function clampTakeProfit(value: number, price: number, isLong: boolean): number {
  const rounded = Number(value.toPrecision(12));
  return isLong ? Math.max(rounded, price * 1.000001) : Math.min(rounded, price * 0.999999);
}

/* -------------------------------------------------------------------------- */
/*  Drawdown guard                                                             */
/* -------------------------------------------------------------------------- */

/**
 * The "giveback" rule: a position that has shown a decent profit is closed if it
 * surrenders too much of that peak.
 *
 * This exists because models are systematically bad at protecting open profit —
 * they keep finding reasons to hold a winner that has already turned. The rule
 * is mechanical and outside the model's control.
 */
export function shouldCloseForDrawdown(
  position: PositionView,
  config: StrategyConfig,
): { close: boolean; reason: string } {
  const guard = config.drawdownGuard;
  if (!guard.enabled) return { close: false, reason: '' };

  /*
   * ⚠️ **`activationPercent` 为 0（或负数）= 关闭这条守卫，而不是"见亏就平"。**
   *
   * 下面的判据是 `peak < guard.activationPercent` —— 当它是 0 时，任何
   * `peak >= 0` 的仓位都会通过这道闸门，接着 `current < 0` 又满足，
   * 于是**一个刚开仓、浮亏一点点、峰值只是 0 的仓位会被立刻平掉**。
   * 而 schema 允许配 0（`z.number().min(0)`），"0 = 关闭"又是本项目其它
   * 阈值（`breakevenTriggerPercent` / `trailingStopPercent`）的既有约定 ——
   * 同一个约定在这里被读成了相反的意思。
   *
   * 所以在运行时把它当"关闭"处理（而不是去收紧 schema —— 那会让已有配置
   * 在升级时校验失败，而它们本来是有意义的）。
   */
  if (!Number.isFinite(guard.activationPercent) || !(guard.activationPercent > 0)) {
    return { close: false, reason: '' };
  }
  if (!Number.isFinite(guard.givebackRatio) || !(guard.givebackRatio > 0)) {
    return { close: false, reason: '' };
  }
  if (!Number.isFinite(position.peakPnlPercent) || !Number.isFinite(position.unrealizedPnlPercent)) {
    return { close: false, reason: '' };
  }

  /*
   * 成本感知 + 杠杆解耦（2026-11-24 线上实测修复 + 单调性修复）：
   *   高杠杆下（如 10x–18x），单纯按保证金 ROE%（如 1.5%–3%）触发意味着价格仅抖动
   *   0.15%–0.17% 就激活回撤守卫，回吐一半时毛利还不够付双边 taker 手续费（0.10%），
   *   把大量小盈利单强平在净亏损线上，同时把盈亏比系统性砍坏。
   *
   *   现在把双边手续费折算到保证金 ROE 口径：
   *     feeRoePercent       = roundTripFeeRate × leverage × 100
   *     effectiveActivation = max(guard.activationPercent, feeRoePercent × 4)
   *       → 至少走出 4 倍双边手续费的真实价差盈利（约 0.40%）才启动回撤守卫；
   *     costBreakevenRoe    = feeRoePercent × 1.2
   *       → 一旦峰值已达到 `effectiveActivation` 激活线，守卫就已武装：
   *         若当前浮盈急跌至 `costBreakevenRoe` 以下（乃至转负），必须严格保持单调触发平仓，
   *         消除 `[effectiveActivation, 2 × effectiveActivation)` 区间“高处平仓、急跌转亏反而逃逸”的断点。
   */
  const leverage =
    Number.isFinite(position.leverage) && position.leverage > 0 ? position.leverage : 1;
  const roundTripFeeRate =
    Number.isFinite(config.riskControl.fallbackRoundTripFeeRate) &&
    config.riskControl.fallbackRoundTripFeeRate >= 0
      ? config.riskControl.fallbackRoundTripFeeRate
      : 0.001;
  const feeRoePercent = roundTripFeeRate * leverage * 100;
  const effectiveActivation = Math.max(guard.activationPercent, feeRoePercent * 4);
  const costBreakevenRoe = feeRoePercent * 1.2;

  const peak = position.peakPnlPercent;
  if (peak < effectiveActivation) return { close: false, reason: '' };

  const current = position.unrealizedPnlPercent;
  if (current <= costBreakevenRoe) {
    const stateDesc =
      current < 0
        ? `当前已转为亏损（${current.toFixed(2)}%）`
        : current === 0
          ? `当前已回吐全部浮盈（${current.toFixed(2)}%）`
          : `当前仅剩 +${current.toFixed(2)}%（已跌破手续费保本线 ~${costBreakevenRoe.toFixed(2)}%）`;
    return {
      close: true,
      reason: `回撤守卫：最高浮盈 +${peak.toFixed(2)}%，${stateDesc}，落袋保护利润。`,
    };
  }

  const giveback = (peak - current) / peak;
  if (giveback >= guard.givebackRatio) {
    return {
      close: true,
      reason: `回撤守卫：最高浮盈 +${peak.toFixed(2)}%，当前 +${current.toFixed(2)}%，已回吐峰值的 ${(giveback * 100).toFixed(0)}%（上限 ${(guard.givebackRatio * 100).toFixed(0)}%）。`,
    };
  }

  return { close: false, reason: '' };
}

/* -------------------------------------------------------------------------- */
/*  Circuit breakers                                                           */
/* -------------------------------------------------------------------------- */

export interface CircuitBreakerState {
  /** Realised PnL since 00:00 UTC. */
  dailyRealizedPnl: number;
  /** Highest equity ever recorded for this trader. */
  highWaterEquity: number;
}

export interface CircuitBreakerVerdict {
  /** When true, no new positions may be opened. */
  blocked: boolean;
  reason: string;
  /**
   * 这个熔断**什么时候自己解除**。
   *
   * ⚠️ **两种熔断的解除方式完全不同，不能用一句话概括。**
   *
   * 原来调用方对所有 `blocked` 都写「熔断按单日结算，跨过零点后自动恢复」——
   * **那句话只对 `daily_loss` 成立**。而 `total_drawdown` 完全没有"按日"的概念：
   * 它比较的是**历史最高水位**与当前权益，要等权益自己涨回门槛以内才解除。
   *
   * 实测后果：一个被总回撤熔断的机器人，每一轮的 `executionLog` 都在告诉操作员
   * 「跨过零点后自动恢复」—— 而它已经这样静默地跳过了 15 个周期。**空仓时权益不会
   * 自己变化，所以它永远等不到那一天。** 这比不写原因更糟：它给的是一个
   * **会让人安心地不去处理**的错误信息。
   *
   * 类型的单一来源在 `@aq/shared`（控制台也要用同一个），这里只是引用它。
   */
  kind: CircuitBreakerKind;
}

/**
 * Stop opening new positions when the account is bleeding.
 *
 * Deliberately does *not* close existing positions — that is the drawdown
 * guard's job. This only prevents digging the hole deeper.
 */
export function checkCircuitBreakers(
  config: StrategyConfig,
  equity: number,
  state: CircuitBreakerState,
): CircuitBreakerVerdict {
  const { maxDailyLossPercent, maxTotalDrawdownPercent } = config.circuitBreaker;

  if (!Number.isFinite(equity) || equity < 0) {
    return {
      blocked: true,
      kind: 'total_drawdown',
      reason: `总回撤熔断（数据异常保护）：当前权益无效（${String(equity)}），禁止新开仓。`,
    };
  }
  if (!Number.isFinite(maxTotalDrawdownPercent) || !Number.isFinite(state.highWaterEquity)) {
    return {
      blocked: true,
      kind: 'total_drawdown',
      reason: '总回撤熔断（数据异常保护）：回撤阈值或高水位非有限值，禁止新开仓。',
    };
  }
  if (!Number.isFinite(maxDailyLossPercent) || !Number.isFinite(state.dailyRealizedPnl)) {
    return {
      blocked: true,
      kind: 'daily_loss',
      reason: '单日亏损熔断（数据异常保护）：日亏阈值或当日已实现盈亏非有限值，禁止新开仓。',
    };
  }

  if (maxTotalDrawdownPercent > 0 && state.highWaterEquity > 0) {
    const drawdown = ((state.highWaterEquity - equity) / state.highWaterEquity) * 100;
    if (!Number.isFinite(drawdown) || drawdown >= maxTotalDrawdownPercent) {
      return {
        blocked: true,
        kind: 'total_drawdown',
        reason: `总回撤熔断：权益较最高水位 $${state.highWaterEquity.toFixed(2)} 回撤了 ${drawdown.toFixed(2)}%（上限 ${maxTotalDrawdownPercent}%）。`,
      };
    }
  }

  if (maxDailyLossPercent > 0 && state.dailyRealizedPnl < 0) {
    if (equity <= 0) {
      return {
        blocked: true,
        kind: 'daily_loss',
        reason: `单日亏损熔断：今日已实现亏损 $${Math.abs(state.dailyRealizedPnl).toFixed(2)}，且当前权益 $${equity.toFixed(2)} 已归零（上限 ${maxDailyLossPercent}%）。`,
      };
    }
    const dailyLossPercent = (Math.abs(state.dailyRealizedPnl) / equity) * 100;
    if (!Number.isFinite(dailyLossPercent) || dailyLossPercent >= maxDailyLossPercent) {
      return {
        blocked: true,
        kind: 'daily_loss',
        reason: `单日亏损熔断：今日已实现亏损 $${Math.abs(state.dailyRealizedPnl).toFixed(2)}，占权益 ${dailyLossPercent.toFixed(2)}%（上限 ${maxDailyLossPercent}%）。`,
      };
    }
  }

  return { blocked: false, kind: 'none', reason: '' };
}
