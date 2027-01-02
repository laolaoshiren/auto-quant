/**
 * 下一轮决策什么时候跑。
 *
 * ## 为什么单独一个纯函数
 *
 * 这个数直接喂给 `setTimeout`。算错的两种方式都不报错、只是**行为诡异**：
 *
 *   · `NaN` / 负数 → `setTimeout` 当成 0 → **立刻重跑**，机器人疯狂空转；
 *   · 忘了"失败时的例外" → 上游抖动几分钟，**代价是一整个周期**。
 *
 * 抽出来之后，这两种都能被穷举测试（§5.4：导出的纯函数优先于需要打桩的对象）。
 */

/**
 * 模型调用失败后的重试间隔（5 分钟）。
 *
 * ⚠️ **这不是"退避"。** 退避是"失败了就慢下来"，会让一次抖动之后更久才恢复；
 * 这里是相反的取向：**把它当成"上游几分钟就会回来"，早一点再问一次。**
 *
 * 实测依据（2026-10-01）：上游偶发 5xx 让 `#1775`、`#1776` 连续两轮失败
 * （同轮内的 2 次重试都撞上同一段窗口），而 `#1777` 在下一轮就成功了 ——
 * **上游恢复得很快，而系统让它等满了 30 分钟。**
 */
export const FAILED_CYCLE_RETRY_MS = 5 * 60_000;

/**
 * 模型自己要求的"下次什么时候再看"的允许范围（分钟）。
 *
 * ## 为什么这是本轮（2026-10-02）最重要的改动
 *
 * 用户的原话：
 *
 *   「不是系统喂给 AI 什么，AI 就只能**定时定点**的去做，这不是智能，
 *     也不是 AI，这是传统机器人了。」
 *   「会像真人一样，**决定何时做什么事情**。」
 *
 * 在那之前，机器人只有一个节拍：数据库里的 `cycleIntervalMinutes`（30 分钟）。
 * 它可以在 30 分钟里等一个正在形成的突破，也可以在市场死水时被无意义地叫醒十几次 ——
 * **而"什么时候值得再看一眼"这件事，恰恰是交易判断本身的一部分。**
 *
 * 真人交易员不会这样工作：他盯着一个刚放量突破的标的时会每几分钟看一眼，
 * 而在周末横盘时会去干别的。
 *
 * ## 边界为什么是 1–120
 *
 * · **下限 1**：低于一分钟会让"盯着"退化成空转，而那会烧掉 token 与上游配额；
 * · **上限 120**：允许它说"这行情没意思，两小时后再说"，**但不允许它彻底睡过去**。
 *   一个能把自己设成"明天再看"的机器人，会在真正的机会出现时缺席 ——
 *   而"错过机会"和"乱开仓"是同一量级的失败。
 */
export const MIN_NEXT_CHECK_MINUTES = 1;
export const MAX_NEXT_CHECK_MINUTES = 120;

/**
 * 智能托管 2.0 动态看盘间隔范围（3–15 分钟）。
 *
 * 原则：默认 15m 对齐 15m K 线收盘；模型仅在临近突破口/有挂单/持仓贴近关键位时可主动提速到
 * 3–10m，但不允许拉长超过 15m（防震荡期一觉睡过 30m 错过突发起爆行情）。
 */
export const MANAGED_MIN_NEXT_CHECK_MINUTES = 3;
export const MANAGED_MAX_NEXT_CHECK_MINUTES = 15;

/** 纯量化模式对齐 K 线收盘后的固定缓冲（+3 秒，确保交易所已完成该根 K 线收盘归档）。 */
export const QUANT_BAR_CLOSE_OFFSET_MS = 3_000;

/** 纯量化整点对齐的最小间隔下限（10 秒），避免定时器微抖早触发几毫秒导致同一根 K 线连跑两轮。 */
export const QUANT_MIN_ALIGNED_GAP_MS = 10_000;

/** 量化组合多实例确定性错峰槽数与单槽步长（`(traderId % 8) * 2000ms` → 0..14s）。 */
export const PORTFOLIO_QUANT_STAGGER_SLOTS = 8;
export const PORTFOLIO_QUANT_STAGGER_STEP_MS = 2_000;

/** 永续合约 8h 资金费整点结算周期（00:00 / 08:00 / 16:00 UTC）与整点避峰额外偏置（+20s）。 */
export const FUNDING_SETTLEMENT_INTERVAL_MS = 8 * 3_600_000;
export const FUNDING_SETTLEMENT_BAR_EXTRA_OFFSET_MS = 20_000;

