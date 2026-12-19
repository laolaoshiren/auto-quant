/**
 * M3.2 持仓战术仪表盘（`packages/server/src/managed/tactics.ts`）
 *
 * 每轮为每个当前持仓预先算好全部专业波段管理数字，直接喂给 LLM（拒绝让模型做心算）：
 *   1. 当前 R 倍数、历史峰值 R、当前逆向偏移（MAE）与时间止损倒计时
 *   2. 距止损位 / 止盈位的 ATR 距离与剩余盈亏比
 *   3. **若金字塔加仓 50% 后的合并均价与零风险保本止损位**（含双边手续费缓冲）
 *   4. 持仓期间 AI500 评分 / OI / Taker 买盘相对入场时的衰减变化
 *   5. 阶段判定（试仓 `trial` / 无风险加仓就绪 `pyramid_ready` / 2R+锁利减仓 `scale_out_lock` / 防守 `defense`）
 */

import type { ManagedRiskProfileId, PositionView } from '@aq/shared';

import type { Ai500Candidate } from '../radar/ai500.js';
import { formatCompactPrice } from '../radar/volumeProfile.js';
import type { PositionThesis } from './thesis.js';

/* -------------------------------------------------------------------------- */
/*  Pyramid Spacing Guards (Shared with RiskEngine)                            */
/* -------------------------------------------------------------------------- */

/** 连续两次金字塔加仓的最小时间间隔（45 分钟），杜绝 11 分钟内连环叠仓锁死呼吸空间。 */
export const MIN_PYRAMID_ADD_INTERVAL_MS = 45 * 60_000;
/** 第二次及以上金字塔加仓相对上次加仓成交价的最小顺向推进幅度（%）。 */
export const MIN_PYRAMID_STEP_PCT = 2.0;
/** 第二次及以上金字塔加仓相对上次加仓成交价的最小顺向推进幅度（ATR15m 倍数）。 */
export const MIN_PYRAMID_STEP_ATR15M = 1.5;

/* -------------------------------------------------------------------------- */
/*  Public Types                                                               */
/* -------------------------------------------------------------------------- */

export type PositionTacticStage =
  | 'trial'
  | 'pyramid_ready'
  | 'scale_out_lock'
  | 'runner_hold'
  | 'defense';

export interface PyramidSimulation {
  /** 若按当前持仓量加仓 50%（总仓位变为 1.5x）后的合并均价。 */
  mergedEntryPrice: number;
  /** 覆盖双边手续费后的零风险保本止损价（触发后整笔合并仓位净盈亏 ≥ 0）。 */
  zeroRiskBreakevenStop: number;
  /** 与风控止损只紧不松棘轮对齐后的实际生效加仓止损位（`max/min(currentSl, zeroRiskBreakevenStop)`）。 */
  effectiveAddStop: number;
  /** 新保本止损距现价的 ATR 倍数（正数 = 处于安全锁盈侧）。 */
  breakevenBufferAtr: number | null;
  /** 若执行顺势金字塔加仓，建议顺延拓展的新止盈目标价（打破旧静态 TP 对剩余 RR 的束缚）。 */
  suggestedExtendedTp: number;
  /** 是否满足「盈利 ≥ 1R + 新保本止损留足 ≥ 0.7×ATR 呼吸空间 + 动能未退潮 + 非尾仓」的无风险金字塔加仓条件。 */
  canZeroRiskPyramid: boolean;
}

export interface EntryFlowDecay {
  /** 当前 AI500 评分 - 入场时 AI500 评分（负值 = 动能衰减）。 */
  radarScoreDelta: number | null;
  /** 当前 OI 相对入场 OI 的变化百分比（%）。 */
  oiChangePct: number | null;
  /** 当前 1h Taker 买比相对入场时的顺向变化（百分点 pp；负值 = 主动买/卖力减弱）。 */
  favorableTakerDeltaPp: number | null;
  /** 是否出现明显动能衰减警示。 */
  isFading: boolean;
}

