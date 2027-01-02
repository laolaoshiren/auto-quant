import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  alignDelayToBarCloseMs,
  alignPortfolioQuantDelayToBarCloseMs,
  clampNextCheckMinutes,
  currentPrimaryRebalanceSlotMs,
  evaluateFourSleevePhaseLock,
  evaluatePrimaryRebalanceSlot,
  FAILED_CYCLE_RETRY_MS,
  FUNDING_BLACKOUT_MAX_DELAY_MS,
  FUNDING_SETTLEMENT_BAR_EXTRA_OFFSET_MS,
  fundingSettlementExtraOffsetMs,
  isFundingSettlementUtcMs,
  MANAGED_MAX_NEXT_CHECK_MINUTES,
  MANAGED_MIN_NEXT_CHECK_MINUTES,
  MAX_NEXT_CHECK_MINUTES,
  MIN_NEXT_CHECK_MINUTES,
  nextCycleDelayMs,
  nextPrimaryRebalanceSlotMs,
  PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR,
  PORTFOLIO_QUANT_STAGGER_SLOTS,
  PORTFOLIO_QUANT_STAGGER_STEP_MS,
  portfolioQuantBarCloseOffsetMs,
  portfolioQuantStaggerOffsetMs,
  QUANT_BAR_CLOSE_OFFSET_MS,
} from './cycleSchedule.js';

/* -------------------------------------------------------------------------- */
/*  它自己决定什么时候再看盘 —— "智能"与"定时机器人"的分界线                     */
/* -------------------------------------------------------------------------- */

test('★ 模型说了多久之后再看，就听它的 —— 而不是死等配置的 30 分钟', () => {
  /*
   * ## 用户的原话（2026-10-02）
   *
   *   「不是系统喂给 AI 什么，AI 就只能**定时定点**的去做，这不是智能，
   *     也不是 AI，这是传统机器人了。」
   *   「会像真人一样，**决定何时做什么事情**。」
   *
   * 在此之前机器人只有一个节拍：`cycleIntervalMinutes`（30 分钟）。
   * 它没法说"这个突破正在形成，5 分钟后再叫我"，也没法说
   * "这行情没意思，一小时后再看" —— 而**这两件事都是交易判断本身**。
   *
   * 真人交易员就是这么工作的：盯着一个刚放量的标的时几分钟看一眼，
   * 周末横盘时去干别的。
   */
  assert.equal(
    nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 30, requestedMinutes: 5 }),
    5 * 60_000,
    '它说 5 分钟就 5 分钟',
  );
  assert.equal(
    nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 30, requestedMinutes: 90 }),
    90 * 60_000,
    '它说 90 分钟就 90 分钟 —— 也包括"想慢下来"',
  );
});

test('它没提的时候退回配置周期 —— `undefined` 与"它说了 30 分钟"是两件事', () => {
  assert.equal(nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 30 }), 30 * 60_000);
  assert.equal(
    nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 30, requestedMinutes: undefined }),
    30 * 60_000,
  );
  /* 而它真的说了 30 时，走的是"它说的"那条路，结果相同但语义不同。 */
  assert.equal(
    nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 30, requestedMinutes: 30 }),
    30 * 60_000,
  );
});

