# ADR-0009：AutoQuant V3 全天候升级 —— 猎手精简、限流安全雷达扩容与 20 bps 滑点 90d 四宇宙 WFO 裁决

- **日期**：2026-12-19
- **状态**：已采纳
- **关联规范**：[`ADR-0006-managed-v2-wfo-concentration-and-convexity.md`](ADR-0006-managed-v2-wfo-concentration-and-convexity.md)

## 背景

在实盘与对照模拟盘并行运行至 2026-12-19 的过程中，暴露出四类工程与交易质量痛点：

1. **核心缺陷与误伤**：
   - `anomalyWake.ts` 观察笔记价格触发分支复用了异动去重集合，同根 15m K 线内可能饿死 `note_price_trigger`；
   - `breakeven.ts` 与 `risk/engine.ts` 滚仓兜底呼吸地板未按风险档位分层（进取档仍受 `1.2×ATR15m` 约束）；
   - `quant/decider.ts` 在高 ATR 或 POC 外推越过 `maxInitialStopPct` 时仍以钳制方式掩盖越界，导致无效占槽；
   - `reentryCooldownMinutes` 未区分盈利止盈与亏损止损，限制了强势真龙盈利后的二次上车。
2. **猎手 Prompt 冗余与慢主流占坑**：旧 `buildManagedSystemPrompt` 约 `5.8k–6.0k` 字符且保留消极观望诱导，`GUARANTEED_CORE_MAJOR_PICKS = 2` 挤占了山寨主浪席位，`distEma20Atr >= 2.2` 对健康早期真突破存在误吓退。
3. **雷达暗马通道与全市场格局缺失**：缺少低权重限流安全的 OI 飙升榜轮询与散户多空比/聪明钱背离识别；缺少综合全市场广度与中位波动率的格局分类器 V2 及候选正交震荡剧本。
4. **回测滑点偏乐观**：既有离线回测未模拟 `STOP_MARKET` 止损不利滑点（`3 bps` 偏乐观），且未对齐现行生产参数（如 `requireMinScoreEvenIfQualified: false`、进取档 `1.0×ATR` 呼吸与 `freeRollBonusSlots`）。

## 决策内容（架构与工程升级）

1. **核心缺陷闭环**：
   - `anomalyWake.ts` 笔记触发分支隔离 `shockBySymbol` 避免同 K 线饿死，`ANOMALY_ENTRY_GLOBAL_COOLDOWN_MS = 5m`、`ANOMALY_ENTRY_SKIP_IF_NEXT_CYCLE_WITHIN_MS = 90s`；
   - `breakeven.ts` 与 `risk/engine.ts` 按档位分层呼吸地板（进取 `1.0×ATR15m` / 稳健·平衡 `1.2×ATR15m`）；
   - `quant/decider.ts` 新增 `stopCapExceeded` 并在越上限时前置 `skip` 释放槽位；
   - `MANAGED_RISK_PROFILES` 新增 `profitReentryCooldownMinutes`（稳健 `120m` / 平衡 `120m` / 进取 `20m`），止损冷却维持 `60m`（进取）/ `120m`（稳健·平衡），`autoTrader.ts` 全路径按平仓结果与时间戳新鲜度分层生效；
   - `ManagedEntryGuardContext` 支持可选 `playbook: 'trend' | 'sweep_reversion'`，保持 `'trend'`/缺省语义 100% 不变。
2. **猎手 Prompt 极速瘦身（约 `-63%`）**：
   - `buildManagedSystemPrompt` 精简至约 `2.16k–2.21k` 字符；移除消极观望诱导，保留全部 `ADR-0006` 物理安全硬底线；
   - 移除慢主流保底占坑（`GUARANTEED_CORE_MAJOR_PICKS = 0`、`TOP_RADAR_PICKS = 4`），常规默认展开上限收敛、K 线默认 `{ 4h: 16, 15m: 24, 1m: 20 }`；
   - 新增 `isEarlyBreakoutExempt` 豁免早期健康真突破 `[⚠贴边极值]` 与 `[急拉过伸]`，过伸门槛由 `2.2` 上调至 `3.5×ATR`；
   - 非阻断式注入 `marketRegimeV2Summary` 与 `intelHub` 1 行宏观摘要 `intelSummary`（无内容时 0 字符噪音，不影响 `stablePrompt` 缓存前缀）。
