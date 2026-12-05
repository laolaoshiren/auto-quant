import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyTransfersToHighWaterState,
  computeTransferScanStartMs,
  initHighWaterState,
  parsePersistedHighWaterState,
  TRANSFER_SCAN_SAFETY_LAG_MS,
  type TransferIncomeEvent,
} from './highWaterMark.js';

const T0 = Date.parse('2026-12-01T00:00:00.000Z');

test('★ 盈利高点提现 50%：高水位按比例同步降至当前余额，回撤 0% 不误触熔断', () => {
  const init = initHighWaterState({
    baselinePeak: 2000,
    peakTimestampMs: T0,
    currentRealized: 2000,
    resetAt: null,
    nowMs: T0 + 10_000,
  });

  const res = applyTransfersToHighWaterState(init, {
    currentRealized: 1000,
    transfers: [
      { incomeType: 'TRANSFER', income: '-1000', asset: 'USDT', time: T0 + 60_000, tranId: 101 },
    ],
    fetchSucceeded: true,
    nowMs: T0 + 120_000,
  });

  assert.equal(res.appliedCount, 1);
  assert.equal(res.deltaUsd, -1000);
  assert.ok(Math.abs(res.nextHwm - 1000) < 1e-6, `期望高水位 1000，实际 ${res.nextHwm}`);
  assert.equal(res.nextState.netTransferUsd, -1000);
});

test('★ 周期之间先盈利 +500 再立即提现 -1000：先记入新盈利峰值再等比缩减，回撤仍 0%', () => {
  const init = initHighWaterState({
    baselinePeak: 1500,
    peakTimestampMs: T0,
    currentRealized: 1500,
    resetAt: null,
    nowMs: T0 + 10_000,
  });

  // 交易赚 +500 到 2000，紧接着用户转走 1000，余额落到 1000
  const res = applyTransfersToHighWaterState(init, {
    currentRealized: 1000,
    transfers: [
      { incomeType: 'TRANSFER', income: '-1000', asset: 'USDT', time: T0 + 60_000, tranId: 102 },
    ],
    fetchSucceeded: true,
    nowMs: T0 + 120_000,
  });

  assert.ok(Math.abs(res.nextHwm - 1000) < 1e-6, `期望高水位 1000，实际 ${res.nextHwm}`);
});

test('★ 亏损 20% 状态下提现：按比例缩放高水位，精确保留真实 20% 回撤（既不假放大也不抹掉亏损）', () => {
  const init = initHighWaterState({
    baselinePeak: 1000,
    peakTimestampMs: T0,
    currentRealized: 800,
    resetAt: null,
    nowMs: T0 + 10_000,
  });

  // 800 U 提走 300 U → 剩 500 U；高水位应为 1000 * (500/800) = 625，回撤 (625-500)/625 = 20%
  const res = applyTransfersToHighWaterState(init, {
    currentRealized: 500,
    transfers: [
      { incomeType: 'TRANSFER', income: '-300', asset: 'USDT', time: T0 + 60_000, tranId: 103 },
    ],
    fetchSucceeded: true,
    nowMs: T0 + 120_000,
  });

  assert.ok(Math.abs(res.nextHwm - 625) < 1e-6, `期望高水位 625，实际 ${res.nextHwm}`);
  const ddPct = ((res.nextHwm - 500) / res.nextHwm) * 100;
  assert.ok(Math.abs(ddPct - 20) < 1e-6, `期望保留精确 20% 回撤，实际 ${ddPct.toFixed(4)}%`);
});

test('★ 回撤 10% 时大额提现 1500（2000→1800→300）：回撤保持 10%，不会像加减平移那样算出假 40% 熔断', () => {
  const init = initHighWaterState({
    baselinePeak: 2000,
    peakTimestampMs: T0,
    currentRealized: 1800,
    resetAt: null,
    nowMs: T0 + 10_000,
  });

  const res = applyTransfersToHighWaterState(init, {
    currentRealized: 300,
    transfers: [
      { incomeType: 'TRANSFER', income: '-1500', asset: 'USDT', time: T0 + 60_000, tranId: 104 },
    ],
    fetchSucceeded: true,
    nowMs: T0 + 120_000,
  });

  const ddPct = ((res.nextHwm - 300) / res.nextHwm) * 100;
  assert.ok(Math.abs(ddPct - 10) < 1e-6, `期望维持 10% 回撤，实际 ${ddPct.toFixed(4)}%`);
});

