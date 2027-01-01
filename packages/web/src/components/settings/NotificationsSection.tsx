/**
 * Telegram 主动通知中心设置面板（`packages/web/src/components/settings/NotificationsSection.tsx`）
 *
 * - Bot Token 后端经 Vault AES-256-GCM 加密落库，前端永不回显明文；
 * - 支持未保存前先点「发送测试消息」验证连通性与权限；
 * - 独立控制 4 类推送事件与北京时间夜间免打扰（高危风控与资金变动强制穿透）。
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  BellRing,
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
import { api, type TraderRow } from '../../lib/api';
import { fmtTime } from '../../lib/format';
import { MODE_LABEL } from '../../lib/glossary';
import { TelegramSwitch } from '../TelegramSwitch';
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
  const [traders, setTraders] = useState<TraderRow[]>([]);
  const [tgBusyIds, setTgBusyIds] = useState<ReadonlySet<number>>(() => new Set());

  // 表单状态
  const [enabled, setEnabled] = useState(false);
  const [botToken, setBotToken] = useState('');
  const [clearBotToken, setClearBotToken] = useState(false);
  const [chatId, setChatId] = useState('');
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
    Promise.all([
      api.telegramSettings(ac.signal),
      api.traders(ac.signal).catch(() => [] as TraderRow[]),
    ])
      .then(([data, traderList]) => {
        applyServerState(data);
        setTraders(traderList);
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

  const toggleTraderTelegram = async (trader: TraderRow, nextEnabled: boolean) => {
    if (tgBusyIds.has(trader.id)) return;
    setSaveError(null);
    setTgBusyIds((prev) => new Set(prev).add(trader.id));
    setTraders((prev) =>
      prev.map((row) => (row.id === trader.id ? { ...row, telegramEnabled: nextEnabled } : row)),
    );
    try {
      await api.updateTrader(trader.id, { telegramEnabled: nextEnabled });
    } catch (err) {
      setTraders((prev) =>
        prev.map((row) => (row.id === trader.id ? { ...row, telegramEnabled: !nextEnabled } : row)),
      );
      setSaveError(`更新「${trader.name}」Telegram 开关失败：${(err as Error).message}`);
    } finally {
      setTgBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(trader.id);
        return next;
      });
    }
  };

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
        liveOnly: false,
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
  const enabledTradersCount = traders.filter((t) => t.telegramEnabled === true).length;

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
            {serverState?.enabled && (
              <Badge tone={enabledTradersCount > 0 ? 'accent' : 'muted'}>
                已接入 {enabledTradersCount}/{traders.length} 台
              </Badge>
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
              3）点开机器人发一次 <code className="text-ink-hi">/start</code> 并保存启用，然后在下方或「机器人列表 / 详情页」打开想接收通知的机器人 TG 开关（发 <code className="text-ink-hi">/notify</code> 也可在 Telegram 内随时管理订阅）。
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

      {/* 按机器人按需订阅管理 */}
      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <BellRing aria-hidden className="h-4 w-4 text-accent" />
            <span>按机器人按需响应（已开启 {enabledTradersCount} / {traders.length} 台）</span>
          </span>
        }
        actions={
          <Link to="/traders" className="text-xs font-medium text-accent hover:underline">
            前往机器人列表管理 →
          </Link>
        }
      >
        <div className="space-y-3">
          <p className="text-xs leading-relaxed text-ink-lo">
            已升级为<strong className="font-medium text-ink-hi">按需订阅模式</strong>：只有打开 TG 开关的机器人才会推送成交通知、整点播报、风控告警与早报，且 Telegram 菜单内的总览、持仓、赛马与启停只响应已开启开关的机器人；未开启的一律静默防刷屏。列表页与详情页均提供快捷开关，修改立即生效。
          </p>
          {traders.length === 0 ? (
            <div className="rounded-lg border border-base-800 bg-base-850/40 px-3 py-2.5 text-xs text-ink-faint">
              暂无机器人，请先在「机器人」页面创建。
            </div>
          ) : (
            <div className="divide-y divide-base-800/80 rounded-lg border border-base-800 bg-base-850/35">
              {traders.map((trader) => {
                const on = trader.telegramEnabled === true;
                return (
                  <div
                    key={trader.id}
                    className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Link
                        to={`/traders/${trader.id}`}
                        className="truncate font-medium text-ink-hi hover:text-accent"
                      >
                        {trader.name}
                      </Link>
                      <Badge tone={trader.dryRun === false ? 'warn' : 'muted'}>
                        {trader.dryRun === false ? '实盘' : '模拟'}
                      </Badge>
                      <span className="hidden text-[11px] text-ink-faint sm:inline">
                        {MODE_LABEL[trader.mode]}
                      </span>
                    </div>
                    <TelegramSwitch
                      checked={on}
                      busy={tgBusyIds.has(trader.id)}
                      traderName={trader.name}
                      onChange={(next) => void toggleTraderTelegram(trader, next)}
                    />
                  </div>
                );
              })}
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
          <Toggle
            checked={fills}
            onChange={setFills}
            label="开平仓成交 / 整点播报 / 组合调仓通知"
            hint="对已开启 TG 开关的机器人推送方向、杠杆、入场价、止损止盈位、平仓净盈亏、动量狙击整点播报与组合调仓汇总。"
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
