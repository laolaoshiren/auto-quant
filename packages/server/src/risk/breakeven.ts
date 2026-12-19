/**
 * 保本止损：浮盈够多时把止损移到开仓价。
 *
 * ## 为什么单独一个纯函数
 *
 * 这段判断有两个容易写错的地方，而**两个都会让一笔赚到钱的单变成亏损单**：
 *
 * 1. **方向**：只做多时"移到开仓价"是抬高止损；做空时是压低。搞反了会在
 *    盈利时把止损设到**亏损侧**，等于主动拉近爆仓距离。
 * 2. **单向棘轮**：止损只能往有利方向移，**永不回退**。允许回退的话，
 *    价格回落时止损会跟着退回原地 —— 那等于没有保本，而且是最难发现的那种
 *    "看起来在工作、其实没生效"。
 *
 * 所以做成纯函数（§5.4）：没有数据库、没有网络、没有时钟，
 * 这两个方向都能被穷举测试。
 *
 * ## 与回撤守卫的分工
 *
 * `shouldCloseForDrawdown()` 是**平仓**：浮盈回吐太多就落袋。
 * 这里是**移止损**：不给利润设上限，只保证这笔不再变成亏损。
 *
 * **两者不冲突，而且是互补的**：移止损负责"锁住不亏"，回撤守卫负责"别贪"。
 * 用户干净室实现里的 `breakeven_trigger` 就是前者 —— 而本系统实测的问题
 * （平均持仓 4.6 分钟、手续费占毛盈亏 38%、赚到钱的单又变回亏损单）
 * 恰好是只有后者、没有前者时会出的病。
 */

import {
  inferManagedRiskProfile,
  MANAGED_RISK_PROFILES,
  type ManagedRiskProfileId,
  type StrategyConfig,
} from '@aq/shared';

export interface ManagedBreakevenParams {
  profileId: ManagedRiskProfileId;
  breakevenTriggerR: number;
  minBreakevenPriceMovePct: number;
  maxBreakevenPriceMovePct: number;
  breakevenFeeBufferPct: number;
  /** 移至保本/锁利位后距现价至少保留的 15m ATR 呼吸空间倍数（与风控 adjust_protection 分层对齐：进取 1.0×ATR，稳健/平衡 1.2×ATR）。 */
  minBreakevenBreathingAtr: number;
  profitLockTriggerR: number;
  profitLockFloorR: number;
  trailTriggerR: number;
  trailAtrMultiplier: number;
  trailFloorPct: number;
}

/**
 * 智能托管 2.0：根据当前策略配置的风险档位解析三段式保护参数（保本 → 阶梯锁利 → 自适应宽追踪）。
 * 经 4 切分跨宇宙 OOS 验证（见 ADR-0006），标的微结构噪声不随风险偏好缩小：
 * 三档（`conservative` / `balanced` / `aggressive`）统一采用右尾凸性宽呼吸基线
 * **+1.5R 保本 / +1.80R 锁 +0.60R / +2.5R 启追 / max(2.5×ATR15m, 3.5%)**，
 * 避免过紧 1.0R/1.25R 保本扼杀加密波段赢家；风险分层由单笔风险%、杠杆上限、保证金上限与熔断线承载。
 */
export function resolveManagedBreakevenParams(
  config?: StrategyConfig | null,
  configuredTrailPercent = 0,
): ManagedBreakevenParams {
  const profileId = inferManagedRiskProfile(config);
  const spec = MANAGED_RISK_PROFILES[profileId];
  const safeConfigured =
    Number.isFinite(configuredTrailPercent) && configuredTrailPercent > 0
      ? configuredTrailPercent
      : 0;
  return {
    profileId,
    breakevenTriggerR: spec.breakevenTriggerR,
    minBreakevenPriceMovePct: 1.5,
    maxBreakevenPriceMovePct: spec.maxBreakevenPriceMovePct,
    breakevenFeeBufferPct: 0.12,
    minBreakevenBreathingAtr: profileId === 'aggressive' ? 1.0 : 1.2,
    profitLockTriggerR: 1.8,
    profitLockFloorR: 0.6,
    trailTriggerR: spec.trailingStartR,
    trailAtrMultiplier: spec.trailingAtrMultiple,
    trailFloorPct: Math.max(spec.trailingFloorPct, safeConfigured),
  };
}

