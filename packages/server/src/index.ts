import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { connectExchange, refreshExchangeMetadata } from './binance/bootstrap.js';
import type { BinanceEnvironment } from './binance/endpoints.js';
import { getBinanceIpBanRemainingMs } from './binance/rest.js';
import { Vault } from './crypto/vault.js';
import { closeDb, initDb } from './db/index.js';
import { dbPath, ensureDataDir, env, resolveJwtSecret, resolveMasterKey } from './env.js';
import { createLogger } from './logger.js';
import { setUnrecognizedErrorSink } from './llm/errors.js';
import { GUARDED_CONNECT_ATTEMPT_TIMEOUT_MS } from './llm/http.js';
import { buildServer, bootstrapOwnerAccount, recordUnhandledRejection } from './api/server.js';
import { BalanceService } from './services/balance.js';
import { TelegramBotController } from './services/telegramBot.js';
import { initTelegramNotifier } from './services/telegramNotifier.js';
import { createTradeCounterfactualScheduler } from './services/tradeQuality.js';
import { startSharedMarketPulse, stopSharedMarketPulse } from './radar/marketPulse.js';
import { startSharedDerivativesFlow, stopSharedDerivativesFlow } from './radar/derivativesFlow.js';
import { startSharedOiSurge, stopSharedOiSurge } from './radar/oiSurge.js';
import { initSharedEventRadar, stopSharedEventRadar } from './radar/eventRadar.js';
import { initSharedIntelHub, stopSharedIntelHub } from './radar/intelHub.js';
import { TraderManager } from './trader/manager.js';
import {
  backfillAiProviders,
  exchanges,
  positions as positionStore,
  runtimeLogs,
  strategies,
  traders as traderStore,
} from './store/repositories.js';
import { computeOpenAccruedFundingSync, warmOpenFundingHistory } from './v4/fundingAccrual.js';
import { defaultStrategyConfig } from '@aq/shared';

const log = createLogger('main');

/* -------------------------------------------------------------------------- */
/*  First-run seeding                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Give a brand-new instance a usable default strategy so the console is not an
 * empty page with nothing to click.
 */
function seedDefaults(): void {
  if (strategies.list().length === 0) {
    const preset = 'conservative';
    log.info('正在创建默认策略');
    strategies.create({
      name: '默认策略 — 稳健',
      description:
        '多重信号确认、低杠杆、宽止损。可以在策略工作室中修改或复制它。',
      config: defaultStrategyConfig(),
      presetId: preset,
      isDefault: true,
    });
  }
}

/* -------------------------------------------------------------------------- */
/*  Main                                                                       */
/* -------------------------------------------------------------------------- */

