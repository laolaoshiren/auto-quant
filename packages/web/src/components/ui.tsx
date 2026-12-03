/**
 * 共享基础组件库。
 *
 * 两条取舍贯穿整个文件：
 *
 * 1. **能交给 Radix 的绝不手写。** 对话框、开关、折叠区、气泡这些东西手写都会在
 *    边界上翻车：焦点陷阱、Esc、滚动锁定、aria-*、点击外部 —— 少一个就是一个
 *    bug，而且是要用屏幕阅读器或键盘才会发现的 bug。这里只负责外观。
 * 2. **导出的名字与 prop 形状是公开 API。** 40 多个文件 import 它，所以只增不改：
 *    需要改行为时保留旧 prop 并让它继续工作（见 `Button.small`、`NumberInput`）。
 */
import {
  forwardRef,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import * as CollapsiblePrimitive from '@radix-ui/react-collapsible';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import * as LabelPrimitive from '@radix-ui/react-label';
import * as SwitchPrimitive from '@radix-ui/react-switch';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import { cva } from 'class-variance-authority';
import clsx, { type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { Check, ChevronRight, Copy, Inbox, LoaderCircle, TriangleAlert, X } from 'lucide-react';

/**
 * `clsx` + `tailwind-merge`。
 *
 * 只用 clsx 时，`className="h-4 w-4"` 传给一个自带 `h-3.5 w-3.5` 的组件会**两个
 * 类都留下**，谁生效看 CSS 里的先后顺序 —— 结果就是调用方"覆盖不动"尺寸。
 * tailwind-merge 让后传的类真正赢，组件才敢给默认值。
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/* -------------------------------------------------------------------------- */
/*  Badges + chips                                                             */
/* -------------------------------------------------------------------------- */

export type Tone = 'neutral' | 'up' | 'down' | 'warn' | 'accent' | 'muted';

const TONE_CLASS: Record<Tone, string> = {
  neutral: 'border-base-600 bg-base-800 text-ink-mid',
  up: 'border-up/40 bg-up/15 text-up',
  down: 'border-down/40 bg-down/15 text-down',
  warn: 'border-warn/40 bg-warn/15 text-warn',
  accent: 'border-accent/40 bg-accent/15 text-accent',
  muted: 'border-base-700 bg-base-850 text-ink-lo',
};

const TONE_SURFACE: Record<Tone, string> = {
  neutral: 'bg-ink-lo',
  up: 'bg-up',
  down: 'bg-down',
  warn: 'bg-warn',
  accent: 'bg-accent',
  muted: 'bg-ink-faint',
};

/**
 * 徽章。
 *
 * ## ⚠️ `forwardRef` 在这里**不是装饰**
 *
 * 它一直被当作 `<Tooltip>` 的子元素用（两套外壳顶栏的「模拟 / 实盘」、
 * 时钟偏差、API 权重那几处），而 `Tooltip` 内部是
 * `<TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>` ——
 * Radix 的 `asChild` 会给子元素**挂一个 ref**，靠它定位气泡。
 *
 * 普通函数组件没有 ref 通道，React 于是打印
 * 「Function components cannot be given refs」，**并且把 ref 丢掉**：
 * 气泡失去锚点、位置不再跟着徽章走。这个过程的界面看起来完全正常，
 * 只有控制台里那一条警告 —— 属于"没人会去查"的故障。
 *
 * 加 `forwardRef` 之后这些用法才真正成立（`Button` 早就是这么写的，
 * 见本文件下方那段关于 `asChild` 的注释）。
 */
export const Badge = forwardRef<
  HTMLSpanElement,
  HTMLAttributes<HTMLSpanElement> & {
    tone?: Tone;
    children: ReactNode;
    className?: string;
    title?: string;
  }
>(function Badge({ tone = 'neutral', children, className, title, ...rest }, ref) {
  return (
    <span ref={ref} title={title} {...rest} className={cn('chip', TONE_CLASS[tone], className)}>
      {children}
    </span>
  );
});

/**
 * 状态圆点。
 *
 * `pulse` 走的是 `animate-pulse-soft`（tailwind.config.js 里的 `pulse-soft`）。
 * 注意不是 `animate-pulseSoft` —— 那个类名不存在，Tailwind 对不存在的类不报错，
 * 只会**静默不生成样式**：圆点看着没问题，但永远不会闪。
 */
/*
 * 理由同 `Badge`：圆点是纯图标元素，最自然的用法就是塞进 `<Tooltip>` 里 ——
 * 一旦那样用，没有 ref 通道就会丢掉气泡锚点。
 */
export const Dot = forwardRef<
  HTMLSpanElement,
  HTMLAttributes<HTMLSpanElement> & {
    tone?: Tone;
    pulse?: boolean;
    title?: string;
    className?: string;
  }
>(function Dot({ tone = 'neutral', pulse = false, title, className, ...rest }, ref) {
  return (
    <span
      ref={ref}
      title={title}
      {...rest}
      className={cn(
        'inline-block h-1.5 w-1.5 shrink-0 rounded-full',
        TONE_SURFACE[tone],
        pulse && 'animate-pulse-soft',
        className,
      )}
    />
  );
});

/* -------------------------------------------------------------------------- */
/*  Buttons                                                                    */
/* -------------------------------------------------------------------------- */

type Variant = 'primary' | 'ghost' | 'danger' | 'success' | 'warn';

/**
 * 变体只映射到 index.css 里的 `.btn-*`。
 *
 * 页面里还有一批 `<Link className="btn btn-ghost">`（跳转用，不能是 `<button>`），
 * 如果这里改用内联工具类，同一个按钮就会有两种长得不一样的实现。
 * 保持单一来源，改 `.btn-*` 两边一起变。
 */
const buttonVariants = cva('btn', {
  variants: {
    variant: {
      primary: 'btn-primary',
      ghost: 'btn-ghost',
      danger: 'btn-danger',
      success: 'btn-success',
      warn: 'btn-warn',
    },
    size: {
      md: '',
      sm: 'btn-xs',
      /*
       * ⚠️ **`btn-icon` 是一个"显式声明"，不是装饰**（外部 issue #183）。
       *
       * quill 模板需要知道"哪些按钮是**纯图标**的"，以便给它们一个方形的最小点击目标。
       * 它原来靠 CSS 反推：`:has(> svg):not(:has(> :not(svg)))` —— 而那个判据
       * **必然误伤「图标 + 文字」的按钮**，因为**文本节点不参与 `:has()`**：
       *
       * ```
       *   :has(> svg)                ✅ 有 svg 元素子节点
       *   :not(:has(> :not(svg)))    ✅ 没有"非 svg 的元素子节点"（文字不是元素）
       * ```
       *
       * 于是「停止」（`<Square/> + 停止`）被当成纯图标：padding 归零，
       * 且作为危险按钮变成**透明描边**（最弱态）—— 而它本该是最醒目的那一个。
       *
       * `size="icon"` 本来就是调用方对"这是一个纯图标按钮"的**明确声明**
       *（9 处使用，都带 `aria-label`），所以把它变成一个稳定的类名让 CSS 用。
       * 与 `templates/registry.ts` 的 `supportedSkins`（issue #171）同一个思路：
       * **需要判断的东西显式声明出来，而不是让消费方猜。**
       *
       * `px-2` 保留：非 quill 模板下它提供正常的左右内边距；
       * quill 的 `.btn-icon` 规则会把左右 padding 清零以得到方形目标。
       */
      icon: 'btn-xs btn-icon px-2',
    },
  },
  defaultVariants: { variant: 'ghost', size: 'md' },
});

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  /**
   * 旧写法，保留是因为十几个调用点还在用。
   * 等价于 `size="sm"`；新代码请直接用 `size`。
   */
  small?: boolean;
  size?: 'sm' | 'md' | 'icon';
  block?: boolean;
  busy?: boolean;
}

/**
 * `forwardRef` 是必需的，不是装饰：Radix 的 `asChild`（`Dialog.Close`、
 * `Tooltip.Trigger`）会把 ref 透传给子元素，函数组件接不住就会在控制台刷
 * "Function components cannot be given refs"。
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'ghost', small = false, size, block = false, busy = false, className, children, disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      {...rest}
      disabled={disabled || busy}
      data-busy={busy ? '' : undefined}
      className={cn(buttonVariants({ variant, size: small ? 'sm' : (size ?? 'md') }), block && 'w-full', className)}
    >
      {busy && <Spinner />}
      {children}
    </button>
  );
});

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle aria-hidden className={cn('h-3.5 w-3.5 shrink-0 animate-spin opacity-70', className)} />;
}

/* -------------------------------------------------------------------------- */
/*  Form controls                                                              */
/* -------------------------------------------------------------------------- */

interface FieldProps {
  label?: string;
  hint?: string;
  error?: string | null;
  className?: string;
  children: ReactNode;
}

/** label 包住控件，靠 HTML 的隐式关联把两者绑起来（不需要自己生成 id）。 */
export function Field({ label, hint, error, className, children }: FieldProps) {
  return (
    <LabelPrimitive.Root className={cn('block', className)}>
      {label && <span className="field-label">{label}</span>}
      {children}
      {hint && !error && <span className="mt-1 block text-xs text-ink-faint">{hint}</span>}
      {error && (
        <span role="alert" className="mt-1 block text-xs text-down">
          {error}
        </span>
      )}
    </LabelPrimitive.Root>
  );
}

export const TextInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function TextInput(
  { className, ...rest },
  ref,
) {
  return <input ref={ref} {...rest} className={cn('input', className)} />;
});