export interface BreakevenInput {
  side: 'long' | 'short';
  /** 开仓价。止损将移到这里。 */
  entryPrice: number;
  /** 当前止损价。`null` 表示没有止损（那本身就违反 §2.6，调用方应另行处理）。 */
  currentStop: number | null;
  /** 当前标记价。 */
  markPrice: number;
  /** 交易所口径的未实现盈亏百分比（已含杠杆）。 */
  unrealizedPnlPercent: number;
  /** 触发阈值（百分比）。**0 表示关闭这条规则**（与 `maxDailyLossPercent` 等字段同一约定）。 */
  triggerPercent: number;
  /**
   * **追踪距离**（百分比，按价格算）。达到阈值后，止损跟到"当前价往回退这么多"。
   *
   * ## 为什么需要它（实测的代价）
   *
   * 原来这里只会把止损移到**开仓价**（保本）。那保护的是"不亏"，**锁不住任何利润** ——
   * 而实测 12 笔"保本离场"的账面是这样的：
   *
   *     峰值浮盈合计 52.3%  →  最终落袋 38.2%     回吐 14.1 个百分点（27%）
   *     #113 NEARUSDT  峰值 5.81% → 最终 2.40%（回吐 3.41%）
   *     #132 XRPUSDT   峰值 6.44% → 最终 3.63%（回吐 2.81%）
   *
   * 而同期**唯一一笔真正止盈的单赚了 +0.7204**，比 21 笔止损加起来（+0.2087）还多 ——
   * 用户的原话是「**这不是白玩吗**」。
   *
   * 根因：止损停在成本价，**峰值 6% 的仓位中间那 6% 全是敞口**。
   *
   * ## 怎么实现的（不需要额外记峰值）
   *
   * 每轮算 `价格 × (1 ∓ 距离)`，再与**现有止损取更有利的那个**：
   * 价格涨 → 这个候选值跟着涨 → 止损上移；价格回落 → 候选值回落，
   * 但 `max` 让它**停在已经达到的最有利位置**。**棘轮是取 max 的自然结果**，
   * 所以不必存峰值价，也就不存在"峰值记丢了"这一类状态错误。
   *
   * `0` 表示不追踪 —— 即**退回原来的纯保本行为**（移到开仓价），保持向后兼容。
   */
  trailPercent: number;
  /**
   * 追踪止损的最小改善步长（百分比，默认 `0.15` = 0.15%）。
   *
   * 仅在当前止损已处于保本或盈利侧（`!stillAtRisk`）后的增量追踪阶段生效：
   * 防止 30 秒监控因为 0.01% 的微小价格抖动就频繁撤换实盘 STOP_MARKET 保护单，
   * 既避免产生无意义的保护空窗，也避免消耗交易所下单限额。
   * 从亏损侧首次移至保本时不受此限制。设为 `0` 可关闭防抖。
   */
  minStepPercent?: number;
  /**
   * 智能托管 2.0（R 倍数 + ATR 自适应）扩展参数（可选；未传时保持原有 ROE% 口径 100% 向后兼容）：
   * - `breakevenTriggerR`：触发保本所需的最小 R 倍数（如 `1.0` = 达到 1.0R 后才保本）；
   * - `minBreakevenPriceMovePct`：触发保本所需的最小价格顺向幅度（如 `1.5` = 至少走出 1.5%）；
   * - `breakevenFeeBufferPct`：保本位向盈利侧偏移的手续费缓冲（如 `0.12` ≈ 1.2× 往返吃单费）；
   * - `trailTriggerR`：启动追踪止损所需的最小 R 倍数（如 `1.5` = 1.5R 之前仅锁保本、不紧跟追踪）；
   * - `initialStopLoss`：开仓初始止损价（用于计算 1R 风险距离 `|entryPrice - initialStopLoss|`）；
   * - `atr15mPct`：当前 15m ATR%（如 `3.0` = 3%），配合 `trailAtrMultiplier` 计算自适应追踪距。
   */
  breakevenTriggerR?: number;
  minBreakevenPriceMovePct?: number;
  /** 可选 Stage 1 保本移损绝对价格涨幅兜底（%）：即使初始止损较宽未满 `breakevenTriggerR`，走出此幅度也解锁保本（仍受 `minBreakevenBreathingAtr` 呼吸护栏保护）。 */
  maxBreakevenPriceMovePct?: number;
  breakevenFeeBufferPct?: number;
  /** 可选 Stage 1/1.5 保本或锁利后的最小 15m ATR 呼吸距离（例如 `1.2` = 距现价 ≥ 1.2×ATR15m，防窄止损单在正常噪音里被秒扫）。 */
  minBreakevenBreathingAtr?: number;
  /** 可选 Stage 1.5 阶梯锁利触发 R（例如 1.75 表示浮盈达 +1.75R 时将硬地板抬升至 +profitLockFloorR）。 */
  profitLockTriggerR?: number;
  /** 可选 Stage 1.5 阶梯锁利地板 R（例如 0.50 表示锁定 +0.50R 实质利润，留足 ≥1.25R 呼吸空间）。 */
  profitLockFloorR?: number;
  trailTriggerR?: number;
  initialStopLoss?: number | null;
  atr15mPct?: number | null;
  trailAtrMultiplier?: number;
  /** 可选：传入智能托管策略配置或档位，自动按 `MANAGED_RISK_PROFILES` 填充未显式指定的 R 倍数/追踪参数。 */
  managedConfig?: StrategyConfig | null;
  managedRiskProfile?: ManagedRiskProfileId;
}

