/**
 * **模拟盘的陈旧委托必须能结清**（2026-10-14 线上实测抓到的死锁）
 *
 * ## 事故
 *
 * 模拟盘 `#11`（`dry_run=1`）的 **44 条**委托永远停在 `NEW` ——
 * 界面下面「当前委托 17」列着"已挂单（待对账）"，而上面「保证金占用 / 持仓」都是 0。
 * 用户报：「下面的挂单委托，和上面的对不上问题怎么还没修复？」
 *
 * ## 死锁的形状（三个事实凑成的）
 *
 * ```
 *   ① 模拟盘的委托【从未真的发到交易所】
 *   ② 但 getOpenOrders / getOpenAlgoOrders 【没有 dryRun 守卫】→ 真去查交易所
 *      → 交易所返回 0 条（当然没有）
 *   ③ 而 getAlgoOrder 【有】dryRun 守卫：`if (this.dryRun) return null`
 *      → finalStatusOf 拿到 null → "这一轮不下结论" → 静默跳过
 *   ⇒ settleStaleOrders 永远返回 0，那些行永远停在 NEW
 * ```
 * ⚠️ **两个方法对 dryRun 的处理不一致**正是这个死锁的成因 ——
 * 一个去查交易所，另一个拒绝查。而**在模拟盘里，交易所本来就不该是真相来源**。
 *
 * ## 修法
 *
 * ```
 *   模拟盘：本地 positions 表说这个标的还有没有仓位 —— 那就是全部真相
 *   实盘  ：照旧问交易所（那是唯一的真相来源）
 * ```
 * ⚠️ 判据仍然用 `activeProtectionIds`（当前生效的保护单不碰）。
 * ⚠️ 写 `CANCELED` 而不是 `FILLED`：那张单从未成交，写 FILLED 会编造一次成交。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { codeOnly } from '../testUtils/sourceText.js';
import { closeDb, getDb, initDb } from '../db/index.js';
import {
  aiModels,
  positions as positionStore,
  traders as traderStore,
  trades as tradeStore,
} from '../store/repositories.js';
import { SymbolRegistry } from '../binance/symbols.js';
import {
  createEmptySniperState,
  readSniperState,
  writeSniperState,
} from '../sniper/index.js';
import {
  settleDryRunPositionsForTrader,
  SNIPER_MAKER_TP_FEE_RATE,
  type DryRunStopWatermarkAnchor,
} from './paperPositions.js';
import type { BrokerPort } from './brokerPort.js';

const AUTO = readFileSync(new URL('./autoTrader.ts', import.meta.url), 'utf8');
const STALE = readFileSync(new URL('./staleOrders.ts', import.meta.url), 'utf8');

test('★★★ settleStaleOrders 必须有模拟盘分支（否则永远结清不了）', () => {
  const autoCode = codeOnly(AUTO);
  const fnAt = autoCode.indexOf('private async settleStaleOrders');
  assert.ok(fnAt > 0, '★ 应当能找到 settleStaleOrders');
  const delegateBody = autoCode.slice(fnAt, fnAt + 800);
  assert.ok(
    /settleStaleOrdersForTrader\(/.test(delegateBody) &&
      /isDryRun:\s*this\.isDryRun/.test(delegateBody),
    '★ settleStaleOrders 必须委托给 staleOrders.ts 并传入 isDryRun',
  );

  const staleCode = codeOnly(STALE);
  const implAt = staleCode.indexOf('export async function settleStaleOrdersForTrader');
  assert.ok(implAt > 0, '★ staleOrders.ts 应当导出 settleStaleOrdersForTrader');
  const body = staleCode.slice(implAt, implAt + 4000);
  assert.ok(
    /if \(input\.isDryRun\) \{/.test(body),
    '★ 必须有模拟盘分支 —— 交易所不是模拟盘的真相来源',
  );
  assert.ok(
    /orderStore\.update\(row\.id,\s*\{\s*status:\s*'CANCELED'(?:,\s*cancelSource:\s*'system_reconcile')?\s*\}\)/.test(
      body,
    ),
    "★ 模拟盘要写 CANCELED（那张单从未成交，写 FILLED 会编造成交）",
  );
});

test('★★★ 模拟盘分支必须排在"读交易所"之前（否则走不到）', () => {
  const staleCode = codeOnly(STALE);
  const implAt = staleCode.indexOf('export async function settleStaleOrdersForTrader');
  const body = staleCode.slice(implAt, implAt + 4000);
  const dryAt = body.indexOf('if (input.isDryRun) {');
  const liveAt = body.indexOf('getOpenOrders(');
  assert.ok(dryAt > 0 && liveAt > 0, '★ 两处都该在函数里');
  assert.ok(
    dryAt < liveAt,
    '★ 模拟盘分支必须排在读交易所之前 —— 否则它会去查一个永远空的列表',
  );
});

test('★★★ 模拟盘分支必须尊重 activeProtectionIds（当前生效的保护单不碰）', () => {
  const staleCode = codeOnly(STALE);
  const implAt = staleCode.indexOf('export async function settleStaleOrdersForTrader');
  const body = staleCode.slice(implAt, implAt + 4000);
  const dryBlock = body.slice(body.indexOf('if (input.isDryRun) {'), body.indexOf('const symbols = ['));
  assert.ok(
    /activeProtectionIds\.has\(/.test(dryBlock),
    '★ 模拟盘分支也必须跳过当前生效的保护单 —— 否则会把活着的保护单写成终态',
  );
});

test('★★★ 实盘路径不能被动到（它本来是对的）', () => {
  const autoCode = codeOnly(AUTO);
  const fnAt = autoCode.indexOf('private async settleStaleOrders');
  const delegateBody = autoCode.slice(fnAt, fnAt + 800);
  assert.ok(
    /this\.deps\.broker\.getOpenAlgoOrders/.test(delegateBody),
    '★ 实盘委托必须把 broker.getOpenAlgoOrders 注入 staleOrders.ts',
  );
  assert.ok(
    /finalStatusOf:\s*\(row\)\s*=>\s*this\.finalStatusOf\(row\)/.test(delegateBody),
    '★ 实盘委托必须注入 finalStatusOf',
  );

  const staleCode = codeOnly(STALE);
  assert.ok(
    /input\.getOpenAlgoOrders\(/.test(staleCode),
    '★ 实盘仍必须问交易所要挂单列表',
  );
  assert.ok(
    /input\.finalStatusOf\(/.test(staleCode),
    '★ 实盘仍必须用 finalStatusOf 定终态',
  );
});

test('★★ getAlgoOrder 的 dryRun 守卫必须保留（那是它对模拟盘的既有约定）', () => {
  const BROKER = readFileSync(new URL('../binance/broker.ts', import.meta.url), 'utf8');
  /*
   * ⚠️ 不要为了"修死锁"就把 `if (this.dryRun) return null` 删掉 ——
   * 那会让模拟盘去查一个不存在的单号。修法应该在**调用方**（settleStaleOrders）。
   */
  assert.ok(
    /async getAlgoOrder[\s\S]{0,200}?if \(this\.dryRun\) return null/.test(codeOnly(BROKER)),
    '★ getAlgoOrder 的 dryRun 守卫要保留 —— 修法在调用方，不在它这里',
  );
});

