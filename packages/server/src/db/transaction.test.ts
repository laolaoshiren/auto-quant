import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Db } from './index.js';
import { MIGRATIONS } from './schema.js';

function openTempDb(): { db: Db; dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'aq-tx-'));
  const file = path.join(dir, 'tx.sqlite');
  const db = new Db(file);
  db.migrate();
  return {
    db,
    dir,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* ignore */
      }
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* Windows WAL cleanup may linger briefly */
      }
    },
  };
}

test('Db.transaction 顶层采用 BEGIN IMMEDIATE 并在异常时回滚全部写入', () => {
  const src = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  assert.match(src, /BEGIN IMMEDIATE/, '顶层事务必须使用 BEGIN IMMEDIATE');
  assert.match(src, /SAVEPOINT/, '嵌套事务必须使用 SAVEPOINT');

  const { db, cleanup } = openTempDb();
  try {
    assert.throws(() => {
      db.transaction(() => {
        db.run("INSERT INTO settings (key, value) VALUES ('k_outer', '1')");
        throw new Error('force rollback');
      });
    }, /force rollback/);

    assert.equal(db.count("SELECT COUNT(*) AS n FROM settings WHERE key = 'k_outer'"), 0);
  } finally {
    cleanup();
  }
});

test('Db.transaction 嵌套调用通过 SAVEPOINT 局部回滚，外层捕获异常后不污染外层写入', () => {
  const { db, cleanup } = openTempDb();
  try {
    db.transaction(() => {
      db.run("INSERT INTO settings (key, value) VALUES ('outer_before', 'yes')");
      assert.throws(() => {
        db.transaction(() => {
          db.run("INSERT INTO settings (key, value) VALUES ('inner_failed', 'bad')");
          throw new Error('inner failure');
        });
      }, /inner failure/);
      db.run("INSERT INTO settings (key, value) VALUES ('outer_after', 'yes')");
    });

    assert.equal(db.count("SELECT COUNT(*) AS n FROM settings WHERE key = 'outer_before'"), 1);
    assert.equal(db.count("SELECT COUNT(*) AS n FROM settings WHERE key = 'outer_after'"), 1);
    assert.equal(
      db.count("SELECT COUNT(*) AS n FROM settings WHERE key = 'inner_failed'"),
      0,
      '内层事务抛错必须只回滚内层 SAVEPOINT，不得把未提交的脏写留给外层',
    );
  } finally {
    cleanup();
  }
});

test('Db.transaction 嵌套异常未被外层捕获时整体回滚', () => {
  const { db, cleanup } = openTempDb();
  try {
    assert.throws(() => {
      db.transaction(() => {
        db.run("INSERT INTO settings (key, value) VALUES ('outer_unhandled', '1')");
        db.transaction(() => {
          db.run("INSERT INTO settings (key, value) VALUES ('inner_unhandled', '2')");
          throw new Error('bubble up');
        });
      });
    }, /bubble up/);

    assert.equal(db.count("SELECT COUNT(*) AS n FROM settings WHERE key IN ('outer_unhandled', 'inner_unhandled')"), 0);
  } finally {
    cleanup();
  }
});

test('★ M26 覆盖与表达式索引落地且热点查询走索引扫描', () => {
  const { db, cleanup } = openTempDb();
  try {
    const latestVersion = MIGRATIONS[MIGRATIONS.length - 1]!.version;
    assert.ok(latestVersion >= 26);
    assert.equal(db.get<{ user_version: number }>('PRAGMA user_version')!.user_version, latestVersion);

    const indexes = new Set(
      db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => r.name),
    );
    for (const name of [
      'idx_equity_trader_realized',
      'idx_equity_trader_ts_realized',
      'idx_orders_exchange_order_id',
      'idx_trades_closed_symbol',
      'idx_trades_source_trader_symbol',
    ]) {
      assert.ok(indexes.has(name), `缺少 M26 索引 ${name}`);
    }

    const planText = (sql: string): string =>
      db
        .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .map((r) => r.detail)
        .join(' | ');

    assert.match(
      planText('SELECT MAX(account_equity - account_unrealized_pnl) AS peak FROM equity_snapshots WHERE trader_id = 1'),
      /COVERING INDEX idx_equity_trader_realized/,
    );
    assert.match(
      planText("SELECT MAX(account_equity - account_unrealized_pnl) AS peak FROM equity_snapshots WHERE trader_id = 1 AND timestamp >= '2026-01-01'"),
      /COVERING INDEX idx_equity_trader_ts_realized/,
    );
    assert.match(
      planText('SELECT DISTINCT exchange_order_id FROM orders WHERE exchange_order_id IS NOT NULL'),
      /COVERING INDEX idx_orders_exchange_order_id/,
    );
    assert.match(
      planText("SELECT DISTINCT symbol FROM trades WHERE closed_at >= '2026-01-01'"),
      /COVERING INDEX idx_trades_closed_symbol/,
    );
    assert.doesNotThrow(() => db.migrate(), '重复迁移对 M26 必须幂等');
  } finally {
    cleanup();
  }
});
