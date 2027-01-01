import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/*  Coin universe                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Where the candidate-coin universe comes from.
 *
 * - `static`  : the user's hand-written symbol list
 * - `coinpool`: dynamically ranked universe (liquidity / momentum screen)
 * - `oi_top`  : symbols with the fastest open-interest growth
 * - `mixed`   : union of the above, de-duplicated, multi-source tags preserved
 */
export const CoinSourceTypeSchema = z.enum(['static', 'coinpool', 'oi_top', 'mixed', 'funnel']);
export type CoinSourceType = z.infer<typeof CoinSourceTypeSchema>;

/** How the dynamic `coinpool` universe is ranked. */
export const CoinPoolRankSchema = z.enum([
  'quote_volume', // 24h notional turnover — the most liquid majors
  'gainers', // 24h price change, descending
  'losers', // 24h price change, ascending
  'volatility', // 24h (high-low)/low — best for scalping regimes
  'funding_extreme', // largest |funding rate| — crowded positioning
]);
export type CoinPoolRank = z.infer<typeof CoinPoolRankSchema>;

export const CoinSourceConfigSchema = z.object({
  sourceType: CoinSourceTypeSchema.default('static'),
  /** Explicit symbols, e.g. `["BTCUSDT","ETHUSDT"]`. Normalised to upper-case. */
  staticCoins: z.array(z.string()).default([]),

  /** `mixed` mode toggles. */
  useCoinPool: z.boolean().default(false),
  useOITop: z.boolean().default(false),

  /** How many symbols the dynamic universe contributes. */
  coinPoolLimit: z.number().int().min(1).max(200).default(20),
  /**
   * **团队模式：漏斗的第一层要拉多少全市场候选**（`sourceType: 'funnel'` 用）。
   *
   * ⚠️ **这是"漏斗的入口宽度"，不是"最终候选数"** —— 最终数量由
   * `market/funnel.ts` 的 `DEFAULT_FUNNEL` 每层 `keep` 决定（默认 60 → 30）。
   *
   * 为什么不复用 `coinPoolLimit`：那是**另两种模式**在用的（只做一层排序取前 N），
   * 而漏斗需要**先拿到全市场** —— 否则"每层淘汰了多少"这个可解释性会失真
   *（第一层会显示"淘汰 0"，因为上游已经砍过了）。
   */
  funnelUniverseLimit: z.number().int().min(1).max(1500).default(500),
  coinPoolRank: CoinPoolRankSchema.default('quote_volume'),

  /**
   * Drop anything below this 24h turnover (USDT).
   *
   * ⚠️ **只挡成交额**，不挡稳定币 —— 稳定币是 `excludeStablecoins` 的事
   * （下面那个字段）。这两个判据曾被挤在同一行注释里，于是下面那个字段
   * 被写成了 schema 里不存在的名字，**被 zod 静默丢弃**，团队模式的
   * 候选池一直带着稳定币在跑。
   */
  minQuoteVolume24h: z.number().min(0).default(50_000_000),
  /**
   * 把**稳定币**（USDC / FDUSD / TUSD …）的永续从候选池里剔掉。
   *
   * ⚠️ 为什么需要一个显式开关而不是顺手过滤：`SymbolRegistry` 只按
   * `quoteAsset === 'USDT'` 过滤（`binance/symbols.ts`），那只挡掉了
   * **计价**资产是别的币的合约，挡不住**标的**本身是稳定币的
   * （`USDCUSDT` 这类报价与波动都接近锚定值的永续）。
   * 而它们不是无害的：名义波动接近 0、手续费与资金费占绝对主导，
   * 放进一个 8–20 个位置的候选池就是**挤掉真实机会**。
   *
   * ⚠️ 判据是**白名单**：`STABLE_BASE_ASSETS` 里列出的那些（名单外 → 视作普通标的、
   * 保留）。
   *
   * ⚠️ **默认 `false` 而不是 `true` —— 这是影响面的问题，不是风格问题。**
   * 存量策略（conservative / aggressive）的 `config_json` 里**没有这个键**，
   * 读出来时会落到 schema 默认值。若默认 `true`，那些**正在实盘跑**的策略
   * 会在下一次读取时**静默开始过滤稳定币** —— 候选池变了，而没人做过这个决定。
   * 本仓库对"另两种模式的选池行为逐字节不变"有明确要求（见 `coins.ts` funnel 分支的注释）。
   * 真正想要过滤的 `defaultAiTeamConfig()` 显式写 `true`，所以团队模式照样生效。
   */
  excludeStablecoins: z.boolean().default(false),
  /** Only consider symbols whose open interest exceeds this (USDT). */
  minOpenInterestUsd: z.number().min(0).default(5_000_000),

  /** How many symbols the OI-growth source contributes. */
  oiTopLimit: z.number().int().min(1).max(100).default(10),
  /** OI growth is measured over this window (hours). */
  oiTopWindowHours: z.number().int().min(1).max(24).default(4),
  /**
   * 候选评分门槛（0–100）。**0 表示关闭**（与其它风控字段同一约定）。
   *
   * 低于这个分数的标的**不进提示词**。
   *
   * 为什么需要它：实测单次决策的提示词是 69,678 字符 / 48,005 tokens，
   * 而其中相当一部分标的是陪跑的。**"多看"和"看得准"不是一回事** ——
   * 信号淹没在数据里本身就会让判断变差，不只是变贵。
   *
   * ⚠️ 门槛太严会把机会一起滤掉，而**"不交易"也是一种亏损**（错过机会）。
   * 所以在 AI 托管模式下它是 AI 可调的参数，且要按"改了什么、之后真实结果如何"来检验。
   */
  minScore: z.number().min(0).max(100).default(0),
});

/* -------------------------------------------------------------------------- */
/*  Indicators                                                                 */
/* -------------------------------------------------------------------------- */

export const TIMEFRAMES = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d'] as const;
export const TimeframeSchema = z.enum(TIMEFRAMES);
export type Timeframe = z.infer<typeof TimeframeSchema>;

export const KlineConfigSchema = z.object({
  /** Timeframe whose indicators are shown inline next to the price. */
  primaryTimeframe: TimeframeSchema.default('5m'),
  /** Every timeframe rendered into the prompt, oldest → newest. */
  selectedTimeframes: z.array(TimeframeSchema).min(1).default(['5m', '15m', '1h', '4h']),
  /**
   * How many candles are fetched and fed to the indicator calculations.
   *
   * Must comfortably exceed the longest indicator warm-up. MACD(26,9) needs 26
   * candles for the slow EMA plus 9 more for its signal line — 35 before the
   * histogram produces a single value — and EMA50 needs 50. A value of 30, the
   * intuitive default, silently yields an empty MACD.
   */
  primaryCount: z.number().int().min(10).max(1000).default(60),

  /**
   * **每个指标往提示词里渲染多少个最近的点。**
   *
   * ## 为什么它必须是一个参数，而不是写死的 30
   *
   * 实测：每个候选标的的区块约 **10,200 字**，而 7 个候选 ≈ 68,000 字 ——
   * 这是每轮约 49,700 tokens 的**主体来源**。它几乎全是逐根 K 线的原始数字数组：
   *
   *     价格: [106.5000, 106.3800, 106.4500, …]   ← 每个指标 30 个数
   *
   * 而 `30` 原来是 `series()` 的一个默认参数，**没有任何配置项** ——
   * 于是"给它更多历史还是更少"这个取舍，**由代码替 AI 做了**。
   *
   * 那违背了 AI 托管的前提。这个值现在可调，AI 可以自己权衡：
   *   · 点少 → 省 token、少干扰，但形态判断的依据变薄
   *   · 点多 → 依据厚，但每轮成本线性上升
   *
   * ## 默认值保持 30
   *
   * 它已经在生产上跑了 498 个周期、行为可预期。**改默认值等于改变所有既有机器人
   * 的输入，而那件事该由能衡量它的那一方来做** —— 也就是握着绩效数据的 AI，
   * 不是这一次代码改动。
   */
  promptPoints: z.number().int().min(5).max(120).default(30),
});

export const IndicatorConfigSchema = z.object({
  kline: KlineConfigSchema.prefault({}),

  enableEma: z.boolean().default(true),
  emaPeriods: z.array(z.number().int().min(2).max(400)).default([20, 50]),

  enableMacd: z.boolean().default(true),
  macdFast: z.number().int().min(2).default(12),
  macdSlow: z.number().int().min(3).default(26),
  macdSignal: z.number().int().min(2).default(9),

  enableRsi: z.boolean().default(true),
  rsiPeriods: z.array(z.number().int().min(2).max(200)).default([7, 14]),

  enableAtr: z.boolean().default(true),
  atrPeriods: z.array(z.number().int().min(2).max(200)).default([14]),

  enableVolume: z.boolean().default(true),
  enableOi: z.boolean().default(true),
  enableFundingRate: z.boolean().default(true),
  /** Taker buy/sell flow, used as a free substitute for paid net-flow feeds. */
  enableQuantData: z.boolean().default(false),
  /** Cross-sectional OI ranking table appended to the prompt. */
  enableOiRanking: z.boolean().default(false),
});
export type IndicatorConfig = z.infer<typeof IndicatorConfigSchema>;

/* -------------------------------------------------------------------------- */
/*  Risk control — enforced in code, outside the model's reach                  */
/* -------------------------------------------------------------------------- */

