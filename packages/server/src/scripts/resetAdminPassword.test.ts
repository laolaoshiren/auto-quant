import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { verifyPassword } from '../crypto/vault.js';
import { closeDb, initDb } from '../db/index.js';
import { users } from '../store/repositories.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const entry = 'packages/server/dist/resetAdminPassword.mjs';

test('Docker 维护命令从构建到调用使用同一预编译入口，容器状态检查读取内部端口', () => {
  const source = (file: string) => readFileSync(path.join(root, file), 'utf8');
  assert.match(source('scripts/build-server.mjs'), /resetAdminPassword:.*'resetAdminPassword\.ts'/);
  assert.ok(source('Dockerfile').includes(`COPY --from=builder /app/${entry} ./${entry}`));
  const up = source('deploy/up.sh');
  assert.ok(up.includes(`${entry} --from-env`));
  assert.doesNotMatch(up, /node_modules\/tsx|resetAdminPassword\.ts/);
  assert.match(up, /cmd_status\(\)[^]*?process\.env\.PORT/);
});

test('容器重置仅作用于已配置的数据库，更新管理员并撤销旧登录令牌，不回显密码', () => {
  // 在隔离目录中运行 ESM，防止误读开发机的 .env 或覆盖日常服务的数据库。
  const dir = mkdtempSync(path.join(tmpdir(), 'aq-reset-'));
  const db = path.join(dir, 'test.sqlite');
  const outfile = path.join(dir, entry);
  const password = randomUUID();
  const run = (username: string, secret: string = password) => {
    const result = spawnSync(process.execPath, [outfile, '--from-env'], {
      cwd: dir, encoding: 'utf8', timeout: 10000,
      env: { DATA_DIR: dir, DB_FILE: path.basename(db), ADMIN_USERNAME: username, ADMIN_PASSWORD: secret },
    });
    assert.ifError(result.error);
    assert.ok(!(result.stdout + result.stderr).includes(password), '重置输出不得包含配置的密码');
    return result.status;
  };
  try {
    buildSync({
      entryPoints: [path.join(root, 'packages/server/src/scripts/resetAdminPassword.ts')],
      bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile,
    });
    assert.equal(run('owner'), 1);
    assert.equal(existsSync(db), false);
    initDb(db);
    const owner = users.create('owner', 'old', 'owner');
    users.create('other', 'untouched', 'user');
    assert.equal(run('owner', ''), 1);
    assert.equal(run('other'), 1);
    assert.equal(users.findByUsername('other')?.passwordHash, 'untouched');
    assert.equal(users.credentialsChangedAt(owner.id), null);
    assert.equal(run('renamed'), 0);
    const updated = users.findByUsername('renamed');
    assert.equal(updated?.id, owner.id);
    assert.ok(updated && verifyPassword(password, updated.passwordHash));
    assert.ok(users.credentialsChangedAt(owner.id));
    assert.equal(users.count(), 2);
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
