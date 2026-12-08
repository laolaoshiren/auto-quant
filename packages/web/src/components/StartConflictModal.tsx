/**
 * 单实盘钱包单活冲突 & 旧机遗留持仓一键过户确认弹窗。
 *
 * 与 `ConfirmStopTrader.tsx` 同样原则：列表页与详情页共用这一份实现，
 * 避免两处文案、按钮和状态流转出现分叉。
 */
import { Badge, Button, ErrorNote, Modal } from './ui';
import type { StartConflict } from '../lib/api';
import { fmtPrice, fmtQty, fmtUsd } from '../lib/format';

export function StartConflictModal({
  open,
  targetTrader,
  conflict,
  busy,
  error,
  onClose,
  onStopPeerAndStart,
  onConfirmHandoff,
  onViewPeer,
}: {
  open: boolean;
  targetTrader: { id: number; name: string } | null;
  conflict: StartConflict | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onStopPeerAndStart: (peerTraderId: number) => void;
  onConfirmHandoff: () => void;
  onViewPeer: (peerTraderId: number) => void;
}) {
  const visible = open && targetTrader !== null && conflict !== null;
  const isActivePeer = conflict?.kind === 'active_peer';
  const positions = conflict?.positions ?? [];
  const uniquePeerNames =
    positions.length > 0
      ? [...new Set(positions.map((p) => p.traderName))]
      : conflict
        ? [conflict.peerTraderName]
        : [];

  return (
    <Modal
      open={visible}
      onClose={() => (busy ? undefined : onClose())}
      title={isActivePeer ? '同一实盘钱包已有机器人在运行' : '旧机器人仍有未平持仓'}
      width="max-w-xl"
      footer={
        !conflict ? null : isActivePeer ? (
          <>
            <Button onClick={onClose} disabled={busy}>
              取消
            </Button>
            <Button
              onClick={() => onViewPeer(conflict.peerTraderId)}
              disabled={busy}
            >
              查看该机器人
            </Button>
            <Button
              variant="warn"
              busy={busy}
              autoFocus
              onClick={() => onStopPeerAndStart(conflict.peerTraderId)}
            >
              停止旧机器人并切换启动
            </Button>
          </>
        ) : (
          <>
            <Button onClick={onClose} disabled={busy}>
              取消（先去平仓）
            </Button>
            <Button
              variant="primary"
              busy={busy}
              autoFocus
              onClick={onConfirmHandoff}
            >
              一键过户持仓并启动
            </Button>
          </>
        )
      }
    >
      {conflict && targetTrader && (
        <div className="space-y-3">
          {isActivePeer ? (
            <>
              <div className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-sm leading-relaxed text-warn">
                同一实盘钱包同时只能运行 1 个机器人，防止双倍仓位、风控各自为战与保证金冲突。
              </div>
              <p className="text-sm leading-relaxed text-ink-mid">
                当前该钱包正在运行的是{' '}
                <strong className="font-semibold text-ink-hi">「{conflict.peerTraderName}」</strong>，
                因此无法直接同时启动{' '}
                <strong className="font-semibold text-ink-hi">「{targetTrader.name}」</strong>。
              </p>
              <p className="text-xs leading-relaxed text-ink-lo">
                点击「停止旧机器人并切换启动」后，系统会先安全停止旧机器人再尝试启动新机器人；
                若旧机器人仍留有未平持仓，接下来会引导你确认是否一键过户接管。
              </p>
            </>
          ) : (
            <>
              <div className="rounded-md border border-accent/40 bg-accent/10 px-3 py-2 text-sm leading-relaxed text-ink-hi">
                同钱包已停机机器人「{uniquePeerNames.join('、')}」仍有{' '}
                <strong>{positions.length}</strong> 笔未平持仓/挂单（已与交易所实时核对）。
              </div>

              {positions.length > 0 && (
                <div className="max-h-60 overflow-y-auto rounded-md border border-base-700 bg-base-950/60">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-base-750 text-ink-lo">
                      <tr>
                        <th className="px-2.5 py-1.5 font-medium">标的</th>
                        <th className="px-2 py-1.5 font-medium">方向</th>
                        <th className="px-2 py-1.5 text-right font-medium" title="占用保证金（名义价值 ÷ 杠杆）与对应数量">
                          保证金 / 数量
                        </th>
                        <th className="px-2 py-1.5 text-right font-medium">入场价</th>
                        <th className="px-2.5 py-1.5 text-right font-medium">止损 / 止盈</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-base-800/80">
                      {positions.map((pos, idx) => {
                        const notional =
                          Number.isFinite(pos.quantity) &&
                          Number.isFinite(pos.entryPrice) &&
                          pos.quantity > 0 &&
                          pos.entryPrice > 0
                            ? Math.abs(pos.quantity * pos.entryPrice)
                            : null;
                        const marginUsed =
                          notional !== null && Number.isFinite(pos.leverage) && pos.leverage > 0
                            ? notional / pos.leverage
                            : null;
                        return (
                        <tr key={`${pos.traderId}-${pos.symbol}-${pos.status}-${idx}`} className="text-ink-hi">
                          <td className="px-2.5 py-1.5 font-medium">
                            <div className="flex items-center gap-1.5">
                              <span>{pos.symbol}</span>
                              <Badge tone={pos.status === 'pending' ? 'warn' : 'accent'}>
                                {pos.status === 'pending' ? '挂单' : '持仓'}
                              </Badge>
                            </div>
                          </td>
                          <td className="px-2 py-1.5">
                            <span className={pos.side === 'long' ? 'font-medium text-up' : 'font-medium text-down'}>
                              {pos.side === 'long' ? '多' : '空'} {pos.leverage}x
                            </span>
                          </td>
                          <td
                            className="num whitespace-nowrap px-2 py-1.5 text-right"
                            title={
                              marginUsed !== null && notional !== null
                                ? `占用保证金 ${fmtUsd(marginUsed, 2)}（${pos.leverage}x · 名义价值 ${fmtUsd(notional, 2)}）`
                                : undefined
                            }
                          >
                            <div className="font-medium text-ink-hi">{fmtUsd(marginUsed, 2)}</div>
                            <div className="text-[11px] text-ink-lo">{fmtQty(pos.quantity)}</div>
                          </td>
                          <td className="num px-2 py-1.5 text-right text-ink-mid">{fmtPrice(pos.entryPrice)}</td>
                          <td className="num px-2.5 py-1.5 text-right text-ink-lo">
                            {pos.stopLoss !== null ? fmtPrice(pos.stopLoss) : '—'}
                            {' / '}
                            {pos.takeProfit !== null ? fmtPrice(pos.takeProfit) : '—'}
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              <p className="text-sm leading-relaxed text-ink-mid">
                点击 <strong className="font-semibold text-ink-hi">「一键过户持仓并启动」</strong>{' '}
                会将上述仓位连同交易所上已挂好的止损/止盈单原样交接给{' '}
                <strong className="font-semibold text-ink-hi">「{targetTrader.name}」</strong>{' '}
                继续管理——<strong className="font-semibold text-ink-hi">不会平仓，也不会重复下单</strong>，
                旧机器人的历史已平仓收益仍独立保留。
              </p>
            </>
          )}

          {error && <ErrorNote>{error}</ErrorNote>}
        </div>
      )}
    </Modal>
  );
}
