/**
 * 实时悬浮通知（`Toaster`）的纯展示与归属解析辅助函数（零 React / DOM 依赖，便于 Node 单测）。
 */
import { orderDisplayPurposeLabel, orderStatusLabel, type OrderRecord } from '@aq/shared';
import { fmtPriceUsd, fmtUsd, sideLabel } from './format';

export interface ToastTraderSummary {
  id: number;
  name: string;
  dryRun?: boolean | null;
}

export interface ResolvedToastTrader {
  id: number;
  name: string;
  /** `false` = 实盘，`true` = 模拟盘，`null` = 未知。 */
  dryRun: boolean | null;
}

/**
 * 解析通知归属的机器人名称与资金属性：
 * - 优先查全局实时 `traders` 列表（即使 WS 早于列表首帧到达，列表加载后也能自动补齐名字）；
 * - 其次用入队时抓取的 `traderName`/`traderDryRun` 快照（防删除/改名后丢上下文）；
 * - 兜底仅返回「机器人」，绝不暴露 `#数字` 内部编号。
 */
export function resolveToastTrader(
  toast: {
    traderId: number | null;
    traderName?: string | null;
    traderDryRun?: boolean | null;
  },
  traders: ReadonlyArray<ToastTraderSummary>,
): ResolvedToastTrader | null {
  if (toast.traderId === null || !Number.isFinite(toast.traderId) || toast.traderId <= 0) {
    return null;
  }
  const live = traders.find((t) => t.id === toast.traderId);
  const name = live?.name?.trim() || toast.traderName?.trim() || '机器人';
  const dryRun =
    typeof live?.dryRun === 'boolean'
      ? live.dryRun
      : typeof toast.traderDryRun === 'boolean'
        ? toast.traderDryRun
        : null;
  return { id: toast.traderId, name, dryRun };
}

/**
 * 当通知首行已经展示机器人头像与名字徽章时，去掉标题开头重复的机器人名称前缀
 *（如 `印钞机：周期完成` → `周期完成`，`「印钞机」已停止` → `已停止`）。
 */
export function stripRedundantTraderPrefix(title: string, traderName: string | null | undefined): string {
  const cleanTitle = title.trim();
  const name = traderName?.trim();
  if (!name || !cleanTitle) return cleanTitle;

  const prefixes = [`${name}：`, `${name}: `, `${name}:`, `「${name}」`];
  for (const prefix of prefixes) {
    if (cleanTitle.startsWith(prefix)) {
      const rest = cleanTitle.slice(prefix.length).trim();
      return rest || cleanTitle;
    }
  }
  return cleanTitle;
}

/**
 * 将实时委托事件格式化为简洁易懂的中文提示：
 * - 止损 / 止盈保护单不显示反向平仓方向（避免把多单止损误读成「止损 · 空」）；
 * - 价格统一经 `fmtPriceUsd` 省略小数末尾无意义 0；
 * - 优先展示占用保证金，缺失时再回落展示数量。
 */
export function formatOrderToast(
  order: Pick<
    OrderRecord,
    'purpose' | 'side' | 'symbol' | 'status' | 'quantity' | 'price' | 'stopPrice' | 'avgPrice' | 'error' | 'marginUsed'
  > & { clientOrderId?: string | null },
): { title: string; body: string } {
  const purpose = orderDisplayPurposeLabel(order);
  const isProtection = order.purpose === 'stop_loss' || order.purpose === 'take_profit';
  const title = isProtection
    ? `${purpose} ${order.symbol}`
    : `${purpose} · ${sideLabel(order.side)} ${order.symbol}`;

  const parts: string[] = [
    `${orderStatusLabel(order.status)}${order.error ? ` — ${order.error}` : ''}`,
  ];

  if (typeof order.avgPrice === 'number' && Number.isFinite(order.avgPrice) && order.avgPrice > 0) {
    parts.push(`均价 ${fmtPriceUsd(order.avgPrice)}`);
  } else if (
    isProtection &&
    typeof order.stopPrice === 'number' &&
    Number.isFinite(order.stopPrice) &&
    order.stopPrice > 0
  ) {
    parts.push(`触发 ${fmtPriceUsd(order.stopPrice)}`);
  } else if (typeof order.price === 'number' && Number.isFinite(order.price) && order.price > 0) {
    parts.push(`${isProtection ? '触发' : '限价'} ${fmtPriceUsd(order.price)}`);
  }

  if (typeof order.marginUsed === 'number' && Number.isFinite(order.marginUsed) && order.marginUsed > 0) {
    parts.push(`保证金 ${fmtUsd(order.marginUsed, 2)}`);
  } else if (Number.isFinite(order.quantity) && order.quantity > 0) {
    parts.push(`数量 ${order.quantity}`);
  }

  return { title, body: parts.join(' · ') };
}

/** 自动消失时长（ms）：错误类稍长便于阅读，常规提示克制利落。 */
export function toastDurationMs(kind: 'order' | 'trade' | 'error' | 'info' | 'ok'): number {
  if (kind === 'error') return 7_000;
  if (kind === 'trade') return 5_500;
  return 4_500;
}
