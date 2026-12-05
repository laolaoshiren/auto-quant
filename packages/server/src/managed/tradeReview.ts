/**
 * 平仓后轻量复盘归因模块（`packages/server/src/managed/tradeReview.ts`）。
 *
 * 从已退役的旧 1.0 `AgentRuntime` 中剥离保留的唯一活跃学习通道：
 * 每笔真实平仓后异步单次调用模型，结合入场决策理由、计划止损/止盈、
 * 峰值浮盈回撤轨迹与成本占比，提炼一条可复用因果教训写入 `agent_memory`，
 * 供智能托管 2.0 后续决策参考。
 *
 * 纪律：
 * 1. 绝不阻塞平仓主链路、绝不抛穿异常（失败必须写 warn 日志留痕，不静默消失）。
 * 2. 严禁事后诸葛亮鼓吹微利过早移保本或小赚减仓。
 */
import { closeReasonLabel, marginPercentToPricePercent } from '@aq/shared';

import { createLogger } from '../logger.js';
import { agentMemory } from '../store/agentStore.js';
import { decisions as decisionStore } from '../store/repositories.js';
import type { ReviewTradeFacts } from '../trader/autoTrader.js';

const log = createLogger('managed:review');

const REVIEWER_SYSTEM_PROMPT = `
你是自动交易系统的平仓复盘模块。

铁律：
1. 只依据给你的数据下结论。数据不足时明确说"数据不足"，不要用常识补。
2. 不确定就说不确定。一个诚实的"不知道"比一个自信的猜测有价值得多 —— 这个系统要为你的结论下真实资金。
3. 你的输出必须是一个 JSON 对象，不要输出任何其它内容（不要 markdown 代码块、不要解释）。

你的职责：一笔平仓之后，写下"这笔为什么赚/亏"。这条结论会进入长期记忆，在以后遇到同一个标的时被检索出来。

写法要求：
- 具体到可复用的程度。"止损被打掉"没有价值；"在 1H 下跌趋势里逆势做多，入场点距 15M 阻力位过近"才有价值。
- 区分决策质量与结果。一笔好决策可能亏钱（运气），一笔坏决策可能赚钱。如果结果与决策质量不符，明确指出来 —— 否则记忆里会积累错误的教训。
- 严禁事后诸葛亮鼓吹过早移保本或微利减仓：若持仓仅出现未达 +1.5R（如 0.2%–1.0%）的微小浮盈随后回落止损，绝不能写成“浮盈出现时就该移保本或部分减仓”——过早贴脸保本只会把趋势赢家洗成微利；复盘必须聚焦入场位置、方向共振、墙距与止损呼吸空间是否合理。
- 打 1–3 个标签，用以后检索（例如 追高 / 逆势 / 费用吃掉利润 / 止损过紧 / 正常波动）。

输出：
{"lesson":"一句话的因果结论","decisionQuality":"good|bad|unclear","outcomeMatchedQuality":true或false,"tags":["..."]}
`.trim();

export interface ReviewModelPort {
  complete(systemPrompt: string, userPrompt: string, options?: { signal?: AbortSignal }): Promise<{ text: string }>;
}

export interface ReviewOutcome {
  ok: boolean;
  lesson: string | null;
  error: string | null;
}

/** 从模型输出中提取首个 JSON 对象（兼容带 markdown 围栏或前后短说明的返回）。 */
export function parseReviewJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* 尝试截取首尾大括号 */
  }
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export type ReviewEntryLookup =
  | {
      kind: 'found';
      cycle: number;
      action: string;
      confidence: number | null;
      reasoning: string;
      adjustments: string[];
    }
  | { kind: 'missing' }
  | { kind: 'failed' };

