import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TRADER_AVATAR_CATALOG,
  buildTraderAvatarMap,
  resolveTraderAvatarMeta,
  resolveTraderAvatarMetaInRoster,
} from './traderAvatar';

const AVATAR_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../assets/avatars',
);

describe('traderAvatar NFT catalog', () => {
  it('provides 24 distinct keys, files, labels, styles, and backdrop colors', () => {
    assert.equal(TRADER_AVATAR_CATALOG.length, 24);
    assert.equal(new Set(TRADER_AVATAR_CATALOG.map((item) => item.key)).size, 24);
    assert.equal(new Set(TRADER_AVATAR_CATALOG.map((item) => item.file)).size, 24);
    assert.equal(new Set(TRADER_AVATAR_CATALOG.map((item) => item.label)).size, 24);
    assert.equal(new Set(TRADER_AVATAR_CATALOG.map((item) => item.style)).size, 24);
    assert.equal(new Set(TRADER_AVATAR_CATALOG.map((item) => item.bg.toLowerCase())).size, 24);
  });

  it('backs every catalog entry with a lightweight local WebP file on disk', () => {
    let totalBytes = 0;
    for (const item of TRADER_AVATAR_CATALOG) {
      const full = path.join(AVATAR_DIR, item.file);
      assert.equal(existsSync(full), true, `missing avatar asset: ${item.file}`);
      const size = statSync(full).size;
      assert.ok(size > 1_000 && size < 25_000, `${item.file} unexpected size: ${size} bytes`);
      totalBytes += size;
    }
    assert.ok(totalBytes < 250_000, `avatar bundle too large: ${totalBytes} bytes`);
  });

  it('maps any 24 consecutive positive IDs to 24 distinct avatars deterministically', () => {
    for (const start of [1, 13, 21, 47]) {
      const keys = Array.from({ length: 24 }, (_, offset) => resolveTraderAvatarMeta(start + offset).key);
      assert.equal(new Set(keys).size, 24);
    }
    assert.equal(resolveTraderAvatarMeta(21).key, 'ape');
    assert.deepEqual(resolveTraderAvatarMeta(21), resolveTraderAvatarMeta(21));
  });

  it('guarantees zero duplicate avatars for any roster of up to 24 bots, even with mod-24 collisions', () => {
    // 真实线上 19 台机器人 ID（含 21 vs 57、25 vs 49 等 mod-12 / mod-24 同余冲突）
    const liveIds = [21, 25, 26, 27, 28, 29, 30, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58];
    const map = buildTraderAvatarMap(liveIds);
    assert.equal(map.size, liveIds.length);
    const assignedKeys = liveIds.map((id) => map.get(id)!.key);
    assert.equal(new Set(assignedKeys).size, liveIds.length, 'All 19 bots must have strictly distinct avatars');
    // 印钞机 (21) 保留标志性皇冠无聊猿，且与新机器人 57/58 完全不同
    assert.equal(map.get(21)!.key, 'ape');
    assert.notEqual(map.get(57)!.key, map.get(21)!.key);
    assert.notEqual(map.get(58)!.key, map.get(57)!.key);

    // 拖拽重排顺序不改变任何机器人的头像
    const reordered = [57, 58, 21, ...liveIds.filter((x) => x !== 57 && x !== 58 && x !== 21)];
    for (const id of liveIds) {
      assert.equal(
        resolveTraderAvatarMetaInRoster(id, reordered).key,
        resolveTraderAvatarMetaInRoster(id, liveIds).key,
      );
    }
  });

  it('normalizes zero, negative, fractional, and non-finite IDs safely', () => {
    assert.equal(resolveTraderAvatarMeta(0).key, 'punk');
    assert.equal(resolveTraderAvatarMeta(-21).key, 'ape');
    assert.equal(resolveTraderAvatarMeta(21.9).key, 'ape');
    assert.equal(resolveTraderAvatarMeta(Number.NaN).key, 'punk');
    assert.equal(resolveTraderAvatarMeta(Number.POSITIVE_INFINITY).key, 'punk');
  });
});
