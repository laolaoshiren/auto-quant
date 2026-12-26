import type { AccountState } from './account.js';
import { BinanceBroker } from './broker.js';
import { resolveEndpoints, type BinanceEndpoints, type BinanceEnvironment } from './endpoints.js';
import { BinanceMarketData } from './market.js';
import { BinanceRest } from './rest.js';
import { SymbolRegistry } from './symbols.js';
import type { BinanceExchangeInfo } from './types.js';
import { createLogger } from '../logger.js';

const log = createLogger('binance:bootstrap');

/* -------------------------------------------------------------------------- */
/*  Connection bundle                                                          */
/* -------------------------------------------------------------------------- */

export interface ExchangeConnection {
  environment: BinanceEnvironment;
  endpoints: BinanceEndpoints;
  rest: BinanceRest;
  market: BinanceMarketData;
  registry: SymbolRegistry;
  broker: BinanceBroker;
  /** Drift between our clock and Binance's, in milliseconds. */
  clockOffsetMs: number;
  /** 启动期遭遇交易所限流/网络故障而降级启动（冷却结束后自动补齐合约元信息）。 */
  degraded?: boolean;
}

export interface ConnectOptions {
  environment: BinanceEnvironment;
  apiKey?: string;
  apiSecret?: string;
  dryRun?: boolean;
  /** Override the WebSocket host (testnet hosts are genuinely ambiguous). */
  wsHostOverride?: string;
  /** 允许在币安 418 冷却期或短时断网时降级启动控制台（仅公共行情连接使用，实盘交易连接禁用）。 */
  allowDegradedStart?: boolean;

  /**
   * 不广播"已连接 / 已加载合约"这两条启动日志。
   *
   * 给**一次性只读连接**用 —— 控制台为了显示交易所真实持仓，每次轮询都会
   * 临时建一条这样的连接（见 `liveExchangeView`）。那两条日志对真正启动的
   * 连接有意义（操作者需要知道连上了哪个环境、时钟偏差多少），
   * **但对每次轮询都重建的临时连接不是事件，只是某个端点的实现细节**。
   *
   * 实测不加这个开关时：`loaded 528 tradable...` 30 分钟出现 **41 次**，
   * 而同期只有 11 个决策周期 —— 日志被这一条填满，真正的异常被埋掉。
   * 这与"每个周期都成立的警告按事件每轮写一次"是同一类问题。
   */
  quiet?: boolean;

  /**
   * **模拟盘的账户读数来源**（用户 2026-10-27 需求）。
   *
   * 传了它、且 `dryRun` 为真时，broker 的 `getAccountState()` 直接返回这里给的
   * 本地快照，**不再向交易所请求账户**。于是模拟盘机器人可以完全没有真实凭据。
   *
   * 只在 `dryRun` 为真时生效 —— 实盘永远读交易所，见 `BinanceBroker.getAccountState`。
   */
  paperAccount?: () => AccountState | Promise<AccountState>;
}

/* -------------------------------------------------------------------------- */
/*  Bootstrap                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Establish and validate an exchange connection before any trading happens.
 *
 * Three things here are load-bearing rather than cosmetic:
 *
 *  1. **Clock sync runs first.** A signature whose timestamp is outside
 *     `recvWindow` is rejected with `-1021` (gateway) or `-5028` (matching
 *     engine). On testnet, `exchangeInfo.serverTime` is stale by days while
 *     `/fapi/v1/time` is accurate — so the time endpoint is the only safe
 *     source, and every signed call depends on this having run.
 *  2. **The weight budget is read from `exchangeInfo`, not hardcoded.**
 *     Testnet allows 6000 weight/minute and production 2400; guessing high on
 *     production escalates from 429 to an IP ban.
 *  3. **The symbol registry is built from the same `exchangeInfo` response**,
 *     so every order is rounded to filters the exchange actually published.
 */
