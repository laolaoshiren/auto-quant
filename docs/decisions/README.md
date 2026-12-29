# 决策记录（ADR）

> **为什么有它**：重要决定如果只留在对话里，换会话就丢；写进这里，任何新会话都能查到"为什么这样定"。
> **什么时候写**：做了一次会影响后续多个迭代的选择（架构、流程、依赖、边界）。
> **命名**：`ADR-<四位序号>-<短横线主题>.md`，序号递增、不复用。
> **模板**：复制 `ADR-0000-template.md`。

## 索引

| 编号 | 标题 | 状态 | 日期 |
|---|---|---|---|
| [0001](ADR-0001-memory-skeleton.md) | 项目记忆骨架：文件 + 协议 + 每周对账 | 已采纳 | 2026-11-09 |
| [0002](ADR-0002-local-multi-agent-workflow.md) | 本地多 Agent 工作流：分支 + 完成标记 + 单点合并 | 已采纳 | 2026-11-09 |
| [0003](ADR-0003-native-function-calling.md) | AI 工具调用改用标准 function calling | 已采纳 | 2026-11-10 |
| [0004](ADR-0004-ui-template-convergence.md) | UI 模板收敛为 quill，删除 classic/console | 已采纳 | 2026-11-10 |
| [0005](ADR-0005-ai-managed-2-architecture.md) | 智能托管 2.0 采用「复用底座 + 独立新内核」借壳换脑架构 | 已采纳 | 2026-11-24 |
| [0006](ADR-0006-managed-v2-wfo-concentration-and-convexity.md) | 智能托管 2.0 精选 2 仓集中风控、右尾 4R–5R 凸性止盈与防过拟合 4 切分 OOS 验证体系 | 已采纳 | 2026-12-02 |
| [0007](ADR-0007-generic-ai-providers.md) | 通用 AI 厂商模型中心（1 ── N）与解除网关预设特权 | 已采纳 | 2026-12-08 |
| [0008](ADR-0008-antigravity-workspace-layout.md) | 迁移至 Antigravity 原生双层工作区（`.agents/` + `.local/`） | 已采纳 | 2026-12-19 |
| [0009](ADR-0009-autoquant-v3-all-weather-upgrade.md) | AutoQuant V3 全天候升级：猎手精简、雷达扩容与 20bps 滑点 90d 四宇宙 WFO 裁决 | 已采纳 | 2026-12-19 |
| [0010](ADR-0010-autoquant-v4-dual-sleeve-portfolio-quant.md) | AutoQuant V4 自研双引擎全天候组合量化架构（7d 资金费 Carry + Top-12 宏观 CTA，零 LLM） | 已采纳 | 2026-12-27 |
| [0011](ADR-0011-autoquant-v45-institutional-3sleeve.md) | AutoQuant V4.5 机构三引擎组合量化升级（Carry 2.0 + Trend 2.0 + CSMOM 5d + 事前控波 + Maker-First，含旗舰 `adaptive` 档） | 已采纳 | 2026-12-29 |
| [0012](ADR-0012-autoquant-v5-4sleeve-dualpod-maker2.md) | AutoQuant V5 机构四引擎（Carry 3.0 24h分批 + Trend 3.0 + CSMOM 5d + FlowAttn）、Dual-Pod 分舱风控、4× 零强平逐仓与 Smart Execution 2.0 升级 | 已采纳 | 2026-12-29 |
