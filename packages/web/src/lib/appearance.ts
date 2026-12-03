/**
 * 亮暗主题与界面密度状态工具。
 *
 * `SKIN_KEY` 与 `DENSITY_KEY` 需与 `index.html` 内联首帧脚本保持完全一致，
 * 确保刷新页面时不出现黑白闪烁。
 */
export const SKIN_KEY = 'aq.skin';
export const DENSITY_KEY = 'aq.density';

/** 外观变化事件名，供 Canvas/SVG 图表实时重读最新配色。 */
export const APPEARANCE_EVENT = 'aq:appearance';

export type Skin = 'dark' | 'light';
export type Density = 'compact' | 'normal' | 'cozy';

export const DEFAULT_SKIN: Skin = 'dark';
export const DEFAULT_DENSITY: Density = 'normal';

export const SKINS: Array<{ id: Skin; label: string; hint: string }> = [
  { id: 'dark', label: '深色', hint: '极夜炭黑终端主题，适合长时间 7×24 盯盘。' },
  { id: 'light', label: '浅色', hint: '高对比冷灰白主题，白天强光环境下更清晰。' },
];

export const DENSITIES: Array<{ id: Density; label: string; hint: string }> = [
  { id: 'compact', label: '紧凑', hint: '更小行高，同屏容纳更多持仓与成交行。' },
  { id: 'normal', label: '标准', hint: '默认平衡行高。' },
  { id: 'cozy', label: '宽松', hint: '更大点击区域，适合触屏操作。' },
];

function readKey<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw && (allowed as readonly string[]).includes(raw)) return raw as T;
  } catch {
    /* 隐私模式或禁用存储时回落默认值 */
  }
  return fallback;
}

function writeKey(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* 存储受限时仅保留当前会话态 */
  }
}

function emit(): void {
  window.dispatchEvent(new Event(APPEARANCE_EVENT));
}

export function getSkin(): Skin {
  return readKey(SKIN_KEY, ['dark', 'light'] as const, DEFAULT_SKIN);
}

export function getDensity(): Density {
  return readKey(DENSITY_KEY, ['compact', 'normal', 'cozy'] as const, DEFAULT_DENSITY);
}

export function setSkin(skin: Skin): void {
  document.documentElement.dataset.skin = skin;
  document.documentElement.classList.toggle('dark', skin === 'dark');
  writeKey(SKIN_KEY, skin);
  emit();
}

export function setDensity(density: Density): void {
  document.documentElement.dataset.density = density;
  writeKey(DENSITY_KEY, density);
  emit();
}

export function applyStoredAppearance(): void {
  const skin = getSkin();
  const root = document.documentElement;
  root.dataset.skin = skin;
  root.classList.toggle('dark', skin === 'dark');
  root.dataset.density = getDensity();
}
