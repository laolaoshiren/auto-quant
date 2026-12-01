import { Landmark } from 'lucide-react';
import { cn } from './ui';

/**
 * 交易所品牌矢量图标（零外链依赖、深浅主题均高对比、12px–24px 全尺寸锐利）。
 *
 * - `binance`：币安官方菱形标志（品牌金 `#F0B90B`，浅色主题自动加深至 `#C88A04` 保证对比度）；
 * - `gate`：Gate 官方开口蓝环 + 右上青绿方格；
 * - 其余未知交易所回退为中性建筑图标。
 */
export function ExchangeLogo({
  exchange,
  className = 'h-3.5 w-3.5',
}: {
  exchange: string | null | undefined;
  className?: string;
}) {
  const key = (exchange ?? '').trim().toLowerCase();

  if (key === 'binance') {
    return (
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        className={cn(
          'shrink-0 text-[#F0B90B] [[data-skin="light"]_&]:text-[#C88A04]',
          className,
        )}
        fill="currentColor"
      >
        <path d="M12 2.6 17.3 7.9 15.25 9.95 12 6.7 8.75 9.95 6.7 7.9 12 2.6Z" />
        <path d="M12 21.4 6.7 16.1 8.75 14.05 12 17.3 15.25 14.05 17.3 16.1 12 21.4Z" />
        <path d="M4.6 12 6.65 9.95 8.7 12 6.65 14.05 4.6 12Z" />
        <path d="M15.3 12 17.35 9.95 19.4 12 17.35 14.05 15.3 12Z" />
        <path d="M12 9.75 14.25 12 12 14.25 9.75 12 12 9.75Z" />
      </svg>
    );
  }

  if (key === 'gate') {
    return (
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        className={cn('shrink-0', className)}
        fill="none"
      >
        <path
          d="M12 4.4A7.6 7.6 0 1 0 19.6 12"
          stroke="#2354E6"
          strokeWidth="3.6"
          strokeLinecap="butt"
        />
        <rect x="12.3" y="4.3" width="7.4" height="7.4" rx="1.1" fill="#17E6A1" />
      </svg>
    );
  }

  return <Landmark aria-hidden className={cn('shrink-0 text-current', className)} />;
}