/** 纯格式化单笔平仓复盘素材（无数据库副作用，便于单元测试精确锁定口径）。 */
export function formatTradeReviewFacts(
  input: ReviewTradeFacts,
  entry: ReviewEntryLookup,
  recentLessons: string[],
): string {
  const feeShare = input.grossPnl !== 0 ? (input.fee / Math.abs(input.grossPnl)) * 100 : null;
  const priceMove = input.entryPrice > 0 ? ((input.exitPrice - input.entryPrice) / input.entryPrice) * 100 : 0;
  const sideLabel = input.side === 'long' ? '多头' : input.side === 'short' ? '空头' : null;

  const initSl =
    typeof input.initialStopLoss === 'number' && Number.isFinite(input.initialStopLoss) && input.initialStopLoss > 0
      ? input.initialStopLoss
      : null;
  const finalSl =
    typeof input.stopLoss === 'number' && Number.isFinite(input.stopLoss) && input.stopLoss > 0
      ? input.stopLoss
      : null;
  const slMoved = initSl !== null && finalSl !== null && Math.abs(initSl - finalSl) > 1e-9;

  const protectionLine = slMoved
    ? `保护位演进：初始计划止损 ${initSl} → 平仓时生效止损 ${finalSl}（持仓期间已由机械保本/阶梯锁利/宽追踪动态推进，两者不同属正常保护演进，绝非数据矛盾）、平仓时止盈 ${input.takeProfit ?? '（未设置）'}（价格口径；对比入场/平仓价即可判定是否按计划离场）`
    : `计划保护位：止损 ${initSl ?? finalSl ?? '（未设置）'}、止盈 ${input.takeProfit ?? '（未设置）'}` +
      '（价格口径。对比它们与入场价/平仓价即可判断这次离场是"按计划被打掉"还是"保护位挂错了" —— 不要再从同标的的历史记忆里找止损价，那是别的交易的值）';

  const hasRoundNet = typeof input.roundNetPnl === 'number' && Number.isFinite(input.roundNetPnl);
  const hasRealizedR = typeof input.realizedR === 'number' && Number.isFinite(input.realizedR);
  const roundSummaryLine =
    hasRoundNet || hasRealizedR
      ? `整笔回合口径：${
          hasRoundNet
            ? `含此前分批止盈/减仓合计净盈亏 ${input.roundNetPnl! >= 0 ? '+' : ''}${input.roundNetPnl!.toFixed(4)}`
            : `本笔净盈亏 ${input.netPnl >= 0 ? '+' : ''}${input.netPnl.toFixed(4)}`
        }${
          hasRealizedR
            ? `（按初始止损折算实现 ${input.realizedR! >= 0 ? '+' : ''}${input.realizedR!.toFixed(2)}R）`
            : ''
        }`
      : null;

  const lines = [
    `标的：${input.symbol}${sideLabel ? `（${sideLabel}）` : ''}`,
    `方向与价位：${sideLabel ? `${sideLabel} ` : ''}开仓 ${input.entryPrice} → 平仓 ${input.exitPrice}（价格变动 ${priceMove.toFixed(3)}%）`,
    `本笔平仓盈亏：毛盈亏 ${input.grossPnl.toFixed(4)}　手续费 ${input.fee.toFixed(4)}　净盈亏 ${input.netPnl.toFixed(4)}`,
    ...(roundSummaryLine ? [roundSummaryLine] : []),
    feeShare === null
      ? '成本占比：毛盈亏为 0，无法计算占比。'
      : `成本占比：手续费占毛盈亏绝对值的 ${feeShare.toFixed(1)}%` +
        (feeShare >= 50 ? ' —— 成本吃掉了大部分毛收益，这笔交易在扣费前就已经很薄。' : ''),
    `持仓时长：${input.holdMinutes.toFixed(1)} 分钟（${input.openedAt} 开仓）`,
    `平仓原因：${closeReasonLabel(input.closeReason, input.netPnl)}`,
    protectionLine,
    `浮盈轨迹：持仓期间最大浮盈 ${input.peakPnlPercent.toFixed(3)}%` +
      `（对保证金的口径，含 ${input.leverage}x 杠杆 —— 折合价格约 ${marginPercentToPricePercent(input.peakPnlPercent, input.leverage).toFixed(3)}%；上一行的「价格变动」是价格口径，两个数不是一个东西，别拿这个去和止盈/止损价比较）` +
      (input.peakPnlPercent > 0 && input.netPnl <= 0
        ? ' —— 曾经浮盈但最终没赚到，请结合持仓时长与结构判断是否入场位置不佳或离场失当。'
        : ''),
    entry.kind === 'found'
      ? `入场理由（第 #${entry.cycle} 轮，动作 ${entry.action}，置信度 ${entry.confidence}）：${entry.reasoning}` +
        (entry.adjustments.length > 0 ? `\n  风控当时记下的调整：${entry.adjustments.join('；')}` : '')
      : entry.kind === 'failed'
        ? '入场理由：回查决策记录时出错（这不等于"当时没有理由"，别据此判断）。'
        : input.closeReason === 'external'
          ? '入场理由：这个仓位不是本平台开的（外部交易 / 手工下单），所以本来就没有我们的入场理由 —— 这不是数据缺失，别据此认为记录丢了。'
          : '入场理由：查不到对应那一轮的决策记录（可能已被轮转清理）。缺少入场理由时无法区分"止损设得过紧"与"入场方向本就错误" —— 请以此为限下结论。',
  ];

  return (
    lines.join('\n') +
    '\n' +
    (recentLessons.length > 0
      ? `\n这个标的历史上的记录：\n${recentLessons.map((l) => `- ${l}`).join('\n')}`
      : '\n这个标的历史上没有记录。')
  );
}

