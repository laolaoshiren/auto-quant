import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import {
  Activity,
  Bell,
  BellOff,
  Bot,
  ChartCandlestick,
  ChevronDown,
  CircleHelp,
  FlaskConical,
  LayoutDashboard,
  LineChart,
  LogOut,
  Menu,
  Moon,
  ScrollText,
  Search,
  Settings,
  Sun,
  X,
} from 'lucide-react';
import {
  APPEARANCE_EVENT,
  DENSITIES,
  getDensity,
  getSkin,
  setDensity,
  setSkin,
  type Density,
  type Skin,
} from '../lib/appearance';
import { fmtUsd, fmtUsdSigned } from '../lib/format';
import { PAGE_LABEL } from '../lib/glossary';
import { useEvents } from '../lib/store';
import { NAV_GROUPS } from '../components/nav';
import { VersionBadge } from '../components/VersionBadge';
import { Tooltip, cn } from '../components/ui';
import { MAIN_SCROLL_ID, TOOLBAR_END_ID, TOOLBAR_START_ID } from './ids';
import { useShell } from './ShellRuntime';

const PRIMARY_LINKS = [
  { to: '/', label: PAGE_LABEL.overview, icon: LayoutDashboard, end: true },
  { to: '/traders', label: PAGE_LABEL.traders, icon: Bot, end: false },
  { to: '/strategy', label: PAGE_LABEL.strategy, icon: FlaskConical, end: false },
  { to: '/backtest', label: PAGE_LABEL.backtest, icon: LineChart, end: false },
  { to: '/market', label: PAGE_LABEL.market, icon: ChartCandlestick, end: false },
  { to: '/data', label: PAGE_LABEL.data, icon: ScrollText, end: false },
] as const;

const MOBILE_TABS = [
  { to: '/', label: PAGE_LABEL.overview, icon: LayoutDashboard, end: true },
  { to: '/traders', label: PAGE_LABEL.traders, icon: Bot, end: false },
  { to: '/strategy', label: '策略', icon: FlaskConical, end: false },
  { to: '/market', label: PAGE_LABEL.market, icon: ChartCandlestick, end: false },
] as const;

const SETTINGS_PATHS = ['/settings', '/models', '/exchanges', '/account'];

