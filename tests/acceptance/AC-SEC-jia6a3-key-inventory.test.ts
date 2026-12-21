// 甲-6a③-2：密钥全盘点（代码 ⇄ 部署手册 §6.6 对账）与完整轮换 / 退役流程。密钥全部是测试内临时生成的假值。
import './support/key-env-guard.js'; // 必须第一个导入：监测先于被测模块就位
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openBackup, sealBackup, type TenantBackup } from '@italent/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeGuardedEnv, resetKeyEnv, setKeyEnv, violations } from './support/key-env-guard.js';
import { BACKUP_FORMAT_VERSION } from '../../packages/db/src/tenant-backup.js';
import { mintToken, openToken, parseToken, sealToken } from '../../apps/api/src/modules/onboarding/codes-token.js';
import { openSealed, sealJson } from '../../apps/api/src/modules/survey360/secret-box.js';

const root = join(import.meta.dirname, '..', '..');
const manual = readFileSync(join(root, 'docs/06_部署/01_部署运行手册.md'), 'utf8');
const section = /^## 6\.6 密钥盘点与轮换[\s\S]*?(?=^## |(?![\s\S]))/m.exec(manual)?.[0] ?? '';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules') return [];
    return statSync(path).isDirectory() ? sourceFiles(path) : /\.(ts|mjs|sh)$/.test(name) ? [path] : [];
  });
}

const secret = /(KEY|SECRET|PEPPER|HMAC|TOKEN|PASSWORD|SALT)/;
const reader = 'decodeKey|decodePreviousKey|secretEnv|required';
const access = new RegExp(
  `(?:env\\??\\.|env(?:\\?\\.)?\\[\\s*['"]|(?:${reader})\\(\\s*(?:env,\\s*)?['"])([A-Z][A-Z0-9_]+)`,
  'g',
);
const destructured = /\{([^}]*)\}\s*=\s*(?:process\.)?env\b/g;

/** 一段源码里按环境变量读取的密钥名：直读、可选链、方括号、取值函数、解构都认；认不出的写法不静默放过。 */
export function secretNamesInSource(code: string): string[] {
  const picked = [...code.matchAll(access)].map((m) => m[1] ?? '');
  for (const [, body] of code.matchAll(destructured)) {
    picked.push(...(body ?? '').split(',').map((part) => /^\s*([A-Z][A-Z0-9_]+)/.exec(part)?.[1] ?? ''));
  }
  return picked.filter((name) => secret.test(name));
}

