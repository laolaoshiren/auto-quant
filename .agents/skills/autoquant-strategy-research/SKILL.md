---
name: autoquant-strategy-research
description: >-
  Conduct evidence-based trading strategy, AI500 radar, prompt, sizing, or risk
  parameter research for auto-quant by checking local reference archives, ADRs,
  lessons, live database telemetry, and multi-universe offline WFO/OOS tests
  before proposing changes. Use when investigating profitability, entry timing,
  pyramiding, exit behavior, benchmark product comparisons, or strategy tuning.
---

# auto-quant 策略、AI500 与 Prompt 调研规程

本 Skill 确保每次策略诊断、对标分析与参数设计都建立在**真实本地档案 + 实盘数据库统计 + 离线样本外验证**之上，彻底杜绝拍脑袋猜测或绕过既有基准兜圈子。

> **隐私红线**：本 Skill 不含站点/账号信息；所有本地真实抓包与实盘账单基准统一存放在不入库的 `.agents/local/references/`，严禁将私有数据提交入库。

---

## 步骤 1：强制先查本地真实参考与历史决策（禁止直接搜公网硬套）

在提出任何对标结论或重构建议之前，必须按顺序检查本地事实源：

1. **扫描 `.agents/local/references/`**：若存在对应产品的真实抓包、实盘交易导出或 Prompt 原文，必须逐份核读关键数字（周期、开仓频率、胜率、盈亏比、入场/出场方式、候选数量与延迟），**严禁用公网搜索的近似项目印象替代本地真实档案**。
2. **核读 `docs/decisions/ADR-*.md`**（重点：`ADR-0005` 智能托管 2.0 架构、`ADR-0006` 精选集中风控与 4 切分 OOS 验证体系）。
3. **核读 `.agents/local/lessons.md`**（重点：`§量化验证`、`§直觉护栏`、`§信号引擎`、`§回测引擎`、`§参考资料`）。

---

## 步骤 2：对照真实数据库与源码量化定位根因

用硬数据而不是主观感觉做归因：

1. **成交分布与盈亏结构**：按平仓原因统计胜率、平均盈/亏、盈亏比、手续费占毛利比、名义仓位与保证金分位数、持仓时长分布。
2. **入场时机与拦截漏斗**：统计入场前区间分位与已走出涨幅、决策动作分布（`open_*`/`add_to_position`/`wait`/`skip`/`hold`）、思考链高频否决关键词、风控拦截理由分布与异动唤醒命中率。
3. **Prompt 与响应性能**：统计单轮 `prompt_tokens`、`system_prompt`/`user_prompt` 长度、`ai_latency_ms` 中位数与 p90，排查规则之间是否存在结构性自相矛盾（例如准入门槛与防追高提示互相绞杀）。
4. **逐行核对代码口径**：任何假设必须贴合当前源码实现（注意区分不同风险档位参数与硬编码兜底值）。

---

## 步骤 3：离线验证与取舍汇报（先说明、后动手）

1. **区分工程 BUG 与策略改动**：
   - 明确违背既定契约的工程缺陷（如硬编码漏网值、口径不一致、死代码误拦）直接修完验证；
   - 改变信号准入、止损/止盈、加仓、冷却、杠杆或 Prompt 倾向的策略改动，**绝不凭 1–5 笔短期样本直接改实盘参数**。
2. **跨宇宙离线检验**：使用 `scripts/backtest-managed.ts`（本地 K 线缓存 `.local/cache/klines/`）及多独立宇宙 WFO/OOS 正交消融，验证宽参数高原与回测/实盘口径 1:1 一致。
3. **明确汇报真实取舍**：向用户清晰说明收益预期、回撤/止损频率代价与真实数据盲区（例如本地缺少的对标数据源），经拍板后再切换实盘。
