/**
 * **底部居中悬浮通知栈（Sonner / Linear 极简胶囊 Dock）**
 *
 * - **为什么放在底部居中**：避开顶栏状态胶囊、KPI 卡片、搜索框、页头操作按钮、
 *   列表右侧粘性「操作」列，以及详情页右侧「最近决策」阅读流；手机端自动避让底部安全区。
 * - **一眼识别机器人**：归属具体机器人的通知左侧直显该机器人的 NFT 头像、名称与 `实盘`/`模拟` 微标，
 *   点击卡片可直接跳转到对应机器人详情页。
 * - **悬停暂停倒计时**：鼠标移入通知栈时暂停所有卡片的自动消失与底部极细进度条，阅读不打断。
 * - 实时委托/成交弹窗仍可在顶栏右上角铃铛按钮一键静默关闭。
 */
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import clsx from 'clsx';
import {
  AlertTriangle,
  ArrowUpDown,
  ArrowUpRight,
  CheckCircle2,
  Info,
  TrendingUp,
  X,
} from 'lucide-react';
import { useApp, useEvents, type Toast } from '../lib/store';
import { fmtTime } from '../lib/format';
import {
  resolveToastTrader,
  stripRedundantTraderPrefix,
  toastDurationMs,
  type ResolvedToastTrader,
} from '../lib/toastMeta';
import { TraderAvatar } from './TraderAvatar';

const KIND_LABEL: Record<Toast['kind'], string> = {
  order: '委托',
  trade: '成交',
  error: '异常',
  info: '提示',
  ok: '完成',
};

const KIND_TAG_TONE: Record<Toast['kind'], string> = {
  order: 'text-accent-hi',
  trade: 'text-up',
  error: 'text-down',
  info: 'text-ink-mid',
  ok: 'text-up',
};

const KIND_DOT_TONE: Record<Toast['kind'], string> = {
  order: 'bg-accent',
  trade: 'bg-up',
  error: 'bg-down',
  info: 'bg-ink-lo',
  ok: 'bg-up',
};

const KIND_ICON_CHIP: Record<Toast['kind'], string> = {
  order: 'border-accent/30 bg-accent/12 text-accent-hi',
  trade: 'border-up/30 bg-up/12 text-up',
  error: 'border-down/35 bg-down/14 text-down',
  info: 'border-base-700 bg-base-850 text-ink-mid',
  ok: 'border-up/30 bg-up/12 text-up',
};

function KindIcon({ kind }: { kind: Toast['kind'] }) {
  const cls = 'h-3.5 w-3.5 shrink-0';
  switch (kind) {
    case 'order':
      return <ArrowUpDown aria-hidden className={cls} />;
    case 'trade':
      return <TrendingUp aria-hidden className={cls} />;
    case 'error':
      return <AlertTriangle aria-hidden className={cls} />;
    case 'ok':
      return <CheckCircle2 aria-hidden className={cls} />;
    default:
      return <Info aria-hidden className={cls} />;
  }
}

