/**
 * 动量狙击（`momentum_sniper` · v2.0）Solo Commander V2 完整 AI 指挥官决策引擎
 * (`packages/server/src/sniper/aiGate.ts`)
 *
 * 1:1 复刻原版实盘验证的 Solo Commander V2 核心工作流：
 *   - 平时每 3m 由 0-Token 雷达静默扫描全市场 Top-60；
 *   - 仅当扫出流动性达标的 A+ 三周期共振标的时才唤醒 AI 指挥官（绝不空烧 Token）；
 *   - 喂入完整 1D / 4H / 1H / 15m / 1m K 线、波段拐点、Top-5/20/50 盘口墙、BTC 四周期行情、
 *     衍生品资金费/基差/OI/主动买卖比、当前在途持仓热力以及上轮 WAIT 观察备忘；
 *   - 由 AI 指挥官亲自裁决四大动作：
 *       1. `ENTER_NOW`   ：突破结构干净、1m/15m 顺势发力且未拉飞，立刻市价/跨盘口进场（不踏空主升浪）；
 *       2. `ENTER_LIMIT` ：趋势优质但当前 1m/15m 瞬时拉飞，拒绝追高，在指定回踩突破平台挂被动 Maker 限价单
 *                          （由 30s 守卫自动监控：触达 TP1 踏空或跌破 SL 失效即自动撤单）；
 *       3. `WAIT`        ：如 BTC 正在急砸/1m 翻红暂不接飞刀，保留标的继续监控并记录 `watchNote` 供下轮 3m 复查；
 *       4. `REJECT`      ：撞上 1D/1H 大压力位 + 连续长影线 + 厚卖墙、死水横盘盒或过度拥挤逼空/踩踏陷阱，果断否决。
 *   - AI 可亲自指定结构止损位 `stopLoss`（放在真实起涨点/波段拐点外侧）、限价入场位 `entryPrice`、
 *     逐仓杠杆 `leverage` 与 `tp1R / tp2R`；所有数值随后必须通过确定性 `auditSniperTicket` 硬风控审计
 *     （单笔风险、组合热力、逐仓强平倍 ≥3.5×SL、双边 Taker 净 R:R），开仓后 100% 交由 30s 机械 TP1→BE+→Shelf2 托管。
 */

import type { ChatMessage } from '../llm/types.js';
import type { DecisionModel } from '../trader/traderHelpers.js';
import type { SniperAuditResult } from './auditor.js';
import type { SniperBriefingPacket } from './briefing.js';
import type { SniperMicrostructureVerdict } from './microstructure.js';
import type { SniperBtcContext, SniperRadarHit } from './radar.js';

export type SniperCommanderAction = 'ENTER_NOW' | 'ENTER_LIMIT' | 'WAIT' | 'REJECT';

export interface SniperCommanderDecision {
  action: SniperCommanderAction;
  /** 仅 `ENTER_LIMIT` 时必填：AI 指定的回踩突破平台被动限价。 */
  entryPrice: number | null;
  /** 可选：AI 结合 1D/4H/1H/15m 结构拐点亲自指定的防插针止损位。 */
  stopLoss: number | null;
  /** 可选：AI 建议的逐仓杠杆（最终仍受档位/交易所上限及 LiqRatio 安全垫硬钳制）。 */
  leverage: number | null;
  /** 可选：AI 微调的 TP1 R 倍数（默认 1.28R）。 */
  tp1R: number | null;
  /** 可选：AI 微调的 TP2 R 倍数（默认 3.18R）。 */
  tp2R: number | null;
  confidence: number;
  thesis: string;
  watchNote: string | null;
  /** 思考模型返回的原始思考链路（供前端决策流展开复盘）。 */
  thinking: string | null;
  rawResponse: string;
  systemPrompt: string;
  userPrompt: string;
  fallback: boolean;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
}

/** 兼容旧调用方保留的别名类型。 */
export interface SniperAiGateResult {
  approved: boolean;
  fallback: boolean;
  reason: string;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
}

