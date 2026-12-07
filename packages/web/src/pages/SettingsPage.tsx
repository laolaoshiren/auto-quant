/**
 * 统一系统设置工作台：AI 模型 | 交易所账户 | 操作员账户 | 外观与偏好。
 *
 * 与路径 `/models`、`/exchanges`、`/account`、`/settings` 双向同步：
 * 无论从顶栏、命令面板或页内分段栏进入，都呈现同一套统一的设置视图。
 */
import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeftRight,
  Bell,
  Check,
  Monitor,
  Moon,
  Palette,
  Send,
  SlidersHorizontal,
  Sparkles,
  Sun,
  UserCog,
} from 'lucide-react';
import { BrandMark } from '../components/BrandLogo';
import {
  APPEARANCE_EVENT,
  DENSITIES,
  SKINS,
  getDensity,
  getSkin,
  setDensity,
  setSkin,
  type Density,
  type Skin,
} from '../lib/appearance';
import { useDocumentTitle } from '../lib/hooks';
import { useApp, useEvents } from '../lib/store';
import { Badge, Panel, SegmentedControl, Toggle, cn } from '../components/ui';
import { ModelsPage } from './ModelsPage';
import { ExchangesPage } from './ExchangesPage';
import { AccountPage } from './AccountPage';
import { NotificationsSection } from '../components/settings/NotificationsSection';

export type SettingsTab = 'models' | 'exchanges' | 'notifications' | 'account' | 'appearance';

const TAB_TITLES: Record<SettingsTab, string> = {
  models: 'AI 模型',
  exchanges: '交易所账户',
  notifications: '通知推送',
  account: '操作员账户',
  appearance: '外观与偏好',
};

const VALID_TABS = new Set<SettingsTab>(['models', 'exchanges', 'notifications', 'account', 'appearance']);

function tabFromLocation(pathname: string, queryTab: string | null, fallback: SettingsTab): SettingsTab {
  if (pathname.startsWith('/models')) return 'models';
  if (pathname.startsWith('/exchanges')) return 'exchanges';
  if (pathname.startsWith('/account')) return 'account';
  if (queryTab && VALID_TABS.has(queryTab as SettingsTab)) return queryTab as SettingsTab;
  return fallback;
}

export function SettingsPage({ defaultTab = 'models' }: { defaultTab?: SettingsTab }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const system = useApp((s) => s.system);

  const activeTab = tabFromLocation(location.pathname, searchParams.get('tab'), defaultTab);
  useDocumentTitle(`${TAB_TITLES[activeTab]} · 系统设置`);

  const handleTabChange = (next: SettingsTab) => {
    if (next === 'models') navigate('/models');
    else if (next === 'exchanges') navigate('/exchanges');
    else if (next === 'notifications') navigate('/settings?tab=notifications');
    else if (next === 'account') navigate('/account');
    else navigate('/settings?tab=appearance');
  };

  const tabOptions = useMemo(
    () => [
      {
        value: 'models' as SettingsTab,
        label: (
          <span className="inline-flex items-center gap-1.5">
            <Sparkles aria-hidden className="hidden h-3.5 w-3.5 sm:inline" />
            <span className="sm:hidden">模型</span>
            <span className="hidden sm:inline">AI 模型</span>
          </span>
        ),
      },
      {
        value: 'exchanges' as SettingsTab,
        label: (
          <span className="inline-flex items-center gap-1.5">
            <ArrowLeftRight aria-hidden className="hidden h-3.5 w-3.5 sm:inline" />
            <span className="sm:hidden">交易所</span>
            <span className="hidden sm:inline">交易所账户</span>
          </span>
        ),
      },
      {
        value: 'notifications' as SettingsTab,
        label: (
          <span className="inline-flex items-center gap-1.5">
            <Send aria-hidden className="hidden h-3.5 w-3.5 sm:inline" />
            <span className="sm:hidden">通知</span>
            <span className="hidden sm:inline">通知推送</span>
          </span>
        ),
      },
      {
        value: 'account' as SettingsTab,
        label: (
          <span className="inline-flex items-center gap-1.5">
            <UserCog aria-hidden className="hidden h-3.5 w-3.5 sm:inline" />
            <span className="sm:hidden">账户</span>
            <span className="hidden sm:inline">操作员账户</span>
          </span>
        ),
      },
      {
        value: 'appearance' as SettingsTab,
        label: (
          <span className="inline-flex items-center gap-1.5">
            <Palette aria-hidden className="hidden h-3.5 w-3.5 sm:inline" />
            <span className="sm:hidden">外观</span>
            <span className="hidden sm:inline">外观与偏好</span>
          </span>
        ),
      },
    ],
    [],
  );

  return (
    <div className="page-pad flex w-full flex-col gap-4">
      {/* 统一设置页头与分段导航 */}
      <div className="flex flex-col gap-3 border-b border-base-800 pb-3 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-xl font-semibold tracking-tight text-ink-strong">系统设置</h1>
            {system && (
              <Badge tone={system.dryRun ? 'accent' : 'warn'}>
                {system.dryRun ? '模拟环境' : '可实盘'} · {system.environmentLabel}
              </Badge>
            )}
          </div>
          <p className="mt-1 text-xs text-ink-lo">
            统一管理模型网关与密钥、交易所 API 凭据、Telegram 通知与实时情报中枢、操作员账户安全与终端外观偏好。
          </p>
        </div>

        <div className="max-w-full overflow-x-auto">
          <SegmentedControl value={activeTab} onChange={handleTabChange} options={tabOptions} />
        </div>
      </div>

      {/* 对应标签内容区 */}
      <div className="min-w-0">
        {activeTab === 'models' && <ModelsPage embedded />}
        {activeTab === 'exchanges' && <ExchangesPage embedded />}
        {activeTab === 'notifications' && <NotificationsSection />}
        {activeTab === 'account' && <AccountPage embedded />}
        {activeTab === 'appearance' && <AppearancePanel />}
      </div>
    </div>
  );
}

