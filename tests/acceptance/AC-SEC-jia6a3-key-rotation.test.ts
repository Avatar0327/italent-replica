// 甲-6a③-1：入职公共码与租户备份的密钥轮换「读旧写新」。密钥全部是测试内临时生成的假值。
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackupIntegrityError, openBackup, sealBackup, type TenantBackup } from '@italent/db';
import { afterEach, describe, expect, it } from 'vitest';
import { BACKUP_FORMAT_VERSION } from '../../packages/db/src/tenant-backup.js';
import { AppError } from '../../apps/api/src/errors.js';
import { mintToken, openToken, parseToken, sealToken } from '../../apps/api/src/modules/onboarding/codes-token.js';
import { runPlatformCli } from './support/jia3-deploy.js';

const fakeKey = () => randomBytes(32);
const text = (key: Buffer) => key.toString('base64');
const saved = {
  current: process.env.ONBOARDING_CODE_KEY,
  previous: process.env.ONBOARDING_CODE_KEY_PREVIOUS,
};
const setKeys = (current: Buffer, previous?: Buffer) => {
  process.env.ONBOARDING_CODE_KEY = text(current);
  if (previous) process.env.ONBOARDING_CODE_KEY_PREVIOUS = text(previous);
  else delete process.env.ONBOARDING_CODE_KEY_PREVIOUS;
};
afterEach(() => {
  for (const [name, value] of [
    ['ONBOARDING_CODE_KEY', saved.current],
    ['ONBOARDING_CODE_KEY_PREVIOUS', saved.previous],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

// 夹了标点的 base64：Node 宽松解码会忽略标点，仍解出同一把 32 字节密钥，旧实现因此放行
const malformed = (key: Buffer) => `${text(key).slice(0, 20)}!${text(key).slice(20)}`;
const unavailable = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('SERVICE_UNAVAILABLE');
    return;
  }
  throw new Error('应当按暂不可用报错');
};

describe('AC-SEC-jia6a3-key-rotation 入职公共码（ONBOARDING_CODE_KEY / _PREVIOUS）', () => {
  const tenantId = randomUUID();
  const rowId = randomUUID();
  const issue = (key: Buffer) => {
    setKeys(key);
    const minted = mintToken(tenantId);
    return { minted, sealed: sealToken(minted.token, tenantId, rowId, 'add_pending') };
  };

  it('轮换期：旧密钥签发、封存的码仍能校验与解封', () => {
    const oldKey = fakeKey();
    const before = issue(oldKey);
    setKeys(fakeKey(), oldKey);
    expect(parseToken(before.minted.token)).toMatchObject({ tenantId, publicId: before.minted.publicId });
    expect(openToken(before.sealed, tenantId, rowId, 'add_pending')).toBe(before.minted.token);
  });

  it('轮换期：新签发与新封存只用新密钥，撤掉旧密钥后照常可用', () => {
    const oldKey = fakeKey();
    const newKey = fakeKey();
    setKeys(newKey, oldKey);
    const minted = mintToken(tenantId);
    const sealed = sealToken(minted.token, tenantId, rowId, 'add_pending');
    setKeys(oldKey);
    expect(parseToken(minted.token)).toBeNull();
    unavailable(() => openToken(sealed, tenantId, rowId, 'add_pending'));
    setKeys(newKey);
    expect(parseToken(minted.token)).not.toBeNull();
    expect(openToken(sealed, tenantId, rowId, 'add_pending')).toBe(minted.token);
  });

  it('退役：去掉旧密钥后旧码校验失败、解封按暂不可用，不泄露配置状态', () => {
    const oldKey = fakeKey();
    const before = issue(oldKey);
    setKeys(fakeKey());
    expect(parseToken(before.minted.token)).toBeNull();
    unavailable(() => openToken(before.sealed, tenantId, rowId, 'add_pending'));
  });

  it('旧密钥不能放宽校验：被改动的令牌、换了租户 / 行 / 用途的封存仍被拒绝', () => {
    const oldKey = fakeKey();
    const before = issue(oldKey);
    setKeys(fakeKey(), oldKey);
    const [tenantPart, check, publicId, secret] = before.minted.token.split('.') as [string, string, string, string];
    const other = Buffer.from(randomUUID().replaceAll('-', ''), 'hex').toString('base64url');
    expect(parseToken([other, check, publicId, secret].join('.'))).toBeNull();
    expect(parseToken([tenantPart, check, publicId, secret].join('.'))).not.toBeNull();
    unavailable(() => openToken(before.sealed, randomUUID(), rowId, 'add_pending'));
    unavailable(() => openToken(before.sealed, tenantId, randomUUID(), 'add_pending'));
    unavailable(() => openToken(before.sealed, tenantId, rowId, 'other'));
  });

  it('旧密钥格式错误不放行：按暂不可用，不带配置细节', () => {
    const oldKey = fakeKey();
    const before = issue(oldKey);
    setKeys(fakeKey());
    process.env.ONBOARDING_CODE_KEY_PREVIOUS = 'bad';
    unavailable(() => openToken(before.sealed, tenantId, rowId, 'add_pending'));
  });
});

it('旧密钥格式错误但解码仍是 32 字节：令牌校验与解封都不放行，按暂不可用，不带配置细节', () => {
  const tenantId = randomUUID();
  const rowId = randomUUID();
  const oldKey = fakeKey();
  setKeys(oldKey);
  const minted = mintToken(tenantId);
  const sealed = sealToken(minted.token, tenantId, rowId, 'add_pending');
  setKeys(fakeKey());
  process.env.ONBOARDING_CODE_KEY_PREVIOUS = malformed(oldKey);
  expect(parseToken(minted.token)).toBeNull();
  unavailable(() => openToken(sealed, tenantId, rowId, 'add_pending'));
});

describe('AC-SEC-jia6a3-key-rotation 租户备份（BACKUP_ENCRYPTION_KEY / _PREVIOUS）', () => {
  // openBackup 只关心加解密与格式头，内容不透明；清单字段取自 BackupManifest 的真实形状。
  const backup = {
    manifest: { format: 'italent-tenant-backup', formatVersion: BACKUP_FORMAT_VERSION, tenantId: randomUUID() },
    platform: { tenants: [], users: [], systemSettings: [] },
    tables: {},
    jsonNulls: {},
  } as unknown as TenantBackup;

  it('轮换期：新、旧密钥封存的备份都能用 [新, 旧] 打开；新备份用新密钥单独也能打开', () => {
    const oldKey = fakeKey();
    const newKey = fakeKey();
    const legacy = sealBackup(backup, oldKey);
    const fresh = sealBackup(backup, newKey);
    expect(openBackup(legacy, [newKey, oldKey])).toEqual(backup);
    expect(openBackup(fresh, [newKey, oldKey])).toEqual(backup);
    expect(openBackup(fresh, newKey)).toEqual(backup);
  });

  it('退役后只给新密钥：旧备份打不开；没有一把对得上同样报解密失败', () => {
    const oldKey = fakeKey();
    const newKey = fakeKey();
    const legacy = sealBackup(backup, oldKey);
    expect(() => openBackup(legacy, [newKey])).toThrow(BackupIntegrityError);
    expect(() => openBackup(legacy, [fakeKey(), fakeKey()])).toThrow(BackupIntegrityError);
    expect(() => openBackup(legacy, [])).toThrow(BackupIntegrityError);
  });

  it('被篡改的备份在多把密钥下仍判解密失败，不因旧密钥放行', () => {
    const oldKey = fakeKey();
    const tampered = Buffer.from(sealBackup(backup, oldKey));
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
    expect(() => openBackup(tampered, [fakeKey(), oldKey])).toThrow(BackupIntegrityError);
  });

  it('CLI 读路径：旧密钥格式错误但解码仍是 32 字节，报配置错误，不泄露密钥原文', () => {
    const oldKey = fakeKey();
    const newKey = fakeKey();
    const file = join(mkdtempSync(join(tmpdir(), 'rotation-')), 'legacy.itb');
    writeFileSync(file, sealBackup(backup, newKey));
    const run = (previous: string) =>
      runPlatformCli(['inspect', '--in', file], {
        BACKUP_ENCRYPTION_KEY: text(newKey),
        BACKUP_ENCRYPTION_KEY_PREVIOUS: previous,
        APP_VERSION: 'rotation-test',
        DATABASE_URL: 'ignored',
      });
    const bad = run(malformed(oldKey));
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('BACKUP_ENCRYPTION_KEY_PREVIOUS');
    expect(bad.stderr + bad.stdout).not.toContain(text(oldKey).slice(0, 20));
    expect(run(text(oldKey)).stderr).not.toContain('BACKUP_ENCRYPTION_KEY_PREVIOUS');
  });
});
