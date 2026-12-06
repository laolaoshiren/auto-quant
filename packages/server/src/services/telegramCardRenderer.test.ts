import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDailyReportCardSvg,
  buildDiagnosticsCardSvg,
  buildOverviewCardSvg,
  buildPositionOpenCardSvg,
  buildPositionsCardSvg,
  buildRecentTradesCardSvg,
  buildTradeClosedCardSvg,
  buildTradersControlCardSvg,
  renderDailyReportCard,
  renderDiagnosticsCard,
  renderOverviewCard,
  renderPositionOpenCard,
  renderPositionsCard,
  renderRecentTradesCard,
  renderTradeClosedCard,
  renderTradersControlCard,
  resolveCardFontConfig,
} from './telegramCardRenderer.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertValidSvg(svg: string, label: string): void {
  assert.ok(svg.startsWith('<svg '), `${label} 应以 <svg 开头`);
  assert.ok(svg.endsWith('</svg>'), `${label} 应以 </svg> 结尾`);
  assert.ok(!svg.includes('NaN'), `${label} 不得包含 NaN 坐标`);
  assert.ok(!svg.includes('undefined'), `${label} 不得包含 undefined`);
}

function assertValidPngOrNull(buf: Buffer | null, label: string): void {
  if (resolveCardFontConfig() === null) {
    assert.equal(buf, null, '无可用中文字体时应安全降级返回 null');
    return;
  }
  assert.ok(buf !== null && buf.length > 5_000, `${label} 应产出有效 PNG 字节流`);
  assert.deepEqual(buf.subarray(0, 8), PNG_MAGIC, `${label} 应包含标准 PNG 文件头`);
}