export interface BreakevenVerdict {
  /** 是否应当把止损移到开仓价。 */
  move: boolean;
  /** 要移到的价格（`move` 为假时无意义）。 */
  newStop: number | null;
  /** 给操作员看的一句话。**无论动不动都要有理由** —— 「为什么没动」同样是信息。 */
  reason: string;
}

/**
 * 判断是否该把止损移到开仓价。
 *
 * 返回 `move: false` 的四种情形，每一种都**不能**当成"该动"：
 *
 * - **阈值关闭**（0）—— 操作员/策略明确不要这条规则
 * - **浮盈不够** —— 还没到值得保本的程度
 * - **已经在保本或更好** —— 重复设置没有意义，而且会产生多余的交易所调用
 * - **数据不完整** —— 没有止损（那该由 §2.6 的路径处理，不是这里）或价格非法
 */
export function shouldMoveStopToBreakeven(input: BreakevenInput): BreakevenVerdict {
  if (!(input.triggerPercent > 0)) {
    return { move: false, newStop: null, reason: '保本止损未启用（阈值为 0）。' };
  }

  if (
    !Number.isFinite(input.entryPrice) ||
    !Number.isFinite(input.markPrice) ||
    input.entryPrice <= 0 ||
    input.markPrice <= 0
  ) {
    return { move: false, newStop: null, reason: '价格数据不完整，本轮不调整止损。' };
  }

  if (input.currentStop === null || !Number.isFinite(input.currentStop) || input.currentStop <= 0) {
    /*
     * 没有止损（或止损价非正/非有限数）是一个**独立的问题**（§2.6：没有保护的杠杆仓位是最糟的状态），
     * 不该由保本逻辑顺手补一个 —— 那会把"缺止损"这个信号掩盖掉。
     * 交给既有的保护单路径处理。
     */
    return { move: false, newStop: null, reason: '该仓位没有有效止损，应由保护单路径处理，不由保本逻辑代劳。' };
  }

  const profileSpec =
    input.managedRiskProfile !== undefined
      ? MANAGED_RISK_PROFILES[input.managedRiskProfile]
      : input.managedConfig !== undefined && input.managedConfig !== null
        ? MANAGED_RISK_PROFILES[inferManagedRiskProfile(input.managedConfig)]
        : null;

  const effectiveBreakevenTriggerR =
    input.breakevenTriggerR !== undefined &&
    Number.isFinite(input.breakevenTriggerR) &&
    input.breakevenTriggerR > 0
      ? input.breakevenTriggerR
      : profileSpec?.breakevenTriggerR;

  const useRAdaptive =
    effectiveBreakevenTriggerR !== undefined &&
    Number.isFinite(effectiveBreakevenTriggerR) &&
    effectiveBreakevenTriggerR > 0;

  const priceMovePct =
    input.side === 'long'
      ? ((input.markPrice - input.entryPrice) / input.entryPrice) * 100
      : ((input.entryPrice - input.markPrice) / input.entryPrice) * 100;

  // 只有严格位于开仓价「亏损侧」的止损才能定义 1R 基准：
  // 若初始止损缺失且 currentStop 已被移到盈利侧（如保本位 +0.12%），绝不可拿盈利侧止损当 1R，
  // 否则 1R 会塌缩十余倍、导致微幅波动即误解锁 Stage 1.5/2 追踪扼杀趋势。
  const isLossSideStop = (stop: number | null | undefined): stop is number =>
    stop !== undefined &&
    stop !== null &&
    Number.isFinite(stop) &&
    stop > 0 &&
    (input.side === 'long' ? stop < input.entryPrice : stop > input.entryPrice);

  const initialStopRef = isLossSideStop(input.initialStopLoss)
    ? input.initialStopLoss
    : isLossSideStop(input.currentStop)
      ? input.currentStop
      : null;
  const initialRiskDist =
    initialStopRef !== null && Math.abs(input.entryPrice - initialStopRef) > 0
      ? Math.abs(input.entryPrice - initialStopRef)
      : 0;
  const favorableDist =
    input.side === 'long'
      ? input.markPrice - input.entryPrice
      : input.entryPrice - input.markPrice;
  const currentR = initialRiskDist > 0 ? favorableDist / initialRiskDist : null;

  const R_EPS = 1e-9;

  /*
   * 提前解析 Stage 1.5（阶梯锁利）与 Stage 2（自适应宽追踪）的 R 门槛：
   * P2-1 修复：`minBreakevenPriceMovePct`（默认 1.5%）闸门仅门控 Stage 1（纯保本），
   * 绝不连坐阻塞已达标 `currentR >= profitLockTriggerR` 的 Stage 1.5 阶梯锁利
   * 或 `currentR >= trailingStartR` 的 Stage 2 宽追踪（如窄止损主流 BTC 0.7% SL 涨至 +1.85R = +1.30% < 1.5%）。
   */
  const effectiveProfitLockTriggerR =
    input.profitLockTriggerR !== undefined && Number.isFinite(input.profitLockTriggerR)
      ? input.profitLockTriggerR
      : 0;
  const effectiveProfitLockFloorR =
    input.profitLockFloorR !== undefined && Number.isFinite(input.profitLockFloorR)
      ? input.profitLockFloorR
      : 0;
  const reqTrailR =
    input.trailTriggerR !== undefined && Number.isFinite(input.trailTriggerR) && input.trailTriggerR > 0
      ? input.trailTriggerR
      : (profileSpec?.trailingStartR ?? 1.5);

  const stage15Unlocked =
    useRAdaptive &&
    currentR !== null &&
    initialRiskDist > 0 &&
    effectiveProfitLockTriggerR > 0 &&
    effectiveProfitLockFloorR > 0 &&
    currentR + R_EPS >= effectiveProfitLockTriggerR;
  const stage2Unlocked =
    useRAdaptive &&
    (currentR !== null ? currentR + R_EPS >= reqTrailR : priceMovePct + R_EPS >= 2.5);

  if (useRAdaptive) {
    const reqR = effectiveBreakevenTriggerR!;
    const reqMovePct =
      input.minBreakevenPriceMovePct !== undefined &&
      Number.isFinite(input.minBreakevenPriceMovePct) &&
      input.minBreakevenPriceMovePct > 0
        ? input.minBreakevenPriceMovePct
        : 1.5;
    const hitR = currentR !== null ? currentR + R_EPS >= reqR : true;
    const hitMove = priceMovePct + R_EPS >= reqMovePct;
    const absMoveUnlockPct =
      input.maxBreakevenPriceMovePct !== undefined &&
      Number.isFinite(input.maxBreakevenPriceMovePct) &&
      input.maxBreakevenPriceMovePct > 0
        ? input.maxBreakevenPriceMovePct
        : 0;
    const hitAbsMove = absMoveUnlockPct > 0 && priceMovePct + R_EPS >= absMoveUnlockPct;
    const stage1Unlocked = (hitR && hitMove) || hitAbsMove;
    if (!stage1Unlocked && !stage15Unlocked && !stage2Unlocked) {
      const rTxt = currentR !== null ? `${currentR.toFixed(2)}R / 需 ≥${reqR}R` : '无初始R基准';
      const absTxt = absMoveUnlockPct > 0 ? `（或绝对涨幅 ≥${absMoveUnlockPct}%）` : '';
      return {
        move: false,
        newStop: null,
        reason: `当前进展 ${rTxt}、价格走幅 ${priceMovePct.toFixed(2)}%（需 ≥${reqMovePct}%）${absTxt}，未达保本条件。`,
      };
    }
  } else if (!(input.unrealizedPnlPercent >= input.triggerPercent)) {
    return {
      move: false,
      newStop: null,
      reason: `浮盈 ${input.unrealizedPnlPercent.toFixed(2)}% 未达保本阈值 ${input.triggerPercent}%。`,
    };
  }

  /*
   * 保本目标位：
   * - 传统模式：`entryPrice`（零偏移）；
   * - R 自适应模式：向盈利侧偏移 `breakevenFeeBufferPct`（默认 `0.12%` ≈ 1.2× 往返吃单费），
   *   避免保本被扫时因为双边手续费反变净亏。
   */
  const feeBufferPct =
    useRAdaptive &&
    input.breakevenFeeBufferPct !== undefined &&
    Number.isFinite(input.breakevenFeeBufferPct) &&
    input.breakevenFeeBufferPct >= 0
      ? input.breakevenFeeBufferPct
      : useRAdaptive && profileSpec !== null
        ? 0.12
        : 0;
  const breakeven =
    feeBufferPct > 0
      ? input.side === 'long'
        ? input.entryPrice * (1 + feeBufferPct / 100)
        : input.entryPrice * (1 - feeBufferPct / 100)
      : input.entryPrice;

  /*
   * Stage 1.5 盈利阶梯锁利棘轮（消除 +1.5R 到 +2.5R 之间 95% 浮盈全回吐死区）：
   * - 仅当传入或配置了合法 `profitLockTriggerR > 0` 与 `profitLockFloorR > 0`，
   *   且 `currentR >= profitLockTriggerR` 时生效（不受 Stage 1 的 `minBreakevenPriceMovePct` 阻塞）；
   * - 把硬地板从「保本位」单向抬升至 `entry ± profitLockFloorR × 1R`（如 +0.5R），
   *   仍留足 ≥1.25R 趋势呼吸空间不洗飞主浪，同时杜绝 +1.8R 赢家遇 V 反退回 $0.05。
   */
  let floorStop = breakeven;
  let profitLocked = false;
  if (stage15Unlocked) {
    const lockedStop =
      input.side === 'long'
        ? input.entryPrice + initialRiskDist * effectiveProfitLockFloorR
        : input.entryPrice - initialRiskDist * effectiveProfitLockFloorR;
    const betterThanBe = input.side === 'long' ? lockedStop > floorStop : lockedStop < floorStop;
    if (betterThanBe) {
      floorStop = lockedStop;
      profitLocked = true;
    }
  }

  const stillBelowFloor =
    input.side === 'long' ? input.currentStop < floorStop : input.currentStop > floorStop;

  /*
   * 追踪距离：
   * - 传统模式：沿用 `input.trailPercent`；
   * - R 自适应模式：仅当 `currentR >= trailTriggerR`（按档位 1.5R / 2.0R / 2.5R；无初始 R 时走幅 ≥2.5%）时启动，
   *   追踪距离取 `max(trailFloor, atr15mPct * trailAtrMultiplier)`，防止窄追踪在山寨正常噪声中洗飞主升浪。
   */
  const rawTrail =
    Number.isFinite(input.trailPercent) && input.trailPercent > 0 && input.trailPercent < 100
      ? input.trailPercent
      : 0;
  const baseTrail =
    useRAdaptive && profileSpec !== null
      ? Math.max(rawTrail, profileSpec.trailingFloorPct)
      : rawTrail;
  let trail = baseTrail;
  if (useRAdaptive) {
    if (!stage2Unlocked) {
      trail = 0;
    } else {
      const atrMult =
        input.trailAtrMultiplier !== undefined &&
        Number.isFinite(input.trailAtrMultiplier) &&
        input.trailAtrMultiplier > 0
          ? input.trailAtrMultiplier
          : (profileSpec?.trailingAtrMultiple ?? 2.0);
      const atrTrail =
        input.atr15mPct !== undefined &&
        input.atr15mPct !== null &&
        Number.isFinite(input.atr15mPct) &&
        input.atr15mPct > 0
          ? input.atr15mPct * atrMult
          : 0;
      const adaptiveTrail = Math.max(baseTrail, atrTrail);
      trail = adaptiveTrail > 0 ? Math.min(adaptiveTrail, 50) : baseTrail;
    }
  }

  if (!stillBelowFloor && trail === 0) {
    return {
      move: false,
      newStop: null,
      reason: `止损 ${input.currentStop} 已在${profitLocked ? '锁利位' : '保本位'} ${floorStop.toFixed(6)} 或更好的一侧，无需调整（止损只往有利方向移）。`,
    };
  }

  const trailed =
    trail > 0
      ? input.side === 'long'
        ? input.markPrice * (1 - trail / 100)
        : input.markPrice * (1 + trail / 100)
      : null;

  const candidate =
    trailed === null
      ? floorStop
      : input.side === 'long'
        ? Math.max(floorStop, trailed)
        : Math.min(floorStop, trailed);

  /*
   * 与现有止损取更有利的一个 —— **这一句就是棘轮**。
   *
   * 价格回落时 `candidate` 会跟着回落，但 `currentStop` 停在历史最有利的位置，
   * 于是 `move` 变成 false：**止损不会往回退**。
   */
  const improved =
    input.side === 'long' ? candidate > input.currentStop : candidate < input.currentStop;

  if (!improved) {
    return {
      move: false,
      newStop: null,
      reason:
        `浮盈 ${input.unrealizedPnlPercent.toFixed(2)}% 已达保本条件，` +
        `但候选止损 ${candidate.toFixed(6)} 不比现有止损 ${input.currentStop} 更有利 —— ` +
        '止损只往有利方向移（价格回落时不回退）。',
    };
  }

  /*
   * 追踪阶段防抖：止损已到达当前地板（保本位或阶梯锁利位）及更好侧后的增量追踪阶段，
   * 忽略小于最小步长的微幅改善，避免每 30 秒因微小抖动撤换保护单；
   * 首次上移至保本位或阶梯锁利位（stillBelowFloor=true）不受防抖阻挡。
   */
  if (!stillBelowFloor && trail > 0) {
    const minStep =
      input.minStepPercent !== undefined && Number.isFinite(input.minStepPercent) && input.minStepPercent >= 0
        ? input.minStepPercent
        : 0.15;
    if (minStep > 0 && input.currentStop > 0) {
      const stepPct = (Math.abs(candidate - input.currentStop) / input.currentStop) * 100;
      if (stepPct < minStep) {
        return {
          move: false,
          newStop: null,
          reason:
            `候选止损 ${candidate.toFixed(6)} 相对现有止损 ${input.currentStop} 仅改善 ${stepPct.toFixed(3)}%，` +
            `小于最小防抖步长 ${minStep}%，暂不撤换保护单。`,
        };
      }
    }
  }

  /* 合法侧守卫：新止损必须严格位于当前标记价的止损侧，防止微回撤触发交易所 -2021 立即成交。 */
  const onSafeSide =
    input.side === 'long' ? candidate < input.markPrice : candidate > input.markPrice;
  if (!onSafeSide) {
    return {
      move: false,
      newStop: null,
      reason:
        `候选止损 ${candidate.toFixed(6)} 已贴近或越过当前标记价 ${input.markPrice}，` +
        '本轮暂不移动止损以避免触发交易所立即成交拒单。',
    };
  }

  const usedTrailStop = trailed !== null && candidate === trailed && candidate !== floorStop;

  /*
   * P0-3 呼吸空间硬底线（与 RiskEngine adjust_protection / add_to_position 的 1.2×ATR15m 口径对齐）：
   * Stage 1（纯保本）与 Stage 1.5（阶梯锁利）将止损抬升至成本/盈利侧时，
   * 若已知当前 15m ATR% 且新止损距现价 < minBreakevenBreathingAtr × ATR15m：
   *   - 若是 Stage 1.5 锁利位太贴脸，优先降级尝试 Stage 1 纯保本位（避免把已走远的仓位仍留在亏损止损侧）；
   *   - 若连保本位也 < minBreakevenBreathingAtr × ATR15m，则暂缓移动防 15m 正常噪声秒扫出场。
   */
  let finalCandidate = candidate;
  let finalProfitLocked = profitLocked;
  const minBreathingAtr =
    input.minBreakevenBreathingAtr !== undefined &&
    Number.isFinite(input.minBreakevenBreathingAtr) &&
    input.minBreakevenBreathingAtr > 0
      ? input.minBreakevenBreathingAtr
      : 0;
  if (
    !usedTrailStop &&
    minBreathingAtr > 0 &&
    input.atr15mPct !== undefined &&
    input.atr15mPct !== null &&
    Number.isFinite(input.atr15mPct) &&
    input.atr15mPct > 0
  ) {
    const gapAtrOf = (stopPx: number): number =>
      ((Math.abs(input.markPrice - stopPx) / input.markPrice) * 100) / input.atr15mPct!;
    const candGapAtr = gapAtrOf(finalCandidate);
    if (candGapAtr + R_EPS < minBreathingAtr) {
      const beImproves =
        input.side === 'long' ? breakeven > input.currentStop : breakeven < input.currentStop;
      const beOnSafeSide =
        input.side === 'long' ? breakeven < input.markPrice : breakeven > input.markPrice;
      if (finalProfitLocked && beImproves && beOnSafeSide && gapAtrOf(breakeven) + R_EPS >= minBreathingAtr) {
        finalCandidate = breakeven;
        finalProfitLocked = false;
      } else {
        return {
          move: false,
          newStop: null,
          reason:
            `候选${finalProfitLocked ? '锁利位' : '保本位'} ${finalCandidate.toFixed(6)} 距现价仅 ${candGapAtr.toFixed(2)}×ATR15m` +
            `（需 ≥ ${minBreathingAtr.toFixed(1)}×ATR15m 呼吸空间），暂缓移损防正常波动秒扫。`,
        };
      }
    }
  }

  return {
    move: true,
    newStop: finalCandidate,
    reason: useRAdaptive
      ? `进展 ${currentR !== null ? `${currentR.toFixed(2)}R` : `${priceMovePct.toFixed(2)}%`}（价格 ${priceMovePct >= 0 ? '+' : ''}${priceMovePct.toFixed(2)}%），` +
        (usedTrailStop
          ? `启动自适应宽追踪（回撤距 ${trail.toFixed(2)}%），把止损从 ${input.currentStop} 移到 ${finalCandidate.toFixed(6)}`
          : finalProfitLocked
            ? `触发阶梯锁利，将止损抬升至 +${effectiveProfitLockFloorR.toFixed(2).replace(/\.00$/, '')}R 利润位 ${floorStop.toFixed(6)}（原止损 ${input.currentStop}）`
            : `移至含费率缓冲保本位 ${breakeven.toFixed(6)}（原止损 ${input.currentStop}）`) +
        '（只往有利方向移，不再退回）。'
      : `浮盈 ${input.unrealizedPnlPercent.toFixed(2)}% 已达保本阈值 ${input.triggerPercent}%，` +
        (trail > 0
          ? `按价格回撤 ${trail}% 追踪，把止损从 ${input.currentStop} 移到 ${finalCandidate.toFixed(6)}`
          : `把止损从 ${input.currentStop} 移到开仓价 ${breakeven}`) +
        '（只往有利方向移，不再退回）。',
  };
}