3. **限流安全雷达与格局感知**：
   - 新建 `oiSurge.ts`：严格**仅**轮询低权重 `/fapi/v1/openInterest?symbol=...`（严禁调用高权重 `openInterestHist`），硬限速 `≤ 25 weight/min`，有界内存 `≤ 120×32`，进程级非阻塞 Fail-Open 启动/停止；
   - `derivativesFlow.ts` 接入 `/futures/data/globalLongShortAccountRatio`（14m TTL / `fetchGuarded` / Fail-Open）及 `classifySmartMoneyDivergence`、`getTopLiquidationSymbols`；
   - `eventGate.ts` 新增纯函数 `classifyMarketRegimeV2`（保留 `classifyBtcMacroRegime` 向后兼容）；`sweepReversion.ts` 新增零前视对称箱体扫损回收检测器；
   - `managedReplay.ts` 与 `wfoService.ts` 完整对齐生产参数、新增 `REALISTIC_STOP_SLIPPAGE_BPS = 20`（仅作用于 `STOP_MARKET` 类出场），并正式接入 `useRegimeV2` 与 `enableSweepReversion` 实验开关；`tradeQuality.ts` 扩展 `bySideAndTier` 与 `byPlaybookCounterfactual` 全样本诊断口径。

## 90d 四宇宙 5 折 OOS + `12-08~12-19` 震荡周 WFO 实测裁决

### 实验口径
- **数据集**：40 币种 Binance Futures 公开 15m / 4h K 线与真实 8h 资金费（`2026-09-13T18:15Z ~ 2026-12-19T08:00Z`，前 `6.57d` 为因果预热前缀，评估跨度整整 `90.0d` 切为 5 折 × 18d，每折独立 `$100` 起步）。
- **独立震荡周**：`2026-12-08T00:00Z ~ 2026-12-19T08:00Z`（11.3d，含完整因果预热前缀）。
- **四个正交宇宙**：
  - `SetA_12`：官方经典混合 12 币（主流 + 头部山寨）；
  - `SetB_12`：官方独立山寨对照 12 币；
  - `Full_23`：`SetA_12 ∪ SetB_12`（23 币核心综合池）；
  - `SetC_18`：`BTCUSDT` + 其余 17 个近月高波/实盘新币（与 `Full_23` 非 BTC 零重叠）。
- **成本与滑点**：进取档现行基准（`riskPerTrade=3.5%`, `maxPositions=2`, `freeRollBonusSlots=1`, `minStop=1.0% / 1.6×ATR`, `breakeven=1.5R`, `trail=2.5R`, `timeStop=24h`, `CPPI=ON`, `makerTakeProfit=ON`, `simulateLiquidation=ON`），往返手续费 `10 bps`，常规滑点 `3 bps`，**`STOP_MARKET` 止损不利滑点 `20 bps`**（`REALISTIC_STOP_SLIPPAGE_BPS = 20`）。

### 实测汇总表

> `sumRet` 为 5 折各 `$100` 独立起算收益率之和；`PF` 为 5 折汇总净盈亏比；`DD` 为单折最大盯市回撤；`chop` 为 `12-08~12-19` 震荡周独立收益率；`swp` 为 `sweep_reversion` 剧本独立成交笔数与净盈亏（美元）。