export const RiskControlConfigSchema = z.object({
  /** Hard ceiling on concurrently open positions. */
  maxPositions: z.number().int().min(1).max(20).default(3),

  /** Leverage is clamped at order-sizing time regardless of what the model asks. */
  btcEthMaxLeverage: z.number().int().min(1).max(125).default(5),
  altcoinMaxLeverage: z.number().int().min(1).max(125).default(5),
  /** Leverage applied when the model omits one. */
  defaultLeverage: z.number().int().min(1).max(125).default(3),

  /** Notional cap expressed as a multiple of account equity. */
  btcEthMaxPositionValueRatio: z.number().min(0.01).max(50).default(5),
  altcoinMaxPositionValueRatio: z.number().min(0.01).max(50).default(1),

  /** Percentage of equity allowed to sit in margin. */
  maxMarginUsage: z.number().min(1).max(100).default(90),
  /** Orders below this notional are rejected rather than rounded up. */
  minPositionSize: z.number().min(1).default(12),

  /** Reward:risk floor, e.g. 3 means TP distance must be >= 3x SL distance. */
  minRiskRewardRatio: z.number().min(0).max(50).default(3),
  /** Model confidence floor (0-100). */
  minConfidence: z.number().int().min(0).max(100).default(75),

  /**
   * **单笔交易的风险预算**（占权益的百分比）。默认 **2**。
   *
   * ## ⚠️ 为什么把它从"提示词里的硬编码常量"变成真字段（2026-10-13）
   *
   * ### 它原来是一个**死锁**
   *
   * `strategy/prompt.ts` 里有这么一段（**它一直对模型这么说**）：
   * > 「造成"空集"的两个变量 —— **规则、风险参数** —— 都在**你自己的权限里**。
   * >  （权益不归你管，那是账户所有者的。）」
   *
   * 而那个 2% 当时是 `prompt.ts` 里的 `const riskPerTradePercent = 2;` ——
   * **一个硬编码常量，不在任何 schema 里**。
   *
   * 也就是说：
   * ```
   *   提示词告诉模型「你可以改风险参数」
   *   而模型用 set_params 只能改 riskControl 里的字段 → 改不到这个 2%
   *   → 它「只能一直用 2% 熬着」（decisionTools.ts 里早就写下了这句话）
   * ```
   *
   * ### 死锁的代价（实测）
   *
   * ```
   *   权益 20.75 · 单笔风险 2% = 0.415 USDT
   *   币安最小名义 50 USDT → 止损上限只能 0.83%
   *   而 15m ATR 的常态是 2–4%
   *   → 差 2.4–5 倍 → **没有任何标的能通过** → 40+ 轮零决策
   * ```
   * 而 `#10`（ai_managed）的历史里，模型把 `minPositionSize` **连改 5 次**
   *（12→6→6→5.5→5.1），每次理由都是"账户太小、门槛不可达"，**每次结算都是负的** ——
   * 它在改一个**不是瓶颈**的参数。
   *
   * ### 所以把它做成字段
   *
   * 现在模型可以 `set_params({"riskControl":{"riskPerTradePercent":5}})` ——
   * **提示词那句话从此是真的**。
   *
   * ⚠️ **上界 20%**：那已经不是"风险预算"而是"押注"了。
   * 留出这个上界是为了不让一次误判毁掉账户；但**它不是"系统替你按 2% 走"**。
   */
  riskPerTradePercent: z.number().min(0.1).max(20).default(2),

  /**
   * **用"自身保证金"替代"权益百分比"作为单笔上限**（2026-10-13 用户要求）。
   *
   * ## 用户的原话
   *
   * > 「**不要限制单笔上限**（由于系统【逐仓】运行，所以一笔交易最多亏损保证金，
   * >  所以用户会自己控制，不需要系统限制最大止损金额），
   * >  改成**以自身保证金为限制**」
   *
   * ## 为什么这个改动是对的（逐仓的数学）
   *
   * 在**逐仓**下，一笔交易的**最大亏损就是它自己的保证金** ——
   * 强平不会动到别的仓位的钱（这正是 `marginMode: 'isolated'` 的含义）。
   * 所以：
   * ```
   *   旧口径：单笔亏损 ≤ 权益 2%    → 一个【人为的】比例
   *   新口径：单笔最多亏掉它的保证金 → 一个【物理的】事实
   * ```
   * 旧口径在**小账户**上会算出一个荒谬的窄止损带（实测：权益 20.75 × 2%
   * 在最小名义 50 上只能给 **0.83%**，而实际需要 2–4%）→ **40+ 轮零决策**。
   *
   * ## 打开时会发生什么
   *
   * ```
   *   · 不再用 `riskPerTradePercent` 反推止损带上限（提示词那一段会换掉）
   *   · `minRiskRewardRatio` 仍然**保留**（用户明确说："盈亏比和胜率的要求可以保留"）
   *   · 模型**自己决定每笔划多少保证金**（用户选的就是这个）
   * ```
   *
   * ⚠️ **默认 `false`** —— 既有机器人（尤其实盘 `#10`）的行为**逐字节不变**。
   * 打开必须是一次显式选择。
   */
  marginBasedLimit: z.boolean().default(false),

  /** Force an exchange-side stop loss on every entry. Strongly recommended. */
  requireStopLoss: z.boolean().default(true),
  /** Force an exchange-side take profit on every entry. */
  requireTakeProfit: z.boolean().default(true),

  /**
   * 持仓的**保证金模式**：逐仓还是全仓。
   *
   * ## ⚠️ 默认 `isolated`，而这是一个**刻意的非默认选择**
   *
   * 币安官方明文：**「All contracts and positions are defaulted to the Cross
   * Margin mode」** —— 也就是**不管它的话，账户就是全仓**。而这个系统在此之
   * 前从来没调用过 `setMarginType`，所以实盘上一直是全仓。
   *
   * ## 两者差在哪（这是默认值选 `isolated` 的全部理由）
   *
   * | | 全仓 CROSSED | 逐仓 ISOLATED |
   * |---|---|---|
   * | 保证金 | 该保证金资产的钱包**共享** | 每个 symbol 单独划 |
   * | 爆仓时 | **吃掉整个合约钱包** | **最多亏掉这一仓的保证金** |
   * | 强平价 | 由整个钱包决定，随别的仓位变化 | 只由该 symbol 自身决定 |
   *
   * 对一个**本金很小、同时开好几个仓**的账户，全仓意味着"任何一笔判断错到底，
   * 都可能把其他仓位的钱一起带走" —— 一次爆仓清空账户，而不是亏掉那一笔。
   * 逐仓把损失上限锁在单仓，**这对一个还在验证策略的系统是更对的默认**。
   *
   * ## 硬约束（决定了它什么时候能生效）
   *
   * 币安要求在**零持仓、零挂单**时才能改（`-4047` 有挂单 / `-4048` 有持仓）。
   * 所以它**不能带仓切换**：本系统在**每个 symbol 下第一单之前**设置，
   * 于是新开的仓从一开始就是逐仓，而已经存在的仓位保持原样（不强行平掉它们）。
   */
  marginMode: z.enum(['isolated', 'crossed']).default('isolated'),

  /**
   * 保护单是否开启币安的「触发价格保护」（`priceProtect`）。
   *
   * ## ⚠️ 默认 `false`，而默认值改过 —— 原来是 `true`
   *
   * 官方对 `priceProtect` 的定义是：价格触及 `stopPrice` 时，若**标记价与合约价
   * 的偏离率**超过该标的的 `triggerProtect` 阈值（BTC/ETH 是 5%，部分是 10%），
   * **本次触发受保护**。
   *
   * 好处是**不被瞬间影线打掉**。而代价是：**极端行情双价差拉大时，止损根本不会触发。**
   *
   * 对一个保证金账户来说那个取舍是反的 —— **止损的全部意义就是"该止损时一定止损"**。
   * 一张"在剧烈行情里不生效"的止损，恰好在你最需要它的那一刻缺席，而那时仓位正在
   * 快速亏钱。影线打掉止损只是少赚一次；止损不触发则可能亏掉保证金。
   *
   * 所以默认关掉，并把开关**交给 AI 与操作员**：低波动、流动性好的标的上打开它
   * 有道理；持仓已经很大、或标的波动剧烈时应当关掉。
   */
  priceProtectOnStop: z.boolean().default(false),
  /** Stop-loss distance as a % of entry, applied when the model omits one. */
  fallbackStopLossPercent: z.number().min(0.05).max(50).default(2.5),
  /** Take-profit distance as a % of entry, applied when the model omits one. */
  fallbackTakeProfitPercent: z.number().min(0.05).max(200).default(7.5),

  /**
   * 止损距离必须至少是**往返手续费**的多少倍（提案 §5 的手续费感知门槛）。
   *
   * 一笔止损比往返成本还近的交易，**即使方向做对了也是亏的**：价格必须先走完
   * 成本才开始为账户挣钱。这条校验把"手续费"从一个模型可以考虑的因素，变成一条
   * 由风控强制执行的入场边界（§2.1：风控是通往订单的唯一路径）。
   *
   * 3 是保守起点：止损幅度等于手续费时，胜率再高也只是在给交易所打工。
   * 0 表示关闭这条校验（与 `maxDailyLossPercent` 等字段同一约定）。
   */
  minStopLossFeeMultiple: z.number().min(0).max(50).default(3),
  /**
   * 保本止损：浮盈达到这个百分比时，把止损移到开仓价。
   *
   * **0 表示关闭**（与 `maxDailyLossPercent` 等字段同一约定）。
   *
   * 为什么需要它：实测平均持仓 4.6 分钟、手续费占毛盈亏 38%，
   * 而**一笔已经赚到钱的单又变回亏损单是最亏的做法**。
   * 既有的回撤守卫管的是"浮盈回吐太多就落袋"，管不了这件事 ——
   * 它给利润设了上限，而这里要的是"这笔不再可能亏"。
   *
   * ⚠️ 只能往有利方向移，永不回退（见 `risk/breakeven.ts`）。
   */
  breakevenTriggerPercent: z.number().min(0).max(100).default(0),
  /**
   * **追踪止损距离**（百分比，按价格算）。达到 `breakevenTriggerPercent` 之后，
   * 止损跟到"当前价往回退这么多"的位置，而不是停在开仓价。
   *
   * **0 = 只保本、不追踪**（保留旧行为，向后兼容）。
   *
   * ## 为什么要有它：实测"保本"回吐了 27% 的浮盈
   *
   * 只有保本时，止损停在成本价 —— 保护的是"不亏"，**锁不住任何利润**。
   * 实测那 12 笔"移动止损（保本离场）"的账：
   *
   *     峰值浮盈合计 52.3%  →  最终落袋 38.2%     回吐 14.1 个百分点
   *     #113 NEARUSDT  峰值 5.81% → 最终 2.40%
   *     #132 XRPUSDT   峰值 6.44% → 最终 3.63%
   *
   * 更扎心的对照：同期**唯一一笔真正止盈的单赚了 +0.7204**，
   * 比 21 笔止损加起来（+0.2087）还多 3.4 倍 —— 用户的原话「**这不是白玩吗**」。
   *
   * ## 怎么选值
   *
   * 它同时决定"给趋势留多少空间"和"能锁住多少"：
   *   · **太小**（如 0.3%）—— 正常波动就把你扫出去，等于把追踪止损当止盈用；
   *   · **太大**（如 5%）—— 峰值 6% 的仓位要回吐 5% 才走，锁不住什么。
   *
   * 起点建议取**保本阈值对应的价格幅度**量级（阈值 3% 对 3x 杠杆 ≈ 价格 1%），
   * 也就是 0.8–1.5% 这一档。⚠️ 这个值**必须由 AI 从自己的成交里校准** ——
   * 提示词里给了它 `get_skipped_outcomes` 与复盘工具，别拍脑袋定死。
   */
  trailingStopPercent: z.number().min(0).max(50).default(0),
  /**
   * 一张限价入场单**最多等多少分钟**，超过就自动撤掉。
   *
   * ## 为什么需要一条机械规则
   *
   * 模型能撤单了（`cancel_pending`），但那要求它**每轮都记得回头看**这件事：
   * 而"一张挂单还该不该等"恰恰是它容易往后放的那类判断 —— 它每轮要处理
   * 20 个候选、几个持仓、一堆约束，而"我半小时前挂了张单"很容易被挤出去。
   *
   * 它与 `breakevenTriggerPercent` / `drawdownGuard` 是同一类东西：
   * **保护一个已经做出的判断，恰恰是模型可靠地判断错的那件事。**
   * "等太久了就撤"没有任何需要判断的成分 —— 那是一条纯粹的时间规则。
   *
   * ## 为什么默认是 45 分钟
   *
   * 与模型自己的入场标准同量级：它按 **15m/1h** 判方向（提示词里写着"只在
   * 15m 与 1h 同向时才考虑入场"）。一条基于 15m 结构的挂单，45 分钟意味着
   * "三根 15m 都没等到" —— 那个结构大概率已经变了，而价位大概率也走掉了。
   *
   * 太长（比如 4 小时）等于让它一直占着持仓名额；太短（比如 5 分钟）则
   * 挂单根本来不及成交，等于把限价入场变成一个多余的步骤。
   *
   * **0 表示关闭**（与 `maxDailyLossPercent` 等字段同一约定）。
   */
  pendingEntryTimeoutMinutes: z.number().min(0).max(1440).default(45),
  /**
   * 读不到成交记录时，按这个**往返**手续费率校验（小数比例：0.001 = 0.10%）。
   *
   * 实测均值是 0.1000%（15 笔成交），但不同标的、不同 VIP 等级会不同，所以真实
   * 取值优先用成交记录算出来的 `Σfee / Σ名义价值`（见
   * `RiskEnvironment.roundTripFeeRate`）；这里的默认值只在"这个机器人还没有任何
   * 成交"时兜底。**不要把它写死成常量**：那会让这个数字在 VIP 账户上系统性偏高。
   */
  fallbackRoundTripFeeRate: z.number().min(0).max(0.05).default(0.001),
});
/**
 * ⚠️ **当前仓库内无人引用**（我全仓 grep 过）—— 但**刻意保留**。
 *
 * ## 为什么保留而不是删掉
 *
 * 1. **它属于跨端契约**：`@aq/shared` 的职责就是"zod schema + 领域类型"，
 *    而这个类型与 `RiskControlConfigSchema` **成对**。删掉类型、只留 schema，
 *    下一个要用它的人得自己再写一遍 `z.infer`。
 * 2. **它不可能"腐化"**：它是 `z.infer<typeof Schema>` ——
 *    schema 一改它**自动跟着改**，不存在"注释与实现漂移"那类风险。
 *    ⚠️ 这正是它与"死代码"的关键区别：**死代码会误导人，它不会**。
 * 3. **删除是不可逆的信息损失**，而保留的成本是零（类型不产生运行时代码）。
 *
 * ⚠️ 我核对了同类：全仓 13 个 `z.infer` 配套类型里 **10 个被引用**，
 * 未被引用的只有 3 个（本文件里这 3 个）—— 所以"成对导出"是这里的惯例，
 * 它们不是"忘了删"，是"暂时没人用"。
 *
 * ⚠️ 判断依据：`packages/shared/package.json` 是 `"private": true`
 * —— 它**不对外发布**，所以"下游用户可能依赖它"这个理由**不成立**。
 * 保留的理由是上面第 1–3 条，**不是**"怕破坏外部使用者"。
 */
export type RiskControlConfig = z.infer<typeof RiskControlConfigSchema>;

/* -------------------------------------------------------------------------- */
/*  Protection — drawdown giveback, throttling, circuit breakers                */
/* -------------------------------------------------------------------------- */

export const DrawdownGuardSchema = z.object({
  enabled: z.boolean().default(true),
  /** Only arm the guard once a position's peak profit exceeds this (%). */
  activationPercent: z.number().min(0).max(1000).default(1.5),
  /** Close when this fraction of the peak profit has been given back (0-1). */
  givebackRatio: z.number().min(0.05).max(1).default(0.5),
});
/**
 * ⚠️ **当前仓库内无人引用** —— 刻意保留，理由同 `RiskControlConfig` 上面那段
 *（成对的 schema 契约 / `z.infer` 不可能腐化 / 删除是不可逆的信息损失）。
 */
export type DrawdownGuard = z.infer<typeof DrawdownGuardSchema>;

export const ThrottleConfigSchema = z.object({
  /** A freshly opened position cannot be closed by the model before this. */
  minHoldMinutes: z.number().min(0).max(1440).default(3),
  /** Per-symbol lockout after a close. */
  reentryCooldownMinutes: z.number().min(0).max(1440).default(10),
  /** Entry orders allowed per decision cycle. */
  maxEntriesPerCycle: z.number().int().min(1).max(20).default(2),
  /** Entry orders allowed per rolling hour. */
  maxEntriesPerHour: z.number().int().min(1).max(60).default(6),
});

export const CircuitBreakerConfigSchema = z.object({
  /** Halt new entries once the day's realised loss exceeds this (% of equity). */
  maxDailyLossPercent: z.number().min(0).max(100).default(5),
  /** Halt new entries once equity falls this far below its high-water mark (%). */
  maxTotalDrawdownPercent: z.number().min(0).max(100).default(20),
  /** Consecutive LLM/execution failures before safe mode engages. */
  safeModeAfterFailures: z.number().int().min(1).max(50).default(3),
  /**
   * ⚠️ **当前未生效 —— 保留字段，不要以为它在工作。**
   *
   * 这个字段的意图是"处于安全模式时，等这么多周期再去探测模型一次"。
   * 而服务端**没有任何地方读它**：`AutoTrader` 的实现是"连续失败 N 次进入安全模式，
   * 下一次成功即退出"（`if (this.status === 'safe_mode') this.setStatus('running', null)`），
   * 中间没有节流探测。
   *
   * 也就是说调整它对行为**没有任何影响** —— 而字段名与这里原本的描述（"While in
   * safe mode, wait this many cycles before probing the model again"）都让人以为有。
   * **一个看起来能动、实际不动的旋钮比没有这个旋钮更糟**：操作员会以为自己在调节
   * 探测频率，而真实行为一点没变。
   *
   * 保留字段而不是删掉：删它会让所有已存在的策略读取失败（见 §5.4 那条
   * "每个新字段都必须有 `.default()`" 的反面）—— 一个字段消失比一个字段不生效
   * 更严重。要让它真的生效，需要在 `AutoTrader` 里加"安全模式下的探测节流"。
   *
   * @deprecated 当前未在运行时消费，保留 schema 字段以兼容既有策略 JSON。
   */
  safeModeProbeCycles: z.number().int().min(1).max(100).default(3),
  /**
   * 可选：总回撤高水位校准起点（ISO-8601 UTC 时间戳）。
   * 设值后，总回撤熔断与 CPPI 动态降档仅计算 `timestamp >= watermarkResetAt` 的已实现高水位，
   * 不删除任何历史 `equity_snapshots` 曲线数据。
   */
  watermarkResetAt: z.string().datetime().nullable().optional(),
});

/* -------------------------------------------------------------------------- */
/*  Prompt sections — the strategy itself                                      */
/* -------------------------------------------------------------------------- */

export const TradingModeSchema = z.enum(['aggressive', 'conservative', 'scalping']);
export type TradingMode = z.infer<typeof TradingModeSchema>;

/**
 * 智能托管 2.0 账户风险护栏档位。
 *
 * - `conservative`（稳健）：低杠杆、低保证金占用、紧熔断，适合大资金稳健复利；
 * - `balanced`（平衡 · 默认）：主流 20x / 山寨 10x、80% 保证金上限，兼顾资金效率与安全；
 * - `aggressive`（进取）：主流 30x / 山寨 15x、85% 保证金上限，适合小资金高波动博弈。
 *
 * 护栏定义“上限天花板”，每笔单子具体用几倍杠杆仍由模型按止损距离与波动率自主决策。
 */
export const MANAGED_RISK_PROFILE_IDS = ['conservative', 'balanced', 'aggressive'] as const;
export const ManagedRiskProfileSchema = z.enum(MANAGED_RISK_PROFILE_IDS);
export type ManagedRiskProfileId = z.infer<typeof ManagedRiskProfileSchema>;

/**
 * AutoQuant V4.5 机构多引擎组合量化风险档位（4 档，旗舰 `adaptive` 置首）。
 *
 * ⚠️ 严格与 3 档 `MANAGED_RISK_PROFILE_IDS`（智能托管 / 纯量化 / WFO 回测）分离，
 * 避免 `'adaptive'` 污染非 V4 模式的穷尽 `Record<ManagedRiskProfileId, ...>` 映射。
 */
export const PORTFOLIO_QUANT_PROFILE_IDS = [
  'adaptive',
  'conservative',
  'balanced',
  'aggressive',
] as const;
export const PortfolioQuantProfileSchema = z.enum(PORTFOLIO_QUANT_PROFILE_IDS);
/** @public 公共契约：V4.5 组合量化 4 档风险档位 ID（与 `PortfolioQuantProfileSchema` 成对）。 */
export type PortfolioQuantProfileId = z.infer<typeof PortfolioQuantProfileSchema>;

/** 全系统机器人风险档位联合 Schema（托管/纯量化 3 档 ∪ V4 组合量化 4 档）。 */
export const TraderRiskProfileSchema = PortfolioQuantProfileSchema;
/** @public 公共契约：跨模式机器人风险档位联合类型（与 `TraderRiskProfileSchema` 成对）。 */
export type TraderRiskProfileId = PortfolioQuantProfileId;

/** 新建 V4.5 组合量化机器人的默认旗舰档位（存量缺省配置推断仍安全回落 `'balanced'`）。 */
export const DEFAULT_PORTFOLIO_QUANT_PROFILE: PortfolioQuantProfileId = 'adaptive';

/** 类型守卫：判断值是否为智能托管 / 纯量化 3 档风险护栏 ID。 */
export function isManagedRiskProfileId(v: unknown): v is ManagedRiskProfileId {
  return v === 'conservative' || v === 'balanced' || v === 'aggressive';
}

/** 类型守卫：判断值是否为 V4 组合量化 4 档风险档位 ID。 */
export function isPortfolioQuantProfileId(v: unknown): v is PortfolioQuantProfileId {
  return v === 'adaptive' || v === 'conservative' || v === 'balanced' || v === 'aggressive';
}

export interface ManagedRiskProfileSpec {
  id: ManagedRiskProfileId;
  label: string;
  shortLabel: string;
  tagline: string;
  maxPositions: number;
  btcEthMaxLeverage: number;
  altcoinMaxLeverage: number;
  btcEthMaxPositionValueRatio: number;
  altcoinMaxPositionValueRatio: number;
  maxMarginUsage: number;
  maxDailyLossPercent: number;
  maxTotalDrawdownPercent: number;
  /** 单笔目标止损风险预算（% 权益），与风控/Prompt/复盘统一单一真相。 */
  riskPerTradePercent: number;
  /** 同方向所有持仓+挂单合计初始止损风险上限（% 权益）。 */
  maxDirectionalRiskPercent: number;
  /** 触发保本移损所需的最小 R 倍数。 */
  breakevenTriggerR: number;
  /** 启动自适应宽追踪止损所需的最小 R 倍数。 */
  trailingStartR: number;
  /** 自适应宽追踪止损的 15m ATR 倍数。 */
  trailingAtrMultiple: number;
  /** 宽追踪止损的最小价格回撤地板（%）。 */
  trailingFloorPct: number;
  /** 已有同向主流（BTC/ETH）敞口时，是否对新开同向山寨风险自动减半（仅稳健档启用）。 */
  allowMajorAltHalving: boolean;
  /** 单仓名义价值硬封顶（权益倍数）：稳健/平衡 1.8× 防震荡过山车，进取 3.0× 恢复主流大波段与滚仓火力。 */
  maxSingleNotionalEquityRatio: number;
  /** 初始止损最小 ATR15m 倍数底线：稳健/平衡 2.4×，进取 1.6×（推荐 1.8–2.5×）。 */
  minInitialStopAtr15m: number;
  /** 初始止损最小价格百分比底线（%）：稳健/平衡 1.5%，进取 1.0%。 */
  minInitialStopPct: number;
  /** 初始止损最大价格百分比硬上限（%）：稳健/平衡 6.0%，进取 4.5%（防过宽止损压低杠杆与仓位）。 */
  maxInitialStopPct: number;
  /** Stage 1 保本移损的绝对顺向价格涨幅兜底（%）：无论初始止损多宽，走出此幅度即解锁保本。 */
  maxBreakevenPriceMovePct: number;
  /** 保本无风险奖励槽数量：当任一持仓止损已移至保本/盈利侧时释放的额外槽位（进取 1 槽，硬上限 3 仓）。 */
  freeRollBonusSlots: number;
  /** 单笔持仓最多允许的金字塔加仓次数：稳健/平衡 1 次，进取 2 次。 */
  maxAddsPerPosition: number;
  /** 24h 顺向极端加速段（≥18%·ATR≥1.8%）单笔风险缩放：稳健/平衡 0.5，进取 1.0（不对高动量领涨/领跌主浪砍半）。 */
  extreme24hRiskScale: number;
  /** 同向高相关缩仓触发阈值：稳健/平衡 0.70，进取 0.85（仅拦近 1:1 镜像重叠）。 */
  sameSideCorrelationThreshold: number;
  /** BTC 4h 低效震荡（ER<0.25）时的并发持仓上限：稳健/平衡收紧至 1 仓，进取保持 2 仓避免单笔慢仓锁死大行情。 */
  chopLowErMaxPositions: number;
  /** 同币平仓后再入场默认冷却（分钟）：稳健/平衡 120m，进取 60m。 */
  reentryCooldownMinutes: number;
  /** 同币盈利出场后再入场冷却（分钟）：稳健/平衡 120m，进取 20m（与止损冷却解耦）。 */
  profitReentryCooldownMinutes: number;
}

