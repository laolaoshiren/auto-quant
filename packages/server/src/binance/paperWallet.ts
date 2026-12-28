import type { AccountState } from './account.js';

/**
 * 模拟盘的本地钱包 —— **不需要任何真实交易所账户**。
 *
 * ## 为什么需要它（用户 2026-10-27 的需求）
 *
 * 用户原话：
 * > 「创建模拟盘的时候，不应该只需要绑定钱包。还有，模拟盘不应该根据真实钱包的
 * >  余额，而应该可以自定义模拟盘的余额。也就是说，无需真实账户就能开启模拟盘机器人。」
 *
 * 在这之前，模拟盘（`dryRun=true`）只模拟了**下单**：`BinanceBroker` 的
 * `placeOrder` / `placeAlgoOrder` 都有 `if (this.dryRun)` 分支，不碰交易所。
 * 但**账户状态没有模拟** —— `getAccountState()` 直接走 `fetchAccountState(rest)`，
 * 也就是一次**真实的、签名的** `/fapi/v3/account` 请求。后果：
 *
 *   1. 没有真实 API Key → 连模拟盘都起不来（启动预检要求 `requireCredentials`）；
 *   2. 就算填了 Key，模拟盘看到的也是**真金白银的余额**，而它下的单在交易所
 *      根本不存在 —— 于是「可用余额」「保证金占用」这些数字与本地台账**永远对不上**。
 *
 * ## 这个模块的边界（诚实说明）
 *
 * 它**只**替代 `getAccountState()` 这一个读数。下单、持仓、挂单的模拟仍在
 * `BinanceBroker` 里（`simulateStandard` / `simulateAlgo`），本模块不重复那套逻辑。
 *
 * 因为 `getAccountState()` 是纯读数（无副作用、不参与撮合），把它换成一次本地
 * 计算**不会**让任何风控判断失效：风控读的是 `equity` / `availableBalance`，
 * 而这两个值现在由本地台账推出，比「查一个与本地仓位无关的真实账户」**更自洽**。
 *
 * ## 余额怎么算
 *
 * ```
 *   walletBalance    = 初始余额 + 已实现净盈亏（含手续费、资金费）
 *   unrealizedPnl    = Σ 各持仓浮盈（由调用方按标记价算好传入）
 *   equity           = walletBalance + unrealizedPnl
 *   marginUsed       = Σ 各持仓已用保证金
 *   availableBalance = equity − marginUsed
 * ```
 *
 * ⚠️ **不用固定百分比或随机数**：每个数字都来自本地台账，能事后逐笔核对 ——
 * 与仓库里「账是可核对的」那条口径一致。
 */
export interface PaperWalletSnapshotInput {
  /** 起始余额（操作员在创建机器人时填的那个数）。 */
  startingBalance: number;
  /** 已实现净盈亏累计（毛盈亏 − 手续费 − 资金费），由台账算出。 */
  realizedPnl: number;
  /** 当前所有持仓的未实现盈亏合计。 */
  unrealizedPnl: number;
  /** 当前所有持仓占用的保证金合计。 */
  marginUsed: number;
  /**
   * 模拟盘当前仍处于 `open` 状态的持仓自开仓以来已结算、尚未随平仓落入 `trades` 的累计资金费
   *（交易所口径：收入为正、支出为负；缺省 0，存量调用行为逐字节不变）。
   */
  accruedFunding?: number;
}

/**
 * 把本地台账的数字折算成一个 `AccountState`。
 *
 * 纯函数：同样的输入永远得到同样的输出，便于测试与回放。
 */
