import { createHash } from 'node:crypto';
import type {
  AiModelConfig,
  AiProviderConfig,
  AiProviderModelUsage,
  ExchangeAccount,
  ExchangeId,
  LlmProtocol,
  LlmProviderId,
  StrategyConfig,
  StrategyRecord,
  Trader,
  TraderMode,
  TraderStatus,
  User,
} from '@aq/shared';
import {
  LLM_PROVIDERS,
  StrategyConfigSchema,
  isPortfolioAiAssistEnabled,
  isSniperAiConfirmEnabled,
  normalizeLlmProtocol,
  normalizeTraderMode,
  providerDefaults,
  traderUsesLlm,
} from '@aq/shared';
import { getDb } from '../db/index.js';
import { createLogger } from '../logger.js';

const log = createLogger('store');
const now = (): string => new Date().toISOString();

/* -------------------------------------------------------------------------- */
/*  Users                                                                      */
/* -------------------------------------------------------------------------- */

/** 在单个 SQLite 事务内原子执行多步写账，供业务层使用而不直接依赖 `db/`（§5.4）。 */
export function runInTransaction<T>(fn: () => T): T {
  return getDb().transaction(fn);
}

interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  role: string;
  created_at: string;
  credentials_changed_at: string;
}

export const users = {
  count(): number {
    return getDb().count('SELECT COUNT(*) AS n FROM users');
  },

  findByUsername(username: string): (User & { passwordHash: string }) | undefined {
    const row = getDb().get<UserRow>('SELECT * FROM users WHERE username = ?', username);
    if (!row) return undefined;
    return {
      id: row.id,
      username: row.username,
      role: row.role === 'owner' ? 'owner' : 'user',
      createdAt: row.created_at,
      passwordHash: row.password_hash,
    };
  },

  findById(id: number): User | undefined {
    const row = getDb().get<UserRow>('SELECT * FROM users WHERE id = ?', id);
    if (!row) return undefined;
    return {
      id: row.id,
      username: row.username,
      role: row.role === 'owner' ? 'owner' : 'user',
      createdAt: row.created_at,
    };
  },

  create(username: string, passwordHash: string, role: 'owner' | 'user'): User {
    const { lastInsertRowid } = getDb().run(
      'INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)',
      username,
      passwordHash,
      role,
      now(),
    );
    log.info(`created ${role} account "${username}"`);
    return { id: lastInsertRowid, username, role, createdAt: now() };
  },

  updatePassword(id: number, passwordHash: string): void {
    getDb().run('UPDATE users SET password_hash = ? WHERE id = ?', passwordHash, id);
  },

  /**
   * 改用户名。
   *
   * 调用方必须**先**自行检查新用户名未被占用。数据库上的 UNIQUE 约束虽然也会拦住，
   * 但抛出来的是一条 SQLite 错误，没法直接展示给用户。
   */
  updateUsername(id: number, username: string): void {
    getDb().run('UPDATE users SET username = ? WHERE id = ?', username, id);
    log.info(`账户 #${id} 已改名为「${username}」`);
  },

  /** 所有管理员账号，按创建时间升序。用于密码重置时找到要改的那个账号。 */
  listOwners(): User[] {
    return getDb()
      .all<UserRow>("SELECT * FROM users WHERE role = 'owner' ORDER BY id")
      .map((row) => ({
        id: row.id,
        username: row.username,
        role: row.role === 'owner' ? 'owner' : 'user',
        createdAt: row.created_at,
      }));
  },

  /**
   * 该账户最后一次修改凭据的时间（epoch 毫秒），从未改过则为 `null`。
   *
   * 供 JWT 撤销使用：签发令牌时把这个值写进载荷，校验时与它等值比较，
   * 不等即说明令牌是在凭据变更之前签发的，必须拒绝。见 `api/auth.ts`。
   */
  credentialsChangedAt(id: number): number | null {
    const row = getDb().get<{ credentials_changed_at: string }>(
      'SELECT credentials_changed_at FROM users WHERE id = ?',
      id,
    );
    const raw = row?.credentials_changed_at;
    if (!raw) return null;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  },

  /**
   * 记录一次凭据变更，作废该账户此前签发的全部令牌。
   *
   * 调用点必须在**重新签发**令牌之前调用它，否则新令牌会带着旧的时间戳，
   * 一签发就是失效的（用户会被立刻踢回登录页，且看不出原因）。
   */
  markCredentialsChanged(id: number): number {
    const timestamp = now();
    getDb().run('UPDATE users SET credentials_changed_at = ? WHERE id = ?', timestamp, id);
    log.info(`账户 #${id} 的凭据已变更 —— 之前签发的所有登录会话已作废`);
    return Date.parse(timestamp);
  },
};

/* -------------------------------------------------------------------------- */
/*  Exchange accounts                                                          */
/* -------------------------------------------------------------------------- */

interface ExchangeRow {
  id: number;
  exchange: string;
  label: string;
  api_key: string;
  api_secret_enc: string;
  passphrase_enc: string;
  testnet: number;
  can_trade: number;
  created_at: string;
  updated_at: string;
}