export const DEFAULT_MANAGED_RISK_PROFILE: ManagedRiskProfileId = 'balanced';

export const MANAGED_RISK_PROFILES: Record<ManagedRiskProfileId, ManagedRiskProfileSpec> = {
  conservative: {
    id: 'conservative',
    label: '稳健',
    shortLabel: '稳健',
    tagline: '最多 2 仓 · 低杠杆 · 单笔 2% · 紧熔断，专注高确定性稳健复利',
    maxPositions: 2,
    btcEthMaxLeverage: 10,
    altcoinMaxLeverage: 5,
    btcEthMaxPositionValueRatio: 5,
    altcoinMaxPositionValueRatio: 3,
    maxMarginUsage: 60,
    maxDailyLossPercent: 8,
    maxTotalDrawdownPercent: 25,
    riskPerTradePercent: 2,
    maxDirectionalRiskPercent: 5,
    breakevenTriggerR: 1.5,
    trailingStartR: 2.5,
    trailingAtrMultiple: 2.5,
    trailingFloorPct: 3.5,
    allowMajorAltHalving: true,
    maxSingleNotionalEquityRatio: 1.8,
    minInitialStopAtr15m: 2.4,
    minInitialStopPct: 1.5,
    maxInitialStopPct: 6.0,
    maxBreakevenPriceMovePct: 6.0,
    freeRollBonusSlots: 0,
    maxAddsPerPosition: 1,
    extreme24hRiskScale: 0.5,
    sameSideCorrelationThreshold: 0.7,
    chopLowErMaxPositions: 1,
    reentryCooldownMinutes: 120,
    profitReentryCooldownMinutes: 120,
  },
  balanced: {
    id: 'balanced',
    label: '平衡',
    shortLabel: '平衡',
    tagline: '最多 2 仓 · 主流 20x / 山寨 10x · 单笔 2% · 同向 5.5%，推荐默认档',
    maxPositions: 2,
    btcEthMaxLeverage: 20,
    altcoinMaxLeverage: 10,
    btcEthMaxPositionValueRatio: 10,
    altcoinMaxPositionValueRatio: 5,
    maxMarginUsage: 80,
    maxDailyLossPercent: 12,
    maxTotalDrawdownPercent: 30,
    riskPerTradePercent: 2,
    maxDirectionalRiskPercent: 5.5,
    breakevenTriggerR: 1.5,
    trailingStartR: 2.5,
    trailingAtrMultiple: 2.5,
    trailingFloorPct: 3.5,
    allowMajorAltHalving: false,
    maxSingleNotionalEquityRatio: 1.8,
    minInitialStopAtr15m: 2.4,
    minInitialStopPct: 1.5,
    maxInitialStopPct: 6.0,
    maxBreakevenPriceMovePct: 6.0,
    freeRollBonusSlots: 0,
    maxAddsPerPosition: 1,
    extreme24hRiskScale: 0.5,
    sameSideCorrelationThreshold: 0.7,
    chopLowErMaxPositions: 1,
    reentryCooldownMinutes: 120,
    profitReentryCooldownMinutes: 120,
  },
  aggressive: {
    id: 'aggressive',
    label: '进取',
    shortLabel: '进取',
    tagline: '常规 2 仓（保本解锁第 3 槽）· 止损 ≤ 4.5% · 主流 30x / 山寨 15x · 单笔 3.5% · 单仓 ≤ 3× 权益',
    maxPositions: 2,
    btcEthMaxLeverage: 30,
    altcoinMaxLeverage: 15,
    btcEthMaxPositionValueRatio: 15,
    altcoinMaxPositionValueRatio: 8,
    maxMarginUsage: 85,
    maxDailyLossPercent: 20,
    maxTotalDrawdownPercent: 40,
    riskPerTradePercent: 3.5,
    maxDirectionalRiskPercent: 9,
    breakevenTriggerR: 1.5,
    trailingStartR: 2.5,
    trailingAtrMultiple: 2.5,
    trailingFloorPct: 3.5,
    allowMajorAltHalving: false,
    maxSingleNotionalEquityRatio: 3.0,
    minInitialStopAtr15m: 1.6,
    minInitialStopPct: 1.0,
    maxInitialStopPct: 4.5,
    maxBreakevenPriceMovePct: 4.5,
    freeRollBonusSlots: 1,
    maxAddsPerPosition: 2,
    extreme24hRiskScale: 1.0,
    sameSideCorrelationThreshold: 0.85,
    chopLowErMaxPositions: 2,
    reentryCooldownMinutes: 60,
    profitReentryCooldownMinutes: 20,
  },
};

export function isPositionStopAtBreakeven(pos: {
  side: 'long' | 'short';
  entryPrice: number;
  stopLoss: number | null | undefined;
}): boolean {
  const sl = pos.stopLoss;
  if (sl === null || sl === undefined || !Number.isFinite(sl) || !(sl > 0)) return false;
  if (!Number.isFinite(pos.entryPrice) || !(pos.entryPrice > 0)) return false;
  return pos.side === 'long' ? sl >= pos.entryPrice - 1e-9 : sl <= pos.entryPrice + 1e-9;
}

export function computeEffectiveSlotCapacity(
  baseMaxPositions: number,
  freeRollBonusSlots: number,
  openPositions: readonly { side: 'long' | 'short'; entryPrice: number; stopLoss: number | null | undefined }[],
): { effectiveMaxPositions: number; freeRolledCount: number; bonusSlots: number } {
  const safeBase = Math.max(1, Math.floor(baseMaxPositions));
  const safeBonusCap = Math.max(0, Math.floor(freeRollBonusSlots));
  const freeRolledCount = openPositions.filter(isPositionStopAtBreakeven).length;
  const bonusSlots = Math.min(safeBonusCap, freeRolledCount);
  return {
    effectiveMaxPositions: safeBase + bonusSlots,
    freeRolledCount,
    bonusSlots,
  };
}

export const PromptSectionsSchema = z.object({
  roleDefinition: z.string().default(''),
  tradingFrequency: z.string().default(''),
  entryStandards: z.string().default(''),
  decisionProcess: z.string().default(''),
});

/**
 * V4.5 组合量化可选 AI 投委协同配置（默认完全关闭：0 Token、与纯量化 V4.5 逐字节一致）。
 * 开启后仅作为有界量化基本面风控叠加层（总风险系数 [0.50, 1.25] + 逐币事件否决/减半/增权），
 * 严禁 AI 发明池外标的、反手翻方向或破坏灾难硬止损。
 */
export const PortfolioAiAssistConfigSchema = z.object({
  enabled: z.boolean().default(false),
  eventDefenseEnabled: z.boolean().default(true),
});
/** @public 公共契约：V4.5 组合量化可选 AI 投委协同完整配置类型（与 `PortfolioAiAssistConfigSchema` 成对）。 */
export type PortfolioAiAssistConfig = z.infer<typeof PortfolioAiAssistConfigSchema>;
export const PortfolioAiAssistInputSchema = PortfolioAiAssistConfigSchema.partial();
export type PortfolioAiAssistInput = z.infer<typeof PortfolioAiAssistInputSchema>;

/**
 * 动量狙击（`momentum_sniper` · v2.0）AI 指挥官操盘配置（1:1 复刻 Solo Commander V2）：
 * - 默认开启（`enabled: true`）：平时 3m 雷达保持 0 Token 静默扫描，仅当扫出流动性达标的 A+ 标的时唤醒 AI 指挥官，
 *   喂入完整 1D/4H/1H/15m/1m K 线 + Top-20/50 盘口墙 + BTC 走势 + 资金费/基差，由 AI 亲自决定
 *   `ENTER_NOW / ENTER_LIMIT / WAIT / REJECT` 并指定结构止损位 SL（再过确定性 `solo_tools` 硬审计与 30s 机械 TP1→BE+→Shelf2 托管）；
 * - 也可显式关闭（`enabled: false`）切换为 0 Token 纯算法对照模式。
 */
export const SniperAiConfirmConfigSchema = z.object({
  enabled: z.boolean().default(true),
  timeoutSeconds: z.number().int().min(15).max(360).default(240),
  fallbackOnError: z.enum(['approve', 'reject']).default('reject'),
});
/** @public 公共契约：动量狙击可选 AI 指挥官终审完整配置类型（与 `SniperAiConfirmConfigSchema` 成对）。 */
export type SniperAiConfirmConfig = z.infer<typeof SniperAiConfirmConfigSchema>;
export const SniperAiConfirmInputSchema = SniperAiConfirmConfigSchema.partial();
export type SniperAiConfirmInput = z.infer<typeof SniperAiConfirmInputSchema>;
/**
 * ⚠️ **当前仓库内无人引用** —— 刻意保留，理由同 `RiskControlConfig` 上面那段
 *（成对的 schema 契约 / `z.infer` 不可能腐化 / 删除是不可逆的信息损失）。
 */
export type PromptSections = z.infer<typeof PromptSectionsSchema>;

/* -------------------------------------------------------------------------- */
/*  Full strategy                                                              */
/* -------------------------------------------------------------------------- */

export const StrategyConfigSchema = z.object({
  /** Display name shown in the console. */
  name: z.string().min(1).max(80).default('Default strategy'),
  description: z.string().max(500).default(''),

  tradingMode: TradingModeSchema.default('conservative'),
  /** 风险护栏档位（托管/纯量化仅 3 档；V4 组合量化支持 4 档含 `adaptive`；缺省按风险参数或模式安全推断，不破坏存量 JSON）。 */
  managedRiskProfile: TraderRiskProfileSchema.optional(),
  /** V4.5 组合量化可选 AI 投委协同开关（缺省/false 表示纯数学零 Token 运行）。 */
  portfolioAiAssist: PortfolioAiAssistConfigSchema.optional(),
  /** 动量狙击（v2.0）可选 AI 指挥官终审开关（缺省/false 表示 0 Token 纯算法全自动运行）。 */
  sniperAiConfirm: SniperAiConfirmConfigSchema.optional(),

  coinSource: CoinSourceConfigSchema.prefault({}),
  indicators: IndicatorConfigSchema.prefault({}),
  riskControl: RiskControlConfigSchema.prefault({}),
  drawdownGuard: DrawdownGuardSchema.prefault({}),
  throttle: ThrottleConfigSchema.prefault({}),
  circuitBreaker: CircuitBreakerConfigSchema.prefault({}),

  promptSections: PromptSectionsSchema.prefault({}),
  /** Appended verbatim to the system prompt. */
  customPrompt: z.string().max(20_000).default(''),
});
export type StrategyConfig = z.infer<typeof StrategyConfigSchema>;
export type StrategyConfigInput = z.input<typeof StrategyConfigSchema>;

/**
 * `StrategyConfig` 的**顶层键**（从 schema 派生，不手抄）——
 * 它回答的是「一份配置由哪几块组成」。
 *
 * ## 为什么要导出它
 *
 * 「套预设」与「这份配置还等于哪个预设」这两件事都必须**遍历同一份分区清单**，
 * 而两处各手写一遍就是同一件事有了两份定义 —— 加了新分区之后，漏掉的那一份
 * 会**静默地不参与比较**（于是徽章显示"稳健"，而某一块其实是别的预设留下的）。
 * 这正是本文件这一族缺陷的形状（`configSchemaGuard.test.ts` 记的就是"两套口径分叉"）。
 *
 * ⚠️ **`name` / `description` 也在其中，但那是"配置由哪几块组成"的事实，不是判据的一部分。**
 *
 * 三套预设的 `patch` 里**都没有** `name` / `description`（实测 `'name' in preset.patch === false` ×3）
 * —— 它们是**用户给策略起的名字**，而保存路径会把用户名写进 `config.name`。
 * 所以"还等于哪份预设"的判据必须**排除**这两个键，见 `PRESET_IDENTITY_EXCLUDED_KEYS`
 * 与 `presetOfConfig()` 的说明（把名字纳入比较会让每一条经界面保存的策略都显示"已偏离预设"）。
 */
export const STRATEGY_CONFIG_KEYS = Object.keys(
  StrategyConfigSchema.shape,
) as ReadonlyArray<keyof StrategyConfig>;

/* -------------------------------------------------------------------------- */
/*  Factory defaults + presets                                                 */
/* -------------------------------------------------------------------------- */

/**
 * A fully-populated config. Zod defaults fill every field.
 *
 * ## ⚠️ 为什么必须补 `coinSource`（2026-10-27 实测踩到）
 *
 * schema 的裸默认值是 `sourceType: 'static'` + `staticCoins: []` ——
 * 也就是**一个候选标的都没有**。于是"新建默认策略"建出来的东西看起来完全正常
 * （字段齐全、类型正确、界面能打开），但机器人启动时只会写一条：
 *
 *     机器人 #N 的配置里没有任何候选标的（静态列表为空、也没开动态候选池）
 *     —— 它不会交易任何东西。
 *
 * 而那条警告**不影响状态**：机器人显示 `running`、每轮周期"成功"、日志干净，
 * 唯一的症状是**什么都不发生**。本仓对这种形状有明确态度（见 `reachability.ts`）：
 * 一个"能启动但永远不会交易"的默认值，比一个启动就报错的默认值更糟。
 *
 * 所以这里用 `conservative` 预设的 `coinSource` 覆盖 —— 它与 `seedDefaults()`
 * 创建「默认策略 — 稳健」时用的正是同一个预设，两者口径一致：
 * `mixed` + BTC/ETH + 动态候选池。
 *
 * ⚠️ **只覆盖 `coinSource`，其余分区仍走 schema 默认值。**
 * 整体换成预设会改变杠杆、风控与门槛，那是一次行为变更，
 * 而这里要修的只是"没有候选标的"这一个缺陷。
 */
export function defaultStrategyConfig(): StrategyConfig {
  const base = StrategyConfigSchema.parse({});
  const conservative = STRATEGY_PRESETS.find((preset) => preset.id === 'conservative');
  if (!conservative) return base;
  return StrategyConfigSchema.parse({
    ...base,
    coinSource: { ...base.coinSource, ...conservative.patch.coinSource },
  });
}

/**
 * **智能托管（`ai_managed`）机器人的起始配置：不替模型预设边界。**
 *
 * ## 为什么它与 `defaultStrategyConfig()` 不同（用户的直接要求）
 *
 * 用户的原话：
 *
 * > 「这是智能托管模式，我去哪里改？……既然完全交给模型，那么怎么操作都由模型
 * >  决定啊，而不是系统就提前写死了，模型改还有什么意义呢？？」
 *
 * 他的话是对的，而且矛盾就在代码里：提示词对模型说
 * 「**这些数字全部来自你自己的策略配置，归你调 —— 用 `set_params` 改，下一轮就
 * 生效**……它们列在这里不是"不可更改的规定"，而是**你当前选定的边界**」——
 * **可"选定"这些边界的既不是模型，界面上也没有入口**：AI 托管的机器人不引用策略
 * （`strategyId = null`），所以策略编辑页对它无效；它的起点来自
 * `StrategyConfigSchema.parse({})`，也就是**一组保守的 schema 默认值**
 * （3 个持仓、5x 杠杆、逐仓、75 分门槛）。**"能改"与"替你定死"是互相矛盾的。**
 *
 * 所以智能托管的起点改成**处处顶格**：上限放到 schema 允许的最大值，
 * 门槛类字段归零（不设门槛），让"要不要保守"成为**模型自己每一轮的决定**，
 * 而不是系统替它在第一轮就做掉的决定。
 *
 * ## 唯一保留的一条：`requireStopLoss`
 *
 * 一个没有保护的杠杆仓位可以在几秒内亏光全部保证金 —— 那**不是一种策略选择**
 * （`patch.ts` 的 `STRUCTURAL_INVARIANTS` 也把它列为唯一的结构不变量，
 * 且改不动）。它与"限制模型的自由度"不是一回事：**它限制的是"裸奔"，
 * 不是"怎么交易"**。
 *
 * ## 保留在保守值的两项，以及为什么
 *
 * · `defaultLeverage` —— 只在模型**没有**给出杠杆时兜底。那是"没意见"的默认，
 *   不是对它的限制；把兜底也顶格等于替它下了一个激进的决定。
 * · `minPositionSize` / `fallbackStopLossPercent` / `fallbackTakeProfitPercent`
 *   —— 前者的下限由**交易所的最小名义**决定（填小了会被拒），后者只在模型
 *   没给保护位时用。它们都不是"边界"，改小没有意义。
 */
