/**
 * **智能体审计面板** —— 让操作员看到"团队到底做了什么、学到了什么"。
 *
 * ## 用户的要求（2026-10-12）
 *
 * > 「我理想中这次更新以后的效果：开启以后，整个智能体团队就开始并发工作，有主管、
 * >  分析账户的、有调查新闻的、有监控社区的、有查市场情绪的、有维护系统的程序员、
 * >  **有汇报工作的**、有文员、有交易员、有风控员等等」
 * >
 * > 「团队模式下，决策看板应该很大区别于前两种了，看板应该直观显示有哪些智能体，
 * >  都是什么分工，都在做什么，**时间、决策**，等等一切你觉得有必要的显示在上面」
 *
 * 这个面板就是那个「**汇报工作的**」—— 它把三张此前**前端完全不可见**的表
 *（`agent_runs` / `agent_experiments` / `agent_memory`）呈现出来。
 *
 * ## 为什么这三张表重要
 *
 * | 表 | 回答的问题 |
 * |---|---|
 * | `agent_runs` | **谁跑了、跑了多久、花了多少 token** —— 成本与活跃度 |
 * | `agent_experiments` | **改了什么参数、真实结果如何** —— "自我迭代"的审计线索 |
 * | `agent_memory` | **从每笔平仓里学到了什么** —— 它有没有在变聪明 |
 *
 * 三张表缺一张，操作员就只能看到"它在跑"，看不到"它在学"。
 *
 * ## 为什么对非团队模式也显示
 *
 * 这三张表是 `ai_managed` 模式就有的（AI 自己调参 + 复盘）。
 * 所以面板**不按模式隐藏** —— 只有"有没有数据"决定显示什么。
 * 团队模式会往 `agent_runs` 里写更多（每个角色一条），于是内容更丰富。
 */

import { useEffect, useState } from 'react';

import { agentRunKindLabel, agentRunOutcomeLabel, fmtBeijingTime, wakeTriggerLabel } from '@aq/shared';

import { api, type AgentAudit } from '../lib/api';
import { fmtSigned, pnlColor } from '../lib/format';
import { usePolled, useTabVisible } from '../lib/hooks';
import { plainText } from '../lib/plainText';
import { ErrorNote, Panel } from './ui';

/** 把 ISO 时刻显示为北京时间 `MM-DD HH:MM`。 */
function stamp(iso: string | null | undefined): string {
  return fmtBeijingTime(iso, 'mdhm');
}

/** 大数字可读化（token 常常是六位数）。 */
function fmtTokens(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

/** 秒数可读化。 */
function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}分`;
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)}秒`;
  return `${Math.round(ms)}毫秒`;
}

/**
 * **码 → 中文标签，并把原始码留在旁边**（用户实测 2026-10-17）。
 *
 * ## 为什么要有这个小组件
 *
 * 面板里三处（`kind` / `trigger` / `outcome`）原来**直接渲染原始机器码**，
 * 于是屏幕上出现的是 `strategy` / `idle` / `ok` —— 用户的原话是
 * 「**智能体审计里面出现英文字符（整个前端UI都应该是中文表述）**」。
 *
 * ## 两条纪律都在这一个组件里落地
 *
 * · **中文在前、为主**：操作员一眼读到的是「策略轮」「成交后唤醒」；
 * · **原始码保留在旁**（小字、灰色）：`agent_runs` 的这三列是**排查依据** ——
 *   想按 `new_result` 去库里筛日志时，界面上得有这个码可抄。
 *   这是本仓库的既有做法（决策详情页那一行「存储值 action = skip」）。
 *
 * ⚠️ **不做"只留中文、丢掉码"**：那会让界面与库对不上，
 * 而这三个码正是"这一轮为什么醒 / 结果算不算结论"的原始事实。
 * ⚠️ **也不做"只留码"**：那正是这次要修的缺陷。
 *
 * ## 为什么导出它
 *
 * 让 `agentRunLabels.test.ts` 能**真的把它渲染成 HTML** 再断言 ——
 * "源码里调了标签函数"与"屏幕上真的变成了中文"是两件事
 *（表漏一个取值时会经 `?? 原码` 回落，而源码看起来完全正确）。
 *
 * ## ⚠️ 原码外面必须有可读的边界（实测抓到的）
 *
 * 第一版把原码直接贴在标签后面，SSR 渲染出来的可见文本是
 * **`策略轮strategy`** —— 中文与英文连成一串，读起来像一句坏掉的文案
 *（`长时间没开仓idle` 更糟）。所以原码包进**圆括号**：
 *
 * ```
 *   策略轮（strategy）      成交后唤醒（new_result）
 * ```
 *
 * 括号是"这是附注、不是正文"的通用视觉语言，也正是本仓库别处的做法
 *（决策详情页的「存储值 action = skip」同样把码标成附注）。
 */
