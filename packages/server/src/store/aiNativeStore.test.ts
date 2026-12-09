/**
 * `aiNativeStore` + M28 迁移 + `trades.playbook` / `agent_memory.verified_by_cf` 单元测试。
 *
 * 严格使用 `os.tmpdir()` 隔离临时 SQLite 数据库，绝不触碰 `data/`。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, beforeEach, test } from 'node:test';

import { Db, closeDb, getDb, initDb } from '../db/index.js';
import { MIGRATIONS } from '../db/schema.js';
import { agentMemory } from './agentStore.js';
import {
  MAX_BRIEF_JSON_BYTES,
  MAX_SKIPPED_OUTCOMES_PER_TRADER,
  MAX_TRAJECTORIES_PER_TRADER,
  PLAYBOOK_MAX_ACTIVE_RULES,
  PLAYBOOK_MAX_COUNTEREXAMPLES,
  PLAYBOOK_MIN_SAMPLE_COUNT,
  aiPlaybookRules,
  aiSkippedOutcomes,
  aiTrajectories,
  createTrajectoryRegimeLookup,
  earliestRegimeSinceIso,
  playbookEffectiveWeight,
  truncateBriefJson,
} from './aiNativeStore.js';
import { aiModels, traders, trades } from './repositories.js';

const workDir = mkdtempSync(path.join(tmpdir(), 'aq-ainative-store-'));
const dbFile = path.join(workDir, 'test.sqlite');
let traderId = 0;
let otherTraderId = 0;

before(() => {
  initDb(dbFile);
});

beforeEach(() => {
  const db = getDb();
  db.exec(`
    DELETE FROM ai_trajectories;
    DELETE FROM ai_skipped_outcomes;
    DELETE FROM ai_playbook_revisions;
    DELETE FROM ai_playbook_rules;
    DELETE FROM agent_memory;
    DELETE FROM trades;
    DELETE FROM traders;
    DELETE FROM ai_models;
  `);

  const model = aiModels.create({
    provider: 'deepseek',
    label: 'test-model',
    model: 'deepseek-chat',
    baseUrl: 'https://example.invalid',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 120,
    maxRetries: 2,
  });

  traderId = traders.create({
    name: 'ai-native-paper',
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 100,
    paperStartingBalance: 100,
    mode: 'ai_native',
  }).id;

  otherTraderId = traders.create({
    name: 'ai-native-other',
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 100,
    paperStartingBalance: 100,
    mode: 'ai_native',
  }).id;
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/*  M28 Migration from v27                                                     */
/* -------------------------------------------------------------------------- */

