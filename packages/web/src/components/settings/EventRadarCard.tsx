/**
 * AI500 旁路事件排雷 & 宏观情报雷达配置卡（严格观察模式）
 *
 * - 纯异步旁路读取：挂了 / 超时 / 关闭开关时 AI500 与交易 100% 照常纯数学运行；
 * - 永不拦截下单、永不篡改 AI500 分数，仅在有效 TTL 窗口内附加简短提示与 Telegram 观察提醒。
 */
import { useCallback, useEffect, useState } from 'react';
import {
  CalendarClock,
  CheckCircle2,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  TriangleAlert,
} from 'lucide-react';
import type { EventRadarItem, EventRadarSnapshot } from '@aq/shared';
import { fmtBeijingTime } from '@aq/shared';
import { api } from '../../lib/api';
import { Badge, Button, ErrorNote, Panel, Spinner3, Toggle } from '../ui';

function severityTone(severity: EventRadarItem['severity']): 'down' | 'warn' | 'accent' {
  if (severity === 'critical') return 'down';
  if (severity === 'warn') return 'warn';
  return 'accent';
}

function fmtCountdown(mins: number): string {
  if (mins <= 0) return `已公布 ${Math.abs(mins)}m`;
  if (mins < 60) return `${mins}m 后`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m 后` : `${h}h 后`;
}

export function EventRadarCard() {
  const [loading, setLoading] = useState(true);
  const [snapshot, setSnapshot] = useState<EventRadarSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(true);
  const [llmTriageEnabled, setLlmTriageEnabled] = useState(true);
  const [telegramNotifyEnabled, setTelegramNotifyEnabled] = useState(true);
  const [macroCalendar, setMacroCalendar] = useState(true);
  const [binanceAnnouncements, setBinanceAnnouncements] = useState(true);
  const [cryptoNewsRss, setCryptoNewsRss] = useState(true);

  const applySnapshot = useCallback((data: EventRadarSnapshot) => {
    setSnapshot(data);
    setEnabled(data.settings.enabled);
    setLlmTriageEnabled(data.settings.llmTriageEnabled);
    setTelegramNotifyEnabled(data.settings.telegramNotifyEnabled);
    setMacroCalendar(data.settings.sources.macroCalendar);
    setBinanceAnnouncements(data.settings.sources.binanceAnnouncements);
    setCryptoNewsRss(data.settings.sources.cryptoNewsRss);
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    api
      .eventRadar(ac.signal)
      .then((data) => applySnapshot(data))
      .catch((err: Error) => {
        if (!ac.signal.aborted) setError(err.message);
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [applySnapshot]);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setSaveMsg(null);
    setError(null);
    try {
      const next = await api.saveEventRadarSettings({
        enabled,
        llmTriageEnabled,
        llmModelId: snapshot?.settings.llmModelId ?? null,
        telegramNotifyEnabled,
        sources: { macroCalendar, binanceAnnouncements, cryptoNewsRss },
      });
      applySnapshot(next);
      setSaveMsg('事件排雷雷达配置已保存并立即生效（观察模式，不干涉下单）。');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setSaveMsg(null);
    setError(null);
    try {
      const next = await api.refreshEventRadar();
      applySnapshot(next);
      setSaveMsg(
        next.activeEvents.length > 0
          ? `已完成扫描，当前活跃事件 ${next.activeEvents.length} 条。`
          : '已完成扫描，当前无高危事件（平时保持 0 噪音）。',
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <Panel
      title={
        <span className="inline-flex items-center gap-2">
          <ShieldAlert aria-hidden className="h-4 w-4 text-warn" />
          <span>AI500 旁路事件排雷雷达</span>
          <Badge tone="accent">观察模式 · 不拦截下单</Badge>
        </span>
      }
      actions={
        <Button variant="ghost" size="sm" onClick={handleRefresh} busy={refreshing} disabled={loading}>
          <RefreshCw aria-hidden className="h-3.5 w-3.5" />
          立即扫描
        </Button>
      }
    >
      {loading ? (
        <Spinner3 label="正在加载事件排雷雷达" />
      ) : (
        <div className="space-y-4">
          <p className="text-xs leading-relaxed text-ink-lo">
            纯异步旁路外挂：自动监测美国高危宏观日历（CPI/FOMC/非农）、币安官方下架/上新公告与突发黑天鹅快讯。
            <span className="text-ink-mid">
              仅在事件限时窗口内附加简短提示与 Telegram 提醒，到期自动清除；LLM 不可用或异常时静默降级，绝不影响 AI500 正常运作。
            </span>
          </p>

          {/* 开关区 */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-3 rounded-lg border border-base-800 bg-base-950/60 px-3 py-2.5">
              <div>
                <div className="text-xs font-medium text-ink-hi">启用事件排雷外挂</div>
                <div className="mt-0.5 text-[11px] text-ink-lo">关闭后 AI500 与提示词完全零附加</div>
              </div>
              <Toggle checked={enabled} onChange={setEnabled} aria-label="启用事件排雷外挂" />
            </div>

            <div className="flex items-center justify-between gap-3 rounded-lg border border-base-800 bg-base-950/60 px-3 py-2.5">
              <div>
                <div className="inline-flex items-center gap-1 text-xs font-medium text-ink-hi">
                  <Sparkles aria-hidden className="h-3.5 w-3.5 text-accent" />
                  <span>突发快讯 LLM 研判（原文核验）</span>
                </div>
                <div className="mt-0.5 text-[11px] text-ink-lo">无原文证据直接拒收防幻觉；挂了自动退回纯规则</div>
              </div>
              <Toggle
                checked={llmTriageEnabled}
                onChange={setLlmTriageEnabled}
                disabled={!enabled}
                aria-label="启用突发快讯 LLM 研判"
              />
            </div>

            <div className="flex items-center justify-between gap-3 rounded-lg border border-base-800 bg-base-950/60 px-3 py-2.5">
              <div>
                <div className="text-xs font-medium text-ink-hi">Telegram 高危观察提醒</div>
                <div className="mt-0.5 text-[11px] text-ink-lo">仅推 T-30m 宏观倒计时 / 币安下架 / 黑天鹅（6h 去重）</div>
              </div>
              <Toggle
                checked={telegramNotifyEnabled}
                onChange={setTelegramNotifyEnabled}
                disabled={!enabled}
                aria-label="启用 Telegram 高危观察提醒"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-base-800 bg-base-950/60 px-3 py-2.5">
              <div className="text-xs font-medium text-ink-hi">数据源</div>
              <div className="flex flex-wrap items-center gap-3 text-[11px] text-ink-mid">
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={macroCalendar}
                    disabled={!enabled}
                    onChange={(e) => setMacroCalendar(e.target.checked)}
                    className="accent-accent"
                  />
                  宏观日历
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={binanceAnnouncements}
                    disabled={!enabled}
                    onChange={(e) => setBinanceAnnouncements(e.target.checked)}
                    className="accent-accent"
                  />
                  币安公告
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={cryptoNewsRss}
                    disabled={!enabled}
                    onChange={(e) => setCryptoNewsRss(e.target.checked)}
                    className="accent-accent"
                  />
                  加密快讯
                </label>
              </div>
            </div>
          </div>

          {/* 当前活跃事件与未来 24h 宏观预告 */}
          {snapshot && (
            <div className="grid gap-3 lg:grid-cols-2">
              <div className="rounded-lg border border-base-800 bg-base-950/50 p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-medium text-ink-hi">当前活跃提示（TTL 内）</span>
                  <Badge tone={snapshot.activeEvents.length > 0 ? 'warn' : 'muted'}>
                    {snapshot.activeEvents.length} 条
                  </Badge>
                </div>
                {snapshot.activeEvents.length === 0 ? (
                  <p className="text-[11px] text-ink-faint">当前市场平静，无活跃高危事件（AI500 保持 0 附加噪音）。</p>
                ) : (
                  <div className="space-y-2">
                    {snapshot.activeEvents.slice(0, 5).map((ev) => (
                      <div key={ev.id} className="rounded-md border border-base-800 bg-base-900/70 px-2.5 py-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={severityTone(ev.severity)}>{ev.tag}</Badge>
                          <span className="text-xs font-medium text-ink-hi">{ev.title}</span>
                        </div>
                        <div className="mt-1 text-[11px] text-ink-lo">{ev.detail}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-ink-faint">
                          <span>{ev.verifiedBy === 'deterministic' ? '官方确定性' : 'LLM 原文核验'}</span>
                          <span>· 有效至 {fmtBeijingTime(ev.expiresAt, 'mdhm')}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-base-800 bg-base-950/50 p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-hi">
                    <CalendarClock aria-hidden className="h-3.5 w-3.5 text-accent" />
                    <span>未来 24h 美国高危宏观日历</span>
                  </span>
                  <Badge tone="muted">{snapshot.upcomingMacro.length} 项</Badge>
                </div>
                {snapshot.upcomingMacro.length === 0 ? (
                  <p className="text-[11px] text-ink-faint">未来 24 小时暂无美国高危宏观数据（CPI / FOMC / 非农 / PCE）。</p>
                ) : (
                  <div className="space-y-1.5">
                    {snapshot.upcomingMacro.map((m) => (
                      <div
                        key={m.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-base-800 bg-base-900/70 px-2.5 py-1.5 text-[11px]"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-medium text-ink-hi">{m.titleCn}</div>
                          <div className="text-[10px] text-ink-faint">
                            {fmtBeijingTime(m.eventAt, 'mdhm')} 北京时间
                            {m.forecast ? ` · 预期 ${m.forecast}` : ''}
                            {m.previous ? ` / 前值 ${m.previous}` : ''}
                          </div>
                        </div>
                        <Badge tone={m.minutesUntil <= 90 ? 'warn' : 'muted'}>
                          {fmtCountdown(m.minutesUntil)}
                        </Badge>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 运行状态遥测行 */}
          {snapshot && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-ink-faint">
              <span>
                最近扫描：{snapshot.status.lastPollAt ? fmtBeijingTime(snapshot.status.lastPollAt, 'mdhm') : '尚未扫描'}
              </span>
              <span>确定性采集：{snapshot.status.stats.deterministicCount}</span>
              <span>LLM 研判：{snapshot.status.stats.llmCalls} 次</span>
              <span>幻觉拦截：{snapshot.status.stats.llmRejectedHallucinations} 次</span>
              {snapshot.status.lastError && (
                <span className="inline-flex items-center gap-1 text-warn">
                  <TriangleAlert aria-hidden className="h-3 w-3" />
                  {snapshot.status.lastError}
                </span>
              )}
            </div>
          )}

          {error && <ErrorNote>{error}</ErrorNote>}
          {saveMsg && (
            <div className="flex items-center gap-2 rounded-lg border border-up/40 bg-up/10 px-3 py-2 text-xs text-up">
              <CheckCircle2 aria-hidden className="h-4 w-4 shrink-0" />
              <span>{saveMsg}</span>
            </div>
          )}

          <div>
            <Button variant="primary" size="sm" onClick={handleSave} busy={saving}>
              保存事件雷达设置
            </Button>
          </div>
        </div>
      )}
    </Panel>
  );
}
