import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, extractStartConflict } from './api.js';

test('extractStartConflict 精确识别 HTTP 409 的 active_peer 与 stopped_peer_positions 冲突载荷', () => {
  const activeErr = new ApiError(409, '同钱包已有运行中机器人', {
    ok: false,
    error: '同钱包已有运行中机器人',
    preflight: [],
    conflict: {
      kind: 'active_peer',
      peerTraderId: 21,
      peerTraderName: '印钞机',
    },
  });
  assert.deepEqual(extractStartConflict(activeErr), {
    kind: 'active_peer',
    peerTraderId: 21,
    peerTraderName: '印钞机',
    positions: undefined,
  });

  const handoffErr = new ApiError(409, '旧机器人有未平持仓', {
    ok: false,
    error: '旧机器人有未平持仓',
    preflight: [],
    conflict: {
      kind: 'stopped_peer_positions',
      peerTraderId: 21,
      peerTraderName: '印钞机',
      positions: [
        {
          traderId: 21,
          traderName: '印钞机',
          symbol: 'BTCUSDT',
          side: 'long',
          quantity: 0.1,
          entryPrice: 70_000,
          leverage: 5,
          status: 'open',
          stopLoss: 68_500,
          takeProfit: 74_000,
        },
      ],
    },
  });
  const parsed = extractStartConflict(handoffErr);
  assert.equal(parsed?.kind, 'stopped_peer_positions');
  assert.equal(parsed?.positions?.length, 1);
  assert.equal(parsed?.positions?.[0]?.symbol, 'BTCUSDT');
});

test('extractStartConflict 对非 409、残缺载荷及普通异常返回 null', () => {
  assert.equal(extractStartConflict(new Error('network error')), null);
  assert.equal(
    extractStartConflict(
      new ApiError(400, '预检失败', {
        ok: false,
        conflict: { kind: 'active_peer', peerTraderId: 21, peerTraderName: 'A' },
      }),
    ),
    null,
  );
  assert.equal(
    extractStartConflict(new ApiError(409, '未知冲突', { ok: false, conflict: { kind: 'unknown' } })),
    null,
  );
  assert.equal(extractStartConflict(new ApiError(409, '无载荷', null)), null);
});