/** 组装单笔平仓复盘素材（含入场决策回查、保护位演进、峰值浮盈双口径与同标的历史记忆）。 */
export function buildTradeReviewFacts(traderId: number, input: ReviewTradeFacts): string {
  const recent = agentMemory.forSymbol(traderId, input.symbol, 5);

  const entry: ReviewEntryLookup = (() => {
    // 外部/手工开仓本来就没有平台入场决策，绝不可回查历史 200 轮错绑其他交易的入场理由
    if (input.closeReason === 'external') return { kind: 'missing' as const };
    try {
      const openedMs = new Date(input.openedAt).getTime();
      if (!Number.isFinite(openedMs)) return { kind: 'missing' as const };
      const expectedAction =
        input.side === 'long' ? 'open_long' : input.side === 'short' ? 'open_short' : null;
      // 最多向前匹配 2 小时（覆盖限价挂单等待期），避免同轮未落库时误绑多天前的旧单理由
      const maxLookbackMs = 2 * 60 * 60 * 1000;
      const candidates = decisionStore
        .list(traderId, 200)
        .filter((d) => {
          const t = new Date(d.timestamp).getTime();
          return Number.isFinite(t) && t <= openedMs + 5_000 && openedMs - t <= maxLookbackMs;
        })
        .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

      for (const rec of candidates) {
        const hit = rec.decisions.find((dec) => {
          if (dec.symbol !== input.symbol) return false;
          if (expectedAction !== null) {
            if (dec.action !== expectedAction) return false;
          } else if (!/^(open_long|open_short)$/.test(dec.action)) {
            return false;
          }
          // 若存在 executionLog，则排除被风控/交易所明确拒绝（rejected/error/skipped）的未成交提案
          if (Array.isArray(rec.executionLog) && rec.executionLog.length > 0) {
            const logEntry = rec.executionLog.find(
              (entryLog) => entryLog.symbol === dec.symbol && entryLog.action === dec.action,
            );
            if (logEntry && logEntry.status !== 'ok' && logEntry.status !== 'submitted') {
              return false;
            }
          }
          return true;
        });
        if (hit) {
          return {
            kind: 'found' as const,
            cycle: rec.cycleNumber,
            action: hit.action,
            confidence: hit.confidence,
            reasoning: hit.reasoning,
            adjustments: hit.adjustments,
          };
        }
      }
      return { kind: 'missing' as const };
    } catch {
      return { kind: 'failed' as const };
    }
  })();

  return formatTradeReviewFacts(
    input,
    entry,
    recent.map((m) => m.lesson),
  );
}

/** 单次平仓复盘纯执行入口（可单测注入 model 与 save）。 */
export async function reviewClosedTrade(input: {
  model: ReviewModelPort;
  trade: { symbol: string; closeReason: string; netPnl: number };
  facts: string;
  save: (memory: { symbol: string; closeReason: string; netPnl: number; lesson: string; tags: string[] }) => void;
}): Promise<ReviewOutcome> {
  try {
    const task =
      `这笔已平仓：${input.trade.symbol}，以「${closeReasonLabel(input.trade.closeReason, input.trade.netPnl)}」结束，净 ${input.trade.netPnl.toFixed(4)}。` +
      '写下"这笔为什么赚/亏" —— 要具体到可复用的程度，并区分决策质量与结果。';
    const userPrompt = `${task}\n\n## 事实材料\n${input.facts}`;
    const res = await input.model.complete(REVIEWER_SYSTEM_PROMPT, userPrompt);
    const parsed = parseReviewJson(res.text);
    if (!parsed) {
      return { ok: false, lesson: null, error: '复盘输出不是合法 JSON 对象' };
    }
    const lesson = typeof parsed.lesson === 'string' ? parsed.lesson.trim() : '';
    if (!lesson) {
      return { ok: false, lesson: null, error: '复盘结论里没有 lesson 字段' };
    }
    const tags = Array.isArray(parsed.tags)
      ? parsed.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : [];
    if (typeof parsed.decisionQuality === 'string' && parsed.decisionQuality.trim().length > 0) {
      tags.push(`决策质量:${parsed.decisionQuality.trim()}`);
    }
    input.save({
      symbol: input.trade.symbol,
      closeReason: input.trade.closeReason,
      netPnl: input.trade.netPnl,
      lesson,
      tags,
    });
    return { ok: true, lesson, error: null };
  } catch (error) {
    return { ok: false, lesson: null, error: (error as Error).message };
  }
}

/** 创建挂在 `AutoTrader.deps.agent.reviewTrade` 上的非阻塞平仓复盘器。 */
export function createTradeReviewer(deps: {
  traderId: number;
  enabled: () => boolean;
  model: ReviewModelPort;
}): { reviewTrade(input: ReviewTradeFacts): void } {
  return {
    reviewTrade(input: ReviewTradeFacts): void {
      if (!deps.enabled()) return;
      void (async () => {
        try {
          const facts = buildTradeReviewFacts(deps.traderId, input);
          const r = await reviewClosedTrade({
            model: deps.model,
            trade: input,
            facts,
            save: (m) => {
              agentMemory.insert({
                traderId: deps.traderId,
                tradeId: input.tradeId,
                symbol: m.symbol,
                closeReason: m.closeReason,
                netPnl: m.netPnl,
                lesson: m.lesson,
                tags: m.tags,
              });
            },
          });
          if (r.ok) {
            log.info(`机器人 #${deps.traderId} 复盘 ${input.symbol}：${r.lesson}`);
          } else {
            log.warn(
              `机器人 #${deps.traderId} 复盘 ${input.symbol} 未产出教训（不影响交易）：${r.error ?? '原因未知'}`,
            );
          }
        } catch (error) {
          log.warn(`复盘失败（不影响交易）：${(error as Error).message}`);
        }
      })();
    },
  };
}
