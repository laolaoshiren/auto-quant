/**
 * 操作员账户页（支持独立访问与嵌入系统设置页）。
 */
import { useDocumentTitle } from '../lib/hooks';
import { SectionHeading } from '../components/Badges';
import { AccountSection } from '../components/settings/AccountSection';

function AccountStandalone() {
  useDocumentTitle('操作员账户');

  return (
    <div className="page-pad min-w-0 space-y-3">
      <SectionHeading
        title="操作员账户"
        sub="修改用户名或密码需要验证当前密码；修改后服务端会重新签发会话令牌。"
      />
      <AccountSection />
    </div>
  );
}

export function AccountPage({ embedded = false }: { embedded?: boolean }) {
  return embedded ? <AccountSection /> : <AccountStandalone />;
}
