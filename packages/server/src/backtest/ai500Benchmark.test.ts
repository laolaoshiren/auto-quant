/**
 * AI500 v2 vs AI500 v3 零前视量化回放与前瞻 Rank-IC 对比基准单元测试
 * （`packages/server/src/backtest/ai500Benchmark.test.ts`）
 *
 * 严格离线、确定性、零网络依赖，覆盖核心不变量：
 *   1. 严格零前视偏差：篡改 cutoff 之后的 K 线 / OI / 资金费率 / 衍生品流，
 *      绝不影响 cutoff 及之前的任何 v2/v3 评分、BTC Regime、原型、贴墙状态或选票；
 *   2. `computeForwardWallHeadroom` 多空对称选墙与 `minWallVolumeShare` 过滤精确性；
 *   3. 确定性多行情（`bull_trend` / `range_chop` / `bear_trend`）+ 五大结构场景全量对比，
 *      验证四原型全覆盖、空窗率下降、Rank-IC/ICIR/正 IC 率与中文格式化报表完整性；
 *   4. 专项隔离验证：贴墙高位追高陷阱拦截（v2 strong 放行 vs v3 wallBlocked 硬拦截）
 *      与熊市逆势 OI 诱多过滤（v2 strong 放行 vs v3 显著压分拦截）；
 *   5. 诚实缺陷诊断验证：存在负期望原型或逆宏观漏洞时，`diagnostics` 必须如实上报不粉饰。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { Kline } from '@aq/shared';

import {
  buildMultiRegimeBenchmarkDataset,
  computeForwardWallHeadroom,
  formatAi500BenchmarkReport,
  runAi500Benchmark,
  type BenchmarkDataset,
} from './ai500Benchmark.js';
import { FIFTEEN_MIN_MS, aggregate15mTo4hClosed } from './managedReplay.js';

const BASE_MS = Date.UTC(2026, 9, 15, 0, 0, 0);
const FOUR_HOUR_MS = 4 * 3_600_000;

function makeBar(
  idx: number,
  open: number,
  high: number,
  low: number,
  close: number,
  quoteVolume: number,
  takerBuyRatio: number,
): Kline {
  const mid = (open + close) / 2;
  const volume = mid > 0 ? quoteVolume / mid : 0;
  return {
    openTime: BASE_MS + idx * FIFTEEN_MIN_MS,
    closeTime: BASE_MS + (idx + 1) * FIFTEEN_MIN_MS - 1,
    open,
    high: Math.max(open, close, high),
    low: Math.max(1e-4, Math.min(open, close, low)),
    close,
    volume,
    quoteVolume,
    trades: 200,
    takerBuyBase: volume * takerBuyRatio,
    takerBuyQuote: quoteVolume * takerBuyRatio,
  };
}

function make4hWarmupPrefix(first15: Kline, count: number, stepPct: number): Kline[] {
  const out: Kline[] = [];
  let price = first15.open / Math.pow(1 + stepPct, count);
  const startOpen = first15.openTime - count * FOUR_HOUR_MS;
  for (let i = 0; i < count; i += 1) {
    const open = price;
    const close = i === count - 1 ? first15.open : open * (1 + stepPct);
    const high = Math.max(open, close) * 1.004;
    const low = Math.min(open, close) * 0.996;
    const qv = 25_000_000;
    const mid = (open + close) / 2;
    const vol = qv / mid;
    out.push({
      openTime: startOpen + i * FOUR_HOUR_MS,
      closeTime: startOpen + (i + 1) * FOUR_HOUR_MS - 1,
      open,
      high,
      low,
      close,
      volume: vol,
      quoteVolume: qv,
      trades: 800,
      takerBuyBase: vol * 0.52,
      takerBuyQuote: qv * 0.52,
    });
    price = close;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/*  Test 1: Strict Zero Look-Ahead Invariance                                  */
/* -------------------------------------------------------------------------- */

