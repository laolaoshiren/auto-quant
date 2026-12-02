/**
 * 观察笔记结构化价位触发器与零 Token 触达检测单测（`packages/server/src/managed/noteTrigger.test.ts`）
 *
 * 覆盖：
 *   - 真实线上中文 A/B 双方案笔记（区间的 `-`/`~`/`至`/`到`、收上/突破/站上/站回/上破、收破/跌破/失守/下破）
 *   - 非价格数字屏蔽（15m/4h/1m、2.0x/1.5×ATR、55%/1.2%、3 根、AI500≥75/75分、SL/TP/止损/止盈、不破/假突破）
 *   - 失效/删除条件识别（`isInvalidation: true`，不作为开仓唤醒）
 *   - `referencePrice` 偏离 > 35% 异常过滤与小币种高精度（0.001660-0.001670 / 0.00000845）
 *   - `evaluateNotePriceTriggers` 容差、15m 影线扫入、持仓/挂单/冷却/过期/归零过滤、权重×置信度排序
 *   - `extractNoteWatchedSymbolsWithTriggers` 扫描池提取
 *   - `notes.ts` 240 字符放宽（不截断 B 方案）、派生字段与 `listActive` 综合优先级排序
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { closeDb, getDb, initDb } from '../db/index.js';
import { aiModels, traders } from '../store/repositories.js';
import {
  getNotePriceTriggers,
  isHoldingManagementNote,
  managedNotesStore,
  NOTE_TRIGGER_MAX_LENGTH,
  notePriorityScore,
  type ManagedNote,
} from './notes.js';
import {
  evaluateNotePriceTriggers,
  extractNoteWatchedSymbolsWithTriggers,
  parseNotePriceTriggers,
} from './noteTrigger.js';

function makeNote(overrides: Partial<ManagedNote> = {}): ManagedNote {
  const counterexamples = overrides.counterexamples ?? 0;
  const effectiveWeight =
    overrides.effectiveWeight ??
    (counterexamples >= 3 ? 0 : Math.round((1 / (1 + counterexamples)) * 100) / 100);
  return {
    id: 1,
    traderId: 1,
    symbol: 'SKYUSDT',
    note: '4h 多头结构，等待回踩价值区上沿或放量突破确认',
    triggerCondition: 'A) 15m 缩量<1.2x 回踩 0.0512-0.0522（价值区上沿）收长下影；B) 15m 量比≥2.0x 收上 0.0543',
    bias: 'long',
    confidence: 80,
    counterexamples,
    effectiveWeight,
    lastSeenInPoolAt: '2026-12-01T08:00:00.000Z',
    expiresAt: '2026-12-08T08:00:00.000Z',
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/*  1. Parser: Real Production Examples & Multi-Plan A/B Notes                 */
/* -------------------------------------------------------------------------- */

test('★ 线上真实笔记解析：A/B 双方案回踩区间 + 放量收上 + 失效删除句精准拆解', () => {
  // 样例 1：多头 A/B 双方案
  const t1 = parseNotePriceTriggers(
    'A) 15m 缩量<1.2x 回踩 0.0512-0.0522（价值区上沿）收长下影...；B) 15m 量比≥2.0x 收上 0.0543...',
    0.053,
  );
  assert.equal(t1.length, 2);
  assert.equal(t1[0]!.kind, 'zone');
  assert.equal(t1[0]!.low, 0.0512);
  assert.equal(t1[0]!.high, 0.0522);
  assert.ok(!t1[0]!.isInvalidation);
  assert.equal(t1[1]!.kind, 'break_above');
  assert.equal(t1[1]!.low, 0.0543);
  assert.equal(t1[1]!.high, 0.0543);
  assert.ok(!t1[1]!.isInvalidation);

  // 样例 2：空头 A/B 双方案 + 失效删除条件
  const t2 = parseNotePriceTriggers(
    'A) 反抽 0.2936-0.2950 挂 limit 空...；B) 收破 0.2870...；若放量收回 0.2963 上方则删除',
    0.291,
  );
  assert.equal(t2.length, 3);
  assert.deepEqual(
    t2.map((x) => ({ kind: x.kind, low: x.low, high: x.high, inv: Boolean(x.isInvalidation) })),
    [
      { kind: 'zone', low: 0.2936, high: 0.295, inv: false },
      { kind: 'break_below', low: 0.287, high: 0.287, inv: false },
      { kind: 'break_above', low: 0.2963, high: 0.2963, inv: true },
    ],
  );

  // 样例 3：小币种 6 位小数精度回踩区间
  const t3 = parseNotePriceTriggers('缩量回踩 0.001660-0.001670（POC）收长下影...', 0.00169);
  assert.equal(t3.length, 1);
  assert.equal(t3[0]!.kind, 'zone');
  assert.equal(t3[0]!.low, 0.00166);
  assert.equal(t3[0]!.high, 0.00167);
  assert.match(t3[0]!.label, /0\.001660-0\.001670/);

  // 样例 4：简单放量突破 + 量比过滤
  const t4 = parseNotePriceTriggers('突破 152.4 且量比>1.8x', 150);
  assert.equal(t4.length, 1);
  assert.equal(t4[0]!.kind, 'break_above');
  assert.equal(t4[0]!.low, 152.4);
  assert.equal(t4[0]!.high, 152.4);
});