test('★★★ 模拟盘 momentum_sniper 按标记价 High/Low 精确结算 45% Maker TP1（2bp费率 + 推进 TP1_BANKED_BE + 抬 SL 至 bePlusSl）', async () => {
  const prevEnvDir = process.env.AQ_SNIPER_DIR;
  const sniperTmpDir = mkdtempSync(path.join(tmpdir(), 'aq-dryrun-sniper-tp1-'));
  process.env.AQ_SNIPER_DIR = sniperTmpDir;
  initDb(':memory:');
  try {
    const model = aiModels.create({
      provider: 'custom',
      label: 'stub',
      model: 'stub',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 2048,
      timeoutSeconds: 30,
      maxRetries: 0,
    });
    const trader = traderStore.create({
      name: '模拟盘狙击Maker-TP1测试',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 300,
      paperStartingBalance: 300,
      mode: 'momentum_sniper',
      dryRun: true,
    });
    const registry = new SymbolRegistry([
      {
        symbol: 'SOLUSDT',
        status: 'TRADING',
        baseAsset: 'SOL',
        quoteAsset: 'USDT',
        pricePrecision: 2,
        quantityPrecision: 2,
        tickSize: 0.01,
        stepSize: 0.01,
        minQty: 0.01,
        maxQty: 10000,
        minNotional: 5,
        contractSize: 1,
      },
    ]);
    const openedMs = 50_000_000;
    const posId = positionStore.insert({
      traderId: trader.id,
      symbol: 'SOLUSDT',
      side: 'long',
      quantity: 3.0,
      entryPrice: 100.0,
      leverage: 7,
      liquidationPrice: 86.0,
      marginUsed: 42.857,
      stopLoss: 97.5,
      takeProfit: 108.5,
      stopOrderId: 'paper-sl-1',
      tpOrderId: 'paper-tp2-1',
      entryOrderId: 'paper-ent-1',
      openReasoning: 'sniper test',
    });
    getDb().run('UPDATE positions SET opened_at = ? WHERE id = ?', new Date(openedMs).toISOString(), posId);
    const st = createEmptySniperState(openedMs);
    st.positions.SOLUSDT = {
      symbol: 'SOLUSDT',
      side: 'long',
      stage: 'INITIAL',
      entryPrice: 100.0,
      initialQty: 3.0,
      tp1Qty: 1.35, // 45%
      leverage: 7,
      initialSl: 97.5,
      bePlusSl: 100.15,
      tp1Price: 103.5,
      shelf2Trigger: 106.0,
      tp2Price: 108.5,
      initialRiskUsd: 7.5,
      radarScore: 42,
      atr1hPct: 2.2,
      basisPct: 0,
      top20Imb: 0.1,
      openedAtMs: openedMs,
      lastGuardAtMs: openedMs,
      tp1FilledAtMs: null,
      shelf2TrailedAtMs: null,
    };
    writeSniperState(trader.id, st);

    const anchors = new Map<string, DryRunStopWatermarkAnchor>();
    const tp1Events: Array<{ symbol: string; filledQty: number; remainingQty: number; bePlusSl: number }> = [];
    const closedBookings: Array<{ reason: string; exitPrice: number; exitFee: number; qty: number }> = [];

    // Tick 1: 窗口内 High 刺穿 TP1 (103.65 >= 103.5) 后现价回落至 102.8，Low=99.8（未破 97.5 SL）
    const marks1 = await settleDryRunPositionsForTrader({
      traderId: trader.id,
      traderMode: 'momentum_sniper',
      registry,
      broker: { getMarkPrice: async () => 102.8 } as unknown as BrokerPort,
      dryRunRoundTripFee: (px, qty) => {
        const total = px * qty * 0.001;
        return { entryFee: total / 2, exitFee: total / 2 };
      },
      bookClosedPosition: async (local, reason, exitPrice, exitFee) => {
        closedBookings.push({ reason, exitPrice, exitFee, qty: local.quantity });
        positionStore.close(local.id);
      },
      onInfo: () => undefined,
      onWarn: () => undefined,
      stopWatermarkAnchorBySymbol: anchors,
      markRangeProvider: () => ({ minMark: 99.8, maxMark: 103.65, lastMark: 102.8, samples: 12 }),
      onSniperTp1Settled: (ev) => tp1Events.push(ev),
      nowMs: openedMs + 60_000,
    });

    assert.equal(marks1.length, 1, '45% TP1 落袋后剩余 55% 必须继续持仓奔跑 TP2');
    assert.equal(closedBookings.length, 0, '未触及 TP2 不得全平');
    assert.equal(tp1Events.length, 1);
    assert.equal(tp1Events[0]!.filledQty, 1.35);
    assert.equal(tp1Events[0]!.remainingQty, 1.65);
    assert.equal(tp1Events[0]!.bePlusSl, 100.15);

    const openAfterTp1 = positionStore.getOpenBySymbol(trader.id, 'SOLUSDT');
    assert.ok(openAfterTp1);
    assert.ok(Math.abs(openAfterTp1.quantity - 1.65) < 1e-9, '持仓量必须精确扣减至剩余 55% (1.65)');
    assert.equal(openAfterTp1.stop_loss, 100.15, '止损必须立即抬升至 bePlusSl (100.15)');

    const tradesAfterTp1 = tradeStore.list(trader.id, 10);
    assert.equal(tradesAfterTp1.length, 1);
    assert.equal(tradesAfterTp1[0]!.closeReason, 'manual_partial');
    assert.equal(tradesAfterTp1[0]!.exitPrice, 103.5);
    const expectedMakerExitFee = 103.5 * 1.35 * SNIPER_MAKER_TP_FEE_RATE;
    const expectedEntryFee = (103.5 * 1.35 * 0.001) / 2;
    assert.ok(
      Math.abs(tradesAfterTp1[0]!.fee - (expectedMakerExitFee + expectedEntryFee)) < 1e-6,
      `TP1 必须按 2bp Maker 费率计费（期望总费 ${(expectedMakerExitFee + expectedEntryFee).toFixed(6)}，实际 ${tradesAfterTp1[0]!.fee}）`,
    );

    const stateAfterTp1 = readSniperState(trader.id);
    assert.equal(stateAfterTp1.positions.SOLUSDT?.stage, 'TP1_BANKED_BE');
    assert.equal(stateAfterTp1.stats.tp1BankedCount, 1);
    assert.ok(stateAfterTp1.pendingEvents.some((e) => e.kind === 'tp1_filled' && e.symbol === 'SOLUSDT'));

    // Tick 2: 随后上涨刺穿 TP2 (108.6 >= 108.5) -> 剩余 55% (1.65) 以 2bp Maker 费率结清
    const marks2 = await settleDryRunPositionsForTrader({
      traderId: trader.id,
      traderMode: 'momentum_sniper',
      registry,
      broker: { getMarkPrice: async () => 108.6 } as unknown as BrokerPort,
      dryRunRoundTripFee: (px, qty) => {
        const total = px * qty * 0.001;
        return { entryFee: total / 2, exitFee: total / 2 };
      },
      bookClosedPosition: async (local, reason, exitPrice, exitFee) => {
        closedBookings.push({ reason, exitPrice, exitFee, qty: local.quantity });
        positionStore.close(local.id);
      },
      onInfo: () => undefined,
      onWarn: () => undefined,
      stopWatermarkAnchorBySymbol: anchors,
      markRangeProvider: () => ({ minMark: 102.5, maxMark: 108.6, lastMark: 108.6, samples: 10 }),
      nowMs: openedMs + 120_000,
    });
    assert.equal(marks2.length, 0);
    assert.equal(closedBookings.length, 1);
    assert.equal(closedBookings[0]!.reason, 'take_profit');
    assert.equal(closedBookings[0]!.exitPrice, 108.5);
    assert.ok(Math.abs(closedBookings[0]!.qty - 1.65) < 1e-9);
    assert.ok(
      Math.abs(closedBookings[0]!.exitFee - 108.5 * 1.65 * SNIPER_MAKER_TP_FEE_RATE) < 1e-6,
      'TP2 必须按 2bp Maker 费率计出场费',
    );
  } finally {
    closeDb();
    if (prevEnvDir === undefined) delete process.env.AQ_SNIPER_DIR;
    else process.env.AQ_SNIPER_DIR = prevEnvDir;
    rmSync(sniperTmpDir, { recursive: true, force: true });
  }
});