export function paperAccountState(input: PaperWalletSnapshotInput): AccountState {
  const startingBalance = finite(input.startingBalance);
  const realizedPnl = finite(input.realizedPnl);
  const accruedFunding = finite(input.accruedFunding ?? 0);
  const unrealizedPnl = finite(input.unrealizedPnl);
  const marginUsed = finite(input.marginUsed);

  const walletBalance = startingBalance + realizedPnl + accruedFunding;
  const equity = walletBalance + unrealizedPnl;

  return {
    equity,
    walletBalance,
    /*
     * 可用余额不允许为负 —— 交易所的 availableBalance 在穿仓时也是 0 而不是负数
     * （负数会让「仓位预算」这类计算得出一个荒谬的可用额度）。
     */
    availableBalance: Math.max(0, equity - marginUsed),
    unrealizedPnl,
    marginUsed,
    /* 模拟盘没有「挂单占用保证金」这一层（挂单在 `BinanceBroker` 里是立即成交的）。 */
    openOrderMargin: 0,
  };
}

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/* -------------------------------------------------------------------------- */
/*  持仓折算：浮盈 + 保证金占用                                                */
/* -------------------------------------------------------------------------- */

/**
 * 持仓行的**最小形状** —— 只取算浮盈与保证金占用需要的字段。
 *
 * `side` 是**数据库原值**：`positions.side` 存的是小写 `'long' | 'short'`
 * （`autoTrader` 写 `isLong ? 'long' : 'short'`，`repositories.ts` 也按小写读）。
 * 所以这里用 `string` 收仓储行，而**方向判断只认小写** —— 见下方注释。
 */
export interface PaperPositionRow {
  symbol: string;
  side: string;
  quantity: number;
  entry_price: number;
  margin_used: number;
}

/**
 * 把持仓按标记价折算成「浮盈合计 + 保证金占用合计」。
 *
 * ## 为什么抽成一个纯函数（2026-11-09）
 *
 * 这段循环原先在 `manager.paperAccountStateOf()` 与 `api/server.ts` 的
 * `readAccountBestEffort()` 里**各写了一份**。两份本该只差"标记价从哪来"，
 * 但其中一份把方向判断写成了大写 `'LONG'` —— 于是模拟盘多头浮盈符号恒反，
 * 而控制台（另一份，小写）与机器人决策（manager 那份）看到的余额互相矛盾。
 *
 * 抽出来之后：**符号判断只有一处**，测试直接钉在这一处。
 *
 * ## ⚠️ 方向判断必须是小写 `'long'`
 *
 * 写成 `'LONG'` 不会报错、不会崩溃，只会**静默地让每个多头按空头公式算**：
 * 多头浮盈时 equity 被低估（可能误触熔断），多头浮亏时 equity 被高估
 * （掩盖回撤）。库里存的就是小写 —— 这是 2026-11-09 实际修掉的一个 BUG，
 * 不是假设。
 *
 * ## 拿不到标记价时
 *
 * 浮盈按 0 计 —— 宁可少算，也不凭空造一个价格。调用方在机器人还没跑起来时
 * 拿不到行情，那种情况下"少算浮盈"远好过"编一个数"。
 */
export function paperPositionTotals(
  positions: readonly PaperPositionRow[],
  marks: ReadonlyMap<string, number>,
): { unrealizedPnl: number; marginUsed: number } {
  let unrealizedPnl = 0;
  let marginUsed = 0;

  for (const position of positions) {
    marginUsed += finite(position.margin_used);

    const mark = marks.get(position.symbol);
    /* 过滤 0/负数/NaN 标记价，避免无效标记价算出 -100% 假亏损。 */
    if (typeof mark !== 'number' || !Number.isFinite(mark) || mark <= 0) continue;

    const diff =
      position.side === 'long'
        ? (mark - position.entry_price) * position.quantity
        : (position.entry_price - mark) * position.quantity;
    /* 脏行（NaN / 缺字段）不参与合计，但不能让整个读数变成 NaN。 */
    if (Number.isFinite(diff)) unrealizedPnl += diff;
  }

  return { unrealizedPnl, marginUsed };
}


/**
 * 校验操作员填的起始余额。
 *
 * 返回 `null` 表示合法，否则返回面向操作员的中文原因。
 *
 * 上限 10 亿是刻意的：一个手滑多按几个 0 的余额会让后续所有「收益率」变成一个
 * 无限接近 0 的百分比，而界面上看不出任何异常 —— 那种错误只有上限能拦住。
 */
export function validateStartingBalance(value: number): string | null {
  if (!Number.isFinite(value)) return '起始余额必须是一个数字。';
  if (value <= 0) return '起始余额必须大于 0。';
  if (value < 10) return '起始余额太小（至少 10 USDT）—— 低于这个数任何仓位都会被最小下单量拒绝。';
  if (value > 1_000_000_000) return '起始余额过大（上限 10 亿）。';
  return null;
}