test('★ 解析全量中英文区间连接符、突破/跌破动词与单价回踩位', () => {
  // 区间连接符：- / ~ / ～ / 至 / 到 / to / 逆序边界自动归一
  for (const text of [
    '回踩 0.0512-0.0522',
    '回踩 0.0512~0.0522',
    '回踩 0.0512～0.0522',
    '回踩 0.0512 至 0.0522',
    '回踩 0.0512到0.0522',
    'retest 0.0512 to 0.0522',
    '反抽 0.0522-0.0512',
  ]) {
    const parsed = parseNotePriceTriggers(text, 0.053);
    assert.equal(parsed.length, 1, `应解析区间：${text}`);
    assert.equal(parsed[0]!.kind, 'zone');
    assert.equal(parsed[0]!.low, 0.0512);
    assert.equal(parsed[0]!.high, 0.0522);
  }

  // 向上突破动词集合
  const aboveCases: Array<[string, number]> = [
    ['收上 0.0543', 0.0543],
    ['突破 152.4', 152.4],
    ['站上 0.9580', 0.958],
    ['站回 0.001690', 0.00169],
    ['上破 2.183', 2.183],
    ['15m 站稳 152.5 且量比 > 1.8x', 152.5],
    ['15m 收盘在 0.0543 上方', 0.0543],
    ['15m close above $152.40 with vol > 2.0x', 152.4],
    ['breakout above 68,500', 68500],
  ];
  for (const [text, expected] of aboveCases) {
    const parsed = parseNotePriceTriggers(text);
    assert.equal(parsed.length, 1, `应解析 break_above：${text}`);
    assert.equal(parsed[0]!.kind, 'break_above');
    assert.equal(parsed[0]!.low, expected);
  }

  // 向下跌破动词集合
  const belowCases: Array<[string, number]> = [
    ['收破 0.2870', 0.287],
    ['跌破 0.0182', 0.0182],
    ['失守 0.2830', 0.283],
    ['下破 1685', 1685],
    ['向下突破 0.2870', 0.287],
    ['15m 收盘在 0.2870 下方', 0.287],
    ['breakdown below 0.2870', 0.287],
  ];
  for (const [text, expected] of belowCases) {
    const parsed = parseNotePriceTriggers(text);
    assert.equal(parsed.length, 1, `应解析 break_below：${text}`);
    assert.equal(parsed[0]!.kind, 'break_below');
    assert.equal(parsed[0]!.high, expected);
  }

  // 单价回踩/反抽（不误判为向上突破）
  const single1 = parseNotePriceTriggers('回踩 POC 149.8 缩量企稳', 152);
  assert.equal(single1.length, 1);
  assert.equal(single1[0]!.kind, 'zone');
  assert.equal(single1[0]!.low, 149.8);
  assert.equal(single1[0]!.high, 149.8);

  const single2 = parseNotePriceTriggers('反抽 0.9165 限价空', 0.905);
  assert.equal(single2.length, 1);
  assert.equal(single2[0]!.kind, 'zone');
  assert.equal(single2[0]!.low, 0.9165);

  const single3 = parseNotePriceTriggers('回踩 0.0512 上方企稳做多', 0.052);
  assert.equal(single3.length, 1);
  assert.equal(single3[0]!.kind, 'zone');
  assert.equal(single3[0]!.low, 0.0512);
});

/* -------------------------------------------------------------------------- */
/*  2. False-Positive Prevention (SL/TP, Indicators, Multipliers, Ref Filter)  */
/* -------------------------------------------------------------------------- */