async function main(): Promise<void> {
  // 提高 Node 22 Happy Eyeballs 单地址建连阈值（默认仅 250ms，跨洲 RTT > 250ms 会误杀双栈出站请求）
  setDefaultAutoSelectFamilyAttemptTimeout(GUARDED_CONNECT_ATTEMPT_TIMEOUT_MS);
  await ensureDataDir();

  /* --- Storage ---------------------------------------------------------- */
  const db = initDb(dbPath);
  log.info(`数据库就绪：${dbPath}`);

  // 定期做轻量 SQLite 在线维护（INCREMENTAL 空闲页回收 + 非阻塞 WAL checkpoint），
  // 避免历史决策裁剪后数据库文件持续膨胀。
  const DB_MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;
  let autoVacuumHintLogged = false;
  const runDbMaintenance = (): void => {
    try {
      const stats = db.maintenance({
        minFreelistPages: 512,
        maxVacuumPages: 2048,
        checkpointMode: 'PASSIVE',
      });
      if (stats.reclaimedPages > 0) {
        log.info(
          `[db] 在线维护回收 ${stats.reclaimedPages} 页空闲空间（剩余空闲页 ${stats.freelistAfter}，WAL checkpoint ${stats.checkpointCheckpointed}/${stats.checkpointLog}）`,
        );
      } else if (stats.autoVacuumMode === 0 && stats.freelistAfter >= 4096 && !autoVacuumHintLogged) {
        autoVacuumHintLogged = true;
        log.warn(
          `[db] 检测到 ${stats.freelistAfter} 个未回收空闲页（auto_vacuum=NONE），可在低峰停机执行一次 VACUUM 释放磁盘并激活增量回收。`,
        );
      }
    } catch (error) {
      log.warn(`[db] 在线维护跳过（不影响交易）：${(error as Error).message}`);
    }
  };
  const dbMaintenanceTimer = setInterval(runDbMaintenance, DB_MAINTENANCE_INTERVAL_MS);
  dbMaintenanceTimer.unref();

  /* --- Secrets ---------------------------------------------------------- */
  const masterKey = await resolveMasterKey();
  const vault = new Vault(masterKey);
  const jwtSecret = await resolveJwtSecret();

  /* --- Migrate legacy flat ai_models → ai_providers (idempotent) -------- */
  const migratedProviders = backfillAiProviders(vault, { repairDefaultModel: true });
  if (migratedProviders.createdProviders > 0 || migratedProviders.repairedDefaultModelId !== null) {
    log.info(
      `[ai-providers] 已归并 ${migratedProviders.attachedModels} 条模型至 ${migratedProviders.createdProviders} 个厂商实例` +
        (migratedProviders.repairedDefaultModelId !== null ? '，并自动修复默认模型指向' : ''),
    );
  }

  /* --- Owner account ---------------------------------------------------- */
  const owner = bootstrapOwnerAccount();
  if (owner.created) {
    // Printed exactly once: this is the only time the generated password exists
    // in plaintext anywhere.
    log.warn('='.repeat(72));
    log.warn('首次启动 —— 已创建管理员账户');
    log.warn('');
    log.warn(`  用户名：${owner.username}`);
    log.warn(`  密码：  ${owner.password}`);
    log.warn('');
    log.warn('  这组凭据只显示这一次，请立刻保存。');
    log.warn('  登录后可在「操作员账户」页面修改用户名与密码。');
    log.warn('');
    log.warn('  系统不提供注册入口 —— 管理员账号只在首次启动时创建。');
    log.warn('='.repeat(72));
    // 结构化输出一份，方便部署脚本自动抓取并展示给使用者
    log.warn(`FIRST_RUN_CREDENTIALS username=${owner.username} password=${owner.password}`);
  }

  seedDefaults();

  /* --- Public market connection (no credentials needed) ------------------ */
  const environment: BinanceEnvironment = env.binanceUseTestnet ? 'demo' : 'production';
  const publicConnection = await connectExchange({
    environment,
    dryRun: true,
    allowDegradedStart: true,
    ...(process.env.BINANCE_WS_HOST ? { wsHostOverride: process.env.BINANCE_WS_HOST } : {}),
  });
  // 全市场零 REST 权重 WS 实时脉冲雷达（非阻塞启动，失败不影响交易主链路）
  void startSharedMarketPulse(publicConnection.endpoints).catch((error) => {
    log.warn(`全市场 WS 脉冲雷达启动跳过（自动使用常规初筛）：${(error as Error).message}`);
  });
  // P2.2 全市场公开强平流 WS（非阻塞启动，失败静默降级不影响交易主链路）
  void startSharedDerivativesFlow(publicConnection.endpoints).catch((error) => {
    log.warn(`全市场公开强平流 WS 启动跳过（自动静默降级）：${(error as Error).message}`);
  });
  // V3 限流安全 OI 飙升榜轮询器（仅 /fapi/v1/openInterest，≤25 weight/min，非阻塞 Fail-Open）
  try {
    startSharedOiSurge(publicConnection.endpoints);
  } catch (error) {
    log.warn(`OI 飙升榜轮询器启动跳过（自动静默降级）：${(error as Error).message}`);
  }

  /* --- Services --------------------------------------------------------- */
  const manager = new TraderManager(vault);
  manager.setOpenAccruedFundingProvider((traderId, openPositions) => {
    if (openPositions.length === 0) return 0;
    const trader = traderStore.get(traderId);
    const exchangeKey =
      trader?.exchangeAccountId !== null && trader?.exchangeAccountId !== undefined
        ? (exchanges.get(trader.exchangeAccountId)?.exchange ?? 'binance')
        : 'binance';
    return computeOpenAccruedFundingSync({
      exchangeKey,
      positions: openPositions,
    }).totalAccruedUsd;
  });

  // 模拟盘未结资金费历史后台轻预热（15m 节拍 + 单飞去重 + 整点 :00:08 缓存，6 台 V4 仅 ~12-16 权重/小时，零阻塞 HTTP）
  const warmAllPaperOpenFunding = (): void => {
    const binanceSymbols = new Set<string>();
    let oldestMs = Date.now();
    for (const trader of traderStore.list()) {
      const isPaper = trader.dryRun ?? env.dryRun;
      if (!isPaper) continue;
      const exKey =
        trader.exchangeAccountId !== null
          ? (exchanges.get(trader.exchangeAccountId)?.exchange ?? 'binance')
          : 'binance';
      if (exKey !== 'binance') continue;
      for (const pos of positionStore.open(trader.id)) {
        binanceSymbols.add(pos.symbol);
        const ms = Date.parse(pos.opened_at);
        if (Number.isFinite(ms) && ms > 0 && ms < oldestMs) oldestMs = ms;
      }
    }
    if (binanceSymbols.size === 0) return;
    void warmOpenFundingHistory({
      exchangeKey: 'binance',
      market: publicConnection.market,
      symbols: [...binanceSymbols],
      oldestOpenedAtMs: oldestMs,
    }).catch(() => undefined);
  };
  const paperFundingWarmTimer = setInterval(warmAllPaperOpenFunding, 15 * 60_000);
  paperFundingWarmTimer.unref();

  const balance = new BalanceService(vault);
  const telegramNotifier = initTelegramNotifier(vault);
  const eventRadar = initSharedEventRadar({
    vault,
    registry: publicConnection.registry,
    telegramNotifier,
  });
  const intelHub = initSharedIntelHub({
    vault,
    registry: publicConnection.registry,
  });
  const telegramBot = new TelegramBotController(telegramNotifier, { manager, publicConnection });
  const counterfactualScheduler =
    typeof publicConnection.market?.klinesInRange === 'function'
      ? createTradeCounterfactualScheduler((symbol, startTime, endTime) =>
          publicConnection.market.klinesInRange(symbol, '1h', startTime, endTime, 30),
        )
      : null;
  const app = await buildServer({
    vault,
    manager,
    jwtSecret,
    publicConnection,
    balance,
    telegramNotifier,
    eventRadar,
    intelHub,
  });
  telegramBot.start();
  eventRadar.start();
  intelHub.start();
  counterfactualScheduler?.start();

  /* --- HTTP ------------------------------------------------------------- */
  await app.listen({ port: env.port, host: env.host });
  /*
   * ⚠️ **不回显绑定的 host。**
   *
   * 这条日志会进控制台的「数据与日志」页（登录后就能看见），而 `server.ts` 的
   * health 端点那边有一整段注释刻意避免泄漏部署布局 —— 同一个原则不该在这里反过来。
   *
   * `172.17.0.1` 单独看只是通用的 Docker 网桥地址，但它与"服务绑在容器网关上"
   * 这件事一起出现时，就是在给"下一步该打哪里"提供线索；而日志里并没有任何
   * 需要这条 host 才能完成的判断。
   *
   * **端口仍然打印** —— 那是排障时真正要用的信息，而它本身没有指向性。
   */
  log.info(`控制台已就绪（端口 ${env.port}）`);
  log.info(
    `交易环境：${publicConnection.endpoints.label}${env.dryRun ? ' | 干跑模式（DRY_RUN=true）' : ''}`,
  );
  if (env.globalTradingDisabled) {
    log.warn('已设置 GLOBAL_TRADING_DISABLED —— 任何机器人都无法启动');
  }

  /* --- Resume previously-running traders -------------------------------- */
  let degradedRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  const runPostConnectRecovery = (): void => {
    void manager.resumePersisted(env.dryRun).catch((error) => {
      log.error(`恢复机器人失败：${(error as Error).message}`);
    });

    setTimeout(() => {
      void manager
        .reconcileAllTraders()
        .catch((error) => log.warn(`启动对账失败：${(error as Error).message}`));
      warmAllPaperOpenFunding();
    }, 4000);

    if (process.env.AQ_GATEWAY_CONTRACT === 'on') {
      setUnrecognizedErrorSink(({ status, body }) => {
        runtimeLogs.write(
          null,
          'warn',
          'gateway_contract',
          `[网关契约] 未归类的网关错误文案（HTTP ${status}）：${body} —— ` +
            '检查 llm/errors.ts 的 TRANSIENT_BAD_REQUEST_MARKERS 是否需要补上它。',
        );
      });
    }
  };

  const scheduleDegradedRecovery = (): void => {
    const banMs = getBinanceIpBanRemainingMs(publicConnection.rest.baseUrl);
    const delayMs = banMs > 0 ? banMs + 5_000 : 60_000;
    log.warn(
      `当前处于交易所限流/断连降级模式，将于 ${Math.ceil(delayMs / 1000)} 秒后自动重连并恢复机器人（期间静默不发探针，防止封禁升级）。`,
    );
    degradedRecoveryTimer = setTimeout(() => {
      degradedRecoveryTimer = null;
      void (async () => {
        try {
          await refreshExchangeMetadata(publicConnection);
          runPostConnectRecovery();
        } catch (error) {
          log.warn(`降级自动重连暂未就绪：${(error as Error).message}`);
          if (!shuttingDown) scheduleDegradedRecovery();
        }
      })();
    }, delayMs);
    degradedRecoveryTimer.unref();
  };

  if (publicConnection.degraded) {
    scheduleDegradedRecovery();
  } else {
    // Let the HTTP server settle first so the operator can see the console while
    // traders come back up.
    setTimeout(runPostConnectRecovery, 2000);
  }

  /* --- Graceful shutdown ------------------------------------------------- */
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`收到 ${signal} 信号，正在关闭`);
    try {
      clearInterval(dbMaintenanceTimer);
      clearInterval(paperFundingWarmTimer);
      if (degradedRecoveryTimer) clearTimeout(degradedRecoveryTimer);
      counterfactualScheduler?.stop();
      /*
       * `stopAll` waits for any cycle still in flight before returning.
       *
       * This is the whole point of the ordering: an entry can be filled and its
       * stop not yet placed, and exiting at that instant leaves the account with
       * an unprotected leveraged position (a breach of the "every entry has
       * exchange-side protection" invariant) that nothing will ever fix, because
       * the timer is gone too. The wait is bounded inside `stop()`, so a wedged
       * exchange call delays shutdown rather than hanging it permanently.
       */
      await telegramBot.stop();
      await stopSharedIntelHub();
      await stopSharedEventRadar();
      await manager.stopAll(signal);
      await stopSharedMarketPulse();
      await stopSharedDerivativesFlow();
      stopSharedOiSurge();
      await app.close();
    } finally {
      closeDb();
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    recordUnhandledRejection();
    log.error(`未处理的 Promise 拒绝：${String(reason)}`);
  });
  process.on('uncaughtException', (error) => {
    /*
     * ⚠️ **stdout 断掉时不能再写日志 —— 那是一个自我递归的循环。**
     *
     * `process.stdout.write` 没有 `error` 监听，管道被关掉（日志采集器重启、
     * `docker logs` 的消费方退出）时 EPIPE 会变成 `uncaughtException` ——
     * 而处理器第一件事就是 `log.error(...)`，**又是一次 stdout 写入 → 又一次 EPIPE**。
     * 本地 `runtime_logs` 里那 **642 条完全相同的「未捕获的异常 EPIPE」**就是这个循环留下的。
     * 而 `node:sqlite` 是同步 API：这条循环会堵住跑交易循环的事件循环。
     *
     * 所以 EPIPE 单独处理：写一行到 **stderr**（那条通道还在），然后退出，
     * 交给容器的重启策略拉起一个日志通道正常的进程 ——
     * 让一个"无法记录任何东西"的交易进程继续跑，比重启更危险。
     */
    if ((error as NodeJS.ErrnoException).code === 'EPIPE') {
      process.stderr.write('stdout 已断开（EPIPE）—— 退出以等待重启，避免写日志的无限递归。\n');
      process.exit(1);
    }
    log.error(`未捕获的异常：${error.message}`, error);
  });
}

main().catch((error) => {
  // The logger may not be usable this early, so write straight to stderr.
  console.error('启动失败：', error);
  process.exit(1);
});