/** 资金费结算冲击黑窗前后边界（`[T-15s, T+20s]`，全窗最大等待 `PRE + POST = 35s`）。 */
export const FUNDING_BLACKOUT_PRE_MS = 15_000;
export const FUNDING_BLACKOUT_POST_MS = 20_000;
export const FUNDING_BLACKOUT_MAX_DELAY_MS = FUNDING_BLACKOUT_PRE_MS + FUNDING_BLACKOUT_POST_MS;

/** 量化组合（ADR-0012 §2.4/§5）24h 主调仓槽固定 UTC 锚点小时（UTC 04:00）。 */
export const PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR = 4;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/**
 * 计算 `portfolio_quant` 多实例确定性错峰偏移（`(traderId % 8) * 2000ms`，范围 `0..14_000ms`）。
 * 防止多台组合机器人在同一 4h K 线收盘整点齐射引发 REST/WS 突发尖峰。
 */
export function portfolioQuantStaggerOffsetMs(traderId?: number | null): number {
  if (typeof traderId !== 'number' || !Number.isFinite(traderId)) return 0;
  const intId = Math.trunc(traderId);
  const bucket =
    ((intId % PORTFOLIO_QUANT_STAGGER_SLOTS) + PORTFOLIO_QUANT_STAGGER_SLOTS) %
    PORTFOLIO_QUANT_STAGGER_SLOTS;
  return bucket * PORTFOLIO_QUANT_STAGGER_STEP_MS;
}

/** 判定给定 UTC 整点时间戳是否落在 `00:00 / 08:00 / 16:00 UTC` 资金费结算整点。 */
export function isFundingSettlementUtcMs(timestampMs: number): boolean {
  if (!Number.isFinite(timestampMs)) return false;
  const mod =
    ((timestampMs % FUNDING_SETTLEMENT_INTERVAL_MS) + FUNDING_SETTLEMENT_INTERVAL_MS) %
    FUNDING_SETTLEMENT_INTERVAL_MS;
  return mod === 0;
}

/** 若 `barCloseMs` 为 `00:00 / 08:00 / 16:00 UTC` 资金费结算整点，返回额外 `+20s` 避峰偏置，否则返回 `0`。 */
export function fundingSettlementExtraOffsetMs(barCloseMs: number): number {
  return isFundingSettlementUtcMs(barCloseMs) ? FUNDING_SETTLEMENT_BAR_EXTRA_OFFSET_MS : 0;
}

/**
 * 计算 `portfolio_quant` 在指定 K 线收盘整点 `barCloseMs` 的总启动偏移：
 * `baseOffsetMs (+3s) + 资金费整点偏置 (+20s @ 00/08/16 UTC) + (traderId % 8) * 2000ms`。
 */
export function portfolioQuantBarCloseOffsetMs(
  barCloseMs: number,
  traderId?: number | null,
  baseOffsetMs = QUANT_BAR_CLOSE_OFFSET_MS,
): number {
  const safeBase =
    Number.isFinite(baseOffsetMs) && baseOffsetMs >= 0 ? baseOffsetMs : QUANT_BAR_CLOSE_OFFSET_MS;
  return (
    safeBase +
    fundingSettlementExtraOffsetMs(barCloseMs) +
    portfolioQuantStaggerOffsetMs(traderId)
  );
}

/**
 * 计算 `portfolio_quant` 对齐下一根周期 K 线收盘的等待毫秒数：
 * - 非资金费整点（如 `04:00 / 12:00 / 20:00 UTC`）：`barClose + 3s + (traderId % 8) * 2s`；
 * - 资金费整点（`00:00 / 08:00 / 16:00 UTC`）：`barClose + 3s + 20s + (traderId % 8) * 2s`；
 * - 同棒早触发微抖防双发推进到下一棒时，按下一棒自身是否为资金费整点独立重算偏置，杜绝错把 `+20s` 带入非资金费整点。
 */