function ToastCard({
  toast,
  trader,
  ageIndex,
  paused,
  canNavigate,
  onNavigate,
  onDismiss,
}: {
  toast: Toast;
  trader: ResolvedToastTrader | null;
  /** `0` = 最新（锚定在最底端），`1`/`2` = 向上渐隐退后的历史卡片。 */
  ageIndex: number;
  paused: boolean;
  canNavigate: boolean;
  onNavigate: () => void;
  onDismiss: () => void;
}) {
  const duration = toastDurationMs(toast.kind);
  const remainingRef = useRef<number>(duration);
  const startedAtRef = useRef<number>(0);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (paused) return;
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(() => onDismissRef.current(), Math.max(80, remainingRef.current));
    return () => {
      window.clearTimeout(timer);
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
    };
  }, [paused]);

  const isLossTrade = toast.kind === 'trade' && toast.tone === 'down';
  const dotTone = isLossTrade ? 'bg-down' : KIND_DOT_TONE[toast.kind];
  const tagTone = isLossTrade ? 'text-down' : KIND_TAG_TONE[toast.kind];
  const barTone =
    toast.kind === 'error' || isLossTrade
      ? 'bg-down/75'
      : toast.kind === 'trade' || toast.kind === 'ok'
        ? 'bg-up/75'
        : toast.kind === 'order'
          ? 'bg-accent/75'
          : 'bg-ink-faint/60';
  const borderTone =
    toast.kind === 'error'
      ? 'border-down/40'
      : trader?.dryRun === false
        ? 'border-warn/35'
        : 'border-base-700';

  const displayTitle = trader ? stripRedundantTraderPrefix(toast.title, trader.name) : toast.title;
  const timeText = fmtTime(new Date(toast.at).toISOString());

  const depthClass = paused
    ? 'scale-100 opacity-100'
    : ageIndex === 0
      ? 'scale-100 opacity-100'
      : ageIndex === 1
        ? 'scale-[0.97] opacity-90'
        : 'scale-[0.94] opacity-75';

  return (
    <div
      role={toast.kind === 'error' ? 'alert' : 'status'}
      onClick={canNavigate ? onNavigate : undefined}
      className={clsx(
        'aq-toast-in group pointer-events-auto relative w-full overflow-hidden rounded-xl border bg-base-900 px-3 py-2 transition-[transform,opacity,border-color] duration-200',
        borderTone,
        depthClass,
        canNavigate && 'cursor-pointer hover:border-base-600',
      )}
      style={{ boxShadow: 'var(--aq-shadow-pop)' }}
    >
      <div className="flex items-center gap-2.5">
        {trader ? (
          <TraderAvatar
            id={trader.id}
            size={30}
            className={clsx(
              'rounded-lg',
              trader.dryRun === false ? 'ring-warn/65' : 'ring-ink-hi/15',
            )}
          />
        ) : (
          <span
            className={clsx(
              'flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-lg border',
              KIND_ICON_CHIP[toast.kind],
            )}
          >
            <KindIcon kind={toast.kind} />
          </span>
        )}

        <div className="min-w-0 flex-1">
          {/* 第一行：机器人身份（或系统）· 事件类型 · 时间 */}
          <div className="flex items-center gap-1.5 text-[11px] leading-none">
            {trader ? (
              <>
                <span className="max-w-[11rem] truncate text-[12px] font-semibold text-ink-strong">
                  {trader.name}
                </span>
                {trader.dryRun !== null && (
                  <span
                    className={clsx(
                      'shrink-0 rounded border px-1 py-px text-[10px] font-medium leading-tight',
                      trader.dryRun
                        ? 'border-accent/30 bg-accent/12 text-accent-hi'
                        : 'border-warn/40 bg-warn/14 text-warn',
                    )}
                  >
                    {trader.dryRun ? '模拟' : '实盘'}
                  </span>
                )}
                <span aria-hidden className="text-base-600">
                  ·
                </span>
              </>
            ) : null}
            <span className={clsx('inline-flex shrink-0 items-center gap-1 font-medium', tagTone)}>
              <span aria-hidden className={clsx('h-1.5 w-1.5 rounded-full', dotTone)} />
              {KIND_LABEL[toast.kind]}
            </span>
            <span className="num ml-auto shrink-0 font-mono text-[10.5px] text-ink-faint">
              {timeText}
            </span>
          </div>

          {/* 第二行：核心动作与精简数值 */}
          <div className="mt-1 flex min-w-0 items-baseline gap-1.5 text-[12px] leading-snug">
            <span className="shrink-0 font-medium text-ink-hi">{displayTitle}</span>
            {toast.body && (
              <>
                <span aria-hidden className="shrink-0 text-base-600">
                  ·
                </span>
                <span
                  className={clsx(
                    'min-w-0 truncate text-[11.5px]',
                    toast.kind === 'trade'
                      ? toast.tone === 'down'
                        ? 'text-down'
                        : 'text-up'
                      : 'text-ink-lo',
                  )}
                  title={toast.body}
                >
                  {toast.body}
                </span>
              </>
            )}
            {canNavigate && (
              <ArrowUpRight
                aria-hidden
                className="ml-auto h-3 w-3 shrink-0 text-ink-faint opacity-0 transition-opacity group-hover:opacity-100"
              />
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onDismiss();
          }}
          aria-label="关闭通知"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint transition hover:bg-base-800 hover:text-ink-hi"
        >
          <X aria-hidden className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* 底部 2px 自动消失倒计时细线（悬停通知栈时平滑暂停） */}
      <span
        aria-hidden
        className={clsx('aq-toast-progress absolute inset-x-0 bottom-0 h-[2px]', barTone)}
        style={{
          animationDuration: `${duration}ms`,
          animationPlayState: paused ? 'paused' : 'running',
        }}
      />
    </div>
  );
}

export function Toaster() {
  const toasts = useEvents((s) => s.toasts);
  const dismiss = useEvents((s) => s.dismissToast);
  const traders = useApp((s) => s.traders);
  const navigate = useNavigate();
  const location = useLocation();
  const [hovered, setHovered] = useState(false);

  if (toasts.length === 0) return null;

  const total = toasts.length;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-[max(1rem,env(safe-area-inset-bottom))] z-50 flex justify-center px-3"
    >
      <div
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        className="flex w-[min(28rem,calc(100vw-1.5rem))] flex-col gap-1.5"
      >
        {toasts.map((toast, idx) => {
          const trader = resolveToastTrader(toast, traders);
          const targetPath = trader ? `/traders/${trader.id}` : null;
          const canNavigate = targetPath !== null && location.pathname !== targetPath;
          const ageIndex = total - 1 - idx;

          return (
            <ToastCard
              key={toast.id}
              toast={toast}
              trader={trader}
              ageIndex={ageIndex}
              paused={hovered}
              canNavigate={canNavigate}
              onNavigate={() => {
                if (targetPath) navigate(targetPath);
                dismiss(toast.id);
              }}
              onDismiss={() => dismiss(toast.id)}
            />
          );
        })}
      </div>
    </div>
  );
}
