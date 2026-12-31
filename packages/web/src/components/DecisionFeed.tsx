/**
 * 最近决策 — 决策流。
 *
 * 交易页的右栏（`LAYOUT.md` §2），也是操作者一直盯着的那个面板。
 *
 * ## 形态：照抄参考产品，`DECISION-FEED.md` 是契约
 *
 * 一轮周期 = **一行纯文字元数据 + 一个带边框的盒子 + 两个纯文字按钮**：
 *
 * ```
 * 3 分钟前 │ 周期 #5404 │ in 34,411 · out 4,980      ← 一行纯文字，无边框无底色无徽章
 * ┌──────────────────────────────────────────────┐
 * │ ⬤ ZECUSDT                              观望  │   ← 币种图标 + 符号 …… 右对齐动作
 * │   置信度: 78%                                │   ← 强调色小字
 * │   📄 AI500=776 达标，价格站上 15m EMA20…     │   ← 文档图标 + 理由，允许折行
 * │                                              │
 * │ Ⓑ BRUSDT                               等待  │
 * │   置信度: 30%                                │
 * │   📄 AI500 仅 66.3 未达 75 红线…             │
 * └──────────────────────────────────────────────┘
 * ✨ 思考过程 ✓   │   🔒 提示词                        ← 两个纯文字按钮
 * ```
 *
 * ## 这一版删掉的东西，以及为什么不能再加回来
 *
 * - **每条决策外面那层带边框的卡片**：一轮本来就只该有**一个**盒子。给每条决策再套
 *   一层，屏幕上就会出现三层边框（盒子 / 决策卡 / 数字表），一屏只能看下两三条。
 * - **决策卡内的 6 格数字表**（数量 / 开仓价 / 止损 / 止盈 / 风险回报 / 杠杆）：
 *   它是三轮溢出 bug 的根源。表格格子有最小宽度，右栏只有 40% 宽，格子一挤，
 *   文字就飘到相邻列里去（见 git 历史里那张 `率.47%` 的截图）。
 *   现在这些数字变成**理由下面的一行小字**——一行文本可以折行，**不可能溢出**。
 * - **周期头左侧的 3px 结果色条、`成功` 徽章、`N 个候选`**：参考里没有。
 *   结果信息改用一行小字表达（`⚠ 2 条被风控拒绝`），见 `CycleBlock`。
 *
 * ## 每条决策都必须写出它的**执行结果**（这一版的核心修复）
 *
 * 这里原来只认两种执行状态：`rejected`（风控拒绝）与 `failed`（执行抛错），
 * 而服务端在 `autoTrader.ts` 里还会发 `skipped` —— 单日亏损熔断、安全模式、
 * 再入冷却、没有行情快照、没有可用价格、本地没有持仓可平。这些条目**一条都不会**
 * 出现在界面上。
 *
 * 后果不是"少显示一行小字"，而是**界面在说假话**：一轮里模型给出
 * `开空 POWERUSDT`，熔断把它拦了下来，操作者看到的却是一行干干净净的开空提案 ——
 * 像是在下单，而账户里既没有仓位也没有订单（`LAYOUT.md` §7：文字说的必须是事实）。
 * 操作者会一直等一个永远不会来的仓位，而"为什么什么都没发生"的答案
 * （熔断：今日已实现亏损 $0.59，占权益 6.03%）恰恰是这一刻屏幕上最该有的东西。
 *
 * 现在**结果挂在决策自己那一行上**（`DecisionOutcome`），四种状态各自可辨：
 *
 * | 状态 | 含义 | 呈现 |
 * | --- | --- | --- |
 * | `ok` | 真的执行了 | 一个安静的 `✓ 已执行` + 成交金额 |
 * | `rejected` | 被风控引擎拦下 | `⚠ 被风控拒绝` + 原因 |
 * | `failed` | 试过，但失败了 | `✕ 执行失败` + 错误 |
 * | `skipped` | 运行时**决定不动手** | `⊘ 未执行` + 原因 |
 *
 * `skipped` 与 `failed` 必须看起来不一样：前者是"我们选择不下这一单"，
 * 后者是"我们下了，它炸了"。两者混在一起，操作者就没法判断该查配置还是查网络。
 *
 * ## 顶部那一条"正在请求模型"（`LiveCycleBlock`）
 *
 * 一轮要跑 6.8–18.3 秒，而服务器在**调用模型之前**就已经推了 `cycle_start`。
 * 这段时间里原来什么都不显示，界面看起来就像卡住了。现在周期一开始就把
 * 一个**明确不是成品**的条目钉在最上面：同一套元数据行（§2）+ 虚线盒子 + 秒数。
 * 它是**加在顶部的一条**，不改下面任何一个已完成周期的结构。
 * 它什么时候消失由 `store` 负责（`cycle_end` / `decision` / 断线 / 新一轮覆盖），
 * 这里只负责不显示一个已经被成品替代的条目。
 *
 * ## 高度：填满所在的那一栏，而不是自己算一个视口高度
 *
 * 这里曾经有一个 `height` 参数，交易页传的是 `max(380px, calc(100vh - 18rem))`。
 * 那个写法在"左指标栏 + 主内容"的旧骨架里是唯一可行的做法 —— 决策流是主内容区里
 * 的**第一块**，它上面的页头有多高只有页面自己知道，于是只能靠手算一个 `18rem`
 * 去凑。骨架改成两栏之后这个数就没法对了：右栏的顶边等于内容区顶边，要减多少
 * 完全由外壳（顶栏高度 + 页面内边距）决定，页面再算一次必然算错。
 *
 * 现在分成两件事：
 *
 * - **`xl` 及以上**：`PageShell` 的右栏在 `h-full` 的高度链上拿到了"可视区 − 顶栏"
 *   这份确定高度，所以面板 `h-full`、表头 `shrink-0`、卡片区 `flex-1 min-h-0
 *   overflow-y-auto` —— 决策流自己撑满整栏，滚动条只有一条（在卡片区），
 *   「最近决策」这一行钉在顶上不跟着滚走。
 * - **`xl` 以下**：两栏塌成一列，右栏落到主内容下面，父级高度是 `auto`，
 *   `h-full` 会解析成 `auto`。这时 `max-h-[calc(100dvh-16rem)]` 兜底 ——
 *   没有它，几十个周期会把整页撑成一条长条，正是 §2 要避免的。
 *   `xl:max-h-none` 把上限交还给上面那条 flex 高度链。
 *
 *   ⚠️ **这条兜底曾经被删掉过，而注释没跟着改**（2026-10-17 实测发现）：
 *   `c750fd3` 里它确实在决策滚动框的 `className` 里，`9ad1503` 把它删了
 *   （那次提交的目标是"团队工作流区改为占满主导高度"），**这句注释却一直说它还在**。
 *   后果不只是"页面变长"：箱体不可滚 ⇒ 哨兵永远在 root 内 ⇒ **打开页面就自动翻页**
 *   （实测 `/decisions` 2 次请求，`xl` 以上对照 1 次）。已由 `t89` 补回，
 *   并在下面那个观察器上加了一条结构性保险（root 不可滚就不创建观察器）。
 *   **教训**：注释描述"代码里有什么"时，它就是一个**会被静默证伪的断言** ——
 *   改代码时删掉那句注释，比留着它安全。
 *
 * ## 一次加载多少：默认 20 条，滚到最后一条再取下一页
 *
 * 这个面板原来一次向服务端要 50 条、并把 50 条**全部**渲染出来。而每条决策记录都
 * 带着完整提示词、思维链与原始响应（单条几十 KB）：轮数一多，一次请求就是一大片
 * 数据，面板也要一次性建出上千个 DOM 节点 —— 操作者的原话是"成千上万数据一次
 * 加载出来导致系统卡死"。
 *
 * 现在第一页只有 `FEED_PAGE_SIZE`（20）条，滚到列表底部（`IntersectionObserver`
 * 观察列表末尾的哨兵）才取下一页，一直翻到服务端返回不满一页为止。
 * 观察的根是**这个面板自己的滚动容器**，不是窗口 —— 见下面"高度"那一节：
 * 滚动条在卡片区里，用窗口做 root 会在 `xl` 以下（整页很长）提前或永不触发。
 *
 * ## 分页与轮询的相互作用（这里最容易做错）
 *
 * - 轮询只负责**最新的一页**：`usePolled` 每 20 秒重拉第一页，它并进"已经拿到的那些行"。
 *   已经翻出来的更早的页**原封不动** —— 决策记录落库之后不再修改，所以旧页永远不需要
 *   重拉，新周期到达也不会把已加载的历史丢掉。
 * - 把轮询的第一页当成一个"固定窗口"（每次替换掉旧的）是**错的**：新周期一插进来，
 *   窗口最旧的那一条就被挤出去，而它恰好是和已加载历史相接的那一条 ——
 *   列表中间会静默少一轮（长度还看不出来）。所以这里只做累加，见 `loaded` 的注释。
 * - 合并按 `record.id` 去重（见 `mergeFresh`），所以同一轮既在 REST 结果里、
 *   又在 WebSocket 推送里，或者同时落在两页的边界上，都只会渲染一次。
 * - 新周期插到**顶部**会把下面的内容整体往下推。操作者正往下翻着看历史时，
 *   屏幕上的字会因此跳一下 —— 组件里那个 `useLayoutEffect` 会量出锚点被推下去的
 *   像素数并等量补偿 `scrollTop`（停在顶部时不补偿：那时新周期就该出现在眼前）。
 * - 分页状态（已加载的页、游标、滚动位置）全是**组件自己的状态 + 真实 DOM 滚动位置**，
 *   轮询返回不会重置任何一个。
 * - 游标用 `before=id` 而不是 `offset`：新周期从顶部持续插入，偏移量会把页边界推歪
 *   （第二页的第一条会重复第一页的最后一条）。理由详写在服务端
 *   `repositories.ts` 的 `decisions.list()` 上。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  LoaderCircle,
  Maximize2,
  Minimize2,
} from 'lucide-react';
import {
  isAiNative,
  type AiTrajectoryView,
  type DecisionRecord,
  type ExchangeId,
  type TraderMode,
} from '@aq/shared';
import { ApiError, api } from '../lib/api';
import {
  AI_NATIVE_HEAD_RETRY_DELAY_MS,
  buildVisibleRecordKey,
  hasTrajectoryMatch,
  parseVisibleRecordKey,
  planAiNativeTrajectoryFetch,
  shouldScheduleTrajectoryHeadRetry,
} from '../lib/aiNative';
import { useLiveCycle, useEvents, type LiveCycle } from '../lib/store';
import { FeedErrorBoundary } from './FeedErrorBoundary';
import { usePolled } from '../lib/hooks';
import { Empty, ErrorNote, Panel, Spinner3, cn } from './ui';
import { figureParts } from '../lib/decisionFigures';
import { DecisionArchiveModal } from './DecisionArchiveModal';
import {
  isActiveInFlightPending,
  isPendingDecisionRecord,
  preferCompletedDecision,
} from '../lib/decisionPending';
import {
  CycleBlock,
  RepeatedCycles,
  TokenBillingHeaderBadge,
  TokenBillingSummaryStrip,
  cycleSignature,
  groupCycles,
} from './decisionFeed/CycleBlock';
import { CycleCountdown, LiveCycleBlock } from './decisionFeed/LiveCyclePanel';

export { CycleBlock, cycleSignature, figureParts };

/**
 * 一页多少轮。
 *
 * 这个面板原来一次要 50 条、并且把 50 条全渲染出来。每条记录都带着**完整提示词与
 * 思维链**（单条几十 KB），轮数一多，一次请求就是一大片数据、面板也要一次性建出
 * 上千个 DOM 节点 —— 操作者的原话是"成千上万数据一次加载出来导致系统卡死"。
 *
 * 现在默认只加载 20 条，滚到列表底部再取下一页（见组件顶部"一次加载多少"那一节）。
 * 20 这个数是"一屏多一点"：比一屏多，所以第一眼就能看出下面还有东西；又足够小，
 * 以至于一次请求和一次渲染都不可能有感知。
 */
