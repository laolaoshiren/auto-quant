/**
 * M2.2 单元测试：筹码结构（POC / VA / 支撑阻力墙）与清算簇代理引擎（`radar/volumeProfile.ts`）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Kline } from '@aq/shared';

import { computeVolumeProfile, formatVolumeProfileLine } from './volumeProfile.js';

function bar(
  idx: number,
  open: number,
  high: number,
  low: number,
  close: number,
  quoteVolume: number,
): Kline {
  return {
    openTime: Date.UTC(2026, 10, 24, 0, 0, 0) + idx * 15 * 60_000,
    closeTime: Date.UTC(2026, 10, 24, 0, 15, 0) + idx * 15 * 60_000 - 1,
    open,
    high,
    low,
    close,
    volume: quoteVolume / close,
    quoteVolume,
    trades: 50,
    takerBuyBase: (quoteVolume / close) * 0.5,
    takerBuyQuote: quoteVolume * 0.5,
  };
}

test('★ M2.2 POC 精准落在最大成交额价格带，且 VA 包含 POC 并准确输出上下筹码墙与清算磁吸', () => {
  const klines: Kline[] = [];
  // 在 100 附近密集换手（POC 应落在 100 附近）
  for (let i = 0; i < 20; i += 1) {
    klines.push(bar(i, 99.6, 100.4, 99.4, 100.2, 5_000_000));
  }
  // 下方 92 有一道次高支撑墙
  for (let i = 20; i < 26; i += 1) {
    klines.push(bar(i, 91.7, 92.4, 91.5, 92.2, 3_500_000));
  }
  // 上方 108 有一道阻力墙
  for (let i = 26; i < 32; i += 1) {
    klines.push(bar(i, 107.6, 108.4, 107.4, 108.1, 3_200_000));
  }
  // 过渡小成交量 K 线，当前现价 103
  for (let i = 32; i < 38; i += 1) {
    klines.push(bar(i, 102.5, 103.5, 102.0, 103.0, 400_000));
  }

  const vp = computeVolumeProfile(klines, 103.0);
  assert.ok(vp, '应成功产出筹码结构');
  assert.ok(Math.abs(vp.poc - 100) <= 1.2, `POC 应在 100 附近，实际 ${vp.poc}`);
  assert.ok(vp.val <= vp.poc && vp.poc <= vp.vah, 'VA 区间必须包含 POC');
  assert.ok(vp.pocOffsetPct < 0, 'POC(100) 在现价(103) 下方，偏移应为负');
  assert.ok(vp.upperWall && vp.upperWall.price > 106, `上阻力墙应在 108 附近，实际 ${vp.upperWall?.price}`);
  assert.ok(vp.lowerWall && vp.lowerWall.price < 101, `下支撑墙应在 100 附近，实际 ${vp.lowerWall?.price}`);
  assert.ok(vp.nearestShortLiq && vp.nearestShortLiq.offsetPct > 0);
  assert.ok(vp.nearestLongLiq && vp.nearestLongLiq.offsetPct < 0);

  const line = formatVolumeProfileLine(vp);
  assert.match(line, /POC/);
  assert.match(line, /VA\[/);
  assert.match(line, /上阻力墙/);
  assert.match(line, /下支撑墙/);
  assert.match(line, /清算磁吸\(强平燃料·非阻力墙\)/);

  // 弱阻力/弱支撑（volumeShare < 5%）不得渲染成“上阻力墙/下支撑墙”，防止 LLM 自行手算贴墙而踏空主浪
  const weakLine = formatVolumeProfileLine({
    ...vp,
    upperWall: { price: 108, offsetPct: 1.2, volumeShare: 0.03 },
    lowerWall: { price: 100, offsetPct: -1.5, volumeShare: 0.02 },
  });
  assert.match(weakLine, /弱阻力.*占3%·非硬墙/);
  assert.match(weakLine, /弱支撑.*占2%·非硬墙/);
  assert.doesNotMatch(weakLine, /上阻力墙/);
  assert.doesNotMatch(weakLine, /下支撑墙/);
});

test('★ M2.2 边界防御：少于 3 根返回 null；纯平盘不产生 NaN', () => {
  assert.equal(computeVolumeProfile([bar(0, 10, 11, 9, 10, 1000)]), null);

  const flat = [
    bar(0, 50, 50, 50, 50, 1000),
    bar(1, 50, 50, 50, 50, 1000),
    bar(2, 50, 50, 50, 50, 1000),
  ];
  const vp = computeVolumeProfile(flat, 50);
  assert.ok(vp);
  assert.equal(vp.poc, 50);
  assert.equal(vp.pocOffsetPct, 0);
  assert.equal(vp.pricePosition, 'inside_va');
});

test('清算磁吸严格锚定历史 POC/HVN 与波段极值，彻底废除现价硬乘 1±1/lev 无记忆投射', () => {
  const klines: Kline[] = [];
  // 在 100 构造巨量 POC 换手带
  for (let i = 0; i < 24; i += 1) {
    klines.push(bar(i, 99.7, 100.3, 99.6, 100.1, 8_000_000));
  }
  // 局部波段低点 94（中等放量）
  klines.push(bar(24, 96.0, 96.5, 94.0, 95.2, 3_000_000));
  klines.push(bar(25, 95.2, 99.0, 95.0, 98.5, 2_500_000));
  // 局部波段高点 107（中等放量）
  klines.push(bar(26, 104.0, 107.0, 103.5, 105.0, 3_000_000));
  klines.push(bar(27, 105.0, 105.5, 101.0, 101.5, 1_500_000));

  // 同一批已收盘 K 线，把现价从 101.2 微调到 101.9
  const vpA = computeVolumeProfile(klines, 101.2);
  const vpB = computeVolumeProfile(klines, 101.9);
  assert.ok(vpA && vpB);
  assert.ok(vpA.liquidationZones.length >= 4, '应输出多个结构化清算磁吸区');

  // 1) 每个清算区必须带有真实历史结构锚点与正磁吸权重
  for (const z of vpA.liquidationZones) {
    assert.ok(
      z.anchorSource === 'poc' ||
        z.anchorSource === 'hvn' ||
        z.anchorSource === 'swing_high' ||
        z.anchorSource === 'swing_low',
      `清算区必须标注真实历史锚点来源，实际 ${String(z.anchorSource)}`,
    );
    assert.ok(typeof z.anchorPrice === 'number' && z.anchorPrice > 0);
    assert.ok(typeof z.weight === 'number' && z.weight > 0);
    assert.ok(z.leverageLabel.includes('@') || z.leverageLabel.includes('止损簇'));
  }

  // 2) POC(≈100) 投射出的 20x 空头清算位 ≈ 104.5 与 10x 空头清算位 ≈ 109.5
  //    在现价从 101.2 变为 101.9 时，结构价位保持锚定不动（不再随 currentPrice 漂移 +0.69%）
  const findNear = (zones: typeof vpA.liquidationZones, kind: 'short_liq' | 'long_liq', target: number) =>
    zones.find((z) => z.kind === kind && Math.abs(z.price - target) <= 0.8);

  const poc20ShortA = findNear(vpA.liquidationZones, 'short_liq', vpA.poc * 1.045);
  const poc20ShortB = findNear(vpB.liquidationZones, 'short_liq', vpB.poc * 1.045);
  assert.ok(poc20ShortA && poc20ShortB, '应包含由历史 POC 投射的 20x 空头清算区');
  assert.ok(
    Math.abs(poc20ShortA.price - poc20ShortB.price) < 1e-6,
    `结构锚定清算价不得随现价无记忆漂移：A=${poc20ShortA.price}, B=${poc20ShortB.price}`,
  );

  // 3) 权重降序排序校验（按距离与成交量权重综合排序）
  for (let i = 1; i < vpA.liquidationZones.length; i += 1) {
    const prevW = vpA.liquidationZones[i - 1]!.weight ?? 0;
    const currW = vpA.liquidationZones[i]!.weight ?? 0;
    assert.ok(
      prevW >= currW - 1e-6,
      `liquidationZones 必须按综合磁吸权重降序排列：idx ${i - 1}(${prevW}) < idx ${i}(${currW})`,
    );
  }
});

test('清算磁吸零前视且过滤已被后续已收盘 K 线扫清的旧波段止损簇', () => {
  const klines: Kline[] = [
    bar(0, 100, 101, 99, 100.5, 2_000_000),
    bar(1, 100.5, 107.0, 100.2, 101.0, 4_000_000), // 早期波高 107 → 止损簇 107.3745（与 POC 20x 错开）
    bar(2, 101.0, 101.5, 99.5, 100.0, 2_000_000),
    bar(3, 100.0, 101.0, 98.5, 99.5, 2_000_000),
    // 随后一根强势冲高到 112 彻底扫穿 107.3745，再回落至 101
    bar(4, 99.5, 112.0, 99.2, 103.0, 5_000_000),
    bar(5, 103.0, 103.5, 100.5, 101.0, 2_000_000),
  ];

  // 截断至 bar 3（107 尚未被扫清）时，应能看到 107 止损簇；追加 bar 4/5 不会影响 bar 3 的结果
  const atBar3 = computeVolumeProfile(klines.slice(0, 4), 99.5);
  const atBar3MutatedFuture = computeVolumeProfile(
    [...klines.slice(0, 4), bar(4, 99.5, 250, 50, 200, 99_000_000)].slice(0, 4),
    99.5,
  );
  assert.deepEqual(atBar3, atBar3MutatedFuture, '严格零前视：前缀切片结果完全一致');
  assert.ok(
    atBar3!.liquidationZones.some(
      (z) => z.anchorSource === 'swing_high' && Math.abs((z.anchorPrice ?? 0) - 107) < 1e-6,
    ),
    '未扫清前应保留 107 波段高点的止损/清算簇',
  );

  // 到 bar 5 时，107.3745 已被 bar 4 的 high=112 扫清，不应再将 107 的止损扫荡位列为未触发簇
  const atBar5 = computeVolumeProfile(klines, 101.0);
  assert.ok(atBar5);
  assert.ok(
    !atBar5.liquidationZones.some(
      (z) =>
        z.kind === 'short_liq' &&
        z.leverageLabel.includes('止损簇') &&
        Math.abs((z.anchorPrice ?? 0) - 107) < 1e-6,
    ),
    '已被后续 K 线扫穿的旧波高 107 止损簇不得继续报出',
  );
  assert.ok(
    atBar5.liquidationZones.some(
      (z) =>
        z.kind === 'short_liq' &&
        z.leverageLabel === '前高止损簇' &&
        Math.abs((z.anchorPrice ?? 0) - 112) < 1e-6,
    ),
    '最新未被扫穿的窗口前高 112 止损簇应成为有效上方目标',
  );
});

test('★★★ #153 P2 #6：缺失/NaN 成交量或开盘价的 K 线不得污染筹码分布为 NaN', () => {
  const klines: Kline[] = [
    bar(0, 100, 102, 99, 101, 1_000_000),
    bar(1, 101, 104, 100, 103, 2_000_000),
    bar(2, 103, 105, 101, 102, 1_500_000),
    // 含 NaN quoteVolume 与 NaN volume，若 Math.max(NaN, 1) 会直接污染 bucketVol 为 NaN
    {
      ...bar(3, 102, 106, 100, 104, 1_000_000),
      volume: Number.NaN,
      quoteVolume: Number.NaN,
    },
    // 含 NaN open，不得把 bodyStart / bucketVol 染成 NaN
    {
      ...bar(4, Number.NaN, 105, 101, 103, 1_200_000),
      open: Number.NaN,
    },
  ];
  const vp = computeVolumeProfile(klines, 102.5);
  assert.ok(vp !== null);
  assert.ok(Number.isFinite(vp.poc) && vp.poc > 0);
  assert.ok(Number.isFinite(vp.val) && Number.isFinite(vp.vah));
  for (const z of vp.liquidationZones) {
    assert.ok(Number.isFinite(z.price) && Number.isFinite(z.weight));
  }
});

test('★★★ P0/P1：全零成交量 K 线返回 null（绝不伪造 volume=1）；缺失 quoteVolume 按 volume×typicalPrice 换算统一 USDT 单位', () => {
  // 1) 全零成交量（有波动或平盘）均须返回 null，禁止凭空造 POC/筹码墙
  const zeroVolRange: Kline[] = [
    { ...bar(0, 100, 102, 99, 101, 0), volume: 0, quoteVolume: 0 },
    { ...bar(1, 101, 105, 100, 104, 0), volume: 0, quoteVolume: 0 },
    { ...bar(2, 104, 106, 102, 103, 0), volume: 0, quoteVolume: 0 },
  ];
  assert.equal(computeVolumeProfile(zeroVolRange, 103), null, '全零成交量波动盘必须返回 null');

  const zeroVolFlat: Kline[] = [
    { ...bar(0, 50, 50, 50, 50, 0), volume: 0, quoteVolume: 0 },
    { ...bar(1, 50, 50, 50, 50, 0), volume: 0, quoteVolume: 0 },
    { ...bar(2, 50, 50, 50, 50, 0), volume: 0, quoteVolume: 0 },
  ];
  assert.equal(computeVolumeProfile(zeroVolFlat, 50), null, '全零成交量平盘必须返回 null');

  // 2) 高价币（$10,000）缺失 quoteVolume 时必须乘以 typicalPrice（10 × 10,000 = $100,000），
  //    而不能把裸基础量 10 直接与其它 K 线的 $20,000 USDT 成交额混算！
  const mixedUnit: Kline[] = [
    { ...bar(0, 9980, 10020, 9960, 10000, 0), volume: 10, quoteVolume: 0 }, // ≈ $100,000 真实成交额
    { ...bar(1, 9990, 10030, 9970, 10010, 0), volume: 10, quoteVolume: 0 }, // ≈ $100,000 真实成交额
    bar(2, 9490, 9520, 9470, 9500, 20_000), // $20,000 成交额
    bar(3, 9480, 9510, 9460, 9490, 20_000), // $20,000 成交额
  ];
  const vpMixed = computeVolumeProfile(mixedUnit, 9750);
  assert.ok(vpMixed !== null);
  assert.ok(
    vpMixed.poc > 9900,
    `按 volume×typicalPrice 换算后 10,000 价带成交额($200K)远大于 9,500($40K)，POC 必须落在 10,000 附近，实际 ${vpMixed.poc}`,
  );
});