test('★ 严防误提取：彻底隔离 SL/TP/止损/止盈、百分比、量比/ATR、K线周期根数、AI500分数与否定句', () => {
  // 1) SL / TP / 止损 / 止盈绝不当成入场触发价
  const withSlTp = parseNotePriceTriggers(
    '回踩 0.0512-0.0522 挂多（SL 0.0498, TP 0.0560-0.0580），止损 0.0495，止盈看 0.0590/0.0620，TP1 0.0555，stop loss 0.0490',
    0.053,
  );
  assert.equal(withSlTp.length, 1, 'SL/TP 后的所有单价与区间均必须隔离');
  assert.equal(withSlTp[0]!.kind, 'zone');
  assert.equal(withSlTp[0]!.low, 0.0512);
  assert.equal(withSlTp[0]!.high, 0.0522);

  // 2) 纯非价格指标条件：必须返回空数组 []
  const noiseOnly = parseNotePriceTriggers(
    '15m 与 4h 及 1m 连续 3 根阳线，实体占比 55%，回撤 1.2%（50-60%），量比 2.0x（1.2x-1.8x），振幅 1.5×ATR，AI500 ≥ 75 分，RSI14 < 35，EMA20 多头，06:00 观察',
  );
  assert.deepEqual(noiseOnly, []);

  // 3) 否定词与假突破/不破不误抽
  const negated = parseNotePriceTriggers(
    '回踩 0.0512-0.0522 且不破 0.0505、未跌破 0.0500；假跌破 0.0508 后收回 0.0528',
    0.052,
  );
  assert.equal(negated.length, 2);
  assert.equal(negated[0]!.kind, 'zone');
  assert.equal(negated[0]!.low, 0.0512);
  assert.equal(negated[1]!.kind, 'break_above');
  assert.equal(negated[1]!.low, 0.0528);

  // 4) 失效条件识别（分号、逗号、括号、逗号+则删除）
  const invComma = parseNotePriceTriggers('15m 放量突破 2.183，若跌破 2.05 作废', 2.12);
  assert.equal(invComma.length, 2);
  assert.equal(invComma[0]!.kind, 'break_above');
  assert.ok(!invComma[0]!.isInvalidation);
  assert.equal(invComma[1]!.kind, 'break_below');
  assert.equal(invComma[1]!.low, 2.05);
  assert.equal(invComma[1]!.isInvalidation, true);

  const invParen = parseNotePriceTriggers('反抽 0.2936-0.2950 挂空（若放量收回 0.2963 上方则删除）', 0.291);
  assert.equal(invParen.length, 2);
  assert.equal(invParen[0]!.kind, 'zone');
  assert.ok(!invParen[0]!.isInvalidation);
  assert.equal(invParen[1]!.kind, 'break_above');
  assert.equal(invParen[1]!.low, 0.2963);
  assert.equal(invParen[1]!.isInvalidation, true);

  const invSplitComma = parseNotePriceTriggers('若失守 0.2830，则删除笔记', 0.29);
  assert.equal(invSplitComma.length, 1);
  assert.equal(invSplitComma[0]!.kind, 'break_below');
  assert.equal(invSplitComma[0]!.low, 0.283);
  assert.equal(invSplitComma[0]!.isInvalidation, true);
});

test('★ referencePrice 异常偏离 > 35% 自动过滤，防止年份/分数/错量级数字误触发', () => {
  // 现价 0.052 时，即使文案误写 `突破 75` 或 `跌破 2026`，也必须因偏离 > 35% 被丢弃
  const badRef = parseNotePriceTriggers('突破 75；跌破 2026；回踩 0.0512-0.0522', 0.052);
  assert.equal(badRef.length, 1);
  assert.equal(badRef[0]!.kind, 'zone');
  assert.equal(badRef[0]!.low, 0.0512);

  // 边界检验：现价 100 时，135 (+35%) 保留，136 (+36%) 和 64 (-36%) 丢弃
  const boundary = parseNotePriceTriggers('突破 135；突破 136；跌破 64；跌破 65', 100);
  assert.deepEqual(
    boundary.map((t) => t.low),
    [135, 65],
  );
});

/* -------------------------------------------------------------------------- */
/*  3. Zero-Token Evaluation Engine & Watched Symbols                          */
/* -------------------------------------------------------------------------- */