| 变体 | 说明 | PosUni | PosFolds | AvgSumRet | AvgPF | WorstFoldDD | AvgChop | SetA_12 | SetB_12 | Full_23 | SetC_18 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`sl45_cd60`** | `SL≤4.5%`, `cd=60m(4b)` 基线 | 0/4 | 6/20 | -33.67% | 0.933 | 48.9% | **-23.30%** | -34.7% (3/5) | -57.7% (1/5) | **-27.9%** (1/5) | -14.3% (1/5) |
| `sl55_cd60` | `SL≤5.5%`, `cd=60m(4b)` | 1/4 | 7/20 | -29.22% | 0.918 | 49.0% | -25.20% | -46.3% (3/5) | -107.9% (0/5) | -43.3% (2/5) | +80.6%* (2/5) |
| `sl60_cd60` | `SL≤6.0%`, `cd=60m(4b)` | 1/4 | 5/20 | -40.04% | 0.896 | 49.0% | -27.11% | -52.8% (2/5) | -122.1% (0/5) | -48.6% (1/5) | +63.3%* (2/5) |
| **`sl45_pcd15`** | `SL≤4.5%`, 盈利冷却 `15m(1b)` / 止损 `60m` | 0/4 | 6/20 | **-27.20%** | **0.945** | 48.9% | **-23.30%** | -26.6% (3/5) | **-54.1%** (1/5) | -28.1% (1/5) | **-0.1%** (1/5) |
| `sl45_pcd30` | `SL≤4.5%`, 盈利冷却 `30m(2b)` / 止损 `60m` | 0/4 | 6/20 | -27.87% | 0.943 | 48.9% | **-23.30%** | **-25.3%** (3/5) | -57.7% (1/5) | -28.1% (1/5) | -0.4% (1/5) |
| `sl60_pcd15` | `SL≤6.0%`, 盈利冷却 `15m(1b)` / 止损 `60m` | 1/4 | 6/20 | -28.09% | 0.912 | 49.0% | -27.11% | -43.3% (2/5) | -122.1% (0/5) | -48.6% (1/5) | +101.7%* (3/5) |
| `sl45_sweep` | `SL≤4.5%` + `Sweep` 开启 | 0/4 | 4/20 | -69.98% | 0.880 | 49.5% | -32.63% | -80.9% (2/5) | -108.2% (1/5) | -49.9% (0/5) | -40.8% (1/5) |
| `sl45_regv2` | `SL≤4.5%` + `RegimeV2` 门控开启 | **2/4** | **8/20** | **-13.46%** | **0.969** | **48.1%** | -24.39% | **+2.2%** (3/5) | **-40.4%** (1/5) | -29.5% (2/5) | **+13.8%** (2/5) |
| `sl45_v2_swp` | `SL≤4.5%` + `RegimeV2` + `Sweep` | 0/4 | 10/20 | -23.70% | 0.957 | **48.0%** | -26.89% | -14.9% (3/5) | -52.1% (2/5) | -10.2% (3/5) | -17.6% (2/5) |

*\*注：`sl55_cd60` / `sl60_cd60` / `sl60_pcd15` 在 `SetC_18` 上的正值主要来自单折尾部尖峰（F5 `+115.6%` / `+87.4%`），其余 3 个宇宙全面大幅退化（`SetB_12` 由 `-57.7%` 崩塌至 `-107.9%` / `-122.1%`）。*

### `sweep_reversion` 独立贡献明细（严禁带病上线）

| 变体 | SetA_12（90d / 震荡周） | SetB_12（90d / 震荡周） | Full_23（90d / 震荡周） | SetC_18（90d / 震荡周） | 四宇宙合计 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `sl45_sweep` | 44 笔 / `-$47.7`（震荡 `-$15.4`） | 57 笔 / `-$5.4`（震荡 `-$12.3`） | 77 笔 / `-$13.4`（震荡 `+$19.2`） | 53 笔 / `-$60.7`（震荡 `-$26.8`） | `-$127.2` |
| `sl45_v2_swp` | 48 笔 / `-$44.5`（震荡 `-$7.7`） | 88 笔 / `-$3.6`（震荡 `-$5.4`） | 76 笔 / `-$30.8`（震荡 `+$3.6`） | 82 笔 / `-$119.3`（震荡 `-$32.2`） | `-$198.2` |

