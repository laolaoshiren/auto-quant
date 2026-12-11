import { Fragment, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { MarginMode, PositionScaleIn, TradeRecord } from '@aq/shared';
import { api } from '../../lib/api';
import { useEvents } from '../../lib/store';
import { usePolled } from '../../lib/hooks';
import { Badge, ErrorNote, Spinner3 } from '../ui';
import { SideBadge } from '../Badges';
import { formatPlaybookLabel } from '../../lib/aiNative';
import { closeReasonLabel } from '../../lib/summaries';
import {
  NET_PNL_FORMULA,
  PnlBreakdown,
  pnlFormulaText,
  tradeCosts,
  type PnlCosts,
} from '../PnlBreakdown';
import {
  fmtDateTime,
  fmtDuration,
  fmtPercent,
  fmtPrice,
  fmtQty,
  fmtSigned,
  fmtUsd,
  fmtUsdSigned,
  pnlColor,
  timeAgo,
} from '../../lib/format';
import { PAGE_LIMIT, useDelayedSpinner, useTablePaging, type TablePaging } from './useTablePaging';
import {
  COLLAPSED_MAX_H,
  EXPANDED_MAX_H,
  MARGIN_USED_TITLE,
  MarginModeCell,
  PageTail,
  SymbolCell,
  TableEmpty,
  TRADE_MARGIN_MODE_TITLE,
  useSymbolTones,
} from './shared';

/**
 * 成交行的保证金占用：服务端字段优先，行数据兜底（`|数量 × 开仓价| ÷ 杠杆`）。
 * 算不出来时返回 `null` → 表格显示 `—`，不伪造数字。
 */
function tradeMarginUsed(trade: TradeRecord): number | null {
  if (typeof trade.marginUsed === 'number' && Number.isFinite(trade.marginUsed)) return trade.marginUsed;
  const { quantity, entryPrice, leverage } = trade;
  if (!Number.isFinite(leverage) || leverage <= 0) return null;
  if (!Number.isFinite(entryPrice) || !Number.isFinite(quantity)) return null;
  if (entryPrice === 0 || quantity === 0) return null;
  return Math.abs(entryPrice * quantity) / Math.max(leverage, 1);
}

function tradeMarginTitle(trade: TradeRecord, marginUsed: number | null): string {
  if (marginUsed === null) return MARGIN_USED_TITLE;
  const { quantity, entryPrice, leverage } = trade;
  if (Number.isFinite(entryPrice) && Number.isFinite(quantity) && entryPrice > 0 && quantity > 0) {
    const notional = Math.abs(entryPrice * quantity);
    const levText = Number.isFinite(leverage) && leverage > 0 ? `${leverage}x · ` : '';
    return `占用保证金 ${fmtUsd(marginUsed, 2)}（${levText}名义价值 ${fmtUsd(notional, 2)}）`;
  }
  return MARGIN_USED_TITLE;
}

function scaleInMargin(item: PositionScaleIn, leverage: number): number | null {
  if (typeof item.marginUsed === 'number' && Number.isFinite(item.marginUsed) && item.marginUsed > 0) {
    return item.marginUsed;
  }
  if (Number.isFinite(leverage) && leverage > 0 && item.price > 0 && item.quantity > 0) {
    return Math.abs(item.price * item.quantity) / leverage;
  }
  return null;
}

/** 对账补录来源只在悬停时给出说明，不在表格中渲染告警徽章或底色。 */
const RECONCILED_TITLE =
  '这笔在机器人未运行期间平仓（例如交易所侧的止盈被触发），成交与盈亏取自交易所的成交历史，是真实记录。';

export function TradesTable({
  traderId,
  refreshToken,
  onSelectSymbol,
  collapsed = false,
  fillHeight = false,
  paging: providedPaging,
  liveMarginModes,
}: {
  traderId: number;
  refreshToken?: number;
  /** 点击币种名时把它送到上面的行情图表（可选；不传就是纯文本）。 */
  onSelectSymbol?: (symbol: string) => void;
  /** 收起态：只把滚动框的 `max-height` 改小 —— 理由见 `COLLAPSED_MAX_H`。 */
  collapsed?: boolean;
  /** 为真时撑满父容器（手动拖动底部高度时使用）。 */
  fillHeight?: boolean;
  /** 由容器预取好的分页实例。不传时组件内部自己建一套（向后兼容）。 */
  paging?: TablePaging<TradeRecord>;
  /** 「保证金模式」的兜底来源：当前持仓的 `symbol → marginType`。 */
  liveMarginModes?: ReadonlyMap<string, MarginMode> | null;
}) {
  const live = useEvents((s) => s.byTrader[traderId]?.trades);
  const query = usePolled((signal) => api.traderTrades(traderId, { limit: PAGE_LIMIT, signal }), {
    intervalMs: 15_000,
    enabled: !providedPaging,
    deps: [traderId, refreshToken],
  });

  const internalPaging = useTablePaging<TradeRecord>(
    traderId,
    api.traderTrades,
    query,
    live,
    (row) => row.closedAt,
    undefined,
    undefined,
    refreshToken,
  );

  const paging = providedPaging ?? internalPaging;
  const trades: TradeRecord[] = paging.rows;
  const symbolTones = useSymbolTones(trades.map((t) => t.symbol));
  const [expandedScaleInIds, setExpandedScaleInIds] = useState<Set<number>>(() => new Set());
  const toggleScaleIns = (tradeId: number) => {
    setExpandedScaleInIds((prev) => {
      const next = new Set(prev);
      if (next.has(tradeId)) next.delete(tradeId);
      else next.add(tradeId);
      return next;
    });
  };
  const showSpinner = useDelayedSpinner(paging.loading && !paging.hasLoadedOnce && trades.length === 0);

  if (paging.error !== null && trades.length === 0) {
    return (
      <div className="p-3">
        <ErrorNote>历史成交读取失败（这不等于没有成交）：{paging.error}</ErrorNote>
      </div>
    );
  }

  if (!paging.hasLoadedOnce && trades.length === 0) {
    if (showSpinner) return <Spinner3 label="正在加载成交记录" />;
    return <div className="py-8" aria-hidden />;
  }

  const showEmpty = trades.length === 0;
  const showPageTail = !showEmpty || paging.hasMore || paging.moreState === 'loading' || paging.moreState === 'error';

  const wins = trades.filter((trade) => trade.netPnl > 0).length;
  const totals: PnlCosts = trades.reduce<PnlCosts>(
    (sum, trade) => ({
      gross: sum.gross + trade.pnl,
      fees: sum.fees + trade.fee,
      funding: sum.funding - trade.fundingFee,
      net: sum.net + trade.netPnl,
    }),
    { gross: 0, fees: 0, funding: 0, net: 0 },
  );

  return (
    <div className={fillHeight ? 'flex min-h-0 flex-1 flex-col' : undefined}>
      {paging.error !== null && (
        <ErrorNote className="mb-2 shrink-0">
          读取失败，下面是上一次成功读到的记录：{paging.error}
        </ErrorNote>
      )}
      {!showEmpty && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-base-800 px-3 py-2 text-xs">
          <span className="text-ink-lo">
            {paging.hasMore ? `已加载 ${trades.length} 笔` : `${trades.length} 笔成交`} ·{' '}
            <span className="text-up">{wins} 盈</span> /{' '}
            <span className="text-down">{trades.length - wins} 亏</span>
          </span>
          <PnlBreakdown costs={totals} />
          <span className={`num ml-auto text-base font-semibold ${pnlColor(totals.net)}`} title={NET_PNL_FORMULA}>
            净额 {fmtUsdSigned(totals.net, 2)}
          </span>
        </div>
      )}
      <div
        ref={paging.scrollerRef}
        className={`scroll-x ${fillHeight ? 'min-h-0 flex-1' : collapsed ? COLLAPSED_MAX_H : EXPANDED_MAX_H} overflow-y-auto`}
      >
        {showEmpty ? (
          <TableEmpty
            message="暂无匹配成交记录。"
            hint={paging.hasMore ? '当前筛选仅覆盖已加载记录，可继续加载更早分页。' : '每笔平仓都会连同平仓原因一起持久化。'}
            action={
              paging.hasMore ? (
                <button type="button" onClick={paging.retry} className="text-xs text-accent hover:underline">
                  {paging.moreState === 'loading' ? '加载中…' : '加载更早记录'}
                </button>
              ) : undefined
            }
          />
        ) : (
          <>
            <div className="hidden md:block">
              <table className="w-full border-collapse">
                <thead className="sticky top-0 z-10 border-b border-base-800 bg-base-850">
                  <tr>
                    <th className="th" title="平仓时间与从开仓到平仓的持仓时长。">
                      平仓时间 / 时长
                    </th>
                    <th className="th">交易对</th>
                    <th className="th">方向 / 杠杆</th>
                    <th className="th text-right" title={MARGIN_USED_TITLE}>
                      保证金 / 数量
                    </th>
                    <th className="th" title={TRADE_MARGIN_MODE_TITLE.known}>
                      模式
                    </th>
                    <th className="th text-right" title="开仓均价与平仓均价（按两行紧凑展示）">
                      开 / 平仓价
                    </th>
                    <th className="th text-right" title="毛盈亏与双边手续费/资金费（悬停查看完整开/平/资金费拆解）">
                      毛盈亏 / 费用
                    </th>
                    <th className="th text-right">净盈亏 / %</th>
                    <th className="th">平仓原因</th>
              </tr>
            </thead>
            <tbody>
              {trades.map((trade) => {
                const costs = tradeCosts(trade);
                const reconciled = trade.source === 'reconciled' || trade.closeReason === 'reconciled';
                const marginUsed = tradeMarginUsed(trade);
                const marginTitle = tradeMarginTitle(trade, marginUsed);
                const scaleIns = trade.scaleIns ?? [];
                const isScaleInOpen = scaleIns.length > 0 && expandedScaleInIds.has(trade.id);
                const feeBreakdownTitle = `${pnlFormulaText(costs)}（开仓费 ${fmtSigned(-trade.entryFee, 4)} · 平仓费 ${fmtSigned(-trade.exitFee, 4)}${trade.fundingFee !== 0 ? ` · 资金费 ${fmtSigned(trade.fundingFee, 4)}` : ''}）`;
                return (
                  <Fragment key={trade.id}>
                  <tr
                    className="row-hover"
                    data-row-id={trade.id}
                  >
                    <td className="td whitespace-nowrap num" title={`平于 ${fmtDateTime(trade.closedAt)}（${timeAgo(trade.closedAt)}）`}>
                      <div className="text-ink-faint">{fmtDateTime(trade.closedAt)}</div>
                      <div className="text-xs text-ink-mid">持仓 {fmtDuration(trade.holdMinutes)}</div>
                    </td>
                    <td className="td font-semibold text-ink-hi">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <SymbolCell symbol={trade.symbol} onSelect={onSelectSymbol} tone={symbolTones.get(trade.symbol)} />
                        {scaleIns.length > 0 && (
                          <button
                            type="button"
                            aria-expanded={isScaleInOpen}
                            onClick={() => toggleScaleIns(trade.id)}
                            title={`本笔持仓期间共顺势加仓 ${scaleIns.length} 次，点击展开查看每笔加仓保证金与均价`}
                            className="inline-flex cursor-pointer items-center gap-0.5 rounded border border-up/40 bg-up/12 px-1.5 py-px text-[11px] font-semibold leading-tight text-up transition hover:bg-up/20"
                          >
                            加仓×{scaleIns.length}
                            {isScaleInOpen ? (
                              <ChevronDown aria-hidden className="h-3 w-3" />
                            ) : (
                              <ChevronRight aria-hidden className="h-3 w-3" />
                            )}
                          </button>
                        )}
                        {(() => {
                          const pb = formatPlaybookLabel(trade.playbook);
                          if (!pb) return null;
                          return (
                            <span
                              className="rounded border border-violet-400/35 bg-violet-500/12 px-1 py-px text-[10px] font-medium leading-tight text-violet-300 [[data-skin='light']_&]:border-violet-700/30 [[data-skin='light']_&]:bg-violet-500/10 [[data-skin='light']_&]:text-violet-800"
                              title={`策略剧本：${pb}`}
                            >
                              {pb}
                            </span>
                          );
                        })()}
                      </div>
                    </td>
                    <td className="td whitespace-nowrap">
                      <SideBadge side={trade.side} />
                      <span className="num ml-1 text-ink-faint">{trade.leverage}x</span>
                    </td>
                    <td className="td num text-right whitespace-nowrap" title={marginTitle}>
                      <div className="font-medium text-ink-hi">{fmtUsd(marginUsed, 2)}</div>
                      <div className="text-xs text-ink-lo">{fmtQty(trade.quantity)}</div>
                    </td>
                    <td className="td">
                      <MarginModeCell mode={trade.marginType} symbol={trade.symbol} liveBySymbol={liveMarginModes} />
                    </td>
                    <td className="td num text-right whitespace-nowrap">
                      <div>
                        <span className="text-ink-faint">开 </span>
                        {fmtPrice(trade.entryPrice)}
                      </div>
                      <div className="text-xs text-ink-mid">
                        <span className="text-ink-faint">平 </span>
                        {fmtPrice(trade.exitPrice)}
                      </div>
                    </td>
                    <td className="td num text-right whitespace-nowrap" title={feeBreakdownTitle}>
                      <div className="text-ink-lo">{fmtUsdSigned(trade.pnl, 2)}</div>
                      <div className="text-xs text-warn">
                        费 {fmtSigned(-trade.fee, 4)}
                        {trade.fundingFee !== 0 && (
                          <span className={`ml-1 ${pnlColor(trade.fundingFee)}`}>
                            · 资 {fmtSigned(trade.fundingFee, 4)}
                          </span>
                        )}
                      </div>
                    </td>
                    <td
                      className={`td num text-right whitespace-nowrap font-semibold ${pnlColor(trade.netPnl)}`}
                      title={feeBreakdownTitle}
                    >
                      <div>{fmtUsdSigned(trade.netPnl, 2)}</div>
                      <div className="text-xs font-normal opacity-75">{fmtPercent(trade.pnlPercent)}</div>
                    </td>
                    <td
                      className="td whitespace-nowrap"
                      title={
                        trade.closeReason === 'manual_partial'
                          ? `减仓（部分平仓）· 平于 ${timeAgo(trade.closedAt)} · 开仓至此次减仓持仓 ${fmtDuration(trade.holdMinutes)}`
                          : reconciled
                            ? RECONCILED_TITLE
                            : undefined
                      }
                    >
                      {trade.closeReason === 'manual_partial' ? (
                        <Badge tone="warn">减仓</Badge>
                      ) : (
                        <span className="text-ink-lo">
                          {closeReasonLabel(trade.closeReason, trade.netPnl)}
                        </span>
                      )}
                    </td>
                  </tr>
                  {isScaleInOpen && (
                    <tr className="bg-base-900/65">
                      <td colSpan={9} className="border-b border-base-800 px-3 py-2">
                        <div className="max-w-2xl rounded-lg border border-base-750 bg-base-850/85 p-2.5">
                          <div className="mb-1.5 flex items-center gap-2 text-xs">
                            <Badge tone="up">加仓明细</Badge>
                            <span className="num text-ink-mid">
                              持仓期间共顺势加仓 {scaleIns.length} 次（均价已加权合并计入本笔结算）
                            </span>
                          </div>
                          <table className="w-full border-collapse text-xs">
                            <thead>
                              <tr className="border-b border-base-750 text-ink-lo">
                                <th className="py-1 pr-3 text-left font-medium">加仓时间</th>
                                <th className="py-1 pr-3 text-right font-medium">加仓保证金 / 数量</th>
                                <th className="py-1 pr-3 text-right font-medium">加仓均价</th>
                                <th className="py-1 text-right font-medium">手续费</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-base-800/70">
                              {scaleIns.map((item) => {
                                const m = scaleInMargin(item, trade.leverage);
                                return (
                                  <tr key={item.id}>
                                    <td className="num whitespace-nowrap py-1 pr-3 text-ink-mid">
                                      {fmtDateTime(item.createdAt)}
                                    </td>
                                    <td
                                      className="num whitespace-nowrap py-1 pr-3 text-right"
                                      title={
                                        m !== null
                                          ? `加仓保证金 ${fmtUsd(m, 2)}（${trade.leverage}x · 名义价值 ${fmtUsd(Math.abs(item.price * item.quantity), 2)}）`
                                          : undefined
                                      }
                                    >
                                      {m !== null ? (
                                        <>
                                          <span className="font-medium text-ink-hi">{fmtUsd(m, 2)}</span>
                                          <span className="ml-1 text-[11px] text-ink-lo">· {fmtQty(item.quantity)}</span>
                                        </>
                                      ) : (
                                        <span className="font-medium text-ink-hi">{fmtQty(item.quantity)}</span>
                                      )}
                                    </td>
                                    <td className="num whitespace-nowrap py-1 pr-3 text-right text-ink-mid">
                                      @{fmtPrice(item.price)}
                                    </td>
                                    <td className="num whitespace-nowrap py-1 text-right text-warn">
                                      {fmtSigned(-item.fee, 4)}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* 移动端（< md）：历史成交卡片列表 */}
        <div className="space-y-2 p-2.5 md:hidden">
          {trades.map((trade) => {
            const costs = tradeCosts(trade);
            const reconciled = trade.source === 'reconciled' || trade.closeReason === 'reconciled';
            const marginUsed = tradeMarginUsed(trade);
            const feeBreakdownTitle = `${pnlFormulaText(costs)}（开仓费 ${fmtSigned(-trade.entryFee, 4)} · 平仓费 ${fmtSigned(-trade.exitFee, 4)}${trade.fundingFee !== 0 ? ` · 资金费 ${fmtSigned(trade.fundingFee, 4)}` : ''}）`;
            return (
              <div
                key={`m-${trade.id}`}
                className="rounded-lg border border-base-700 bg-base-850/75 p-3"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <SymbolCell symbol={trade.symbol} onSelect={onSelectSymbol} tone={symbolTones.get(trade.symbol)} />
                  <SideBadge side={trade.side} />
                  <span className="num text-xs text-ink-faint">{trade.leverage}x</span>
                  {(trade.scaleIns?.length ?? 0) > 0 && (
                    <Badge tone="up" title={`持仓期间共顺势加仓 ${trade.scaleIns!.length} 次`}>
                      加仓×{trade.scaleIns!.length}
                    </Badge>
                  )}
                  {(() => {
                    const pb = formatPlaybookLabel(trade.playbook);
                    if (!pb) return null;
                    return (
                      <span
                        className="rounded border border-violet-400/35 bg-violet-500/12 px-1 py-px text-[10px] font-medium leading-tight text-violet-300 [[data-skin='light']_&]:border-violet-700/30 [[data-skin='light']_&]:bg-violet-500/10 [[data-skin='light']_&]:text-violet-800"
                        title={`策略剧本：${pb}`}
                      >
                        {pb}
                      </span>
                    );
                  })()}
                  <div className={`num ml-auto text-right font-semibold ${pnlColor(trade.netPnl)}`} title={feeBreakdownTitle}>
                    <span className="text-sm">{fmtUsdSigned(trade.netPnl, 2)}</span>
                    <span className="ml-1 text-xs font-normal opacity-80">{fmtPercent(trade.pnlPercent)}</span>
                  </div>
                </div>

                <div className="num mt-1 flex flex-wrap items-center justify-between gap-2 border-b border-base-750 pb-2 text-[11px] text-ink-faint">
                  <span>
                    {fmtDateTime(trade.closedAt)} ({timeAgo(trade.closedAt)}) · 持仓{' '}
                    {fmtDuration(trade.holdMinutes)}
                  </span>
                  {trade.closeReason === 'manual_partial' ? (
                    <Badge tone="warn" title="减仓（部分平仓）">减仓</Badge>
                  ) : (
                    <span className="text-ink-mid" title={reconciled ? RECONCILED_TITLE : undefined}>
                      {closeReasonLabel(trade.closeReason, trade.netPnl)}
                    </span>
                  )}
                </div>

                <div className="num mt-2 grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[11px] text-ink-lo">开仓价</span>
                    <span className="font-medium text-ink-mid">{fmtPrice(trade.entryPrice)}</span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[11px] text-ink-lo">平仓价</span>
                    <span className="font-medium text-ink-hi">{fmtPrice(trade.exitPrice)}</span>
                  </div>
                  <div className="flex flex-col gap-0.5" title={tradeMarginTitle(trade, marginUsed)}>
                    <span className="text-[11px] text-ink-lo">保证金 / 数量</span>
                    <span className="font-medium text-ink-hi">
                      {fmtUsd(marginUsed, 2)}{' '}
                      <span className="font-normal text-ink-lo">· {fmtQty(trade.quantity)}</span>
                    </span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[11px] text-ink-lo">保证金模式</span>
                    <span className="font-medium text-ink-mid">
                      <MarginModeCell mode={trade.marginType} symbol={trade.symbol} liveBySymbol={liveMarginModes} />
                    </span>
                  </div>
                  <div className="col-span-2 flex items-center justify-between gap-2 border-t border-base-750/60 pt-1.5" title={feeBreakdownTitle}>
                    <span className="text-[11px] text-ink-lo">毛盈亏 / 费用</span>
                    <span className="text-ink-mid">
                      {fmtUsdSigned(trade.pnl, 2)} ·{' '}
                      <span className="text-warn">费 {fmtSigned(-trade.fee, 4)}</span>
                      {trade.fundingFee !== 0 && (
                        <span className={`ml-1 ${pnlColor(trade.fundingFee)}`}>
                          · 资 {fmtSigned(trade.fundingFee, 4)}
                        </span>
                      )}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
          </>
        )}

        {showPageTail && (
          <PageTail
            sentinelRef={paging.sentinelRef}
            hasMore={paging.hasMore}
            moreState={paging.moreState}
            moreError={paging.moreError}
            onRetry={paging.retry}
            noun="成交"
          />
        )}
      </div>
    </div>
  );
}