test('★ evaluateNotePriceTriggers：区间隔离/容差/15m影线扫入/上下突破/失效静默/全护栏过滤与权重排序', () => {
  const nowMs = Date.parse('2026-12-01T10:00:00.000Z');

  // 1) SKYUSDT：现价落入回踩区间 0.0512-0.0522（高权重：1.0 × 85 = 85）
  const skyNote = makeNote({
    id: 1,
    symbol: 'SKYUSDT',
    triggerCondition: 'A) 15m 缩量<1.2x 回踩 0.0512-0.0522（价值区上沿）收长下影；B) 15m 量比≥2.0x 收上 0.0543',
    confidence: 85,
    counterexamples: 0,
    effectiveWeight: 1,
  });

  // 2) PEPE-like 微价币：现价已拉回 0.001685，但 15m 下影线 barLow=0.001668 精准扫入 0.001660-0.001670（权重 0.5 × 90 = 45）
  const microNote = makeNote({
    id: 2,
    symbol: 'MICROUSDT',
    triggerCondition: '缩量回踩 0.001660-0.001670（POC）收长下影',
    confidence: 90,
    counterexamples: 1,
    effectiveWeight: 0.5,
  });

  // 3) SOLUSDT：向上突破 152.4（权重 1.0 × 70 = 70，应排在 SKY 85 之后、MICRO 45 之前）
  const solNote = makeNote({
    id: 3,
    symbol: 'SOLUSDT',
    triggerCondition: '突破 152.4 且量比>1.8x',
    confidence: 70,
    counterexamples: 0,
    effectiveWeight: 1,
  });

  // 4) XRPUSDT：仅触及失效条件（收回 0.2963 上方则删除），未触及 A/B 入场条件 → 绝不作为开仓触发唤醒！
  const xrpInvalidOnly = makeNote({
    id: 4,
    symbol: 'XRPUSDT',
    triggerCondition: 'A) 反抽 0.2936-0.2950 挂 limit 空；B) 收破 0.2870；若放量收回 0.2963 上方则删除',
    bias: 'short',
    confidence: 95,
  });

  // 5) ADAUSDT：向下收破 0.2870（通过 barLow 触发，且冷却已过 → 应命中）
  const adaBreakBelow = makeNote({
    id: 5,
    symbol: 'ADAUSDT',
    triggerCondition: 'B) 收破 0.2870 追空（SL 0.2920）',
    bias: 'short',
    confidence: 60,
    effectiveWeight: 1, // 60 > MICRO 45
  });

  // 6) 应被护栏跳过的各类笔记：已持仓、已挂单、冷却中、已过期、权重归零
  const heldNote = makeNote({ id: 6, symbol: 'HELDUSDT', triggerCondition: '突破 10.0', confidence: 99 });
  const pendingNote = makeNote({ id: 7, symbol: 'PENDUSDT', triggerCondition: '突破 20.0', confidence: 99 });
  const coolingNote = makeNote({ id: 8, symbol: 'COOLUSDT', triggerCondition: '突破 30.0', confidence: 99 });
  const expiredNote = makeNote({
    id: 9,
    symbol: 'EXPUSDT',
    triggerCondition: '突破 40.0',
    expiresAt: '2026-12-01T10:00:00.000Z', // expiresAt <= nowMs
    confidence: 99,
  });
  const retiredNote = makeNote({
    id: 10,
    symbol: 'RETUSDT',
    triggerCondition: '突破 50.0',
    counterexamples: 3,
    effectiveWeight: 0,
    confidence: 99,
  });

  // 7) 容差测试：区间 100-101，默认容差 0.25% → 下沿 99.75，现价 99.80 命中，现价 99.60 不命中
  const tolHitNote = makeNote({ id: 11, symbol: 'TOLHITUSDT', triggerCondition: '回踩 100-101', confidence: 30 });
  const tolMissNote = makeNote({ id: 12, symbol: 'TOLMISSUSDT', triggerCondition: '回踩 100-101', confidence: 95 });

  const priceBySymbol = new Map([
    ['SKYUSDT', { price: 0.0518, barLow: 0.0515, barHigh: 0.0525 }],
    ['MICROUSDT', { price: 0.001685, barLow: 0.001668, barHigh: 0.001692 }],
    ['SOLUSDT', { price: 152.8, barLow: 151.9, barHigh: 153.1 }],
    ['XRPUSDT', { price: 0.2985, barLow: 0.2965, barHigh: 0.2995 }], // 仅越过 0.2963 失效线，远离 0.2936-0.2950(含容差0.2957) 与 0.2870
    ['ADAUSDT', { price: 0.2875, barLow: 0.2866, barHigh: 0.2882 }], // barLow <= 0.2870 触达
    ['HELDUSDT', { price: 10.5 }],
    ['PENDUSDT', { price: 20.5 }],
    ['COOLUSDT', { price: 30.5 }],
    ['EXPUSDT', { price: 40.5 }],
    ['RETUSDT', { price: 50.5 }],
    ['TOLHITUSDT', { price: 99.8 }],
    ['TOLMISSUSDT', { price: 99.6 }],
  ]);

  const matches = evaluateNotePriceTriggers({
    notes: [
      tolHitNote,
      tolMissNote,
      retiredNote,
      expiredNote,
      coolingNote,
      pendingNote,
      heldNote,
      microNote,
      adaBreakBelow,
      xrpInvalidOnly,
      solNote,
      skyNote,
    ],
    priceBySymbol,
    heldSymbols: new Set(['HELDUSDT']),
    pendingSymbols: new Set(['PENDUSDT']),
    cooldownUntilBySymbol: new Map([
      ['COOLUSDT', nowMs + 10 * 60_000], // 冷却中
      ['ADAUSDT', nowMs - 1_000], // 冷却已过，允许触发
    ]),
    nowMs,
  });

  // 期望命中顺序：SKY(85) > SOL(70) > ADA(60) > MICRO(45) > TOLHIT(30)
  assert.deepEqual(
    matches.map((m) => m.note.symbol),
    ['SKYUSDT', 'SOLUSDT', 'ADAUSDT', 'MICROUSDT', 'TOLHITUSDT'],
  );

  // 检查人类可读中文 reason
  assert.equal(matches[0]!.reason, '观察笔记触发：SKYUSDT 触达回踩区间 0.0512-0.0522（现价 0.0518）');
  assert.match(matches[1]!.reason, /观察笔记触发：SOLUSDT 向上突破 152\.4（现价 152\.8）/);
  assert.match(matches[2]!.reason, /观察笔记触发：ADAUSDT 向下跌破 0\.287（现价 0\.2875，15m影线/);
  assert.match(matches[3]!.reason, /观察笔记触发：MICROUSDT 触达回踩区间 0\.00166-0\.00167（现价 0\.001685，15m影线/);

  // 自定义 zoneTolerancePct = 0 时，99.8 不再命中 100-101
  const strictMatches = evaluateNotePriceTriggers({
    notes: [tolHitNote],
    priceBySymbol,
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs,
    zoneTolerancePct: 0,
  });
  assert.equal(strictMatches.length, 0);

  // 超低价 Meme 币 8 位小数精度（不输出科学计数法 8.5e-6）
  const memeNote = makeNote({
    id: 13,
    symbol: '1000PEPEUSDT',
    triggerCondition: '缩量回踩 0.00000845-0.00000860（POC）收长下影',
    confidence: 80,
  });
  const memeMatches = evaluateNotePriceTriggers({
    notes: [memeNote],
    priceBySymbol: new Map([['1000PEPEUSDT', { price: 0.00000852, barLow: 0.00000848, barHigh: 0.00000865 }]]),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs,
  });
  assert.equal(memeMatches.length, 1);
  assert.doesNotMatch(memeMatches[0]!.reason, /e-/i, '微价币文案不得出现科学计数法');
  assert.match(memeMatches[0]!.reason, /0\.00000845-0\.0000086/);
  assert.match(memeMatches[0]!.reason, /现价 0\.00000852/);
});