const SOLO_COMMANDER_V2_SYSTEM_PROMPT = [
  '你是顶级加密货币永续合约实盘操盘手 **Solo Commander V2**。',
  '你的风格只有一个核心：**宁缺毋滥、只做高胜率 A+ 顺势主升/主跌浪，绝不为了填满空槽位而降低交易质量**。',
  '',
  '## 你的真实工作流与职责',
  '0-Token 雷达刚刚从全市场 Top-60 流动性合约中筛选出了一枚满足 `4H = 1H = 15m` 三周期共振的 A+ 候选。',
  '你在下方拿到了该标的完整的 `1D / 4H / 1H / 15m / 1m` K 线、真实结构波段拐点（Swing Pivots）、L2 盘口深度与大挂单墙、衍生品资金费/基差/OI/主动买卖比，以及 BTC 四周期实时节拍。',
  '你必须亲自完成 6 点入场前深度研判，并输出最终操盘指令：',
  '',
  '1. **识别大周期压力/支撑与反向厚墙（硬否决陷阱）**：',
  '   - 查看 1D/4H/1H 是否正一头撞上历史大压力位/大支撑位或整数心理大关，且伴随连续 1H 逆向长影线（`Wk ≥ 45%`）+ 盘口明显反向厚挂单墙（如做多遇顶部厚卖墙 + Top20 Imb < -25%）。若是 → 直接 `REJECT`。',
  '2. **检查 BTC 实时节拍与 1m/15m 盘口动量（不接飞刀、耐心等确认）**：',
  '   - 若大结构优质，但此刻 BTC 正在急砸/急拉，或者候选币当前 1m/15m 正在翻色回吐、尚未在支撑/阻力平台走出企稳确认（双底抬升/回踩站稳）→ 选择 `WAIT`，并在 `watchNote` 写清下个 3 分钟周期要等待的精确确认价位/形态（不要错杀优质标的，也绝不接飞刀）。',
  '3. **识别死水横盘盒与拥挤资金费**：',
  '   - 若 15m 陷入无波动死水横盘（`|eff15m| < 0.05`）或极端拥挤资金费（做空资金费 `< -0.03%` 在地板追空，或做多 `> +0.06%` 过热）→ `REJECT`。',
  '4. **区分「立刻进场」与「回踩平台限价挂单」（不错过主升浪、也不追瞬时尖刺）**：',
  '   - **`ENTER_NOW`**：1H/15m 趋势健康、价格紧贴 15m EMA9（未暴拉偏离）、1m 刚刚顺势发力且 BTC 配合 → 立刻进场，绝不用过低被动单导致踏空主升浪。',
  '   - **`ENTER_LIMIT`**：大结构和动量都是顶级 A+，但最近 1–3 根 1m/15m 刚刚瞬间拉飞/急砸导致现价偏离突破平台较远 → 拒绝市价追高，给出精准的回踩突破平台 `entryPrice`（多单必须低于当前卖一价，空单必须高于当前买一价）挂 Maker 限价单耐心等待回踩接货（后续若先触达 TP1 或跌破 SL，脚本会自动撤单）。',
  '   - 高信念加分项：现货领涨负基差（做多时 `Mark < Index`）+ 中性/有利资金费 + 顺向厚盘口支撑。',
  '5. **亲自选定防插针结构止损位 `stopLoss`（核心精髓）**：',
  '   - 不要机械套百分比！请查看 1H / 15m 的真实波段拐点（Swing Pivots）和起涨/起跌起源 K 线，把 `stopLoss` 精准放在真实结构支撑下方（做多）或结构阻力上方（做空）留出防插针呼吸垫。',
  '   - 硬约束：止损距离 `dSL` 必须在 `[1.50%, 4.50%]` 之间（高波动领涨币优先 `2.0%–3.5%` 配合 `6–8x` 逐仓防扫损），且必须通过确定性 `solo_tools` 硬审计（单笔风险、组合总热力、强平距离 `≥ 3.5×SL`、双边 Taker 净 R:R `≥ 2.1:1`）。若参考底单的 SL 已经落在合理结构外侧，也可直接采纳。',
  '6. **开仓后全程托管纪律**：',
  '   - 你只需把入场决策和初始结构止损做到极致；开仓后系统会自动执行 V2 铁律：`TP1 (+1.28R)` 落袋 45% 现金并将止损抬至 `BE+` → `Shelf2` 中点锁止损至 `TP1` → 剩余 55% 奔跑至 `TP2 (+3.18R)`。',
  '',
  '## 严格输出格式',
  '严格只输出一个合法 JSON 对象（不要用 markdown 代码块外的多余说明）：',
  '{',
  '  "action": "ENTER_NOW" | "ENTER_LIMIT" | "WAIT" | "REJECT",',
  '  "entryPrice": null或数字（仅ENTER_LIMIT时必填，须为更优被动挂单价）,',
  '  "stopLoss": null或数字（推荐亲自指定真实结构位，省略则沿用参考底单）,',
  '  "leverage": null或整数（推荐 6-8，省略则自动按ATR与强平倍计算）,',
  '  "tp1R": 1.28,',
  '  "tp2R": 3.18,',
  '  "confidence": 0到100整数,',
  '  "thesis": "简明扼要的中文交易论点：说明多周期结构、盘口/BTC配合度、以及为何选该动作与止损位（<=180字）",',
  '  "watchNote": "仅WAIT时填写：下轮3m要重点确认的价格/形态条件（<=100字），其他动作填null"',
  '}',
].join('\n');