test('★ 它要求的间隔被钳在 1–120 分钟 —— 不许空转，也不许睡过去', () => {
  /*
   * 两侧都是真实的失败模式：
   *
   *  · **低于 1 分钟** = 空转。它会烧掉 token 与上游配额，而这套系统刚刚
   *    才因为"请求太大撞上网关 100 秒超时"吃过亏（`HTTP 524`）。
   *  · **高于 120 分钟** = 睡过去。一个能把自己设成"明天再看"的机器人，
   *    会在真正的机会出现时缺席 —— **"错过机会"和"乱开仓"是同一量级的失败。**
   */
  assert.equal(clampNextCheckMinutes(0), MIN_NEXT_CHECK_MINUTES);
  assert.equal(clampNextCheckMinutes(-10), MIN_NEXT_CHECK_MINUTES);
  assert.equal(clampNextCheckMinutes(0.1), MIN_NEXT_CHECK_MINUTES);
  assert.equal(clampNextCheckMinutes(99999), MAX_NEXT_CHECK_MINUTES);
  assert.equal(clampNextCheckMinutes(1337), MAX_NEXT_CHECK_MINUTES, '1440 太长了，钳到 120');
  assert.equal(clampNextCheckMinutes(60), 60, '范围内的值原样保留');

  /* 非数字一律视为"它没提"，而不是当成 0（那会变成疯狂空转）。 */
  assert.equal(clampNextCheckMinutes('30'), undefined);
  assert.equal(clampNextCheckMinutes(Number.NaN), undefined);
  assert.equal(clampNextCheckMinutes(Number.POSITIVE_INFINITY), undefined);
  assert.equal(clampNextCheckMinutes(null), undefined);
  assert.equal(clampNextCheckMinutes(undefined), undefined);

  /* 经过钳制之后，延迟永远落在合法区间里。 */
  for (const raw of [0, -5, 0.4, 1, 120, 121, 100000]) {
    const ms = nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 30, requestedMinutes: raw });
    assert.ok(
      ms >= MIN_NEXT_CHECK_MINUTES * 60_000 && ms <= MAX_NEXT_CHECK_MINUTES * 60_000,
      `提出的 ${raw} 分钟被钳成了 ${ms / 60_000} 分钟，越界了`,
    );
  }
});

test('失败轮次仍优先于它要求的长时间 —— 抖动时不该被它拖慢', () => {
  /*
   * 它说"120 分钟后再看"，而上游这几分钟刚抖过 —— 那种情况下
   * **不能**因为它的要求就把重试拖到两小时后。
   * "提前永远不变成推后"这条既有不变量在这里同样成立。
   */
  assert.equal(
    nextCycleDelayMs({ failed: true, cycleIntervalMinutes: 30, requestedMinutes: 120 }),
    FAILED_CYCLE_RETRY_MS,
    '失败时取 5 分钟与它要求的较小者',
  );
  assert.equal(
    nextCycleDelayMs({ failed: true, cycleIntervalMinutes: 30, requestedMinutes: 2 }),
    2 * 60_000,
    '它要求比 5 分钟更短时以它为准',
  );
});

/* -------------------------------------------------------------------------- */
/*  下一轮什么时候跑 —— 失败时不该等一整个周期                                  */
/* -------------------------------------------------------------------------- */

test('★ 模型调用失败后要【短间隔重试】，而不是等一整个周期', () => {
  /*
   * ## 这条用例是为用户 2026-10-01 的截图写的
   *
   * 控制台上连着两条：
   *
   *     33 分钟前 | 周期 #543 | 失败 · AI 服务不可用
   *      1 小时前 | 周期 #542 | 失败 · AI 服务不可用
   *
   * 上游是**偶发**故障（同轮内已重试 2 次、共 3 次尝试都撞上同一段窗口），
   * 而系统的行为是"失败 → 等一整个周期（默认 30 分钟）→ 下一轮"。
   * 于是**服务商抖动几分钟，代价是一小时**：用户连丢两轮，什么也没发生。
   *
   * 实测同一份日志：#1777 在 05:15 就成功了 —— 上游恢复得很快，
   * 只是没人早一点再问它一次。
   *
   * ⚠️ **这不是"退避"**（退避是"失败了就慢下来"），而是"把一次抖动的影响
   * 限制在几分钟内"。它是**只提前、不推后**：正常轮次仍按周期走。
   */
  const retry = nextCycleDelayMs({ failed: true, cycleIntervalMinutes: 30 });
  assert.equal(retry, FAILED_CYCLE_RETRY_MS);
  assert.ok(retry < 30 * 60_000, '必须比正常周期短，否则这一条就没意义');
  assert.ok(retry >= 60_000, '也不能短到疯狂空转 —— 上游不会在几秒内恢复');
});

test('正常轮次仍按配置的周期走 —— 这条改动不碰成功路径', () => {
  /*
   * 用户在周期长度上有一条明确的原则（"让模型决定用什么时间，不要系统写死"），
   * 所以这里只是**失败时的例外**，成功轮次必须原样使用 `cycleIntervalMinutes`。
   */
  assert.equal(nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 30 }), 30 * 60_000);
  assert.equal(nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 5 }), 5 * 60_000);
  assert.equal(nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 1440 }), 1440 * 60_000);
});

