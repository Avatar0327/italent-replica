// 甲-6a③-2：密钥全盘点（代码 ⇄ 部署手册 §6.5 对账）与完整轮换 / 退役流程。密钥全部是测试内临时生成的假值。
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BackupIntegrityError, openBackup, sealBackup, type TenantBackup } from '@italent/db';
import { afterEach, describe, expect, it } from 'vitest';
import { BACKUP_FORMAT_VERSION } from '../../packages/db/src/tenant-backup.js';
import { AppError } from '../../apps/api/src/errors.js';
import { mintToken, openToken, parseToken, sealToken } from '../../apps/api/src/modules/onboarding/codes-token.js';

const root = join(import.meta.dirname, '..', '..');
const manual = readFileSync(join(root, 'docs/06_部署/01_部署运行手册.md'), 'utf8');
const section = /^## 6\.5 密钥盘点与轮换[\s\S]*?(?=^## |(?![\s\S]))/m.exec(manual)?.[0] ?? '';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules') return [];
    return statSync(path).isDirectory() ? sourceFiles(path) : /\.(ts|mjs|sh)$/.test(name) ? [path] : [];
  });
}

/** 配置面上的密钥名：.env.example 的键，加上代码里按环境变量读取的名字（直读或经取值函数）。 */
function secretNamesInCode(): Set<string> {
  const names = new Set<string>();
  const secret = /(KEY|SECRET|PEPPER)/;
  for (const line of readFileSync(join(root, '.env.example'), 'utf8').split('\n')) {
    const name = /^([A-Z][A-Z0-9_]+)=/.exec(line)?.[1];
    if (name && secret.test(name)) names.add(name);
  }
  const reader = 'decodeKey|decodePreviousKey|secretEnv|required';
  const access = new RegExp(`(?:env\\.|env\\[\\s*['"]|(?:${reader})\\(\\s*(?:env,\\s*)?['"])([A-Z][A-Z0-9_]+)`, 'g');
  const dirs = ['apps/api/src', ...readdirSync(join(root, 'packages')).map((p) => `packages/${p}/src`)];
  for (const dir of dirs) {
    for (const file of sourceFiles(join(root, dir))) {
      for (const [, name] of readFileSync(file, 'utf8').matchAll(access)) {
        if (name && secret.test(name)) names.add(name);
      }
    }
  }
  return names;
}

const namesIn = (cell: string) => [...cell.matchAll(/`([A-Z0-9_]+)`/g)].map((m) => m[1] ?? '');
const rows = () =>
  section
    .split('\n')
    .filter((line) => line.startsWith('|') && line.includes('`'))
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );

describe('AC-SEC-jia6a3-key-inventory 全盘点与部署手册', () => {
  it('手册有 §6.5 盘点表，代码里每个密钥配置项都登记在表里', () => {
    expect(section).not.toBe('');
    const listed = new Set(rows().flatMap((cells) => namesIn(cells[0] ?? '')));
    const missing = [...secretNamesInCode()].filter((name) => !listed.has(name));
    expect(missing, `代码里有、手册 §6.5 没登记：${missing.join(', ')}`).toEqual([]);
  });

  it('每行写清用途、来源、是否新旧并存与口径；“是”须有新旧并存的配置项，“否”须写明理由', () => {
    expect(rows().length).toBeGreaterThan(0);
    for (const cells of rows()) {
      expect(cells, cells[0]).toHaveLength(5);
      expect(
        cells.every((cell) => cell !== ''),
        cells[0],
      ).toBe(true);
      const dual = cells[3] ?? '';
      expect(dual.startsWith('是') || dual.startsWith('否'), cells[0]).toBe(true);
      if (dual.startsWith('是')) {
        expect(
          namesIn(cells[0] ?? '').some((n) => /PREVIOUS|CURRENT|KEYS$/.test(n)),
          cells[0],
        ).toBe(true);
      } else {
        expect(dual.length, `${cells[0]} 需写明理由`).toBeGreaterThan(2);
      }
    }
  });

  it('手册只写步骤：§6.5 不含 32 字节 base64 示例值', () => {
    expect(section).not.toBe('');
    expect(section).not.toMatch(/[A-Za-z0-9+/]{43}=/);
  });
});

const fakeKey = () => randomBytes(32);
const text = (key: Buffer) => key.toString('base64');
const envNames = ['ONBOARDING_CODE_KEY', 'ONBOARDING_CODE_KEY_PREVIOUS'] as const;
const saved = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
afterEach(() => {
  for (const name of envNames) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});
const setKeys = (current: Buffer, previous?: Buffer) => {
  process.env.ONBOARDING_CODE_KEY = text(current);
  if (previous) process.env.ONBOARDING_CODE_KEY_PREVIOUS = text(previous);
  else delete process.env.ONBOARDING_CODE_KEY_PREVIOUS;
};

describe('AC-SEC-jia6a3-key-inventory 入职公共码：旧数据重封后退役', () => {
  const tenantId = randomUUID();

  it('旧密钥封存 → 新旧并存时解封并用新密钥重封 → 退役：重封的可读，未重封的按暂不可用', () => {
    const oldKey = fakeKey();
    const newKey = fakeKey();
    setKeys(oldKey);
    const minted = mintToken(tenantId);
    const [rowA, rowB] = [randomUUID(), randomUUID()];
    const migrated = sealToken(minted.token, tenantId, rowA, 'add_pending');
    const forgotten = sealToken(minted.token, tenantId, rowB, 'add_pending');

    setKeys(newKey, oldKey);
    const plain = openToken(migrated, tenantId, rowA, 'add_pending');
    expect(plain).toBe(minted.token);
    const resealed = sealToken(plain, tenantId, rowA, 'add_pending');

    setKeys(newKey);
    expect(openToken(resealed, tenantId, rowA, 'add_pending')).toBe(minted.token);
    expect(parseToken(minted.token)).toBeNull();
    expect(() => openToken(forgotten, tenantId, rowB, 'add_pending')).toThrow(AppError);
  });
});

describe('AC-SEC-jia6a3-key-inventory 租户备份：重新导出后退役', () => {
  const backup = {
    manifest: { format: 'italent-tenant-backup', formatVersion: BACKUP_FORMAT_VERSION, tenantId: randomUUID() },
    platform: { tenants: [], users: [], systemSettings: [] },
    tables: {},
    jsonNulls: {},
  } as unknown as TenantBackup;

  it('旧备份用 [新, 旧] 读出后以新密钥重封；退役旧密钥后重封的可开，未重封的报解密失败', () => {
    const oldKey = fakeKey();
    const newKey = fakeKey();
    const untouched = sealBackup(backup, oldKey);
    const resealed = sealBackup(openBackup(untouched, [newKey, oldKey]), newKey);
    expect(openBackup(resealed, newKey)).toEqual(backup);
    expect(() => openBackup(untouched, newKey)).toThrow(BackupIntegrityError);
  });
});
