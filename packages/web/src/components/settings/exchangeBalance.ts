import type { ExchangeId } from '@aq/shared';
import type { ExchangeAccountRow, ExchangeBalance, ExchangeBalanceResult } from '../../lib/api';
import { DEFAULT_SETTLE_ASSET } from '../../lib/format';

export type FreshRead = { at: number; result: ExchangeBalanceResult };

export interface ExchangeOption {
  id: ExchangeId;
  label: string;
  market: string;
  available: boolean;
}

/**
 * 把一堆凭证的余额合成页面汇总要的那一个答案：
 * - 只累加结算币种相同的读数；
 * - 读失败的凭证不当作 0，只记下失败数量；
 * - 读取时刻取最新一次成功读取。
 */
export function aggregateBalance(
  rows: ExchangeAccountRow[],
  freshOf: (id: number) => FreshRead | undefined,
) {
  let total = 0;
  let wallet = 0;
  let available = 0;
  let unrealized = 0;
  let readAt: string | null = null;
  let readAtMs = 0;
  let asset: string = DEFAULT_SETTLE_ASSET;
  let counted = 0;
  let failed = 0;
  let skippedAsset = 0;

  for (const row of rows) {
    const fresh = freshOf(row.id);
    const balance: ExchangeBalance | null = fresh
      ? fresh.result.ok
        ? fresh.result.balance
        : null
      : row.balance;
    const error = fresh ? (fresh.result.ok ? null : fresh.result.error) : row.balanceError;

    if (!balance) {
      if (error) failed += 1;
      continue;
    }
    const rowAsset = balance.asset?.trim() || DEFAULT_SETTLE_ASSET;
    if (counted === 0) asset = rowAsset;
    if (rowAsset !== asset) {
      skippedAsset += 1;
      continue;
    }
    total += balance.equity;
    wallet += balance.walletBalance;
    available += balance.availableBalance;
    unrealized += balance.unrealizedPnl;
    counted += 1;
    const at = new Date(balance.readAt).getTime();
    if (Number.isFinite(at) && at > readAtMs) {
      readAtMs = at;
      readAt = balance.readAt;
    }
  }

  return { total, wallet, available, unrealized, readAt, asset, counted, failed, skippedAsset };
}

export type BalanceTotals = ReturnType<typeof aggregateBalance>;
