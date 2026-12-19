---
name: autoquant-release
description: >-
  Run the end-to-end verification, single-line commit, incremental deployment,
  live health readback, built-in browser cleanup, and single GitHub backup push
  workflow for auto-quant. Use when shipping code changes, bug fixes, UI
  updates, or refactors to production or finalizing an iteration.
---

# auto-quant 发布与验收流水线

本 Skill 定义 `auto-quant` 每次代码迭代从**本地门禁 → 提交 → 增量部署 → 线上核验 → 浏览器清理 → 备份推送 → 状态收尾**的标准闭环。

> **隐私红线（`docs/AGENTS.md` §4.4）**：本 Skill 不含站点信息；执行部署与线上核验时，从本地 `AGENTS.md` 与 `deploy.local.ps1` 读取服务器别名与站点地址，绝不将站点信息写入提交、代码或文档。

---

## 1. 按改动域执行本地门禁（Windows PowerShell 5.1）

遵守 PowerShell 5.1 规范：使用 `npm.cmd` / `npx.cmd`，禁 `&&`/`||`，检查退出码前先将输出重定向到临时文件再读 `$LASTEXITCODE`（不要在管道右侧读 `$LASTEXITCODE`）。

| 改动域 | 必跑命令 | 通过标准 |
| --- | --- | --- |
| 任意代码 | `npm.cmd run typecheck` | 退出码 0（全仓 3 个包） |
| 任意代码 | `npm.cmd test`（或定向 + 对应 workspace 全量） | 0 失败，记录实际 `# tests` 数 |
| 服务端（`packages/server` / `shared`） | `npm.cmd run build:server` | 产出 `packages/server/dist/index.mjs`，确认 `package.json` 生产依赖无 `tsx`/`esbuild` |
| 前端（`packages/web` / `shared`） | `npm.cmd run lint`；`npm.cmd run build:web` | 0 lint error；确认 `compress-web-dist.mjs` 生成 `.br`/`.gz` 预压缩产物 |
| HTTP 路由 / 前端 API 客户端 | `npm.cmd run check:routes` | 前端声明 ↔ 后端注册 100% 匹配 |
| 交易 / 风控 / 对账 / `autoTrader` | `npm.cmd run sim` | **必须 18/18 PASS** |
| 拆分 `autoTrader.ts` 等核心文件 | 检查静态源码守卫测试 | `orderRecordGuard`、`closeBookingGuard`、`closeBookingLedger`、`foreignFeeGuard`、`atrPeriod` 必须扫描到新拆分模块 |
| 文档（`docs/`） | `npm.cmd run check:links` | 0 断裂站内链接 |
| 依赖（`package*.json`） | `node scripts/generate-notices.mjs --check` | 退出码 0 |

---

## 2. 单行合规提交（先 commit，再 deploy）

1. 检查 `git status` 与 `git diff --stat`，确认无未追踪垃圾文件、无 `.env`/`data/`/站点信息混入。
2. 按 `docs/DEVELOPMENT-WORKFLOW.md` §1 写**单行 Conventional Commit**（≤ 72 字符、无换行、无过程流水账、无站点信息），例如：
   - `fix(web): 切页恢复立即刷新状态并缓存机器人净值曲线`
   - `refactor(trader): 拆分保护单与挂单入场子模块并扩展守卫`
3. 确认 `git status --short` 为空（干净工作树）。

---

## 3. 增量部署与线上回读（仅代码/运行配置改动需要）

纯文档/Skill/测试改动且不影响线上运行时可跳过本节；凡改动 `packages/server`、`packages/web`、`packages/shared`、`scripts/deploy.ps1` 或依赖，**必须部署并回读**：

1. 执行增量部署（站点参数自动从 `deploy.local.ps1` 加载，或按本地 `AGENTS.md` 传 `-Server <server-alias>`）：
   ```powershell
   pwsh -File scripts/deploy.ps1
   ```
   （已在本轮刚跑过且未再改代码时可加 `-SkipBuild`；需要强制全量覆盖时加 `-Full`。）
2. **单 SSH 顺序回读验证**（同一时间仅 1 条 SSH 连接）：
   - 核对线上 `build-info.json`：`commitShort` 等于本地 `git rev-parse --short HEAD` 且 `dirty` 为 `false`；
   - 核对 `/api/health`：`ok: true`、`staleTraders: []`、`unhandledRejections: 0`；
   - 确认主进程为单一 `node .../packages/server/dist/index.mjs`（零 `tsx`/`esbuild` 进程）；
   - 跑一次 `pwsh -File .agents/local/live-check.ps1 -Hours 1` 确认在跑机器人无启动报错、保护单完整。

---

## 4. 前端改动真实视觉验收与强制清理

凡改动前端 UI、路由、数据加载或主题样式，必须使用 Antigravity **内置 `browser` 子代理**直连目标页验收（已彻底废止旧 `playwright-core` 无头脚本与 `ui:smoke`）：

1. **先保护用户已有标签页**：若元数据/浏览器中已有用户手动打开的标签页，必须在委托提示词中注明其 `agent-tab-*` 编号并要求**另开独立调试页签**（且全程复用这 1 个新建页签访问 `/`、`/traders`、`/traders/<id>`），绝不抢占或关闭用户手动打开的页面。核查：
   - 控制台 0 Error、网络 0 意外 401/500；
   - 关键图表/迷你曲线/状态徽章首帧与切页返回正常渲染（无假「状态停更」、无空白曲线）；
   - 深色/浅色主题与关键交互正常。
2. **精准清理（严禁误关用户标签页）**：
   - 先发消息让该 `browser` 子代理**仅关闭本次由它自己新建的调试标签页**，并明确核对用户原有手动标签页（`agent-tab-*`）保持打开；
   - 若本次验收直接复用/刷新了用户手动打开的标签页，**严禁调用 `page.close()`**，保留页面给用户继续浏览；
   - 确认后释放该 `browser` 子代理（仅清理新建调试资源，不关闭用户窗口）。

---

## 5. GitHub 单次备份推送与记忆收尾

1. **推送判定**：
   - 完整的功能改动 / Bug 修复 → 执行**单次** `git push origin main`（确认距上次 push ≥ 5 分钟；禁 `gh` 轮询、禁批量 API、禁 `git ls-remote` 探测）；
   - 预期还要多次协商微调的短期小改 → 暂留本地 commit，定稿后再合推一次。
2. **记忆骨架收尾**：
   - 更新 `.agents/local/state.md`（保持 ≤ 100 行，记录最新 `HEAD`、本轮改动、线上状态与下一步）；
   - 推进 `.agents/local/tasks.md` 中已闭环条目；
   - 部署自动在 `.local/backups/` 生成本地 `git bundle` 备份（保留最近 5 份）；
   - 若有架构/策略级决策，补一条 `docs/decisions/ADR-*.md`；若有可复用踩坑，追加 `.agents/local/lessons.md`。
