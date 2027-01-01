import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ChevronLeft,
  CircleStop,
  Clock,
  Minus,
  Play,
  Settings2,
  TrendingDown,
  TrendingUp,
  Zap,
} from 'lucide-react';
import {
  DEFAULT_MANAGED_RISK_PROFILE,
  MANAGED_RISK_PROFILES,
  MOMENTUM_SNIPER_BRAND_NAME,
  MOMENTUM_SNIPER_ENGINE_VERSION,
  PORTFOLIO_QUANT_BRAND_NAME,
  PORTFOLIO_QUANT_ENGINE_VERSION,
  beijingDayStartMs,
  inferPortfolioQuantProfile,
  isAiNative,
  isManagedRiskProfileId,
  isMomentumSniper,
  isPortfolioQuant,
  momentumSniperProfileFor,
  portfolioQuantProfileFor,
  usesManagedRadar,
  usesManagedRiskProfile,
  type EquitySnapshot,
  type OrderRecord,
  type TraderRiskProfileId,
} from '@aq/shared';
import { ApiError, api, extractStartConflict, type StartConflict, type TraderRow } from '../lib/api';
import { useApp, useEvents } from '../lib/store';
import { MAX_CACHED_EQUITY_POINTS, useSummaries } from '../lib/summaries';
import { useDocumentTitle, usePolled, useTabVisible } from '../lib/hooks';
import { useRunOnce } from '../lib/actions';
import { pickPositions } from '../lib/pickPositions';
import { displayAvailable, displayMarginUsed } from '../lib/accountDisplay';
/*
 * ⚠️ 账本判据必须走**共享实现** —— 用户实测过"同一个数在四个地方各算了一遍，
 * 而我只修了其中一处"。这里原来是一份本地副本（`Math.abs(ledger.gap) >= 0.01`），
 * 于是模拟盘那条新分支（`dryRun === true` → 不校准）只修了共享库、漏了这一页。
 */
import { isLedgerSuspect } from '../lib/fleetTotals';
import { Badge, Button, ErrorNote, Panel, SegmentedControl, Spinner3, cn } from '../components/ui';
import { ModeBadge, TraderStatusBadge } from '../components/Badges';
import { TraderAvatar } from '../components/TraderAvatar';
import { ExchangeAccountChip, accountOf } from '../components/ExchangeAccountChip';
import { DecisionFeed } from '../components/DecisionFeed';
import { AiNativeExportMenu, AiNativePlaybookPanel } from '../components/AiNativePanels';
import { ManagedIntelPanel } from '../components/ManagedIntelPanel';
import { SniperBtcBadge, SniperPanel } from '../components/SniperPanel';
import { V4PortfolioPanel, V4RegimeBadge } from '../components/V4PortfolioPanel';
import { ManagedRiskConfirmModal, ManagedRiskInlineSwitcher } from '../components/ManagedRiskProfileControl';
import { isOpenOrder, TraderTables, type TraderTabId } from '../components/TraderTables';
import { isPaperView } from '../lib/glossary';
import { pnlFormulaText, statsCosts } from '../components/PnlBreakdown';
import { DashboardEquityChart, WinLossBar } from '../components/DashboardCharts';
import {
  EQUITY_RANGES,
  filterByRange,
  type EquityRange,
} from '../components/equityCurve';
import { buildSymbolChartPriceLines } from '../components/chartPriceLines';
import { ConfirmStopTrader } from '../components/ConfirmStopTrader';
import { StartConflictModal } from '../components/StartConflictModal';
import { TelegramSwitch } from '../components/TelegramSwitch';
import { TraderConfigModal } from '../components/TraderConfigModal';
import { MoneyBadge } from './overviewParts';
import {
  DEFAULT_SETTLE_ASSET,
  fmtDateTime,
  fmtInt,
  fmtNum,
  fmtPendingDuration,
  fmtPercent,
  fmtProfitFactor,
  fmtUsd,
  fmtUsdSigned,
  pnlColor,
  timeAgo,
} from '../lib/format';

import {
  computeEffectiveLeverage,
  computeTodayBaseline,
  curveBaselineForTrader,
  dismissError,
  dismissedFingerprint,
  nextBeijingMidnightDelayMs,
  num,
  ownPositionsOf,
  resolveEquityWindowFirst,
  toAccountState,
  useMeasuredHeight,
  type ChartTab,
} from './trader/traderPageHelpers';
import {
  CandlesPanel,
  EquityMiniStrip,
  EquityWindowLine,
  KpiSegmentBar,
  MarginDonutGauge,
  MetricCard,
  PnlMiniSparkline,
} from './trader/TraderPanels';
import { buildKpiPnlSeries, type SparklineTone } from '../lib/sparkline';

type RightRailTab = 'feed' | 'radar_notes' | 'theses' | 'playbook';
type V4RightTab = 'v4_portfolio' | 'feed';
type SniperRightTab = 'sniper_cockpit' | 'feed';

