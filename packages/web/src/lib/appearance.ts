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

const VALID_SKINS = ['dark', 'light'] as const;
const VALID_DENSITIES = ['compact', 'normal', 'cozy'] as const;

/**
 * 模块内存镜像：当隐私模式/存储受限时保证顶栏与外观页状态严格一致，
 * 并与 `document.documentElement.dataset` 构成单一事实源。
 */
let memorySkin: Skin | null = null;
let memoryDensity: Density | null = null;
let switchingRaf1: number | null = null;
let switchingRaf2: number | null = null;

function isValid<T extends string>(value: string | null | undefined, allowed: readonly T[]): value is T {
  return Boolean(value && (allowed as readonly string[]).includes(value));
}

function readStorage<T extends string>(key: string, allowed: readonly T[]): T | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (isValid(raw, allowed)) return raw;
  } catch {
    /* localStorage 受限时降级尝试 sessionStorage */
  }
  try {
    const raw = window.sessionStorage.getItem(key);
    if (isValid(raw, allowed)) return raw;
  } catch {
    /* 隐私模式或禁用全部存储时由内存镜像兜底 */
  }
  return null;
}

function writeStorage(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value);
    // 清理可能残留的旧 sessionStorage 避免降级读到过期值
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      /* ignore */
    }
    return;
  } catch {
    /* localStorage 不可用时降级写入 sessionStorage */
  }
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    /* 全部存储受限时仅保留内存镜像与 DOM dataset */
  }
}

function emit(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(APPEARANCE_EVENT));
  }
}

function cancelThemeSwitchRaf(): void {
  if (typeof window === 'undefined') return;
  if (switchingRaf1 !== null) {
    window.cancelAnimationFrame(switchingRaf1);
    switchingRaf1 = null;
  }
  if (switchingRaf2 !== null) {
    window.cancelAnimationFrame(switchingRaf2);
    switchingRaf2 = null;
  }
}

export function getSkin(): Skin {
  if (typeof document !== 'undefined') {
    const domSkin = document.documentElement.dataset.skin;
    if (isValid(domSkin, VALID_SKINS)) {
      memorySkin = domSkin;
      return domSkin;
    }
  }
  if (memorySkin) return memorySkin;
  return readStorage(SKIN_KEY, VALID_SKINS) ?? DEFAULT_SKIN;
}

export function getDensity(): Density {
  if (typeof document !== 'undefined') {
    const domDensity = document.documentElement.dataset.density;
    if (isValid(domDensity, VALID_DENSITIES)) {
      memoryDensity = domDensity;
      return domDensity;
    }
  }
  if (memoryDensity) return memoryDensity;
  return readStorage(DENSITY_KEY, VALID_DENSITIES) ?? DEFAULT_DENSITY;
}

export function setSkin(skin: Skin): void {
  memorySkin = skin;
  writeStorage(SKIN_KEY, skin);

  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    cancelThemeSwitchRaf();
    // 切换主题瞬间禁用全树 CSS 过渡，根治 Chromium CSS 变量色值合成层冻结（黑卡黑字 / 白卡白字）
    root.classList.add('aq-theme-switching');
    root.dataset.skin = skin;
    root.classList.toggle('dark', skin === 'dark');
    // 强制同步回流冲刷计算样式
    void root.offsetHeight;

    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      switchingRaf1 = window.requestAnimationFrame(() => {
        switchingRaf1 = null;
        switchingRaf2 = window.requestAnimationFrame(() => {
          switchingRaf2 = null;
          root.classList.remove('aq-theme-switching');
        });
      });
    } else {
      root.classList.remove('aq-theme-switching');
    }
  }

  emit();
}

export function setDensity(density: Density): void {
  memoryDensity = density;
  writeStorage(DENSITY_KEY, density);
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.density = density;
  }
  emit();
}

export function applyStoredAppearance(): void {
  const skin = readStorage(SKIN_KEY, VALID_SKINS) ?? getSkin();
  const density = readStorage(DENSITY_KEY, VALID_DENSITIES) ?? getDensity();
  memorySkin = skin;
  memoryDensity = density;
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.dataset.skin = skin;
    root.classList.toggle('dark', skin === 'dark');
    root.dataset.density = density;
  }
}