export function alignPortfolioQuantDelayToBarCloseMs(
  nowMs: number,
  intervalMinutes: number,
  options?: {
    traderId?: number | null;
    baseOffsetMs?: number;
    lastCycleAtMs?: number | null;
  },
): number {
  const safeMinutes =
    Number.isFinite(intervalMinutes) && intervalMinutes >= 1 ? Math.round(intervalMinutes) : 1;
  const intervalMs = safeMinutes * 60_000;
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const baseOffsetMs = options?.baseOffsetMs ?? QUANT_BAR_CLOSE_OFFSET_MS;
  const traderId = options?.traderId;
  const lastCycleAtMs = options?.lastCycleAtMs;

  const barClose0 = Math.floor(safeNow / intervalMs) * intervalMs;
  const target0 = barClose0 + portfolioQuantBarCloseOffsetMs(barClose0, traderId, baseOffsetMs);

  let targetBarClose = barClose0;
  let target = target0;
  if (target <= safeNow) {
    targetBarClose = barClose0 + intervalMs;
    target =
      targetBarClose + portfolioQuantBarCloseOffsetMs(targetBarClose, traderId, baseOffsetMs);
  }

  if (target - safeNow < QUANT_MIN_ALIGNED_GAP_MS) {
    const hasExplicitLast = lastCycleAtMs !== undefined;
    const isUnrunUpcomingBar = hasExplicitLast
      ? lastCycleAtMs === null ||
        (Number.isFinite(lastCycleAtMs) &&
          lastCycleAtMs < targetBarClose &&
          target - lastCycleAtMs >= QUANT_MIN_ALIGNED_GAP_MS)
      : safeNow < targetBarClose && target - safeNow >= 1_000;

    if (!isUnrunUpcomingBar) {
      targetBarClose += intervalMs;
      target =
        targetBarClose + portfolioQuantBarCloseOffsetMs(targetBarClose, traderId, baseOffsetMs);
    }
  }

  return Math.max(1, target - safeNow);
}

function normalizeAnchorUtcHour(anchorUtcHour?: number): number {
  if (typeof anchorUtcHour !== 'number' || !Number.isFinite(anchorUtcHour)) {
    return PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR;
  }
  const intHour = Math.trunc(anchorUtcHour);
  return ((intHour % 24) + 24) % 24;
}

/**
 * 计算 `nowMs` 所属的 24h 主调仓槽位起始 UTC 时间戳（默认锚定 `UTC 04:00:00.000Z`，零漂移纯函数）。
 *
 * 例（`anchorUtcHour = 4`, `earlyToleranceMs = 0`）：
 * - `2027-01-02T03:59:59Z` → `2027-01-01T04:00:00.000Z`；
 * - `2027-01-02T04:00:00Z` → `2027-01-02T04:00:00.000Z`；
 * - `2027-01-02T20:00:05Z` → `2027-01-02T04:00:00.000Z`。
 */
export function currentPrimaryRebalanceSlotMs(
  nowMs: number,
  anchorUtcHour = PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR,
  earlyToleranceMs = 0,
): number {
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const safeTolerance =
    Number.isFinite(earlyToleranceMs) && earlyToleranceMs > 0
      ? Math.min(MS_PER_HOUR, earlyToleranceMs)
      : 0;
  const anchorOffsetMs = normalizeAnchorUtcHour(anchorUtcHour) * MS_PER_HOUR;
  const slotIndex = Math.floor((safeNow + safeTolerance - anchorOffsetMs) / MS_PER_DAY);
  return slotIndex * MS_PER_DAY + anchorOffsetMs;
}

/**
 * 计算严格晚于 `nowMs` 的下一个 24h 主调仓槽位 UTC 时间戳（默认 `UTC 04:00:00.000Z`）。
 */
export function nextPrimaryRebalanceSlotMs(
  nowMs: number,
  anchorUtcHour = PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR,
  earlyToleranceMs = 0,
): number {
  return currentPrimaryRebalanceSlotMs(nowMs, anchorUtcHour, earlyToleranceMs) + MS_PER_DAY;
}

export interface PrimaryRebalanceSlotEvaluation {
  /** 当前所处的 24h 主调仓槽位 UTC 时间戳（`YYYY-MM-DDT04:00:00.000Z`）。 */
  currentSlotMs: number;
  /** 下一个 24h 主调仓槽位 UTC 时间戳（`currentSlotMs + 24h`）。 */
  nextSlotMs: number;
  /** 本槽位是否需要执行主调仓。 */
  due: boolean;
  /** 判定原因：`initial`（首次建仓）、`slot_due`（跨过新槽位或本槽失败补齐）、`already_completed`（本槽已完成）。 */
  reason: 'initial' | 'slot_due' | 'already_completed';
}

