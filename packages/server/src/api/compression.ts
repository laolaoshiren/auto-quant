/**
 * 零外部依赖的 Fastify 异步响应压缩钩子（`packages/server/src/api/compression.ts`）
 *
 * 设计要点：
 *   1. 使用 Node 内置 `node:zlib`（线程池异步 `brotliCompress` / `gzip`，绝不阻塞事件循环）；
 *   2. 仅对 `>= 1024 B` 的可压缩文本/JSON 负载生效（避开小包倒膨胀与二进制/流式响应）；
 *   3. 严格追加 `Vary: Accept-Encoding`（保留既有 `Vary: Origin`），避免反代/浏览器缓存污染；
 *   4. 若压缩后体积不小于原文则直接回退原负载，确保永不负优化。
 */

import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import type { FastifyInstance } from 'fastify';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const MIN_COMPRESS_BYTES = 1024;
const COMPRESSIBLE_CT_RE =
  /^(?:application\/json|application\/javascript|text\/|image\/svg\+xml|application\/xml)/i;

export function negotiateEncoding(acceptEncodingHeader: string | string[] | undefined): 'br' | 'gzip' | null {
  if (!acceptEncodingHeader) return null;
  const raw = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(',')
    : acceptEncodingHeader;
  const lower = raw.toLowerCase();
  if (/(?:^|[,\s])br(?:[;\s,]|$)/.test(lower) && !/br\s*;\s*q=0(?:\.0+)?(?:[,\s]|$)/.test(lower)) {
    return 'br';
  }
  if (/(?:^|[,\s])gzip(?:[;\s,]|$)/.test(lower) && !/gzip\s*;\s*q=0(?:\.0+)?(?:[,\s]|$)/.test(lower)) {
    return 'gzip';
  }
  return null;
}

function appendVaryAcceptEncoding(existing: number | string | string[] | undefined): string {
  if (existing === undefined) return 'Accept-Encoding';
  const raw = Array.isArray(existing) ? existing.join(', ') : String(existing);
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === 'accept-encoding' || p === '*')) {
    return raw;
  }
  parts.push('Accept-Encoding');
  return parts.join(', ');
}

export function registerResponseCompression(app: FastifyInstance): void {
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.method === 'HEAD') return payload;
    if (reply.statusCode < 200 || reply.statusCode >= 300 || reply.statusCode === 204) {
      return payload;
    }
    if (reply.hasHeader('content-encoding')) return payload;

    let buf: Buffer;
    if (typeof payload === 'string') {
      if (payload.length < MIN_COMPRESS_BYTES) return payload;
      buf = Buffer.from(payload, 'utf8');
    } else if (Buffer.isBuffer(payload)) {
      buf = payload;
    } else if (payload instanceof Uint8Array) {
      buf = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
    } else {
      // 流式响应（例如 `@fastify/static` 已启用 `preCompressed: true`）保持原样透传
      return payload;
    }

    if (buf.byteLength < MIN_COMPRESS_BYTES) return payload;

    const ctHeader = reply.getHeader('content-type');
    const contentType = Array.isArray(ctHeader) ? String(ctHeader[0] ?? '') : String(ctHeader ?? '');
    if (contentType && !COMPRESSIBLE_CT_RE.test(contentType.trim())) {
      return payload;
    }

    const encoding = negotiateEncoding(request.headers['accept-encoding']);
    if (!encoding) return payload;

    const compressed =
      encoding === 'br'
        ? await brotliAsync(buf, {
            params: {
              [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
              [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
            },
          })
        : await gzipAsync(buf, { level: 6 });

    if (compressed.byteLength >= buf.byteLength) {
      return payload;
    }

    reply.header('Content-Encoding', encoding);
    reply.header('Vary', appendVaryAcceptEncoding(reply.getHeader('vary')));
    reply.removeHeader('content-length');
    return compressed;
  });
}