function toExchangeAccount(row: ExchangeRow): ExchangeAccount {
  return {
    id: row.id,
    exchange: row.exchange as ExchangeId,
    label: row.label,
    apiKey: row.api_key,
    hasSecret: row.api_secret_enc.length > 0,
    testnet: row.testnet === 1,
    canTrade: row.can_trade === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const exchanges = {
  list(): ExchangeAccount[] {
    return getDb().all<ExchangeRow>('SELECT * FROM exchange_accounts ORDER BY id').map(toExchangeAccount);
  },

  get(id: number): ExchangeAccount | undefined {
    const row = getDb().get<ExchangeRow>('SELECT * FROM exchange_accounts WHERE id = ?', id);
    return row ? toExchangeAccount(row) : undefined;
  },

  /** Full row including the encrypted secret — server-internal use only. */
  getWithSecret(id: number): ExchangeRow | undefined {
    return getDb().get<ExchangeRow>('SELECT * FROM exchange_accounts WHERE id = ?', id);
  },

  create(input: {
    exchange: ExchangeId;
    label: string;
    apiKey: string;
    apiSecretEnc: string;
    testnet: boolean;
    canTrade: boolean;
  }): ExchangeAccount {
    const ts = now();
    const { lastInsertRowid } = getDb().run(
      `INSERT INTO exchange_accounts (exchange, label, api_key, api_secret_enc, passphrase_enc, testnet, can_trade, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)`,
      input.exchange,
      input.label,
      input.apiKey,
      input.apiSecretEnc,
      input.testnet,
      input.canTrade,
      ts,
      ts,
    );
    return this.get(lastInsertRowid) as ExchangeAccount;
  },

  update(
    id: number,
    input: Partial<{ label: string; apiKey: string; apiSecretEnc: string; testnet: boolean; canTrade: boolean }>,
  ): void {
    const current = this.getWithSecret(id);
    if (!current) return;
    getDb().run(
      `UPDATE exchange_accounts
         SET label = ?, api_key = ?, api_secret_enc = ?, testnet = ?, can_trade = ?, updated_at = ?
       WHERE id = ?`,
      input.label ?? current.label,
      input.apiKey ?? current.api_key,
      input.apiSecretEnc ?? current.api_secret_enc,
      (input.testnet ?? current.testnet === 1) ? 1 : 0,
      (input.canTrade ?? current.can_trade === 1) ? 1 : 0,
      now(),
      id,
    );
  },

  remove(id: number): void {
    getDb().run('DELETE FROM exchange_accounts WHERE id = ?', id);
  },

  /**
   * 有多少个机器人**真的在靠这个凭据交易**（删除前的安全检查）。
   *
   * ## ⚠️ 只数「正在运行」的机器人 —— 已停止的不算（2026-10-23 用户实测）
   *
   * ## 症状
   *
   * 用户在「交易所」页面点删除，界面报：
   * ```
   *   ⚠️ 该凭据正被 3 个机器人使用，请先删除或改派它们。
   * ```
   * 而那 3 个机器人**全部是 stopped 状态**，其中两个是几个月前建的测试机器人。
   * ⇒ **一个没人用的凭据删不掉**，而唯一的"解法"是先去把那 3 个机器人删了 ——
   * 用户想删的是凭据，不是机器人。
   *
   * ## 为什么判据是 `status = 'running'`
   *
   * 一个停止的机器人**不会发起任何下单、查余额、对账** —— 它对这个凭据
   * 没有任何实际占用。真正危险的是"删凭据时还有个机器人正在用它下单"，
   * 那种情况必须挡住（否则正在跑的仓位会失去管理）。
   *
   * `status` 是**本地就能确定**的事实，不引入额外失败点（对比"去查交易所
   * 有没有持仓"—— 那要多一次网络往返，且账户本身可能就在故障中）。
   *
   * ⚠️ 与 `strategies.usageCount` 的修法同一条纪律（见那里 2026-10-19 那段）：
   * **把"没人用的东西删不掉"当成一个 BUG 来修，而不是让用户去清理垃圾数据。**
   */
  usageCount(id: number): number {
    return getDb().count(
      "SELECT COUNT(*) AS n FROM traders WHERE exchange_account_id = ? AND status = 'running'",
      id,
    );
  },

  /**
   * 把某个凭据从所有机器人上解绑（`exchange_account_id` 置 NULL）。
   *
   * ## 为什么删除凭据时必须解绑（2026-10-23）
   *
   * 停止的机器人仍然记着 `exchange_account_id`。直接 `DELETE` 那个凭据会让
   * 它们指向一个**不存在的账户 id** —— 下次有人启动它们时，报错会是
   * "找不到账户"（一个不明所以的失败），而不是"你需要先选一个账户"。
   *
   * ⇒ 删凭据时顺手把引用置空，让那些机器人的状态是**明确的「没有账户」**。
   * 界面上的"未配置"比"指向一个幽灵 id"诚实得多。
   *
   * @returns 被解绑的机器人数量
   */
  detachAll(id: number): number {
    const result = getDb().run(
      'UPDATE traders SET exchange_account_id = NULL, updated_at = ? WHERE exchange_account_id = ?',
      now(),
      id,
    );
    return Number(result.changes ?? 0);
  },
};

/* -------------------------------------------------------------------------- */
/*  AI providers (1 ── N AI models)                                            */
/* -------------------------------------------------------------------------- */

export interface AiProviderRow {
  id: number;
  name: string;
  preset_id: string;
  protocol: string;
  base_url: string;
  api_key_enc: string;
  created_at: string;
  updated_at: string;
}

export interface AiProviderModelDraft {
  id: string;
  label?: string;
  inputTokenLimit?: number;
}

/** Raised when attempting to uncheck or remove an AI model occupied by active/configured traders. */
export class ModelInUseError extends Error {
  readonly modelIds: string[];
  readonly traders: AiProviderModelUsage[];

  constructor(message: string, modelIds: string[], occupyingTraders: AiProviderModelUsage[]) {
    super(message);
    this.name = 'ModelInUseError';
    this.modelIds = modelIds;
    this.traders = occupyingTraders;
  }
}

function normalizeBaseUrlKey(raw: string): string {
  return raw.trim().replace(/\/+$/, '').toLowerCase();
}

function shortModelLabel(modelId: string): string {
  const trimmed = modelId.trim();
  const slash = trimmed.lastIndexOf('/');
  return slash > 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

function readSettingRaw(key: string): string | undefined {
  const row = getDb().get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
  return row?.value;
}

function writeSettingRaw(key: string, value: string): void {
  getDb().run(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    key,
    value,
  );
}

function toAiProvider(row: AiProviderRow): AiProviderConfig {
  const presetId = (LLM_PROVIDERS.some((p) => p.id === row.preset_id) ? row.preset_id : 'custom') as LlmProviderId;
  return {
    id: row.id,
    name: row.name,
    presetId,
    protocol: normalizeLlmProtocol(row.protocol, presetId),
    baseUrl: row.base_url,
    apiKeyMasked: '',
    hasKey: row.api_key_enc.length > 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 解析当前显式设置的全局默认 AI 模型（`settings.default_ai_model_id`）。
 *
 * 未设置或指向已删除记录时返回 `undefined`（调用方按需回落）。
 */
export function resolveExplicitDefaultAiModel(): AiModelConfig | undefined {
  const raw = readSettingRaw('default_ai_model_id')?.trim() ?? '';
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) return undefined;
  return aiModels.get(parsed);
}

function defaultModelSettingId(): number | null {
  return resolveExplicitDefaultAiModel()?.id ?? null;
}

function dedupeModelDrafts(items: readonly AiProviderModelDraft[]): AiProviderModelDraft[] {
  const seen = new Map<string, AiProviderModelDraft>();
  for (const item of items) {
    const id = item.id.trim();
    if (!id) continue;
    if (!seen.has(id)) {
      seen.set(id, {
        id,
        ...(item.label?.trim() ? { label: item.label.trim() } : {}),
        ...(typeof item.inputTokenLimit === 'number' && item.inputTokenLimit > 0
          ? { inputTokenLimit: Math.round(item.inputTokenLimit) }
          : {}),
      });
    }
  }
  return [...seen.values()];
}

function hasPortfolioAiAssistRaw(agentConfigJson: string | null | undefined): boolean {
  if (!agentConfigJson) return false;
  try {
    const parsed = StrategyConfigSchema.safeParse(JSON.parse(agentConfigJson));
    return parsed.success && isPortfolioAiAssistEnabled(parsed.data);
  } catch {
    return false;
  }
}

function hasSniperAiConfirmRaw(agentConfigJson: string | null | undefined): boolean {
  if (!agentConfigJson) return false;
  try {
    const parsed = StrategyConfigSchema.safeParse(JSON.parse(agentConfigJson));
    return parsed.success && isSniperAiConfirmEnabled(parsed.data);
  } catch {
    return false;
  }
}

function buildUsageMap(runningIds?: ReadonlySet<number>): Map<number, AiProviderModelUsage[]> {
  const map = new Map<number, AiProviderModelUsage[]>();
  const defaultId = defaultModelSettingId();
  const rows = getDb().all<{
    id: number;
    name: string;
    mode: string;
    dry_run: number;
    status: string;
    ai_model_id: number;
    agent_config_json: string | null;
  }>('SELECT id, name, mode, dry_run, status, ai_model_id, agent_config_json FROM traders ORDER BY id');

  const settingRows = getDb().all<{ key: string; value: string }>(
    "SELECT key, value FROM settings WHERE key LIKE 'ai_managed_use_custom_model:%' OR key LIKE 'ai_native_use_preset_model:%'",
  );
  const settingMap = new Map(settingRows.map((r) => [r.key, r.value]));

  const push = (modelId: number, usage: AiProviderModelUsage): void => {
    const list = map.get(modelId) ?? [];
    if (!list.some((u) => u.id === usage.id)) {
      list.push(usage);
      map.set(modelId, list);
    }
  };

  for (const row of rows) {
    const mode = normalizeTraderMode(row.mode);
    const portfolioAiAssistEnabled =
      mode === 'portfolio_quant' ? hasPortfolioAiAssistRaw(row.agent_config_json) : false;
    const sniperAiConfirmEnabled =
      mode === 'momentum_sniper' ? hasSniperAiConfirmRaw(row.agent_config_json) : false;
    // 零 LLM 模式（`quant`、未开 AI 的 `portfolio_quant` / `momentum_sniper`）数据库列仅为外键占位，不算真正占用。
    if (!traderUsesLlm(mode, { portfolioAiAssistEnabled, sniperAiConfirmEnabled })) continue;
    const usage: AiProviderModelUsage = {
      id: row.id,
      name: row.name,
      dryRun: row.dry_run === 1,
      isRunning: runningIds ? runningIds.has(row.id) : row.status === 'running',
      mode,
    };
    push(row.ai_model_id, usage);
    const followsDefault =
      (mode === 'ai_managed' && settingMap.get(`ai_managed_use_custom_model:${row.id}`) !== '1') ||
      (mode === 'ai_native' && settingMap.get(`ai_native_use_preset_model:${row.id}`) === '1');
    if (followsDefault && defaultId !== null) {
      push(defaultId, usage);
    }
  }
  return map;
}

function formatOccupyingNames(list: readonly AiProviderModelUsage[]): string {
  const names = [...new Set(list.map((t) => `「${t.name}」`))];
  return names.join('、');
}

function reassignQuantPlaceholdersFor(removedModelIds: readonly number[], fallbackModelId: number): void {
  if (removedModelIds.length === 0) return;
  const ts = now();
  for (const oldId of removedModelIds) {
    getDb().run(
      "UPDATE traders SET ai_model_id = ?, updated_at = ? WHERE ai_model_id = ? AND mode = 'quant'",
      fallbackModelId,
      ts,
      oldId,
    );
    const v4Rows = getDb().all<{ id: number; agent_config_json: string | null }>(
      "SELECT id, agent_config_json FROM traders WHERE ai_model_id = ? AND mode = 'portfolio_quant'",
      oldId,
    );
    for (const r of v4Rows) {
      if (hasPortfolioAiAssistRaw(r.agent_config_json)) continue;
      getDb().run(
        'UPDATE traders SET ai_model_id = ?, updated_at = ? WHERE id = ?',
        fallbackModelId,
        ts,
        r.id,
      );
    }
    const sniperRows = getDb().all<{ id: number; agent_config_json: string | null }>(
      "SELECT id, agent_config_json FROM traders WHERE ai_model_id = ? AND mode = 'momentum_sniper'",
      oldId,
    );
    for (const r of sniperRows) {
      if (hasSniperAiConfirmRaw(r.agent_config_json)) continue;
      getDb().run(
        'UPDATE traders SET ai_model_id = ?, updated_at = ? WHERE id = ?',
        fallbackModelId,
        ts,
        r.id,
      );
    }
  }
}

function syncDefaultAfterModelRemoval(removedIds: ReadonlySet<number>, preferredFallback?: number): void {
  const raw = readSettingRaw('default_ai_model_id')?.trim() ?? '';
  if (!raw) return;
  const current = Number(raw);
  if (!Number.isInteger(current) || !removedIds.has(current)) return;
  if (preferredFallback !== undefined && !removedIds.has(preferredFallback)) {
    writeSettingRaw('default_ai_model_id', String(preferredFallback));
    return;
  }
  const next = getDb().get<{ id: number }>('SELECT id FROM ai_models ORDER BY id LIMIT 1');
  writeSettingRaw('default_ai_model_id', next ? String(next.id) : '');
}

function inferProviderDisplayName(
  rows: readonly AiModelRow[],
  presetId: LlmProviderId,
  baseUrl: string,
  takenNames: Set<string>,
): string {
  let base = '';
  const norm = normalizeBaseUrlKey(baseUrl);
  if (/^https?:\/\/(127\.0\.0\.1|localhost):3425(\/|$)/i.test(norm)) {
    base = 'Magpie 网关';
  } else if (presetId !== 'custom') {
    const desc = LLM_PROVIDERS.find((p) => p.id === presetId);
    if (rows.length === 1 && rows[0]!.label.trim() && rows[0]!.label.trim() !== rows[0]!.model.trim()) {
      base = rows[0]!.label.trim();
    } else {
      base = desc?.label ?? presetId;
    }
  } else if (rows.length === 1 && rows[0]!.label.trim()) {
    base = rows[0]!.label.trim();
  } else {
    try {
      const host = new URL(baseUrl).host;
      base = host || rows[0]?.label.trim() || '自定义厂商';
    } catch {
      base = rows[0]?.label.trim() || '自定义厂商';
    }
  }
  let candidate = base;
  let seq = 2;
  while (takenNames.has(candidate.toLowerCase())) {
    candidate = `${base} ${seq}`;
    seq += 1;
  }
  takenNames.add(candidate.toLowerCase());
  return candidate;
}

function keyFingerprintFor(
  apiKeyEnc: string,
  decryptOptional: (raw: string) => string,
): string {
  if (!apiKeyEnc) return 'empty';
  try {
    const plain = decryptOptional(apiKeyEnc);
    if (!plain) return 'empty';
    return `sha:${createHash('sha256').update(plain).digest('hex').slice(0, 16)}`;
  } catch {
    return `raw:${createHash('sha256').update(apiKeyEnc).digest('hex').slice(0, 16)}`;
  }
}

/**
 * 将尚未归属厂商（`provider_id IS NULL`）的历史 `ai_models` 幂等归并到 `ai_providers` 实例。
 *
 * 按 `(protocol, normalizedBaseUrl, 明文密钥 SHA-256 指纹)` 分组，因此即使 AES-GCM
 * 随机 IV 使密文不同，共用同一 API Key 与端点的模型仍自动合并为 1 个厂商卡片；
 * 不同密钥则自动拆成独立厂商实例，绝不互相覆盖。
 */
export function backfillAiProviders(
  vault: { decryptOptional(raw: string): string },
  options: { repairDefaultModel?: boolean } = {},
): { createdProviders: number; attachedModels: number; repairedDefaultModelId: number | null } {
  return runInTransaction(() => {
    const ungrouped = getDb().all<AiModelRow>(
      'SELECT * FROM ai_models WHERE provider_id IS NULL ORDER BY id',
    );
    let createdProviders = 0;
    let attachedModels = 0;

    if (ungrouped.length > 0) {
      const existingProviders = getDb().all<AiProviderRow>('SELECT * FROM ai_providers ORDER BY id');
      const takenNames = new Set(existingProviders.map((p) => p.name.trim().toLowerCase()));
      const existingByKey = new Map<string, AiProviderRow>();
      for (const p of existingProviders) {
        const proto = normalizeLlmProtocol(p.protocol, p.preset_id);
        const fp = keyFingerprintFor(p.api_key_enc, (raw) => vault.decryptOptional(raw));
        const gk = `${proto}|${normalizeBaseUrlKey(p.base_url)}|${fp}`;
        if (!existingByKey.has(gk)) existingByKey.set(gk, p);
      }

      const groups = new Map<
        string,
        { protocol: LlmProtocol; baseUrl: string; presetId: LlmProviderId; apiKeyEnc: string; rows: AiModelRow[] }
      >();
      for (const row of ungrouped) {
        const presetId = (
          LLM_PROVIDERS.some((p) => p.id === row.provider) ? row.provider : 'custom'
        ) as LlmProviderId;
        const protocol = normalizeLlmProtocol(row.protocol, presetId);
        const baseUrl = (row.base_url || LLM_PROVIDERS.find((p) => p.id === presetId)?.baseUrl || '').trim();
        const fp = keyFingerprintFor(row.api_key_enc, (raw) => vault.decryptOptional(raw));
        const gk = `${protocol}|${normalizeBaseUrlKey(baseUrl)}|${fp}`;
        const existingGroup = groups.get(gk);
        if (existingGroup) {
          existingGroup.rows.push(row);
          if (existingGroup.presetId === 'custom' && presetId !== 'custom') {
            existingGroup.presetId = presetId;
          }
          if (!existingGroup.apiKeyEnc && row.api_key_enc) {
            existingGroup.apiKeyEnc = row.api_key_enc;
          }
        } else {
          groups.set(gk, { protocol, baseUrl, presetId, apiKeyEnc: row.api_key_enc, rows: [row] });
        }
      }

      const ts = now();
      for (const [gk, group] of groups.entries()) {
        let providerId = existingByKey.get(gk)?.id;
        if (providerId === undefined) {
          const name = inferProviderDisplayName(group.rows, group.presetId, group.baseUrl, takenNames);
          const { lastInsertRowid } = getDb().run(
            `INSERT INTO ai_providers (name, preset_id, protocol, base_url, api_key_enc, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            name,
            group.presetId,
            group.protocol,
            group.baseUrl,
            group.apiKeyEnc,
            group.rows[0]?.created_at || ts,
            ts,
          );
          providerId = lastInsertRowid;
          createdProviders += 1;
        }
        for (const row of group.rows) {
          getDb().run(
            'UPDATE ai_models SET provider_id = ?, protocol = ? WHERE id = ?',
            providerId,
            group.protocol,
            row.id,
          );
          attachedModels += 1;
        }
      }
    }

    let repairedDefaultModelId: number | null = null;
    if (options.repairDefaultModel) {
      const rawDefault = readSettingRaw('default_ai_model_id')?.trim() ?? '';
      const parsed = rawDefault ? Number(rawDefault) : NaN;
      const validCurrent =
        Number.isInteger(parsed) && parsed > 0
          ? getDb().get<{ id: number }>('SELECT id FROM ai_models WHERE id = ?', parsed)
          : undefined;
      if (!validCurrent) {
        const all = getDb().all<AiModelRow>('SELECT * FROM ai_models ORDER BY id');
        const realModels = all.filter(
          (m) => !(m.model === 'unconfigured' && !m.base_url && m.api_key_enc.length === 0),
        );
        const hasDangling = rawDefault.length > 0;
        const hasAnyKeyed = realModels.some((m) => m.api_key_enc.length > 0);
        if (realModels.length > 0 && (hasDangling || hasAnyKeyed)) {
          const chosen = realModels.find((m) => m.api_key_enc.length > 0) ?? realModels[0]!;
          writeSettingRaw('default_ai_model_id', String(chosen.id));
          repairedDefaultModelId = chosen.id;
        }
      }
    }

    return { createdProviders, attachedModels, repairedDefaultModelId };
  });
}

export const aiProviders = {
  list(): AiProviderConfig[] {
    return getDb().all<AiProviderRow>('SELECT * FROM ai_providers ORDER BY id').map(toAiProvider);
  },

  get(id: number): AiProviderConfig | undefined {
    const row = getDb().get<AiProviderRow>('SELECT * FROM ai_providers WHERE id = ?', id);
    return row ? toAiProvider(row) : undefined;
  },

  getWithSecret(id: number): AiProviderRow | undefined {
    return getDb().get<AiProviderRow>('SELECT * FROM ai_providers WHERE id = ?', id);
  },

  modelsOf(providerId: number): AiModelConfig[] {
    return getDb()
      .all<AiModelRow>(
        `SELECT m.*, p.name AS provider_name
           FROM ai_models m
      LEFT JOIN ai_providers p ON p.id = m.provider_id
          WHERE m.provider_id = ?
          ORDER BY m.id`,
        providerId,
      )
      .map(toAiModel);
  },

  createWithModels(input: {
    name: string;
    presetId: LlmProviderId;
    protocol: LlmProtocol;
    baseUrl: string;
    apiKeyEnc: string;
    models: readonly AiProviderModelDraft[];
  }): { provider: AiProviderConfig; models: AiModelConfig[]; autoSetDefaultModelId: number | null } {
    const drafts = dedupeModelDrafts(input.models);
    if (drafts.length === 0) {
      throw new Error('请至少勾选或输入 1 个可用模型。');
    }
    const defaults = providerDefaults(input.presetId);
    const ts = now();
    return runInTransaction(() => {
      const { lastInsertRowid: providerId } = getDb().run(
        `INSERT INTO ai_providers (name, preset_id, protocol, base_url, api_key_enc, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        input.name.trim(),
        input.presetId,
        input.protocol,
        input.baseUrl.trim(),
        input.apiKeyEnc,
        ts,
        ts,
      );
      const createdIds: number[] = [];
      for (const item of drafts) {
        const { lastInsertRowid: modelId } = getDb().run(
          `INSERT INTO ai_models
             (provider_id, provider, protocol, label, model, base_url, api_key_enc,
              temperature, max_tokens, timeout_seconds, max_retries, input_token_limit,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          providerId,
          input.presetId,
          input.protocol,
          item.label || shortModelLabel(item.id),
          item.id,
          input.baseUrl.trim(),
          input.apiKeyEnc,
          defaults.temperature,
          defaults.maxTokens,
          defaults.timeoutSeconds,
          defaults.maxRetries,
          item.inputTokenLimit ?? 0,
          ts,
          ts,
        );
        createdIds.push(modelId);
      }

      let autoSetDefaultModelId: number | null = null;
      if (defaultModelSettingId() === null && createdIds[0] !== undefined) {
        writeSettingRaw('default_ai_model_id', String(createdIds[0]));
        autoSetDefaultModelId = createdIds[0];
      }

      return {
        provider: this.get(providerId)!,
        models: this.modelsOf(providerId),
        autoSetDefaultModelId,
      };
    });
  },

  updateWithModels(
    id: number,
    input: {
      name?: string;
      presetId?: LlmProviderId;
      protocol?: LlmProtocol;
      baseUrl?: string;
      apiKeyEnc?: string;
      models?: readonly AiProviderModelDraft[];
    },
    runningIds?: ReadonlySet<number>,
  ): {
    provider: AiProviderConfig;
    models: AiModelConfig[];
    runningAffectedTraders: string[];
  } | undefined {
    const current = this.getWithSecret(id);
    if (!current) return undefined;

    const nextName = (input.name ?? current.name).trim();
    const nextPreset = (input.presetId ?? current.preset_id) as LlmProviderId;
    const nextProtocol = normalizeLlmProtocol(input.protocol ?? current.protocol, nextPreset);
    const nextBaseUrl = (input.baseUrl ?? current.base_url).trim();
    const nextKeyEnc = input.apiKeyEnc !== undefined ? input.apiKeyEnc : current.api_key_enc;
    const presetChanged = nextPreset !== current.preset_id;
    const connectionChanged =
      presetChanged ||
      nextProtocol !== current.protocol ||
      nextBaseUrl !== current.base_url ||
      input.apiKeyEnc !== undefined;
    const defaults = providerDefaults(nextPreset);
    const ts = now();

    return runInTransaction(() => {
      const existingModels = getDb().all<AiModelRow>(
        'SELECT * FROM ai_models WHERE provider_id = ? ORDER BY id',
        id,
      );
      const usageMap = buildUsageMap(runningIds);

      let toRemove: AiModelRow[] = [];
      let toAdd: AiProviderModelDraft[] = [];
      let kept: AiModelRow[] = existingModels;

      if (input.models !== undefined) {
        const drafts = dedupeModelDrafts(input.models);
        if (drafts.length === 0) {
          throw new Error('每个厂商至少需要保留 1 个已启用模型。');
        }
        const desiredIds = new Set(drafts.map((d) => d.id));
        const existingByModelId = new Map(existingModels.map((m) => [m.model, m]));
        toRemove = existingModels.filter((m) => !desiredIds.has(m.model));
        kept = existingModels.filter((m) => desiredIds.has(m.model));
        toAdd = drafts.filter((d) => !existingByModelId.has(d.id));

        const blockedNames: string[] = [];
        const blockedTraders: AiProviderModelUsage[] = [];
        for (const row of toRemove) {
          const usersList = usageMap.get(row.id) ?? [];
          if (usersList.length > 0) {
            blockedNames.push(row.model);
            for (const u of usersList) {
              if (!blockedTraders.some((x) => x.id === u.id)) blockedTraders.push(u);
            }
          }
        }
        if (blockedNames.length > 0) {
          throw new ModelInUseError(
            `无法取消勾选模型 ${blockedNames.map((m) => `「${shortModelLabel(m)}」`).join('、')}，正被机器人 ${formatOccupyingNames(blockedTraders)} 使用。请先在机器人配置中更换模型后再试。`,
            blockedNames,
            blockedTraders,
          );
        }
      }

      getDb().run(
        `UPDATE ai_providers
            SET name = ?, preset_id = ?, protocol = ?, base_url = ?, api_key_enc = ?, updated_at = ?
          WHERE id = ?`,
        nextName,
        nextPreset,
        nextProtocol,
        nextBaseUrl,
        nextKeyEnc,
        ts,
        id,
      );

      // Insert newly selected models first so `quant` placeholder FKs always have a surviving target.
      const insertedIds: number[] = [];
      for (const item of toAdd) {
        const { lastInsertRowid: modelId } = getDb().run(
          `INSERT INTO ai_models
             (provider_id, provider, protocol, label, model, base_url, api_key_enc,
              temperature, max_tokens, timeout_seconds, max_retries, input_token_limit,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          nextPreset,
          nextProtocol,
          item.label || shortModelLabel(item.id),
          item.id,
          nextBaseUrl,
          nextKeyEnc,
          defaults.temperature,
          defaults.maxTokens,
          defaults.timeoutSeconds,
          defaults.maxRetries,
          item.inputTokenLimit ?? 0,
          ts,
          ts,
        );
        insertedIds.push(modelId);
      }

      if (toRemove.length > 0) {
        const fallbackId = kept[0]?.id ?? insertedIds[0];
        if (fallbackId !== undefined) {
          reassignQuantPlaceholdersFor(
            toRemove.map((m) => m.id),
            fallbackId,
          );
        }
        const removedSet = new Set<number>();
        for (const row of toRemove) {
          getDb().run('DELETE FROM ai_models WHERE id = ?', row.id);
          removedSet.add(row.id);
        }
        syncDefaultAfterModelRemoval(removedSet, fallbackId);
      }

      // Propagate provider credential/endpoint/protocol updates to all kept child models.
      if (presetChanged) {
        getDb().run(
          `UPDATE ai_models
              SET provider = ?, protocol = ?, base_url = ?, api_key_enc = ?,
                  temperature = ?, max_tokens = ?, timeout_seconds = ?, max_retries = ?,
                  updated_at = ?
            WHERE provider_id = ?`,
          nextPreset,
          nextProtocol,
          nextBaseUrl,
          nextKeyEnc,
          defaults.temperature,
          defaults.maxTokens,
          defaults.timeoutSeconds,
          defaults.maxRetries,
          ts,
          id,
        );
      } else if (connectionChanged) {
        getDb().run(
          `UPDATE ai_models
              SET provider = ?, protocol = ?, base_url = ?, api_key_enc = ?, updated_at = ?
            WHERE provider_id = ?`,
          nextPreset,
          nextProtocol,
          nextBaseUrl,
          nextKeyEnc,
          ts,
          id,
        );
      }

      const runningAffectedTraders: string[] = [];
      if (connectionChanged) {
        const seen = new Set<string>();
        for (const row of kept) {
          for (const u of usageMap.get(row.id) ?? []) {
            if (u.isRunning && !seen.has(u.name)) {
              seen.add(u.name);
              runningAffectedTraders.push(u.name);
            }
          }
        }
      }

      return {
        provider: this.get(id)!,
        models: this.modelsOf(id),
        runningAffectedTraders,
      };
    });
  },

  remove(id: number, runningIds?: ReadonlySet<number>): boolean {
    const current = this.getWithSecret(id);
    if (!current) return false;
    return runInTransaction(() => {
      const childModels = getDb().all<AiModelRow>(
        'SELECT * FROM ai_models WHERE provider_id = ? ORDER BY id',
        id,
      );
      const usageMap = buildUsageMap(runningIds);
      const blockedModels: string[] = [];
      const blockedTraders: AiProviderModelUsage[] = [];
      for (const row of childModels) {
        const usersList = usageMap.get(row.id) ?? [];
        if (usersList.length > 0) {
          blockedModels.push(row.model);
          for (const u of usersList) {
            if (!blockedTraders.some((x) => x.id === u.id)) blockedTraders.push(u);
          }
        }
      }
      if (blockedModels.length > 0) {
        throw new ModelInUseError(
          `无法删除厂商「${current.name}」，其下模型正被机器人 ${formatOccupyingNames(blockedTraders)} 使用。请先更换这些机器人的模型后再删。`,
          blockedModels,
          blockedTraders,
        );
      }

      const childIds = childModels.map((m) => m.id);
      if (childIds.length > 0) {
        const otherModel = getDb().get<{ id: number }>(
          'SELECT id FROM ai_models WHERE provider_id IS NULL OR provider_id != ? ORDER BY id LIMIT 1',
          id,
        );
        const quantRefs = getDb().count(
          `SELECT COUNT(*) AS n FROM traders WHERE mode = 'quant' AND ai_model_id IN (${childIds.map(() => '?').join(',')})`,
          ...childIds,
        );
        if (quantRefs > 0) {
          if (!otherModel) {
            throw new ModelInUseError(
              `无法删除最后一个模型厂商：系统中仍有纯量化机器人依赖外键占位记录，请先添加另一个厂商后再删。`,
              childModels.map((m) => m.model),
              [],
            );
          }
          reassignQuantPlaceholdersFor(childIds, otherModel.id);
        }
        const removedSet = new Set(childIds);
        getDb().run('DELETE FROM ai_models WHERE provider_id = ?', id);
        syncDefaultAfterModelRemoval(removedSet, otherModel?.id);
      }

      getDb().run('DELETE FROM ai_providers WHERE id = ?', id);
      return true;
    });
  },
};

/* -------------------------------------------------------------------------- */
/*  AI models                                                                  */
/* -------------------------------------------------------------------------- */

interface AiModelRow {
  id: number;
  provider_id: number | null;
  provider_name?: string | null;
  provider: string;
  protocol: string;
  label: string;
  model: string;
  base_url: string;
  api_key_enc: string;
  temperature: number;
  max_tokens: number;
  timeout_seconds: number;
  max_retries: number;
  /** 模型能吃多大的输入；`0` = 不知道（服务商没报、用户没填）。 */
  input_token_limit: number;
  created_at: string;
  updated_at: string;
}

function toAiModel(row: AiModelRow): AiModelConfig {
  return {
    id: row.id,
    providerId: row.provider_id ?? null,
    ...(row.provider_name ? { providerName: row.provider_name } : {}),
    protocol: normalizeLlmProtocol(row.protocol, row.provider),
    provider: row.provider as LlmProviderId,
    label: row.label,
    model: row.model,
    baseUrl: row.base_url,
    apiKeyMasked: '',
    temperature: row.temperature,
    maxTokens: row.max_tokens,
    timeoutSeconds: row.timeout_seconds,
    maxRetries: row.max_retries,
    inputTokenLimit: row.input_token_limit,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const aiModels = {
  list(): AiModelConfig[] {
    return getDb()
      .all<AiModelRow>(
        `SELECT m.*, p.name AS provider_name
           FROM ai_models m
      LEFT JOIN ai_providers p ON p.id = m.provider_id
          ORDER BY m.id`,
      )
      .map(toAiModel);
  },

  get(id: number): AiModelConfig | undefined {
    const row = getDb().get<AiModelRow>(
      `SELECT m.*, p.name AS provider_name
         FROM ai_models m
    LEFT JOIN ai_providers p ON p.id = m.provider_id
        WHERE m.id = ?`,
      id,
    );
    return row ? toAiModel(row) : undefined;
  },

  getWithSecret(id: number): AiModelRow | undefined {
    return getDb().get<AiModelRow>(
      `SELECT m.*, p.name AS provider_name
         FROM ai_models m
    LEFT JOIN ai_providers p ON p.id = m.provider_id
        WHERE m.id = ?`,
      id,
    );
  },

  create(input: {
    providerId?: number | null;
    provider: LlmProviderId;
    protocol?: LlmProtocol;
    label: string;
    model: string;
    baseUrl: string;
    apiKeyEnc: string;
    temperature: number;
    maxTokens: number;
    timeoutSeconds: number;
    maxRetries: number;
    /** 可省。省略 = 不知道，提示词预算回落到保守值。 */
    inputTokenLimit?: number;
  }): AiModelConfig {
    const ts = now();
    const protocol = normalizeLlmProtocol(input.protocol, input.provider);
    const { lastInsertRowid } = getDb().run(
      `INSERT INTO ai_models (provider_id, provider, protocol, label, model, base_url, api_key_enc, temperature, max_tokens, timeout_seconds, max_retries, input_token_limit, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.providerId ?? null,
      input.provider,
      protocol,
      input.label,
      input.model,
      input.baseUrl,
      input.apiKeyEnc,
      input.temperature,
      input.maxTokens,
      input.timeoutSeconds,
      input.maxRetries,
      input.inputTokenLimit ?? 0,
      ts,
      ts,
    );
    return this.get(lastInsertRowid) as AiModelConfig;
  },

  update(
    id: number,
    input: Partial<{
      providerId: number | null;
      provider: LlmProviderId;
      protocol: LlmProtocol;
      label: string;
      model: string;
      baseUrl: string;
      apiKeyEnc: string;
      temperature: number;
      maxTokens: number;
      timeoutSeconds: number;
      maxRetries: number;
      inputTokenLimit: number;
    }>,
  ): void {
    const current = this.getWithSecret(id);
    if (!current) return;
    const nextProvider = input.provider ?? current.provider;
    const nextProtocol =
      input.protocol !== undefined
        ? input.protocol
        : input.provider !== undefined
          ? normalizeLlmProtocol('', input.provider)
          : normalizeLlmProtocol(current.protocol, current.provider);
    getDb().run(
      `UPDATE ai_models
          SET provider_id = ?, provider = ?, protocol = ?, label = ?, model = ?, base_url = ?, api_key_enc = ?,
              temperature = ?, max_tokens = ?, timeout_seconds = ?, max_retries = ?,
              input_token_limit = ?, updated_at = ?
        WHERE id = ?`,
      input.providerId !== undefined ? input.providerId : current.provider_id,
      nextProvider,
      nextProtocol,
      input.label ?? current.label,
      input.model ?? current.model,
      input.baseUrl ?? current.base_url,
      input.apiKeyEnc ?? current.api_key_enc,
      input.temperature ?? current.temperature,
      input.maxTokens ?? current.max_tokens,
      input.timeoutSeconds ?? current.timeout_seconds,
      input.maxRetries ?? current.max_retries,
      input.inputTokenLimit ?? current.input_token_limit,
      now(),
      id,
    );
  },

  remove(id: number): void {
    runInTransaction(() => {
      const other = getDb().get<{ id: number }>(
        'SELECT id FROM ai_models WHERE id != ? ORDER BY id LIMIT 1',
        id,
      );
      if (other) {
        reassignQuantPlaceholdersFor([id], other.id);
      }
      getDb().run('DELETE FROM ai_models WHERE id = ?', id);
      syncDefaultAfterModelRemoval(new Set([id]), other?.id);
    });
  },

  usageCount(id: number): number {
    return getDb().count('SELECT COUNT(*) AS n FROM traders WHERE ai_model_id = ?', id);
  },

  usedBy(id: number, runningIds?: ReadonlySet<number>): AiProviderModelUsage[] {
    return buildUsageMap(runningIds).get(id) ?? [];
  },

  usageMap(runningIds?: ReadonlySet<number>): Map<number, AiProviderModelUsage[]> {
    return buildUsageMap(runningIds);
  },
};

/* -------------------------------------------------------------------------- */
/*  Strategies                                                                 */
/* -------------------------------------------------------------------------- */

interface StrategyRow {
  id: number;
  name: string;
  description: string;
  config_json: string;
  preset_id: string | null;
  is_default: number;
  created_at: string;
  updated_at: string;
}

function toStrategy(row: StrategyRow): StrategyRecord {
  let parsed: StrategyConfig;
  try {
    const raw = JSON.parse(row.config_json) as unknown;
    // Parsing through the schema fills in any field added since the row was
    // written, so an old strategy keeps working after an upgrade.
    const result = StrategyConfigSchema.safeParse(raw);
    parsed = result.success ? result.data : StrategyConfigSchema.parse({});
  } catch {
    log.warn(`策略 #${row.id} 的配置 JSON 无法解析，已回落到默认配置`);
    parsed = StrategyConfigSchema.parse({});
  }

  return {
    id: row.id,
    name: row.name,
    description: row.description,
    config: parsed,
    presetId: row.preset_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const strategies = {
  list(): StrategyRecord[] {
    return getDb()
      .all<StrategyRow>('SELECT * FROM strategies ORDER BY is_default DESC, id')
      .map(toStrategy);
  },

  get(id: number): StrategyRecord | undefined {
    const row = getDb().get<StrategyRow>('SELECT * FROM strategies WHERE id = ?', id);
    return row ? toStrategy(row) : undefined;
  },

  create(input: {
    name: string;
    description: string;
    config: StrategyConfig;
    presetId: string | null;
    isDefault?: boolean;
  }): StrategyRecord {
    const ts = now();
    const { lastInsertRowid } = getDb().run(
      `INSERT INTO strategies (name, description, config_json, preset_id, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      input.name,
      input.description,
      JSON.stringify(input.config),
      input.presetId,
      input.isDefault ? 1 : 0,
      ts,
      ts,
    );
    return this.get(lastInsertRowid) as StrategyRecord;
  },

  update(
    id: number,
    input: Partial<{ name: string; description: string; config: StrategyConfig }>,
  ): void {
    const current = this.get(id);
    if (!current) return;
    getDb().run(
      `UPDATE strategies SET name = ?, description = ?, config_json = ?, updated_at = ? WHERE id = ?`,
      input.name ?? current.name,
      input.description ?? current.description,
      JSON.stringify(input.config ?? current.config),
      now(),
      id,
    );
  },

  remove(id: number): void {
    getDb().run('DELETE FROM strategies WHERE id = ?', id);
  },

  /**
   * 有多少个机器人**真的在靠这个策略的参数运行**。
   *
   * ## ⚠️ 只数固定策略模式 —— AI 托管的机器人不算
   *
   * AI 托管的参数整份在它自己的 `agent_config_json` 里，**这个策略对它不生效**。
   * 把它算进来会造成两个具体的后果：
   *
   *   · 删除被 `409` 挡住（"该策略正被 N 个机器人使用"），而那个机器人
   *     根本没用它 —— 于是**一个没人用的策略删不掉**；
   *   · 界面上显示成"有机器人在引用它"，让人以为那台机器人在跑这个策略。
   *
   * 用户的原话：「就算策略工坊里面默认策略 — 稳健就算删除、没有任何策略，
   * 都不影响智能托管模式（做到完全独立）」。
   *
   * 加 `mode <> 'ai_managed'` 而不是只依赖"新数据里 AI 托管的 `strategy_id` 是
   * NULL"：**老数据里存在 `mode = 'ai_managed'` 却还指向某个策略的行**，
   * 只靠 NULL 判断就会漏掉它们。M12 会把那些行置空，但那之后的任何写入方
   * 也不该再制造出这种组合。
   */
  usageCount(id: number): number {
    return getDb().count(
      "SELECT COUNT(*) AS n FROM traders WHERE strategy_id = ? AND mode <> 'ai_managed'",
      id,
    );
  },

  /** The strategy a brand-new trader starts from. */
  getDefault(): StrategyRecord | undefined {
    const row = getDb().get<StrategyRow>('SELECT * FROM strategies ORDER BY is_default DESC, id LIMIT 1');
    return row ? toStrategy(row) : undefined;
  },
};

/* -------------------------------------------------------------------------- */
/*  Traders                                                                    */
/* -------------------------------------------------------------------------- */

interface TraderRow {
  id: number;
  name: string;
  /**
   * ⚠️ **`null` 是真实可能的值**，不是防御性写法。
   *
   * 迁移 19（`M19_PAPER_TRADING`）把这一列改成了可空 + `ON DELETE SET NULL`：
   *   · 纯模拟盘机器人在创建时就是 `NULL`（用户 2026-10-27 需求）；
   *   · 删除交易所凭据时，引用它的机器人被置空而不是被连带删除。
   *
   * 这里原来写的是 `number` —— 类型检查照样通过（`number` 可以赋给
   * `Trader.exchangeAccountId: number | null`），但那个类型在**说假话**：
   * 任何以"行字段非空"为前提写下的逻辑都会在模拟盘机器人上静默走错分支，
   * 而 `tsc` 不会报警。与 PR #185 修掉的那个 `'LONG'` 是同一类错误。
   */
  exchange_account_id: number | null;
  ai_model_id: number;
  /** `null` = 这个机器人不依赖任何策略（AI 托管）。见 `Trader.strategyId`。 */
  strategy_id: number | null;
  cycle_interval_minutes: number;
  initial_equity: number;
  status: string;
  last_cycle_at: string | null;
  last_cycle_number: number;
  last_error: string | null;
  consecutive_failures: number;
  agent_config_json: string | null;
  mode: string;
  /**
   * 操作员启动时指定的"是否纸面模式"。
   *
   * `null` = **从未被显式指定过** → 回落到进程级 `env.dryRun`（不落库）。
   * 见 `M18_TRADER_DRY_RUN` 与 `setDryRun` 的说明 ——
   * 这一列是一条**安全修复**，不是便利性字段。
   */
  dry_run: number | null;
  /** 模拟盘起始余额。`0` = 没填（回落到 `initial_equity`）。见 M19。 */
  paper_starting_balance: number;
  /** 机器人级 Telegram 通知与交互按需开关（`1`=开启，`0`=静默，见 M30）。 */
  telegram_enabled?: number;
  created_at: string;
  updated_at: string;
}

function toTrader(row: TraderRow): Trader {
  return {
    id: row.id,
    name: row.name,
    exchangeAccountId: row.exchange_account_id,
    aiModelId: row.ai_model_id,
    strategyId: row.strategy_id,
    cycleIntervalMinutes: row.cycle_interval_minutes,
    initialEquity: row.initial_equity,
    status: row.status as TraderStatus,
    lastCycleAt: row.last_cycle_at,
    lastCycleNumber: row.last_cycle_number,
    lastError: row.last_error,
    consecutiveFailures: row.consecutive_failures,
    agentConfigJson: row.agent_config_json,
    mode: normalizeTraderMode(row.mode),
    /*
     * ⚠️ `undefined` 与 `false` 必须分得开（见 `Trader.dryRun` 的说明）：
     * 这一列是 NULL 时**不能**转成 `false`，否则"从未指定过"会被当成
     * "操作员指定了实盘"，env 的回落路径就被悄悄删掉了。
     */
    dryRun: row.dry_run === null ? undefined : row.dry_run !== 0,
    paperStartingBalance: row.paper_starting_balance ?? 0,
    telegramEnabled: row.telegram_enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const traders = {
  list(): Trader[] {
    return getDb().all<TraderRow>('SELECT * FROM traders ORDER BY id').map(toTrader);
  },

  /** 仅返回开启了 Telegram 通知与交互开关的机器人（按 ID 升序）。 */
  listTelegramEnabled(): Trader[] {
    return getDb()
      .all<TraderRow>('SELECT * FROM traders WHERE telegram_enabled = 1 ORDER BY id')
      .map(toTrader);
  },

  get(id: number): Trader | undefined {
    const row = getDb().get<TraderRow>('SELECT * FROM traders WHERE id = ?', id);
    return row ? toTrader(row) : undefined;
  },

  create(input: {
    name: string;
    /**
     * 绑定的交易所账户。
     *
     * **模拟盘机器人可以是 `null`**（用户 2026-10-27 需求）——
     * 它不下真实订单、余额由本地台账折算，所以不需要任何真实账户。
     * 实盘机器人必须给一个真实 id，由启动路径校验。
     */
    exchangeAccountId: number | null;
    aiModelId: number;
    /**
     * 引用的策略。**AI 托管（`mode: 'ai_managed'`）传 `null`** ——
     * 它的参数在 `agent_config_json` 里，策略对它不生效。
     * 固定策略模式下必填，由调用方（API 层）保证。
     */
    strategyId: number | null;
    cycleIntervalMinutes: number;
    initialEquity: number;
    /**
     * 运行模式。默认 `'strategy'`。
     *
     * ⚠️ 这个字段**靠列上的 `DEFAULT 'strategy'` 兜底也能跑** ——
     * 既有调用点不传就落到默认值，所以"这里漏了它"不会有任何症状：
     * 类型检查过、测试全绿、机器人照常创建，只是**建出来的永远不会是 AI 模式**。
     * 只能靠读这行代码发现。
     */
    mode?: TraderMode;
    /**
     * 模拟盘起始余额（操作员填的那个数）。省略 = `0` = 回落到 `initialEquity`。
     *
     * ⚠️ 与 `initialEquity` **不是一回事**：后者是"收益率的分母"，且会在首次启动时
     * 被真实钱包余额覆盖；这个字段是"模拟账户里有多少钱"，只给模拟盘用、永不被覆盖。
     */
    paperStartingBalance?: number;
    /**
     * **运行模式（模拟 / 实盘）—— 创建时固定**（2026-11-10 用户要求）。
     *
     * `undefined` = 没指定（老行为：首次启动时按启动参数固定一次）。
     * 新代码路径由 API 层传 `true`/`false`，**创建之后不再由启动参数决定**。
     */
    dryRun?: boolean | null;
    /** 是否开启本机器人的 Telegram 通知与交互响应（默认 `false`）。 */
    telegramEnabled?: boolean;
  }): Trader {
    const ts = now();
    const { lastInsertRowid } = getDb().run(
      `INSERT INTO traders (name, exchange_account_id, ai_model_id, strategy_id, cycle_interval_minutes, mode, initial_equity, paper_starting_balance, dry_run, telegram_enabled, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'stopped', ?, ?)`,
      input.name,
      input.exchangeAccountId,
      input.aiModelId,
      input.strategyId,
      input.cycleIntervalMinutes,
      input.mode ?? 'strategy',
      input.initialEquity,
      input.paperStartingBalance ?? 0,
      input.dryRun === undefined || input.dryRun === null ? null : input.dryRun ? 1 : 0,
      input.telegramEnabled === true ? 1 : 0,
      ts,
      ts,
    );
    return this.get(lastInsertRowid) as Trader;
  },

  update(
    id: number,
    input: Partial<{
      name: string;
      aiModelId: number;
      strategyId: number | null;
      cycleIntervalMinutes: number;
      initialEquity: number;
      paperStartingBalance: number;
      telegramEnabled: boolean;
    }>,
  ): void {
    const current = this.get(id);
    if (!current) return;
    getDb().run(
      `UPDATE traders SET name = ?, ai_model_id = ?, strategy_id = ?, cycle_interval_minutes = ?, initial_equity = ?, paper_starting_balance = ?, telegram_enabled = ?, updated_at = ? WHERE id = ?`,
      input.name ?? current.name,
      input.aiModelId ?? current.aiModelId,
      /*
       * ⚠️ **这里不能用 `??`。**
       *
       * `input.strategyId ?? current.strategyId` 会把显式传入的 `null` 当成
       * "没传"而回落到旧值 —— 于是"把机器人改成不依赖策略"这个操作**静默失败**，
       * 而它看起来完全正常（没有报错、字段也确实没变）。
       * 用 `in` 判断键是否存在，`null` 才能真的写进去。
       */
      'strategyId' in input ? (input.strategyId ?? null) : current.strategyId,
      input.cycleIntervalMinutes ?? current.cycleIntervalMinutes,
      input.initialEquity ?? current.initialEquity,
      input.paperStartingBalance ?? current.paperStartingBalance,
      (input.telegramEnabled ?? current.telegramEnabled ?? false) ? 1 : 0,
      now(),
      id,
    );
  },

  /** 在线热切换单台机器人的 Telegram 通知与交互开关（无需停机）。 */
  setTelegramEnabled(id: number, enabled: boolean): void {
    getDb().run(
      'UPDATE traders SET telegram_enabled = ?, updated_at = ? WHERE id = ?',
      enabled ? 1 : 0,
      now(),
      id,
    );
  },

  /**
   * 写入 AI 托管模式下的参数。**非空即代表这个机器人由 AI 托管。**
   *
   * 单独一个列而不是复用 `strategies.config`：一个策略可以被多个机器人共用，
   * 而 AI 模式下每个机器人的参数是各自演化的 —— 共用会让两个 AI 互相覆盖，
   * 且那种覆盖看起来完全正常（配置就是配置，看不出被谁改的）。
   *
   * 传 null 表示退出 AI 托管，回到策略里的固定参数。
   */
  setAgentConfig(id: number, configJson: string | null): void {
    getDb().run(
      'UPDATE traders SET agent_config_json = ?, updated_at = ? WHERE id = ?',
      configJson,
      now(),
      id,
    );
  },

  setStatus(id: number, status: TraderStatus, error: string | null = null): void {
    getDb().run(
      'UPDATE traders SET status = ?, last_error = ?, updated_at = ? WHERE id = ?',
      status,
      error,
      now(),
      id,
    );
  },

  /**
   * ══════════════════════════════════════════════════════════════════════════
   *  **记下"操作员启动这一台时选的纸面模式"**（2026-10-13 实测安全修复）
   * ══════════════════════════════════════════════════════════════════════════
   *
   * ## 事故：测试机器人被服务重启**静默恢复成实盘**
   *
   * 用户要求"测试必须 `dryRun: true`"，而 `#11` 也确实以模拟盘启动 ——
   * **直到下一次部署重启服务**：
   * ```
   *   resumePersisted(env.dryRun)    ← 一个进程级开关，恢复【所有】机器人
   *   → env.dryRun 来自服务器 .env（DRY_RUN=false）
   *   → #11 被用 dryRun=false 恢复 → 实盘 🚨
   * ```
   * 线上 `runtime_logs` 证据：`#11 …「机器人已启动（实盘）」`。
   * 它当时 `orders=0`（全 skip）才没造成损失 —— **那是运气，不是保护**。
   *
   * ## 为什么之前不落库（那个理由现在不成立了）
   *
   * `api/server.ts` 原文：
   * > 「`dryRun` 是**运行时**的事实（它是启动参数、不落库），仓储层算不出来。」
   *
   * 那个理由在"所有机器人共用一个开关"时自洽。但**测试机器人必须与实盘
   * 机器人用不同的值** —— 那个前提被打破了，所以它必须成为机器人自己的属性。
   *
   * @param id 机器人 id
   * @param dryRun 启动时用的值；`null` 表示"清除显式指定、回到 env 回落"
   */
  setDryRun(id: number, dryRun: boolean | null): void {
    getDb().run(
      'UPDATE traders SET dry_run = ?, updated_at = ? WHERE id = ?',
      dryRun === null ? null : dryRun ? 1 : 0,
      now(),
      id,
    );
  },

  /** 仅用于 `ai_native` 停机后由纯模拟盘升级绑定交易所账户（须已通过实盘确认门禁）。 */
  setExchangeAccount(id: number, exchangeAccountId: number | null): void {
    getDb().run(
      'UPDATE traders SET exchange_account_id = ?, updated_at = ? WHERE id = ?',
      exchangeAccountId,
      now(),
      id,
    );
  },

  recordCycle(id: number, cycleNumber: number, failures: number): void {
    getDb().run(
      'UPDATE traders SET last_cycle_at = ?, last_cycle_number = ?, consecutive_failures = ?, updated_at = ? WHERE id = ?',
      now(),
      cycleNumber,
      failures,
      now(),
      id,
    );
  },

  /**
   * 删除一个机器人，连带它所有的从属数据。
   *
   * ## ⚠️ 必须先清这三张表，否则 **AI 托管的机器人一定删不掉**
   *
   * `agent_experiments` / `agent_memory` / `agent_runs` 引用 `traders(id)` 时
   * **没有写 `ON DELETE CASCADE`**（见 `schema.ts` 的建表语句），而 `trades` /
   * `positions` / `orders` / `equity_snapshots` / `trade_events` /
   * `decision_records` 那六张都写了。
   *
   * 后果非常具体，而且从界面上完全猜不出来：**策略模式的机器人能删，AI 托管的
   * 一定删不掉** —— 只有 AI 托管才会往这三张表里写行。操作员看到的只是一句
   * `FOREIGN KEY constraint failed`，于是很容易往"是不是最后一个才删不掉"
   * 这个方向猜（那是个无法证伪的猜测：删掉别的之后它确实是最后一个）。
   *
   * 顺序也不能反：`agent_memory` 另有一列 `trade_id REFERENCES trades(id)`，
   * 而 `trades` 是随 `traders` 级联删的 —— 先删 `traders` 会让 `agent_memory`
   * 指向不存在的成交，同样报外键失败。
   *
   * 为什么不加一个迁移把那三张表改成 `ON DELETE CASCADE`：SQLite 不支持给已有表
   * 添加外键，只能整表重建；而 §4.5 禁止改动已发布的迁移。在这里显式清一遍效果
   * 相同，而且能把原因写在它该在的地方。
   */
  remove(id: number): void {
    const db = getDb();
    db.transaction(() => {
      db.run('DELETE FROM agent_memory WHERE trader_id = ?', id);
      db.run('DELETE FROM agent_experiments WHERE trader_id = ?', id);
      db.run('DELETE FROM agent_runs WHERE trader_id = ?', id);
      db.run('DELETE FROM traders WHERE id = ?', id);
    });
  },
};