/**
 * 零漂移、无竞态评估单个 24h 主调仓槽是否到期：
 * - `lastRebalanceMs <= 0` → `due = true`（`initial`）；
 * - `lastRebalanceMs < currentSlotMs - safeTolerance` → `due = true`（`slot_due`）：
 *   即使某日 `04:00` 失败在 `04:05` 或 `08:00` 补齐，次日 `04:00` 仍精确归位，绝不永久漂移；
 * - 否则 → `due = false`（`already_completed`），且在带 `earlyToleranceMs` 早触发落盘后也不会于 `08:00` 重跑。
 */
export function evaluatePrimaryRebalanceSlot(input: {
  nowMs: number;
  lastRebalanceMs: number;
  anchorUtcHour?: number;
  earlyToleranceMs?: number;
}): PrimaryRebalanceSlotEvaluation {
  const safeTolerance =
    typeof input.earlyToleranceMs === 'number' &&
    Number.isFinite(input.earlyToleranceMs) &&
    input.earlyToleranceMs > 0
      ? Math.min(MS_PER_HOUR, input.earlyToleranceMs)
      : 0;
  const currentSlotMs = currentPrimaryRebalanceSlotMs(
    input.nowMs,
    input.anchorUtcHour,
    safeTolerance,
  );
  const nextSlotMs = currentSlotMs + MS_PER_DAY;
  const lastMs =
    typeof input.lastRebalanceMs === 'number' && Number.isFinite(input.lastRebalanceMs)
      ? input.lastRebalanceMs
      : 0;

  if (lastMs <= 0) {
    return { currentSlotMs, nextSlotMs, due: true, reason: 'initial' };
  }
  if (lastMs < currentSlotMs - safeTolerance) {
    return { currentSlotMs, nextSlotMs, due: true, reason: 'slot_due' };
  }
  return { currentSlotMs, nextSlotMs, due: false, reason: 'already_completed' };
}

export interface FourSleevePhaseLockResult {
  /** 当前 24h 主调仓槽位 UTC 时间戳（`UTC 04:00`）。 */
  currentSlotMs: number;
  /** 下一个 24h 主调仓槽位 UTC 时间戳（`currentSlotMs + 24h`）。 */
  nextSlotMs: number;
  needTrend: boolean;
  needCarry: boolean;
  needCsmom: boolean;
  needFlowAttn: boolean;
  /** 任一已启用引擎在本槽尚未完成调仓。 */
  anyDue: boolean;
  /** 部分已启用引擎已完成本槽、另有部分未完成（单引擎异常或存量错相），需在同槽内补齐并恢复四引擎同相。 */
  desynced: boolean;
}

/**
 * 评估量化组合四引擎在 `UTC 04:00` 主调仓槽上的同相锁状态（纯函数）：
 * - 所有已启用引擎共享同一 `currentSlotMs` / `nextSlotMs`，彻底消除跨引擎永久相位漂移；
 * - 若单引擎在本槽失败未更新 `last*RebalanceMs`，短退避重试时精准补齐缺失引擎并在次日 `UTC 04:00` 四引擎齐步触发。
 */