/**
 * **智能托管（`ai_managed`）不可绕过的物理安全硬底线**（2026-11-24）。
 *
 * ## 为什么从"125x/100% 全放开"收拢到硬底线
 *
 * 1. 策略风格旋钮（`minConfidence`、`minRiskRewardRatio`、`requireTakeProfit`、
 *    入场标准、选币池、指标周期、节流节奏等）仍然完全交给 AI 自主调整；
 * 2. 下面这组属于**账户生死物理护栏**（杠杆上限、保证金上限、单币敞口、最大持仓、
 *    日亏/总回撤熔断不可关闭）—— 实盘/模拟盘验证中，模型一旦抽风开高倍满仓或关掉
 *    熔断，单轮即可造成不可逆爆仓；且系统并无独立于 `StrategyConfig` 的紧急刹车模块。
 *
 * 本常量同时是：
 *   - `unboundedAiManagedConfig()` 初始起点的上界；
 *   - `patch.ts`（`set_params` 补丁守卫）钳制 AI 越界改动的唯一依据；
 *   - `AutoTrader.effectiveConfig()` 运行期兜底（覆盖历史已落库的旧 `ai_managed` 配置）。
 */
export const AI_MANAGED_HARD_LIMITS = {
  maxPositions: 10,
  btcEthMaxLeverage: 30,
  altcoinMaxLeverage: 15,
  btcEthMaxPositionValueRatio: 15,
  altcoinMaxPositionValueRatio: 8,
  maxMarginUsage: 85,
  /** 日亏熔断必须开启且不得超过 20%（0 = 关闭被禁止）。 */
  maxDailyLossPercent: 20,
  /** 总回撤熔断必须开启且不得超过 40%（0 = 关闭被禁止）。 */
  maxTotalDrawdownPercent: 40,
} as const;

/**
 * 从智能托管配置中推断当前生效的风险护栏档位（优先读取显式字段，兼容历史未落库该字段的老配置）。
 * 若误传入仅属于 V4 组合量化的 `'adaptive'`，防御性收窄回落 `'balanced'`。
 */
export function inferManagedRiskProfile(
  config: StrategyConfig | null | undefined,
): ManagedRiskProfileId {
  if (!config) return DEFAULT_MANAGED_RISK_PROFILE;
  if (isManagedRiskProfileId(config.managedRiskProfile)) {
    return config.managedRiskProfile;
  }
  if (config.managedRiskProfile === 'adaptive') {
    return DEFAULT_MANAGED_RISK_PROFILE;
  }
  const rc = config.riskControl;
  if (rc.btcEthMaxLeverage >= 25 || rc.altcoinMaxLeverage >= 12) return 'aggressive';
  if (rc.btcEthMaxLeverage >= 15 || rc.altcoinMaxLeverage >= 8) return 'balanced';
  return 'conservative';
}

/**
 * 从 V4 组合量化配置中安全解析当前生效档位。
 * 存量配置若缺少 `managedRiskProfile` 或为无法识别的值，一律回落 `'balanced'`，
 * 保证既有线上 V4 机器人零静默漂移。
 */
export function inferPortfolioQuantProfile(
  config:
    | Pick<StrategyConfig, 'managedRiskProfile'>
    | { managedRiskProfile?: unknown }
    | null
    | undefined,
): PortfolioQuantProfileId {
  if (config && isPortfolioQuantProfileId(config.managedRiskProfile)) {
    return config.managedRiskProfile;
  }
  return 'balanced';
}

/**
 * 将指定风险护栏档位应用到一份 `StrategyConfig`（纯函数，保留选币池、指标、自定义备忘等非护栏配置）。
 */
export function applyManagedRiskProfile(
  config: StrategyConfig,
  profile: ManagedRiskProfileId,
): StrategyConfig {
  const spec = MANAGED_RISK_PROFILES[profile];
  return clampAiManagedHardLimits({
    ...config,
    tradingMode: profile === 'aggressive' ? 'aggressive' : 'conservative',
    managedRiskProfile: profile,
    riskControl: {
      ...config.riskControl,
      maxPositions: spec.maxPositions,
      btcEthMaxLeverage: spec.btcEthMaxLeverage,
      altcoinMaxLeverage: spec.altcoinMaxLeverage,
      btcEthMaxPositionValueRatio: spec.btcEthMaxPositionValueRatio,
      altcoinMaxPositionValueRatio: spec.altcoinMaxPositionValueRatio,
      maxMarginUsage: spec.maxMarginUsage,
      riskPerTradePercent: spec.riskPerTradePercent,
      trailingStopPercent: spec.trailingFloorPct,
      marginBasedLimit: profile === 'aggressive',
      requireStopLoss: true,
    },
    circuitBreaker: {
      ...config.circuitBreaker,
      maxDailyLossPercent: spec.maxDailyLossPercent,
      maxTotalDrawdownPercent: spec.maxTotalDrawdownPercent,
    },
  });
}

/**
 * 取指定托管风险档位对应的物理硬上限（未指定或误传入 V4 专属 `'adaptive'` 时安全回落 `balanced`，
 * 保证旧数据与非激进档机器人绝不越界）。
 */
export function managedProfileLimitsFor(
  profile?: TraderRiskProfileId | string | null,
): ManagedRiskProfileSpec {
  const id: ManagedRiskProfileId = isManagedRiskProfileId(profile)
    ? profile
    : DEFAULT_MANAGED_RISK_PROFILE;
  return MANAGED_RISK_PROFILES[id];
}

/**
 * 把任意 `StrategyConfig` 钳制到其所属 `managedRiskProfile` 档位（以及全局物理底线）之内（纯函数，不改原对象）。
 *
 * 供运行期 `effectiveConfig()` 对历史已落库的旧 `ai_managed` 配置即时生效：
 * - 物理安全上限（持仓数/杠杆/单币敞口/保证金占用/日亏与总回撤熔断/强制止损）严守档位底线；
 * - 对历史存量配置中停留在旧 schema 默认值 `riskPerTradePercent = 2`（以及旧 `trailingStopPercent = 2.5`）的
 *   `balanced` / `aggressive` 档机器人自动升级对齐到档位真实参数，避免重启后仍被 2% 锁死；
 * - 与 `patch.ts` 硬底线保持同一契约：仅 `aggressive` 档启用 `marginBasedLimit = true`，
 *   `conservative` / `balanced` 等非激进档一律钳制为 `marginBasedLimit = false`（固定策略不经过本函数）。
 */
export function clampAiManagedHardLimits(config: StrategyConfig): StrategyConfig {
  const rc = config.riskControl;
  const cb = config.circuitBreaker;
  const resolvedProfile: ManagedRiskProfileId = isManagedRiskProfileId(config.managedRiskProfile)
    ? config.managedRiskProfile
    : DEFAULT_MANAGED_RISK_PROFILE;
  const limits = managedProfileLimitsFor(resolvedProfile);
  const dailyLoss =
    cb.maxDailyLossPercent <= 0 || cb.maxDailyLossPercent > limits.maxDailyLossPercent
      ? limits.maxDailyLossPercent
      : cb.maxDailyLossPercent;
  const totalDrawdown =
    cb.maxTotalDrawdownPercent <= 0 || cb.maxTotalDrawdownPercent > limits.maxTotalDrawdownPercent
      ? limits.maxTotalDrawdownPercent
      : cb.maxTotalDrawdownPercent;

  // 旧存量进取/平衡档配置若仍落库在历史默认值 2% / 2.5%（或非法非正数），自动升级对齐档位真实风险预算；
  // 同时强制钳制 riskPerTradePercent <= limits.riskPerTradePercent，保留用户其它自定义值。
  const alignedRiskPerTrade =
    !Number.isFinite(rc.riskPerTradePercent) ||
    rc.riskPerTradePercent <= 0 ||
    (limits.riskPerTradePercent > 2 && (rc.riskPerTradePercent === 2 || rc.riskPerTradePercent === 2.5))
      ? limits.riskPerTradePercent
      : Math.min(rc.riskPerTradePercent, limits.riskPerTradePercent);

  // 旧存量配置若停留在历史默认追踪底线 2.5% / 3.0%，同步升级至档位统一宽追踪地板（0 = 显式关闭，保持不动）。
  const alignedTrailingStop =
    rc.trailingStopPercent > 0 &&
    limits.trailingFloorPct > rc.trailingStopPercent &&
    (rc.trailingStopPercent === 2.5 || rc.trailingStopPercent === 3.0)
      ? limits.trailingFloorPct
      : rc.trailingStopPercent;

  // 进取档（aggressive）旧存量落库 `marginBasedLimit: false` 在重启加载时自动升级为 `true`（解锁小资金真实杠杆空间）；
  // 稳健/平衡档与 `patch.ts` 保持同一契约：禁止开启 `marginBasedLimit` 绕过单币名义倍数硬上限（固定策略不走本函数）。
  const alignedMarginBasedLimit = resolvedProfile === 'aggressive';

  // 智能托管 2.0 常规周期为 15 分钟：历史默认 10m / 60m / 120m 自动对齐所属档位基线（进取 60m / 稳健平衡 120m；显式 0 关闭或自定义保持不动）。
  const alignedReentryCooldownMinutes =
    config.throttle.reentryCooldownMinutes === 10 ||
    config.throttle.reentryCooldownMinutes === 60 ||
    config.throttle.reentryCooldownMinutes === 120
      ? limits.reentryCooldownMinutes
      : config.throttle.reentryCooldownMinutes;

  return {
    ...config,
    ...(config.managedRiskProfile === 'adaptive' ? { managedRiskProfile: resolvedProfile } : {}),
    riskControl: {
      ...rc,
      requireStopLoss: true,
      riskPerTradePercent: alignedRiskPerTrade,
      trailingStopPercent: alignedTrailingStop,
      marginBasedLimit: alignedMarginBasedLimit,
      maxPositions: Math.min(rc.maxPositions, limits.maxPositions),
      btcEthMaxLeverage: Math.min(rc.btcEthMaxLeverage, limits.btcEthMaxLeverage),
      altcoinMaxLeverage: Math.min(rc.altcoinMaxLeverage, limits.altcoinMaxLeverage),
      btcEthMaxPositionValueRatio: Math.min(
        rc.btcEthMaxPositionValueRatio,
        limits.btcEthMaxPositionValueRatio,
      ),
      altcoinMaxPositionValueRatio: Math.min(
        rc.altcoinMaxPositionValueRatio,
        limits.altcoinMaxPositionValueRatio,
      ),
      maxMarginUsage: Math.min(rc.maxMarginUsage, limits.maxMarginUsage),
    },
    throttle: {
      ...config.throttle,
      reentryCooldownMinutes: alignedReentryCooldownMinutes,
    },
    circuitBreaker: {
      ...cb,
      maxDailyLossPercent: dailyLoss,
      maxTotalDrawdownPercent: totalDrawdown,
    },
  };
}

export function unboundedAiManagedConfig(
  profile: ManagedRiskProfileId = DEFAULT_MANAGED_RISK_PROFILE,
): StrategyConfig {
  const spec = MANAGED_RISK_PROFILES[profile];
  const base = StrategyConfigSchema.parse({
    tradingMode: profile === 'aggressive' ? 'aggressive' : 'conservative',
    managedRiskProfile: profile,
    riskControl: {
      /* 在物理安全底线（AI_MANAGED_HARD_LIMITS）内按所选风险护栏档位给 AI 自主决策空间。 */
      maxPositions: spec.maxPositions,
      btcEthMaxLeverage: spec.btcEthMaxLeverage,
      altcoinMaxLeverage: spec.altcoinMaxLeverage,
      btcEthMaxPositionValueRatio: spec.btcEthMaxPositionValueRatio,
      altcoinMaxPositionValueRatio: spec.altcoinMaxPositionValueRatio,
      maxMarginUsage: spec.maxMarginUsage,
      riskPerTradePercent: spec.riskPerTradePercent,
      marginBasedLimit: profile === 'aggressive',
      /* 门槛归零 —— "要不要出手"属于策略风格，由模型判断，不由数字拦。 */
      minRiskRewardRatio: 0,
      minConfidence: 0,
      /* 止盈是策略选择，交给模型；止损是结构要求，强制保留。 */
      requireTakeProfit: false,
      requireStopLoss: true,
      /*
       * 智能托管 2.0（全档位统一加密右尾凸性保护基线，见 ADR-0006）：
       * 标的波动噪声不随用户风险偏好缩小；稳健/平衡/进取三档通过风险预算、杠杆上限、
       * 保证金占比与熔断线区分风控强度，而统一采用 4 切分 OOS 验证的宽呼吸三段棘轮：
       * +1.5R 保本 / +1.8R 锁 +0.6R / +2.5R 启追 / max(2.5×ATR15m, 3.5%)。
       */
      breakevenTriggerPercent: 5,
      trailingStopPercent: spec.trailingFloorPct,
    },
    drawdownGuard: {
      enabled: false,
    },
    throttle: {
      reentryCooldownMinutes: spec.reentryCooldownMinutes,
    },
    circuitBreaker: {
      maxDailyLossPercent: spec.maxDailyLossPercent,
      maxTotalDrawdownPercent: spec.maxTotalDrawdownPercent,
    },
  });

  /*
   * ⚠️ **候选池必须补上**（2026-11-10 走查发现，与 2026-10-27 修
   * `defaultStrategyConfig()` 的那次同一类缺陷）。
   *
   * schema 的裸默认值是 `sourceType: 'static'` + `staticCoins: []` —— 也就是
   * **一个候选标的都没有**。于是新建的 ai_managed 机器人启动时只会写一条：
   *
   *     机器人 #N 的配置里没有任何候选标的（静态列表为空、也没开动态候选池）
   *     —— 它不会交易任何东西。
   *
   * 而 `startTrader` 会因此**取消启动**（状态保持 stopped）—— 表现是
   * "点了启动、看起来成功、但机器人永远不运行"。这是本仓反复记录的那类
   * "能启动但永远不会交易"的静默失能。
   *
   * 只补 `coinSource`，其余分区保持"不设边界"的语义（用户的原始要求：
   * "完全交给模型，不要系统提前写死"）—— 候选池是**能不能交易**的前提，
   * 不是交易偏好。
   */
  const conservative = STRATEGY_PRESETS.find((preset) => preset.id === 'conservative');
  if (!conservative) return base;
  return StrategyConfigSchema.parse({
    ...base,
    coinSource: { ...base.coinSource, ...conservative.patch.coinSource },
  });
}

/* -------------------------------------------------------------------------- */
/*  AI 原生（实验）模式（`ai_native`）不可绕过的物理安全带常量与配置工厂             */
/* -------------------------------------------------------------------------- */

/**
 * 「AI 原生（实验）」模式唯一物理安全带常量（防爆仓底线 + 循环硬预算 + 策略手册门槛）。
 *
 * 策略风格与选币完全放开给 AI，唯独以下物理红线由确定性代码强制锁死，
 * `update_playbook` 与模型推理永远无权篡改。
 */
export const AI_NATIVE_SAFETY_BOUNDS = {
  maxPositions: 6,
  maxLeverage: 20,
  maxSingleTradeRiskPct: 5,
  maxTotalRiskPct: 20,
  minLiqToSlMultiple: 2.5,
  minQuoteVolume24hUsd: 3_000_000,
  defaultDailyLossPct: 20,
  defaultTotalDrawdownPct: 40,
  defaultCycleIntervalMinutes: 15,
  maxRounds: 7,
  maxToolCalls: 12,
  cycleTimeoutMs: 120_000,
  minScheduleCheckMinutes: 3,
  maxScheduleCheckMinutes: 60,
  playbookMaxActiveRules: 12,
  playbookMinSampleCount: 5,
  playbookMaxCounterexamples: 3,
} as const;

