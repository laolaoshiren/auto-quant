import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SniperOverview, SniperPendingEntryView, SniperPositionPlanView } from '@aq/shared';
import {
  SniperBtcBadge,
  SniperPanel,
  computePendingEntryDistances,
  computeSniperRulerGeometry,
} from './SniperPanel';

function makePosition(overrides: Partial<SniperPositionPlanView> = {}): SniperPositionPlanView {
  return {
    symbol: 'SOLUSDT',
    side: 'long',
    stage: 'INITIAL',
    entryPrice: 100,
    markPrice: 98.5,
    initialQty: 2,
    currentQty: 2,
    tp1Qty: 0.9,
    leverage: 5,
    initialSl: 97,
    currentSl: 97,
    bePlusSl: 100.15,
    tp1Price: 103.84,
    shelf2Trigger: 106.42,
    tp2Price: 109,
    initialRiskUsd: 6.2,
    activeHeatUsd: 6.2,
    unrealizedPnlUsd: -3,
    progressToTp1Pct: 0,
    progressToTp2Pct: 0,
    radarScore: 86,
    atr1hPct: 2.1,
    basisPct: 0.03,
    top20Imb: 0.25,
    openedAt: new Date(Date.now() - 30 * 60_000).toISOString(),
    tp1FilledAt: null,
    shelf2TrailedAt: null,
    ...overrides,
  };
}

function makePending(overrides: Partial<SniperPendingEntryView> = {}): SniperPendingEntryView {
  return {
    symbol: 'SUIUSDT',
    side: 'long',
    limitPrice: 2.0,
    markPrice: 2.04,
    qty: 50,
    leverage: 5,
    initialSl: 1.92,
    tp1Price: 2.12,
    tp2Price: 2.24,
    initialRiskUsd: 4.1,
    thesis: '回踩 15m 平台挂多',
    placedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
    elapsedMinutes: 12,
    maxWaitMinutes: 120,
    distToFillPct: 1.96,
    distToTp1Pct: 3.92,
    distToSlPct: 5.88,
    ...overrides,
  };
}

function makeSniperOverview(overrides: Partial<SniperOverview> = {}): SniperOverview {
  const now = Date.now();
  return {
    traderId: 7,
    engineVersion: 'v2.0',
    profileId: 'balanced',
    profileLabel: '平衡狙击',
    aiConfirmEnabled: true,
    aiModelLabel: 'workbuddy/deepseek-v4.1-flash',
    radarIntervalSeconds: 180,
    reportIntervalMinutes: 60,
    contextMemory: {
      turnCount: 6,
      compactedTurnCount: 14,
      hasCompactedSummary: true,
      totalWakeups: 31,
      lastWakeTrigger: 'radar_hit',
      lastWakeAt: new Date(now - 5 * 60_000).toISOString(),
      activeChars: 18_400,
      maxChars: 48_000,
      lastCompactedAtMs: now - 3 * 3_600_000,
      activeMessages: 12,
      maxMessages: 32,
    },
    tokenStats: {
      last24h: {
        totalCycles: 12,
        meteredCycles: 12,
        promptTokens: 80_000,
        cachedTokens: 73_600,
        completionTokens: 4_200,
        reasoningTokens: 0,
        hitRatePct: 92.0,
        costUsd: 0.0124,
      },
      total: {
        totalCycles: 68,
        meteredCycles: 68,
        promptTokens: 520_000,
        cachedTokens: 462_800,
        completionTokens: 25_000,
        reasoningTokens: 0,
        hitRatePct: 89.0,
        costUsd: 0.0842,
      },
    },
    riskMode: 'NORMAL_TURBO',
    cooldownActive: false,
    consecutiveLosses: 0,
    equityUsd: 500,
    targetRiskPct: 4.5,
    maxRiskPct: 5.0,
    openHeatUsd: 6.2,
    openHeatPct: 1.24,
    maxHeatPct: 10,
    openPositionsCount: 1,
    pendingEntriesCount: 1,
    freeRolledCount: 0,
    maxPositions: 3,
    btcContext: {
      price: 92_400.5,
      chg15mPct: 0.38,
      chg1hPct: 1.12,
      bias4h: 'B',
      bias1h: 'B',
      bias15m: 'M',
      tapeAlert: 'none',
    },
    positions: [makePosition()],
    pendingEntries: [makePending()],
    radarCandidates: [],
    lessons: ['突破单必须有 5bps 盘口深度保护', '横盘超 6h 且未及 0.8R 严格触发时间衰减'],
    excludedSymbols: ['RIVERUSDT', 'ICNTUSDT'],
    watchNotes: [
      {
        symbol: 'STRKUSDT',
        side: 'long',
        note: '站稳 0.4250 触发 1s WS 穿价唤醒',
        price: 0.418,
        at: new Date(now - 8 * 60_000).toISOString(),
        atMs: now - 8 * 60_000,
        action: 'wait',
        triggerPrice: 0.425,
        triggerSide: 'above',
        invalidatePrice: 0.398,
        cooldownRemainingSec: 1320,
      },
    ],
    journal: [],
    stats: {
      totalScans: 42,
      radarHits: 9,
      microRejects: 2,
      auditRejects: 1,
      aiRejects: 3,
      aiWaits: 2,
      entriesPlaced: 2,
      limitEntriesPlaced: 1,
      tp1BankedCount: 1,
      shelf2LockedCount: 0,
      tp2GrandSlamCount: 0,
    },
    lastScanAt: new Date(now - 60_000).toISOString(),
    lastUpdatedAt: new Date(now - 30_000).toISOString(),
    ...overrides,
  };
}

