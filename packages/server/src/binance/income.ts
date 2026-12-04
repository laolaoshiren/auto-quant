/**
 * `/fapi/v1/income` — the account's authoritative income ledger.
 *
 * Every movement that is not an open position's mark-to-market appears here:
 * realised PnL, commission, funding, transfers, referrals. It is the closest
 * thing Binance offers to "what actually happened to my money", which makes it
 * the right source for two jobs the platform cannot do reliably on its own:
 *
 *  1. **Funding fees.** These settle every 8 hours on open positions and are not
 *     part of any fill, so nothing in the order flow reveals them. A position
 *     held across a settlement pays (or receives) money that a fill-based ledger
 *     simply does not see.
 *  2. **Discovering symbols.** A ledger built from locally-booked trades only
 *     knows the symbols it remembers. Income events name every symbol the
 *     account has touched, which is what lets reconciliation notice a position
 *     the platform never recorded at all.
 *
 * The ledger also reconciles exactly to the wallet balance: on the live test
 * account, `REALIZED_PNL 0.347051 + COMMISSION −0.08846734 + TRANSFER 10` equals
 * the reported wallet balance of `10.25858366`. That is a useful property — it
 * means an independent check on the platform's arithmetic is always available.
 */
import type { BinanceRest } from './rest.js';
import type { BinanceIncome, BinanceUserTrade } from './types.js';
import { createLogger } from '../logger.js';

const log = createLogger('binance:income');

export interface IncomeSummary {
  /** Gross realised PnL across every symbol. */
  realizedPnl: number;
  /** Commission, as a negative number (Binance reports expenses as negative). */
  commission: number;
  /** Funding, signed: negative when paid, positive when received. */
  fundingFee: number;
  /** Deposits and withdrawals, signed. Excluded from trading performance. */
  transfers: number;
  /**
   * Realised + commission + funding. **Excludes transfers** — a deposit is not
   * profit, and including it would make the account look like a genius on the
   * day it was funded.
   */
  netTradingIncome: number;
  /** Every symbol named by an income event, for reconciliation discovery. */
  symbols: string[];
  byType: Record<string, number>;
}

