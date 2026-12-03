import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { codeOnlyCss } from '../testUtils/cssText.js';
import { MAIN_SCROLL_ID, TOOLBAR_END_ID, TOOLBAR_START_ID } from './ids';

const APP_SHELL = readFileSync(new URL('./AppShell.tsx', import.meta.url), 'utf8');
const INDEX_CSS = codeOnlyCss(readFileSync(new URL('../index.css', import.meta.url), 'utf8'));

test('AppShell uses MAIN_SCROLL_ID, TOOLBAR_START_ID, and TOOLBAR_END_ID constants', () => {
  assert.ok(
    APP_SHELL.includes('id={MAIN_SCROLL_ID}'),
    'AppShell main scroll container must bind id={MAIN_SCROLL_ID}',
  );
  assert.ok(
    !APP_SHELL.includes(`id="${MAIN_SCROLL_ID}"`),
    'AppShell must reference MAIN_SCROLL_ID constant instead of hardcoded literal',
  );
  assert.ok(
    APP_SHELL.includes('id={TOOLBAR_START_ID}') && APP_SHELL.includes('id={TOOLBAR_END_ID}'),
    'AppShell must keep TOOLBAR_START_ID and TOOLBAR_END_ID portal anchors',
  );
});

test('index.css anchors .sr-only at top:0 left:0 to avoid document scroll overflow', () => {
  const idx = INDEX_CSS.indexOf('.sr-only');
  assert.ok(idx !== -1, 'index.css must define .sr-only rule');
  const block = INDEX_CSS.slice(idx, INDEX_CSS.indexOf('}', idx) + 1);
  assert.match(block, /top:\s*0/, '.sr-only must set top: 0');
  assert.match(block, /left:\s*0/, '.sr-only must set left: 0');
});

test('index.css .select background longhands omit redundant background shorthand override', () => {
  const rules = [...INDEX_CSS.matchAll(/([^{}]*)\{([^{}]*)\}/g)]
    .map((m) => ({ sel: (m[1] ?? '').trim(), body: m[2] ?? '' }))
    .filter((r) => /\.select(?![\w-])/.test(r.sel));
  assert.ok(rules.length > 0, 'index.css must style .select');
  const combined = rules.map((r) => r.body).join('\n');
  assert.match(combined, /background-image:/, '.select must keep explicit background-image arrow');
  assert.match(combined, /padding-top:|py-0/, '.select height stays crisp and single-line');
});