function toFinitePos(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseCommanderJson(raw: string): {
  action: SniperCommanderAction;
  entryPrice: number | null;
  stopLoss: number | null;
  leverage: number | null;
  tp1R: number | null;
  tp2R: number | null;
  confidence: number;
  thesis: string;
  watchNote: string | null;
} | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]) as Record<string, unknown>;
    const rawAction = String(obj.action ?? obj.decision ?? '').trim().toUpperCase();
    let action: SniperCommanderAction;
    if (rawAction === 'ENTER_NOW' || rawAction === 'APPROVE' || rawAction === 'MARKET' || rawAction === 'ENTER') {
      action = 'ENTER_NOW';
    } else if (rawAction === 'ENTER_LIMIT' || rawAction === 'LIMIT' || rawAction === 'LIMIT_ENTRY') {
      action = 'ENTER_LIMIT';
    } else if (rawAction === 'WAIT' || rawAction === 'HOLD' || rawAction === 'OBSERVE') {
      action = 'WAIT';
    } else if (rawAction === 'REJECT' || rawAction === 'SKIP' || rawAction === 'PASS') {
      action = 'REJECT';
    } else {
      return null;
    }

    const entryPrice = toFinitePos(obj.entryPrice ?? obj.limitPrice);
    const stopLoss = toFinitePos(obj.stopLoss ?? obj.sl);
    const levRaw = toFinitePos(obj.leverage);
    const leverage = levRaw !== null ? Math.round(levRaw) : null;
    const tp1R = toFinitePos(obj.tp1R);
    const tp2R = toFinitePos(obj.tp2R);
    const confRaw = Number(obj.confidence);
    const confidence = Number.isFinite(confRaw)
      ? Math.max(0, Math.min(100, Math.round(confRaw)))
      : action === 'ENTER_NOW' || action === 'ENTER_LIMIT'
        ? 82
        : 60;
    const thesis =
      String(obj.thesis ?? obj.reason ?? '').trim().slice(0, 260) ||
      (action === 'ENTER_NOW'
        ? '结构与盘口共振达标，执行入场'
        : action === 'ENTER_LIMIT'
          ? '等待回踩突破平台限价接单'
          : action === 'WAIT'
            ? '等待盘口/BTC 进一步企稳确认'
            : '存在结构或盘口阻力，放弃本次机会');
    const watchRaw = obj.watchNote != null ? String(obj.watchNote).trim().slice(0, 140) : '';
    const watchNote = action === 'WAIT' && watchRaw.length > 0 ? watchRaw : null;

    return {
      action,
      entryPrice,
      stopLoss,
      leverage,
      tp1R,
      tp2R,
      confidence,
      thesis,
      watchNote,
    };
  } catch {
    return null;
  }
}

/**
 * 调用绑定 AI 模型执行完整的 Solo Commander V2 深度研判与入场指令生成。
 */
