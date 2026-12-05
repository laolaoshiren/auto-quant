/**
 * 总览页 60fps 全中文量化观测台 Canvas 视觉引擎集合（100% 真实数据驱动，零虚构数值）。
 *
 * 四套高性能 2D Canvas 实时渲染器：
 * 1. `HeatclockCanvas`       —— 24 小时量子精密表盘（映射真实周期、真实权益曲线与实时走时，外圈刻度+自适应中心字号零重叠）；
 * 2. `PolarAlphaRadarCanvas` —— 全市场永续 360° 极坐标态势雷达（4 象限清晰语义 + 旋转余辉扫描束 +
 *                               桌面左右外围引线标牌 / 手机端底部 Top 3 紧凑标牌，零重叠）；
 * 3. `NeuralPipelineCanvas`  —— 实盘量化信号神经网络流图（实时行情 → AI 核心中枢 → 四大引擎子系统）；
 * 4. `QuantumRidgeCanvas`    —— 全市场分层流动性 24h 收益密度霓虹脊线频谱。
 *
 * 性能与无障碍保障：
 * - 统一以 `ResizeObserver` 缓存逻辑尺寸与 DPR，彻底消灭 `rAF` 内每帧 `getBoundingClientRect()` 强制回流；
 * - 接入 `IntersectionObserver`，离开视口自动停帧零空耗；
 * - 静态排序、极坐标位置、直方图与渐变均按数据/尺寸/主题缓存，消除 60fps 帧级 GC 抖动；
 * - `prefers-reduced-motion: reduce` 下在数据/主题/尺寸变化时主动触发单帧静绘，杜绝异步数据晚到后的空画布。
 */
import { useEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from 'react';
import { BEIJING_OFFSET_MS, fmtBeijingTime, type DecisionRecord } from '@aq/shared';
import type { ManagedRadarItemView, MarketSymbol } from '../../lib/api';
import type { EquityPoint } from '../equityCurve';
import { fmtAsset, fmtPercent, fmtPriceUsd, fmtUsdSigned } from '../../lib/format';
import { APPEARANCE_EVENT } from '../../lib/appearance';

function getIsLightSkin(): boolean {
  return typeof document !== 'undefined' && document.documentElement.dataset.skin === 'light';
}

function subscribeSkin(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  const handler = () => onChange();
  window.addEventListener(APPEARANCE_EVENT, handler);
  const observer = new MutationObserver(handler);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-skin'] });
  return () => {
    window.removeEventListener(APPEARANCE_EVENT, handler);
    observer.disconnect();
  };
}

/** 响应式读取当前是否为浅色主题，切换外观时自动触发重绘/重渲染。 */
export function useIsLightSkin(): boolean {
  return useSyncExternalStore(subscribeSkin, getIsLightSkin, () => false);
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function hashOf(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

interface CanvasFrameInfo {
  ctx: CanvasRenderingContext2D;
  w: number;
  h: number;
  ts: number;
  reduced: boolean;
}

/**
 * 统一管理 2D Canvas 的 HiDPI 尺寸缓存（ResizeObserver）、视口可见性暂停（IntersectionObserver）、
 * 页签切后台停帧，以及 `prefers-reduced-motion` 下数据/主题/尺寸变更单帧静绘。
 */
function useCanvasRunner(
  canvasRef: RefObject<HTMLCanvasElement | null>,
  drawFrame: (frame: CanvasFrameInfo) => void,
  redrawDeps: readonly unknown[],
) {
  const drawRef = useRef(drawFrame);
  drawRef.current = drawFrame;
  const triggerRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf = 0;
    let w = 0;
    let h = 0;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let inView = true;
    let reduced = prefersReducedMotion();

    const syncSize = (nextW: number, nextH: number) => {
      const rw = Math.round(nextW);
      const rh = Math.round(nextH);
      const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
      if (rw < 10 || rh < 10) return false;
      if (rw !== w || rh !== h || nextDpr !== dpr) {
        w = rw;
        h = rh;
        dpr = nextDpr;
        const targetW = Math.round(w * dpr);
        const targetH = Math.round(h * dpr);
        if (canvas.width !== targetW || canvas.height !== targetH) {
          canvas.width = targetW;
          canvas.height = targetH;
        }
      }
      return true;
    };

    const scheduleFrame = () => {
      if (raf !== 0) return;
      raf = requestAnimationFrame(loop);
    };

    const stopLoop = () => {
      if (raf !== 0) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };

    const loop = (ts: number) => {
      raf = 0;
      if (w < 10 || h < 10) {
        if (!syncSize(canvas.clientWidth, canvas.clientHeight)) return;
      }
      if (!inView || document.hidden) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawRef.current({ ctx, w, h, ts, reduced });
      if (!reduced && inView && !document.hidden) {
        raf = requestAnimationFrame(loop);
      }
    };

    const requestRedraw = () => {
      if (w < 10 || h < 10) {
        syncSize(canvas.clientWidth, canvas.clientHeight);
      }
      if (!inView || document.hidden) return;
      stopLoop();
      scheduleFrame();
    };

    triggerRef.current = requestRedraw;

    syncSize(canvas.clientWidth, canvas.clientHeight);

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            const entry = entries[0];
            if (!entry) return;
            const cr = entry.contentRect;
            if (syncSize(cr.width, cr.height)) {
              requestRedraw();
            }
          })
        : null;
    ro?.observe(canvas);

    const io =
      typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver(
            (entries) => {
              const entry = entries[0];
              if (!entry) return;
              const nextInView = entry.isIntersecting;
              if (nextInView === inView) return;
              inView = nextInView;
              if (inView && !document.hidden) {
                requestRedraw();
              } else {
                stopLoop();
              }
            },
            { threshold: 0.01 },
          )
        : null;
    io?.observe(canvas);

    const onVis = () => {
      if (!document.hidden && inView) {
        requestRedraw();
      } else {
        stopLoop();
      }
    };
    document.addEventListener('visibilitychange', onVis);

    const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    const onMotionChange = (e: MediaQueryListEvent) => {
      reduced = e.matches;
      requestRedraw();
    };
    mq?.addEventListener?.('change', onMotionChange);

    requestRedraw();

    return () => {
      triggerRef.current = null;
      stopLoop();
      ro?.disconnect();
      io?.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      mq?.removeEventListener?.('change', onMotionChange);
    };
  }, [canvasRef]);

  useEffect(() => {
    triggerRef.current?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, redrawDeps);
}

/* ==========================================================================
 *  1. 24 小时量子精密表盘（外圈刻度 + 自适应中心全息读数，窄容器零重叠）
 * ========================================================================== */

interface HeatclockPrecomputed {
  buckets: Float32Array;
  bucketSign: Int8Array;
  curveSlice: EquityPoint[];
  minEq: number;
  spanEq: number;
  stars: ReadonlyArray<{ angleOffset: number; mag: number; up: boolean }>;
}

