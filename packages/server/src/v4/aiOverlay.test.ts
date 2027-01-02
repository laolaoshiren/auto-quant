import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Kline } from '@aq/shared';
import type { DecisionModel } from '../trader/traderHelpers.js';
import {
  V4_AI_EVENT_DEFENSE_COOLDOWN_MS,
  V4_AI_REASONING_MIN_MAX_TOKENS,
  buildV4AiSystemPrompt,
  buildV4AiUserPrompt,
  clampAndApplyV4AiOverlay,
  detectCriticalV4PatrolTrigger,
  evaluateV4AiOverlay,
  parseV4AiOverlayJson,
  summarizeKlineStatsForAi,
} from './aiOverlay.js';

function makeKlines(count: number, basePrice = 100, stepPct = 0.005): Kline[] {
  const bars: Kline[] = [];
  let px = basePrice;
  const startMs = Date.UTC(2026, 0, 1);
  for (let i = 0; i < count; i += 1) {
    const open = px;
    const close = px * (1 + stepPct);
    bars.push({
      openTime: startMs + i * 4 * 3_600_000,
      closeTime: startMs + (i + 1) * 4 * 3_600_000 - 1,
      open,
      high: Math.max(open, close) * 1.01,
      low: Math.min(open, close) * 0.99,
      close,
      volume: 1000,
      quoteVolume: close * 1000,
      trades: 100,
      takerBuyBase: 500,
      takerBuyQuote: close * 500,
    });
    px = close;
  }
  return bars;
}

