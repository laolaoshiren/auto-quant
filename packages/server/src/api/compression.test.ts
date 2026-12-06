import assert from 'node:assert/strict';
import test from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import Fastify from 'fastify';
import { negotiateEncoding, registerResponseCompression } from './compression.js';

test('negotiateEncoding 正确选择 br / gzip 并尊重 q=0 拒绝声明', () => {
  assert.equal(negotiateEncoding('gzip, deflate, br'), 'br');
  assert.equal(negotiateEncoding('gzip, deflate'), 'gzip');
  assert.equal(negotiateEncoding('br;q=0, gzip;q=1'), 'gzip');
  assert.equal(negotiateEncoding('identity'), null);
  assert.equal(negotiateEncoding(undefined), null);
});

test('registerResponseCompression 对大 JSON 自动启用 br/gzip 压缩、保留 Vary 并跳过小包', async () => {
  const app = Fastify({ logger: false });
  registerResponseCompression(app);

  app.get('/small', async (_req, reply) => {
    reply.header('Vary', 'Origin');
    return { ok: true };
  });
  app.get('/large', async (_req, reply) => {
    reply.header('Vary', 'Origin');
    return {
      ok: true,
      items: Array.from({ length: 120 }, (_, i) => ({
        id: i,
        symbol: 'BTCUSDT',
        reasoning: '趋势延续，量能温和放大，维持原有止损与止盈保护位不变',
      })),
    };
  });

  // 1. 小于 1KB 跳过压缩
  const smallRes = await app.inject({
    method: 'GET',
    url: '/small',
    headers: { 'accept-encoding': 'br, gzip' },
  });
  assert.equal(smallRes.statusCode, 200);
  assert.equal(smallRes.headers['content-encoding'], undefined);

  // 2. 大 JSON 优先 Brotli，体积大幅缩小且解压后数据一致，同时保留 Vary: Origin
  const brRes = await app.inject({
    method: 'GET',
    url: '/large',
    headers: { 'accept-encoding': 'gzip, br' },
  });
  assert.equal(brRes.statusCode, 200);
  assert.equal(brRes.headers['content-encoding'], 'br');
  assert.ok(String(brRes.headers.vary).includes('Origin'));
  assert.ok(String(brRes.headers.vary).includes('Accept-Encoding'));
  const brDecoded = JSON.parse(brotliDecompressSync(brRes.rawPayload).toString('utf8')) as {
    ok: boolean;
    items: unknown[];
  };
  assert.equal(brDecoded.ok, true);
  assert.equal(brDecoded.items.length, 120);
  assert.ok(brRes.rawPayload.byteLength < 1000, `120 条 JSON 经 br 压缩应远小于 1KB，实测 ${brRes.rawPayload.byteLength}B`);

  // 3. 仅支持 gzip 时自动走 gzip
  const gzRes = await app.inject({
    method: 'GET',
    url: '/large',
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(gzRes.statusCode, 200);
  assert.equal(gzRes.headers['content-encoding'], 'gzip');
  const gzDecoded = JSON.parse(gunzipSync(gzRes.rawPayload).toString('utf8')) as {
    items: unknown[];
  };
  assert.equal(gzDecoded.items.length, 120);

  await app.close();
});
