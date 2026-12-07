import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { lazy, Suspense, useEffect, type ReactNode } from 'react';
import { BrandMark, BrandWordmark } from './components/BrandLogo';
import { Layout } from './components/Layout';
import { FeedErrorBoundary } from './components/FeedErrorBoundary';
import { GlobalTooltipLayer } from './components/GlobalTooltip';
import { StaleTraderBanner } from './components/StaleTraderBanner';
import { Button, Spinner, Spinner3, TooltipProvider } from './components/ui';
import { useApp } from './lib/store';
import { boundaryKeyFor } from './lib/routeBoundary';

const LoginPage = lazy(() => import('./pages/LoginPage').then((m) => ({ default: m.LoginPage })));
const OverviewPage = lazy(() => import('./pages/OverviewPage').then((m) => ({ default: m.OverviewPage })));
const TradersPage = lazy(() => import('./pages/TradersPage').then((m) => ({ default: m.TradersPage })));
const TraderPage = lazy(() => import('./pages/TraderPage').then((m) => ({ default: m.TraderPage })));
const DecisionDetailPage = lazy(() =>
  import('./pages/DecisionDetailPage').then((m) => ({ default: m.DecisionDetailPage })),
);
const StrategyListPage = lazy(() => import('./pages/StrategyListPage').then((m) => ({ default: m.StrategyListPage })));
const StrategyEditorPage = lazy(() =>
  import('./pages/StrategyEditorPage').then((m) => ({ default: m.StrategyEditorPage })),
);
const BacktestPage = lazy(() =>
  import('./pages/BacktestPage').then((m) => ({ default: m.BacktestPage })),
);
const MarketPage = lazy(() => import('./pages/MarketPage').then((m) => ({ default: m.MarketPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const DataPage = lazy(() => import('./pages/DataPage').then((m) => ({ default: m.DataPage })));
const FaqPage = lazy(() => import('./pages/FaqPage').then((m) => ({ default: m.FaqPage })));
const NotFoundPage = lazy(() => import('./pages/NotFoundPage').then((m) => ({ default: m.NotFoundPage })));

export function App() {
  const status = useApp((s) => s.status);
  const lastError = useApp((s) => s.lastError);
  const bootstrap = useApp((s) => s.bootstrap);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  if (status === 'loading') {
    return (
      <div className="flex h-screen items-center justify-center bg-base-950 px-6">
        <div className="flex max-w-sm flex-col items-center gap-2.5 text-center">
          <BrandMark size={44} className="rounded-[11px] shadow-raised" />
          <BrandWordmark size="md" />
          <Spinner3 label={lastError ? '正在重新连接服务' : '正在恢复会话'} />
          <p className="text-xs text-ink-faint">LLM 合约交易终端</p>
          {lastError && (
            <div role="status" className="mt-2 flex flex-col items-center gap-2">
              <p className="text-xs leading-relaxed text-warn">
                服务可能正在重启或暂时不可达（{lastError}），已保留登录状态并正在自动重试…
              </p>
              <Button size="sm" variant="ghost" onClick={() => void bootstrap()}>
                立即重试
              </Button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <TooltipProvider>
      {/* 全局停摆横幅：放在 <Routes> 外层，所有路由下均可见。 */}
      <StaleTraderBanner />
      <GlobalTooltipLayer />
      <Routes>
        <Route
          path="/login"
          element={
            status === 'authenticated' ? (
              <Navigate to="/" replace />
            ) : (
              <Lazy>
                <LoginPage />
              </Lazy>
            )
          }
        />
        <Route
          element={
            <RequireAuth>
              <Layout />
            </RequireAuth>
          }
        >
          <Route
            path="/"
            element={
              <Lazy>
                <OverviewPage />
              </Lazy>
            }
          />
          <Route
            path="/traders"
            element={
              <Lazy>
                <TradersPage />
              </Lazy>
            }
          />
          <Route
            path="/traders/:id"
            element={
              <Lazy>
                <TraderPage />
              </Lazy>
            }
          />
          <Route
            path="/traders/:id/decisions/:recordId"
            element={
              <Lazy>
                <DecisionDetailPage />
              </Lazy>
            }
          />
          <Route
            path="/strategy"
            element={
              <Lazy>
                <StrategyListPage />
              </Lazy>
            }
          />
          <Route
            path="/strategy/:id"
            element={
              <Lazy>
                <StrategyEditorPage />
              </Lazy>
            }
          />
          <Route
            path="/backtest"
            element={
              <Lazy>
                <BacktestPage />
              </Lazy>
            }
          />
          <Route
            path="/market"
            element={
              <Lazy>
                <MarketPage />
              </Lazy>
            }
          />
          <Route
            path="/models"
            element={
              <Lazy>
                <SettingsPage defaultTab="models" />
              </Lazy>
            }
          />
          <Route
            path="/exchanges"
            element={
              <Lazy>
                <SettingsPage defaultTab="exchanges" />
              </Lazy>
            }
          />
          <Route
            path="/account"
            element={
              <Lazy>
                <SettingsPage defaultTab="account" />
              </Lazy>
            }
          />
          <Route
            path="/settings"
            element={
              <Lazy>
                <SettingsPage defaultTab="models" />
              </Lazy>
            }
          />
          <Route path="/appearance" element={<Navigate to="/settings?tab=appearance" replace />} />
          <Route
            path="/data"
            element={
              <Lazy>
                <DataPage />
              </Lazy>
            }
          />
          <Route
            path="/faq"
            element={
              <Lazy>
                <FaqPage />
              </Lazy>
            }
          />
          <Route
            path="*"
            element={
              <Lazy>
                <NotFoundPage />
              </Lazy>
            }
          />
        </Route>
      </Routes>
    </TooltipProvider>
  );
}

/**
 * 路由级错误与挂起边界（`routeBoundary.test.ts` 守卫）：
 * 以 `boundaryKeyFor(pathname)` 为 key，切换页面自动重置错误态。
 */
function Lazy({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <FeedErrorBoundary key={boundaryKeyFor(pathname)} fallback={<RouteCrashFallback />}>
      <Suspense fallback={<RouteFallback />}>{children}</Suspense>
    </FeedErrorBoundary>
  );
}

function RouteCrashFallback() {
  return (
    <div
      role="alert"
      className="flex min-h-[60vh] flex-col items-center justify-center gap-3 px-6 text-center"
    >
      <div className="text-base font-medium text-warn">这个页面渲染失败了</div>
      <div className="max-w-md text-xs leading-relaxed text-ink-lo">
        最可能的原因是某条数据不完整（页面内容一部分来自模型输出解析，字段缺失是常态）。
        <br />
        <strong className="font-semibold text-ink-mid">
          顶部导航仍然可用 —— 点别的页面即可继续操作
        </strong>
        ，不需要重启服务。
      </div>
      <div className="text-xs text-ink-faint">
        切走再切回来会重新渲染这个页面；若每次都崩，请把浏览器控制台的报错发出来。
      </div>
    </div>
  );
}

function RouteFallback() {
  return (
    <div
      role="status"
      aria-busy="true"
      className="flex min-h-[60vh] flex-col items-center justify-center gap-2 text-ink-lo"
    >
      <Spinner className="h-5 w-5 text-accent" />
      <span className="text-base">正在加载页面…</span>
    </div>
  );
}

function RequireAuth({ children }: { children: ReactNode }) {
  const status = useApp((s) => s.status);
  const location = useLocation();

  if (status !== 'authenticated') {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }
  return <>{children}</>;
}