export interface PositionTactics {
  symbol: string;
  side: 'long' | 'short';
  currentR: number;
  peakR: number;
  adversePct: number;
  distToStopAtr: number | null;
  distToTpAtr: number | null;
  remainingRr: number | null;
  /** 距论点时间止损的剩余分钟数（负数表示已过期；null 表示未设）。 */
  timeStopRemainingMinutes: number | null;
  /** 已持仓分钟数（无法解析 `openedAt` 时为 `null`）。 */
  heldMinutes: number | null;
  /** 进取档死鱼可换仓标记：持仓 ≥ 8h 且仍在 `-0.25R～+0.35R` 原地横盘。 */
  isDeadFish: boolean;
  pyramid50: PyramidSimulation;
  decay: EntryFlowDecay;
  /** 本笔持仓已执行过的分批减仓次数（用于防碎片化连续对半切）。 */
  partialCloseCount: number;
  /** 是否允许执行分批减仓（`reduce_position`）；尾仓或已减仓 ≥ 2 次时为 `false`，但**绝不封杀加仓**。 */
  canPartialReduce: boolean;
  /** 是否已进入尾仓/底仓区（已减仓 ≥ 2 次，或剩余名义 < 2.2×最小名义），仅限制碎片减仓，不影响顺势加仓。 */
  isTailRunner: boolean;
  stage: PositionTacticStage;
  /** 一句话结构化战术指引（非强制，供 LLM 结合图表做最终拍板）。 */
  guidance: string;
}

export interface TacticsInput {
  position: PositionView;
  thesis: PositionThesis | null;
  radar: Ai500Candidate | null;
  /** 15m ATR 绝对价差（可从 `radar.metrics.atr15mPct * mark / 100` 推导）。 */
  atr15m?: number | null;
  /** 双边手续费率（小数，默认 0.001 = 0.10%）。 */
  roundTripFeeRate?: number;
  /** 该标的最小下单名义额（用于判定是否已缩至不可继续拆分的尾仓，默认 12）。 */
  minNotionalUsd?: number;
  /** 交易所数量最小步长（用于校验 30% 分批减仓是否可下单且余仓仍可交易）。 */
  stepSize?: number | null;
  /** 交易所最小下单数量（与 `stepSize` 共同校验最小可拆分持仓）。 */
  minQty?: number | null;
  /** 本笔持仓已发生过的部分减仓次数（默认 0）。 */
  partialCloseCount?: number;
  /** 本笔持仓已成交的金字塔加仓次数（默认 0；达档位上限时关闭继续滚仓提示）。 */
  addCount?: number;
  /** 本笔持仓最近一次加仓成交价（用于二次及以上加仓校验顺向推进幅度）。 */
  lastAddPrice?: number | null;
  /** 本笔持仓最近一次加仓成交时间戳（毫秒，用于二次及以上加仓校验最小冷却间隔）。 */
  lastAddAtMs?: number | null;
  /** 智能托管风险档位。 */
  riskProfile?: ManagedRiskProfileId;
  nowMs?: number;
}

/* -------------------------------------------------------------------------- */
/*  Pure Computation                                                           */
/* -------------------------------------------------------------------------- */

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

