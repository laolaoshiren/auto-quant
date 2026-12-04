/**
 * 前端账目口径、日界基线、非团队失败文案与重构回归守护测试。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { beijingDayStartMs, type EquitySnapshot, type PositionView } from '@aq/shared';
import type { TraderRow } from '../../lib/api';
import {
  computeEffectiveLeverage,
  computeTodayBaseline,
  curveBaselineForTrader,
  nextBeijingMidnightDelayMs,
  ownPositionsOf,
} from './traderPageHelpers';
import { mergeAdjustmentNotes, resolveEmptyDecisionDisplay } from '../decisionZeroState';

function pos(id: number, symbol = 'BTCUSDT', notional = 100): PositionView {
  return {
    id,
    traderId: 1,
    symbol,
    side: 'long',
    quantity: 1,
    entryPrice: 100,
    markPrice: 100,
    notional,
    leverage: 10,
    marginType: 'cross',
    marginUsed: 10,
    unrealizedPnl: 1,
    unrealizedPnlPercent: 10,
    peakPnlPercent: 10,
    realizedPnl: 0,
    stopLoss: null,
    takeProfit: null,
    liquidationPrice: null,
    openedAt: '2026-12-01T00:00:00.000Z',
    openReasoning: '',
  };
}

function snap(timestamp: string, equity: number, accountEquity: number): EquitySnapshot {
  return {
    traderId: 1,
    timestamp,
    equity,
    unrealizedPnl: 0,
    openPositions: 0,
    availableBalance: accountEquity,
    marginUsed: 0,
    accountEquity,
    accountUnrealizedPnl: 0,
  };
}

test('★★★ P0 #1：ownPositionsOf 严格排除共享账户他机 id===0 持仓，effectiveLeverage 以 calibratedEquity 为分母', () => {
  const mixed = [pos(101, 'BTCUSDT', 200), pos(0, 'ETHUSDT', 500), pos(0, 'SOLUSDT', 300)];
  const own = ownPositionsOf(mixed);
  assert.deepEqual(
    own.map((p) => p.id),
    [101],
    '★ 必须过滤 id===0 的他机/手动仓位，防止混入名义敞口、杠杆、持仓数与一键全平',
  );
  assert.equal(computeEffectiveLeverage(200, 100), 2);
  assert.equal(computeEffectiveLeverage(200, 0), 0);

  const positionsSrc = readFileSync(
    new URL('../../components/tables/PositionsTable.tsx', import.meta.url),
    'utf8',
  );
  assert.ok(!/<Fragment key=\{position\.id\}>/.test(positionsSrc), '★ 桌面端行不得再用 position.id 作 React key');
  assert.ok(positionsSrc.includes('key={rowKey}'), '★ 桌面端与移动端必须统一使用 rowKey');
});

test('★★★ P0 #2：今日盈亏基线统一走本机器人归属权益 s.equity，并准确计算北京时间跨零点刷新延迟', () => {
  const beforeMidnight = '2026-12-01T15:59:00.000Z'; // 北京 23:59
  const afterMidnight = '2026-12-01T16:05:00.000Z';  // 北京次日 00:05
  const dayStart = beijingDayStartMs(Date.parse(afterMidnight));

  const baseline = computeTodayBaseline(
    [snap(beforeMidnight, 52, 9999), snap(afterMidnight, 55, 10100)],
    dayStart,
  );
  assert.deepEqual(
    baseline,
    { equity: 52, full: true },
    '★ 实盘今日盈亏基线必须取 s.equity 而非共享钱包 accountEquity',
  );

  // 北京 23:59:30 -> 距离次日 00:00:00 为 30s + 50ms
  const delay = nextBeijingMidnightDelayMs(Date.parse('2026-12-01T15:59:30.000Z'));
  assert.equal(delay, 30_050);
});

test('★★★ P2 #8：实盘 account 曲线基线按同账户实盘机器人 committedCapitalOf 对齐，不再误用后建单机 initialEquity', () => {
  const firstBot = {
    id: 1,
    exchangeAccountId: 7,
    dryRun: false,
    createdAt: '2026-11-01T00:00:00.000Z',
    initialEquity: 100,
  } as TraderRow;
  const secondBot = {
    id: 2,
    exchangeAccountId: 7,
    dryRun: false,
    createdAt: '2026-11-10T00:00:00.000Z',
    initialEquity: 185,
  } as TraderRow;
  const paperOnSameAccount = {
    id: 3,
    exchangeAccountId: 7,
    dryRun: true,
    createdAt: '2026-10-01T00:00:00.000Z',
    initialEquity: 5000,
  } as TraderRow;

  const dryRunMap = { 1: false, 2: false, 3: true };
  assert.equal(
    curveBaselineForTrader(secondBot, [firstBot, secondBot, paperOnSameAccount], dryRunMap, 'account', []),
    100,
    '★ 同账户第 2 台实盘机器人的 account 曲线参考线应与账户初始本金（最早实盘 100）对齐，并排除模拟盘',
  );
  assert.equal(
    curveBaselineForTrader(secondBot, [firstBot, secondBot, paperOnSameAccount], dryRunMap, 'attributed', []),
    185,
    '模拟/归属曲线仍使用单机 initialEquity',
  );
});

test('★★★ P2 #7：非团队失败轮不套用「裁决官」观望文案，且风控调整合并读取 outcome.adjustments', () => {
  const nonTeamFailure = resolveEmptyDecisionDisplay({
    rawResponse: '',
    success: false,
    error: '上游网关超时',
  });
  assert.equal(nonTeamFailure.isFailure, true);
  assert.ok(!nonTeamFailure.headline.includes('裁决官'), '非团队失败不得出现裁决官措辞');
  assert.equal(nonTeamFailure.detail, '上游网关超时');

  const teamTruncated = resolveEmptyDecisionDisplay({
    rawResponse: '⚠️ 裁决里的 JSON 数组**没有闭合**（解析失败：输出被截断）',
    success: false,
    error: null,
  });
  assert.equal(teamTruncated.isFailure, true);
  assert.ok(teamTruncated.headline.includes('被截断'));

  assert.deepEqual(
    mergeAdjustmentNotes(['单笔上限裁剪'], ['单笔上限裁剪', '杠杆已降至 5x']),
    ['单笔上限裁剪', '杠杆已降至 5x'],
    '★ 必须同时展示并去重 decision 与 matchedOutcome 的风控调整明细',
  );
});

test('★★ P1 #11/#12 & 死代码清理源码守卫', () => {
  const auditSrc = readFileSync(new URL('../../components/AgentAuditPanel.tsx', import.meta.url), 'utf8');
  assert.ok(auditSrc.includes('deps: [traderId]'), 'AgentAuditPanel 必须补 deps: [traderId]');
  assert.ok(auditSrc.includes('paused: !open || !tabVisible'), 'AgentAuditPanel 折叠或后台页签应暂停轮询');

  const strategySrc = readFileSync(new URL('../StrategyEditorPage.tsx', import.meta.url), 'utf8');
  assert.ok(strategySrc.includes('if (saving || savingRef.current) return null;'), 'StrategyEditorPage save 必须防重入');
  assert.ok(strategySrc.includes('routeChanged || state.kind !== \'ready\''), '切往 /strategy/new 必须重置旧策略状态');

  assert.equal(
    existsSync(new URL('../../components/settings/ExchangeBalanceRail.tsx', import.meta.url)),
    false,
    '★ 死组件 ExchangeBalanceRail.tsx 必须已清理',
  );
});
