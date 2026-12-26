/**
 * 编译打包 `@aq/server`（连同 `@aq/shared`）为独立的 Node 22 ESM 服务入口与 Docker 维护命令。
 *
 * 为什么生产必须预编译而非在线跑 `tsx`：
 *   1. `tsx` 生产运行时会额外常驻 2 个辅助进程（`tsx` CLI 约 50MB + `esbuild --service` 约 16.5MB），
 *      加上运行时 loader 与即时编译缓存，空载即多吃 80–110MB RAM；
 *   2. 预编译后服务直接以 `node packages/server/dist/index.mjs` 单进程启动，冷启动提速 ~10x，
 *      且 `npm ci --omit=dev` 不再把 `tsx` / `esbuild` 装到生产服务器；
 *   3. `packages/server/dist/index.mjs` 与源码 `packages/server/src/env.ts` 距仓库根目录层级一致
 *      （均向上 3 层），`REPO_ROOT` / `data/` / `packages/web/dist` 解析 100% 等价。
 */

import { statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const server = path.join(repoRoot, 'packages', 'server');
const outdir = path.join(server, 'dist');

/**
 * 仅把第三方运行期依赖标记为 external（从生产 `node_modules` 原生加载）；
 * `@aq/shared` 与全部内部模块直接打进 `dist/index.mjs`，实现零 TS 解释开销。
 */
const EXTERNAL_PACKAGES = [
  'fastify',
  '@fastify/*',
  '@resvg/resvg-js',
  'undici',
  'ws',
  'zod',
];

const startedAt = Date.now();
await build({
  // 独立入口且不拆共享块，systemd 只需 index.mjs，Docker 额外携带离线管理命令。
  entryPoints: {
    index: path.join(server, 'src', 'index.ts'),
    resetAdminPassword: path.join(server, 'src', 'scripts', 'resetAdminPassword.ts'),
  },
  outdir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  minifySyntax: true,
  minifyWhitespace: true,
  minifyIdentifiers: false,
  treeShaking: true,
  external: EXTERNAL_PACKAGES,
  logLevel: 'warning',
});

const elapsedMs = Date.now() - startedAt;
const sizeKb = (statSync(path.join(outdir, 'index.mjs')).size / 1024).toFixed(1);
console.log(`built packages/server/dist/index.mjs (${sizeKb} KB) in ${elapsedMs}ms`);
