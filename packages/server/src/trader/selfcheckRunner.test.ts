import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeDb, getDb, initDb } from '../db/index.js';
import { aiModels, decisions, traders } from '../store/repositories.js';
import { collectEvidenceFromDb, runSelfCheck, SELFCHECK_SCOPE } from './selfcheckRunner.js';

let workDir: string;
let traderId = 0;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-selfcheck-runner-'));
  initDb(path.join(workDir, 'selfcheck.sqlite'));
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  const db = initDb(path.join(workDir, 'selfcheck.sqlite'));
  db.exec(`
    DELETE FROM runtime_logs;
    DELETE FROM decision_records;
    DELETE FROM positions;
    DELETE FROM traders;
    DELETE FROM ai_models;
  `);
  const mod = aiModels.create({
    provider: 'openai',
    label: 'sc-model',
    model: 'gpt-test',
    baseUrl: 'https://example.invalid',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 1024,
    timeoutSeconds: 30,
    maxRetries: 0,
  });
  traderId = traders.create({
    name: 'selfcheck-bot',
    mode: 'ai_managed',
    dryRun: true,
    exchangeAccountId: null,
    aiModelId: mod.id,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    paperStartingBalance: 1000,
  }).id;
  traders.setStatus(traderId, 'running', null);
});

test('★★★ #152 P1 #4：collectEvidenceFromDb 必须按 createdAt >= since 过滤 runtimeLogs，禁止已过期旧错误连续误报', () => {
  const db = getDb();
  const tenHoursAgo = new Date(Date.now() - 10 * 3_600_000).toISOString();
  const oneHourAgo = new Date(Date.now() - 1 * 3_600_000).toISOString();

  /* 窗口外（10 小时前）的历史错误与告警 —— 默认 6 小时窗口不得计入 */
  db.run(
    'INSERT INTO runtime_logs (trader_id, level, scope, message, created_at) VALUES (?, ?, ?, ?, ?)',
    traderId,
    'error',
    'legacy-fixed-error',
    '10h old historical error',
    tenHoursAgo,
  );
  db.run(
    'INSERT INTO runtime_logs (trader_id, level, scope, message, created_at) VALUES (?, ?, ?, ?, ?)',
    null,
    'warn',
    'legacy-fixed-warn',
    '10h old historical warn',
    tenHoursAgo,
  );

  /* 自检自己的日志（即便在窗口内）也不得作为异常来源自举 */
  db.run(
    'INSERT INTO runtime_logs (trader_id, level, scope, message, created_at) VALUES (?, ?, ?, ?, ?)',
    traderId,
    'error',
    SELFCHECK_SCOPE,
    'selfcheck previous finding',
    oneHourAgo,
  );

  /* 窗口内（1 小时前）的真实错误与告警必须计入 */
  db.run(
    'INSERT INTO runtime_logs (trader_id, level, scope, message, created_at) VALUES (?, ?, ?, ?, ?)',
    traderId,
    'error',
    'exec',
    'recent execution failure',
    oneHourAgo,
  );
  db.run(
    'INSERT INTO runtime_logs (trader_id, level, scope, message, created_at) VALUES (?, ?, ?, ?, ?)',
    traderId,
    'warn',
    'exchange',
    'recent rate limit warn',
    oneHourAgo,
  );

  const evidence6h = collectEvidenceFromDb(traderId, 6);
  assert.deepEqual(
    evidence6h.errorLogsByScope.map((e) => e.scope),
    ['exec'],
    '6 小时窗口必须排除 10 小时前已修复旧错误与 selfcheck 自有日志',
  );
  assert.deepEqual(
    evidence6h.warnLogsByScope.map((w) => w.scope),
    ['exchange'],
    '6 小时窗口必须排除 10 小时前旧告警（包含 trader_id 为 null 的系统日志）',
  );

  /* 放宽到 12 小时窗口时，10 小时前的日志也应能正常纳入 */
  const evidence12h = collectEvidenceFromDb(traderId, 12);
  assert.equal(evidence12h.errorLogsByScope.length, 2);
  assert.equal(evidence12h.warnLogsByScope.length, 2);
});

test('★★★ #152 P1 #4：runSelfCheck 不受 6h 窗口外历史 errorLogs 误报影响', async () => {
  const db = getDb();
  const tenHoursAgo = new Date(Date.now() - 10 * 3_600_000).toISOString();
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60_000).toISOString();

  db.run(
    'INSERT INTO runtime_logs (trader_id, level, scope, message, created_at) VALUES (?, ?, ?, ?, ?)',
    traderId,
    'error',
    'stale-scope',
    'old error that was already fixed',
    tenHoursAgo,
  );
  decisions.log({
    traderId,
    cycleNumber: 1,
    systemPrompt: 'sys',
    userPrompt: 'p',
    cotTrace: 'r',
    decisions: [],
    rawResponse: '[]',
    executionLog: [],
    candidateSymbols: [],
    success: true,
    error: null,
    aiLatencyMs: 100,
    promptTokens: 10,
    completionTokens: 10,
  });
  assert.ok(decisions.list(traderId, 10).length === 1);

  const res = await runSelfCheck(traderId, { windowHours: 6 });
  assert.equal(
    res.evidence.errorLogsByScope.length,
    0,
    '仅有窗口外旧错误时，自检不得再将其报告为错误日志爆发',
  );
  assert.equal(
    res.deterministic.some((f) => f.severity !== 'info' && (f.title.includes('stale-scope') || f.detail.includes('错误'))),
    false,
  );
});