const SKIN_PREVIEW: Record<Skin, { bg: string; card: string; line: string; text: string; accent: string }> = {
  dark: {
    bg: '#0b0e11',
    card: '#131720',
    line: '#2a3242',
    text: '#edf1f7',
    accent: '#3b82f6',
  },
  light: {
    bg: '#f3f5f8',
    card: '#ffffff',
    line: '#d4dbe6',
    text: '#111827',
    accent: '#2563eb',
  },
};

const DENSITY_ROW_PX: Record<Density, string> = {
  compact: '26px',
  normal: '32px',
  cozy: '36px',
};

function readLiveSkin(): Skin {
  const domSkin = typeof document !== 'undefined' ? document.documentElement.dataset.skin : undefined;
  if (domSkin === 'dark' || domSkin === 'light') return domSkin;
  return getSkin();
}

function readLiveDensity(): Density {
  const domDensity = typeof document !== 'undefined' ? document.documentElement.dataset.density : undefined;
  if (domDensity === 'compact' || domDensity === 'normal' || domDensity === 'cozy') return domDensity;
  return getDensity();
}

function AppearancePanel() {
  const [skin, setSkinState] = useState<Skin>(() => readLiveSkin());
  const [density, setDensityState] = useState<Density>(() => readLiveDensity());
  const liveToastsEnabled = useEvents((s) => s.liveToastsEnabled);
  const setLiveToastsEnabled = useEvents((s) => s.setLiveToastsEnabled);

  useEffect(() => {
    const sync = () => {
      setSkinState(readLiveSkin());
      setDensityState(readLiveDensity());
    };
    sync();
    window.addEventListener(APPEARANCE_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(APPEARANCE_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  const chooseSkin = (next: Skin) => {
    setSkin(next);
    setSkinState(readLiveSkin());
  };

  const chooseDensity = (next: Density) => {
    setDensity(next);
    setDensityState(readLiveDensity());
  };

  return (
    <div className="space-y-4">
      {/* 主题皮肤选择 */}
      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <Monitor aria-hidden className="h-4 w-4 text-accent" />
            <span>终端主题色板</span>
          </span>
        }
        actions={<Badge tone="muted">即时生效 · 本地持久化</Badge>}
      >
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {SKINS.map((option) => {
            const active = skin === option.id;
            const preview = SKIN_PREVIEW[option.id];
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                onClick={() => chooseSkin(option.id)}
                className={cn(
                  'flex flex-col gap-3 rounded-lg border p-3.5 text-left transition',
                  active
                    ? 'border-accent bg-accent/10'
                    : 'border-base-700 bg-base-850/60 hover:border-base-600 hover:bg-base-850',
                )}
              >
                {/* 迷你界面预览 */}
                <div
                  className="w-full overflow-hidden rounded-md border p-2.5"
                  style={{ backgroundColor: preview.bg, borderColor: preview.line }}
                >
                  <div
                    className="flex items-center justify-between rounded border px-2.5 py-1.5"
                    style={{ backgroundColor: preview.card, borderColor: preview.line }}
                  >
                    <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: preview.text }}>
                      <BrandMark size={14} className="rounded-[3px]" />
                      AutoQuant Terminal
                    </span>
                    <span className="h-2 w-8 rounded-full" style={{ backgroundColor: preview.accent }} />
                  </div>
                  <div className="mt-2 grid grid-cols-3 gap-1.5">
                    {[0, 1, 2].map((cell) => (
                      <div
                        key={cell}
                        className="h-6 rounded border"
                        style={{ backgroundColor: preview.card, borderColor: preview.line }}
                      />
                    ))}
                  </div>
                </div>

                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5 text-sm font-semibold text-ink-strong">
                      {option.id === 'dark' ? (
                        <Moon aria-hidden className="h-3.5 w-3.5 text-accent" />
                      ) : (
                        <Sun aria-hidden className="h-3.5 w-3.5 text-warn" />
                      )}
                      <span>{option.label}</span>
                    </div>
                    <p className="mt-0.5 text-xs text-ink-lo">{option.hint}</p>
                  </div>
                  {active && (
                    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-accent/40 bg-accent/15 text-accent">
                      <Check aria-hidden className="h-3 w-3" />
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </Panel>

      {/* 信息密度选择 */}
      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <SlidersHorizontal aria-hidden className="h-4 w-4 text-accent" />
            <span>表格与列表信息密度</span>
          </span>
        }
        actions={<Badge tone="muted">当前行高 {DENSITY_ROW_PX[density]}</Badge>}
      >
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {DENSITIES.map((option) => {
            const active = density === option.id;
            const rowPad = option.id === 'compact' ? 'py-1' : option.id === 'cozy' ? 'py-2.5' : 'py-1.5';
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                onClick={() => chooseDensity(option.id)}
                className={cn(
                  'flex flex-col justify-between gap-3 rounded-lg border p-3.5 text-left transition',
                  active
                    ? 'border-accent bg-accent/10'
                    : 'border-base-700 bg-base-850/60 hover:border-base-600 hover:bg-base-850',
                )}
              >
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-ink-strong">{option.label}</span>
                    <span className="num rounded border border-base-700 bg-base-900 px-1.5 py-0.5 text-[10px] text-ink-lo">
                      {DENSITY_ROW_PX[option.id]}
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-ink-lo">{option.hint}</p>
                </div>

                {/* 密度行高示意 */}
                <div className="divide-y divide-base-750 rounded border border-base-750 bg-base-900 px-2.5">
                  {['BTCUSDT', 'ETHUSDT'].map((sym) => (
                    <div key={sym} className={cn('num flex items-center justify-between text-[11px]', rowPad)}>
                      <span className="text-ink-hi">{sym}</span>
                      <span className="text-up">+2.45%</span>
                    </div>
                  ))}
                </div>
              </button>
            );
          })}
        </div>
      </Panel>

      {/* 交互偏好 */}
      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <Bell aria-hidden className="h-4 w-4 text-accent" />
            <span>终端交互偏好</span>
          </span>
        }
      >
        <Toggle
          checked={liveToastsEnabled}
          onChange={setLiveToastsEnabled}
          label="开启实时成交与风控弹窗通知"
          hint="当机器人完成开仓、平仓或触发风控守卫时在页面右上角弹出提示（也可在顶栏铃铛图标一键切换）。"
        />
      </Panel>
    </div>
  );
}