### 最终参数裁决（代码默认 1:1 锁定）

1. **进取档 `maxInitialStopPct` → 锁定 `4.5%`（不变）**：放宽至 `5.5%` 或 `6.0%` 均显著拉低 `AvgPF`（`0.933 → 0.918 → 0.896`）、恶化震荡周（`-23.30% → -25.20% → -27.11%`）并使 `SetB_12` 净值腰斩翻倍亏损，故严守 `4.5%`（严禁超过 `ADR-0006` 的 `6.0%` 硬顶）。
2. **盈利平仓分层再入冷却 `profitReentryCooldownMinutes` → 锁定进取档 `20m`（稳健·平衡维持 `120m`，止损冷却维持进取 `60m` / 稳健·平衡 `120m`）**：在 `15m–30m` 区间呈平滑正增益高原（`sl45_pcd15`: `+6.47pp` AvgSumRet、`AvgPF +0.012`、`sl45_pcd30`: `+5.80pp`、`sl60_pcd15`: `+11.95pp`），且震荡周与最大回撤零退化。`buildProductionQuantReplayProfile` 缺省值与 `MANAGED_RISK_PROFILES` 1:1 对齐。
3. **`enableSweepReversion` → 锁定默认 `false`**：在 4/4 宇宙及震荡周均呈显著负期望（单剧本合计 `-$127.2` / 搭配 V2 `-$198.2`），严禁推向实盘/默认量化链路；保留代码模块供后续重新建模与独立 OOS 验证。
4. **`useRegimeV2` 硬门控 → 暂保持默认 `false`（Prompt 摘要 `marketRegimeV2Summary` 非阻断式上线）**：单独启用 `useRegimeV2` 展现出极强潜力（`AvgSumRet -33.67% → -13.46%`、`+20.21pp`、`PosUni 0/4 → 2/4`、四宇宙手续费全线下降），但因 `Full_23` 微退 `-1.6pp` 与震荡周均值微退 `-1.09pp`，未完全满足「4/4 宇宙胜出或震荡周显著改善且趋势折不退化」的硬放行门槛，故量化/回测默认保持 `false`，后续单列专题优化 `dead_chop` 与 `riskScale` 阈值。

## 重要风险发现（后续研究优先级最高）

本次引入真实 **`20 bps` `STOP_MARKET` 止损不利滑点**后暴露出关键事实：此前按 `3 bps` 乐观滑点评估为全正的**进取档**参数（`3.5%` 风险、`1.0×ATR` 呼吸、`freeRollBonusSlots=1`），在 `20 bps` 真实止损滑点下四宇宙均值降至 `-33.67%`（`AvgPF = 0.933`）。遵循 `AGENTS.md` 与 `ADR-0006` 纪律，本轮不凭单次实验擅自篡改 `aggressive.riskPerTradePercent` 或稳健/平衡档默认值，但建议后续优先开展 **20 bps 滑点口径下的三档（`conservative` / `balanced` / `aggressive`）与 `useRegimeV2` 联合帕累托重校**。

## 影响与权衡

- **收益**：修复观察笔记饿死与止损越界占槽、释放猎手 Prompt 冗余（`-63%`）并移除慢主流占坑、上线零限流风险的 OI 飙升与散户聪明钱背离感知，同时以客观 20 bps 滑点 WFO 成功拦截负期望 `sweepReversion` 流入实盘。
- **权衡**：`useRegimeV2` 虽提升 `+20.21pp` 均值仍按纪律暂不默认硬门控，避免未达 4/4 标准即改变实盘风控行为；`sweepReversion` 维持实验关闭态等待下一轮重塑。
