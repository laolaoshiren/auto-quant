import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TRADER_AVATAR_CATALOG, resolveTraderAvatarMeta } from './traderAvatar';

const AVATAR_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../assets/avatars',
);

describe('traderAvatar NFT catalog', () => {
  it('provides 12 distinct keys, files, labels, styles, and backdrop colors', () => {
    assert.equal(TRADER_AVATAR_CATALOG.length, 12);
    assert.equal(new Set(TRADER_AVATAR_CATALOG.map((item) => item.key)).size, 12);
    assert.equal(new Set(TRADER_AVATAR_CATALOG.map((item) => item.file)).size, 12);
    assert.equal(new Set(TRADER_AVATAR_CATALOG.map((item) => item.label)).size, 12);
    assert.equal(new Set(TRADER_AVATAR_CATALOG.map((item) => item.style)).size, 12);
    assert.equal(new Set(TRADER_AVATAR_CATALOG.map((item) => item.bg.toLowerCase())).size, 12);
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
    assert.ok(totalBytes < 150_000, `avatar bundle too large: ${totalBytes} bytes`);
  });

  it('maps any 12 consecutive IDs to 12 distinct avatars deterministically', () => {
    for (const start of [1, 13, 20]) {
      const keys = Array.from({ length: 12 }, (_, offset) => resolveTraderAvatarMeta(start + offset).key);
      assert.equal(new Set(keys).size, 12);
    }
    assert.deepEqual(resolveTraderAvatarMeta(21), resolveTraderAvatarMeta(21));
  });

  it('assigns distinct iconic avatars to typical multi-bot roster IDs', () => {
    const picked = [21, 25, 26, 27, 28].map((id) => resolveTraderAvatarMeta(id).key);
    assert.deepEqual(picked, ['ape', 'mecha', 'ronin', 'penguin', 'frog']);
    assert.equal(new Set(picked).size, 5);
  });

  it('normalizes zero, negative, fractional, and non-finite IDs safely', () => {
    assert.equal(resolveTraderAvatarMeta(0).key, 'punk');
    assert.equal(resolveTraderAvatarMeta(-21).key, 'ape');
    assert.equal(resolveTraderAvatarMeta(27.9).key, 'penguin');
    assert.equal(resolveTraderAvatarMeta(Number.NaN).key, 'punk');
    assert.equal(resolveTraderAvatarMeta(Number.POSITIVE_INFINITY).key, 'punk');
  });
});