/** Fetch income events. Binance requires a window and caps it at 7 days per call. */
export async function fetchIncome(
  rest: BinanceRest,
  options: { startTime: number; endTime?: number; symbol?: string; incomeType?: string; limit?: number },
): Promise<BinanceIncome[]> {
  const endTime = options.endTime ?? Date.now();
  const limit = options.limit ?? 1000;
  const events: BinanceIncome[] = [];

  /*
   * Page forward in 7-day slices. `/fapi/v1/income` silently accepts longer
   * windows but truncates at `limit`, which would look like "no income" rather
   * than "ask for less" — so the slicing is done here deliberately.
   */
  const WINDOW = 7 * 24 * 60 * 60 * 1000;
  let cursor = options.startTime;
  /*
   * ⚠️ 起点必须是数字，否则 `cursor < endTime` 直接把整个循环跳过 ——
   * 于是返回 `[]`，调用方把它读成"这个账户没有流水"。那正是下面那条注释
   * 批评过的形状：**"没读到"伪装成"没有"**。
   */
  if (!Number.isFinite(cursor)) {
    throw new Error(`/fapi/v1/income 的起始时间不是有效数字：${String(options.startTime)}`);
  }

  /*
   * ⚠️ **同一条流水只能收一次。**
   *
   * 片内续取（见下）会用"上一页最后一条的时间"当新的 `startTime`，而那个点是
   * **包含**的 —— 所以最后一毫秒的记录会被再取一次。用 `tranId` 去重即可；
   * **不要**改成 `lastTime + 1`：同一毫秒可能有多条，加一会把它们一起漏掉。
   */
  const seen = new Set<string>();

  while (cursor < endTime) {
    const sliceEnd = Math.min(cursor + WINDOW, endTime);

    /*
     * ⚠️ **满一页 ≠ 这一片取完了 —— 这是"读不到被当成没有"的又一例。**
     *
     * 币安 `/fapi/v1/income` **静默按 `limit` 截断**：一个 7 天片里超过 1000 条时，
     * 多出来的部分不会以任何形式告诉你 —— 于是它被读成"这一片就这么些"，
     * **那些流水永远丢失**，而总账校验因此永远差一笔。
     *
     * 实测（2026-09-29）：账目校验的差额 `-0.125559` 与 6 笔「对账补录」的净额合计
     * **一字不差**，而那 6 笔都不是重复记账（600 秒内没有同标的的已有回合）——
     * 说明**交易所流水那一侧漏读了它们**，而不是平台记错了账。
     *
     * 所以片内再套一层：满页就继续往前推，直到某页不满为止。
     */
    let pageCursor = cursor;
    for (;;) {
      const page = await rest.signedRequest<BinanceIncome[]>('GET', '/fapi/v1/income', {
        startTime: pageCursor,
        endTime: sliceEnd,
        ...(options.symbol ? { symbol: options.symbol } : {}),
        ...(options.incomeType ? { incomeType: options.incomeType } : {}),
        limit,
      });
      /*
       * ⚠️ **不是数组就抛错，不要当成空。**
       *
       * 这一行原来写的是 `if (Array.isArray(page)) events.push(...page);` ——
       * 一个"响应不是数组"的请求于是**静默变成零条流水**。而
       * `rest.signedRequest()` 在**响应体为空**时正是返回 `undefined`
       * （见 `rest.ts` 的 `if (!text) return undefined as T`）—— 一个 200 加空 body
       * 的网关抽风，看起来和"这个账户什么都没做过"一模一样。
       *
       * 实测代价（部署后立刻撞上）：
       *
       *     22:14:33 ERROR 账目与交易所对不上：平台记录 1.1063 USDT、
       *                    交易所流水 0.0000 USDT，差 1.1063
       *
       * 而同一时刻直接问交易所，同一个窗口是 **58 条、合计 1.10634107** ——
       * 平台记的账一分不差，报错的是**读取**。这条告警的文案是"请先核对再让
       * 机器人继续交易"，也就是它会指着一个完全正确的账本要求人工介入。
       *
       * 抛错之后，`reconcileTradeHistory()` 的 `catch` 会把它记成
       * `incomeReadFailed`，总账校验**整条跳过**（那个标志就是为这件事存在的）。
       */
      if (!Array.isArray(page)) {
        throw new Error(
          `/fapi/v1/income 返回的不是数组（${page === undefined ? '空响应体' : typeof page}）：` +
            `${JSON.stringify(page)?.slice(0, 200)}`,
        );
      }

      for (const event of page) {
        /* 纳入 symbol 与 tradeId，避免同毫秒多标的等额流水或 tranId 缺失被误判重复而丢流水。 */
        const key = `${event.tranId ?? ''}:${event.tradeId ?? ''}:${event.symbol ?? ''}:${event.time ?? ''}:${event.incomeType ?? ''}:${event.income ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        events.push(event);
      }

      if (page.length < limit) break;

      const lastTime = page.reduce((max, e) => Math.max(max, Number(e.time) || 0), 0);
      if (lastTime <= pageCursor) {
        /*
         * 满页却推不动 —— 同一毫秒里有 `limit` 条以上，极罕见。
         * **宁可少取这一片，也不要无限循环**；记一条 warning 让它可以被发现。
         */
        log.warn(
          `/fapi/v1/income 在 ${new Date(pageCursor).toISOString()} 这一毫秒上有 ${page.length} 条 —— ` +
            '无法继续翻页，该片可能少取。请检查账户流水量。',
        );
        break;
      }
      pageCursor = lastTime;
    }

    cursor = sliceEnd + 1;
  }

  return events;
}

const TRADING_TYPES = new Set(['REALIZED_PNL', 'COMMISSION', 'FUNDING_FEE']);

export function summarizeIncome(events: readonly BinanceIncome[]): IncomeSummary {
  const byType: Record<string, number> = {};
  const symbols = new Set<string>();

  for (const event of events) {
    /*
     * 非结算资产计价的手续费（如 BNB 抵扣）单位不是 USDT，绝不可与 USDT 直接相加
     *（与 `commissionsInWindow` / `settlementCommissionOf` 保持同一 §2.5 口径）。
     */
    if (event.incomeType === 'COMMISSION' && !isSettlementAsset(event.asset)) {
      if (event.symbol) symbols.add(event.symbol);
      continue;
    }
    const amount = Number(event.income) || 0;
    byType[event.incomeType] = (byType[event.incomeType] ?? 0) + amount;
    if (event.symbol) symbols.add(event.symbol);
  }

  const realizedPnl = byType.REALIZED_PNL ?? 0;
  const commission = byType.COMMISSION ?? 0;
  const fundingFee = byType.FUNDING_FEE ?? 0;
  const transfers = Object.entries(byType)
    .filter(([type]) => !TRADING_TYPES.has(type))
    .reduce((sum, [, amount]) => sum + amount, 0);

  return {
    realizedPnl,
    commission,
    fundingFee,
    transfers,
    netTradingIncome: realizedPnl + commission + fundingFee,
    symbols: [...symbols].sort(),
    byType,
  };
}

/**
 * Funding paid or received on one symbol between two instants.
 *
 * Attributed to a round-trip by its own lifetime, which is the honest window: a
 * position held from 15:00 to 17:00 that spans a 16:00 settlement pays for that
 * settlement, and one that opens at 16:30 does not.
 */
export function fundingInWindow(
  events: readonly BinanceIncome[],
  symbol: string,
  openedAt: string,
  closedAt: string,
): number {
  const from = new Date(openedAt).getTime();
  const to = new Date(closedAt).getTime();
  return events
    .filter(
      (e) =>
        e.incomeType === 'FUNDING_FEE' &&
        e.symbol === symbol &&
        e.time >= from &&
        e.time <= to,
    )
    .reduce((sum, e) => sum + (Number(e.income) || 0), 0);
}

/**
 * 一个回合在交易所流水里的**已实现毛盈亏**（`REALIZED_PNL`），按生命周期窗口聚合。
 *
 * ## 为什么需要它（2026-10-03，实盘账目差 0.436）
 *
 * `reconstructRoundTrips()` 的窗口起点落在持仓中间时，整个 leg 的 open/close 会反向，
 * 而 `realizedPnl` 是**记在平仓那一笔成交上**的 —— 方向一反，那笔就被当成开仓、
 * 它的 `realizedPnl` 走开腿分支被丢掉。
 *
 * 实测构造：真实是 `+1.5`，而重建给出的 `grossPnl` 是 **0**。
 *
 * **所以"方向反了但金额还对"是错的** —— 方向错的不只是元数据，金额也会错配。
 * 唯一不受重建影响的已实现盈亏来源就是这里：交易所的 `REALIZED_PNL` 流水。
 *
 * 归属方式与 `fundingInWindow()` 相同：按回合自己的生命周期取
 * （一个从 15:00 持有到 17:00 的仓位，只算这段时间里结算的那些）。
 */
export function realizedInWindow(
  events: readonly BinanceIncome[],
  symbol: string,
  openedAt: string,
  closedAt: string,
): number {
  const from = new Date(openedAt).getTime();
  const to = new Date(closedAt).getTime();
  return events
    .filter(
      (e) =>
        e.incomeType === 'REALIZED_PNL' &&
        e.symbol === symbol &&
        e.time >= from &&
        e.time <= to,
    )
    .reduce((sum, e) => sum + (Number(e.income) || 0), 0);
}

/**
 * **按成交 id 归属已实现盈亏** —— 比 `realizedInWindow` 可靠。
 *
 * ## 为什么需要它（2026-10-15 实盘账目差 12.61 的根因）
 *
 * `income` 的 `REALIZED_PNL` 事件带 `tradeId`，而它**等于**成交的 `id`：
 * 实测 `NEARUSDT`，19 条 `REALIZED_PNL` 与 33 笔成交里 **19/19 全部对上**。
 *
 * 而 `realizedInWindow` 用的是「**按标的 + 时间窗口**」。那对
 * `reconciled_reversed`（方向重建错了的回合）完全失效 —— 实测那些窗口
 * **平均 23.1 小时、最大 159.3 小时**（其他平仓类只有 2–3 小时）：
 * ```
 *   ADAUSDT #344 reconciled_reversed  10-06T15:53 → 10-10T17:07（97 小时）
 *   而 #250 stop_loss / #281~283 manual_partial / #288 drawdown_guard
 *   全都落在这个窗口【内部】—— 它们的已实现盈亏被这个窗口又聚合了一遍，
 *   而它们各自已经作为独立的 trades 记过账。
 *   ⇒ platformSelf 虚增 13.06，正好是「账本 +5.66 vs 交易所 −6.96」那个差额。
 * ```
 *
 * ## ⚠️ 两个必须分清的集合
 *
 * | 集合 | 含义 | 用在哪 |
 * | --- | --- | --- |
 * | `closeFillIds` | **平腿**的成交 id | **方向正确**的回合 |
 * | `fillIds` | 这个腿的**全部**成交 id | **方向反了**的回合 |
 *
 * 理由：`realizedPnl` 记在**平仓那一笔**上。方向正确时只有平腿那批能算；
 * 而方向反了时"哪笔是平"这个判断本身就是错的（这正是 `reconciled_reversed`
 * 的定义）—— 此时只能退回"这个腿的全部成交"，**不能**用 `closeFillIds`
 *（那会一个数都匹配不到，实测：夹具里交易所把 1.5 记在被误判为开腿的那一笔上）。
 *
 * ## 去重靠调用方传入的 `claimed`
 *
 * `fillIds` 有一个已知的重叠：**穿过零的翻转成交**同时属于旧腿（平）与新腿（开），
 * 所以它出现在两个腿的 `fillIds` 里。若两个腿各算一次，同一笔盈亏就重复入账。
 *
 * 实测对照（三个成交、两个腿）：正确总额是 `10 + 4 = 14`；
 * 用 `closeFillIds` 得到 14 ✅；用 `fillIds` 不去重得到 24 ❌。
 *
 * 所以调用方必须传一个**每一轮对账内共享**的集合：本函数只结算"还没被认领"的
 * 成交 id，并把它认领的那些写进去。这样**每一笔流水至多被计一次**。
 *
 * @param fillIds 该回合要认领的成交 id（方向正确 → `closeFillIds`；方向反了 → `fillIds`）
 * @param claimed 本轮已认领的成交 id（会被就地更新）
 */
export function realizedInFills(
  events: readonly BinanceIncome[],
  fillIds: readonly string[],
  claimed?: Set<string>,
): number {
  if (fillIds.length === 0) return 0;
  const wanted = new Set(fillIds);
  let sum = 0;
  for (const e of events) {
    /*
     * ⚠️ **`tradeId` 为空/缺失时【跳过】，而不是"算给谁"**。
     *
     * 空 `tradeId` 意味着无法判断这笔盈亏属于哪个回合，此时不归属是唯一安全的
     * 选择：算进来会重复计（这正是那 12.6 差额的成因），而漏算的后果是"账本略低"，
     * 且下一轮对账还能补（窗口兜底路径仍在）。
     *
     * 反过来做（空 id 就按窗口算）会让这个函数退回它本来要修的那个行为。
     */
    if (e.incomeType !== 'REALIZED_PNL') continue;
    const id = String(e.tradeId ?? '');
    if (id.length === 0 || !wanted.has(id)) continue;
    if (claimed?.has(id)) continue;
    claimed?.add(id);
    sum += Number(e.income) || 0;
  }
  return sum;
}

/**
 * **一个仍然持仓的仓位**从开仓到现在为止付出的资金费（`FUNDING_FEE`）。
 *
 * ## 为什么需要它（2026-10-03，最后一处"已知缺口"）
 *
 * 总账校验要求两侧**同口径**：
 *
 *   · 交易所流水（`income`）从**开仓那一刻**就有 `COMMISSION`，持仓期间还有 `FUNDING_FEE`；
 *   · 平台的 `trades` **只在平仓时**记一笔。
 *
 * 所以只要有持仓，「平台净额」就天然比「交易所流水」少一个"还拿在手上的持仓的持有成本"。
 * 未平仓的**手续费**已经由 `openEntryCosts()` 补上了（按入场订单号取 `orders.fee`），
 * 但 **`orders` 表没有资金费列** —— 持仓期间跨过资金费结算点时，平台侧仍会偏小一点。
 *
 * 代码注释原来把它记成"**已知且方向固定的残差，不要再靠猜口径去补**"。
 * 而它其实**不用猜**：资金费就在 `income` 流水里，按标的 + 开仓时刻之后聚合即可 ——
 * 与 `fundingInWindow()` 同一个来源，只是窗口的右端是"现在"而不是平仓时刻。
 *
 * 补上之后，只要有持仓，那条「账目与交易所对不上」的告警就不会因为纯口径差而响 ——
 * 而它是唯一能自动发现"账本真的错了"的地方，每一声假响都会训练操作员忽略它。
 *
 * 归属同样按**生命周期**：开仓之前的资金费属于上一个回合，不该算在这个仓位上。
 */
export function fundingSince(
  events: readonly BinanceIncome[],
  symbol: string,
  openedAt: string,
): number {
  const from = new Date(openedAt).getTime();
  if (!Number.isFinite(from)) return 0;
  return events
    .filter((e) => e.incomeType === 'FUNDING_FEE' && e.symbol === symbol && e.time >= from)
    .reduce((sum, e) => sum + (Number(e.income) || 0), 0);
}

/**
 * USDⓈ-M 合约的**结算资产**：只有以它们计价的手续费才能进 `fee`。
 *
 * USDT 与 USDC 都是币安 USDⓈ-M 的保证金资产，1:1 锚定美元，数量口径可以直接
 * 相加/比较。**BNB 不在其中**：手续费抵扣时 `commissionAsset` 是 `BNB`，
 * `commission` 是 BNB 的**币数量**（例如 `0.000123` ≈ 0.07 USDT）——
 * 把它当成 USDT 累加会让成本被低估三个数量级，净盈亏系统性偏乐观。
 * §2.5 因此明确规定它「不计入 `fee`，要单独报告」。
 */
export const SETTLEMENT_ASSETS: readonly string[] = ['USDT', 'USDC'];

/**
 * 这笔手续费是否以结算资产计价。
 *
 * ⚠️ **缺 `asset` 时按结算资产处理**（返回 `true`）：宁可高估成本，也不要因为
 * 一个缺失字段把一笔真实手续费静默丢掉 —— 漏记手续费与「账目虚高」是同一条
 * 事故的两个方向，而后者更难被发现。
 */
export function isSettlementAsset(
  asset: string | undefined,
  settlementAssets: readonly string[] = SETTLEMENT_ASSETS,
): boolean {
  if (!asset) return true;
  return settlementAssets.includes(asset);
}

/** 一组成交里手续费的**两个口径**。 */
export interface SettlementCommission {
  /** 结算资产计价的手续费合计（支出为正，与 `fee` 同口径）。 */
  fee: number;
  /** 非结算资产计价的手续费 —— **不在 `fee` 里**，调用方必须单独报告。 */
  foreign: Array<{ asset: string; amount: number }>;
}

/**
 * 从成交明细里拆出**结算资产计价的手续费**与非结算资产手续费。
 *
 * 这是 `feeForOrder` / `lastFillFor` / `entryFeeFor` 以及三条平仓路径
 * （`executeClose` / `executeReduce` / `emergencyFlatten`）共同的唯一实现。
 *
 * ## 为什么必须有它（§2.5 的硬约束）
 *
 * 上面那些调用点原来都是同一句 `sum + Number(fill.commission)` —— **五份副本**
 * 全部忽略了 `commissionAsset`。用户一旦开启币安的 BNB 手续费抵扣
 * （界面默认推荐），`commission` 就变成 BNB 数量：
 *
 * ```text
 *   BNB 0.000123 ≈ 0.07 USDT，而代码记成 0.000123 USDT（低估约 570 倍）
 * ```
 *
 * 于是 `orders.fee`、`trades.entry_fee` / `exit_fee`、以及 `netPnl`
 * 全部系统性偏乐观。单一实现而不是每处各写一遍，也是 §5.4 的要求
 * （金额算术只在一个地方算）。
 */
export function settlementCommissionOf(
  fills: readonly BinanceUserTrade[],
  settlementAssets: readonly string[] = SETTLEMENT_ASSETS,
): SettlementCommission {
  let fee = 0;
  const foreign = new Map<string, number>();
  for (const fill of fills) {
    const amount = Number(fill.commission) || 0;
    if (amount === 0) continue;
    if (isSettlementAsset(fill.commissionAsset, settlementAssets)) {
      fee += amount;
      continue;
    }
    foreign.set(fill.commissionAsset, (foreign.get(fill.commissionAsset) ?? 0) + amount);
  }
  return {
    fee,
    foreign: [...foreign.entries()].map(([asset, amount]) => ({ asset, amount })),
  };
}

/**
 * 一个回合的**开仓侧与平仓侧手续费** —— 取自交易所的 income 流水。
 *
 * ## 为什么需要它（实测：重建错位会连带把手续费也算错）
 *
 * `reconstructRoundTrips()` 的窗口起点落在持仓中间时，整条成交序列会错位，
 * 而它算出来的**手续费是按错位后的数量计的**。实测（2026-09-29，HYPEUSDT）：
 *
 * ```text
 * 重建 0.000970   vs   交易所流水 0.010204      （同一个回合，差 10 倍）
 * ```
 *
 * `applyExchangeFigures()` 把这个错的 fee 写进本地 → 净额偏大 →
 * 账目凭空多出 **0.0596 USDT**。所以当"重建的数量明显不可信"时，
 * 手续费要走这条**不受重建影响**的权威来源。
 *
 * ## 口径
 *
 * 交易所的 `COMMISSION` 是**结算资产计价**的（实测 HYPEUSDT 的
 * `commissionAsset` 就是 `USDT`），与 §2.5 里 `fee` 的口径一致。
 * 非结算资产（BNB 抵扣那种）不计入这里 —— 那本来就不该进 `fee`。
 *
 * 归属方式与 `fundingInWindow()` 相同：按回合自己的生命周期取。
 * **两侧怎么分**：`time` 落在生命周期前半段的算开仓侧，其余算平仓侧；
 * 一个回合恰好两次扣费，这个判据足够稳（实测每个回合都是两条）。
 */
export function commissionsInWindow(
  events: readonly BinanceIncome[],
  symbol: string,
  openedAt: string,
  closedAt: string,
): { entryFee: number; exitFee: number } {
  const from = new Date(openedAt).getTime();
  const to = new Date(closedAt).getTime();
  const mid = (from + to) / 2;
  let entryFee = 0;
  let exitFee = 0;
  for (const event of events) {
    if (event.incomeType !== 'COMMISSION' || event.symbol !== symbol) continue;
    /*
     * ⚠️ **只认结算资产计价的手续费**（§2.5）。
     *
     * 上面那段注释早就写着「非结算资产（BNB 抵扣那种）不计入这里」，
     * 但代码从来没检查过 `asset` —— 注释与实现是两件事。用户一旦开了
     * BNB 抵扣，这里就会把 BNB 的**币数量**当成 USDT 金额累加。
     */
    if (!isSettlementAsset(event.asset)) continue;
    if (!(event.time >= from && event.time <= to)) continue;
    /* income 里的 COMMISSION 通常是负数（支出），若交易所（如 Gate）产生 Maker 返佣则为正数，保留符号取反避免把返佣当成手续费支出。 */
    const raw = Number(event.income) || 0;
    const amount = raw === 0 ? 0 : -raw;
    if (event.time <= mid) entryFee += amount;
    else exitFee += amount;
  }
  return { entryFee, exitFee };
}

/**
 * 按成交 id 归属结算资产手续费（供 `reconciled_reversed` 反向回合使用）。
 *
 * 反向回合的时间窗口往往跨度极大（实测 23~159 小时），用 `commissionsInWindow` 会把
 * 窗口内其它回合的手续费重复计入。`BinanceIncome` 的 `COMMISSION` 事件同样带 `tradeId`，
 * 按 `fillIds` 精确匹配并与 `claimed` 去重可彻底隔离跨回合串账。
 */
export function commissionsInFills(
  events: readonly BinanceIncome[],
  fillIds: readonly string[],
  openedAt: string,
  closedAt: string,
  claimed?: Set<string>,
): { entryFee: number; exitFee: number; matched: number } {
  if (fillIds.length === 0) return { entryFee: 0, exitFee: 0, matched: 0 };
  const wanted = new Set(fillIds);
  const from = new Date(openedAt).getTime();
  const to = new Date(closedAt).getTime();
  const mid = Number.isFinite(from) && Number.isFinite(to) ? (from + to) / 2 : Number.NaN;
  let entryFee = 0;
  let exitFee = 0;
  let matched = 0;
  for (const event of events) {
    if (event.incomeType !== 'COMMISSION') continue;
    if (!isSettlementAsset(event.asset)) continue;
    const id = String(event.tradeId ?? '');
    if (id.length === 0 || !wanted.has(id)) continue;
    if (claimed?.has(id)) continue;
    claimed?.add(id);
    const raw = Number(event.income) || 0;
    const amount = raw === 0 ? 0 : -raw;
    matched += 1;
    if (Number.isFinite(mid) && event.time <= mid) entryFee += amount;
    else exitFee += amount;
  }
  return { entryFee, exitFee, matched };
}

/**
 * **净盈亏的唯一算式**：`毛 + 手续费 + 资金费`。
 *
 * ## ⚠️ 它是加法，而不是 `毛 − 手续费 − 资金费` —— 这一点是实测纠正过来的
 *
 * 交易所的 `/fapi/v1/income` 把**所有**收支都记为**带符号**的 `income`：
 *
 * ```
 * REALIZED_PNL    +1.51209000     ← 毛利（收入为正）
 * COMMISSION      -0.16117470     ← 手续费（支出为负）
 * FUNDING_FEE     -0.00718777     ← 资金费（支出为负）
 * 三类之和         1.34372753     ← 这就是交易所口径的净额
 * ```
 *
 * 所以"净 = 毛 − 手续费 − 资金费"这个写法**只在一半情况下成立**：
 * 它假设手续费与资金费是**正数**（表示支出），而实际拿到的是**负数**。
 * 于是 `− (−0.00718777)` 把**一笔支出加成了收入**。
 *
 * ## 实测代价：每轮都报一条假的账目告警
 *
 * `#9` 的总账校验每轮都报：
 *
 * ```
 * 账目与交易所对不上：平台记录 1.358103、交易所流水 1.343728，差 0.014376
 * ```
 *
 * 而 `0.00718777 × 2 = 0.01437554` —— **差正好是资金费的两倍**。
 * 用交易所真实窗口（`since` 到当下）复算三类之和是 **1.34372753**，
 * 与 `exchangeNet` 只差 4.7e-7（浮点级）。**平台的账本一直是错的，而错的就是这一项。**
 *
 * ## 为什么把这个算式单独抽出来
 *
 * 修之前，同一个算式在仓库里有**五处**副本（`repositories.ts` 两处、
 * `autoTrader.ts` 三处），于是同一个符号错误也复制了五份。
 * §5.4 说"金额相关的算术只在一个地方算" —— 这就是那条规则的用处。
 */
export function netPnlOf(input: {
  /** 交易所报的**毛**已实现盈亏（`realizedPnl`，收入为正）。 */
  grossPnl: number;
  /** 手续费**合计**（`entryFee + exitFee`，支出为正 —— 与 income 的符号相反）。 */
  fee: number;
  /** 资金费，**交易所口径**：支出为负、收入为正。 */
  fundingFee: number;
}): number {
  return input.grossPnl - input.fee + input.fundingFee;
}