const FEED_PAGE_SIZE = 20;

/**
 * 每页向服务端**多要一条**，只用来判断"还有没有更早的"。
 *
 * 响应体是 `DecisionRecord[]`（形状没变：老客户端、`docs/API.md`、"全部记录"页都照旧），
 * 数组里没有"还有下一页吗"这个字段，所以多要一条是最便宜的探针：
 * 拿到 21 条 = 还有更早的；拿到 ≤20 条 = 已经到最早一轮了。
 * 不这么做就只能靠"再请求一次、拿到空数组"来判断终点 —— 那时"加载中"会先多闪一下，
 * 而终点提示也总是迟一步。
 */
const FEED_PAGE_LIMIT = FEED_PAGE_SIZE + 1;

/**
 * 把一批新行并进"已经拿到"的那一份，**按 id 去重**。
 *
 * 没有新行时返回**原数组**（而不是一个新数组）：`useState` 的 setter 拿到同一个引用会
 * 直接跳过这次重渲染，而轮询每 20 秒都会调一次这里 —— 绝大多数时候一条新的都没有。
 *
 * 去重不是可选的：轮询的第一页与翻出来的页在边界上必然重叠一行（探针行那一行
 * 会作为下一页的第一条被取回来），WebSocket 推送又可能同一轮再来一份。
 */