export function computePositionTactics(input: TacticsInput): PositionTactics {
  const { position: pos, thesis, radar } = input;
  const nowMs = input.nowMs ?? Date.now();
  const feeRate = input.roundTripFeeRate ?? 0.001;
  const dir = pos.side === 'long' ? 1 : -1;

  const entry = pos.entryPrice;
  const mark = pos.markPrice > 0 ? pos.markPrice : entry;
  const initialSl = thesis && thesis.initialStopLoss > 0 ? thesis.initialStopLoss : (pos.stopLoss ?? 0);
  const currentSl = pos.stopLoss ?? initialSl;
  const tp = pos.takeProfit ?? 0;

  const favorableMove = (mark - entry) * dir;
  const adversePct = entry > 0 ? round2((Math.max(0, -favorableMove) / entry) * 100) : 0;

  // 对齐 thesis.ts：仅当初始止损有效且严格位于入场价亏损一侧时用作 1R 分母；
  // 缺失论点或保本/移盈止损时回退 1% 名义风险，防止 currentR 归零或因 |entry - sl| 极小而暴胀。
  const hasLossSideInitialSl =
    initialSl > 0 &&
    entry > 0 &&
    (pos.side === 'long' ? initialSl < entry : initialSl > entry);
  const rawInitialRisk = hasLossSideInitialSl ? Math.abs(entry - initialSl) : 0;
  const effectiveRisk = rawInitialRisk > 0 ? rawInitialRisk : (entry > 0 ? entry * 0.01 : 0);
  const currentR = effectiveRisk > 0 ? round2(favorableMove / effectiveRisk) : 0;
  const peakR = round2(Math.max(thesis?.peakR ?? 0, currentR));

  // ATR 15m 价差
  const atrVal =
    input.atr15m && Number.isFinite(input.atr15m) && input.atr15m > 0
      ? input.atr15m
      : radar && radar.metrics.atr15mPct > 0 && mark > 0
        ? (mark * radar.metrics.atr15mPct) / 100
        : null;

  const distToStop = currentSl > 0 ? Math.abs(mark - currentSl) : null;
  const distToTp = tp > 0 ? (tp - mark) * dir : null;
  const distToStopAtr = distToStop !== null && atrVal ? round2(distToStop / atrVal) : null;
  const distToTpAtr = distToTp !== null && atrVal ? round2(distToTp / atrVal) : null;
  const remainingRr =
    distToStop !== null && distToStop > 0 && distToTp !== null ? round2(distToTp / distToStop) : null;

  // 时间止损倒计时与已持仓时长
  let timeStopRemainingMinutes: number | null = null;
  if (thesis?.timeStopAt) {
    const dl = Date.parse(thesis.timeStopAt);
    if (Number.isFinite(dl)) {
      timeStopRemainingMinutes = Math.round((dl - nowMs) / 60_000);
    }
  }
  const openedAtMs = pos.openedAt ? Date.parse(pos.openedAt) : NaN;
  const heldMinutes = Number.isFinite(openedAtMs) ? Math.max(0, (nowMs - openedAtMs) / 60_000) : null;

  // 金字塔加仓 +50% 模拟：合并均价 = (1 * entry + 0.5 * mark) / 1.5
  const mergedEntryPrice = (entry + 0.5 * mark) / 1.5;
  // 零风险保本止损：多头在合并均价上方留 1.2×双边手续费；空头在合并均价下方留 1.2×双边手续费
  const feeBuffer = Math.max(feeRate * 1.2, 0.0012);
  const zeroRiskBreakevenStop =
    pos.side === 'long' ? mergedEntryPrice * (1 + feeBuffer) : mergedEntryPrice * (1 - feeBuffer);
  // 严格与 RiskEngine 止损只紧不松棘轮对齐：若现有止损已比合并保本位更紧，滚仓后实际生效止损是 currentSl 而非 zeroRiskBreakevenStop
  const currentSlValidSide =
    currentSl > 0 && (pos.side === 'long' ? currentSl < mark : currentSl > mark);
  const effectiveAddStop = currentSlValidSide
    ? pos.side === 'long'
      ? Math.max(currentSl, zeroRiskBreakevenStop)
      : Math.min(currentSl, zeroRiskBreakevenStop)
    : zeroRiskBreakevenStop;
  const breakevenGap = (mark - effectiveAddStop) * dir; // >0 说明现价已在有效合并止损有利一侧
  const breakevenBufferAtr = atrVal && atrVal > 0 ? round2(breakevenGap / atrVal) : null;
  // 顺势金字塔加仓时的动态顺延止盈目标：在现价基础上再外推 max(2.5×有效初始风险, 4.0×ATR15m) 指向 4.0R–5.0R+ 右尾延伸，且优于原 TP
  const tpExtension = Math.max(effectiveRisk * 2.5, (atrVal ?? mark * 0.012) * 4.0);
  const rawExtendedTp = mark + dir * tpExtension;
  const suggestedExtendedTp =
    tp > 0 && (pos.side === 'long' ? tp > rawExtendedTp : tp < rawExtendedTp)
      ? tp
      : Math.max(1e-8, rawExtendedTp);

  // 持仓期间动能/资金流衰减评估
  const radarScoreDelta =
    thesis?.entryRadarScore !== null &&
    thesis?.entryRadarScore !== undefined &&
    radar !== null
      ? Math.round(radar.score - thesis.entryRadarScore)
      : null;

  const oiChangePct =
    thesis?.entryOiUsd &&
    thesis.entryOiUsd > 0 &&
    radar?.metrics.openInterestUsd &&
    radar.metrics.openInterestUsd > 0
      ? round2(((radar.metrics.openInterestUsd - thesis.entryOiUsd) / thesis.entryOiUsd) * 100)
      : null;

  let favorableTakerDeltaPp: number | null = null;
  if (
    thesis?.entryTakerBuyRatio !== null &&
    thesis?.entryTakerBuyRatio !== undefined &&
    radar !== null
  ) {
    const entryFav = pos.side === 'long' ? thesis.entryTakerBuyRatio : 1 - thesis.entryTakerBuyRatio;
    const nowFav = pos.side === 'long' ? radar.metrics.takerBuyRatio1h : 1 - radar.metrics.takerBuyRatio1h;
    favorableTakerDeltaPp = round1((nowFav - entryFav) * 100);
  }

  const biasFlipped =
    radar !== null &&
    radar.bias !== 'neutral' &&
    ((pos.side === 'long' && radar.bias === 'short') || (pos.side === 'short' && radar.bias === 'long'));
  /*
   * 实盘深度取证修复（2026-11-29）：
   * 彻底移除 `radarScoreDelta <= -15` —— AI500 对「已经走出顺向波段的持仓」会触发防追高扣分
   * （distEma20Atr 扩大扣分），这恰恰代表趋势在发力，绝非持仓动能衰减！
   * 仅基于真实方向/资金流反转（方向翻转、OI 显著净流出 ≤ -5%、顺向 Taker 明显转弱 ≤ -14pp）判定衰减。
   */
  const isFading =
    biasFlipped ||
    (favorableTakerDeltaPp !== null && favorableTakerDeltaPp <= -14) ||
    (oiChangePct !== null && oiChangePct <= -5);

  const partialCloseCount = Math.max(0, Math.floor(input.partialCloseCount ?? 0));
  const addCount = Math.max(0, Math.floor(input.addCount ?? 0));
  const remainingNotional = pos.notional > 0 ? pos.notional : pos.quantity * mark;
  const effectiveMinNotional = Math.max(input.minNotionalUsd ?? 12, 5);
  const stepSize =
    input.stepSize !== undefined &&
    input.stepSize !== null &&
    Number.isFinite(input.stepSize) &&
    input.stepSize > 0
      ? input.stepSize
      : null;
  const minQty =
    input.minQty !== undefined &&
    input.minQty !== null &&
    Number.isFinite(input.minQty) &&
    input.minQty > 0
      ? input.minQty
      : 0;
  /*
   * P1-4 修复：校验 30% 分批减仓按交易所 `stepSize` 向下取整后是否 ≥ `max(stepSize, minQty)`，
   * 且分批后余仓仍满足最小下单数量与最小名义额（阻止 BTC 0.002 × 30% → 0 的不可拆分减仓循环）。
   */
  let cannotSplitByStepSize = false;
  if (stepSize !== null && Number.isFinite(pos.quantity) && pos.quantity > 0) {
    const minTradableQty = Math.max(stepSize, minQty);
    const cut30Qty = Math.floor((pos.quantity * 0.3) / stepSize + 1e-9) * stepSize;
    const remainAfter30Qty = pos.quantity - cut30Qty;
    if (
      cut30Qty < minTradableQty - 1e-12 ||
      remainAfter30Qty < minTradableQty - 1e-12 ||
      (mark > 0 && remainAfter30Qty * mark < effectiveMinNotional - 1e-9)
    ) {
      cannotSplitByStepSize = true;
    }
  }
  const notionalTooSmallToSplit =
    remainingNotional > 0 && remainingNotional < effectiveMinNotional * 2.2;
  /*
   * `isTailRunner` 与 `canZeroRiskPyramid`（加仓）彻底解耦：
   * `remainingNotional < 2.2 * minNotional` 或 `cannotSplitByStepSize` 仅限制碎片化减仓（`canPartialReduce = false`），
   * 绝不封杀小资金底仓的顺势无风险加仓（`add_to_position`）！
   */
  const canPartialReduce =
    partialCloseCount < 2 && !notionalTooSmallToSplit && !cannotSplitByStepSize;
  const isTailRunner = !canPartialReduce;

  /*
   * 进取档松绑自主止盈与滚仓效率（+1.0R 放量突破即可无风险加仓、最多 2 次滚仓，呼吸地板 1.0×ATR15m，
   * 盈利达 +0.9R 衰减 / ROE≥+25% 自峰值回落 ≥0.35R 允许主动落袋 35%–50% 并推保本，拒绝大浮盈坐过山车）；
   * 稳健/平衡档维持保守 +1.5R / 最多 1 次加仓 / 1.2×ATR 呼吸地板 / +1.0R 衰减提示。
   */
  const isAggressiveProfile = input.riskProfile === 'aggressive';
  const maxAdds = isAggressiveProfile ? 2 : 1;
  const pyramidMinR = isAggressiveProfile ? 1.0 : 1.5;
  // 与 RiskEngine.reviewAdd / reviewAdjustProtection 呼吸空间硬护栏 100% 对齐
  const minBufferAtr = isAggressiveProfile ? 1.0 : 1.2;
  const minBufferPct = isAggressiveProfile ? 0.01 : 0.012;
  const scaleOutFadeMinR = isAggressiveProfile ? 0.9 : 1.0;
  const scaleOutMainMinR = isAggressiveProfile ? 1.6 : 2.0;
  const isDeadFish =
    isAggressiveProfile &&
    heldMinutes !== null &&
    Number.isFinite(heldMinutes) &&
    heldMinutes >= 480 &&
    currentR >= -0.25 &&
    currentR <= 0.35;
  const isAggressiveGivebackLock =
    isAggressiveProfile &&
    canPartialReduce &&
    currentR >= 0.9 &&
    (isFading || (pos.unrealizedPnlPercent >= 25 && peakR - currentR >= 0.35));

  let pyramidCooldownOk = true;
  let pyramidStepOk = true;
  if (addCount >= 1) {
    if (
      typeof input.lastAddAtMs === 'number' &&
      Number.isFinite(input.lastAddAtMs) &&
      input.lastAddAtMs > 0
    ) {
      pyramidCooldownOk = nowMs - input.lastAddAtMs >= MIN_PYRAMID_ADD_INTERVAL_MS;
    }
    if (
      typeof input.lastAddPrice === 'number' &&
      Number.isFinite(input.lastAddPrice) &&
      input.lastAddPrice > 0 &&
      mark > 0
    ) {
      const favorableStepPct = (((mark - input.lastAddPrice) * dir) / input.lastAddPrice) * 100;
      const atrPct = atrVal && atrVal > 0 ? (atrVal / mark) * 100 : 0;
      const minStepPct = Math.max(MIN_PYRAMID_STEP_PCT, atrPct * MIN_PYRAMID_STEP_ATR15M);
      pyramidStepOk = favorableStepPct + 1e-9 >= minStepPct;
    }
  }

  const canZeroRiskPyramid =
    addCount < maxAdds &&
    currentR >= pyramidMinR &&
    breakevenGap > 0 &&
    (breakevenBufferAtr === null
      ? breakevenGap / mark >= minBufferPct
      : breakevenBufferAtr >= minBufferAtr) &&
    !isFading &&
    partialCloseCount < 2 &&
    pyramidCooldownOk &&
    pyramidStepOk &&
    (radar === null || radar.score >= (isAggressiveProfile ? 55 : 65));

  // 战术阶段判定与明确引导（防碎片连切 + 放行小资金顺势金字塔滚仓 + 保护大赢家波段）
  let stage: PositionTacticStage = 'trial';
  let guidance: string;

  const deadFishNote =
    isDeadFish && heldMinutes !== null
      ? ` ⚠️【死鱼可换仓】本仓已横盘 ${(heldMinutes / 60).toFixed(1)}h 仍在原点附近（${currentR >= 0 ? '+' : ''}${currentR.toFixed(2)}R）；若池中已有 AI500 ≥ 80 的高确定性新起爆机会且槽位紧张，可直接主动 close 腾出槽位换入龙头，不要死扛占坑！`
      : '';

  if (currentR < 0) {
    stage = 'defense';
    guidance =
      (adversePct > 0 && thesis?.maxAdverseExcursionPct
        ? `当前浮亏 ${currentR.toFixed(2)}R（MAE ${adversePct.toFixed(2)}%/${thesis.maxAdverseExcursionPct.toFixed(2)}%）：严禁逆势摊平加仓，严禁因 AI500 评分回落、短线横盘或单根 15m 反包平推/割肉；${isDeadFish ? '当前已满足 8h 死鱼换仓豁免条件（微亏 ≤ -0.25R 且 ≤ 1.0%），若出现强龙头可主动 close 换仓，否则 hold。' : '浮亏且硬止损有效时风控已硬禁止提前 close，一律 hold 交由交易所硬止损与系统 thesis_mae_stop 执行。'}`
        : `当前浮亏 ${currentR.toFixed(2)}R：严禁亏损加仓摊平，严禁因 AI500 评分回落、短线横盘或单根 15m 反包平推/割肉；${isDeadFish ? '当前已满足 8h 死鱼换仓豁免条件（微亏 ≤ -0.25R 且 ≤ 1.0%），若出现强龙头可主动 close 换仓，否则 hold。' : '浮亏且硬止损有效时风控已硬禁止提前 close，一律 hold 守住原定结构硬止损。'}`) +
      deadFishNote;
    if (cannotSplitByStepSize) {
      guidance += `（当前持仓量 ${pos.quantity} 受步长 stepSize=${stepSize} 约束过小不可拆分，禁 reduce_position，如需离场请一次性全平。）`;
    }
  } else if (canZeroRiskPyramid && currentR < 2.2 && partialCloseCount === 0 && !isAggressiveGivebackLock) {
    stage = 'pyramid_ready';
    guidance =
      `盈利 ${currentR.toFixed(2)}R 且趋势强劲：若放量突破确认，优先用 add_to_position 加仓 35%-50%（合并均价 ${formatCompactPrice(mergedEntryPrice)}），` +
      `同步将 stop_loss 移至零风险保本位 ${formatCompactPrice(effectiveAddStop)} 并将 take_profit 顺延拓展至 ${formatCompactPrice(suggestedExtendedTp)}（勿被旧 TP 剩余 RR 束缚）。` +
      (!canPartialReduce
        ? cannotSplitByStepSize
          ? `（注：当前持仓量 ${pos.quantity} 受步长 stepSize=${stepSize} 约束过小不可拆分减仓，但不影响顺势无风险加仓。）`
          : '（注：当前余仓偏小仅禁碎片减仓，不影响顺势无风险加仓。）'
        : '');
  } else if (!canPartialReduce && currentR >= 0.3) {
    stage = 'runner_hold';
    const tailReason = cannotSplitByStepSize
      ? `持仓过小不可拆分（当前数量 ${pos.quantity}，stepSize=${stepSize}，30% 分批减仓量不足最小下单单位或余仓不可交易）`
      : `已分批锁利 ${partialCloseCount} 次或余仓名义仅 $${remainingNotional.toFixed(1)}（尾仓区）`;
    guidance =
      `${tailReason}：严禁继续碎片化 reduce_position！` +
      '仅在出现「15m 放量反向吞没 + Taker 反转/结构失效」时一次性全平（close），否则交由结构移动止损与 TP 完整博弈大波段。';
  } else if (
    currentR >= scaleOutMainMinR ||
    (currentR >= scaleOutFadeMinR && isFading) ||
    isAggressiveGivebackLock
  ) {
    stage = 'scale_out_lock';
    if (partialCloseCount === 0) {
      guidance = isFading || isAggressiveGivebackLock
        ? `已达 ${currentR.toFixed(2)}R（ROE ${pos.unrealizedPnlPercent >= 0 ? '+' : ''}${pos.unrealizedPnlPercent.toFixed(1)}%，峰值 ${peakR.toFixed(2)}R）且出现动能衰减或高位回吐：建议主动执行第 1 批（35%-50%）reduce_position 落袋真实利润，并同步调用 adjust_protection 将余仓止损移至保本/锁利侧（距现价留足 ≥${minBufferAtr.toFixed(1)}×ATR15m 呼吸空间），绝不坐过山车吐回 0。`
        : `已达 ${currentR.toFixed(2)}R 波段盈利区且动能未衰减：优先让三段式锁利/宽追踪保护利润并保留主力仓位直指 ${isAggressiveProfile ? '3.0R–4.5R' : '4.0R–5.0R'} 远端 Maker TP；若正碰 4h 强墙也可执行第 1 批（30%-35%）reduce_position 锁底仓，切勿过早全平截断大主浪。`;
    } else {
      guidance =
        `已达 ${currentR.toFixed(2)}R（已锁利 1 批）：仅在确有「15m 放量反向吞没/结构破位」时执行最后 1 批减仓或全平，切忌频繁对半切碎大赢家；否则沿结构移损持有看 TP。`;
    }
  } else if (canZeroRiskPyramid) {
    stage = 'pyramid_ready';
    guidance =
      `盈利 ${currentR.toFixed(2)}R 且趋势强劲：若放量突破确认，可用 add_to_position 加仓 35%-50%（合并均价 ${formatCompactPrice(mergedEntryPrice)}），` +
      `同步将 stop_loss 移至零风险保本位 ${formatCompactPrice(effectiveAddStop)} 并顺延 take_profit 至 ${formatCompactPrice(suggestedExtendedTp)}。` +
      (cannotSplitByStepSize
        ? `（注：当前持仓量 ${pos.quantity} 受步长 stepSize=${stepSize} 约束过小不可拆分减仓，但不影响顺势无风险加仓。）`
        : '');
  } else {
    stage = 'trial';
    guidance =
      `试仓推进中（${currentR.toFixed(2)}R）：耐心让结构展开，浮亏且硬止损有效时风控已硬禁止提前 close 恐慌割肉，一律 hold 待结构展开或 ≥${pyramidMinR}R 突破确认再评估无风险加仓或移损保本。` +
      deadFishNote +
      (cannotSplitByStepSize
        ? `（注：当前持仓过小受步长 stepSize=${stepSize} 约束不可拆分，禁 reduce_position。）`
        : '');
  }

  return {
    symbol: pos.symbol,
    side: pos.side,
    currentR,
    peakR,
    adversePct,
    distToStopAtr,
    distToTpAtr,
    remainingRr,
    timeStopRemainingMinutes,
    heldMinutes,
    isDeadFish,
    pyramid50: {
      mergedEntryPrice,
      zeroRiskBreakevenStop,
      effectiveAddStop,
      breakevenBufferAtr,
      suggestedExtendedTp,
      canZeroRiskPyramid,
    },
    decay: {
      radarScoreDelta,
      oiChangePct,
      favorableTakerDeltaPp,
      isFading,
    },
    partialCloseCount,
    canPartialReduce,
    isTailRunner,
    stage,
    guidance,
  };
}