test('★ 小资金回撤 50% 后大额入金（50→25 再充 +5000→5025）：等额平移至 5050，不凭空放大成假亏 $5000', () => {
  const init = initHighWaterState({
    baselinePeak: 50,
    peakTimestampMs: T0,
    currentRealized: 25,
    resetAt: null,
    nowMs: T0 + 10_000,
  });

  const res = applyTransfersToHighWaterState(init, {
    currentRealized: 5025,
    transfers: [
      { incomeType: 'TRANSFER', income: '5000', asset: 'USDT', time: T0 + 60_000, tranId: 105 },
    ],
    fetchSucceeded: true,
    nowMs: T0 + 120_000,
  });

  assert.ok(Math.abs(res.nextHwm - 5050) < 1e-6, `期望高水位 5050，实际 ${res.nextHwm}`);
  const ddPct = ((res.nextHwm - 5025) / res.nextHwm) * 100;
  assert.ok(ddPct < 0.6, `真实亏损 $25 占 $5050 应约 0.50%，实际 ${ddPct.toFixed(4)}%`);
});

test('★ 高点入金（1000 + 1000 → 2000）：高水位平滑抬升至 2000，回撤 0%', () => {
  const init = initHighWaterState({
    baselinePeak: 1000,
    peakTimestampMs: T0,
    currentRealized: 1000,
    resetAt: null,
    nowMs: T0 + 10_000,
  });

  const res = applyTransfersToHighWaterState(init, {
    currentRealized: 2000,
    transfers: [
      { incomeType: 'TRANSFER', income: '1000', asset: 'USDT', time: T0 + 60_000, tranId: 106 },
    ],
    fetchSucceeded: true,
    nowMs: T0 + 120_000,
  });

  assert.ok(Math.abs(res.nextHwm - 2000) < 1e-6);
});

test('★ 单批次混合出入金（全额提空 1000→0 再充值 +500）按时间顺序精确回放', () => {
  const init = initHighWaterState({
    baselinePeak: 1000,
    peakTimestampMs: T0,
    currentRealized: 1000,
    resetAt: null,
    nowMs: T0 + 10_000,
  });

  const res = applyTransfersToHighWaterState(init, {
    currentRealized: 500,
    // 故意倒序传入，验证内部按 time 升序回放
    transfers: [
      { incomeType: 'TRANSFER', income: '500', asset: 'USDT', time: T0 + 120_000, tranId: 108 },
      { incomeType: 'TRANSFER', income: '-1000', asset: 'USDT', time: T0 + 60_000, tranId: 107 },
    ],
    fetchSucceeded: true,
    nowMs: T0 + 180_000,
  });

  assert.equal(res.appliedCount, 2);
  assert.ok(Math.abs(res.nextHwm - 500) < 1e-6, `全提后再充 500，高水位应重置为 500，实际 ${res.nextHwm}`);
});

test('★ 非结算资产划转（如 BNB 手续费抵扣）与非 TRANSFER 流水必须被完全忽略', () => {
  const init = initHighWaterState({
    baselinePeak: 1000,
    peakTimestampMs: T0,
    currentRealized: 1000,
    resetAt: null,
    nowMs: T0 + 10_000,
  });

  const res = applyTransfersToHighWaterState(init, {
    currentRealized: 1000,
    transfers: [
      { incomeType: 'TRANSFER', income: '2.5', asset: 'BNB', time: T0 + 60_000, tranId: 201 },
      { incomeType: 'REALIZED_PNL', income: '-500', asset: 'USDT', time: T0 + 61_000, tranId: 202 },
      { incomeType: 'TRANSFER', income: 'NaN', asset: 'USDT', time: T0 + 62_000, tranId: 203 },
    ],
    fetchSucceeded: true,
    nowMs: T0 + 120_000,
  });

  assert.equal(res.appliedCount, 0);
  assert.equal(res.nextHwm, 1000);
});

test('★ 严格幂等 + 基线前旧转账免疫：重叠窗口重复拉取同一笔 TRANSFER 绝不二次扣减', () => {
  const init = initHighWaterState({
    baselinePeak: 2000,
    peakTimestampMs: T0,
    currentRealized: 2000,
    resetAt: null,
    nowMs: T0 + 10_000,
  });

  const events: TransferIncomeEvent[] = [
    // 早于或等于峰值时刻的旧入金已包含在 baselinePeak 中，必须忽略
    { incomeType: 'TRANSFER', income: '1000', asset: 'USDT', time: T0 - 5_000, tranId: 300 },
    { incomeType: 'TRANSFER', income: '1000', asset: 'USDT', time: T0, tranId: 301 },
    // 峰值后的新出金
    { incomeType: 'TRANSFER', income: '-1000', asset: 'USDT', time: T0 + 60_000, tranId: 302 },
  ];

  const first = applyTransfersToHighWaterState(init, {
    currentRealized: 1000,
    transfers: events,
    fetchSucceeded: true,
    nowMs: T0 + 120_000,
  });
  assert.equal(first.appliedCount, 1);
  assert.ok(Math.abs(first.nextHwm - 1000) < 1e-6);

  // 重复喂完全相同的一批流水，必须幂等跳过
  const second = applyTransfersToHighWaterState(first.nextState, {
    currentRealized: 1000,
    transfers: events,
    fetchSucceeded: true,
    nowMs: T0 + 180_000,
  });
  assert.equal(second.appliedCount, 0);
  assert.ok(Math.abs(second.nextHwm - 1000) < 1e-6);
});