export function HeatclockCanvas({
  accountEquity,
  totalPnl,
  returnPct,
  winRatePct,
  wins,
  losses,
  curve,
  decisions,
  symbols,
  paperOnly,
}: {
  accountEquity: number;
  totalPnl: number;
  returnPct: number;
  winRatePct: number | null;
  wins: number;
  losses: number;
  curve: EquityPoint[];
  decisions: DecisionRecord[];
  symbols: MarketSymbol[];
  paperOnly: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isLight = useIsLightSkin();
  const lightRef = useRef(isLight);
  lightRef.current = isLight;

  const precomputed = useMemo<HeatclockPrecomputed>(() => {
    const buckets = new Float32Array(96);
    const bucketSign = new Int8Array(96);
    for (const p of curve) {
      const bj = new Date(p.t + BEIJING_OFFSET_MS);
      const slot = (bj.getUTCHours() * 4 + Math.floor(bj.getUTCMinutes() / 15)) % 96;
      buckets[slot] = Math.min(1, buckets[slot]! + 0.25);
    }
    for (const rec of decisions) {
      const ms = Date.parse(rec.timestamp);
      if (!Number.isFinite(ms)) continue;
      const bj = new Date(ms + BEIJING_OFFSET_MS);
      const slot = (bj.getUTCHours() * 4 + Math.floor(bj.getUTCMinutes() / 15)) % 96;
      buckets[slot] = Math.min(1, buckets[slot]! + 0.55);
      if (rec.decisions.some((x) => x.action !== 'wait' && x.action !== 'skip')) {
        bucketSign[slot] = 1;
      }
    }

    let minEq = Infinity;
    let maxEq = -Infinity;
    for (const pt of curve) {
      if (pt.equity < minEq) minEq = pt.equity;
      if (pt.equity > maxEq) maxEq = pt.equity;
    }
    const spanEq = Number.isFinite(minEq) && Number.isFinite(maxEq) ? Math.max(0.01, maxEq - minEq) : 1;
    const curveSlice = curve.slice(-48);

    const starCount = Math.min(64, symbols.length);
    const stars: Array<{ angleOffset: number; mag: number; up: boolean }> = [];
    for (let i = 0; i < starCount; i++) {
      const s = symbols[i]!;
      stars.push({
        angleOffset: (i / Math.max(1, starCount)) * Math.PI * 2 - Math.PI / 2,
        mag: Math.min(1, Math.abs(s.changePercent24h) / 25),
        up: s.changePercent24h >= 0,
      });
    }

    return { buckets, bucketSign, curveSlice, minEq, spanEq, stars };
  }, [curve, decisions, symbols]);

  const dataRef = useRef({
    accountEquity,
    totalPnl,
    returnPct,
    winRatePct,
    wins,
    losses,
    symbols,
    paperOnly,
    precomputed,
  });
  dataRef.current = {
    accountEquity,
    totalPnl,
    returnPct,
    winRatePct,
    wins,
    losses,
    symbols,
    paperOnly,
    precomputed,
  };

  const gradCacheRef = useRef<{ key: string; bg: CanvasGradient } | null>(null);

  useCanvasRunner(
    canvasRef,
    ({ ctx, w, h, ts, reduced }) => {
      const d = dataRef.current;
      const pre = d.precomputed;
      const light = lightRef.current;
      const cx = w / 2;
      const cy = h / 2;
      // 预留外圈 24h 刻度安全边距，彻底避免刻度进入内圈撞击中心权益与胜率文字
      const maxR = Math.min(w, h) * 0.415;
      const innerR = maxR * 0.63;

      ctx.clearRect(0, 0, w, h);

      const gradKey = `${w}x${h}:${light ? 1 : 0}`;
      let bgGrad = gradCacheRef.current?.key === gradKey ? gradCacheRef.current.bg : null;
      if (!bgGrad) {
        bgGrad = ctx.createRadialGradient(cx, cy, maxR * 0.08, cx, cy, maxR * 1.18);
        if (light) {
          bgGrad.addColorStop(0, 'rgba(5, 150, 105, 0.09)');
          bgGrad.addColorStop(0.55, 'rgba(37, 99, 235, 0.05)');
          bgGrad.addColorStop(1, 'rgba(243, 245, 248, 0)');
        } else {
          bgGrad.addColorStop(0, 'rgba(14, 203, 129, 0.10)');
          bgGrad.addColorStop(0.55, 'rgba(59, 130, 246, 0.06)');
          bgGrad.addColorStop(1, 'rgba(11, 14, 17, 0)');
        }
        gradCacheRef.current = { key: gradKey, bg: bgGrad };
      }
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, w, h);

      const nowMs = Date.now();
      const bjNow = new Date(nowMs + BEIJING_OFFSET_MS);
      const nowSec =
        bjNow.getUTCHours() * 3600 +
        bjNow.getUTCMinutes() * 60 +
        bjNow.getUTCSeconds() +
        bjNow.getUTCMilliseconds() / 1000;
      const nowAngle = (nowSec / 86400) * Math.PI * 2 - Math.PI / 2;

      // 旋转激光尾迹
      const sweepSpan = 0.68;
      const steps = 20;
      for (let i = 0; i < steps; i++) {
        const a0 = nowAngle - (sweepSpan * (i + 1)) / steps;
        const a1 = nowAngle - (sweepSpan * i) / steps;
        const alpha = (1 - i / steps) * (light ? 0.13 : 0.17);
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, maxR * 0.97, a0, a1);
        ctx.closePath();
        ctx.fillStyle = light
          ? `rgba(5, 150, 105, ${alpha.toFixed(3)})`
          : `rgba(14, 203, 129, ${alpha.toFixed(3)})`;
        ctx.fill();
      }

      // 同心精密仪表环
      const rings = [0.97, 0.85, 0.64];
      for (let idx = 0; idx < rings.length; idx++) {
        ctx.beginPath();
        ctx.arc(cx, cy, maxR * rings[idx]!, 0, Math.PI * 2);
        ctx.strokeStyle = light
          ? idx === 0
            ? 'rgba(17, 24, 39, 0.18)'
            : 'rgba(17, 24, 39, 0.10)'
          : idx === 0
            ? 'rgba(148, 161, 181, 0.18)'
            : 'rgba(148, 161, 181, 0.10)';
        ctx.lineWidth = idx === 2 ? 1.15 : 0.8;
        ctx.stroke();
      }

      // 96 档时段热力环（0.67..0.83 * maxR）
      const symCount = d.symbols.length;
      const ringStep = maxR * 0.03;
      const ringThick = maxR * 0.02;
      for (let s = 0; s < 96; s++) {
        const angle = (s / 96) * Math.PI * 2 - Math.PI / 2;
        const inner = maxR * 0.675;
        const sym = symCount > 0 ? d.symbols[s % symCount] : null;
        const symAmp = sym ? Math.min(1, Math.abs(sym.changePercent24h) / 14) : 0.12;
        const symUp = sym ? sym.changePercent24h >= 0 : true;
        const activity = Math.max(pre.buckets[s]!, symAmp * 0.55);

        const segs = Math.max(1, Math.round(activity * 5));
        for (let k = 0; k < segs; k++) {
          const rMid = inner + k * ringStep + ringThick * 0.5;
          ctx.beginPath();
          ctx.arc(cx, cy, rMid, angle - 0.02, angle + 0.02);
          ctx.lineWidth = ringThick;
          if (pre.bucketSign[s] === 1) {
            ctx.strokeStyle = light
              ? `rgba(5, 150, 105, ${0.55 + k * 0.10})`
              : `rgba(14, 203, 129, ${0.44 + k * 0.12})`;
          } else if (pre.buckets[s]! > 0.2) {
            ctx.strokeStyle = light
              ? `rgba(37, 99, 235, ${0.42 + k * 0.11})`
              : `rgba(96, 165, 250, ${0.34 + k * 0.11})`;
          } else {
            ctx.strokeStyle = light
              ? symUp
                ? `rgba(5, 150, 105, ${0.24 + k * 0.09})`
                : `rgba(220, 38, 38, ${0.24 + k * 0.09})`
              : symUp
                ? `rgba(14, 203, 129, ${0.15 + k * 0.07})`
                : `rgba(246, 70, 93, ${0.15 + k * 0.07})`;
          }
          ctx.stroke();
        }
      }

      // 外圈星尘粒子
      const pulsePhase = reduced ? 0 : ts * 0.00045;
      for (let i = 0; i < pre.stars.length; i++) {
        const st = pre.stars[i]!;
        const a = st.angleOffset + pulsePhase * 0.1;
        const r = maxR * (0.865 + st.mag * 0.095);
        const px = cx + Math.cos(a) * r;
        const py = cy + Math.sin(a) * r;
        const twinkle = reduced ? 0.85 : 0.55 + 0.45 * Math.sin(ts * 0.004 + i * 1.7);
        ctx.beginPath();
        ctx.arc(px, py, 1.05 + st.mag * 1.3, 0, Math.PI * 2);
        ctx.fillStyle = light
          ? st.up
            ? `rgba(5, 150, 105, ${(0.45 + 0.45 * twinkle).toFixed(2)})`
            : `rgba(220, 38, 38, ${(0.45 + 0.45 * twinkle).toFixed(2)})`
          : st.up
            ? `rgba(14, 203, 129, ${(0.35 + 0.55 * twinkle).toFixed(2)})`
            : `rgba(246, 70, 93, ${(0.35 + 0.55 * twinkle).toFixed(2)})`;
        ctx.fill();
      }

      // 24 小时刻度：置于外圈表盘外沿（maxR * 1.11），按半径自适应步长与字号，永不侵入中心读数区
      const tickStep = maxR < 86 ? 6 : 3;
      const tickFontSize = maxR < 90 ? 9 : 10;
      const tickRadius = maxR * 1.105;
      ctx.font = `600 ${tickFontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = light ? 'rgba(75, 85, 99, 0.88)' : 'rgba(148, 161, 181, 0.78)';
      for (let hr = 0; hr < 24; hr += tickStep) {
        const a = (hr / 24) * Math.PI * 2 - Math.PI / 2;
        const tx = Math.max(16, Math.min(w - 16, cx + Math.cos(a) * tickRadius));
        const ty = Math.max(8, Math.min(h - 8, cy + Math.sin(a) * tickRadius));
        ctx.fillText(`${String(hr).padStart(2, '0')}时`, tx, ty);
      }

      // 中心真实权益微弧线（贴着内圈顶部边缘，不遮挡中心文字）
      if (pre.curveSlice.length >= 2) {
        ctx.beginPath();
        const len = pre.curveSlice.length;
        for (let idx = 0; idx < len; idx++) {
          const pt = pre.curveSlice[idx]!;
          const a = -Math.PI * 0.76 + (idx / Math.max(1, len - 1)) * (Math.PI * 0.52);
          const norm = (pt.equity - pre.minEq) / pre.spanEq;
          const rr = maxR * (0.50 + norm * 0.08);
          const x = cx + Math.cos(a) * rr;
          const y = cy + Math.sin(a) * rr;
          if (idx === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = light
          ? d.totalPnl >= 0
            ? 'rgba(5, 150, 105, 0.90)'
            : 'rgba(220, 38, 38, 0.90)'
          : d.totalPnl >= 0
            ? 'rgba(14, 203, 129, 0.88)'
            : 'rgba(246, 70, 93, 0.88)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }

      // 实时激光走时指针（无 shadowBlur，改用双层透明光晕圈）
      const tipX = cx + Math.cos(nowAngle) * (maxR * 0.97);
      const tipY = cy + Math.sin(nowAngle) * (maxR * 0.97);
      const baseX = cx + Math.cos(nowAngle) * (maxR * 0.64);
      const baseY = cy + Math.sin(nowAngle) * (maxR * 0.64);
      ctx.beginPath();
      ctx.moveTo(baseX, baseY);
      ctx.lineTo(tipX, tipY);
      ctx.strokeStyle = light ? 'rgba(55, 65, 81, 0.85)' : 'rgba(237, 241, 247, 0.90)';
      ctx.lineWidth = 1.4;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(tipX, tipY, 6, 0, Math.PI * 2);
      ctx.fillStyle = light ? 'rgba(5, 150, 105, 0.22)' : 'rgba(14, 203, 129, 0.28)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(tipX, tipY, 2.8, 0, Math.PI * 2);
      ctx.fillStyle = light ? '#059669' : '#0ecb81';
      ctx.fill();

      // 中心全中文全息读数：按半径等比缩放字号、行距与最大宽度，确保 1280×800 / 390×844 清晰零重叠
      const scale = Math.max(0.76, Math.min(1.12, maxR / 96));
      const labelFs = Math.max(9.5, Math.round(10 * scale));
      const equityFs = Math.max(15, Math.round(20 * scale));
      const pnlFs = Math.max(10, Math.round(11.5 * scale));
      const wrFs = Math.max(9.5, Math.round(10 * scale));

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      ctx.fillStyle = light ? '#4b5563' : 'rgba(148, 161, 181, 0.85)';
      ctx.font = `600 ${labelFs}px system-ui, -apple-system, sans-serif`;
      ctx.fillText(d.paperOnly ? '模拟账户权益' : '实盘账户权益', cx, cy - 23 * scale, innerR * 1.48);

      ctx.fillStyle = light ? '#090d14' : '#ffffff';
      ctx.font = `700 ${equityFs}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.fillText(
        fmtAsset(d.accountEquity, 'USDT', 2).replace(' USDT', ''),
        cx,
        cy - 3 * scale,
        innerR * 1.82,
      );

      ctx.fillStyle = light
        ? d.totalPnl >= 0
          ? '#059669'
          : '#dc2626'
        : d.totalPnl >= 0
          ? '#0ecb81'
          : '#f6465d';
      ctx.font = `700 ${pnlFs}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.fillText(
        `${fmtUsdSigned(d.totalPnl, 2)} (${fmtPercent(d.returnPct)})`,
        cx,
        cy + 14 * scale,
        innerR * 1.72,
      );

      ctx.fillStyle = light ? '#4b5563' : 'rgba(148, 161, 181, 0.82)';
      ctx.font = `600 ${wrFs}px system-ui, -apple-system, sans-serif`;
      const wrText =
        d.winRatePct !== null
          ? `胜率 ${d.winRatePct.toFixed(0)}% · ${d.wins}盈/${d.losses}亏`
          : fmtBeijingTime(nowMs, 'hms');
      ctx.fillText(wrText, cx, cy + 29 * scale, innerR * 1.46);
    },
    [isLight, accountEquity, totalPnl, returnPct, winRatePct, wins, losses, paperOnly, precomputed],
  );

  return (
    <div className="relative h-full w-full">
      <canvas ref={canvasRef} className="absolute inset-0 block h-full w-full" aria-label="24小时量子热力表盘" />
    </div>
  );
}

/* ==========================================================================
 *  2. 全市场永续 360° 极坐标态势雷达（缓存极坐标 + 桌面 6 翼标牌 + 手机 Top 3 紧凑标牌）
 * ========================================================================== */

interface RadarBasePoint {
  sym: MarketSymbol;
  angle: number;
  cos: number;
  sin: number;
  normR: number;
  dotR: number;
  up: boolean;
  radar: ManagedRadarItemView | null;
}

interface RadarLayoutPoint {
  base: RadarBasePoint;
  x: number;
  y: number;
}

interface RadarSceneCache {
  key: string;
  bgGlow: CanvasGradient;
  cx: number;
  cy: number;
  maxR: number;
  topReserve: number;
  bottomReserve: number;
  availH: number;
  points: RadarLayoutPoint[];
  featured: RadarLayoutPoint[];
  leftList: RadarLayoutPoint[];
  rightList: RadarLayoutPoint[];
}

export function PolarAlphaRadarCanvas({
  symbols,
  radarItems,
}: {
  symbols: MarketSymbol[];
  radarItems: ManagedRadarItemView[];
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isLight = useIsLightSkin();
  const lightRef = useRef(isLight);
  lightRef.current = isLight;

  // 仅在 symbols / radarItems 变更时执行 FNV 哈希、极坐标映射与焦点排序（零每帧排序）
  const baseData = useMemo(() => {
    const radarMap = new Map<string, ManagedRadarItemView>();
    for (const r of radarItems) radarMap.set(r.symbol, r);

    const points: RadarBasePoint[] = new Array(symbols.length);
    for (let i = 0; i < symbols.length; i++) {
      const sym = symbols[i]!;
      const pct = sym.changePercent24h;
      const up = pct >= 0;
      const highVol = sym.quoteVolume24h >= 20_000_000;
      const h1 = hashOf(sym.symbol);
      const localFrac = 0.07 + h1 * 0.86;
      let angle: number;
      if (up && highVol) angle = -Math.PI * 0.5 + localFrac * (Math.PI * 0.5);
      else if (up && !highVol) angle = localFrac * (Math.PI * 0.5);
      else if (!up && highVol) angle = -Math.PI + localFrac * (Math.PI * 0.5);
      else angle = Math.PI * 0.5 + localFrac * (Math.PI * 0.5);

      const absPct = Math.abs(pct);
      const normR = Math.min(0.96, 0.16 + (Math.log1p(absPct) / Math.log1p(55)) * 0.80);
      const volLog = Math.log10(Math.max(100_000, sym.quoteVolume24h));
      const radar = radarMap.get(sym.symbol) ?? null;
      const dotR = radar ? 4.4 : Math.max(1.6, Math.min(3.6, (volLog - 4.8) * 0.65));

      points[i] = {
        sym,
        angle,
        cos: Math.cos(angle),
        sin: Math.sin(angle),
        normR,
        dotR,
        up,
        radar,
      };
    }

    const featuredIdx: number[] = [];
    const picked = new Set<string>();
    const pushIdx = (idx: number) => {
      if (idx < 0 || featuredIdx.length >= 6) return;
      const s = points[idx]!.sym.symbol;
      if (picked.has(s)) return;
      picked.add(s);
      featuredIdx.push(idx);
    };

    const radarIndices: number[] = [];
    const moverIndices: number[] = [];
    let btcIdx = -1;
    for (let i = 0; i < points.length; i++) {
      const p = points[i]!;
      if (p.radar !== null) radarIndices.push(i);
      if (p.sym.symbol === 'BTCUSDT') btcIdx = i;
      if (p.sym.quoteVolume24h >= 15_000_000) moverIndices.push(i);
    }
    radarIndices.sort((a, b) => (points[b]!.radar?.score ?? 0) - (points[a]!.radar?.score ?? 0));
    for (let i = 0; i < Math.min(4, radarIndices.length); i++) pushIdx(radarIndices[i]!);
    pushIdx(btcIdx);
    moverIndices.sort((a, b) => Math.abs(points[b]!.sym.changePercent24h) - Math.abs(points[a]!.sym.changePercent24h));
    for (let i = 0; i < moverIndices.length && featuredIdx.length < 6; i++) pushIdx(moverIndices[i]!);

    return { points, featuredIdx };
  }, [symbols, radarItems]);

  const baseRef = useRef(baseData);
  baseRef.current = baseData;
  const sceneCacheRef = useRef<RadarSceneCache | null>(null);

  useCanvasRunner(
    canvasRef,
    ({ ctx, w, h, ts, reduced }) => {
      const data = baseRef.current;
      const light = lightRef.current;
      const isCompact = w < 520;

      const cacheKey = `${w}x${h}:${light ? 1 : 0}:${data.points.length}:${data.featuredIdx.join(',')}`;
      let scene = sceneCacheRef.current?.key === cacheKey ? sceneCacheRef.current : null;
      if (!scene) {
        const topReserve = isCompact ? 10 : 12;
        const bottomReserve = isCompact ? 50 : 38;
        const availH = Math.max(120, h - topReserve - bottomReserve);
        const cx = w * 0.5;
        const cy = topReserve + availH * 0.5;
        const maxR = Math.min(availH * 0.42, !isCompact ? w * 0.27 : w * 0.34);

        const bgGlow = ctx.createRadialGradient(cx, cy, maxR * 0.08, cx, cy, maxR * 1.45);
        if (light) {
          bgGlow.addColorStop(0, 'rgba(37, 99, 235, 0.08)');
          bgGlow.addColorStop(0.55, 'rgba(5, 150, 105, 0.04)');
          bgGlow.addColorStop(1, 'rgba(243, 245, 248, 0)');
        } else {
          bgGlow.addColorStop(0, 'rgba(59, 130, 246, 0.14)');
          bgGlow.addColorStop(0.55, 'rgba(14, 203, 129, 0.06)');
          bgGlow.addColorStop(1, 'rgba(11, 14, 17, 0)');
        }

        const layoutPts: RadarLayoutPoint[] = new Array(data.points.length);
        for (let i = 0; i < data.points.length; i++) {
          const base = data.points[i]!;
          const radius = base.normR * maxR;
          layoutPts[i] = {
            base,
            x: cx + base.cos * radius,
            y: cy + base.sin * radius,
          };
        }

        const featured = data.featuredIdx.map((idx) => layoutPts[idx]!).filter(Boolean);
        const leftList: RadarLayoutPoint[] = [];
        const rightList: RadarLayoutPoint[] = [];
        for (const fp of featured) {
          if (fp.x < cx && leftList.length < 3) leftList.push(fp);
          else if (rightList.length < 3) rightList.push(fp);
          else leftList.push(fp);
        }
        leftList.sort((a, b) => a.y - b.y);
        rightList.sort((a, b) => a.y - b.y);

        scene = {
          key: cacheKey,
          bgGlow,
          cx,
          cy,
          maxR,
          topReserve,
          bottomReserve,
          availH,
          points: layoutPts,
          featured,
          leftList,
          rightList,
        };
        sceneCacheRef.current = scene;
      }

      const { cx, cy, maxR, topReserve, bottomReserve, availH, points, featured, leftList, rightList } = scene;

      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = scene.bgGlow;
      ctx.fillRect(0, 0, w, h);

      // 1. 4 个同心轨道环（对应真实 24h 涨跌振幅：3% / 10% / 20% / 40%+）
      const ringDefs = [
        { frac: 0.28, label: '3%' },
        { frac: 0.52, label: '10%' },
        { frac: 0.76, label: '20%' },
        { frac: 1.0, label: '40%+' },
      ];
      ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const ring of ringDefs) {
        const rr = maxR * ring.frac;
        ctx.beginPath();
        ctx.arc(cx, cy, rr, 0, Math.PI * 2);
        ctx.strokeStyle = light
          ? ring.frac === 1
            ? 'rgba(37, 99, 235, 0.34)'
            : 'rgba(17, 24, 39, 0.11)'
          : ring.frac === 1
            ? 'rgba(96, 165, 250, 0.30)'
            : 'rgba(148, 161, 181, 0.12)';
        ctx.lineWidth = ring.frac === 1 ? 1.2 : 0.8;
        ctx.stroke();

        ctx.fillStyle = light ? 'rgba(75, 85, 99, 0.82)' : 'rgba(148, 161, 181, 0.55)';
        ctx.fillText(ring.label, cx, cy - rr + 8);
      }

      // 2. 十字象限坐标轴 + 45° 辅助虚线
      ctx.strokeStyle = light ? 'rgba(17, 24, 39, 0.14)' : 'rgba(148, 161, 181, 0.15)';
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(cx - maxR * 1.05, cy);
      ctx.lineTo(cx + maxR * 1.05, cy);
      ctx.moveTo(cx, cy - maxR * 1.05);
      ctx.lineTo(cx, cy + maxR * 1.05);
      ctx.stroke();

      ctx.setLineDash([3, 4]);
      ctx.strokeStyle = light ? 'rgba(17, 24, 39, 0.08)' : 'rgba(148, 161, 181, 0.08)';
      const diag = maxR * 0.72;
      ctx.beginPath();
      ctx.moveTo(cx - diag, cy - diag);
      ctx.lineTo(cx + diag, cy + diag);
      ctx.moveTo(cx + diag, cy - diag);
      ctx.lineTo(cx - diag, cy + diag);
      ctx.stroke();
      ctx.setLineDash([]);

      // 4 象限清晰中文说明标签
      const qTopY = Math.max(topReserve + 8, cy - maxR * 0.90);
      const qBotY = Math.min(h - bottomReserve - 8, cy + maxR * 0.90);
      const compactLabels = w < 460;
      const tightWings = w >= 520 && w < 620;
      ctx.font = compactLabels || tightWings
        ? '600 9.5px system-ui, -apple-system, sans-serif'
        : '600 10px system-ui, -apple-system, sans-serif';
      ctx.textBaseline = 'middle';

      const qXOffset = maxR * (tightWings ? 0.50 : 0.56);
      const rightLabelX = compactLabels ? w - 10 : cx + qXOffset;
      const leftLabelX = compactLabels ? 10 : cx - qXOffset;

      ctx.textAlign = compactLabels ? 'right' : 'left';
      ctx.fillStyle = light ? '#059669' : 'rgba(14, 203, 129, 0.78)';
      ctx.fillText('↗ 放量领涨区', rightLabelX, qTopY);
      ctx.fillStyle = light ? '#2563eb' : 'rgba(96, 165, 250, 0.78)';
      ctx.fillText('↘ 中小盘潜伏上涨', rightLabelX, qBotY);

      ctx.textAlign = compactLabels ? 'left' : 'right';
      ctx.fillStyle = light ? '#dc2626' : 'rgba(246, 70, 93, 0.78)';
      ctx.fillText('放量回调区 ↖', leftLabelX, qTopY);
      ctx.fillStyle = light ? '#4b5563' : 'rgba(148, 161, 181, 0.65)';
      ctx.fillText('弱势休整区 ↙', leftLabelX, qBotY);

      // 3. 实时旋转翡翠雷达扫描束
      const sweepAngle = reduced ? -Math.PI * 0.25 : ((ts * 0.00115) % (Math.PI * 2)) - Math.PI;
      const trailSpan = 0.72;
      const trailSteps = 20;
      for (let i = 0; i < trailSteps; i++) {
        const a0 = sweepAngle - (trailSpan * (i + 1)) / trailSteps;
        const a1 = sweepAngle - (trailSpan * i) / trailSteps;
        const alpha = (1 - i / trailSteps) * (light ? 0.12 : 0.16);
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, maxR, a0, a1);
        ctx.closePath();
        ctx.fillStyle = light
          ? `rgba(5, 150, 105, ${alpha.toFixed(3)})`
          : `rgba(14, 203, 129, ${alpha.toFixed(3)})`;
        ctx.fill();
      }
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(sweepAngle) * maxR, cy + Math.sin(sweepAngle) * maxR);
      ctx.strokeStyle = light ? 'rgba(5, 150, 105, 0.78)' : 'rgba(14, 203, 129, 0.84)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // 4. 绘制全部合约光点（使用无 GC 透明光晕圈替代每点 createRadialGradient）
      const twoPi = Math.PI * 2;
      for (let i = 0; i < points.length; i++) {
        const p = points[i]!;
        const b = p.base;
        let diff = sweepAngle - b.angle;
        if (diff < 0) diff += twoPi;
        else if (diff >= twoPi) diff -= twoPi;
        const ping = diff < 0.85 ? 1 - diff / 0.85 : 0;

        if (b.radar || ping > 0.35) {
          const haloR = b.dotR * (b.radar ? 2.8 : 2.1);
          ctx.beginPath();
          ctx.arc(p.x, p.y, haloR, 0, twoPi);
          if (b.radar) {
            ctx.fillStyle = light ? 'rgba(217, 119, 6, 0.22)' : 'rgba(245, 158, 11, 0.28)';
          } else if (b.up) {
            ctx.fillStyle = light
              ? `rgba(5, 150, 105, ${(0.20 * ping).toFixed(2)})`
              : `rgba(14, 203, 129, ${(0.24 * ping).toFixed(2)})`;
          } else {
            ctx.fillStyle = light
              ? `rgba(220, 38, 38, ${(0.20 * ping).toFixed(2)})`
              : `rgba(246, 70, 93, ${(0.24 * ping).toFixed(2)})`;
          }
          ctx.fill();
        }

        ctx.beginPath();
        ctx.arc(p.x, p.y, b.dotR + ping * 0.8, 0, twoPi);
        ctx.fillStyle = b.radar
          ? light
            ? '#d97706'
            : '#f59e0b'
          : light
            ? b.up
              ? `rgba(5, 150, 105, ${(0.62 + ping * 0.38).toFixed(2)})`
              : `rgba(220, 38, 38, ${(0.62 + ping * 0.38).toFixed(2)})`
            : b.up
              ? `rgba(14, 203, 129, ${(0.52 + ping * 0.48).toFixed(2)})`
              : `rgba(246, 70, 93, ${(0.52 + ping * 0.48).toFixed(2)})`;
        ctx.fill();
      }

      // 5. 焦点标牌：桌面端（>=520px）左右 3+3 外围引线标牌；手机端（<520px）保留底部 Top 3 紧凑标牌
      if (!isCompact && featured.length > 0) {
        const drawCalloutWing = (list: RadarLayoutPoint[], side: 'left' | 'right') => {
          const cardW = Math.min(144, Math.max(114, Math.floor((w - maxR * 2) * 0.40)));
          const cardH = 38;
          const slotStep = Math.min(62, (availH - 16) / Math.max(1, list.length));
          const startY = cy - ((list.length - 1) * slotStep) / 2;

          list.forEach((pt, idx) => {
            const boxX = side === 'left' ? 12 : w - cardW - 12;
            const rawBoxY = startY + idx * slotStep - cardH / 2;
            const boxY = Math.max(topReserve + 2, Math.min(h - bottomReserve - cardH - 2, rawBoxY));
            const anchorX = side === 'left' ? boxX + cardW : boxX;
            const anchorY = boxY + cardH / 2;
            const kneeX = side === 'left' ? anchorX + 16 : anchorX - 16;

            const isRadar = pt.base.radar !== null;
            const up = pt.base.up;
            const accentColor = light
              ? isRadar
                ? '#d97706'
                : up
                  ? '#059669'
                  : '#dc2626'
              : isRadar
                ? '#f59e0b'
                : up
                  ? '#0ecb81'
                  : '#f6465d';
            const strokeAlpha = light
              ? isRadar
                ? 'rgba(217, 119, 6, 0.55)'
                : up
                  ? 'rgba(5, 150, 105, 0.45)'
                  : 'rgba(220, 38, 38, 0.45)'
              : isRadar
                ? 'rgba(245, 158, 11, 0.55)'
                : up
                  ? 'rgba(14, 203, 129, 0.45)'
                  : 'rgba(246, 70, 93, 0.45)';

            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.lineTo(pt.x, pt.y);
            ctx.strokeStyle = light
              ? isRadar
                ? 'rgba(217, 119, 6, 0.24)'
                : 'rgba(37, 99, 235, 0.20)'
              : isRadar
                ? 'rgba(245, 158, 11, 0.25)'
                : 'rgba(96, 165, 250, 0.20)';
            ctx.lineWidth = 1;
            ctx.stroke();

            ctx.beginPath();
            ctx.moveTo(pt.x, pt.y);
            ctx.lineTo(kneeX, anchorY);
            ctx.lineTo(anchorX, anchorY);
            ctx.strokeStyle = strokeAlpha;
            ctx.lineWidth = 1.1;
            ctx.stroke();

            if (!reduced) {
              const phase = (ts * 0.0007 + idx * 0.31) % 1;
              const lx = pt.x + (kneeX - pt.x) * phase;
              const ly = pt.y + (anchorY - pt.y) * phase;
              ctx.beginPath();
              ctx.arc(lx, ly, 2, 0, twoPi);
              ctx.fillStyle = accentColor;
              ctx.fill();
            }

            ctx.beginPath();
            ctx.arc(pt.x, pt.y, 7.5, 0, twoPi);
            ctx.strokeStyle = strokeAlpha;
            ctx.lineWidth = 1.1;
            ctx.stroke();

            ctx.fillStyle = light ? 'rgba(255, 255, 255, 0.96)' : 'rgba(19, 23, 32, 0.92)';
            ctx.strokeStyle = strokeAlpha;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(boxX, boxY, cardW, cardH, 7);
            ctx.fill();
            ctx.stroke();

            ctx.fillStyle = accentColor;
            ctx.beginPath();
            ctx.roundRect(boxX, boxY + 6, 2.5, cardH - 12, 2);
            ctx.fill();

            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillStyle = light ? '#090d14' : '#ffffff';
            ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
            ctx.fillText(pt.base.sym.baseAsset.slice(0, 8), boxX + 9, boxY + 13);

            ctx.textAlign = 'right';
            ctx.fillStyle = accentColor;
            ctx.font = '700 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
            ctx.fillText(
              pt.base.radar ? `${Math.round(pt.base.radar.score)}分` : fmtPercent(pt.base.sym.changePercent24h),
              boxX + cardW - 8,
              boxY + 13,
            );

            ctx.textAlign = 'left';
            ctx.fillStyle = light ? '#4b5563' : 'rgba(148, 161, 181, 0.85)';
            ctx.font = '500 10px ui-monospace, SFMono-Regular, Menlo, monospace';
            ctx.fillText(fmtPriceUsd(pt.base.sym.price), boxX + 9, boxY + 27);

            if (pt.base.radar) {
              ctx.textAlign = 'right';
              ctx.fillStyle = light
                ? up
                  ? '#059669'
                  : '#dc2626'
                : up
                  ? '#0ecb81'
                  : '#f6465d';
              ctx.fillText(fmtPercent(pt.base.sym.changePercent24h), boxX + cardW - 8, boxY + 27);
            }
          });
        };

        drawCalloutWing(leftList, 'left');
        drawCalloutWing(rightList, 'right');
      } else if (isCompact && featured.length > 0) {
        // 手机窄屏保留 Top 3 紧凑标牌，沿底边三列排布并与对应光点建立瞄准环 + 细引线
        const top3 = featured.slice(0, 3);
        const padX = 8;
        const gap = 6;
        const cardH = 34;
        const cardW = Math.floor((w - padX * 2 - gap * (top3.length - 1)) / top3.length);
        const boxY = h - cardH - 6;

        top3.forEach((pt, idx) => {
          const boxX = padX + idx * (cardW + gap);
          const isRadar = pt.base.radar !== null;
          const up = pt.base.up;
          const accentColor = light
            ? isRadar
              ? '#d97706'
              : up
                ? '#059669'
                : '#dc2626'
            : isRadar
              ? '#f59e0b'
              : up
                ? '#0ecb81'
                : '#f6465d';
          const strokeAlpha = light
            ? isRadar
              ? 'rgba(217, 119, 6, 0.48)'
              : up
                ? 'rgba(5, 150, 105, 0.42)'
                : 'rgba(220, 38, 38, 0.42)'
            : isRadar
              ? 'rgba(245, 158, 11, 0.50)'
              : up
                ? 'rgba(14, 203, 129, 0.42)'
                : 'rgba(246, 70, 93, 0.42)';

          // 目标瞄准圈 + 轻引线
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 6.5, 0, twoPi);
          ctx.strokeStyle = strokeAlpha;
          ctx.lineWidth = 1;
          ctx.stroke();

          ctx.beginPath();
          ctx.moveTo(pt.x, pt.y);
          ctx.lineTo(boxX + cardW * 0.5, boxY);
          ctx.strokeStyle = light ? 'rgba(17, 24, 39, 0.14)' : 'rgba(148, 161, 181, 0.20)';
          ctx.lineWidth = 0.8;
          ctx.stroke();

          // 紧凑标牌卡
          ctx.fillStyle = light ? 'rgba(255, 255, 255, 0.96)' : 'rgba(19, 23, 32, 0.92)';
          ctx.strokeStyle = strokeAlpha;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(boxX, boxY, cardW, cardH, 6);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = accentColor;
          ctx.beginPath();
          ctx.roundRect(boxX, boxY + 5, 2.5, cardH - 10, 2);
          ctx.fill();

          ctx.textBaseline = 'middle';
          ctx.textAlign = 'left';
          ctx.fillStyle = light ? '#090d14' : '#ffffff';
          ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.fillText(pt.base.sym.baseAsset.slice(0, 6), boxX + 7, boxY + 11.5, cardW * 0.52);

          ctx.textAlign = 'right';
          ctx.fillStyle = accentColor;
          ctx.font = '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.fillText(
            pt.base.radar ? `${Math.round(pt.base.radar.score)}分` : fmtPercent(pt.base.sym.changePercent24h),
            boxX + cardW - 6,
            boxY + 11.5,
            cardW * 0.45,
          );

          ctx.textAlign = 'left';
          ctx.fillStyle = light ? '#4b5563' : 'rgba(148, 161, 181, 0.85)';
          ctx.font = '500 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.fillText(fmtPriceUsd(pt.base.sym.price), boxX + 7, boxY + 24.5, cardW - 14);
        });
      }

      // 6. 中心 AI500 雷达中枢核心
      const pulse = reduced ? 1 : 1 + 0.1 * Math.sin(ts * 0.004);
      ctx.beginPath();
      ctx.arc(cx, cy, 26 * pulse, 0, twoPi);
      ctx.fillStyle = light ? 'rgba(37, 99, 235, 0.12)' : 'rgba(59, 130, 246, 0.22)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(cx, cy, 17, 0, twoPi);
      ctx.fillStyle = light ? '#ffffff' : '#131720';
      ctx.strokeStyle = light ? '#2563eb' : 'rgba(96, 165, 250, 0.90)';
      ctx.lineWidth = 1.6;
      ctx.fill();
      ctx.stroke();

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = light ? '#090d14' : '#ffffff';
      ctx.font = '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillText('AI500', cx, cy - 3);
      ctx.fillStyle = light ? '#059669' : '#0ecb81';
      ctx.font = '600 8.5px system-ui, -apple-system, sans-serif';
      ctx.fillText('雷达中枢', cx, cy + 7.5);
    },
    [isLight, baseData],
  );

  return (
    <div className="relative h-full w-full">
      <canvas ref={canvasRef} className="absolute inset-0 block h-full w-full" aria-label="全市场永续360度极坐标态势雷达" />
    </div>
  );
}

/* ==========================================================================
 *  3. 实时信号神经网络流（全中文节点，无 shadowBlur 高性能绘制）
 * ========================================================================== */

export function NeuralPipelineCanvas({
  symbols,
  totalSymbols,
  radarItems,
  runningCount,
  liveRunningCount = 0,
  paperOnly = false,
  latestCycle,
  openPositions,
}: {
  symbols: MarketSymbol[];
  totalSymbols: number;
  radarItems: ManagedRadarItemView[];
  runningCount: number;
  liveRunningCount?: number;
  paperOnly?: boolean;
  latestCycle: number | null;
  openPositions: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isLight = useIsLightSkin();
  const lightRef = useRef(isLight);
  lightRef.current = isLight;

  const dataRef = useRef({
    symbols,
    totalSymbols,
    radarItems,
    runningCount,
    liveRunningCount,
    paperOnly,
    latestCycle,
    openPositions,
  });
  dataRef.current = {
    symbols,
    totalSymbols,
    radarItems,
    runningCount,
    liveRunningCount,
    paperOnly,
    latestCycle,
    openPositions,
  };

  useCanvasRunner(
    canvasRef,
    ({ ctx, w, h, ts, reduced }) => {
      const d = dataRef.current;
      const light = lightRef.current;

      ctx.clearRect(0, 0, w, h);

      const compact = w < 480;
      const leftBoxW = compact ? 96 : 120;
      const rightBoxW = compact ? 112 : 140;
      const leftHalf = leftBoxW / 2;
      const rightHalf = rightBoxW / 2;
      const hubR = compact ? 30 : 38;

      const inputs = d.symbols.slice(0, 4);
      const leftX = Math.max(leftHalf + 10, w * 0.14);
      const centerX = w * 0.5;
      const rightX = Math.min(w - rightHalf - 10, w * 0.84);
      const bottomReserve = compact ? 22 : 34;
      const usableH = Math.max(140, h - bottomReserve);
      const midY = usableH * 0.5;

      const executorSub =
        d.runningCount === 0
          ? '待机中'
          : !d.paperOnly && d.liveRunningCount > 0
            ? '实盘在线'
            : '模拟在线';
      const rightNodes = [
        { title: 'AI500 六维引擎', sub: `${d.radarItems.length} 个焦点标的`, color: light ? '#2563eb' : '#60a5fa', halo: light ? 'rgba(37, 99, 235, 0.22)' : 'rgba(96, 165, 250, 0.28)' },
        { title: 'LLM 三段式大脑', sub: d.latestCycle ? `周期 #${d.latestCycle}` : '待命中', color: light ? '#1d4ed8' : '#3b82f6', halo: light ? 'rgba(29, 78, 216, 0.22)' : 'rgba(59, 130, 246, 0.28)' },
        { title: '硬风控闸门', sub: `持仓 ${d.openPositions} · 强校验`, color: light ? '#d97706' : '#f59e0b', halo: light ? 'rgba(217, 119, 6, 0.22)' : 'rgba(245, 158, 11, 0.28)' },
        { title: '交易所执行器', sub: executorSub, color: light ? '#059669' : '#0ecb81', halo: light ? 'rgba(5, 150, 105, 0.22)' : 'rgba(14, 203, 129, 0.28)' },
      ];

      const rowY = (idx: number, total: number) => usableH * 0.16 + (idx / Math.max(1, total - 1)) * (usableH * 0.68);
      const twoPi = Math.PI * 2;

      inputs.forEach((sym, i) => {
        const y = rowY(i, 4);
        const up = sym.changePercent24h >= 0;
        const c1x = leftX + (centerX - leftX) * 0.5;
        ctx.beginPath();
        ctx.moveTo(leftX + leftHalf, y);
        ctx.bezierCurveTo(c1x, y, c1x, midY, centerX - hubR, midY);
        ctx.strokeStyle = light
          ? up
            ? 'rgba(5, 150, 105, 0.40)'
            : 'rgba(220, 38, 38, 0.40)'
          : up
            ? 'rgba(14, 203, 129, 0.38)'
            : 'rgba(246, 70, 93, 0.38)';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        const t = reduced ? 0.5 : (ts * 0.00065 + i * 0.25) % 1;
        const inv = 1 - t;
        const px =
          inv * inv * inv * (leftX + leftHalf) +
          3 * inv * inv * t * c1x +
          3 * inv * t * t * c1x +
          t * t * t * (centerX - hubR);
        const py =
          inv * inv * inv * y +
          3 * inv * inv * t * y +
          3 * inv * t * t * midY +
          t * t * t * midY;
        const dotColor = light ? (up ? '#059669' : '#dc2626') : up ? '#0ecb81' : '#f6465d';
        const haloColor = light
          ? up
            ? 'rgba(5, 150, 105, 0.24)'
            : 'rgba(220, 38, 38, 0.24)'
          : up
            ? 'rgba(14, 203, 129, 0.30)'
            : 'rgba(246, 70, 93, 0.30)';
        ctx.beginPath();
        ctx.arc(px, py, 6.2, 0, twoPi);
        ctx.fillStyle = haloColor;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(px, py, 3, 0, twoPi);
        ctx.fillStyle = dotColor;
        ctx.fill();

        ctx.fillStyle = light ? 'rgba(255, 255, 255, 0.96)' : 'rgba(19, 23, 32, 0.94)';
        ctx.strokeStyle = light
          ? up
            ? 'rgba(5, 150, 105, 0.45)'
            : 'rgba(220, 38, 38, 0.45)'
          : up
            ? 'rgba(14, 203, 129, 0.42)'
            : 'rgba(246, 70, 93, 0.42)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(leftX - leftHalf, y - 20, leftBoxW, 40, 8);
        ctx.fill();
        ctx.stroke();

        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = light ? '#090d14' : '#ffffff';
        ctx.font = compact
          ? '700 10px ui-monospace, SFMono-Regular, Menlo, monospace'
          : '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(sym.baseAsset.slice(0, 6), leftX - leftHalf + 8, y - 6);
        ctx.fillStyle = dotColor;
        ctx.font = compact
          ? '600 9.5px ui-monospace, SFMono-Regular, Menlo, monospace'
          : '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(fmtPriceUsd(sym.price), leftX - leftHalf + 8, y + 9);
        ctx.textAlign = 'right';
        ctx.fillText(fmtPercent(sym.changePercent24h), leftX + leftHalf - 8, y - 6);
      });

      rightNodes.forEach((rn, i) => {
        const y = rowY(i, 4);
        const c2x = centerX + (rightX - centerX) * 0.5;
        ctx.beginPath();
        ctx.moveTo(centerX + hubR, midY);
        ctx.bezierCurveTo(c2x, midY, c2x, y, rightX - rightHalf, y);
        ctx.strokeStyle = `${rn.color}66`;
        ctx.lineWidth = 1.6;
        ctx.stroke();

        const t = reduced ? 0.5 : (ts * 0.00058 + i * 0.23 + 0.12) % 1;
        const inv = 1 - t;
        const px =
          inv * inv * inv * (centerX + hubR) +
          3 * inv * inv * t * c2x +
          3 * inv * t * t * c2x +
          t * t * t * (rightX - rightHalf);
        const py =
          inv * inv * inv * midY +
          3 * inv * inv * t * midY +
          3 * inv * t * t * y +
          t * t * t * y;
        ctx.beginPath();
        ctx.arc(px, py, 6.5, 0, twoPi);
        ctx.fillStyle = rn.halo;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(px, py, 3.2, 0, twoPi);
        ctx.fillStyle = rn.color;
        ctx.fill();

        ctx.fillStyle = light ? 'rgba(255, 255, 255, 0.96)' : 'rgba(19, 23, 32, 0.94)';
        ctx.strokeStyle = `${rn.color}70`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(rightX - rightHalf, y - 20, rightBoxW, 40, 8);
        ctx.fill();
        ctx.stroke();

        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = light ? '#090d14' : '#ffffff';
        ctx.font = compact
          ? '700 10px system-ui, -apple-system, sans-serif'
          : '700 11px system-ui, -apple-system, sans-serif';
        ctx.fillText(rn.title, rightX - rightHalf + 8, y - 6);
        ctx.fillStyle = rn.color;
        ctx.font = compact
          ? '600 9.5px system-ui, -apple-system, sans-serif'
          : '600 10px system-ui, -apple-system, sans-serif';
        ctx.fillText(rn.sub, rightX - rightHalf + 8, y + 9);
      });

      const pulse = reduced ? 1 : 1 + 0.12 * Math.sin(ts * 0.0045);
      ctx.beginPath();
      ctx.arc(centerX, midY, (hubR + 18) * pulse, 0, twoPi);
      ctx.fillStyle = light ? 'rgba(37, 99, 235, 0.10)' : 'rgba(59, 130, 246, 0.22)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(centerX, midY, hubR, 0, twoPi);
      ctx.fillStyle = light ? '#ffffff' : '#131720';
      ctx.strokeStyle = light ? '#2563eb' : '#3b82f6';
      ctx.lineWidth = 2;
      ctx.fill();
      ctx.stroke();

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = light ? '#090d14' : '#ffffff';
      ctx.font = compact
        ? '700 9.5px system-ui, -apple-system, sans-serif'
        : '700 11px system-ui, -apple-system, sans-serif';
      ctx.fillText('AI 核心中枢', centerX, midY - 6);
      ctx.fillStyle = light ? '#059669' : '#0ecb81';
      ctx.font = compact
        ? '600 9px ui-monospace, SFMono-Regular, Menlo, monospace'
        : '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillText(`${d.totalSymbols || d.symbols.length} 永续`, centerX, midY + 9);
    },
    [isLight, symbols, totalSymbols, radarItems, runningCount, liveRunningCount, paperOnly, latestCycle, openPositions],
  );

  return (
    <div className="relative h-full w-full">
      <canvas ref={canvasRef} className="absolute inset-0 block h-full w-full" aria-label="实时量化信号神经网络流" />
    </div>
  );
}

