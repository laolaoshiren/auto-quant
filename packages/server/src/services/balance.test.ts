/**
 * `BalanceService` 交易所分派回归测试（2026-11-23 P0 凭据外泄修复）。
 *
 * ## 为什么这个测试存在
 *
 * 原先 `BalanceService.clientFor()` 不检查 `row.exchange`，始终拿凭据构造 `BinanceRest`
 * 并发往 Binance：每次列表轮询或新建 Gate 机器人都会把 Gate 的明文 API Key 与签名发给
 * 第三方交易所 Binance，同时让新建 Gate 机器人的初始权益恒为 0。
 *
 * 本测试通过拦截全局 `fetch` 断言：读取 Gate 账户余额时**只会**请求 Gate 域名，
 * 绝不会发出任何指向 Binance 的 HTTP 请求。
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { Vault } from '../crypto/vault.js';
import { clearBinanceIpBanCooldown } from '../binance/rest.js';
import { closeDb, initDb } from '../db/index.js';
import { exchanges } from '../store/repositories.js';
import { BalanceService } from './balance.js';

let workDir: string;
let vault: Vault;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-balance-dispatch-'));
  initDb(path.join(workDir, 'test.sqlite'));
  vault = new Vault(randomBytes(32));
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

test('★★★ 读取 Gate 账户余额走 GateRest，绝不把 Gate 凭据发往 Binance', async () => {
  const gateAcc = exchanges.create({
    exchange: 'gate',
    label: 'Gate 测试网',
    apiKey: 'gate-key-should-never-hit-binance',
    apiSecretEnc: vault.encrypt('gate-secret-123'),
    testnet: true,
    canTrade: true,
  });

  const requestedUrls: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(url);
    return new Response(
      JSON.stringify({ total: '776.25', unrealised_pnl: '6.25', available: '700.00', margin: '76.25' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const svc = new BalanceService(vault);
    const result = await svc.get(gateAcc.id);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.balance.equity, 776.25);
      assert.equal(result.balance.walletBalance, 770);
      assert.equal(result.balance.asset, 'USDT');
    }
    assert.ok(requestedUrls.length > 0, '应当实际发起了 Gate 请求');
    assert.ok(
      requestedUrls.every((u) => !/binance/i.test(u) && /gate/i.test(u)),
      `Gate 凭据绝不可发往 Binance，实际请求：${requestedUrls.join(', ')}`,
    );

    const wallet = await svc.walletBalanceOf(gateAcc.id);
    assert.equal(wallet, 770, '新建 Gate 机器人应能正确读到初始钱包余额');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('★★★ P2 #17：并发 invalidate / invalidateAll 阻止在途旧读取回写缓存，且同长度密钥轮换会重建客户端', async () => {
  const acc = exchanges.create({
    exchange: 'gate',
    label: 'Gate 轮换测试',
    apiKey: 'same-gate-key',
    apiSecretEnc: vault.encrypt('gate-secret-111'),
    testnet: true,
    canTrade: true,
  });

  const origFetch = globalThis.fetch;
  let releaseFirstRead!: () => void;
  const firstReadGate = new Promise<void>((resolve) => {
    releaseFirstRead = resolve;
  });
  let fetchCount = 0;
  const seenSigns: string[] = [];

  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    fetchCount += 1;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const sign = headers['SIGN'] ?? headers['sign'] ?? '';
    if (sign) seenSigns.push(sign);
    if (fetchCount === 1) {
      await firstReadGate;
      return new Response(
        JSON.stringify({ total: '100.00', unrealised_pnl: '0', available: '100.00', margin: '0' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({ total: String(fetchCount * 100), unrealised_pnl: '0', available: '100.00', margin: '0' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const svc = new BalanceService(vault, 60_000);

    // 1) 在途 read() 尚未完成时 invalidate(acc.id)，旧结果不得污染后续缓存
    const inflight = svc.get(acc.id);
    await Promise.resolve();
    svc.invalidate(acc.id);
    releaseFirstRead();
    const stale = await inflight;
    assert.equal(stale.ok, true);

    const freshAfterInvalidate = await svc.get(acc.id);
    assert.equal(freshAfterInvalidate.ok, true);
    if (freshAfterInvalidate.ok) {
      assert.equal(freshAfterInvalidate.cached, false, '★ 在途期间发生 invalidate，后续 get() 不得命中过期缓存');
      assert.equal(freshAfterInvalidate.balance.equity, 200);
    }

    // 2) invalidateAll() 在途同样阻止回写缓存
    let releaseSecondRead!: () => void;
    const secondReadGate = new Promise<void>((resolve) => {
      releaseSecondRead = resolve;
    });
    const origMock = globalThis.fetch;
    let interceptThird = true;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (interceptThird) {
        interceptThird = false;
        await secondReadGate;
      }
      return origMock(input, init);
    }) as typeof fetch;

    const inflightAll = svc.get(acc.id, { force: true });
    await Promise.resolve();
    svc.invalidateAll();
    releaseSecondRead();
    await inflightAll;

    const freshAfterAll = await svc.get(acc.id);
    assert.equal(freshAfterAll.ok, true);
    if (freshAfterAll.ok) {
      assert.equal(freshAfterAll.cached, false, '★ 在途期间发生 invalidateAll，后续 get() 不得命中过期缓存');
    }

    // 3) 不调用 invalidate 时，更换为**相同长度**的新密钥（仅靠 SHA-256 指纹也能检测并重建客户端）
    exchanges.update(acc.id, { apiSecretEnc: vault.encrypt('gate-secret-222') });
    const afterRotate = await svc.get(acc.id, { force: true });
    assert.equal(afterRotate.ok, true);
    assert.ok(seenSigns.length >= 4);
    assert.notEqual(seenSigns[seenSigns.length - 1], seenSigns[0], '★ 同长度不同 apiSecret 必须触发重建并改变签名');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('★★★ 币安返回 HTTP 418 超长 Retry-After 时 BalanceService.getAll 必须毫秒级快速失败，不拖死新建弹窗', async () => {
  const binanceAcc = exchanges.create({
    exchange: 'binance',
    label: 'Binance 限流测试',
    apiKey: 'binance-key-418',
    apiSecretEnc: vault.encrypt('binance-secret-418'),
    testnet: false,
    canTrade: true,
  });

  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  clearBinanceIpBanCooldown();
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response(
      JSON.stringify({ code: -1003, msg: 'Way too much request weight used; IP banned until 9999999999999' }),
      { status: 418, headers: { 'Content-Type': 'application/json', 'retry-after': '1778' } },
    );
  }) as typeof fetch;

  try {
    const svc = new BalanceService(vault);
    const t0 = Date.now();
    const res = await svc.get(binanceAcc.id, { force: true });
    const elapsed = Date.now() - t0;
    assert.equal(res.ok, false, '418 封禁时应返回 balanceError 而非抛异常');
    assert.ok(elapsed < 1_000, `不得阻塞等待 1778s，实际耗时 ${elapsed}ms`);
    assert.equal(fetchCalls, 1, '收到 418 后不得重发，避免封禁升级');
  } finally {
    clearBinanceIpBanCooldown();
    globalThis.fetch = origFetch;
  }
});
