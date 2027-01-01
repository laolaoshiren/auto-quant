/**
 * 机器人级 Telegram 按需通知开关控件（`packages/web/src/components/TelegramSwitch.tsx`）
 *
 * 遵循 Modern Web Guidance `switch` 最佳实践：
 *   - 语义底层使用原生 `<input type="checkbox" role="switch" switch>` + 关联 `<label>`，保留原生键盘（Space）与读屏语义；
 *   - 兼容 Chrome / Edge / Firefox：提供高对比度自绘轨道与滑块视觉层（3:1 focus-visible 焦点框）；
 *   - 内置 `stopPropagation` 与 `data-no-drag`，放在 `/traders` 表格行内时绝不触发整行跳转或拖拽排序。
 */
import { Loader2, Send } from 'lucide-react';
import { cn } from './ui';

export function TelegramSwitch({
  checked,
  busy = false,
  disabled = false,
  traderName,
  variant = 'compact',
  onChange,
  className,
}: {
  checked: boolean;
  busy?: boolean;
  disabled?: boolean;
  traderName: string;
  /** `compact` 用于列表表格与设置列表；`pill` 用于机器人详情页顶栏操作区。 */
  variant?: 'compact' | 'pill';
  onChange: (next: boolean) => void;
  className?: string;
}) {
  const isDisabled = disabled || busy;
  const tip = checked
    ? `Telegram 通知已开启（${traderName}）：推送开平仓/整点播报/风控告警，并在 Telegram 菜单中响应`
    : `Telegram 通知已关闭（${traderName}）：Telegram 侧完全静默，点此开启`;

  const switchVisual = (
    <span
      aria-hidden
      className={cn(
        'relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full border transition-colors duration-150',
        checked
          ? 'border-accent/80 bg-accent/90'
          : 'border-base-650 bg-base-800 [[data-skin="light"]_&]:border-slate-300 [[data-skin="light"]_&]:bg-slate-200',
      )}
    >
      <span
        className={cn(
          'inline-block h-3 w-3 rounded-full bg-white shadow-sm transition-transform duration-150',
          checked ? 'translate-x-[15px]' : 'translate-x-[2px]',
        )}
      />
    </span>
  );

  if (variant === 'pill') {
    return (
      <label
        data-no-drag
        data-aq-tip={tip}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        className={cn(
          'inline-flex h-8 shrink-0 select-none items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors',
          checked
            ? 'border-accent/50 bg-accent/12 text-accent'
            : 'border-base-700 bg-base-850/80 text-ink-lo hover:border-base-600 hover:text-ink-hi',
          isDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
          'has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent',
          className,
        )}
      >
        <input
          type="checkbox"
          role="switch"
          {...({ switch: '' } as Record<string, unknown>)}
          checked={checked}
          disabled={isDisabled}
          aria-label={`切换 ${traderName} 的 Telegram 通知与交互开关`}
          onChange={(e) => onChange(e.target.checked)}
          className="sr-only"
        />
        {busy ? (
          <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin text-accent" />
        ) : (
          <Send
            aria-hidden
            className={cn('h-3.5 w-3.5 shrink-0', checked ? 'text-accent' : 'text-ink-faint')}
          />
        )}
        <span className="whitespace-nowrap">TG</span>
        {switchVisual}
      </label>
    );
  }

  return (
    <label
      data-no-drag
      data-aq-tip={tip}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      className={cn(
        'inline-flex select-none items-center justify-center gap-1.5 rounded-md px-1 py-0.5 transition-colors',
        isDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-base-800/70',
        'has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent',
        className,
      )}
    >
      <input
        type="checkbox"
        role="switch"
        {...({ switch: '' } as Record<string, unknown>)}
        checked={checked}
        disabled={isDisabled}
        aria-label={`切换 ${traderName} 的 Telegram 通知与交互开关`}
        onChange={(e) => onChange(e.target.checked)}
        className="sr-only"
      />
      {busy ? (
        <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin text-accent" />
      ) : (
        switchVisual
      )}
    </label>
  );
}
