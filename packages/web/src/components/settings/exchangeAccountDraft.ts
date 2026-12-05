import type { ExchangeId } from '@aq/shared';
import type { ExchangeAccountInput } from '../../lib/api';

export interface AccountDraft {
  /*
   * `ExchangeId`（binance / gate）来自 `@aq/shared` —— 新增交易所时这里不用改。
   * 后端 `PATCH` 不收 `exchange`：创建后交易所不可更改（见表单里禁用的下拉）。
   */
  exchange: ExchangeId;
  label: string;
  apiKey: string;
  apiSecret: string;
  testnet: boolean;
  canTrade: boolean;
}

export const EMPTY_ACCOUNT: AccountDraft = {
  exchange: 'binance',
  label: '',
  apiKey: '',
  apiSecret: '',
  testnet: true,
  canTrade: true,
};

/**
 * 解析凭证最终保存的 `testnet` 环境标记：
 * - 编辑已有凭证（`isEditing === true`）：无论是币安还是 Gate，都必须保留草稿自身的 `draftTestnet`，
 *   绝不能被进程级 `envTestnet` 静默覆写（防止把测试网凭据改名保存后变成正式网，或反之）；
 * - 新建凭证（`isEditing === false`）：
 *   - 币安：默认跟随进程级 `BINANCE_ENV`（`envTestnet`）；
 *   - Gate：没有进程级环境开关，使用表单草稿选择的 `draftTestnet`。
 */
export function resolveDraftTestnet(
  exchange: ExchangeId,
  draftTestnet: boolean,
  envTestnet: boolean,
  isEditing = false,
): boolean {
  if (isEditing) return draftTestnet;
  return exchange === 'gate' ? draftTestnet : envTestnet;
}

/** 创建 / 草稿连接测试接口期望的完整载荷。 */
export function buildExchangeAccountCreatePayload(
  draft: AccountDraft,
  envTestnet: boolean,
  isEditing = false,
): ExchangeAccountInput {
  return {
    exchange: draft.exchange,
    label: draft.label.trim() || draft.exchange,
    apiKey: draft.apiKey.trim(),
    apiSecret: draft.apiSecret,
    testnet: resolveDraftTestnet(draft.exchange, draft.testnet, envTestnet, isEditing),
    canTrade: draft.canTrade,
  };
}

/** 编辑已有凭证时的 PATCH 载荷：密钥留空保持原样，严格保留自身的 `testnet` 与 `canTrade` 权限位。 */
export function buildExchangeAccountUpdatePayload(
  draft: AccountDraft,
  envTestnet: boolean,
): Partial<ExchangeAccountInput> {
  return {
    exchange: draft.exchange,
    label: draft.label.trim(),
    apiKey: draft.apiKey.trim() || undefined,
    ...(draft.apiSecret ? { apiSecret: draft.apiSecret } : {}),
    testnet: resolveDraftTestnet(draft.exchange, draft.testnet, envTestnet, true),
    canTrade: draft.canTrade,
  };
}
