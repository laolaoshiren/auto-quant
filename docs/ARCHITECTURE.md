# 架构说明

本文档面向要继续开发这个系统的人。它说明**为什么这样设计**，而不只是有什么模块。

---

## 1. 系统全貌

系统支持 **5 套彼此路径隔离的现役交易模式**（`strategy` 自定义策略、`ai_managed` 智能托管 2.0、`quant` 纯量化、`ai_native` AI 原生实验、以及主力组合路线 **`portfolio_quant` · AutoQuant V4.5 机构三引擎组合量化**），共享同一套交易所连接、Algo 保护单、硬风控、SQLite 账本与对账底座。下方示意为通用决策周期骨架（其中 `quant` 与 `portfolio_quant` 为零 LLM / 零 Token 的确定性量化路径，见 §5.4）：

```
                          ┌──────────────────────┐
                          │  控制台 (React SPA)   │
                          └──────────┬───────────┘
                       REST + WS     │
                          ┌──────────▼───────────┐
                          │  Fastify API 服务     │
                          │  JWT · 凭据保险库      │
                          └──────────┬───────────┘
                                     │
        ┌────────────────────────────┼────────────────────────────┐
        │                            │                            │
┌───────▼────────┐        ┌──────────▼─────────┐       ┌──────────▼────────┐
│ TraderManager  │        │  MarketDataService │       │  TraderManager     │
│ 每个机器人一份  │        │  行情快照 + 指标    │       │  生命周期 / 预检    │
└───────┬────────┘        └──────────┬─────────┘       └───────────────────┘
        │                            │
┌───────▼────────────────────────────▼───────────────────────────────────┐
│                          一个决策周期                                    │
│                                                                        │
│  1 读取账户与持仓（以交易所为准）                                        │
│  2 对账：本地记录 vs 交易所实际                                          │
│  3 机械保护：回撤守卫（不问模型）                                        │
│  4 熔断器检查                                                          │
│  5 选币 → 行情快照（K线 + 指标 + 持仓量/资金费 + 主动买卖流）             │
│  6 组装提示词 → 调用 LLM ──────────────────────────────► LLM 提供商      │
│  7 解析响应（思维链 + JSON）→ 硬风控审查 ◄──────────────────────────────┘
│  8 执行：先平仓，后开仓；开仓后立刻挂交易所侧止损止盈                      │
│  9 落库：决策审计 / 订单 / 成交 / 权益快照                               │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 2. 为什么是 TypeScript / Node

本项目选择 Node 22 + TypeScript，原因是**部署环境只需保证有 Node.js**，
不需要额外的语言工具链（没有 Go 编译器、没有 Python 构建依赖）：

- **`node:sqlite`（内置）** 让持久化零依赖、零原生编译，`npm install` 不会因为
  `better-sqlite3` 之类的原生模块编译失败而卡住。
- 前后端共用 `@aq/shared` 里的 **zod schema**，`StrategyConfig` 只定义一次，
  控制台校验与后端解析用的是同一份代码，不会漂移。
- 开发时用 `tsx watch` 热重载 TypeScript；生产部署通过 `esbuild` 将 `@aq/server` 与 `@aq/shared` 预编译打包为单文件 `packages/server/dist/index.mjs`，直接以单进程 `node packages/server/dist/index.mjs` 启动（零 `tsx` / 零 `esbuild` 运行时开销）。

---

## 3. 数据模型

SQLite，迁移由 `PRAGMA user_version` 管理（`src/db/schema.ts`）。

| 表 | 作用 | 关键点 |
| --- | --- | --- |
| `users` | 管理员账号 | 首次启动自动创建，无注册入口；支持改名与改密 |
| `exchange_accounts` | 交易所凭据 | `api_secret_enc` 为 AES-256-GCM 密文，**永不返回给前端** |
| `ai_models` | LLM 端点 | 同理，Key 加密存储 |
| `strategies` | 策略 | `config_json` 存完整 `StrategyConfig`；读取时**重新过一遍 zod schema**，因此升级新增字段后老策略依然可用 |
| `traders` | 机器人 | (凭据, 模型, 策略) 三元组 + 周期；`last_cycle_number` 保证审计编号跨重启连续 |
| `positions` | 持仓 | 部分唯一索引保证**每标的至多一个 open 仓位** |
| `orders` | 订单 | 含被拒绝的订单与 `raw_response` |
| `trades` | 已平仓回合 | 含 `close_reason`（模型决策 / 止损 / 止盈 / 回撤守卫 / 爆仓） |
| `decision_records` | 决策审计 | 完整 system/user 提示词、思维链、原始响应、逐条执行结果；自动保留最近 500 条 |
| `equity_snapshots` | 权益曲线 | 用于回撤与高水位计算 |
| `trade_events` | 节流记账 | 开/平仓事件，重启后节流限制依然有效 |
| `runtime_logs` | 控制台日志 | 滚动保留最近 500 条 |

**凭据加密**：`v1:<iv>:<authTag>:<ciphertext>` 自描述格式，AES-256-GCM。
主密钥优先取 `MASTER_KEY` 环境变量，否则首次启动生成 `data/.master.key`（权限 0600）。

---

## 4. 交易所连接层（`src/binance/`）

### 4.1 端点路由（`endpoints.ts`）

**当前只用一条 WebSocket 通道：用户数据流（`/private`，listenKey）。**
行情一律走 REST 轮询（`market/service.ts`），没有接入行情 WebSocket。

> 历史（2026-11-09 清理）：未接线的行情 WebSocket 实现（`BinanceMarketStream`）
> 与它的 `/public` `/market` 流量类别路由表已移除 —— 它们从写出来起就没有生产调用点。
> 如果将来接入行情 WS：路由错误的表现是**握手成功但永远收不到任何数据**，
> 这类静默失败必须靠应用层存活检测抓（见 §4.3）。

### 4.2 REST 传输（`rest.ts`）

- HMAC-SHA256 签名，`signature` 必须**最后**追加，签的是实际传输的那个串。
- **启动时强制时钟同步**（`/fapi/v1/time`）。签名时间戳超出 `recvWindow`
  会被拒（`-1021` 网关层，`-5028` 撮合引擎层，两者都要重同步重试）。
- **权重预算从 `exchangeInfo.rateLimits` 读取**：实盘 2400/min，测试网 6000/min。
  硬编码测试网的值打到实盘会从 429 升级成 IP 封禁。
- **权重预算必须在"请求发出前"被约束，而不只是被读取。** 只读
  `X-MBX-USED-WEIGHT-1M` 是不够的：每一批 `Promise.all`
  （`market/service.ts` 的 30 标的 × 4 周期、`getOiRanking` 的 40 个持仓量历史）
  都在读完同一个**过期**的 header 之后同时放行，75% 的软上限等于不存在，
  唯一的兜底变成币安的 429 —— 而再往上一次 **418 就是 IP 封禁**。
  所以每个请求在发出前先占一个并发槽位（`MAX_IN_FLIGHT_REQUESTS`），
  超过上限的排队等待。宽度受限不损失准确性：同样的请求照样发出，只是被节流。
- **缺 header 的响应不能让客户端停摆。** 有几类响应合法地不带权重 header，
  **429 就是其中之一** —— 而那恰好是计数最高的时候。若只有 header 能清零计数，
  这个高读数会一直留着，之后每个请求都 `sleep(min(remaining, 10s))`，
  交易循环就一步步卡死。`decayWeight()` 按窗口已流逝的比例衰减估计值，
  缺 header 时**只损失精度、不会冻结**；它偏保守（只会高估），
  而精确记账是交易所的事，我们只需要不撞上限。
- 区分错误类别：时间戳错误 → 重同步后重试；限流 → 尊重退避；
  过滤器/标的/保证金错误是确定性的，**不重试**（浪费权重且无意义）。

### 4.3 WebSocket（`ws.ts`）

`ResilientStream` 处理四件真正会让长连接崩掉的事：

1. **静默僵尸连接** —— 按键流记录 `lastMessageAt`，看门狗发现超时即强制重连。
   协议层 `OPEN` 不能证明有数据。
2. **24 小时连接上限** —— 在 23 小时主动轮换，而不是等着被踢（可能正在下单中途）。
3. **退避过早重置** —— 只有**收到真实数据**才重置重试计数；若在握手成功时就重置，
   一个永远收不到数据的错误路由会造成紧密重连风暴。
4. **连接重叠** —— 新连接建立前先彻底拆除旧 socket（带超时），避免事件重复计数。

`listenKey`：创建/续期/关闭三个端点只带 API Key 头、**不签名**；
每 30 分钟续期一次（有效期 60 分钟，留一个完整重试周期）；
收到 `listenKeyExpired` 视为**强制重连 + 状态对账**信号。

**`BinanceUserDataStream` 的每一次重连都必须先拆掉旧的 `ResilientStream`。**
`start()` 以前无条件新建一个对象并覆盖字段，而它可以从三条路径被再次调用
（`keepalive()` 的 `-1125` 分支、`listenKeyExpired` 事件、以及启动本身）。
每条路径都会**孤立**前一个对象：它的 socket 仍然连着（币安照旧推事件）、
它的 10 秒看门狗 interval 仍然在跑、两个副本同时分发同一批 `ORDER_TRADE_UPDATE`。
partition 一次泄漏一个 socket 加一个定时器。现在只有 `createSocket()` /
`stopSocket()` 两个出口，`start()` 与 `restart()` 都先停后建。

**用户数据流在生产中接入了，但只用于告警。** `TraderManager` 会在机器人启动成功后
订阅用户数据流，用于 `MARGIN_CALL` 爆仓预警、订单终态日志、listenKey 失效与重连提示。
它**不下任何交易决策** —— 所有仓位状态仍然由每个周期的 REST 对账推导。
这个刻意的分离意味着：即使 WebSocket 掉线或被错误路由，
机器人的状态也不会静默失真，最多只是通知延迟。
对"必须无人值守运行"的系统来说，这样才能安全地引入一个流式依赖。

### 4.4 订单（`broker.ts`）

这是最需要小心的一个文件。

**条件单必须走 Algo Order API。** `/fapi/v1/order` 对
`STOP_MARKET` / `TAKE_PROFIT_MARKET` / `STOP` / `TAKE_PROFIT` / `TRAILING_STOP_MARKET`
一律返回 `-4120`。搞错的后果不是报错，而是**开完仓止损根本没挂上**。

两种订单的身份空间不同：

| | 普通单 | Algo 单 |
| --- | --- | --- |
| 端点 | `/fapi/v1/order` | `/fapi/v1/algoOrder` |
| ID | `orderId` / `clientOrderId` | `algoId` / `clientAlgoId` |
| 状态 | `status` | `algoStatus` |
| 触发价参数 | —— | `triggerPrice`（响应里才叫 `stopPrice`） |

broker 把两者归一化成统一的 `PlacedOrder`，交易循环因此完全不必分支。
`algoId` 是**逐标的自增**的，只在 (标的, algoId) 组合下唯一。

**撤单必须两边都撤**：`DELETE /fapi/v1/allOpenOrders` **不会**动 Algo 单，
需要额外的 `DELETE /fapi/v1/algoOpenOrders`。
`closePosition=true` 的条件单在手动平仓后依然存活，会朝反方向开出新仓 ——
所以任何手动平仓前先撤该标的的全部挂单。

---

## 5. 策略引擎（`src/strategy/`）

### 5.1 选币（`coins.ts`）

四种模式：`static` / `coinpool` / `oi_top` / `mixed`。

`coinpool` 与 `oi_top` 在本实现中由**币安公开数据**驱动，不依赖付费数据源：
流动性/动量筛选来自全市场 24h ticker，持仓量增长来自 `openInterestHist`。

`mixed` 模式下，被多个来源同时选中的标会**保留全部来源标签**并在提示词里
渲染为 `(coinpool + oi_top — multi-source signal)` —— 多源共振本身就是信号。

**持仓标的永远在候选集内**，即使它已经掉出了所有筛选条件：模型必须能看到并管理它手里的仓位。

### 5.2 提示词（`prompt.ts`）

系统提示词 8 段：角色 / 模式 / **硬约束** / 频率 / 入场标准 / 决策流程 / **输出格式** / 自定义。
其中硬约束段是从 `RiskControlConfig` **动态生成**的，所以控制台里改限制，
模型立刻就能看到新的边界 —— 但真正的执行者始终是风控引擎，不是这段文字。

用户提示词包含：系统状态、BTC 概览、账户、近期成交、当前持仓、候选币全量数据、
（可选）主动买卖流、持仓量排行。

**蜡烛数与渲染点数分离**：指标在完整蜡烛集上计算以满足预热
（MACD(26,9) 需要 35 根才有第一个直方图值，EMA50 需要 50 根），
但只向模型渲染最近 30 个点。默认 `primaryCount` 因此是 **60** 而不是直觉上的 30 ——
用 30 会让 MACD 静默变空。提示词体积与候选数量近似线性，
可通过 `coinPoolLimit` / `selectedTimeframes` / `primaryCount` 调节。

### 5.3 解析（`parser.ts`）

对**结构宽容**、对**语义严格**：格式烂的响应产出的结果是"没有决策"，而不是"畸形订单"。

- 思维链提取：`<reasoning>` → `<decision>` 之前的文本 → JSON 之前的文本 → 全文。
- JSON 提取：`<decision>` 内代码块 → 内裸数组 → 任意代码块 → **括号配平扫描**。
  用 `indexOf(']')` 会在字符串里出现 `]` 时截断。
- 编码修复：中文引号/全角括号/冒号 → ASCII；剥离零宽字符；修尾随逗号。
- 字段别名：`size`/`sl`/`tp`/`conf`/`lev` 等模型常用简写都能识别。
- 校验：action 合法性、标的是否在候选集内、平仓方向是否与持仓一致、
  是否重复开仓。**未知 action 会作为"被拒绝"上报并附理由**，而不是静默丢弃。

### 5.4 五套现役交易模式与 AutoQuant V4.5 机构三引擎架构（`portfolio_quant`）

系统保留 **5 套现役交易模式**（已退役 `ai_team` / `jev` 读库自动归一化为 `strategy`），各模式严格走独立代码路径：

| 模式 | 定位 | 核心代码目录 / 入口 | 是否消耗 LLM |
| --- | --- | --- | :---: |
| `strategy` | 自定义固定策略（用户编排提示词与风控） | `src/strategy/` | 是 |
| `ai_managed` | 智能托管 2.0（AI500 雷达 + 三段式原生工具循环 + 3 档风险） | `src/managed/` + `src/radar/` | 是 |
| `quant` | 纯量化（AI500 v3 确定性规则引擎 + 30s 机械守卫 + 3 档风险） | `src/quant/` + `src/radar/` | 否 |
| `ai_native` | AI 原生实验（15 工具自由循环 + 旁路情报中枢 + 策略手册反思） | `src/ainative/` + `src/trader/aiNativeCycle.ts` | 是 |
| **`portfolio_quant`** | **AutoQuant V4.5 机构三引擎组合量化（主力组合路线，4 档含旗舰 `adaptive`）** | `src/v4/` + `src/trader/portfolioQuantCycle.ts` | **否** |

**V4.5 机构三引擎核心设计**（完整实证与参数表见 [`ADR-0011`](decisions/ADR-0011-autoquant-v45-institutional-3sleeve.md)，初代双引擎见 [`ADR-0010`](decisions/ADR-0010-autoquant-v4-dual-sleeve-portfolio-quant.md)）：

- **统一流动性宇宙 2.0 与跨机缓存（`v4/universe.ts`、`v4/marketDataCache.ts`）**：30 天上市成熟度硬闸门（`onboardDate` 前置 + `>= 180` 根 4h K 线权威校验）、真 7 日中位日均成交额（免疫单日脉冲）、按交易所隔离且对齐 4h 收盘边界的单飞缓存，以及小资金自动跳过超 `45%` 权益的 `minNotional` 与 `K=3/4/5` 自适应宽度。
- **三正交子引擎**：
  1. `v4/carrySleeve.ts`（**Carry 2.0 · 72h**）：3d/7d 多周期资金费持久度得分 + 非对称防崩盘/死猫跳过滤 + 水漫式单腿封顶；
  2. `v4/trendSleeve.ts`（**Trend 2.0 · 24h**）：严格限定 Top-12 主流的连续化 Carver EWMAC + 多周期 Donchian + 20d 波动定仓；
  3. `v4/csmomSleeve.ts`（**CSMOM 5d · 24h**）：Top-45 流动池 5 日零跳过波动率调整跨截面动量（与 Carry/Trend 低相关）+ 迟滞缓冲与水漫式单腿封顶。
- **组合风控与净额调仓（`v4/portfolioRisk.ts`、`v4/rebalancer.ts`、`v4/stateStore.ts`）**：同币多空内部净额轧差 → 因果事前协方差组合控波（20d/5d 合成波动，零首日预热）→ 高水位平滑线性回撤制动 → 观察态市场姿态遥测 → `25%` 死区与波动自适应灾难硬止损（`16%–24%`、`4.0×dailyVol`、安全逐仓杠杆保证强平距 `≥ 1.45×` 止损）；状态 V2 复用 `settings` 表零迁移。
- **档位类型隔离**：`@aq/shared` 维持 3 档 `ManagedRiskProfileId` 专供 `ai_managed` / `quant` / WFO 回测页，独立扩展 4 档 `PortfolioQuantProfileId`（旗舰 `adaptive` + `conservative` / `balanced` / `aggressive`），API 拒绝非 V4 模式提交 `adaptive`。
- **智能执行与纸面资金费守恒（`trader/smartExecution.ts`、`v4/fundingAccrual.ts`）**：常规 V4 调仓 leg 启用同步有界（`≤ 15s`）Post-Only Maker-First（`LIMIT GTX` / Gate `poc`）并在超时后确定性市价兜底，等待期间保留现有灾难止损单消灭裸仓窗口（紧急/反手先平/止损仍 100% 市价）；`v4/fundingAccrual.ts` 0ms 同步汇总活跃持仓未结资金费并在平仓同事务转入已结，确保模拟盘与实盘资金费口径一致、零重复计账。

---

## 6. 风控引擎（`src/risk/engine.ts`）

设计上的核心：**模型提议，运行时裁决**。模型输出被当作不可信输入。

### 审查顺序

共 **14 步**，编号与 `engine.ts` 里的 `/* --- N. --- */` 标记（0–13）一一对应。
注意第 1 步把"权益 > 0"与"有可用价格"合为一条（源码里同属标记 `0. Preconditions`）。

1. 账户权益 > 0，且标的有可用价格（绝不在没有价格的情况下盲目下单）
2. 持仓槽位未满
3. 置信度达标
4. **杠杆钳制**（BTC/ETH 与山寨币分别设限，取模型值与上限的较小值）
5. 止损存在（缺省则按配置的兜底百分比推算）
6. 止盈存在（同上）
7. 保护价位必须在正确一侧（多头止损低于现价等）
8. 盈亏比达标
9. 名义价值上限（按权益倍数）
10. 保证金预算（同时受 `maxMarginUsage` 与可用余额约束，超了就缩减名义价值）
11. 最小下单量（交易所 `MIN_NOTIONAL` 与配置值的较大者）
12. 节流（每轮/每小时开仓次数）
13. 数量可按交易所步长取整（取不到整数手就直接拒绝）
14. 把止损/止盈各自钳到入场价的安全侧（`clampStopLoss` / `clampTakeProfit`）

**同批次内的开仓会互相看到对方的保证金消耗** —— 否则一批里的多个开仓
可以合起来突破账户上限。

**平仓几乎没有限制**（仅最小持仓时间）：减少风险敞口永远是安全方向，
"拒绝平仓"是把小亏变成爆仓的经典方式。

### 兜底钳制的方向性

`clampStopLoss` 与 `clampTakeProfit` 是镜像的两个函数。
把两者合并成一个"把价格钳到入场价安全侧"的函数，会**静默地让每一笔交易的止盈都失效** ——
这个 bug 在开发期被单元测试抓到过一次。

### 回撤守卫与熔断器

- **回撤守卫**：浮盈超过激活阈值后，若从峰值回吐超过设定比例则自动平仓。
  这是机械规则，跑在问模型之前，因为"保护已有利润"恰恰是模型最不可靠的判断。
- **熔断器**：单日已实现亏损上限、总回撤上限（相对权益高水位）。
  只阻止**新开仓**，不平掉已有仓位（那是回撤守卫的职责）。
- **安全模式**：连续失败达到阈值后，在模型恢复前禁止新开仓。

---

## 7. 交易循环（`src/trader/`）

### 周期不重叠

`cycleInFlight` 守卫：跑超时的周期不会被下一个 tick 覆盖执行 ——
那会导致仓位重复计数与订单重复提交。

### 账目对账的成本边界（`reconcileTradeHistory`）

第 3 层保障（从 `/fapi/v1/userTrades` 重建）是**唯一**能补齐"进程未运行时发生的平仓"
的路径，所以它每个周期都要跑。但它原来每个周期都按**全生命周期**跑：每个历史标的
一次 `userTrades(symbol, 500)`，加上把整张 `trades` 表和最多 2000 条 `orders` 读进
内存重建索引 —— 也就是说，一个跑了三个月的机器人，每 15 分钟重新问一遍它三个月前
交易过的每一个标的，而答案只可能对**最近交易过**的那些标的发生变化。
`node:sqlite` 是同步的，这些读取全部发生在交易循环自己的事件循环上。

现在分两档，**区别只在时间窗，不在正确性**：

| 档 | 时间窗 | 何时跑 |
| --- | --- | --- |
| 深对账 | 该机器人创建至今 | `start()`、操作员点「对账」、以及每 24 轮一次 |
| 例行对账 | `RECONCILE_WINDOW_MS`（30 天） | 周期开头 |

深对账**没有取消**：那会让"交易过一次就再没动过"的标的永远无法补录，
而它正是 `+0.6563 那笔完全没被记账` 这个 bug 的来源。例行对账跳过的东西，
都还在下一次深对账的窗口内，所以不会变得永久不可见。
持仓标的永远在范围内，与窗口无关。

`orders.exchangeOrderIds()` 的归属闸门**没有被放宽**：拿不到证明就跳过，
因为"漏记一笔"会在下一轮自己修好，而"凭空记一笔"会永久污染账本
（多个机器人共用一个账户时，这正是发生过的事）。

### 对账（`reconcilePositions`）

仓位可能在我们完全没收到 WebSocket 事件的情况下消失：交易所侧止损/止盈触发，或爆仓。

- **本地有、交易所有** → 继续持有，并**上抬该仓位的浮盈峰值**（回撤守卫要用）。
- **本地有、交易所没有** → 判定平仓原因并记账。判定方式是查
  `openAlgoOrders`：我们的止损/止盈不再挂着、而仓位也没了，说明它触发了。
  这比匹配成交记录可靠 —— 触发的 Algo 单会生成一个我们事先不可能知道的
  `actualOrderId`。
- **交易所有、本地没有** → **收养**。手动开的仓位不能被无视，否则模型会在错误前提下决策。

### 止损挂不上时的处理

开仓后先挂止损并**验证**。若止损挂不上且配置要求必须有止损，
则**立即市价平仓**，并记录一条明确的错误。
一个没有保护的杠杆仓位是最糟糕的状态，宁可立刻退出。

### 生命周期（`manager.ts`）

每个机器人拥有独立的交易所连接、行情缓存与模型客户端 ——
一个机器人的限流压力或某个 LLM 提供商故障不会影响另一个的决策。

启动前预检（preflight）：凭据存在 → 账户可读 → 余额非零 →
API Key 有合约交易权限 → 仓位模式（单向/双向）→ 合约元数据已加载 → 时钟偏移 →
模型端点可达。任何**阻塞性**失败都会拒绝启动并给出明确原因。

服务器重启后会**恢复**之前处于 `running` / `safe_mode` 的机器人，
并且**也会尝试恢复 `error` 的机器人**（带退避，见下）。

**启动失败不是终局。** `startTrader()` 的一次失败（一次 DNS 抖动、一次提供商 5xx、
一次交易所 503）以前会把机器人写成 `error`，而 `resumePersisted()` 只恢复
`running` / `safe_mode` —— 于是它永远停在 error 上，静默地什么都不做，直到有人
注意到控制台并手动点一次启动。而这个状态是**写进数据库**的，也就是说它会挺过
那次本来能治好它的重启。现在：瞬时失败按 5s → 15s → 45s → 90s 退避重试，
预算约 2.5 分钟；**永久性失败不重试**（凭据缺失、无合约权限、余额为 0、
找不到策略/模型 —— 重试改变不了结果，只会把"起不来"这件事推迟几分钟才浮出水面）。
放弃时会写进进程日志、控制台日志、`/api/system` 的 `failedTraders`，
以及 `traders.last_error`（机器人列表直接渲染它）——"放弃"这件事必须是可见的。
机器人构建失败与启动重试共用**同一个**循环，不是两个互相竞争的循环。

**健康检查现在说真话。** `/api/health` 以前无条件返回 `ok: true`，而
`Dockerfile` 与 `deploy/docker-compose.yml` 的 `HEALTHCHECK` 都以它为唯一判据：
一个决策循环挂死、或事件循环被同步 SQLite 堵住的进程，在编排器看来永远健康。
现在它由 `traders.last_cycle_at` 推导每个机器人的决策新鲜度，**运行中且**超过
`max(周期 × 2, 300s)` 未完成一轮就返回 503。阈值取 2 倍的原因：`last_cycle_at`
只在一轮**结束**时写入，1 倍周期必然产生假警报；300 秒是下界，避免冷启动时
编排器在不该重启的时候重启容器。`stopped` / `safe_mode` / `error` / `starting`
**一律不影响状态码** —— 把"被刻意停下"算成"不健康"，会让一个正常的实例在
编排器眼里永远是坏的。

---

## 8. LLM 层（`src/llm/`）

提供商无关。`LLM_PROVIDERS`（`@aq/shared`）描述每个提供商的
base URL、鉴权方式、推荐模型、是否兼容 OpenAI 方言、JSON 模式能力。

已逐个吸收的厂商怪癖：

- **Anthropic**：`system` 是顶层字段而非消息；响应 `content` 是块数组，
  必须只拼接 `type === 'text'` 的块；当前模型拒绝 `temperature`。
- **Gemini**：完全不同的 REST 形状，角色是 `model` 而非 `assistant`，
  结构化输出用全大写 schema 类型。
- **MiniMax**：**在 HTTP 200 里返回错误**（`base_resp`），必须识别并抛出。
- **Kimi**：拒绝 `temperature`/`top_p`/惩罚项。
- **OpenRouter**：严格 schema 的遵守程度取决于上游提供商。

所有提供商统一：指数退避 + **全抖动**（避免共享故障后的重连风暴）、
`AbortSignal.timeout` 超时、只对可重试错误重试、**永不记录 API Key**。

---

## 9. 扩展指引

### 新增交易所

1. 在 `@aq/shared` 的 `ExchangeIdSchema` 加入新 id，并在 `EXCHANGES` 描述。
2. 实现等价于 `src/binance/` 的连接层，满足 broker 的语义契约：
   `getAccountState` / `getPositions` / `setLeverage` / `placeOrder`（返回归一化 `PlacedOrder`）/
   `waitForFill` / `cancelAllOrders` / `getUserTrades` / `getMarkPrice`。
3. 在 `TraderManager.connectionFor` 里按 `exchange` 字段分派。
4. 注意**条件单语义差异**：止损在有些交易所是普通单类型，有些是独立端点。

### 新增 LLM 提供商

若兼容 OpenAI 方言，只需在 `LLM_PROVIDERS` 加一条（`openAiCompatible: true`）。
否则仿照 `src/llm/anthropic.ts` 实现适配器，并导出可测的
`buildBody` / `parseResponse` 纯函数。

### 新增风控规则

在 `RiskEngine.reviewOpen` 里加检查，并在 `Decision.adjustments` 里
写清调整原因 —— **每一次运行时对模型的推翻都必须留下痕迹**，
这是这个产品可被信任的前提。

---

## 10. 测试

```bash
npm test                                     # 全部测试（shared / server / web + 决策流 SSR）
npx tsx --test src/risk/engine.test.ts       # 风控引擎
npx tsx --test src/strategy/parser.test.ts   # 响应解析
npx tsx --test src/market/indicators.test.ts # 技术指标
npx tsx --test src/llm/llm.test.ts           # LLM 各厂商怪癖
npx tsx packages/server/src/scripts/verifyPipeline.ts   # 真实币安数据全链路
```

> 用例数看命令自己打印的 `# tests` —— **不要在文档里写死**（写了必然腐烂）。

指标测试里固化了经典参考值（Wilder RSI、EMA），
风控测试覆盖了每一条限制与钳制方向 —— 这是防止"看起来对但方向反了"这类
静默错误的主要防线。