describe('SniperPanel geometric ruler & pending distances', () => {
  it('maps true geometric proportions for LONG drawdown and profit states', () => {
    // Entry=100, SL=97, TP1=103.84, Shelf2=106.42, TP2=109 -> total span = 12 (Entry=25%, TP1=57%, Shelf2=78.5%)
    const lossPos = makePosition({ markPrice: 98.5 });
    const gLoss = computeSniperRulerGeometry(lossPos);
    assert.equal(gLoss.slPct, 0);
    assert.equal(gLoss.entryPct, 25);
    assert.equal(gLoss.tp1Pct, 57);
    assert.equal(gLoss.shelf2Pct, 78.5);
    assert.equal(gLoss.tp2Pct, 100);
    assert.equal(gLoss.markPct, 12.5, '浮亏 -0.5R 时现价游标必须位于 SL(0%) 与 Entry(25%) 正中间 12.5%');
    assert.equal(gLoss.inProfit, false);
    assert.equal(gLoss.currentR, -0.5);
    assert.equal(gLoss.fillLeftPct, 12.5);
    assert.equal(gLoss.fillWidthPct, 12.5);
    assert.equal(gLoss.distToSlPct, 1.52);

    const winPos = makePosition({
      stage: 'TP1_BANKED_BE',
      markPrice: 105,
      currentSl: 100.15,
      activeHeatUsd: 0,
    });
    const gWin = computeSniperRulerGeometry(winPos);
    assert.equal(gWin.inProfit, true);
    assert.ok(gWin.markPct > gWin.tp1Pct && gWin.markPct < gWin.shelf2Pct);
    assert.ok(gWin.currentSlPct > gWin.entryPct, 'BE+ 上移止损刻度应位于开仓价右侧');
    assert.equal(gWin.fillLeftPct, 25);
  });

  it('maps true geometric proportions for SHORT drawdown and profit states', () => {
    const shortLoss = makePosition({
      side: 'short',
      entryPrice: 100,
      initialSl: 103,
      currentSl: 103,
      bePlusSl: 99.85,
      tp1Price: 96.16,
      shelf2Trigger: 93.58,
      tp2Price: 91,
      markPrice: 101.5,
    });
    const g = computeSniperRulerGeometry(shortLoss);
    assert.equal(g.entryPct, 25);
    assert.equal(g.tp1Pct, 57);
    assert.equal(g.markPct, 12.5, '空单浮亏 -0.5R 时现价游标同样精确落在 12.5%');
    assert.equal(g.inProfit, false);
    assert.equal(g.currentR, -0.5);
    assert.equal(g.distToSlPct, 1.48);
  });

  it('computes fallback pending entry distances symmetrically for LONG and SHORT', () => {
    const longDist = computePendingEntryDistances(
      makePending({
        side: 'long',
        limitPrice: 100,
        markPrice: 102,
        tp1Price: 106,
        initialSl: 96,
        distToFillPct: undefined,
        distToTp1Pct: undefined,
        distToSlPct: undefined,
      }),
    );
    assert.equal(longDist.distToFillPct, 1.96);
    assert.equal(longDist.distToTp1Pct, 3.92);
    assert.equal(longDist.distToSlPct, 5.88);

    const shortDist = computePendingEntryDistances(
      makePending({
        side: 'short',
        limitPrice: 20,
        markPrice: 19.6,
        tp1Price: 18.8,
        initialSl: 21,
        distToFillPct: undefined,
        distToTp1Pct: undefined,
        distToSlPct: undefined,
      }),
    );
    assert.equal(shortDist.distToFillPct, 2.04);
    assert.equal(shortDist.distToTp1Pct, 4.08);
    assert.equal(shortDist.distToSlPct, 7.14);
  });
});

