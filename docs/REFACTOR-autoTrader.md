# `autoTrader.ts` 拆分方案（分阶段执行中）

> 状态：**阶段 1 已完成（2026-11-26）** · **阶段 2 已全部完成（2026-11-28）** · **阶段 3 第 1 批已完成（2026-12-06）**。
> - `packages/server/src/trader/autoTrader.ts` 已从初始 **13,738 行** 稳步压降至 **7,694 行**（累计精简 **6,044 行 / −44.0%**），全程保持 `AutoTrader` 门面、100% barrel 再导出与行为零变化；
> - 阶段 1（4 模块）：`promptBuilders.ts` / `equityRecord.ts` / `paperPositions.ts` / `cycleFailures.ts`；
> - 阶段 2（5 模块）：`mechanicalGuards.ts` / `staleOrders.ts` / `positionReconcile.ts` / `closeBooking.ts` / `tradeHistoryReconcile.ts`；
> - 阶段 3 第 1 批（4 模块，commit `9a3955f`）：`traderHelpers.ts`（688 行）/ `circuitBreakerState.ts`（234 行）/ `pendingEntries.ts`（967 行）/ `protectionFlow.ts`（1,395 行），并已同步扩展全部 6 个静态源码守卫测试覆盖新模块。
>
> 目标：让交易主链路在多维度迭代下可读、可审查、少冲突，**且不改变任何行为语义**。

---

## 1. 现状（2026-12-06 实测）

| 指标 | 初始基线（2026-11-09） | 当前状态（2026-12-06） |
| --- | --- | --- |
| `packages/server/src/trader/autoTrader.ts` | 13,738 行 / 110 方法 | **7,694 行**（门面 + 订单执行与主循环编排） |
| 已拆出同级子模块 | — | **13 个高内聚子模块**（阶段 1×4 + 阶段 2×5 + 阶段 3 第 1 批×4） |
| 周期步骤 | 12 步硬顺序（`docs/AGENTS.md` §2.9） | 保持原顺序与全部风控/对账不变量 |
| 关键门禁 | `typecheck` + 单测 + `sim` 18/18 | 额外强制**静态源码守卫全覆盖新增子模块** + `build:server` |

---

## 2. 原则（不可违反）

1. **行为语义零变化**：拆分只做「搬代码 + `*Context` 薄委托 + barrel 再导出」，不改判定、不改顺序、不改日志文本。
2. **`AutoTrader` 保留为 façade**：`manager.ts`、测试、脚本的构造与调用入口都不变。
3. **小步分批推进**：每批聚焦明确职责域，独立提交、独立回归，不与策略/业务改参混在同一个提交里。
4. **静态守卫强制同步扩展（铁律）**：每抽出一个涉及下单、记账、手续费、ATR 或保护单的子模块，**必须在同一提交中扩展** `orderRecordGuard.test.ts`、`closeBookingGuard.test.ts`、`closeBookingLedger.test.ts`、`foreignFeeGuard.test.ts`、`atrPeriod.test.ts` 等静态源码守卫覆盖新文件，禁止让拆出的代码脱离守卫扫描。
5. **每批门禁**：`typecheck` + `lint` + `build:server` + `check:routes` + `@aq/server` 全量单测 + `npm run sim`（18/18）。
6. **不拆风控地基**：`risk/engine.ts` 不在本方案范围内（独立且已被测试钉住）。

---

## 3. 已完成阶段与剩余规划

### 阶段 1：低风险纯搬（✅ 2026-11-26 完成）

| 模块 | 职责 | 状态 |
| --- | --- | --- |
| `trader/promptBuilders.ts` | 提示词记忆、教训、拒绝记录与持仓视图拼接 | ✅ 完成 |
| `trader/equityRecord.ts` | 权益快照记录与曲线口径 | ✅ 完成 |
| `trader/paperPositions.ts` | 模拟盘虚拟持仓结算与标记价缓存 | ✅ 完成 |
| `trader/cycleFailures.ts` | 周期失败归类与退避状态处理 | ✅ 完成 |

### 阶段 2：中风险对账与守卫（✅ 2026-11-26 / 11-28 完成）

| 模块 | 职责 | 状态 |
| --- | --- | --- |
| `trader/positionReconcile.ts` | 持仓对账、外部仓位收养、缺失保护单巡检与消失持仓归因 | ✅ 完成 |
| `trader/staleOrders.ts` | 陈旧委托结清与条件单/限价单终态回读 | ✅ 完成 |
| `trader/mechanicalGuards.ts` | 30s 实时守卫、回撤守卫、论点硬检查、保本与移动止损 | ✅ 完成 |
| `trader/closeBooking.ts` | 平仓记账、双侧手续费与资金费归集 | ✅ 完成 |
| `trader/tradeHistoryReconcile.ts` | 成交历史深扫重建与总账对账 | ✅ 完成 |

### 阶段 3 第 1 批：辅助、熔断、限价挂单与保护单流（✅ 2026-12-06 完成）

| 模块 | 职责 | 行数 | 状态 |
| --- | --- | --- | --- |
| `trader/traderHelpers.ts` | 纯工具函数、风控摘要与通用格式化辅助 | 688 | ✅ 完成 |
| `trader/circuitBreakerState.ts` | 熔断器状态机、连亏/回撤锁闭与恢复判定 | 234 | ✅ 完成 |
| `trader/pendingEntries.ts` | 限价入场挂单生命周期、追单超时、成交转化与撤单清理 | 967 | ✅ 完成 |
| `trader/protectionFlow.ts` | 止损/止盈挂单、替换、恢复、紧急平仓与保护校验（§2.6/§2.7 核心） | 1,395 | ✅ 完成 |

### 阶段 3 第 2 批：剩余执行与主循环编排（规划中，按需推进）

| 目标模块 | 职责 | 风险 | 前置要求 |
| --- | --- | --- | --- |
| `trader/executionFollowUp.ts` | 成交后置记忆/复盘、通知派发与状态落库收尾 | 中 | 保持事件顺序与通知去重 |
| `trader/orderExecution.ts` | `executeOpen` / `executeClose` / `executeAdd` / `executeReduce` / `executeAdjust` 与手工平仓 | **高** | 覆盖全部下单与保护单守卫 + `sim` 18/18 |
| `trader/cycleOrchestrator.ts` | `runCycleBody()` 12 步只做方法切分，**严禁改变步骤顺序与判定**（§2.9） | **高** | 完整 `sim` 18/18 + 独立审查员复验 |

---

## 4. 执行清单（每批拆分复制核对）

```text
□ 记录拆分前基线：@aq/server 用例数 / 全绿 / sim 18/18 / build:server 耗时。
□ 搬代码：*Context 薄委托 + AutoTrader barrel 再导出，行为/顺序/日志文本零变化。
□ 静态守卫同步：grep 所有 *Guard*.test.ts 与源码扫描测试，将新模块加入扫描目标列表。
□ 全量门禁：typecheck 0 + lint 0 + build:server + check:routes + @aq/server 全量绿 + sim 18/18。
□ 更新 docs/MODULES.md 的 trader/ 模块表。
□ 单行合规 commit → 增量部署并回读线上 build-info.json / /api/health / 保护单状态。
```
