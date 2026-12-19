# ADR-0008：迁移至 Antigravity 原生双层工作区（`.agents/` + `.local/`）

- **状态**：已采纳
- **日期**：2026-12-19
- **替代 / 演进**：在 [`ADR-0001`](ADR-0001-memory-skeleton.md) 三层记忆骨架基础上演进，彻底取代旧 harness 遗留的 `.dsh/` 目录与 `docs/WORKFLOW-DSH.md`。

## 背景

1. 项目早期在另一套 harness 下沉淀了 `.dsh/` 私有目录，里面混放着四种生命周期完全不同的东西：
   - 活跃 AI 记忆（`state.md`、`ledger/OPEN.md`、`ENGINEERING-LESSONS.md`）与巡检脚本（`live-check.ps1`）；
   - 高价值真实参考资料（如历史对标产品抓包与实盘账单分析，竟被深埋在 `.dsh/archive/` 中，导致新会话屡次忽略）；
   - 纯本机运行产物（`backups/*.bundle`、K 线缓存 `cache/`、演示库 `demo-data/`）；
   - 早已过时的旧 harness 提示词、归档快照与跳转入口（`START-HERE.md`、`PR-HANDLER-PROMPT.md` 等）。
2. 迁入 Antigravity 后，根目录 `AGENTS.md` 本身每轮自动加载，`.agents/skills/` 由 Antigravity 原生自动发现；继续保留 `.dsh/` 不仅造成跳转冗余，还容易让真实参考资料被归档噪音淹没。

## 决策

采用 **Antigravity 原生双层工作区**，严格区分「公开入库」与「本地不入库」、严格区分「AI 记忆」与「本机运行数据」：

```text
AGENTS.md                                  # 本地不入库（Antigravity 自动加载，直接内嵌索引表）
.agents/
├── skills/                                # 入库（零站点信息，Antigravity 原生发现）
│   ├── autoquant-release/SKILL.md
│   ├── autoquant-live-patrol/SKILL.md
│   └── autoquant-strategy-research/SKILL.md
└── local/                                 # 本地不入库（.gitignore + pre-commit + deploy 排除）
    ├── state.md                           # 活快照（≤100 行）
    ├── tasks.md                           # 未闭环任务索引
    ├── lessons.md                         # 工程教训库
    ├── live-check.ps1                     # 一键只读线上巡检脚本
    └── references/                        # 长期有效真实参考资料（调研必先核读）

.local/                                    # 本地不入库（纯本机运行数据）
├── backups/                               # git bundle 备份（保留最近 5 份）
├── cache/                                 # 离线回测 K 线缓存
├── demo-data/                             # 演示库默认目录
└── archive/                               # 历史冷归档（零数据丢失）
```

## 防泄露与防回退护栏

1. `.gitignore`、`scripts/pre-commit.sh` 与 `scripts/deploy.ps1`（`excludes` 与 `Test-DeployExcludedPath`）同步拦截并排除 `.agents/local/` 与 `.local/`（同时保留 `.dsh/` 与 `.dsh_tmp_*` 防御性历史规则）。
2. 工作流手册重命名为 [`../WORKFLOW.md`](../WORKFLOW.md)，并新增 `autoquant-strategy-research` Skill，强制规定策略/雷达/Prompt 调研前必先核读 `.agents/local/references/`、相关 ADR 与 `.agents/local/lessons.md`。
3. 所有入库文档指向不入库本地路径时仅使用行内代码反引号，严禁使用 Markdown 相对链接（由 `scripts/check-links.mjs` 守卫）。

## 影响

- **正收益**：移除二次跳转，Antigravity 自动加载即可直达最新状态、教训与真实参考资料；AI 记忆与大体积备份/缓存彻底解耦；零数据丢失、零站点信息泄露。
- **代价**：各本地脚本与入库文档需同步切换默认路径（`seedDemoData.ts`、`backtest-managed.ts`、`deploy.ps1`），已在本次迁移中一次性完成。