test('★ extractNoteWatchedSymbolsWithTriggers：自动提取带有效入场价位的活跃标的，排除过期/退休/纯失效/纯指标笔记', () => {
  const nowMs = Date.parse('2026-12-01T10:00:00.000Z');
  const notes: ManagedNote[] = [
    makeNote({ symbol: 'SKYUSDT', triggerCondition: '回踩 0.0512-0.0522' }),
    makeNote({ symbol: 'solusdt', triggerCondition: '突破 152.4；若跌破 148 则删除' }),
    makeNote({ symbol: 'INVONLYUSDT', triggerCondition: '若失守 0.2830 则删除' }), // 仅失效条件
    makeNote({ symbol: 'SCOREONLYUSDT', triggerCondition: 'AI500 ≥ 78 分且 15m 量比 > 2.0x' }), // 无价位条件
    makeNote({ symbol: 'EXPUSDT', triggerCondition: '突破 10.5', expiresAt: '2026-12-01T09:59:59.000Z' }),
    makeNote({ symbol: 'RETUSDT', triggerCondition: '突破 10.5', counterexamples: 3, effectiveWeight: 0 }),
  ];

  const watched = extractNoteWatchedSymbolsWithTriggers(notes, nowMs);
  assert.deepEqual([...watched].sort(), ['SKYUSDT', 'SOLUSDT']);
});

/* -------------------------------------------------------------------------- */
/*  4. notes.ts Repository Integration (Zero DB Migration, 240-char, Sorting)  */
/* -------------------------------------------------------------------------- */

let workDir: string;
let modelId: number;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-note-trigger-'));
  initDb(path.join(workDir, 'notes.sqlite'));
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  const db = getDb();
  for (const table of ['managed_notes', 'traders', 'ai_models']) {
    db.run(`DELETE FROM ${table}`);
  }
  modelId = aiModels.create({
    provider: 'deepseek',
    label: 'note-trigger-model',
    model: 'deepseek-chat',
    baseUrl: 'https://example.invalid',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 2048,
    timeoutSeconds: 30,
    maxRetries: 0,
  }).id;
});

function createTrader(name: string): number {
  return traders.create({
    name,
    exchangeAccountId: null,
    aiModelId: modelId,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    paperStartingBalance: 1000,
    mode: 'ai_managed',
    dryRun: true,
  }).id;
}

