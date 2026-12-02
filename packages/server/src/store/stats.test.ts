import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultStrategyConfig } from '@aq/shared';
import { closeDb, initDb } from '../db/index.js';
import {
  aiModels,
  computeTraderStats,
  equity as equityStore,
  exchanges,
  strategies,
  traders,
  trades as tradeStore,
} from './repositories.js';

/**
 * Statistics contract.
 *
 * The bug these tests exist for: `TraderStats.winRate` carried a percentage
 * (0–100) while three console pages read it as a fraction (0–1) and multiplied
 * by 100 again, so one win out of one trade rendered as **10000.0%**. Two places
 * also *derived* the win/loss counts from that percentage, turning 1 closed trade
 * into "100 盈".
 *
 * The field is now `winRatePercent` and the counts are sent explicitly. These
 * assertions pin the scale and the counts so neither mistake can return silently.
 */

let workDir: string;
let traderId: number;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-stats-'));
  initDb(path.join(workDir, 'stats.sqlite'));
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

function seedTrader(): number {
  const account = exchanges.create({
    exchange: 'binance',
    label: 'test',
    apiKey: 'k',
    apiSecretEnc: 'v1:00:00:00',
    testnet: true,
    canTrade: true,
  });
  const model = aiModels.create({
    provider: 'deepseek',
    label: 'test',
    model: 'm',
    baseUrl: 'https://example.invalid',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 1,
  });
  const strategy = strategies.create({
    name: 'test',
    description: '',
    config: defaultStrategyConfig(),
    presetId: null,
  });
  return traders.create({
    name: 'stats',
    exchangeAccountId: account.id,
    aiModelId: model.id,
    strategyId: strategy.id,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
  }).id;
}

function insertTrade(pnl: number, costs: { entryFee?: number; exitFee?: number; fundingFee?: number } = {}): void {
  tradeStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    exitPrice: pnl >= 0 ? 68_000 + pnl * 100 : 68_000 + pnl * 100,
    leverage: 3,
    grossPnl: pnl,
    closeReason: 'model_decision',
    openedAt: new Date(Date.now() - 3_600_000).toISOString(),
    ...costs,
  });
}

/* -------------------------------------------------------------------------- */
/*  Net accounting                                                             */
/* -------------------------------------------------------------------------- */

test('net PnL adds fees and funding to the exchange gross figure（交易所口径：支出为负）', () => {
  traderId = seedTrader();
  clearTrades();

  /*
   * ⚠️ **`fundingFee` 是交易所口径的带符号值 —— 支出为负。**
   *
   * 这条用例原来传的是 `+0.002`（凭直觉写的"支出为正"），而**真实观测到的是负数**：
   * 生产上 `#9` 的资金费是 `-0.00718777`（`/fapi/v1/income` 的 `FUNDING_FEE`）。
   *
   * 而那个符号搞错一次，代价是**每轮都报一条假的账目告警**：
   *
   *     账目与交易所对不上：平台记录 1.358103、交易所流水 1.343728，差 0.014376
   *     （= 资金费的两倍 —— 因为一笔支出被"减负数"加成了收入）
   *
   * §3.4 说"测试里写**观测到的真实值**，不要写你算出来的值" —— 这条原来写的是
   * 凭直觉算的值，于是它把错误的口径**固化成了一条通过的断言**。
   */
  tradeStore.insert({
    traderId,
    symbol: 'POWERUSDT',
    side: 'long',
    quantity: 131,
    entryPrice: 0.18064,
    exitPrice: 0.18565,
    leverage: 5,
    grossPnl: 0.65631,
    entryFee: 0.01183192,
    exitFee: 0.01216007,
    /* 真实符号：资金费是支出，所以在交易所口径里是负数。 */
    fundingFee: -0.002,
    closeReason: 'reconciled',
    openedAt: new Date(Date.now() - 7_200_000).toISOString(),
    source: 'reconciled',
  });

  const [trade] = tradeStore.list(traderId, 1);
  assert.ok(trade);
  assert.equal(trade.pnl, 0.65631, 'pnl stays the exchange gross figure');
  assert.ok(Math.abs(trade.fee - (0.01183192 + 0.01216007)) < 1e-9, 'fee is both legs');
  assert.equal(trade.fundingFee, -0.002);
  assert.equal(trade.source, 'reconciled');
  /* The number that actually moved the balance. */
  const expected = 0.65631 - (0.01183192 + 0.01216007) + -0.002;
  assert.ok(Math.abs(trade.netPnl - expected) < 1e-9, `got ${trade.netPnl}, want ${expected}`);
});

