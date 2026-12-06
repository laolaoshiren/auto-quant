/**
 * 「状态停更 N 秒」这句话什么时候出现（2026-10-17 · 台账 FRD-01）。
 *
 * 三条边界都值得钉住，因为它们各自对应一种**错误的话**：
 * ```
 *   从没成功过   → 说"停更 0 秒"是编的（首屏本来就在加载）
 *   刚好在阈值上 → 阈值是"3 × 轮询间隔"，取不取等号决定了抖动时会不会闪红
 *   早过期       → 必须把"N 秒"和"最后成功 HH:MM:SS"一起给出来，
 *                  只说"停更"而不说多久，操作员无法判断该不该现在动手
 * ```
 * 期望值全部**写死在用例里**（不从 `STALE_POLL_MULTIPLIER` 派生）——
 * 从被测对象自身派生期望值，会让"声明与实现一起错"仍然全绿。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { STALE_POLL_MULTIPLIER, staleWakeDelayMs, staleness } from './staleness';
import { codeOnlyCss as codeOnly } from '../testUtils/cssText.js';

const NOW = Date.parse('2026-10-17T08:00:00+08:00'); // 本地时区 08:00:00

test('★ 从没成功过时不判"停更"，但读取失败要说出来', () => {
  const idle = staleness(null, null, 10_000, NOW);
  assert.deepEqual(idle, { seconds: null, stale: false, failed: false, label: null });

  const failed = staleness(null, '连接被拒绝', 10_000, NOW);
  assert.equal(failed.stale, false, '从没成功过不是"停更"');
  assert.equal(failed.label, '状态读取失败：连接被拒绝', '失败本身仍要说');
});

test('★ 阈值内不吭声（一次抖动不该让状态栏变红）', () => {
  const fresh = staleness(NOW - 2_000, null, 10_000, NOW);
  assert.equal(fresh.seconds, 2);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.label, null);

  /* 推送断开时轮询是 4 秒 → 阈值 12 秒；11 秒仍在阈值内。 */
  const justInside = staleness(NOW - 11_000, '读取超时', 4_000, NOW);
  assert.equal(justInside.stale, false, '阈值内不报停更（虽然这一次失败了）');
  assert.equal(justInside.failed, true, '但"这一次失败"这个事实要带出去');
  assert.equal(justInside.label, null, '阈值内先不打扰');
});

test('★ 超过 3 × 轮询间隔 → 给出"N 秒 + 最后成功时刻"', () => {
  const stale = staleness(NOW - 31_000, '读取超时', 10_000, NOW);
  assert.equal(stale.stale, true);
  assert.equal(stale.seconds, 31);
  assert.equal(stale.label, '状态停更 31 秒 · 最后成功 07:59:29');
});

test('★ 阈值就是 3 倍（改这个倍数必须改本用例）', () => {
  assert.equal(STALE_POLL_MULTIPLIER, 3);
  /* 4 秒轮询、12 秒整：边界上（不取等号）仍算阈值内。 */
  assert.equal(staleness(NOW - 12_000, null, 4_000, NOW).stale, false, '恰好 3 倍不算停更');
  assert.equal(staleness(NOW - 12_001, 'x', 4_000, NOW).stale, true, '超过 3 倍才算');
});

test('★ 时钟倒流（负数秒）不产生负读数', () => {
  const future = staleness(NOW + 5_000, null, 10_000, NOW);
  assert.equal(future.seconds, 0, '本地时钟回拨时显示 0 秒，不显示 -5 秒');
  assert.equal(future.stale, false);
});

test('★★★ staleWakeDelayMs：正常轮询期间不每秒唤醒，仅跨过 3× 阈值才醒来', () => {
  assert.equal(staleWakeDelayMs(null, 10_000, NOW), null, '从未成功加载时不挂定时器');
  assert.equal(staleWakeDelayMs(NOW - 5_000, 10_000, NOW), 25_020, '阈值内只在跨阈值那一刻醒来');
  assert.equal(staleWakeDelayMs(NOW - 30_000, 10_000, NOW), 20, '恰好在边界上仍等待越界');
  assert.equal(staleWakeDelayMs(NOW - 30_001, 10_000, NOW), 0, '已超阈值立即唤醒进入每秒读秒');

  const shellDataSrc = codeOnly(
    readFileSync(new URL('../shell/useShellData.ts', import.meta.url), 'utf8'),
  );
  assert.ok(
    !/useTicker\s*\(\s*1000\s*\)/.test(shellDataSrc),
    '★ useShellData 不得再无条件调用 useTicker(1000) 驱动全壳每秒无效重渲染',
  );
});

test('★★★ 后台标签页刚切回前台的短宽限期内（无报错）不闪假停更，超时或明确报错仍立刻告警', () => {
  const graceUntil = NOW + 3_500;
  /* 后台静置 47 秒切回，立即补拉在途且无错 → 宽限期内不误报 */
  const resuming = staleness(NOW - 47_000, null, 10_000, NOW, graceUntil);
  assert.equal(resuming.stale, false, '宽限期内无报错不闪假停更');
  assert.equal(resuming.label, null);
  assert.equal(staleWakeDelayMs(NOW - 47_000, 10_000, NOW, graceUntil), 3_520, '应在宽限期结束时准点醒来复查');

  /* 若立即补拉明确失败 → 绝不隐瞒，直接告警 */
  const failed = staleness(NOW - 47_000, '连接失败', 10_000, NOW, graceUntil);
  assert.equal(failed.stale, true, '明确报错时不受宽限期掩盖');
  assert.ok(failed.label?.includes('状态停更 47 秒'));

  /* 宽限期满仍未刷新成功 → 正常转入停更告警 */
  const expired = staleness(NOW - 51_000, null, 10_000, graceUntil + 100, graceUntil);
  assert.equal(expired.stale, true, '宽限期满仍未刷新必须告警');
  assert.equal(staleWakeDelayMs(NOW - 51_000, 10_000, graceUntil + 100, graceUntil), 0);
});
