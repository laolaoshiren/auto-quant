import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PUBLIC_DIR = path.join(WEB_ROOT, 'public');

describe('BrandLogo & site favicon assets', () => {
  it('ships unified SVG, PNG fallbacks, Apple touch icon, and web manifest in public/', () => {
    const expected: ReadonlyArray<readonly [string, number]> = [
      ['favicon.svg', 10_000],
      ['favicon-32.png', 10_000],
      ['apple-touch-icon.png', 50_000],
      ['icon-192.png', 60_000],
      ['icon-512.png', 150_000],
      ['site.webmanifest', 4_000],
    ];
    for (const [file, maxBytes] of expected) {
      const full = path.join(PUBLIC_DIR, file);
      assert.equal(existsSync(full), true, `missing public brand asset: ${file}`);
      const size = statSync(full).size;
      assert.ok(size > 100 && size <= maxBytes, `${file} unexpected size: ${size} bytes`);
    }

    const svg = readFileSync(path.join(PUBLIC_DIR, 'favicon.svg'), 'utf8');
    assert.match(svg, /viewBox="0 0 64 64"/);
    assert.match(svg, /aria-label="AutoQuant"/);
  });

  it('keeps site.webmanifest valid JSON and backs every icon entry on disk', () => {
    const raw = readFileSync(path.join(PUBLIC_DIR, 'site.webmanifest'), 'utf8');
    const manifest = JSON.parse(raw) as {
      name: string;
      short_name: string;
      icons: Array<{ src: string; sizes: string; type: string }>;
    };
    assert.equal(manifest.short_name, 'AutoQuant');
    assert.ok(manifest.icons.length >= 3);
    for (const icon of manifest.icons) {
      const rel = icon.src.replace(/^\//, '').split('?')[0] ?? '';
      assert.equal(existsSync(path.join(PUBLIC_DIR, rel)), true, `manifest icon missing: ${icon.src}`);
    }
  });

  it('wires favicon, PNG fallback, Apple touch icon, manifest, and theme-color in index.html', () => {
    const html = readFileSync(path.join(WEB_ROOT, 'index.html'), 'utf8');
    assert.match(html, /href="\/favicon\.svg\?v=\d+"/);
    assert.match(html, /href="\/favicon-32\.png\?v=\d+"/);
    assert.match(html, /href="\/apple-touch-icon\.png\?v=\d+"/);
    assert.match(html, /href="\/site\.webmanifest\?v=\d+"/);
    assert.match(html, /name="theme-color"[^>]*prefers-color-scheme: dark/);
    assert.match(html, /name="theme-color"[^>]*prefers-color-scheme: light/);
  });

  it('scopes inline SVG gradient/mask IDs with React useId() and eliminates legacy Activity brand icon', () => {
    const brandSrc = readFileSync(path.join(WEB_ROOT, 'src/components/BrandLogo.tsx'), 'utf8');
    assert.match(brandSrc, /useId\(\)/);
    assert.doesNotMatch(brandSrc, /\bid="aq-/);

    const shellSrc = readFileSync(path.join(WEB_ROOT, 'src/shell/AppShell.tsx'), 'utf8');
    assert.match(shellSrc, /<BrandMark\b/);
    assert.match(shellSrc, /<BrandWordmark\b/);
    assert.doesNotMatch(shellSrc, /<Activity\b/);

    const loginSrc = readFileSync(path.join(WEB_ROOT, 'src/pages/LoginPage.tsx'), 'utf8');
    assert.match(loginSrc, /<BrandMark\b/);
    assert.match(loginSrc, /<BrandWordmark\b/);
    assert.doesNotMatch(loginSrc, /<Activity\b/);
  });
});