export function evaluateFourSleevePhaseLock(input: {
  nowMs: number;
  lastTrendRebalanceMs: number;
  lastCarryRebalanceMs: number;
  lastCsmomRebalanceMs: number;
  lastFlowAttnRebalanceMs: number;
  csmomEnabled?: boolean;
  flowAttnEnabled?: boolean;
  anchorUtcHour?: number;
  earlyToleranceMs?: number;
}): FourSleevePhaseLockResult {
  const trendEval = evaluatePrimaryRebalanceSlot({
    nowMs: input.nowMs,
    lastRebalanceMs: input.lastTrendRebalanceMs,
    anchorUtcHour: input.anchorUtcHour,
    earlyToleranceMs: input.earlyToleranceMs,
  });
  const carryEval = evaluatePrimaryRebalanceSlot({
    nowMs: input.nowMs,
    lastRebalanceMs: input.lastCarryRebalanceMs,
    anchorUtcHour: input.anchorUtcHour,
    earlyToleranceMs: input.earlyToleranceMs,
  });
  const csmomEnabled = input.csmomEnabled !== false;
  const flowAttnEnabled = input.flowAttnEnabled !== false;
  const csmomEval = csmomEnabled
    ? evaluatePrimaryRebalanceSlot({
        nowMs: input.nowMs,
        lastRebalanceMs: input.lastCsmomRebalanceMs,
        anchorUtcHour: input.anchorUtcHour,
        earlyToleranceMs: input.earlyToleranceMs,
      })
    : null;
  const flowAttnEval = flowAttnEnabled
    ? evaluatePrimaryRebalanceSlot({
        nowMs: input.nowMs,
        lastRebalanceMs: input.lastFlowAttnRebalanceMs,
        anchorUtcHour: input.anchorUtcHour,
        earlyToleranceMs: input.earlyToleranceMs,
      })
    : null;

  const enabledDueFlags = [
    trendEval.due,
    carryEval.due,
    ...(csmomEval ? [csmomEval.due] : []),
    ...(flowAttnEval ? [flowAttnEval.due] : []),
  ];
  const anyDue = enabledDueFlags.some(Boolean);
  const allDue = enabledDueFlags.every(Boolean);

  return {
    currentSlotMs: trendEval.currentSlotMs,
    nextSlotMs: trendEval.nextSlotMs,
    needTrend: trendEval.due,
    needCarry: carryEval.due,
    needCsmom: csmomEval ? csmomEval.due : false,
    needFlowAttn: flowAttnEval ? flowAttnEval.due : false,
    anyDue,
    desynced: anyDue && !allDue,
  };
}

/**
 * 计算纯量化模式对齐下一根周期 K 线收盘（+offsetMs）所需的等待毫秒数。
 *
 * 例：15m 周期在 `20:11:00` 调用 → 对齐到 `20:15:03`（等待 4m03s）；
 *     在 `20:15:03.005` 刚跑完（耗时 1ms）调用 → 对齐到 `20:30:03`（等待 14m59.995s）；
 *     若定时器早触发 20ms 在 `20:15:02.980` 跑完 → 距 `20:15:03` 不足 10 秒，自动顺延至 `20:30:03` 杜绝双发；
 *     若重启/启动于 `12:14:55`（或 `lastCycleAtMs` 属于上一根 K 线）→ 下一根未跑的 `12:15:03` 即使距今不足 10 秒也精准对齐到 `12:15:03`，绝不白跳过一整根 15m K 线。
 */
export function alignDelayToBarCloseMs(
  nowMs: number,
  intervalMinutes: number,
  offsetMs = QUANT_BAR_CLOSE_OFFSET_MS,
  lastCycleAtMs?: number | null,
): number {
  const safeMinutes = Number.isFinite(intervalMinutes) && intervalMinutes >= 1 ? Math.round(intervalMinutes) : 1;
  const intervalMs = safeMinutes * 60_000;
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const safeOffset = Number.isFinite(offsetMs) && offsetMs >= 0 ? offsetMs : QUANT_BAR_CLOSE_OFFSET_MS;
  const baseBoundary = Math.floor(safeNow / intervalMs) * intervalMs + safeOffset;
  let target = baseBoundary > safeNow ? baseBoundary : baseBoundary + intervalMs;
  const targetBarClose = target - safeOffset;

  if (target - safeNow < QUANT_MIN_ALIGNED_GAP_MS) {
    // 区分「上一根 K 线遗留的重启/未跑新棒」与「同一根 K 线早触发微抖双发」：
    //   1) 明确提供 lastCycleAtMs === null（从未跑过）或 lastCycleAtMs 落在上一根 K 线（< targetBarClose 且距 target ≥ 10s）→ 本棒未跑，直接对齐 target；
    //   2) 未提供 lastCycleAtMs 但 safeNow 仍严格在收盘时刻之前（如 12:14:55 < 12:15:00 且距 target ≥ 1s）→ 新棒尚未收盘，绝非同棒早触发，对齐 target；
    //   3) 其余情况（如 12:15:02.980 位于 [12:15:00, 12:15:03) 抖动窗且本棒已跑或未知）→ 顺延至下一周期杜绝双发。
    const hasExplicitLast = lastCycleAtMs !== undefined;
    const isUnrunUpcomingBar = hasExplicitLast
      ? lastCycleAtMs === null ||
        (Number.isFinite(lastCycleAtMs) &&
          lastCycleAtMs < targetBarClose &&
          target - lastCycleAtMs >= QUANT_MIN_ALIGNED_GAP_MS)
      : safeNow < targetBarClose && target - safeNow >= 1_000;

    if (!isUnrunUpcomingBar) {
      target += intervalMs;
    }
  }
  return Math.max(1, target - safeNow);
}

