/**
 * 机器人 Web3 NFT PFP 头像目录与全列表零碰撞映射（纯函数，无二进制资源导入，便于 Node 单测）。
 *
 * 24 款原创头像横跨 24 种完全不同的区块链 NFT 艺术媒介、角色物种与背景色系：
 *   - 任意 ≤ 24 台机器人通过 `resolveTraderAvatarMetaInRoster(id, rosterIds)` 保证全站 100% 零重复；
 *   - 映射按不可变 `id` 升序稳定分配，拖拽排序不会改变任何机器人的头像；
 *   - 跨总览页、机器人列表、详情页与通知弹窗完全一致。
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
  | 'hacker'
  | 'fox'
  | 'panda'
  | 'dragon'
  | 'wolf'
  | 'bear'
  | 'shark'
  | 'tiger'
  | 'rabbit'
  | 'lion'
  | 'alien'
  | 'eagle'
  | 'octo';

export interface TraderAvatarMeta {
  readonly key: TraderAvatarKey;
  /** `packages/web/src/assets/avatars/` 下的静态文件名。 */
  readonly file: string;
  /** 角色中文名（供悬停提示与可访问性描述）。 */
  readonly label: string;
  /** 艺术流派标签（24 款互不重复）。 */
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
  { key: 'fox', file: '12-fox.webp', label: '霓虹赤狐', style: '赛博浮世绘', bg: '#1b4d5c' },
  { key: 'panda', file: '13-panda.webp', label: '功夫熊猫', style: '美式波普涂鸦', bg: '#f0c419' },
  { key: 'dragon', file: '14-dragon.webp', label: '赛博玉龙', style: '微缩潮玩手办', bg: '#0d5c46' },
  { key: 'wolf', file: '15-wolf.webp', label: '银月战狼', style: '极简硬边矢量', bg: '#2b3a67' },
  { key: 'bear', file: '16-bear.webp', label: '宇航北极熊', style: '粘土定格风', bg: '#5b8fb9' },
  { key: 'shark', file: '17-shark.webp', label: '黄金鲨鱼', style: '复古滑板漫画', bg: '#0f766e' },
  { key: 'tiger', file: '18-tiger.webp', label: '机能白虎', style: '韩系潮牌插画', bg: '#7c2d12' },
  { key: 'rabbit', file: '19-rabbit.webp', label: '电音赛博兔', style: 'Y2K 金属糖果', bg: '#9d174d' },
  { key: 'lion', file: '20-lion.webp', label: '熔岩狮王', style: '古典藏品彩绘', bg: '#b45309' },
  { key: 'alien', file: '21-alien.webp', label: '星际外星客', style: '复古科幻波普', bg: '#4c1d95' },
  { key: 'eagle', file: '22-eagle.webp', label: '雷霆金雕', style: '美式硬朗漫绘', bg: '#1e3a5f' },
  { key: 'octo', file: '23-octo.webp', label: '章鱼博士', style: '蒸汽朋克绘本', bg: '#3f6212' },
] as const;

function normalizeTraderId(id: number): number {
  return Number.isFinite(id) ? Math.floor(Math.abs(id)) : 0;
}

/** 单个机器人 id 的首选槽位（保留早期典型 ID 21 -> 皇冠无聊猿，并让 24 个连续 ID 一一映射）。 */
export function resolvePreferredAvatarIndex(id: number): number {
  const safe = normalizeTraderId(id);
  const count = TRADER_AVATAR_CATALOG.length;
  // safe = 0 -> 0 (punk)；其余偏移 +12 使 id=21 精准命中索引 9 (ape)，且 24 个连续正 ID 互不重复
  if (safe === 0) return 0;
  return (safe + 12) % count;
}

/** 单机无列表上下文时的确定性映射（非法值回落到索引 0）。 */
export function resolveTraderAvatarMeta(id: number): TraderAvatarMeta {
  return TRADER_AVATAR_CATALOG[resolvePreferredAvatarIndex(id)]!;
}

/**
 * 为全站机器人名单生成**确定性零碰撞**头像映射表：
 * - 按 `id` 升序依次占槽，先用首选槽位；若与更早建好的机器人撞车，自动顺序顺延到下一个未占用槽位；
 * - 只要总机器人数 ≤ 24，全列表 100% 绝无重复头像，且拖拽排序不改变既有机器人的头像。
 */
export function buildTraderAvatarMap(
  rosterIds: readonly number[],
): ReadonlyMap<number, TraderAvatarMeta> {
  const count = TRADER_AVATAR_CATALOG.length;
  const sortedUniqueIds = Array.from(
    new Set(rosterIds.filter((x) => Number.isFinite(x)).map((x) => Math.trunc(x))),
  ).sort((a, b) => a - b);

  const used = new Set<number>();
  const map = new Map<number, TraderAvatarMeta>();

  for (const tid of sortedUniqueIds) {
    let slot = resolvePreferredAvatarIndex(tid);
    if (used.size < count) {
      let steps = 0;
      while (used.has(slot) && steps < count) {
        slot = (slot + 1) % count;
        steps += 1;
      }
      used.add(slot);
    }
    map.set(tid, TRADER_AVATAR_CATALOG[slot]!);
  }
  return map;
}

/** 在给定全站机器人 ID 列表上下文中解析零碰撞头像（若列表未就绪则回退到单机确定性映射）。 */
export function resolveTraderAvatarMetaInRoster(
  id: number,
  rosterIds?: readonly number[],
): TraderAvatarMeta {
  if (!rosterIds || rosterIds.length === 0) {
    return resolveTraderAvatarMeta(id);
  }
  const safeKey = Number.isFinite(id) ? Math.trunc(id) : 0;
  const map = buildTraderAvatarMap(rosterIds);
  return map.get(safeKey) ?? resolveTraderAvatarMeta(id);
}
