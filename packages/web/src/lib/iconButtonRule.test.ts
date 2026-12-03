/**
 * 纯图标按钮显式 `.btn-icon` 规则守卫（防止退回 `:has(> svg)` 脆弱选择器）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const TOKENS_CSS = readFileSync(new URL('../styles/tokens.css', import.meta.url), 'utf8');
const INDEX_CSS = readFileSync(new URL('../index.css', import.meta.url), 'utf8');
const UI_TSX = readFileSync(new URL('../components/ui.tsx', import.meta.url), 'utf8');

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

test('★★★ 不得再使用 `:has(> svg)` 猜测纯图标按钮', () => {
  for (const [name, raw] of [
    ['tokens.css', TOKENS_CSS],
    ['index.css', INDEX_CSS],
  ] as const) {
    const css = stripCssComments(raw);
    const offenders = css
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /:has\(>\s*svg\s*\)/.test(line));
    assert.deepEqual(
      offenders,
      [],
      `${name} 不得使用 :has(> svg) 选择器，实际命中：${offenders.join(' | ')}`,
    );
  }
});

test('★★★ 显式 `.btn-icon` 规则存在且 Button size="icon" 输出 btn-icon 类', () => {
  const css = stripCssComments(TOKENS_CSS);
  assert.match(css, /\.btn-icon\b/, 'tokens.css 必须定义 .btn-icon');
  assert.match(UI_TSX, /icon:\s*['"][^'"]*\bbtn-icon\b[^'"]*['"]/, 'ui.tsx Button size="icon" 必须带 btn-icon');
});

test('★ `.btn-icon` 仅控制水平留白与最小方形尺寸，不混入背景色', () => {
  const css = stripCssComments(TOKENS_CSS);
  const start = css.indexOf('.btn-icon');
  assert.ok(start !== -1, '找不到 .btn-icon 规则');
  const rule = css.slice(start, css.indexOf('}', start) + 1);
  assert.match(rule, /padding-left:\s*0/);
  assert.match(rule, /min-width/);
  assert.doesNotMatch(rule, /background-color/);
});