export function CodeLabel({ label, code }: { label: string; code: string }): React.ReactElement {
  /*
   * 原码**只在跟标签不同的时候才显示**。
   *
   * 未知码（跨版本新值）会经 `?? 原码` 回落 —— 那时 `label === code`，
   * 再显示一次括号就是「incident（incident）」。直接只显示一个，
   * 而 `title` 里仍然说明它是存储值（悬停可查）。
   */
  const showCode = label !== code;
  return (
    <>
      {label}
      {showCode && (
        <span className="num ml-1 text-ink-faint" title={`存储值 ${code}`}>
          （{code}）
        </span>
      )}
    </>
  );
}

/** 一张小表。 */
function Section({
  title,
  hint,
  count,
  children,
}: {
  title: string;
  hint: string;
  count: number;
  children: React.ReactNode;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-t border-base-700 first:border-t-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-base-850"
      >
        <span className="text-base font-medium text-ink-hi">{title}</span>
        <span className="num text-xs text-ink-faint">{count}</span>
        <span className="min-w-0 flex-1 truncate text-xs text-ink-faint">{hint}</span>
        <span className="shrink-0 text-xs text-ink-faint">{open ? '收起' : '展开'}</span>
      </button>
      {open && <div className="px-3 pb-3">{children}</div>}
    </div>
  );
}

/**
 * 审计面板。
 *
 * ⚠️ **没有数据时显示一句"还没有"，而不是一个空壳** ——
 * 空表会让操作员以为"功能坏了"，而真相是"这个机器人还没跑过"。
 */
