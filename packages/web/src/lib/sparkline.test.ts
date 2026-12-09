import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildKpiPnlSeries,
  buildSmoothSparklinePaths,
  buildSparklineGeometry,
  extractSparklineSeries,
} from './sparkline';

const COMPACT = { width: 62, height: 24, padX: 2, padY: 3 };

describe('buildSparklineGeometry', () => {
  it('distinguishes empty and single-point states without fake direction', () => {
    const empty = buildSparklineGeometry([], COMPACT);
    assert.equal(empty.status, 'empty');
    assert.equal(empty.tone, 'flat');
    assert.equal(empty.coords.length, 0);

    const single = buildSparklineGeometry([50], COMPACT);
    assert.equal(single.status, 'single');
    assert.equal(single.tone, 'flat');
    assert.equal(single.first, 50);
    assert.equal(single.coords.length, 1);
    assert.equal(single.coords[0]!.y, 12);
  });

  it('colors downward slope as down, upward as up, and dust change as flat', () => {
    const down = buildSparklineGeometry([50.0, 49.98], COMPACT);
    assert.equal(down.status, 'series');
    assert.equal(down.tone, 'down');
    assert.ok(down.delta < 0);

    const up = buildSparklineGeometry([50.0, 50.4], COMPACT);
    assert.equal(up.tone, 'up');

    const flatExact = buildSparklineGeometry([50.0, 50.0], COMPACT);
    assert.equal(flatExact.tone, 'flat');
    assert.equal(flatExact.coords[0]!.y, 12);
    assert.equal(flatExact.coords[1]!.y, 12);

    const flatDust = buildSparklineGeometry([50.0, 49.998], COMPACT);
    assert.equal(flatDust.tone, 'flat');
  });

  it('dampens tiny opening-fee dips so a -0.04% tick never looks like a cliff dive', () => {
    const dip = buildSparklineGeometry([50.0, 49.98], COMPACT);
    const dy = Math.abs(dip.coords[1]!.y - dip.coords[0]!.y);
    // Without dampening, dy would be 18px (100% of inner height). With 0.6% min band ($0.30), dy ≈ 1.2px.
    assert.ok(dy > 0.5 && dy < 3, `expected subtle dampened dip, got dy=${dy}`);

    // Real swings (> 0.6%) still use the full inner vertical height cleanly.
    const realMove = buildSparklineGeometry([50, 64, 52], COMPACT);
    const ys = realMove.coords.map((pt) => pt.y);
    assert.ok(Math.abs(Math.min(...ys) - COMPACT.padY) < 0.01);
    assert.ok(Math.abs(Math.max(...ys) - (COMPACT.height - COMPACT.padY)) < 0.01);
  });

  it('downsamples long snapshot lists preserving endpoints', () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({ equity: 50 + i * 0.1 }));
    const out = extractSparklineSeries(rows, 72);
    assert.equal(out.length, 72);
    assert.equal(out[0], 50);
    assert.equal(out[out.length - 1], 50 + 119 * 0.1);
  });

  it('builds monotone smooth bezier paths without overshooting extrema', () => {
    const geom = buildSparklineGeometry([50, 58, 52, 60, 55], {
      width: 70,
      height: 30,
      padX: 2,
      padY: 4,
    });
    const { linePath, areaPath } = buildSmoothSparklinePaths(geom.coords, 30);
    assert.ok(linePath.startsWith('M'));
    assert.ok(linePath.includes('C'));
    assert.ok(areaPath.endsWith('Z'));
    // Every cubic control point y stays inside [padY, height - padY]
    const matches = [...linePath.matchAll(/(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/g)];
    for (const m of matches) {
      const y = Number(m[2]);
      assert.ok(y >= 3.9 && y <= 26.1, `control point y=${y} overshot bounds`);
    }
  });

  it('anchors KPI PnL series to initialEquity and live calibratedEquity', () => {
    const series = buildKpiPnlSeries(
      [{ equity: 52 }, { equity: 54 }, { equity: 51 }],
      50,
      58.03,
      22,
    );
    assert.equal(series[0], 50);
    assert.equal(series[series.length - 1], 58.03);
    assert.equal(series.length, 5);
  });
});
