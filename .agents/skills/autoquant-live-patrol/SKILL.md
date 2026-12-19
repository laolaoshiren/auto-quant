---
name: autoquant-live-patrol
description: >-
  Run a high-signal production server patrol, safety verification, process
  footprint check, and closed-trade profitability/counterfactual audit for
  auto-quant live and paper traders. Use when checking running bots, verifying
  protection orders, auditing trading quality, or investigating live anomalies.
---

# auto-quant 线上实盘巡检与交易质量复盘

本 Skill 贯彻第一原则：**赚钱与交易质量是唯一核心**。拒绝只报「0 ERROR」的表面健康快报，每次巡检同时守住**资金安全底线**、**轻量单进程运行态**与**交易质量反事实复盘**。

> **隐私与安全红线**：服务器别名、站点 URL 与实盘机器人编号见本地 `AGENTS.md` 与 `.agents/local/state.md`；**绝不**将站点信息写入入库文件；**绝不**操作主账户或自行执行动真钱的冒烟下单。

---

## 1. 单 SSH 顺序健康体检（禁止并发 SSH）

同一时间对生产服务器最多保持 **1 条 SSH 连接**，按顺序执行只读巡检脚本（不要手写临时一次性探针脚本丢进 `.agents/local/` 或 `.local/`）：

```powershell
pwsh -File .agents/local/live-check.ps1 -Hours 1 -TraderId <live_trader_id>
pwsh -File .agents/local/live-check.ps1 -Hours 1 -TraderId <control_trader_id>
```

重点核读：
1. **服务与健康**：`autoquant` 与 `magpie` 均为 `active`，`staleTraders == []`，`unhandledRejections == 0`，最近 15–30 分钟 `ERROR`/`WARN` 为 0（有异常必须追查根因）。
2. **版本一致性**：远端 `build-info.json` 的 `commitShort` 等于本地预期基线且 `dirty == false`。

---

## 2. 保护单完整性、运行器防回退与外围链路核查

需要深度排查或逢整点全面体检时，通过**单条** SSH 管道执行只读远端检查（Windows PS 5.1 使用单引号 here-string 管道：`@'...'@ | ssh <server-alias> "tr -d '\r' | bash -s"`）：

1. **生产单进程与资源核验（防回退到 `tsx`）**：
   - 核对主进程命令行为单一 `node .../packages/server/dist/index.mjs`，确认 **0 个 `tsx`/`esbuild` 子进程**；
   - 记录常驻内存（RSS）与 Node 堆占用，若出现单调爬升或异常飙高立即定位泄漏源。
2. **持仓保护单与 `orders` 表一致性（零容忍）**：
   - 逐持仓核对止损/止盈保护单是否齐全（实盘对比交易所侧普通挂单 + Algo 条件单）；
   - 确认 **0 裸奔仓位**、**0 幽灵活跃挂单**（已平仓标的的残留挂单必须已被清撤）。
3. **事件排雷雷达与 Telegram 链路**：
   - 确认 `radar:events` 正常刷新、无持续超时/解析失败；
   - 确认 Telegram 轮询/主动通知无卡死、无未捕获异常或误触发。

---

## 3. 交易质量与反事实复盘（核心盈利审查）

巡检不止看机器活着，更要看**能不能赚钱、为什么赚/亏**：

1. **真账核心指标**：跟踪实盘与对照机的实时净值、未实现盈亏、累计手续费吞噬比、胜率 × 盈亏比（payoff）与净盈亏曲线。
2. **新平仓反事实跟踪**：每当出现新平仓或撤单成交，对比平仓价与后续标的 Mark Price 走势，归因记录：
   - 是否提前被窄止损/保本扫出后走主升浪；
   - 是否大浮盈未锁定导致大幅回吐；
   - 是否限价单踏空或被假信号拦截漏掉主浪；
   - 手续费/资金费是否吞噬绝大部分毛利。
3. **严格区分「工程 BUG」与「策略调优」**：
   - **确定性工程 BUG**（记账偏差、保护单缺失/幽灵挂单、接口异常、雷达/Telegram 故障、UI 显示错误）→ **立即按 `autoquant-release` Skill 闭环修复并上线**，无需停下询问；
   - **策略/风控参数改动** → **严守防过拟合红线**，绝不凭 1–5 笔短期样本直接改实盘参数；先沉淀统计样本与假设，通过跨市场格局离线 90d WFO / 独立宇宙 OOS 验证并说明取舍后再切换实盘。

---

## 4. 动态分层回报与状态同步

避免高频巡检制造噪音：

- **平静时段（0 异常、无新平仓、保护单齐全）**：输出 **3–5 行极简快照**（时间 + 双机净值/浮盈 + 持仓与保护单数 + 进程/健康态）。
- **整点 / 有新平仓 / 权益显著波动 / 高危事件 / 完成 BUG 修复**：输出**完整精简巡检卡**（双机对比表 + 新平仓反事实复盘 + 交易质量观察 + 下一步建议），并同步更新 `.agents/local/state.md`（严控 ≤ 100 行）。
