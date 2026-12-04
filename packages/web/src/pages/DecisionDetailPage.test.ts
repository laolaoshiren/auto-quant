/**
 * 零决策五态文案 SSR 渲染守卫：确保决策详情页对历史存档中的不同零决策原因渲染出互不相同的文案。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { DecisionRecord } from '@aq/shared';

import { classifyZeroDecision, type ZeroDecisionKind } from './decisionZeroState';
import { ZERO_DECISION_COPY } from './decisionZeroStateCopy';
import { DecisionAuditView } from './DecisionDetailPage';

const originalConsoleError = console.error;
console.error = (...args: unknown[]): void => {
  if (typeof args[0] === 'string' && args[0].includes('useLayoutEffect does nothing on the server')) return;
  originalConsoleError(...args);
};

const HISTORICAL_REPORT_LINES: readonly string[] = [
  '⚠️ 裁决里的 JSON 数组**没有闭合**（解析失败：输出被截断）—— 本轮按"不行动"处理。片段：[',
  '⚠️ 裁决里的 JSON 数组**没有闭合**（裁决官写到 json 代码块就停了，没有输出数组）—— 本轮按"不行动"处理。',
  '⚠️ 裁决官这一轮**没有产出**（调用失败或超时/冷却）—— 本轮按"不行动"处理。**这是故障，不是它的判断。**',
  '⚠️ 裁决里解析出一段像 JSON 数组的文本，但它**不是决策数组**（元素没有 action 字段）—— 本轮按"不行动"处理。',
  '⚠️ 裁决里没有找到 JSON 数组 —— 裁决官这一轮**以文字给出「不行动」**（模型只写了散文）。本轮按"不行动"处理，这是它的**判断**（不是截断，无需查预算）。',
];

function rawOf(kind: ZeroDecisionKind): string {
  const hit = HISTORICAL_REPORT_LINES.find((line) => classifyZeroDecision(line) === kind);
  assert.ok(hit !== undefined, `★ 历史样本里找不到 ${kind}`);
  return hit;
}

function emptyDecisionRecord(rawResponse: string): DecisionRecord {
  return {
    id: 1,
    traderId: 11,
    cycleNumber: 42,
    timestamp: new Date(Date.UTC(2026, 9, 15, 9, 50, 21)).toISOString(),
    systemPrompt: '',
    userPrompt: '',
    cotTrace: '',
    decisions: [],
    rawResponse,
    executionLog: [],
    candidateSymbols: [],
    success: true,
    error: null,
    aiLatencyMs: 1000,
    promptTokens: 1,
    completionTokens: 1,
  };
}

function renderText(rawResponse: string): string {
  const html = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/traders/11/decisions/1'] },
      createElement(DecisionAuditView, { record: emptyDecisionRecord(rawResponse), traderId: 11 }),
    ),
  );
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\*\*/g, '');
}

test('★★★ 前置：五态样本齐全', () => {
  const kinds: ZeroDecisionKind[] = [
    'bad-json',
    'no-block-truncated',
    'no-block-no-output',
    'not-decisions',
    'no-block-judgment',
  ];
  const missing = kinds.filter((k) => !HISTORICAL_REPORT_LINES.some((r) => classifyZeroDecision(r) === k));
  assert.deepEqual(missing, []);
});

test('★★★ 四类故障必须在界面上说四句不同的话（不是都叫"可能被截断"）', () => {
  const expectations: Array<[ZeroDecisionKind, string]> = [
    ['bad-json', '被截断'],
    ['no-block-truncated', '没有写完数组'],
    ['no-block-no-output', '没有产出'],
    ['not-decisions', '不是决策数组'],
  ];

  for (const [kind, marker] of expectations) {
    const text = renderText(rawOf(kind));
    assert.ok(text.includes(marker), `★ ${kind} 渲染出的文案里缺「${marker}」：\n${text.slice(0, 400)}`);
    const detailMarker = ZERO_DECISION_COPY[kind].detail.replace(/\*\*/g, '').slice(0, 24);
    assert.ok(text.includes(detailMarker), `★ ${kind} 的说明文字没有渲染出来（缺「${detailMarker}」）`);
  }
});

test('★★★ 预算那句话只能出现在截断类上', () => {
  assert.ok(renderText(rawOf('bad-json')).includes('max_tokens'));
  const noOutput = renderText(rawOf('no-block-no-output'));
  assert.ok(!noOutput.includes('max_tokens'));
  assert.ok(noOutput.includes('网关'));
});

test('★★★ 判断（观望）保持中性，并且不落任何"故障"的文案', () => {
  const text = renderText(rawOf('no-block-judgment'));
  assert.ok(text.includes('观望或持仓'));
  for (const bad of ['被截断', '没有产出', '不是决策数组']) {
    assert.ok(!text.includes(bad));
  }
});

test('★★★ 五条文案必须两两不同（对调任意两条都要能被发现）', () => {
  const rendered = (Object.keys(ZERO_DECISION_COPY) as ZeroDecisionKind[]).map((kind) => ({
    kind,
    text: renderText(rawOf(kind)),
  }));
  for (let a = 0; a < rendered.length; a += 1) {
    for (let b = a + 1; b < rendered.length; b += 1) {
      const sameHeadline =
        ZERO_DECISION_COPY[rendered[a]!.kind].headline.replace(/\*\*/g, '') ===
        ZERO_DECISION_COPY[rendered[b]!.kind].headline.replace(/\*\*/g, '');
      assert.ok(!sameHeadline);
      assert.notEqual(rendered[a]!.text, rendered[b]!.text);
    }
  }
});