/** 配置面上的密钥名：.env.example 的键，加上代码里按环境变量读取的名字。 */
function secretNamesInCode(): Set<string> {
  const names = new Set<string>();
  for (const line of readFileSync(join(root, '.env.example'), 'utf8').split('\n')) {
    const name = /^([A-Z][A-Z0-9_]+)=/.exec(line)?.[1];
    if (name && secret.test(name)) names.add(name);
  }
  const dirs = ['apps/api/src', ...readdirSync(join(root, 'packages')).map((p) => `packages/${p}/src`)];
  for (const dir of dirs) {
    for (const file of sourceFiles(join(root, dir))) {
      for (const name of secretNamesInSource(readFileSync(file, 'utf8'))) names.add(name);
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
  it('手册有 §6.6 盘点表，代码里每个密钥配置项都登记在表里', () => {
    expect(section).not.toBe('');
    const listed = new Set(rows().flatMap((cells) => namesIn(cells[0] ?? '')));
    const missing = [...secretNamesInCode()].filter((name) => !listed.has(name));
    expect(missing, `代码里有、手册 §6.6 没登记：${missing.join(', ')}`).toEqual([]);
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

  it('会话 Cookie 令牌一行（B-01 S1c-1a，DEC-1301②）：无服务端密钥，认证模块不新增密钥环境变量', () => {
    const name = '会话 Cookie 令牌（无服务端密钥）';
    const table = section.split('\n').filter((line) => line.startsWith('|'));
    const cells = (table.find((line) => line.startsWith(`| ${name} |`)) ?? '').split('|').slice(1, -1);
    expect(cells.map((c) => c.trim())).toEqual([
      name,
      '会话身份，库里只存令牌的 SHA-256',
      '每次登录随机生成 32 字节，不来自环境变量',
      '否：没有密钥可轮换',
      '单个会话靠登出或停用撤销，全部会话靠代次推进撤销（整库封存归 S4-06）',
    ]);
    const dev = table.find((line) => line.startsWith('| `DEV_IDENTITY_SECRET` |')) ?? '';
    expect(dev).toContain(`“${name}”`);
    expect(dev).not.toContain('另行补入');
    const auth = sourceFiles(join(root, 'apps/api/src/modules/auth'));
    const read = new Set(auth.flatMap((file) => secretNamesInSource(readFileSync(file, 'utf8'))));
    expect([...read].sort()).toEqual(['AUTH_PASSWORD_PEPPERS', 'AUTH_PASSWORD_PEPPER_CURRENT', 'AUTH_THROTTLE_KEY']);
  });

  it('手册只写步骤：§6.6 不含 32 字节 base64 示例值', () => {
    expect(section).not.toBe('');
    expect(section).not.toMatch(/[A-Za-z0-9+/]{43}=/);
  });
});

describe('AC-SEC-jia6a3-key-inventory 收集器与手册口径', () => {
  it('收集器认得解构、可选链、方括号与 HMAC / TOKEN 类名字', () => {
    const snippets = ['const { A_SECRET, B_KEY: b } = process.env;', 'env?.C_KEY', "env?.['D_HMAC']", 'env.E_TOKEN'];
    expect(snippets.flatMap(secretNamesInSource).sort()).toEqual(['A_SECRET', 'B_KEY', 'C_KEY', 'D_HMAC', 'E_TOKEN']);
  });

  it("普通方括号读取 env['X'] 也认（负例），credential-config 三个名字由代码收集直接命中", () => {
    expect(secretNamesInSource(`env['F_KEY'] + env["G_SECRET"]`)).toEqual(['F_KEY', 'G_SECRET']);
    const found = secretNamesInSource(
      readFileSync(join(root, 'apps/api/src/modules/survey360/credential-config.ts'), 'utf8'),
    );
    for (const name of [
      'SURVEY360_CREDENTIAL_KEYS_RETIRED',
      'SURVEY360_CREDENTIAL_KEYS_COMPROMISED',
      'SURVEY360_OUTBOX_KEY_CURRENT',
    ])
      expect(found, name).toContain(name);
  });

  const sub = (id: string) => new RegExp(`^### ${id}[\\s\\S]*?(?=^###? |(?![\\s\\S]))`, 'm').exec(section)?.[0] ?? '';

  const cell = (key: string) =>
    rows()
      .find((cells) => cells[0]?.includes(key))
      ?.join('') ?? '';
  // 重置 = 撤销旧码并签发新码（AC-EN-BE16-10-codes 覆盖）；CLI 不能重封原快照；outbox 三类事件；确认令牌只影响再次提交者
  it.each([
    ['6\\.6\\.1', ['撤销旧码并签发新码', '暂停签发和重置', '旧主新备用'], '没有“只读、不签发”的阶段'],
    ['6\\.6\\.2', ['不能重封原时点', '保留期'], '重新导出后'],
    ['6\\.6\\.3', ['作答邀请', '确认邀请', 'survey360.report_forward'], '待发邀请都已发送'],
  ])('§%s 的口径：必写 %j，不得写“%s”', (id, must, forbidden) => {
    const text = sub(id);
    for (const phrase of must) expect(text, phrase).toContain(phrase);
    expect(text).not.toContain(forbidden);
  });

  it('盘点表：outbox 行覆盖报告转发；EXIT_ACK 只影响再次提交且仍需确认的申请', () => {
    expect(cell('OUTBOX')).toContain('survey360.report_forward');
    expect(cell('EXIT_ACK')).toContain('再次提交且仍需确认的申请');
  });
});

const fakeKey = () => randomBytes(32);
const text = (key: Buffer) => key.toString('base64');

// 不读、不写回运行环境里已有的密钥：监测在 support/key-env-guard 里先于被测模块安装，收集、各用例、afterAll 清理都在其内。
beforeEach(() => resetKeyEnv(true));
afterEach(() => resetKeyEnv(false));
const setKeys = (current: Buffer, previous?: Buffer) => {
  setKeyEnv('ONBOARDING_CODE_KEY', text(current));
  setKeyEnv('ONBOARDING_CODE_KEY_PREVIOUS', previous && text(previous));
};

describe('AC-SEC-jia6a3-key-inventory 入职公共码：新旧并存与退役', () => {
  const tenantId = randomUUID();

  // 重置的真实路径（撤销旧码 + 签发新码，旧令牌立刻失效）由 AC-EN-BE16-10-codes 覆盖；这里只测密钥原语。
  it('底层原语：旧密钥封存的，新旧并存时可解封并可用新密钥重封；退役后未重封的按暂不可用', () => {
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
    expect(() => openToken(forgotten, tenantId, rowB, 'add_pending')).toThrow(
      expect.objectContaining({ code: 'SERVICE_UNAVAILABLE' }),
    );
  });

  it('滚动重启：只认旧密钥的实例验不了新密钥签的码；先暂停签发，混合期里旧码两边都通', () => {
    const oldKey = fakeKey();
    const newKey = fakeKey();
    setKeys(oldKey);
    const beforeSwitch = mintToken(tenantId);
    setKeys(newKey, oldKey);
    const afterSwitch = mintToken(tenantId);
    expect(parseToken(afterSwitch.token)?.publicId).toBe(afterSwitch.publicId);
    expect(parseToken(beforeSwitch.token)?.publicId).toBe(beforeSwitch.publicId);

    setKeys(oldKey);
    expect(parseToken(afterSwitch.token)).toBeNull(); // 要避免的局面：没有暂停签发，混合期新码时通时不通
    expect(parseToken(beforeSwitch.token)?.publicId).toBe(beforeSwitch.publicId); // 暂停签发时混合期没有新码

    setKeys(oldKey, newKey); // 旧主新备用：两把都能读，仍用旧主签发，只带旧密钥的实例也验得了
    const stillOld = mintToken(tenantId);
    expect(parseToken(afterSwitch.token)?.publicId).toBe(afterSwitch.publicId);
    setKeys(oldKey);
    expect(parseToken(stillOld.token)?.publicId).toBe(stillOld.publicId);
  });
});

describe('AC-SEC-jia6a3-key-inventory 租户备份：底层原语与退役', () => {
  const backup = {
    manifest: { format: 'italent-tenant-backup', formatVersion: BACKUP_FORMAT_VERSION, tenantId: randomUUID() },
    platform: { tenants: [], users: [], systemSettings: [] },
    tables: {},
    jsonNulls: {},
  } as unknown as TenantBackup;

  // 注意：CLI 的 export 是重新查库导出当前数据，不是重封原快照；这里只证明底层原语能做，不代表 CLI 有该操作。
  it('底层原语 sealBackup / openBackup 可用 [新, 旧] 读出并以新密钥重封；退役旧密钥后旧文件报 DECRYPT_FAILED', () => {
    const oldKey = fakeKey();
    const newKey = fakeKey();
    const untouched = sealBackup(backup, oldKey);
    const resealed = sealBackup(openBackup(untouched, [newKey, oldKey]), newKey);
    expect(openBackup(resealed, newKey)).toEqual(backup);
    const failure = expect.objectContaining({ name: 'BackupIntegrityError', reason: 'DECRYPT_FAILED' });
    expect(() => openBackup(untouched, newKey)).toThrow(failure);
  });
});

describe('AC-SEC-jia6a3-key-inventory 邀请 outbox：全部事件共用密钥，旧 kid 退役', () => {
  const kid = (name: string) => [name, fakeKey()] as const;
  const events = ['survey360.answer_invitation', 'survey360.confirm_invitation', 'survey360.report_forward'];

  it.each(events)('%s：新旧 kid 并存仍可解封；去掉旧 kid 后解封失败', (eventType) => {
    const [oldKid, oldBytes] = kid('k1');
    const [newKid, newBytes] = kid('k2');
    const where = { tenantId: randomUUID(), outboxId: randomUUID(), eventType };
    const sealed = sealJson(
      { outboxKeys: new Map([[oldKid, oldBytes]]), outboxCurrent: oldKid },
      { token: 'x' },
      where,
    );
    const both = {
      outboxKeys: new Map([
        [oldKid, oldBytes],
        [newKid, newBytes],
      ]),
      outboxCurrent: newKid,
    };
    expect(openSealed(both, sealed, where).token).toBe('x');
    expect(sealJson(both, { token: 'x' }, where).kid).toBe(newKid);
    const retired = { outboxKeys: new Map([[newKid, newBytes]]), outboxCurrent: newKid };
    expect(() => openSealed(retired, sealed, where)).toThrow(/kid 不在配置里/);
  });
});

describe('AC-SEC-jia6a3-key-inventory 测试没有碰运行环境里的密钥', () => {
  it('监测有效：测试文件自己读写密钥类变量会被记下（对照），其余时候为空', () => {
    expect(violations).toEqual([]);
    void process.env.ZZ_PROBE_KEY;
    process.env.ZZ_PROBE_KEY = 'x';
    expect(violations).toEqual(['get ZZ_PROBE_KEY', 'set ZZ_PROBE_KEY']);
    const seen = process.env.ZZ_PROBE_KEY; // 覆盖层内，不落到真实环境
    expect(violations).toHaveLength(3);
    violations.length = 0;
    expect(seen).toBe('x');
  });

  // 守卫的代理目标不能是原环境：引擎做不变式检查会读目标属性描述符，触发原生环境读取（审查 r3 的 --trace-env 实测）。
  describe('守卫不读原环境里的密钥类变量', () => {
    const secretName = /(KEY|SECRET|PEPPER|HMAC|TOKEN|PASSWORD|SALT)/;
    function install() {
      const probe = `ZZ_PROBE_KEY_${randomUUID().replaceAll('-', '_')}`;
      const base: NodeJS.ProcessEnv = { [probe]: randomUUID(), ZZ_PLAIN_VAR: randomUUID() };
      const reads: string[] = [];
      const counted = new Proxy(base, {
        get: (t, n, r) => (typeof n === 'string' && secretName.test(n) && reads.push(`get ${n}`), Reflect.get(t, n, r)),
        has: (t, n) => (typeof n === 'string' && secretName.test(n) && reads.push(`has ${n}`), Reflect.has(t, n)),
        getOwnPropertyDescriptor: (t, n) => (
          typeof n === 'string' && secretName.test(n) && reads.push(`descriptor ${n}`),
          Reflect.getOwnPropertyDescriptor(t, n)
        ),
      });
      const env = makeGuardedEnv(counted, new Map(), () => undefined);
      return { env, base, probe, reads };
    }

    it('列举、展开、in、读取都不触达原环境的密钥类名字（旧实现：目标即原环境，会被读）', () => {
      const { env, probe, reads } = install();
      void Object.keys(env);
      void { ...env };
      void (probe in env);
      void env[probe];
      void Object.getOwnPropertyDescriptor(env, probe);
      expect(reads).toEqual([]);
    });

    it('列举与展开结果里没有原环境的密钥类名字，也没有它的值', () => {
      const { env, probe, base } = install();
      expect(Object.keys(env)).not.toContain(probe);
      expect(Object.keys({ ...env })).not.toContain(probe);
      expect(probe in env).toBe(false);
      expect(env[probe]).toBeUndefined();
      expect(Object.values(env)).not.toContain(base[probe]);
    });

    it('密钥类名字的读写只落覆盖层；其余名字的读、写、in、delete、列举照常透传', () => {
      const { env, base, probe } = install();
      const before = base[probe];
      env[probe] = 'x';
      expect(env[probe]).toBe('x');
      expect(Object.keys(env)).toContain(probe); // 覆盖层里的名字可见
      expect(base[probe]).toBe(before);
      delete env[probe];
      expect(probe in env).toBe(false);
      expect(base[probe]).toBe(before);
      expect('ZZ_PLAIN_VAR' in env && Object.keys(env)).toContain('ZZ_PLAIN_VAR');
      expect(env.ZZ_PLAIN_VAR).toBe(base.ZZ_PLAIN_VAR);
      env.ZZ_PLAIN_NEW = '1';
      expect(base.ZZ_PLAIN_NEW).toBe('1');
      expect(Object.keys({ ...env })).toContain('ZZ_PLAIN_NEW');
      delete env.ZZ_PLAIN_NEW;
      expect('ZZ_PLAIN_NEW' in base).toBe(false);
    });
  });
});
