/**
 * 404 页面 —— 保持简洁克制的终端样式，直接提供回到总览与机器人的出口。
 */
import { Link } from 'react-router-dom';
import { Bot, Home, Search } from 'lucide-react';
import { useDocumentTitle } from '../lib/hooks';

export function NotFoundPage() {
  useDocumentTitle('页面不存在');

  return (
    <div className="page-pad flex min-h-[65vh] items-center justify-center">
      <div className="w-full max-w-lg rounded-xl border border-base-700 bg-base-900 p-6 shadow-panel">
        <div className="flex items-center gap-3">
          <span className="num rounded-md border border-accent/40 bg-accent/15 px-2.5 py-1 text-xl font-bold leading-none text-accent">
            404
          </span>
          <div>
            <h1 className="text-lg font-semibold text-ink-strong">这个地址不存在</h1>
            <p className="text-xs text-ink-lo">路径无效或页面已迁移</p>
          </div>
        </div>

        <p className="mt-4 text-sm leading-relaxed text-ink-mid">
          控制台里没有对应此 URL 的页面。可能是旧书签过期或地址拼写有误 —— 你的机器人与账户数据没有任何影响。
        </p>

        <div className="mt-5 flex flex-wrap items-center gap-2">
          <Link to="/" className="btn btn-primary btn-xs">
            <Home aria-hidden className="h-3.5 w-3.5" />
            返回总览
          </Link>
          <Link to="/traders" className="btn btn-ghost btn-xs">
            <Bot aria-hidden className="h-3.5 w-3.5" />
            打开机器人列表
          </Link>
        </div>

        <p className="mt-4 flex flex-wrap items-center gap-1.5 border-t border-base-800 pt-3 text-xs text-ink-faint">
          <Search aria-hidden className="h-3.5 w-3.5" />
          <span>也可以按</span>
          <kbd className="num rounded border border-base-700 bg-base-850 px-1.5 py-0.5 text-[11px] text-ink-lo">
            ⌘K
          </kbd>
          <span>通过快捷命令面板直接跳转到任意页面</span>
        </p>
      </div>
    </div>
  );
}
