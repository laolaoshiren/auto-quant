import { useMemo } from 'react';
import type { PositionView } from '@aq/shared';
import { api, type ManagedThesisView } from '../../lib/api';
import { useEvents } from '../../lib/store';
import { usePolled, type QueryState } from '../../lib/hooks';
import { Badge, Button, ErrorNote, Spinner3, cn, type Tone } from '../ui';
import { SideBadge } from '../Badges';
import {
  fmtDuration,
  fmtPercent,
  fmtPrice,
  fmtQty,
  fmtUsd,
  fmtUsdSigned,
  marginModeLabel,
  pnlColor,
} from '../../lib/format';
import { pickPositions } from '../../lib/pickPositions';
import { MAX_ROWS, useDelayedSpinner } from './useTablePaging';
import {
  CapNote,
  COLLAPSED_MAX_H,
  EXPANDED_MAX_H,
  SymbolCell,
  TableEmpty,
  useSymbolTones,
} from './shared';

function distancePercent(basePrice: number, level: number | null): string | null {
  if (level === null || !Number.isFinite(basePrice) || basePrice <= 0) return null;
  const percent = ((level - basePrice) / basePrice) * 100;
  return `${percent >= 0 ? '+' : ''}${percent.toFixed(2)}%`;
}

function fmtRMultiple(value: number): string {
  const sign = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${sign}${Math.abs(value).toFixed(1)}R`;
}

function computeRMultiple(
  pos: PositionView,
  thesis: ManagedThesisView | undefined,
): number | null {
  if (!thesis || !(thesis.initialStopLoss > 0)) return null;
  const baseEntry = thesis.entryPrice > 0 ? thesis.entryPrice : pos.entryPrice;
  const risk = Math.abs(baseEntry - thesis.initialStopLoss);
  const move = pos.side === 'long' ? pos.markPrice - baseEntry : baseEntry - pos.markPrice;
  return risk > 0 && pos.markPrice > 0 ? move / risk : null;
}

function resolveProtectionState(
  pos: PositionView,
  rMultiple: number | null,
): { label: string; tone: Tone; title: string; missingStop: boolean } {
  if (pos.protectionPending === true) {
    return {
      label: '挂单中',
      tone: 'muted',
      title: '刚开仓，止损/止盈单正在发往交易所（实测约 2 秒）。这不是「没有保护」，而是还没挂完。',
      missingStop: false,
    };
  }
  const stopLoss = pos.stopLoss;
  if (stopLoss === null || stopLoss === undefined || !(stopLoss > 0)) {
    return {
      label: '无保护',
      tone: 'down',
      title: '该持仓当前在交易所侧没有有效止损单。',
      missingStop: true,
    };
  }

  const isLong = pos.side === 'long';
  const entry = pos.entryPrice;
  if (entry > 0 && (isLong ? stopLoss > entry * 1.0015 : stopLoss < entry * 0.9985)) {
    if (rMultiple !== null && rMultiple >= 2.5) {
      return {
        label: '宽追踪 ≥2.5R',
        tone: 'up',
        title: '浮盈已达 ≥2.5R 且止损上移至盈利区，当前处于宽追踪保护阶段。',
        missingStop: false,
      };
    }
    return {
      label: '盈利锁损',
      tone: 'up',
      title: '止损已推进至开仓价盈利侧，已锁定部分利润。',
      missingStop: false,
    };
  }
  if (entry > 0 && (isLong ? stopLoss >= entry * 0.999 : stopLoss <= entry * 1.001)) {
    return {
      label: '已保本',
      tone: 'accent',
      title: '止损已上移至开仓成本线附近（保本护盾）。',
      missingStop: false,
    };
  }
  return {
    label: '硬止损',
    tone: 'neutral',
    title: '交易所侧已挂载硬止损保护单。',
    missingStop: false,
  };
}

export function PositionsTable({
  traderId,
  refreshToken = 0,
  query: externalQuery,
  onCloseRequest,
  onSelectSymbol,
  collapsed = false,
  fillHeight = false,
  openOrderCount = 0,
  onOpenOrdersTab,
  theses,
}: {
  traderId: number;
  /** 手工平仓等写操作后递增，触发持仓表立即重拉，不等待轮询。 */
  refreshToken?: number;
  /** 由外层容器共享的 `/positions` 查询结果；传入后不再另起重复轮询定时器。 */
  query?: QueryState<PositionView[]>;
  onCloseRequest: (symbol: string) => void;
  /** 点击币种名时把它送到上面的行情图表（可选；不传就是纯文本）。 */
  onSelectSymbol?: (symbol: string) => void;
  collapsed?: boolean;
  /** 为真时撑满父容器（手动拖动底部高度时使用）。 */
  fillHeight?: boolean;
  /** 当前待成交委托数量：空仓但有挂单时提供直达入口。 */
  openOrderCount?: number;
  onOpenOrdersTab?: () => void;
  /** 智能托管 2.0 活跃持仓论点：用于计算 R 倍数、峰值 R 与追踪保护状态。 */
  theses?: ManagedThesisView[];
}) {
  const live = useEvents((s) => s.byTrader[traderId]?.positions);
  const internalQuery = usePolled((signal) => api.traderPositions(traderId, signal), {
    intervalMs: 10_000,
    enabled: !externalQuery,
    deps: [traderId, refreshToken],
  });
  const query = externalQuery ?? internalQuery;

  const thesisMap = useMemo(() => {
    const map = new Map<string, ManagedThesisView>();
    for (const t of theses ?? []) {
      map.set(`${t.symbol}:${t.side}`, t);
    }
    return map;
  }, [theses]);

  // 实时查询优先，WebSocket 镜像只作兜底（与容器角标同源同序）。
  const positions: PositionView[] = pickPositions(query.data, live);
  const showSpinner = useDelayedSpinner(query.loading && query.updatedAt === null && positions.length === 0);
  const symbolTones = useSymbolTones(positions.slice(0, MAX_ROWS).map((p) => p.symbol));

  if (query.updatedAt === null && positions.length === 0) {
    if (query.error !== null) {
      return (
        <ErrorNote>持仓暂时读不到（不代表没有持仓）：{query.error}</ErrorNote>
      );
    }
    if (showSpinner) return <Spinner3 label="正在加载持仓" />;
    return <div className="py-8" aria-hidden />;
  }

  if (positions.length === 0) {
    if (query.error !== null) {
      return (
        <ErrorNote>持仓暂时读不到（不代表没有持仓）：{query.error}</ErrorNote>
      );
    }
    return (
      <TableEmpty
        message="暂无持仓"
        hint={
          openOrderCount > 0
            ? `当前有 ${openOrderCount} 笔待成交委托正在挂单等待入场。`
            : '当前保持空仓，等待满足策略条件时自动开仓。'
        }
        action={
          openOrderCount > 0 && onOpenOrdersTab ? (
            <Button size="sm" variant="ghost" onClick={onOpenOrdersTab}>
              查看 {openOrderCount} 笔当前委托 →
            </Button>
          ) : undefined
        }
      />
    );
  }

  const shown = positions.slice(0, MAX_ROWS);
  const ageSeconds =
    query.updatedAt === null ? null : Math.max(0, Math.round((Date.now() - query.updatedAt) / 1000));
  const scrollHeightClass = fillHeight
    ? 'min-h-0 flex-1'
    : collapsed
      ? COLLAPSED_MAX_H
      : EXPANDED_MAX_H;

  return (
    <div className={fillHeight ? 'flex min-h-0 flex-1 flex-col' : undefined}>
      {query.error !== null && (
        <ErrorNote className="mb-2 shrink-0">
          持仓暂时读不到{ageSeconds === null ? '' : `，下面是 ${ageSeconds} 秒前的读数`}：{query.error}
        </ErrorNote>
      )}

      {/* 桌面端紧凑数据表 */}
      <div className={cn('hidden md:block scroll-x overflow-y-auto', scrollHeightClass)}>
        <table className="w-full border-collapse">
          <thead className="sticky top-0 z-10 border-b border-base-800 bg-base-850">
            <tr>
              <th className="th">合约 / 保护</th>
              <th className="th">模式</th>
              <th className="th text-right">数量</th>
              <th className="th text-right">名义 / 保证金</th>
              <th className="th text-right">开仓价</th>
              <th className="th text-right">标记价</th>
              <th className="th text-right" title="止盈价及相对当前标记价的幅度">
                止盈
              </th>
              <th className="th text-right" title="止损价及相对当前标记价的幅度">
                止损
              </th>
              <th className="th text-right">强平价</th>
              <th className="th text-right">浮盈 / R倍数</th>
              <th className="th col-action-sticky">操作</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((position) => {
              const thesis = thesisMap.get(`${position.symbol}:${position.side}`);
              const rMultiple = computeRMultiple(position, thesis);
              const displayPeakR =
                thesis && Number.isFinite(thesis.peakR)
                  ? Math.max(thesis.peakR, rMultiple ?? thesis.peakR)
                  : null;
              const protection = resolveProtectionState(position, rMultiple);
              const protectionPending = position.protectionPending === true;
              const refPrice = position.markPrice > 0 ? position.markPrice : position.entryPrice;
              const stopDistance = position.stopLoss ? distancePercent(refPrice, position.stopLoss) : null;
              const targetDistance = position.takeProfit ? distancePercent(refPrice, position.takeProfit) : null;
              const heldText = fmtDuration((Date.now() - new Date(position.openedAt).getTime()) / 60_000);
              const stopTextColor = protection.missingStop
                ? 'font-semibold text-down'
                : protection.tone === 'up'
                  ? 'text-up'
                  : protection.tone === 'accent'
                    ? 'text-accent'
                    : 'text-down';

              return (
                <tr key={position.id} className="row-hover">
                  <td className="td">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <SymbolCell
                        symbol={position.symbol}
                        onSelect={onSelectSymbol}
                        tone={symbolTones.get(position.symbol)}
                      />
                      <SideBadge side={position.side} />
                      <Badge tone="muted" title="该持仓在交易所使用的杠杆倍数。">
                        {position.leverage}x
                      </Badge>
                      <Badge tone={protection.tone} title={protection.title}>
                        {protection.label}
                      </Badge>
                    </div>
                    <div className="num mt-0.5 text-xs text-ink-lo">
                      持仓 {heldText}
                    </div>
                  </td>

                  <td className="td">
                    <Badge
                      tone="muted"
                      title={
                        position.marginType
                          ? `该持仓在交易所的保证金模式：${marginModeLabel(position.marginType)}。实时读自交易所。`
                          : '暂时读不到该持仓的保证金模式（机器人未运行、或交易所未返回该字段）。'
                      }
                    >
                      {position.marginType ? marginModeLabel(position.marginType) : '—'}
                    </Badge>
                  </td>

                  <td className="td num text-right text-ink-hi">{fmtQty(position.quantity)}</td>

                  <td
                    className="td num text-right"
                    title="上行为持仓名义价值，下行为占用保证金（名义价值 ÷ 杠杆）。"
                  >
                    <div className="text-ink-hi">{fmtUsd(position.notional, 2)}</div>
                    <div className="text-xs text-ink-lo">保证金 {fmtUsd(position.marginUsed, 2)}</div>
                  </td>

                  <td className="td num text-right text-ink-mid">{fmtPrice(position.entryPrice)}</td>

                  <td className="td num text-right text-ink-hi">{fmtPrice(position.markPrice)}</td>

                  <td className="td num text-right">
                    <div className="text-base text-up">
                      {position.takeProfit
                        ? fmtPrice(position.takeProfit)
                        : protectionPending
                          ? '挂单中'
                          : '无'}
                    </div>
                    {targetDistance && (
                      <div className="text-xs text-ink-lo" title="止盈距当前标记价幅度">
                        {targetDistance}
                      </div>
                    )}
                  </td>

                  <td className="td num text-right">
                    <div className={cn('text-base', stopTextColor)}>
                      {position.stopLoss
                        ? fmtPrice(position.stopLoss)
                        : protectionPending
                          ? '挂单中'
                          : '无'}
                    </div>
                    {stopDistance && (
                      <div className="text-xs text-ink-lo" title="止损距当前标记价幅度">
                        {stopDistance}
                      </div>
                    )}
                  </td>

                  <td className={cn('td num text-right', position.liquidationPrice ? 'text-warn' : 'text-ink-lo')}>
                    {position.liquidationPrice ? fmtPrice(position.liquidationPrice) : '—'}
                  </td>

                  <td className="td num text-right">
                    <div className={cn('font-semibold', pnlColor(position.unrealizedPnl))}>
                      {fmtUsdSigned(position.unrealizedPnl, 2)}
                    </div>
                    <div className="flex items-center justify-end gap-1.5 text-xs">
                      <span className={pnlColor(position.unrealizedPnl)}>
                        {fmtPercent(position.unrealizedPnlPercent)}
                      </span>
                      {rMultiple !== null && (
                        <span
                          className={cn('font-semibold', pnlColor(rMultiple))}
                          title={`当前风险回报倍数（1R = 初始止损距离）${displayPeakR !== null ? ` · 持仓期间峰值 ${fmtRMultiple(displayPeakR)}` : ''}`}
                        >
                          {fmtRMultiple(rMultiple)}
                        </span>
                      )}
                      {displayPeakR !== null && (
                        <span className="text-ink-lo" title="该持仓论点存续期间达到的峰值 R 倍数">
                          峰{fmtRMultiple(displayPeakR)}
                        </span>
                      )}
                    </div>
                  </td>

                  <td className="td col-action-sticky">
                    <div className="flex items-center justify-end">
                      <Button
                        size="sm"
                        variant="danger"
                        className="btn-row-danger"
                        onClick={() => onCloseRequest(position.symbol)}
                        data-aq-tip="手工平仓该持仓"
                      >
                        平仓
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* 移动端响应式卡片视图（< md 自然展开，确保单张持仓卡片完整可见不被腰斩） */}
      <div className="space-y-2 p-2.5 md:hidden">
        {shown.map((position) => {
          const thesis = thesisMap.get(`${position.symbol}:${position.side}`);
          const rMultiple = computeRMultiple(position, thesis);
          const displayPeakR =
            thesis && Number.isFinite(thesis.peakR)
              ? Math.max(thesis.peakR, rMultiple ?? thesis.peakR)
              : null;
          const protection = resolveProtectionState(position, rMultiple);
          const protectionPending = position.protectionPending === true;
          const refPrice = position.markPrice > 0 ? position.markPrice : position.entryPrice;
          const stopDistance = position.stopLoss ? distancePercent(refPrice, position.stopLoss) : null;
          const targetDistance = position.takeProfit ? distancePercent(refPrice, position.takeProfit) : null;
          const heldText = fmtDuration((Date.now() - new Date(position.openedAt).getTime()) / 60_000);
          const stopTextColor = protection.missingStop
            ? 'font-semibold text-down'
            : protection.tone === 'up'
              ? 'text-up'
              : protection.tone === 'accent'
                ? 'text-accent'
                : 'text-down';

          return (
            <div
              key={position.id}
              className="rounded-lg border border-base-700 bg-base-850/75 p-3"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <SymbolCell
                  symbol={position.symbol}
                  onSelect={onSelectSymbol}
                  tone={symbolTones.get(position.symbol)}
                />
                <SideBadge side={position.side} />
                <Badge tone="muted">{position.leverage}x</Badge>
                <Badge tone={protection.tone} title={protection.title}>
                  {protection.label}
                </Badge>
                <Button
                  size="sm"
                  variant="danger"
                  className="btn-row-danger ml-auto"
                  onClick={() => onCloseRequest(position.symbol)}
                >
                  平仓
                </Button>
              </div>

              <div className="num mt-2 flex flex-wrap items-baseline justify-between gap-2 border-b border-base-750 pb-2 text-xs">
                <div className="flex items-baseline gap-2">
                  <span className={cn('text-base font-bold', pnlColor(position.unrealizedPnl))}>
                    {fmtUsdSigned(position.unrealizedPnl, 2)}
                  </span>
                  <span className={pnlColor(position.unrealizedPnl)}>
                    {fmtPercent(position.unrealizedPnlPercent)}
                  </span>
                  {rMultiple !== null && (
                    <span className={cn('font-semibold', pnlColor(rMultiple))}>
                      {fmtRMultiple(rMultiple)}
                    </span>
                  )}
                  {displayPeakR !== null && (
                    <span className="text-ink-lo">峰{fmtRMultiple(displayPeakR)}</span>
                  )}
                </div>
                <span className="text-ink-lo">
                  {position.marginType ? marginModeLabel(position.marginType) : '—'} · 持仓 {heldText}
                </span>
              </div>

              <div className="num mt-2 grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                <div className="flex flex-col gap-0.5">
                  <span className="text-[11px] text-ink-lo">开仓价</span>
                  <span className="font-medium text-ink-mid">{fmtPrice(position.entryPrice)}</span>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-[11px] text-ink-lo">标记价</span>
                  <span className="font-medium text-ink-hi">{fmtPrice(position.markPrice)}</span>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-[11px] text-ink-lo">止盈</span>
                  <span className="font-medium text-up">
                    {position.takeProfit ? fmtPrice(position.takeProfit) : protectionPending ? '挂单中' : '无'}
                    {targetDistance ? <span className="ml-1 text-ink-lo">{targetDistance}</span> : null}
                  </span>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-[11px] text-ink-lo">止损</span>
                  <span className={cn('font-medium', stopTextColor)}>
                    {position.stopLoss ? fmtPrice(position.stopLoss) : protectionPending ? '挂单中' : '无'}
                    {stopDistance ? <span className="ml-1 text-ink-lo">{stopDistance}</span> : null}
                  </span>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-[11px] text-ink-lo">数量 / 名义价值</span>
                  <span className="font-medium text-ink-mid">
                    {fmtQty(position.quantity)} · {fmtUsd(position.notional, 2)}
                  </span>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-[11px] text-ink-lo">保证金 / 强平价</span>
                  <span className="font-medium text-ink-mid">
                    {fmtUsd(position.marginUsed, 2)} /{' '}
                    <span className={position.liquidationPrice ? 'text-warn' : 'text-ink-lo'}>
                      {position.liquidationPrice ? fmtPrice(position.liquidationPrice) : '—'}
                    </span>
                  </span>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <CapNote shown={shown.length} total={positions.length} />
    </div>
  );
}