test('★ notes.ts 增强：放宽触发条件上限至 320 字符防截断 A/B/C 反例、派生 parsedTriggers/priorityScore、listActive 按 effectiveWeight×confidence 排序并过滤过期', () => {
  assert.equal(NOTE_TRIGGER_MAX_LENGTH, 320);
  const traderId = createTrader('note-trigger-bot');
  const t0 = Date.UTC(2026, 11, 1, 10, 0, 0);

  // 1) 长 A/B 双方案触发文本（超过旧 160 字符限制但 <= 240 字符），必须完整保留 B 方案价位 0.0543 与失效位 0.0492！
  const longTrigger =
    'A) 15m 缩量<1.2x 回踩 0.0512-0.0522（价值区上沿与前期密集筹码支撑带，观察是否收长下影且 Taker 买盘回流，SL 0.0498 / TP 0.0580，避免无量阴跌接飞刀）；B) 15m 放量且量比≥2.0x 实体强势收上 0.0543 突破前高右侧顺势追多（需确认无上影反砸与 OI 同步增仓）；若放量失守 0.0492 且收阴则删除本条观察笔记';
  assert.ok(longTrigger.length > 160 && longTrigger.length <= 240, `样例长度=${longTrigger.length}`);

  const saved = managedNotesStore.upsertNote({
    traderId,
    symbol: 'SKYUSDT',
    note: '多头结构观察，等待 A 方案回踩或 B 方案放量突破',
    triggerCondition: longTrigger,
    bias: 'long',
    confidence: 80,
    nowMs: t0,
  });
  assert.equal(saved.ok, true);
  if (saved.ok) {
    assert.equal(saved.note.triggerCondition, longTrigger, '240 字符以内 A/B 双方案不得被 160 截断');
    assert.equal(saved.note.priorityScore, 80);
    assert.equal(notePriorityScore(saved.note), 80);
    assert.ok(Array.isArray(saved.note.parsedTriggers));
    assert.equal(saved.note.parsedTriggers!.length, 3);
    assert.deepEqual(
      getNotePriceTriggers(saved.note, 0.053).map((t) => ({
        kind: t.kind,
        low: t.low,
        inv: Boolean(t.isInvalidation),
      })),
      [
        { kind: 'zone', low: 0.0512, inv: false },
        { kind: 'break_above', low: 0.0543, inv: false },
        { kind: 'break_below', low: 0.0492, inv: true },
      ],
    );
  }

  // 2) listActive 按 effectiveWeight * confidence 排序并过滤过期笔记：
  //    - SKY: weight=1.0, conf=80 → 80
  //    - BTC: weight=0.5 (1反例), conf=96 → 48（必须排在 ETH 1.0×40=40 之前！）
  //    - ETH: weight=1.0, conf=40 → 40
  //    - OLD: 过期笔记 → 必须过滤
  managedNotesStore.upsertNote({
    traderId,
    symbol: 'BTCUSDT',
    note: '高位观察回踩',
    triggerCondition: '回踩 94500-95000',
    bias: 'long',
    confidence: 96,
    counterexamples: 1,
    nowMs: t0 + 1000,
  });
  managedNotesStore.upsertNote({
    traderId,
    symbol: 'ETHUSDT',
    note: '低置信度观察',
    triggerCondition: '突破 3550',
    bias: 'long',
    confidence: 40,
    counterexamples: 0,
    nowMs: t0 + 2000,
  });
  managedNotesStore.upsertNote({
    traderId,
    symbol: 'OLDUSDT',
    note: '历史过期观察',
    triggerCondition: '跌破 12.5',
    bias: 'short',
    confidence: 99,
    nowMs: t0 - 8 * 24 * 3600_000, // 8 天前写入，expiresAt 为 t0 - 1 天
  });

  const active = managedNotesStore.listActive(traderId, t0 + 3000, 10);
  assert.deepEqual(
    active.map((n) => n.symbol),
    ['SKYUSDT', 'BTCUSDT', 'ETHUSDT'],
    'listActive 必须过滤过期笔记并严格按 effectiveWeight * confidence 降序排列',
  );
  assert.equal(active[1]!.priorityScore, 48);
  assert.equal(active[2]!.priorityScore, 40);
});

