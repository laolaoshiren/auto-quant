/**
 * `--aq-ink-soft` 兼容别名唯一性守卫：只在 `styles/tokens.css` 的 `:root` 里指向 `var(--aq-ink-mid)`，
 * 任何主题块或其它样式文件均不允许覆盖为字面色值。
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const SRC = fileURLToPath(new URL('..', import.meta.url));

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function allCss(dir = SRC, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) allCss(full, out);
    else if (entry.endsWith('.css')) out.push(full);
  }
  return out;
}

const TOKENS_RAW = readFileSync(path.join(SRC, 'styles', 'tokens.css'), 'utf8');
const TOKENS_CODE = stripCssComments(TOKENS_RAW);
const LIGHT_IDX = TOKENS_CODE.indexOf("html[data-skin='light']");
const DARK_BLOCK = TOKENS_CODE.slice(0, LIGHT_IDX);
const LIGHT_BLOCK = TOKENS_CODE.slice(LIGHT_IDX);

test('★★★ :root 的 --aq-ink-soft 必须是 var(--aq-ink-mid) 真别名', () => {
  const match = /--aq-ink-soft:\s*([^;]+);/.exec(DARK_BLOCK);
  assert.ok(match, 'styles/tokens.css :root 里必须定义 --aq-ink-soft');
  assert.equal(match[1]!.trim(), 'var(--aq-ink-mid)');
});

test('★★★ --aq-ink-soft-rgb 同样必须是 var(--aq-ink-mid-rgb)', () => {
  const match = /--aq-ink-soft-rgb:\s*([^;]+);/.exec(DARK_BLOCK);
  assert.ok(match, 'styles/tokens.css :root 里必须定义 --aq-ink-soft-rgb');
  assert.equal(match[1]!.trim(), 'var(--aq-ink-mid-rgb)');
});

test('★★★ 浅色主题块与其余样式文件不得重定义 --aq-ink-soft', () => {
  const offenders: string[] = [];
  const lightRe = /--aq-ink-soft(-rgb)?:\s*([^;]+);/g;
  let m: RegExpExecArray | null;
  while ((m = lightRe.exec(LIGHT_BLOCK)) !== null) {
    offenders.push(`styles/tokens.css[light]: --aq-ink-soft${m[1] ?? ''}: ${m[2]!.trim()}`);
  }
  for (const file of allCss()) {
    const rel = path.relative(SRC, file).replace(/\\/g, '/');
    if (rel === 'styles/tokens.css') continue;
    const css = stripCssComments(readFileSync(file, 'utf8'));
    const re = /--aq-ink-soft(-rgb)?:\s*([^;]+);/g;
    while ((m = re.exec(css)) !== null) {
      offenders.push(`${rel}: --aq-ink-soft${m[1] ?? ''}: ${m[2]!.trim()}`);
    }
  }
  assert.deepEqual(offenders, [], `禁止覆盖别名：${offenders.join(', ')}`);
});

test('★ 深色与浅色主题块均定义了 --aq-ink-mid', () => {
  assert.ok(DARK_BLOCK.includes('--aq-ink-mid:'), 'Dark block 缺少 --aq-ink-mid');
  assert.ok(LIGHT_BLOCK.includes('--aq-ink-mid:'), 'Light block 缺少 --aq-ink-mid');
});
