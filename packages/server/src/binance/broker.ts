import type { PositionSide } from '@aq/shared';
import { createLogger } from '../logger.js';
import { fetchAccountState, type AccountState } from './account.js';
import { isMajorSymbol } from '@aq/shared';
import type { BinanceMarketData } from './market.js';
import type { BinanceRest } from './rest.js';
import { fetchIncome } from './income.js';
import { getSharedMarketStreams } from '../radar/sharedMarketStreams.js';
import { normalizeSymbol, type SymbolRegistry } from './symbols.js';
import {
  BinanceApiError,
  type BinanceAlgoOrderResponse,
  type BinanceAlgoStatus,
  type BinanceOrderResponse,
  type BinanceOrderSide,
  type BinanceOrderStatus,
  type BinanceOrderType,
  type BinancePositionRisk,
  type BinanceUserTrade,
  type BinanceIncome,
} from './types.js';

const log = createLogger('binance:broker');

/* -------------------------------------------------------------------------- */
/*  Domain shapes returned by the broker                                       */
/* -------------------------------------------------------------------------- */

// `AccountState` now lives in `./account.ts` so a balance can be read without
// bootstrapping a symbol registry. Re-exported here for callers that already
// import it from the broker.
export type { AccountState } from './account.js';

export interface ExchangePosition {
  symbol: string;
  side: PositionSide;
  quantity: number;
  entryPrice: number;
  markPrice: number;
  leverage: number;
  liquidationPrice: number | null;
  unrealizedPnl: number;
  unrealizedPnlPercent: number;
  marginUsed: number;
  notional: number;
  marginType: 'cross' | 'isolated';
}

/** The order types that must be sent to the Algo Order API. */
export const CONDITIONAL_ORDER_TYPES: ReadonlySet<string> = new Set([
  'STOP',
  'STOP_MARKET',
  'TAKE_PROFIT',
  'TAKE_PROFIT_MARKET',
  'TRAILING_STOP_MARKET',
]);

export type OrderType = 'MARKET' | 'LIMIT' | BinanceOrderType;

export interface PlaceOrderRequest {
  symbol: string;
  side: BinanceOrderSide;
  type: OrderType;
  quantity?: number;
  price?: number;
  /**
   * The price at which a conditional order fires.
   *
   * Named `triggerPrice` because that is what the Algo Order API expects;
   * `stopPrice` survives only in order *responses*.
   */
  triggerPrice?: number;
  timeInForce?: 'GTC' | 'IOC' | 'FOK' | 'GTX';
  reduceOnly?: boolean;
  /**
   * `closePosition` makes the order close whatever the position size is at
   * trigger time. Mutually exclusive with `quantity` and `reduceOnly`; this is
   * the right choice for a bot's stop and target because it can never be left
   * behind as a partial residual.
   */
  closePosition?: boolean;
  workingType?: 'MARK_PRICE' | 'CONTRACT_PRICE';
  priceProtect?: boolean;
  clientOrderId?: string;
}

/**
 * A normalised handle for a placed order.
 *
 * Regular and algo orders have different identity spaces (`orderId` vs
 * `algoId`, `clientOrderId` vs `clientAlgoId`, `status` vs `algoStatus`).
 * Collapsing them here means the trading loop never has to branch on which
 * endpoint was used, which is where subtle bugs would otherwise live.
 */
export interface PlacedOrder {
  kind: 'order' | 'algo';
  /** `orderId` for regular orders, `algoId` for algo orders. */
  id: string;
  clientId: string;
  symbol: string;
  side: BinanceOrderSide;
  type: string;
  status: string;
  avgPrice: number;
  executedQty: number;
  /** 交易所实际取整并确认的条件单触发价（条件单适用）。 */
  triggerPrice?: number;
  /** 交易所实际取整并确认的限价委托价（限价单适用）。 */
  price?: number;
  /** True once the order can no longer change state. */
  terminal: boolean;
  raw: BinanceOrderResponse | BinanceAlgoOrderResponse;
}

export interface BrokerOptions {
  /** Simulate order placement while still reading real account data. */
  dryRun?: boolean;
  /** How long `waitForFill` polls before giving up. */
  fillTimeoutMs?: number;
  /**
   * **模拟盘的账户读数来源**（用户 2026-10-27 需求）。
   *
   * 传了它就**不再向交易所请求账户**，而是用这个函数返回的本地快照。
   * 于是模拟盘机器人可以**完全没有真实交易所账户** —— 这正是
   * 「无需真实账户就能开启模拟盘机器人」那条需求的落点。
   *
   * ## 为什么做成注入而不是在 `getAccountState` 里判 `dryRun`
   *
   * 因为余额的**算式**属于台账（已实现盈亏、持仓浮盈、保证金占用都在那边），
   * 而 broker 不该知道台账长什么样。注入让 `binance/` 这一层保持"只谈交易所"，
   * 台账那层负责给出数字 —— 两边各自的职责没有被搅在一起。
   *
   * ⚠️ **只在 `dryRun === true` 时才会被使用**（见 `getAccountState`）：
   * 实盘路径永远读交易所。这保证"多传了一个参数"不可能让实盘看到假余额。
   */
  paperAccount?: () => AccountState | Promise<AccountState>;
}

/**
 * 模拟盘里一张**还挂着**的限价单（只在 `dryRun` 下存在）。
 *
 * ## 为什么需要它（2026-11-09）
 *
 * 在此之前 `simulateStandard` 对 LIMIT 也返回 `FILLED`、`avgPrice = markPrice` ——
 * 于是模拟盘上"限价入场"**从不等待**，成交价也永远等于那一刻的标记价。
 * 而风控是按 `limitPrice` 计价的（`reviewOpen` 的 `entryPrice` 口径），
 * 两边口径不同 ⇒ **限价入场策略在模拟盘与实盘之间不可比**。
 *
 * ## 只实现最小撮合语义（不是真实撮合器）
 *
 * ```
 *   下标时价格已经穿过 → 立即成交（成交价用【委托价】，保守口径）
 *   没穿过             → 挂着（NEW）
 *   之后每次被查询      → 按当时的标记价再判一次；触及 → FILLED
 * ```
 *
 * ⚠️ **成交价用委托价**，不假设"限价单会以更优的价格成交"：那是可能发生的好事，
 * 但不该被模拟器写进账本 —— 账本按保守方向估，模拟盘才不会看起来比实盘容易赚。
 *
 * ⚠️ **局限**（写在这里，免得以后把它当成真实撮合）：
 *   · 没有真实下单流/盘口，撮合只在 `getOrder()` / `getOpenOrders()` **被调用时**推进；
 *   · 不模拟部分成交、滑点、排队优先级；
 *   · 模拟挂单只存在于**本进程**：进程重启后它们在交易所侧本来就不存在，
 *     由 `autoTrader` 的「超时撤单」路径按"永远不会再成交"作废本地记录。
 */
interface SimulatedRestingOrder {
  orderId: string;
  clientOrderId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  limitPrice: number;
  timeInForce: 'GTC' | 'IOC' | 'FOK' | 'GTX';
  reduceOnly: boolean;
  status: 'NEW' | 'FILLED' | 'CANCELED' | 'EXPIRED';
  filledQty: number;
  avgPrice: number;
  updatedAt: number;
}

/* -------------------------------------------------------------------------- */
/*  Broker                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * High-level Binance USDⓈ-M futures trading interface.
 *
 * Five pieces of hard-won correctness live here:
 *
 *  1. **Conditional orders go to the Algo Order API.** `POST /fapi/v1/order`
 *     rejects every conditional type with `-4120`. Getting this wrong means
 *     entries are opened with no stop loss at all, which is the single most
 *     dangerous failure this system can have.
 *  2. **One-way position mode.** Orders are sent with `positionSide=BOTH` and
 *     never with a signed quantity, because in one-way mode the sign of the
 *     amount is what encodes direction.
 *  3. **`closePosition` protection.** Stops and targets cover the whole position
 *     unconditionally, and Binance's prohibition on combining that flag with
 *     `quantity` or `reduceOnly` is enforced automatically.
 *  4. **Stale-order hygiene.** `closePosition` algo orders survive a manual
 *     close and would fire into a flat book, opening a fresh position in the
 *     opposite direction. Every manual exit cancels both regular *and* algo
 *     orders for the symbol first.
 *  5. **Never blind-retry an order.** An ambiguous outcome is reconciled by
 *     client id rather than resent.
 */
/**
 * M1.4（2026-11-24）：模拟盘市价单默认滑点（0.03% = 3 bps）。
 * 可通过环境变量 `AQ_PAPER_SLIPPAGE_RATE` 调整（例如设 `0` 关闭，用于确定性回放）。
 */
export const DEFAULT_PAPER_SLIPPAGE_RATE = 0.0003;

export function paperSlippageRate(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AQ_PAPER_SLIPPAGE_RATE;
  if (raw === undefined || raw.trim() === '') return DEFAULT_PAPER_SLIPPAGE_RATE;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_PAPER_SLIPPAGE_RATE;
  return Math.min(0.02, parsed);
}

/**
 * 模拟盘市价止损（`STOP_MARKET`）默认保守滑点费率：
 * - 主流币（BTC/ETH）5 bps（0.05%）；
 * - 山寨币 12 bps（0.12%），更贴近急拉急砸时实盘市价止损的盘口滑点。
 * 显式设置 `AQ_PAPER_STOP_SLIPPAGE_RATE` 时按其生效；显式设 `AQ_PAPER_SLIPPAGE_RATE=0` 时同步归零便于确定性回放。
 */
export const DEFAULT_PAPER_STOP_SLIPPAGE_RATE_MAJOR = 0.0005;
export const DEFAULT_PAPER_STOP_SLIPPAGE_RATE_ALT = 0.0012;

