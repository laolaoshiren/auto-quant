/**
 * 构建后静态资源预压缩（`scripts/compress-web-dist.mjs`）
 *
 * 为 `packages/web/dist` 中 >= 2KB 的 `.js`/`.css`/`.svg`/`.html` 预生成 `.br` 与 `.gz` 伴随文件，
 * 配合 Fastify `@fastify/static` 的 `preCompressed: true` 实现生产静态资源零 CPU 极速下发（传输体积降 ~75%）。
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(here, '..', 'packages', 'web', 'dist');
const MIN_BYTES = 2048;
const EXTS = new Set(['.js', '.css', '.svg', '.html']);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && EXTS.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

const startedAt = Date.now();
const files = walk(distDir);
let count = 0;
let rawTotal = 0;
let brTotal = 0;

for (const file of files) {
  const size = statSync(file).size;
  if (size < MIN_BYTES) continue;
  const buf = readFileSync(file);
  const br = brotliCompressSync(buf, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
    },
  });
  const gz = gzipSync(buf, { level: 9 });
  if (br.byteLength < buf.byteLength) {
    writeFileSync(`${file}.br`, br);
  }
  if (gz.byteLength < buf.byteLength) {
    writeFileSync(`${file}.gz`, gz);
  }
  count += 1;
  rawTotal += buf.byteLength;
  brTotal += Math.min(br.byteLength, buf.byteLength);
}

const pct = rawTotal > 0 ? (((rawTotal - brTotal) / rawTotal) * 100).toFixed(1) : '0.0';
console.log(
  `pre-compressed ${count} web assets: ${(rawTotal / 1024).toFixed(0)} KB -> ${(brTotal / 1024).toFixed(0)} KB br (-${pct}%) in ${Date.now() - startedAt}ms`,
);