/** `computePositionTactics` 语义别名，便于上层与回归测试调用。 */
export const evaluatePositionTactics = computePositionTactics;

/**
 * 将单个持仓的论点 + 战术仪表盘格式化为紧凑的 2–3 行文本，直接嵌入 `managed/prompt.ts`。
 */
export function formatPositionTacticsLines(
  tactics: PositionTactics,
  thesis: PositionThesis | null,
): string[] {
  const stageCn: Record<PositionTacticStage, string> = {
    trial: '试仓观察',
    pyramid_ready: '★可无风险加仓',
    scale_out_lock: '★锁利/移损区',
    runner_hold: '★底仓奔跑(禁切碎)',
    defense: '防守监控',
  };

  const atrParts: string[] = [];
  if (tactics.distToStopAtr !== null) atrParts.push(`距SL ${tactics.distToStopAtr}×ATR`);
  if (tactics.distToTpAtr !== null) atrParts.push(`距TP ${tactics.distToTpAtr}×ATR`);
  if (tactics.remainingRr !== null) atrParts.push(`剩余RR ${tactics.remainingRr}:1`);

  const decayParts: string[] = [];
  if (tactics.decay.oiChangePct !== null) {
    decayParts.push(`OI ${tactics.decay.oiChangePct >= 0 ? '+' : ''}${tactics.decay.oiChangePct}%`);
  }
  if (tactics.decay.favorableTakerDeltaPp !== null) {
    decayParts.push(
      `顺向Taker ${tactics.decay.favorableTakerDeltaPp >= 0 ? '+' : ''}${tactics.decay.favorableTakerDeltaPp}pp`,
    );
  }

  const lines: string[] = [
    `  · 战术面板[${stageCn[tactics.stage]}${tactics.isDeadFish ? '·死鱼可换仓' : ''}]：R=${tactics.currentR >= 0 ? '+' : ''}${tactics.currentR.toFixed(2)}R (峰值 ${tactics.peakR.toFixed(2)}R${tactics.partialCloseCount > 0 ? `, 已减仓${tactics.partialCloseCount}次` : ''})${atrParts.length > 0 ? ` · ${atrParts.join(' / ')}` : ''} · +50%加仓模拟(均价 ${formatCompactPrice(tactics.pyramid50.mergedEntryPrice)} → 保本SL ${formatCompactPrice(tactics.pyramid50.effectiveAddStop)}${tactics.pyramid50.breakevenBufferAtr !== null ? `, 缓冲 ${tactics.pyramid50.breakevenBufferAtr}×ATR` : ''}${tactics.pyramid50.canZeroRiskPyramid ? `, 可顺延TP→${formatCompactPrice(tactics.pyramid50.suggestedExtendedTp)}` : ''})${decayParts.length > 0 ? ` · 入场至今变化(${decayParts.join(', ')}${tactics.decay.isFading ? ' ⚠️衰减' : ''})` : ''}`,
  ];

  if (thesis) {
    const hardParts: string[] = [];
    if (thesis.maxAdverseExcursionPct !== null) {
      hardParts.push(`MAE ${tactics.adversePct.toFixed(2)}%/${thesis.maxAdverseExcursionPct.toFixed(2)}%`);
    }
    if (tactics.timeStopRemainingMinutes !== null) {
      const rem = tactics.timeStopRemainingMinutes;
      const remStr =
        rem <= 0
          ? '已到期'
          : rem >= 60
            ? `剩 ${(rem / 60).toFixed(1)}h`
            : `剩 ${rem}m`;
      hardParts.push(`时间止损(${remStr}, 要求≥${thesis.minProgressR}R)`);
    }
    const detailBits = [
      thesis.entryBasis ? `依据:${thesis.entryBasis.slice(0, 60)}` : '',
      thesis.addTrigger ? `加仓:${thesis.addTrigger.slice(0, 50)}` : '',
      thesis.reduceTarget ? `减仓:${thesis.reduceTarget.slice(0, 50)}` : '',
      thesis.invalidation ? `失效:${thesis.invalidation.slice(0, 50)}` : '',
    ].filter(Boolean);
    lines.push(
      `  · 持仓论点[硬检查:${hardParts.join(' · ') || '默认'}]：${detailBits.join(' | ') || '待补充（可用 update_thesis 完善）'}`,
    );
  }

  lines.push(`  · 战术指引：${tactics.guidance}`);
  return lines;
}