export function AgentAuditPanel({ traderId }: { traderId: number }): React.ReactElement {
  /*
   * ── **整个面板默认收起**（2026-10-13 用户要求）────────────────────────
   *
   * 折叠态默认暂停 `/agent-audit` 轮询，仅在用户展开且标签页可见时拉取并定时刷新；
   * 切换机器人时重置折叠态并用 deps=[traderId] 清空上一家缓存。
   */
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setOpen(false);
  }, [traderId]);

  const tabVisible = useTabVisible();
  const query = usePolled((signal) => api.traderAgentAudit(traderId, 20, signal), {
    intervalMs: 30_000,
    enabled: Number.isFinite(traderId),
    paused: !open || !tabVisible,
    deps: [traderId],
  });
  const data: AgentAudit | null | undefined = query.data;

  const runs = data?.runs ?? [];
  const experiments = data?.experiments ?? [];
  const memory = data?.memory ?? [];
  const total = runs.length + experiments.length + memory.length;

  return (
    <Panel>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-base-850"
        title="团队做过什么、改了什么、学到了什么 —— 点开查看"
      >
        <span className="text-base font-medium text-ink-hi">智能体审计</span>
        <span className="num text-xs text-ink-faint">
          {data === null || data === undefined
            ? open && query.loading
              ? '正在读取…'
              : '点击展开'
            : total === 0
              ? '暂无记录'
              : `${total} 条记录`}
        </span>
        <span className="min-w-0 flex-1 truncate text-xs text-ink-faint">
          团队做过什么、改了什么、学到了什么
        </span>
        <span className="shrink-0 text-xs text-ink-faint">{open ? '收起' : '展开'}</span>
      </button>
      {open && (
        <div className="border-t border-base-700">
          {query.error !== null && data !== null && (
            <div className="px-3 pt-2">
              <ErrorNote>最新智能体审计读取失败：{query.error}</ErrorNote>
            </div>
          )}
          {query.loading && data === null ? (
            <div className="px-3 py-3 text-base text-ink-faint">正在读取…</div>
          ) : query.error !== null && data === null ? (
            <div className="px-3 py-3">
              <ErrorNote>读取智能体审计失败：{query.error}</ErrorNote>
            </div>
          ) : total === 0 ? (
            <div className="px-3 py-3 text-base text-ink-faint">
              还没有审计记录。机器人跑过一轮、或 AI 调整过一次参数之后，这里就会有内容。
            </div>
          ) : (
            <div className="overflow-hidden rounded-md border border-base-700">
              <Section title="运行轨迹" hint="谁跑了、多久、花了多少 token" count={runs.length}>
                {runs.length === 0 ? (
                  <p className="text-xs text-ink-faint">还没有运行记录。</p>
                ) : (
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-left text-ink-faint">
                        <th className="py-1 font-normal">时刻</th>
                        <th className="py-1 font-normal">类型</th>
                        <th className="py-1 font-normal">触发</th>
                        <th className="py-1 font-normal">结果</th>
                        <th className="py-1 text-right font-normal">token</th>
                        <th className="py-1 text-right font-normal">耗时</th>
                      </tr>
                    </thead>
                    <tbody>
                  {runs.map((r) => (
                    <tr key={r.id} className="border-t border-base-700/40">
                      <td className="num py-1 whitespace-nowrap text-ink-faint">{stamp(r.createdAt)}</td>
                      <td className="py-1 text-ink-soft">
                        <CodeLabel label={agentRunKindLabel(r.kind)} code={r.kind} />
                      </td>
                      <td className="py-1 text-ink-soft">
                        <CodeLabel label={wakeTriggerLabel(r.trigger)} code={r.trigger} />
                      </td>
                      <td className={`py-1 ${r.outcome === 'ok' ? 'text-up' : 'text-warn'}`} title={plainText(r.detail)}>
                        <CodeLabel label={agentRunOutcomeLabel(r.outcome)} code={r.outcome} />
                      </td>
                      <td className="num py-1 text-right text-ink-faint">
                        {fmtTokens(r.tokensIn)}/{fmtTokens(r.tokensOut)}
                      </td>
                      <td className="num py-1 text-right text-ink-faint">{fmtMs(r.latencyMs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Section>

          <Section
            title="参数实验"
            hint="AI 改了什么 + 真实结果（自我迭代的线索）"
            count={experiments.length}
          >
            {experiments.length === 0 ? (
              <p className="text-xs text-ink-faint">还没有参数实验记录。</p>
            ) : (
              <ul className="space-y-2">
                {experiments.map((e) => (
                  <li key={e.id} className="rounded border border-base-700/50 px-2 py-1.5">
                    <div className="flex flex-wrap items-baseline gap-x-3 text-xs">
                      <span className="num text-ink-faint">{stamp(e.createdAt)}</span>
                      <span className="text-ink-soft">
                        <CodeLabel label={wakeTriggerLabel(e.trigger)} code={e.trigger} />
                      </span>
                      {/*
                        结果**必须区分"还没结算"与"结算了是 0"** ——
                        `outcomeTrades` 为 null 是"等结果中"，而 0 是"结果就是没交易"。
                        混在一起会让操作员以为"这个实验没效果"。
                      */}
                      {e.outcomeTrades === null ? (
                        <span className="text-ink-faint">等结果中</span>
                      ) : (
                        /*
                         * 颜色走 `pnlColor`：它把 **0 当中性色**，而这里原来是手写的
                         * `>= 0 ? 'text-up' : 'text-down'` —— 净盈亏恰好为 0 的实验
                         * 会被染成盈利绿。原因是**同一个失效模式**在本组件里出现了两次
                         *（另一处在下面的「教训记忆」，见那条注释）。
                         */
                        <span className={pnlColor(e.outcomeNetPnl)}>
                          {e.outcomeTrades} 笔 · 净 {fmtSigned(e.outcomeNetPnl)}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-xs text-ink-soft">{plainText(e.reason)}</div>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title="教训记忆" hint="从每笔平仓里学到了什么" count={memory.length}>
            {memory.length === 0 ? (
              <p className="text-xs text-ink-faint">还没有教训记录（每笔平仓后会写一条）。</p>
            ) : (
              <ul className="space-y-1.5">
                {memory.map((m) => (
                  <li key={m.id} className="flex gap-2 text-xs">
                    <span className="num w-20 shrink-0 text-ink-faint">{stamp(m.createdAt)}</span>
                    <span className="w-24 shrink-0 truncate font-medium text-ink-soft" title={m.symbol}>
                      {m.symbol}
                    </span>
                    {/*
                      ⚠️ **保本平仓不能显示成绿色盈利。**
                      这里原来写的是 `m.netPnl >= 0 ? 'text-up' : 'text-down'` 与
                      `m.netPnl >= 0 ? '+' : ''` —— 两处都把 0 算进了"盈利"那一侧，
                      于是一笔净盈亏恰好为 0 的回合被渲染成**绿色的 `+0.00`**。
                      而"保本"的真实含义是"这一场白干"，操作员会把没赚钱读成小赚。

                      颜色改用 `pnlColor`（`lib/format.ts`，注释首行就是
                      "Zero is neutral"），符号改用 `fmtSigned`（它天然不给 0 加符号）。
                      两处必须一起改：只改颜色的话 `+0.00` 还在，只改符号的话绿色还在 ——
                      这正是本仓库反复记录的那类"两处各自正确、合起来失效"。
                    */}
                    <span className={`num w-16 shrink-0 ${pnlColor(m.netPnl)}`}>
                      {fmtSigned(m.netPnl)}
                    </span>
                    <span className="min-w-0 flex-1 text-ink-lo">{m.lesson}</span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}
