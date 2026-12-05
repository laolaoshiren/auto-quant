/**
 * 帮助与常见问题 —— 左侧吸顶目录（监听 `#main-scroll` 滚动高亮）+ 右侧折叠问答与操作清单。
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronUp, Search, TriangleAlert, X } from 'lucide-react';
import { useDocumentTitle } from '../lib/hooks';
import { MODE_LABEL, PAGE_LABEL } from '../lib/glossary';
import { MAIN_SCROLL_ID } from '../shell/ids';
import { Button, TextInput, cn } from '../components/ui';

const FAQ: Array<{ id: string; q: string; short: string; a: string }> = [
  {
    id: 'faq-modes',
    q: `${MODE_LABEL.ai_managed}与${MODE_LABEL.strategy}有什么区别？新手选哪个？`,
    short: `${MODE_LABEL.ai_managed} vs ${MODE_LABEL.strategy}`,
    a: `「${MODE_LABEL.ai_managed}」（推荐新手）开箱即用：使用系统预设模型网关，只需选择风险护栏档位（稳健 / 平衡 / 进取）即可自动运行，结合 AI500 雷达、结构位与持仓论点自主决策与复盘；「${MODE_LABEL.strategy}」适合希望精细掌控规则的交易员，需先在「系统设置 · AI 模型」配置自己的模型，再在「${PAGE_LABEL.strategy}」定制币种池、技术指标、风控上限与四段提示词。`,
  },
  {
    id: 'faq-live-vs-demo',
    q: '模拟盘与实盘到底有什么差别？',
    short: '模拟盘 vs 实盘',
    a: '运行模式（模拟盘 / 实盘）在创建机器人时选定并固定，之后每次启动都使用同一模式。模拟盘下行情、选币、指标计算、模型调用、风控复核与审计记录都与实盘完全一致 —— 只有下单是模拟撮合，成交按实时盘口价格记账，且无需绑定任何交易所 API 密钥。实盘模式则会使用绑定交易所账户的 API 密钥向交易所发出真实合约订单。',
  },
  {
    id: 'faq-stop-loss',
    q: '为什么止损挂在交易所，而不是只放在机器人进程内？',
    short: '交易所侧止损原理',
    a: '只存在于本进程内的软止损会随进程重启、网络中断或模型响应延迟而失效。把止损单直接挂在交易所撮合引擎侧，意味着即使本地服务离线，交易所依然会替你强制平仓止损。因此策略默认开启「强制止损」，并在模型遗漏止损价时用「兜底止损比例」自动补挂。',
  },
  {
    id: 'faq-drawdown-guard',
    q: '回撤守卫（浮盈回吐保护）做什么？',
    short: '浮盈回吐守卫',
    a: '它用于保护已产生的浮盈，而不是代替止损。当持仓峰值浮盈超过设定的「触发阈值」后守卫激活；若随后利润从峰值回吐超过「回吐比例」（如 0.5 表示回吐一半），系统会立即市价兑现收益，避免盈利单坐过山车变成亏损单。',
  },
  {
    id: 'faq-circuit-breaker',
    q: '熔断器如何触发并保护资金？',
    short: '熔断器与安全模式',
    a: '包含两道资金硬防线与一道接口容错保护：「单日最大亏损」达限后当天停止开新仓（已有持仓仍继续管理保护）；「最大总回撤」从净值高水位回撤超限时全局阻断新开仓；「连续失败次数」达限后自动进入安全模式，阻断新开仓同时保持已有持仓的止损与保护监控正常运行。',
  },
  {
    id: 'faq-throttle',
    q: '限流与再入场冷却有什么用？',
    short: '限流与开仓冷却',
    a: '用于防止过度交易与频繁反手。「每周期 / 每小时最大开仓数」限制开仓节奏；「再次开仓冷却」让标的平仓后进入冷静期，避免模型连续追单；「最短持仓时间」防止刚建仓就被短期噪波洗出。',
  },
  {
    id: 'faq-symbols',
    q: '交易币种候选池从哪里来？',
    short: '币种候选池来源',
    a: `在「${PAGE_LABEL.strategy}」的「币种来源」分区支持四种模式：手写静态列表、全市场动态榜单（成交额、涨幅榜、跌幅榜、波动率、极端资金费率）、持仓量异动榜或混合模式。24h 最小成交额与最小持仓量下限始终作为流动性安全网生效。`,
  },
  {
    id: 'faq-audit',
    q: '如何审计 AI 每轮到底在想什么？',
    short: '决策审计链回溯',
    a: '每个决策周期都会完整落库：系统提示词、用户提示词、思考链（CoT）、原始模型输出、结构校验与风控拦截理由、以及逐条执行记录。在机器人详情页右侧「AI 决策流」点击任意一条即可进入完整审计页。',
  },
  {
    id: 'faq-key-permissions',
    q: '交易所 API 密钥应当授予什么权限？',
    short: 'API 密钥最小权限',
    a: '只开启合约交易权限，严禁开启提现 / 划转权限，并建议绑定部署服务器公网 IP 白名单。若希望完全零下单风险地验证策略与观察决策，请直接使用「模拟盘」模式（无需绑定交易所密钥）；所有已保存密钥在数据库静态加密存储，前端界面永远只显示掩码。',
  },
  {
    id: 'faq-header-strip',
    q: '数据页的时钟偏移和 API 权重代表什么？',
    short: '时钟偏移与 API 权重',
    a: '时钟偏移是本地机器与交易所服务器的时间差，过大可能导致请求签名被拒；API 权重展示当前分钟消耗的交易所接口配额，接近上限时需适当放宽决策周期或缩小动态币种池。',
  },
];

const CHECKLIST: ReactNode[] = [
  <>
    在{' '}
    <Link to="/models" className="font-medium text-accent underline-offset-2 hover:underline">
      系统设置 · AI 模型
    </Link>{' '}
    添加模型，点击 <span className="font-medium text-ink-hi">测试</span> 确认连通与延迟正常（若使用{MODE_LABEL.ai_managed}则走系统预设网关，可跳过此步）。
  </>,
  <>
    在{' '}
    <Link to="/exchanges" className="font-medium text-accent underline-offset-2 hover:underline">
      系统设置 · 交易所账户
    </Link>{' '}
    添加凭证（建议先用测试网子账号），开启合约交易并关闭提现，点击{' '}
    <span className="font-medium text-ink-hi">测试连接</span> 核验余额读数。
  </>,
  <>
    在{' '}
    <Link to="/strategy" className="font-medium text-accent underline-offset-2 hover:underline">
      {PAGE_LABEL.strategy}
    </Link>{' '}
    选用预设或自建策略，通读风控上限与提示词段落，并跑一遍{' '}
    <span className="font-medium text-ink-hi">策略体检</span>（全程模拟、不下单）。
  </>,
  <>
    前往{' '}
    <Link to="/traders" className="font-medium text-accent underline-offset-2 hover:underline">
      机器人管理
    </Link>{' '}
    新建机器人并先选择 <span className="font-medium text-ink-hi">模拟盘</span> 启动，观察数个周期的净值曲线、手续费占比与 AI 决策流审计链。
  </>,
  <>
    确认实盘资金与风险承受边界后，再用隔离的子账号开启实盘运行，并持续通过{' '}
    <Link to="/data" className="font-medium text-accent underline-offset-2 hover:underline">
      数据与日志
    </Link>{' '}
    监控回撤、API 权重与异常告警。
  </>,
];

export function FaqPage() {
  useDocumentTitle('帮助 / 常见问题');

  const [open, setOpen] = useState<Record<string, boolean>>({ [FAQ[0]?.id ?? '']: true });
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string>(FAQ[0]?.id ?? 'faq-checklist');

  const filteredFaq = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return FAQ;
    return FAQ.filter(
      (item) =>
        item.q.toLowerCase().includes(term) ||
        item.short.toLowerCase().includes(term) ||
        item.a.toLowerCase().includes(term),
    );
  }, [query]);

  const allOpen = filteredFaq.length > 0 && filteredFaq.every((item) => open[item.id]);

  const entries = useMemo(
    () => [
      ...filteredFaq.map((item, index) => ({
        id: item.id,
        label: item.short,
        num: String(index + 1).padStart(2, '0'),
      })),
      { id: 'faq-checklist', label: '操作员上线清单', num: String(filteredFaq.length + 1).padStart(2, '0') },
    ],
    [filteredFaq],
  );

  // 监听 AppShell 唯一滚动容器 `#main-scroll`，实时更新左侧吸顶目录高亮项。
  useEffect(() => {
    const scroller = document.getElementById(MAIN_SCROLL_ID);
    const target: HTMLElement | Window = scroller ?? window;

    let rafId = 0;
    const updateActive = () => {
      const containerTop = scroller ? scroller.getBoundingClientRect().top : 0;
      const threshold = containerTop + 120;
      let current = entries[0]?.id ?? 'faq-checklist';
      for (const entry of entries) {
        const el = document.getElementById(entry.id);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= threshold) {
          current = entry.id;
        }
      }
      setActiveId(current);
    };

    const onScroll = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(updateActive);
    };

    updateActive();
    target.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      target.removeEventListener('scroll', onScroll);
    };
  }, [entries]);

  const jump = (id: string) => {
    setOpen((current) => ({ ...current, [id]: true }));
    setActiveId(id);
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div className="page-pad min-w-0 space-y-4 pb-12">
      {/* 顶栏 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink-strong">帮助 / 常见问题</h1>
          <p className="mt-1 text-xs text-ink-lo">
            机制说明、风控边界与投入实盘前必查的操作员清单。
          </p>
        </div>

        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
          <div className="relative w-full sm:w-56 sm:shrink-0">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint"
            />
            <TextInput
              className="h-9 !pl-8 !pr-8 text-xs sm:h-8"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索问题或关键词…"
              aria-label="搜索帮助内容"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="清空搜索"
                className="absolute right-1.5 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded text-ink-faint hover:text-ink-hi sm:h-6 sm:w-6"
              >
                <X aria-hidden className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <Button
            size="sm"
            variant="ghost"
            className="min-h-[36px] justify-center sm:min-h-0"
            onClick={() =>
              setOpen(
                allOpen
                  ? {}
                  : Object.fromEntries(filteredFaq.map((item) => [item.id, true])),
              )
            }
          >
            {allOpen ? <ChevronUp aria-hidden className="h-3.5 w-3.5" /> : <ChevronDown aria-hidden className="h-3.5 w-3.5" />}
            {allOpen ? '全部折叠' : '全部展开'}
          </Button>
        </div>
      </div>

      {/* 单行高风险提示条 */}
      <div
        className="flex items-start gap-2 rounded-lg border border-warn/40 bg-warn/10 px-3.5 py-2.5 text-xs leading-relaxed text-warn"
        title="杠杆放大亏损和盈利一样彻底；AI 模型并非绝对可靠，请先用模拟盘充分跑通再投入真实子账号。"
      >
        <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
        <span>
          <strong className="font-semibold">永续合约风险提示：</strong>
          杠杆会等倍放大波动与亏损。请务必先在模拟盘验证逻辑并看清回撤，实盘严格使用隔离的子账号与可承受资金。
        </span>
      </div>

      {/* 左右分栏：左吸顶目录 / 右问答与清单 */}
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[230px_minmax(0,1fr)]">
        <nav
          aria-label="常见问题目录"
          className="hidden rounded-lg border border-base-700 bg-base-900 p-3 xl:sticky xl:top-5 xl:block"
        >
          <div className="mb-2 flex items-center justify-between text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-lo">
            <span>目录导航</span>
            <span className="num text-ink-faint">{entries.length}</span>
          </div>
          <ol className="space-y-0.5 border-l border-base-750 pl-2">
            {entries.map((entry) => {
              const isActive = activeId === entry.id;
              return (
                <li key={entry.id}>
                  <button
                    type="button"
                    onClick={() => jump(entry.id)}
                    aria-current={isActive ? 'location' : undefined}
                    className={cn(
                      'flex w-full items-baseline gap-2 rounded px-2 py-1.5 text-left text-xs transition',
                      isActive
                        ? 'bg-accent/12 font-semibold text-accent [box-shadow:inset_2px_0_0_var(--aq-accent)]'
                        : 'text-ink-lo hover:bg-base-850 hover:text-ink-hi',
                    )}
                  >
                    <span className="num shrink-0 text-[11px] opacity-75">{entry.num}</span>
                    <span className="min-w-0 truncate">{entry.label}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>

        <div className="min-w-0 space-y-5">
          <section className="space-y-2">
            <div className="flex items-center gap-3">
              <h2 className="shrink-0 text-xs font-semibold uppercase tracking-[0.14em] text-ink-lo">
                常见问题 <span className="num ml-1 text-ink-faint">{filteredFaq.length}</span>
              </h2>
              <span aria-hidden className="h-px flex-1 bg-base-800" />
            </div>

            {filteredFaq.length === 0 ? (
              <div className="rounded-lg border border-base-700 bg-base-900 p-5 text-sm text-ink-lo">
                没有匹配“{query}”的问题。{' '}
                <button type="button" onClick={() => setQuery('')} className="text-accent hover:underline">
                  清空搜索
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                {filteredFaq.map((item, index) => {
                  const expanded = open[item.id] === true;
                  return (
                    <div
                      key={item.id}
                      id={item.id}
                      className="scroll-mt-4 overflow-hidden rounded-lg border border-base-700 bg-base-900"
                    >
                      <h3>
                        <button
                          type="button"
                          aria-expanded={expanded}
                          aria-controls={`${item.id}-answer`}
                          onClick={() => setOpen((current) => ({ ...current, [item.id]: !expanded }))}
                          className="flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-base-850/70"
                        >
                          <span className="num shrink-0 rounded border border-base-700 bg-base-850 px-1.5 py-0.5 text-[11px] text-ink-lo">
                            {String(index + 1).padStart(2, '0')}
                          </span>
                          <span className="min-w-0 flex-1 text-base font-semibold text-ink-strong">{item.q}</span>
                          <ChevronDown
                            aria-hidden
                            className={cn(
                              'h-4 w-4 shrink-0 text-ink-faint transition-transform duration-150',
                              expanded && 'rotate-180 text-accent',
                            )}
                          />
                        </button>
                      </h3>
                      {expanded && (
                        <div id={`${item.id}-answer`} className="border-t border-base-800 bg-base-900/60 px-4 py-3">
                          <p className="max-w-[74ch] text-sm leading-relaxed text-ink-mid">{item.a}</p>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section id="faq-checklist" className="scroll-mt-4 space-y-2">
            <div className="flex items-center gap-3">
              <h2 className="shrink-0 text-xs font-semibold uppercase tracking-[0.14em] text-ink-lo">
                操作员上线清单
              </h2>
              <span aria-hidden className="h-px flex-1 bg-base-800" />
              <span className="text-xs text-ink-faint">建议按顺序完成</span>
            </div>
            <ol className="space-y-2.5 rounded-lg border border-base-700 bg-base-900 p-4">
              {CHECKLIST.map((item, index) => (
                <li key={index} className="flex items-start gap-3">
                  <span className="num mt-0.5 shrink-0 rounded border border-accent/35 bg-accent/10 px-1.5 py-0.5 text-[11px] font-semibold text-accent">
                    {String(index + 1).padStart(2, '0')}
                  </span>
                  <span className="min-w-0 max-w-[74ch] text-sm leading-relaxed text-ink-mid">{item}</span>
                </li>
              ))}
            </ol>
          </section>
        </div>
      </div>
    </div>
  );
}
