/**
 * **AutoQuant 统一品牌标识与字标（Alpha Prism）**
 *
 * 与 `packages/web/public/favicon.svg` 及全套 PNG 站标（32 / 180 / 192 / 512）
 * 严格同源：极夜炭黑圆角方盾 + 钛金属渐变细边 + 蓝银折叠折纸 `A` 棱镜 +
 * 翡翠青突破光带 + AI 四角星芒信标。
 *
 * - 使用 React `useId()` 隔离 `<defs>` 渐变与 `<mask>` 标识，同页多处渲染零 ID 冲突；
 * - 字标采用 `Auto`（实色锐利）+ `Quant`（`from-accent-hi to-up` 语义令牌渐变），
 *   深/浅色双主题自动继承 WCAG AA 高对比度。
 */
import { useId } from 'react';
import { cn } from './ui';

export function BrandMark({
  size = 28,
  className,
}: {
  /** 图标边长（px）。底层为无限清晰 64×64 矢量 SVG。 */
  size?: number;
  className?: string;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      width={size}
      height={size}
      aria-hidden
      focusable="false"
      className={cn('inline-block shrink-0 select-none', className)}
    >
      <defs>
        <linearGradient id={`${uid}-bg`} x1="6" y1="2" x2="58" y2="62" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#18253a" />
          <stop offset="52%" stopColor="#0c1320" />
          <stop offset="100%" stopColor="#06090f" />
        </linearGradient>
        <radialGradient id={`${uid}-gt`} cx="80%" cy="22%" r="58%">
          <stop offset="0%" stopColor="#0ecb81" stopOpacity="0.4" />
          <stop offset="48%" stopColor="#06b6d4" stopOpacity="0.14" />
          <stop offset="100%" stopColor="#06090f" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${uid}-gb`} cx="20%" cy="84%" r="52%">
          <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.3" />
          <stop offset="100%" stopColor="#06090f" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${uid}-rim`} x1="4" y1="2" x2="60" y2="62" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#93c5fd" stopOpacity="0.72" />
          <stop offset="48%" stopColor="#334155" stopOpacity="0.32" />
          <stop offset="100%" stopColor="#34d399" stopOpacity="0.78" />
        </linearGradient>
        <linearGradient id={`${uid}-lip`} x1="15" y1="2" x2="49" y2="2" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0" />
          <stop offset="50%" stopColor="#ffffff" stopOpacity="0.34" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={`${uid}-l`} x1="10" y1="50" x2="31" y2="11" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#2563eb" />
          <stop offset="52%" stopColor="#38bdf8" />
          <stop offset="100%" stopColor="#e0f2fe" />
        </linearGradient>
        <linearGradient id={`${uid}-r`} x1="29" y1="11" x2="49" y2="50" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="58%" stopColor="#cbd5e1" />
          <stop offset="100%" stopColor="#64748b" />
        </linearGradient>
        <linearGradient id={`${uid}-b`} x1="12" y1="45" x2="48" y2="24" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#06b6d4" />
          <stop offset="48%" stopColor="#0ecb81" />
          <stop offset="100%" stopColor="#a7f3d0" />
        </linearGradient>
        <linearGradient id={`${uid}-s`} x1="42" y1="11" x2="55" y2="25" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ecfdf5" />
          <stop offset="55%" stopColor="#6ee7b7" />
          <stop offset="100%" stopColor="#0ecb81" />
        </linearGradient>
        <mask id={`${uid}-cut`}>
          <rect width="64" height="64" fill="#ffffff" />
          <path
            d="M12.2 44.2 Q28.2 38.6 46.6 25.0 L45.2 31.2 Q29.8 41.2 14.0 46.8 Z"
            fill="#000000"
            stroke="#000000"
            strokeWidth="3.6"
            strokeLinejoin="round"
          />
        </mask>
      </defs>

      <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="15.5" fill={`url(#${uid}-bg)`} />
      <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="15.5" fill={`url(#${uid}-gt)`} />
      <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="15.5" fill={`url(#${uid}-gb)`} />
      <rect
        x="1.25"
        y="1.25"
        width="61.5"
        height="61.5"
        rx="15"
        fill="none"
        stroke={`url(#${uid}-rim)`}
        strokeWidth="1.5"
      />
      <path
        d="M15 2.05 H49"
        stroke={`url(#${uid}-lip)`}
        strokeWidth="0.95"
        strokeLinecap="round"
      />

      <g mask={`url(#${uid}-cut)`}>
        <path d="M29.5 11.8 L48.8 50.2 L38.6 50.2 L29.5 30.2 Z" fill={`url(#${uid}-r)`} />
        <path d="M29.5 11.8 L29.5 30.2 L20.4 50.2 L10.2 50.2 Z" fill={`url(#${uid}-l)`} />
        <path d="M29.5 11.8 L29.5 30.2" stroke="#ffffff" strokeOpacity="0.45" strokeWidth="0.7" />
      </g>

      <path
        d="M12.2 44.2 Q28.2 38.6 46.6 25.0 L45.2 31.2 Q29.8 41.2 14.0 46.8 Z"
        fill={`url(#${uid}-b)`}
      />
      <path
        d="M48.2 11.4 C48.9 15.8 50.4 17.3 54.8 18.0 C50.4 18.7 48.9 20.2 48.2 24.6 C47.5 20.2 46.0 18.7 41.6 18.0 C46.0 17.3 47.5 15.8 48.2 11.4 Z"
        fill={`url(#${uid}-s)`}
      />
    </svg>
  );
}

const WORDMARK_SIZE = {
  sm: 'text-[13px]',
  md: 'text-[15px]',
  lg: 'text-[22px]',
} as const;

export function BrandWordmark({
  as = 'span',
  size = 'md',
  className,
}: {
  as?: 'span' | 'div' | 'h1';
  size?: keyof typeof WORDMARK_SIZE;
  className?: string;
}) {
  const Tag = as;
  return (
    <Tag
      className={cn(
        'inline-flex items-baseline leading-none tracking-[-0.03em] select-none',
        WORDMARK_SIZE[size],
        className,
      )}
    >
      <span className="font-bold text-ink-strong">Auto</span>
      <span className="bg-gradient-to-r from-accent-hi to-up bg-clip-text font-semibold text-transparent">
        Quant
      </span>
    </Tag>
  );
}