export function AppShell() {
  const shell = useShell();
  const location = useLocation();
  const liveToastsEnabled = useEvents((s) => s.liveToastsEnabled);
  const setLiveToastsEnabled = useEvents((s) => s.setLiveToastsEnabled);

  const [skin, setSkinState] = useState<Skin>(() => getSkin());
  const [density, setDensityState] = useState<Density>(() => getDensity());
  const [mobileOpen, setMobileOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const userMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sync = () => {
      setSkinState(getSkin());
      setDensityState(getDensity());
    };
    window.addEventListener(APPEARANCE_EVENT, sync);
    return () => window.removeEventListener(APPEARANCE_EVENT, sync);
  }, []);

  useEffect(() => {
    setMobileOpen(false);
    setUserMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!userMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(event.target as Node)) {
        setUserMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setUserMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [userMenuOpen]);

  const settingsActive = SETTINGS_PATHS.some((p) => location.pathname.startsWith(p));
  const settingsRootActive = location.pathname.startsWith('/settings');
  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/i.test(navigator.platform || '');
  const shortcutLabel = isMac ? '⌘K' : 'Ctrl+K';
  const primaryTraderHref = shell.fleetLive.primaryTraderId
    ? `/traders/${shell.fleetLive.primaryTraderId}`
    : '/traders';

  const openCommandPalette = () => {
    shell.openPalette();
  };

  const toggleSkin = () => {
    const next: Skin = skin === 'dark' ? 'light' : 'dark';
    setSkin(next);
  };

  const changeDensity = (next: Density) => {
    setDensity(next);
  };

  const showGlobalDryRun = shell.system !== null && shell.dryRun === true;

  const pnl = shell.fleetLive.unrealizedPnl;
  const pnlTone =
    pnl === null
      ? 'text-ink-lo'
      : pnl > 0
        ? 'text-up'
        : pnl < 0
          ? 'text-down'
          : 'text-ink-mid';

  const username = shell.user?.username ?? '操作员';
  const initial = username.slice(0, 1).toUpperCase();
  const secondaryItems = NAV_GROUPS[1]?.items.filter((i) => i.to !== '/appearance') ?? [];

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-base-950 text-ink-hi">
      {/* Top 48px Trading Terminal Bar */}
      <header className="sticky top-0 z-30 flex h-12 shrink-0 items-center gap-2 border-b border-base-700 bg-base-900 px-3 sm:px-4">
        <button
          type="button"
          className="btn btn-ghost btn-icon h-9 w-9 md:hidden"
          onClick={() => setMobileOpen(true)}
          aria-label="打开导航菜单"
        >
          <Menu className="h-4 w-4" />
        </button>

        {/* Brand */}
        <Link
          to="/"
          className="flex shrink-0 items-center gap-2 rounded-md pr-1 transition-opacity hover:opacity-90"
        >
          <span className="flex h-7 w-7 items-center justify-center rounded-md border border-accent/40 bg-accent/15 text-accent">
            <Activity className="h-4 w-4" />
          </span>
          <span className="text-[14px] font-semibold tracking-tight text-ink-strong">
            AutoQuant
          </span>
          {showGlobalDryRun && (
            <span
              title="服务端全局模拟沙盒模式已开启（DRY_RUN=true）"
              className="hidden rounded border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-accent sm:inline-flex"
            >
              全局模拟
            </span>
          )}
        </Link>

        {/* Desktop Single-Row Primary Nav */}
        <nav
          aria-label="主导航"
          className="ml-1 hidden min-w-0 items-center gap-0.5 md:flex"
        >
          {PRIMARY_LINKS.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  cn(
                    'flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[13px] font-medium transition-colors',
                    isActive
                      ? 'border border-base-600 bg-base-800 text-ink-strong'
                      : 'border border-transparent text-ink-lo hover:bg-base-850 hover:text-ink-hi',
                  )
                }
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{item.label}</span>
              </NavLink>
            );
          })}
        </nav>

        {/* Right Controls */}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {/* Live Fleet Equity Capsule */}
          <Tooltip
            content={
              shell.fleetLive.totalEquity !== null ? (
                <div className="space-y-1 text-xs leading-snug">
                  <div className="font-medium text-ink-strong">
                    运行中：{shell.runningCount}/{shell.totalCount} 台
                    {shell.fleetLive.liveCount > 0 && shell.fleetLive.paperCount > 0
                      ? `（实盘 ${shell.fleetLive.liveCount} · 模拟 ${shell.fleetLive.paperCount}）`
                      : ''}
                  </div>
                  <div className="num text-ink-mid">
                    {shell.fleetLive.isPaper ? '模拟总净值' : '实盘总净值'}：{fmtUsd(shell.fleetLive.totalEquity)}
                    {pnl !== null ? ` · 持仓浮盈 ${fmtUsdSigned(pnl)}` : ''}
                  </div>
                  {!shell.fleetLive.isPaper && shell.fleetLive.paperEquity !== null && (
                    <div className="num text-ink-lo">
                      模拟对照净值：{fmtUsd(shell.fleetLive.paperEquity)}（未计入实盘）
                    </div>
                  )}
                  <div className="text-[11px] text-ink-faint">点击跳转主力机器人</div>
                </div>
              ) : (
                '点击查看机器人列表'
              )
            }
          >
            <Link
              to={primaryTraderHref}
              className="hidden h-8 items-center gap-2 rounded-md border border-base-700 bg-base-850 px-2.5 text-xs transition-colors hover:border-base-600 hover:bg-base-800 lg:inline-flex"
            >
              <span className="inline-flex items-center gap-1.5">
                <span
                  className={cn(
                    'h-1.5 w-1.5 shrink-0 rounded-full',
                    shell.runningCount > 0 ? 'bg-up animate-pulse' : 'bg-ink-faint',
                  )}
                />
                <span className="hidden text-[11px] text-ink-lo xl:inline">运行</span>
                <span className="tabular-nums font-semibold text-ink-hi">
                  {shell.runningCount}/{shell.totalCount}
                </span>
              </span>
              <span className="h-3.5 w-px bg-base-700/90" />
              <span className="inline-flex items-center gap-1.5">
                <span
                  className={cn(
                    'rounded-[3px] px-1 py-0.5 text-[10px] font-medium leading-none',
                    shell.fleetLive.isPaper
                      ? 'bg-accent/15 text-accent'
                      : 'bg-warn/15 text-warn',
                  )}
                >
                  {shell.fleetLive.isPaper ? '模拟' : '实盘'}
                </span>
                <span className="tabular-nums font-mono font-semibold text-ink-strong">
                  {shell.fleetLive.totalEquity !== null
                    ? fmtUsd(shell.fleetLive.totalEquity)
                    : '--'}
                </span>
              </span>
              {pnl !== null && (
                <>
                  <span className="h-3.5 w-px bg-base-700/90" />
                  <span className="inline-flex items-center gap-1">
                    <span className="text-[11px] text-ink-lo">浮盈</span>
                    <span className={cn('tabular-nums font-mono text-xs font-semibold', pnlTone)}>
                      {fmtUsdSigned(pnl)}
                    </span>
                  </span>
                </>
              )}
            </Link>
          </Tooltip>

          {/* Staleness / Live Socket Indicator */}
          {shell.stale.stale || shell.stale.failed ? (
            <Tooltip content={shell.stale.label ?? '系统状态异常'}>
              <span className="inline-flex h-8 max-w-[96px] items-center gap-1.5 rounded-md border border-warn/40 bg-warn/10 px-2 text-xs font-medium text-warn sm:max-w-[200px]">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn animate-pulse" />
                <span className="hidden truncate sm:inline">{shell.stale.label}</span>
                <span className="truncate sm:hidden">{shell.stale.failed ? '已离线' : '已延迟'}</span>
              </span>
            </Tooltip>
          ) : (
            <Tooltip
              content={
                shell.socketOpen
                  ? 'WebSocket 实时推送在线'
                  : shell.blockedReason ?? '实时推送重连中 · HTTP 轮询兜底'
              }
            >
              <span
                className={cn(
                  'hidden h-8 items-center gap-1.5 rounded-md border px-2 text-xs sm:inline-flex',
                  shell.socketOpen
                    ? 'border-base-700 bg-base-850 text-ink-mid'
                    : 'border-warn/30 bg-warn/10 text-warn',
                )}
              >
                <span
                  className={cn(
                    'h-1.5 w-1.5 rounded-full',
                    shell.socketOpen ? 'bg-up' : 'bg-warn animate-pulse',
                  )}
                />
                <span>{shell.socketOpen ? '在线' : '轮询'}</span>
              </span>
            </Tooltip>
          )}

          {/* Quick Command Search */}
          <button
            type="button"
            onClick={openCommandPalette}
            className="hidden h-8 items-center gap-1.5 rounded-md border border-base-700 bg-base-850 px-2 text-xs text-ink-lo transition-colors hover:border-base-600 hover:text-ink-hi sm:inline-flex"
            title={`打开快捷命令面板 (${shortcutLabel})`}
          >
            <Search className="h-3.5 w-3.5" />
            <span className="hidden xl:inline">搜索</span>
            <kbd className="rounded border border-base-700 bg-base-900 px-1 py-0.5 font-mono text-[10px] text-ink-faint">
              {shortcutLabel}
            </kbd>
          </button>

          {/* Live Toast Notifications Switch */}
          <Tooltip content={liveToastsEnabled ? '关闭成交通知弹窗' : '开启成交通知弹窗'}>
            <button
              type="button"
              onClick={() => setLiveToastsEnabled(!liveToastsEnabled)}
              className={cn(
                'btn btn-ghost btn-icon h-9 w-9 sm:h-8 sm:w-8',
                liveToastsEnabled ? 'text-ink-mid hover:text-ink-hi' : 'text-ink-faint',
              )}
              aria-label={liveToastsEnabled ? '关闭成交通知弹窗' : '开启成交通知弹窗'}
            >
              {liveToastsEnabled ? <Bell className="h-4 w-4" /> : <BellOff className="h-4 w-4" />}
            </button>
          </Tooltip>

          {/* Dark / Light Skin Toggle */}
          <Tooltip content={skin === 'dark' ? '切换浅色终端主题' : '切换深色终端主题'}>
            <button
              type="button"
              onClick={toggleSkin}
              className="btn btn-ghost btn-icon h-9 w-9 text-ink-mid hover:text-ink-hi sm:h-8 sm:w-8"
              aria-label={skin === 'dark' ? '切换浅色主题' : '切换深色主题'}
            >
              {skin === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </Tooltip>

          {/* System Settings Link */}
          <Tooltip content="系统设置（模型 / 交易所 / 账户 / 外观）">
            <Link
              to="/settings"
              className={cn(
                'btn btn-ghost btn-icon h-9 w-9 sm:h-8 sm:w-8',
                settingsActive
                  ? 'border border-base-600 bg-base-800 text-accent'
                  : 'text-ink-mid hover:text-ink-hi',
              )}
              aria-label="系统设置"
            >
              <Settings className="h-4 w-4" />
            </Link>
          </Tooltip>

          {/* Help Link */}
          <Tooltip content={PAGE_LABEL.faq}>
            <Link
              to="/faq"
              className={cn(
                'btn btn-ghost btn-icon hidden h-9 w-9 sm:inline-flex sm:h-8 sm:w-8',
                location.pathname.startsWith('/faq')
                  ? 'border border-base-600 bg-base-800 text-accent'
                  : 'text-ink-mid hover:text-ink-hi',
              )}
              aria-label={PAGE_LABEL.faq}
            >
              <CircleHelp className="h-4 w-4" />
            </Link>
          </Tooltip>

          {/* User & Version Dropdown */}
          <div ref={userMenuRef} className="relative">
            <button
              type="button"
              onClick={() => setUserMenuOpen((v) => !v)}
              className={cn(
                'flex h-9 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors sm:h-8',
                userMenuOpen
                  ? 'border-base-600 bg-base-800 text-ink-strong'
                  : 'border-base-700 bg-base-850 text-ink-mid hover:border-base-600 hover:text-ink-hi',
              )}
              aria-expanded={userMenuOpen}
              aria-label="操作员菜单"
            >
              <span className="flex h-5 w-5 items-center justify-center rounded bg-accent/20 font-mono text-[11px] font-semibold text-accent">
                {initial}
              </span>
              <span className="hidden max-w-[96px] truncate xl:inline">{username}</span>
              <ChevronDown className="h-3 w-3 text-ink-faint" />
            </button>

            {userMenuOpen && (
              <div className="aq-popover animate-fade-in absolute right-0 top-10 z-50 w-64 rounded-lg p-2">
                <div className="border-b border-base-700 px-2 py-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium text-ink-strong">
                      {username}
                    </span>
                    {showGlobalDryRun && (
                      <span className="rounded border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-[10px] text-accent">
                        全局模拟
                      </span>
                    )}
                  </div>
                  <div className="mt-1.5">
                    <VersionBadge />
                  </div>
                </div>

                {/* Density Switcher */}
                <div className="border-b border-base-700 px-2 py-2">
                  <div className="mb-1.5 text-[11px] text-ink-lo">界面信息密度</div>
                  <div className="grid grid-cols-3 gap-1">
                    {DENSITIES.map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => changeDensity(d.id)}
                        className={cn(
                          'h-7 rounded border text-xs font-medium transition-colors',
                          density === d.id
                            ? 'border-accent/50 bg-accent/15 text-accent'
                            : 'border-base-700 bg-base-850 text-ink-mid hover:text-ink-hi',
                        )}
                      >
                        {d.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Quick System Links */}
                <div className="py-1">
                  {secondaryItems.map((item) => {
                    const Icon = item.icon;
                    return (
                      <Link
                        key={item.to}
                        to={item.to}
                        className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-ink-mid transition-colors hover:bg-base-850 hover:text-ink-strong"
                      >
                        <Icon className="h-3.5 w-3.5 text-ink-lo" />
                        <span>{item.label}</span>
                      </Link>
                    );
                  })}
                  <Link
                    to="/settings"
                    className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-ink-mid transition-colors hover:bg-base-850 hover:text-ink-strong"
                  >
                    <Settings className="h-3.5 w-3.5 text-ink-lo" />
                    <span>全部系统设置</span>
                  </Link>
                  <Link
                    to="/faq"
                    className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-ink-mid transition-colors hover:bg-base-850 hover:text-ink-strong sm:hidden"
                  >
                    <CircleHelp className="h-3.5 w-3.5 text-ink-lo" />
                    <span>{PAGE_LABEL.faq}</span>
                  </Link>
                </div>

                <div className="border-t border-base-700 pt-1">
                  <button
                    type="button"
                    onClick={() => shell.logout()}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs font-medium text-down transition-colors hover:bg-down/10"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    <span>退出登录</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Optional Slim PageActions Portal Strip — collapses automatically when empty */}
      <div className="hidden shrink-0 items-center justify-between gap-2 border-b border-base-700 bg-base-900 px-4 py-1.5 [&:has(.aq-toolbar-slot:not(:empty))]:flex">
        <div id={TOOLBAR_START_ID} className="aq-toolbar-slot flex flex-wrap items-center gap-2" />
        <div id={TOOLBAR_END_ID} className="aq-toolbar-slot flex flex-wrap items-center gap-2" />
      </div>

      {/* Main Content Area — single authoritative scroll container */}
      <main
        id={MAIN_SCROLL_ID}
        className="relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-[calc(3.5rem+env(safe-area-inset-bottom))] md:pb-0"
      >
        <Outlet />
      </main>

      {/* Mobile Drawer (< 768px) — Radix Dialog 提供 role="dialog"、aria-modal、Escape 关闭与焦点陷阱 */}
      <DialogPrimitive.Root open={mobileOpen} onOpenChange={setMobileOpen}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 animate-fade-in bg-overlay backdrop-blur-sm md:hidden" />
          <DialogPrimitive.Content
            aria-label="导航菜单"
            className="nav-drawer fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col border-r border-base-700 bg-base-900 px-3 pt-3 shadow-overlay outline-none md:hidden"
          >
            <DialogPrimitive.Title className="sr-only">导航菜单</DialogPrimitive.Title>
            <DialogPrimitive.Description className="sr-only">
              AutoQuant 移动端导航与运行状态面板
            </DialogPrimitive.Description>

            <div className="flex items-center justify-between border-b border-base-700 pb-2.5">
              <div className="flex items-center gap-2">
                <span className="flex h-7 w-7 items-center justify-center rounded-md border border-accent/40 bg-accent/15 text-accent">
                  <Activity className="h-4 w-4" />
                </span>
                <div>
                  <div className="text-sm font-semibold text-ink-strong">AutoQuant</div>
                  <div className="text-[11px] text-ink-lo">
                    {showGlobalDryRun ? `${username} · 全局模拟` : username}
                  </div>
                </div>
              </div>
              <DialogPrimitive.Close asChild>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon h-9 w-9"
                  aria-label="关闭菜单"
                >
                  <X className="h-4 w-4" />
                </button>
              </DialogPrimitive.Close>
            </div>

            <div className="my-2.5 rounded-md border border-base-700 bg-base-850 px-3 py-2 text-xs">
              <div className="flex items-center justify-between text-ink-lo">
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className={cn(
                      'h-1.5 w-1.5 rounded-full',
                      shell.socketOpen ? 'bg-up' : 'bg-warn animate-pulse',
                    )}
                  />
                  <span>{shell.socketOpen ? '实时在线' : '轮询兜底'}</span>
                </span>
                <span className="tabular-nums font-medium text-ink-strong">
                  {shell.runningCount}/{shell.totalCount} 运行
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between">
                <span className="text-ink-lo">
                  {shell.fleetLive.isPaper ? '模拟总净值' : '实盘总净值'}
                </span>
                <span className="tabular-nums font-mono font-semibold text-ink-strong">
                  {shell.fleetLive.totalEquity !== null
                    ? fmtUsd(shell.fleetLive.totalEquity)
                    : '--'}
                </span>
              </div>
              {pnl !== null && (
                <div className="mt-1 flex items-center justify-between">
                  <span className="text-ink-lo">持仓浮盈</span>
                  <span className={cn('tabular-nums font-mono font-medium', pnlTone)}>
                    {fmtUsdSigned(pnl)}
                  </span>
                </div>
              )}
              {!shell.fleetLive.isPaper && shell.fleetLive.paperEquity !== null && (
                <div className="mt-1 flex items-center justify-between">
                  <span className="text-ink-lo">模拟对照净值</span>
                  <span className="tabular-nums font-mono text-ink-mid">
                    {fmtUsd(shell.fleetLive.paperEquity)}
                  </span>
                </div>
              )}
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto py-1">
              <div className="space-y-1">
                <div className="px-2 text-[11px] font-medium text-ink-faint">交易工作区</div>
                {PRIMARY_LINKS.map((item) => {
                  const Icon = item.icon;
                  return (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end={item.end}
                      onClick={() => setMobileOpen(false)}
                      className={({ isActive }) =>
                        cn(
                          'flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm font-medium',
                          isActive
                            ? 'border border-base-600 bg-base-800 text-ink-strong'
                            : 'text-ink-mid hover:bg-base-850 hover:text-ink-hi',
                        )
                      }
                    >
                      <Icon className="h-4 w-4" />
                      <span>{item.label}</span>
                    </NavLink>
                  );
                })}
              </div>

              <div className="space-y-1">
                <div className="px-2 text-[11px] font-medium text-ink-faint">系统配置</div>
                <NavLink
                  to="/settings"
                  onClick={() => setMobileOpen(false)}
                  className={({ isActive }) =>
                    cn(
                      'flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm font-medium',
                      isActive || settingsRootActive
                        ? 'border border-base-600 bg-base-800 text-ink-strong'
                        : 'text-ink-mid hover:bg-base-850 hover:text-ink-hi',
                    )
                  }
                >
                  <Settings className="h-4 w-4" />
                  <span>系统设置</span>
                </NavLink>
                {secondaryItems.map((item) => {
                  const Icon = item.icon;
                  return (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      onClick={() => setMobileOpen(false)}
                      className={({ isActive }) =>
                        cn(
                          'flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm font-medium',
                          isActive
                            ? 'border border-base-600 bg-base-800 text-ink-strong'
                            : 'text-ink-mid hover:bg-base-850 hover:text-ink-hi',
                        )
                      }
                    >
                      <Icon className="h-4 w-4" />
                      <span>{item.label}</span>
                    </NavLink>
                  );
                })}
                <NavLink
                  to="/faq"
                  onClick={() => setMobileOpen(false)}
                  className={({ isActive }) =>
                    cn(
                      'flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm font-medium',
                      isActive
                        ? 'border border-base-600 bg-base-800 text-ink-strong'
                        : 'text-ink-mid hover:bg-base-850 hover:text-ink-hi',
                    )
                  }
                >
                  <CircleHelp className="h-4 w-4" />
                  <span>{PAGE_LABEL.faq}</span>
                </NavLink>
              </div>
            </div>

            <div className="border-t border-base-700 pt-2.5 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
              <div className="mb-2 flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={toggleSkin}
                  className="btn btn-ghost h-9 flex-1 text-xs"
                >
                  {skin === 'dark' ? (
                    <>
                      <Sun className="h-3.5 w-3.5" /> 浅色主题
                    </>
                  ) : (
                    <>
                      <Moon className="h-3.5 w-3.5" /> 深色主题
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileOpen(false);
                    openCommandPalette();
                  }}
                  className="btn btn-ghost h-9 flex-1 text-xs"
                >
                  <Search className="h-3.5 w-3.5" /> 快捷搜索
                </button>
              </div>
              <button
                type="button"
                onClick={() => shell.logout()}
                className="flex h-9 w-full items-center justify-center gap-2 rounded-md border border-down/30 bg-down/10 text-xs font-medium text-down"
              >
                <LogOut className="h-3.5 w-3.5" /> 退出登录
              </button>
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      {/* Mobile Fixed Bottom 4-Tab Bar (< 768px) */}
      <nav
        aria-label="移动端底部导航"
        className="fixed inset-x-0 bottom-0 z-30 flex min-h-[3.5rem] items-center justify-around border-t border-base-700 bg-base-900 px-1 pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        {MOBILE_TABS.map((item) => {
          const Icon = item.icon;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                cn(
                  'relative flex flex-1 flex-col items-center justify-center gap-0.5 py-1.5 text-[11px] font-medium transition-colors active:bg-base-850',
                  isActive ? 'text-accent' : 'text-ink-lo',
                )
              }
            >
              {({ isActive }) => (
                <>
                  {isActive && (
                    <span
                      aria-hidden
                      className="absolute inset-x-4 top-0 h-[2px] rounded-b-full bg-accent"
                    />
                  )}
                  <Icon className="h-4 w-4" />
                  <span>{item.label}</span>
                </>
              )}
            </NavLink>
          );
        })}
      </nav>
    </div>
  );
}
