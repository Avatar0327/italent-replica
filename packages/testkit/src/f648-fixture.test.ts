import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql, withPlatform, withTenant } from '@italent/db';
import { describe, expect, it } from 'vitest';
import { needsConfirmationRelations, prepareConfirmationRelations } from './f648-fixture.js';
import { testDbMode } from './test-db.js';
import { useTestDb } from './vitest.js';

const acceptanceFile = (name: string) =>
  fileURLToPath(new URL(`../../../tests/acceptance/${name}.test.ts`, import.meta.url));
const unknownConfirmationFile = acceptanceFile('AC-NEW-confirmation');
const registeredFile = 'AC-TRF-F181a-draft-guard';
const originalProbeEnv = process.env.F648_READ_PROBE;
async function withProbeEnv<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  const saved = process.env.F648_READ_PROBE;
  if (value === undefined) delete process.env.F648_READ_PROBE;
  else process.env.F648_READ_PROBE = value;
  let pending: Promise<T>;
  try {
    // 夹具在首次异步等待前就读完开关，所以拿到 Promise 立即恢复；用例超时后下一条不会读到本次的值。
    pending = run();
  } finally {
    if (saved === undefined) delete process.env.F648_READ_PROBE;
    else process.env.F648_READ_PROBE = saved;
  }
  return pending;
}
const rows = (result: unknown): unknown[] => (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows);

it('DEC-1239：只有登记的验收文件才可推迟建模', () => {
  expect(needsConfirmationRelations(undefined)).toBe(true);
  for (const file of ['AC-360-F648-relation-store', 'AC-360-R2-access', 'AC-EMP-F058-avatar-token', 'AC-TEN-06']) {
    expect(needsConfirmationRelations(acceptanceFile(file))).toBe(true);
  }
  expect(needsConfirmationRelations(acceptanceFile(registeredFile))).toBe(false);
});

it('未登记的新确认验收文件默认真维护', () => {
  expect(needsConfirmationRelations(unknownConfirmationFile)).toBe(true);
});

it('相同文件名但完整路径不匹配时保持真维护', () => {
  expect(needsConfirmationRelations(`tests/acceptance/${registeredFile}.test.ts`)).toBe(true);
  expect(needsConfirmationRelations(acceptanceFile(`nested/${registeredFile}`))).toBe(true);
  expect(needsConfirmationRelations(acceptanceFile(registeredFile) + '/')).toBe(true);
});

describe.skipIf(testDbMode() !== 'pg')('DEC-1239：PG 新文件默认真维护', () => {
  const database = useTestDb({ confirmationRelations: true });
  const unreadableTestPath = () => {
    throw new Error('测试路径元数据不可读');
  };
  it.each([
    { scenario: '未登记文件', readPath: () => unknownConfirmationFile },
    { scenario: '判定出错', readPath: unreadableTestPath },
  ])('$scenario 保持四个维护触发器为 O', async ({ readPath }) => {
    const handle = database();
    await prepareConfirmationRelations(handle, readPath);
    const triggers = (await handle.db.execute(sql`
      SELECT tgname, tgenabled FROM pg_trigger
      WHERE (tgrelid, tgname) IN (
        ('public.tenants'::regclass, 'f648_relation_tenant_insert'),
        ('public.org_versions'::regclass, 'f648_source_org'),
        ('public.employment_timeline'::regclass, 'f648_source_timeline'),
        ('public.employment_payload_versions'::regclass, 'f648_source_snapshot')
      ) ORDER BY tgname
    `)) as readonly unknown[];
    expect([...triggers]).toEqual([
      { tgname: 'f648_relation_tenant_insert', tgenabled: 'O' },
      { tgname: 'f648_source_org', tgenabled: 'O' },
      { tgname: 'f648_source_snapshot', tgenabled: 'O' },
      { tgname: 'f648_source_timeline', tgenabled: 'O' },
    ]);
  });
});

describe('DEC-1236 / DEC-1256：PG 与 PGlite 确认关系夹具', () => {
  const database = useTestDb({ confirmationRelations: true });
  it('推迟建模后，意外读取必须令该文件失败', async () => {
    const handle = database();
    const { db } = handle;
    const tenant = randomUUID();
    // 读探针默认关（DEC-1295）；这里显式打开，保留“意外读取令该文件失败”的能力。
    const check = await prepareConfirmationRelations(handle, () => acceptanceFile(registeredFile), {
      readProbe: true,
    });
    if (!check) throw new Error('已登记文件未使用推迟建模夹具');
    await withPlatform(db, (tx) =>
      tx.execute(sql`INSERT INTO tenants(id, code, name) VALUES (${tenant}, ${tenant}, '合成租户')`),
    );
    const [storage] = rows(
      await db.execute(sql`
      SELECT f648_relation.tenant_read_table(${tenant}::uuid) IS NULL AS missing
    `),
    );
    expect(storage).toEqual({ missing: true });
    await expect(check()).resolves.toBeUndefined();
    await expect(
      withTenant(db, tenant, (tx) =>
        tx.execute(sql`
        SELECT public.f648_relation_counts(${tenant}::uuid, ${randomUUID()}::uuid, '2026-10-01'::date)
      `),
      ),
    ).rejects.toMatchObject({ cause: { code: '55000' } });
    await expect(check()).rejects.toThrow('请使用 useTestDb');
  });
});