export interface NextCheckBounds {
  minMinutes?: number;
  maxMinutes?: number;
}

/**
 * 把模型给的"下一次看盘"钳进允许范围。
 *
 * 返回 `undefined` 表示"它没提这个要求"，调用方应当退回配置的周期 ——
 * 这与"它说了 1 分钟"是**不同的意图**，不能混为一谈。
 */
export function clampNextCheckMinutes(raw: unknown, bounds?: NextCheckBounds): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const min = bounds?.minMinutes ?? MIN_NEXT_CHECK_MINUTES;
  const max = bounds?.maxMinutes ?? MAX_NEXT_CHECK_MINUTES;
  return Math.min(max, Math.max(min, raw));
}

/**
 * 返回指定模式下模型动态 `next_check_in_minutes` 的钳制边界。
 */
export function nextCheckBoundsForMode(mode?: string): NextCheckBounds {
  if (mode === 'ai_managed') {
    return {
      minMinutes: MANAGED_MIN_NEXT_CHECK_MINUTES,
      maxMinutes: MANAGED_MAX_NEXT_CHECK_MINUTES,
    };
  }
  return {
    minMinutes: MIN_NEXT_CHECK_MINUTES,
    maxMinutes: MAX_NEXT_CHECK_MINUTES,
  };
}

/**
 * 计算下一次 `tick` 的延迟。
 *
 * @param failed  本轮决策是否失败（模型调用/交易所/行情任一步抛错）
 * @param cycleIntervalMinutes 数据库里当前的周期长度（AI 可以自己改）
 * @param requestedMinutes 模型这一轮自己要求的间隔（`next_check_in_minutes`）
 * @param mode 机器人模式（`ai_managed` 模式下动态间隔上限封顶 15 分钟、下限 3 分钟）
 *
 * 规则：
 *   · **模型说了就听它的**（常规模式钳进 1–120，`ai_managed` 钳进 3–15）；
 *   · 没说就按配置的周期；
 *   · **失败轮次取"5 分钟"与目标的较小者** —— 让它永远不把"提前"变成"推后"。
 */
export function nextCycleDelayMs(input: {
  failed: boolean;
  cycleIntervalMinutes: number;
  requestedMinutes?: number;
  mode?: string;
  /** 可选机器人 ID，用于 `portfolio_quant` 多实例确定性错峰（`(traderId % 8) * 2000ms`）。 */
  traderId?: number | null;
  /** 可选当前时间戳（毫秒），纯量化对齐 K 线收盘时刻时使用（便于确定性单测注入）。 */
  nowMs?: number;
  /** 可选上一轮执行时间戳（毫秒），用于区分重启未跑新棒与同棒早触发抖动双发。 */
  lastCycleAtMs?: number | null;
}): number {
  /*
   * 下限 1 分钟，且**必须先挡住 `NaN`**：
   * `Math.max(1, NaN)` 的结果是 `NaN`（不是 1），而 `setTimeout(cb, NaN)`
   * 会被当成 0 → **立刻重跑，机器人疯狂空转**。
   *
   * 调用点原来在 `try` 里做过 `Number.isFinite` 检查，抽成纯函数之后那层保护
   * 必须自己带上 —— 这条是**单元测试抓出来的**（第一版就是这么写的）。
   */
  const configured = input.cycleIntervalMinutes;
  const configuredMinutes = Number.isFinite(configured) && configured > 1 ? configured : 1;
  const requested = clampNextCheckMinutes(input.requestedMinutes, nextCheckBoundsForMode(input.mode));
  const targetMinutes = requested ?? configuredMinutes;
  const normalMs =
    input.mode === 'portfolio_quant'
      ? alignPortfolioQuantDelayToBarCloseMs(input.nowMs ?? Date.now(), targetMinutes, {
          traderId: input.traderId,
          lastCycleAtMs: input.lastCycleAtMs,
        })
      : input.mode === 'quant' || input.mode === 'momentum_sniper'
        ? alignDelayToBarCloseMs(
            input.nowMs ?? Date.now(),
            targetMinutes,
            QUANT_BAR_CLOSE_OFFSET_MS,
            input.lastCycleAtMs,
          )
        : targetMinutes * 60_000;
  if (!input.failed) return normalMs;
  return Math.min(FAILED_CYCLE_RETRY_MS, normalMs);
}