test('周期配置非法时退回 1 分钟下限，而不是算出 NaN/负数', () => {
  /*
   * 下游是 `setTimeout`：`NaN` 会被当成 0（**立刻重跑**，疯狂空转），
   * 负数同理。原来那行 `Math.max(1, minutes) * 60_000` 就是为这个存在的，
   * 抽出来之后这条保护不能丢。
   */
  assert.equal(nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 0 }), 60_000);
  assert.equal(nextCycleDelayMs({ failed: false, cycleIntervalMinutes: -5 }), 60_000);
  assert.equal(nextCycleDelayMs({ failed: false, cycleIntervalMinutes: Number.NaN }), 60_000);
});

test('失败重试也不比正常周期更晚 —— 短周期机器人不该被拖慢', () => {
  /*
   * 一个周期设成 2 分钟的机器人，失败后不该等 5 分钟。
   * 取两者较小的那个：**"提前"永远不该变成"推后"**。
   */
  assert.equal(nextCycleDelayMs({ failed: true, cycleIntervalMinutes: 2 }), 2 * 60_000);
  assert.equal(nextCycleDelayMs({ failed: true, cycleIntervalMinutes: 30 }), FAILED_CYCLE_RETRY_MS);
});

test('★ ai_managed 2.0 动态间隔严格钳在 3–15 分钟（只许加速，不许睡过 15m）', () => {
  assert.equal(
    nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 15, requestedMinutes: 1, mode: 'ai_managed' }),
    MANAGED_MIN_NEXT_CHECK_MINUTES * 60_000,
  );
  assert.equal(
    nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 15, requestedMinutes: 5, mode: 'ai_managed' }),
    5 * 60_000,
  );
  assert.equal(
    nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 15, requestedMinutes: 20, mode: 'ai_managed' }),
    MANAGED_MAX_NEXT_CHECK_MINUTES * 60_000,
  );
  assert.equal(
    nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 15, requestedMinutes: 30, mode: 'ai_managed' }),
    MANAGED_MAX_NEXT_CHECK_MINUTES * 60_000,
  );
  assert.equal(
    nextCycleDelayMs({ failed: false, cycleIntervalMinutes: 15, mode: 'ai_managed' }),
    15 * 60_000,
  );
  assert.equal(
    nextCycleDelayMs({ failed: true, cycleIntervalMinutes: 15, requestedMinutes: 15, mode: 'ai_managed' }),
    FAILED_CYCLE_RETRY_MS,
  );
  assert.equal(
    nextCycleDelayMs({ failed: true, cycleIntervalMinutes: 15, requestedMinutes: 3, mode: 'ai_managed' }),
    3 * 60_000,
  );
});

test('★★★ quant 模式精准对齐周期 K 线收盘后 +3s，且防早触发抖动双发', () => {
  // 20:11:00 UTC → 下一根 15m 收盘对齐 20:15:03（等待 4m03s）
  const at2011 = Date.parse('2026-12-04T12:11:00.000Z');
  const delay1 = nextCycleDelayMs({
    failed: false,
    cycleIntervalMinutes: 15,
    mode: 'quant',
    nowMs: at2011,
  });
  assert.equal(at2011 + delay1, Date.parse('2026-12-04T12:15:03.000Z'));

  // 刚在 12:15:03.005 跑完（耗时 1ms）→ 下一轮对齐 12:30:03.000
  const justAfterClose = Date.parse('2026-12-04T12:15:03.005Z');
  const delay2 = alignDelayToBarCloseMs(justAfterClose, 15);
  assert.equal(justAfterClose + delay2, Date.parse('2026-12-04T12:30:03.000Z'));

  // 定时器早触发 20ms 在 12:15:02.980 跑完 → 距 12:15:03 不足 10s，必须顺延到 12:30:03 杜绝同棒双发
  const earlyJitter = Date.parse('2026-12-04T12:15:02.980Z');
  const delay3 = alignDelayToBarCloseMs(earlyJitter, 15);
  assert.equal(earlyJitter + delay3, Date.parse('2026-12-04T12:30:03.000Z'));

  // 失败轮次仍按 min(5m, alignedDelay) 短重试
  const at1201 = Date.parse('2026-12-04T12:01:00.000Z');
  assert.equal(
    nextCycleDelayMs({ failed: true, cycleIntervalMinutes: 15, mode: 'quant', nowMs: at1201 }),
    FAILED_CYCLE_RETRY_MS,
  );
  // 若距下次整点收盘比 5m 还短（如 12:13:00 → 2m03s），保持更短的整点对齐
  const at1213 = Date.parse('2026-12-04T12:13:00.000Z');
  assert.equal(
    nextCycleDelayMs({ failed: true, cycleIntervalMinutes: 15, mode: 'quant', nowMs: at1213 }),
    2 * 60_000 + QUANT_BAR_CLOSE_OFFSET_MS,
  );
});