export async function connectExchange(options: ConnectOptions): Promise<ExchangeConnection> {
  const endpoints = resolveEndpoints(options.environment);
  if (options.wsHostOverride) {
    endpoints.wsHost = options.wsHostOverride;
  }

  const rest = new BinanceRest({
    environment: options.environment,
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    ...(options.apiSecret ? { apiSecret: options.apiSecret } : {}),
  });

  let clockOffsetMs = 0;
  let registry: SymbolRegistry;
  let degraded = false;

  try {
    // 1. Clock sync before anything signed.
    clockOffsetMs = await rest.syncTime(true);
    if (!options.quiet) {
      log.info(`已连接 ${endpoints.label}（时钟偏移 ${clockOffsetMs}ms）`);
    }

    // 2 + 3. Exchange metadata: rate limits and symbol filters.
    const info = await rest.publicGet<BinanceExchangeInfo>('/fapi/v1/exchangeInfo');
    applyRateLimits(rest, info);

    registry = SymbolRegistry.fromExchangeInfo(info);
    if (!options.quiet) {
      log.info(
        `已加载 ${registry.size} 个可交易的 USDT 本位永续合约；请求权重上限 ${rest.weightLimitPerMinute}/分钟`,
      );
    }
  } catch (error) {
    if (!options.allowDegradedStart) throw error;
    degraded = true;
    registry = new SymbolRegistry([]);
    log.warn(
      `公共行情连接初始化暂时受阻（${(error as Error).message}），已启用降级启动：控制台正常对外服务，待交易所冷却恢复后自动重连并恢复机器人。`,
    );
  }

  const market = new BinanceMarketData(rest);
  const broker = new BinanceBroker(rest, market, registry, {
    dryRun: options.dryRun ?? false,
    ...(options.paperAccount ? { paperAccount: options.paperAccount } : {}),
  });

  return {
    environment: options.environment,
    endpoints,
    rest,
    market,
    registry,
    broker,
    clockOffsetMs,
    degraded,
  };
}

/** 降级启动后在冷却期满时原地补齐时钟偏移、权重上限与全市场合约表。 */
export async function refreshExchangeMetadata(connection: ExchangeConnection): Promise<number> {
  connection.clockOffsetMs = await connection.rest.syncTime(true);
  const info = await connection.rest.publicGet<BinanceExchangeInfo>('/fapi/v1/exchangeInfo');
  applyRateLimits(connection.rest, info);
  const count = connection.registry.replaceFromExchangeInfo(info);
  connection.degraded = false;
  log.info(
    `公共行情连接已从降级状态恢复：时钟偏移 ${connection.clockOffsetMs}ms，已加载 ${count} 个可交易合约（权重上限 ${connection.rest.weightLimitPerMinute}/分钟）`,
  );
  return count;
}

/**
 * Replace the hardcoded weight budget with the exchange's published limit.
 *
 * `exchangeInfo.rateLimits` carries three entries on live USDⓈ-M:
 * `REQUEST_WEIGHT/MINUTE/1` (2400 prod, 6000 testnet), `ORDERS/MINUTE/1` (1200)
 * and `ORDERS/SECOND/10` (300). Only the first governs our request pacing.
 */
function applyRateLimits(rest: BinanceRest, info: BinanceExchangeInfo): void {
  const weightLimit = info.rateLimits?.find(
    (limit) => limit.rateLimitType === 'REQUEST_WEIGHT' && limit.interval === 'MINUTE',
  );
  if (weightLimit?.limit && Number.isFinite(weightLimit.limit)) {
    rest.weightLimitPerMinute = weightLimit.limit;
  } else {
    log.warn('交易所没有公布 REQUEST_WEIGHT/MINUTE 限额，沿用默认值');
  }
}

/* -------------------------------------------------------------------------- */
/*  Preflight                                                                  */
/* -------------------------------------------------------------------------- */

export interface PreflightCheck {
  name: string;
  ok: boolean;
  detail: string;
  /** True when the problem must block trading rather than merely warn. */
  blocking: boolean;
  /**
   * Display severity.
   *
   * `ok` alone cannot express "not a failure, but worth your attention" — and
   * that third state matters here. A verified case: an API key belonging to a
   * **sub-account** reports `canWithdraw: true`, which is just the permission
   * flag; a sub-account cannot withdraw to arbitrary addresses because the master
   * controls that. Rendering it as a red failure is a false alarm that trains the
   * operator to ignore the panel.
   */
  severity: 'ok' | 'warn' | 'error';
}

/** Helper so each check states its severity explicitly rather than implying it. */
function check(
  name: string,
  severity: 'ok' | 'warn' | 'error',
  detail: string,
  blocking = false,
): PreflightCheck {
  return { name, severity, ok: severity !== 'error', detail, blocking: blocking && severity === 'error' };
}

/**
 * 与**有没有 API 凭据**无关的三项检查：合约元数据、时钟同步、测试环境提示。
 *
 * ## 为什么单独抽出来（2026-11-09 修 PR #185 的早退）
 *
 * 模拟盘不需要凭据，所以 `preflight()` 在"没有凭据 + dryRun"时提前返回。
 * 原来那个 `return checks` 把**下面这三项一起跳过了** —— 而它们对模拟盘不是可选：
 *
 *   · **合约元数据**：`registry.size === 0` 是 blocking 检查。跳过它，一个
 *     元数据没加载到的模拟盘会带着空 registry 启动，之后**每一笔下单**都抛
 *     `Unknown or non-tradable futures symbol`，而启动预检显示全绿。
 *   · **时钟同步**：`clockOffsetMs` 已经量好了，白丢一次告知。
 *   · **测试环境提示**：模拟盘连的正是 demo/testnet 端点，那条
 *     「行情质量、资金费率与标记价格都与实盘不同，不要在这里校准仓位大小」
 *     对它比对实盘**更要紧**。
 *
 * ⇒ 把这三项做成一个函数，两条返回路径都带上，避免"加了一条新路径就漏检查"。
 */
