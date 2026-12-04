import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';

import { preserveWsBigIds, ResilientStream } from './ws.js';

function startTestWsServer(opts: { sendPingOnConnect: boolean }): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0 });
    wss.on('connection', (ws) => {
      if (opts.sendPingOnConnect) {
        ws.ping();
      }
    });
    wss.on('listening', () => {
      const addr = wss.address();
      assert.ok(addr && typeof addr === 'object');
      resolve({
        url: `ws://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((res) => {
            for (const client of wss.clients) client.terminate();
            wss.close(() => res());
          }),
      });
    });
  });
}

function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('waitFor timed out'));
      }
    }, 15);
  });
}

test('★ user-data idleSilenceExpected=true 且近期收到 WS ping 时，静默刷新走 idle-refresh 而不报错/不退避', async () => {
  const srv = await startTestWsServer({ sendPingOnConnect: true });
  const openReasons: string[] = [];
  const stream = new ResilientStream({
    name: 'user-data-test',
    url: () => srv.url,
    stalenessWindowMs: 120,
    idleSilenceExpected: true,
    watchdogIntervalMs: 30,
    onOpen: (reason) => {
      openReasons.push(reason);
    },
  });

  try {
    await stream.start();
    await waitFor(() => openReasons.length >= 2);
    assert.equal(openReasons[0], 'startup');
    assert.equal(openReasons[1], 'idle-refresh');
  } finally {
    await stream.stop();
    await srv.close();
  }
});

test('★ user-data idleSilenceExpected=true 但完全无 WS ping 心跳时，仍作为静默僵尸触发 watchdog-open-silent', async () => {
  const srv = await startTestWsServer({ sendPingOnConnect: false });
  const openReasons: string[] = [];
  const stream = new ResilientStream({
    name: 'user-data-zombie-test',
    url: () => srv.url,
    stalenessWindowMs: 120,
    idleSilenceExpected: true,
    watchdogIntervalMs: 30,
    onOpen: (reason) => {
      openReasons.push(reason);
    },
  });

  try {
    await stream.start();
    await waitFor(() => openReasons.length >= 2);
    assert.equal(openReasons[0], 'startup');
    assert.equal(openReasons[1], 'watchdog-open-silent');
  } finally {
    await stream.stop();
    await srv.close();
  }
});

test('★ 默认行情流（idleSilenceExpected 未开）即使收到 WS ping，无业务帧仍触发 watchdog-open-silent', async () => {
  const srv = await startTestWsServer({ sendPingOnConnect: true });
  const openReasons: string[] = [];
  const stream = new ResilientStream({
    name: 'market-data-test',
    url: () => srv.url,
    stalenessWindowMs: 120,
    watchdogIntervalMs: 30,
    onOpen: (reason) => {
      openReasons.push(reason);
    },
  });

  try {
    await stream.start();
    await waitFor(() => openReasons.length >= 2);
    assert.equal(openReasons[0], 'startup');
    assert.equal(openReasons[1], 'watchdog-open-silent');
  } finally {
    await stream.stop();
    await srv.close();
  }
});

test('★★★ #154 P1 #15 & P2 #14：preserveWsBigIds 保真 19 位 o.i / o.t 大整数单号与成交号', () => {
  const frame = '{"e":"ORDER_TRADE_UPDATE","E":1700000000123,"o":{"s":"BTCUSDT","i":8389766285736312345,"t":9123456789012345678,"q":"0.01"}}';
  const parsed = JSON.parse(preserveWsBigIds(frame)) as { E: number; o: { i: string; t: string } };
  assert.equal(parsed.o.i, '8389766285736312345', 'o.i 19 位精度不得丢失');
  assert.equal(parsed.o.t, '9123456789012345678', 'o.t 19 位精度不得丢失');
  assert.equal(parsed.E, 1700000000123, '时间戳保留 number');
});

test('★★★ #154 P1 #15：主动 ping 在无 pong 响应超时后立即重连（避免半开死等 55m）', async () => {
  /* 用原始 TCP Server 完成 WS 握手但不回复任何 pong，真实模拟半开静默断连。 */
  const sockets = new Set<net.Socket>();
  const { createHash } = await import('node:crypto');
  const tcp = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.once('data', (chunk) => {
      const req = chunk.toString();
      const key = /Sec-WebSocket-Key:\s*(.+)\r\n/i.exec(req)?.[1]?.trim() ?? '';
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
  });
  await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve));
  const addr = tcp.address();
  assert.ok(addr && typeof addr === 'object');

  const openReasons: string[] = [];
  const stream = new ResilientStream({
    name: 'half-open-test',
    url: () => `ws://127.0.0.1:${addr.port}`,
    stalenessWindowMs: 55 * 60_000,
    idleSilenceExpected: true,
    watchdogIntervalMs: 20,
    heartbeatIntervalMs: 30,
    heartbeatTimeoutMs: 40,
    onOpen: (reason) => {
      openReasons.push(reason);
    },
  });

  try {
    await stream.start();
    await waitFor(() => openReasons.includes('heartbeat-timeout'));
    assert.equal(openReasons[0], 'startup');
    assert.ok(openReasons.includes('heartbeat-timeout'), '未收到 pong 必须以 heartbeat-timeout 快速重连');
  } finally {
    await stream.stop();
    for (const s of sockets) s.destroy();
    await new Promise<void>((res) => tcp.close(() => res()));
  }
});

test('★★★ #154 P2 #14：早夭/闪断 code=1000 走退避重连而非零延时死循环，stop 可干脆终止 CONNECTING socket', async () => {
  /* 1) 对端刚连接就回 1000：在短时间内不得出现几十次无退避重连，且能正常 stop。 */
  const wss = new WebSocketServer({ port: 0 });
  let connectionCount = 0;
  wss.on('connection', (ws) => {
    connectionCount += 1;
    ws.close(1000, 'bye');
  });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  assert.ok(addr && typeof addr === 'object');

  const states: string[] = [];
  const flapStream = new ResilientStream({
    name: 'flap-1000-test',
    url: () => `ws://127.0.0.1:${addr.port}`,
    onStateChange: (s) => states.push(s),
  });

  try {
    await flapStream.start();
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(states.includes('reconnecting'), '早夭 code=1000 必须进入退避重连状态');
    assert.ok(connectionCount <= 5, `早夭 1000 须走退避，150ms 内连接数不应爆炸（实际 ${connectionCount}）`);
  } finally {
    await flapStream.stop();
    await new Promise<void>((res) => wss.close(() => res()));
  }

  /* 2) CONNECTING 状态卡在握手期时 stop() 必须直接 terminate 并快速返回。 */
  const pendingSockets = new Set<net.Socket>();
  const hangServer = net.createServer((sock) => {
    pendingSockets.add(sock);
    sock.on('close', () => pendingSockets.delete(sock));
  });
  await new Promise<void>((resolve) => hangServer.listen(0, '127.0.0.1', resolve));
  const hangAddr = hangServer.address();
  assert.ok(hangAddr && typeof hangAddr === 'object');

  const connectingStream = new ResilientStream({
    name: 'connecting-close-test',
    url: () => `ws://127.0.0.1:${hangAddr.port}`,
  });
  await connectingStream.start();
  const stopStarted = Date.now();
  await connectingStream.stop();
  assert.ok(Date.now() - stopStarted < 1000, 'CONNECTING 态 stop 必须立即 terminate 而不卡住');
  for (const s of pendingSockets) s.destroy();
  await new Promise<void>((res) => hangServer.close(() => res()));
});
