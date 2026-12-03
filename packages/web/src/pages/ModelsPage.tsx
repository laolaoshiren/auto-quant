/**
 * AI 模型配置页（支持独立访问与嵌入系统设置页）。
 */
import { Link } from 'react-router-dom';
import { useApp } from '../lib/store';
import { useDocumentTitle } from '../lib/hooks';
import { Badge } from '../components/ui';
import { AiModelsSection } from '../components/settings/AiModelsSection';

function ModelsContent({ showSummaryStrip }: { showSummaryStrip: boolean }) {
  const system = useApp((s) => s.system);

  return (
    <div className="space-y-3">
      {showSummaryStrip && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-base-750 bg-base-900 px-3.5 py-2.5 text-xs leading-relaxed text-ink-lo">
          <span>
            <span className="font-semibold text-ink-hi">使用指引：</span>
            添加模型 → 点击「测试」确认密钥 / 端点 / 模型 ID 联通 → 在「固定策略」机器人中选用（智能托管模式默认使用系统预设网关，无需额外配置）。
            {system ? ` 当前环境：${system.environmentLabel}。` : ''}
          </span>
          <Link to="/faq" className="shrink-0 font-medium text-accent hover:underline">
            查看常见问题
          </Link>
        </div>
      )}

      {system?.tradingDisabled && (
        <div className="rounded-md border border-down/50 bg-down/10 px-3 py-2 text-sm text-down" role="alert">
          全局交易已被禁用：模型仍会被调用并给出决策，但所有开仓都会被拦截。
        </div>
      )}

      <AiModelsSection />
    </div>
  );
}

function ModelsStandalone() {
  useDocumentTitle('AI 模型');
  const system = useApp((s) => s.system);

  return (
    <div className="page-pad space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h1 className="truncate text-xl font-semibold tracking-tight text-ink-strong">AI 模型</h1>
        {system && (
          <Badge tone={system.dryRun ? 'accent' : 'warn'}>{system.dryRun ? '模拟环境' : '可实盘'}</Badge>
        )}
      </div>
      <ModelsContent showSummaryStrip />
    </div>
  );
}

export function ModelsPage({ embedded = false }: { embedded?: boolean }) {
  return embedded ? <ModelsContent showSummaryStrip /> : <ModelsStandalone />;
}