export function paperStopSlippageRate(
  symbol: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const rawStop = env.AQ_PAPER_STOP_SLIPPAGE_RATE;
  if (rawStop !== undefined && rawStop.trim() !== '') {
    const parsed = Number(rawStop);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.min(0.05, parsed);
  }
  const rawBase = env.AQ_PAPER_SLIPPAGE_RATE;
  if (rawBase !== undefined && rawBase.trim() !== '') {
    const parsedBase = Number(rawBase);
    if (Number.isFinite(parsedBase) && parsedBase === 0) return 0;
  }
  return isMajorSymbol(symbol)
    ? DEFAULT_PAPER_STOP_SLIPPAGE_RATE_MAJOR
    : DEFAULT_PAPER_STOP_SLIPPAGE_RATE_ALT;
}

/** 模拟盘市价单按不利方向施加滑点：买单略贵、卖单略便宜。 */
export function applyPaperSlippage(
  markPrice: number,
  side: 'BUY' | 'SELL',
  rate: number,
): number {
  if (!Number.isFinite(markPrice) || markPrice <= 0) return markPrice;
  if (!Number.isFinite(rate) || rate <= 0) return markPrice;
  return side === 'BUY' ? markPrice * (1 + rate) : markPrice * (1 - rate);
}

export class BinanceBroker {
  private readonly dryRun: boolean;
  private readonly fillTimeoutMs: number;

  /** 模拟盘账户读数来源；`null` 表示"没有提供"，仍走交易所。 */
  private readonly paperAccount: (() => AccountState | Promise<AccountState>) | null;

  /**
   * 模拟盘里还挂着的限价单（`orderId` → 状态）。**只在 `dryRun` 下使用。**
   *
   * 见 `SimulatedRestingOrder` 的注释：它只提供"未触及不成交"这一条最小语义。
   */
  private readonly simulatedRestingOrders = new Map<string, SimulatedRestingOrder>();
  /** 模拟单号序列 —— 同一毫秒下两张单也不能撞号。 */
  private simulatedOrderSeq = 0;

  constructor(
    private readonly rest: BinanceRest,
    private readonly market: BinanceMarketData,
    private readonly registry: SymbolRegistry,
    options: BrokerOptions = {},
  ) {
    this.dryRun = options.dryRun ?? false;
    this.fillTimeoutMs = options.fillTimeoutMs ?? 10_000;
    this.paperAccount = options.paperAccount ?? null;
  }

  get isDryRun(): boolean {
    return this.dryRun;
  }

  /* ---------------------------------------------------------------------- */
  /*  Account                                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * Account snapshot.
   *
   * ## 模拟盘读本地台账，实盘读交易所（2026-10-27）
   *
   * 原来这里无条件 `fetchAccountState(this.rest)` —— 一次**真实的、签名的**
   * `/fapi/v3/account` 请求。于是 `dryRun=true` 只模拟了"下单"，账户余额仍然是
   * 真金白银，且**没有真实 API Key 时连模拟盘都起不来**。
   *
   * 现在：`dryRun && paperAccount` 走本地台账，其余一律走交易所。
   *
   * ⚠️ **判据里同时要求 `dryRun`**，不只是"提供了 paperAccount"：
   * 让实盘路径没有任何办法读到模拟余额。一个被误传的参数不该能让实盘
   * 看到假数字 —— 那是本仓库最不能接受的那类故障（"一个字段说模拟、
   * 另一个字段在下真单"）。
   */
  async getAccountState(): Promise<AccountState> {
    if (this.dryRun && this.paperAccount) return await this.paperAccount();
    return fetchAccountState(this.rest);
  }

  /** Position mode: `true` when the account is in hedge (dual-side) mode. */
  async isHedgeMode(): Promise<boolean> {
    const response = await this.rest.signedRequest<{ dualSidePosition: boolean }>(
      'GET',
      '/fapi/v1/positionSide/dual',
    );
    return response.dualSidePosition === true;
  }

  /**
   * Force one-way mode, the only mode this bot reasons about.
   * Binance refuses the change while any position or open order exists.
   */
  async ensureOneWayMode(): Promise<{ changed: boolean; warning: string | null }> {
    if (this.dryRun) return { changed: false, warning: null };
    const hedge = await this.isHedgeMode();
    if (!hedge) return { changed: false, warning: null };

    const positions = await this.getPositions();
    /*
     * ⚠️ **读不到挂单 ≠ 没有挂单。**（与 `reconcileTradeHistory` 那个 P0 同一种形状）
     *
     * 这里原来对两个查询各挂一个 `.catch(() => [])`，于是**一次网络抖动**就让
     * 计数变成 0，判定 `positions.length > 0 || openOrders > 0 || openAlgo > 0`
     * 随之放行，去 POST 切换持仓模式 —— 而币安在"有持仓或挂单"时会用 `-4067`
     * 拒绝；更糟的是这段代码之前的判断已经假设没有挂单了，**切换成功后所有单
     * 都会因为 `positionSide: 'BOTH'` 与双向模式不兼容而吃 `-4061`**。
     *
     * 所以读不到时**保守地不切换**：返回 warning 而不是误判"账户是空的"。
     * 这里**不抛**异常：切换失败只是少一次优化，绝不该让机器人起不来。
     */
    let openOrders: number;
    let openAlgo: number;
    try {
      openOrders = (await this.getOpenOrders()).length;
      openAlgo = (await this.getOpenAlgoOrders()).length;
    } catch (error) {
      return {
        changed: false,
        warning:
          `无法确认账户上是否还有挂单（${(error as Error).message}）—— ` +
          '因此本次不切换持仓模式（读不到不等于没有）。请稍后重启重试。',
      };
    }
    if (positions.length > 0 || openOrders > 0 || openAlgo > 0) {
      return {
        changed: false,
        warning:
          '账户当前是双向持仓模式。请先清空所有持仓与挂单，然后重启机器人，它才能切换为单向持仓模式。',
      };
    }

    try {
      await this.rest.signedRequest('POST', '/fapi/v1/positionSide/dual', {
        dualSidePosition: 'false',
      });
      log.info('账户已切换为单向持仓模式');
      return { changed: true, warning: null };
    } catch (error) {
      return {
        changed: false,
        warning: `无法切换为单向持仓模式：${(error as Error).message}`,
      };
    }
  }

  /* ---------------------------------------------------------------------- */
  /*  Positions                                                              */
  /* ---------------------------------------------------------------------- */

  /** Open positions only — Binance returns a row for every symbol it knows. */
  async getPositions(symbol?: string): Promise<ExchangePosition[]> {
    /*
     * ⚠️ **模拟盘不查交易所持仓**（2026-11-09）。
     *
     * 模拟盘的成交从不真的下单，交易所上**从来没有**它的仓位 —— 直连查询的结果
     * 不是"空"就是**别的机器人/手工**的仓位。两种都会把调用方带进歧路
     *（历史上它把每个模拟仓位判成"已消失"并平掉，p50 只活 3.8 分钟）。
     *
     * 模拟盘的持仓真相是**本地 `positions` 表**，唯一入口是
     * `AutoTrader.effectivePositions()`。这里返回空是明确的"本层没有这个信息"，
     * 不是"账户上没有仓位" —— 调用方在模拟盘下**不得**把 `[]` 当成结论。
     */
    if (this.dryRun) return [];
    const rows = await this.rest.signedRequest<BinancePositionRisk[]>(
      'GET',
      '/fapi/v2/positionRisk',
      symbol ? { symbol: normalizeSymbol(symbol) } : {},
    );

    const results: ExchangePosition[] = [];
    for (const row of rows) {
      const quantity = Number(row.positionAmt) || 0;
      if (quantity === 0) continue;

      const entryPrice = Number(row.entryPrice) || 0;
      const markPrice = Number(row.markPrice) || 0;
      const unrealizedPnl = Number(row.unRealizedProfit) || 0;
      const leverage = Number(row.leverage) || 1;
      const notional = Math.abs(Number(row.notional) || markPrice * Math.abs(quantity));

      // In one-way mode the sign of positionAmt carries the direction and
      // positionSide is always BOTH.
      const side: PositionSide = row.positionSide === 'SHORT' || quantity < 0 ? 'short' : 'long';

      // `/fapi/v2/positionRisk` exposes no initial-margin field, so derive it.
      const marginUsed =
        row.marginType === 'isolated' ? Math.abs(Number(row.isolatedWallet) || 0) : notional / leverage;

      const liquidationPrice = Number(row.liquidationPrice);

      results.push({
        symbol: row.symbol,
        side,
        quantity: Math.abs(quantity),
        entryPrice,
        markPrice,
        leverage,
        liquidationPrice:
          Number.isFinite(liquidationPrice) && liquidationPrice > 0 ? liquidationPrice : null,
        unrealizedPnl,
        unrealizedPnlPercent: marginUsed > 0 ? (unrealizedPnl / marginUsed) * 100 : 0,
        marginUsed,
        notional,
        marginType: row.marginType,
      });
    }
    return results;
  }

  /* ---------------------------------------------------------------------- */
  /*  Leverage & margin                                                      */
  /* ---------------------------------------------------------------------- */

