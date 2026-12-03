/**
 * 文字对比度 WCAG AA (>= 4.5) 与四级递减梯队守卫（Dark & Light 双主题）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

function linearize(c255: number): number {
  const s = c255 / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const h = hex.replace('#', '');
  const r = Number.parseInt(h.slice(0, 2), 16);
  const g = Number.parseInt(h.slice(2, 4), 16);
  const b = Number.parseInt(h.slice(4, 6), 16);
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

function contrast(fg: string, bg: string): number {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

function tokenIn(css: string, token: string): string | null {
  const m = new RegExp(`--aq-${token}:\\s*(#[0-9a-fA-F]{6})`).exec(css);
  return m ? m[1]! : null;
}

const TOKENS_RAW = readFileSync(new URL('../styles/tokens.css', import.meta.url), 'utf8');
const TOKENS = TOKENS_RAW.replace(/\/\*[\s\S]*?\*\//g, '');
const LIGHT_AT = TOKENS.indexOf("html[data-skin='light']");
const DARK_CSS = TOKENS.slice(0, LIGHT_AT);
const LIGHT_CSS = TOKENS.slice(LIGHT_AT);

test('★★★ 深色主题 ink-mid / ink-lo / ink-faint 在 page 与 panel 底上 >= 4.5 且保持梯度', () => {
  const page = tokenIn(DARK_CSS, 'base-950')!;
  const panel = tokenIn(DARK_CSS, 'base-900')!;
  const strong = tokenIn(DARK_CSS, 'ink-strong')!;
  const ink = tokenIn(DARK_CSS, 'ink')!;
  const mid = tokenIn(DARK_CSS, 'ink-mid')!;
  const lo = tokenIn(DARK_CSS, 'ink-lo')!;
  const faint = tokenIn(DARK_CSS, 'ink-faint')!;

  for (const [name, color] of [
    ['ink-mid', mid],
    ['ink-lo', lo],
    ['ink-faint', faint],
  ] as const) {
    for (const [bgName, bg] of [
      ['base-950', page],
      ['base-900', panel],
    ] as const) {
      const ratio = contrast(color, bg);
      assert.ok(ratio >= 4.5, `Dark ${name} (${color}) on ${bgName} (${bg}) contrast ${ratio.toFixed(3)} < 4.5`);
    }
  }

  const ladder: Array<[string, string]> = [
    ['ink-strong', strong],
    ['ink', ink],
    ['ink-mid', mid],
    ['ink-lo', lo],
    ['ink-faint', faint],
  ];
  for (let i = 1; i < ladder.length; i += 1) {
    const [prevName, prevColor] = ladder[i - 1]!;
    const [name, color] = ladder[i]!;
    const gap = contrast(prevColor, panel) - contrast(color, panel);
    assert.ok(gap >= 0.4, `Dark ladder gap ${prevName} -> ${name} is ${gap.toFixed(3)} < 0.4`);
  }
});

test('★★★ 浅色主题 ink-mid / ink-lo / ink-faint 在最暗底 base-950 上 >= 4.5 且保持梯度', () => {
  const bg = tokenIn(LIGHT_CSS, 'base-950')!;
  const strong = tokenIn(LIGHT_CSS, 'ink-strong')!;
  const ink = tokenIn(LIGHT_CSS, 'ink')!;
  const mid = tokenIn(LIGHT_CSS, 'ink-mid')!;
  const lo = tokenIn(LIGHT_CSS, 'ink-lo')!;
  const faint = tokenIn(LIGHT_CSS, 'ink-faint')!;

  for (const [name, color] of [
    ['ink-mid', mid],
    ['ink-lo', lo],
    ['ink-faint', faint],
  ] as const) {
    const ratio = contrast(color, bg);
    assert.ok(ratio >= 4.5, `Light ${name} (${color}) on base-950 (${bg}) contrast ${ratio.toFixed(3)} < 4.5`);
  }

  const ladder: Array<[string, string]> = [
    ['ink-strong', strong],
    ['ink', ink],
    ['ink-mid', mid],
    ['ink-lo', lo],
    ['ink-faint', faint],
  ];
  for (let i = 1; i < ladder.length; i += 1) {
    const [prevName, prevColor] = ladder[i - 1]!;
    const [name, color] = ladder[i]!;
    const gap = contrast(prevColor, bg) - contrast(color, bg);
    assert.ok(gap >= 0.4, `Light ladder gap ${prevName} -> ${name} is ${gap.toFixed(3)} < 0.4`);
  }
});

test('★★★ 每一个 ink 层级都有对应断言 —— 防止漏查', () => {
  const self = readFileSync(new URL('./contrast.test.ts', import.meta.url), 'utf8');
  const selfCode = self
    .split('\n')
    .filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//'))
    .join('\n');

  const EXEMPT = new Set(['dark.ink-strong', 'dark.ink', 'light.ink-strong', 'light.ink']);
  const missing: string[] = [];
  let checked = 0;

  for (const [skin, css] of [
    ['dark', DARK_CSS],
    ['light', LIGHT_CSS],
  ] as const) {
    const levels = new Set<string>();
    for (const m of css.matchAll(/--aq-(ink(?:-[a-z]+)?):\s*#[0-9a-fA-F]{6}/g)) {
      if (m[1]) levels.add(m[1]);
    }
    for (const level of levels) {
      if (EXEMPT.has(`${skin}.${level}`)) continue;
      checked += 1;
      const asserted = new RegExp(`tokenIn\\([^)]*['"]${level}['"]`).test(selfCode);
      if (!asserted) missing.push(`${skin}.${level}`);
    }
  }

  assert.deepEqual(missing, [], `缺少对比度断言的 ink 层级：${missing.join(', ')}`);
  assert.ok(checked >= 6, `至少应校验 6 项辅助文字层级，实际 ${checked}`);
});

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [
    Number.parseInt(h.slice(0, 2), 16),
    Number.parseInt(h.slice(2, 4), 16),
    Number.parseInt(h.slice(4, 6), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
}

function blendOver(fgHex: string, bgHex: string, alpha: number): string {
  const [fr, fg, fb] = hexToRgb(fgHex);
  const [br, bg, bb] = hexToRgb(bgHex);
  return rgbToHex(fr * alpha + br * (1 - alpha), fg * alpha + bg * (1 - alpha), fb * alpha + bb * (1 - alpha));
}

test('★★★ 深/浅双主题语义色在主卡底与浅色 15% 柔底微胶囊上满足 WCAG AA (>= 4.5)', () => {
  const darkPanel = tokenIn(DARK_CSS, 'base-900')!;
  for (const name of ['up', 'down', 'warn', 'accent'] as const) {
    const color = tokenIn(DARK_CSS, name)!;
    assert.ok(color, `Dark 缺少 --aq-${name}`);
    const ratio = contrast(color, darkPanel);
    assert.ok(ratio >= 4.5, `Dark --aq-${name} (${color}) on base-900 (${darkPanel}) contrast ${ratio.toFixed(2)} < 4.5`);
  }

  const lightPanel = tokenIn(LIGHT_CSS, 'base-900')!;
  const lightPage = tokenIn(LIGHT_CSS, 'base-950')!;
  for (const name of ['up', 'down', 'warn', 'accent'] as const) {
    const color = tokenIn(LIGHT_CSS, name)!;
    assert.ok(color, `Light 缺少 --aq-${name}`);
    const ratioOnCard = contrast(color, lightPanel);
    assert.ok(ratioOnCard >= 4.5, `Light --aq-${name} (${color}) on base-900 (${lightPanel}) contrast ${ratioOnCard.toFixed(2)} < 4.5`);

    const softOverCard = blendOver(color, lightPanel, 0.15);
    const ratioSoftCard = contrast(color, softOverCard);
    assert.ok(
      ratioSoftCard >= 4.5,
      `Light --aq-${name} (${color}) on ${name}/15@base-900 (${softOverCard}) contrast ${ratioSoftCard.toFixed(2)} < 4.5`,
    );

    const softOverPage = blendOver(color, lightPage, 0.15);
    const ratioSoftPage = contrast(color, softOverPage);
    assert.ok(
      ratioSoftPage >= 4.5,
      `Light --aq-${name} (${color}) on ${name}/15@base-950 (${softOverPage}) contrast ${ratioSoftPage.toFixed(2)} < 4.5`,
    );
  }
});

test('★★★ 深/浅双主题全部实心按钮文字与背景对比度 >= 4.5 (WCAG AA)', () => {
  const buttonPairs: Array<[string, string, string]> = [
    ['btn-primary', 'btn-primary-ink', 'btn-primary-bg'],
    ['btn-primary:hover', 'btn-primary-ink', 'btn-primary-hover'],
    ['btn-success', 'btn-success-ink', 'btn-success-bg'],
    ['btn-warn', 'btn-warn-ink', 'btn-warn-bg'],
    ['btn-danger', 'btn-danger-ink', 'btn-danger-bg'],
  ];

  for (const [skin, css] of [
    ['dark', DARK_CSS],
    ['light', LIGHT_CSS],
  ] as const) {
    for (const [label, inkToken, bgToken] of buttonPairs) {
      const ink = tokenIn(css, inkToken);
      const bg = tokenIn(css, bgToken);
      assert.ok(ink && bg, `${skin} 缺少按钮令牌 --aq-${inkToken} 或 --aq-${bgToken}`);
      const ratio = contrast(ink, bg);
      assert.ok(ratio >= 4.5, `${skin} .${label} (${ink} on ${bg}) contrast ${ratio.toFixed(2)} < 4.5`);
    }
  }
});