test('TelegramCardRenderer 全部 8 种金融卡片均能生成合法 SVG、安全转义特殊字符并正确栅格化为 PNG', () => {
  const overviewData = {
    timeText: '12-06 08:00',
    alertText: 'CPI 数据公布前波动预警 <High&Risk>',
    alertCritical: false,
    rollups: [
      { label: '实盘合计', isLive: true, equity: 120.5, totalPnl: 20.5, returnPct: 20.5, openCount: 2 },
    ],
    traders: [
      {
        id: 21,
        name: '印钞机 <A&B>',
        isLive: true,
        modeLabel: '智能托管',
        status: 'running',
        statusLabel: '运行中',
        running: true,
        equity: 63.71,
        totalPnl: 13.42,
        returnPct: 26.7,
        unrealizedPnl: 3.05,
        todayNet: 0.53,
        todayTrades: 2,
        openCount: 2,
        winRatePct: 53.3,
        totalTrades: 107,
        sparkline: [61.2, 62.5, 63.1, 61.4, 63.71],
      },
    ],
  };
  const overviewSvg = buildOverviewCardSvg(overviewData);
  assertValidSvg(overviewSvg, 'overview');
  assert.ok(overviewSvg.includes('印钞机 &lt;A&amp;B&gt;'));
  assertValidPngOrNull(renderOverviewCard(overviewData), 'overview');

  const posData = {
    timeText: '12-06 08:00',
    totalCount: 2,
    liveCount: 1,
    liveUpnl: 1.76,
    paperCount: 1,
    paperUpnl: -0.82,
    groups: [
      {
        traderId: 21,
        traderName: '印钞机',
        isLive: true,
        subtotalUpnl: 1.76,
        items: [
          {
            symbolShort: 'TRX',
            isLong: false,
            leverage: 10,
            entryPriceText: '0.25986',
            markPriceText: '0.25472',
            entryPrice: 0.25986,
            markPrice: 0.25472,
            unrealizedPnl: 1.76,
            roePct: 19.7,
            holdText: '17.5h',
            stopLoss: 0.2582,
            stopLossText: '0.2582',
            slDistPct: 1.4,
            lockStatus: 'profit' as const,
            takeProfit: 0.247,
            takeProfitText: '0.2470',
            tpDistPct: 3.0,
          },
        ],
      },
      {
        traderId: 22,
        traderName: '纯量化对照',
        isLive: false,
        subtotalUpnl: -0.82,
        items: [
          {
            symbolShort: 'BNB',
            isLong: false,
            leverage: 10,
            entryPriceText: '420.47',
            markPriceText: '422.80',
            entryPrice: 420.47,
            markPrice: 422.8,
            unrealizedPnl: -0.82,
            roePct: -5.6,
            holdText: '9.0h',
            stopLoss: null,
            stopLossText: '未设',
            slDistPct: null,
            lockStatus: 'missing' as const,
            takeProfit: 351.06,
            takeProfitText: '351.06',
            tpDistPct: 17.0,
          },
        ],
      },
    ],
  };
  const posSvg = buildPositionsCardSvg(posData);
  assertValidSvg(posSvg, 'positions');
  assert.ok(posSvg.includes('已锁盈'));
  assert.ok(posSvg.includes('未设止损'));
  assertValidPngOrNull(renderPositionsCard(posData), 'positions');

  const diagData = {
    traderId: 21,
    traderName: '印钞机',
    isLive: true,
    modeLabel: '智能托管',
    timeText: '12-06 08:00',
    totalTrades: 107,
    wins: 57,
    losses: 50,
    netPnl: 10.37,
    winRatePct: 53.3,
    payoffRatio: 1.25,
    profitFactor: 1.21,
    totalFee: 4.72,
    feeDragPct: 31.3,
    counterfactual: { evaluatedCount: 15, savedLossCount: 8, cutWinnerCount: 3, neutralCount: 4 },
    notes: [{ level: 'warn' as const, text: '漏水口：硬止损' }],
  };
  assertValidSvg(buildDiagnosticsCardSvg(diagData), 'diagnostics');
  assertValidPngOrNull(renderDiagnosticsCard(diagData), 'diagnostics');

  const tradesData = {
    timeText: '12-06 08:00',
    sumNet: 7.93,
    wins: 1,
    losses: 1,
    rows: [
      { symbolShort: 'ETH', isLong: false, leverage: 8, netPnl: 8.0, fee: 0.11, reasonLabel: '追踪止盈', traderName: '纯量化', timeText: '12-05 22:11' },
      { symbolShort: 'NEAR', isLong: false, leverage: 5, netPnl: -0.07, fee: 0.02, reasonLabel: '止损', traderName: '印钞机', timeText: '12-06 01:24' },
    ],
  };
  assertValidSvg(buildRecentTradesCardSvg(tradesData), 'recentTrades');
  assertValidPngOrNull(renderRecentTradesCard(tradesData), 'recentTrades');

  const controlData = {
    timeText: '12-06 08:00',
    runningCount: 1,
    totalCount: 1,
    items: [
      { id: 21, name: '印钞机', isLive: true, modeLabel: '智能托管', cycleMinutes: 5, status: 'running', statusLabel: '运行中', running: true, equity: 63.71, totalPnl: 13.42, returnPct: 26.7, openCount: 2 },
    ],
  };
  assertValidSvg(buildTradersControlCardSvg(controlData), 'tradersControl');
  assertValidPngOrNull(renderTradersControlCard(controlData), 'tradersControl');

  const reportData = {
    title: '今日简报',
    periodLabel: '今日已实现净盈亏',
    periodBadge: '00:00 至今',
    timeText: '12-06 08:00',
    items: [
      { id: 21, name: '印钞机', isLive: true, modeLabel: '智能托管', status: 'running', statusLabel: '运行中', running: true, periodNet: 0.53, periodTrades: 2, periodWinRatePct: 50, periodFee: 0.03, equity: 63.71, totalPnl: 13.42, returnPct: 26.7, openCount: 2 },
    ],
  };
  assertValidSvg(buildDailyReportCardSvg(reportData), 'dailyReport');
  assertValidPngOrNull(renderDailyReportCard(reportData), 'dailyReport');

  const openData = {
    traderName: '印钞机',
    isLive: true,
    symbolShort: 'XMR',
    isLong: false,
    leverage: 8,
    entryPriceText: '250.07',
    notionalUsd: 57,
    stopLossText: '259.50',
    slPct: 3.8,
    takeProfitText: '232.00',
    tpPct: 7.2,
    rr: 1.92,
    equity: 61.94,
    timeText: '12-06 05:58',
  };
  const openSvg = buildPositionOpenCardSvg(openData);
  assertValidSvg(openSvg, 'positionOpen');
  assert.ok(openSvg.includes('保证金 $7.13'), '开仓卡片应直接展示占用保证金（57 ÷ 8 = $7.13）');
  assert.ok(!openSvg.includes('名义 '), '开仓卡片不再默认展示名义价值');
  assertValidPngOrNull(renderPositionOpenCard(openData), 'positionOpen');

  const closedData = {
    traderName: '印钞机',
    isLive: true,
    symbolShort: 'BTC',
    isLong: false,
    leverage: 17,
    netPnl: 5.32,
    fee: 0.14,
    reasonLabel: '追踪止盈',
    holdText: '3.2h',
    equity: 67.26,
    timeText: '12-06 08:00',
  };
  assertValidSvg(buildTradeClosedCardSvg(closedData), 'tradeClosed');
  assertValidPngOrNull(renderTradeClosedCard(closedData), 'tradeClosed');
});