export async function evaluateSniperCommander(input: {
  model: DecisionModel | undefined;
  briefing: SniperBriefingPacket;
  timeoutSeconds: number;
  fallbackOnError: 'approve' | 'reject';
  signal?: AbortSignal;
}): Promise<SniperCommanderDecision> {
  const { model, briefing, timeoutSeconds, fallbackOnError, signal } = input;
  const systemPrompt = SOLO_COMMANDER_V2_SYSTEM_PROMPT;
  const userPrompt = briefing.promptText;

  const buildFallback = (
    reason: string,
    extra?: Partial<
      Pick<
        SniperCommanderDecision,
        | 'thinking'
        | 'rawResponse'
        | 'latencyMs'
        | 'promptTokens'
        | 'completionTokens'
        | 'cachedTokens'
        | 'reasoningTokens'
      >
    >,
  ): SniperCommanderDecision => ({
    action: fallbackOnError === 'approve' ? 'ENTER_NOW' : 'WAIT',
    entryPrice: null,
    stopLoss: null,
    leverage: null,
    tp1R: null,
    tp2R: null,
    confidence: 0,
    thesis: reason,
    watchNote: fallbackOnError === 'approve' ? null : 'AI 指挥官本轮异常，下轮 3m 自动复查',
    thinking: extra?.thinking ?? null,
    rawResponse: extra?.rawResponse ?? '',
    systemPrompt,
    userPrompt,
    fallback: true,
    latencyMs: extra?.latencyMs ?? 0,
    promptTokens: extra?.promptTokens ?? null,
    completionTokens: extra?.completionTokens ?? null,
    cachedTokens: extra?.cachedTokens ?? null,
    reasoningTokens: extra?.reasoningTokens ?? null,
  });

  if (!model) {
    return buildFallback(
      fallbackOnError === 'approve'
        ? '未绑定 AI 模型，按降级策略沿用参考底单放行'
        : '未绑定 AI 模型，保守等待（请在机器人配置中选择 AI 模型或关闭 AI 指挥官切回纯算法模式）',
    );
  }

  const ac = new AbortController();
  const timeoutMs = Math.max(10_000, Math.min(120_000, timeoutSeconds * 1000));
  const timer = setTimeout(() => ac.abort(new Error('AI 指挥官研判超时')), timeoutMs);
  const onParentAbort = () => ac.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ac.abort(signal.reason);
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }

  const startedAt = Date.now();
  try {
    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ];
    let res =
      typeof model.chat === 'function'
        ? await model.chat(messages, {
            signal: ac.signal,
            maxTokens: 4096,
          })
        : await model.complete(systemPrompt, userPrompt, {
            signal: ac.signal,
            maxTokens: 4096,
          });

    let totalLatencyMs = res.latencyMs ?? Date.now() - startedAt;
    let promptTokens = res.usage?.promptTokens ?? null;
    let completionTokens = res.usage?.completionTokens ?? null;
    let cachedTokens = res.usage?.cachedTokens ?? null;
    let reasoningTokens = res.usage?.reasoningTokens ?? null;
    let thinking =
      'reasoningContent' in res && typeof res.reasoningContent === 'string'
        ? res.reasoningContent.trim() || null
        : null;

    let parsed = parseCommanderJson(res.text);

    // 思考型模型偶发思考耗尽输出预算导致正文为空时，做一次轻量化直接补答（绝不丢失决策）
    if (!parsed && res.text.trim() === '' && typeof model.chat === 'function') {
      const retryMessages: ChatMessage[] = [
        ...messages,
        {
          role: 'user',
          content:
            '你上一轮正文输出为空（输出预算被思考耗尽）。请不要再输出冗长思考，直接立刻输出唯一一行合法 JSON 决策对象：{"action":"ENTER_NOW"|"ENTER_LIMIT"|"WAIT"|"REJECT","entryPrice":null,"stopLoss":null,"leverage":null,"tp1R":1.28,"tp2R":3.18,"confidence":80,"thesis":"...","watchNote":null}',
        },
      ];
      const retryRes = await model.chat(retryMessages, {
        signal: ac.signal,
        maxTokens: 1024,
      });
      res = retryRes;
      totalLatencyMs += retryRes.latencyMs ?? 0;
      if (retryRes.usage?.promptTokens != null) {
        promptTokens = (promptTokens ?? 0) + retryRes.usage.promptTokens;
      }
      if (retryRes.usage?.completionTokens != null) {
        completionTokens = (completionTokens ?? 0) + retryRes.usage.completionTokens;
      }
      if (retryRes.usage?.cachedTokens != null) {
        cachedTokens = (cachedTokens ?? 0) + retryRes.usage.cachedTokens;
      }
      if (retryRes.usage?.reasoningTokens != null) {
        reasoningTokens = (reasoningTokens ?? 0) + retryRes.usage.reasoningTokens;
      }
      if (!thinking && retryRes.reasoningContent?.trim()) {
        thinking = retryRes.reasoningContent.trim();
      }
      parsed = parseCommanderJson(retryRes.text);
    }

    if (!parsed) {
      return buildFallback(
        fallbackOnError === 'approve'
          ? 'AI 指挥官返回非标准 JSON，按降级策略放行参考底单'
          : `AI 指挥官返回非标准 JSON（${res.text.trim().slice(0, 60) || '空正文'}），本轮保守等待`,
        {
          thinking,
          rawResponse: res.text,
          latencyMs: totalLatencyMs,
          promptTokens,
          completionTokens,
          cachedTokens,
          reasoningTokens,
        },
      );
    }

    return {
      action: parsed.action,
      entryPrice: parsed.entryPrice,
      stopLoss: parsed.stopLoss,
      leverage: parsed.leverage,
      tp1R: parsed.tp1R,
      tp2R: parsed.tp2R,
      confidence: parsed.confidence,
      thesis: parsed.thesis,
      watchNote: parsed.watchNote,
      thinking,
      rawResponse: res.text,
      systemPrompt,
      userPrompt,
      fallback: false,
      latencyMs: totalLatencyMs,
      promptTokens,
      completionTokens,
      cachedTokens,
      reasoningTokens,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return buildFallback(
      fallbackOnError === 'approve'
        ? `AI 指挥官异常（${msg.slice(0, 60)}），按降级策略放行`
        : `AI 指挥官异常（${msg.slice(0, 60)}），本轮保守等待下轮复查`,
      { latencyMs: Date.now() - startedAt },
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}

/**
 * 兼容旧测试与轻量调用的包装函数。
 */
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
  const briefText = [
    `标的: ${input.hit.symbol} ${input.hit.side.toUpperCase()} (${input.hit.dir}) | 评分: ${input.micro.adjustedScore}`,
    `现价=${input.hit.lastPrice} | eff1H=${input.hit.eff1h} eff15m=${input.hit.eff15m} ATR1H=${input.hit.atr1hPct}%`,
    `参考底单: Entry=${input.audit.entry} SL=${input.audit.sl} TP1=${input.audit.tp1} TP2=${input.audit.tp2} NetRR=${input.audit.netRrTaker}:1`,
  ].join('\n');
  const res = await evaluateSniperCommander({
    model: input.model,
    briefing: {
      symbol: input.hit.symbol,
      side: input.hit.side,
      fetchedAtIso: new Date().toISOString(),
      k1d: [],
      k4h: input.hit.k4h,
      k1h: input.hit.k1h,
      k15m: input.hit.k15m,
      k1m: [],
      depth: input.micro.depth,
      top5BidUsd: null,
      top5AskUsd: null,
      top5ImbPct: null,
      top20BidUsd: null,
      top20AskUsd: null,
      top50TotalUsd: null,
      largestBidWalls: [],
      largestAskWalls: [],
      oiCurve1h: null,
      takerRatio15m: null,
      promptText: briefText,
    },
    timeoutSeconds: input.timeoutSeconds,
    fallbackOnError: input.fallbackOnError,
    signal: input.signal,
  });
  return {
    approved: res.action === 'ENTER_NOW' || res.action === 'ENTER_LIMIT',
    fallback: res.fallback,
    reason: res.thesis,
    latencyMs: res.latencyMs,
    promptTokens: res.promptTokens,
    completionTokens: res.completionTokens,
  };
}