function mergeFresh(prev: DecisionRecord[], rows: DecisionRecord[]): DecisionRecord[] {
  const indexById = new Map<number, number>();
  prev.forEach((record, idx) => indexById.set(record.id, idx));

  let next: DecisionRecord[] | null = null;
  for (const row of rows) {
    const existingIdx = indexById.get(row.id);
    if (existingIdx === undefined) {
      if (next === null) next = [...prev];
      indexById.set(row.id, next.length);
      next.push(row);
      continue;
    }
    // 服务端 begin() 先插 pending 占位行，finish() 用同一 id 原地补完终态：
    // 若旧缓存里存的是 pending 而新拉回的是终态，必须原地升级，不能永久停留在空白占位行。
    const current = (next ?? prev)[existingIdx]!;
    if (isPendingDecisionRecord(current) && !isPendingDecisionRecord(row)) {
      if (next === null) next = [...prev];
      next[existingIdx] = row;
    }
  }
  return next ?? prev;
}

/**
 * 超过多少秒才提示"慢是正常的"。
 *
 * 实测一轮 6.8–18.3 秒，所以 20 秒是**略高于日常观测上限**的一条线：在这个点之前
 * 提"可能会慢"只会制造焦虑，过了这个点操作者确实在问"是不是卡住了"。
 * `LAYOUT.md` §5 的教训用在这里：正常运行时永远成立的话不要常驻，
 * 只在越界时出现。
 */