/** 构建 `ai_native` 模式默认 `StrategyConfig`（极致自由策略空间 + 防爆仓物理安全带）。 */
export function buildAiNativeDefaultConfig(): StrategyConfig {
  return StrategyConfigSchema.parse({
    name: 'AI 原生（实验）',
    description: '全权工具化自由交易模式（仅保留防爆仓物理安全带）',
    tradingMode: 'aggressive',
    coinSource: {
      sourceType: 'coinpool',
      staticCoins: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
      useCoinPool: true,
      useOITop: true,
      coinPoolLimit: 20,
      coinPoolRank: 'quote_volume',
      minQuoteVolume24h: AI_NATIVE_SAFETY_BOUNDS.minQuoteVolume24hUsd,
      excludeStablecoins: true,
      minOpenInterestUsd: 0,
      oiTopLimit: 10,
      oiTopWindowHours: 4,
      minScore: 0,
    },
    riskControl: {
      maxPositions: AI_NATIVE_SAFETY_BOUNDS.maxPositions,
      btcEthMaxLeverage: AI_NATIVE_SAFETY_BOUNDS.maxLeverage,
      altcoinMaxLeverage: AI_NATIVE_SAFETY_BOUNDS.maxLeverage,
      defaultLeverage: 5,
      btcEthMaxPositionValueRatio: AI_NATIVE_SAFETY_BOUNDS.maxLeverage,
      altcoinMaxPositionValueRatio: AI_NATIVE_SAFETY_BOUNDS.maxLeverage,
      maxMarginUsage: 90,
      minPositionSize: 5,
      minRiskRewardRatio: 0,
      minConfidence: 0,
      riskPerTradePercent: AI_NATIVE_SAFETY_BOUNDS.maxSingleTradeRiskPct,
      marginBasedLimit: false,
      requireStopLoss: true,
      requireTakeProfit: false,
      marginMode: 'isolated',
      priceProtectOnStop: false,
      fallbackStopLossPercent: 2.5,
      fallbackTakeProfitPercent: 7.5,
      minStopLossFeeMultiple: 3,
      breakevenTriggerPercent: 0,
      trailingStopPercent: 0,
      pendingEntryTimeoutMinutes: 60,
      fallbackRoundTripFeeRate: 0.001,
    },
    drawdownGuard: {
      enabled: false,
    },
    throttle: {
      minHoldMinutes: 0,
      reentryCooldownMinutes: 5,
      maxEntriesPerCycle: AI_NATIVE_SAFETY_BOUNDS.maxPositions,
      maxEntriesPerHour: 12,
    },
    circuitBreaker: {
      maxDailyLossPercent: AI_NATIVE_SAFETY_BOUNDS.defaultDailyLossPct,
      maxTotalDrawdownPercent: AI_NATIVE_SAFETY_BOUNDS.defaultTotalDrawdownPct,
      safeModeAfterFailures: 3,
    },
  });
}