test('★★★ P0：quant 重启落在收盘前 <10s（如 12:14:55）或上一棒遗留（12:15:01）时精准对齐 12:15:03，不白跳 15 分钟到 12:30:03', () => {
  const prevBarRun = Date.parse('2026-12-04T12:00:03.000Z');
  const expected121503 = Date.parse('2026-12-04T12:15:03.000Z');
  const expected123003 = Date.parse('2026-12-04T12:30:03.000Z');

  // 1) 12:14:55（距 12:15:03 仅 8s < 10s）：无论是否传入上一棒 lastCycleAtMs，均应精准对齐 12:15:03
  const at121455 = Date.parse('2026-12-04T12:14:55.000Z');
  assert.equal(
    at121455 + alignDelayToBarCloseMs(at121455, 15),
    expected121503,
    '12:14:55 新棒尚未收盘，必须对齐 12:15:03 而非跳过一整根 15m K 线',
  );
  assert.equal(
    at121455 + alignDelayToBarCloseMs(at121455, 15, QUANT_BAR_CLOSE_OFFSET_MS, prevBarRun),
    expected121503,
  );
  assert.equal(
    at121455 +
      nextCycleDelayMs({
        failed: false,
        cycleIntervalMinutes: 15,
        mode: 'quant',
        nowMs: at121455,
        lastCycleAtMs: prevBarRun,
      }),
    expected121503,
  );

  // 2) 12:15:01 启动且 lastCycleAtMs 属于上一棒 12:00:03：本棒未跑过，必须等待 2s 对齐 12:15:03
  const at121501 = Date.parse('2026-12-04T12:15:01.000Z');
  assert.equal(
    at121501 + alignDelayToBarCloseMs(at121501, 15, QUANT_BAR_CLOSE_OFFSET_MS, prevBarRun),
    expected121503,
  );

  // 3) 同一棒 12:15:02.970 已跑完（早触发 30ms 微抖）→ 12:15:02.980 重排时必须顺延到 12:30:03 杜绝双发
  const sameBarJitterRun = Date.parse('2026-12-04T12:15:02.970Z');
  const at121502980 = Date.parse('2026-12-04T12:15:02.980Z');
  assert.equal(
    at121502980 + alignDelayToBarCloseMs(at121502980, 15, QUANT_BAR_CLOSE_OFFSET_MS, sameBarJitterRun),
    expected123003,
  );
});

test('动量狙击（momentum_sniper）60m 整点播报严格对齐整点时钟（:00:03）', () => {
  const at0828 = Date.parse('2027-01-01T00:28:13.000Z');
  const delay = nextCycleDelayMs({
    failed: false,
    cycleIntervalMinutes: 60,
    mode: 'momentum_sniper',
    nowMs: at0828,
    lastCycleAtMs: at0828,
  });
  assert.equal(at0828 + delay, Date.parse('2027-01-01T01:00:03.000Z'));
});

/* -------------------------------------------------------------------------- */
/*  P0-1：portfolio_quant 多实例错峰 + 资金费整点 +20s 偏置 + UTC 04:00 主槽    */
/* -------------------------------------------------------------------------- */

test('★★★ P0-1：portfolioQuantStaggerOffsetMs 确定性按 (traderId % 8) * 2000ms 错峰且安全容错', () => {
  assert.equal(PORTFOLIO_QUANT_STAGGER_SLOTS, 8);
  assert.equal(PORTFOLIO_QUANT_STAGGER_STEP_MS, 2_000);
  assert.equal(FUNDING_BLACKOUT_MAX_DELAY_MS, 35_000);

  for (let id = 0; id < 16; id += 1) {
    assert.equal(portfolioQuantStaggerOffsetMs(id), (id % 8) * 2_000);
  }
  assert.equal(portfolioQuantStaggerOffsetMs(undefined), 0);
  assert.equal(portfolioQuantStaggerOffsetMs(null), 0);
  assert.equal(portfolioQuantStaggerOffsetMs(Number.NaN), 0);
  assert.equal(portfolioQuantStaggerOffsetMs(-1), 14_000, '负数取模仍落在合法非负槽 [0, 14s]');
});