describe('SniperPanel SSR rendering & modals copy alignment', () => {
  it('renders BTC 4H/1H/15m three-timeframe badge with graceful legacy fallback', () => {
    const threeTf = renderToStaticMarkup(
      createElement(SniperBtcBadge, {
        btc: {
          price: 92_400,
          chg15mPct: 0.38,
          chg1hPct: 1.12,
          bias4h: 'B',
          bias1h: 'S',
          bias15m: 'M',
          tapeAlert: 'none',
        },
      }),
    );
    assert.ok(threeTf.includes('BTC 多/空/震'));

    const legacyTwoTf = renderToStaticMarkup(
      createElement(SniperBtcBadge, {
        btc: {
          price: 92_400,
          chg15mPct: -0.25,
          chg1hPct: -0.8,
          bias1h: 'S',
          bias15m: 'S',
          tapeAlert: 'none',
        },
      }),
    );
    assert.ok(legacyTwoTf.includes('BTC 空/空'));
  });

  it('renders full Stage 2B cockpit: geometric ruler, margin-first, pending distance pills, cache hit rate, char watermark, WAIT triggers & lessons', () => {
    const html = renderToStaticMarkup(
      createElement(SniperPanel, {
        overview: makeSniperOverview({
          positions: [
            makePosition({
              entryPrice: 0.0039,
              markPrice: 0.00384,
              initialSl: 0.0037,
              currentSl: 0.0037,
              bePlusSl: 0.00391,
              tp1Price: 0.00415,
              shelf2Trigger: 0.0043,
              tp2Price: 0.0045,
              currentQty: 100_000,
              leverage: 5,
            }),
          ],
        }),
      }),
    );

    // 顶栏三周期 BTC + Prompt 缓存命中率 + 上下文字符水位条
    assert.ok(html.includes('BTC 多/多/震'));
    assert.ok(html.includes('Prompt 缓存命中'));
    assert.ok(html.includes('92.0%'));
    assert.ok(html.includes('89.0%'));
    assert.ok(html.includes('上下文字符水位'));
    assert.ok(html.includes('18.4K / 48K'));

    // 双向标尺 + 保证金优先 + 价格去末尾 0
    assert.ok(html.includes('保证金 $78.00'), '应优先展示占用保证金');
    assert.ok(html.includes('距SL +3.65%'), '浮亏时必须直观展示距 SL 安全余量');
    assert.ok(html.includes('0.0039'), '价格必须省略末尾无意义 0');
    assert.equal(html.includes('0.00390000'), false, '严禁出现未去零的价格尾巴');

    // pendingEntries 现价与三距徽章
    assert.ok(html.includes('距成交 1.96%'));
    assert.ok(html.includes('距TP1踏空 +3.92%'));
    assert.ok(html.includes('距SL失效 +5.88%'));

    // 折叠面板：WAIT 1s 穿价触发器 + lessons.md + 排雷黑名单
    assert.ok(html.includes('WAIT 1s 穿价触发器 (1)'));
    assert.ok(html.includes('1s 触发 ≥ 0.425'));
    assert.ok(html.includes('失效 0.398'));
    assert.ok(html.includes('冷却 22m'));
    assert.ok(html.includes('自进化守则 &amp; 排雷黑名单'));
    assert.ok(html.includes('守则 2 · 拉黑 2'));
    assert.ok(html.includes('RIVER'));
    assert.ok(html.includes('ICNT'));
    assert.ok(html.includes('突破单必须有 5bps 盘口深度保护'));
  });

  it('guards TraderModals and TraderConfigModal copy: 12 native tools, 240s timeout, pendingEntryTimeoutMinutes=0, zero stale 9-tool copy', () => {
    const createModalSrc = readFileSync(new URL('./TraderModals.tsx', import.meta.url), 'utf8');
    const configModalSrc = readFileSync(new URL('./TraderConfigModal.tsx', import.meta.url), 'utf8');

    for (const [name, src] of [
      ['TraderModals.tsx', createModalSrc],
      ['TraderConfigModal.tsx', configModalSrc],
    ] as const) {
      assert.equal(src.includes('9 个内置工具'), false, `${name} 不得残留过期「9 个内置工具」文案`);
      assert.equal(src.includes('9 个工具'), false, `${name} 不得残留过期「9 个工具」文案`);
      assert.ok(src.includes('12 个原生工具'), `${name} 必须更新为「12 个原生工具」`);
      assert.ok(src.includes('240s'), `${name} 必须对齐单轮超时 240s 说明`);
      assert.ok(
        src.includes('pendingEntryTimeoutMinutes=0'),
        `${name} 必须对齐 pendingEntryTimeoutMinutes=0 说明`,
      );
    }
  });
});