test('a trade that is gross-positive but net-negative counts as a loss', () => {
  traderId = seedTrader();
  clearTrades();

  // Made 0.001 on price, paid 0.02 in commission. Reporting this as a win would
  // flatter both the win rate and the profit factor.
  insertTrade(0.001, { entryFee: 0.01, exitFee: 0.01 });

  const stats = computeTraderStats(traderId);
  assert.equal(stats.totalTrades, 1);
  assert.equal(stats.wins, 0, 'a net loss is a loss');
  assert.equal(stats.losses, 1);
  assert.equal(stats.winRatePercent, 0);
  assert.ok(stats.realizedPnl < 0, `net must be negative, got ${stats.realizedPnl}`);
  assert.ok(Math.abs(stats.grossRealizedPnl - 0.001) < 1e-12, 'gross is still reported separately');
  assert.ok(Math.abs(stats.totalFees - 0.02) < 1e-12);
});

test('the aggregate breakdown adds up to the net figure', () => {
  traderId = seedTrader();
  clearTrades();

  /*
   * ⚠️ **资金费是带符号的交易所口径值（支出为负）** —— 见上面那条用例的说明。
   * 这里原来传 `+0.02` 并按 `gross − fees − funding` 校验，两处都用了错误的符号假设。
   */
  insertTrade(5, { entryFee: 0.1, exitFee: 0.1 });
  insertTrade(-2, { entryFee: 0.08, exitFee: 0.08, fundingFee: -0.02 });
  insertTrade(1, { entryFee: 0.05, exitFee: 0.05 });

  const stats = computeTraderStats(traderId);
  /* 加法而不是减法 —— `totalFunding` 已经是带符号的。 */
  const derived = stats.grossRealizedPnl - stats.totalFees + stats.totalFunding;
  assert.ok(
    Math.abs(stats.realizedPnl - derived) < 1e-9,
    `realizedPnl ${stats.realizedPnl} must equal gross − fees + funding = ${derived}`,
  );
  assert.ok(Math.abs(stats.totalFees - 0.46) < 1e-9, `got ${stats.totalFees}`);
  assert.ok(Math.abs(stats.totalFunding - -0.02) < 1e-9, `got ${stats.totalFunding}`);
});

/** Wipe the trade table between cases. */
function clearTrades(): void {
  initDb(path.join(workDir, 'stats.sqlite')).run('DELETE FROM trades');
}

/* -------------------------------------------------------------------------- */
/*  Circuit-breaker high-water mark                                            */
/* -------------------------------------------------------------------------- */

