import { Fragment, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { MarginMode, PositionView, TraderMode, V4SleeveSource } from '@aq/shared';
import { api, type ManagedThesisView } from '../../lib/api';
import { useEvents } from '../../lib/store';
import { usePolled, type QueryState } from '../../lib/hooks';
import { Badge, Button, ErrorNote, Spinner3, cn, type Tone } from '../ui';
import { SideBadge } from '../Badges';
import { V4SourceBadge } from '../V4PortfolioPanel';
import {
  fmtDateTime,
  fmtDuration,
  fmtPercent,
  fmtPrice,
  fmtQty,
  fmtSigned,
  fmtUsd,
  fmtUsdSigned,
  marginModeLabel,
  pnlColor,
  timeAgo,
} from '../../lib/format';
import { formatTakeProfitDisplay } from '../../lib/aiNative';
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
  return fmtPercent(percent, 2);
}

const FOREIGN_BADGE_TIP = '该持仓由同交易所账户下的其他机器人或手动在交易所开立，不属于本机器人管理。';
const FOREIGN_PROTECTION_TIP = '他机/手动持仓：不由本机器人管理止损单，请前往所属机器人或交易所查看保护状态。';
const FOREIGN_CLOSE_TIP = '该持仓属于同账户其他机器人或交易所手动仓位，不支持从本机器人平仓。';
const V4_REBALANCE_TP_TIP =
  'V5 四引擎机构组合不挂固定窄止盈单：宏观趋势 3.0、资金费套利 3.0、5日横截面动量与资金流突破每 24h 持续分批调仓，随信号衰减与费率回归自动换仓落袋。';
const V4_ACCRUED_FUNDING_TIP = '持仓期间累计未结资金费，平仓时统一结算入账，不重复计入';

function formatPartialRealizedPnl(value: number): string {
  const abs = Math.abs(value);
  return fmtUsdSigned(value, abs > 0 && abs < 0.01 ? 4 : 2);
}

function estimateMarginUsd(quantity: number, entryPrice: number, leverage: number): number | null {
  if (!Number.isFinite(quantity) || !Number.isFinite(entryPrice) || !Number.isFinite(leverage)) return null;
  if (quantity <= 0 || entryPrice <= 0 || leverage <= 0) return null;
  return Math.abs(quantity * entryPrice) / leverage;
}