test('★★★ P0-1：00:00 / 08:00 / 16:00 UTC 资金费整点叠加 +20s 避峰偏置，04/12/20 UTC 不加额外偏置', () => {
  const fundingHours = ['00', '08', '16'];
  const quietHours = ['04', '12', '20'];

  for (const h of fundingHours) {
    const ts = Date.parse(`2027-01-02T${h}:00:00.000Z`);
    assert.equal(isFundingSettlementUtcMs(ts), true, `${h}:00 UTC 必须是资金费整点`);
    assert.equal(fundingSettlementExtraOffsetMs(ts), FUNDING_SETTLEMENT_BAR_EXTRA_OFFSET_MS);
    assert.equal(
      portfolioQuantBarCloseOffsetMs(ts, 3),
      QUANT_BAR_CLOSE_OFFSET_MS + 20_000 + 6_000,
      `traderId=3 在 ${h}:00 UTC 偏置必须为 3s + 20s + 6s = 29s`,
    );
  }

  for (const h of quietHours) {
    const ts = Date.parse(`2027-01-02T${h}:00:00.000Z`);
    assert.equal(isFundingSettlementUtcMs(ts), false, `${h}:00 UTC 不是资金费整点`);
    assert.equal(fundingSettlementExtraOffsetMs(ts), 0);
    assert.equal(
      portfolioQuantBarCloseOffsetMs(ts, 3),
      QUANT_BAR_CLOSE_OFFSET_MS + 6_000,
      `traderId=3 在 ${h}:00 UTC 偏置必须为 3s + 6s = 9s`,
    );
  }
});

test('★★★ P0-1：alignPortfolioQuantDelayToBarCloseMs 与 nextCycleDelayMs 在资金费/非资金费整点跨棒无缝切换', () => {
  // 1) traderId=3 (stagger=+6s) 在 07:50:00Z 排期 → 下一根 4h 是 08:00 UTC 资金费整点 → 08:00:29Z (+3s+20s+6s)
  const at0750 = Date.parse('2027-01-02T07:50:00.000Z');
  const d1 = nextCycleDelayMs({
    failed: false,
    cycleIntervalMinutes: 240,
    mode: 'portfolio_quant',
    traderId: 3,
    nowMs: at0750,
  });
  assert.equal(at0750 + d1, Date.parse('2027-01-02T08:00:29.000Z'));

  // 2) 刚在 08:00:28.980Z 早触发微抖跑完（距 08:00:29Z < 10s）→ 顺延到 12:00 UTC（非资金费整点！）→ 必须落 12:00:09Z 而非 12:00:29Z
  const jitter0800 = Date.parse('2027-01-02T08:00:28.980Z');
  const d2 = alignPortfolioQuantDelayToBarCloseMs(jitter0800, 240, {
    traderId: 3,
    lastCycleAtMs: Date.parse('2027-01-02T08:00:28.970Z'),
  });
  assert.equal(jitter0800 + d2, Date.parse('2027-01-02T12:00:09.000Z'));

  // 3) 反向跨棒：04:00:08.980Z（非资金费）早触发微抖 → 顺延到 08:00 UTC（资金费整点！）→ 必须落 08:00:29Z
  const jitter0400 = Date.parse('2027-01-02T04:00:08.980Z');
  const d3 = alignPortfolioQuantDelayToBarCloseMs(jitter0400, 240, {
    traderId: 3,
    lastCycleAtMs: Date.parse('2027-01-02T04:00:08.970Z'),
  });
  assert.equal(jitter0400 + d3, Date.parse('2027-01-02T08:00:29.000Z'));

  // 4) 重启落在 08:00:25Z（距 08:00:29Z 仅 4s < 10s），但上一棒是 04:00:09Z（本棒未跑）→ 精准落在 08:00:29Z，不跳过 4h
  const restart080025 = Date.parse('2027-01-02T08:00:25.000Z');
  const d4 = alignPortfolioQuantDelayToBarCloseMs(restart080025, 240, {
    traderId: 3,
    lastCycleAtMs: Date.parse('2027-01-02T04:00:09.000Z'),
  });
  assert.equal(restart080025 + d4, Date.parse('2027-01-02T08:00:29.000Z'));

  // 5) 失败轮次仍保持 min(5m, normalMs) 短重试，不被拉长到 4h
  assert.equal(
    nextCycleDelayMs({
      failed: true,
      cycleIntervalMinutes: 240,
      mode: 'portfolio_quant',
      traderId: 3,
      nowMs: at0750,
    }),
    FAILED_CYCLE_RETRY_MS,
  );
  // 若距下根资金费整点比 5m 更近（07:58:00Z → 2m29s），保持更短整点对齐
  const at0758 = Date.parse('2027-01-02T07:58:00.000Z');
  assert.equal(
    nextCycleDelayMs({
      failed: true,
      cycleIntervalMinutes: 240,
      mode: 'portfolio_quant',
      traderId: 3,
      nowMs: at0758,
    }),
    2 * 60_000 + 29_000,
  );
});