test('零前视偏差：篡改 cutoff 之后的所有 K 线 / OI / 资金费 / 衍生品流，绝不改变 cutoff 及之前的 v2/v3 评分与选票', () => {
  const dsA = buildMultiRegimeBenchmarkDataset();
  const btc15 = dsA.symbols.find((s) => s.symbol === 'BTCUSDT')!.klines15m;
  const cutoffBar = 460;
  const cutoffTime = btc15[cutoffBar]!.closeTime;

  const dsB: BenchmarkDataset = {
    label: `${dsA.label} (future mutated)`,
    symbols: dsA.symbols.map((s) => ({
      ...s,
      klines15m: s.klines15m.map((k) =>
        k.closeTime <= cutoffTime
          ? { ...k }
          : {
              ...k,
              open: k.open * 0.3,
              high: k.high * 0.35,
              low: k.low * 0.2,
              close: k.close * 0.25,
              quoteVolume: k.quoteVolume * 18,
              takerBuyQuote: k.quoteVolume * 18 * 0.08,
            },
      ),
      ...(s.klines4h
        ? {
            klines4h: s.klines4h.map((k) =>
              k.closeTime <= cutoffTime
                ? { ...k }
                : {
                    ...k,
                    open: k.open * 0.3,
                    high: k.high * 0.35,
                    low: k.low * 0.2,
                    close: k.close * 0.25,
                    quoteVolume: k.quoteVolume * 18,
                  },
            ),
          }
        : {}),
      ...(s.oiSeries
        ? {
            oiSeries: s.oiSeries.map((p) =>
              p.timestamp <= cutoffTime ? { ...p } : { ...p, openInterestUsd: p.openInterestUsd * 0.05 },
            ),
          }
        : {}),
      ...(s.fundingSeries
        ? {
            fundingSeries: s.fundingSeries.map((f) =>
              f.fundingTime <= cutoffTime ? { ...f } : { ...f, fundingRate: -0.005 },
            ),
          }
        : {}),
      ...(s.derivativesFlowSeries
        ? {
            derivativesFlowSeries: s.derivativesFlowSeries.map((d) =>
              d.timestamp <= cutoffTime
                ? { ...d, flow: { ...d.flow } }
                : {
                    timestamp: d.timestamp,
                    flow: {
                      liquidationImbalance1h: -0.95,
                      topTraderLongShortRatio: 0.4,
                      topTraderRatioChangePct: -12,
                      takerBuySellRatio: 0.4,
                    },
                  },
            ),
          }
        : {}),
    })),
  };

  const opts = { strideBars: 4, recordCycleTrace: true };
  const repA = runAi500Benchmark(dsA, opts);
  const repB = runAi500Benchmark(dsB, opts);

  assert.ok(repA.cycleTrace && repB.cycleTrace);
  const prefixA = repA.cycleTrace.filter((e) => e.timestampMs <= cutoffTime);
  const prefixB = repB.cycleTrace.filter((e) => e.timestampMs <= cutoffTime);

  assert.ok(prefixA.length >= 400, `cutoff 前应有充分横截面轨迹，实际 ${prefixA.length}`);
  assert.deepEqual(
    prefixA,
    prefixB,
    '篡改 cutoff 之后的未来行情与衍生品数据，不得改变 cutoff 及之前任何评分、Regime、原型、贴墙或选票',
  );
});

/* -------------------------------------------------------------------------- */
/*  Test 2: computeForwardWallHeadroom Directionality & Volume-Share Filter    */
/* -------------------------------------------------------------------------- */

test('computeForwardWallHeadroom：多空对称取墙、neutral 返回 null、minWallVolumeShare 精准过滤弱影线档位', () => {
  const k15: Kline[] = [];
  // 前 30 根在 102 处堆出巨量阻力墙，中段 30 根在 96 处堆出中等支撑墙，末尾价格停在 101.4（距上墙 ~0.6%，距下墙 ~5.3%）
  for (let i = 0; i < 30; i += 1) {
    k15.push(makeBar(i, 102, 102.2, 101.8, 102.05, 8_000_000, 0.5));
  }
  for (let i = 30; i < 60; i += 1) {
    k15.push(makeBar(i, 96, 96.3, 95.7, 96.05, 2_000_000, 0.5));
  }
  for (let i = 60; i < 80; i += 1) {
    const p = 96.5 + ((i - 60) / 19) * 4.9;
    k15.push(makeBar(i, p - 0.1, p + 0.15, p - 0.15, p, 1_000_000, 0.58));
  }

  const lastPrice = k15[k15.length - 1]!.close; // ~101.4
  const longHr = computeForwardWallHeadroom(k15, lastPrice, 'long', 1.0);
  const shortHr = computeForwardWallHeadroom(k15, lastPrice, 'short', 1.0);
  const neutralHr = computeForwardWallHeadroom(k15, lastPrice, 'neutral', 1.0);

  assert.ok(longHr.headroomToWallAtr !== null && longHr.headroomToWallAtr < 0.8, `多头贴近上方重墙应 <0.8×ATR，实际 ${longHr.headroomToWallAtr}`);
  assert.ok(shortHr.headroomToWallAtr !== null && shortHr.headroomToWallAtr > 2.5, `空头下方空间应充裕(>2.5×ATR)，实际 ${shortHr.headroomToWallAtr}`);
  assert.equal(neutralHr.headroomToWallAtr, null);
  assert.equal(neutralHr.headroomToWallPct, null);

  // 若提高 minWallVolumeShare 至极高（超过当前墙占比），应平滑降级为 null 不误判贴墙
  const strictHr = computeForwardWallHeadroom(k15, lastPrice, 'long', 1.0, {
    minWallVolumeShare: (longHr.wallVolumeShare ?? 0) + 0.2,
  });
  assert.equal(strictHr.headroomToWallAtr, null);
});

