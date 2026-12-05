/**
 * 交易所凭证表单载荷：编辑 Gate 测试网凭证绝不能被 `envTestnet` 静默覆写。
 *
 * 背景：币安有进程级 `BINANCE_ENV`（生产服务器上 `envTestnet = false`），
 * 而 Gate 没有进程级开关，每个账户自己携带 `testnet`。
 * 此前编辑提交时把 `testnet` 写成 `envTestnet`，会导致生产服务器上编辑一把
 * Gate 测试网凭证（哪怕只改备注名）就把它悄悄切成 Gate 正式网（真实资金）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  buildExchangeAccountCreatePayload,
  buildExchangeAccountUpdatePayload,
  resolveDraftTestnet,
  type AccountDraft,
} from './exchangeAccountDraft';
import { checksPassed } from './ExchangeAccountCard';

test('★★★ 编辑 Gate 测试网凭证在生产环境（envTestnet=false）下绝不被覆写为正式网', () => {
  const draft: AccountDraft = {
    exchange: 'gate',
    label: 'Gate 测试网-改名',
    apiKey: '',
    apiSecret: '',
    testnet: true,
    canTrade: true,
  };

  assert.equal(resolveDraftTestnet('gate', true, false, true), true, 'Gate 测试网必须保持 testnet=true');
  const patch = buildExchangeAccountUpdatePayload(draft, false);
  assert.equal(patch.testnet, true, '★ PATCH 载荷必须保留 Gate 测试网标记，绝不被 envTestnet=false 覆写');
  assert.equal(patch.apiKey, undefined, '留空 apiKey 不得覆写已存 Key');
  assert.equal('apiSecret' in patch, false, '留空 apiSecret 不得覆写已存 Secret');
});

test('★★★ 编辑 Gate 正式网凭证在本地模拟环境（envTestnet=true）下也不被覆写为测试网', () => {
  const draft: AccountDraft = {
    exchange: 'gate',
    label: 'Gate 主网子账号',
    apiKey: '  new-key  ',
    apiSecret: 'new-secret',
    testnet: false,
    canTrade: true,
  };

  assert.equal(resolveDraftTestnet('gate', false, true, true), false);
  const patch = buildExchangeAccountUpdatePayload(draft, true);
  assert.equal(patch.testnet, false, '★ Gate 正式网必须保持 testnet=false');
  assert.equal(patch.apiKey, 'new-key', '填写新 Key 时做 trim');
  assert.equal(patch.apiSecret, 'new-secret');
});

test('★★★ P0-1 币安新建用 envTestnet 作默认；编辑已有币安凭证必须保留 draft.testnet 与 draft.canTrade', () => {
  const binanceTestnetReadonly: AccountDraft = {
    exchange: 'binance',
    label: '币安只读测试网',
    apiKey: 'k1',
    apiSecret: 's1',
    testnet: true,
    canTrade: false,
  };

  // 新建态：币安跟随 envTestnet
  assert.equal(resolveDraftTestnet('binance', true, false, false), false, '生产环境新建币安默认正式网');
  assert.equal(resolveDraftTestnet('binance', false, true, false), true, '本地 Demo 环境新建币安默认测试网');
  assert.equal(buildExchangeAccountCreatePayload(binanceTestnetReadonly, false).testnet, false);

  // 编辑态：绝不能被 envTestnet 覆写，也绝不能硬编码 canTrade: true
  assert.equal(resolveDraftTestnet('binance', true, false, true), true, '★ 编辑已有币安测试网在生产环境仍保持 testnet=true');
  assert.equal(resolveDraftTestnet('binance', false, true, true), false, '★ 编辑已有币安正式网在 Demo 环境仍保持 testnet=false');
  const patch = buildExchangeAccountUpdatePayload(binanceTestnetReadonly, false);
  assert.equal(patch.testnet, true, '★ PATCH 必须保留币安原有 testnet');
  assert.equal(patch.canTrade, false, '★ PATCH 必须保留只读凭证 canTrade=false，绝不静默提权为 true');
});

test('★★★ P0-2 checksPassed：空检查列表或存在 error 时绝不返回通过', () => {
  assert.equal(checksPassed([]), false, '空 checks（常见于接口报错兜底）绝不能判定为通过');
  assert.equal(checksPassed([], '网络超时'), false);
  assert.equal(
    checksPassed([{ name: 'auth', ok: true, detail: 'ok', blocking: true }], '连接中断'),
    false,
    '存在顶层 error 时绝不能判定为通过',
  );
  assert.equal(
    checksPassed([{ name: 'auth', ok: false, detail: '401', blocking: true }], null),
    false,
    '存在阻断失败项不能通过',
  );
  assert.equal(
    checksPassed([
      { name: 'auth', ok: true, detail: 'ok', blocking: true },
      { name: 'withdraw', ok: false, detail: 'warn', blocking: false, severity: 'warn' },
    ]),
    true,
    '非空且无阻断失败项且无 error 时通过',
  );
});

test('★★ ExchangeAccountsSection 必须统一通过共享草稿构建函数生成载荷', () => {
  const src = readFileSync(new URL('./ExchangeAccountsSection.tsx', import.meta.url), 'utf8');
  assert.ok(/resolveDraftTestnet\(/.test(src), '必须使用 resolveDraftTestnet 计算 draftTestnet');
  assert.ok(/buildExchangeAccountCreatePayload\(/.test(src), '创建/测试必须走 buildExchangeAccountCreatePayload');
  assert.ok(/buildExchangeAccountUpdatePayload\(/.test(src), '编辑提交必须走 buildExchangeAccountUpdatePayload');
});