test('★ 实盘热修回归：隔离平仓/持仓管理笔记、回踩次根站回确认价、过期远偏突破(>2%)与未触达区间影线', () => {
  const nowMs = Date.parse('2026-12-01T14:30:00.000Z');

  // 1) ADAUSDT 已平仓后留下的持仓管理笔记（仅 TP 顺延 / 余仓全平 / 余仓减 30%）绝不作为新开仓唤醒
  const adaTriggers = parseNotePriceTriggers(
    'A) 15m 量比≥1.8x 且实体>60% 收上 0.1523 且 1m 不回 0.1512 → 仅 TP 顺延 0.1580（不加仓）；B) 15m 量比>1.5x 实体收破 0.1497（保本位）→ 余仓全平；C) 触及 0.1532 → 余仓减 30%，触及 0.1552 → 余仓全平。',
    0.14967,
  );
  assert.equal(
    adaTriggers.filter((t) => !t.isInvalidation).length,
    0,
    '纯持仓退出/止盈笔记不得产出任何非失效入场触发器',
  );

  // 2) RIVERUSDT 回踩区间子句中的“且次根站回 0.7100”属二次确认，绝不得拆成独立 break_above(0.71)
  const riverTriggers = parseNotePriceTriggers(
    'A) 15m 缩量(量比<1.3x)回踩 0.6950-0.7020 收长下影(tb>55%)且次根站回 0.7100 → limit 多 SL 0.6850 TP 0.7441/0.7700；B) 15m 量比≥1.8x 实体比>60% 收上 0.7363 且次根不回 0.7250 下方 → 市价 50% 仓多',
    0.72,
  );
  assert.ok(
    !riverTriggers.some((t) => t.kind === 'break_above' && t.low === 0.71),
    '同子句的回踩次根站回确认价 0.71 不得拆成独立 break_above',
  );
  assert.ok(
    riverTriggers.some((t) => t.kind === 'zone' && t.low === 0.695 && t.high === 0.702),
    '主回踩区间 0.6950-0.7020 必须保留',
  );
  assert.ok(
    riverTriggers.some((t) => t.kind === 'break_above' && t.low === 0.7363),
    'B 方案独立突破位 0.7363 必须保留',
  );

  // 3) 实盘四连误唤醒场景全部静默：
  //    - ENAUSDT 突破 0.104 但现价已 0.10872（+4.5% 走远过期）
  //    - DOGEUSDT 回踩 0.0596-0.0599 但现价 0.05918、barHigh=0.05947 根本未进区间
  //    - ADAUSDT 持仓平仓笔记
  //    - 正常新鲜突破（ARIAUSDT 跌破 0.2299，现价 0.22995，barLow=0.22959）仍精准命中！
  const matches = evaluateNotePriceTriggers({
    notes: [
      makeNote({
        id: 101,
        symbol: 'ENAUSDT',
        triggerCondition: '15m 放量突破 0.104 → market 多',
        confidence: 80,
      }),
      makeNote({
        id: 102,
        symbol: 'DOGEUSDT',
        triggerCondition: 'B) 15m 量比<1.3x 回踩 0.0596-0.0599 收长下影 tb>55% 且次根站回 0.0603 → limit 多',
        confidence: 70,
      }),
      makeNote({
        id: 103,
        symbol: 'ADAUSDT',
        triggerCondition: 'B) 15m 量比>1.5x 实体收破 0.1497（保本位）→ 余仓全平',
        confidence: 66,
      }),
      makeNote({
        id: 104,
        symbol: 'ARIAUSDT',
        bias: 'short',
        triggerCondition: 'B) 15m 量比≥2.0x 实体>60% 收破 0.2299 → market 空',
        confidence: 62,
      }),
    ],
    priceBySymbol: new Map([
      ['ENAUSDT', { price: 0.10872, barLow: 0.108, barHigh: 0.1092 }],
      ['DOGEUSDT', { price: 0.05918, barLow: 0.05906, barHigh: 0.05947 }],
      ['ADAUSDT', { price: 0.14967, barLow: 0.1495, barHigh: 0.1502 }],
      ['ARIAUSDT', { price: 0.22995, barLow: 0.22959, barHigh: 0.2383 }],
    ]),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs,
  });

  assert.deepEqual(
    matches.map((m) => m.note.symbol),
    ['ARIAUSDT'],
    '仅真正当根穿破 0.2299 的 ARIAUSDT 应命中，陈旧 ENA / 未进区 DOGE / 平仓笔记 ADA 全部拦截',
  );
});