function environmentChecks(connection: ExchangeConnection): PreflightCheck[] {
  const checks: PreflightCheck[] = [];

  /* --- Symbol filters loaded ------------------------------------------- */
  checks.push(
    check(
      '合约元数据',
      connection.registry.size > 0 ? 'ok' : 'error',
      `已加载 ${connection.registry.size} 个可交易合约。`,
      connection.registry.size === 0,
    ),
  );

  /* --- Clock ------------------------------------------------------------ */
  const drift = Math.abs(connection.clockOffsetMs);
  checks.push(
    check(
      '时钟同步',
      drift < 5000 ? 'ok' : drift < 60_000 ? 'warn' : 'error',
      `本机时钟与币安相差 ${connection.clockOffsetMs}ms。`,
      drift >= 60_000,
    ),
  );

  /* --- Environment warnings -------------------------------------------- */
  if (connection.endpoints.isTestnet) {
    checks.push(
      check(
        '测试环境提示',
        'warn',
        '当前运行在测试/模拟环境。其行情质量、资金费率与标记价格都与实盘不同，不要在这里校准仓位大小或滑点假设。',
      ),
    );
  }

  return checks;
}

/**
 * Verify that a trader can actually trade before it is allowed to start.
 *
 * Mirrors the "launch preflight" concept: model access, exchange permissions,
 * and available balance are checked up front, so a misconfiguration surfaces as
 * a clear message instead of as a stream of failed cycles.
 */