describe('V4.5 可选 AI 投委协同叠加层（aiOverlay）', () => {
  it('parseV4AiOverlayJson 支持纯 JSON、markdown 围栏与前置杂文本，并过滤非法动作与 keep', () => {
    const fenced = [
      '分析完毕，如下：',
      '```json',
      JSON.stringify({
        portfolioRiskMultiplier: 0.85,
        marketRegimeVerdict: 'CPI 前谨慎降险',
        summary: '宏观数据发布前适度降低总风险预算，剔除暴雷标的。',
        adjustments: [
          { symbol: 'solusdt', action: 'veto', evidenceTag: 'coin_news', reason: '主网宕机快讯' },
          { symbol: 'BTCUSDT', action: 'keep', evidenceTag: 'quant_core', reason: '维持不变' },
          { symbol: 'ETHUSDT', action: 'boost', evidenceTag: 'regime_alignment', reason: '三引擎共振' },
          { symbol: 'XRPUSDT', action: 'flip_short', evidenceTag: 'macro_event', reason: '非法动作' },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = parseV4AiOverlayJson(fenced);
    assert.ok(parsed);
    assert.equal(parsed.portfolioRiskMultiplier, 0.85);
    assert.equal(parsed.marketRegimeVerdict, 'CPI 前谨慎降险');
    assert.equal(parsed.adjustments.length, 2);
    assert.equal(parsed.adjustments[0]?.symbol, 'SOLUSDT');
    assert.equal(parsed.adjustments[0]?.action, 'veto');
    assert.equal(parsed.adjustments[1]?.symbol, 'ETHUSDT');
    assert.equal(parsed.adjustments[1]?.action, 'boost');

    assert.equal(parseV4AiOverlayJson(''), null);
    assert.equal(parseV4AiOverlayJson('纯文字没有括号'), null);
  });

  it('clampAndApplyV4AiOverlay 严格钳制全局乘数、防发明池外币、绝不反手且遵守数量上限', () => {
    const trend = new Map<string, number>([
      ['BTCUSDT', 0.25],
      ['ETHUSDT', 0.20],
      ['SOLUSDT', -0.15],
      ['BNBUSDT', 0.12],
    ]);
    const carry = new Map<string, number>([
      ['DOGEUSDT', -0.10],
      ['XRPUSDT', 0.10],
      ['AVAXUSDT', -0.10],
      ['LINKUSDT', 0.10],
    ]);
    const csmom = new Map<string, number>([
      ['ADAUSDT', 0.08],
      ['DOTUSDT', -0.08],
      ['NEARUSDT', 0.08],
      ['APTUSDT', -0.08],
    ]);

    const res = clampAndApplyV4AiOverlay({
      mode: 'rebalance',
      payload: {
        portfolioRiskMultiplier: 3.5, // 超上限应钳到 1.25
        marketRegimeVerdict: '强趋势',
        summary: '测试钳制',
        adjustments: [
          { symbol: 'FAKECOINUSDT', action: 'boost', evidenceTag: 'coin_news', reason: '池外幻觉币' },
          { symbol: 'SOLUSDT', action: 'veto', evidenceTag: 'coin_news', reason: '否决1' },
          { symbol: 'DOGEUSDT', action: 'veto', evidenceTag: 'coin_news', reason: '否决2' },
          { symbol: 'AVAXUSDT', action: 'veto', evidenceTag: 'coin_news', reason: '否决3' },
          { symbol: 'DOTUSDT', action: 'veto', evidenceTag: 'coin_news', reason: '否决4超上限应忽略' },
          { symbol: 'BTCUSDT', action: 'boost', evidenceTag: 'regime_alignment', reason: '增权1' },
          { symbol: 'ETHUSDT', action: 'cut_half', evidenceTag: 'vol_shock', reason: '减半1' },
        ],
      },
      trendWeights: trend,
      carryWeights: carry,
      csmomWeights: csmom,
    });

    assert.equal(res.portfolioRiskMultiplier, 1.0, 'P0-4: 全局风险乘数硬夹紧 <= 1.00，绝不击穿 Dual-Pod 风控帽');
    assert.equal(res.vetoCount, 3, '12 币组合最多否决 3 个（25% 上限）');
    assert.equal(res.cutCount, 1);
    assert.equal(res.boostCount, 0, 'P0-4: 禁用正向 boost 放大');
    assert.equal(res.trendWeights.has('FAKECOINUSDT'), false);
    assert.equal(res.trendWeights.has('SOLUSDT'), false, 'veto 归零移除');
    assert.equal(res.csmomWeights.get('DOTUSDT'), -0.08, '超额第 4 个 veto 必须被忽略');
    assert.ok(Math.abs((res.trendWeights.get('BTCUSDT') ?? 0) - 0.25) < 1e-6, 'BTC boost 不得放大原权重');
    assert.ok(Math.abs((res.trendWeights.get('ETHUSDT') ?? 0) - 0.10) < 1e-6, 'ETH 减半 0.5×');
    assert.ok((res.trendWeights.get('BTCUSDT') ?? 0) > 0, '绝不翻转多空方向');
    assert.deepEqual(res.vetoedSymbols, ['SOLUSDT', 'DOGEUSDT', 'AVAXUSDT']);
    assert.ok(res.forceRebalanceSymbols.includes('ETHUSDT'), 'cut_half 标的必须进入强防御穿透死区集合');
    assert.equal(res.forcePortfolioDefenseRebalance, false);
  });

  it('P0-4: 原生 4 引擎 FlowAttn 钳制 + 中性舱只降不升对称配平 + portfolioRiskMultiplier<=0.75 全组合穿透死区', () => {
    const trend = new Map<string, number>([['BTCUSDT', 0.30]]);
    const carry = new Map<string, number>([
      ['SOLUSDT', 0.20],
      ['ETHUSDT', 0.20],
      ['XRPUSDT', -0.20],
      ['ADAUSDT', -0.20],
    ]);
    const csmom = new Map<string, number>([
      ['STRKUSDT', 0.15],
      ['OPUSDT', -0.15],
    ]);
    const flowAttn = new Map<string, number>([
      ['SUIUSDT', 0.12],
      ['NEARUSDT', 0.12],
      ['LINKUSDT', -0.12],
      ['LTCUSDT', -0.12],
    ]);

    const res = clampAndApplyV4AiOverlay({
      mode: 'rebalance',
      payload: {
        portfolioRiskMultiplier: 0.70,
        marketRegimeVerdict: '宏观避险降杠',
        summary: '否决单侧 FlowAttn 与 Carry 雷区并整体防御降杠。',
        adjustments: [
          { symbol: 'SOLUSDT', action: 'veto', evidenceTag: 'coin_news', reason: 'Carry 多腿暴雷' },
          { symbol: 'SUIUSDT', action: 'cut_half', evidenceTag: 'vol_shock', reason: 'FlowAttn 多腿减半' },
          { symbol: 'BTCUSDT', action: 'boost', evidenceTag: 'regime_alignment', reason: '应被拒绝' },
        ],
      },
      trendWeights: trend,
      carryWeights: carry,
      csmomWeights: csmom,
      flowAttnWeights: flowAttn,
      dualPodWeights: { trend, carry, csmom, flowAttn },
      openSymbols: new Set(['BTCUSDT', 'SOLUSDT', 'SUIUSDT', 'XRPUSDT']),
    });

    assert.equal(res.portfolioRiskMultiplier, 0.70);
    assert.equal(res.boostCount, 0);
    assert.equal(res.vetoCount, 1);
    assert.equal(res.cutCount, 1);
    assert.deepEqual(res.vetoedSymbols, ['SOLUSDT']);
    assert.equal(res.forcePortfolioDefenseRebalance, true, '乘数 <= 0.75 必须激活全组合穿透死区标志');
    assert.ok(res.forceRebalanceSymbols.includes('BTCUSDT'));
    assert.ok(res.forceRebalanceSymbols.includes('SUIUSDT'));

    // Carry 原先多空各 0.40；SOLUSDT veto 后多头剩 0.20，空头须只降不升压缩至 -0.20（单腿各 -0.10）
    assert.equal(res.carryWeights.has('SOLUSDT'), false);
    assert.ok(Math.abs((res.carryWeights.get('ETHUSDT') ?? 0) - 0.20) < 1e-6);
    assert.ok(Math.abs((res.carryWeights.get('XRPUSDT') ?? 0) + 0.10) < 1e-6, 'Carry 空侧必须对称压缩保中性');
    assert.ok(Math.abs((res.carryWeights.get('ADAUSDT') ?? 0) + 0.10) < 1e-6);

    // FlowAttn 原先多空各 0.24；SUIUSDT cut_half 后多头剩 0.18，空头须压缩至 -0.18（单腿各 -0.09）
    assert.ok(Math.abs((res.flowAttnWeights.get('SUIUSDT') ?? 0) - 0.06) < 1e-6);
    assert.ok(Math.abs((res.flowAttnWeights.get('NEARUSDT') ?? 0) - 0.12) < 1e-6);
    assert.ok(Math.abs((res.flowAttnWeights.get('LINKUSDT') ?? 0) + 0.09) < 1e-6);
    assert.ok(Math.abs((res.flowAttnWeights.get('LTCUSDT') ?? 0) + 0.09) < 1e-6);

    // scaledDualPodWeights 额外乘以 portfolioRiskMultiplier = 0.70 且绝不超原始权重
    assert.ok(res.scaledDualPodWeights);
    assert.ok(Math.abs((res.scaledDualPodWeights!.trend.get('BTCUSDT') ?? 0) - 0.21) < 1e-6);
    assert.ok(Math.abs((res.scaledDualPodWeights!.carry.get('ETHUSDT') ?? 0) - 0.14) < 1e-6);
    assert.ok(Math.abs((res.scaledDualPodWeights!.carry.get('XRPUSDT') ?? 0) + 0.07) < 1e-6);
    assert.ok(Math.abs((res.scaledDualPodWeights!.flowAttn.get('SUIUSDT') ?? 0) - 0.042) < 1e-6);
    assert.ok(Math.abs((res.scaledDualPodWeights!.flowAttn.get('LINKUSDT') ?? 0) + 0.063) < 1e-6);
  });

  it('event_defense 模式严格限制乘数 ≤1.00、禁止 boost 且只允许对当前持仓降险', () => {
    const trend = new Map<string, number>([
      ['BTCUSDT', 0.25],
      ['ETHUSDT', 0.20],
    ]);
    const res = clampAndApplyV4AiOverlay({
      mode: 'event_defense',
      payload: {
        portfolioRiskMultiplier: 1.20,
        marketRegimeVerdict: '紧急防御',
        summary: '防御测试',
        adjustments: [
          { symbol: 'BTCUSDT', action: 'boost', evidenceTag: 'regime_alignment', reason: '防御态禁增权' },
          { symbol: 'ETHUSDT', action: 'veto', evidenceTag: 'coin_news', reason: '未持仓不可操作' },
        ],
      },
      trendWeights: trend,
      carryWeights: new Map(),
      csmomWeights: new Map(),
      openSymbols: new Set(['BTCUSDT']),
    });
    assert.equal(res.portfolioRiskMultiplier, 1.0);
    assert.equal(res.boostCount, 0);
    assert.equal(res.vetoCount, 0);
    assert.equal(res.trendWeights.get('BTCUSDT'), 0.25);
  });

  it('detectCriticalV4PatrolTrigger 正确识别高危宏观与持仓下架事件并遵守 3h 冷却', () => {
    const nowMs = Date.UTC(2026, 11, 29, 8, 0, 0);
    const held = new Set(['SOLUSDT', 'BTCUSDT']);

    // 空仓不触发
    assert.equal(
      detectCriticalV4PatrolTrigger({
        openSymbols: new Set(),
        lastEventDefenseMs: 0,
        nowMs,
        eventItems: [
          { severity: 'critical', category: 'macro_calendar', title: 'FOMC 紧急加息', symbols: [] },
        ],
      }).triggered,
      false,
    );

    // 冷却期内不触发
    assert.equal(
      detectCriticalV4PatrolTrigger({
        openSymbols: held,
        lastEventDefenseMs: nowMs - V4_AI_EVENT_DEFENSE_COOLDOWN_MS + 60_000,
        nowMs,
        eventItems: [
          { severity: 'critical', category: 'macro_calendar', title: 'FOMC 紧急加息', symbols: [] },
        ],
      }).triggered,
      false,
    );

    // 命中持仓下架公告 -> 触发
    const hit = detectCriticalV4PatrolTrigger({
      openSymbols: held,
      lastEventDefenseMs: 0,
      nowMs,
      eventItems: [
        {
          severity: 'warn',
          category: 'exchange_delist',
          title: '币安将于明日下架 SOLUSDT 合约',
          symbols: ['SOLUSDT'],
          expiresAt: new Date(nowMs + 3_600_000).toISOString(),
        },
      ],
    });
    assert.equal(hit.triggered, true);
    assert.ok(hit.summary?.includes('SOLUSDT'));

    // 已过期事件 -> 不触发
    assert.equal(
      detectCriticalV4PatrolTrigger({
        openSymbols: held,
        lastEventDefenseMs: 0,
        nowMs,
        eventItems: [
          {
            severity: 'critical',
            category: 'macro_calendar',
            title: '过期 CPI',
            symbols: [],
            expiresAt: new Date(nowMs - 1000).toISOString(),
          },
        ],
      }).triggered,
      false,
    );
  });

  it('evaluateV4AiOverlay 在首轮空正文截断后自动重试并成功，不压低客户端大输出预算', async () => {
    let calls = 0;
    const seenMaxTokens: Array<number | undefined> = [];
    const mockModel: DecisionModel = {
      outputBudgetTokens: 131_072,
      complete: async (_sys, _usr, opts) => {
        calls += 1;
        seenMaxTokens.push(opts?.maxTokens);
        if (calls === 1) {
          return {
            text: '',
            latencyMs: 120,
            usage: { promptTokens: 800, completionTokens: 1600, reasoningTokens: 1600 },
          };
        }
        return {
          text: JSON.stringify({
            portfolioRiskMultiplier: 0.9,
            marketRegimeVerdict: '温和防御',
            summary: '轻微降低风险预算至 0.90x。',
            adjustments: [],
          }),
          latencyMs: 200,
          usage: { promptTokens: 850, completionTokens: 120 },
        };
      },
    };

    const outcome = await evaluateV4AiOverlay({
      mode: 'rebalance',
      cycleNumber: 1,
      profileLabel: '智能动态 · 旗舰',
      equityUsd: 1000,
      currentDrawdownPct: 1.2,
      realizedVolPct: 38.4,
      targetVolPct: 40,
      volScale: 1.04,
      ddBrakeScale: 1.0,
      regimeLabel: '均衡复合增长',
      netBetaToBtc: 0.25,
      candidates: [
        {
          symbol: 'BTCUSDT',
          side: 'long',
          netWeight: 0.22,
          trendContribution: 0.22,
          carryContribution: 0,
          csmomContribution: 0,
          ret24hPct: 2.1,
          ret5dPct: 5.4,
          ret7dPct: 7.2,
          dd30dPct: -3.5,
          dailyVolPct: 2.8,
          funding7dPct: 0.08,
          isOpen: false,
          openPnlPct: null,
        },
      ],
      eventRadarContext: null,
      intelBriefText: null,
      derivativesFlowText: null,
      model: mockModel,
      modelLabel: 'workbuddy/deepseek-v4.1-flash',
    });

    assert.equal(calls, 2);
    assert.equal(seenMaxTokens[0], undefined, '客户端已有 131k 预算时绝不覆写压低');
    assert.ok((seenMaxTokens[1] ?? 0) >= V4_AI_REASONING_MIN_MAX_TOKENS * 2);
    assert.equal(outcome.status, 'applied');
    assert.equal(outcome.portfolioRiskMultiplier, 0.9);
    assert.equal(outcome.promptTokens, 1650);
    assert.equal(outcome.completionTokens, 1720);
  });

  it('evaluateV4AiOverlay 在模型抛错时严格 Fail-Open 回落纯量化 1.00x', async () => {
    const brokenModel: DecisionModel = {
      complete: async () => {
        throw new Error('503 upstream overloaded');
      },
    };
    const outcome = await evaluateV4AiOverlay({
      mode: 'rebalance',
      cycleNumber: 2,
      profileLabel: '智能动态 · 旗舰',
      equityUsd: 100,
      currentDrawdownPct: 0,
      realizedVolPct: 35,
      targetVolPct: 40,
      volScale: 1.1,
      ddBrakeScale: 1.0,
      regimeLabel: '强趋势驱动',
      netBetaToBtc: 0.4,
      candidates: [],
      eventRadarContext: null,
      intelBriefText: null,
      derivativesFlowText: null,
      model: brokenModel,
      modelLabel: 'workbuddy/deepseek-v4.1-flash',
    });

    assert.equal(outcome.status, 'fallback');
    assert.equal(outcome.portfolioRiskMultiplier, 1.0);
    assert.deepEqual(outcome.adjustments, []);
    assert.ok(outcome.error?.includes('503'));
  });

  it('summarizeKlineStatsForAi 与 V5 四引擎提示词构建稳定无异常（含 flowAttnWeight 与向后兼容）', () => {
    const bars = makeKlines(60, 100, 0.002);
    const stats = summarizeKlineStatsForAi(bars);
    assert.ok(stats.ret24hPct !== null && stats.ret24hPct > 0);
    assert.ok(stats.ret5dPct !== null && stats.ret5dPct > stats.ret24hPct);
    assert.ok(stats.ret7dPct !== null && stats.ret7dPct > stats.ret5dPct);
    assert.ok(stats.dd30dPct !== null && stats.dd30dPct <= 0);

    const sys = buildV4AiSystemPrompt('event_defense');
    assert.ok(sys.includes('紧急避险'));
    assert.ok(sys.includes('AutoQuant 量化组合（v5.1 四引擎'));
    assert.ok(sys.includes('FlowAttn'));
    assert.equal(sys.includes('V4.5'), false);
    assert.equal(sys.includes('三引擎'), false);

    const usr = buildV4AiUserPrompt({
      mode: 'rebalance',
      cycleNumber: 3,
      profileLabel: '智能动态 · 旗舰',
      equityUsd: 500,
      currentDrawdownPct: 2.5,
      realizedVolPct: 36,
      targetVolPct: 40,
      volScale: 1.1,
      ddBrakeScale: 1.0,
      regimeLabel: '均衡复合增长',
      netBetaToBtc: 0.15,
      candidates: [
        {
          symbol: 'SOLUSDT',
          side: 'long',
          netWeight: 0.28,
          trendContribution: 0.10,
          carryContribution: 0.08,
          csmomContribution: 0.04,
          flowAttnWeight: 0.06,
          ret24hPct: 3.2,
          ret5dPct: 8.1,
          ret7dPct: 11.4,
          dd30dPct: -4.2,
          dailyVolPct: 4.1,
          funding7dPct: 0.05,
          isOpen: true,
          openPnlPct: 5.5,
        },
        {
          symbol: 'BTCUSDT',
          side: 'long',
          netWeight: 0.15,
          trendContribution: 0.15,
          carryContribution: 0,
          csmomContribution: 0,
          // 省略 flowAttnWeight 保持向后兼容，应渲染为 0
          ret24hPct: 1.1,
          ret5dPct: 2.2,
          ret7dPct: 3.3,
          dd30dPct: -2.0,
          dailyVolPct: 2.5,
          funding7dPct: 0.02,
          isOpen: false,
          openPnlPct: null,
        },
      ],
      eventRadarContext: '宏观：CPI 今晚公布',
      intelBriefText: null,
      derivativesFlowText: null,
    });
    assert.ok(usr.includes('CPI 今晚公布'));
    assert.ok(usr.includes('量化组合四引擎（v5.1）拟定组合清单'));
    assert.ok(usr.includes('Sleeves(T/C/M/F)'));
    assert.ok(usr.includes('SOLUSDT | LONG | +28.0% | 10/8/4/6'));
    assert.ok(usr.includes('BTCUSDT | LONG | +15.0% | 15/0/0/0'));
    assert.equal(usr.includes('V4.5'), false);
    assert.equal(usr.includes('Sleeves(T/C/M)'), false);
  });

  it('stratifies selected Top-N vs bench candidates cleanly in A/B sections so AI focuses vetoes on traded legs', () => {
    const sys = buildV4AiSystemPrompt('rebalance');
    assert.ok(sys.includes('A. 拟入选实盘交易清单'));
    assert.ok(sys.includes('切勿把有限的 veto/cut_half 配额浪费在 B 表'));

    const usr = buildV4AiUserPrompt({
      mode: 'rebalance',
      cycleNumber: 8,
      profileLabel: '智能动态 · 旗舰',
      equityUsd: 1000,
      currentDrawdownPct: 0.2,
      realizedVolPct: 28,
      targetVolPct: 40,
      volScale: 1.0,
      ddBrakeScale: 1.0,
      regimeLabel: '震荡套利收息',
      netBetaToBtc: -0.1,
      maxPositions: 16,
      candidates: [
        {
          symbol: 'ICNTUSDT',
          side: 'long',
          netWeight: 0.087,
          trendContribution: 0,
          carryContribution: 0.07,
          csmomContribution: 0,
          flowAttnContribution: 0.017,
          ret24hPct: -18.2,
          ret5dPct: 7.2,
          ret7dPct: -20.1,
          dd30dPct: -44.5,
          dailyVolPct: 20.9,
          funding7dPct: -6.11,
          isOpen: true,
          openPnlPct: -37.2,
          selectionTier: 'selected',
          plannedAction: 'add',
        },
        {
          symbol: 'STRKUSDT',
          side: 'long',
          netWeight: 0.06,
          trendContribution: 0,
          carryContribution: 0.04,
          csmomContribution: 0.02,
          flowAttnContribution: 0,
          ret24hPct: 5.5,
          ret5dPct: 12.1,
          ret7dPct: 8.4,
          dd30dPct: -15,
          dailyVolPct: 8.2,
          funding7dPct: -0.1,
          isOpen: false,
          openPnlPct: null,
          selectionTier: 'selected',
          plannedAction: 'open',
        },
        {
          symbol: 'TAOUSDT',
          side: 'long',
          netWeight: 0.032,
          trendContribution: 0,
          carryContribution: 0,
          csmomContribution: 0,
          flowAttnContribution: 0.032,
          ret24hPct: -11.9,
          ret5dPct: -10.0,
          ret7dPct: -5.7,
          dd30dPct: -19.4,
          dailyVolPct: 6.4,
          funding7dPct: 0.06,
          isOpen: false,
          openPnlPct: null,
          selectionTier: 'bench',
          plannedAction: 'bench',
        },
      ],
      eventRadarContext: 'Bittensor 疑似遭攻击停止出块',
      intelBriefText: null,
      derivativesFlowText: null,
    });

    const idxA = usr.indexOf('A. 拟入选实盘交易清单（共 2/16 仓');
    const idxB = usr.indexOf('B. 候补观察清单（排在仓位上限外，共 1 币');
    const idxIcnt = usr.indexOf('ICNTUSDT | LONG | +8.7%');
    const idxStrk = usr.indexOf('STRKUSDT | LONG | +6.0%');
    const idxTao = usr.indexOf('TAOUSDT | LONG | +3.2%');
    assert.ok(idxA > 0 && idxB > idxA, '应将拟入选 A 表与候补 B 表清晰分段');
    assert.ok(idxIcnt > idxA && idxIcnt < idxB, '拟加仓持仓 ICNT 必须在 A 表');
    assert.ok(idxStrk > idxA && idxStrk < idxB, '拟新开 STRK 必须在 A 表');
    assert.ok(idxTao > idxB, '排在截断线外的 TAO 必须在 B 表候补区');
    assert.ok(usr.includes('持仓(-37.2%)·拟加仓'));
    assert.ok(usr.includes('拟新开'));
    assert.ok(usr.includes('候补(未入选)'));
  });
});
