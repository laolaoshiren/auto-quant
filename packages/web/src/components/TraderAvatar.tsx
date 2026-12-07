/**
 * **机器人头像（原创 Web3 NFT PFP 系列）**
 *
 * 12 款高辨识度、零同质化的本地高清 `160×160` WebP 头像（总计 ~70 KB），
 * 涵盖美漫无聊猿、3D 液态镀铬机甲、日系赛博武士、萌系胖企鹅、复古波普潮蛙、
 * 经典加密朋克像素、盲盒手办柴犬、星月夜枭、粉彩涂鸦、钻石金牛、酷猫与极客海盗。
 *
 * - 全部经 Vite 静态导入输出至 `/assets/*-<hash>.webp`（永久强缓存、零外链延迟、零版权风险）；
 * - 0ms 渲染同色系底图 + 内存加载态缓存，跨页切换瞬显无闪烁；
 * - 加载异常时静默保留底色与首字微标，绝不出现破图图标。
 */
import { useState, type CSSProperties } from 'react';
import { cn } from './ui';
import { resolveTraderAvatarMeta, type TraderAvatarKey } from '../lib/traderAvatar';

/**
 * 使用标准 `new URL(..., import.meta.url).href` 声明静态资源：
 * - Vite 构建期自动识别静态字面量，输出带内容 hash 的 `/assets/*-<hash>.webp`（永久强缓存）；
 * - Node `tsx --test` 环境下无需自定义 loader 即可合法求值，不触发 `ERR_UNKNOWN_FILE_EXTENSION`。
 */
const AVATAR_SRC: Record<TraderAvatarKey, string> = {
  punk: new URL('../assets/avatars/00-punk.webp', import.meta.url).href,
  mecha: new URL('../assets/avatars/01-mecha.webp', import.meta.url).href,
  ronin: new URL('../assets/avatars/02-ronin.webp', import.meta.url).href,
  penguin: new URL('../assets/avatars/03-penguin.webp', import.meta.url).href,
  frog: new URL('../assets/avatars/04-frog.webp', import.meta.url).href,
  shiba: new URL('../assets/avatars/05-shiba.webp', import.meta.url).href,
  owl: new URL('../assets/avatars/06-owl.webp', import.meta.url).href,
  doodle: new URL('../assets/avatars/07-doodle.webp', import.meta.url).href,
  bull: new URL('../assets/avatars/08-bull.webp', import.meta.url).href,
  ape: new URL('../assets/avatars/09-ape.webp', import.meta.url).href,
  cat: new URL('../assets/avatars/10-cat.webp', import.meta.url).href,
  hacker: new URL('../assets/avatars/11-hacker.webp', import.meta.url).href,
};

/** 跨页切换缓存：解码完成过的头像 0ms 瞬显，不重复淡入闪烁。 */
const loadedAvatarKeys = new Set<TraderAvatarKey>();

export function TraderAvatar({
  id,
  size = 32,
  className,
}: {
  id: number;
  /** 显示边长（px）。底层资源为 160×160 Retina WebP。 */
  size?: number;
  className?: string;
}) {
  const meta = resolveTraderAvatarMeta(id);
  const src = AVATAR_SRC[meta.key];
  const [loadedKey, setLoadedKey] = useState<TraderAvatarKey | null>(() =>
    loadedAvatarKeys.has(meta.key) ? meta.key : null,
  );
  const [failedKey, setFailedKey] = useState<TraderAvatarKey | null>(null);

  const isLoaded = loadedAvatarKeys.has(meta.key) || loadedKey === meta.key;
  const hasFailed = failedKey === meta.key;

  const boxStyle: CSSProperties = {
    width: size,
    height: size,
    backgroundColor: meta.bg,
  };

  const imgStyle: CSSProperties | undefined = meta.pixelated
    ? { imageRendering: 'pixelated' }
    : undefined;

  return (
    <span
      aria-hidden
      title={`${meta.label} · ${meta.style}`}
      style={boxStyle}
      className={cn(
        'relative inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-lg ring-1 ring-ink-hi/15 shadow-sm',
        className,
      )}
    >
      {hasFailed ? (
        <span className="text-[11px] font-bold leading-none text-white/90">
          {meta.label[0]}
        </span>
      ) : (
        <img
          ref={(el) => {
            if (el?.complete && el.naturalWidth > 0 && !loadedAvatarKeys.has(meta.key)) {
              loadedAvatarKeys.add(meta.key);
              setLoadedKey(meta.key);
            }
          }}
          src={src}
          alt=""
          width={size}
          height={size}
          decoding="async"
          draggable={false}
          style={imgStyle}
          onLoad={() => {
            loadedAvatarKeys.add(meta.key);
            setLoadedKey(meta.key);
          }}
          onError={() => {
            setFailedKey(meta.key);
          }}
          className={cn(
            'h-full w-full object-cover object-top transition-opacity duration-150',
            isLoaded ? 'opacity-100' : 'opacity-0',
          )}
        />
      )}
    </span>
  );
}
