# ADR-0007：通用 AI 厂商模型中心（1 ── N）与解除网关预设特权

- **状态**：已采纳并全量完成（第一阶段与第二阶段清理均已上线）
- **日期**：2026-12-08
- **影响面**：`@aq/shared`、`@aq/server`（SQLite `M29`、`configRepos`、`llm/client`、`llm/discovery`、`exchangeModelRoutes`、`manager`、`telegramRich`）、`@aq/web`（`AiModelsSection`、`AiProviderModal`、`ModelCascadePicker`、新建/编辑机器人、策略体检、命令面板）、`scripts/deploy.ps1`

## 背景

1. 随着旧团队多智能体模式彻底下线，系统不再存在与 `magpie` 网关强绑定的业务能力；`magpie` 仅作为普通 OpenAI 兼容模型路由之一使用。
2. 原先 `ai_models` 为扁平的「1 行 = 1 密钥 + 1 URL + 1 模型」设计：同一厂商添加多个模型需要反复填地址与密钥，且新建/编辑机器人与策略体检三处页面存在重复且不一致的下拉逻辑（新建页甚至在下拉时实时触发 `/discover` 与自动建行）。
3. `ai_managed` / `ai_native` 缺省模型与 `scripts/deploy.ps1` 中的密钥/档案同步脚本仍硬编码 `magpie` 特权，导致无 `magpie` 的全新部署体验割裂。

## 决策

### 1. 零重建增量迁移 `M29_AI_PROVIDERS`

- 新增 `ai_providers` 表（`id`、`name`、`preset_id`、`protocol`、`base_url`、`api_key_enc`、`created_at`、`updated_at`），以 **实例** 为主键支持同一模板多账号（如「OpenAI 主号」「OpenAI 备用」「本地 Ollama」「Magpie 网关」）。
- 为 `ai_models` 增量追加可空 `provider_id REFERENCES ai_providers(id) ON DELETE SET NULL` 与 `protocol TEXT`，**严禁重建 `traders` 表**，保留全部 `traders.ai_model_id` 外键与历史账本。
- 服务启动时执行幂等 `backfillAiProviders(vault, { repairDefaultModel: true })`：按 `(protocol, normalizedBaseUrl, 明文密钥 SHA-256 指纹)` 分组，兼容 AES-256-GCM 随机 IV；同时自动修复指向已删除记录的悬空 `default_ai_model_id`。

### 2. 三协议显式分发与通用多选配置

- `LlmProtocol = 'openai' | 'anthropic' | 'gemini'`：`LlmClient` 与 `discoverModels` 均支持显式协议覆写，任意自定义厂商均可选择 `OpenAI 兼容`（默认）、`Anthropic 原生` 或 `Gemini 原生`（保留 `opencode` 按模型名路由特例）。
- 内置厂商清单降级为「快速模板」（一键预填 URL 与推荐协议），不限制添加任意自定义端点。
- 厂商弹窗同时支持 `/models` 实时发现搜索多选 **与** 手动批量输入模型 ID（兼容禁用 `/models` 的中转网关）。

### 3. 安全占用锁与统一两级联动选择器

- `PATCH /api/ai-providers/:id` 与 `DELETE /api/ai-providers/:id` 在单个 SQLite 事务内校验被移除模型是否被任何非 `quant` 机器人引用（含跟随全局默认 ⭐ 的机器人），冲突时返回 HTTP `409` 并列出精确机器人名称；纯量化机器人的外键占位引用在存在其他模型时自动迁移，不误报占用。
- 更新厂商的 API Key / Base URL / 协议时自动同步传播到其下全部子模型，并提示受影响的运行中机器人将在下次重启时生效。
- 抽出共享 `<ModelCascadePicker>`（「① 模型厂商（含已选模型数） → ② 选用模型」），切换厂商自动预选默认或首个模型，统一接入新建机器人、编辑机器人与策略体检弹窗。

### 4. 两阶段平滑去特权

- **第一阶段（本 ADR）**：以 `settings.default_ai_model_id`（全局默认 ⭐ 模型）取代硬编码网关预设作为首要解析源；确认线上 SQLite `ai_models` 已存有可用加密密钥后，彻底移除 `scripts/deploy.ps1` 中的 `magpie` 密钥/版本/档案自动同步逻辑；旧 `teamGateway.ts` / `buildAiManagedModel()` 仅在未设置任何全局默认模型时作为休眠兜底保留。
- **第二阶段（已完成）**：线上基于普通 `Magpie 网关` 厂商记录连续零故障跑完 `35/35` 轮后，已移除休眠的 `teamGateway.ts`、`teamGateway.test.ts`、`useMagpieModel.ts`、`buildAiManagedModel()` 及 `AI_MANAGED_PRESET_MODEL` 硬编码兜底分支，并补齐跟随全局默认 ⭐ 模型时的 `modelInputTokenLimit` 上下文窗口透传。

## 取舍与风险

- **放弃重建 `traders.ai_model_id` 为可空**：避免在有真实资金运行的表上执行 `DROP TABLE traders`；纯量化占位通过事务内自动改绑处理，仅在尝试删除全站最后 1 个厂商时给出清晰提示。
- **保留 `/api/ai-models*` 旧路由**：确保既有自动化测试与脚本零破坏，同时新增 `/api/ai-providers*` 承担主控制台的批量厂商管理与并发 4 测活。
