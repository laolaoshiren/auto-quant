/**
 * 动量狙击（v2.0）可选 AI 指挥官终审门禁（`packages/server/src/sniper/aiGate.ts`）
 *
 * 默认关闭（0 Token 纯算法狙击）；仅当用户显式开启 `sniperAiConfirm.enabled === true`
 * 且候选已通过两段式 A+ 雷达 + 6 点微观盘口过滤 + 确定性仓位审计后，才发起单次极轻量化终审：
 *   - 严格只允许返回 `{ decision: "APPROVE" | "REJECT", reason: string }`；
 *   - 绝不允许 AI 改杠杆、改止损、改仓位或发明池外标的；
 *   - 超时或网关异常按 `fallbackOnError` 优雅降级，绝不卡死交易循环。
 */

import type { Kline } from '@aq/shared';
import type { DecisionModel } from '../trader/traderHelpers.js';
import type { SniperAuditResult } from './auditor.js';
import type { SniperMicrostructureVerdict } from './microstructure.js';
import type { SniperBtcContext, SniperRadarHit } from './radar.js';

export interface SniperAiGateResult {
  approved: boolean;
  fallback: boolean;
  reason: string;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
}

function summarizeRecentBars(klines: readonly Kline[], count: number): string {
  return klines
    .slice(-count)
    .map((k) => {
      const chg = k.open > 0 ? ((k.close - k.open) / k.open) * 100 : 0;
      const range = k.high - k.low;
      const upWk = range > 0 ? ((k.high - Math.max(k.open, k.close)) / range) * 100 : 0;
      const loWk = range > 0 ? ((Math.min(k.open, k.close) - k.low) / range) * 100 : 0;
      return `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%(Wk ${Math.round(upWk)}/${Math.round(loWk)})`;
    })
    .join(', ');
}

function parseAiGateJson(raw: string): { decision: 'APPROVE' | 'REJECT'; reason: string } | null {
  const cleaned = raw.trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]) as Record<string, unknown>;
    const dec = String(obj.decision ?? '').trim().toUpperCase();
    if (dec !== 'APPROVE' && dec !== 'REJECT') return null;
    const reason = String(obj.reason ?? '').trim().slice(0, 140) || (dec === 'APPROVE' ? '结构干净放行' : 'AI 终审否决');
    return { decision: dec, reason };
  } catch {
    return null;
  }
}

export async function evaluateSniperAiGate(input: {
  model: DecisionModel | undefined;
  hit: SniperRadarHit;
  micro: SniperMicrostructureVerdict;
  audit: SniperAuditResult;
  btcContext: SniperBtcContext | null;
  timeoutSeconds: number;
  fallbackOnError: 'approve' | 'reject';
  signal?: AbortSignal;
}): Promise<SniperAiGateResult> {
  const { model, hit, micro, audit, btcContext, timeoutSeconds, fallbackOnError, signal } = input;
  if (!model) {
    const approve = fallbackOnError === 'approve';
    return {
      approved: approve,
      fallback: true,
      reason: approve ? '未绑定终审模型，按纯算法审计结果放行' : '未绑定终审模型，保守跳过',
      latencyMs: 0,
      promptTokens: null,
      completionTokens: null,
    };
  }

  const system = [
    '你是加密货币永续合约 Solo Commander V2 的最终风控审核官。',
    '候选标的已经通过：4H=1H=15m 三周期顺势雷达 + 6 点微观盘口深度/卖墙/BTC 门禁 + 确定性仓位与盈亏比审计。',
    '你的唯一职责是：快速识别明显的顶部插针、诱多/诱空陷阱或结构畸形。若形态健康干净，直接 APPROVE；若存在明显陷阱，REJECT 并用简短中文说明理由。',
    '严格只输出单行 JSON：{"decision":"APPROVE","reason":"..."} 或 {"decision":"REJECT","reason":"..."}，禁止输出多余文字。',
  ].join('\n');

  const user = [
    `标的: ${hit.symbol} ${hit.side.toUpperCase()} (${hit.dir}) | 评分: ${micro.adjustedScore} | 24h: ${hit.chg24hPct >= 0 ? '+' : ''}${hit.chg24hPct}% | 成交额: $${hit.vol24hM}M`,
    `动量指标: eff1H=${hit.eff1h}, eff15m=${hit.eff15m}, ATR1H=${hit.atr1hPct}%, RSI1H=${hit.rsi1h}, RSI15m=${hit.rsi15m}, dEMA9=${hit.distEma9Pct}%, 资金费=${hit.fundingPct}%, 基差=${hit.basisPct ?? 'N/A'}%`,
    `盘口: Top20深度=$${micro.top20DepthUsd ?? 'N/A'}, Imb=${micro.top20Imb !== null ? `${(micro.top20Imb * 100).toFixed(1)}%` : 'N/A'}, Spread=${micro.spreadBps ?? 'N/A'}bps`,
    `BTC状态: ${btcContext ? `${btcContext.price} (15m ${btcContext.chg15mPct}%, 1H ${btcContext.chg1hPct}%, ${btcContext.bias1h}/${btcContext.bias15m})` : '未知'}`,
    `审计单: Entry=${audit.entry} SL=${audit.sl}(-${audit.dSlPct}%) TP1=${audit.tp1}(+${audit.dTp1Pct}%) TP2=${audit.tp2}(+${audit.dTp2Pct}%) | ${audit.leverage}x逐仓 LiqRatio=${audit.liqToSlRatio}x NetRR=${audit.netRrTaker}:1 Risk=${audit.worstRiskPct}%`,
    `近6根1H: ${summarizeRecentBars(hit.k1h, 6)}`,
    `近6根15m: ${summarizeRecentBars(hit.k15m, 6)}`,
  ].join('\n');

  const ac = new AbortController();
  const timeoutMs = Math.max(5_000, Math.min(60_000, timeoutSeconds * 1000));
  const timer = setTimeout(() => ac.abort(new Error('AI 指挥官终审超时')), timeoutMs);
  const onParentAbort = () => ac.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ac.abort(signal.reason);
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }

  const startedAt = Date.now();
  try {
    const res =
      typeof model.chat === 'function'
        ? await model.chat(
            [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
            { signal: ac.signal, maxTokens: 512 },
          )
        : await model.complete(system, user, { signal: ac.signal, maxTokens: 512 });
    const parsed = parseAiGateJson(res.text);
    const latencyMs = res.latencyMs ?? Date.now() - startedAt;
    if (!parsed) {
      const approve = fallbackOnError === 'approve';
      return {
        approved: approve,
        fallback: true,
        reason: approve ? 'AI 终审返回非标准 JSON，降级按纯算法放行' : 'AI 终审返回非标准 JSON，保守否决',
        latencyMs,
        promptTokens: res.usage?.promptTokens ?? null,
        completionTokens: res.usage?.completionTokens ?? null,
      };
    }
    return {
      approved: parsed.decision === 'APPROVE',
      fallback: false,
      reason: parsed.reason,
      latencyMs,
      promptTokens: res.usage?.promptTokens ?? null,
      completionTokens: res.usage?.completionTokens ?? null,
    };
  } catch (err) {
    const approve = fallbackOnError === 'approve';
    const msg = err instanceof Error ? err.message : String(err);
    return {
      approved: approve,
      fallback: true,
      reason: approve
        ? `AI 终审异常（${msg.slice(0, 60)}），降级按纯算法放行`
        : `AI 终审异常（${msg.slice(0, 60)}），保守跳过`,
      latencyMs: Date.now() - startedAt,
      promptTokens: null,
      completionTokens: null,
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}