/* -------------------------------------------------------------------------- */
/*  Test 3: Multi-Regime 5-Scenario Benchmark Full Validation                  */
/* -------------------------------------------------------------------------- */

test('多行情三格局 + 五大典型结构头对头基准：全量指标、四原型覆盖、空窗率下降与中文报表完备性', () => {
  const dataset = buildMultiRegimeBenchmarkDataset();
  const report = runAi500Benchmark(dataset, { strideBars: 2 });

  // 1) 三种 BTC 4h 宏观格局全部充分覆盖
  assert.ok(report.regimeCycleCounts.bull_trend >= 40, `需覆盖 bull_trend，实际 ${report.regimeCycleCounts.bull_trend}`);
  assert.ok(report.regimeCycleCounts.range_chop >= 40, `需覆盖 range_chop，实际 ${report.regimeCycleCounts.range_chop}`);
  assert.ok(report.regimeCycleCounts.bear_trend >= 40, `需覆盖 bear_trend，实际 ${report.regimeCycleCounts.bear_trend}`);
  assert.equal(
    report.regimeCycleCounts.bull_trend +
      report.regimeCycleCounts.range_chop +
      report.regimeCycleCounts.bear_trend,
    report.totalCycles,
  );

  // 2) 前瞻 Rank-IC 有效截面与数值合法性
  assert.ok(report.v2ForwardEval.validCycles4h >= 100);
  assert.ok(report.v2ForwardEval.validCycles12h >= 100);
  assert.ok(report.v3ForwardEval.validCycles4h >= 100);
  assert.ok(report.v3ForwardEval.validCycles12h >= 100);
  assert.ok(report.v3ForwardEval.scoreIc.meanIc > report.v2ForwardEval.scoreIc.meanIc, '在包含贴墙与熊市诱多的多行情基准上，v3 综合 Rank-IC 应高于 v2');
  assert.ok(
    report.v3ForwardEval.regimes.find((r) => r.regime === 'bear_trend')!.scoreIc.meanIc >
      report.v2ForwardEval.regimes.find((r) => r.regime === 'bear_trend')!.scoreIc.meanIc,
    '熊市格局下 v3 Rank-IC 应显著优于 v2',
  );

  // 3) 空窗率与选票指标（v3 严格过滤贴墙/逆宏观/纯观察 compression 后，三类可交易原型仍须显著降低空窗率并保持低空窗）
  assert.ok(
    report.drought.v3EmptyQualifiedRatePct <= report.drought.v3EmptyCleanStrongRatePct,
    `v3 原型达标空窗率(${report.drought.v3EmptyQualifiedRatePct}%) 不应高于纯 clean strong 空窗率(${report.drought.v3EmptyCleanStrongRatePct}%)`,
  );
  assert.ok(
    report.drought.v3EmptyQualifiedRatePct <= 10,
    `v3 空窗率(${report.drought.v3EmptyQualifiedRatePct}%) 应保持在低位(≤10%)`,
  );
  assert.ok(report.selectionPerformance.v2Strong.count > 0);
  assert.ok(report.selectionPerformance.v3Qualified.count > 0);
  assert.ok(report.selectionPerformance.v3TopNQualified.count > 0);

  // 4) 贴墙拦截与熊市诱多审计均有样本且行为符合设计
  assert.ok(report.wallFilter.totalWallBlockedSnapshots > 0);
  assert.ok(report.wallFilter.v2StrongBlockedByV3.count > 0, '基准集必须包含 v2 放行 strong 但被 v3 拦截的贴墙票');
  assert.ok(report.bearOiTrap.totalTrapSnapshots > 0, '基准集必须包含熊市逆势高 OI 诱多样本');
  assert.ok(
    report.bearOiTrap.avgScoreDropOnTraps >= 5,
    `v3 对熊市逆势高 OI 诱多样本必须显著压分(≥5)，实际 ${report.bearOiTrap.avgScoreDropOnTraps}`,
  );

  // 5) 四条可行动原型轨道全部触发并具备完整后验指标
  for (const arch of ['ignition', 'pullback', 'squeeze', 'compression'] as const) {
    const row = report.archetypeDetails.find((a) => a.archetype === arch);
    assert.ok(row && row.count >= 10, `原型 ${arch} 必须有充分样本(≥10)，实际 ${row?.count ?? 0}`);
    assert.ok(row.avgMfe12hPct !== null && row.avgMae12hPct !== null, `原型 ${arch} 必须计算 12h MFE/MAE`);
  }

  // 6) 中文定量对比报表包含全部核心章节
  const formatted = formatAi500BenchmarkReport(report);
  assert.ok(formatted.includes('全市场前瞻 Spearman Rank-IC'));
  assert.ok(formatted.includes('按 BTC 4h Regime 分层综合分 Rank-IC'));
  assert.ok(formatted.includes('空窗率与选票后验表现对比'));
  assert.ok(formatted.includes('贴墙废票拦截审计'));
  assert.ok(formatted.includes('熊市逆势 OI 诱多过滤审计'));
  assert.ok(formatted.includes('AI500 v3 四原型分轨后验表现'));
  assert.ok(formatted.includes('客观诊断与发现的问题'));
});

