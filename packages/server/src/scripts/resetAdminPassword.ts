/**
 * 重置管理员账号的用户名与密码。
 *
 * 存在的理由：本系统不提供注册入口，管理员账号只在首次启动时创建一次。
 * 对单人部署来说，"忘记密码" 等于 "永久失去访问"，而唯一的数据恢复手段
 * 是删掉数据库 —— 那会连同交易所凭据与全部交易历史一起丢掉。
 * 一个能重设凭据的入口，比让人去删库安全得多。
 *
 * 凭据来源：环境变量 `ADMIN_USERNAME` / `ADMIN_PASSWORD`（即 `.env`）。
 * Docker 使用 --from-env，仅接受显式配置且不回显密码。手动运行时仍支持随机生成。
 *
 * 用法（在容器内，或本地）：
 *   node packages/server/dist/resetAdminPassword.mjs --from-env
 */

import { existsSync } from 'node:fs';
import { closeDb, initDb } from '../db/index.js';
import { dbPath, env } from '../env.js';
import { generatePassword, generateUsername } from '../api/auth.js';
import { hashPassword } from '../crypto/vault.js';
import { runInTransaction, users } from '../store/repositories.js';
import { createLogger } from '../logger.js';

const log = createLogger('reset-admin');

const OWNER_ROLE = 'owner';

function main(): void {
  if (process.argv.includes('--from-env')) {
    // 与登录接口 CredentialsSchema 的长度限制一致，避免重置到无法登录的值。
    if (!env.adminUsername.trim() || env.adminUsername.length > 64 ||
        !env.adminPassword.trim() || env.adminPassword.length > 256) {
      throw new Error('请在 .env 中设置有效的 ADMIN_USERNAME（1–64 字符）和 ADMIN_PASSWORD（1–256 字符）。');
    }
    if (!existsSync(dbPath)) {
      throw new Error('未找到已有数据库，请先核对数据卷和 DATA_DIR。');
    }
  }

  const username = env.adminUsername || generateUsername();
  const password = env.adminPassword || generatePassword();
  const passwordHash = hashPassword(password);
  initDb(dbPath);
  try {
    // 用户名、口令和会话撤销须同时生效，防止写入中断留下部分更新。
    runInTransaction(() => {
      const existing = users.findByUsername(username);
      if (existing && existing.role !== OWNER_ROLE) {
        throw new Error('指定用户名已被非管理员账户占用，请更换 ADMIN_USERNAME。');
      }
      const owner = existing ?? users.listOwners()[0];
      if (!owner) {
        users.create(username, passwordHash, OWNER_ROLE);
        return;
      }
      if (owner.username !== username) users.updateUsername(owner.id, username);
      users.updatePassword(owner.id, passwordHash);
      users.markCredentialsChanged(owner.id);
    });
  } finally {
    closeDb();
  }

  log.warn(`已重置管理员账号：${username}`);
  if (!env.adminPassword) {
    process.stdout.write(`RESET_CREDENTIALS username=${username} password=${password}\n`);
  }
}

main();
