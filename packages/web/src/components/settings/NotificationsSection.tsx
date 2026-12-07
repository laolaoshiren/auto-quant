/**
 * Telegram 主动通知中心设置面板（`packages/web/src/components/settings/NotificationsSection.tsx`）
 *
 * - Bot Token 后端经 Vault AES-256-GCM 加密落库，前端永不回显明文；
 * - 支持未保存前先点「发送测试消息」验证连通性与权限；
 * - 独立控制 4 类推送事件与北京时间夜间免打扰（高危风控与资金变动强制穿透）。
 */
import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  KeyRound,
  MoonStar,
  Send,
  ShieldAlert,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import type { TelegramNotifySettings, TelegramTestResult } from '@aq/shared';
import { api } from '../../lib/api';
import { fmtTime } from '../../lib/format';
import {
  Badge,
  Button,
  ErrorNote,
  Field,
  Panel,
  Select,
  Spinner3,
  TextInput,
  Toggle,
} from '../ui';
import { EventRadarCard } from './EventRadarCard';
import { IntelHubCard } from './IntelHubCard';

const HOURS = Array.from({ length: 24 }, (_, h) => h);

function fmtHour(h: number): string {
  return `${String(h).padStart(2, '0')}:00`;
}

export function NotificationsSection() {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<TelegramTestResult | null>(null);

  const [serverState, setServerState] = useState<TelegramNotifySettings | null>(null);

  // 表单状态
  const [enabled, setEnabled] = useState(false);
  const [botToken, setBotToken] = useState('');
  const [clearBotToken, setClearBotToken] = useState(false);
  const [chatId, setChatId] = useState('');
  const [liveOnly, setLiveOnly] = useState(false);
  const [fills, setFills] = useState(true);
  const [alerts, setAlerts] = useState(true);
  const [transfers, setTransfers] = useState(true);
  const [dailyReport, setDailyReport] = useState(true);
  const [dailyReportHourBeijing, setDailyReportHourBeijing] = useState(8);
  const [quietHoursEnabled, setQuietHoursEnabled] = useState(false);
  const [quietStartHourBeijing, setQuietStartHourBeijing] = useState(23);
  const [quietEndHourBeijing, setQuietEndHourBeijing] = useState(8);

  const applyServerState = (data: TelegramNotifySettings) => {
    setServerState(data);
    setEnabled(data.enabled);
    setBotToken('');
    setClearBotToken(false);
    setChatId(data.chatId);
    setLiveOnly(Boolean(data.liveOnly));
    setFills(data.events.fills);
    setAlerts(data.events.alerts);
    setTransfers(data.events.transfers);
    setDailyReport(data.events.dailyReport);
    setDailyReportHourBeijing(data.dailyReportHourBeijing);
    setQuietHoursEnabled(data.quietHoursEnabled);
    setQuietStartHourBeijing(data.quietStartHourBeijing);
    setQuietEndHourBeijing(data.quietEndHourBeijing);
  };

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    setLoadError(null);
    api
      .telegramSettings(ac.signal)
      .then((data) => {
        applyServerState(data);
      })
      .catch((err: Error) => {
        if (ac.signal.aborted) return;
        setLoadError(err.message);
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, []);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setSaveMsg(null);
    setSaveError(null);
    try {
      const updated = await api.saveTelegramSettings({
        enabled,
        ...(botToken.trim() ? { botToken: botToken.trim() } : {}),
        ...(clearBotToken ? { clearBotToken: true } : {}),
        chatId: chatId.trim(),
        liveOnly,
        events: { fills, alerts, transfers, dailyReport },
        dailyReportHourBeijing,
        quietHoursEnabled,
        quietStartHourBeijing,
        quietEndHourBeijing,
      });
      applyServerState(updated);
      setSaveMsg('Telegram 通知配置已加密保存并立即生效。');
    } catch (err) {
      setSaveError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    if (testing) return;
    setTesting(true);
    setTestResult(null);
    setSaveError(null);
    try {
      const res = await api.testTelegramSettings({
        ...(botToken.trim() ? { botToken: botToken.trim() } : {}),
        ...(chatId.trim() ? { chatId: chatId.trim() } : {}),
      });
      setTestResult(res);
      if (res.ok) {
        const refreshed = await api.telegramSettings().catch(() => null);
        if (refreshed) setServerState(refreshed);
      }
    } catch (err) {
      setTestResult({ ok: false, message: (err as Error).message, latencyMs: 0 });
    } finally {
      setTesting(false);
    }
  };

  if (loading) {
    return <Spinner3 label="正在加载 Telegram 通知配置" />;
  }

  if (loadError) {
    return <ErrorNote>{loadError}</ErrorNote>;
  }

  const hasSavedToken = Boolean(serverState?.hasBotToken) && !clearBotToken;

  return (
    <div className="space-y-4">
      {/* 连接与凭据配置 */}
      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <Send aria-hidden className="h-4 w-4 text-accent" />
            <span>Telegram 机器人推送</span>
          </span>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={serverState?.enabled ? 'up' : 'muted'}>
              {serverState?.enabled ? '已启用' : '未启用'}
            </Badge>
            {serverState?.enabled && serverState?.liveOnly && (
              <Badge tone="accent">仅推实盘</Badge>
            )}
            {serverState?.lastSentAt && (
              <span className="num text-[11px] text-ink-lo">
                最近送达 {fmtTime(serverState.lastSentAt)}
              </span>
            )}
          </div>
        }
      >
        <div className="space-y-4">
          <Toggle
            checked={enabled}
            onChange={setEnabled}
            label="启用 Telegram 主动推送"
            hint="服务器异步队列直连推送，绝不阻塞下单或平仓主链路；Bot Token 在后端 AES-256-GCM 加密存储。"
          />

          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
            <Field
              label="Bot Token"
              hint={
                hasSavedToken
                  ? `当前已加密存储（${serverState?.botTokenMasked}）；留空将保持原密钥不变。`
                  : '在 Telegram 找 @BotFather 发送 /newbot 获取。'
              }
            >
              <div className="flex items-center gap-2">
                <TextInput
                  type="password"
                  autoComplete="off"
                  value={botToken}
                  onChange={(e) => {
                    setBotToken(e.target.value);
                    if (clearBotToken) setClearBotToken(false);
                  }}
                  placeholder={hasSavedToken ? '留空保持已保存的加密 Token' : '123456789:AAH...'}
                />
                {hasSavedToken && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    title="清除已保存的 Bot Token"
                    onClick={() => {
                      setClearBotToken(true);
                      setBotToken('');
                    }}
                  >
                    <Trash2 aria-hidden className="h-3.5 w-3.5 text-ink-lo" />
                  </Button>
                )}
              </div>
              {clearBotToken && (
                <p className="mt-1 text-[11px] text-warn">
                  已标记清除原有 Token，点击下方「保存设置」后生效。
                </p>
              )}
            </Field>

            <Field
              label="Chat ID"
              hint="私聊找 @userinfobot 获取你的数字 ID（也可以填群组负 ID）；首次使用需先对你的 Bot 点击 Start。"
            >
              <TextInput
                value={chatId}
                onChange={(e) => setChatId(e.target.value)}
                placeholder="例如：123456789 或 -1001234567890"
              />
            </Field>
          </div>

          <div className="flex items-start gap-2 rounded-lg border border-base-750 bg-base-850/50 px-3 py-2 text-xs text-ink-lo">
            <KeyRound aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
            <div className="leading-relaxed">
              <strong className="font-medium text-ink-hi">30 秒配置指引：</strong>
              1）Telegram 搜索 <code className="text-ink-hi">@BotFather</code> 发 <code className="text-ink-hi">/newbot</code> 拿到 Bot Token；
              2）搜索 <code className="text-ink-hi">@userinfobot</code> 拿到你的 Chat ID；
              3）点开机器人发一次 <code className="text-ink-hi">/start</code> 并保存启用，即可自动呼出底部 7 枚快捷按钮（随时查总览、持仓、赛马、诊断、成交并带二次确认启停机器人，发 <code className="text-ink-hi">/notify</code> 可切换仅推实盘）。
            </div>
          </div>

          {serverState?.lastError && (
            <div className="flex items-start gap-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
              <TriangleAlert aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>最近一次推送报错：{serverState.lastError}</span>
            </div>
          )}
        </div>
      </Panel>

      {/* 推送事件开关 */}
      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <ShieldAlert aria-hidden className="h-4 w-4 text-accent" />
            <span>推送事件与每日早报</span>
          </span>
        }
      >
        <div className="space-y-3.5">
          <div className="border-b border-base-800 pb-3">
            <Toggle
              checked={liveOnly}
              onChange={setLiveOnly}
              label="仅推送实盘机器人（静默模拟盘）"
              hint="开启后仅推送实盘账号的开平仓、风控告警、出入金校准与早报，屏蔽测试模拟盘刷屏；在 Telegram 手动点「赛马 / 列表」仍可查看全部机器人，也可发 /notify 随时热切。"
            />
          </div>
          <Toggle
            checked={fills}
            onChange={setFills}
            label="开仓 / 平仓成交通知"
            hint="实时推送方向、杠杆、入场价、止损止盈位、平仓净盈亏与手续费。"
          />
          <Toggle
            checked={alerts}
            onChange={setAlerts}
            label="高危风控与异常停摆告警（强制穿透免打扰）"
            hint="触发日亏/总回撤熔断、连续失败进入安全模式或实盘机器人疑似停摆时立即报警（同类 5 分钟防刷屏）。"
          />
          <Toggle
            checked={transfers}
            onChange={setTransfers}
            label="交易所手动充值 / 提现自动校准通知"
            hint="当你在交易所划转资金时，系统自动校准熔断高水位并向你确认最新水位与余额。"
          />
          <div className="flex flex-col gap-2.5 border-t border-base-800 pt-3 sm:flex-row sm:items-center sm:justify-between">
            <Toggle
              checked={dailyReport}
              onChange={setDailyReport}
              label="每日北京时间早报"
              hint="按自然日汇总各活跃机器人昨日净盈亏、胜率、手续费、当前持仓数与实时权益。"
            />
            <div className="flex shrink-0 items-center gap-2">
              <Clock aria-hidden className="h-3.5 w-3.5 text-ink-lo" />
              <span className="text-xs text-ink-lo">推送时段</span>
              <Select
                value={dailyReportHourBeijing}
                disabled={!dailyReport}
                onChange={(e) => setDailyReportHourBeijing(Number(e.target.value))}
                className="w-24"
              >
                {HOURS.map((h) => (
                  <option key={h} value={h}>
                    {fmtHour(h)}
                  </option>
                ))}
              </Select>
            </div>
          </div>
        </div>
      </Panel>

      {/* 夜间免打扰 */}
      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <MoonStar aria-hidden className="h-4 w-4 text-accent" />
            <span>夜间免打扰（北京时间）</span>
          </span>
        }
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <Toggle
            checked={quietHoursEnabled}
            onChange={setQuietHoursEnabled}
            label="开启免打扰时段"
            hint="免打扰期间静默常规成交通知；高危风控告警、出入金校准与早报不受限制。"
          />
          <div className="flex shrink-0 items-center gap-2">
            <Select
              value={quietStartHourBeijing}
              disabled={!quietHoursEnabled}
              onChange={(e) => setQuietStartHourBeijing(Number(e.target.value))}
              className="w-24"
              aria-label="免打扰开始小时"
            >
              {HOURS.map((h) => (
                <option key={h} value={h}>
                  {fmtHour(h)}
                </option>
              ))}
            </Select>
            <span className="text-xs text-ink-lo">至</span>
            <Select
              value={quietEndHourBeijing}
              disabled={!quietHoursEnabled}
              onChange={(e) => setQuietEndHourBeijing(Number(e.target.value))}
              className="w-24"
              aria-label="免打扰结束小时"
            >
              {HOURS.map((h) => (
                <option key={h} value={h}>
                  {fmtHour(h)}
                </option>
              ))}
            </Select>
          </div>
        </div>
      </Panel>

      {/* 结果反馈与操作栏 */}
      {saveError && <ErrorNote>{saveError}</ErrorNote>}

      {saveMsg && (
        <div className="flex items-center gap-2 rounded-lg border border-up/40 bg-up/10 px-3 py-2 text-xs text-up">
          <CheckCircle2 aria-hidden className="h-4 w-4 shrink-0" />
          <span>{saveMsg}</span>
        </div>
      )}

      {testResult && (
        <div
          className={
            testResult.ok
              ? 'flex items-center gap-2 rounded-lg border border-up/40 bg-up/10 px-3 py-2 text-xs text-up'
              : 'flex items-center gap-2 rounded-lg border border-down/40 bg-down/10 px-3 py-2 text-xs text-down'
          }
        >
          {testResult.ok ? (
            <CheckCircle2 aria-hidden className="h-4 w-4 shrink-0" />
          ) : (
            <TriangleAlert aria-hidden className="h-4 w-4 shrink-0" />
          )}
          <span>{testResult.message}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2.5">
        <Button variant="primary" onClick={handleSave} busy={saving}>
          保存设置
        </Button>
        <Button variant="ghost" onClick={handleTest} busy={testing}>
          <Send aria-hidden className="h-3.5 w-3.5" />
          发送测试消息
        </Button>
      </div>

      {/* AI500 旁路事件排雷雷达（严格观察模式） */}
      <EventRadarCard />

      {/* 实时情报中枢（Intel Hub · AI 原生旁路数据源） */}
      <IntelHubCard />
    </div>
  );
}