/* -------------------------------------------------------------------------- */
/*  Test 4: Isolated Wall Trap & Bear-Market OI Bull-Trap Filtering Audit      */
/* -------------------------------------------------------------------------- */

test('专项隔离验证：贴墙废票拦截（v2 strong 踩雷 vs v3 硬拦截）与熊市 OI 诱多压分过滤', () => {
  const TOTAL = 220;
  // BTC 全程清晰熊市（4h 前置 56 根下跌 + 220 根 15m 下跌 → 确诊 bear_trend）
  const btc15: Kline[] = [];
  let bp = 65_000;
  for (let i = 0; i < TOTAL; i += 1) {
    const close = bp * 0.9988;
    btc15.push(makeBar(i, bp, bp * 1.001, close * 0.999, close, 30_000_000, 0.45));
    bp = close;
  }
  const btc4h = [...make4hWarmupPrefix(btc15[0]!, 56, -0.008), ...aggregate15mTo4hClosed(btc15)];

  // 标的 A（BEARTRAPUSDT）：在熊市中于 bar 115–130 强势放量+OI 暴涨诱多反弹（4h 前置温和抬升，使 v2 打 strong ≥78），bar 131 起暴力崩盘
  const trap15: Kline[] = [];
  const trapOi: Array<{ timestamp: number; openInterestUsd: number }> = [];
  let tp = 50;
  let toi = 60_000_000;
  for (let i = 0; i < TOTAL; i += 1) {
    let close = tp;
    let qv = 1_500_000;
    let tbr = 0.54;
    let oiMult = 1.001;
    if (i < 115) {
      close = tp * (1 + 0.0007 + (i % 2 === 0 ? 0.0003 : -0.0002));
      qv = 1_500_000;
      tbr = 0.56;
      oiMult = 1.001;
    } else if (i <= 126) {
      // 诱多放量突破 + OI 激增
      close = tp * (i >= 122 ? 1.0055 : 1.0022);
      qv = i >= 122 ? 4_500_000 : 2_200_000;
      tbr = 0.65;
      oiMult = 1.018;
    } else {
      // 诱多后崩盘
      close = tp * 0.994;
      qv = 2_800_000;
      tbr = 0.38;
      oiMult = 0.994;
    }
    const bar = makeBar(i, tp, Math.max(tp, close) * 1.001, Math.min(tp, close) * 0.999, close, qv, tbr);
    trap15.push(bar);
    toi *= oiMult;
    trapOi.push({ timestamp: bar.closeTime, openInterestUsd: toi });
    tp = close;
  }
  const trap4h = [...make4hWarmupPrefix(trap15[0]!, 56, 0.0045), ...aggregate15mTo4hClosed(trap15)];

  // 标的 B（WALLTRAPUSDT）：bar 60–90 在 104 堆巨量阻力墙，bar 91–108 回踩至 99.5，bar 109–124 放量拉至 103.5（距墙 <0.6×ATR），随后崩跌至 96
  const wall15: Kline[] = [];
  const wallOi: Array<{ timestamp: number; openInterestUsd: number }> = [];
  let wp = 104;
  let woi = 70_000_000;
  for (let i = 0; i < TOTAL; i += 1) {
    let close = wp;
    let qv = 1_500_000;
    let tbr = 0.55;
    let oiMult = 1.002;
    if (i < 90) {
      close = 104 * (1 + (i % 2 === 0 ? 0.0008 : -0.0008));
      qv = i >= 60 ? 10_000_000 : 1_500_000;
      tbr = 0.51;
    } else if (i < 108) {
      const t = (i - 89) / 18;
      close = 104 * (1 - 0.043 * t);
      qv = 1_200_000;
      tbr = 0.48;
      oiMult = 0.999;
    } else if (i <= 124) {
      const t = (i - 107) / 17;
      close = 104 * (0.957 + 0.0404 * t);
      qv = i >= 123 ? 6_500_000 : i >= 120 ? 4_200_000 : 2_100_000;
      tbr = 0.66;
      oiMult = 1.015;
    } else {
      close = wp * 0.996;
      qv = 2_400_000;
      tbr = 0.4;
      oiMult = 0.995;
    }
    const bar = makeBar(i, wp, Math.max(wp, close) * 1.0018, Math.min(wp, close) * 0.9982, close, qv, tbr);
    wall15.push(bar);
    woi *= oiMult;
    wallOi.push({ timestamp: bar.closeTime, openInterestUsd: woi });
    wp = close;
  }
  const wall4h = [...make4hWarmupPrefix(wall15[0]!, 56, 0.004), ...aggregate15mTo4hClosed(wall15)];

  // 标的 C（SHORTLEADUSDT）：熊市顺势优质空头，保证横截面 ≥4 个标的且提供正面对照
  const short15: Kline[] = [];
  const shortOi: Array<{ timestamp: number; openInterestUsd: number }> = [];
  let sp = 120;
  let soi = 65_000_000;
  for (let i = 0; i < TOTAL; i += 1) {
    const close = sp * (i % 6 === 0 ? 0.9935 : 0.9982);
    const bar = makeBar(
      i,
      sp,
      sp * 1.001,
      close * 0.999,
      close,
      i % 6 === 0 ? 4_000_000 : 1_800_000,
      0.38,
    );
    short15.push(bar);
    soi *= 1.006;
    shortOi.push({ timestamp: bar.closeTime, openInterestUsd: soi });
    sp = close;
  }
  const short4h = [...make4hWarmupPrefix(short15[0]!, 56, -0.006), ...aggregate15mTo4hClosed(short15)];

  const ds: BenchmarkDataset = {
    label: 'Isolated Wall & Bear OI Trap Audit',
    symbols: [
      { symbol: 'BTCUSDT', klines15m: btc15, klines4h: btc4h, fundingRate: 0.0001 },
      { symbol: 'BEARTRAPUSDT', klines15m: trap15, klines4h: trap4h, oiSeries: trapOi, fundingRate: 0.00005 },
      { symbol: 'WALLTRAPUSDT', klines15m: wall15, klines4h: wall4h, oiSeries: wallOi, fundingRate: 0.00005 },
      { symbol: 'SHORTLEADUSDT', klines15m: short15, klines4h: short4h, oiSeries: shortOi, fundingRate: 0.0002 },
    ],
  };

  const report = runAi500Benchmark(ds, {
    strideBars: 1,
    warmupBars15m: 96,
    minCrossSectionSize: 3,
    recordCycleTrace: true,
  });

  // 1) 确认熊市格局正确识别
  assert.ok(report.bearOiTrap.bearCycles >= 50, `应全程处于 bear_trend，实际 ${report.bearOiTrap.bearCycles}`);

  // 2) 熊市高 OI 诱多过滤：v2 放行 strong（后验暴亏），v3 显著压分并拦截 clean strong
  assert.ok(
    report.bearOiTrap.v2PassedStrong.count >= 2,
    `v2 应被熊市高 OI 诱多反弹欺骗放行 strong，实际 ${report.bearOiTrap.v2PassedStrong.count}`,
  );
  assert.ok(
    report.bearOiTrap.v2PassedStrong.avgReturn4hPct < 0 &&
      report.bearOiTrap.v2PassedStrong.avgReturn12hPct < 0,
    '熊市诱多反弹被 v2 放行后的 4h/12h 收益应为负',
  );
  assert.ok(
    report.bearOiTrap.v3PassedStrong.count < report.bearOiTrap.v2PassedStrong.count,
    `v3 clean strong 放行诱多笔数(${report.bearOiTrap.v3PassedStrong.count})应严格少于 v2(${report.bearOiTrap.v2PassedStrong.count})`,
  );
  assert.ok(report.bearOiTrap.avgScoreDropOnTraps >= 8, `诱多样本平均压分应 ≥8，实际 ${report.bearOiTrap.avgScoreDropOnTraps}`);

  // 3) 贴墙废票拦截：WALLTRAPUSDT 撞墙前 v2 放行 strong（后验亏损），v3 识别 wallBlocked 硬拦截
  const wallTrapTraces = report.cycleTrace!.filter(
    (e) => e.symbol === 'WALLTRAPUSDT' && e.v2Tier === 'strong' && e.v3WallBlocked,
  );
  assert.ok(wallTrapTraces.length >= 1, 'WALLTRAPUSDT 逼近重筹码阻力墙时，应出现 v2 strong 被 v3 wallBlocked 拦截');
  assert.ok(
    wallTrapTraces.every((e) => !e.v3Qualified),
    '被 wallBlocked 拦截的贴墙票绝不可标记 v3Qualified=true',
  );

  // 4) 诚实缺陷诊断校验：如果诱多样本依然通过原型轨道 qualified=true 漏网，diagnostics 必须如实标注 defect！
  if (report.bearOiTrap.v3PassedQualified.count > 0 && report.bearOiTrap.v3PassedQualified.avgReturn12hPct < 0) {
    assert.ok(
      report.diagnostics.some((d) => d.category === 'bear_trap' && d.severity === 'defect'),
      '当熊市逆势诱多票仍通过原型 qualified 轨道漏入且亏损时，diagnostics 必须如实报告 bear_trap defect',
    );
  }
});