/* ==========================================================================
 *  4. 全市场分层流动性 24h 收益分布霓虹脊线频谱（缓存排序、直方图与渐变）
 * ========================================================================== */

const RIDGE_LAYERS = 7;
const RIDGE_BINS = 40;

interface RidgeLayerData {
  normBins: Float32Array;
}

interface RidgeGradCache {
  key: string;
  fills: CanvasGradient[];
  strokes: CanvasGradient[];
}

export function QuantumRidgeCanvas({ symbols }: { symbols: MarketSymbol[] }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isLight = useIsLightSkin();
  const lightRef = useRef(isLight);
  lightRef.current = isLight;

  // 仅在 symbols 变化时执行 522 币排序与 7 层直方图平滑
  const layersData = useMemo<RidgeLayerData[]>(() => {
    const sorted = [...symbols].sort((a, b) => b.quoteVolume24h - a.quoteVolume24h);
    const chunkSize = Math.max(1, Math.ceil(sorted.length / RIDGE_LAYERS));
    const out: RidgeLayerData[] = [];

    for (let l = 0; l < RIDGE_LAYERS; l++) {
      const start = l * chunkSize;
      const end = Math.min(sorted.length, start + chunkSize);
      const hist = new Float32Array(RIDGE_BINS);
      for (let i = start; i < end; i++) {
        const s = sorted[i]!;
        const clamped = Math.max(-16, Math.min(16, s.changePercent24h));
        const b = Math.min(RIDGE_BINS - 1, Math.max(0, Math.floor(((clamped + 16) / 32) * RIDGE_BINS)));
        for (let k = -2; k <= 2; k++) {
          const idx = b + k;
          if (idx >= 0 && idx < RIDGE_BINS) {
            const weight = k === 0 ? 1 : Math.abs(k) === 1 ? 0.55 : 0.2;
            hist[idx] = hist[idx]! + weight;
          }
        }
      }
      let maxVal = 0.01;
      for (let b = 0; b < RIDGE_BINS; b++) {
        if (hist[b]! > maxVal) maxVal = hist[b]!;
      }
      const normBins = new Float32Array(RIDGE_BINS);
      for (let b = 0; b < RIDGE_BINS; b++) {
        normBins[b] = hist[b]! / maxVal;
      }
      out.push({ normBins });
    }
    return out;
  }, [symbols]);

  const layersRef = useRef(layersData);
  layersRef.current = layersData;
  const gradCacheRef = useRef<RidgeGradCache | null>(null);

  useCanvasRunner(
    canvasRef,
    ({ ctx, w, h, ts, reduced }) => {
      const layers = layersRef.current;
      const light = lightRef.current;
      ctx.clearRect(0, 0, w, h);

      const padX = 18;
      const plotW = w - padX * 2;
      const topY = 24;
      const botY = h - 22;
      const amp = (botY - topY) * 0.34;

      const gradKey = `${w}x${h}:${light ? 1 : 0}`;
      let grads = gradCacheRef.current?.key === gradKey ? gradCacheRef.current : null;
      if (!grads) {
        const fills: CanvasGradient[] = [];
        const strokes: CanvasGradient[] = [];
        for (let l = 0; l < RIDGE_LAYERS; l++) {
          const baseY = topY + (l / Math.max(1, RIDGE_LAYERS - 1)) * (botY - topY);
          const fillGrad = ctx.createLinearGradient(padX, baseY - amp, padX + plotW, baseY);
          if (light) {
            fillGrad.addColorStop(0, 'rgba(220, 38, 38, 0.16)');
            fillGrad.addColorStop(0.45, 'rgba(37, 99, 235, 0.20)');
            fillGrad.addColorStop(0.75, 'rgba(29, 78, 216, 0.14)');
            fillGrad.addColorStop(1, 'rgba(5, 150, 105, 0.22)');
          } else {
            fillGrad.addColorStop(0, 'rgba(246, 70, 93, 0.26)');
            fillGrad.addColorStop(0.45, 'rgba(59, 130, 246, 0.32)');
            fillGrad.addColorStop(0.75, 'rgba(96, 165, 250, 0.26)');
            fillGrad.addColorStop(1, 'rgba(14, 203, 129, 0.34)');
          }
          fills.push(fillGrad);

          const strokeGrad = ctx.createLinearGradient(padX, baseY, padX + plotW, baseY);
          if (light) {
            strokeGrad.addColorStop(0, 'rgba(220, 38, 38, 0.85)');
            strokeGrad.addColorStop(0.45, 'rgba(37, 99, 235, 0.90)');
            strokeGrad.addColorStop(0.78, 'rgba(29, 78, 216, 0.84)');
            strokeGrad.addColorStop(1, 'rgba(5, 150, 105, 0.92)');
          } else {
            strokeGrad.addColorStop(0, 'rgba(246, 70, 93, 0.78)');
            strokeGrad.addColorStop(0.45, 'rgba(59, 130, 246, 0.92)');
            strokeGrad.addColorStop(0.78, 'rgba(96, 165, 250, 0.85)');
            strokeGrad.addColorStop(1, 'rgba(14, 203, 129, 0.92)');
          }
          strokes.push(strokeGrad);
        }
        grads = { key: gradKey, fills, strokes };
        gradCacheRef.current = grads;
      }

      const zeroX = padX + plotW * 0.5;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(zeroX, 10);
      ctx.lineTo(zeroX, botY);
      ctx.strokeStyle = light ? 'rgba(17, 24, 39, 0.18)' : 'rgba(148, 161, 181, 0.22)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.setLineDash([]);

      for (let l = 0; l < RIDGE_LAYERS; l++) {
        const layer = layers[l]!;
        const baseY = topY + (l / Math.max(1, RIDGE_LAYERS - 1)) * (botY - topY);
        const breathe = reduced ? 1 : 0.92 + 0.08 * Math.sin(ts * 0.0022 + l * 0.85);

        ctx.beginPath();
        ctx.moveTo(padX, baseY);
        for (let b = 0; b < RIDGE_BINS; b++) {
          const x = padX + (b / (RIDGE_BINS - 1)) * plotW;
          const shimmer = reduced ? 0 : Math.sin(ts * 0.003 + b * 0.35 + l) * 1.4;
          const val = layer.normBins[b]! * amp * breathe;
          const y = baseY - val + shimmer * (val > 2 ? 1 : 0.2);
          ctx.lineTo(x, y);
        }
        ctx.lineTo(padX + plotW, baseY);
        ctx.closePath();

        ctx.fillStyle = grads.fills[l]!;
        ctx.fill();

        ctx.strokeStyle = grads.strokes[l]!;
        ctx.lineWidth = l === RIDGE_LAYERS - 1 ? 1.8 : 1.15;
        ctx.stroke();
      }

      ctx.font = '600 10px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = light ? '#4b5563' : 'rgba(148, 161, 181, 0.78)';
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left';
      ctx.fillText('-16% 左尾普跌', padX, h - 6);
      ctx.textAlign = 'center';
      ctx.fillText('0% 多空平衡轴', zeroX, h - 6);
      ctx.textAlign = 'right';
      ctx.fillText('+16% 右尾暴涨', padX + plotW, h - 6);
    },
    [isLight, layersData],
  );

  return (
    <div className="relative h-full w-full">
      <canvas ref={canvasRef} className="absolute inset-0 block h-full w-full" aria-label="全市场币种收益密度霓虹脊线频谱" />
    </div>
  );
}