test('★★★ P0-1：UTC 04:00 24h 主调仓槽零漂移、无竞态且失败补齐后次日精准归位', () => {
  assert.equal(PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR, 4);

  const day1Slot = Date.parse('2027-01-01T04:00:00.000Z');
  const day2Slot = Date.parse('2027-01-02T04:00:00.000Z');
  const day3Slot = Date.parse('2027-01-03T04:00:00.000Z');

  // 边界前 1ms 仍属前一日 04:00 槽；精确 04:00:00Z 翻入当日 04:00 槽
  assert.equal(currentPrimaryRebalanceSlotMs(day2Slot - 1), day1Slot);
  assert.equal(nextPrimaryRebalanceSlotMs(day2Slot - 1), day2Slot);
  assert.equal(currentPrimaryRebalanceSlotMs(day2Slot), day2Slot);
  assert.equal(nextPrimaryRebalanceSlotMs(day2Slot), day3Slot);
  assert.equal(currentPrimaryRebalanceSlotMs(Date.parse('2027-01-02T23:59:59.999Z')), day2Slot);
  assert.equal(currentPrimaryRebalanceSlotMs(Date.parse('2027-01-03T03:59:59.999Z')), day2Slot);

  // 1) 新机冷启动（lastRebalanceMs = 0）：立即到期
  const fresh = evaluatePrimaryRebalanceSlot({
    nowMs: Date.parse('2027-01-02T12:00:05.000Z'),
    lastRebalanceMs: 0,
  });
  assert.equal(fresh.due, true);
  assert.equal(fresh.reason, 'initial');
  assert.equal(fresh.currentSlotMs, day2Slot);
  assert.equal(fresh.nextSlotMs, day3Slot);

  // 2) 存量锁死在 UTC 12:00 的机器人，进入次日 UTC 04:00:05Z 立即归位触发，随后 08/12/16/20/00Z 全静默
  const legacyAt12 = Date.parse('2027-01-01T12:00:03.000Z');
  const atDay2_040005 = Date.parse('2027-01-02T04:00:05.000Z');
  const resync = evaluatePrimaryRebalanceSlot({ nowMs: atDay2_040005, lastRebalanceMs: legacyAt12 });
  assert.equal(resync.due, true);
  assert.equal(resync.reason, 'slot_due');

  for (const h of ['08', '12', '16', '20']) {
    const quiet = evaluatePrimaryRebalanceSlot({
      nowMs: Date.parse(`2027-01-02T${h}:00:25.000Z`),
      lastRebalanceMs: atDay2_040005,
    });
    assert.equal(quiet.due, false, `完成 day2 04:00 槽后 ${h}:00Z 不得重跑`);
    assert.equal(quiet.reason, 'already_completed');
  }

  // 3) 零漂移证明：day2 04:00 故障延至 08:00:25Z 补齐，day3 04:00:05Z 仍精确归位触发（绝不漂成 08:00！）
  const lateCatchupDay2 = Date.parse('2027-01-02T08:00:25.000Z');
  const day3OnTime = evaluatePrimaryRebalanceSlot({
    nowMs: Date.parse('2027-01-03T04:00:05.000Z'),
    lastRebalanceMs: lateCatchupDay2,
  });
  assert.equal(day3OnTime.due, true, '昨日 08:00 补齐后，次日 04:00 槽必须零漂移精准归位');
  assert.equal(day3OnTime.currentSlotMs, day3Slot);

  // 4) 带 earlyToleranceMs=5s 早触发落盘后，08:00Z 绝不竞态双发
  const earlyTrigger = day2Slot - 2_000; // 03:59:58Z
  const earlyEval = evaluatePrimaryRebalanceSlot({
    nowMs: earlyTrigger,
    lastRebalanceMs: day1Slot + 5_000,
    earlyToleranceMs: 5_000,
  });
  assert.equal(earlyEval.due, true);
  assert.equal(earlyEval.currentSlotMs, day2Slot);
  const laterAt08 = evaluatePrimaryRebalanceSlot({
    nowMs: Date.parse('2027-01-02T08:00:25.000Z'),
    lastRebalanceMs: earlyTrigger,
    earlyToleranceMs: 5_000,
  });
  assert.equal(laterAt08.due, false, '容差内早触发落盘后在 08:00Z 绝不可竞态双发');
});