test('the drawdown watermark ignores unrealised profit', () => {
  /*
   * Why this test exists (D2).
   *
   * The breaker's watermark was `MAX(equity)` over the snapshots, and snapshot
   * `equity` is the **margin balance** — it carries the open positions'
   * unrealised PnL. So one unrealised spike (a price wick on an open position)
   * raised the watermark permanently: when the wick retraced, equity came back to
   * the baseline, and every later cycle computed a drawdown that never happened.
   * `maxTotalDrawdownPercent` then refused to open anything, forever, with only a
   * log line to say why.
   *
   * `equity − unrealized_pnl` is what the balance would be with open positions
   * marked at their entry: it only moves when something is actually closed.
   */
  traderId = seedTrader();
  const db = initDb(path.join(workDir, 'stats.sqlite'));
  db.run('DELETE FROM equity_snapshots');

  const snapshot = (equity: number, unrealizedPnl: number): void =>
    equityStore.insert({
      traderId,
      timestamp: new Date().toISOString(),
      equity,
      availableBalance: equity,
      unrealizedPnl,
      marginUsed: 0,
      openPositions: unrealizedPnl === 0 ? 0 : 1,
      // 高水位读的是**账户**两列（`equity` 自 M4 起是本机器人归属口径），所以
      // fixture 里账户权益就是这里给的 1000/1100/1000，未实现盈亏同理。
      accountEquity: equity,
      accountUnrealizedPnl: unrealizedPnl,
    });

  snapshot(1000, 0);
  snapshot(1100, 100); // the wick: +100 of *unrealised* profit
  snapshot(1000, 0); // it retraces

  assert.equal(
    equityStore.realizedHighWaterMark(traderId),
    1000,
    'a spike in unrealised PnL must not raise the watermark',
  );

  // A genuine realised gain still does raise it — the fix must not defang the
  // breaker, only stop it counting money that was never booked.
  snapshot(1050, 0);
  assert.equal(equityStore.realizedHighWaterMark(traderId), 1050);

  // 指定校准起点 watermarkResetAt 后，仅统计该时刻之后的新水位，且完整保留历史快照曲线
  const resetIso = new Date(Date.now() + 10_000).toISOString();
  equityStore.insert({
    traderId,
    timestamp: new Date(Date.now() + 15_000).toISOString(),
    equity: 820,
    availableBalance: 820,
    unrealizedPnl: 0,
    marginUsed: 0,
    openPositions: 0,
    accountEquity: 820,
    accountUnrealizedPnl: 0,
  });
  assert.equal(
    equityStore.realizedHighWaterMark(traderId, resetIso),
    820,
    '传入 watermarkResetAt 后必须忽略起点之前的旧高水位',
  );
  assert.equal(
    equityStore.realizedHighWaterMark(traderId),
    1050,
    '未传起点时仍应保留完整历史最高已实现水位',
  );
});

/* -------------------------------------------------------------------------- */
/*  Attributed equity                                                          */
/* -------------------------------------------------------------------------- */

test('权益按归属口径现算：没成交过的机器人是平的，共账户的机器人互不影响', () => {
  /*
   * Why this test exists.
   *
   * `equity_snapshots.equity` 曾经直接写共享钱包的余额（`broker.getAccountState()`），
   * `computeTraderStats` 又照读它 —— 同一个交易所账户下的每个机器人因此都显示账户
   * 的数字。实盘上量到：一个 **0 笔平仓、净 0.000000** 的机器人显示 +2.67%，而另一
   * 个机器人显示完全相同的 +2.67%；两者读的是同一个钱包。
   *
   * 这里刻意把两条快照都写成**同一个账户数字**（模拟 M4 之前留下的存量行），断言
   * 权益仍然按各自的账本现算 —— 归属口径不依赖快照里存了什么。
   */
  const traded = seedTrader();
  const idle = seedTrader();
  const db = initDb(path.join(workDir, 'stats.sqlite'));
  db.run('DELETE FROM equity_snapshots');
  db.run('DELETE FROM trades');

  for (const id of [traded, idle]) {
    equityStore.insert({
      traderId: id,
      timestamp: new Date().toISOString(),
      equity: 1200,
      availableBalance: 1200,
      unrealizedPnl: 0,
      marginUsed: 0,
      openPositions: 0,
      accountEquity: 1200,
      accountUnrealizedPnl: 0,
    });
  }

  traderId = traded;
  insertTrade(50);

  const tradedStats = computeTraderStats(traded);
  assert.equal(tradedStats.equity, 1050, '初始 1000 + 本机器人净 50');
  assert.equal(tradedStats.totalReturnPercent, 5);
  // 权益、已实现、浮盈三者必须自洽：equity = initialEquity + realizedPnl + unrealizedPnl。
  assert.equal(
    tradedStats.equity,
    tradedStats.initialEquity + tradedStats.realizedPnl + tradedStats.unrealizedPnl,
  );

  const idleStats = computeTraderStats(idle);
  assert.equal(idleStats.equity, 1000, '没有成交过的机器人必须停在初始权益上');
  assert.equal(idleStats.totalReturnPercent, 0);
  assert.equal(idleStats.realizedPnl, 0);
  assert.equal(idleStats.unrealizedPnl, 0);
  // 账户权益对两个机器人是**同一个数**，所以它必须单独给出，而不是冒充某一个人的权益。
  assert.equal(idleStats.accountEquity, 1200);
  assert.equal(tradedStats.accountEquity, idleStats.accountEquity);
  assert.notEqual(idleStats.accountEquity, idleStats.equity);
});