/* -------------------------------------------------------------------------- */
/*  M1.4：模拟盘 8 小时资金费估算（与交易所口径一致：支出为负、收入为正）            */
/* -------------------------------------------------------------------------- */

const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;

/**
 * 统计 `(openedAtMs, closedAtMs]` 区间内跨越了多少个永续合约 8 小时整点结算点
 *（UTC 00:00 / 08:00 / 16:00）。
 */
export function countFundingSettlements(openedAtMs: number, closedAtMs: number): number {
  if (!Number.isFinite(openedAtMs) || !Number.isFinite(closedAtMs)) return 0;
  if (closedAtMs <= openedAtMs) return 0;
  return Math.max(0, Math.floor(closedAtMs / EIGHT_HOURS_MS) - Math.floor(openedAtMs / EIGHT_HOURS_MS));
}

/**
 * 估算模拟盘单笔持仓生命周期内的资金费（交易所口径：支出为负、收入为正，与 `netPnlOf` 一致）。
 *
 * - 资金费率 > 0 时：多头付空头（多头为负、空头为正）；
 * - 资金费率 < 0 时：空头付多头（多头为正、空头为负）；
 * - 未跨过任何 8 小时整点结算点时为 0。
 */
export function estimatePaperFundingFee(input: {
  side: 'long' | 'short';
  notional: number;
  fundingRate: number;
  openedAt: string;
  closedAt: string;
}): number {
  if (!Number.isFinite(input.notional) || input.notional <= 0) return 0;
  if (!Number.isFinite(input.fundingRate) || input.fundingRate === 0) return 0;
  const openedMs = Date.parse(input.openedAt);
  const closedMs = Date.parse(input.closedAt);
  const settlements = countFundingSettlements(openedMs, closedMs);
  if (settlements <= 0) return 0;
  const sign = input.side === 'long' ? -1 : 1;
  return sign * input.notional * input.fundingRate * settlements;
}

export interface PaperFundingHistoryPoint {
  fundingTime: number;
  fundingRate: number;
}

/**
 * 按交易所真实历史资金费结算流水汇总模拟盘单笔持仓的资金费
 * （自动精确兼容 1h / 2h / 4h / 8h 动态结算频率；交易所口径：支出为负、收入为正）。
 *
 * - 严格按 `(openedAtMs, closedAtMs]` 左开右闭窗口过滤，与交易所真实结算归属一致；
 * - 按秒级时间戳去重，避免分页/边界重叠导致的重复计费；
 * - 资金费率 > 0：多头付（负）、空头收（正）；资金费率 < 0：多头收（正）、空头付（负）。
 */
export function sumActualPaperFundingFee(input: {
  side: 'long' | 'short';
  notional: number;
  openedAt: string;
  closedAt: string;
  history: readonly PaperFundingHistoryPoint[];
}): { fundingFee: number; settlements: number } {
  if (!Number.isFinite(input.notional) || input.notional <= 0) {
    return { fundingFee: 0, settlements: 0 };
  }
  const openedMs = Date.parse(input.openedAt);
  const closedMs = Date.parse(input.closedAt);
  if (!Number.isFinite(openedMs) || !Number.isFinite(closedMs) || closedMs <= openedMs) {
    return { fundingFee: 0, settlements: 0 };
  }
  const sign = input.side === 'long' ? -1 : 1;
  const seenSec = new Set<number>();
  let fundingFee = 0;
  let settlements = 0;
  for (const row of input.history) {
    if (!row || !Number.isFinite(row.fundingTime) || !Number.isFinite(row.fundingRate)) continue;
    if (row.fundingTime <= openedMs || row.fundingTime > closedMs) continue;
    const secKey = Math.round(row.fundingTime / 1000);
    if (seenSec.has(secKey)) continue;
    seenSec.add(secKey);
    settlements += 1;
    fundingFee += sign * input.notional * row.fundingRate;
  }
  return { fundingFee, settlements };
}