export function DecisionFeed({
  traderId,
  traderMode,
  running,
  actions,
  nextCycleAt = null,
  exchange,
  focusMode = false,
  onToggleFocus,
  onSelectSymbol,
}: {
  traderId: number;
  /** 机器人运行模式（仅 `ai_native` 并发拉取工具调用轨迹）。 */
  traderMode?: TraderMode;
  running?: boolean;
  actions?: ReactNode;
  nextCycleAt?: number | null;
  /** 机器人绑定账户所属交易所（透传给行情接口，确保 Gate 机器人读取 Gate 现价）。 */
  exchange?: ExchangeId;
  /** 是否处于“决策流占满整页”的聚焦模式。 */
  focusMode?: boolean;
  /** 退出聚焦模式（聚焦时在工具栏显示「返回」）。 */
  onToggleFocus?: () => void;
  /** 点击决策卡片上的币种时触发：切换到左侧行情图表并展示对应币种 K 线。 */
  onSelectSymbol?: (symbol: string) => void;
}) {
  const live = useEvents((s) => s.byTrader[traderId]?.decisions);
  const liveCycle = useLiveCycle(traderId);
  /*
   * 推送到的实时状态只是**兜底**：`stopped` / `error` 为假，`running` / `starting`
   * 为真。`safe_mode` 也留假 —— 那时循环虽然还在，但页头已经有一个专门的横幅在说
   * 这件事，让决策流再多一个"正在请求模型"的转圈会把一次降级说得像一切正常。
   */
  const liveStatus = useEvents((s) => s.byTrader[traderId]?.status ?? null);
  const isRunning = running ?? (liveStatus === 'running' || liveStatus === 'starting');
  const query = usePolled(
    (signal) => api.traderDecisions(traderId, { limit: FEED_PAGE_LIMIT, signal }),
    {
      intervalMs: 20_000,
      deps: [traderId],
    },
  );

  // 行情列表提供**当前价**，用来把"止损 74434.8"变成"离现价多远"，
  // 也是开仓那一行里 `开仓 <价>` 与风险回报比的来源。
  const symbolsQuery = usePolled((signal) => api.marketSymbols(signal, exchange), {
    intervalMs: 20_000,
    deps: [exchange],
  });

  // 全部周期累计 Token 计费统计与实时单价（随新周期落地自动刷新）
  const latestLiveDecisionId = live?.[0]?.id ?? 0;
  const billingQuery = usePolled((signal) => api.traderTokenBilling(traderId, signal), {
    intervalMs: 20_000,
    deps: [traderId, latestLiveDecisionId],
  });
  const billing = billingQuery.data ?? null;
  const tokenPricing = billing?.pricing ?? null;
  const [billingOpen, setBillingOpen] = useState(false);

  /* ------------------------------------------------------------------------ */
  /*  分页：第一页来自轮询，更早的页由滚到列表底部触发                          */
  /* ------------------------------------------------------------------------ */

  /**
   * 服务端给过的、**已经显示出来的**行（按 id 去重；轮询的第一页与翻出来的每一页都并进来）。
   *
   * 为什么要**累积**，而不是"保留轮询的第一页 + 更早的页"：轮询的第一页是一个固定窗口，
   * 新周期一插进来，窗口里最旧的那一条就被挤出去了 —— 而它恰好是和已加载历史相接的那一条。
   * 挤掉它就等于在列表中间挖掉一轮：浏览器里实测到过这种情形，46 条记录中间少了 #26，
   * 而列表长度看起来完全正常，肉眼根本发现不了。
   * 累积只有"新增"没有"移除"，接缝因此不可能裂开。
   *
   * 增长有界且很慢：轮询只在真的出现新周期时 +1（每个决策周期才一次），
   * 翻页每次 +20，而且只有操作者自己滚到底才会发生。
   */
  const [loaded, setLoaded] = useState<DecisionRecord[]>([]);
  const [moreState, setMoreState] = useState<'idle' | 'loading' | 'error' | 'done'>('idle');
  const [moreError, setMoreError] = useState<string | null>(null);
  /** 最近一次"下一页"是不是满页 —— 终点提示靠它判断。 */
  const [deeperFull, setDeeperFull] = useState(false);

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  /** 在途的"加载更多"请求：换机器人或卸载时要作废掉。 */
  const moreAbortRef = useRef<AbortController | null>(null);
  /** 当前机器人 id 的快照：异步回调里用它判断响应是不是已经属于上一个机器人了。 */
  const traderIdRef = useRef(traderId);
  traderIdRef.current = traderId;

  useEffect(() => {
    // 换机器人：已加载的旧页、错误与终点标记都属于上一个机器人，整套丢掉。
    // 清理函数把在途请求也 abort 掉 —— 否则它回来时会追加到新机器人的列表里。
    setLoaded([]);
    setMoreState('idle');
    setMoreError(null);
    setDeeperFull(false);
    return () => moreAbortRef.current?.abort();
  }, [traderId]);

  /*
   * 轮询拿到的第一页并进来。
   *
   * 第一页同样是"多要一条"：最后那一条只是探针（回答"还有没有更早的"），不显示，
   * 所以这里切掉。
   *
   * ⚠️ **这里原来还有一个 `traderId` 过滤**（"换机器人时 `usePolled` 不会立刻清空
   * 旧数据，不挡一下，上一家的记录会被并进新列表"）。2026-10-17（台账 FRD-05）那个
   * **补丁已删**：`usePolled` 现在在 `deps` 变化时自己清 `data`，所以"上一家的记录"
   * 根本不会出现在这里 —— 补丁式过滤的存在本身就是协议层该清而未清的证据。
   */
  useEffect(() => {
    const page = query.data;
    if (!page) return;
    const rows = page.slice(0, FEED_PAGE_SIZE);
    if (rows.length === 0) return;
    setLoaded((prev) => mergeFresh(prev, rows));
  }, [query.data, traderId]);

  /**
   * 最新的一页（轮询）+ 更早的页 + 推送进来的实时记录 → 一个列表。
   *
   * **按 `record.id` 去重**：同一轮同时出现在两页边界上、或者既在 REST 结果里
   * 又在 WebSocket 推送里，都只会渲染一次（`Map` 的键就是 id）。
   * 决策记录写进库之后不再修改，所以旧行永远不需要重拉。
   *
   * 轮询刚拿到的第一页也**直接**并进来，不等上面那个 effect 落地：否则"数据到了"和
   * "列表挂上去了"会差一次重渲染，而挂在列表末尾的哨兵观察器只在这几个依赖变化时
   * 重新挂载 —— 它会永远挂不上，滚到底毫无反应（浏览器里实测到过这个情形）。
   */
  const { records, pendingLiveCycle } = useMemo(() => {
    const merged = new Map<number, DecisionRecord>();
    const upsert = (record: DecisionRecord) => {
      const prev = merged.get(record.id);
      merged.set(record.id, prev ? preferCompletedDecision(prev, record) : record);
    };
    for (const record of loaded) upsert(record);
    for (const record of (query.data ?? []).slice(0, FEED_PAGE_SIZE)) upsert(record);
    // 实时 WebSocket 推送的终态记录最后写入，配合 preferCompletedDecision 绝不被旧轮询 pending 覆盖。
    for (const record of live ?? []) upsert(record);

    const sorted = [...merged.values()].sort((a, b) => b.cycleNumber - a.cycleNumber || b.id - a.id);
    let activePending: DecisionRecord | null = null;
    const finished: DecisionRecord[] = [];
    for (const rec of sorted) {
      if (
        activePending === null &&
        isActiveInFlightPending(rec, { isRunning, liveCycleNumber: liveCycle?.cycleNumber })
      ) {
        activePending = rec;
        continue;
      }
      finished.push(rec);
    }

    const fallbackLive: LiveCycle | undefined = activePending
      ? {
          cycleNumber: activePending.cycleNumber,
          startedAt: Number.isFinite(Date.parse(activePending.timestamp))
            ? Date.parse(activePending.timestamp)
            : Date.now(),
          steps: [],
        }
      : undefined;

    return { records: finished, pendingLiveCycle: fallbackLive };
  }, [loaded, query.data, live, isRunning, liveCycle?.cycleNumber]);

  /*
   * 连续相同的轮次压成一段再渲染。
   *
   * ⚠️ **必须和上面那些 hook 放在一起，不能挪到条件 `return` 之后。**
   * 第一版就是写在下面的（紧挨着 `return`），于是加载态那一次渲染提前返回、
   * **少执行一个 hook**，数据到位后 hook 数量从 N 变成 N+1 —— React 直接抛
   * `error #310`，整个机器人详情页白屏（`typecheck` 完全不查这个）。
   */
  const runs = useMemo(() => groupCycles(records), [records]);

  /* ------------------------------------------------------------------------ */
  /*  AI 原生（ai_native）工具调用轨迹并发拉取（Promise.allSettled · 零串行）     */
  /* ------------------------------------------------------------------------ */
  const isNativeMode = traderMode !== undefined && isAiNative(traderMode);
  const [trajectoriesByRecord, setTrajectoriesByRecord] = useState<Record<number, AiTrajectoryView>>({});
  const [trajectoriesByCycle, setTrajectoriesByCycle] = useState<Record<number, AiTrajectoryView>>({});
  /** 仅记录已成功 `fulfilled` 的记录 ID / 头部批键 —— abort 或瞬时错误绝不写入，避免永久锁死。 */
  const fetchedTrajectoryIdsRef = useRef<Set<number>>(new Set());
  const trajectoryBatchKeyRef = useRef<string | null>(null);
  const headRetriedKeysRef = useRef<Set<string>>(new Set());
  const trajectoryUnsupportedRef = useRef<number | null>(null);

  useEffect(() => {
    setTrajectoriesByRecord({});
    setTrajectoriesByCycle({});
    fetchedTrajectoryIdsRef.current = new Set();
    trajectoryBatchKeyRef.current = null;
    headRetriedKeysRef.current = new Set();
    trajectoryUnsupportedRef.current = null;
  }, [traderId, isNativeMode]);

  const visibleRecordKey = useMemo(
    () => (isNativeMode ? buildVisibleRecordKey(runs.map((run) => run.record)) : ''),
    [isNativeMode, runs],
  );

  useEffect(() => {
    if (!isNativeMode || !Number.isFinite(traderId) || !visibleRecordKey) return;
    if (trajectoryUnsupportedRef.current === traderId) return;

    const visible = parseVisibleRecordKey(visibleRecordKey);
    const plan = planAiNativeTrajectoryFetch({
      traderId,
      visible,
      committedBatchKey: trajectoryBatchKeyRef.current,
      committedRecordIds: fetchedTrajectoryIdsRef.current,
      pageSize: FEED_PAGE_SIZE,
    });
    if (!plan) return;

    const ac = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const mergeTrajectoryItems = (items: ReadonlyArray<AiTrajectoryView>) => {
      if (items.length === 0) return;
      const byRecord: Record<number, AiTrajectoryView> = {};
      const byCycle: Record<number, AiTrajectoryView> = {};
      for (const item of items) {
        if (typeof item.decisionRecordId === 'number' && item.decisionRecordId > 0) {
          byRecord[item.decisionRecordId] = item;
        }
        if (typeof item.cycleNumber === 'number' && item.cycleNumber > 0) {
          byCycle[item.cycleNumber] = item;
        }
      }
      setTrajectoriesByRecord((prev) => ({ ...prev, ...byRecord }));
      setTrajectoriesByCycle((prev) => ({ ...prev, ...byCycle }));
    };

    type TaskMeta =
      | { kind: 'head'; batchKey: string; headIds: number[]; headId: number; headCycle: number }
      | { kind: 'single'; recId: number };

    const metas: TaskMeta[] = [];
    const tasks: Array<Promise<{ items: AiTrajectoryView[] }>> = [];

    if (plan.needHeadBatch) {
      metas.push({
        kind: 'head',
        batchKey: plan.batchKey,
        headIds: plan.headIds,
        headId: plan.headId,
        headCycle: plan.headCycle,
      });
      tasks.push(
        api.aiNativeTrajectories(traderId, {
          limit: FEED_PAGE_SIZE,
          offset: 0,
          signal: ac.signal,
        }),
      );
    }

    for (const recId of plan.singleIds) {
      metas.push({ kind: 'single', recId });
      tasks.push(
        api.aiNativeTrajectories(traderId, {
          decisionRecordId: recId,
          limit: 1,
          signal: ac.signal,
        }),
      );
    }

    void Promise.allSettled(tasks).then((results) => {
      if (ac.signal.aborted || traderIdRef.current !== traderId) return;

      const collected: AiTrajectoryView[] = [];
      let all404 = true;
      let retryHead: Extract<TaskMeta, { kind: 'head' }> | null = null;

      for (let idx = 0; idx < results.length; idx += 1) {
        const res = results[idx];
        const meta = metas[idx];
        if (!res || !meta) continue;
        if (res.status === 'fulfilled') {
          all404 = false;
          const items = res.value.items ?? [];
          for (const item of items) collected.push(item);

          if (meta.kind === 'head') {
            const matchedHead = hasTrajectoryMatch(items, meta.headId, meta.headCycle);
            const alreadyRetried = headRetriedKeysRef.current.has(meta.batchKey);
            if (shouldScheduleTrajectoryHeadRetry({ matchedHead, alreadyRetried })) {
              // WS `decision` 推送可能略早于 `ai_trajectories` 落库：先记已命中 ID，1.5s 后补拉 1 次。
              for (const item of items) {
                if (typeof item.decisionRecordId === 'number' && item.decisionRecordId > 0) {
                  fetchedTrajectoryIdsRef.current.add(item.decisionRecordId);
                }
              }
              retryHead = meta;
            } else {
              trajectoryBatchKeyRef.current = meta.batchKey;
              for (const id of meta.headIds) {
                fetchedTrajectoryIdsRef.current.add(id);
              }
            }
          } else {
            fetchedTrajectoryIdsRef.current.add(meta.recId);
          }
        } else {
          // abort 或非 404 瞬时错误：不提交 ref，允许后续正常重拉。
          const reason = res.reason;
          if (!(reason instanceof ApiError && reason.status === 404)) {
            all404 = false;
          }
        }
      }

      if (all404 && results.length > 0) {
        trajectoryUnsupportedRef.current = traderId;
        return;
      }

      mergeTrajectoryItems(collected);

      if (retryHead !== null) {
        const pendingHead: Extract<TaskMeta, { kind: 'head' }> = retryHead;
        retryTimer = globalThis.setTimeout(() => {
          retryTimer = null;
          if (ac.signal.aborted || traderIdRef.current !== traderId) return;
          void api
            .aiNativeTrajectories(traderId, {
              limit: FEED_PAGE_SIZE,
              offset: 0,
              signal: ac.signal,
            })
            .then((retryRes) => {
              if (ac.signal.aborted || traderIdRef.current !== traderId) return;
              headRetriedKeysRef.current.add(pendingHead.batchKey);
              trajectoryBatchKeyRef.current = pendingHead.batchKey;
              for (const id of pendingHead.headIds) {
                fetchedTrajectoryIdsRef.current.add(id);
              }
              mergeTrajectoryItems(retryRes.items ?? []);
            })
            .catch(() => {
              // 瞬时失败不标记已提交，等待下次可见列表变化再尝试
            });
        }, AI_NATIVE_HEAD_RETRY_DELAY_MS);
      }
    });

    return () => {
      ac.abort();
      if (retryTimer !== null) {
        globalThis.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
  }, [isNativeMode, traderId, visibleRecordKey]);

  /**
   * 下一页的游标 = **手里最小的 id**，也就是"比我现在有的都更早"。
   *
   * 用"最小 id"而不是"最后一条的 id"，是为了不依赖列表的排序：排序键（周期号）
   * 和游标键（id）是两回事，取最小值就不用担心两者哪天不一致。
   * 被切掉的那条探针行 id 比它更小，所以下一次翻页会把探针行当作新一页的第一条
   * 正常取回来 —— 不重不漏，代价只是每次多取一行。
   *
   * 只统计**服务端给过的行**（已加载的 + 本轮轮询的第一页），不含推送：
   * 推送来的行是"最新的那些"，服务端那一份才是连续的，游标必须锚在连续的那一段上。
   */
  const cursor = useMemo(() => {
    let min: number | null = null;
    for (const record of loaded) if (min === null || record.id < min) min = record.id;
    for (const record of (query.data ?? []).slice(0, FEED_PAGE_SIZE)) {
      if (min === null || record.id < min) min = record.id;
    }
    return min;
  }, [loaded, query.data]);

  /**
   * 还有没有更早的。
   *
   * - 服务端给过一个**不满一页**的下一页（`done`）→ 没有；
   * - 最近一次下一页是满页，或者轮询的第一页是满的（说明下面还有）→ 有；
   * - 第一页本来就不满 21 条 → 没有了，直接显示终点。
   */
  const hasMore = moreState !== 'done' && (deeperFull || (query.data?.length ?? 0) > FEED_PAGE_SIZE);

  /*
   * 要不要显示"正在请求模型"这一条。
   *
   * 三个条件缺一不可：
   *
   * 1. `isRunning` —— 机器人必须真的在跑。停了的机器人还转圈，就是在说一件假的
   *    事实（`LAYOUT.md` §7）。它来自页面传来的 `running`，或者（页面没传时）
   *    store 里最后一次推送的状态。
   * 2. 有在途周期 —— 由 `store` 的 `cycle_start` / `cycle_end` / `decision` 维护。
   * 3. 这一轮的成品**还没到**。正常情况下 store 会在 `decision` / `cycle_end` 时就把
   *    在途标记清掉，所以这里多数时候只是防御：万一标记和记录同时在（比如那一帧
   *    的处理顺序不如预期），宁可少显示一个占位条，也**绝不能**让同一轮出现两个条目。
   */
  const effectiveLiveCycle = liveCycle ?? pendingLiveCycle;
  const showLive =
    isRunning &&
    effectiveLiveCycle !== undefined &&
    !records.some((record) => record.cycleNumber === effectiveLiveCycle.cycleNumber);

  /** 列表（滚动容器与哨兵）有没有挂上去 —— 观察器要在它出现的那一次重新挂。 */
  const listMounted = records.length > 0 || showLive;

  /**
   * 取下一页（更早的 20 条），追加到下面。
   *
   * 游标是"手里最小的 id"，不是偏移量，所以**不会**因为这会儿又跑完了一轮而错位：
   * 新记录的 id 一定更大，永远落在游标之上。
   */
  const loadMore = useCallback(async () => {
    if (moreState === 'loading' || moreState === 'done') return;
    if (cursor === null) {
      // 手里一行都没有 = 没有可翻的页（第一页还没到）。落一个终态而不只是 return：
      // 重试按钮走的是同一条路径，这里若不落终态，用户会停在一个点了没反应的"重试"上。
      setMoreState('done');
      return;
    }

    const requestedFor = traderId;
    moreAbortRef.current?.abort();
    const controller = new AbortController();
    moreAbortRef.current = controller;
    setMoreState('loading');
    setMoreError(null);

    try {
      const page = await api.traderDecisions(requestedFor, {
        limit: FEED_PAGE_LIMIT,
        before: cursor,
        signal: controller.signal,
      });
      // 机器人已经切走（或组件已卸载）：这一页属于上一个列表，直接丢掉。
      if (controller.signal.aborted || traderIdRef.current !== requestedFor) return;

      // 显示前 20 条，最后那条探针留给下一次翻页（它会成为新一页的第一条）。
      setLoaded((prev) => mergeFresh(prev, page.slice(0, FEED_PAGE_SIZE)));
      setDeeperFull(page.length > FEED_PAGE_SIZE);
      // 不满一页 = 已经到最早一轮。那条"多要一条"的探针就是为这一句存在的。
      setMoreState(page.length > FEED_PAGE_SIZE ? 'idle' : 'done');
    } catch (error) {
      if (controller.signal.aborted) return;
      // 失败**必须**看得见并且能重试：静默停下会让操作者以为"历史只有这么多"。
      setMoreError((error as Error).message);
      setMoreState('error');
    }
  }, [cursor, moreState, traderId]);

  /** 观察器回调里用的永远是**最新一次渲染**的 `loadMore`（否则会拿着旧游标再请求一次）。 */
  const loadMoreRef = useRef(loadMore);
  loadMoreRef.current = loadMore;

  /**
   * 滚到列表底部就取下一页。
   *
   * `root` 必须是这个面板**自己的滚动容器**：决策流的滚动条在卡片区里，不在窗口上
   * （见组件顶部"高度"那一节）。用默认的视口当 root，在 `xl` 以下——整页很长、
   * 卡片区被 `max-h` 截断——会提前触发（哨兵在视口里而没在容器底部）甚至永不触发。
   *
   * `rootMargin` 往下放 320px ≈ 提前一屏开始取：滚到最后一条时下一页往往已经
   * 拼在下面了，"正在加载…"不会先闪一下再被内容顶走。
   */
  useEffect(() => {
    /*
     * 只在"还有更早的、而且此刻既没在加载也没出错"时观察：
     * - 加载中不观察：哨兵还在视口里，重新观察会立刻再触发一次，打出重复请求；
     * - 出错后不观察：能失败一次的请求会一直失败，自动重试就变成打不停的循环。
     *   这时改由错误行里的"重试"按钮驱动，用户点一次才发一次。
     */
    if (!hasMore || moreState !== 'idle') return;
    const root = scrollerRef.current;
    const sentinel = sentinelRef.current;
    if (!root || !sentinel) return;

    /*
     * ══════════════════════════════════════════════════════════════════════
     *  ⚠️⚠️ **`root` 不可滚时【不要创建观察器】**（2026-10-17 实测缺陷的保险）
     * ══════════════════════════════════════════════════════════════════════
     *
     * ## 这条保险防的是什么（一次真实发生的 P1）
     *
     * 决策滚动框的高度上限（`max-h-[calc(100dvh-16rem)] xl:max-h-none`）在
     * `9ad1503` 那次改动里被从 `className` 删掉了 —— 于是 `xl` 宽度以下
     * （**含 150% 缩放**，那是本仓库 UI 验收的硬判据档位）这个框的高度
     * 等于**内容高度**（实测 `clientHeight === scrollHeight === 5559`）。
     *
     * 而 `root` 就是它自己 ⇒ 哨兵**永远落在 root 内** ⇒ 观察器一创建就立刻回调
     * ⇒ **用户还没滚动，页面打开就自动取下一页**（实测 `/decisions` 2 次请求：
     * `limit=21` 与 `limit=21&before=29`；`xl` 以上对照只有 1 次）。
     *
     * 这直接违反本文件上面写死的契约：「只有操作者读到最下面时才会触发」。
     *
     * ## 为什么"不可滚 ⇒ 不观察"是对的（而不是把合法行为也堵掉）
     *
     * 只有 `hasMore` 为真才会走到这里，而 `hasMore` 为真意味着服务端**给满了一页**
     * （`FEED_PAGE_SIZE` = 20 条，每条都带提示词与思维链，实测一屏 3–4 张卡）。
     * **满满一页绝不可能装进一个不可滚的框里** —— 所以"箱体不可滚"只有两种可能：
     * ```
     *   ① 高度上限丢了（就是上面那次 P1）→ 此时**不该**自动拉，修上限才是正解
     *   ② 内容真的很少              → 此时 hasMore 为假，根本走不到这里
     * ```
     * 换句话说：这条保险只在"出故障"的那一支上生效，**不改合法路径的分页语义**。
     *
     * ## 它为什么必须存在（而不是"把 max-h 加回去就够了"）
     *
     * `max-h` 是**一条 CSS 约定**，谁都能再删一次（事实上已经删过一次，且删它的
     * 那次提交并不知道自己删了什么）。而这条判断是**结构性的**：
     * 只要箱体不可滚，就没人能"滚到底"，也就不该有"滚到底才加载"。
     * 两条一起才叫修好 —— 上限管"看起来对不对"，这条管"故障时不雪崩"。
     */
    const scrollable = root.scrollHeight > root.clientHeight + 1;
    if (!scrollable) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMoreRef.current();
      },
      { root, rootMargin: '320px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, moreState, traderId, listMounted, records.length]);

  /*
   * 把视口钉住：新周期插到列表**顶部**时不把正在读的内容顶走。
   *
   * 为什么需要它：这个面板每 20 秒轮询一次，机器人每跑完一轮就会在最上面多一条。
   * 操作者正往下翻着看历史时，顶部插进来的那一条会把整列往下推 ——
   * 屏幕上的字会突然跳一下，"我正在看的那一轮"就跑掉了。
   *
   * 做法：拿上一次提交时的**第一条记录**当锚点（`data-record-id` 是它的 DOM 标记），
   * 量出它这次被推下去了多少像素，就把 `scrollTop` 加同样多。锚点于是原地不动，
   * 它下面的一切也就不用动。离开顶部才补偿 —— 停在顶部时新周期本来就该出现在眼前。
   *
   * 浏览器自带的滚动锚定（`overflow-anchor: auto`，默认开着）在做同一件事，
   * 两者**不会叠加**：这里设的 `scrollTop` 正是它算出来的那个值
   * （`scrollTopRef` 由滚动事件维护，读到的是本次提交**之前**的值，加同一个 delta
   * 得到同一个结果）。留着它是因为它对"在途周期那一条变高"这类
   * 不经过本组件提交的位移也有效。
   */
  const geomRef = useRef<{ id: number; top: number } | null>(null);
  const scrollTopRef = useRef(0);

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;

    const anchor = geomRef.current;
    if (anchor && scrollTopRef.current > 4) {
      const node = el.querySelector<HTMLElement>(`[data-record-id="${anchor.id}"]`);
      if (node) {
        const delta = node.offsetTop - anchor.top;
        if (delta > 0) el.scrollTop = scrollTopRef.current + delta;
      }
    }

    // 重新取锚点：第一条**记录**（在途那条不是记录，没有这个标记），
    // 它在下一次提交里依然存在（列表按 id 去重、记录不会消失）。
    const first = el.querySelector<HTMLElement>('[data-record-id]');
    geomRef.current = first ? { id: Number(first.dataset.recordId), top: first.offsetTop } : null;
    scrollTopRef.current = el.scrollTop;
  }, [records]);

  /*
   * 面板头右侧那一行：**动作（立即分析）→ 刷新 → 全部记录**，顺序照参考产品的
   * `⚡立即分析   ↻`（`DECISION-FEED.md` §1）。抽成变量是为了加载态那张面板也用同一份 ——
   * 否则数据一到，这个按钮会先从页面上消失再出现，读起来像功能坏了。
   */
  const [archiveOpen, setArchiveOpen] = useState(false);

  const headerTitle = (
    <span className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-1">
      <span className="shrink-0 whitespace-nowrap">
        {traderMode === 'portfolio_quant'
          ? '调仓日志'
          : traderMode === 'momentum_sniper'
            ? '狙击日志'
            : '最近决策'}
      </span>
      <CycleCountdown nextCycleAt={nextCycleAt} />
      {billing && billing.meteredCycles > 0 && (
        <TokenBillingHeaderBadge
          billing={billing}
          open={billingOpen}
          onToggle={() => setBillingOpen((v) => !v)}
        />
      )}
    </span>
  );

  const headerActions = (
    <span className="flex max-w-full flex-wrap items-center gap-0.5 sm:gap-1">
      {actions}
      {actions && <span aria-hidden className="mx-0.5 hidden h-3.5 w-px shrink-0 bg-base-700/80 2xl:inline-block" />}
      <button
        type="button"
        onClick={() => setArchiveOpen(true)}
        className="inline-flex h-[26px] shrink-0 items-center whitespace-nowrap rounded-[7px] px-1.5 text-xs text-ink-lo transition hover:bg-base-800/80 hover:text-ink-hi [[data-skin='light']_&]:text-ink-mid [[data-skin='light']_&]:hover:text-ink-strong"
        title="打开本机器人全量决策档案（支持按交易动作/币种检索、展开理由与翻阅历史）"
      >
        全部记录
      </button>
      {onToggleFocus !== undefined && (
        <button
          type="button"
          onClick={onToggleFocus}
          aria-label={focusMode ? '退出全屏' : '全屏查看决策流'}
          title={focusMode ? '返回常规视图（图表与账户卡）' : '让决策流占满整页，获得更宽阔的阅读视野'}
          className={cn(
            'inline-flex h-[26px] shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-[7px] text-xs transition',
            focusMode
              ? 'bg-accent/12 px-2 font-medium text-accent hover:bg-accent/20'
              : "w-[26px] text-ink-lo hover:bg-base-800/80 hover:text-ink-hi [[data-skin='light']_&]:text-ink-mid",
          )}
        >
          {focusMode ? (
            <>
              <Minimize2 aria-hidden className="h-3.5 w-3.5 shrink-0" />
              <span>退出全屏</span>
            </>
          ) : (
            <Maximize2 aria-hidden className="h-3.5 w-3.5 shrink-0" />
          )}
        </button>
      )}
    </span>
  );

  /*
   * ⚠️ **加载态只在"还没有过任何数据、也没失败"时显示**（2026-10-17 · 台账 UI-04）。
   * 失败时走下面的错误条 —— 否则一次 500 会被显示成"正在加载"，然后跳到"暂无"。
   */
  if (query.loading && records.length === 0 && !showLive && query.error === null) {
    return (
      // 加载态也占满整栏：否则数据一到位，这一栏会突然从一小条跳成整屏高。
      <Panel
        title={headerTitle}
        padded={false}
        className="flex h-full min-h-0 flex-col"
        bodyClassName="flex min-h-0 flex-1 flex-col p-0"
        actions={headerActions}
      >
        <Spinner3 label="正在加载决策" />
      </Panel>
    );
  }

  /*
   * ── 三态分离：loading / **error（可重试）** / empty（台账 UI-04 / FRD-04）──
   *
   * 原来看的只有 `records.length === 0`，于是**一次读取失败被显示成"暂无决策记录。
   * 每个周期都会…运行一次后这里就会填满"** —— 那是把故障说成"这台还没跑过"，
   * 与本仓库明文禁止的「查不到 ≠ 没有」正相反。翻页路径（`moreState === 'error'`）
   * 早就写对了（失败可见 + 重试），这里只是把同一份纪律接到第一页上。
   */
  const feedError = query.error;

  return (
    <Panel
      padded={false}
      /* 填满右栏：面板 `h-full` + 一个 `min-h-0` 的纵向 flex，卡片区才能拿到
         "剩下的高度"并自己滚动（见组件顶部注释）。 */
      className="flex h-full min-h-0 flex-col"
      bodyClassName="flex min-h-0 flex-1 flex-col p-0"
      title={headerTitle}
      actions={headerActions}
    >
      {feedError !== null && (
        <div className="px-2.5 pt-2.5">
          <ErrorNote>
            {records.length > 0
              ? '最新周期读取失败，下面是上一次成功读到的数据'
              : '决策记录读取失败（这不等于"没有记录"）'}
            ：{feedError}
            <button
              type="button"
              onClick={query.reload}
              className="ml-1 shrink-0 text-accent hover:underline"
            >
              重试
            </button>
          </ErrorNote>
        </div>
      )}
      {billingOpen && billing && (
        <TokenBillingSummaryStrip billing={billing} onClose={() => setBillingOpen(false)} />
      )}
      <div
        /*
         * `ref` + `onScroll` 是**分页与滚动位置**要的两样东西：
         * 前者给 `IntersectionObserver` 当 `root`（哨兵必须在容器里比较，不能和窗口比），
         * 也给那个把视口钉住的 `useLayoutEffect` 当测量对象；
         * 后者维护"提交前"的 `scrollTop`（滚动不触发 React 重渲染，只能自己记）。
         */
        ref={scrollerRef}
        onScroll={(event) => {
          scrollTopRef.current = event.currentTarget.scrollTop;
        }}
        className={cn(
          'min-h-0 space-y-4 overflow-y-auto p-3',
          'max-h-[max(260px,calc(100dvh-16rem))] flex-1 xl:max-h-none',
        )}
      >
        {showLive && effectiveLiveCycle && (
          <LiveCycleBlock key={effectiveLiveCycle.cycleNumber} live={effectiveLiveCycle} />
        )}

        {records.length === 0 && !showLive && feedError === null ? (
          <Empty
            message="暂无决策记录。"
            hint="每个周期都会连同完整提示词与原始响应一起持久化 — 运行一次后这里就会填满。"
          />
        ) : (
          <>
            {runs.map((run, runIndex) => (
              <div key={run.record.id}>
                <FeedErrorBoundary>
                  <CycleBlock
                    record={run.record}
                    symbols={symbolsQuery.data ?? []}
                    pricing={tokenPricing}
                    isLatest={runIndex === 0}
                    onSelectSymbol={onSelectSymbol}
                    trajectory={
                      isNativeMode
                        ? (trajectoriesByRecord[run.record.id] ??
                          trajectoriesByCycle[run.record.cycleNumber] ??
                          null)
                        : null
                    }
                  />
                  {run.repeats.length > 0 && <RepeatedCycles repeats={run.repeats} />}
                </FeedErrorBoundary>
              </div>
            ))}

            <div ref={sentinelRef} aria-hidden className="h-px w-full" />

            {moreState === 'loading' && (
              <p
                role="status"
                className="flex items-center justify-center gap-1.5 pt-1 text-xs text-ink-faint"
              >
                <LoaderCircle aria-hidden className="h-3.5 w-3.5 animate-spin" />
                正在加载更早的周期…
              </p>
            )}

            {moreState === 'error' && (
              <p role="alert" className="pt-1 text-center text-xs text-down">
                加载更早的周期失败{moreError ? `：${moreError}` : ''}
                <button
                  type="button"
                  onClick={() => void loadMore()}
                  className="ml-1 text-accent hover:underline"
                >
                  重试
                </button>
              </p>
            )}

            {records.length > 0 && !hasMore && (
              <p className="pt-1 text-center text-xs text-ink-faint">已到最早一轮</p>
            )}
          </>
        )}
      </div>
      <DecisionArchiveModal
        traderId={traderId}
        open={archiveOpen}
        pricing={tokenPricing}
        onClose={() => setArchiveOpen(false)}
      />
    </Panel>
  );
}