/**
 * 数字输入。
 *
 * 内部维护一份"正在输入的文本"（draft），而不是每敲一个字符就把 prop 里的
 * 数字回写回输入框：`Number("1.")` 是 1，一旦回写，用户敲的小数点会被立刻抹掉，
 * 于是**温度、盈亏比这类小数参数根本没法输入**。
 * draft 只在输入期间存在，失焦后清空，重新跟外部的 value 对齐。
 */
export const NumberInput = forwardRef<
  HTMLInputElement,
  Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> & {
    value: number;
    onValueChange: (value: number) => void;
    step?: number | string;
  }
>(function NumberInput({ className, value, onValueChange, step, onBlur, ...rest }, ref) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? (Number.isFinite(value) ? String(value) : '');

  return (
    <input
      ref={ref}
      {...rest}
      type="number"
      step={step}
      value={shown}
      onChange={(event) => {
        const text = event.target.value;
        setDraft(text);
        const next = Number(text);
        onValueChange(text.trim() === '' ? 0 : Number.isFinite(next) ? next : 0);
      }}
      onBlur={(event) => {
        setDraft(null);
        onBlur?.(event);
      }}
      className={cn('input num', className)}
    />
  );
});

/**
 * 下拉选择 —— 保持原生 `<select>`。
 *
 * Radix Select 的契约是 `onValueChange(value: string)` + `Select.Item` 子节点，
 * 而现有调用点全是 `onChange={(e) => set(Number(e.target.value))}` + `<option>`：
 * 换成 Radix 就是 6 个文件、十几处调用点的破坏性改动，收益只有"面板更好看"。
 * 这里改成原生控件并用 `.select` 对齐视觉（同一个背景箭头、同一套边框令牌），
 * 键盘、移动端原生选择器、表单语义也全都免费。
 */
