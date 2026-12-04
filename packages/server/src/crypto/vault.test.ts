import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';

import { parseMasterKeyHex } from '../env.js';
import { Vault, maskSecret } from './vault.js';

describe('maskSecret', () => {
  it('空字符串返回空字符串', () => {
    assert.equal(maskSecret(''), '');
  });

  it('长度 <= 8 的短密钥一律脱敏为 ****，绝不回显明文', () => {
    for (const secret of ['a', 'ab', 'abc', 'abcd', '12345', '1234567', '12345678']) {
      assert.equal(maskSecret(secret), '****', `短密钥 "${secret}" 必须返回 ****`);
    }
  });

  it('长度 9–16 仅保留前 2 后 2 位（避免 11 位短密钥暴露过多明文）', () => {
    assert.equal(maskSecret('123456789'), '12…89');
    assert.equal(maskSecret('1234567890'), '12…90');
    assert.equal(maskSecret('12345678901'), '12…01');
    assert.equal(maskSecret('1234567890abcdef'), '12…ef');
  });

  it('长度 > 16 保留前 6 后 4 位', () => {
    assert.equal(maskSecret('sk-abcdef1234567890wxyz'), 'sk-abc…wxyz');
  });
});

describe('Vault', () => {
  it('AES-256-GCM 往返加解密与防篡改校验', () => {
    const vault = new Vault(randomBytes(32));
    const enc = vault.encrypt('super-secret-value');
    assert.ok(enc.startsWith('v1:'));
    assert.equal(vault.decrypt(enc), 'super-secret-value');

    const tampered = `${enc.slice(0, -2)}AA`;
    assert.throws(() => vault.decrypt(tampered));

    assert.equal(vault.encryptOptional(''), '');
    assert.equal(vault.encryptOptional(null), '');
    assert.equal(vault.decryptOptional(''), '');
  });

  it('显式校验 12B IV 与 16B AuthTag，拒绝非标准长度或非 hex 片段', () => {
    const vault = new Vault(randomBytes(32));
    const parts = vault.encrypt('secret').split(':');
    assert.equal(parts.length, 4);

    // 16 字节 IV（32 hex）或 8 字节 IV（16 hex）均必须拒绝
    assert.throws(() => vault.decrypt(`v1:${'aa'.repeat(16)}:${parts[2]}:${parts[3]}`), /IV length/i);
    assert.throws(() => vault.decrypt(`v1:${'aa'.repeat(8)}:${parts[2]}:${parts[3]}`), /IV length/i);
    assert.throws(() => vault.decrypt(`v1:${'zz'.repeat(12)}:${parts[2]}:${parts[3]}`), /IV must be hex/i);
    assert.throws(() => vault.decrypt(`v1:${parts[1]}:${'bb'.repeat(12)}:${parts[3]}`), /auth tag length/i);
  });
});

describe('parseMasterKeyHex', () => {
  it('严格校验 64 位十六进制主密钥，拒绝截断或尾随脏字符', () => {
    const validHex = '0123456789abcdef'.repeat(4);
    assert.equal(parseMasterKeyHex(`  ${validHex}  `).length, 32);

    assert.throws(() => parseMasterKeyHex(validHex.slice(0, 62)));
    assert.throws(() => parseMasterKeyHex(`${validHex}aa`));
    assert.throws(() => parseMasterKeyHex(`${validHex}zzzz`));
    assert.throws(() => parseMasterKeyHex(`${validHex.slice(0, 62)}zz`));
  });
});
