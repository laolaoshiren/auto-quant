# syntax=docker/dockerfile:1

# =============================================================================
# auto-quant 生产镜像
#
# 目标：让**非开发人员**在服务器上一条命令就能起服务，而不是克隆源码跑 npm。
#
# 两个阶段：
#   1. builder —— 编译预打包服务端单文件 ESM（packages/server/dist/index.mjs）
#                 与预压缩前端静态文件（packages/web/dist）
#   2. runtime —— 仅装生产依赖，直接以单进程 `node packages/server/dist/index.mjs` 启动
#                 （零 `tsx` / 零 `esbuild` 常驻进程，信号直传触发优雅关闭）
# =============================================================================


# -----------------------------------------------------------------------------
# 阶段 1：构建服务端单文件产物与前端控制台静态文件
# -----------------------------------------------------------------------------
FROM node:22-slim AS builder

WORKDIR /app

# 先只拷贝依赖清单。这样只要依赖没变，这一层就能命中缓存，
# 改业务代码不会导致重新下载全部依赖。
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/server/package.json ./packages/server/
COPY packages/web/package.json    ./packages/web/
RUN npm ci --no-audit --no-fund

# 再拷贝源码、构建脚本并执行全仓生产构建
COPY tsconfig.base.json ./
COPY scripts ./scripts
COPY packages/shared ./packages/shared
COPY packages/server ./packages/server
COPY packages/web    ./packages/web
RUN npm run build:server && npm run build:web


# -----------------------------------------------------------------------------
# 阶段 2：运行（零 tsx / 零 esbuild）
# -----------------------------------------------------------------------------
FROM node:22-slim AS runtime

ENV NODE_ENV=production
# 统一用 UTC：日志时间、资金费结算窗口、K 线边界都按 UTC 对齐，
# 容器时区与宿主不一致会造成难以排查的偏差。
ENV TZ=UTC
# 优先 IPv4，避免无 IPv6 路由环境中 Node DNS 双栈解析引发间歇性 fetch 失败。
ENV NODE_OPTIONS=--dns-result-order=ipv4first

WORKDIR /app

# --- 生产依赖 ---------------------------------------------------------------
# --omit=dev 跳过 vite / tailwind / typescript / tsx / esbuild 这些构建与开发依赖。
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/server/package.json ./packages/server/
COPY packages/web/package.json    ./packages/web/
RUN npm ci --omit=dev --workspace=@aq/server --workspace=@aq/shared --no-audit --no-fund \
 && npm cache clean --force

# --- 编译产物 ---------------------------------------------------------------
# REPO_ROOT 从 packages/server/dist 向上三级解析为 /app，与源码路径 100% 等价。
COPY --from=builder /app/packages/server/dist/index.mjs ./packages/server/dist/index.mjs
COPY --from=builder /app/packages/server/dist/resetAdminPassword.mjs ./packages/server/dist/resetAdminPassword.mjs
COPY --from=builder /app/packages/web/dist ./packages/web/dist

# --- 非 root 运行 -----------------------------------------------------------
# 这个进程持有可以下真实订单的交易所密钥，不该用 root 跑。
# 用固定 uid/gid 1001，便于挂载卷时对属主。
RUN groupadd --gid 1001 nodejs \
 && useradd --uid 1001 --gid nodejs --create-home --shell /usr/sbin/nologin autoquant \
 && mkdir -p /app/data \
 && chown -R autoquant:nodejs /app

USER autoquant

# 数据库、AES 主密钥、JWT 密钥、日志都在这里。
# 必须挂卷，否则容器重建 = 账户凭据与全部历史丢失。
VOLUME ["/app/data"]

EXPOSE 27137

# 容器内必须绑 0.0.0.0，否则映射出去的端口连不上。
# 对外暴露与否由 compose 的端口映射决定（默认只绑宿主机 127.0.0.1）。
ENV HOST=0.0.0.0
ENV PORT=27137

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||27137)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# 直接以单进程 Node 启动预编译 ESM 产物，SIGTERM 可干净触发优雅关闭。
CMD ["node", "packages/server/dist/index.mjs"]