export async function preflight(
  connection: ExchangeConnection,
  options: { requireCredentials?: boolean } = {},
): Promise<PreflightCheck[]> {
  const checks: PreflightCheck[] = [];

  /* --- Paper mode (dryRun) without requiring live credentials ---------- */
  /*
   * **模拟盘启动不需要交易所实盘权限/单向持仓校验**：
   *   1. 无凭据的模拟盘（`!hasCredentials`）：必然走模拟盘预检；
   *   2. 绑定了真实账户但以模拟盘启动（`requireCredentials !== true`，如 `manager.ts` 传
   *      `requireCredentials: !dryRun`）：模拟盘余额与成交全部在本地模拟，不会对真实账户下单，
   *      只读 Key（`canTrade: false`）或真实账户上的双向持仓/已有持仓不应阻断模拟盘启动；
   *   3. 账号页「测试连接」（`requireCredentials: true` + `hasCredentials: true`）：继续走下方
   *      完整的实盘权限与 `/fapi/v2/positionRisk` 校验，避免测试连接漏报风险。
   */
  if (connection.broker.isDryRun && (!connection.rest.hasCredentials || options.requireCredentials !== true)) {
    checks.push(
      check(
        'API 凭据',
        'ok',
        '模拟盘：不需要交易所交易凭据，账户余额与成交全部在本地模拟。',
      ),
    );
    /* 模拟盘的"账户访问 / 交易余额"由本地钱包回答，不能按真实账户判。 */
    const paper = await connection.broker.getAccountState();
    checks.push(
      check(
        '模拟资金',
        paper.equity > 0 ? 'ok' : 'error',
        paper.equity > 0
          ? `模拟权益 ${paper.equity.toFixed(2)} USDT，可用 ${paper.availableBalance.toFixed(2)} USDT。`
          : '模拟余额为 0，无法开仓。请在创建机器人时填写起始余额。',
        paper.equity <= 0,
      ),
    );
    /*
     * ⚠️ **不要在这里裸 `return checks`**（2026-11-09 修）：
     * 「合约元数据」「时钟同步」「测试环境提示」三项对模拟盘同样成立，
     * 而它们原来被这个早退一起跳过了 —— 详见 `environmentChecks()` 的注释。
     */
    return [...checks, ...environmentChecks(connection)];
  }

  /* --- Credentials present --------------------------------------------- */
  if (!connection.rest.hasCredentials) {
    checks.push(
      check('API 凭据', 'error', '该交易所账户还没有配置 API Key 与 Secret。', options.requireCredentials !== false),
    );
    return checks;
  }

  /* --- Account readable, and permissions ------------------------------- */
  try {
    const account = await connection.broker.getAccountState();

    checks.push(
      check(
        '账户访问',
        'ok',
        `权益 ${account.equity.toFixed(2)} USDT，可用 ${account.availableBalance.toFixed(2)} USDT。`,
      ),
    );

    checks.push(
      check(
        '交易余额',
        account.availableBalance > 0 ? 'ok' : 'error',
        account.availableBalance > 0
          ? `可用余额 ${account.availableBalance.toFixed(2)} USDT。`
          : '可用余额为 0，请先入金后再启动。',
        account.availableBalance <= 0,
      ),
    );

    /**
     * Trading permission.
     *
     * Read from `/fapi/v2/account`, which is where `canTrade` actually lives —
     * `/fapi/v1/apiTradingStatus` returns a rate-limit/indicator payload with no
     * such field, so reading it there yields `undefined`, which is falsy, which
     * reports "no futures permission" and **blocks every start**. Verified
     * against a live account after that exact false negative appeared.
     *
     * If the signal is genuinely unavailable we say so and do not block: a
     * missing capability field is not evidence of a missing permission.
     */
    const permissions = await connection.rest
      .signedRequest<{ canTrade?: boolean; canWithdraw?: boolean }>('GET', '/fapi/v2/account')
      .catch(() => null);

    if (permissions && typeof permissions.canTrade === 'boolean') {
      checks.push(
        check(
          'API Key 权限',
          permissions.canTrade ? 'ok' : 'error',
          permissions.canTrade
            ? '该 Key 具备合约交易权限。'
            : '该 Key 没有合约交易权限，请在交易所的 API 设置中开启「启用合约」。',
          !permissions.canTrade,
        ),
      );

      /*
       * 提现权限：**不再在每次启动时提示。**
       *
       * 这里原本推一条 `提现权限（请确认）` 的警告。**那是错的**，
       * 而且是这段代码自己的注释早就指出过的那种错：
       *
       *   · `canWithdraw` 是权限**标志位**，不是实际能力。在**子账户**上它读作
       *     `true`，而能不能真的提现、提到哪个白名单地址，由主账户决定。
       *   · 这个代码**无法从 API 可靠区分**主账户与子账户密钥 —— 所以那条提示
       *     一旦出现就永远无法消除，操作员只能反复看到它。
       *
       * **一个每次启动都出现、又永远无法解决的提示，就是"狼来了"** ——
       * 而一个被学会忽略的面板，会连带把真正要紧的警告一起淹没。
       *
       * 那条建议本身是对的（交易机器人不需要提现权限），但它属于
       * **配置交易所账户时的一次性说明**，不属于每次启动的运行时预检。
       */
      if (!permissions.canWithdraw) {
        checks.push(check('提现权限', 'ok', '该 Key 未开启提现权限。'));
      }
    } else {
      checks.push(
        check('API Key 权限', 'warn', '无法从交易所读取交易权限状态，将在下单时才会暴露问题。'),
      );
    }
  } catch (error) {
    checks.push(check('账户访问', 'error', `无法读取账户：${(error as Error).message}`, true));
  }

  /* --- Position mode ---------------------------------------------------- */
  try {
    const hedge = await connection.broker.isHedgeMode();
    /*
     * ⚠️ **dryRun 模式下 `broker.getPositions()` 会短路返回 `[]`（2026-11-23 修复）**。
     * 测试连接或以只读 dryRun 建连跑 `preflight({ requireCredentials: true })` 时，
     * 必须直接通过只读 `/fapi/v2/positionRisk` 核查交易所是否真有持仓，否则双向持仓+有仓位
     * 会被误报 OK，直到实际启动实盘才失败。
     */
    let openPositionCount = 0;
    if (connection.broker.isDryRun && connection.rest.hasCredentials) {
      const rows = await connection.rest.signedRequest<Array<{ positionAmt?: string }>>(
        'GET',
        '/fapi/v2/positionRisk',
      );
      openPositionCount = Array.isArray(rows)
        ? rows.filter((r) => Math.abs(Number(r.positionAmt) || 0) > 0).length
        : 0;
    } else {
      openPositionCount = (await connection.broker.getPositions()).length;
    }
    const cannotSwitch = hedge && openPositionCount > 0;
    checks.push(
      check(
        '持仓模式',
        cannotSwitch ? 'error' : 'ok',
        hedge
          ? openPositionCount === 0
            ? '账户当前是双向持仓模式，启动时将自动切换为单向持仓模式。'
            : '账户处于双向持仓模式但已有持仓，无法切换。请先清空所有持仓后重试。'
          : '账户处于单向持仓模式。',
        cannotSwitch,
      ),
    );
  } catch (error) {
    checks.push(check('持仓模式', 'warn', `无法读取持仓模式：${(error as Error).message}`));
  }

  /* --- 与凭据无关的公共检查（模拟盘也要跑） ---------------------------- */
  checks.push(...environmentChecks(connection));

  return checks;
}
