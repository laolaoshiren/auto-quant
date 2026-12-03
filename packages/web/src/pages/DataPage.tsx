/**
 * 数据与日志 —— 彩色等宽实时日志终端 + 系统遥测与归档导出工作台。
 *
 * 保留 `shouldBackfill()` 一次性回填不变量（`logBackfill.test.ts`）：
 * 用户主动清空实时缓冲后，轮询不得将历史日志重新灌回。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  ArrowDownToLine,
  Check,
  Clock,
  Copy,
  Download,
  FileJson,
  Gauge,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  Trash2,
  X,
} from 'lucide-react';
import { fmtBeijingTime, logScopeKind, logScopeLabel } from '@aq/shared';
import { api, type LogLine } from '../lib/api';
import { useApp, useEvents, type LiveLogLine } from '../lib/store';
import { useDocumentTitle, usePolled, useTicker } from '../lib/hooks';
import {
  Badge,
  Button,
  Dot,
  ErrorNote,
  Panel,
  SegmentedControl,
  Select,
  Spinner3,
  cn,
} from '../components/ui';
import { fmtClockOffsetMs, fmtInt, timeAgo } from '../lib/format';
import { shouldBackfill } from '../lib/logBackfill';

type Level = 'all' | 'info' | 'warn' | 'error';
type ScopeKind = 'all' | 'runtime' | 'ai' | 'exchange' | 'data' | 'other';

const MAX_RENDERED = 500;

function FeedClock({ lastEventAt }: { lastEventAt: number | null }) {
  const tick = useTicker(5000);
  return (
    <span>
      最近事件 {timeAgo(lastEventAt ? new Date(lastEventAt).toISOString() : null)} · 时刻{' '}
      {new Date(tick).toLocaleTimeString('en-GB', { hour12: false })}
    </span>
  );
}

function UptimeReadout({
  baseSeconds,
  loadedAt,
}: {
  baseSeconds: number | null;
  loadedAt: number | null;
}) {
  const now = useTicker(30_000);
  if (baseSeconds === null) return <span className="text-ink-mid">—</span>;
  const elapsedSec = loadedAt === null ? 0 : Math.max(0, Math.floor((now - loadedAt) / 1000));
  const totalMinutes = Math.floor((baseSeconds + elapsedSec) / 60);
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    return (
      <span className="text-ink-strong">
        {hours} 时 {mins} 分
      </span>
    );
  }
  return <span className="text-ink-strong">{totalMinutes} 分</span>;
}

const SOCKET_STATUS_LABEL: Record<string, string> = {
  open: '实时推送在线',
  connecting: '推送连接中',
  closed: '推送已断开',
  idle: '推送未连接',
};

function safeIsoTime(value: string): string {
  return fmtBeijingTime(value, 'full');
}

function safeClockTime(value: string): string {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toLocaleTimeString('en-GB', { hour12: false }) : '—';
}

const LEVELS: Array<{ id: Level; label: string; code?: string }> = [
  { id: 'all', label: '全部' },
  { id: 'info', label: 'INFO', code: 'INFO' },
  { id: 'warn', label: 'WARN', code: 'WARN' },
  { id: 'error', label: 'ERROR', code: 'ERROR' },
];

const SCOPE_CATEGORIES: Array<{ id: ScopeKind; label: string }> = [
  { id: 'all', label: '全部模块' },
  { id: 'runtime', label: '交易与主程序' },
  { id: 'ai', label: 'AI 模型与智能体' },
  { id: 'exchange', label: '交易所接口' },
  { id: 'data', label: '数据与账本' },
  { id: 'other', label: '自检与其它' },
];

const LEVEL_PILL: Record<string, { label: string; cls: string; rowCls: string }> = {
  error: {
    label: 'ERROR',
    cls: 'border-down/45 bg-down/15 text-down',
    rowCls: 'border-l-2 border-l-down bg-down/10',
  },
  warn: {
    label: 'WARN',
    cls: 'border-warn/45 bg-warn/15 text-warn',
    rowCls: 'border-l-2 border-l-warn bg-warn/5',
  },
  info: {
    label: 'INFO',
    cls: 'border-accent/40 bg-accent/15 text-accent',
    rowCls: 'border-l-2 border-l-transparent',
  },
};

const SCOPE_TONE: Record<string, string> = {
  exchange: 'border-accent/35 bg-accent/15 text-accent',
  ai: 'border-accent-hi/35 bg-accent/10 text-accent-hi',
  data: 'border-up/35 bg-up/12 text-up',
  runtime: 'border-base-600 bg-base-800 text-ink-mid',
  other: 'border-base-700 bg-base-850 text-ink-lo',
};

function highlightNumbers(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  /*
   * 仅匹配独立的有符号数值或带单位数值，避免误伤 ISO 日期（如 2026-12-03）、
   * 模型标识（如 deepseek-v3）或时区偏移（UTC+8）。
   */
  const re =
    /(?<![A-Za-z0-9_-])([+-]\d+(?:\.\d+)?)(?=(?:\s|$|[,;)\]}]|%|USDT|U\b|ms\b|s\b|R\b|x(?![A-Za-z])))|(?<![A-Za-z0-9_-])(\d+(?:\.\d+)?)(?=\s?(?:USDT|U\b|ms\b|%|x(?![A-Za-z])))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const num = m[1] ?? m[2] ?? '';
    const tone = num.startsWith('-') ? 'text-down' : num.startsWith('+') ? 'text-up' : 'text-ink-hi';
    parts.push(
      <span key={key++} className={cn('num font-medium', tone)}>
        {num}
      </span>,
    );
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function downloadBlob(content: string, filename: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function DataPage() {
  useDocumentTitle('数据与日志');
  const liveLogs = useEvents((s) => s.logs);
  const hydrateLogs = useEvents((s) => s.hydrateLogs);
  const clearLogs = useEvents((s) => s.clearLogs);
  const socketStatus = useEvents((s) => s.status);
  const lastEventAt = useEvents((s) => s.lastEventAt);
  const connect = useEvents((s) => s.connect);
  const system = useApp((s) => s.system);
  const health = useApp((s) => s.health);
  const healthLoadedAt = useApp((s) => s.healthLoadedAt);
  const traders = useApp((s) => s.traders);

  const [level, setLevel] = useState<Level>('all');
  const [scopeKind, setScopeKind] = useState<ScopeKind>('all');
  const [traderFilter, setTraderFilter] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [paused, setPaused] = useState(false);
  const [follow, setFollow] = useState(true);
  const [source, setSource] = useState<'socket' | 'rest'>('socket');
  const [copied, setCopied] = useState(false);
  const [copiedRowKey, setCopiedRowKey] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    },
    [],
  );

  const restQuery = usePolled((signal) => api.logs(500, signal), {
    intervalMs: socketStatus === 'open' ? 30_000 : 8000,
  });

  const restLines: LiveLogLine[] = useMemo(
    () =>
      (restQuery.data?.logs ?? []).map((line: LogLine) => ({
        id: line.id,
        traderId: line.traderId,
        level: (line.level as LiveLogLine['level']) ?? 'info',
        message: line.message,
        timestamp: line.createdAt,
        scope: line.scope,
      })),
    [restQuery.data],
  );

  const hydratedOnce = useRef(false);
  const clearedByUser = useRef(false);

  useEffect(() => {
    if (
      shouldBackfill({
        source,
        restLineCount: restLines.length,
        alreadyHydrated: hydratedOnce.current,
        manuallyCleared: clearedByUser.current,
      })
    ) {
      hydrateLogs(restLines);
      hydratedOnce.current = true;
    }
  }, [restLines, hydrateLogs, source]);

  const lines = source === 'socket' ? liveLogs : restLines;

  const frozen = useRef<LiveLogLine[] | null>(null);
  if (paused && frozen.current === null) frozen.current = lines;
  if (!paused && frozen.current !== null) frozen.current = null;
  const visible = frozen.current ?? lines;

  const traderNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const t of traders) map.set(t.id, t.name);
    return map;
  }, [traders]);

  const traderOptions = useMemo(() => {
    const ids = new Set<number>();
    for (const t of traders) ids.add(t.id);
    for (const line of visible) {
      if (line.traderId !== null) ids.add(line.traderId);
    }
    return [...ids].sort((a, b) => a - b);
  }, [traders, visible]);

  const matched = useMemo(() => {
    const term = search.trim().toLowerCase();
    return visible.filter((line) => {
      if (level !== 'all' && line.level !== level) return false;
      if (scopeKind !== 'all') {
        const kind = line.scope ? logScopeKind(line.scope) : 'other';
        if (kind !== scopeKind) return false;
      }
      if (traderFilter === 'system') {
        if (line.traderId !== null) return false;
      } else if (traderFilter !== 'all') {
        if (String(line.traderId ?? '') !== traderFilter) return false;
      }
      if (term) {
        const scopeText = line.scope ? `${line.scope} ${logScopeLabel(line.scope)}`.toLowerCase() : '';
        if (!line.message.toLowerCase().includes(term) && !scopeText.includes(term)) return false;
      }
      return true;
    });
  }, [visible, level, scopeKind, traderFilter, search]);

  const shown = useMemo(() => matched.slice(Math.max(0, matched.length - MAX_RENDERED)), [matched]);
  const hiddenRows = matched.length - shown.length;

  useEffect(() => {
    if (!follow || paused) return;
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [shown.length, follow, paused]);

  const counts = useMemo(() => {
    const acc = { info: 0, warn: 0, error: 0 };
    for (const line of visible) {
      if (line.level === 'warn') acc.warn += 1;
      else if (line.level === 'error') acc.error += 1;
      else acc.info += 1;
    }
    return acc;
  }, [visible]);

  const formatLineText = (line: LiveLogLine) =>
    `${safeIsoTime(line.timestamp)} ${line.level.toUpperCase().padEnd(5)} ${
      line.traderId !== null ? `t${line.traderId} ` : 'sys '
    }${line.scope ? `[${line.scope}] ` : ''}${line.message}`;

  const copyBuffer = async () => {
    if (shown.length === 0) return;
    const text = shown.map(formatLineText).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1400);
    } catch {
      /* ignore clipboard refusal */
    }
  };

  const copySingleLine = async (rowKey: string, line: LiveLogLine) => {
    const text = formatLineText(line);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedRowKey(rowKey);
      window.setTimeout(() => setCopiedRowKey((prev) => (prev === rowKey ? null : prev)), 1200);
    } catch {
      /* ignore */
    }
  };

  const exportLogText = () => {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const content = matched.map(formatLineText).join('\n');
    downloadBlob(content, `autoquant-logs-${stamp}.log`, 'text/plain;charset=utf-8');
  };

  const exportLogJson = () => {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const content = JSON.stringify(matched, null, 2);
    downloadBlob(content, `autoquant-logs-${stamp}.json`, 'application/json;charset=utf-8');
  };

  const filtering =
    level !== 'all' || scopeKind !== 'all' || traderFilter !== 'all' || search.trim().length > 0;
  const resetFilters = () => {
    setLevel('all');
    setScopeKind('all');
    setTraderFilter('all');
    setSearch('');
  };
  const hasLines = shown.length > 0;

  const rawVersion = system?.version ?? health?.version;
  const formattedVersion = rawVersion ? `v${rawVersion.replace(/^v/i, '')}` : '—';
  const weightUsed = system?.weightUsed ?? 0;
  const weightLimit = system?.weightLimit ?? 0;
  const weightPct = weightLimit > 0 ? Math.min(100, Math.round((weightUsed / weightLimit) * 100)) : 0;
  const weightTone = weightPct >= 80 ? 'bg-down' : weightPct >= 55 ? 'bg-warn' : 'bg-accent';
  const runningCount = system?.runningTraders.length ?? traders.filter((t) => t.isRunning).length;

  const sourceOptions = useMemo(
    () => [
      { value: 'socket' as const, label: '实时流', badge: liveLogs.length },
      { value: 'rest' as const, label: '持久化', badge: restLines.length },
    ],
    [liveLogs.length, restLines.length],
  );

  return (
    <div className="page-pad page-fill gap-3 lg:h-full [@media(max-height:520px)]:h-auto">
      {/* 顶部标题与连接态 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-xl font-semibold tracking-tight text-ink-strong">数据与日志</h1>
          <Badge tone={socketStatus === 'open' ? 'up' : 'warn'}>
            <Dot tone={socketStatus === 'open' ? 'up' : 'warn'} pulse={socketStatus === 'open'} />
            {SOCKET_STATUS_LABEL[socketStatus] ?? '推送状态未知'}
          </Badge>
          {socketStatus !== 'open' && (
            <Button size="sm" onClick={() => connect()}>
              <RotateCw aria-hidden className="h-3.5 w-3.5" />
              重新连接
            </Button>
          )}
        </div>
        <div className="num text-xs text-ink-faint">
          <FeedClock lastEventAt={lastEventAt} />
        </div>
      </div>

      {/* 系统遥测与归档导出卡片 */}
      <div className="grid shrink-0 grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-lg border border-base-700 bg-base-900 px-3.5 py-2.5">
          <div className="flex items-center justify-between text-xs text-ink-lo">
            <span className="inline-flex items-center gap-1.5">
              <Clock aria-hidden className="h-3.5 w-3.5 text-accent" />
              交易所时钟与环境
            </span>
            <span className="text-[11px] text-ink-faint">{system?.environmentLabel ?? '连接中'}</span>
          </div>
          <div className="num mt-1 flex items-baseline justify-between gap-2">
            <span className="text-lg font-semibold text-ink-strong">
              {fmtClockOffsetMs(system?.clockOffsetMs)}
            </span>
            <span className="text-xs text-ink-lo">
              可交易对 {fmtInt(system?.tradableSymbols)}
            </span>
          </div>
        </div>

        <div className="rounded-lg border border-base-700 bg-base-900 px-3.5 py-2.5">
          <div className="flex items-center justify-between text-xs text-ink-lo">
            <span className="inline-flex items-center gap-1.5">
              <Gauge aria-hidden className="h-3.5 w-3.5 text-accent" />
              API 请求权重
            </span>
            <span className="num text-[11px] text-ink-faint">{weightPct}%</span>
          </div>
          <div className="num mt-1 text-lg font-semibold text-ink-strong">
            {fmtInt(weightUsed)} <span className="text-xs font-normal text-ink-faint">/ {fmtInt(weightLimit)}</span>
          </div>
          <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-base-800">
            <div className={cn('h-full rounded-full transition-all', weightTone)} style={{ width: `${weightPct}%` }} />
          </div>
        </div>

        <div className="rounded-lg border border-base-700 bg-base-900 px-3.5 py-2.5">
          <div className="flex items-center justify-between text-xs text-ink-lo">
            <span className="inline-flex items-center gap-1.5">
              <Server aria-hidden className="h-3.5 w-3.5 text-up" />
              服务运行遥测
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] text-ink-mid">
              <Activity aria-hidden className="h-3 w-3 text-up" />
              {runningCount} 运行中
            </span>
          </div>
          <div className="num mt-1 flex items-baseline justify-between gap-2 text-lg font-semibold">
            <UptimeReadout baseSeconds={health?.uptimeSeconds ?? null} loadedAt={healthLoadedAt} />
            <span className="text-xs font-normal text-ink-faint">{formattedVersion}</span>
          </div>
        </div>

        <div className="flex flex-col justify-between rounded-lg border border-base-700 bg-base-900 px-3.5 py-2.5">
          <div className="flex items-center justify-between gap-2 text-xs text-ink-lo">
            <span>日志归档与导出</span>
            <span className="num text-[11px] text-ink-faint">当前 {fmtInt(matched.length)} 条</span>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              disabled={matched.length === 0}
              onClick={exportLogText}
              title="将当前筛选结果导出为纯文本 .log 文件"
            >
              <Download aria-hidden className="h-3.5 w-3.5" />
              导出 .log
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={matched.length === 0}
              onClick={exportLogJson}
              title="将当前筛选结果导出为结构化 JSON 文件"
            >
              <FileJson aria-hidden className="h-3.5 w-3.5" />
              JSON
            </Button>
            <Button
              size="sm"
              variant={copied ? 'success' : 'ghost'}
              disabled={matched.length === 0}
              onClick={() => void copyBuffer()}
              title={matched.length === 0 ? '当前没有可复制的日志' : '复制当前显示的日志到剪贴板'}
            >
              {copied ? <Check aria-hidden className="h-3.5 w-3.5" /> : <Copy aria-hidden className="h-3.5 w-3.5" />}
              {copied ? '已复制' : '复制'}
            </Button>
            <Link to="/traders" className="ml-auto text-[11px] text-accent hover:underline">
              成交/订单审计 →
            </Link>
          </div>
        </div>
      </div>

      {/* 主终端面板 */}
      <Panel
        padded={false}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
        bodyClassName="flex min-h-0 flex-1 flex-col p-0"
      >
        {/* 终端筛选工具栏 */}
        <div className="flex shrink-0 flex-col gap-2 border-b border-base-750 bg-base-900 px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {/* 级别筛选胶囊 */}
            <div
              role="group"
              aria-label="按级别过滤"
              className="inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-md border border-base-700 bg-base-950 p-0.5"
            >
              {LEVELS.map((item) => {
                const active = level === item.id;
                const count =
                  item.id === 'all' ? visible.length : counts[item.id as 'info' | 'warn' | 'error'];
                const activeCls =
                  item.id === 'error'
                    ? 'bg-down/15 text-down border-down/40'
                    : item.id === 'warn'
                      ? 'bg-warn/15 text-warn border-warn/40'
                      : item.id === 'info'
                        ? 'bg-accent/15 text-accent border-accent/40'
                        : 'bg-base-800 text-ink-strong border-base-600';
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setLevel(item.id)}
                    className={cn(
                      'inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded border px-2.5 text-xs font-medium transition',
                      active
                        ? activeCls
                        : 'border-transparent text-ink-lo hover:text-ink-hi',
                    )}
                  >
                    <span className={item.code ? 'font-mono text-[11px]' : undefined}>{item.label}</span>
                    <span className="num text-[11px] opacity-85">{fmtInt(count)}</span>
                  </button>
                );
              })}
            </div>

            <SegmentedControl size="sm" value={source} onChange={setSource} options={sourceOptions} />

            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant={follow ? 'primary' : 'ghost'}
                aria-pressed={follow}
                title="开启后新日志到达自动滚到底部"
                onClick={() => setFollow((value) => !value)}
              >
                <ArrowDownToLine aria-hidden className="h-3.5 w-3.5" />
                {follow ? '自动滚动' : '滚动已停'}
              </Button>
              <Button
                size="sm"
                variant={paused ? 'warn' : 'ghost'}
                aria-pressed={paused}
                title="暂停仅冻结视图，后台继续接收推送"
                onClick={() => setPaused((value) => !value)}
              >
                {paused ? <Play aria-hidden className="h-3.5 w-3.5" /> : <Pause aria-hidden className="h-3.5 w-3.5" />}
                {paused ? '恢复流' : '暂停流'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  clearedByUser.current = false;
                  hydratedOnce.current = false;
                  void restQuery.reload();
                }}
                busy={restQuery.loading}
                title="重新拉取服务端持久化日志"
              >
                <RefreshCw aria-hidden className="h-3.5 w-3.5" />
                刷新
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-down hover:border-down/40 hover:bg-down/10 hover:text-down"
                onClick={() => {
                  clearedByUser.current = true;
                  clearLogs();
                }}
                disabled={source !== 'socket'}
                title={source === 'socket' ? '清空当前实时推送缓冲' : '持久化日志来自服务端，无法在此清空'}
              >
                <Trash2 aria-hidden className="h-3.5 w-3.5" />
                清空
              </Button>
            </div>
          </div>

          {/* 第二行：搜索 + 模块筛选 + 对象筛选 */}
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            <div className="relative w-full sm:w-64 sm:shrink-0">
              <Search
                aria-hidden
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint"
              />
              <input
                type="text"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="搜索日志内容、币种、错误码…"
                aria-label="过滤日志消息"
                className="input num !h-9 w-full !pl-8 !pr-8 text-xs sm:!h-8"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  aria-label="清空搜索词"
                  className="absolute right-1.5 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded text-ink-faint hover:text-ink-hi sm:h-6 sm:w-6"
                >
                  <X aria-hidden className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:items-center">
              <div className="min-w-0 sm:w-40">
                <Select
                  aria-label="按模块过滤"
                  className="h-9 text-xs leading-[34px] sm:h-8 sm:leading-[30px]"
                  value={scopeKind}
                  onChange={(event) => setScopeKind(event.target.value as ScopeKind)}
                >
                  {SCOPE_CATEGORIES.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.label}
                    </option>
                  ))}
                </Select>
              </div>

              <div className="min-w-0 sm:w-44">
                <Select
                  aria-label="按机器人或系统过滤"
                  className="h-9 text-xs leading-[34px] sm:h-8 sm:leading-[30px]"
                  value={traderFilter}
                  onChange={(event) => setTraderFilter(event.target.value)}
                >
                  <option value="all">全部对象</option>
                  <option value="system">仅系统级日志</option>
                  {traderOptions.map((id) => (
                    <option key={id} value={String(id)}>
                      #{id} {traderNameMap.get(id) ?? `机器人 ${id}`}
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            {filtering && (
              <div className="flex items-center gap-2 text-xs">
                <span className="num text-ink-lo">
                  命中 <strong className="text-ink-strong">{fmtInt(matched.length)}</strong> / {fmtInt(visible.length)}
                </span>
                <button type="button" onClick={resetFilters} className="text-accent hover:underline">
                  重置筛选
                </button>
              </div>
            )}
          </div>
        </div>

        {/* 固定列对齐表头 */}
        <div className="hidden shrink-0 grid-cols-[74px_58px_82px_132px_minmax(0,1fr)_28px] items-center gap-2 border-b border-base-800 bg-base-850/80 px-3 py-1.5 text-[11px] font-semibold tracking-wider text-ink-lo md:grid">
          <span>时间</span>
          <span className="text-center">级别</span>
          <span>对象</span>
          <span>模块</span>
          <span>消息内容</span>
          <span className="sr-only">复制</span>
        </div>

        {/* 彩色等宽终端滚动区 */}
        <div
          ref={scrollRef}
          className={cn(
            'overflow-y-auto overflow-x-hidden bg-base-950 font-mono text-[12.5px] leading-relaxed',
            hasLines
              ? 'min-h-[380px] max-h-[72dvh] flex-1 lg:min-h-0 lg:max-h-none'
              : 'min-h-[180px] flex-1',
          )}
        >
          {source === 'rest' && restQuery.loading && shown.length === 0 ? (
            <Spinner3 label="正在加载持久化日志" />
          ) : source === 'rest' && restQuery.error && shown.length === 0 ? (
            <div className="space-y-2 p-4">
              <ErrorNote>读取持久化日志失败：{restQuery.error}</ErrorNote>
              <Button size="sm" busy={restQuery.loading} onClick={() => restQuery.reload()}>
                重试
              </Button>
            </div>
          ) : shown.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-8">
              <span className="font-sans text-sm text-ink-lo">
                {filtering
                  ? '没有匹配当前筛选条件的日志 —— 请放宽级别、模块或关键词。'
                  : source === 'rest'
                    ? '服务端暂无已持久化的日志记录，服务运行后会自动落库。'
                    : '暂无实时日志记录，服务运行后将自动推送写入。'}
              </span>
              {filtering ? (
                <Button size="sm" onClick={resetFilters}>
                  清除全部筛选
                </Button>
              ) : source === 'socket' ? (
                <Button size="sm" onClick={() => setSource('rest')}>
                  查看持久化日志
                </Button>
              ) : (
                <Button size="sm" busy={restQuery.loading} onClick={() => void restQuery.reload()}>
                  重新拉取
                </Button>
              )}
            </div>
          ) : (
            <div className="divide-y divide-base-800/50">
              {shown.map((line) => {
                const rowKey = `${line.id}-${line.timestamp}`;
                const lvl = LEVEL_PILL[line.level] ?? LEVEL_PILL.info!;
                const kind = line.scope ? logScopeKind(line.scope) : 'other';
                const scopeName = line.scope ? logScopeLabel(line.scope) : '主程序';
                const traderName = line.traderId !== null ? traderNameMap.get(line.traderId) : null;
                const isCopied = copiedRowKey === rowKey;

                return (
                  <div
                    key={rowKey}
                    className={cn(
                      'group flex flex-col gap-1 px-3 py-1.5 transition-colors hover:bg-base-850/70 md:grid md:grid-cols-[74px_58px_82px_132px_minmax(0,1fr)_28px] md:items-start md:gap-x-2',
                      lvl.rowCls,
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-1.5 md:contents">
                      <span className="num text-xs text-ink-faint" title={safeIsoTime(line.timestamp)}>
                        {safeClockTime(line.timestamp)}
                      </span>

                      <span className="flex md:justify-center">
                        <span
                          className={cn(
                            'inline-flex h-5 w-12 items-center justify-center rounded border font-mono text-[10px] font-semibold leading-none',
                            lvl.cls,
                          )}
                        >
                          {lvl.label}
                        </span>
                      </span>

                      <span className="min-w-0 truncate text-xs">
                        {line.traderId !== null ? (
                          <span
                            className="num inline-flex max-w-full items-center truncate rounded border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-[11px] font-medium text-accent"
                            title={traderName ? `机器人 #${line.traderId} · ${traderName}` : `机器人 #${line.traderId}`}
                          >
                            #{line.traderId}
                            {traderName ? ` ${traderName}` : ''}
                          </span>
                        ) : (
                          <span className="text-ink-faint">系统</span>
                        )}
                      </span>

                      <span className="min-w-0">
                        <span
                          className={cn(
                            'inline-flex max-w-full items-center truncate rounded border px-1.5 py-0.5 font-sans text-[11px] font-medium leading-tight',
                            SCOPE_TONE[kind] ?? SCOPE_TONE.other,
                          )}
                          title={line.scope ? `模块：${scopeName}（${line.scope}）` : '主程序'}
                        >
                          {scopeName}
                        </span>
                      </span>

                      <button
                        type="button"
                        onClick={() => void copySingleLine(rowKey, line)}
                        title="复制此行日志"
                        aria-label="复制此行日志"
                        className="ml-auto inline-flex h-8 w-8 items-center justify-center rounded text-ink-faint transition hover:bg-base-800 hover:text-ink-hi md:hidden"
                      >
                        {isCopied ? (
                          <Check aria-hidden className="h-3.5 w-3.5 text-up" />
                        ) : (
                          <Copy aria-hidden className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>

                    <span className="min-w-0 break-words text-ink-mid">
                      {highlightNumbers(line.message)}
                    </span>

                    <button
                      type="button"
                      onClick={() => void copySingleLine(rowKey, line)}
                      title="复制此行日志"
                      aria-label="复制此行日志"
                      className="hidden h-6 w-6 items-center justify-center rounded text-ink-faint opacity-0 transition hover:bg-base-800 hover:text-ink-hi focus-visible:opacity-100 group-hover:opacity-100 md:inline-flex"
                    >
                      {isCopied ? (
                        <Check aria-hidden className="h-3.5 w-3.5 text-up" />
                      ) : (
                        <Copy aria-hidden className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 终端状态底栏 */}
        <div className="num flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-base-800 bg-base-900 px-3 py-1.5 text-xs text-ink-faint">
          <span>
            显示 <span className="text-ink-mid">{fmtInt(shown.length)}</span> / {fmtInt(matched.length)} 行
            {hiddenRows > 0 && `（已省略更早 ${fmtInt(hiddenRows)} 行，请用筛选缩小范围）`}
            {' · '}
            {source === 'socket' ? '实时 WebSocket 缓冲' : '持久化数据库（最近 500 行）'}
            {paused && ' · 已冻结流'}
            {!follow && ' · 已暂停自动滚动'}
          </span>
          <span className="text-ink-lo">单行悬停可点击右侧图标复制</span>
        </div>
      </Panel>
    </div>
  );
}
