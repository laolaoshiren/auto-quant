/**
 * 零决策分类器回归测试：覆盖历史存档里的五态文案、反向误报守卫与兼容旧文案。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyZeroDecision, looksLikeParseFailure } from './decisionZeroState.js';

const HISTORICAL_COPY: readonly string[] = [
  '⚠️ 裁决里的 JSON 数组**没有闭合**（解析失败：输出被截断）—— 本轮按"不行动"处理。片段：[',
  '⚠️ 裁决里的 JSON 数组**没有闭合**（裁决官写到 json 代码块就停了，没有输出数组）—— 本轮按"不行动"处理。',
  '⚠️ 裁决官这一轮**没有产出**（调用失败或超时/冷却）—— 本轮按"不行动"处理。**这是故障，不是它的判断。**',
  '⚠️ 裁决里解析出一段像 JSON 数组的文本，但它**不是决策数组**（元素没有 action 字段）—— 本轮按"不行动"处理。',
  '⚠️ 裁决里的 JSON 解析失败 —— 本轮按"不行动"处理。片段：{bad}',
  '⚠️ 裁决里没有找到 JSON 数组 —— 裁决官这一轮**以文字给出「不行动」**（模型只写了散文）。本轮按"不行动"处理，这是它的**判断**（不是截断，无需查预算）。',
];

const copyOf = (needle: string): string => {
  const hit = HISTORICAL_COPY.find((line) => line.includes(needle));
  assert.ok(hit !== undefined, `★ 样本里找不到含「${needle}」的报告行`);
  return hit;
};

test('★★★ A（裁决官以文字给出「不行动」）必须判成【观望】，不能判成故障', () => {
  const a = copyOf('以文字给出「不行动」');
  assert.ok(a.includes('不是截断'));
  assert.ok(a.includes('预算'));
  assert.equal(classifyZeroDecision(a), 'no-block-judgment');
  assert.equal(looksLikeParseFailure(a), false);
});

test('★★★ B/C/D/E 四态必须都判成【故障】', () => {
  const cases: Array<[string, ReturnType<typeof classifyZeroDecision>]> = [
    ['**没有闭合**（解析失败：输出被截断）', 'bad-json'],
    ['写到 json 代码块就停', 'no-block-truncated'],
    ['没有产出', 'no-block-no-output'],
    ['**不是决策数组**（元素没有 action 字段）', 'not-decisions'],
    ['JSON 解析失败 ——', 'bad-json'],
  ];
  for (const [needle, expected] of cases) {
    const raw = copyOf(needle);
    assert.equal(classifyZeroDecision(raw), expected, `★ 含「${needle}」应当判为 ${expected}`);
    assert.equal(looksLikeParseFailure(raw), true, `★ 含「${needle}」必须标成故障`);
  }
});

test('★★★ C 里的「不是它的判断」不能被当成"这是判断"', () => {
  const c = copyOf('没有产出');
  assert.ok(c.includes('不是它的判断'));
  assert.ok(!c.includes('以文字给出'));
  assert.equal(classifyZeroDecision(c), 'no-block-no-output');
});

test('★★★ 正常的零决策轮【不能】被误报成故障', () => {
  for (const raw of [
    '⚠️ 本轮**未经风控官审阅**（风控角色未启用或调用失败）—— 决策按裁决官结论直接放行。',
    'cline/cline-free/step-5-preview → 输出被 token 上限截断（思维链占满了预算），加大 max_tokens 重试。',
    'bear虽然论证被截断，但方向正确：数据边界不足、结构都是"涨多了"或"跌透了"。',
    '多空论证均被截断(做多第三部分"最强两选"缺失)，技术/情绪三个分析师全部失败。',
    '<team>交易台：分析师 5/5 成功 · 做多论证已出 · 做空论证已出 · 已裁决 · 已汇报 · 调用 9/9</team>',
    '',
  ]) {
    assert.equal(looksLikeParseFailure(raw), false, `★ 「${raw.slice(0, 34)}…」不该被判为解析失败`);
  }
});

test('★★★ 未知形状落到"观望"（保守方向）', () => {
  const unknown = '⚠️ 裁决里发生了一种这个前端还没登记的新毛病。本轮按"不行动"处理。';
  assert.equal(classifyZeroDecision(unknown), 'no-block-judgment');
  assert.equal(looksLikeParseFailure(unknown), false);
});

test('★★★ 线上旧原文仍要能被认出', () => {
  assert.equal(
    looksLikeParseFailure('⚠️ 裁决里的 JSON 解析失败（可能被截断）—— 本轮按"不行动"处理。片段：['),
    true,
  );
  assert.equal(
    looksLikeParseFailure('⚠️ 裁决里没有找到 JSON 数组 —— 模型可能只写了散文。本轮按"不行动"处理。'),
    false,
  );
});

test('★★ 判据必须只看报告行，不看长度', () => {
  const longButEmpty = 'x'.repeat(15000) + '\n<decision>\n[]\n</decision>';
  assert.equal(looksLikeParseFailure(longButEmpty), false);
});