function partialSummaryTip(pos: PositionView): string {
  const list = pos.partialCloses ?? [];
  if (list.length === 0) {
    return '该持仓尚未发生部分平仓；发生分批减仓/止盈后在此显示累计已落袋盈亏与减仓明细。';
  }
  const latest = list[0]!;
  const closedQty = pos.partialClosedQty ?? 0;
  const origQty = pos.quantity + closedQty;
  const closedMargin = estimateMarginUsd(closedQty, pos.entryPrice, pos.leverage);
  const origMargin = estimateMarginUsd(origQty, pos.entryPrice, pos.leverage);
  const sizeDesc =
    closedMargin !== null && origMargin !== null
      ? `累计已平保证金 ${fmtUsd(closedMargin, 2)} / 原仓 ${fmtUsd(origMargin, 2)}（数量 ${fmtQty(closedQty)} / ${fmtQty(origQty)}）`
      : `累计已平 ${fmtQty(closedQty)} / 原仓 ${fmtQty(origQty)}`;
  return (
    `共部分平仓 ${list.length} 笔（${sizeDesc}），` +
    `最近 1 笔在 ${timeAgo(latest.closedAt)}（${fmtDateTime(latest.closedAt)}，净 ${formatPartialRealizedPnl(latest.netPnl)}）。点击展开明细。`
  );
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

/**
 * 杠杆徽章按风险梯度着色（深浅主题均达 WCAG AA 对比度）：
 * ≤5x 青蓝稳健、6x–12x 琥珀中高倍、≥15x 警示红。
 */
function leverageBadgeStyle(leverage: number): { tone: Tone; className?: string } {
  if (leverage >= 15) return { tone: 'down' };
  if (leverage >= 6) {
    return {
      tone: 'warn',
      className:
        "border-amber-400/40 bg-amber-500/12 text-amber-300 [[data-skin='light']_&]:border-amber-700/35 [[data-skin='light']_&]:bg-amber-500/12 [[data-skin='light']_&]:text-amber-800",
    };
  }
  return {
    tone: 'accent',
    className:
      "border-sky-500/40 bg-sky-500/12 text-sky-300 [[data-skin='light']_&]:border-sky-700/35 [[data-skin='light']_&]:bg-sky-500/12 [[data-skin='light']_&]:text-sky-800",
  };
}

/**
 * 保证金模式徽章着色（与杠杆色相错开，一眼区分风险边界）：
 * 逐仓 = 淡紫隔离舱；全仓 = 橙红共享风险警示；未知 = 低调灰。
 */
function marginModeBadgeStyle(mode: MarginMode | null | undefined): { tone: Tone; className?: string } {
  if (mode === 'isolated') {
    return {
      tone: 'accent',
      className:
        "border-violet-400/40 bg-violet-500/12 text-violet-300 [[data-skin='light']_&]:border-violet-700/35 [[data-skin='light']_&]:bg-violet-500/12 [[data-skin='light']_&]:text-violet-800",
    };
  }
  if (mode === 'cross') {
    return {
      tone: 'warn',
      className:
        "border-orange-400/45 bg-orange-500/15 text-orange-300 [[data-skin='light']_&]:border-orange-700/40 [[data-skin='light']_&]:bg-orange-500/15 [[data-skin='light']_&]:text-orange-800",
    };
  }
  return { tone: 'muted' };
}

const HARD_STOP_BADGE_CLASS =
  "border-cyan-400/40 bg-cyan-500/12 text-cyan-300 [[data-skin='light']_&]:border-cyan-700/35 [[data-skin='light']_&]:bg-cyan-500/12 [[data-skin='light']_&]:text-cyan-800";

function resolveProtectionState(
  pos: PositionView,
  rMultiple: number | null,
): { label: string; tone: Tone; className?: string; title: string; missingStop: boolean } {
  if (pos.protectionPending === true) {
    return {
      label: '挂单中',
      tone: 'warn',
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
    tone: 'accent',
    className: HARD_STOP_BADGE_CLASS,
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
  onOpenTradesForSymbol,
  theses,
  traderMode,
  v4SourceBySymbol,
  v4AccruedFundingBySymbol,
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
  /** 跳转到「历史成交」并按当前持仓币种自动筛选。 */
  onOpenTradesForSymbol?: (symbol: string) => void;
  /** 智能托管 2.0 活跃持仓论点：用于判断追踪保护状态。 */
  theses?: ManagedThesisView[];
  /** 机器人运行模式（用于 V4 专属引擎归因徽章、「再平衡落袋」与实时未结资金费展示）。 */
  traderMode?: TraderMode;
  /** V4 多引擎归因映射（symbol -> carry / trend / csmom / both / multi）。 */
  v4SourceBySymbol?: ReadonlyMap<string, V4SleeveSource>;
  /** V4 持仓实时未结资金费兜底映射（优先使用 PositionView.accruedFundingUsd）。 */
  v4AccruedFundingBySymbol?: ReadonlyMap<string, number>;
}) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const toggleExpanded = (key: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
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
        <table className="aq-pos-table w-full border-collapse">
          <thead className="sticky top-0 z-10 border-b border-base-800 bg-base-850">
            <tr>
              <th className="th whitespace-nowrap">合约</th>
              <th className="th whitespace-nowrap">杠杆 / 模式</th>
              <th className="th whitespace-nowrap">保护状态</th>
              <th className="th whitespace-nowrap">持仓时长</th>
              <th className="th whitespace-nowrap text-right" title="该仓位占用的保证金（本金）= 名义价值 ÷ 杠杆">
                占用保证金
              </th>
              <th className="th whitespace-nowrap text-right">数量</th>
              <th className="th whitespace-nowrap text-right">开仓价</th>
              <th className="th whitespace-nowrap text-right">标记价</th>
              <th className="th whitespace-nowrap text-right" title="止盈价及相对当前标记价的幅度">
                止盈
              </th>
              <th className="th whitespace-nowrap text-right" title="止损价及相对当前标记价的幅度">
                止损
              </th>
              <th className="th whitespace-nowrap text-right">强平价</th>
              <th className="th whitespace-nowrap text-right">未实现盈亏</th>
              <th
                className="th whitespace-nowrap text-right"
                title="该持仓已发生部分平仓累计落袋的净盈亏；未发生部分平仓时显示 —，有减仓时可展开查看每笔时间与盈亏"
              >
                已实现盈亏
              </th>
              <th className="th col-action-sticky whitespace-nowrap">操作</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((position) => {
              const isForeign = position.id === 0;
              const thesis = isForeign ? undefined : thesisMap.get(`${position.symbol}:${position.side}`);
              const rMultiple = isForeign ? null : computeRMultiple(position, thesis);
              const partialCloses = position.partialCloses ?? [];
              const scaleIns = position.scaleIns ?? [];
              const partialQty = position.partialClosedQty ?? 0;
              const origQty = position.quantity + partialQty;
              const hasRealizedPnl =
                partialCloses.length > 0 &&
                typeof position.realizedPnl === 'number' &&
                Number.isFinite(position.realizedPnl);
              const rowKey = String(position.id || `${position.symbol}:${position.side}`);
              const isExpanded = expandedIds.has(rowKey);
              const protection = isForeign ? null : resolveProtectionState(position, rMultiple);
              const protectionPending = !isForeign && position.protectionPending === true;
              const refPrice = position.markPrice > 0 ? position.markPrice : position.entryPrice;
              const stopDistance = position.stopLoss && position.stopLoss > 0 ? distancePercent(refPrice, position.stopLoss) : null;
              const tpDisplay = formatTakeProfitDisplay(position.takeProfit, { isForeign, protectionPending });
              const targetDistance =
                tpDisplay.kind === 'price' && position.takeProfit
                  ? distancePercent(refPrice, position.takeProfit)
                  : null;
              const heldText = isForeign
                ? '—'
                : fmtDuration((Date.now() - new Date(position.openedAt).getTime()) / 60_000);
              const stopTextColor = isForeign
                ? position.stopLoss
                  ? 'text-ink-mid'
                  : 'text-ink-faint'
                : protection!.missingStop
                  ? 'font-semibold text-down'
                  : protection!.tone === 'up'
                    ? 'text-up'
                    : protection!.tone === 'warn'
                      ? 'text-warn'
                      : protection!.label === '已保本'
                        ? "text-sky-400 [[data-skin='light']_&]:text-sky-700"
                        : 'text-down';

              return (
                <Fragment key={rowKey}>
                  <tr className="row-hover">
                    <td className="td whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <SymbolCell
                          symbol={position.symbol}
                          onSelect={onSelectSymbol}
                          tone={symbolTones.get(position.symbol)}
                        />
                        <SideBadge side={position.side} />
                        {traderMode === 'portfolio_quant' &&
                          !isForeign &&
                          v4SourceBySymbol?.get(position.symbol) && (
                            <V4SourceBadge
                              source={v4SourceBySymbol.get(position.symbol)!}
                              compact
                            />
                          )}
                        {scaleIns.length > 0 && (
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            onClick={() => toggleExpanded(rowKey)}
                            title={`本持仓已顺势加仓 ${scaleIns.length} 次，点击展开查看明细`}
                            className="inline-flex cursor-pointer items-center gap-0.5 rounded border border-up/40 bg-up/12 px-1.5 py-px text-[11px] font-semibold leading-tight text-up transition hover:bg-up/20"
                          >
                            加仓×{scaleIns.length}
                            {isExpanded ? (
                              <ChevronDown aria-hidden className="h-3 w-3" />
                            ) : (
                              <ChevronRight aria-hidden className="h-3 w-3" />
                            )}
                          </button>
                        )}
                        {isForeign && (
                          <Badge tone="muted" title={FOREIGN_BADGE_TIP}>
                            他机/手动
                          </Badge>
                        )}
                      </div>
                    </td>

                    <td className="td whitespace-nowrap">
                      <div className="flex items-center gap-1">
                        {(() => {
                          const levStyle = leverageBadgeStyle(position.leverage);
                          const modeStyle = marginModeBadgeStyle(position.marginType);
                          return (
                            <>
                              <Badge
                                tone={levStyle.tone}
                                className={levStyle.className}
                                title="该持仓在交易所使用的杠杆倍数。"
                              >
                                {position.leverage}x
                              </Badge>
                              <Badge
                                tone={modeStyle.tone}
                                className={modeStyle.className}
                                title={
                                  position.marginType
                                    ? `该持仓在交易所的保证金模式：${marginModeLabel(position.marginType)}。实时读自交易所。`
                                    : '暂时读不到该持仓的保证金模式（机器人未运行、或交易所未返回该字段）。'
                                }
                              >
                                {position.marginType ? marginModeLabel(position.marginType) : '—'}
                              </Badge>
                            </>
                          );
                        })()}
                      </div>
                    </td>

                    <td className="td whitespace-nowrap">
                      {isForeign ? (
                        <span
                          className="cursor-help text-ink-faint"
                          title={FOREIGN_PROTECTION_TIP}
                          data-aq-tip={FOREIGN_PROTECTION_TIP}
                        >
                          —
                        </span>
                      ) : (
                        <Badge tone={protection!.tone} className={protection!.className} title={protection!.title}>
                          {protection!.label}
                        </Badge>
                      )}
                    </td>

                    <td className={cn('td num whitespace-nowrap', isForeign ? 'text-ink-faint' : 'text-ink-mid')}>
                      {heldText}
                    </td>

                    <td
                      className="td num whitespace-nowrap text-right"
                      title={`占用保证金 ${fmtUsd(position.marginUsed, 2)}（${position.leverage}x · 名义价值 ${fmtUsd(position.notional, 2)}）`}
                    >
                      <div className="font-semibold text-ink-hi">{fmtUsd(position.marginUsed, 2)}</div>
                      {partialQty > 0 && (() => {
                        const origMargin = estimateMarginUsd(origQty, position.entryPrice, position.leverage);
                        if (origMargin === null) return null;
                        return (
                          <div className="text-[11px] text-ink-lo">
                            原 {fmtUsd(origMargin, 2)}
                          </div>
                        );
                      })()}
                    </td>

                    <td className="td num whitespace-nowrap text-right text-ink-mid">
                      <div>{fmtQty(position.quantity)}</div>
                      {partialQty > 0 && (
                        <div
                          className="text-[11px] text-ink-lo"
                          title={`原开仓总计 ${fmtQty(origQty)} · 已部分平仓 ${fmtQty(partialQty)} · 当前余仓 ${fmtQty(position.quantity)}`}
                        >
                          已平 {fmtQty(partialQty)} / 原 {fmtQty(origQty)}
                        </div>
                      )}
                    </td>

                    <td className="td num whitespace-nowrap text-right text-ink-mid">{fmtPrice(position.entryPrice)}</td>

                    <td className="td num whitespace-nowrap text-right text-ink-hi">{fmtPrice(position.markPrice)}</td>

                    <td className="td num whitespace-nowrap text-right">
                      {tpDisplay.kind === 'trailing' ? (
                        traderMode === 'portfolio_quant' ? (
                          <span
                            className="inline-flex cursor-help items-center whitespace-nowrap rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-emerald-300 [[data-skin='light']_&]:border-emerald-700/30 [[data-skin='light']_&]:bg-emerald-500/12 [[data-skin='light']_&]:text-emerald-800"
                            title={V4_REBALANCE_TP_TIP}
                            data-aq-tip={V4_REBALANCE_TP_TIP}
                          >
                            再平衡落袋
                          </span>
                        ) : (
                          <Badge
                            tone="muted"
                            className="cursor-help text-[11px]"
                            title={tpDisplay.title}
                            data-aq-tip={tpDisplay.title}
                          >
                            {tpDisplay.text}
                          </Badge>
                        )
                      ) : (
                        <div
                          className={cn(
                            'text-[14px] font-semibold leading-tight',
                            tpDisplay.kind === 'foreign'
                              ? 'text-ink-faint'
                              : tpDisplay.kind === 'pending'
                                ? 'text-warn'
                                : 'text-up',
                          )}
                        >
                          {tpDisplay.text}
                        </div>
                      )}
                      {targetDistance && (
                        <div className="mt-0.5 text-[12px] font-medium leading-tight text-ink-lo" title="止盈距当前标记价幅度">
                          {targetDistance}
                        </div>
                      )}
                    </td>

                    <td className="td num whitespace-nowrap text-right">
                      <div className={cn('text-[14px] font-semibold leading-tight', stopTextColor)}>
                        {position.stopLoss
                          ? fmtPrice(position.stopLoss)
                          : isForeign
                            ? '—'
                            : protectionPending
                              ? '挂单中'
                              : '无'}
                      </div>
                      {stopDistance && (
                        <div className="mt-0.5 text-[12px] font-medium leading-tight text-ink-lo" title="止损距当前标记价幅度">
                          {stopDistance}
                        </div>
                      )}
                    </td>

                    <td className={cn('td num whitespace-nowrap text-right', position.liquidationPrice ? 'text-warn' : 'text-ink-lo')}>
                      {position.liquidationPrice ? fmtPrice(position.liquidationPrice) : '—'}
                    </td>

                    <td className="td num whitespace-nowrap text-right">
                      <div className={cn('text-[14px] font-semibold leading-tight', pnlColor(position.unrealizedPnl))}>
                        {fmtUsdSigned(position.unrealizedPnl, 2)}
                      </div>
                      <div className={cn('mt-0.5 text-[12px] font-medium leading-tight', pnlColor(position.unrealizedPnl))}>
                        {fmtPercent(position.unrealizedPnlPercent)}
                      </div>
                      {(() => {
                        if (traderMode !== 'portfolio_quant' || isForeign) return null;
                        const accruedFunding =
                          typeof position.accruedFundingUsd === 'number' && Number.isFinite(position.accruedFundingUsd)
                            ? position.accruedFundingUsd
                            : v4AccruedFundingBySymbol?.get(position.symbol);
                        if (typeof accruedFunding !== 'number' || Math.abs(accruedFunding) < 0.005) return null;
                        return (
                          <div
                            className={cn(
                              'mt-0.5 cursor-help text-[10.5px] font-medium leading-tight opacity-90',
                              pnlColor(accruedFunding),
                            )}
                            title={V4_ACCRUED_FUNDING_TIP}
                            data-aq-tip={V4_ACCRUED_FUNDING_TIP}
                          >
                            资 {fmtUsdSigned(accruedFunding, 2)}
                          </div>
                        );
                      })()}
                    </td>

                    <td className="td num whitespace-nowrap text-right">
                      {hasRealizedPnl ? (
                        <div className="flex flex-col items-end">
                          <span
                            className={cn('font-semibold', pnlColor(position.realizedPnl!))}
                            data-aq-tip={partialSummaryTip(position)}
                          >
                            {formatPartialRealizedPnl(position.realizedPnl!)}
                          </span>
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            onClick={() => toggleExpanded(rowKey)}
                            className="mt-0.5 inline-flex cursor-pointer items-center gap-0.5 text-[11px] font-medium text-accent hover:underline"
                            title="展开查看该持仓的全部部分平仓明细"
                          >
                            已平 {partialCloses.length} 次
                            {isExpanded ? (
                              <ChevronDown aria-hidden className="h-3 w-3" />
                            ) : (
                              <ChevronRight aria-hidden className="h-3 w-3" />
                            )}
                          </button>
                        </div>
                      ) : (
                        <span className="cursor-help text-ink-faint" data-aq-tip={partialSummaryTip(position)}>
                          —
                        </span>
                      )}
                    </td>

                    <td className="td col-action-sticky whitespace-nowrap">
                      <div className="flex items-center justify-end">
                        {isForeign ? (
                          <span
                            className="inline-flex cursor-not-allowed"
                            data-aq-tip={FOREIGN_CLOSE_TIP}
                            title={FOREIGN_CLOSE_TIP}
                          >
                            <Button size="sm" variant="danger" className="btn-row-danger" disabled>
                              平仓
                            </Button>
                          </span>
                        ) : (
                          <Button
                            size="sm"
                            variant="danger"
                            className="btn-row-danger"
                            onClick={() => onCloseRequest(position.symbol)}
                            data-aq-tip="手工平仓该持仓"
                          >
                            平仓
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>

                  {isExpanded && (scaleIns.length > 0 || partialCloses.length > 0) && (
                    <tr className="bg-base-900/65">
                      <td colSpan={14} className="border-b border-base-800 px-3 py-2.5">
                        <div className="sticky left-3 max-w-3xl space-y-2.5">
                        {scaleIns.length > 0 && (
                          <div className="rounded-lg border border-base-750 bg-base-850/85 p-2.5">
                            <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                              <Badge tone="up">加仓明细</Badge>
                              <span className="num text-ink-mid">
                                共顺势加仓 {scaleIns.length} 次（均价已加权合并）
                              </span>
                            </div>
                            <div className="overflow-x-auto">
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
                                    const m =
                                      typeof item.marginUsed === 'number' && item.marginUsed > 0
                                        ? item.marginUsed
                                        : estimateMarginUsd(item.quantity, item.price, position.leverage);
                                    return (
                                      <tr key={item.id}>
                                        <td className="num whitespace-nowrap py-1.5 pr-3 text-ink-mid">
                                          <span>{fmtDateTime(item.createdAt)}</span>
                                          <span className="ml-1.5 text-[11px] text-ink-faint">
                                            ({timeAgo(item.createdAt)})
                                          </span>
                                        </td>
                                        <td
                                          className="num whitespace-nowrap py-1.5 pr-3 text-right"
                                          title={
                                            m !== null
                                              ? `加仓保证金 ${fmtUsd(m, 2)}（${position.leverage}x · 名义价值 ${fmtUsd(Math.abs(item.quantity * item.price), 2)}）`
                                              : undefined
                                          }
                                        >
                                          {m !== null ? (
                                            <>
                                              <span className="font-medium text-ink-hi">{fmtUsd(m, 2)}</span>
                                              <span className="ml-1 text-[11px] text-ink-lo">
                                                · {fmtQty(item.quantity)}
                                              </span>
                                            </>
                                          ) : (
                                            <span className="font-medium text-ink-hi">{fmtQty(item.quantity)}</span>
                                          )}
                                        </td>
                                        <td className="num whitespace-nowrap py-1.5 pr-3 text-right text-ink-mid">
                                          @{fmtPrice(item.price)}
                                        </td>
                                        <td className="num whitespace-nowrap py-1.5 text-right text-warn">
                                          {fmtSigned(-item.fee, 4)}
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        )}
                        {partialCloses.length > 0 && (
                        <div className="rounded-lg border border-base-750 bg-base-850/85 p-2.5">
                          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge tone="warn">减仓（部分平仓）明细</Badge>
                              <span className="num text-ink-mid">
                                {(() => {
                                  const closedMargin = estimateMarginUsd(partialQty, position.entryPrice, position.leverage);
                                  const origMargin = estimateMarginUsd(origQty, position.entryPrice, position.leverage);
                                  if (closedMargin !== null && origMargin !== null) {
                                    return (
                                      <>
                                        共 {partialCloses.length} 笔 · 累计已平保证金{' '}
                                        <span className="text-ink-hi">{fmtUsd(closedMargin, 2)}</span> / 原仓{' '}
                                        {fmtUsd(origMargin, 2)}{' '}
                                        <span className="text-ink-lo">
                                          ({fmtQty(partialQty)} / {fmtQty(origQty)})
                                        </span>
                                      </>
                                    );
                                  }
                                  return (
                                    <>
                                      共 {partialCloses.length} 笔 · 累计已平 {fmtQty(partialQty)} / 原仓{' '}
                                      {fmtQty(origQty)}
                                    </>
                                  );
                                })()}
                              </span>
                              {hasRealizedPnl && (
                                <span className={cn('num font-semibold', pnlColor(position.realizedPnl!))}>
                                  累计净盈亏 {formatPartialRealizedPnl(position.realizedPnl!)}
                                </span>
                              )}
                            </div>
                            {onOpenTradesForSymbol && (
                              <button
                                type="button"
                                onClick={() => onOpenTradesForSymbol(position.symbol)}
                                className="cursor-pointer text-xs font-medium text-accent hover:underline"
                              >
                                在历史成交查看 →
                              </button>
                            )}
                          </div>
                          <div className="overflow-x-auto">
                            <table className="w-full border-collapse text-xs">
                              <thead>
                                <tr className="border-b border-base-750 text-ink-lo">
                                  <th className="py-1 pr-3 text-left font-medium">平仓时间</th>
                                  <th className="py-1 pr-3 text-left font-medium">当时持仓时长</th>
                                  <th className="py-1 pr-3 text-right font-medium" title="按原开仓均价与杠杆折算的释放保证金及对应数量">
                                    平仓保证金 / 数量
                                  </th>
                                  <th className="py-1 pr-3 text-right font-medium">成交均价</th>
                                  <th className="py-1 pr-3 text-right font-medium">毛盈亏 / 费用</th>
                                  <th className="py-1 text-right font-medium">净盈亏 / %</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-base-800/70">
                                {partialCloses.map((item) => (
                                  <tr key={item.id}>
                                    <td className="num whitespace-nowrap py-1.5 pr-3 text-ink-mid">
                                      <span>{fmtDateTime(item.closedAt)}</span>
                                      <span className="ml-1.5 text-[11px] text-ink-faint">
                                        ({timeAgo(item.closedAt)})
                                      </span>
                                    </td>
                                    <td className="num whitespace-nowrap py-1.5 pr-3 text-ink-lo">
                                      {fmtDuration(item.holdMinutes)}
                                    </td>
                                    <td
                                      className="num whitespace-nowrap py-1.5 pr-3 text-right"
                                      title={(() => {
                                        const m = estimateMarginUsd(item.quantity, position.entryPrice, position.leverage);
                                        if (m === null) return undefined;
                                        return `释放保证金 ${fmtUsd(m, 2)}（${position.leverage}x · 名义价值 ${fmtUsd(Math.abs(item.quantity * position.entryPrice), 2)}）`;
                                      })()}
                                    >
                                      {(() => {
                                        const m = estimateMarginUsd(item.quantity, position.entryPrice, position.leverage);
                                        return m !== null ? (
                                          <>
                                            <span className="font-medium text-ink-hi">{fmtUsd(m, 2)}</span>
                                            <span className="ml-1 text-[11px] text-ink-lo">
                                              · {fmtQty(item.quantity)}
                                            </span>
                                          </>
                                        ) : (
                                          <span className="font-medium text-ink-hi">{fmtQty(item.quantity)}</span>
                                        );
                                      })()}
                                    </td>
                                    <td className="num whitespace-nowrap py-1.5 pr-3 text-right text-ink-mid">
                                      @{fmtPrice(item.exitPrice)}
                                    </td>
                                    <td className="num whitespace-nowrap py-1.5 pr-3 text-right">
                                      <span className="text-ink-lo">{fmtUsdSigned(item.grossPnl, 2)}</span>
                                      <span className="ml-1.5 text-[11px] text-warn">
                                        费 {fmtSigned(-item.fee, 4)}
                                      </span>
                                    </td>
                                    <td
                                      className={cn(
                                        'num whitespace-nowrap py-1.5 text-right font-semibold',
                                        pnlColor(item.netPnl),
                                      )}
                                    >
                                      <span>{formatPartialRealizedPnl(item.netPnl)}</span>
                                      <span className="ml-1.5 text-[11px] font-normal opacity-80">
                                        {fmtPercent(item.pnlPercent)}
                                      </span>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                        )}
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

      {/* 移动端响应式卡片视图（< md 自然展开，确保单张持仓卡片完整可见不被腰斩） */}
      <div className="space-y-2 p-2.5 md:hidden">
        {shown.map((position) => {
          const isForeign = position.id === 0;
          const thesis = isForeign ? undefined : thesisMap.get(`${position.symbol}:${position.side}`);
          const rMultiple = isForeign ? null : computeRMultiple(position, thesis);
          const partialCloses = position.partialCloses ?? [];
          const partialQty = position.partialClosedQty ?? 0;
          const origQty = position.quantity + partialQty;
          const hasRealizedPnl =
            partialCloses.length > 0 &&
            typeof position.realizedPnl === 'number' &&
            Number.isFinite(position.realizedPnl);
          const rowKey = String(position.id || `${position.symbol}:${position.side}`);
          const isExpanded = expandedIds.has(rowKey);
          const protection = isForeign ? null : resolveProtectionState(position, rMultiple);
          const protectionPending = !isForeign && position.protectionPending === true;
          const refPrice = position.markPrice > 0 ? position.markPrice : position.entryPrice;
          const stopDistance = position.stopLoss && position.stopLoss > 0 ? distancePercent(refPrice, position.stopLoss) : null;
          const tpDisplay = formatTakeProfitDisplay(position.takeProfit, { isForeign, protectionPending });
          const targetDistance =
            tpDisplay.kind === 'price' && position.takeProfit
              ? distancePercent(refPrice, position.takeProfit)
              : null;
          const heldText = isForeign
            ? '—'
            : fmtDuration((Date.now() - new Date(position.openedAt).getTime()) / 60_000);
          const stopTextColor = isForeign
            ? position.stopLoss
              ? 'text-ink-mid'
              : 'text-ink-faint'
            : protection!.missingStop
              ? 'font-semibold text-down'
              : protection!.tone === 'up'
                ? 'text-up'
                : protection!.tone === 'accent'
                  ? 'text-accent'
                  : 'text-down';

          return (
            <div
              key={rowKey}
              className="rounded-lg border border-base-700 bg-base-850/75 p-3"
            >
              <div className="flex items-center gap-1.5">
                <SymbolCell
                  symbol={position.symbol}
                  onSelect={onSelectSymbol}
                  tone={symbolTones.get(position.symbol)}
                />
                <SideBadge side={position.side} />
                {traderMode === 'portfolio_quant' &&
                  !isForeign &&
                  v4SourceBySymbol?.get(position.symbol) && (
                    <V4SourceBadge
                      source={v4SourceBySymbol.get(position.symbol)!}
                      compact
                    />
                  )}
                {isForeign && (
                  <Badge tone="muted" title={FOREIGN_BADGE_TIP}>
                    他机/手动
                  </Badge>
                )}
                {isForeign ? (
                  <span
                    className="ml-auto inline-flex cursor-not-allowed"
                    data-aq-tip={FOREIGN_CLOSE_TIP}
                    title={FOREIGN_CLOSE_TIP}
                  >
                    <Button size="sm" variant="danger" className="btn-row-danger" disabled>
                      平仓
                    </Button>
                  </span>
                ) : (
                  <Button
                    size="sm"
                    variant="danger"
                    className="btn-row-danger ml-auto"
                    onClick={() => onCloseRequest(position.symbol)}
                  >
                    平仓
                  </Button>
                )}
              </div>

              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                {(() => {
                  const levStyle = leverageBadgeStyle(position.leverage);
                  const modeStyle = marginModeBadgeStyle(position.marginType);
                  return (
                    <>
                      <Badge tone={levStyle.tone} className={levStyle.className}>
                        {position.leverage}x
                      </Badge>
                      <Badge tone={modeStyle.tone} className={modeStyle.className}>
                        {position.marginType ? marginModeLabel(position.marginType) : '—'}
                      </Badge>
                    </>
                  );
                })()}
                {isForeign ? (
                  <span
                    className="cursor-help text-[11px] text-ink-faint"
                    title={FOREIGN_PROTECTION_TIP}
                    data-aq-tip={FOREIGN_PROTECTION_TIP}
                  >
                    保护 —
                  </span>
                ) : (
                  <Badge tone={protection!.tone} className={protection!.className} title={protection!.title}>
                    {protection!.label}
                  </Badge>
                )}
                <span className={cn('num ml-auto text-[11px]', isForeign ? 'text-ink-faint' : 'text-ink-lo')}>
                  持仓 {heldText}
                </span>
              </div>

              <div className="num mt-2 grid grid-cols-2 gap-3 border-y border-base-750 py-2">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[10.5px] text-ink-lo">未实现盈亏</span>
                  <span className={cn('truncate text-sm font-bold leading-tight', pnlColor(position.unrealizedPnl))}>
                    {fmtUsdSigned(position.unrealizedPnl, 2)}
                  </span>
                  <span className={cn('text-[11px]', pnlColor(position.unrealizedPnl))}>
                    {fmtPercent(position.unrealizedPnlPercent)}
                  </span>
                  {(() => {
                    if (traderMode !== 'portfolio_quant' || isForeign) return null;
                    const accruedFunding =
                      typeof position.accruedFundingUsd === 'number' && Number.isFinite(position.accruedFundingUsd)
                        ? position.accruedFundingUsd
                        : v4AccruedFundingBySymbol?.get(position.symbol);
                    if (typeof accruedFunding !== 'number' || Math.abs(accruedFunding) < 0.005) return null;
                    return (
                      <span
                        className={cn(
                          'cursor-help text-[10.5px] font-medium leading-tight opacity-90',
                          pnlColor(accruedFunding),
                        )}
                        title={V4_ACCRUED_FUNDING_TIP}
                        data-aq-tip={V4_ACCRUED_FUNDING_TIP}
                      >
                        资 {fmtUsdSigned(accruedFunding, 2)}
                      </span>
                    );
                  })()}
                </div>

                <div className="flex min-w-0 flex-col items-end gap-0.5 text-right">
                  <span className="text-[10.5px] text-ink-lo">已实现盈亏</span>
                  {hasRealizedPnl ? (
                    <>
                      <span
                        className={cn('truncate text-sm font-bold leading-tight', pnlColor(position.realizedPnl!))}
                      >
                        {formatPartialRealizedPnl(position.realizedPnl!)}
                      </span>
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        onClick={() => toggleExpanded(rowKey)}
                        className="inline-flex cursor-pointer items-center gap-0.5 text-[11px] font-medium text-accent hover:underline"
                      >
                        已平 {partialCloses.length} 次
                        {isExpanded ? (
                          <ChevronDown aria-hidden className="h-3 w-3" />
                        ) : (
                          <ChevronRight aria-hidden className="h-3 w-3" />
                        )}
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="text-sm font-bold leading-tight text-ink-faint">—</span>
                      <span className="text-[10.5px] text-ink-faint">暂无部分平仓</span>
                    </>
                  )}
                </div>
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
                  {tpDisplay.kind === 'trailing' ? (
                    <span className="inline-flex items-center">
                      {traderMode === 'portfolio_quant' ? (
                        <span
                          className="inline-flex cursor-help items-center whitespace-nowrap rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-emerald-300 [[data-skin='light']_&]:border-emerald-700/30 [[data-skin='light']_&]:bg-emerald-500/12 [[data-skin='light']_&]:text-emerald-800"
                          title={V4_REBALANCE_TP_TIP}
                          data-aq-tip={V4_REBALANCE_TP_TIP}
                        >
                          再平衡落袋
                        </span>
                      ) : (
                        <Badge
                          tone="muted"
                          className="cursor-help text-[11px]"
                          title={tpDisplay.title}
                          data-aq-tip={tpDisplay.title}
                        >
                          {tpDisplay.text}
                        </Badge>
                      )}
                    </span>
                  ) : (
                    <span
                      className={cn(
                        'font-medium',
                        tpDisplay.kind === 'foreign'
                          ? 'text-ink-faint'
                          : tpDisplay.kind === 'pending'
                            ? 'text-warn'
                            : 'text-up',
                      )}
                    >
                      {tpDisplay.text}
                      {targetDistance ? <span className="ml-1 text-ink-lo">{targetDistance}</span> : null}
                    </span>
                  )}
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-[11px] text-ink-lo">止损</span>
                  <span className={cn('font-medium', stopTextColor)}>
                    {position.stopLoss
                      ? fmtPrice(position.stopLoss)
                      : isForeign
                        ? '—'
                        : protectionPending
                          ? '挂单中'
                          : '无'}
                    {stopDistance ? <span className="ml-1 text-ink-lo">{stopDistance}</span> : null}
                  </span>
                </div>
                <div
                  className="flex flex-col gap-0.5"
                  title={`占用保证金 ${fmtUsd(position.marginUsed, 2)}（${position.leverage}x · 名义价值 ${fmtUsd(position.notional, 2)}）`}
                >
                  <span className="text-[11px] text-ink-lo">占用保证金</span>
                  <span className="text-[13px] font-semibold leading-tight text-ink-hi">
                    {fmtUsd(position.marginUsed, 2)}
                  </span>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-[11px] text-ink-lo">数量 / 强平价</span>
                  <span className="font-medium text-ink-mid">
                    {fmtQty(position.quantity)} /{' '}
                    <span className={position.liquidationPrice ? 'text-warn' : 'text-ink-lo'}>
                      {position.liquidationPrice ? fmtPrice(position.liquidationPrice) : '—'}
                    </span>
                  </span>
                  {partialQty > 0 && (
                    <span className="text-[11px] text-ink-lo">
                      已平 {fmtQty(partialQty)} / 原 {fmtQty(origQty)}
                    </span>
                  )}
                </div>
              </div>

              {isExpanded && partialCloses.length > 0 && (
                <div className="mt-2.5 space-y-1.5 border-t border-base-750 pt-2">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <Badge tone="warn">部分平仓明细 · {partialCloses.length} 笔</Badge>
                    {onOpenTradesForSymbol && (
                      <button
                        type="button"
                        onClick={() => onOpenTradesForSymbol(position.symbol)}
                        className="cursor-pointer text-[11px] font-medium text-accent hover:underline"
                      >
                        在历史成交查看 →
                      </button>
                    )}
                  </div>
                  {partialCloses.map((item) => (
                    <div
                      key={`m-pc-${item.id}`}
                      className="num rounded-md border border-base-750/90 bg-base-900/55 px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-ink-mid">
                          {fmtDateTime(item.closedAt)}{' '}
                          <span className="text-ink-faint">({timeAgo(item.closedAt)})</span>
                        </span>
                        <span className={cn('font-semibold', pnlColor(item.netPnl))}>
                          {formatPartialRealizedPnl(item.netPnl)}{' '}
                          <span className="font-normal opacity-80">{fmtPercent(item.pnlPercent)}</span>
                        </span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center justify-between gap-2 text-ink-lo">
                        <span>
                          {(() => {
                            const m = estimateMarginUsd(item.quantity, position.entryPrice, position.leverage);
                            return m !== null ? (
                              <>
                                平 <span className="font-medium text-ink-hi">{fmtUsd(m, 2)}</span> (
                                {fmtQty(item.quantity)})
                              </>
                            ) : (
                              <>平 {fmtQty(item.quantity)}</>
                            );
                          })()}{' '}
                          @{fmtPrice(item.exitPrice)} · 持仓 {fmtDuration(item.holdMinutes)}
                        </span>
                        <span>
                          毛 {fmtUsdSigned(item.grossPnl, 2)} · 费{' '}
                          <span className="text-warn">{fmtSigned(-item.fee, 4)}</span>
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <CapNote shown={shown.length} total={positions.length} />
    </div>
  );
}