test('★★★ P0-1：evaluateFourSleevePhaseLock 检测单引擎失步并在同槽补齐后永久锁回 UTC 04:00 同相', () => {
  const day1_040005 = Date.parse('2027-01-01T04:00:05.000Z');
  const day2_040005 = Date.parse('2027-01-02T04:00:05.000Z');
  const day2_040505 = Date.parse('2027-01-02T04:05:05.000Z');
  const day2_080025 = Date.parse('2027-01-02T08:00:25.000Z');
  const day3_040005 = Date.parse('2027-01-03T04:00:05.000Z');

  // 场景 A：day2 04:00:05 正常到期，四引擎同相一起触发
  const syncDue = evaluateFourSleevePhaseLock({
    nowMs: day2_040005,
    lastTrendRebalanceMs: day1_040005,
    lastCarryRebalanceMs: day1_040005,
    lastCsmomRebalanceMs: day1_040005,
    lastFlowAttnRebalanceMs: day1_040005,
  });
  assert.equal(syncDue.anyDue, true);
  assert.equal(syncDue.desynced, false);
  assert.equal(syncDue.needTrend, true);
  assert.equal(syncDue.needCarry, true);
  assert.equal(syncDue.needCsmom, true);
  assert.equal(syncDue.needFlowAttn, true);

  // 场景 B：假设 Carry 在 day2 04:00 异常失败，其余 3 引擎已更新为 day2_040005 → 5m 后重试精准检测失步且仅补 Carry
  const partialFail = evaluateFourSleevePhaseLock({
    nowMs: day2_040505,
    lastTrendRebalanceMs: day2_040005,
    lastCarryRebalanceMs: day1_040005,
    lastCsmomRebalanceMs: day2_040005,
    lastFlowAttnRebalanceMs: day2_040005,
  });
  assert.equal(partialFail.anyDue, true);
  assert.equal(partialFail.desynced, true);
  assert.equal(partialFail.needTrend, false);
  assert.equal(partialFail.needCarry, true);
  assert.equal(partialFail.needCsmom, false);
  assert.equal(partialFail.needFlowAttn, false);

  // 场景 C：Carry 在 04:05:05 补齐后，08:00 全静默，次日 day3 04:00 四引擎重新完全同相齐发！
  const quiet08 = evaluateFourSleevePhaseLock({
    nowMs: day2_080025,
    lastTrendRebalanceMs: day2_040005,
    lastCarryRebalanceMs: day2_040505,
    lastCsmomRebalanceMs: day2_040005,
    lastFlowAttnRebalanceMs: day2_040005,
  });
  assert.equal(quiet08.anyDue, false);
  assert.equal(quiet08.desynced, false);

  const day3Sync = evaluateFourSleevePhaseLock({
    nowMs: day3_040005,
    lastTrendRebalanceMs: day2_040005,
    lastCarryRebalanceMs: day2_040505,
    lastCsmomRebalanceMs: day2_040005,
    lastFlowAttnRebalanceMs: day2_040005,
  });
  assert.equal(day3Sync.anyDue, true);
  assert.equal(day3Sync.desynced, false);
  assert.equal(day3Sync.needTrend && day3Sync.needCarry && day3Sync.needCsmom && day3Sync.needFlowAttn, true);
});