test('★ 持久化解析容错与扫描游标 10 分钟安全重叠', () => {
  assert.equal(parsePersistedHighWaterState(undefined), null);
  assert.equal(parsePersistedHighWaterState('not-json'), null);
  assert.equal(parsePersistedHighWaterState(JSON.stringify({ hwm: -1 })), null);

  const now = T0 + 3_600_000;
  const init = initHighWaterState({
    baselinePeak: 1000,
    peakTimestampMs: T0,
    currentRealized: 1000,
    resetAt: null,
    nowMs: now,
  });
  const after = applyTransfersToHighWaterState(init, {
    currentRealized: 1000,
    transfers: [],
    fetchSucceeded: true,
    nowMs: now,
  });

  const serialized = JSON.stringify(after.nextState);
  const restored = parsePersistedHighWaterState(serialized);
  assert.ok(restored);
  assert.equal(restored!.hwm, 1000);
  const nextScanStart = computeTransferScanStartMs(restored!, now + 60_000);
  assert.ok(
    nextScanStart <= now - TRANSFER_SCAN_SAFETY_LAG_MS,
    '扫描游标应保留至少 10 分钟安全重叠窗口以防交易所流水索引延迟',
  );
});

test('★★★ P0-1 回归：入金后已写快照（snapshotPeakAfterAdjustment 含新入金）绝不可双重累加 HWM 误触熔断', () => {
  const init = initHighWaterState({
    baselinePeak: 1000,
    peakTimestampMs: T0,
    currentRealized: 1000,
    resetAt: null,
    nowMs: T0 + 10_000,
  });

  // 入金 +1000 后余额 2000，且快照表已落库一条 2000（snapshotPeakAfterAdjustment=2000）
  const res = applyTransfersToHighWaterState(init, {
    currentRealized: 2000,
    snapshotPeakAfterAdjustment: 2000,
    transfers: [
      { incomeType: 'TRANSFER', income: '1000', asset: 'USDT', time: T0 + 60_000, tranId: 201 },
    ],
    fetchSucceeded: true,
    nowMs: T0 + 120_000,
  });

  assert.ok(
    Math.abs(res.nextHwm - 2000) < 1e-6,
    `期望 HWM=2000（0% 回撤），修复前会双计成 3000 制造 33.3% 假回撤，实得 ${res.nextHwm}`,
  );
});

test('★★★ P0-1 回归：/income 延迟 1 轮（30s 监控先抬高 state.hwm）后补到 TRANSFER，通过检查点精确回溯不双计', () => {
  const init = initHighWaterState({
    baselinePeak: 50,
    peakTimestampMs: T0,
    currentRealized: 25,
    resetAt: null,
    nowMs: T0 + 10_000,
  });

  // T0+60s 充值 +500（余额 525）；T0+70s 监控先以 allowNetworkSync=false 跑了一次，把 state.hwm 暂抬到 525
  const mid = applyTransfersToHighWaterState(init, {
    currentRealized: 525,
    snapshotPeakAfterAdjustment: 525,
    transfers: [],
    fetchSucceeded: false,
    nowMs: T0 + 70_000,
  });
  assert.equal(mid.nextHwm, 525);

  // T0+120s 正常周期拉到了 T0+60s 的 TRANSFER +500：必须回溯到 T0+60s 之前的检查点 HWM=50，算出 50+500=550，而非 525+500=1025
  const final = applyTransfersToHighWaterState(mid.nextState, {
    currentRealized: 525,
    snapshotPeakAfterAdjustment: 525,
    transfers: [
      { incomeType: 'TRANSFER', income: '500', asset: 'USDT', time: T0 + 60_000, tranId: 202 },
    ],
    fetchSucceeded: true,
    nowMs: T0 + 120_000,
  });
  assert.ok(
    Math.abs(final.nextHwm - 550) < 1e-6,
    `期望回溯转账前 HWM=50 再平移至 550，绝不可双计为 1025，实得 ${final.nextHwm}`,
  );
});