test('winRatePercent is a percentage, not a fraction', () => {
  traderId = seedTrader();
  clearTrades();

  // The exact shape of the reported bug: one win, one trade.
  insertTrade(5);

  const stats = computeTraderStats(traderId);
  assert.equal(stats.totalTrades, 1);
  assert.equal(stats.wins, 1);
  assert.equal(stats.losses, 0);
  // One win out of one is 100 (percent). It rendered as 10000 before the fix.
  assert.equal(stats.winRatePercent, 100);
  assert.ok(
    stats.winRatePercent <= 100,
    `a win rate must never exceed 100, got ${stats.winRatePercent}`,
  );
});

test('the win and loss counts are the real trade counts', () => {
  traderId = seedTrader();
  clearTrades();

  insertTrade(12);
  insertTrade(7);
  insertTrade(-4);

  const stats = computeTraderStats(traderId);
  assert.equal(stats.totalTrades, 3);
  assert.equal(stats.wins, 2);
  assert.equal(stats.losses, 1);
  assert.equal(stats.wins + stats.losses, stats.totalTrades, 'counts must account for every trade');
  // 2/3 = 66.67%, rounded by the caller for display.
  assert.ok(Math.abs(stats.winRatePercent - 66.6667) < 0.01, `got ${stats.winRatePercent}`);
});

test('a losing-only record reports 0% and not a negative or NaN rate', () => {
  traderId = seedTrader();
  clearTrades();

  insertTrade(-10);

  const stats = computeTraderStats(traderId);
  assert.equal(stats.winRatePercent, 0);
  assert.equal(stats.wins, 0);
  assert.equal(stats.losses, 1);
});

test('a trader with no closed trades reports zeroes rather than dividing by zero', () => {
  traderId = seedTrader();
  clearTrades();

  const stats = computeTraderStats(traderId);
  assert.equal(stats.totalTrades, 0);
  assert.equal(stats.wins, 0);
  assert.equal(stats.losses, 0);
  assert.equal(stats.winRatePercent, 0);
  assert.ok(Number.isFinite(stats.profitFactor), 'profitFactor must not be NaN');
});

test('同一毫秒内的多条权益快照：最新的一条必须是最后写入的那条', () => {
  /*
   * Why this test exists —— 这是一个**间歇性**故障的根因，不是假想的问题。
   *
   * 一个周期写一条权益快照，而两个周期完全可能落在同一毫秒里（实测：`autoTrader.test.ts`
   * 里那个"开仓 + 平仓"的用例整段只要 3.9ms）。只按 `timestamp` 排序时，同一毫秒内的
   * 行序是未定义的，而 SQLite 实测会先回**先插入**的那一行 —— 于是 `equity.latest()`
   * 拿到上一轮的快照，`computeTraderStats` 用它的浮动盈亏算出**晚一轮**的权益。
   *
   * 症状是那个用例里"平仓后归属权益应为 1001、却间歇性得到 1002"（浮盈被取成平仓前
   * 那一轮的 +1），大约每 10 次全量测试出现一次。修复是让自增主键当决胜键。
   */
  traderId = seedTrader();
  const at = new Date().toISOString();
  const snapshots = [
    { equity: 1001, unrealizedPnl: 1 },
    { equity: 1001, unrealizedPnl: 0 },
  ];
  for (const snapshot of snapshots) {
    equityStore.insert({
      traderId,
      timestamp: at,
      equity: snapshot.equity,
      availableBalance: 800,
      unrealizedPnl: snapshot.unrealizedPnl,
      marginUsed: 200,
      openPositions: snapshot.unrealizedPnl > 0 ? 1 : 0,
      accountEquity: snapshot.equity,
      accountUnrealizedPnl: snapshot.unrealizedPnl,
    });
  }

  assert.equal(equityStore.latest(traderId)?.unrealizedPnl, 0, '时间戳相同时，"最新"是最后写入的那条');
  // 曲线本身仍是按时间正序，同毫秒内按写入顺序（先写的在前）。
  assert.deepEqual(
    equityStore.list(traderId, 10).map((s) => s.unrealizedPnl),
    [1, 0],
  );
});