test('★ P1-8 与持仓笔记清理：已触达失效条件的笔记绝不触发唤醒，平仓自动清理仅限持仓期加减仓笔记', () => {
  const nowMs = Date.parse('2026-12-01T14:30:00.000Z');

  // 1) 空头笔记同时有回踩区 0.2936-0.2950 与失效句「若放量收回 0.2963 上方则删除」：
  //    现价已涨至 0.2970（触达失效），即使本根影线扫过 0.2945 也绝不得唤醒！
  const invalidatedMatches = evaluateNotePriceTriggers({
    notes: [
      makeNote({
        id: 301,
        symbol: 'INVUSDT',
        bias: 'short',
        triggerCondition: 'A) 反抽 0.2936-0.2950 挂 limit 空；若放量收回 0.2963 上方则删除',
        confidence: 85,
      }),
    ],
    priceBySymbol: new Map([
      ['INVUSDT', { price: 0.297, barLow: 0.294, barHigh: 0.298 }],
    ]),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs,
  });
  assert.equal(invalidatedMatches.length, 0, '已触发失效价 0.2963 的空头笔记绝不可再唤醒');

  // 2) isHoldingManagementNote 精确区分持仓管理笔记与空仓观察笔记
  assert.equal(
    isHoldingManagementNote({
      note: '多单持有中，若突破前高加仓 50%',
      triggerCondition: '15m 突破 1.2500 加仓',
    }),
    true,
  );
  assert.equal(
    isHoldingManagementNote({
      note: '平仓后若回踩 1.1800 企稳重新观察',
      triggerCondition: '回踩 1.1800 企稳低吸',
    }),
    false,
  );
  assert.equal(
    isHoldingManagementNote({
      note: '4h 多头结构，等待回踩价值区上沿',
      triggerCondition: '回踩 0.0512-0.0522 企稳低吸',
    }),
    false,
  );
});

test('★ 线上真实笔记回归（FIGHT/DOGE/HANA/ZEC/BTC）：反例/假破位/突破失败判失效 + 方向反向突破绝不误唤醒', () => {
  const nowMs = Date.parse('2026-12-02T06:00:00.000Z');

  // 1) `C) 反例：...` 即使尾部「→ 放弃」被截断，也必须识别为失效条件
  const fight = parseNotePriceTriggers(
    'A) 15m 缩量(<1.2x) 回踩 0.0255-0.0262 收长下影 → market 多；B) 15m 收上 0.0285 → market 多；C) 反例：15m 实体收破 0.0248',
    0.0265,
  );
  const fightBreak = fight.find((t) => t.kind === 'break_below');
  assert.ok(fightBreak && fightBreak.isInvalidation === true, 'C) 反例：收破 0.0248 必须标为失效');

  // 2) `假破位 / 全离场` 与 `突破失败，转观望不抄底` 必须标为失效
  const zec = parseNotePriceTriggers(
    'A) 收破 794 → 空单持有；C) 反例：15m 实体收上 818 → 假破位，减仓至上破 822 全离场。',
    800,
  );
  assert.ok(
    zec.filter((t) => t.kind === 'break_above').every((t) => t.isInvalidation === true),
    'ZEC 818/822 假破位与全离场必须全部标为失效',
  );
  const btc = parseNotePriceTriggers(
    'A) 15m 实体收上 59640 → market 多；B) 15m 放量实体收破 58927 → 突破失败，转观望不抄底。',
    59300,
  );
  assert.equal(
    btc.find((t) => t.kind === 'break_below')?.isInvalidation,
    true,
    '突破失败转观望必须标为失效',
  );

  // 3) 历史 240 字符截断丢掉「反例」词的 HANAUSDT [long] 笔记：
  //    多头笔记的 break_below 0.0220 绝不得作为多头开仓唤醒，且现价跌破 0.0220 时作废整条笔记！
  const hanaNote = makeNote({
    id: 401,
    symbol: 'HANAUSDT',
    bias: 'long',
    triggerCondition:
      'A) 15m 回踩 0.0228-0.0232 → market 多；B) 15m 收上 0.0238 → market 多；C) 15m 放量实体收破 0.022',
    confidence: 80,
  });
  const brokenMatches = evaluateNotePriceTriggers({
    notes: [hanaNote],
    priceBySymbol: new Map([['HANAUSDT', { price: 0.0219, barLow: 0.0218, barHigh: 0.0229 }]]),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs,
  });
  assert.equal(
    brokenMatches.length,
    0,
    '多头笔记现价跌破反向突破位 0.022 时必须判定失效，绝不可误触发多头唤醒',
  );

  // 4) 空头笔记中的 break_above 0.0592 触达时同样判定失效、绝不唤醒做空
  const dogeNote = makeNote({
    id: 402,
    symbol: 'DOGEUSDT',
    bias: 'short',
    triggerCondition: 'A) 反抽 0.0589-0.0591 → market 空；C) 反例：15m 实体收上 0.0592 站稳',
    confidence: 80,
  });
  const dogeInvalid = evaluateNotePriceTriggers({
    notes: [dogeNote],
    priceBySymbol: new Map([['DOGEUSDT', { price: 0.0593, barLow: 0.0589, barHigh: 0.0595 }]]),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs,
  });
  assert.equal(dogeInvalid.length, 0, '空头笔记现价站上反例位 0.0592 时必须静默作废');
});
