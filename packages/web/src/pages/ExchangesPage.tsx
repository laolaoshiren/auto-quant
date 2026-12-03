/**
 * 交易所与 API 凭证管理页（支持独立访问与嵌入系统设置页）。
 */
import { EXCHANGES } from '@aq/shared';
import { useDocumentTitle } from '../lib/hooks';
import { ExchangeAccountsSection } from '../components/settings/ExchangeAccountsSection';

function ExchangesStandalone() {
  useDocumentTitle('交易所');

  return (
    <div className="page-pad min-w-0 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2.5">
          <h1 className="text-xl font-semibold tracking-tight text-ink-strong">交易所与凭证</h1>
          <span className="text-xs text-ink-lo">
            支持 {EXCHANGES.map((entry) => entry.label).join(' / ')} · 实盘与测试网资产严格隔离汇总
          </span>
        </div>
      </div>
      <ExchangeAccountsSection />
    </div>
  );
}

export function ExchangesPage({ embedded = false }: { embedded?: boolean }) {
  return embedded ? <ExchangeAccountsSection /> : <ExchangesStandalone />;
}