function clampInt(raw: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

function clampPositiveMax(raw: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.max(min, Math.min(max, raw));
}

/**
 * 将任意 `StrategyConfig` 钳制到 `ai_native` 物理安全带边界之内（纯函数，不修改原对象）。
 *
 * 强制不变量：
 * - `requireStopLoss: true`（禁止无硬止损裸奔）；
 * - `requireTakeProfit: false`（止盈可选，允许纯硬止损 + 追踪）；
 * - `marginMode: 'isolated'`（与逐仓强平距 ≥ 2.5×SL 配合防止连环爆仓）；
 * - `maxPositions` ∈ `[1, 6]`；`btcEthMaxLeverage` / `altcoinMaxLeverage` ∈ `[1, 20]`；
 * - `riskPerTradePercent` ∈ `[0.1, 5]` 且关闭 `marginBasedLimit`（禁止绕过单笔 5% 风险上限）；
 * - `coinSource.minQuoteVolume24h ≥ 3_000_000` 且 `excludeStablecoins: true`；
 * - 日亏熔断（≤ 20%）与总回撤熔断（≤ 40%）不可设为 0 关闭；
 * - 清除 `managedRiskProfile`，避免被误套进智能托管三档护栏。
 */
export function clampAiNativeConfig(cfg: StrategyConfig): StrategyConfig {
  const rc = cfg.riskControl;
  const cb = cfg.circuitBreaker;
  const cs = cfg.coinSource;
  const bounds = AI_NATIVE_SAFETY_BOUNDS;

  const maxPositions = clampInt(rc.maxPositions, 1, bounds.maxPositions, bounds.maxPositions);
  const btcEthMaxLeverage = clampInt(rc.btcEthMaxLeverage, 1, bounds.maxLeverage, bounds.maxLeverage);
  const altcoinMaxLeverage = clampInt(rc.altcoinMaxLeverage, 1, bounds.maxLeverage, bounds.maxLeverage);
  const defaultLeverage = clampInt(
    rc.defaultLeverage,
    1,
    Math.min(btcEthMaxLeverage, altcoinMaxLeverage),
    Math.min(5, btcEthMaxLeverage, altcoinMaxLeverage),
  );
  const btcEthMaxPositionValueRatio = clampPositiveMax(
    rc.btcEthMaxPositionValueRatio,
    0.01,
    bounds.maxLeverage,
    bounds.maxLeverage,
  );
  const altcoinMaxPositionValueRatio = clampPositiveMax(
    rc.altcoinMaxPositionValueRatio,
    0.01,
    bounds.maxLeverage,
    bounds.maxLeverage,
  );
  const maxMarginUsage = clampPositiveMax(rc.maxMarginUsage, 1, 90, 90);
  const riskPerTradePercent = clampPositiveMax(
    rc.riskPerTradePercent,
    0.1,
    bounds.maxSingleTradeRiskPct,
    bounds.maxSingleTradeRiskPct,
  );
  const minStopLossFeeMultiple =
    !Number.isFinite(rc.minStopLossFeeMultiple) || rc.minStopLossFeeMultiple <= 0
      ? 3
      : Math.min(50, rc.minStopLossFeeMultiple);
  const minConfidence = Number.isFinite(rc.minConfidence)
    ? Math.max(0, Math.min(100, Math.trunc(rc.minConfidence)))
    : 0;
  const minRiskRewardRatio =
    Number.isFinite(rc.minRiskRewardRatio) && rc.minRiskRewardRatio >= 0
      ? Math.min(50, rc.minRiskRewardRatio)
      : 0;

  const minQuoteVolume24h =
    !Number.isFinite(cs.minQuoteVolume24h) || cs.minQuoteVolume24h < bounds.minQuoteVolume24hUsd
      ? bounds.minQuoteVolume24hUsd
      : cs.minQuoteVolume24h;

  const maxDailyLossPercent =
    !Number.isFinite(cb.maxDailyLossPercent) ||
    cb.maxDailyLossPercent <= 0 ||
    cb.maxDailyLossPercent > bounds.defaultDailyLossPct
      ? bounds.defaultDailyLossPct
      : cb.maxDailyLossPercent;
  const maxTotalDrawdownPercent =
    !Number.isFinite(cb.maxTotalDrawdownPercent) ||
    cb.maxTotalDrawdownPercent <= 0 ||
    cb.maxTotalDrawdownPercent > bounds.defaultTotalDrawdownPct
      ? bounds.defaultTotalDrawdownPct
      : cb.maxTotalDrawdownPercent;

  return {
    ...cfg,
    managedRiskProfile: undefined,
    coinSource: {
      ...cs,
      minQuoteVolume24h,
      excludeStablecoins: true,
    },
    riskControl: {
      ...rc,
      maxPositions,
      btcEthMaxLeverage,
      altcoinMaxLeverage,
      defaultLeverage,
      btcEthMaxPositionValueRatio,
      altcoinMaxPositionValueRatio,
      maxMarginUsage,
      riskPerTradePercent,
      marginBasedLimit: false,
      requireStopLoss: true,
      requireTakeProfit: false,
      marginMode: 'isolated',
      minStopLossFeeMultiple,
      minConfidence,
      minRiskRewardRatio,
    },
    circuitBreaker: {
      ...cb,
      maxDailyLossPercent,
      maxTotalDrawdownPercent,
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  AutoQuant V5: Institutional 4-Sleeve Dual-Pod Portfolio Quant              */
/*  (Carry 3.0 24h Tranche + Trend 3.0 BTC-Prior + CSMOM 5d + FlowAttn Sleeve) */
/* -------------------------------------------------------------------------- */

export interface PortfolioQuantProfileSpec {
  id: PortfolioQuantProfileId;
  label: string;
  /** 紧凑短标签（列表徽章与切换按钮展示）。 */
  shortLabel: string;
  tagline: string;
  /** 档位详细说明（与 `tagline` 同源，供卡片与弹窗展示）。 */
  description: string;
  /** 组合总杠杆硬帽（多空名义绝对值之和 / 权益）。 */
  maxGrossLeverage: number;
  /** 引擎 B（Top12 宏观 CTA 趋势 3.0）组合权重缩放系数。 */
  ctaScale: number;
  /** 引擎 A（Carry 3.0 24h 连续重叠分批资金费套利）基准权重缩放系数。 */
  carryScale: number;
  /** 引擎 C（5d 跨截面动量 CSMOM）基准权重缩放系数。 */
  csmomScale: number;
  /** 引擎 D（量价秩序流突破：50% TBFA-48/72 + 50% Engine E 注意力波动突破）基准权重缩放系数。 */
  flowAttnScale: number;
  /** 单币种净敞口占权益硬上限（如 0.30 = 30%）。 */
  maxSingleWeight: number;
  /** 交易所侧灾难硬止损回退百分比（默认 20%，实际按标的日化波动自适应计算于 [16%, 24%]）。 */
  catastropheStopPct: number;
  /** 波动自适应灾难止损的日化波动倍数（4.0 × dailyVol）。 */
  catastropheStopVolMult: number;
  /** 波动自适应灾难止损下限（% 价格，16%）。 */
  catastropheStopMinPct: number;
  /** 波动自适应灾难止损上限（% 价格，24%）。 */
  catastropheStopMaxPct: number;
  /** 事前协方差组合目标年化波动率（小数，如 0.40 = 40%）。 */
  targetPortAnnVol: number;
  /** 事前控波缩放系数下限（兼容 V4.5 单舱路径）。 */
  minVolScale: number;
  /** 事前控波缩放系数上限（兼容 V4.5 单舱路径）。 */
  maxVolScale: number;
  /** Dual-Pod 方向舱目标年化波动占比（0.40 × targetPortAnnVol）。 */
  dirVolCapShare: number;
  /** Dual-Pod 方向舱波动缩放下限（0.35）。 */
  dirMinScale: number;
  /** Dual-Pod 方向舱波动缩放上限（1.00，永不放大震荡低信念噪声）。 */
  dirMaxScale: number;
  /** Dual-Pod 市场中性舱目标年化波动乘数（0.94 × targetPortAnnVol）。 */
  neutTargetMult: number;
  /** Dual-Pod 市场中性舱波动缩放下限（0.45）。 */
  neutMinScale: number;
  /** Dual-Pod 市场中性舱波动缩放上限（2.80）。 */
  neutMaxScale: number;
  /** Dual-Pod 合并后组合事前协方差波动上限倍数（1.05 × targetPortAnnVol × ddBrakePort）。 */
  portVolCeilingMult: number;
  /** Dual-Pod 市场中性舱三引擎因果对角逆波动率风险预算占比（56/22/22）。 */
  neutBudgetShares: {
    carry: number;
    csmom: number;
    flowAttn: number;
  };
  /** 平滑回撤制动起始阈值（% 回撤，如 12 表示 12% 回撤起线性降风险）。 */
  ddBrakeStartPct: number;
  /** 平滑回撤制动满载阈值（% 回撤，如 26 表示 26% 回撤触达底仓系数）。 */
  ddBrakeEndPct: number;
  /** 组合级平滑回撤制动最低缩放地板（如 0.55）。 */
  ddBrakeFloor: number;
  /** 方向优先非对称回撤制动：方向舱满载缩放下限（0.20..0.22）。 */
  ddBrakeDirFloor: number;
  /** 方向优先非对称回撤制动：中性舱满载缩放下限（0.72..0.78）。 */
  ddBrakeNeutFloor: number;
  /** 档位允许的最大保证金占用百分比（90 / 92 / 95）。 */
  maxMarginUsage: number;
  /** 默认单仓逐仓杠杆（4x 仅在 SL ≤ 16.55% 时由 safeLiqCap 放行，否则自动降档 3x/2x）。 */
  defaultLeverage: number;
  /** 单仓杠杆硬上限（稳健 3x，平衡/旗舰/进取 4x 配合 safeAddStopPct 零强平守卫）。 */
  maxLeverage: number;
  /** 引擎 B（宏观趋势 3.0）重算间隔（小时）。 */
  trendRebalanceHours: number;
  /** 引擎 C（跨截面动量 CSMOM）重算间隔（小时）。 */
  csmomRebalanceHours: number;
  /** 引擎 A（Carry 3.0 24h 连续重叠分批资金费套利）轮动间隔（小时，24h）。 */
  carryRebalanceHours: number;
  /** Carry 3.0 24h 连续重叠分批 EMA 平滑系数（0.35）。 */
  carryTrancheAlpha: number;
  /** 引擎 D（量价秩序流突破：TBFA-48/72 + Engine E）重算间隔（小时，24h）。 */
  flowAttnRebalanceHours: number;
  /** 同方向调仓死区比例（偏差 < 25% 静默持仓防换手磨损）。 */
  deadbandRatio: number;
  /** 同方向调仓最小变动名义额（USDT）。 */
  minTradeDeltaUsd: number;
  /** 流动性池最低 7 日中位日均成交额（USDT）。 */
  minDailyDollarVolUsd: number;
  /** 日亏熔断线（% 权益）。 */
  maxDailyLossPercent: number;
  /** 总回撤熔断线（% 权益）。 */
  maxTotalDrawdownPercent: number;
  /** 是否对非紧急组合调仓 leg 启用 Post-Only Maker-First 智能挂单。 */
  makerFirstEnabled: boolean;
}

/**
 * AutoQuant 量化组合（v5.1）四引擎分舱控波 4 档锁定参数（严格 4 档无 turbo，4Y-45 + 2Y-35 + U16 + 全 6 时段 + 100bp 闪崩滑点 + ±14% 高原认证，全线 Liq=0 / MCap=0）：
 * - `adaptive`（智能动态 · 旗舰）：V64% / G4.5x / S44% / L5（低波≤13.1%解锁，高波仍2x-3x）/ Dir 0.48·1.20 / Neut≤4.2 / DD 18→36% [0.55 / 0.22 / 0.78] / 95%；
 * - `conservative`（稳健 · 控波24%）：V24% / G1.6x / S22% / L3 / DD 10→22% [0.50 / 0.20 / 0.72] / 90%；
 * - `balanced`（平衡 · 控波32%）：V32% / G2.2x / S26% / L4 / DD 11→24% [0.55 / 0.22 / 0.75] / 92%；
 * - `aggressive`（进取 · 控波84%）：V84% / G6.2x / S55% / L7（极低波≤9.16%解锁，高波仍2x-4x）/ Dir 0.50·1.25 / Neut≤5.5 / DD 22→44% [0.55 / 0.22 / 0.78] / 95%。
 */
/** 「量化组合」模式统一对外产品名称与当前引擎版本号备注（后续版本迭代只改此处版本号，产品名保持稳定）。 */
export const PORTFOLIO_QUANT_BRAND_NAME = '量化组合' as const;
export const PORTFOLIO_QUANT_ENGINE_VERSION = 'v5.1' as const;

export const PORTFOLIO_QUANT_PROFILES: Readonly<
  Record<PortfolioQuantProfileId, PortfolioQuantProfileSpec>
> = {
  adaptive: {
    id: 'adaptive',
    label: '智能动态 · 旗舰',
    shortLabel: '智能动态',
    tagline: '四引擎分舱控波64% · 18%→36%方向优先制动 · 低波安全逐仓≤5x / 总杠杆≤4.5x',
    description:
      '量化组合旗舰档（v5.1）：Carry 3.0（24h分批）+ Trend 3.0 + CSMOM 5d + 量价秩序流突破四引擎分舱控波 64%，低波币安全解锁 5x 逐仓（高波币维持 2x–3x 宽止损），叠加方向优先回撤制动、危机反向 Beta 钳制与智能挂单省费。',
    maxGrossLeverage: 4.5,
    ctaScale: 0.60,
    carryScale: 0.80,
    csmomScale: 0.30,
    flowAttnScale: 0.30,
    maxSingleWeight: 0.44,
    catastropheStopPct: 20,
    catastropheStopVolMult: 4.0,
    catastropheStopMinPct: 13,
    catastropheStopMaxPct: 24,
    targetPortAnnVol: 0.64,
    minVolScale: 0.50,
    maxVolScale: 1.55,
    dirVolCapShare: 0.48,
    dirMinScale: 0.35,
    dirMaxScale: 1.20,
    neutTargetMult: 0.94,
    neutMinScale: 0.45,
    neutMaxScale: 4.20,
    portVolCeilingMult: 1.05,
    neutBudgetShares: { carry: 0.56, csmom: 0.22, flowAttn: 0.22 },
    ddBrakeStartPct: 18,
    ddBrakeEndPct: 36,
    ddBrakeFloor: 0.55,
    ddBrakeDirFloor: 0.22,
    ddBrakeNeutFloor: 0.78,
    maxMarginUsage: 95,
    defaultLeverage: 5,
    maxLeverage: 5,
    trendRebalanceHours: 24,
    csmomRebalanceHours: 24,
    carryRebalanceHours: 24,
    carryTrancheAlpha: 0.35,
    flowAttnRebalanceHours: 24,
    deadbandRatio: 0.25,
    minTradeDeltaUsd: 10,
    minDailyDollarVolUsd: 10_000_000,
    maxDailyLossPercent: 20,
    maxTotalDrawdownPercent: 48,
    makerFirstEnabled: true,
  },
  conservative: {
    id: 'conservative',
    label: '稳健 · 控波24%',
    shortLabel: '稳健',
    tagline: '低波分舱控波24% · 10%→22%方向优先制动 · 总杠杆≤1.6x / 逐仓≤3x',
    description:
      '量化组合稳健档（v5.1）：目标年化波动 24%，总杠杆封顶 1.6x，单仓逐仓上限 3x，回撤 10% 起优先收紧方向舱（地板 0.20x）同时保留中性收息。',
    maxGrossLeverage: 1.6,
    ctaScale: 0.45,
    carryScale: 0.65,
    csmomScale: 0.22,
    flowAttnScale: 0.22,
    maxSingleWeight: 0.22,
    catastropheStopPct: 20,
    catastropheStopVolMult: 4.0,
    catastropheStopMinPct: 16,
    catastropheStopMaxPct: 24,
    targetPortAnnVol: 0.24,
    minVolScale: 0.55,
    maxVolScale: 1.35,
    dirVolCapShare: 0.40,
    dirMinScale: 0.35,
    dirMaxScale: 1.00,
    neutTargetMult: 0.94,
    neutMinScale: 0.45,
    neutMaxScale: 2.80,
    portVolCeilingMult: 1.05,
    neutBudgetShares: { carry: 0.56, csmom: 0.22, flowAttn: 0.22 },
    ddBrakeStartPct: 10,
    ddBrakeEndPct: 22,
    ddBrakeFloor: 0.50,
    ddBrakeDirFloor: 0.20,
    ddBrakeNeutFloor: 0.72,
    maxMarginUsage: 90,
    defaultLeverage: 3,
    maxLeverage: 3,
    trendRebalanceHours: 24,
    csmomRebalanceHours: 24,
    carryRebalanceHours: 24,
    carryTrancheAlpha: 0.35,
    flowAttnRebalanceHours: 24,
    deadbandRatio: 0.25,
    minTradeDeltaUsd: 10,
    minDailyDollarVolUsd: 10_000_000,
    maxDailyLossPercent: 8,
    maxTotalDrawdownPercent: 22,
    makerFirstEnabled: true,
  },
  balanced: {
    id: 'balanced',
    label: '平衡 · 控波32%',
    shortLabel: '平衡',
    tagline: '四引擎分舱控波32% · 11%→24%方向优先制动 · 总杠杆≤2.2x / 逐仓≤4x',
    description:
      '量化组合平衡档（v5.1）：目标年化波动 32%，总杠杆封顶 2.2x，回撤 11%→24% 方向优先制动（方向 0.22x / 中性 0.75x），兼顾高夏普与低回撤复利。',
    maxGrossLeverage: 2.2,
    ctaScale: 0.58,
    carryScale: 0.80,
    csmomScale: 0.28,
    flowAttnScale: 0.28,
    maxSingleWeight: 0.26,
    catastropheStopPct: 20,
    catastropheStopVolMult: 4.0,
    catastropheStopMinPct: 16,
    catastropheStopMaxPct: 24,
    targetPortAnnVol: 0.32,
    minVolScale: 0.55,
    maxVolScale: 1.40,
    dirVolCapShare: 0.40,
    dirMinScale: 0.35,
    dirMaxScale: 1.00,
    neutTargetMult: 0.94,
    neutMinScale: 0.45,
    neutMaxScale: 2.80,
    portVolCeilingMult: 1.05,
    neutBudgetShares: { carry: 0.56, csmom: 0.22, flowAttn: 0.22 },
    ddBrakeStartPct: 11,
    ddBrakeEndPct: 24,
    ddBrakeFloor: 0.55,
    ddBrakeDirFloor: 0.22,
    ddBrakeNeutFloor: 0.75,
    maxMarginUsage: 92,
    defaultLeverage: 4,
    maxLeverage: 4,
    trendRebalanceHours: 24,
    csmomRebalanceHours: 24,
    carryRebalanceHours: 24,
    carryTrancheAlpha: 0.35,
    flowAttnRebalanceHours: 24,
    deadbandRatio: 0.25,
    minTradeDeltaUsd: 10,
    minDailyDollarVolUsd: 10_000_000,
    maxDailyLossPercent: 12,
    maxTotalDrawdownPercent: 28,
    makerFirstEnabled: true,
  },
  aggressive: {
    id: 'aggressive',
    label: '进取 · 控波84%',
    shortLabel: '进取',
    tagline: '极速复利分舱控波84% · 22%→44%方向优先制动 · 极低波逐仓≤7x / 总杠杆≤6.2x',
    description:
      '量化组合进取档（v5.1）：实证闪崩凯利峰值，目标年化波动 84%，总杠杆封顶 6.2x，极低波主流按安全公式解锁 7x 逐仓（高波山寨仍 2x–4x 宽止损，0 强平），最大化长期复利速度。',
    maxGrossLeverage: 6.2,
    ctaScale: 0.72,
    carryScale: 0.98,
    csmomScale: 0.36,
    flowAttnScale: 0.36,
    maxSingleWeight: 0.55,
    catastropheStopPct: 20,
    catastropheStopVolMult: 4.0,
    catastropheStopMinPct: 9,
    catastropheStopMaxPct: 24,
    targetPortAnnVol: 0.84,
    minVolScale: 0.55,
    maxVolScale: 1.55,
    dirVolCapShare: 0.50,
    dirMinScale: 0.35,
    dirMaxScale: 1.25,
    neutTargetMult: 0.94,
    neutMinScale: 0.45,
    neutMaxScale: 5.50,
    portVolCeilingMult: 1.05,
    neutBudgetShares: { carry: 0.56, csmom: 0.22, flowAttn: 0.22 },
    ddBrakeStartPct: 22,
    ddBrakeEndPct: 44,
    ddBrakeFloor: 0.55,
    ddBrakeDirFloor: 0.22,
    ddBrakeNeutFloor: 0.78,
    maxMarginUsage: 95,
    defaultLeverage: 7,
    maxLeverage: 7,
    trendRebalanceHours: 24,
    csmomRebalanceHours: 24,
    carryRebalanceHours: 24,
    carryTrancheAlpha: 0.35,
    flowAttnRebalanceHours: 24,
    deadbandRatio: 0.25,
    minTradeDeltaUsd: 10,
    minDailyDollarVolUsd: 10_000_000,
    maxDailyLossPercent: 25,
    maxTotalDrawdownPercent: 58,
    makerFirstEnabled: true,
  },
};

export const PORTFOLIO_QUANT_DEFAULT_CYCLE_MINUTES = 240;

/**
 * 读取 V4 组合量化档位规格；缺省或无法识别的存量配置安全回落 `'balanced'`，
 * 绝不把既有在跑 V4 机器人静默切到 `'adaptive'`。
 */
export function portfolioQuantProfileFor(
  profile?: TraderRiskProfileId | string | null,
): PortfolioQuantProfileSpec {
  if (isPortfolioQuantProfileId(profile)) {
    return PORTFOLIO_QUANT_PROFILES[profile];
  }
  return PORTFOLIO_QUANT_PROFILES.balanced;
}

/**
 * 构建 V5 组合量化模式的默认 `StrategyConfig`（新建默认旗舰 `'adaptive'`，零 LLM，100% 对齐物理安全底线）。
 */
export function buildPortfolioQuantDefaultConfig(
  profile: PortfolioQuantProfileId = DEFAULT_PORTFOLIO_QUANT_PROFILE,
): StrategyConfig {
  const spec = portfolioQuantProfileFor(profile);
  // 留足 12pp 缓冲以容纳 25% 死区漂移与高复利档单币权重上限，防 RiskEngine 误拒合法调仓
  const singleRatioCap = Math.min(0.75, Math.round((spec.maxSingleWeight + 0.12) * 100) / 100);
  // 按单币最大权重 × 灾难止损上限 × 1.15 缓冲动态给出风险预算上限（稳健/平衡维持 8%，高复利档按比例放宽至 ≤20%）
  const riskPerTradePercent = Math.min(
    20,
    Math.max(8, Math.ceil(spec.maxSingleWeight * spec.catastropheStopMaxPct * 1.15 * 10) / 10),
  );
  const maxMarginUsage = spec.maxMarginUsage;
  return StrategyConfigSchema.parse({
    name: `${PORTFOLIO_QUANT_BRAND_NAME}（${spec.label}）· ${PORTFOLIO_QUANT_ENGINE_VERSION}`,
    description:
      `自研四引擎分舱控波量化组合（${PORTFOLIO_QUANT_ENGINE_VERSION}：Carry 3.0 24h分批 + Trend 3.0 + CSMOM 5d + 量价秩序流突破 · Dual-Pod 控波与方向优先回撤制动 · 零 LLM）`,
    tradingMode: spec.id === 'aggressive' ? 'aggressive' : 'conservative',
    sniperAiConfirm: {
      enabled: true,
      timeoutSeconds: 90,
      fallbackOnError: 'reject',
    },
    managedRiskProfile: spec.id,
    coinSource: {
      sourceType: 'coinpool',
      staticCoins: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'],
      useCoinPool: true,
      useOITop: false,
      coinPoolLimit: 45,
      coinPoolRank: 'quote_volume',
      minQuoteVolume24h: spec.minDailyDollarVolUsd,
      excludeStablecoins: true,
      minOpenInterestUsd: 0,
      oiTopLimit: 10,
      oiTopWindowHours: 4,
      minScore: 0,
    },
    riskControl: {
      maxPositions: 16,
      btcEthMaxLeverage: spec.maxLeverage,
      altcoinMaxLeverage: spec.maxLeverage,
      defaultLeverage: spec.defaultLeverage,
      btcEthMaxPositionValueRatio: singleRatioCap,
      altcoinMaxPositionValueRatio: singleRatioCap,
      maxMarginUsage,
      minPositionSize: 5,
      minRiskRewardRatio: 0,
      minConfidence: 0,
      // 按档位最大单币权重 × 最大灾难止损自动计算安全上限，防止 RiskEngine 误拦合法高复利组合仓
      riskPerTradePercent,
      marginBasedLimit: false,
      requireStopLoss: true,
      requireTakeProfit: false,
      marginMode: 'isolated',
      priceProtectOnStop: false,
      fallbackStopLossPercent: spec.catastropheStopPct,
      fallbackTakeProfitPercent: 45,
      minStopLossFeeMultiple: 3,
      breakevenTriggerPercent: 0,
      trailingStopPercent: 0,
      pendingEntryTimeoutMinutes: 60,
      fallbackRoundTripFeeRate: 0.001,
    },
    drawdownGuard: {
      enabled: false,
    },
    throttle: {
      minHoldMinutes: 0,
      reentryCooldownMinutes: 0,
      maxEntriesPerCycle: 20,
      maxEntriesPerHour: 40,
    },
    circuitBreaker: {
      maxDailyLossPercent: spec.maxDailyLossPercent,
      maxTotalDrawdownPercent: spec.maxTotalDrawdownPercent,
      safeModeAfterFailures: 3,
    },
  });
}

/** 读取 V4 组合量化是否启用可选 AI 投委协同（缺省恒为 false，确保纯量化零回归）。 */
export function isPortfolioAiAssistEnabled(
  config?: Pick<StrategyConfig, 'portfolioAiAssist'> | null,
): boolean {
  return config?.portfolioAiAssist?.enabled === true;
}

/** 读取 V4 组合量化 AI 协同是否开启 4h 高危外部事件紧急避险复核（需先开启 AI 协同）。 */
export function isPortfolioEventDefenseEnabled(
  config?: Pick<StrategyConfig, 'portfolioAiAssist'> | null,
): boolean {
  return isPortfolioAiAssistEnabled(config) && config?.portfolioAiAssist?.eventDefenseEnabled !== false;
}

/** 将可选 AI 投委协同开关合并写入 V4 组合量化配置（纯函数）。 */
export function applyPortfolioAiAssistConfig(
  config: StrategyConfig,
  patch: PortfolioAiAssistInput,
): StrategyConfig {
  const prev: PortfolioAiAssistConfig = config.portfolioAiAssist ?? {
    enabled: false,
    eventDefenseEnabled: true,
  };
  const next: PortfolioAiAssistConfig = PortfolioAiAssistConfigSchema.parse({
    enabled: patch.enabled ?? prev.enabled,
    eventDefenseEnabled: patch.eventDefenseEnabled ?? prev.eventDefenseEnabled,
  });
  return {
    ...config,
    portfolioAiAssist: next,
  };
}

/** 将指定风险档位应用到 V4 组合量化配置（保留熔断高水位重置点与可选 AI 投委协同配置）。 */
export function applyPortfolioQuantRiskProfile(
  config: StrategyConfig,
  profile: PortfolioQuantProfileId,
): StrategyConfig {
  const base = buildPortfolioQuantDefaultConfig(profile);
  return {
    ...base,
    ...(config.portfolioAiAssist !== undefined
      ? { portfolioAiAssist: config.portfolioAiAssist }
      : {}),
    circuitBreaker: {
      ...base.circuitBreaker,
      ...(config.circuitBreaker.watermarkResetAt !== undefined
        ? { watermarkResetAt: config.circuitBreaker.watermarkResetAt }
        : {}),
    },
  };
}

/** 将任意已落库的 V4 组合量化配置钳制到所属档位安全边界之内（缺省老配置保持 `'balanced'` 零漂移）。 */
export function clampPortfolioQuantConfig(config: StrategyConfig): StrategyConfig {
  const resolvedProfile = inferPortfolioQuantProfile(config);
  return applyPortfolioQuantRiskProfile(config, resolvedProfile);
}

/* -------------------------------------------------------------------------- */
/*  动量狙击（momentum_sniper · v2.0）— 移植自实盘验证的 Solo Commander V2      */
/* -------------------------------------------------------------------------- */

/** 「动量狙击」模式统一对外产品名称与当前引擎版本号备注。 */
export const MOMENTUM_SNIPER_BRAND_NAME = '动量狙击' as const;
export const MOMENTUM_SNIPER_ENGINE_VERSION = 'v2.0' as const;
/** 事件驱动架构下的默认整点播报间隔（分钟，默认 60m）；后台 0-Token 雷达独立每 3 分钟（180s）静默巡检并事件唤醒 AI。 */
export const MOMENTUM_SNIPER_DEFAULT_CYCLE_MINUTES = 60;
/** 后台 0-Token 雷达固定扫描频率（秒，对齐原版 `radar_watch.mjs --interval 180`）。 */
export const MOMENTUM_SNIPER_RADAR_INTERVAL_SECONDS = 180;
export const DEFAULT_MOMENTUM_SNIPER_PROFILE: ManagedRiskProfileId = 'balanced';

export interface MomentumSniperProfileSpec {
  id: ManagedRiskProfileId;
  label: string;
  shortLabel: string;
  tagline: string;
  description: string;
  /** 正常态单笔目标止损风险（% 权益，V2 标准为 4.5%）。 */
  targetRiskPct: number;
  /** 正常态单笔止损风险硬上限（% 权益，V2 标准为 5.5%）。 */
  maxRiskPct: number;
  /** 正常态组合同时在途总热力上限（% 权益，V2 标准为 12.0%；已转 BE+ 仓位计 0）。 */
  maxHeatPct: number;
  /** 正常态最大并发持仓槽位（V2 标准为 3）。 */
  maxPositions: number;
  /** 连亏 ≥2 笔自动冷却期单笔目标风险（% 权益，V2 标准为 2.0%）。 */
  cooldownRiskPct: number;
  /** 冷却期单笔风险硬上限（% 权益，V2 标准为 2.2%）。 */
  cooldownMaxRiskPct: number;
  /** 冷却期组合热力硬上限（% 权益，V2 标准为 4.4%）。 */
  cooldownHeatPct: number;
  /** 冷却期最大并发持仓槽位（V2 标准为 2）。 */
  cooldownMaxPositions: number;
  /** 逐仓自适应杠杆下限/上限（高 ATR 自动降档，并受 LiqRatio 硬钳制）。 */
  minLeverage: number;
  maxLeverage: number;
  /** 单仓最大名义倍数（× 权益，V2 标准 4.0× / 冷却 2.5×）。 */
  maxPositionNotionalMult: number;
  cooldownPositionNotionalMult: number;
  /** 组合总名义倍数（× 权益，V2 标准 8.0× / 冷却 4.0×）。 */
  maxPortfolioNotionalMult: number;
  cooldownPortfolioNotionalMult: number;
  /** 最大总保证金占用比例（% 权益，V2 标准 75%）。 */
  maxMarginUsagePct: number;
  /** 防插针结构止损距下限与上限（% 价格，V2 铁律 >= 1.50%）。 */
  minSlPct: number;
  maxSlPct: number;
  /** TP1 最小距离下限（% 价格，V2 铁律 >= 1.50%）。 */
  minTp1Pct: number;
  /** 逐仓保守强平距 / 止损距最低倍数（V2 铁律 >= 3.5×）。 */
  minLiqToSlRatio: number;
  /** 综合双边 Taker + 滑点最坏净盈亏比下限（V2 标准 >= 2.1:1，冷却 >= 2.0:1）。 */
  minNetRr: number;
  cooldownMinNetRr: number;
  /** TP1 落袋目标 R 倍数与落袋仓位比例（V2 铁律 +1.28R 落袋 45%，绝不提前移保本）。 */
  tp1R: number;
  tp1Weight: number;
  /** TP2 奔跑目标 R 倍数（V2 铁律 +3.18R，剩余 55%）。 */
  tp2R: number;
  /** TP1 落袋后保本止损净缓冲（% 价格，V2 铁律 +0.15% 覆盖往返费）。 */
  bePlusBufferPct: number;
  /** 雷达准入最低 24h 成交额（百万 USDT，V2 铁律 $80M）。 */
  minVol24hM: number;
  /** 雷达 1H 12 根 K 线方向效率下限（V2 铁律 0.48）。 */
  minEff1h: number;
  /** 雷达 1H ATR% 区间（V2 铁律 1.25%–4.80%）。 */
  minAtr1hPct: number;
  maxAtr1hPct: number;
  /** 雷达 15m 相对 EMA9 最大追高偏离（% 价格，V2 铁律 <= 1.0%）。 */
  maxDistEma9Pct: number;
  /** 日亏熔断线 / 总回撤熔断线（% 权益）。 */
  maxDailyLossPercent: number;
  maxTotalDrawdownPercent: number;
}

export const MOMENTUM_SNIPER_PROFILES: Readonly<
  Record<ManagedRiskProfileId, MomentumSniperProfileSpec>
> = {
  conservative: {
    id: 'conservative',
    label: '稳健狙击 · 2%风控',
    shortLabel: '稳健',
    tagline: '单笔2.0%风险 · 热力≤6% · 最多2仓 · 4×–6×逐仓(强平≥4.0×SL) · TP1落袋转BE+',
    description:
      '动量狙击稳健档（v2.0）：沿用 V2 严格三周期 A+ 雷达与 6 点微观盘口过滤，单笔止损风险控制在 2.0%，最高 2 仓并保持 ≥4.0× 强平安全垫，适合低回撤平滑复利。',
    targetRiskPct: 2.0,
    maxRiskPct: 2.2,
    maxHeatPct: 6.0,
    maxPositions: 2,
    cooldownRiskPct: 1.5,
    cooldownMaxRiskPct: 1.8,
    cooldownHeatPct: 3.6,
    cooldownMaxPositions: 1,
    minLeverage: 4,
    maxLeverage: 6,
    maxPositionNotionalMult: 2.5,
    cooldownPositionNotionalMult: 2.0,
    maxPortfolioNotionalMult: 4.5,
    cooldownPortfolioNotionalMult: 3.0,
    maxMarginUsagePct: 65,
    minSlPct: 2.0,
    maxSlPct: 3.5,
    minTp1Pct: 1.5,
    minLiqToSlRatio: 4.0,
    minNetRr: 2.2,
    cooldownMinNetRr: 2.1,
    tp1R: 1.28,
    tp1Weight: 0.45,
    tp2R: 3.18,
    bePlusBufferPct: 0.15,
    minVol24hM: 80,
    minEff1h: 0.48,
    minAtr1hPct: 1.25,
    maxAtr1hPct: 4.8,
    maxDistEma9Pct: 1.0,
    maxDailyLossPercent: 8,
    maxTotalDrawdownPercent: 18,
  },
  balanced: {
    id: 'balanced',
    label: '标准狙击 · V2原版',
    shortLabel: '平衡',
    tagline: '单笔4.5%风险 · 热力≤12% · 最多3仓 · 6×–8×逐仓 · 连亏2笔自动降2%冷却 · TP1落袋转BE+',
    description:
      '动量狙击标准档（V2 实盘原版参数）：Top-60 三周期 4H=1H=15m A+ 雷达 + 6 点深度/卖墙/BTC 盘口过滤 + 结构防插针止损（≥1.5% / 强平≥3.5×SL）+ TP1(+1.28R) 落袋 45% 转 BE+ → Shelf2 锁 TP1 → TP2(+3.18R) 奔跑。',
    targetRiskPct: 4.5,
    maxRiskPct: 5.5,
    maxHeatPct: 12.0,
    maxPositions: 3,
    cooldownRiskPct: 2.0,
    cooldownMaxRiskPct: 2.2,
    cooldownHeatPct: 4.4,
    cooldownMaxPositions: 2,
    minLeverage: 6,
    maxLeverage: 8,
    maxPositionNotionalMult: 4.0,
    cooldownPositionNotionalMult: 2.5,
    maxPortfolioNotionalMult: 8.0,
    cooldownPortfolioNotionalMult: 4.0,
    maxMarginUsagePct: 75,
    minSlPct: 2.0,
    maxSlPct: 3.5,
    minTp1Pct: 1.5,
    minLiqToSlRatio: 3.5,
    minNetRr: 2.1,
    cooldownMinNetRr: 2.0,
    tp1R: 1.28,
    tp1Weight: 0.45,
    tp2R: 3.18,
    bePlusBufferPct: 0.15,
    minVol24hM: 80,
    minEff1h: 0.48,
    minAtr1hPct: 1.25,
    maxAtr1hPct: 4.8,
    maxDistEma9Pct: 1.0,
    maxDailyLossPercent: 12,
    maxTotalDrawdownPercent: 25,
  },
  aggressive: {
    id: 'aggressive',
    label: '疾速狙击 · 5.5%风控',
    shortLabel: '进取',
    tagline: '单笔5.5%风险 · 热力≤15% · 最多3仓 · 6×–10×逐仓(强平≥3.0×SL) · 连亏2笔降2%冷却',
    description:
      '动量狙击疾速档（v2.0）：在严格保留 V2 A+ 选币、6 点盘口过滤、防插针止损与连亏 2 笔强制降档冷却的前提下，将单笔目标风险提至 5.5%（热力上限 15%），加速小资金复利爆发。',
    targetRiskPct: 5.5,
    maxRiskPct: 6.5,
    maxHeatPct: 15.0,
    maxPositions: 3,
    cooldownRiskPct: 2.0,
    cooldownMaxRiskPct: 2.2,
    cooldownHeatPct: 4.4,
    cooldownMaxPositions: 2,
    minLeverage: 6,
    maxLeverage: 10,
    maxPositionNotionalMult: 4.5,
    cooldownPositionNotionalMult: 2.5,
    maxPortfolioNotionalMult: 9.5,
    cooldownPortfolioNotionalMult: 4.0,
    maxMarginUsagePct: 80,
    minSlPct: 2.0,
    maxSlPct: 3.5,
    minTp1Pct: 1.5,
    minLiqToSlRatio: 3.0,
    minNetRr: 2.1,
    cooldownMinNetRr: 2.0,
    tp1R: 1.28,
    tp1Weight: 0.45,
    tp2R: 3.18,
    bePlusBufferPct: 0.15,
    minVol24hM: 80,
    minEff1h: 0.48,
    minAtr1hPct: 1.25,
    maxAtr1hPct: 4.8,
    maxDistEma9Pct: 1.0,
    maxDailyLossPercent: 15,
    maxTotalDrawdownPercent: 30,
  },
};

export function momentumSniperProfileFor(
  profile?: TraderRiskProfileId | string | null,
): MomentumSniperProfileSpec {
  if (isManagedRiskProfileId(profile)) {
    return MOMENTUM_SNIPER_PROFILES[profile];
  }
  return MOMENTUM_SNIPER_PROFILES[DEFAULT_MOMENTUM_SNIPER_PROFILE];
}

export function inferMomentumSniperProfile(
  config?: StrategyConfig | null,
): ManagedRiskProfileId {
  if (config && isManagedRiskProfileId(config.managedRiskProfile)) {
    return config.managedRiskProfile;
  }
  const r = config?.riskControl?.riskPerTradePercent;
  if (typeof r === 'number' && Number.isFinite(r)) {
    if (r <= 2.6) return 'conservative';
    if (r >= 6.0) return 'aggressive';
  }
  return DEFAULT_MOMENTUM_SNIPER_PROFILE;
}

export function buildMomentumSniperDefaultConfig(
  profile: ManagedRiskProfileId = DEFAULT_MOMENTUM_SNIPER_PROFILE,
): StrategyConfig {
  const spec = momentumSniperProfileFor(profile);
  return StrategyConfigSchema.parse({
    name: `${MOMENTUM_SNIPER_BRAND_NAME}（${spec.label}）· ${MOMENTUM_SNIPER_ENGINE_VERSION}`,
    description:
      `三周期 A+ 动量狙击（${MOMENTUM_SNIPER_ENGINE_VERSION}：Top-60 4H=1H=15m 顺势雷达 + 6 点深度/卖墙/BTC 盘口过滤 + 逐仓结构止损 + TP1 45% 落袋转 BE+ / Shelf2 锁 TP1 / TP2 奔跑 · 默认 0 Token）`,
    tradingMode: spec.id === 'conservative' ? 'conservative' : 'aggressive',
    sniperAiConfirm: {
      enabled: true,
      timeoutSeconds: 90,
      fallbackOnError: 'reject',
    },
    managedRiskProfile: spec.id,
    coinSource: {
      sourceType: 'coinpool',
      staticCoins: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
      useCoinPool: true,
      useOITop: false,
      coinPoolLimit: 60,
      coinPoolRank: 'quote_volume',
      minQuoteVolume24h: spec.minVol24hM * 1_000_000,
      excludeStablecoins: true,
      minOpenInterestUsd: 0,
      oiTopLimit: 10,
      oiTopWindowHours: 4,
      minScore: 0,
    },
    riskControl: {
      maxPositions: spec.maxPositions,
      btcEthMaxLeverage: spec.maxLeverage,
      altcoinMaxLeverage: spec.maxLeverage,
      defaultLeverage: spec.minLeverage,
      btcEthMaxPositionValueRatio: spec.maxPositionNotionalMult,
      altcoinMaxPositionValueRatio: spec.maxPositionNotionalMult,
      maxMarginUsage: spec.maxMarginUsagePct,
      minPositionSize: 5,
      // 动量狙击自身 auditor 已按最坏双边 Taker + 滑点硬验 >=2.1:1 净 R:R，RiskEngine 留 1.5 兜底防取整尾差误拒
      minRiskRewardRatio: 1.5,
      minConfidence: 0,
      riskPerTradePercent: spec.maxRiskPct,
      marginBasedLimit: false,
      requireStopLoss: true,
      requireTakeProfit: true,
      marginMode: 'isolated',
      priceProtectOnStop: false,
      fallbackStopLossPercent: 2.2,
      fallbackTakeProfitPercent: 7.0,
      minStopLossFeeMultiple: 3,
      // 严格关闭通用保本与通用回撤守卫，防止在 TP1 落袋前过早挪保本破坏 V2 的 TP1-First + Shelf2 节奏
      breakevenTriggerPercent: 0,
      trailingStopPercent: 0,
      pendingEntryTimeoutMinutes: 30,
      fallbackRoundTripFeeRate: 0.001,
    },
    drawdownGuard: {
      enabled: false,
    },
    throttle: {
      minHoldMinutes: 0,
      reentryCooldownMinutes: 45,
      maxEntriesPerCycle: 2,
      maxEntriesPerHour: 6,
    },
    circuitBreaker: {
      maxDailyLossPercent: spec.maxDailyLossPercent,
      maxTotalDrawdownPercent: spec.maxTotalDrawdownPercent,
      safeModeAfterFailures: 3,
    },
  });
}

/** 读取动量狙击是否启用可选 AI 指挥官终审（缺省恒为 false，确保默认 0 Token 纯算法狙击）。 */
export function isSniperAiConfirmEnabled(
  config?: Pick<StrategyConfig, 'sniperAiConfirm'> | null,
): boolean {
  return config?.sniperAiConfirm?.enabled === true;
}

/** 将可选 AI 指挥官终审开关合并写入动量狙击配置（纯函数）。 */
export function applySniperAiConfirmConfig(
  config: StrategyConfig,
  patch: SniperAiConfirmInput,
): StrategyConfig {
  const prev: SniperAiConfirmConfig = config.sniperAiConfirm ?? {
    enabled: true,
    timeoutSeconds: 240,
    fallbackOnError: 'reject',
  };
  const next: SniperAiConfirmConfig = SniperAiConfirmConfigSchema.parse({
    enabled: patch.enabled ?? prev.enabled,
    timeoutSeconds: patch.timeoutSeconds ?? prev.timeoutSeconds,
    fallbackOnError: patch.fallbackOnError ?? prev.fallbackOnError,
  });
  return {
    ...config,
    sniperAiConfirm: next,
  };
}

/** 将指定风险档位应用到动量狙击配置（保留熔断高水位重置点与可选 AI 指挥官终审开关）。 */
export function applyMomentumSniperRiskProfile(
  config: StrategyConfig,
  profile: ManagedRiskProfileId,
): StrategyConfig {
  const base = buildMomentumSniperDefaultConfig(profile);
  return {
    ...base,
    ...(config.sniperAiConfirm !== undefined ? { sniperAiConfirm: config.sniperAiConfirm } : {}),
    circuitBreaker: {
      ...base.circuitBreaker,
      ...(config.circuitBreaker.watermarkResetAt !== undefined
        ? { watermarkResetAt: config.circuitBreaker.watermarkResetAt }
        : {}),
    },
  };
}

/** 将任意已落库的动量狙击配置钳制到所属档位安全边界之内。 */
export function clampMomentumSniperConfig(config: StrategyConfig): StrategyConfig {
  const resolvedProfile = inferMomentumSniperProfile(config);
  return applyMomentumSniperRiskProfile(config, resolvedProfile);
}

/**
 * Style presets mirroring the three trading modes. These only seed the
 * *prompt* sections and a few numeric knobs — the user is free to edit
 * everything afterwards.
 */
export interface StrategyPreset {
  id: string;
  label: string;
  summary: string;
  tradingMode: TradingMode;
  patch: Partial<StrategyConfigInput>;
}

export const STRATEGY_PRESETS: StrategyPreset[] = [
  {
    id: 'conservative',
    label: '稳健',
    summary: '多重信号确认、低杠杆、宽止损、少交易。',
    tradingMode: 'conservative',
    patch: {
      tradingMode: 'conservative',
      coinSource: {
        sourceType: 'mixed',
        staticCoins: ['BTCUSDT', 'ETHUSDT'],
        useCoinPool: true,
        useOITop: true,
        coinPoolLimit: 15,
        coinPoolRank: 'quote_volume',
        minQuoteVolume24h: 100_000_000,
        minOpenInterestUsd: 10_000_000,
        oiTopLimit: 8,
        oiTopWindowHours: 4,
      },
      riskControl: {
        maxPositions: 2,
        btcEthMaxLeverage: 3,
        altcoinMaxLeverage: 3,
        defaultLeverage: 2,
        btcEthMaxPositionValueRatio: 3,
        altcoinMaxPositionValueRatio: 0.5,
        maxMarginUsage: 50,
        minPositionSize: 50,
        minRiskRewardRatio: 3,
        minConfidence: 80,
        requireStopLoss: true,
        requireTakeProfit: true,
        fallbackStopLossPercent: 2.5,
        fallbackTakeProfitPercent: 7.5,
        minStopLossFeeMultiple: 3,
        fallbackRoundTripFeeRate: 0.001,
        /*
         * ⚠️ **这一行是一段真实生效的保护动作，不要再删它。**
         *
         * 它曾经被删过一次，理由是"模板声明了 8、而 schema 默认是 0，所以声明不生效"
         * —— **那条理由是假的，已实测推翻**（`t50` 审查抓出、队长复核）：
         *
         * ```
         *   StrategyConfigSchema.parse({ riskControl: { breakevenTriggerPercent: 8 } })
         *     .riskControl.breakevenTriggerPercent   → 8     ← 真的解析出来了，没被丢掉
         * ```
         *
         * 两个事实叠在一起才看清它：
         *   · 它写在 `patch.riskControl` **内**（层级正确），所以 zod 不会 strip 它；
         *   · 运行时**真的读它**：`autoTrader.ts` 的 `applyBreakevenGuard()` 取
         *     `activeConfig.riskControl.breakevenTriggerPercent`，`if (!(threshold > 0)) return 0;`
         *     ⇒ 8 让这条守卫**在工作**（浮盈 8% 把止损移到成本价）。
         *
         * ## 「模板声明值 ≠ schema 默认值」是 patch 的正常形态，不是缺陷
         *
         * 整套预设里**绝大多数**声明字段都如此（实测 129 个声明字段里，
         * 与 schema 默认值不同的有 82 个）—— 预设的意义本来就是"在默认值之上做选择"。
         * 判据应当是**声明值解析后逐字保留**，而不是"不许与默认值不同"。
         *
         * ⚠️ **改这个值之前先读 `strategyPresets.test.ts` 里那条行为级用例**
         * （它断言 `resolvePreset('conservative').riskControl.breakevenTriggerPercent === 8`）：
         * 那条用例就是为这次误删加的，删值会让它当场变红。
         */
        breakevenTriggerPercent: 8,
      },
      throttle: {
        minHoldMinutes: 30,
        reentryCooldownMinutes: 60,
        maxEntriesPerCycle: 1,
        maxEntriesPerHour: 2,
      },
      promptSections: {
        roleDefinition:
          '你是一名管理真实账户的稳健型加密货币合约交易员。保住本金是你的首要目标；错过一笔交易永远好过做错一笔交易。',
        tradingFrequency:
          '有选择地交易。连续多个周期不产生任何订单是完全正常且正确的。只在多重信号共振的高置信度机会上出手。',
        entryStandards:
          '入场前至少需要三个相互独立的确认（例如：多周期趋势一致、动能同向、持仓量与资金费支持）。拒绝"有可能"的机会，只接受"显而易见"的机会。',
        decisionProcess:
          '1) 先判断高周期趋势。2) 再看低周期结构与动能。3) 用持仓量和资金费做确认。4) 核验盈亏比至少达到 3:1。5) 按"止损被扫掉只损失不超过账户权益 1%"来确定仓位大小。6) 明确写出这笔交易的失效位。',
      },
      customPrompt:
        '绝不向亏损的仓位加仓。除非 1 小时与 15 分钟周期同时确认反转，否则绝不逆着 4 小时趋势开仓。',
    },
  },
  {
    id: 'aggressive',
    label: '进取',
    summary: '趋势突破、更高杠杆容忍度、更大仓位规模。',
    tradingMode: 'aggressive',
    patch: {
      tradingMode: 'aggressive',
      coinSource: {
        sourceType: 'mixed',
        staticCoins: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
        useCoinPool: true,
        useOITop: true,
        coinPoolLimit: 30,
        coinPoolRank: 'gainers',
        minQuoteVolume24h: 30_000_000,
        minOpenInterestUsd: 5_000_000,
        oiTopLimit: 15,
        oiTopWindowHours: 2,
      },
      riskControl: {
        maxPositions: 5,
        btcEthMaxLeverage: 10,
        altcoinMaxLeverage: 7,
        defaultLeverage: 5,
        btcEthMaxPositionValueRatio: 8,
        altcoinMaxPositionValueRatio: 2,
        maxMarginUsage: 80,
        minPositionSize: 50,
        minRiskRewardRatio: 2,
        minConfidence: 70,
        requireStopLoss: true,
        requireTakeProfit: true,
        fallbackStopLossPercent: 3,
        fallbackTakeProfitPercent: 8,
        minStopLossFeeMultiple: 3,
        fallbackRoundTripFeeRate: 0.001,
      },
      throttle: {
        minHoldMinutes: 5,
        reentryCooldownMinutes: 10,
        maxEntriesPerCycle: 3,
        maxEntriesPerHour: 10,
      },
      promptSections: {
        roleDefinition:
          '你是一名激进的加密货币永续合约动能交易员。你捕捉突破后的延续与波动扩张，接受较低的胜率，依靠不对称的盈亏比获利。',
        tradingFrequency:
          '保持活跃。每个周期扫描整个候选池，只要出现合格机会就拿下其中最优秀的一到三个。',
        entryStandards:
          '在放量且持仓量上升的整理区间被有效突破时入场。优先选择相对 BTC 走强的标的。不要追一根已经偏离突破位超过 3% 的K线。',
        decisionProcess:
          '1) 按相对强度与动能给候选标的排序。2) 找出清晰且紧凑的突破位。3) 用成交量与持仓量扩张做确认。4) 在被突破结构的另一侧精确设置止损。5) 目标至少是止损距离的 2 倍。',
      },
      customPrompt:
        '快速止损——突破失败即视为失效。让盈利单奔跑至目标位，不要过早止盈。',
    },
  },
  {
    id: 'scalping',
    label: '短线',
    summary: '短线动能、紧贴的目标位、快速换手。',
    tradingMode: 'scalping',
    patch: {
      tradingMode: 'scalping',
      coinSource: {
        sourceType: 'mixed',
        staticCoins: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
        useCoinPool: true,
        useOITop: false,
        coinPoolLimit: 25,
        coinPoolRank: 'volatility',
        minQuoteVolume24h: 50_000_000,
        minOpenInterestUsd: 5_000_000,
        oiTopLimit: 4,
        oiTopWindowHours: 1,
      },
      indicators: {
        kline: { primaryTimeframe: '1m', selectedTimeframes: ['1m', '5m', '15m'], primaryCount: 60 },
        enableEma: true,
        emaPeriods: [9, 21],
        enableMacd: true,
        macdFast: 12,
        macdSlow: 26,
        macdSignal: 9,
        enableRsi: true,
        rsiPeriods: [7],
        enableAtr: true,
        atrPeriods: [14],
        enableVolume: true,
        enableOi: true,
        enableFundingRate: true,
        enableQuantData: true,
        enableOiRanking: false,
      },
      riskControl: {
        maxPositions: 3,
        btcEthMaxLeverage: 20,
        altcoinMaxLeverage: 10,
        defaultLeverage: 10,
        btcEthMaxPositionValueRatio: 10,
        altcoinMaxPositionValueRatio: 3,
        maxMarginUsage: 70,
        minPositionSize: 50,
        minRiskRewardRatio: 1.2,
        minConfidence: 65,
        requireStopLoss: true,
        requireTakeProfit: true,
        fallbackStopLossPercent: 0.6,
        fallbackTakeProfitPercent: 1.2,
        minStopLossFeeMultiple: 3,
        fallbackRoundTripFeeRate: 0.001,
      },
      drawdownGuard: { enabled: true, activationPercent: 0.4, givebackRatio: 0.4 },
      throttle: {
        minHoldMinutes: 1,
        reentryCooldownMinutes: 3,
        maxEntriesPerCycle: 3,
        maxEntriesPerHour: 20,
      },
      promptSections: {
        roleDefinition:
          '你是一名加密货币永续合约的高频短线交易员。你交易订单流动能的短促爆发，持仓以分钟计而非小时计。',
        tradingFrequency:
          '要非常活跃。每个周期都重新评估，抓住当下最干净的短线动能机会。',
        entryStandards:
          '只在即时动能中入场：最新几根 1 分钟K线的高点/低点被刷新，且有主动买卖流支持。止损紧贴结构位。任何在一两根K线内没有触发的想法都应放弃。',
        decisionProcess:
          '1) 读 1 分钟微观结构与 5 分钟趋势。2) 定位最近的波段高低点。3) 在突破时结合订单流确认入场。4) 把止损放在波段另一侧。5) 目标为最近的流动性区域，快速止盈。',
      },
      customPrompt:
        '激进地保护利润——一笔已经赚到钱的短线单又变成亏损单是最糟糕的结果。除非有充分理由，绝不在资金费结算时刻前后持仓。',
    },
  },
];

/* -------------------------------------------------------------------------- */
/*  预设的解析（"套上预设"到底得到哪一份配置）                                    */
/* -------------------------------------------------------------------------- */

/**
 * 把一份预设**解析成完整配置**：以 schema 默认值为底，再叠该预设的 `patch`。
 *
 * ## ⚠️ 为什么必须是「先重置、再叠 patch」，而不是「叠在当前配置上」
 *
 * 控制台原来那版是后者（`web/src/lib/strategy.ts` 的 `applyPreset`：拿**当前草稿**
 * 当底、用 `{ ...current, ...patch }` 合并）。后果是**未在 `patch` 里出现的字段
 * 一律继承上一份配置**，而三套预设声明的字段集合**并不相同**：
 *
 * | 字段 | conservative | aggressive | scalping |
 * |---|---|---|---|
 * | `indicators` | — | — | ✅ |
 * | `drawdownGuard` | — | — | ✅ |
 * | `breakevenTriggerPercent` | ✅（8） | — | — |
 *
 * 于是「短线 → 稳健」之后，用户拿到的是**稳健的提示词 + 短线的指标与回撤守卫**
 * （`drawdownGuard.activationPercent = 0.4%`，而保守档的 schema 默认是 `1.5%`）。
 * 三处证据都指向同一个判断：
 *   · 提示词里写进了「交易模式：conservative」（`strategy/prompt.ts:2537`）；
 *   · 徽章写着「预设：稳健」（`StrategyEditorPage.tsx` 的 `presetById(state.presetId)`）；
 *   · 而 `drawdownGuard` 与 `indicators` 是短线那一套。
 * **界面在三个地方说了同一件事的三分之一，而参数是第四件事。**
 *
 * ## 为什么"保留用户已改的字段"不是这里要的语义
 *
 * 预设（preset）在用户语言里是「模板」—— 它的含义是"照这一套来"。
 * 而"在现有配置上叠加几项"是另一种操作，它的正确名字是"合并"，且**必须逐项
 * 让用户确认改了哪些**。把两者混成一个下拉框，就是本缺陷的来源。
 * 所以这里把"套模板"的定义收窄成**可判定**的那一种：
 *   `resolvePreset(p).<任意键>` 恒等于 `p.patch` 里声明且有值的那一项，
 *   其余恒等于 schema 默认值。**与传入什么无关 —— 这个函数根本不接受"当前配置"。**
 *
 * ## 与"保留用户手改"的关系（诚实说明）
 *
 * 套预设会丢弃用户在这份草稿上的手改。控制台因此把应用预设做成**显式动作**，
 * 并在提示里说清"应用了哪些字段"（见 `StrategyEditorPage.tsx` 的
 * `applyPresetToDraft`）。这比"静默保留一半"要好 —— 后者得到的状态
 * 用户和系统都描述不出来。
 *
 * `unknown` 入参而不是 `StrategyPreset`：控制台从 `<select>` 只拿得到 id，
 * 这一层不该逼调用方先自己 `find`（那是同一个查找的三份实现）。
 */
export function resolvePreset(preset: StrategyPreset | string): StrategyConfig {
  const found =
    typeof preset === 'string' ? STRATEGY_PRESETS.find((p) => p.id === preset) : preset;
  /*
   * 找不到就抛，不回落。回落成"默认配置"会让一个拼错的/已删除的预设 id
   * **静默地变成一套合法但完全不同的参数** —— 而调用方以为自己套上了预设。
   */
  if (!found) throw new Error(`未知的策略预设：${String(preset)}`);
  const resolved = StrategyConfigSchema.parse(found.patch);
  /*
   * ⚠️ **自证**：`parse` 只接受 `unknown`，所以"patch 里写了但 schema 没有"的键
   * 会被 zod **静默丢掉**（`configSchemaGuard.test.ts` 记的就是这一族）。
   * 「声明即生效」是这三套模板的验收标准，所以这里把丢弃变成**当场可见的失败** ——
   * 一条永远不会被发现的静默丢弃，与"模板说了却不生效"是同一件事。
   *
   * ⚠️ **只在真的做了这个动作时才检查**：`resolvePreset` 是 `presetOfConfig`
   * 的内层循环（每份预设一次），所以这段必须保持 O(1) 的字段遍历。
   */
  for (const section of Object.keys(found.patch) as Array<keyof StrategyConfig>) {
    const claimed = found.patch[section];
    if (typeof claimed !== 'object' || claimed === null || Array.isArray(claimed)) continue;
    const actual = resolved[section] as unknown;
    if (typeof actual !== 'object' || actual === null) continue;
    /*
     * 两侧都收窄成 `Record<string, unknown>` 再取键：`patch` 的分区类型是
     * 各分区 `Input` 的联合（没有索引签名），直接 `claimed[field]` 过不了 TS
     * —— 而这里要的正是"**按名字**看这个键在不在"，与类型无关。
     */
    const claimedFields = claimed as Record<string, unknown>;
    const actualFields = actual as Record<string, unknown>;
    for (const field of Object.keys(claimedFields)) {
      if (claimedFields[field] === undefined) continue;
      if (!(field in actualFields)) {
        throw new Error(
          `预设 ${found.id} 的 patch.${String(section)}.${field} 不在 schema 里 —— ` +
            'zod 会静默丢弃它，于是模板声明了一个不会生效的值',
        );
      }
    }
  }
  return resolved;
}

/**
 * 「还等于哪份预设」的判据**不看**的两个键。
 *
 * ## 为什么必须排除它们（一次真实的"界面说假话"）
 *
 * 它们**不属于模板**：三套预设的 `patch` 里都**没有** `name` / `description`
 * （实测：`'name' in preset.patch === false` ×3）。它们是**用户给这条策略起的名字**。
 *
 * 而配置里那个 `name` 会被**保存路径写成用户名**：
 *   · 编辑器保存：`config: { ...validation.config, name: state.name.trim(), … }`；
 *   · 列表页"从预设新建"：`config.name = name ?? preset.label`（默认就是中文 `稳健/进取/短线`）。
 *
 * 于是把 `name` 纳入比较会出现这个荒谬结果：
 * ```
 *   resolvePreset('conservative')          → name = 'Default strategy'
 *   用户从列表页"从稳健新建"           → config.name = '稳健'
 *   参数逐字等于 conservative，但 name 不同 → presetOfConfig 返回 null
 * ```
 * ⇒ **任何经界面创建/保存的策略，参数明明就是那份模板，徽章却永不出现**，
 * 反而恒显示「已偏离预设」。**这正是本批要消灭的"界面说假话"本身。**
 *
 * 判据只比**模板真正声明过的字段**（参数分区），这才是"这套参数还是不是那套模板"
 * 该回答的问题。用户改名字 = 给策略命名，**不是**把它改成了另一套参数。
 */
export const PRESET_IDENTITY_EXCLUDED_KEYS = ['name', 'description'] as const;

/**
 * 这份配置**是不是就等于**该预设的定义（逐分区深度相等，**排除 name/description**）。
 *
 * ## 为什么需要它：`presetId` 是一个会过期的标签
 *
 * `strategies.preset_id` 只回答"这条策略是**从哪份模板克隆来的**"，它**不随配置改动更新**：
 *   · `PATCH /api/strategies/:id` 只收 `name` / `description` / `config`
 *     （`api/server.ts:1662-1667`）—— `presetId` 传了也会被丢掉；
 *   · 所以用户"套稳健 → 手改两个字段 → 保存"之后，库里 `preset_id` 仍是
 *     `conservative`，而配置已经**不等于** conservative 的定义。
 * 界面上那颗「预设：稳健」徽章于是变成一句**假事实**（列表页的那一行
 * 「稳健 | 短线 | 10×」就是这么来的）。
 *
 * 判据必须落在**配置本身**上，而不是落在那个字段上：本函数是"还能不能这样称呼它"
 * 的唯一实现，任何显示 `presetId` 的地方都应当先过它。
 *
 * ⚠️ 比较用 `JSON.stringify` 而不是逐字段 `===`：配置里有数组与嵌套对象
 * （`selectedTimeframes`、`staticCoins`、`kline`…），逐字段写会漏掉嵌套，
 * 而"漏掉的那一块不参与比较"正是本函数要消灭的失效模式。
 * 键的**顺序**在两边都来自 zod 的解析结果，所以同样的值一定得到同样的字符串。
 */
export function presetOfConfig(
  config: StrategyConfig,
  presets: readonly StrategyPreset[] = STRATEGY_PRESETS,
): StrategyPreset | null {
  const compared = STRATEGY_CONFIG_KEYS.filter(
    (key) => !(PRESET_IDENTITY_EXCLUDED_KEYS as readonly string[]).includes(key),
  );
  for (const preset of presets) {
    const canonical = resolvePreset(preset);
    if (compared.every((key) => JSON.stringify(canonical[key]) === JSON.stringify(config[key]))) {
      return preset;
    }
  }
  return null;
}
