/**
 * 交易环境码中文标签守卫：确保登录页与账户页绝不把环境机器码（如 `DEMO` / `legacy-testnet`）直接露给用户。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { TRADING_ENVIRONMENT_LABELS, tradingEnvironmentLabel } from './format.js';

const SERVER_SRC = new URL('../../../server/src/', import.meta.url);

function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
}

function unionMembers(src: string, typeName: string): string[] {
  const start = src.indexOf(`export type ${typeName}`);
  assert.notEqual(start, -1, `★ 找不到服务端的 \`export type ${typeName}\` —— 判据失效了`);
  const eq = src.indexOf('=', start);
  const end = src.indexOf(';', eq);
  const body = src.slice(eq + 1, end);
  return [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

test('★★★ 交易环境的每一个取值都有中文标签，且 legacy-testnet 不再露码', () => {
  const environments = unionMembers(
    codeOnly(readFileSync(new URL('binance/endpoints.ts', SERVER_SRC), 'utf8')),
    'BinanceEnvironment',
  );
  assert.ok(
    environments.length >= 3,
    `★ 只抽到 ${environments.length} 个环境取值（${environments.join('/')}）—— 抽取逻辑失效，断言会恒真`,
  );

  for (const environment of environments) {
    const label = TRADING_ENVIRONMENT_LABELS[environment];
    assert.ok(
      typeof label === 'string' && label.length > 0,
      `★★★ 环境 '${environment}' 没有中文标签 —— 界面会渲染裸机器码`,
    );
    assert.notEqual(label, environment, `★★★ '${environment}' 的标签与机器码相同`);
    assert.equal(tradingEnvironmentLabel(environment), label);
  }
  assert.equal(tradingEnvironmentLabel('__probe__'), '__probe__', '★ 探针：未知环境必须回落原码');
  assert.equal(tradingEnvironmentLabel(null), '—', '空值仍然是破折号，不是原码也不是 undefined');
});

test('★★ 登录页与账户页不许再渲染环境机器码', () => {
  const login = codeOnly(readFileSync(new URL('../pages/LoginPage.tsx', import.meta.url), 'utf8'));
  assert.ok(
    !/health\.environment\.toUpperCase\(\)/.test(login),
    '★★ 登录页又把环境码大写直出了（`DEMO` / `PRODUCTION`）—— 改用 tradingEnvironmentLabel',
  );
  assert.ok(
    login.includes('tradingEnvironmentLabel(health.environment)'),
    '★★ 登录页必须走 tradingEnvironmentLabel',
  );

  const account = codeOnly(
    readFileSync(new URL('../components/settings/AccountSection.tsx', import.meta.url), 'utf8'),
  );
  assert.ok(
    account.includes('tradingEnvironmentLabel(system.environment)'),
    '★★ 账户页的运行环境兜底支必须过 tradingEnvironmentLabel（否则落回原码）',
  );

  assert.ok(
    /health\.environment\.toUpperCase\(\)/.test('{health.environment.toUpperCase()}'),
    '★ 探针：正则必须能匹配直出形态（否则上面第一条恒真）',
  );
});