test('★★★ M28 迁移可从 v27 平滑升级，建齐 4 张表、索引与可选列且重复 migrate() 幂等', () => {
  const migDir = mkdtempSync(path.join(tmpdir(), 'aq-mig28-'));
  const migFile = path.join(migDir, 'v27.sqlite');
  let migrated: Db | null = null;
  try {
    const raw = new DatabaseSync(migFile);
    raw.exec('PRAGMA foreign_keys = ON');
    for (const m of MIGRATIONS) {
      if (m.version > 27) continue;
      if (m.detachForeignKeys) raw.exec('PRAGMA foreign_keys = OFF');
      raw.exec(m.sql);
      if (m.detachForeignKeys) raw.exec('PRAGMA foreign_keys = ON');
    }
    raw.exec('PRAGMA user_version = 27');
    raw.close();

    migrated = new Db(migFile);
    migrated.migrate();

    const version = migrated.get<{ user_version: number }>('PRAGMA user_version')!.user_version;
    assert.equal(version, MIGRATIONS[MIGRATIONS.length - 1]!.version);

    const tables = migrated
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .map((r) => r.name);
    for (const t of [
      'ai_trajectories',
      'ai_skipped_outcomes',
      'ai_playbook_rules',
      'ai_playbook_revisions',
    ]) {
      assert.ok(tables.includes(t), `缺少表 ${t}`);
    }

    const tradeCols = migrated.all<{ name: string }>('PRAGMA table_info(trades)').map((c) => c.name);
    assert.ok(tradeCols.includes('playbook'), 'trades 缺少 playbook 列');

    const memCols = migrated
      .all<{ name: string }>('PRAGMA table_info(agent_memory)')
      .map((c) => c.name);
    assert.ok(memCols.includes('verified_by_cf'), 'agent_memory 缺少 verified_by_cf 列');
    assert.ok(memCols.includes('cf_verdict'), 'agent_memory 缺少 cf_verdict 列');

    const indexes = migrated
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
      .map((r) => r.name);
    assert.ok(indexes.includes('idx_ai_trajectories_trader_created'));
    assert.ok(indexes.includes('idx_ai_trajectories_decision'));
    assert.ok(indexes.includes('idx_ai_skipped_trader_created'));
    assert.ok(indexes.includes('idx_ai_skipped_eval_12h'));

    assert.doesNotThrow(() => migrated!.migrate(), '重复调用 migrate() 必须幂等');
  } finally {
    migrated?.close();
    rmSync(migDir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/*  aiTrajectories                                                             */
/* -------------------------------------------------------------------------- */

test('truncateBriefJson 严格限制 UTF-8 字节 <= 32KB 且保持合法 JSON（含多字节中文与 emoji）', () => {
  assert.equal(truncateBriefJson(null), null);
  assert.equal(truncateBriefJson(undefined), null);

  const small = JSON.stringify({ btc: 95000, regime: 'trend_up' });
  assert.equal(truncateBriefJson(small), small);

  const hugeObj = {
    summary: '行情观察🚀'.repeat(8000),
    rows: Array.from({ length: 200 }, (_, i) => ({ sym: `COIN${i}USDT`, note: '放量突破箱体上沿' })),
  };
  const truncated = truncateBriefJson(hugeObj);
  assert.ok(truncated !== null);
  assert.ok(
    Buffer.byteLength(truncated, 'utf8') <= MAX_BRIEF_JSON_BYTES,
    `裁剪后字节 ${Buffer.byteLength(truncated, 'utf8')} 不得超过 ${MAX_BRIEF_JSON_BYTES}`,
  );
  const parsed = JSON.parse(truncated) as {
    _truncated: boolean;
    originalBytes: number;
    preview: string;
  };
  assert.equal(parsed._truncated, true);
  assert.ok(parsed.originalBytes > MAX_BRIEF_JSON_BYTES);
  assert.ok(parsed.preview.length > 0);
});

test('aiTrajectories 读写、分页、摘要、按 decisionRecordId 查询与导出排序正确', () => {
  const id1 = aiTrajectories.insert({
    traderId,
    decisionRecordId: 101,
    cycleNumber: 1,
    modelId: 'deepseek-chat',
    regime: 'range_chop',
    brief: { equity: 100, btc: 90000 },
    toolTrace: [
      {
        round: 1,
        callId: 'c1',
        toolName: 'scan_market',
        args: { preset: 'range_low', limit: 5 },
        resultSummary: '{"items":[]}',
        ok: true,
        durationMs: 12,
      },
    ],
    reasoning: '箱体震荡，先观望。',
    decisions: [],
    riskVerdicts: [{ symbol: 'SOLUSDT', action: 'open_long', approved: false, reason: '滑点偏高' }],
    promptTokens: 1200,
    completionTokens: 350,
    reasoningTokens: 100,
    cachedTokens: 800,
    costUsd: 0.0021,
    latencyMs: 1850,
    roundsUsed: 2,
    createdAt: '2026-12-07T01:00:00.000Z',
  });

  const hugeBrief = 'X'.repeat(50_000);
  const id2 = aiTrajectories.insert({
    traderId,
    decisionRecordId: 102,
    cycleNumber: 2,
    modelId: 'deepseek-chat',
    regime: 'trend_up',
    briefJson: hugeBrief,
    reasoning: 'A'.repeat(400),
    toolCallCount: 3,
    roundsUsed: 4,
    createdAt: '2026-12-07T01:15:00.000Z',
  });

  const byDecision = aiTrajectories.getByDecisionRecordId(101);
  assert.ok(byDecision);
  assert.equal(byDecision.id, id1);
  assert.equal(byDecision.toolCallCount, 1);
  assert.equal(byDecision.toolTrace[0]!.toolName, 'scan_market');
  assert.equal(byDecision.riskVerdicts[0]!.approved, false);
  assert.equal(byDecision.cachedTokens, 800);

  const row2 = aiTrajectories.getById(id2)!;
  assert.ok(row2.briefJson && Buffer.byteLength(row2.briefJson, 'utf8') <= MAX_BRIEF_JSON_BYTES);

  const page1 = aiTrajectories.list(traderId, { limit: 1 });
  assert.equal(page1.length, 1);
  assert.equal(page1[0]!.id, id2);
  const page2 = aiTrajectories.list(traderId, { limit: 1, beforeId: id2 });
  assert.equal(page2.length, 1);
  assert.equal(page2[0]!.id, id1);

  const summaries = aiTrajectories.listSummaries(traderId, { limit: 10 });
  assert.equal(summaries.length, 2);
  assert.equal(summaries[0]!.hasBrief, true);
  assert.ok(summaries[0]!.reasoningPreview.endsWith('…'));

  const exportAsc = aiTrajectories.listForExport(traderId, { order: 'asc', limit: 10 });
  assert.deepEqual(
    exportAsc.map((r) => r.id),
    [id1, id2],
  );
  assert.equal(aiTrajectories.count(otherTraderId), 0);
});

test('★★★ aiTrajectories 严格按单机 MAX_TRAJECTORIES_PER_TRADER (2000) 有界裁剪且不误删他机数据', () => {
  assert.equal(MAX_TRAJECTORIES_PER_TRADER, 2000);

  // 他机写入 1 条，验证裁剪按 trader_id 隔离
  const otherId = aiTrajectories.insert({
    traderId: otherTraderId,
    cycleNumber: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
  });

  // 先用小上限验证 insert 自动触发裁剪
  const ids: number[] = [];
  for (let i = 0; i < 8; i += 1) {
    ids.push(
      aiTrajectories.insert({
        traderId,
        cycleNumber: i + 1,
        createdAt: new Date(Date.UTC(2026, 11, 7, 0, i, 0)).toISOString(),
        maxRetention: 5,
      }),
    );
  }
  assert.equal(aiTrajectories.count(traderId), 5);
  assert.deepEqual(
    aiTrajectories.list(traderId, { limit: 10 }).map((r) => r.id),
    ids.slice(-5).reverse(),
  );

  // 真实 2,005 行验证默认上限 2,000（事务内批量插入耗时 < 100ms）
  const db = getDb();
  db.run('DELETE FROM ai_trajectories WHERE trader_id = ?', traderId);
  db.transaction(() => {
    for (let i = 0; i < 2004; i += 1) {
      db.run(
        `INSERT INTO ai_trajectories (trader_id, cycle_number, created_at)
         VALUES (?, ?, ?)`,
        traderId,
        i + 1,
        new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      );
    }
  });
  aiTrajectories.insert({
    traderId,
    cycleNumber: 2005,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 2005)).toISOString(),
  });
  assert.equal(aiTrajectories.count(traderId), MAX_TRAJECTORIES_PER_TRADER);
  const newest = aiTrajectories.list(traderId, { limit: 1 })[0]!;
  assert.equal(newest.cycleNumber, 2005);
  assert.ok(aiTrajectories.getById(otherId), '不得误删其他机器人的轨迹');
});

test('★★★ aiTrajectories.listRegimeIndex / findRegimeAt 与 lookup 精确透传行情格局（跳过空值与越窗）', () => {
  aiTrajectories.insert({
    traderId,
    decisionRecordId: 501,
    cycleNumber: 10,
    regime: 'range_neutral',
    createdAt: '2026-12-09T00:00:00.000Z',
  });
  aiTrajectories.insert({
    traderId,
    decisionRecordId: 502,
    cycleNumber: 11,
    regime: '   ',
    createdAt: '2026-12-09T00:15:00.000Z',
  });
  aiTrajectories.insert({
    traderId,
    decisionRecordId: 503,
    cycleNumber: 12,
    regime: 'bull_momentum',
    createdAt: '2026-12-09T01:00:30.000Z',
  });
  aiTrajectories.insert({
    traderId: otherTraderId,
    decisionRecordId: 503,
    cycleNumber: 12,
    regime: 'bear_momentum',
    createdAt: '2026-12-09T01:00:30.000Z',
  });

  const rows = aiTrajectories.listRegimeIndex(traderId);
  assert.equal(rows.length, 2, '空白 regime 与他机记录必须被过滤');
  const lookup = createTrajectoryRegimeLookup([...rows].reverse());

  // 市价开仓：先下单(01:00:00)后写轨迹(01:00:30)，落在 +120s 宽限内命中当轮 bull_momentum
  assert.equal(lookup.atTimestamp('2026-12-09T01:00:00.000Z'), 'bull_momentum');
  // 限价成交：开仓于 00:40:00，前向跳过空白 #11 命中 #10 range_neutral（不被 20m 后的 #12 抢占）
  assert.equal(lookup.atTimestamp('2026-12-09T00:40:00.000Z'), 'range_neutral');
  // 超过前向 2h 窗口返回 null
  assert.equal(lookup.atTimestamp('2026-12-09T03:05:00.000Z'), null);
  // 放弃候选优先按 decisionRecordId / cycleNumber 精确命中，再回退时间戳
  assert.equal(
    lookup.forSkipped({
      decisionRecordId: 501,
      cycleNumber: 99,
      createdAt: '2026-12-09T05:00:00.000Z',
    }),
    'range_neutral',
  );
  assert.equal(
    lookup.forSkipped({
      decisionRecordId: null,
      cycleNumber: 12,
      createdAt: '2026-12-09T05:00:00.000Z',
    }),
    'bull_momentum',
  );
  assert.equal(
    lookup.forSkipped({
      decisionRecordId: null,
      cycleNumber: null,
      createdAt: '2026-12-09T00:20:00.000Z',
    }),
    'range_neutral',
  );

  // 单点 SQL 索引查询与 earliestRegimeSinceIso 前推 2h 一致
  assert.equal(aiTrajectories.findRegimeAt(traderId, '2026-12-09T01:00:00.000Z'), 'bull_momentum');
  assert.equal(aiTrajectories.findRegimeAt(traderId, '2026-12-09T00:40:00.000Z'), 'range_neutral');
  assert.equal(aiTrajectories.findRegimeAt(traderId, '2026-12-09T03:05:00.000Z'), null);
  assert.equal(
    earliestRegimeSinceIso(['2026-12-09T04:00:00.000Z', '2026-12-09T02:00:00.000Z', null]),
    '2026-12-09T00:00:00.000Z',
  );
  assert.equal(earliestRegimeSinceIso([null, 'invalid']), undefined);
});

/* -------------------------------------------------------------------------- */
/*  aiSkippedOutcomes                                                          */
/* -------------------------------------------------------------------------- */

test('aiSkippedOutcomes 批量写入、+4h/+12h/+24h 待回填筛选、更新与统计聚合准确', () => {
  const baseMs = Date.UTC(2026, 11, 6, 0, 0, 0);
  const ids = aiSkippedOutcomes.insertBatch([
    {
      traderId,
      decisionRecordId: 201,
      cycleNumber: 10,
      symbol: 'solusdt',
      intendedSide: 'long',
      playbook: 'range_reversion',
      refPrice: 150,
      reason: '盘口较薄等待回踩',
      createdAt: new Date(baseMs).toISOString(), // 距 now 25h
    },
    {
      traderId,
      decisionRecordId: 202,
      cycleNumber: 11,
      symbol: 'ETHUSDT',
      intendedSide: 'short',
      playbook: 'trend_breakout',
      refPrice: 3000,
      reason: '与 BTC 相关性过高',
      createdAt: new Date(baseMs + 12 * 3_600_000).toISOString(), // 距 now 13h
    },
    {
      traderId,
      decisionRecordId: 203,
      cycleNumber: 12,
      symbol: 'BTCUSDT',
      intendedSide: 'long',
      playbook: 'event_catalyst',
      refPrice: 92000,
      reason: 'CPI 公布前观望',
      createdAt: new Date(baseMs + 23 * 3_600_000).toISOString(), // 距 now 2h（未满 4h）
    },
    {
      // 非法 refPrice 应跳过不落库
      traderId,
      symbol: 'BADUSDT',
      intendedSide: 'long',
      refPrice: 0,
      reason: 'invalid',
    },
  ]);
  assert.equal(ids.length, 3);
  assert.equal(aiSkippedOutcomes.getById(ids[0]!)!.symbol, 'SOLUSDT');

  const nowAt = new Date(baseMs + 25 * 3_600_000).toISOString();
  assert.deepEqual(
    aiSkippedOutcomes.listPending('4h', { nowIso: nowAt }).map((r) => r.id),
    [ids[0], ids[1]],
  );
  assert.deepEqual(
    aiSkippedOutcomes.listPending('12h', { nowIso: nowAt }).map((r) => r.id),
    [ids[0], ids[1]],
  );
  assert.deepEqual(
    aiSkippedOutcomes.listPending('24h', { nowIso: nowAt }).map((r) => r.id),
    [ids[0]],
  );

  // 回填第一条：躲坑（intended long，结果大跌 -4%）
  assert.equal(
    aiSkippedOutcomes.updateEvaluation(ids[0]!, {
      price4h: 147,
      delta4hPct: -2,
      evaluated4hAt: nowAt,
      price12h: 144,
      delta12hPct: -4,
      evaluated12hAt: nowAt,
      price24h: 142.5,
      delta24hPct: -5,
      evaluated24hAt: nowAt,
      verdict: 'dodged_loss',
    }),
    true,
  );
  // 回填第二条：踏空（intended short，结果大跌有利于空头 +3%）
  assert.equal(
    aiSkippedOutcomes.updateEvaluation(ids[1]!, {
      price4h: 2940,
      delta4hPct: 2,
      evaluated4hAt: nowAt,
      price12h: 2910,
      delta12hPct: 3,
      evaluated12hAt: nowAt,
      verdict: 'missed_winner',
    }),
    true,
  );
  // 空 patch 返回 false
  assert.equal(aiSkippedOutcomes.updateEvaluation(ids[2]!, {}), false);

  assert.equal(aiSkippedOutcomes.listPending('12h', { nowIso: nowAt }).length, 0);
  const summary = aiSkippedOutcomes.summarize(traderId);
  assert.equal(summary.total, 3);
  assert.equal(summary.evaluated4h, 2);
  assert.equal(summary.evaluated12h, 2);
  assert.equal(summary.evaluated24h, 1);
  assert.equal(summary.dodgedLoss, 1);
  assert.equal(summary.missedWinner, 1);
  assert.equal(summary.neutral, 0);
  assert.equal(summary.pending, 1);
  assert.equal(summary.dodgedRatePct, 50);
  assert.equal(summary.missedRatePct, 50);
  assert.equal(summary.avgDelta4hPct, 0);
  assert.equal(summary.avgDelta12hPct, -0.5);
  assert.equal(summary.avgDelta24hPct, -5);

  const filtered = aiSkippedOutcomes.list(traderId, {
    playbook: 'range_reversion',
    verdict: 'dodged_loss',
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]!.symbol, 'SOLUSDT');

  // trim 只裁已完成 +24h 回填的行，待回填行必须保留
  const trimmed = aiSkippedOutcomes.trim(traderId, 0);
  assert.equal(trimmed, 1);
  assert.equal(aiSkippedOutcomes.count(traderId), 2);
  assert.equal(aiSkippedOutcomes.getById(ids[0]!), null);
  assert.ok(aiSkippedOutcomes.getById(ids[1]!));
  assert.ok(aiSkippedOutcomes.getById(ids[2]!));
});

test('★★★ aiSkippedOutcomes.insertBatch 自动裁剪超过 5000 条的已回填(+24h)记录并保留待回填行', () => {
  const db = getDb();
  const baseMs = Date.parse('2026-11-01T00:00:00.000Z');
  // 批量灌入 5005 条已完成 +24h 回填的历史记录
  db.transaction(() => {
    for (let i = 0; i < 5005; i += 1) {
      const ts = new Date(baseMs + i * 1000).toISOString();
      db.run(
        `INSERT INTO ai_skipped_outcomes (
           trader_id, symbol, intended_side, ref_price, reason,
           price_24h, delta_24h_pct, verdict, evaluated_24h_at, created_at
         ) VALUES (?, 'BTCUSDT', 'long', 90000, 'seed', 88000, -2.22, 'dodged_loss', ?, ?)`,
        traderId,
        ts,
        ts,
      );
    }
  });
  assert.equal(aiSkippedOutcomes.count(traderId), 5005);

  // 生产路径 insertBatch 写入 2 条新的待回填记录 → 自动将已回填行裁剪至 5000，总计 5002
  const inserted = aiSkippedOutcomes.insertBatch([
    { traderId, symbol: 'ETHUSDT', intendedSide: 'long', refPrice: 3000, reason: 'new-1' },
    { traderId, symbol: 'SOLUSDT', intendedSide: 'short', refPrice: 150, reason: 'new-2' },
  ]);
  assert.equal(inserted.length, 2);
  const evalCount = db.get<{ c: number }>(
    'SELECT COUNT(*) AS c FROM ai_skipped_outcomes WHERE trader_id = ? AND evaluated_24h_at IS NOT NULL',
    traderId,
  )?.c;
  assert.equal(evalCount, MAX_SKIPPED_OUTCOMES_PER_TRADER);
  assert.equal(aiSkippedOutcomes.count(traderId), MAX_SKIPPED_OUTCOMES_PER_TRADER + 2);
  assert.ok(aiSkippedOutcomes.getById(inserted[0]!));
  assert.ok(aiSkippedOutcomes.getById(inserted[1]!));
});

/* -------------------------------------------------------------------------- */
/*  aiPlaybookRules                                                            */
/* -------------------------------------------------------------------------- */

test('★★★ aiPlaybookRules 校验最小 5 样本、最多 12 条活跃、反例衰减与 3 次自动退休', () => {
  assert.equal(PLAYBOOK_MIN_SAMPLE_COUNT, 5);
  assert.equal(PLAYBOOK_MAX_ACTIVE_RULES, 12);
  assert.equal(PLAYBOOK_MAX_COUNTEREXAMPLES, 3);
  assert.equal(playbookEffectiveWeight(0), 1);
  assert.equal(playbookEffectiveWeight(1), 0.5);
  assert.ok(Math.abs(playbookEffectiveWeight(2) - 1 / 3) < 1e-12);
  assert.equal(playbookEffectiveWeight(3), 0.25);

  // 样本不足 5 拒绝
  const lowSample = aiPlaybookRules.upsert({
    traderId,
    ruleKey: 'thin_book_limit',
    title: '薄盘优先限价',
    conditionText: '24h 成交额 < 10M 且预估滑点 > 12bps',
    guidanceText: '改用限价单或放弃追市价',
    sampleCount: 4,
  });
  assert.equal(lowSample.ok, false);
  if (!lowSample.ok) assert.equal(lowSample.code, 'insufficient_samples');

  // 写入 12 条活跃原则成功，第 13 条被拒绝
  for (let i = 1; i <= 12; i += 1) {
    const res = aiPlaybookRules.upsert({
      traderId,
      ruleKey: `rule_${i}`,
      title: `原则 ${i}`,
      conditionText: `条件 ${i} >= 1.5x ATR`,
      guidanceText: `执行指引 ${i}`,
      sampleCount: 5 + i,
      evidenceTradeIds: [i, i, 100 + i],
    });
    assert.equal(res.ok, true, `第 ${i} 条应写入成功`);
    if (res.ok) {
      assert.equal(res.created, true);
      assert.equal(res.rule.version, 1);
      assert.deepEqual(res.rule.evidenceTradeIds, [i, 100 + i]);
    }
  }
  const thirteenth = aiPlaybookRules.upsert({
    traderId,
    ruleKey: 'rule_13',
    title: '超限原则',
    conditionText: '条件 13',
    guidanceText: '指引 13',
    sampleCount: 10,
  });
  assert.equal(thirteenth.ok, false);
  if (!thirteenth.ok) assert.equal(thirteenth.code, 'max_active_rules');

  // 更新已有活跃原则不占新名额，且版本号递增 + 记录快照
  const upd = aiPlaybookRules.upsert({
    traderId,
    ruleKey: 'rule_1',
    title: '原则 1（修订）',
    conditionText: '条件 1 >= 2.0x ATR',
    guidanceText: '新指引 1',
    sampleCount: 12,
    changeNote: '10 笔反思收紧条件',
  });
  assert.equal(upd.ok, true);
  if (upd.ok) {
    assert.equal(upd.created, false);
    assert.equal(upd.rule.version, 2);
    assert.equal(upd.rule.title, '原则 1（修订）');
  }

  // 反例衰减：1 → 0.5, 2 → 1/3, 3 → 0.25 + 自动退休（释放 1 个活跃名额）
  const ce1 = aiPlaybookRules.recordCounterexample(traderId, 'rule_1', {
    note: '反例 1',
    evidenceTradeId: 901,
  });
  assert.equal(ce1.ok, true);
  if (ce1.ok) {
    assert.equal(ce1.autoRetired, false);
    assert.equal(ce1.rule.counterexamples, 1);
    assert.equal(ce1.rule.effectiveWeight, 0.5);
    assert.equal(ce1.rule.status, 'active');
    assert.ok(ce1.rule.evidenceTradeIds.includes(901));
  }

  const ce2 = aiPlaybookRules.recordCounterexample(traderId, 'rule_1', { note: '反例 2' });
  assert.equal(ce2.ok, true);
  if (ce2.ok) {
    assert.equal(ce2.autoRetired, false);
    assert.equal(ce2.rule.counterexamples, 2);
    assert.ok(Math.abs(ce2.rule.effectiveWeight - 1 / 3) < 1e-12);
    assert.equal(ce2.rule.status, 'active');
  }

  const ce3 = aiPlaybookRules.recordCounterexample(traderId, 'rule_1', { note: '反例 3' });
  assert.equal(ce3.ok, true);
  if (ce3.ok) {
    assert.equal(ce3.autoRetired, true);
    assert.equal(ce3.rule.counterexamples, 3);
    assert.equal(ce3.rule.effectiveWeight, 0.25);
    assert.equal(ce3.rule.status, 'retired');
  }

  assert.equal(aiPlaybookRules.listActive(traderId).length, 11);

  // 退休后释放名额，第 13 条可写入
  const nowAllowed = aiPlaybookRules.upsert({
    traderId,
    ruleKey: 'rule_13',
    title: '补位原则',
    conditionText: '条件 13',
    guidanceText: '指引 13',
    sampleCount: 10,
  });
  assert.equal(nowAllowed.ok, true);
  assert.equal(aiPlaybookRules.listActive(traderId).length, 12);

  // 活跃已满 12 条时，尝试回滚已退休的 rule_1 到 v1（active）应被拒绝且原状态不变
  const blockedRollback = aiPlaybookRules.rollbackToVersion(traderId, 'rule_1', 1);
  assert.equal(blockedRollback.ok, false);
  if (!blockedRollback.ok) assert.equal(blockedRollback.code, 'max_active_rules');
  assert.equal(aiPlaybookRules.getByKey(traderId, 'rule_1')!.status, 'retired');

  // 禁用 rule_13 后，回滚 rule_1 到 v1 成功并保留完整单调递增版本历史
  const disabled = aiPlaybookRules.setStatus(traderId, 'rule_13', 'disabled', {
    changeNote: '人工暂停',
  });
  assert.equal(disabled.ok, true);

  const rolled = aiPlaybookRules.rollbackToVersion(traderId, 'rule_1', 1);
  assert.equal(rolled.ok, true);
  if (rolled.ok) {
    assert.equal(rolled.restoredFromVersion, 1);
    assert.equal(rolled.rule.version, 6);
    assert.equal(rolled.rule.title, '原则 1');
    assert.equal(rolled.rule.status, 'active');
    assert.equal(rolled.rule.counterexamples, 0);
    assert.equal(rolled.rule.effectiveWeight, 1);
    assert.equal(rolled.rule.sampleCount, 6);
  }

  const revisions = aiPlaybookRules.listRevisions(traderId, 'rule_1');
  assert.equal(revisions.length, 6);
  assert.deepEqual(
    revisions.map((r) => r.version),
    [6, 5, 4, 3, 2, 1],
  );
  assert.match(revisions[0]!.changeNote, /回滚至 v1/);

  // 不存在的历史版本返回 not_found 且不修改当前行
  const missingVer = aiPlaybookRules.rollbackToVersion(traderId, 'rule_1', 999);
  assert.equal(missingVer.ok, false);
  if (!missingVer.ok) assert.equal(missingVer.code, 'not_found');
  assert.equal(aiPlaybookRules.getByKey(traderId, 'rule_1')!.version, 6);
});

/* -------------------------------------------------------------------------- */
/*  Backward-compatible column hooks + cascade delete                          */
/* -------------------------------------------------------------------------- */

test('trades.playbook 与 agent_memory.verified_by_cf / cf_verdict 100% 向后兼容', () => {
  const openedAt = '2026-12-07T00:00:00.000Z';
  const closedAt1 = '2026-12-07T01:00:00.000Z';
  const closedAt2 = '2026-12-07T02:00:00.000Z';

  // 旧调用方不传 playbook
  const t1 = trades.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 90000,
    exitPrice: 91000,
    leverage: 5,
    grossPnl: 10,
    closeReason: 'take_profit',
    openedAt,
    closedAt: closedAt1,
  }).id;

  // ai_native 调用方传入 playbook
  const t2 = trades.insert({
    traderId,
    symbol: 'SOLUSDT',
    side: 'short',
    quantity: 1,
    entryPrice: 150,
    exitPrice: 153,
    leverage: 4,
    grossPnl: -3,
    closeReason: 'stop_loss',
    openedAt,
    closedAt: closedAt2,
    playbook: 'squeeze_fade',
  }).id;

  const list = trades.list(traderId, 10);
  const rec1 = list.find((t) => t.id === t1)!;
  const rec2 = list.find((t) => t.id === t2)!;
  assert.equal(rec1.playbook, null);
  assert.equal(rec2.playbook, 'squeeze_fade');

  // agent_memory 旧调用默认 verifiedByCf=false, cfVerdict=null
  assert.equal(
    agentMemory.insert({
      traderId,
      tradeId: t1,
      symbol: 'BTCUSDT',
      closeReason: 'take_profit',
      netPnl: 10,
      lesson: '顺势止盈',
      tags: ['trend'],
    }),
    true,
  );
  const m1 = agentMemory.getByTradeId(t1)!;
  assert.equal(m1.verifiedByCf, false);
  assert.equal(m1.cfVerdict, null);

  // 反事实就绪后二次复盘更新
  assert.equal(
    agentMemory.updateCounterfactual({
      tradeId: t1,
      cfVerdict: 'early_exit',
      lesson: '顺势止盈，+12h 继续上涨 4%，可考虑保留追踪仓位',
      tags: ['trend', 'cf_verified'],
    }),
    true,
  );
  const m1Updated = agentMemory.getByTradeId(t1)!;
  assert.equal(m1Updated.verifiedByCf, true);
  assert.equal(m1Updated.cfVerdict, 'early_exit');
  assert.match(m1Updated.lesson, /\+12h/);

  // 直接带 verifiedByCf / cfVerdict 写入
  assert.equal(
    agentMemory.insert({
      traderId,
      tradeId: t2,
      symbol: 'SOLUSDT',
      closeReason: 'stop_loss',
      netPnl: -3,
      lesson: '逆势摸顶被扫，+12h 继续逼空，硬止损有效躲坑',
      tags: ['squeeze_fade'],
      verifiedByCf: true,
      cfVerdict: 'good_stop',
    }),
    true,
  );
  const m2 = agentMemory.getByTradeId(t2)!;
  assert.equal(m2.verifiedByCf, true);
  assert.equal(m2.cfVerdict, 'good_stop');
});

test('删除机器人时 4 张 M28 新表通过 ON DELETE CASCADE 自动级联清理', () => {
  aiTrajectories.insert({ traderId, cycleNumber: 1 });
  aiSkippedOutcomes.insertBatch([
    { traderId, symbol: 'ETHUSDT', intendedSide: 'long', refPrice: 3000, reason: '等待确认' },
  ]);
  aiPlaybookRules.upsert({
    traderId,
    ruleKey: 'cascade_test',
    title: '级联测试',
    conditionText: 'RSI > 70',
    guidanceText: '不追高',
    sampleCount: 6,
  });

  getDb().run('DELETE FROM traders WHERE id = ?', traderId);
  assert.equal(aiTrajectories.count(traderId), 0);
  assert.equal(aiSkippedOutcomes.count(traderId), 0);
  assert.equal(aiPlaybookRules.list(traderId).length, 0);
  assert.equal(aiPlaybookRules.listRevisions(traderId, 'cascade_test').length, 0);
});
