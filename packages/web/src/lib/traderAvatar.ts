/**
 * 机器人 Web3 NFT PFP 头像目录与确定性映射（纯函数，无二进制资源导入，便于 Node 单测）。
 *
 * 12 款原创头像横跨 12 种完全不同的热门区块链 NFT 艺术媒介、角色物种与背景色系，
 * 彻底消除早期 8×8 像素色块的同质化问题；相邻 `id` 跨画风、跨冷暖色自动错开。
 */

export type TraderAvatarKey =
  | 'punk'
  | 'mecha'
  | 'ronin'
  | 'penguin'
  | 'frog'
  | 'shiba'
  | 'owl'
  | 'doodle'
  | 'bull'
  | 'ape'
  | 'cat'
  | 'hacker';

export interface TraderAvatarMeta {
  readonly key: TraderAvatarKey;
  /** `packages/web/src/assets/avatars/` 下的静态文件名。 */
  readonly file: string;
  /** 角色中文名（供悬停提示与可访问性描述）。 */
  readonly label: string;
  /** 艺术流派标签（12 款互不重复）。 */
  readonly style: string;
  /** 与图片边缘无缝衔接的首帧底色（0ms 渲染防闪烁）。 */
  readonly bg: string;
  /** 复古硬边像素风需要 `image-rendering: pixelated` 保持锐利。 */
  readonly pixelated?: boolean;
}

export const TRADER_AVATAR_CATALOG: readonly TraderAvatarMeta[] = [
  { key: 'punk', file: '00-punk.webp', label: '加密朋克', style: '复古像素', bg: '#607fa8', pixelated: true },
  { key: 'mecha', file: '01-mecha.webp', label: '克隆机甲', style: '3D 液态镀铬', bg: '#242862' },
  { key: 'ronin', file: '02-ronin.webp', label: '红豆武士', style: '日系赛博潮漫', bg: '#a62d2c' },
  { key: 'penguin', file: '03-penguin.webp', label: '飞行胖企鹅', style: '3D 针织萌玩', bg: '#4ca4cc' },
  { key: 'frog', file: '04-frog.webp', label: '巫师潮蛙', style: '波普矢量涂鸦', bg: '#3be2b9' },
  { key: 'shiba', file: '05-shiba.webp', label: '滑雪柴犬', style: '盲盒哑光手办', bg: '#e17e6a' },
  { key: 'owl', file: '06-owl.webp', label: '星月夜枭', style: '暗夜几何霓虹', bg: '#2d2236' },
  { key: 'doodle', file: '07-doodle.webp', label: '彩虹宇航员', style: '粉彩手绘涂鸦', bg: '#c8a6e8' },
  { key: 'bull', file: '08-bull.webp', label: '钻石金牛', style: '街头硬核美漫', bg: '#116f49' },
  { key: 'ape', file: '09-ape.webp', label: '皇冠无聊猿', style: '经典美漫街头', bg: '#dfa449' },
  { key: 'cat', file: '10-cat.webp', label: '渔夫帽酷猫', style: '扁平潮牌卡通', bg: '#2bbda9' },
  { key: 'hacker', file: '11-hacker.webp', label: '极客海盗', style: '厚涂暗黑潮漫', bg: '#dc6b35' },
] as const;

/** 将机器人 id 确定性映射到 12 款 NFT 头像之一（非法值回落到索引 0）。 */
export function resolveTraderAvatarMeta(id: number): TraderAvatarMeta {
  const safe = Number.isFinite(id) ? Math.floor(Math.abs(id)) : 0;
  const index = safe % TRADER_AVATAR_CATALOG.length;
  return TRADER_AVATAR_CATALOG[index]!;
}