  /**
   * 交易所对某个标的**实际允许**的最大杠杆。
   *
   * ## 为什么需要它（`GET /fapi/v1/leverageBracket`）
   *
   * 官方口径是：**能设的最大杠杆 = min(名义价值所在档的 `initialLeverage`, 账户级限制, symbol 上限)**。
   * 而账户级那一项对**子账户**尤其要紧 —— 官方 FAQ 明文：
   *
   * > Starting from 12 August 2025, leverage levels over 5x are **not** available to
   * > Futures Accounts created by **regular users' sub-accounts**.
   *
   * 也就是说：**同一份配置，跑在主账户上能用 20x，跑在子账户上只能 5x** —— 而在此之前
   * 我们完全不知道这件事（`leverageBracket` 在这个仓库里一次都没被调用过）。
   *
   * ## 为什么取"最高档"的 `initialLeverage`
   *
   * 档位是按**名义价值**分的：仓位越大，允许的杠杆越低。而我们问的是
   * **"这个标的能设到多少"** —— 那正是**最小仓位那一档**（brackets[0]）的值。
   * 真正下单时的名义价值如果更大，`setLeverage` 会以 `-2027`/`-2028` 拒回来，
   * 那时再降 —— **宁可在这里给一个偏乐观的上界，也不要凭空收紧模型的可用空间**。
   *
   * 返回 `null` = **不知道**（读失败、dry-run、或响应形状不认识）。
   * 调用方据此退回"只用配置的上限" —— 读不到档位不该让交易停下来。
   */
  async getMaxLeverage(symbol: string): Promise<number | null> {
    if (this.dryRun) return null;
    const normalized = normalizeSymbol(symbol);
    try {
      const rows = await this.rest.signedRequest<
        Array<{ symbol: string; brackets: Array<{ initialLeverage: number; notionalCap: number }> }>
      >('GET', '/fapi/v1/leverageBracket', { symbol: normalized });
      const row = rows.find((r) => r.symbol === normalized) ?? rows[0];
      if (!row || !Array.isArray(row.brackets) || row.brackets.length === 0) return null;
      /*
       * 第一档 = 名义价值最小的那一档 = 允许杠杆最高的那一档。
       * 不假设它已排序：取 `initialLeverage` 的最大值更稳。
       */
      const best = row.brackets.reduce(
        (max, b) => (Number(b.initialLeverage) > max ? Number(b.initialLeverage) : max),
        0,
      );
      return best > 0 ? best : null;
    } catch (error) {
      log.warn(`读取 ${normalized} 的杠杆档位失败（本轮只用配置上限）：${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Set leverage for a symbol.
   *
   * `-4046` ("no need to change leverage") is benign; `-4168` means open orders
   * block the change, which is not fatal because sizing is clamped anyway.
   */
  async setLeverage(
    symbol: string,
    leverage: number,
  ): Promise<{ ok: boolean; leverage: number; note?: string }> {
    const normalized = normalizeSymbol(symbol);
    if (this.dryRun) return { ok: true, leverage };

    const current = await this.getPositions(normalized);
    if (current.length > 0) {
      const currentLev = current[0]?.leverage ?? 0;
      if (currentLev > 0 && currentLev === leverage) {
        return { ok: true, leverage: currentLev };
      }
      /*
       * 已有持仓时：禁止静默提高杠杆（防拉近强平价）；允许向更低杠杆安全降档
       * （Binance USDⓈ-M 支持持仓降杠杆，若余额不足或挂单阻挡由交易所拒回）。
       */
      if (currentLev > 0 && leverage > currentLev) {
        return {
          ok: false,
          leverage: currentLev,
          note: `${normalized} 已有持仓（${currentLev}x），持仓期间禁止提高杠杆至 ${leverage}x`,
        };
      }
    }

    try {
      const response = await this.rest.signedRequest<{ leverage: number; symbol: string }>(
        'POST',
        '/fapi/v1/leverage',
        { symbol: normalized, leverage },
      );
      return { ok: true, leverage: Number(response.leverage) || leverage };
    } catch (error) {
      if (error instanceof BinanceApiError) {
        if (error.code === -4046) return { ok: true, leverage };
        if (error.code === -4168) {
          return {
            ok: false,
            leverage,
            note: `${normalized} 有挂单未成交，杠杆保持不变`,
          };
        }
        /*
         * ⚠️ **"你这个杠杆不允许"是一个可以挽救的失败，不该让整轮开仓白跑。**
         *
         * 交易所拒绝杠杆有几个码，语义都是"太高了"，而**上限它自己会说出来**：
         *
         *   · `-4203` Change leverage failed（该账户/该档位不允许这个值）
         *   · `-4205` 超出账户允许的最大杠杆（**开户未满 30 天**在这一档）
         *   · `-4209` Current symbol max leverage limit is %sx（**消息里带数字**）
         *   · `-4421` **Subaccounts are restricted from using leverage greater than 5x**
         *     —— **子账户的账户级硬限制**，消息里同样带数字。
         *
         * ## 为什么 `-4421` 必须在这里（2026-10-02 实测漏掉它）
         *
         * 线上日志：
         *
         *     open_long ETHUSDT 执行失败：币安错误 -4421：
         *     Subaccounts are restricted from using leverage greater than 5x.
         *
         * 币安自 2025-08-12 起对"普通用户创建的**子账户**"限制 5x。而 `leverageBracket`
         * 只反映 **symbol 那一层**（实测 BTC 150x、山寨 75x）—— **账户级那一层它看不到**。
         * 所以配置里写着 20x 时，事前没有任何本地信息能拦住它，**只有这条错误消息知道**。
         *
         * 漏掉它的后果是**整轮开仓作废**（模型提案合规、风控放行、交易所拒绝），
         * 而模型下一轮会照样再试一次 —— 这正是用户说的那种"系统不会自己处理"。
         */
        if (
          error.code === -4203 ||
          error.code === -4205 ||
          error.code === -4209 ||
          error.code === -4421
        ) {
          const admitted = parseAdmittedLeverage(error.message);
          const target = admitted ?? Math.max(1, Math.floor(leverage / 2));
          if (target < leverage) {
            const retry = await this.retryLeverage(normalized, target);
            if (retry !== null) {
              return {
                ok: true,
                leverage: retry,
                note:
                  `${normalized} 的杠杆从 ${leverage}x 降到 ${retry}x` +
                  `（交易所不允许更高${admitted !== null ? `，它自己说的上限是 ${admitted}x` : ''}）。`,
              };
            }
          }
        }
      }
      throw error;
    }
  }

  /**
   * 逐级降到交易所接受为止。返回**实际设上的杠杆**，全都不行时返回 `null`。
   *
   * 二分而不是每次减 1：一个 20x 的请求最多 5 次请求就能落到 1x，
   * 而"每次减 1"最坏是 19 次。这个方法只在**已经被拒之后**才跑，所以
   * 正常路径（一次成功）完全不受影响。
   */
  private async retryLeverage(symbol: string, from: number): Promise<number | null> {
    let high = from;
    let low = 1;
    let best: number | null = null;
    for (let attempt = 0; attempt < 6 && low <= high; attempt += 1) {
      const mid = Math.floor((low + high) / 2);
      try {
        await this.rest.signedRequest('POST', '/fapi/v1/leverage', { symbol, leverage: mid });
        best = mid;
        low = mid + 1;
      } catch (retryError) {
        if (retryError instanceof BinanceApiError && retryError.code === -4168) {
          /* 有挂单挡住了 —— 那不是"杠杆太高"，再降也没用。 */
          return best;
        }
        high = mid - 1;
      }
    }
    return best;
  }

  /** Set margin type for a symbol. Cannot change while positions are open. */
  async setMarginType(symbol: string, marginType: 'ISOLATED' | 'CROSSED'): Promise<boolean> {
    if (this.dryRun) return true;
    const normalized = normalizeSymbol(symbol);
    try {
      await this.rest.signedRequest('POST', '/fapi/v1/marginType', {
        symbol: normalized,
        marginType,
      });
      return true;
    } catch (error) {
      if (error instanceof BinanceApiError && error.code === -4046) return true;
      if (error instanceof BinanceApiError && error.code === -4047) return false;
      log.warn(`设置 ${normalized} 的保证金模式为 ${marginType} 失败：${(error as Error).message}`);
      return false;
    }
  }

  /* ---------------------------------------------------------------------- */
  /*  Order placement                                                        */
  /* ---------------------------------------------------------------------- */

  /**
   * Place an order of any type, routing conditional types to the Algo API.
   *
   * **Every value is normalised here, before it leaves the process.** Quantity is
   * floored to `stepSize`, limit and trigger prices are snapped to `tickSize`,
   * and a trigger is kept on the side of the market its order type requires.
   *
   * This is deliberately not the caller's responsibility. A previous version
   * trusted the risk engine to have produced valid numbers — but the risk engine
   * only guarantees the *direction* of a stop, not its tick alignment, so the
   * exchange rejected every stop with `-1111 Precision is over the maximum
   * defined for this asset` and positions ran unprotected. The adapter is the
   * only layer that both knows the symbol filters and is on the path of every
   * order, which makes it the right place for this.
   */
  async placeOrder(request: PlaceOrderRequest): Promise<PlacedOrder> {
    const symbol = normalizeSymbol(request.symbol);
    const isConditional = CONDITIONAL_ORDER_TYPES.has(request.type);

    const normalised: PlaceOrderRequest = { ...request, symbol };

    // 限价单入口即拦截非正/非有限价格；BUY 向上、SELL 向下取整先于名义价值校验，
    // 确保 BUY 限价向下取整后仍满足 minNotional（#154 P2 #13）。
    if (!isConditional) {
      if (request.type === 'LIMIT') {
        if (!(typeof request.price === 'number' && Number.isFinite(request.price) && request.price > 0)) {
          throw new Error(`${symbol} 的 LIMIT 委托缺少有效的正限价（price=${String(request.price)}）`);
        }
      }
      if (typeof request.price === 'number' && Number.isFinite(request.price) && request.price > 0) {
        // A buy limit must not round up into a worse price, nor a sell limit down.
        const roundedPrice = this.registry.roundLimitPrice(
          symbol,
          request.price,
          request.side === 'BUY' ? 'down' : 'up',
        );
        if (request.type === 'LIMIT' && !(Number.isFinite(roundedPrice) && roundedPrice > 0)) {
          throw new Error(
            `${symbol} 的限价 ${request.price} 按步长 ${this.registry.require(symbol).tickSize} 取整后为 0`,
          );
        }
        normalised.price = roundedPrice;
      }
    }

    // Quantity: always floor, so rounding can never ask for more than intended.
    if (typeof request.quantity === 'number' && request.quantity > 0) {
      const rounded = this.registry.roundQuantity(symbol, request.quantity);
      if (rounded <= 0) {
        throw new Error(
          `${symbol} 的下单数量 ${request.quantity} 按步长 ${this.registry.require(symbol).stepSize} 取整后为 0`,
        );
      }
      normalised.quantity = rounded;

      /*
       * 取整后的名义价值必须仍然达到交易所的下限。
       *
       * ⚠️ 这一条是实测撞出来的：风控校验的是**取整之前**的名义价值，
       * 于是"6 USDT ≥ 5 USDT"通过了，而按步长向下取整之后真正发出去的名义
       * 已经低于 5 —— 交易所拒单：`-4164 Order's notional must be no smaller than 5`。
       *
       * **风控只保证方向与量级，不保证精度**（这一点在 `placeOrder` 的类注释里
       * 已经写着，同样的道理适用于名义价值而不只是触发价）。适配器是唯一同时
       * 知道合约过滤器、又在每一张订单路径上的层 —— 所以判定在这里。
       *
       * **为什么本地判定比让交易所拒绝更重要**：
       * `-4164` 只告诉操作员"名义太小"，看不出是**取整**造成的，
       * 也看不出差了多少。这里把三个数字（实际名义、下限、步长）一次说清，
       * 让"为什么这张单下不出去"变成一个可定位的问题。
       */
      /*
       * ⚠️ **`closePosition` 的单必须豁免这个检查。**
       *
       * 币安的错误信息里那句「unless you choose reduce only」就是这个意思：
       * `closePosition: true` 的条件单只用于平掉既有仓位，**不受名义下限约束**。
       *
       * 我们的止损/止盈正是这么挂的（`placeProtection` 传 `closePosition: true`）。
       * 如果这里把它们一起拒掉，**仓位会失去保护** ——
       * 那是 §2.6 说的最糟状态，而且比"名义太小下不出去"严重得多。
       */
      /*
       * ⚠️ **市价单也必须能算出参考价。**
       *
       * 原来的写法是 `request.price ?? request.triggerPrice ?? 0`，而**开仓用的是市价单**
       * —— 它既没有 `price` 也没有 `triggerPrice`，于是 `refPrice` 恒为 0、
       * **整个名义检查被静默跳过**。实测里 `-4164` 因此仍然反复出现：
       * 那个检查对"市价开仓"从来没运行过，而市价开仓正是最常见的路径。
       *
       * **一次「加了检查但检查不生效」比没有检查更糟** ——
       * 它会让人（包括我自己）以为问题已经堵住了。
       *
       * 所以价格取不到时**主动去问交易所**（与下面条件单分支用的是同一个方法）。
       * 拿不到标记价时**放行而不是拒绝**：一个取不到价格的网络问题，
       * 不该让一笔合法订单下不出去 —— 那种情况交给交易所去判。
       */
      /*
       * ⚠️ **`reduceOnly` 也必须豁免 —— 它和 `closePosition` 是同一句话。**
       *
       * 币安原文是「unless you choose reduce only」：只减仓的委托不受名义下限
       * 约束（它不会增加敞口）。这里原来只豁免了 `closePosition`，于是
       * **一个部分平仓后剩下的残仓（名义 < 5/20/50 USDT）永远平不掉**：
       * `executeClose` / `emergencyFlatten` 在发单**之前**就抛"名义价值不足"，
       * 仓位 stranded 在交易所上，而系统只能打一条"需要人工介入"。
       *
       * 一个退不出去的仓位比一条被拒的委托危险得多 —— 所以豁免。
       */
      const exemptFromMinNotional =
        request.closePosition === true || request.reduceOnly === true;

      let refPrice =
        normalised.price && normalised.price > 0 ? normalised.price : request.triggerPrice ?? 0;
      if (!(refPrice > 0) && !exemptFromMinNotional) {
        refPrice = await this.getMarkPrice(symbol).catch(() => 0);
      }
      if (refPrice > 0 && !exemptFromMinNotional) {
        const info = this.registry.require(symbol);
        const notional = rounded * refPrice;
        if (info.minNotional > 0 && notional < info.minNotional) {
          /* 用向上取整 `roundQuantityUp` 给出真正能达到 minNotional 的最小数量。 */
          const rawNeeded = info.minNotional / refPrice;
          const floorNeeded = this.registry.roundQuantity(symbol, rawNeeded);
          const neededQty =
            floorNeeded * refPrice >= info.minNotional
              ? floorNeeded
              : this.registry.roundQuantityUp(symbol, rawNeeded);
          /*
           * 说清"需要多少数量"而不只是"不够"：如果连**下限对应的数量**取整后
           * 仍然不足，那这一类标的在这个价位上根本开不出来（步长太粗），
           * 那是与"仓位太小"完全不同的结论，操作员该做的是换标的而不是加仓。
           */
          const bumpNote =
            neededQty >= rounded
              ? `至少需要 ${neededQty}（按 ${info.stepSize} 步长）`
              : `按 ${info.stepSize} 步长取整后无法达到下限 —— 该标的在当前价位开不出来`;
          throw new Error(
            `${symbol} 的名义价值不足：${rounded} × ${refPrice} = ${notional.toFixed(4)} USDT，` +
              `低于交易所下限 ${info.minNotional} USDT。${bumpNote}。` +
              `（数量 ${request.quantity} 按步长取整为 ${rounded} 之后才不足 —— 调整仓位时要把这一步算进去。）`,
          );
        }
      }
    }

    if (isConditional) {
      if (!(request.triggerPrice && request.triggerPrice > 0)) {
        throw new Error(`条件单 ${request.type} 缺少触发价`);
      }
      // The mark price is needed to keep the trigger on the correct side after
      // rounding, so fetch it rather than assuming.
      const markPrice = await this.getMarkPrice(symbol).catch(() => 0);
      normalised.triggerPrice = this.registry.roundTriggerPrice(
        symbol,
        request.triggerPrice,
        request.type,
        request.side,
        markPrice,
      );

      /*
       * ⚠️ **标记价取不到时放行，而不是当成"会立即触发"拒绝** —— 与上面名义检查
       * 的 `if (refPrice > 0 && …)` 是同一个模式，也与 `autoTrader` 调用方自己的
       * `markNow > 0 &&` 守卫一致。
       *
       * `isValidTrigger()` 的第一行是 `!(marketPrice > 0) → false`，所以
       * `markPrice === 0`（`getMarkPrice` 两个数据源都取不到）会让**任何**合法
       * 触发价都被判成"会立即触发"。那是一个网络故障，却会把一笔健康的持仓
       * 按 `requireStopLoss` 触发**不必要的紧急全平** —— 真实滑点 + taker 手续费，
       * 而且审计里记的还是误导性的原因。
       *
       * 放行不等于不校验：交易所仍会用自己的标记价判 `-2021`，那是权威判定。
       */
      if (
        markPrice > 0 &&
        !this.registry.isValidTrigger(normalised.triggerPrice, request.type, request.side, markPrice)
      ) {
        // Refuse locally with a clear message rather than letting Binance answer
        // `-2021 Order would immediately trigger`, which says nothing about why.
        throw new Error(
          `${symbol} 的 ${request.type} 触发价 ${normalised.triggerPrice} 会立即触发（当前标记价 ${markPrice}），已拒绝下单`,
        );
      }
    }

    if (isConditional) return this.placeAlgoOrder(normalised as PlaceOrderRequest & { symbol: string });
    return this.placeStandardOrder(normalised as PlaceOrderRequest & { symbol: string });
  }

  private async placeStandardOrder(request: PlaceOrderRequest & { symbol: string }): Promise<PlacedOrder> {
    const params: Record<string, unknown> = {
      symbol: request.symbol,
      side: request.side,
      type: request.type,
      // One-way mode: always BOTH. Never send a signed quantity.
      positionSide: 'BOTH',
      newClientOrderId: request.clientOrderId,
    };

    if (request.type === 'MARKET') {
      // `quoteOrderQty` is not supported on USDⓈ-M futures; `quantity` is required.
      params.quantity = request.quantity;
      if (request.reduceOnly) params.reduceOnly = true;
    } else {
      params.quantity = request.quantity;
      params.price = request.price;
      params.timeInForce = request.timeInForce ?? 'GTC';
      params.reduceOnly = request.reduceOnly ?? false;
    }

    if (this.dryRun) return this.simulateStandard(request);

    let response: BinanceOrderResponse;
    try {
      response = await this.rest.signedRequest<BinanceOrderResponse>(
        'POST',
        '/fapi/v1/order',
        params,
        /*
         * ⚠️ **下单请求绝不因为"结果未知"而重发。**
         *
         * 类注释（见文件头）承诺的是 "Never blind-retry an order" —— 而这条承诺
         * 原来只停在注释里：`signedRequest` 对所有请求一视同仁地重试 3 次，
         * 于是**一次传输超时（`AbortSignal.timeout`）就会把同一张市价单再发一遍**。
         * 若第一张其实已经成交，`newClientOrderId` 不会挡住它（币安只要求该 id 在
         * **未成交委托**中唯一）→ **仓位翻倍，而且多出来的那一半没有保护单**。
         *
         * `avoidAmbiguousRetry` 只屏蔽"结果未知"的重试（传输层错误、5xx）；
         * `-1021` 时钟漂移与 `429` 限流仍然重试 —— 那两个是**明确未被接受**，
         * 重发是安全的，而时钟漂移的重试正是下单能正常工作所依赖的。
         */
        { avoidAmbiguousRetry: true },
      );
    } catch (error) {
      if (!request.clientOrderId || !isAmbiguousPlacementError(error)) throw error;
      const recovered = await this.recoverStandardOrder(request.symbol, request.clientOrderId);
      if (!recovered) throw error;
      log.warn(
        `recovered ${request.symbol} order via origClientOrderId=${request.clientOrderId} → orderId=${recovered.orderId}`,
      );
      response = recovered;
    }
    log.debug(`order ${request.type} ${request.side} ${request.symbol} → ${response.status}`, {
      orderId: response.orderId,
      qty: response.origQty,
      avgPrice: response.avgPrice,
    });
    const normalized = normalizeStandard(response);
    if (normalized.price === undefined && typeof request.price === 'number' && request.price > 0) {
      normalized.price = request.price;
    }
    return normalized;
  }

  /**
   * Place a conditional order on the Algo Order API.
   *
   * `closePosition=true` must not be combined with `quantity` or `reduceOnly`,
   * so those are stripped rather than sent and rejected.
   */
  private async placeAlgoOrder(request: PlaceOrderRequest & { symbol: string }): Promise<PlacedOrder> {
    const params: Record<string, unknown> = {
      algoType: 'CONDITIONAL',
      symbol: request.symbol,
      side: request.side,
      type: request.type,
      positionSide: 'BOTH',
      // The Algo API calls this `triggerPrice`; `stopPrice` is response-only now.
      triggerPrice: request.triggerPrice,
      workingType: request.workingType ?? 'MARK_PRICE',
      priceProtect: request.priceProtect ?? true,
      clientAlgoId: request.clientOrderId,
    };

    if (request.closePosition) {
      params.closePosition = true;
    } else {
      params.quantity = request.quantity;
      params.reduceOnly = request.reduceOnly ?? true;
    }

    if (this.dryRun) return this.simulateAlgo(request);

    let response: BinanceAlgoOrderResponse;
    try {
      response = await this.rest.signedRequest<BinanceAlgoOrderResponse>(
        'POST',
        '/fapi/v1/algoOrder',
        params,
        // 与普通下单同理：条件单「结果未知」时重发，可能挂出两张保护单。
        { avoidAmbiguousRetry: true },
      );
    } catch (error) {
      if (!request.clientOrderId || !isAmbiguousPlacementError(error)) throw error;
      const recovered = await this.recoverAlgoOrder(request.clientOrderId);
      if (!recovered) throw error;
      log.warn(
        `recovered ${request.symbol} algo order via clientAlgoId=${request.clientOrderId} → algoId=${recovered.algoId}`,
      );
      response = recovered;
    }
    log.debug(
      `algo ${request.type} ${request.side} ${request.symbol} trigger=${response.triggerPrice} → ${response.algoStatus}`,
      { algoId: response.algoId, closePosition: response.closePosition },
    );
    const normalized = normalizeAlgo(response);
    if (
      normalized.triggerPrice === undefined &&
      typeof request.triggerPrice === 'number' &&
      request.triggerPrice > 0
    ) {
      normalized.triggerPrice = request.triggerPrice;
    }
    return normalized;
  }

  /* ---------------------------------------------------------------------- */
  /*  Order queries                                                          */
  /* ---------------------------------------------------------------------- */

  /**
   * 还挂着的普通委托。
   *
   * 模拟盘返回**本地模拟挂单**（`simulatedRestingOrders`）—— 那才是"这个机器人还
   * 挂着什么"的真相；去问交易所只会读到别人的单（2026-11-09）。
   */
  async getOpenOrders(symbol?: string): Promise<BinanceOrderResponse[]> {
    if (this.dryRun) {
      const wanted = symbol ? normalizeSymbol(symbol) : null;
      const out: BinanceOrderResponse[] = [];
      for (const order of this.simulatedRestingOrders.values()) {
        if (wanted !== null && order.symbol !== wanted) continue;
        const refreshed = await this.refreshSimulatedOrder(order);
        if (refreshed.status === 'NEW') out.push(this.simulatedResponse(refreshed));
      }
      return out;
    }
    return this.rest.signedRequest<BinanceOrderResponse[]>(
      'GET',
      '/fapi/v1/openOrders',
      symbol ? { symbol: normalizeSymbol(symbol) } : {},
    );
  }

  /**
   * 查**单张普通订单**（`GET /fapi/v1/order`）。
   *
   * ## 为什么需要它 —— 限价入场
   *
   * `getOpenOrders` 只能回答"它**还挂着**吗"，回答不了"它**成交了吗**"：
   * 一张已经成交的限价单会从挂单列表里消失，和"被撤销"长得一模一样。
   *
   * 而限价入场要的恰恰是后者 —— 挂单之后系统必须能问出三种结果：
   * **成交了**（转正成持仓）、**撤了/过期了**（从未成为持仓）、**还挂着**（继续等）。
   *
   * 与 `getAlgoOrder` 同一个形状：读不到返回 `null`，由调用方决定"下一轮再问"，
   * **不让一次读失败被误当成一种结论**。
   */
  async getOrder(symbol: string, orderId: string | number): Promise<BinanceOrderResponse | null> {
    /*
     * 模拟盘：按模拟挂单账回答「还挂着 / 成交了 / 被撤了」，并在**每次查询时**
     * 按当前标记价推进撮合（见 `SimulatedRestingOrder` 的注释）。
     *
     * ⚠️ 不认识的单号返回 `null`（= "本进程不知道这张单"）——**不要**编一个 `NEW`
     * 出来：调用方（限价入场结算）把 `null` 读成"下一轮再问"，而编出来的状态
     * 会让一张其实已经不存在的单永远挂着。
     */
    if (this.dryRun) {
      const order = this.simulatedRestingOrders.get(String(orderId));
      if (!order || order.symbol !== normalizeSymbol(symbol)) return null;
      return this.simulatedResponse(await this.refreshSimulatedOrder(order));
    }
    try {
      return await this.rest.signedRequest<BinanceOrderResponse>('GET', '/fapi/v1/order', {
        symbol: normalizeSymbol(symbol),
        orderId,
      });
    } catch (error) {
      const message = (error as Error).message ?? '';
      const isNotFound =
        (error instanceof BinanceApiError && (error.httpStatus === 404 || error.code === -2013)) ||
        /-2013\b/.test(message) ||
        /order does not exist/i.test(message);
      if (isNotFound) {
        log.debug(`getOrder(${symbol}, ${orderId}) not found: ${message}`);
        return null;
      }
      throw error;
    }
  }

  private async recoverStandardOrder(
    symbol: string,
    origClientOrderId: string,
  ): Promise<BinanceOrderResponse | null> {
    try {
      const found = await this.rest.signedRequest<BinanceOrderResponse>('GET', '/fapi/v1/order', {
        symbol,
        origClientOrderId,
      });
      return found && found.orderId ? found : null;
    } catch {
      return null;
    }
  }

  private async recoverAlgoOrder(clientAlgoId: string): Promise<BinanceAlgoOrderResponse | null> {
    try {
      const found = await this.rest.signedRequest<BinanceAlgoOrderResponse>('GET', '/fapi/v1/algoOrder', {
        clientAlgoId,
      });
      return found && found.algoId ? found : null;
    } catch {
      return null;
    }
  }

  /**
   * Open algo orders. Weight 1 with a symbol, **40 without** — so this is always
   * called per symbol.
   *
   * 模拟盘返回空数组：模拟盘的保护单只是**本地账本里的价位 + 单号**
   *（`positions.stop_order_id` / `settleDryRunPositions` 按标记价判触发），
   * 从来没有发到交易所。所以"交易所上有没有活着的条件单"这个问题在模拟盘下
   * 没有信息 —— 调用方（如 `hasLiveStop`）必须按 `isDryRun` 换用本地口径，
   * **不能**把这里的 `[]` 读成"仓位没有保护"（那会导致模拟盘每轮误平仓位）。
   */
  async getOpenAlgoOrders(symbol?: string): Promise<BinanceAlgoOrderResponse[]> {
    if (this.dryRun) return [];
    const response = await this.rest.signedRequest<BinanceAlgoOrderResponse[] | { orders?: BinanceAlgoOrderResponse[] }>(
      'GET',
      '/fapi/v1/openAlgoOrders',
      symbol ? { symbol: normalizeSymbol(symbol), algoType: 'CONDITIONAL' } : { algoType: 'CONDITIONAL' },
    );
    if (Array.isArray(response)) return response;
    return response.orders ?? [];
  }

  /**
   * Query a single algo order, including ones that are no longer open.
   *
   * This is the **only** reliable way to tell a stop that fired from a target
   * that fired: once the position closes, Binance removes the surviving
   * `closePosition` order too, so both ids disappear from `openAlgoOrders` and
   * their absence cannot distinguish them. The triggered order reports
   * `FINISHED` (or `TRIGGERED`); the other reports `CANCELED`/`EXPIRED`.
   */
  /**
   * 查一张条件单（含**已经不在挂单列表里**的那些）。
   *
   * ## ⚠️ 2026-10-14：区分"读失败"与"交易所说它不存在"
   *
   * 原来这个方法的 `catch` 把**所有**错误都变成 `null` —— 而下游
   *（`finalStatusOf`）把 `null` 读成"这一轮不下结论"，于是**静默跳过**。
   *
   * 那个取舍本身是对的（读不到时不该改账），但它有一个**死锁**：
   * ```
   *   交易所真的查不到这张单（-2013 Order does not exist）
   *   → 永远返回 null → 永远跳过 → 那些行【永远】停在 NEW
   * ```
   * 线上实测（`#11`）：**42 条**本地 `NEW` 的条件单，逐个查都回
   * `{"code":-2013,"msg":"Order does not exist."}` —— 而界面一直显示它们"已挂单"。
   *
   * ## 修法：把"交易所明确说它不存在"翻译成一个**可判定的答案**
   *
   * ```
   *   -2013（Order does not exist）→ 返回 'not-found'
   *   其它错误（网络 / 鉴权 / 限流）→ 返回 null（仍然"不下结论"）
   * ```
   * ⚠️ **安全边界不变**：只有交易所**自己说**这张单不存在时，我们才敢写终态。
   * 网络抖动、鉴权失败仍然什么都不写 —— 那些"读不到"与"不存在"是两件事，
   * 而把它们混成一件正是这个 bug 的成因。
   */
  async getAlgoOrder(algoId: string | number): Promise<BinanceAlgoOrderResponse | null | 'not-found'> {
    if (this.dryRun) return null;
    try {
      return await this.rest.signedRequest<BinanceAlgoOrderResponse>('GET', '/fapi/v1/algoOrder', {
        algoId,
      });
    } catch (error) {
      const message = (error as Error).message;
      /*
       * ⚠️ 判据用**错误码**（`-2013`），不用文案 —— 文案会随语言/版本变。
       * 同时兼容 `Order does not exist` 这句（旧响应可能不带 code）。
       */
      if (/-2013\b/.test(message) || /Order does not exist/i.test(message)) {
        return 'not-found';
      }
      log.debug(`getAlgoOrder(${algoId}) failed: ${message}`);
      return null;
    }
  }

  /** Poll a regular order until it reaches a terminal state. */
  async waitForFill(order: PlacedOrder, timeoutMs = this.fillTimeoutMs): Promise<PlacedOrder> {
    if (this.dryRun || order.terminal) return order;

    const deadline = Date.now() + timeoutMs;
    let latest = order;
    let delay = 250;

    while (Date.now() < deadline) {
      await sleep(delay);
      delay = Math.min(delay * 1.5, 1500);
      try {
        latest =
          order.kind === 'order'
            ? normalizeStandard(
                await this.rest.signedRequest<BinanceOrderResponse>('GET', '/fapi/v1/order', {
                  symbol: order.symbol,
                  /*
                   * ⚠️ **用字符串，不要 `Number(order.id)`。**
                   * 币安新版单号 19 位（超过 JS 安全整数）：`Number()` 之后
                   * 末几位就变了，拿它去查会**永远查不到** → 这里会一路轮询到超时、
                   * 把一张其实已经成交的单判成"未确认"。
                   */
                  orderId: order.id,
                }),
              )
            : normalizeAlgo(
                await this.rest.signedRequest<BinanceAlgoOrderResponse>('GET', '/fapi/v1/algoOrder', {
                  algoId: order.id,
                }),
              );
      } catch (error) {
        log.debug(`poll for ${order.kind} ${order.id} failed: ${(error as Error).message}`);
        continue;
      }
      if (latest.terminal) return latest;
    }

    log.warn(`${order.symbol} 的 ${order.kind} 单 #${order.id} 在 ${timeoutMs}ms 内没有进入终态`, {
      status: latest.status,
    });
    return latest;
  }

  /* ---------------------------------------------------------------------- */
  /*  Cancellation                                                           */
  /* ---------------------------------------------------------------------- */

  /**
   * 撤一张单。
   *
   * ⚠️ `orderId` **按字符串原样发送**（接受 number 只为兼容旧调用点）——
   * 19 位单号经 `Number()` 转换会丢精度，那样撤单请求会命中一个**不存在的单号**，
   * 币安回 `-2011`，而这里把 `-2011` 当成"它已经不在交易所了"= 成功 ——
   * 于是系统以为撤掉了，**那张单其实还挂着**。
   */
  async cancelOrder(
    symbol: string,
    orderId: string | number,
    kind: 'order' | 'algo' = 'order',
  ): Promise<boolean> {
    /*
     * 模拟盘：撤掉**本地模拟挂单**（如果有的话）。
     *
     * 不认识的单号仍然返回 `true` —— 与实盘 `-2011`（Unknown order）的语义一致：
     * "它已经不在交易所了"就是撤单想要的结果。模拟盘没有真实单可撤，所以这条
     * 语义正好覆盖"进程重启前的模拟单"。
     */
    if (this.dryRun) {
      const order = this.simulatedRestingOrders.get(String(orderId));
      if (order && order.symbol === normalizeSymbol(symbol) && order.status === 'NEW') {
        order.status = 'CANCELED';
        order.updatedAt = Date.now();
      }
      return true;
    }
    const normalized = normalizeSymbol(symbol);
    try {
      if (kind === 'algo') {
        await this.rest.signedRequest('DELETE', '/fapi/v1/algoOrder', {
          symbol: normalized,
          algoId: orderId,
        });
      } else {
        await this.rest.signedRequest('DELETE', '/fapi/v1/order', {
          symbol: normalized,
          orderId,
        });
      }
      return true;
    } catch (error) {
      // -2011 "Unknown order sent" means it already filled or was cancelled.
      if (error instanceof BinanceApiError && error.code === -2011) return true;
      log.warn(`撤销 ${symbol} 的 ${kind} 单 #${orderId} 失败：${(error as Error).message}`);
      return false;
    }
  }

  /**
   * Cancel every resting order for a symbol — **both** regular and algo.
   *
   * Called immediately before and after any manual exit. A leftover
   * `closePosition` algo order would otherwise fire into a flat book and open a
   * brand new position in the opposite direction.
   *
   * ## 契约：**撤不掉就抛**
   *
   * 这个方法原来把失败**吞成一行 `log.warn`**（`Promise.allSettled` + 只记日志），
   * 于是所有按"它会抛"写出来的调用点都成了**死代码** —— 最典型的是
   * `applyBreakevenGuard` / `executeAdjust` 里的「撤不掉就不要挂新的」：
   * 撤单真的失败时 `catch` 永不触发 → 继续挂新单 → 必然吃 `-4130`
   * （币安不允许同一仓位存在两张条件单）→ 判为"没有有效止损" →
   * 按 §2.6 市价平掉一个**本来有保护、而且可能正在盈利**的仓位。
   * 2026-09-22 那笔 ADAUSDT（净 −0.0166）就是这个形状。
   *
   * 同一条纪律在 `executeClose` 里写对了（`cancelOrder` 的返回值被检查），
   * 在这里漏了：**适配层用"返回值"表达失败、调用层用"异常"表达失败，
   * 两者之间没有类型约束**，编译器抓不到。所以这里统一成异常。
   *
   * `-2011`（Unknown order sent：单子已经成交或被撤）不算失败 —— 那正是
   * "已经不在交易所了"这个我们要的结果。
   */
  async cancelAllOrders(symbol: string): Promise<void> {
    if (this.dryRun) {
      /*
       * 模拟盘：把该标的的本地模拟挂单标成 `CANCELED`。
       *
       * 这**不是**多余动作：模拟盘的限价入场靠 `settlePendingEntries()` 轮询
       * `getOrder()` 推进，而"撤掉之后那张单不能再成交"必须被模拟账记住 ——
       * 否则手工平仓/全部平仓撤单后，下一轮它还会按标记价"成交"出一个幽灵仓位。
       */
      const normalized = normalizeSymbol(symbol);
      const now = Date.now();
      for (const order of this.simulatedRestingOrders.values()) {
        if (order.symbol !== normalized || order.status !== 'NEW') continue;
        order.status = 'CANCELED';
        order.updatedAt = now;
      }
      return;
    }
    const normalized = normalizeSymbol(symbol);

    const results = await Promise.allSettled([
      this.rest.signedRequest('DELETE', '/fapi/v1/allOpenOrders', { symbol: normalized }),
      // Separate endpoint: `allOpenOrders` does not touch algo orders.
      this.rest.signedRequest('DELETE', '/fapi/v1/algoOpenOrders', { symbol: normalized }),
    ]);

    const failures: string[] = [];
    for (const result of results) {
      if (result.status === 'rejected') {
        const error = result.reason as BinanceApiError;
        if (error instanceof BinanceApiError && error.code === -2011) continue;
        const why = error?.message ?? String(error);
        log.warn(`撤销 ${normalized} 的全部挂单时部分失败：${why}`);
        failures.push(why);
      }
    }

    if (failures.length > 0) {
      throw new Error(`撤销 ${normalized} 的挂单失败（${failures.join('；')}）—— 交易所侧可能仍有挂单。`);
    }
  }

  /* ---------------------------------------------------------------------- */
  /*  Fills                                                                  */
  /* ---------------------------------------------------------------------- */

  /** Recent fills for a symbol, used to reconcile fees and realised PnL. */
  async getUserTrades(symbol: string, limit = 50, startTime?: number): Promise<BinanceUserTrade[]> {
    if (this.dryRun) return [];
    const normSymbol = normalizeSymbol(symbol);
    if (typeof startTime === 'number' && Number.isFinite(startTime) && startTime > 0) {
      const from = Math.trunc(startTime);
      const serverNowFn = (this.rest as { serverNowMs?: () => number }).serverNowMs;
      const now = typeof serverNowFn === 'function' ? serverNowFn.call(this.rest) : Date.now();
      const maxWindowMs = 7 * 24 * 60 * 60 * 1000 - 1;
      if (now - from <= maxWindowMs) {
        return this.rest.signedRequest<BinanceUserTrade[]>('GET', '/fapi/v1/userTrades', {
          symbol: normSymbol,
          limit,
          startTime: from,
        });
      }
      const safeLimit = Math.max(0, limit);
      if (safeLimit === 0) return [];
      const seen = new Map<string, BinanceUserTrade>();
      for (let cursor = from; cursor <= now; cursor += maxWindowMs + 1) {
        const endTime = Math.min(cursor + maxWindowMs, now);
        // 单个 7 天窗口若超过 limit 条成交，顺时间向前翻页避免丢弃该窗口后半段最新成交
        let pageCursor = cursor;
        for (let page = 0; page < 10 && pageCursor <= endTime; page += 1) {
          const chunk = await this.rest.signedRequest<BinanceUserTrade[]>('GET', '/fapi/v1/userTrades', {
            symbol: normSymbol,
            limit: safeLimit,
            startTime: pageCursor,
            endTime,
          });
          let maxTime = pageCursor;
          for (const trade of chunk) {
            seen.set(`${String(trade.id)}:${String(trade.orderId)}:${trade.time}`, trade);
            if (trade.time > maxTime) maxTime = trade.time;
          }
          if (chunk.length < safeLimit || maxTime >= endTime) break;
          pageCursor = maxTime + 1;
        }
      }
      // 必须截尾（最新 limit 条），绝不能 .slice(0, limit) 把最新成交全部丢弃
      return [...seen.values()]
        .sort((a, b) => a.time - b.time)
        .slice(-safeLimit);
    }
    return this.rest.signedRequest<BinanceUserTrade[]>('GET', '/fapi/v1/userTrades', {
      symbol: normSymbol,
      limit,
    });
  }

  /**
   * The account's income ledger — realised PnL, commission, funding, transfers.
   *
   * The runtime reads it to discover symbols it may have missed and to attribute
   * funding fees, neither of which is visible in the order flow.
   */
  async getIncome(options: {
    startTime: number;
    endTime?: number;
    symbol?: string;
    incomeType?: string;
  }): Promise<BinanceIncome[]> {
    if (this.dryRun) return [];
    return fetchIncome(this.rest, options);
  }

  /** Mark price straight from the exchange — reads 0-weight WS `!markPrice@arr@1s` first when live. */
  async getMarkPrice(symbol: string): Promise<number> {
    const normalized = normalizeSymbol(symbol);
    const liveMark = getSharedMarketStreams().getLiveMarkInfo(normalized, 5_000);
    if (liveMark && Number.isFinite(liveMark.markPrice) && liveMark.markPrice > 0) {
      return liveMark.markPrice;
    }
    const [premium] = await this.market.premiumIndex(symbol);
    const value = Number(premium?.markPrice);
    if (Number.isFinite(value) && value > 0) return value;
    const [ticker] = await this.market.ticker24h(symbol);
    return Number(ticker?.lastPrice) || 0;
  }

  /* ---------------------------------------------------------------------- */
  /*  Dry-run simulation                                                     */
  /* ---------------------------------------------------------------------- */

  /**
   * 模拟盘下单：MARKET 立即成交；**LIMIT 走最小撮合语义**。
   *
   * 见 `SimulatedRestingOrder` 的注释 —— 限价单不再被当成"立即成交的市价单"。
   */
  private async simulateStandard(request: PlaceOrderRequest & { symbol: string }): Promise<PlacedOrder> {
    if (request.type === 'LIMIT') return this.simulateLimit(request);

    const markPrice = (await this.getMarkPrice(request.symbol)) || request.price || 0;
    const slippage = paperSlippageRate();
    const fillPrice = applyPaperSlippage(markPrice, request.side, slippage);
    const at = Date.now();
    const qty = request.quantity ?? 0;

    log.info(
      `[dry-run] ${request.type} ${request.side} ${request.symbol} qty=${qty} @ ~${fillPrice}` +
        (slippage > 0 ? ` (mark=${markPrice}, slip=${(slippage * 100).toFixed(3)}%)` : ''),
    );

    const orderId = at * 100 + ((this.simulatedOrderSeq += 1) % 100);
    const response: BinanceOrderResponse = {
      clientOrderId: request.clientOrderId ?? `dry-${orderId}`,
      cumQty: String(qty),
      cumQuote: String(qty * fillPrice),
      executedQty: String(qty),
      orderId,
      avgPrice: String(fillPrice),
      origQty: String(qty),
      price: String(request.price ?? 0),
      reduceOnly: request.reduceOnly ?? false,
      side: request.side,
      positionSide: 'BOTH',
      status: 'FILLED',
      stopPrice: '0',
      closePosition: false,
      symbol: request.symbol,
      timeInForce: request.timeInForce ?? 'GTC',
      type: request.type as BinanceOrderType,
      origType: request.type as BinanceOrderType,
      updateTime: at,
      workingType: 'MARK_PRICE',
      priceProtect: false,
    };
    return normalizeStandard(response);
  }

  /** 模拟盘的 LIMIT 单：优先用实时盘口 BBO 判穿价/GTX `-5022`，BBO 不可用时回退标记价。 */
  private async simulateLimit(request: PlaceOrderRequest & { symbol: string }): Promise<PlacedOrder> {
    this.pruneSimulatedOrders();
    const at = Date.now();
    const quantity = request.quantity ?? 0;
    const limitPrice = request.price ?? 0;
    if (!(Number.isFinite(limitPrice) && limitPrice > 0)) {
      throw new Error(`${request.symbol} 的 LIMIT 模拟委托缺少有效的正限价（price=${String(request.price)}）`);
    }

    // 优先读取实时盘口 BBO（0 权重共享 WS -> market.bookTicker），消除标记价基差噪声导致的误拒 -5022
    const wsBbo = getSharedMarketStreams().getLiveBookTicker(request.symbol, 5_000);
    const restBbo =
      wsBbo ??
      (typeof this.market.bookTicker === 'function'
        ? await this.market.bookTicker(request.symbol).catch(() => null)
        : null);
    const hasBbo =
      restBbo !== null &&
      Number.isFinite(restBbo.bidPrice) &&
      restBbo.bidPrice > 0 &&
      Number.isFinite(restBbo.askPrice) &&
      restBbo.askPrice > 0 &&
      restBbo.bidPrice <= restBbo.askPrice;

    const markPrice = hasBbo ? 0 : (await this.getMarkPrice(request.symbol)) || 0;
    const tif = request.timeInForce ?? 'GTC';
    const touched = hasBbo
      ? request.side === 'BUY'
        ? limitPrice >= restBbo.askPrice
        : limitPrice <= restBbo.bidPrice
      : markPrice > 0 && (request.side === 'BUY' ? limitPrice >= markPrice : limitPrice <= markPrice);

    if (tif === 'GTX' && touched) {
      const refDesc = hasBbo
        ? request.side === 'BUY'
          ? `bestAsk=${restBbo.askPrice}`
          : `bestBid=${restBbo.bidPrice}`
        : `mark=${markPrice}`;
      throw new BinanceApiError(
        -5022,
        `Post Only order will be rejected because it would immediately match (limit=${limitPrice}, ${refDesc})`,
        400,
        null,
        '/fapi/v1/order',
      );
    }

    const isImmediateOnly = tif === 'IOC' || tif === 'FOK';
    const status: SimulatedRestingOrder['status'] = touched
      ? 'FILLED'
      : isImmediateOnly
        ? 'EXPIRED'
        : 'NEW';
    const order: SimulatedRestingOrder = {
      /*
       * 单号用 `Date.now() * 100 + 序号`：仍在 Number 安全整数范围内
       * （1.78e14 < 9e15），于是投影回响应时不必牺牲精度 —— 与实盘单号一样是
       * 一个"能原样往返"的整数。`% 100` 保证同一毫秒内多张单不撞号。
       */
      orderId: String(at * 100 + ((this.simulatedOrderSeq += 1) % 100)),
      clientOrderId: request.clientOrderId ?? `dry-limit-${at}`,
      symbol: request.symbol,
      side: request.side,
      quantity,
      limitPrice,
      timeInForce: tif,
      reduceOnly: request.reduceOnly ?? false,
      status,
      filledQty: touched ? quantity : 0,
      /* 成交价用**委托价**：不假设限价单会以更优的价格成交（保守口径）。 */
      avgPrice: touched ? limitPrice : 0,
      updatedAt: at,
    };
    if (status !== 'EXPIRED') {
      this.simulatedRestingOrders.set(order.orderId, order);
    }

    const refLog = hasBbo
      ? `bbo=${restBbo.bidPrice}/${restBbo.askPrice}`
      : `mark=${markPrice}`;
    log.info(
      `[dry-run] LIMIT ${request.side} ${request.symbol} qty=${quantity} limit=${limitPrice} tif=${tif} ` +
        `${refLog} → ${touched ? `FILLED @ ${limitPrice}` : isImmediateOnly ? 'EXPIRED（未立即成交已撤）' : 'NEW（挂单等待）'}`,
    );
    return normalizeStandard(this.simulatedResponse(order));
  }

  /**
   * 按**当前标记价**推进一张模拟挂单的撮合状态，返回更新后的那一份。
   *
   * 只推进 `NEW` 的单；`FILLED` / `CANCELED` 是终态。标记价读不到时**保持 NEW** ——
   * 读不到不等于没触及（宁可多等，也不要凭空成交）。
   */
  private async refreshSimulatedOrder(order: SimulatedRestingOrder): Promise<SimulatedRestingOrder> {
    if (order.status !== 'NEW') return order;
    const markPrice = await this.getMarkPrice(order.symbol).catch(() => 0);
    if (!(markPrice > 0)) return order;
    const touched =
      order.side === 'BUY' ? order.limitPrice >= markPrice : order.limitPrice <= markPrice;
    if (!touched) return order;
    order.status = 'FILLED';
    order.filledQty = order.quantity;
    order.avgPrice = order.limitPrice;
    order.updatedAt = Date.now();
    log.info(
      `[dry-run] LIMIT ${order.side} ${order.symbol} 触及 ${order.limitPrice}（标记价 ${markPrice}）` +
        ` → FILLED ${order.quantity} @ ${order.limitPrice}`,
    );
    return order;
  }

  /** 把模拟挂单投影成与真实响应同形的 `BinanceOrderResponse`。 */
  private simulatedResponse(order: SimulatedRestingOrder): BinanceOrderResponse {
    return {
      clientOrderId: order.clientOrderId,
      cumQty: String(order.filledQty),
      cumQuote: String(order.filledQty * order.avgPrice),
      executedQty: String(order.filledQty),
      orderId: Number(order.orderId),
      avgPrice: String(order.avgPrice),
      origQty: String(order.quantity),
      price: String(order.limitPrice),
      reduceOnly: order.reduceOnly,
      side: order.side,
      positionSide: 'BOTH',
      status: order.status,
      stopPrice: '0',
      closePosition: false,
      symbol: order.symbol,
      timeInForce: order.timeInForce,
      type: 'LIMIT',
      origType: 'LIMIT',
      updateTime: order.updatedAt,
      workingType: 'MARK_PRICE',
      priceProtect: false,
    } as BinanceOrderResponse;
  }

  /**
   * 清掉很久以前的**终态**模拟挂单，避免 7×24 长跑时这张表无限增长。
   *
   * ⚠️ 只删 `FILLED` / `CANCELED` 且超过 1 小时的：还在 `NEW` 的单必须留着
   * （它是未成交委托的唯一真相）；刚终态的单也留着，因为调用方可能紧接着要
   * `getOrder()` 确认成交/撤销（`settlePendingEntries` / `expireStalePendingEntries`
   * 都是"查到结果之后才关本地记录"）。
   *
   * 数量阈值 200 只是"平时不扫"的优化，不是正确性边界 —— 删掉的都是早已结清、
   * 且没有任何本地 pending 行还会引用的单（那些行最多一个周期内就会关掉）。
   */
  private pruneSimulatedOrders(): void {
    if (this.simulatedRestingOrders.size <= 200) return;
    const cutoff = Date.now() - 60 * 60_000;
    for (const [id, order] of this.simulatedRestingOrders) {
      if (order.status !== 'NEW' && order.updatedAt < cutoff) {
        this.simulatedRestingOrders.delete(id);
      }
    }
  }

  private async simulateAlgo(request: PlaceOrderRequest & { symbol: string }): Promise<PlacedOrder> {
    const at = Date.now();
    log.info(
      `[dry-run] algo ${request.type} ${request.side} ${request.symbol} trigger=${request.triggerPrice} closePosition=${request.closePosition ?? false}`,
    );

    /* 复用自增序列防同毫秒挂止损+止盈撞 algoId（与 simulateLimit 保持同一单号生成规则）。 */
    const algoId = at * 100 + ((this.simulatedOrderSeq += 1) % 100);
    const response: BinanceAlgoOrderResponse = {
      algoId,
      clientAlgoId: request.clientOrderId ?? `dry-algo-${algoId}`,
      algoType: 'CONDITIONAL',
      orderType: request.type as BinanceOrderType,
      symbol: request.symbol,
      side: request.side,
      positionSide: 'BOTH',
      timeInForce: 'GTC',
      quantity: String(request.quantity ?? 0),
      algoStatus: 'NEW',
      triggerPrice: String(request.triggerPrice ?? 0),
      price: '0',
      closePosition: request.closePosition ?? false,
      reduceOnly: request.reduceOnly ?? false,
      workingType: request.workingType ?? 'MARK_PRICE',
      priceProtect: request.priceProtect ?? true,
      createTime: at,
      updateTime: at,
      triggerTime: 0,
    };
    return normalizeAlgo(response);
  }
}

/* -------------------------------------------------------------------------- */
/*  Normalisation                                                              */
/* -------------------------------------------------------------------------- */

const TERMINAL_ORDER_STATUSES: ReadonlySet<BinanceOrderStatus> = new Set([
  'FILLED',
  'CANCELED',
  'REJECTED',
  'EXPIRED',
  'EXPIRED_IN_MATCH',
]);

/** `TRIGGERED` is not terminal: the resulting order still has to fill. */
const TERMINAL_ALGO_STATUSES: ReadonlySet<BinanceAlgoStatus> = new Set([
  'FINISHED',
  'CANCELED',
  'REJECTED',
  'EXPIRED',
]);

export function normalizeStandard(response: BinanceOrderResponse): PlacedOrder {
  const executed = Number(response.executedQty) || 0;
  const original = Number(response.origQty) || 0;
  /*
   * ⚠️ **「已经成交完」也是终态，即使 `status` 还写着 `NEW`。**
   *
   * 实测（一个真实成交的市价开仓单）：轮询拿到的是
   *
   *     {"status":"NEW","executedQty":"0.000","origQty":"0.009","avgPrice":"0.00"}
   *
   * 而**持仓那边确实出现了 0.009** —— 单子成交了，只是这一份轮询响应里
   * `status` 还是 `NEW`、`executedQty` 还是 0。原来的判断只看 `status`，
   * 于是 `waitForFill` 一直轮询到超时，返回一份"没有成交"的快照。
   *
   * 后果不是"显示不好看"：开仓路径拿到 `executedQty === 0` 之后用
   * `filled.executedQty || quantity` 回退成请求数量，**把一次未确认的成交
   * 记成了完全成交**，而 `status` 字段留下 `NEW` —— 账本与界面从此各说各话。
   *
   * 所以终态要按**事实**判断：成交数量已经等于原始数量，就是成了。
   * 容差用相对值而不是浮点相等（数量经交易所四舍五入，不保证位级相同）——
   * 与 `autoTrader` 里 `fullyExecuted` 的判据保持同一个口径。
   */
  const fullyExecuted = executed > 0 && original > 0 && executed >= original * (1 - 1e-9);
  const priceNum = Number(response.price);
  const stopPriceNum = Number(response.stopPrice);
  return {
    kind: 'order',
    id: String(response.orderId),
    clientId: response.clientOrderId,
    symbol: response.symbol,
    side: response.side,
    type: response.type,
    status: response.status,
    avgPrice: Number(response.avgPrice) || 0,
    executedQty: executed,
    ...(Number.isFinite(priceNum) && priceNum > 0 ? { price: priceNum } : {}),
    ...(Number.isFinite(stopPriceNum) && stopPriceNum > 0 ? { triggerPrice: stopPriceNum } : {}),
    terminal: TERMINAL_ORDER_STATUSES.has(response.status) || fullyExecuted,
    raw: response,
  };
}

export function normalizeAlgo(response: BinanceAlgoOrderResponse): PlacedOrder {
  const triggerNum = Number(response.triggerPrice);
  const priceNum = Number(response.price);
  return {
    kind: 'algo',
    id: String(response.algoId),
    clientId: response.clientAlgoId,
    symbol: response.symbol,
    side: response.side,
    type: response.orderType,
    status: response.algoStatus,
    // An untriggered algo order has no fill; `actualPrice` appears once it fires.
    avgPrice: Number(response.actualPrice ?? 0) || 0,
    executedQty: Number(response.actualQty ?? 0) || 0,
    ...(Number.isFinite(triggerNum) && triggerNum > 0 ? { triggerPrice: triggerNum } : {}),
    ...(Number.isFinite(priceNum) && priceNum > 0 ? { price: priceNum } : {}),
    terminal: TERMINAL_ALGO_STATUSES.has(response.algoStatus),
    raw: response,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAmbiguousPlacementError(error: unknown): boolean {
  if (!(error instanceof BinanceApiError)) return true;
  return error.httpStatus === 0 || error.httpStatus >= 500 || error.isDuplicateClientId;
}

/**
 * 从交易所那句"你这个杠杆不允许"里**挖出它自己承认的上限**。
 *
 * 三个错误码里只有 `-4209` 会明说数字：
 *
 * > Current symbol max leverage limit is **5x**
 *
 * 而 `-4203` / `-4205` 只给一句英文（"Change leverage failed" / 超出账户允许的
 * 最大杠杆），**括号里可能带数字也可能不带** —— 所以这里做的是"能挖到就挖，
 * 挖不到返回 `null`"，由调用方退回二分降级。
 *
 * 为什么值得挖：`leverageBracket` 只能给出 **symbol 那一层**的上界
 * （实测 BTC 150x、山寨 75x），而**账户级那一层它不反映**（子账户、开户未满
 * 30 天之类的限制都在那里）。所以那句报错是那个数字**唯一**的来源 ——
 * 拿到它就能一步到位，而不是盲降几次。
 */
export function parseAdmittedLeverage(message: string | undefined): number | null {
  if (!message) return null;
  /*
   * 匹配这几种说法：
   *
   *   · `... limit is 5x` / `... maximum is 20x` / `... allows 5x`   （-4209 等）
   *   · `... leverage greater than 5x`                              （**-4421 子账户限制**）
   *
   * ⚠️ `greater than` 这一支是 2026-10-02 补的：`-4421` 的原话是
   * 「Subaccounts are restricted from using leverage **greater than 5x**」——
   * 不加它就解析不出来，只能走"逐级折半"（20 → 10 → 5），
   * 多两次注定被拒的往返请求。**上限它自己都说了，就不该去猜。**
   *
   * 数字取 1–125（币安的上限区间），避免把消息里别的数字（比如 "30 days"）当成杠杆。
   */
  const match =
    /(?:limit is|maximum is|allows|max leverage(?: limit)? is|greater than)\s*(\d{1,3})\s*x/i.exec(
      message,
    );
  if (!match || !match[1]) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 1 && value <= 125 ? value : null;
}