/* -------------------------------------------------------------------------- */
/*  Test 5: Honest Diagnostic Reporting & minWallVolumeShare Ablation          */
/* -------------------------------------------------------------------------- */

test('客观诊断引擎与弱墙过滤消融：如实暴露高比例贴墙告警并在启用 minWallVolumeShare 时显著降低误判率', () => {
  const dataset = buildMultiRegimeBenchmarkDataset();
  const rawReport = runAi500Benchmark(dataset, { strideBars: 4, minWallVolumeShare: 0 });
  const filteredReport = runAi500Benchmark(dataset, { strideBars: 4, minWallVolumeShare: 0.08 });

  // 1) 过滤弱墙后，全市场 wallBlocked 触发率必须严格低于不过滤版本
  assert.ok(
    filteredReport.wallFilter.totalWallBlockedSnapshots <
      rawReport.wallFilter.totalWallBlockedSnapshots,
    `启用 minWallVolumeShare=0.08 后贴墙触发数(${filteredReport.wallFilter.totalWallBlockedSnapshots})应严格低于原始版本(${rawReport.wallFilter.totalWallBlockedSnapshots})`,
  );

  // 2) 当原始贴墙触发率 >= 20% 时，diagnostics 必须如实输出 wall_filter warning
  if (rawReport.wallFilter.wallBlockedRatePct >= 20) {
    assert.ok(
      rawReport.diagnostics.some((d) => d.category === 'wall_filter'),
      '全市场贴墙拦截率 ≥20% 时，diagnostics 必须诚实输出 wall_filter 警示',
    );
  }

  // 3) 若存在逆宏观显著亏损原型（如 compression 逆宏观），diagnostics 必须如实暴露不隐藏
  const compRow = rawReport.archetypeDetails.find((a) => a.archetype === 'compression');
  if (
    compRow &&
    compRow.counterMacroCount >= 5 &&
    compRow.counterMacroAvgReturn12hPct !== null &&
    compRow.withMacroAvgReturn12hPct !== null &&
    compRow.counterMacroAvgReturn12hPct < -0.15 &&
    compRow.counterMacroAvgReturn12hPct < compRow.withMacroAvgReturn12hPct - 0.25
  ) {
    assert.ok(
      rawReport.diagnostics.some((d) => d.category === 'archetype' && d.title.includes('compression')),
      '当 compression 逆宏观收益显著拖累时，diagnostics 必须明确指出',
    );
  }
});