export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, children, ...rest },
  ref,
) {
  return (
    <select ref={ref} {...rest} className={cn('select', className)}>
      {children}
    </select>
  );
});

export const TextArea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function TextArea(
  { className, ...rest },
  ref,
) {
  return <textarea ref={ref} spellCheck={false} {...rest} className={cn('textarea', className)} />;
});

/**
 * 开关 → Radix Switch。
 *
 * 手写版有三个问题：`<button>` 没有 `role="switch"`（读屏只会念"按钮"）、
 * 没有 `aria-checked`、空格键也不会切换。Radix 这三样都正确。
 *
 * 整行可点：点击落在包裹层上，开关本身的点击用 stopPropagation 拦住，
 * 否则一次点击会被两边各处理一次 —— 开关看起来"点了没反应"。
 */
export function Toggle({
  checked,
  onChange,
  label,
  hint,
  disabled = false,
  className,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  label?: string;
  hint?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div
      onClick={disabled ? undefined : () => onChange(!checked)}
      className={cn(
        'flex w-full items-start gap-2.5 rounded-md px-1 py-1.5 transition',
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-base-850/70',
        className,
      )}
    >
      <SwitchPrimitive.Root
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        onClick={(event) => event.stopPropagation()}
        aria-label={label}
        className={cn(
          'relative mt-0.5 h-5 w-9 shrink-0 rounded-full border transition-colors',
          'data-[state=checked]:border-up/60 data-[state=checked]:bg-up/25',
          'data-[state=unchecked]:border-base-600 data-[state=unchecked]:bg-base-800',
          'disabled:cursor-not-allowed',
        )}
      >
        <SwitchPrimitive.Thumb
          className={cn(
            'block h-4 w-4 rounded-full transition-transform duration-150 will-change-transform',
            'data-[state=checked]:translate-x-4 data-[state=checked]:bg-up',
            'data-[state=unchecked]:translate-x-0.5 data-[state=unchecked]:bg-ink-lo',
          )}
        />
      </SwitchPrimitive.Root>
      <span className="pointer-events-none min-w-0 flex-1">
        {label && <span className="block break-words text-base leading-snug text-ink-mid">{label}</span>}
        {hint && <span className="mt-0.5 block break-words text-xs leading-snug text-ink-faint">{hint}</span>}
      </span>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Layout primitives                                                          */
/* -------------------------------------------------------------------------- */

export function Panel({
  title,
  actions,
  children,
  className,
  bodyClassName,
  padded = true,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  padded?: boolean;
}) {
  return (
    <section className={cn('panel', className)}>
      {(title || actions) && (
        <header className="panel-head shrink-0">
          {/* min-w-0 + flex-auto（flex-basis: auto）：宽屏单行两端对齐，窄屏按内容自然宽度触发 panel-head 换行，避免 flex-1(0%) 把左侧 Tab 挤成竖排或与右侧按钮重叠 */}
          <h2 className="panel-title min-w-0 max-w-full flex-auto">{title}</h2>
          {actions && <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">{actions}</div>}
        </header>
      )}
      <div className={cn('min-w-0', padded && 'p-4', bodyClassName)}>{children}</div>
    </section>
  );
}

export function Empty({
  message,
  hint,
  icon,
  action,
}: {
  message: string;
  hint?: string;
  icon?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-1.5 px-4 py-10 text-center">
      <span className="text-ink-faint opacity-60">{icon ?? <Inbox aria-hidden className="h-5 w-5" />}</span>
      <p className="text-base text-ink-lo">{message}</p>
      {hint && <p className="max-w-md text-xs text-ink-faint">{hint}</p>}
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}

export function ErrorNote({ children, className }: { children: ReactNode; className?: string }) {
  if (!children) return null;
  return (
    <div
      role="alert"
      className={cn(
        'flex items-start gap-2 rounded-md border border-down/40 bg-down/10 px-3 py-2 text-base text-down',
        className,
      )}
    >
      <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="min-w-0 break-words">{children}</span>
    </div>
  );
}

export function Spinner3({ label = '加载中', className }: { label?: string; className?: string }) {
  return (
    <div role="status" className={cn('flex items-center justify-center gap-2 py-8 text-base text-ink-lo', className)}>
      <Spinner className="h-4 w-4" />
      {label}…
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Modal — Radix Dialog                                                       */
/* -------------------------------------------------------------------------- */

/**
 * 对话框。
 *
 * 原来那版自己监听 `keydown` 关 Esc，其余全靠运气：没有焦点陷阱（Tab 会跑到
 * 背后的页面上）、没有滚动锁定（滚动穿透）、没有 `role="dialog"` /
 * `aria-modal`、也没有"关闭后焦点回到触发元素"。Radix 全部处理掉。
 *
 * 定位用外层 flex 容器而不是 `left-1/2 -translate-x-1/2`：入场动画的 keyframe
 * 自己就在写 `transform`，两者会互相覆盖，弹窗会从屏幕中间"跳"一下。
 */
export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  width = 'max-w-lg',
  description,
  bodyClassName,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
  description?: ReactNode;
  bodyClassName?: string;
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 animate-fade-in bg-overlay backdrop-blur-sm" />
        <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4">
          <DialogPrimitive.Content
            className={cn(
              'panel flex max-h-full w-full animate-slide-up flex-col overflow-hidden shadow-overlay',
              width,
            )}
          >
            <header className="panel-head shrink-0">
              <DialogPrimitive.Title className="min-w-0 flex-1 truncate text-md font-semibold text-ink-hi">
                {title}
              </DialogPrimitive.Title>
              <DialogPrimitive.Close asChild>
                <Button size="icon" variant="ghost" aria-label="关闭" className="h-9 w-9 sm:h-7 sm:w-7">
                  <X aria-hidden className="h-4 w-4" />
                </Button>
              </DialogPrimitive.Close>
            </header>
            {description && (
              <DialogPrimitive.Description className="shrink-0 px-3 pt-2 text-base text-ink-lo sm:px-4 sm:pt-3">
                {description}
              </DialogPrimitive.Description>
            )}
            <div className={cn('min-h-0 flex-1 overflow-y-auto p-3 sm:p-4', bodyClassName)}>{children}</div>
            {footer && (
              <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-base-800 px-3 pt-2 pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:px-4 sm:pt-2.5">
                {footer}
              </footer>
            )}
          </DialogPrimitive.Content>
        </div>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/* -------------------------------------------------------------------------- */
/*  Key / value + copyable pre block                                           */
/* -------------------------------------------------------------------------- */

export function CopyButton({
  onCopy,
  copied,
  disabled = false,
}: {
  onCopy: () => void;
  copied: boolean;
  disabled?: boolean;
}) {
  return (
    <Button small disabled={disabled} variant={copied ? 'success' : 'ghost'} onClick={onCopy}>
      {copied ? <Check aria-hidden className="h-3.5 w-3.5" /> : <Copy aria-hidden className="h-3.5 w-3.5" />}
      {copied ? '已复制' : '复制'}
    </Button>
  );
}

/* -------------------------------------------------------------------------- */
/*  Collapsible — Radix                                                        */
/* -------------------------------------------------------------------------- */

/**
 * 折叠区 → Radix Collapsible。
 *
 * 原来是 `<details>`：没有动画（CSS 无法对 `height: auto` 过渡），而且
 * `<summary>` 在部分读屏里只被念成"可点击文本"。
 * 高度动画靠 Radix 写进 `--radix-collapsible-content-height` 的真实像素值，
 * 收/合两个方向都有（Radix 的 Presence 会在出场动画结束前保持挂载）。
 */
export function Collapsible({
  title,
  children,
  defaultOpen = false,
  meta,
  open,
  onOpenChange,
  className,
}: {
  title: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  meta?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}) {
  return (
    <CollapsiblePrimitive.Root
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
      className={cn('group rounded-md border border-base-750 bg-base-850/40', className)}
    >
      {/*
       * ⚠️ **`meta` 必须放在 Trigger 外面**（2026-11-10 走查发现）。
       *
       * `CollapsiblePrimitive.Trigger` 渲染成 `<button>`，而 meta 里常放
       * 交互控件（`CopyButton` / 「展开」）—— 两个 button 嵌套是非法 HTML，
       * React 会报 `validateDOMNesting: <button> cannot appear as a descendant
       * of <button>`，而且点击内层按钮会同时触发外层的折叠/展开。
       *
       * 所以结构改成：一行 flex 容器（不是 button）→ 左边 Trigger（button）
       * + 右边 meta（可以放按钮）。
       */}
      <div className="flex w-full items-center justify-between gap-2 px-3 py-2">
        <CollapsiblePrimitive.Trigger className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left text-base text-ink-mid transition hover:bg-base-800/60">
          <span className="flex min-w-0 items-center gap-1.5">
            <ChevronRight
              aria-hidden
              className="h-3.5 w-3.5 shrink-0 text-ink-faint transition-transform group-data-[state=open]:rotate-90"
            />
            <span className="truncate">{title}</span>
          </span>
        </CollapsiblePrimitive.Trigger>
        {meta && <span className="shrink-0 text-xs text-ink-faint">{meta}</span>}
      </div>
      <CollapsiblePrimitive.Content className="collapsible-panel">
        <div className="border-t border-base-800 p-3">{children}</div>
      </CollapsiblePrimitive.Content>
    </CollapsiblePrimitive.Root>
  );
}

/* -------------------------------------------------------------------------- */
/*  Tooltip — Radix                                                            */
/* -------------------------------------------------------------------------- */

/** 应用根部统一挂载的 TooltipProvider，使顶栏相邻按钮连续悬停免去重复延迟。 */
export function TooltipProvider({ children }: { children: ReactNode }) {
  return (
    <TooltipPrimitive.Provider delayDuration={240} skipDelayDuration={300}>
      {children}
    </TooltipPrimitive.Provider>
  );
}

/**
 * 提示气泡。
 *
 * 只在"纯图标控件"上用：图标本身说不出自己要干什么，但把说明写成常驻文字
 * 又会挤压数据区。由根部 `<TooltipProvider>` 统一管理 `delayDuration` 与 `skipDelayDuration`。
 */
export function Tooltip({
  content,
  children,
  side = 'top',
  align = 'center',
  className,
}: {
  content: ReactNode;
  children: ReactNode;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  className?: string;
}) {
  if (!content) return <>{children}</>;
  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          align={align}
          sideOffset={8}
          collisionPadding={12}
          className={cn(
            'z-[60] max-w-xs select-none aq-tooltip-surface aq-radix-tooltip rounded-xl px-3 py-2 text-[12px] leading-relaxed text-ink-hi',
            className,
          )}
        >
          {content}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}

/* -------------------------------------------------------------------------- */
/*  SegmentedControl & SideDrawer                                              */
/* -------------------------------------------------------------------------- */

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  badge?: ReactNode;
  disabled?: boolean;
}

export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  size = 'sm',
  className,
}: {
  value: T;
  onChange: (value: T) => void;
  options: ReadonlyArray<SegmentedOption<T>>;
  size?: 'xs' | 'sm';
  className?: string;
}) {
  return (
    <div
      role="tablist"
      className={cn(
        'inline-flex items-center gap-0.5 rounded-md border border-base-700 bg-base-850 p-0.5',
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={opt.disabled}
            onClick={() => onChange(opt.value)}
            className={cn(
              'inline-flex items-center gap-1.5 whitespace-nowrap rounded px-2.5 font-medium transition-colors disabled:opacity-45',
              size === 'xs' ? 'h-7 text-xs sm:h-6 sm:text-[11px]' : 'h-8 text-xs sm:h-7',
              active
                ? "border border-base-600 bg-base-800 text-ink-strong shadow-sm [[data-skin='light']_&]:border-base-700/80 [[data-skin='light']_&]:bg-base-900 [[data-skin='light']_&]:shadow-sm"
                : 'border border-transparent text-ink-lo hover:text-ink-hi',
            )}
          >
            <span>{opt.label}</span>
            {opt.badge !== undefined && <span className="tabular-nums">{opt.badge}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function SideDrawer({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  width = 'max-w-xl',
  bodyClassName,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
  bodyClassName?: string;
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 animate-fade-in bg-overlay backdrop-blur-sm" />
        <DialogPrimitive.Content
          aria-describedby={description ? undefined : undefined}
          className={cn(
            'aq-drawer-right fixed inset-y-0 right-0 z-50 flex w-full flex-col border-l border-base-700 bg-base-900 shadow-overlay outline-none',
            width,
          )}
        >
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-base-750 px-5 py-3.5">
            <div className="min-w-0">
              <DialogPrimitive.Title className="text-base font-semibold text-ink-strong">
                {title}
              </DialogPrimitive.Title>
              {description && (
                <DialogPrimitive.Description className="mt-0.5 text-xs text-ink-lo">
                  {description}
                </DialogPrimitive.Description>
              )}
            </div>
            <DialogPrimitive.Close asChild>
              <button
                type="button"
                aria-label="关闭抽屉"
                className="btn btn-ghost btn-icon h-9 w-9 shrink-0 text-ink-lo hover:text-ink-hi sm:h-8 sm:w-8"
              >
                <X className="h-4 w-4" />
              </button>
            </DialogPrimitive.Close>
          </div>
          <div className={cn('min-h-0 flex-1 overflow-y-auto px-5 py-4', bodyClassName)}>
            {children}
          </div>
          {footer && (
            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-base-750 bg-base-900 px-5 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
              {footer}
            </div>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