export function TraderPage() {
  /*
   * 当前被收起的**那一条**错误消息（空串 = 没有收起任何一条）。
   * 初始值取自 `sessionStorage`，所以刷新之后它仍然是收起的 —— 而换了一条新错误
   * （指纹不同）就会重新显示出来。
   */
  const [dismissedError, setDismissedError] = useState(dismissedFingerprint);
  const [rightTab, setRightTab] = useState<RightRailTab>('feed');
  const [v4RightTab, setV4RightTab] = useState<V4RightTab>('v4_portfolio');
  const [sniperRightTab, setSniperRightTab] = useState<SniperRightTab>('sniper_cockpit');
  const params = useParams();
  const traderId = Number(params.id);
  const navigate = useNavigate();
  const system = useApp((s) => s.system);
  const catalog = useApp((s) => s.catalog);
  const socketOpen = useEvents((s) => s.status) === 'open';
  /*
   * 平仓后用 REST 的结果覆盖 store 里的持仓 —— 见 `onPositionsChanged` 上的说明。
   * 这里取的是**动作**（引用稳定），不是状态，所以不会引起额外渲染。
   */
  const setLivePositions = useEvents((s) => s.setPositions);
  const live = useEvents((s) => (Number.isFinite(traderId) ? s.byTrader[traderId] : undefined));
  const liveStatus = live?.status ?? null;
  const storeTraders = useApp((s) => s.traders);
  const statsMap = useSummaries((s) => s.stats);
  const cachedEquity = useSummaries((s) =>
    Number.isFinite(traderId) ? s.equityByTrader[traderId] : undefined,
  );
  const putEquityBatch = useSummaries((s) => s.putEquityBatch);
  const fetchStats = useSummaries((s) => s.fetchOne);

  const [configOpen, setConfigOpen] = useState(false);
  /**
   * 「停止」是否已请求确认。
   *
   * ⚠️ 这个状态存在的理由（外部 issue #121）：停止**不会平仓**，
   * 所以误停一台持有杠杆仓位的机器人 = 那些仓位从此没人管保护位。
   * 此前这个按钮**单击即停**，而列表页同一个操作是有确认的。
   */
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [startConflict, setStartConflict] = useState<StartConflict | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tgBusy, setTgBusy] = useState(false);
  const [tgOptimistic, setTgOptimistic] = useState<boolean | null>(null);
  const [riskProfileBusy, setRiskProfileBusy] = useState(false);
  const [riskProfileFeedback, setRiskProfileFeedback] = useState<string | null>(null);
  const [pendingRiskProfile, setPendingRiskProfile] = useState<TraderRiskProfileId | null>(null);
  const riskFeedbackTimerRef = useRef<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [tableTab, setTableTab] = useState<TraderTabId>('positions');
  const [chartTab, setChartTab] = useState<ChartTab>('equity');
  const [range, setRange] = useState<EquityRange>('ALL');
  /** 权益曲线弹性宿主 DOM 节点（callback ref，跨 loading 首帧/切标签/收起展开必定重绑 ResizeObserver）。 */
  const [equityHostEl, setEquityHostEl] = useState<HTMLDivElement | null>(null);
  /**
   * 手动覆盖"要不要收起曲线"。
   *
   * ⚠️ **默认永远是展开的**（`null` 就走展开），不再由数据形状决定。
   *
   * 原来的规则是"有形状（≥3 点且有波动）才展开，否则塌成 36px 的缩略条"。
   * 那条规则让**同一块版面随数据变高变矮**：机器人刚开始跑时是一行细条，
   * 跑够两个周期后突然长成 220px 图表，下面的持仓表和决策流跟着上下跳。
   * 用户的原话是「也是同理」—— 与总览页那条同一个要求：**不管有没有数据，
   * 展开状态都要一致**。
   *
   * 保留手动开关：`true` = 用户自己点开（现在等于默认），`false` = 用户自己
   * 收起。那是个**显式动作**，与"数据一变版面就跳"是两回事。
   */
  const [chartOverride, setChartOverride] = useState<boolean | null>(null);
  /*
   * **决策流聚焦模式**（2026-10-13 用户要求）。
   *
   * 用户的原话：
   * > 「这一块UI展示区域太小了，根本显示不了这么多，**直接跳转把这块占用全部页面**。
   * >  把结论那块移动到左边」
   *
   * ## 为什么用"聚焦开关"而不是直接改成全宽
   *
   * 右栏（决策流）在 xl 下只占 `flex-[2]`（40%），而团队看板要显示
   * 总管 + 4 分析师 + 辩论 + 裁决 + 风控，**40% 宽确实装不下**。
   *
   * 但**直接改成全宽会牺牲行情图表与账户卡片** —— 那些也是操作员要看的东西。
   * 所以做成**一个可切换的视图**：需要细看团队时点「全屏」，看完点「返回」。
   *
   * ⚠️ 三态：
   * ```
   *   null  → 跟随模式默认（**当前三种模式都 = 常规两栏**）
   *   true  → 强制全屏
   *   false → 强制常规
   * ```
   *
   * ⚠️⚠️ **本段曾写「团队模式 = 全屏」，那是错的，2026-10-15 核对后改掉。**
   * 我曾照那个想法把团队模式默认设成全屏，用户看到后的原话是：
   * > 「这是什么鬼UI BUG？**我是让你把右边策略上下占满，不是把整个网页占满了！**
   * >  这其他功能怎么展示」
   *
   * 现行为是 `feedFocusOverride ?? false`（完整理由见下面 `feedFocus` 那段）——
   * "跟随默认"目前等价于"常规"。**不要**把它改回按模式判断：
   * 那会重演"全屏把图表与账户卡挤掉"这件事。
   *
   * 团队看板当年"40% 宽装不下"的问题，改由**行内布局**解决
   *（2026-10-15：产出给两行、职责让位 —— 见 `TeamBoard.tsx` 的 `AgentRow`），
   * 而不是靠占满整页。
   */
  const [feedFocusOverride, setFeedFocusOverride] = useState<boolean | null>(null);
  const { runOnce, busyId: runOnceBusyId } = useRunOnce();

  const tradersQuery = usePolled((signal) => api.traders(signal), {
    intervalMs: socketOpen ? 8000 : 4000,
  });
  const modelsQuery = usePolled((signal) => api.aiModels(signal), { intervalMs: 60_000 });
  const strategiesQuery = usePolled((signal) => api.strategies(signal), { intervalMs: 60_000 });
  /*
   * 交易所账户列表 —— 只为了页头能显示**这个机器人用的是哪个钱包**。
   *
   * 原来页头显示的是环境标签（「币安 USDT 本位合约（实盘）」），
   * 那说的是**平台**，不是**账户**。同一个平台下可能配了多个钱包，
   * 而"这台机器人花的是哪一笔钱"是操作员最需要一眼确认的事 ——
   * 尤其当多个机器人共用一个账户时。
   */
  const exchangeAccountsQuery = usePolled((signal) => api.exchangeAccounts(signal), {
    intervalMs: 300_000,
  });

  const equityQuery = usePolled(
    async (signal) => {
      const rows = await api.traderEquity(traderId, MAX_CACHED_EQUITY_POINTS, signal);
      putEquityBatch({ [traderId]: rows });
      return rows;
    },
    {
      intervalMs: 30_000,
      enabled: Number.isFinite(traderId),
      deps: [traderId],
    },
  );

  // The exchange's own view of the account. `fetchAccountState` reads live from
  // the exchange, so this is polled only while the tab is visible and rarely —
  // the running loop fetches the same figures every cycle anyway.
  const tabVisible = useTabVisible();

  const accountQuery = usePolled((signal) => api.traderAccount(traderId, signal), {
    intervalMs: 60_000,
    enabled: Number.isFinite(traderId),
    paused: !tabVisible,
    deps: [traderId],
  });

  const accountState = toAccountState(accountQuery.data?.account ?? null);

  /*
   * 实时持仓的唯一轮询已合并至 `TraderTables`（10 秒一次、可见页签才轮询，
   * 并直接回写 `useEvents.setLivePositions`），避免页面内多路定时器重复请求 `/positions`。
   */

  /*
   * 账户上的外部交易活动 —— 见 `api.foreignActivity` 上的说明。
   *
   * 轮询间隔比账户读数**慢得多**（它来自每 10 轮一次的深对账，快轮询没有意义），
   * 而且机器人在停止状态下也要能读到（那正是最需要它的时刻）。
   */
  const foreignQuery = usePolled((signal) => api.foreignActivity(traderId, signal), {
    intervalMs: 120_000,
    enabled: Number.isFinite(traderId),
    deps: [traderId],
  });
  const foreign = foreignQuery.data ?? null;

  /*
   * The settlement unit the exchange reports, reused by `ConfigSummary`'s 起始权益
   * and the account strip underneath, so both read in the same unit.
   * Falls back to USDT, which is what every payload we have actually uses.
   */
  const rawAsset = accountQuery.data?.account?.asset;
  const settleAsset = typeof rawAsset === 'string' && rawAsset.trim() ? rawAsset.trim() : DEFAULT_SETTLE_ASSET;

  const trader: TraderRow | null =
    (tradersQuery.data ?? storeTraders).find((row) => row.id === traderId) ?? null;
  const managedIntelQuery = usePolled(
    (signal) => api.traderManagedIntel(traderId, signal),
    {
      intervalMs: 25_000,
      enabled: Number.isFinite(traderId) && Boolean(trader && usesManagedRadar(trader.mode)),
      paused: !tabVisible,
      deps: [traderId, trader?.mode],
    },
  );
  const aiNativePlaybookQuery = usePolled(
    async (signal) => {
      try {
        return await api.aiNativePlaybook(traderId, signal);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          return { rules: [], maxActiveRules: 12, minSampleCount: 5, maxCounterexamples: 3 };
        }
        throw err;
      }
    },
    {
      intervalMs: 60_000,
      enabled: Number.isFinite(traderId) && Boolean(trader && isAiNative(trader.mode)),
      paused: !tabVisible,
      deps: [traderId, trader?.mode],
    },
  );
  const v4StateQuery = usePolled((signal) => api.traderV4State(traderId, signal), {
    intervalMs: 20_000,
    enabled: Number.isFinite(traderId) && Boolean(trader && isPortfolioQuant(trader.mode)),
    paused: !tabVisible,
    deps: [traderId, trader?.mode],
  });
  const sniperStateQuery = usePolled((signal) => api.traderSniperState(traderId, signal), {
    intervalMs: 15_000,
    enabled: Number.isFinite(traderId) && Boolean(trader && isMomentumSniper(trader.mode)),
    paused: !tabVisible,
    deps: [traderId, trader?.mode],
  });
  useEffect(() => {
    setRightTab('feed');
    setV4RightTab('v4_portfolio');
    setSniperRightTab('sniper_cockpit');
    setActionError(null);
    setConfigOpen(false);
    setStopConfirmOpen(false);
    setStartConflict(null);
    setConflictError(null);
    setPendingRiskProfile(null);
    setRiskProfileFeedback(null);
  }, [traderId]);
  /*
   * 决策流是否聚焦 —— 见 `feedFocusOverride` 的三态说明。
   *
   * ⚠️⚠️ **默认必须是 `false`（2026-10-13 用户纠正）**。
   *
   * 我曾把团队模式的默认值设成"全屏"，理由是"团队看板在 40% 宽里装不下"。
   * 用户看到后的反应：
   * > 「这是什么鬼UI BUG？**我是让你把右边策略上下占满，不是把整个网页占满了！**
   * >  这其他功能怎么展示」
   *
   * **他说得对，而我理解错了两件事**：
   * ```
   *   用户要的：右栏【上下】占满 —— 纵向的高度，不要留白
   *   我做的：  决策流【左右】占满整页 —— 把主内容（图表、账户卡）整个挤掉了
   * ```
   * 而"占满整页"会让**其他功能根本没有地方展示** —— 那是把一个问题
   * 换成了更大的一个问题。
   *
   * 所以全屏只作为**手动开关**（工具栏「全屏」），默认仍是两栏布局。
   * 而"右栏上下占满"是布局本身该做到的事（见 `PageShell` 的 `fillHeight`）。
   */
  const feedFocus = feedFocusOverride ?? false;
  /**
   * 这个机器人用的钱包名。取不到时回落到通用称呼，不显示空。
   *
   * ⚠️ **必须在 `trader` 之后**：这里引用了 `trader?.exchangeAccountId`，
   * 而它下面的 `.find()` 是**同步执行**的 —— 放在 `trader` 声明之前会撞上
   * 暂时性死区（`Cannot access before initialization`），整棵 React 树会卸载。
   * 类型检查抓不到它，因为引用包在箭头函数里、看起来像是稍后才跑。
   */
  /*
   * 用户 2026-11-11：「详情页要能清楚看到机器人使用的是什么交易所什么钱包
   * （有测试网的也要清楚看到）」。原来只取了 label（且没渲染），现在取整行。
   */
  const exchangeAccount = accountOf(exchangeAccountsQuery.data, trader?.exchangeAccountId);
  const status = liveStatus ?? trader?.status ?? 'stopped';
  /*
   * 决策流用它决定要不要显示"正在请求模型"这一条。
   *
   * 取**并集**而不是只看 REST：REST 那一份最多滞后 8 秒，刚点下「启动」时它还是
   * `false`，而那时周期可能已经开始了；反过来，刚点「停止」时推送也还没到。
   * 两种口径都在说"在跑"才显示转圈，是为了不出现"停了还在转"的假状态
   * （`LAYOUT.md` §7）。`error` / `safe_mode` 下循环仍在，但连续失败本身就该
   * 被看见 —— 那个状态由页头的徽章与横幅负责，这里的转圈只属于正常周期。
   */
  const running =
    trader?.isRunning === true ||
    liveStatus === 'running' ||
    liveStatus === 'starting' ||
    liveStatus === 'safe_mode';
  const [runtimeNowMs, setRuntimeNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setRuntimeNowMs(Date.now());
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      setRuntimeNowMs(Date.now());
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [running]);
  const stats = statsMap[traderId] ?? null;
  /*
   * 熔断器的当前读数。机器人在**停止**时服务端给 `null`（没有内存里的配置可用来
   * 判定），所以这里也要区分「不知道」与「没有熔断」—— 只有 `blocked === true`
   * 时才渲染那一行。
   */
  const breaker = stats?.circuitBreaker ?? null;

  useDocumentTitle(trader?.name ?? `机器人 ${params.id}`);

  useEffect(() => {
    if (!Number.isFinite(traderId)) return;
    void fetchStats(traderId);
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void fetchStats(traderId);
    }, socketOpen ? 12_000 : 6_000);
    return () => window.clearInterval(timer);
  }, [traderId, fetchStats, socketOpen]);

  /* --- derived headline numbers ----------------------------------------- */

  /*
   * ⚠️ **持仓用「实时查询」优先，WebSocket 镜像只作兜底。**
   *
   * 原来只用 `live?.positions ?? []`（WS 推送的本地镜像）。而镜像要等事件流
   * 把它建起来 —— 服务刚重启、或者页面刚打开而事件还没到的那几秒里它是空的，
   * 于是卡片显示「持仓 0」，而**同一个页面下方那张卡上的"浮动 −$0.13"却有值**
   * （那个数字走了 `stats?.unrealizedPnl ?? …` 的回落）。同一张卡上两个数字
   * 来自不同源、互相矛盾。
   *
   * 更荒谬的是：`accountQuery` **已经拿到了交易所的真实持仓**，只是没人用它。
   * 所以这里改成实时优先 —— 它回答的正是"**现在**交易所那边有什么"。
   */
  /*
   * ⚠️ **「读不到」不是「没有持仓」—— 这两件事必须分开显示。**
   *
   * `/api/traders/:id/account` 在**机器人没在运行时**直接返回
   * `{ live: false, positions: [] }`（见 `liveExchangeView`），而且在读取
   * 交易所失败时也返回空数组。两种情况下持仓数都是 0。
   *
   * 而下面那张卡的语义是"你有几个仓" —— 把"查不到"渲染成 `0`，
   * 就是在告诉操作员**"你已经空仓了"**，而事实可能是"我们没能问到"。
   * 实测踩到过：部署重启服务后刷新页面，机器人还没被 manager 拉起来，
   * 卡片显示「持仓 0」，而几秒后同一个页面上持仓表里躺着两个仓位。
   *
   * **一个会主动说谎的仪表盘比没有仪表盘更危险**：操作员会据此判断
   * "仓位已经平了、可以放心操作"，而真实敞口一直在那里。
   *
   * 所以卡片在读不到时显示 `—` 并说明原因；数字只在数据真的可信时才给。
   *
   * 用的是 `accountQuery`（实时查交易所）而不是页面上的 `live`（WebSocket
   * 推送的本地镜像）：后者在 socket 断开时给的是过期数据，而这里要回答的
   * 恰恰是"**现在**交易所那边到底有没有仓"。
   *
   * ⚠️ **必须在 `positions` 之前声明。** 那个变量要用 `accountView`，而这个
   * 文件里为此白屏过一次 —— `const` 的暂时性死区在类型检查里看不见
   * （尤其是引用包在回调或 `??` 里的时候），只在运行时炸。
   */
  const accountView = accountQuery.data ?? null;
  const liveUnavailable = accountView !== null && accountView.live === false;
  const liveUnavailableWhy =
    accountView?.error ??
    '机器人当前未在运行，或交易所暂时无法读取 —— 这是"读不到"，不是"没有持仓"。';

  /*
   * ⚠️ **持仓用「实时查询」优先，WebSocket 镜像只作兜底。**
   *
   * 原来只用 `live?.positions ?? []`（WS 推送的本地镜像）。而镜像要等事件流
   * 把它建起来 —— 服务刚重启、或者页面刚打开而事件还没到的那几秒里它是空的，
   * 于是卡片显示「持仓 0」，而**同一个页面下方那张卡上的"浮动 −$0.13"却有值**
   * （那个数字走了 `stats?.unrealizedPnl ?? …` 的回落）。同一张卡上两个数字
   * 来自不同源、互相矛盾。
   *
   * 更荒谬的是：`accountQuery` **已经拿到了交易所的真实持仓**，只是没人用它。
   * 所以这里改成实时优先 —— 它回答的正是"**现在**交易所那边有什么"。
   */
  const positions = pickPositions(accountView?.positions, live?.positions);
  // 共享实时账户下的他机/手动仓位 id===0，仅作表格可见展示；单机器人名义敞口、杠杆与持仓数只认自有持仓。
  const ownPositions = useMemo(() => ownPositionsOf(positions), [positions]);
  const [syncedOpenOrders, setSyncedOpenOrders] = useState<OrderRecord[] | null>(null);
  useEffect(() => {
    setSyncedOpenOrders(null);
  }, [traderId]);

  /*
   * ⚠️ **必须用 `isOpenOrder`，不能自己写判定。**
   *
   * 这里原本是一个本地正则：`!/FILLED|CANCELED|.../i.test(order.status)`。
   * 而下方 `TraderTables` 的「当前委托 N」用的是 `isOpenOrder()` ——
   * **两套判定数出来的是两个数**，于是同一屏上「挂单 4」与「当前委托 2」
   * 互相矛盾（用户实际就是这样发现的）。
   *
   * 后者是对的：`isOpenOrder` 用的是完整的终态集合（含
   * `EXPIRED_IN_MATCH` / `EXPIRED_IN_FUTURES` 这两个**旧正则没覆盖**的状态），
   * 而 `TraderTables` 里有一段注释记录了他们为"已结算的止损单仍停留在委托里"
   * 这个问题专门建了它。
   *
   * **同一屏上的同一个概念只能有一个判定。** 两个"都对"的实现放在一起，
   * 结果就是两个都不可信。
   */
  const openOrders = useMemo(
    () => (syncedOpenOrders ?? (live?.orders ?? []).filter(isOpenOrder)),
    [syncedOpenOrders, live?.orders],
  );

  /*
   * 行情图表当前显示的币种。
   *
   * 默认取第一个持仓（或活跃挂单），而下方表格里的币种名可以点击把它换掉 ——
   * 用户看到某个陌生币种时，最自然的动作就是"让我看看它长什么样"。
   *
   * `undefined` 表示还没选过：那时跟随第一个持仓/挂单。**一旦用户点过就不再自动跟随** ——
   * 否则行情会因为持仓变动跳走，那比不跳更烦人。
   *
   * ⚠️ **只依赖 `positions` 与 `openOrders`，而它们在上面** —— 这个位置上不能引用任何在它之后声明的
   * 变量。我用 `.find(回调)` 引用过后面声明的 `trader`，撞上暂时性死区、整页白屏；
   * 类型检查抓不到那种错，因为引用包在回调里、看起来像是稍后才跑。
   */
  const [pickedSymbol, setPickedSymbol] = useState<string | undefined>(undefined);
  useEffect(() => {
    setPickedSymbol(undefined);
  }, [traderId]);
  const chartSymbol = pickedSymbol ?? ownPositions[0]?.symbol ?? openOrders[0]?.symbol ?? positions[0]?.symbol;
  const chartPriceLines = useMemo(
    () => buildSymbolChartPriceLines({ symbol: chartSymbol, positions, openOrders }),
    [chartSymbol, positions, openOrders],
  );
  const selectChartSymbol = (symbol: string) => {
    setPickedSymbol(symbol);
    setChartTab('candles');
    setChartOverride(false);
    setFeedFocusOverride(false);
  };
  /*
   * ⚠️ **判断"有没有东西占着保证金"必须用交易所给的数，不能用镜像。**
   *
   * `live` 是 WebSocket 镜像 —— 推送断开/重连时它是空的，于是 `nothingOpen`
   * 会误判成"什么都没有"，把保证金占用算成 0，而下方「挂单占用」还显示着真实值
   * （用户 2026-10-08 报的那一幕：3 个挂单、卡片 0.00、下面 26.74）。
   *
   * 与 `positions` 同一个取舍：**这类判断问交易所，不问镜像**。
   * 交易所读数还没到（首屏）时才回落到镜像。
   */
  const openOrderTotal = accountView?.openOrderCount ?? openOrders.length;

  // A REST page wins, but the socket appends snapshots between polls, so both
  // are merged and de-duplicated by timestamp.
  const snapshots: EquitySnapshot[] = useMemo(() => {
    const merged = new Map<string, EquitySnapshot>();
    for (const row of cachedEquity ?? []) merged.set(row.timestamp, row);
    for (const row of equityQuery.data ?? []) merged.set(row.timestamp, row);
    for (const row of live?.equity ?? []) merged.set(row.timestamp, row);
    return [...merged.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }, [cachedEquity, equityQuery.data, live?.equity]);

  const equity = stats?.equity ?? snapshots[snapshots.length - 1]?.equity ?? trader?.initialEquity ?? 0;
  const runtimeStartIso = running ? (trader?.startedAt ?? snapshots[0]?.timestamp ?? null) : null;

  /*
   * 最近一条快照里的**交易所账户读数**。
   *
   * ## 为什么需要它
   *
   * 机器人停止时，`api.traderAccount()` 拿不到实时值，「交易所账户」那一行
   * 就只显示「暂无实时读数」。于是这一页上有两个**无法对照**的数字：
   *
   *     归属权益 9.4246     ← 初始 9.1 + 本机器人累计净 +0.3246
   *     交易所账户          ← 「暂无实时读数」
   *
   * 而同一个账户上另外两个机器人分别亏了 0.4005 与 0.4663 ——
   * **它们亏的钱是从同一个钱包扣的**，所以钱包里实际只有 7.54。
   * 操作员看到 9.42、去交易所看到 7.54，自然会问为什么对不上。
   *
   * 快照里存着当时的真实账户权益（`accountEquity`）与可用余额，
   * **数据在库里、界面却不说** —— 那才是困惑的来源。
   *
   * ## 取的是账户口径，不是归属口径
   *
   * `accountEquity` / `accountUnrealizedPnl` 是**账户级**的（共享钱包）；
   * 而 `equity` / `unrealizedPnl` 是**归属这个机器人**的。
   * 混用会让这一行和上面的指标卡对不上，那正是它要消除的问题。
   */
  const lastKnownAccount = useMemo(() => {
    const latest = snapshots[snapshots.length - 1];
    if (!latest) return null;
    return {
      at: latest.timestamp,
      account: {
        equity: latest.accountEquity,
        walletBalance: latest.accountEquity - latest.accountUnrealizedPnl,
        availableBalance: latest.availableBalance,
        unrealizedPnl: latest.accountUnrealizedPnl,
        marginUsed: latest.marginUsed,
        /*
         * ⚠️ **快照里没有「挂单占用」这一项**（它是交易所账户的实时读数，
         * 而快照只存持仓侧的数字）。这里显式声明为 `undefined` 而不是省略，
         * 是为了让这个兜底对象与 `TraderAccountState` 同形 —— 否则
         * `account = accountState ?? lastKnownAccount?.account` 会推出一个
         * **少一个字段的联合类型**，读 `account.openOrderMargin` 直接编译不过。
         */
        openOrderMargin: undefined,
      },
    };
  }, [snapshots]);
  const notional = ownPositions.reduce((sum, p) => sum + p.notional, 0);
  /*
   * ── 「空仓」时，保证金占用与可用余额该显示什么（2026-10-04 修的两个 BUG）────
   *
   * 用户的原话：「**明明现在没有持仓和挂单，但是居然显示：保证金占用（USDT）23.63**」，
   * 以及「**可用 74.57，和交易所里面实际的也对不上**」。
   *
   * 现场两个数字**同源**：
   *
   * ```text
   * 钱包 97.94 · 可用 74.57 · 快照      ← 而 97.94 − 74.57 = 23.37 ≈ 占用的 23.63
   * ```
   *
   * 它们都来**20 分钟前的账户快照**（`account.marginUsed` / `account.availableBalance`），
   * 而紧挨着的副行写「当前无持仓」（来自实时 `positions`）—— 一张卡上两个时效。
   *
   * ## 为什么可以直接推算，而不是"猜"
   *
   * 服务端口径是 `marginUsed = totalPositionInitialMargin + openOrderMargin` ——
   * **两项都由持仓与挂单产生**。所以"实时持仓为空、挂单为空"时，
   * **占用必然是 0**，而"可用 = 钱包 − 占用"也就等于钱包。
   * 这是这个量的定义推出来的结论，**比一个陈旧快照更准确**。
   *
   * 判据要求**持仓与挂单都空** —— 只判持仓会把"只有挂单"的情形误报成 0
   * （那正是 2026-09-29 踩过的坑，见「保证金占用」卡副行里"挂单占用"那半句的来历）。
   *
   * ⚠️ **读不到时仍然显示 `—`，不显示 0。** 与卡片其它格同一条纪律：
   * `—` 是"我们不知道"，`0` 是"我们问过了，是零"。
   */
  /* 有效杠杆放在 calibratedEquity 就绪后统一按归属权益计算（见下方）。 */
  /*
   * ⚠️ **浮盈优先用【实时持仓】，不能用快照 —— 否则同一屏两个数会打架。**
   *
   * 用户 2026-10-07 实测：卡片写 `交易盈亏 +$0.92`，而下方持仓行写「未实现 +$0.01」。
   * 反推那个 0.92：`0.95872（账本已实现） + (−0.0387) = 0.920` —— 也就是说
   * 卡片用的浮盈是 **-0.0387**，而它来自 `stats.unrealizedPnl`，即
   * `equity_snapshots` 里**最近一条快照**的浮盈。快照每周期才写一次，
   * 行情一动它就过期了。
   *
   * 而 `positions` 是**实时**从交易所读回来的（`live` 优先，见 `pickPositions`），
   * 它的浮盈与持仓行显示的是**同一个数**。所以：
   *
   *  · 拿得到实时数据（`liveUnavailable === false`）→ 用持仓求和，**空仓就是 0**；
   *  · 拿不到（机器人停了）→ 才回落到快照值。
   *
   * 原来反过来（快照优先），于是"卡片说亏 0.04、下面说赚 0.01"这种自相矛盾
   * 会在每次行情波动后出现 —— 而这两个数在同一个屏幕上。
   */
  /*
   * ⚠️ **不能用"交易所账户的全部持仓"当本机器人的浮盈。**
   *
   * 独立验收（2026-10-07）指出：`positions` 来自 `/traders/:id/account`，而那条路由的
   * `livePositions` 是**整个账户**的 `positionRisk`（共享钱包上所有机器人 + 手动仓）。
   * 首页「交易盈亏」「今日盈亏」「总收益率」都拿它当自己的浮盈 —— 一旦这个账户下
   * 跑第二个机器人，三个数字会全部被别人的仓位污染。**现在只有一个机器人，所以看不出来，
   * 但那是运气。** 服务端现已单独给出 `ownUnrealizedPnl`（按本机器人持仓过滤）。
   *
   * 首屏（`accountView === null`）也走回落：那时 `ownUnrealizedPnl` 还没到，
   * 若当成 0 会先闪一个"只有已实现"的数、随后跳变。
   */
  const ownUnrealized = accountView?.ownUnrealizedPnl;
  const unrealized =
    liveUnavailable || accountView === null || ownUnrealized == null
      ? (stats?.unrealizedPnl ?? 0)
      : ownUnrealized;
  /*
   * ⚠️ **账本可能不准 —— 与交易所差额显著时改用交易所的真实值。**
   *
   * 用户 2026-10-07 报的：「起始权益 100.05，现在 100.84，为什么显示 +$1.29？」
   *
   * `stats.realizedPnl` 是 `trades.net_pnl` 求和（**账本**）。而交易循环每轮都在算
   * 「账本净额 vs 交易所流水净额」并写进 `settings.ledger_check:<id>` ——
   * 那个 gap 就是要给他看的。这个机器人**漏记了 33 张平仓单的手续费**，
   * 账本只好拿开仓费顶上（11 笔呈现精确的 `fee = 2 × entry_fee`），
   * 于是账本比真相**多了 0.496 USDT**，界面把它显示成 +1.29。
   *
   * 所以：**差值明显时，以交易所为准**。那才是他账户里真实的钱。
   */
  const ledger = trader?.ledger ?? null;
  /*
   * ⚠️⚠️ **必须用 `isPaperView()` 的三级回落，不能只读 `stats.dryRun`**
   *      （2026-10-21 曲线口径修过一次；2026-11-23 `ledgerSuspect` 与「今日盈亏」同步收口）
   *
   * 机器人停止时 `stats?.dryRun` 为 `null` —— 只传 `stats?.dryRun` 会让停机后的模拟盘
   * 被当成实盘，拿恒为 0 的 `exchangeNet` 校准，把历史盈亏静默清零。
   * 统一走 `isPaperView()` 三级回落（运行时 → 持久化 `trader.dryRun` → 进程级 `system.dryRun`）。
   */
  const isDryRun = isPaperView({
    runtimeDryRun: stats?.dryRun,
    persistedDryRun: trader?.dryRun,
    processDryRun: system?.dryRun,
  });
  const ledgerSuspect = isLedgerSuspect(ledger, isDryRun);
  const realized = ledgerSuspect ? ledger!.exchangeNet : (stats?.realizedPnl ?? 0);
  /*
   * ⚠️ **卡片上那个"总盈亏"必须与下面的权益曲线同口径 —— 含浮盈。**
   *
   * 用户实测到的矛盾：卡片写 **+$1.03**（`realizedPnl`，只含已平仓），
   * 而曲线「本段变化」写 **+$1.32** —— 同一屏两个"盈亏"，差的 0.29
   * 正好是当前持仓的浮盈。他的原话：
   *
   *   「这个就和下面的统一吧，不要净额了，把浮盈算上」
   *
   * `TraderStats.equity` 的定义就是 `initialEquity + realizedPnl + unrealizedPnl`
   * （见 `domain.ts`），所以 `realized + unrealized` 与
   * 「归属权益 − 起始权益」**严格相等**，两者不会随行情漂移出差异。
   *
   * 而同一张卡的副行（「今日」与「总收益率」）本来就是含浮盈的口径 ——
   * `todayPnl = equity − 今日基线`、`totalReturnPercent` 也基于 `equity`。
   * 也就是说：这一处是**全卡唯一的例外**，改完三者才一致。
   */
  const openAccruedFunding = isDryRun
    ? ownPositions.reduce(
        (sum, p) =>
          sum +
          (typeof p.accruedFundingUsd === 'number' && Number.isFinite(p.accruedFundingUsd)
            ? p.accruedFundingUsd
            : 0),
        0,
      )
    : 0;
  const totalPnl = realized + openAccruedFunding + unrealized;
  /*
   * ⚠️ **卡片上的三个数必须同口径 —— 否则它们之差就是账本的那个 gap。**
   *
   * 2026-10-07 独立验收发现的第二处不自洽：主数字「交易盈亏」已经改用交易所校准值
   * （`realized = ledger.exchangeNet`），而同一张卡的「今日盈亏」「总收益率」仍然
   * 走未校准的账本权益（`stats.equity`，里面含 `platformNet`）。
   * 三个数的差恰好等于 `ledger.gap`（当时 0.175728）。
   *
   * 修法：用**同一个** `realized`（已校准）、`openAccruedFunding`（仅模拟盘未结资金费，与
   * 服务端 `attributedEquity` 严格同构；实盘恒为 0 防双计）与**同一个** `unrealized`（实时）
   * 重算"归属权益"，让卡片的每个数都从它派生。
   * 服务端的 `computeTraderStats` 本身没算错 —— 它只是不知道账本已被校准，
   * 所以这一层校准只能在前端做（或者把校准下沉到服务端，那是更大的改动）。
   */
  const initialEquity = trader?.initialEquity ?? 0;
  const calibratedEquity = initialEquity + realized + openAccruedFunding + unrealized;
  const effectiveLeverage = computeEffectiveLeverage(notional, calibratedEquity);
  const cardReturnPercent = initialEquity > 0 ? ((calibratedEquity - initialEquity) / initialEquity) * 100 : 0;
  // Real counts straight from the API. Deriving them from `winRatePercent` was
  // both lossy and, once the unit was misread, wildly wrong.
  const wins = stats?.wins ?? 0;
  const losses = stats?.losses ?? 0;
  /*
   * 持仓数**只看本地那一份列表**，不再回落到 `stats.openPositions`。
   *
   * 原来是 `positions.length || stats?.openPositions || 0` —— 三层来源。
   * 于是本地列表为空、而服务端统计说还有 2 个时，卡片显示 2、
   * 下面的持仓表却是空的：**同一屏上同一个概念给出两个互相矛盾的数**。
   *
   * 这正是订单数那条 bug 的同一个成因（实测撞到过「挂单 4 / 当前委托 2」），
   * 只是换了一个概念。**回落看起来是"更健壮"，实际是把不一致引了进来。**
   *
   * 现在卡片与持仓表读的是同一个表达式（`live?.positions ?? []`）——
   * 要过期就一起过期，至少不会自相矛盾。
   */
  const openPositionCount = ownPositions.length;

  /*
   * 「今日盈亏」= 当前归属权益 − **北京时间今天 0:00 时**的归属权益。
   *
   * ## 为什么不是「滚动 24 小时」
   *
   * 原来这里比的是 `Date.now() - 24h` 那条快照。那有两个毛病：
   *
   *   · **它不叫「今日」。** 在北京时间凌晨 0:35，滚动 24 小时实际覆盖的是
   *     「昨天 0:35 到现在」—— 操作员问"今天赚了多少"，得到的却是昨天大半天
   *     加上今天凌晨的数字。
   *   · **同一个页面上的两个数字口径不同。** 「归属权益」是累计值，
   *     而旁边的「今日盈亏」是滑动窗口，两者对不上时没人能一眼看出为什么。
   *
   * 自然日还有一个好处：它**跨刷新、跨重启都稳定** —— 同一个"今天"里
   * 中午看和晚上看，基准是同一个数。
   *
   * ## 基准怎么取
   *
   * 取**北京时间 0:00 之前的最后一条**快照。用"最后一条"而不是"第一条"：
   * 0:00 之后的第一条快照可能已经过了好几分钟（周期是 15 分钟），
   * 而那几分钟里的盈亏本来就该算在今天 —— 用日界之前的那条才不漏。
   *
   * 机器人今天才建、日界之前没有任何快照时，回落到**最早的一条**：
   * 那等于"从开始记录算起" —— 此时它其实是"自机器人启动以来"，不是完整的"今日"。
   * ⚠️ 卡片目前**没有**把这个差别标出来（审计记录：曾经算过 `todayIsPartial`，
   * 但从未渲染；死变量已删）。要不要在「今日」旁加区间说明是 UI 文案取舍，留给后续决定。
   */
  // 跨北京时间零点未收到新快照或休眠唤醒时，主动刷新日界键让「今日盈亏」切到新自然日。
  const [beijingDayKey, setBeijingDayKey] = useState<number>(() => beijingDayStartMs());
  useEffect(() => {
    const syncDay = () => {
      const next = beijingDayStartMs();
      setBeijingDayKey((prev) => (prev === next ? prev : next));
    };
    const timer = window.setTimeout(syncDay, nextBeijingMidnightDelayMs());
    const onVisibility = () => {
      if (!document.hidden) syncDay();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [beijingDayKey]);

  const todayBaseline = useMemo(
    () => computeTodayBaseline(snapshots, beijingDayKey),
    [snapshots, beijingDayKey],
  );

  /*
   * 当日盈亏：快照 `todayBaseline.equity` 落库口径为本地未校准归属权益
   * (`initialEquity + trades.net_pnl + unrealizedPnl`)。当 `ledgerSuspect` 为真时，
   * 必须用同一未校准口径相减，否则历史差额 `-ledger.gap` 会被永久注入每一天的「今日盈亏」。
   */
  const uncalibratedEquity = initialEquity + (stats?.realizedPnl ?? 0) + unrealized;
  const todayCurrentEquity = ledgerSuspect ? uncalibratedEquity : calibratedEquity;
  const todayPnl = todayBaseline === undefined ? 0 : todayCurrentEquity - todayBaseline.equity;

  /*
   * 图表与缩略条共用同一份"可见区间"数据。
   *
   * `filterByRange` 在这里调用一次，而不是让图表自己筛：图表与缩略条用的是
   * **当前区间**的同一份数据，两处各筛一次会出现"图表画的是 7D、另一处用的是
   * 全部"这种自相矛盾的状态。
   */
  const windowed = useMemo(() => filterByRange(snapshots, range), [snapshots, range]);
  const pnlSparkSeries = useMemo(
    () => (stats ? buildKpiPnlSeries(snapshots, initialEquity, calibratedEquity, 22) : []),
    [stats, snapshots, initialEquity, calibratedEquity],
  );

  /*
   * ══════════════════════════════════════════════════════════════════════════
   *  ⚠️ **曲线与「本段变化」一律走【账户口径】**（2026-10-13，用户两次反馈后定稿）
   * ══════════════════════════════════════════════════════════════════════════
   *
   * ## 用户的反馈（第二次，原话）
   *
   * > 「图标完全乱套了，上面叫归属权益、同期账户、本段变化，一大堆莫名其妙的，
   * >  搞这么多没用的画蛇添足，无端增加BUG？图标不就是最真实准确简单的，
   * >  **账号余额、总盈亏能对上的吗**？」
   *
   * **他是对的。** 我第一版的修法是"把两个口径并排显示 + 解释差额来源"——
   * 那等于把一个"数字对不上"的问题，换成了一个"要读两行解释才懂"的问题。
   * 而图表的正确职责是：**画账户在这段时间怎么走的**，和指标卡直接对上。
   *
   * ## 两个口径（见 `db/schema.ts` 的 M4 迁移说明）
   *
   * ```
   *   equity         = initial_equity + Σ(本机器人已平仓净额)  ← 只算自己
   *   accountEquity  = 共享钱包的真实权益（含同账户其他机器人）  ← 账户真实值
   * ```
   * 实测 `#10`：`equity` 108.47 vs `accountEquity` 97.80
   *（差 10.67 = 同钱包上 `#9`/`#11` 的亏损）。
   *
   * ## 为什么账户口径才是对的
   *
   * ```
   *   账户口径  → 回答"我的钱现在多少"      → 与「账户余额」指标卡一致 ✅
   *   归属口径  → 回答"这个机器人赚了多少"  → 那是指标卡「交易盈亏」的事
   * ```
   * 而**曲线给人的直觉就是"我的钱的变化"** —— 用归属口径画它，
   * 用户第一反应必然是"对不上"。
   *
   * ⚠️ 归属口径没有消失：它仍在「交易盈亏」指标卡里（那是它该在的地方）。
   *
   * ## ⚠️⚠️ **但模拟盘必须用归属口径**（2026-10-15 用户实测抓到）
   *
   * 用户报 `#11`（模拟盘）：「**上面那块除了胜率其他一点记录痕迹都没有**」——
   * 卡片是 $0.00，**曲线是一条平线**。
   *
   * 根因（与卡片那个 BUG 同源）：模拟盘的成交是**本地模拟**的，
   * 它**从不触碰真实钱包**：
   * ```
   *   实测 #11 的 45 条快照：
   *     equity（归属）       23 种不同的值   ← 在变
   *     account_equity（账户） 1 种值（恒 20.7519）  ← 【完全不动】
   *   对照 #10 实盘：equity 1258 种 · account_equity 1250 种（都正常）
   * ```
   * 而曲线原来一律画 `accountEquity` → **必然是一条平线**。
   *
   * 所以口径要**按模式选**：模拟盘画归属口径（那是它的"钱"），
   * 实盘画账户口径（那是它真正在花的钱）。
   *
   * ⚠️ 标签也必须跟着换 —— 否则曲线画归属、却标着"账户权益"，那是新的谎。
   */
  /*
   * ══════════════════════════════════════════════════════════════════════════
   *  ⚠️⚠️ **必须用 `isPaperView()` 的三级回落，不能只读 `stats.dryRun`**
   *      （2026-10-21 用户报告：机器人一停止，曲线就变成一条平线）
   *
   * ## 症状
   *
   * ```
   *   #11（模拟盘）运行中 → 曲线有形状 ✅
   *   点了「停止」       → 曲线变成一条平线 ❌
   * ```
   *
   * ## 根因
   *
   * `stats` 是**运行态摘要** —— 机器人停止后 `statsMap[traderId]` 为 `null`
   *（或者 `dryRun` 读不到），于是：
   * ```
   *   isDryRun = (stats?.dryRun === true) = false
   *   curveMetric = 'account'          ← 切到了"共享钱包真实权益"
   * ```
   * 而模拟盘的交易**从不触碰真实钱包**（实测 `account_equity` 极差 0.0），
   * 所以画出来必然是一条平线。
   *
   * **这条曲线不该因为机器人停止而改变口径** —— 停止只影响"还会不会继续交易"，
   * 不影响"这个机器人是模拟盘还是实盘"（那是持久化属性）。
   *
   * ## 修法
   *
   * 用本文件里已有的 `isPaperView()`（三级回落）：
   * ```
   *   stats.dryRun（运行态）→ trader.dryRun（持久化）→ system.dryRun（进程级）
   * ```
   * 那与下面 `paper=` prop 用的是同一个函数 —— **同一屏上的同一个概念
   * 只能有一个实现**（本文件自己的纪律）。
   */
  /* `isDryRun` 已在上方通过 `isPaperView()` 三级回落算好，曲线与卡片共用同一个布尔值。 */
  const curveMetric: 'account' | 'attributed' = isDryRun ? 'attributed' : 'account';
  const curveBaseline = useMemo(() => {
    if (!trader) return undefined;
    const dryRunMap = Object.fromEntries(
      (tradersQuery.data ?? []).map((row) => [
        row.id,
        isPaperView({
          runtimeDryRun: statsMap[row.id]?.dryRun,
          persistedDryRun: row.dryRun,
          processDryRun: system?.dryRun,
        }),
      ]),
    );
    return curveBaselineForTrader(trader, tradersQuery.data, dryRunMap, curveMetric, snapshots);
  }, [trader, tradersQuery.data, statsMap, system?.dryRun, curveMetric, snapshots]);
  const windowAccountFirst = windowed[0]?.accountEquity ?? 0;
  /*
   * ⚠️ 首末端必须与曲线**同一个口径** —— 否则「本段变化」算的是账户口径、
   * 而线画的是归属口径（模拟盘上两者差一个恒定的钱包值）。
   */
  const rawWindowFirst =
    curveMetric === 'attributed'
      ? (windowed[0]?.equity ?? equity)
      : windowAccountFirst > 0
        ? windowAccountFirst
        : /* 旧快照没有账户口径（迁移前回填，缺值时是 0）→ 回落到归属口径，
             否则曲线会砸到地板而看起来完全正常。 */
          (windowed[0]?.equity ?? equity);
  const resolvedWindowFirst = resolveEquityWindowFirst({
    range,
    firstPointValue: rawWindowFirst,
    firstTimestamp: windowed[0]?.timestamp,
    snapshotCount: snapshots.length,
    maxPoints: MAX_CACHED_EQUITY_POINTS,
    hasFullFetch: equityQuery.data !== null,
    traderCreatedAt: trader?.createdAt,
    baseline: curveBaseline,
  });
  const windowFirst = resolvedWindowFirst.value;
  /*
   * 末端用**实时账户权益**（60 秒轮询）优先 —— 与指标卡「账户余额」同源，
   * 这样曲线末端与卡片显示的数字**严格相等**，用户不会看到"差一点"。
   *
   * ⚠️ 优先级：实时值 → 末快照的账户口径 → 末快照的归属口径。
   * 逐级回落的原因同上：旧快照可能没有账户口径。
   */
  const lastSnap = windowed[windowed.length - 1];
  const liveAccountEquityForCurve = num(accountQuery.data?.account?.equity);
  /*
   * ⚠️ 模拟盘**不能**用实时账户权益（`accountQuery`）—— 那读的是真实钱包，
   * 而模拟盘的交易不改变它。用了就会在曲线末端接上一个和整条线无关的值。
   */
  const windowLast =
    curveMetric === 'attributed'
      ? (running ? calibratedEquity : (lastSnap?.equity ?? equity))
      : (liveAccountEquityForCurve ??
        ((lastSnap?.accountEquity ?? 0) > 0 ? lastSnap?.accountEquity : undefined) ??
        lastSnap?.equity ??
        equity);
  const windowDelta = windowLast - windowFirst;
  const windowPercent = windowFirst !== 0 ? (windowDelta / Math.abs(windowFirst)) * 100 : 0;

  /*
   * 默认展开（`chartOverride === null`）—— 不再看 `windowed` 有没有形状。
   * 理由见上面 `chartOverride` 的声明。
   *
   * ── 合并说明（2026-10-13）────────────────────────────────────────────
   * 这一处两边**各自修了同一个问题**：
   * · 我：`chartOverride ?? (!curveHasNoData && !curveHasShape)`
   *   —— 排除"没有数据"，但"有数据但太平"仍会折叠；
   * · 协作者：`chartOverride ?? false` —— **彻底不再随数据变化**。
   *
   * **采用协作者的**：更彻底。用户的抱怨是"没有数据就折叠"，
   * 而根因正是"折叠与否由数据决定" —— 只排除一种情况治不了根。
   * 现在细条**只在用户显式点「收起」时**出现（`chartOverride === true`），
   * 那是人的动作，不是数据的动作。
   */
  const curveCollapsed = chartOverride ?? false;
  const equityChartHeight = useMeasuredHeight(equityHostEl);

  const isManagedPreset =
    trader?.mode === 'ai_managed' && trader.aiManagedUsePresetModel !== false;
  const model =
    trader &&
    ((isAiNative(trader.mode) && trader.aiNativeUsePresetModel === true) || isManagedPreset)
      ? null
      : (modelsQuery.data?.find((row) => row.id === trader?.aiModelId) ?? null);
  const defaultModel =
    catalog?.defaultAiModelId != null
      ? (modelsQuery.data?.find((row) => row.id === catalog.defaultAiModelId) ?? null)
      : null;
  const modelProviderLabel = model
    ? model.providerName?.trim() ||
      (model.provider === 'custom'
        ? '自定义厂商'
        : (catalog?.providers.find((p) => p.id === model.provider)?.label ?? model.provider))
    : null;
  const modelShortName = model
    ? model.model.includes('/')
      ? model.model.slice(model.model.lastIndexOf('/') + 1)
      : model.model
    : null;
  const strategy = strategiesQuery.data?.find((row) => row.id === trader?.strategyId) ?? null;

  /*
   * **启动 = 点击即启动**（用户 2026-11-10：「点启动以后直接就运行，而不是又弹一个框」）。
   *
   * 运行模式在创建机器人时已固定，启动弹窗已删除 —— 没有可选项可看，
   * 预检失败用行内 `actionError` 展示，比"必须先点开弹窗"更直接。
   */
  const startFollowupTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (startFollowupTimerRef.current !== null) {
        window.clearTimeout(startFollowupTimerRef.current);
        startFollowupTimerRef.current = null;
      }
      if (riskFeedbackTimerRef.current !== null) {
        window.clearTimeout(riskFeedbackTimerRef.current);
        riskFeedbackTimerRef.current = null;
      }
    },
    [],
  );

  const switchRiskProfile = async (nextProfile: TraderRiskProfileId) => {
    if (!trader || riskProfileBusy) return;
    setRiskProfileBusy(true);
    setActionError(null);
    setRiskProfileFeedback(null);
    try {
      await api.updateTrader(trader.id, { managedRiskProfile: nextProfile });
      tradersQuery.reload();
      if (isPortfolioQuant(trader.mode)) {
        void v4StateQuery.reload();
      }
      if (isMomentumSniper(trader.mode)) {
        void sniperStateQuery.reload();
      }
      const label = isPortfolioQuant(trader.mode)
        ? portfolioQuantProfileFor(nextProfile).label
        : isMomentumSniper(trader.mode)
          ? momentumSniperProfileFor(nextProfile).label
          : MANAGED_RISK_PROFILES[
              isManagedRiskProfileId(nextProfile) ? nextProfile : DEFAULT_MANAGED_RISK_PROFILE
            ].label;
      setRiskProfileFeedback(running ? `已切至「${label}」· 下一轮立即生效` : `已切至「${label}」`);
      if (riskFeedbackTimerRef.current !== null) {
        window.clearTimeout(riskFeedbackTimerRef.current);
      }
      riskFeedbackTimerRef.current = window.setTimeout(() => {
        riskFeedbackTimerRef.current = null;
        setRiskProfileFeedback(null);
      }, 4500);
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setRiskProfileBusy(false);
    }
  };

  const scheduleStartFollowup = (targetId: number) => {
    if (startFollowupTimerRef.current !== null) {
      window.clearTimeout(startFollowupTimerRef.current);
    }
    startFollowupTimerRef.current = window.setTimeout(() => {
      startFollowupTimerRef.current = null;
      void tradersQuery.reload();
      void fetchStats(targetId);
    }, 1500);
  };

  const startNow = async (options?: { handoffPositions?: boolean }) => {
    if (!trader) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await api.startTrader(trader.id, options);
      const blocking = (result.preflight ?? []).filter((check) => !check.ok && check.blocking);
      if (!result.ok || blocking.length > 0) {
        setActionError(
          '未通过预检：' + (blocking.map((check) => check.name).join('、') || result.error || '启动被拒绝。'),
        );
      }
      tradersQuery.reload();
      void fetchStats(trader.id);
      /* 异步启动（stopped → starting → running）：1.5 秒后再对齐一次状态（卸载时自动清理）。 */
      scheduleStartFollowup(trader.id);
    } catch (err) {
      const conflict = extractStartConflict(err);
      if (conflict) {
        setConflictError(null);
        setStartConflict(conflict);
      } else {
        setActionError((err as Error).message);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleStopPeerAndStart = async (peerTraderId: number) => {
    if (!trader || conflictBusy) return;
    setConflictBusy(true);
    setConflictError(null);
    try {
      await api.stopTrader(peerTraderId);
      const result = await api.startTrader(trader.id);
      const blocking = (result.preflight ?? []).filter((check) => !check.ok && check.blocking);
      if (!result.ok || blocking.length > 0) {
        setConflictError(
          '未通过预检：' + (blocking.map((check) => check.name).join('、') || result.error || '启动被拒绝。'),
        );
      } else {
        setStartConflict(null);
        scheduleStartFollowup(trader.id);
      }
      tradersQuery.reload();
      void fetchStats(trader.id);
    } catch (err) {
      const nextConflict = extractStartConflict(err);
      if (nextConflict) {
        setStartConflict(nextConflict);
        tradersQuery.reload();
      } else {
        setConflictError((err as Error).message);
      }
    } finally {
      setConflictBusy(false);
    }
  };

  const handleConfirmHandoff = async () => {
    if (!trader || conflictBusy) return;
    setConflictBusy(true);
    setConflictError(null);
    try {
      const result = await api.startTrader(trader.id, { handoffPositions: true });
      const blocking = (result.preflight ?? []).filter((check) => !check.ok && check.blocking);
      if (!result.ok || blocking.length > 0) {
        setConflictError(
          '未通过预检：' + (blocking.map((check) => check.name).join('、') || result.error || '启动被拒绝。'),
        );
      } else {
        setStartConflict(null);
        scheduleStartFollowup(trader.id);
      }
      tradersQuery.reload();
      void fetchStats(trader.id);
    } catch (err) {
      const nextConflict = extractStartConflict(err);
      if (nextConflict) {
        setStartConflict(nextConflict);
      } else {
        setConflictError((err as Error).message);
      }
    } finally {
      setConflictBusy(false);
    }
  };

  const toggleTelegram = async (nextEnabled: boolean) => {
    if (!trader || tgBusy) return;
    setTgBusy(true);
    setTgOptimistic(nextEnabled);
    setActionError(null);
    try {
      await api.updateTrader(trader.id, { telegramEnabled: nextEnabled });
      tradersQuery.reload();
    } catch (err) {
      setTgOptimistic(null);
      setActionError(`切换 Telegram 通知开关失败：${(err as Error).message}`);
    } finally {
      setTgBusy(false);
      setTgOptimistic(null);
    }
  };

  const stop = async () => {
    if (!trader) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.stopTrader(trader.id);
      tradersQuery.reload();
      void fetchStats(trader.id);
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /*
   * ⚠️ **这里原本有一个「恢复开仓」按钮，已删除（2026-10-04）。**
   *
   * 删除的理由分两层，两边都成立：
   *
   * 1. **产品方向上不该有它**：本系统的定位是全自动托管，恢复开仓这类决定属于 AI，
   *    在人这一侧开口子等于把"全自动"降级成"半自动"。
   * 2. **它当时修错了地方**：真正的问题是 AI 被蒙在鼓里 —— 它停了手之后，后续每轮
   *    的提示词都没告诉它，于是它继续给出开仓建议、执行层再全拦下，页面于是同时
   *    显示「开多」与「本轮不开新仓」。修法应该是让 AI 自己知道状态、自己恢复。
   *
   * **而第 2 条的修法后来也一并撤回了**（`2fb0881`）：整套 pause/resume 被判定为
   * 在全自动托管里没有独立意义 —— 本轮不开新仓就该是每轮的 `skip`，而不是一个
   * 要跨轮记住的开关。所以今天既没有 `pause_trading` / `resume_trading` 工具，
   * 也没有 `POST /api/traders/:id/resume` 这个"运维侧最后手段"。
   *
   * 今天让机器人不开新仓的真实机制是**熔断**与 `safe_mode`，页面上方有对应提示；
   * 想恢复一个不跑的机器人，用开始 / 停止按钮。
   *
   * 留这段是防止下一个人再来补一个"恢复"入口 —— 那个缺口是已做过的决定，不是遗漏。
   */

  /*
   * 这三个提前返回也要自己加内边距：外壳不再替页面留边（见文件末尾的注释），
   * 少了它，错误提示会贴着屏幕左上角。
   */
  if (!Number.isFinite(traderId)) {
    return (
      <div className="p-4">
        <ErrorNote>机器人 ID 无效。</ErrorNote>
      </div>
    );
  }
  if (tradersQuery.loading && !trader) {
    return (
      <div className="p-4">
        <Spinner3 label="正在加载机器人" />
      </div>
    );
  }

  if (!trader) {
    return (
      <div className="p-4">
        <Panel title="未找到机器人">
          <p className="text-base text-ink-lo">
            {tradersQuery.error ?? `没有 id 为 ${traderId} 的机器人。它可能已被删除。`}
          </p>
          <Button className="mt-3" onClick={() => navigate('/traders')}>
            返回机器人列表
          </Button>
        </Panel>
      </div>
    );
  }

  const statsCost = stats ? statsCosts(stats) : null;

  /**
   * 「立即分析」——**只跑一个决策周期，不启动机器人**。
   *
   * 启动是页头的「启动」。旧名字「立即运行」把这两件事混成一件，会让人以为点了
   * 就开始交易了；参考产品把同一个动作叫「立即分析」，这里照抄它。
   *
   * 它现在住在右栏决策流的**面板头**里（`DECISION-FEED.md` §1 的参考形态是
   * `最近决策   ⚡立即分析   ↻`）：结果就落在这个面板里，按钮放在结果旁边，
   * 点完不必再把视线挪回页头。为此它作为一个**元素**传给 `DecisionFeed`，
   * 决策流因此不需要知道 `useRunOnce`，也不需要知道忙的是哪个机器人。
   *
   * 仍然**只在机器人运行时出现**：`runCycleNow` 在找不到运行实例时会直接抛
   * 「该机器人当前未在运行。」（`manager.ts`），摆一个按下去必然报错的按钮，
   * 就是在界面上写一句不成立的话（`LAYOUT.md` §7）。忙闲、提示与 toast 全部沿用
   * `useRunOnce`（只跑一轮，不做别的）。
   */
  const runNowAction = running ? (
    <Button
      size="sm"
      variant="primary"
      busy={runOnceBusyId === trader.id}
      title="立即分析一次：强制执行一个决策周期，不等间隔。它不会启动机器人 —— 要开始交易请用页头的「启动」。"
      onClick={() => void runOnce(trader.id, trader.name)}
    >
      {/*
        闪电而不是循环箭头：面板头的「刷新」用的就是循环箭头，两个一样的图标并排会
        分不清哪个是刷新记录、哪个是跑一轮。参考产品这一格（`⚡立即分析`）也是闪电。
      */}
      <Zap aria-hidden className="h-3.5 w-3.5" />
      立即分析
    </Button>
  ) : null;

  /*
   * 「让 AI 审视」—— 与「立即分析」是**两件事**，所以并排放、文案说清区别。
   *
   *   「立即分析」    跑一个决策周期：机器人按**当前参数**决策一次
   *   「让 AI 审视」  AI 反思绩效与复盘，决定**要不要改参数**
   *
   * 出现条件比「立即分析」多一条，两条都是**硬条件**而不是保守：
   *   · 机器人必须在运行 —— 审视走的是它的 `AgentRuntime`，停着就没有可触发的东西
   *   · 必须是 **AI 托管**模式 —— 策略模式没有"让 AI 反思"这回事
   * 摆一个按下去只会报错的按钮，就是在界面上写一句不成立的话（`LAYOUT.md` §7）。
   *
   * 在此之前 `reason: 'manual'` 这条路径**从来不可达**（三个调用点都没传参数），
   * 而 `orchestrator.ts` 的注释却写着"操作员点立即分析" —— 操作员在等一个
   * 永远不会发生的审视。
   */
  /*
   * B. 指标行：4 个关键数字，**横排卡片**（`LAYOUT.md` §0 规则 3）。
   *
   * 旧版是 280px 的竖排左指标栏，八段同权重的文字分成三组堆了一列。竖排的代价是
   * 每个指标都占掉一整行宽度，而它们的数值都很短；横排之后一眼看完，右边那段宽度
   * 同时腾给了决策流。三条规矩：
   *
   * 1. **一行 4 个，不再多。** 保证金 / 名义 / 杠杆、模型、策略这些事实降级到下面
   *    一行小字（见 `secondaryFacts`）—— 超过 4 个就该分组，而不是把卡片缩小；
   * 2. 四张卡都是关键数字，所以都是 `size="lg"`；层次靠"卡片 vs 小字"来分，
   *    不靠把字号抖成一排不一样大（DESIGN.md §4）；
   * 3. **只放状态，不放诊断值** —— 没有 token 数、没有快照数、没有本地时钟。
   *    顶栏已经常驻显示推送状态，所以这里也不再重复一个「数据源」。
   */
  /*
   * B. 指标行：**用户点名要一眼看到的 5 个数字**，横排卡片。
   *
   * ## 这一版是按用户原话重排的
   *
   *   「首先说一下我自己觉得重要，也是第一眼想看到的信息（大板块显示的）：
   *     **账户余额、交易盈亏（净利润）：总盈亏\今日盈亏（这两个可以放到一起）、
   *     保证金占用、持仓数量、胜率**。这几个板块设计大方便一眼看到，
   *     其他信息 UI 设计小，然后就是页面上信息不要重复、多余、杂乱、数据不对齐
   *     等现象出现」
   *
   * ## 与上一版的差别（以及为什么）
   *
   * 上一版是「归属权益 / 今日盈亏 / 胜率 / 持仓」四张卡，外加下面
   * 「交易所账户」一整条 strip 重复报钱包、可用、保证金、账户权益。
   * 三处问题：
   *
   *   1. **用户要的 5 项里缺 2 项**：账户余额与保证金占用都只在小字 strip 里；
   *   2. **同一个概念出现两次**：保证金占用同时属于"账户事实"与"用户想看的大数字"，
   *      结果两处都有；归属权益与总盈亏其实是同一件事的两种表达（`初始 + 总盈亏`）；
   *   3. **主次颠倒**：账户余额这种"我到底有多少钱"被压在 12px 的一行里，
   *      而它旁边那些诊断性的数字却是 `text-2xl`。
   *
   * ## 现在的 5 张卡（顺序 = 用户列的顺序）
   *
   * | 卡 | 主数字 | 副行 |
   * | --- | --- | --- |
   * | 账户余额 | 账户权益（含未实现） | 钱包余额 · 可用 |
   * | 交易盈亏 | **总盈亏**（已实现净额） | **今日盈亏** · 总收益率 |
   * | 保证金占用 | 交易所账户的保证金 | 其中挂单占用 |
   * | 持仓 | 持仓数量 | 浮动 · 有效杠杆表盘 |
   * | 胜率 | 胜率 % | PF · 已平仓笔数 + 盈亏柱状 |
   *
   * **总盈亏与今日盈亏放同一张卡**是用户明确要求的（"这两个可以放到一起"），
   * 而它们本来就该一起读：一个是账户的累计成绩，一个是"今天怎么样"。
   *
   * **归属权益不再是独立一张卡**：`归属权益 = 初始权益 + 总盈亏`（无持仓时逐字相等），
   * 把它和总盈亏并列摆着，等于让用户看两个永远只差一个已知常数的数。
   * 它降级成"交易盈亏"卡的 title 说明 —— 需要它的定义时仍然查得到。
   *
   * 五个数字都是 `size="lg"`，层次靠"卡片 vs 小字"来分（DESIGN.md §4：
   * 不靠把字号抖成一排不一样大）。
   */
  /*
   * ⚠️ **账户数字有两个来源，优先级不能搞反。**
   *
   * `accountState` 是**实时**读交易所的结果（只在机器人运行时才有）；
   * `lastKnownAccount` 是最近一条快照里的交易所读数，是它在停机时的兜底。
   * 拿不到实时读数时**必须回落到快照并标记出来** —— 显示 `—` 会让人以为
   * 账户是空的，而显示一个没有出处的数字更糟。见 `TraderAccountStrip` 上
   * 同一套处理。
   */
  const account = accountState ?? lastKnownAccount?.account ?? null;
  const accountIsStale = accountState === null && lastKnownAccount !== null;
  /*
   * ══════════════════════════════════════════════════════════════════════════
   *  ⚠️⚠️ **模拟盘上「账户余额」不能用真实钱包**（2026-10-15 用户实测抓到）
   * ══════════════════════════════════════════════════════════════════════════
   *
   * 用户的原话：
   * > 「详情的账户余额还是显示不对，但是详情页面似乎是对的」
   *
   * 他看到的（`#11`，模拟盘）：
   * ```
   *   账户余额（USDT）  20.75     ← 真实钱包，【一分没动】
   *   交易盈亏          +$0.09    ← 它赚了 0.09
   *   列表页「归属权益」 $20.84    ← 20.75 + 0.09（这里是对的）
   * ```
   * **"赚了钱、余额却不变"** —— 同一屏两个数互相矛盾。
   *
   * 根因与前两处（卡片 $0.00、曲线平线）**完全同源**：
   * 模拟盘的成交是本地模拟的，**从不触碰真实钱包**，所以交易所那个
   * `account.equity` 恒等于起始值（实测 45 条快照里只有 1 种值）。
   *
   * 所以模拟盘的「账户余额」必须显示**它自己的模拟权益**：
   * ```
   *   起始权益 + 已实现净额 + 浮盈  （= `calibratedEquity`，与列表页「归属权益」逐字相等）
   * ```
   *
   * ⚠️ **实盘一律不变** —— 那里真实钱包就是答案，而且用户明确要求过
   * "账户余额必须与交易所对得上"。
   *
   * ⚠️ 用 `calibratedEquity`（上面已经算好的那个）而不是重算一遍：
   * 它就是 `初始权益 + realized + unrealized`，与列表页「归属权益」逐字相等。
   * 重算一份等于又埋一个"两处各算一遍"的坑（本项目为此吃过四次亏）。
   */
  const useSimulatedBalance = isDryRun && stats !== null;
  /*
   * 「保证金占用」与「可用余额」这两个数字的判定 —— 见 `lib/accountDisplay.ts`
   * 里那段"空仓时该显示什么"的说明（用户 2026-10-04 报的两个 BUG 其实是同一个）。
   */
  const displayInput = {
    liveUnavailable,
    positionCount: positions.length,
    openOrderCount: openOrderTotal,
    snapshotMarginUsed: account?.marginUsed ?? null,
    snapshotAvailableBalance: account?.availableBalance ?? null,
    walletBalance: account?.walletBalance ?? null,
  };
  const isUsdQuote =
    settleAsset === 'USDT' || settleAsset === 'USDC' || settleAsset === 'USD' || settleAsset === 'FDUSD';
  const fmtQuote = (v: number): string => (isUsdQuote ? fmtUsd(v, 2) : fmtNum(v, 2));
  const availableVal = displayAvailable(displayInput);
  const marginUsedVal = displayMarginUsed(displayInput);
  const fmtMarginUsed = (): string => (marginUsedVal === null ? '—' : fmtQuote(marginUsedVal));
  /** 可用余额：空仓时等于钱包（占用为 0）。 */
  const fmtAvailable = (): string => (availableVal === null ? '—' : fmtQuote(availableVal));
  const pnlSparkTone: SparklineTone =
    !stats || Math.abs(totalPnl) < 0.005 ? 'flat' : totalPnl > 0 ? 'up' : 'down';
  const balanceText = useSimulatedBalance
    ? fmtQuote(calibratedEquity)
    : account
      ? fmtQuote(account.equity)
      : '—';
  const totalPnlText = stats ? fmtUsdSigned(totalPnl, 2) : '—';
  const returnPctText = stats ? fmtPercent(cardReturnPercent) : '';
  const isWideBalance = balanceText.length >= 8;
  const isWidePnlRow = totalPnlText.length + returnPctText.length >= 14;
  const openOrderMarginVal = account?.openOrderMargin ?? 0;

  /* 账户总余额底部比例条：实盘展示 可用占比 / 保证金占用；模拟盘展示当前权益相对起始本金 */
  const balanceBar = (() => {
    if (useSimulatedBalance) {
      const ratio = initialEquity > 0 ? Math.min(100, (calibratedEquity / initialEquity) * 100) : 0;
      const color = calibratedEquity >= initialEquity ? 'var(--aq-up)' : 'var(--aq-down)';
      return {
        primaryPct: ratio,
        secondaryPct: 0,
        primaryColor: color,
        secondaryColor: color,
        label: initialEquity > 0 ? `模拟权益为起始本金的 ${((calibratedEquity / initialEquity) * 100).toFixed(1)}%` : '模拟权益',
      };
    }
    const denom = Math.max(account?.equity ?? 0, (availableVal ?? 0) + (marginUsedVal ?? 0));
    if (denom <= 0) {
      return { primaryPct: 0, secondaryPct: 0, primaryColor: 'var(--aq-up)', secondaryColor: 'var(--aq-up)', label: '余额构成读取中' };
    }
    const availPct = ((availableVal ?? 0) / denom) * 100;
    const usedPct = ((marginUsedVal ?? 0) / denom) * 100;
    return {
      primaryPct: availPct,
      secondaryPct: usedPct,
      primaryColor: 'var(--aq-up)',
      secondaryColor: 'var(--aq-donut-start)',
      label: `可用 ${availPct.toFixed(1)}% · 保证金占用 ${usedPct.toFixed(1)}%`,
    };
  })();

  /* 交易总盈亏底部比例条：按 |已实现| 与 |浮盈| 拆分贡献度，空样本保持灰轨 */
  const pnlBar = (() => {
    const absR = Math.abs(realized);
    const absU = Math.abs(unrealized);
    const sum = absR + absU;
    if (!stats || sum < 0.005) {
      return { primaryPct: 0, secondaryPct: 0, primaryColor: 'var(--aq-up)', secondaryColor: 'var(--aq-up)', label: '暂无盈亏波动' };
    }
    const rShare = (absR / sum) * 100;
    const uShare = (absU / sum) * 100;
    return {
      primaryPct: rShare,
      secondaryPct: uShare,
      primaryColor: realized >= 0 ? 'var(--aq-up)' : 'var(--aq-down)',
      secondaryColor: unrealized >= 0 ? 'var(--aq-up)' : 'var(--aq-down)',
      label: `已实现占比 ${rShare.toFixed(0)}% · 未实现占比 ${uShare.toFixed(0)}%`,
    };
  })();
  const accountTitle =
    `交易所账户（共享钱包）的数字。同一账户下的所有机器人读数是同一个 —— ` +
    `它不等于本机器人的「归属权益」。` +
    (accountIsStale ? '机器人当前未运行，这是最近一条快照里的读数。' : '');

  const marginUtilPct =
    account && account.equity > 0 && displayMarginUsed(displayInput) !== null
      ? ((displayMarginUsed(displayInput)! / account.equity) * 100)
      : null;

  const requestRiskProfileChange = (nextProfile: TraderRiskProfileId) => {
    if (!trader || riskProfileBusy) return;
    if (!isDryRun) {
      setPendingRiskProfile(nextProfile);
      return;
    }
    void switchRiskProfile(nextProfile);
  };

  const posMarginTotal = ownPositions.reduce((sum, p) => sum + p.marginUsed, 0);
  const kpiHeroClass = 'num aq-kpi-hero whitespace-nowrap';
  const TrendGlyph =
    pnlSparkTone === 'up' ? TrendingUp : pnlSparkTone === 'down' ? TrendingDown : Minus;

  const metricCards = (
    <div className="grid grid-cols-2 gap-2.5 md:grid-cols-5 xl:gap-3">
      {/* 1 — 账户总余额 */}
      <MetricCard
        title={
          useSimulatedBalance
            ? '模拟盘：本机器人的模拟权益（起始权益 + 已实现净额 + 浮盈），与列表页「归属权益」一致。'
            : account
              ? `账户权益 = 钱包余额 + 未实现盈亏。${accountTitle}`
              : '暂时读不到交易所账户读数。'
        }
      >
        <div className="flex items-center justify-between gap-1 text-[11.5px] leading-4">
          <span className="truncate font-medium text-ink-lo">账户总余额</span>
          <span className="num aq-kpi-unit-top shrink-0 text-[10px] text-ink-faint">{settleAsset}</span>
        </div>

        <div className="mt-1.5 flex min-h-[28px] items-center justify-between gap-1.5">
          <div className="flex min-w-0 shrink-0 items-baseline gap-1">
            <span className={cn(kpiHeroClass, 'text-ink-strong')}>
              {useSimulatedBalance
                ? fmtQuote(calibratedEquity)
                : account
                  ? fmtQuote(account.equity)
                  : '—'}
            </span>
            <span className="num aq-kpi-unit">{settleAsset}</span>
          </div>
          {pnlSparkSeries.length >= 2 && (
            <PnlMiniSparkline series={pnlSparkSeries} tone={pnlSparkTone} wide={isWideBalance} />
          )}
        </div>

        <div className="mt-auto flex flex-col gap-2 pt-3">
          <KpiSegmentBar
            primaryPct={balanceBar.primaryPct}
            secondaryPct={balanceBar.secondaryPct}
            primaryColor={balanceBar.primaryColor}
            secondaryColor={balanceBar.secondaryColor}
            secondaryOpacity={0.5}
            label={balanceBar.label}
          />
          <div className="num aq-kpi-foot flex items-center justify-between gap-1 whitespace-nowrap text-ink-faint">
            {useSimulatedBalance ? (
              <>
                <span className="truncate">
                  起始 <span className="font-medium text-ink-hi">{fmtQuote(initialEquity)}</span>
                </span>
                <span aria-hidden className="aq-kpi-vsep" />
                <span className="shrink-0 text-ink-lo">模拟权益</span>
              </>
            ) : account ? (
              <>
                <span className="truncate">
                  钱包 <span className="font-medium text-ink-hi">{fmtQuote(account.walletBalance)}</span>
                </span>
                <span aria-hidden className="aq-kpi-vsep" />
                <span className="shrink-0">
                  可用{accountIsStale ? '·照' : ''}{' '}
                  <span className="font-medium text-ink-hi">{fmtAvailable()}</span>
                </span>
              </>
            ) : (
              <span>读取中…</span>
            )}
          </div>
        </div>
      </MetricCard>

      {/* 2 — 交易总盈亏 */}
      <MetricCard
        title={
          ledgerSuspect
            ? `已实现净盈亏（交易所校准 ${fmtUsdSigned(ledger!.exchangeNet, 2)}）+ 本机器人当前浮盈。`
            : '总盈亏 = 已实现净盈亏 + 当前持仓浮动盈亏。'
        }
      >
        <div className="flex items-center justify-between gap-1 text-[11.5px] leading-4">
          <span className="truncate font-medium text-ink-lo">交易总盈亏</span>
        </div>

        <div className="mt-1.5 flex min-h-[28px] items-center justify-between gap-1">
          <div className="flex shrink-0 items-baseline gap-1.5">
            <span className={cn(kpiHeroClass, stats ? pnlColor(totalPnl) : 'text-ink-hi')}>
              {totalPnlText}
            </span>
            {stats && (
              <span className={cn('num aq-kpi-pct whitespace-nowrap', pnlColor(cardReturnPercent))}>
                {returnPctText}
              </span>
            )}
          </div>
          {stats && (
            <TrendGlyph
              aria-hidden
              data-wide={isWidePnlRow ? 'true' : undefined}
              className={cn('aq-kpi-trend shrink-0', pnlColor(totalPnl))}
              strokeWidth={2.2}
            />
          )}
        </div>

        <div className="mt-auto flex flex-col gap-2 pt-3">
          <KpiSegmentBar
            primaryPct={pnlBar.primaryPct}
            secondaryPct={pnlBar.secondaryPct}
            primaryColor={pnlBar.primaryColor}
            secondaryColor={pnlBar.secondaryColor}
            secondaryOpacity={0.5}
            label={pnlBar.label}
          />
          <div className="num aq-kpi-foot aq-kpi-foot-tight flex items-center justify-between gap-1 whitespace-nowrap text-ink-faint">
            {stats ? (
              <>
                {(() => {
                  const realizedTip = ledgerSuspect
                    ? '按交易所实际成交流水口径计算，暂不展示本地账本毛利与费用拆分。'
                    : statsCost
                      ? pnlFormulaText(statsCost)
                      : undefined;
                  return (
                    <span
                      className={cn('min-w-0 truncate', realizedTip && 'cursor-help')}
                      data-aq-tip={realizedTip}
                    >
                      <span
                        className={cn(
                          'font-sans',
                          realizedTip && 'underline decoration-dotted decoration-ink-faint/55 underline-offset-2',
                        )}
                      >
                        已实现
                      </span>
                      <span className={cn('aq-kpi-foot-gap font-medium', pnlColor(realized))}>
                        {fmtUsdSigned(realized, 2)}
                      </span>
                    </span>
                  );
                })()}
                <span className="shrink-0">
                  <span className="font-sans">今日</span>
                  <span className={cn('aq-kpi-foot-gap font-medium', pnlColor(todayPnl))}>
                    {fmtUsdSigned(todayPnl, 2)}
                  </span>
                </span>
              </>
            ) : (
              <span>等待统计</span>
            )}
          </div>
        </div>
      </MetricCard>

      {/* 3 — 持仓保证金 */}
      <MetricCard
        title={
          account
            ? `交易所账户里被持仓与挂单占用的保证金（当前名义敞口 ${notional > 0 ? fmtUsd(notional, 2) : '$0.00'}，挂单占用 ${fmtUsd(openOrderMarginVal, 2)}）。${accountTitle}`
            : '暂时读不到交易所账户读数。'
        }
      >
        <div className="flex h-full min-w-0 items-center justify-between gap-1.5">
          <div className="flex h-full min-w-0 flex-1 flex-col">
            <span className="truncate text-[11.5px] font-medium leading-4 text-ink-lo">
              持仓保证金
            </span>
            <div className="mt-1.5 flex min-h-[28px] items-baseline gap-1">
              <span className={cn(kpiHeroClass, 'text-ink-strong')}>{fmtMarginUsed()}</span>
              <span className="num aq-kpi-unit">{settleAsset}</span>
            </div>
            <div className="num aq-kpi-foot mt-auto space-y-0.5 pt-2 text-ink-faint">
              {account ? (
                <>
                  <div className="truncate">
                    持仓{' '}
                    <span className="font-medium text-ink-hi">
                      {posMarginTotal > 0 ? fmtUsd(posMarginTotal, 2) : '$0.00'}
                    </span>
                  </div>
                  <div className="truncate">
                    {openOrderMarginVal > 0 ? (
                      <>
                        挂单 <span className="font-medium text-ink-hi">{fmtUsd(openOrderMarginVal, 2)}</span>
                      </>
                    ) : !liveUnavailable && stats?.maxLeverage ? (
                      <>
                        上限 <span className="font-medium text-ink-hi">{stats.maxLeverage}x</span>
                      </>
                    ) : (
                      <>
                        挂单 <span className="font-medium text-ink-hi">$0.00</span>
                      </>
                    )}
                  </div>
                </>
              ) : (
                <span>读取中…</span>
              )}
            </div>
          </div>
          <MarginDonutGauge percent={marginUtilPct} />
        </div>
      </MetricCard>

      {/* 4 — 活跃持仓 */}
      <MetricCard
        title={
          liveUnavailable
            ? liveUnavailableWhy
            : `当前持仓数量与实时有效杠杆${stats?.maxLeverage ? `（杠杆上限 ${stats.maxLeverage}x）` : ''}。仓位状态读不到时显示 —。`
        }
      >
        <div className="flex items-center justify-between gap-1 text-[11.5px] leading-4">
          <span className="truncate font-medium text-ink-lo">活跃持仓</span>
          {!liveUnavailable && openOrderTotal > 0 && (
            <span
              className="aq-kpi-pending-sub shrink-0 cursor-help whitespace-nowrap text-[10px] font-medium text-accent-hi [[data-skin='light']_&]:text-accent"
              data-aq-tip={`交易所当前有 ${openOrderTotal} 笔活跃限价挂单（不含止盈/止损条件单）；下方「当前委托」包含全部限价单与止盈/止损保护单（共 ${openOrders.length} 笔）。`}
            >
              +{fmtInt(openOrderTotal)} 限价单
            </span>
          )}
        </div>

        <div className="mt-1.5 flex min-h-[28px] items-baseline gap-1">
          <span className={cn(kpiHeroClass, 'text-ink-strong')}>
            {liveUnavailable ? '—' : fmtInt(openPositionCount)}
          </span>
          {!liveUnavailable && (
            <span className="whitespace-nowrap text-[11px] font-medium text-ink-lo">个持仓</span>
          )}
          {!liveUnavailable && openOrderTotal > 0 && (
            <span
              className="aq-kpi-pending-inline cursor-help truncate text-[10.5px] font-medium text-ink-faint"
              data-aq-tip={`交易所当前有 ${openOrderTotal} 笔活跃限价挂单（不含止盈/止损条件单）；下方「当前委托」包含全部限价单与止盈/止损保护单（共 ${openOrders.length} 笔）。`}
            >
              · <span className="text-accent-hi [[data-skin='light']_&]:text-accent">+{fmtInt(openOrderTotal)} 限价单</span>
            </span>
          )}
        </div>

        <div className="num aq-kpi-foot mt-auto space-y-0.5 pt-2 text-ink-faint">
          {liveUnavailable ? (
            <div className="truncate">状态暂不可读</div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-1">
                <span>浮动盈亏</span>
                <span className={cn('font-medium', pnlColor(unrealized))}>
                  {fmtUsdSigned(unrealized, 2)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-1">
                <span>当前杠杆</span>
                <span className="font-medium text-ink-hi">{effectiveLeverage.toFixed(1)}x</span>
              </div>
            </>
          )}
        </div>
      </MetricCard>

      {/* 5 — V4 模式显示「净多空敞口与对冲结构」，其余模式显示「交易胜率」 */}
      {isPortfolioQuant(trader.mode) ? (
        (() => {
          const v4Overview = v4StateQuery.data;
          const v4Spec = portfolioQuantProfileFor(trader.managedRiskProfile);
          // 优先由当前实时持仓即时算出多空保证金与名义，秒级联动零滞后
          let longNotional = 0;
          let shortNotional = 0;
          let longMargin = 0;
          let shortMargin = 0;
          if (ownPositions.length > 0) {
            for (const p of ownPositions) {
              const px = p.markPrice > 0 ? p.markPrice : p.entryPrice;
              const n = Math.abs(p.quantity * px);
              const m =
                Number.isFinite(p.marginUsed) && p.marginUsed > 0
                  ? p.marginUsed
                  : n / Math.max(1, p.leverage || v4Spec.defaultLeverage);
              if (p.side === 'long') {
                longNotional += n;
                longMargin += m;
              } else {
                shortNotional += n;
                shortMargin += m;
              }
            }
          } else if (v4Overview) {
            longNotional = v4Overview.metrics.longNotionalUsd;
            shortNotional = v4Overview.metrics.shortNotionalUsd;
            for (const item of v4Overview.allocations) {
              if (!(item.marginUsedUsd > 0)) continue;
              const signed = item.currentNotionalUsd !== 0 ? item.currentNotionalUsd : item.netWeight;
              if (signed >= 0) longMargin += item.marginUsedUsd;
              else shortMargin += item.marginUsedUsd;
            }
            if (longMargin === 0 && shortMargin === 0 && (longNotional > 0 || shortNotional > 0)) {
              const div = Math.max(1, v4Spec.defaultLeverage);
              longMargin = longNotional / div;
              shortMargin = shortNotional / div;
            }
          }
          const grossNotional = longNotional + shortNotional;
          const netNotional = longNotional - shortNotional;
          const grossMargin = longMargin + shortMargin;
          const eqDenom = Math.max(
            1,
            useSimulatedBalance ? calibratedEquity : (account?.equity ?? v4Overview?.metrics.equityUsd ?? initialEquity),
          );
          const grossLev = grossNotional / eqDenom;
          const netPct = (netNotional / eqDenom) * 100;
          const longMarginShare = grossMargin > 0 ? (longMargin / grossMargin) * 100 : 50;
          const shortMarginShare = grossMargin > 0 ? (shortMargin / grossMargin) * 100 : 50;
          const netTone =
            Math.abs(netPct) < 3 ? 'text-ink-strong' : netPct > 0 ? 'text-up' : 'text-down';
          const netLabel =
            Math.abs(netPct) < 3 ? '市场中性' : netPct > 0 ? '顺势偏多' : '顺势偏空';
          const regime = v4Overview?.regime;
          const brakeActive = Boolean(regime && regime.drawdownBrakeState !== 'normal');
          const btcBetaNote =
            regime?.netBetaToBtc != null && Number.isFinite(regime.netBetaToBtc)
              ? ` · BTC 净 Beta ${regime.netBetaToBtc >= 0 ? '+' : ''}${regime.netBetaToBtc.toFixed(2)}`
              : '';
          const brakeNote = brakeActive && regime
            ? ` · 回撤制动 ${regime.drawdownBrakeLabel}（${Math.round(regime.drawdownBrakeScale * 100)}%）`
            : '';
          const crisisNote =
            regime?.crisisBetaClampActive
              ? ` · 危机贝塔护盾${
                  regime.crisisBetaClampScale != null && Number.isFinite(regime.crisisBetaClampScale)
                    ? ` ×${regime.crisisBetaClampScale.toFixed(2)}`
                    : ''
                }`
              : '';
          const closedHint =
            stats && stats.totalTrades > 0
              ? ` · 历史平仓 ${fmtInt(stats.totalTrades)} 笔（胜率 ${stats.winRatePercent.toFixed(1)}% · PF ${fmtProfitFactor(stats.profitFactor)}）`
              : '';

          return (
            <MetricCard
              className="col-span-2 md:col-span-1"
              title={`${PORTFOLIO_QUANT_BRAND_NAME}实时敞口：多头保证金 ${fmtUsd(longMargin, 2)}（${longMarginShare.toFixed(0)}%）/ 空头保证金 ${fmtUsd(shortMargin, 2)}（${shortMarginShare.toFixed(0)}%）· 原始名义：多 ${fmtUsd(longNotional, 2)} / 空 ${fmtUsd(shortNotional, 2)} · 总杠杆 ${grossLev.toFixed(2)}x（档位上限 ${v4Spec.maxGrossLeverage}x · 安全逐仓 ≤${v4Spec.maxLeverage}×）${btcBetaNote}${brakeNote}${crisisNote}${closedHint}`}
            >
              <div className="flex items-center justify-between gap-1 text-[11.5px] leading-4">
                <span className="truncate font-medium text-ink-lo">组合敞口</span>
                <span
                  className="num aq-kpi-pill shrink-0 rounded-md px-1.5 py-[1px] text-[10px] font-medium leading-[14px] text-emerald-300 [[data-skin='light']_&]:text-emerald-800"
                  title={`当前组合实际总杠杆 ${grossLev.toFixed(2)}x，所选「${v4Spec.label}」档上限 ${v4Spec.maxGrossLeverage}x`}
                >
                  {grossLev.toFixed(2)}x / {v4Spec.maxGrossLeverage}x
                </span>
              </div>

              <div className="mt-1.5 flex min-h-[28px] items-baseline gap-1.5">
                <span className={cn(kpiHeroClass, netTone)}>
                  {grossNotional > 0 ? `${netPct >= 0 ? '+' : ''}${netPct.toFixed(1)}%` : '0.0%'}
                </span>
                <span className="truncate text-[11px] font-medium text-ink-lo">{netLabel}</span>
                {brakeActive && regime && (
                  <span
                    className={cn(
                      'num ml-auto shrink-0 rounded border px-1 py-px text-[10px] font-semibold leading-tight',
                      regime.drawdownBrakeState === 'caution'
                        ? "border-amber-500/45 bg-amber-500/15 text-amber-300 [[data-skin='light']_&]:border-amber-700/35 [[data-skin='light']_&]:text-amber-800"
                        : 'border-down/45 bg-down/15 text-down',
                    )}
                    title={`平滑回撤制动生效中：${regime.drawdownBrakeLabel}（当前回撤 -${regime.currentDrawdownPct.toFixed(2)}%，生效仓位系数 ${Math.round(regime.drawdownBrakeScale * 100)}%）`}
                  >
                    制动 {Math.round(regime.drawdownBrakeScale * 100)}%
                  </span>
                )}
              </div>

              <div className="mt-auto pt-3">
                <div className="flex flex-col gap-1.5">
                  <div
                    className="flex h-[5px] w-full overflow-hidden rounded-full bg-base-800"
                    role="img"
                    aria-label={`多头保证金占比 ${longMarginShare.toFixed(0)}%，空头保证金占比 ${shortMarginShare.toFixed(0)}%`}
                  >
                    <span className="h-full bg-up" style={{ width: `${longMarginShare}%` }} />
                    <span className="h-full bg-down" style={{ width: `${shortMarginShare}%` }} />
                  </div>
                  <div className="num aq-kpi-foot flex items-center justify-between gap-1 text-ink-faint">
                    <span className="truncate text-up" title={`多头占用保证金 ${fmtUsd(longMargin, 2)}（名义 ${fmtUsd(longNotional, 2)}）`}>
                      多 {fmtUsd(longMargin, 2)}
                    </span>
                    <span className="truncate text-down" title={`空头占用保证金 ${fmtUsd(shortMargin, 2)}（名义 ${fmtUsd(shortNotional, 2)}）`}>
                      空 {fmtUsd(shortMargin, 2)}
                    </span>
                  </div>
                </div>
              </div>
            </MetricCard>
          );
        })()
      ) : (
        <MetricCard
          className="col-span-2 md:col-span-1"
          title={
            stats && stats.totalTrades > 0
              ? `盈亏比因子（总盈利 ÷ 总亏损）${fmtProfitFactor(stats.profitFactor)} · ${fmtInt(stats.totalTrades)} 笔已平仓（${fmtInt(wins)} 胜 / ${fmtInt(losses)} 负）`
              : '完成第一个开仓—平仓回合后这里会显示胜率与盈亏比。'
          }
        >
          <div className="flex items-center justify-between gap-1 text-[11.5px] leading-4">
            <span className="truncate font-medium text-ink-lo">交易胜率</span>
            {stats && stats.totalTrades > 0 ? (
              <span
                className={cn(
                  'num aq-kpi-pill shrink-0 cursor-help rounded-md px-1.5 py-[1px] text-[10px] font-medium leading-[14px]',
                  (stats.profitFactor ?? 0) >= 1 ? 'text-up' : 'text-ink-lo',
                )}
                title="盈亏比因子（总盈利 ÷ 总亏损）"
                data-aq-tip="盈亏比因子（总盈利 ÷ 总亏损），大于 1 表示总盈利高于总亏损。"
              >
                PF {fmtProfitFactor(stats.profitFactor)}
              </span>
            ) : (
              <span className="aq-kpi-pill shrink-0 rounded-md px-1.5 py-[1px] text-[10px] font-medium leading-[14px] text-ink-faint">
                <span className="text-up">胜</span> / <span className="text-down">负</span>
              </span>
            )}
          </div>

          <div className="mt-1.5 flex min-h-[28px] items-center">
            <span className={cn(kpiHeroClass, 'text-ink-strong')}>
              {stats && stats.totalTrades > 0 ? `${stats.winRatePercent.toFixed(1)}%` : '—'}
            </span>
          </div>

          <div className="mt-auto pt-3">
            {stats && stats.totalTrades > 0 ? (
              <WinLossBar wins={wins} losses={losses} />
            ) : (
              <div className="flex flex-col gap-2">
                <div className="aq-kpi-track h-[5px] w-full rounded-full" />
                <div className="num aq-kpi-foot flex items-center justify-between text-ink-faint">
                  <span>0 胜</span>
                  <span>0 负</span>
                </div>
              </div>
            )}
          </div>
        </MetricCard>
      )}
    </div>
  );

  /*
   * 指标行下面的一行次要事实 —— **只放"这个机器人是什么"，不放数字**。
   *
   * ## 这一版又删了两个
   *
   *  · **名义**（`$X`）—— 它现在住在上面的「保证金占用」卡里（那一栏的副行），
   *    而两者本来就是同一个口径的两个数（都由持仓推出）。**同一个数字在同一屏
   *    出现两次，只会稀释真正该被看到的那几个。**
   *  · **有效杠杆**与**保证金**早先已因同样理由删过（见 git 历史里那段注释：
   *    表盘就是有效杠杆；保证金在账户那一组里）。
   *
   * 判据不是"能不能少一个"，而是**同一个数字在同一屏出现两次、又解释不了
   * 为什么要看两遍**。用户这次的原话是「页面上信息不要重复、多余、杂乱」。
   *
   * 留下的三样都是"这个机器人是什么"：模型、托管方式、以及推送异常时才出现的
   * 那条警告 —— 它们都不是数字，也不与任何卡片重复。
   */
  /*
   * ── 这台机器人自己的资金口径（台账 UI-11）────────────────────────────────
   *
   * 三个事实源，取值顺序与 `isPaperView()` / 服务端 `isPaperTrader()` 完全一致：
   * ```
   *   ① stats.dryRun    —— 运行时事实（正在跑的那个实例用的就是它）
   *   ② trader.dryRun   —— 落库的操作员选择（停止时只有这一份）
   *   ③ system.dryRun   —— 进程级默认（**不在这里用**：它属于顶栏那个徽章）
   * ```
   * ⚠️ 三态：`null` = "未知"（既没在运行、也从未指定过）。
   * 把"未知"显示成"实盘"会让操作员以为一台停着的机器人在花真钱；
   * 显示成"模拟"更危险 —— 他在花真钱时以为是纸面。两侧都是真钱事故。
   */
  const runtimePaper = stats?.dryRun ?? null;
  const persistedPaper = trader?.dryRun ?? null;
  const ownPaper = runtimePaper ?? persistedPaper;
  /*
   * ⚠️ **资金口径徽章只有这一处**（2026-11-10 重设计）：页头那枚「模拟盘」
   * 已删除 —— 同一屏两枚同名徽章本来就是重复，而两枚的自定义 `className`
   * 覆盖还不一样（一个 accent 描边、一个 chip 软底），颜色也对不上。
   *
   * 现在统一用 `MoneyBadge`（与总览表、机器人列表同一个组件、同一套 tone）。
   * `title` 仍然说清"这个读数来自运行时还是落库值"。
   */
  const paperFactTitle =
    runtimePaper !== null
      ? `运行时读数：${runtimePaper ? '模拟盘' : '实盘'}（来自正在跑的这个实例）`
      : persistedPaper !== null
        ? `落库的操作员选择：${persistedPaper ? '模拟盘' : '实盘'}（它现在没在运行；重启后按这一份恢复）`
        : `从未指定过（老数据）：首次启动时会固定为模拟盘（创建时还没有"运行模式"这个记录）`;

  /*
   * **页头信息只留一行**（用户 2026-11-10：「太多字，又有重复，不简洁，不优雅，不实用
   * 不好看，重新设计 UI/UX，精简成一行，保留有用的」）。
   *
   * 只保留用户会问的三个问题：
   *   · 它是什么模式、花不花真钱？
   *   · 它多久跑一次、上次什么时候跑的？
   *   · 它的决策从哪来（模型 / 策略）？
   *
   * 删掉：周期编号、创建时间、起始权益（创建时定下、之后不变，且指标卡/账户区已有），
   * 以及重复标签（团队模式原来在页头出现两次、"（多智能体）""（按角色分档）"这类注释）。
   * 详细说明全部进 title，不占版面。
   */
  /*
   * **信息行：按类别做颜色区分**（用户 2026-11-10：「各区域做一下颜色差异化，方便人类区分」）。
   *
   * 四类信息：
   *   · 决策方式徽章（蓝/绿/灰/黄）＋ 资金口径徽章（模拟=蓝、实盘=黄）—— 徽章自带颜色；
   *   · 节奏（每 Xm 一轮 / 最近轮）—— 中性灰：标签更淡、值稍亮；
   *   · 模型 / 策略 —— 可点链接，accent 蓝；
   *   · 越界告警（推送断开）—— warn 黄。
   * 区域之间用一条淡竖线分隔，扫一眼就能分清"这一段在说什么"。
   */
  const defaultFullModel = defaultModel?.model ?? null;
  const defaultShortModel = defaultFullModel
    ? defaultFullModel.includes('/')
      ? defaultFullModel.slice(defaultFullModel.lastIndexOf('/') + 1)
      : defaultFullModel
    : modelsQuery.data == null
      ? '…'
      : '未设默认模型';
  const defaultViaLabel = defaultModel?.providerName?.trim()
    ? `${defaultModel.providerName.trim()} · 默认`
    : '全局默认';

  const secondaryFacts = (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 px-1 text-xs text-ink-lo sm:gap-x-1.5 sm:gap-y-1 lg:flex-nowrap">
      <span className="flex shrink-0 items-center gap-1">
        <ModeBadge mode={trader.mode} />
        <MoneyBadge dryRun={ownPaper} title={paperFactTitle} />
      </span>

      <span aria-hidden className="hidden shrink-0 text-base-700 sm:inline">
        |
      </span>

      <span
        className="flex shrink-0 items-center gap-0.5 whitespace-nowrap"
        title={
          isMomentumSniper(trader.mode)
            ? `事件驱动架构：后台 0-Token 雷达每 3m 扫描 Top-60，命中 A+ 信号或 30s 持仓事件即时唤醒 AI 指挥官；无事件时每 ${trader.cycleIntervalMinutes}m 做一次整点状态播报。`
            : trader.mode === 'ai_managed'
              ? '决策间隔由 AI 自己决定（1–1440 分钟），改完下一轮即生效。'
              : isAiNative(trader.mode)
                ? '常规巡航间隔（1–1440 分钟）；AI 可调用预约复查或突发情报提前唤醒。'
                : '该机器人每多久跑一次决策周期。'
        }
      >
        {isMomentumSniper(trader.mode) ? (
          <>
            <span className="text-ink-faint">事件唤醒 · </span>
            <span className="num text-ink-mid">{trader.cycleIntervalMinutes}m</span>
            <span className="text-ink-faint">播报</span>
          </>
        ) : (
          <>
            <span className="num text-ink-mid">{trader.cycleIntervalMinutes}m</span>
            <span className="text-ink-faint">/轮</span>
          </>
        )}
      </span>
      <span aria-hidden className="hidden shrink-0 text-base-700 sm:inline">
        |
      </span>

      <span
        className="flex shrink-0 items-center gap-1 whitespace-nowrap"
        title="最近一次决策周期的时间。"
      >
        <span className="text-ink-faint">最近</span>
        <span className="text-ink-mid">{timeAgo(trader.lastCycleAt)}</span>
      </span>
      <span aria-hidden className="hidden shrink-0 text-base-700 sm:inline">
        |
      </span>

      {trader.mode === 'portfolio_quant' ? (() => {
        const v4ProfileSpec = portfolioQuantProfileFor(trader.managedRiskProfile);
        const v5Summary = `四引擎（${v4ProfileSpec.carryRebalanceHours}h 资金费分批 3.0 + 宏观趋势 3.0 + 5日动量 + 资金流突破）· 双池控波 · 安全 ${v4ProfileSpec.maxLeverage}× · 智能挂单 2.0`;
        return (
          <span
            className="flex min-w-0 items-center gap-1.5"
            title={
              trader.portfolioAiAssistEnabled
                ? `${PORTFOLIO_QUANT_BRAND_NAME}（${PORTFOLIO_QUANT_ENGINE_VERSION}）${v5Summary} + 可选 AI 投委协同（模型：${model?.model || '已绑定'}）：仅在换仓或 4h 高危外部事件时由 AI 提供有界风险乘数与单币排雷，异常自动 Fail-Open 降级纯量化。`
                : `${PORTFOLIO_QUANT_BRAND_NAME}（${PORTFOLIO_QUANT_ENGINE_VERSION}）${v5Summary}，零 LLM 消耗。`
            }
          >
            {trader.portfolioAiAssistEnabled ? (
              <>
                <span className="shrink-0 rounded border border-indigo-400/45 bg-indigo-500/14 px-1.5 py-px text-[11px] leading-tight text-indigo-300 [[data-skin='light']_&]:border-indigo-700/35 [[data-skin='light']_&]:text-indigo-800">
                  AI 协同
                </span>
                <span className="min-w-0 truncate text-ink-mid">
                  {modelShortName || model?.label || `${PORTFOLIO_QUANT_BRAND_NAME} · ${PORTFOLIO_QUANT_ENGINE_VERSION}`}
                </span>
              </>
            ) : (
              <>
                <span className="shrink-0 rounded border border-emerald-500/40 bg-emerald-500/12 px-1.5 py-px text-[11px] leading-tight text-emerald-300 [[data-skin='light']_&]:border-emerald-700/35 [[data-skin='light']_&]:text-emerald-800">
                  0 Token
                </span>
                <span className="min-w-0 truncate text-ink-mid">{`${PORTFOLIO_QUANT_BRAND_NAME} · ${PORTFOLIO_QUANT_ENGINE_VERSION}`}</span>
              </>
            )}
            {v4StateQuery.data?.regime && (
              <V4RegimeBadge regime={v4StateQuery.data.regime} compact />
            )}
          </span>
        );
      })() : trader.mode === 'momentum_sniper' ? (() => {
        const sniperSpec = momentumSniperProfileFor(trader.managedRiskProfile);
        const sniperSummary = `Top-60 三周期 A+ 雷达 · 6点盘口过滤 · 单笔 ${sniperSpec.targetRiskPct}%（冷却 ${sniperSpec.cooldownRiskPct}%）· TP1 45%落袋转BE+`;
        return (
          <span
            className="flex min-w-0 items-center gap-1.5"
            title={
              trader.sniperAiConfirmEnabled
                ? `${MOMENTUM_SNIPER_BRAND_NAME}（${MOMENTUM_SNIPER_ENGINE_VERSION} · 原版 Solo Commander V2）${sniperSummary} + AI 指挥官操盘（模型：${model?.model || '已绑定'}）：平时 0-Token 扫雷达，命中后看 1D–1m 全周期 K 线与盘口墙决策。`
                : `${MOMENTUM_SNIPER_BRAND_NAME}（${MOMENTUM_SNIPER_ENGINE_VERSION} · 纯算法对照）${sniperSummary}，零 LLM 消耗。`
            }
          >
            {trader.sniperAiConfirmEnabled ? (
              <>
                <span className="shrink-0 rounded border border-indigo-400/45 bg-indigo-500/14 px-1.5 py-px text-[11px] leading-tight text-indigo-300 [[data-skin='light']_&]:border-indigo-700/35 [[data-skin='light']_&]:text-indigo-800">
                  AI 指挥官
                </span>
                <span className="min-w-0 truncate text-ink-mid">
                  {modelShortName || model?.label || `${MOMENTUM_SNIPER_BRAND_NAME} · ${MOMENTUM_SNIPER_ENGINE_VERSION}`}
                </span>
              </>
            ) : (
              <>
                <span className="shrink-0 rounded border border-rose-400/40 bg-rose-500/12 px-1.5 py-px text-[11px] leading-tight text-rose-300 [[data-skin='light']_&]:border-rose-700/35 [[data-skin='light']_&]:text-rose-800">
                  0 Token
                </span>
                <span className="min-w-0 truncate text-ink-mid">{`${MOMENTUM_SNIPER_BRAND_NAME} · ${MOMENTUM_SNIPER_ENGINE_VERSION}`}</span>
              </>
            )}
            <SniperBtcBadge btc={sniperStateQuery.data?.btcContext ?? null} compact />
          </span>
        );
      })() : trader.mode === 'quant' ? (
        <span
          className="flex min-w-0 items-center gap-1"
          title="纯量化确定性引擎：复用 AI500 雷达 + WFO 验证参数 + 30s 机械保护，零 LLM 消耗。"
        >
          <span className="shrink-0 rounded border border-accent/40 bg-accent/10 px-1.5 py-px text-[11px] leading-tight text-accent">
            0 Token
          </span>
          <span className="min-w-0 truncate text-ink-mid">纯量化引擎</span>
        </span>
      ) : (trader.mode === 'ai_managed' && (trader.aiManagedUsePresetModel !== false || !model)) ||
        (isAiNative(trader.mode) && (trader.aiNativeUsePresetModel === true || !model)) ? (
        <Link
          to="/models"
          className="flex min-w-0 items-center gap-1"
          title={
            defaultFullModel
              ? `当前跟随全局默认模型 ${defaultFullModel}${defaultModel?.providerName ? `（${defaultModel.providerName}）` : ''}；可在「AI 模型」中更换默认，或停机后在配置中指定其他模型。`
              : '尚未设置全局默认模型；请点击前往「AI 模型」星标任意模型作为全局默认，或停机后在配置中指定模型。'
          }
        >
          <span className="shrink-0 rounded border border-base-750 bg-base-850/90 px-1.5 py-px text-[11px] leading-tight text-ink-mid">
            {defaultViaLabel}
          </span>
          <span className="min-w-0 truncate text-accent hover:underline">{defaultShortModel}</span>
        </Link>
      ) : (
        <Link
          to="/models"
          className="flex min-w-0 items-center gap-1"
          title={
            model
              ? `厂商：${modelProviderLabel} · 模型：${model.model}`
              : '决定它看什么、怎么下单的模型。'
          }
        >
          <span className="text-ink-faint">模型</span>
          {modelProviderLabel && (
            <span className="shrink-0 rounded border border-base-750 bg-base-850/90 px-1.5 py-px text-[11px] leading-tight text-ink-mid">
              {modelProviderLabel}
            </span>
          )}
          <span className="max-w-[16rem] truncate text-accent hover:underline">
            {modelShortName || model?.label || '未绑定'}
          </span>
        </Link>
      )}
      {trader.mode === 'strategy' && strategy && (
        <>
          <span aria-hidden className="hidden shrink-0 text-base-700 sm:inline">
            |
          </span>
          <Link
            to={`/strategy/${trader.strategyId}`}
            className="flex min-w-0 items-center gap-1"
            title="决定候选交易对、杠杆与风控阈值的策略。"
          >
            <span className="text-ink-faint">策略</span>
            <span className="max-w-[14rem] truncate text-accent hover:underline">{strategy.name}</span>
          </Link>
        </>
      )}
      {usesManagedRiskProfile(trader.mode) && (
        <>
          <span aria-hidden className="hidden shrink-0 text-base-700 sm:inline">
            |
          </span>
          <ManagedRiskInlineSwitcher
            inline
            value={trader.managedRiskProfile}
            mode={trader.mode}
            busy={riskProfileBusy}
            disabled={status === 'starting'}
            feedback={riskProfileFeedback}
            onChange={requestRiskProfileChange}
          />
        </>
      )}
      {/*
        推送断开才出现（越界状态，带后果）。正常时顶栏已有「推送在线」，
        页面再常驻重复一遍就是噪音。
      */}
      {!socketOpen && (
        <span
          className="flex items-center gap-1"
          title="实时事件推送断开，页面改为每 4 秒轮询一次；持仓、委托与权益最多可能滞后几秒。"
        >
          <span aria-hidden className="text-warn">
            ⚠
          </span>
          <span className="text-warn">推送断开（轮询兜底）</span>
        </span>
      )}
    </div>
  );

  return (
    <div className="page-fill gap-2.5 p-2.5 sm:p-3 lg:p-3.5">
      {feedFocus ? (
        <div className="flex h-full min-h-0 flex-col">
          <div className="mb-2 flex shrink-0 items-center gap-2">
            <Button variant="ghost" onClick={() => setFeedFocusOverride(false)} title="返回常规视图（图表与账户卡）">
              ← 返回
            </Button>
            <span className="text-sm text-ink-faint">
              决策流占了整页 —— 这是临时视图，点「返回」回到图表与账户卡
            </span>
          </div>
          <div className="min-h-0 flex-1">
            <DecisionFeed
              traderId={traderId}
              traderMode={trader.mode}
              running={running}
              exchange={exchangeAccount?.exchange}
              nextCycleAt={trader?.nextCycleAt ?? null}
              onToggleFocus={() => setFeedFocusOverride(false)}
              onSelectSymbol={selectChartSymbol}
              focusMode
              actions={
                isAiNative(trader.mode) ? (
                  <>
                    {runNowAction}
                    <AiNativeExportMenu traderId={traderId} />
                  </>
                ) : (
                  runNowAction
                )
              }
            />
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3 xl:flex-row xl:gap-3.5">
          {/* 左主工作区：单行页头 + 状态提示 + KPI  strip + 次要事实 + 宽敞图表 + 单一底部工作台 */}
          <div className="flex min-w-0 flex-1 flex-col gap-2.5 xl:min-h-0 xl:overflow-y-auto xl:pr-0.5">
            {/* A. 紧凑单行页头 */}
            <header className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 2xl:flex-nowrap">
              <Link
                to="/traders"
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-base text-ink-lo transition hover:text-accent"
              >
                <ChevronLeft aria-hidden className="h-4 w-4 shrink-0" />
                机器人
              </Link>

              <span className="h-4 w-px shrink-0 bg-base-700" aria-hidden />

              <TraderAvatar id={trader.id} size={34} className="shrink-0 rounded-lg" />

              <h1
                className="min-w-[5rem] flex-1 truncate text-xl font-semibold tracking-tight text-ink-strong"
                title={trader.name}
              >
                {trader.name}
              </h1>
              <span className="inline-flex shrink-0 whitespace-nowrap">
                <TraderStatusBadge status={status} live={running} />
              </span>
              {running && runtimeStartIso && (
                <span
                  className="num inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-base-750 bg-base-850/90 px-2 py-0.5 text-xs text-ink-mid"
                  title={`本次连续运行时长（自 ${fmtDateTime(runtimeStartIso)} 起，跨服务重启保留）`}
                >
                  <Clock aria-hidden className="h-3 w-3 shrink-0 text-up/80" />
                  <span>已运行 {fmtPendingDuration(runtimeStartIso, runtimeNowMs)}</span>
                </span>
              )}
              <span className="inline-flex shrink-0 items-center whitespace-nowrap">
                <ExchangeAccountChip
                  account={exchangeAccount}
                  className="shrink-0 whitespace-nowrap [&>*]:shrink-0 [&>*]:whitespace-nowrap"
                />
              </span>
              {trader.consecutiveFailures > 0 && (
                <Badge
                  tone="warn"
                  className="shrink-0 whitespace-nowrap"
                  title="连续的模型或执行失败次数；超过熔断阈值会进入安全模式。"
                >
                  {trader.consecutiveFailures} 次连续失败
                </Badge>
              )}

              <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5 whitespace-nowrap">
                <TelegramSwitch
                  variant="pill"
                  checked={tgOptimistic ?? trader.telegramEnabled === true}
                  busy={tgBusy}
                  traderName={trader.name}
                  onChange={(next) => void toggleTelegram(next)}
                />
                {status === 'running' || status === 'safe_mode' ? (
                  <Button variant="danger" busy={busy} onClick={() => setStopConfirmOpen(true)}>
                    <CircleStop aria-hidden className="h-3.5 w-3.5" />
                    停止
                  </Button>
                ) : status === 'starting' ? (
                  <Button variant="success" disabled title="启动中：服务端正在执行预检并拉起循环，状态会自动更新。">
                    启动中
                  </Button>
                ) : (
                  <Button variant="success" busy={busy} disabled={busy} onClick={() => void startNow()}>
                    <Play aria-hidden className="h-3.5 w-3.5" />
                    {busy ? '启动中…' : '启动'}
                  </Button>
                )}
                <Button
                  onClick={() => setConfigOpen(true)}
                  disabled={status === 'starting'}
                  title={
                    status === 'starting'
                      ? '启动中，请稍候再编辑配置'
                      : running
                        ? '运行中可直接在线修改名称、风险档位、周期等配置（下一轮生效）'
                        : '编辑机器人配置'
                  }
                >
                  <Settings2 aria-hidden className="h-3.5 w-3.5" />
                  配置
                </Button>
              </div>
            </header>

            {actionError && <ErrorNote>{actionError}</ErrorNote>}

            {breaker?.blocked && (
              <div className="rounded-md border border-warn/60 bg-warn/10 px-3 py-2 text-base text-warn">
                <span className="font-semibold">已触发熔断，暂不开新仓。</span> {breaker.reason}
              </div>
            )}

            {status === 'safe_mode' && (
              <div className="rounded-md border border-warn/60 bg-warn/10 px-3 py-2 text-base text-warn">
                <span className="font-semibold">已进入安全模式。</span> 连续的模型或执行失败超过了熔断阈值，当前已阻断新开仓，
                已有持仓的交易所止损与保护监控仍保持运行；请排查故障后重启或等待恢复。
              </div>
            )}

            {status === 'error' && trader.lastError && dismissedError !== trader.lastError && (
              <div className="flex items-baseline gap-2 px-1 text-xs text-ink-lo">
                <span className="shrink-0 font-semibold text-down">最近错误</span>
                <span className="num min-w-0 flex-1 truncate" title={trader.lastError}>
                  {trader.lastError}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    dismissError(trader.lastError!);
                    setDismissedError(trader.lastError!);
                  }}
                  className="shrink-0 rounded px-1 text-ink-faint hover:bg-base-800 hover:text-ink-hi"
                  title="收起这条提示（新出现的错误仍会显示）"
                  aria-label="收起这条提示"
                >
                  ×
                </button>
              </div>
            )}

            {/* B. KPI strip + 单行次要事实 */}
            <div className="shrink-0">{metricCards}</div>
            <div className="shrink-0">{secondaryFacts}</div>

            {/* C. 宽敞图表面板（权益曲线 | 行情图表） */}
            <Panel
              padded={false}
              bodyClassName={
                curveCollapsed && chartTab === 'equity'
                  ? 'p-0'
                  : 'flex min-h-0 flex-1 flex-col overflow-hidden p-0'
              }
              className={
                curveCollapsed && chartTab === 'equity'
                  ? 'aq-detail-panel shrink-0 overflow-hidden'
                  : 'aq-detail-panel flex min-h-[260px] flex-1 flex-col overflow-hidden'
              }
              title={
                <SegmentedControl
                  size="xs"
                  value={chartTab}
                  onChange={setChartTab}
                  options={[
                    {
                      value: 'equity',
                      label: (
                        <>
                          <span className="sm:hidden">权益曲线</span>
                          <span className="hidden sm:inline">
                            {curveMetric === 'account' ? '账户权益曲线' : '归属权益曲线'}
                          </span>
                        </>
                      ),
                    },
                    {
                      value: 'candles',
                      label: '行情图表',
                    },
                  ]}
                />
              }
              actions={
                chartTab === 'equity' ? (
                  <span className="flex max-w-full flex-wrap items-center gap-1.5">
                    <SegmentedControl
                      size="xs"
                      value={range}
                      onChange={(next) => {
                        setRange(next);
                        setChartOverride(null);
                      }}
                      options={EQUITY_RANGES.map((item) => ({ value: item.id, label: item.label }))}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-expanded={!curveCollapsed}
                      title={curveCollapsed ? '展开完整权益曲线' : '把曲线收成一行，给数据表让出更多空间'}
                      onClick={() => setChartOverride(!curveCollapsed)}
                    >
                      {curveCollapsed ? '展开' : '收起'}
                    </Button>
                  </span>
                ) : (
                  <span
                    className="inline-flex max-w-[12rem] items-center gap-1.5 truncate rounded-md border border-base-700 bg-base-850 px-2 py-0.5 text-xs text-ink-mid"
                    title={
                      pickedSymbol
                        ? `已选标的 · ${pickedSymbol}`
                        : chartSymbol
                          ? `持仓标的 · ${chartSymbol}`
                          : '暂无标的'
                    }
                  >
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                    <span className="min-w-0 truncate">
                      {pickedSymbol
                        ? `已选 · ${pickedSymbol}`
                        : chartSymbol
                          ? `标的 · ${chartSymbol}`
                          : '暂无标的'}
                    </span>
                  </span>
                )
              }
            >
              {chartTab === 'equity' ? (
                curveCollapsed ? (
                  <EquityMiniStrip
                    values={windowed.map((snapshot) =>
                      curveMetric === 'attributed'
                        ? snapshot.equity
                        : snapshot.accountEquity > 0
                          ? snapshot.accountEquity
                          : snapshot.equity,
                    )}
                    delta={windowDelta}
                    percent={windowPercent}
                    asset={settleAsset}
                    note={
                      windowed.length === 0
                        ? '还没有权益快照，每个决策周期结束时会记录一次'
                        : windowed.length < 3
                          ? `仅 ${fmtInt(windowed.length)} 个快照，连不成曲线`
                          : '这段区间内权益几乎没变化'
                    }
                    onExpand={() => setChartOverride(false)}
                  />
                ) : (
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-3 pb-2.5 pt-2">
                    {(() => {
                      const series = windowed.map((snapshot) =>
                        curveMetric === 'attributed'
                          ? snapshot.equity
                          : snapshot.accountEquity > 0
                            ? snapshot.accountEquity
                            : snapshot.equity,
                      );
                      if (Number.isFinite(windowLast) && windowLast > 0) series.push(windowLast);
                      let high: number | undefined;
                      let low: number | undefined;
                      let maxDrawdownPct: number | undefined;
                      if (series.length >= 2) {
                        high = Math.max(...series);
                        low = Math.min(...series);
                        let peak = series[0]!;
                        let maxDd = 0;
                        for (const v of series) {
                          if (v > peak) peak = v;
                          if (peak > 0) {
                            const dd = ((peak - v) / peak) * 100;
                            if (dd > maxDd) maxDd = dd;
                          }
                        }
                        maxDrawdownPct = maxDd;
                      }
                      return (
                        <EquityWindowLine
                          equity={windowLast}
                          delta={windowDelta}
                          percent={windowPercent}
                          asset={settleAsset}
                          label={range === 'ALL' ? '累计变化' : '本段变化'}
                          labelTitle={
                            resolvedWindowFirst.anchoredToBaseline
                              ? `已按初始本金 ${fmtNum(windowFirst, 2)} ${settleAsset} 锚定计算（曲线展示近 ${fmtInt(snapshots.length)} 条快照）`
                              : windowed[0]?.timestamp
                                ? `起点 ${fmtNum(windowFirst, 2)} ${settleAsset}（${fmtDateTime(windowed[0].timestamp)}）→ 当前 ${fmtNum(windowLast, 2)} ${settleAsset}`
                                : undefined
                          }
                          high={high}
                          low={low}
                          maxDrawdownPct={maxDrawdownPct}
                          running={running}
                        />
                      );
                    })()}
                    <div
                      ref={setEquityHostEl}
                      className="relative min-h-[160px] w-full flex-1 overflow-hidden"
                    >
                      <div className="absolute inset-0">
                        <DashboardEquityChart
                          snapshots={snapshots}
                          range={range}
                          baseline={curveBaseline}
                          risingAnchor={windowFirst}
                          height={equityChartHeight}
                          metric={curveMetric}
                          liveEquity={
                            running
                              ? curveMetric === 'attributed'
                                ? calibratedEquity
                                : (liveAccountEquityForCurve ?? account?.equity)
                              : undefined
                          }
                          liveUnrealizedPnl={running ? unrealized : undefined}
                          liveOpenPositions={running ? openPositionCount : undefined}
                        />
                      </div>
                    </div>
                  </div>
                )
              ) : (
                <CandlesPanel
                  symbol={chartSymbol}
                  exchange={exchangeAccount?.exchange}
                  exchangeReady={
                    trader?.exchangeAccountId == null ||
                    exchangeAccountsQuery.data !== null ||
                    exchangeAccountsQuery.error !== null
                  }
                  priceLines={chartPriceLines}
                />
              )}
            </Panel>

            {/* D. 单一交易数据表工作区 */}
            <div className="min-h-0 shrink-0">
              <TraderTables
                traderId={traderId}
                traderMode={trader.mode}
                tab={tableTab}
                onChange={setTableTab}
                positionCount={openPositionCount}
                totalTradesCount={stats?.totalTrades}
                paper={isPaperView({
                  runtimeDryRun: stats?.dryRun,
                  persistedDryRun: trader?.dryRun,
                  processDryRun: system?.dryRun,
                })}
                onSelectSymbol={selectChartSymbol}
                positionSymbols={ownPositions.map((p) => p.symbol)}
                onOpenOrdersChange={setSyncedOpenOrders}
                positions={positions}
                theses={usesManagedRadar(trader.mode) ? managedIntelQuery.data?.theses : undefined}
                v4Overview={isPortfolioQuant(trader.mode) ? v4StateQuery.data : null}
                onPositionsChanged={() => {
                  void api
                    .traderPositions(traderId)
                    .then((rows) => setLivePositions(traderId, rows))
                    .catch(() => undefined);
                  void accountQuery.reload();
                  void fetchStats(traderId);
                  if (isPortfolioQuant(trader.mode)) void v4StateQuery.reload();
                  if (isMomentumSniper(trader.mode)) void sniperStateQuery.reload();
                  setPickedSymbol(undefined);
                }}
              />
            </div>
          </div>

          {/* 右侧终端情报轨：ai_managed 模式聚合决策流 / AI500 雷达 & 笔记 / 持仓论点 */}
          <aside className="flex min-h-0 w-full shrink-0 flex-col gap-2 xl:h-full xl:w-[400px] 2xl:w-[430px]">
            {usesManagedRadar(trader.mode) && (
              <div className="aq-detail-panel flex shrink-0 items-center rounded-xl border border-base-700 bg-base-900 p-1">
                <SegmentedControl
                  size="xs"
                  value={rightTab}
                  onChange={setRightTab}
                  className="w-full border-0 bg-transparent p-0 [&>button]:h-8 [&>button]:flex-1 [&>button]:justify-center [&>button]:px-1.5 sm:[&>button]:h-6"
                  options={[
                    {
                      value: 'feed',
                      label: (
                        <>
                          <span className="sm:hidden">决策流</span>
                          <span className="hidden sm:inline">
                            {trader.mode === 'quant' ? '量化决策流' : 'AI 决策流'}
                          </span>
                        </>
                      ),
                    },
                    {
                      value: 'radar_notes',
                      label: (
                        <>
                          <span className="sm:hidden">雷达 &amp; 笔记</span>
                          <span className="hidden sm:inline">AI500 雷达 &amp; 笔记</span>
                        </>
                      ),
                      badge:
                        (managedIntelQuery.data?.radar?.items.length ?? 0) > 0 ? (
                          <span className="rounded-full bg-accent/15 px-1.5 py-px text-[10px] font-semibold text-accent">
                            {managedIntelQuery.data?.radar?.items.length}
                          </span>
                        ) : undefined,
                    },
                    {
                      value: 'theses',
                      label: '持仓论点',
                      badge:
                        (managedIntelQuery.data?.theses.length ?? 0) > 0 ? (
                          <span className="rounded-full bg-up/15 px-1.5 py-px text-[10px] font-semibold text-up">
                            {managedIntelQuery.data?.theses.length}
                          </span>
                        ) : undefined,
                    },
                  ]}
                />
              </div>
            )}

            {isAiNative(trader.mode) && (
              <div className="aq-detail-panel flex shrink-0 items-center rounded-xl border border-base-700 bg-base-900 p-1">
                <SegmentedControl
                  size="xs"
                  value={rightTab === 'playbook' ? 'playbook' : 'feed'}
                  onChange={setRightTab}
                  className="w-full border-0 bg-transparent p-0 [&>button]:h-8 [&>button]:flex-1 [&>button]:justify-center [&>button]:px-1.5 sm:[&>button]:h-6"
                  options={[
                    {
                      value: 'feed',
                      label: (
                        <>
                          <span className="sm:hidden">决策流</span>
                          <span className="hidden sm:inline">AI 决策流</span>
                        </>
                      ),
                    },
                    {
                      value: 'playbook',
                      label: '策略手册',
                      badge: (() => {
                        const activeCount = (aiNativePlaybookQuery.data?.rules ?? []).filter(
                          (r) => r.status === 'active',
                        ).length;
                        return activeCount > 0 ? (
                          <span className="rounded-full bg-violet-500/18 px-1.5 py-px text-[10px] font-semibold text-violet-300 [[data-skin='light']_&]:text-violet-800">
                            {activeCount}
                          </span>
                        ) : undefined;
                      })(),
                    },
                  ]}
                />
              </div>
            )}

            {isPortfolioQuant(trader.mode) && (
              <div className="aq-detail-panel flex shrink-0 items-center rounded-xl border border-base-700 bg-base-900 p-1">
                <SegmentedControl
                  size="xs"
                  value={v4RightTab}
                  onChange={setV4RightTab}
                  className="w-full border-0 bg-transparent p-0 [&>button]:h-8 [&>button]:flex-1 [&>button]:justify-center [&>button]:px-1.5 sm:[&>button]:h-6"
                  options={[
                    {
                      value: 'v4_portfolio',
                      label: '组合透视',
                      badge:
                        (v4StateQuery.data?.allocations.length ?? 0) > 0 ? (
                          <span className="num rounded-full bg-emerald-500/18 px-1.5 py-px text-[10px] font-semibold text-emerald-300 [[data-skin='light']_&]:text-emerald-800">
                            {v4StateQuery.data?.allocations.length}
                          </span>
                        ) : undefined,
                    },
                    {
                      value: 'feed',
                      label: '调仓日志',
                    },
                  ]}
                />
              </div>
            )}

            {isMomentumSniper(trader.mode) && (
              <div className="aq-detail-panel flex shrink-0 items-center rounded-xl border border-base-700 bg-base-900 p-1">
                <SegmentedControl
                  size="xs"
                  value={sniperRightTab}
                  onChange={setSniperRightTab}
                  className="w-full border-0 bg-transparent p-0 [&>button]:h-8 [&>button]:flex-1 [&>button]:justify-center [&>button]:px-1.5 sm:[&>button]:h-6"
                  options={[
                    {
                      value: 'sniper_cockpit',
                      label: '狙击雷达',
                      badge:
                        ((sniperStateQuery.data?.positions.length ?? 0) +
                          (sniperStateQuery.data?.pendingEntriesCount ?? 0)) >
                        0 ? (
                          <span className="num rounded-full bg-rose-500/18 px-1.5 py-px text-[10px] font-semibold text-rose-300 [[data-skin='light']_&]:text-rose-800">
                            {(sniperStateQuery.data?.positions.length ?? 0) +
                              (sniperStateQuery.data?.pendingEntriesCount ?? 0)}
                          </span>
                        ) : (sniperStateQuery.data?.radarCandidates.length ?? 0) > 0 ? (
                          <span className="num rounded-full bg-base-750 px-1.5 py-px text-[10px] font-semibold text-ink-mid">
                            {sniperStateQuery.data?.radarCandidates.length}
                          </span>
                        ) : undefined,
                    },
                    {
                      value: 'feed',
                      label: '狙击日志',
                    },
                  ]}
                />
              </div>
            )}

            <div className="aq-detail-rail-body flex min-h-0 flex-1 flex-col">
              {isPortfolioQuant(trader.mode) && v4RightTab === 'v4_portfolio' ? (
                <V4PortfolioPanel
                  overview={v4StateQuery.data}
                  loading={v4StateQuery.loading}
                  onSelectSymbol={selectChartSymbol}
                  actions={runNowAction}
                  fillHeight
                />
              ) : isMomentumSniper(trader.mode) && sniperRightTab === 'sniper_cockpit' ? (
                <SniperPanel
                  overview={sniperStateQuery.data}
                  loading={sniperStateQuery.loading}
                  onSelectSymbol={selectChartSymbol}
                  actions={runNowAction}
                  fillHeight
                />
              ) : usesManagedRadar(trader.mode) && rightTab === 'radar_notes' ? (
                <ManagedIntelPanel
                  traderId={traderId}
                  view="radar_notes"
                  externalData={managedIntelQuery.data}
                  onSelectSymbol={selectChartSymbol}
                  fillHeight
                />
              ) : usesManagedRadar(trader.mode) && rightTab === 'theses' ? (
                <ManagedIntelPanel
                  traderId={traderId}
                  view="theses"
                  externalData={managedIntelQuery.data}
                  onSelectSymbol={selectChartSymbol}
                  fillHeight
                />
              ) : isAiNative(trader.mode) && rightTab === 'playbook' ? (
                <AiNativePlaybookPanel
                  traderId={traderId}
                  externalData={aiNativePlaybookQuery.data}
                  onMutated={aiNativePlaybookQuery.reload}
                  fillHeight
                />
              ) : (
                <DecisionFeed
                  traderId={traderId}
                  traderMode={trader.mode}
                  running={running}
                  exchange={exchangeAccount?.exchange}
                  nextCycleAt={trader?.nextCycleAt ?? null}
                  onToggleFocus={() => setFeedFocusOverride(true)}
                  onSelectSymbol={selectChartSymbol}
                  actions={
                    isAiNative(trader.mode) ? (
                      <>
                        {runNowAction}
                        <AiNativeExportMenu traderId={traderId} compact />
                      </>
                    ) : (
                      runNowAction
                    )
                  }
                />
              )}
            </div>
          </aside>
        </div>
      )}

      {/*
        「停止」的二次确认 —— 与列表页 / 总览页 / 命令面板共用同一个组件，
        所以四处说的是同一句话（见 `ConfirmStopTrader.tsx` 的说明）。
      */}
      <ConfirmStopTrader
        trader={trader}
        open={stopConfirmOpen}
        busy={busy}
        onCancel={() => setStopConfirmOpen(false)}
        onConfirm={() => {
          setStopConfirmOpen(false);
          void stop();
        }}
      />

      <StartConflictModal
        open={startConflict !== null}
        targetTrader={trader}
        conflict={startConflict}
        busy={conflictBusy}
        error={conflictError}
        onClose={() => {
          setStartConflict(null);
          setConflictError(null);
        }}
        onStopPeerAndStart={(peerId) => void handleStopPeerAndStart(peerId)}
        onConfirmHandoff={() => void handleConfirmHandoff()}
        onViewPeer={(peerId) => {
          setStartConflict(null);
          setConflictError(null);
          navigate(`/traders/${peerId}`);
        }}
      />

      <ManagedRiskConfirmModal
        open={pendingRiskProfile !== null}
        current={
          isPortfolioQuant(trader.mode)
            ? inferPortfolioQuantProfile({ managedRiskProfile: trader.managedRiskProfile })
            : isManagedRiskProfileId(trader.managedRiskProfile)
              ? trader.managedRiskProfile
              : DEFAULT_MANAGED_RISK_PROFILE
        }
        target={pendingRiskProfile}
        mode={trader.mode}
        traderName={trader.name}
        running={running}
        busy={riskProfileBusy}
        onCancel={() => setPendingRiskProfile(null)}
        onConfirm={(next) => {
          setPendingRiskProfile(null);
          void switchRiskProfile(next);
        }}
      />

      <TraderConfigModal
        trader={configOpen ? trader : null}
        open={configOpen}
        onClose={() => setConfigOpen(false)}
        onSaved={() => {
          setConfigOpen(false);
          void tradersQuery.reload();
        }}
      />
    </div>
  );
}

