/**
 * 终端登录页：极夜炭黑 + 科技蓝终端风格，强调单人部署、实盘资金边界与首次启动凭据恢复。
 */
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Activity,
  ArrowRight,
  Check,
  Copy,
  Eye,
  EyeOff,
  Lock,
  ShieldCheck,
  Terminal,
  TriangleAlert,
  Wallet,
} from 'lucide-react';
import { Button, ErrorNote, Field, TextInput } from '../components/ui';
import { useApp } from '../lib/store';
import { useDocumentTitle } from '../lib/hooks';
import { tradingEnvironmentLabel } from '../lib/format';

const FIRST_RUN_HINT = 'docker logs autoquant | grep FIRST_RUN_CREDENTIALS';

export function LoginPage() {
  const login = useApp((s) => s.login);
  const health = useApp((s) => s.health);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const navigate = useNavigate();
  useDocumentTitle('登录');

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    },
    [],
  );

  const noAccountYet = health ? !health.hasOwner : false;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedUsername = username.trim();
    if (!trimmedUsername) {
      setError('请输入有效的管理员用户名。');
      return;
    }
    if (!password) {
      setError('请输入登录密码。');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await login(trimmedUsername, password);
      navigate('/', { replace: true });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const copyHint = () => {
    const clipboard = navigator.clipboard;
    if (!clipboard) return;
    void clipboard
      .writeText(FIRST_RUN_HINT)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopied(false);
        }, 1600);
      })
      .catch(() => {
        /* 剪贴板权限受限时保留屏幕可读命令 */
      });
  };

  return (
    <div className="aq-war-hero flex min-h-screen flex-col bg-base-950 lg:flex-row">
      {/* 左侧品牌与风控可信说明 */}
      <aside className="flex flex-col justify-between gap-6 border-b border-base-750 bg-base-900/95 px-6 py-7 sm:px-10 lg:w-[45%] lg:max-w-2xl lg:border-b-0 lg:border-r lg:px-12 lg:py-12">
        <div>
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-accent/40 bg-accent/15 text-accent">
              <Activity aria-hidden className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-xl font-bold tracking-tight text-ink-strong">AutoQuant</h1>
                <span className="rounded border border-accent/35 bg-accent/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent">
                  TERMINAL
                </span>
              </div>
              <p className="text-xs text-ink-lo">LLM 驱动的加密货币永续合约量化交易终端</p>
            </div>
          </div>

          <p className="mt-6 max-w-md text-base leading-relaxed text-ink-mid">
            7×24 自动运行：模型识别市场结构与信号，服务端硬风控逐笔约束杠杆、仓位与交易所侧止损，全部决策与账目流水完整落库可审计。
          </p>

          <div className="mt-7 space-y-3">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.14em] text-ink-lo">
              <span>运行原则与边界</span>
              <span className="h-px flex-1 bg-base-800" />
            </div>

            <ul className="space-y-2.5">
              <TrustRow
                icon={<Wallet aria-hidden className="h-4 w-4 text-accent" />}
                title="实盘与模拟严格隔离"
                text="实盘模式直接向交易所发送真实订单；纯模拟盘无需 API 密钥，随时可验证策略逻辑。"
              />
              <TrustRow
                icon={<ShieldCheck aria-hidden className="h-4 w-4 text-up" />}
                title="硬风控不可绕过"
                text="杠杆上限、仓位占比、强制止损与熔断阈值全部在服务端强制执行，越界提案自动拦截记录。"
              />
            </ul>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-base-800 pt-4 text-xs text-ink-faint">
          <span>Apache-2.0 开源</span>
          <span aria-hidden>·</span>
          <span>单人私有部署</span>
          <span aria-hidden>·</span>
          <span className="inline-flex items-center gap-1 text-ink-lo">
            <Terminal aria-hidden className="h-3.5 w-3.5 text-accent" />
            首次启动生成唯一管理员凭据
          </span>
        </div>
      </aside>

      {/* 右侧终端登录面板 */}
      <main className="flex flex-1 items-center justify-center px-4 py-8 pb-[calc(2rem+env(safe-area-inset-bottom))] sm:px-8 sm:py-10">
        <div className="w-full max-w-md rounded-xl border border-base-700 bg-base-900 p-5 shadow-overlay sm:p-7">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-xl font-semibold tracking-tight text-ink-strong">登录控制台</h2>
              <p className="mt-1 text-xs text-ink-lo">
                私有单实例控制台不开放外部注册，请使用管理员账户登录。
              </p>
            </div>
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-base-700 bg-base-850 text-accent">
              <Lock aria-hidden className="h-4 w-4" />
            </span>
          </div>

          <form onSubmit={submit} className="mt-5 space-y-3.5">
            {noAccountYet && (
              <div
                role="status"
                className="rounded-lg border border-warn/50 bg-warn/10 px-3.5 py-3 text-xs leading-relaxed text-ink-mid"
              >
                <span className="flex items-center gap-1.5 font-semibold text-warn">
                  <TriangleAlert aria-hidden className="h-3.5 w-3.5 shrink-0" />
                  该实例尚未检测到管理员账户
                </span>
                <p className="mt-1 text-ink-lo">
                  首次启动时会自动打印初始凭据，可通过以下服务日志命令找回：
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <code className="num min-w-0 flex-1 select-all break-all rounded border border-base-750 bg-base-950 px-2.5 py-1.5 text-xs text-ink-hi">
                    {FIRST_RUN_HINT}
                  </code>
                  <Button small variant="ghost" onClick={copyHint} title="复制命令">
                    {copied ? <Check aria-hidden className="h-3.5 w-3.5 text-up" /> : <Copy aria-hidden className="h-3.5 w-3.5" />}
                    {copied ? '已复制' : '复制'}
                  </Button>
                </div>
              </div>
            )}

            <Field label="用户名">
              <TextInput
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                autoFocus
                placeholder="请输入管理员用户名"
                className="[[data-skin='light']_&]:border-base-600 [[data-skin='light']_&]:bg-base-900"
                required
              />
            </Field>

            <Field label="密码">
              <div className="relative">
                <TextInput
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  placeholder="请输入登录密码"
                  className="pr-10 [[data-skin='light']_&]:border-base-600 [[data-skin='light']_&]:bg-base-900"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? '隐藏密码' : '显示密码'}
                  className="absolute right-1.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded text-ink-faint transition hover:text-ink-hi"
                >
                  {showPassword ? <EyeOff aria-hidden className="h-3.5 w-3.5" /> : <Eye aria-hidden className="h-3.5 w-3.5" />}
                </button>
              </div>
            </Field>

            {error && <ErrorNote>{error}</ErrorNote>}

            <Button type="submit" variant="primary" block busy={busy} className="mt-1">
              <span>{busy ? '正在验证身份…' : '进入终端'}</span>
              {!busy && <ArrowRight aria-hidden className="h-4 w-4" />}
            </Button>

            <p className="text-xs leading-relaxed text-ink-faint">
              忘记密码？可通过服务端首次启动日志命令{' '}
              <code className="num select-all break-all text-ink-lo">{FIRST_RUN_HINT}</code>{' '}
              找回初始凭据，登录后可在「操作员账户」内修改。
            </p>
          </form>

          {/* 底部实例运行状态栏 */}
          <div className="mt-5 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-base-800 pt-3.5 text-xs text-ink-faint">
            {health ? (
              <>
                <span className="inline-flex items-center gap-1.5 font-medium text-ink-mid">
                  <span className="h-1.5 w-1.5 rounded-full bg-up" />
                  <span className="num">{tradingEnvironmentLabel(health.environment)}</span>
                </span>
                <span aria-hidden>·</span>
                <span className="num">版本 {health.version}</span>
                <span aria-hidden>·</span>
                <span className="num">已运行 {Math.floor(health.uptimeSeconds / 60)} 分</span>
                {health.tradingDisabled && (
                  <>
                    <span aria-hidden>·</span>
                    <span className="font-semibold text-down">全局交易已禁用</span>
                  </>
                )}
              </>
            ) : (
              <span className="text-warn">暂时无法连接后端服务 — 请确认服务进程正在运行。</span>
            )}
          </div>

          {health?.tradingDisabled && (
            <p className="mt-2 flex items-start gap-1.5 rounded-md border border-down/40 bg-down/10 px-2.5 py-2 text-xs text-down">
              <TriangleAlert aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              服务端设置了 GLOBAL_TRADING_DISABLED：登录与查看不受影响，但任何启动交易请求都会被拦截。
            </p>
          )}
        </div>
      </main>
    </div>
  );
}

function TrustRow({ icon, title, text }: { icon: React.ReactNode; title: string; text: string }) {
  return (
    <li className="flex gap-3 rounded-lg border border-base-750 bg-base-850/60 p-3">
      <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-base-700 bg-base-900">
        {icon}
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-semibold text-ink-strong">{title}</span>
        <span className="mt-0.5 block text-xs leading-relaxed text-ink-lo">{text}</span>
      </span>
    </li>
  );
}