// r11 / DEC-1295：F-648 专用探针默认关。无关用例的普通会话不装执行器钩子，也不建读探针。
describe('F-648 探针默认关闭（无关用例走与 main 一致的路径）', () => {
  const database = useTestDb({ confirmationRelations: true });
  const unrelatedRegisteredFile = 'AC-TRF-65-same-value';

  const assertDefaultOff = async () => {
    const handle = database();
    // 默认用例只在自己内部清掉开发者全局变量，结束（含失败）后恢复原值
    const check = await withProbeEnv(undefined, () =>
      prepareConfirmationRelations(handle, () => acceptanceFile(unrelatedRegisteredFile)),
    );
    const [state] = rows(
      await handle.db.execute(sql`
      SELECT to_regclass('f648_relation.test_confirmation_read') IS NOT NULL AS probe_sequence,
        pg_get_functiondef('public.f648_relation_counts(uuid,uuid,date)'::regprocedure) LIKE '%nextval%'
          AS probe_function,
        (SELECT tgenabled FROM pg_trigger WHERE tgname = 'f648_source_org') AS source_trigger
    `),
    );
    expect(state).toEqual({ probe_sequence: false, probe_function: false, source_trigger: 'D' });
    expect(check).toBeUndefined();
  };

  it('登记的无关用例只推迟维护，不建读探针序列、不替换读函数、也没有收尾检查', assertDefaultOff);

  // r12 / 审查 r11 P2-1：开发者全局设了 F648_READ_PROBE=1 时，默认用例不得因继承变量而误报
  it('开发者环境已设 F648_READ_PROBE=1 时，默认关闭用例仍通过', async () => {
    await withProbeEnv('1', assertDefaultOff);
    expect(process.env.F648_READ_PROBE).toBe(originalProbeEnv);
  });
});

// r12：显式开启（环境变量）仍要真正建出探针，防止默认用例的清变量把开关本身测没了
describe('F-648 探针显式开启（F648_READ_PROBE=1）', () => {
  const database = useTestDb({ confirmationRelations: true });

  it('设了环境变量且未传参数时创建探针序列、替换读函数并返回收尾检查', async () => {
    const handle = database();
    const check = await withProbeEnv('1', () =>
      prepareConfirmationRelations(handle, () => acceptanceFile('AC-TRF-65-same-value')),
    );
    const [state] = rows(
      await handle.db.execute(sql`
      SELECT to_regclass('f648_relation.test_confirmation_read') IS NOT NULL AS probe_sequence,
        pg_get_functiondef('public.f648_relation_counts(uuid,uuid,date)'::regprocedure) LIKE '%nextval%'
          AS probe_function
    `),
    );
    expect(state).toEqual({ probe_sequence: true, probe_function: true });
    expect(typeof check).toBe('function');
  });
});

// r13 / 审查 r12 P3：用例超时后 vitest 会接着跑下一条，环境变量必须在 run() 同步部分结束时就恢复，
// 不能等数据库 Promise 落定。
describe('F-648 withProbeEnv 的恢复时序', () => {
  it('run() 还在等待时环境变量已经恢复，不会漏给下一条用例', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // 临时值必须与调用前的值不同，否则进程启动时已设 F648_READ_PROBE=1 的模式下，没恢复也会断言成立（r14）
    const before = process.env.F648_READ_PROBE;
    const pending = withProbeEnv(before === '1' ? undefined : '1', () => gate);
    try {
      expect(process.env.F648_READ_PROBE).toBe(before);
    } finally {
      release();
      await pending;
    }
  });
});

describe.skipIf(testDbMode() !== 'pg')('F-648 探针默认关闭：普通会话不预载 auto_explain', () => {
  const database = useTestDb({ confirmationRelations: true });
  it('普通会话没有加载 auto_explain 执行器钩子', async () => {
    const [session] = rows(
      await database().db.execute(sql`
      SELECT current_setting('auto_explain.log_min_duration', true) IS NULL AS not_loaded
    `),
    );
    expect(session).toEqual({ not_loaded: true });
  });
});
