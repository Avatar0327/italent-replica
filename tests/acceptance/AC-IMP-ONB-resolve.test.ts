import { randomUUID } from 'node:crypto';
import type { Authorizer } from '@italent/api';
import { sql, withTenant, type Db, type Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it, vi } from 'vitest';
import { ImportKindRegistry, type ImportReader } from '../../apps/api/src/modules/employment/import-kind.js';
import { cleanOnboardCell } from '../../apps/api/src/modules/employment/onboard-import.js';
import { resolveOnboardRows } from '../../apps/api/src/modules/employment/onboard-resolve.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { registerScopeProvider, type ModuleScope } from '../../apps/api/src/modules/permission/module-access.js';
import { employmentSession } from './AC-EMP-support.js';
import { forceDisableOrg } from './AC-EST-support.js';
import { exitWorld } from './AC-EXIT-support.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const day = '2026-09-23';
const before = '2026-09-22';
const after = '2026-09-24';
const row = (rowNo: number, extra: Record<string, string> = {}) => ({
  rowNo,
  values: { B: 'src' + rowNo, C: 'C' + rowNo, D: '合成人员', E: `u${rowNo}@example.com`, F: 'ORG', G: day, ...extra },
});
const issue = (column: string, reason = 'REF_NOT_FOUND') => ({ column, reason });
const disabled = (column: string) => issue(column, 'REF_DISABLED');
const invalid = (column: string) => issue(column, 'VALIDATION_FAILED');
const failed = issue('AB', 'MANAGER_ROW_FAILED');
const all: ModuleScope = { all: true, hasDataPermission: true, orgIds: [], personIds: [] };

async function fixture(db: Db) {
  const s = await exitWorld(db, 'onboard-resolve');
  const tenantId = s.tenant.id;
  const ctx: ImportReader = {
    tenantId,
    userId: s.user.id,
    timezone: 'Asia/Shanghai',
    clock: () => new Date('2026-09-24T16:30:00Z'),
    authorize: () => true,
    kinds: new ImportKindRegistry(),
  };
  const org = async (code: string, establishedOn = before) =>
    (await s.org('合成部门' + code, { code, establishedOn })).id;
  const departmentId = await org('ORG');
  const other = await org('OTHER');
  const same = await org('SAME');
  const off = await org('OFF');
  await org('START', day);
  await forceDisableOrg(db, tenantId, off, day);
  const positionId = randomUUID();
  const postId = randomUUID();
  const levelId = randomUUID();
  const post2 = randomUUID();
  const revised = randomUUID();
  const employmentType = randomUUID();
  const hire = async (code: string, effectiveDate = day) => {
    const e = await s.employee('合成上级', code);
    const body = { kind: 'hire', mode: 'direct', effectiveDate, fields: { departmentId } };
    await s.business(e.id, body, e.revision);
    return e.id;
  };
  const boss = await hire('BOSS');
  const late = await hire('LATE', after);
  const dotted = await hire('İ');
  const circled = await hire('Ⓐ');
  const { employee: left } = await s.seedExitBusiness();
  await withTenant(db, tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO org_import_mappings(tenant_id,source_code,org_id) VALUES
      (${tenantId},'mapped',${departmentId}),(${tenantId},'SAME',${same}),(${tenantId},'OTHER',${off}),
      (${tenantId},'OFF',${other}),(${tenantId},'onlyOff',${off})`);
    await tx.execute(sql`INSERT INTO job_post_objects(tenant_id,id) VALUES
      (${tenantId},${postId}),(${tenantId},${post2}),(${tenantId},${revised})`);
    await tx.execute(sql`INSERT INTO job_post_versions(tenant_id,object_id,version_no,code,name,start_date) VALUES
      (${tenantId},${postId},1,'POST','合成职务',${day}),(${tenantId},${post2},1,'POST2','其他职务',${day})`);
    await tx.execute(sql`INSERT INTO job_post_versions
      (tenant_id,object_id,version_no,code,name,start_date,enabled) VALUES
      (${tenantId},${revised},1,'REV','旧职务',${before},true),
      (${tenantId},${revised},2,'REV','启用',${day},true),
      (${tenantId},${revised},3,'REV','停用',${day},false)`);
    await tx.execute(sql`INSERT INTO job_position_objects(tenant_id,id) VALUES (${tenantId},${positionId})`);
    await tx.execute(sql`INSERT INTO job_position_versions
      (tenant_id,object_id,version_no,code,name,start_date,org_id,post_id)
      VALUES (${tenantId},${positionId},1,'POS','合成职位',${day},${departmentId},${postId})`);
    await tx.execute(sql`INSERT INTO job_level_objects(tenant_id,id) VALUES (${tenantId},${levelId})`);
    await tx.execute(sql`INSERT INTO job_level_versions(tenant_id,object_id,version_no,code,name,start_date,level)
      VALUES (${tenantId},${levelId},1,'LEVEL','合成职级',${day},1)`);
    await tx.execute(sql`INSERT INTO job_import_mappings(tenant_id,kind,source_code,position_id,post_id,level_id)
      VALUES (${tenantId},'positions','mapPos',${positionId},NULL,NULL),
        (${tenantId},'posts','mapPost',NULL,${postId},NULL),(${tenantId},'levels','mapLevel',NULL,NULL,${levelId})`);
    await tx.execute(sql`INSERT INTO employment_types(tenant_id,id,name,effective_date,enabled) VALUES
      (${tenantId},${employmentType},'合成关系',${before},true),(${tenantId},gen_random_uuid(),'已停用',${before},false)`);
    const batch = randomUUID();
    await tx.execute(sql`INSERT INTO exit_import_batches (tenant_id,id,kind,command_id,submitted_by,file_name,total)
      VALUES (${tenantId},${batch},'onboard',${batch},${ctx.userId},'test.xlsx',1)`);
    await tx.execute(sql`INSERT INTO employee_import_mappings(tenant_id,source_code,employee_id,batch_id) VALUES
      (${tenantId},'Source',${boss},${batch}),(${tenantId},'BOSS',${late},${batch})`);
  });
  const read = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(db, tenantId, fn, { accessMode: 'read only' });
  const run = (rows: ReturnType<typeof row>[], overrides: Partial<ImportReader> = {}) =>
    read((tx) => resolveOnboardRows(tx, { ...ctx, ...overrides }, rows));
  const ids = { departmentId, positionId, postId, levelId, employmentType };
  return { read, run, ctx, ids, other, same, off, boss, late, left, dotted, circled };
}

let x: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  x = await fixture(database().db);
});

it('AC-IMP-ONB V1 工号判重、上级匹配与库内工号一律取本库 lower，源编码保留大小写', async () => {
  for (const [upper, lower, id] of [
    ['İ', 'i', x.dotted],
    ['Ⓐ', 'ⓐ', x.circled],
  ] as const) {
    const equal = await x.read(
      async (tx) =>
        rowsOf<{ equal: boolean }>(await tx.execute(sql`SELECT lower(${upper})=lower(${lower}) AS equal`))[0]!.equal,
    );
    const pair = await x.run([row(2, { C: upper }), row(3, { C: lower })]);
    const duplicate = equal ? [issue('C', 'DUPLICATE_IN_FILE')] : [];
    expect(pair.map((r) => r.errors)).toEqual([duplicate, duplicate]);
    expect(await x.run([row(2, { AB: lower }), row(3, { C: upper })])).toMatchObject([
      { managerRowNo: equal ? 3 : null, errors: equal ? [] : [issue('AB')] },
      { errors: [], byCode: id },
    ]);
    const stored = await x.run([row(2, { C: lower })]);
    expect(stored[0]?.byCode).toBe(equal ? id : undefined);
    const manager = await x.run([row(2, { AB: lower })]);
    expect(manager[0]?.ids.directManagerId).toBe(equal ? id : undefined);
    expect(manager[0]?.errors).toEqual(equal ? [] : [issue('AB')]);
  }
  const rows = await x.run([row(2, { B: 'Source' }), row(3, { B: 'source' }), row(4, { AB: 'SOURCE' })]);
  expect(rows[0]?.bySource).toBe(x.boss);
  expect(rows[1]?.bySource).toBeUndefined();
  expect(rows[1]?.errors).toEqual([]);
  expect(rows[2]?.errors).toEqual([issue('AB')]);
});

it('AC-IMP-ONB V2 清理原始行只替换零字符和孤立代理项', () => {
  expect(cleanOnboardCell('𠮷\0中\uD800文\uDC00')).toBe('𠮷�中�文�');
});

it('AC-IMP-ONB V2 非法字符不进 SQL，按列报错', async () => {
  const cells = ['C', 'AB', 'D', 'F', 'A'].flatMap((column) =>
    ['\0', '\uD800', '\uDC00'].map((ch) => ({ column, text: 'a' + ch + 'b' })),
  );
  const bad = cells.map(({ column, text }, i) => row(i + 1, { [column]: text }));
  const result = await x.run([...bad, row(21, { C: '𠮷', D: '𠮷' })]);
  expect(result.map((r) => r.errors)).toEqual([...cells.map(({ column }) => [issue(column, 'INVALID_FORMAT')]), []]);
});

const full = { H: 'POS', I: 'POST', J: 'LEVEL', AA: '合成关系', M: '110000', W: '440000', AB: 'Source' };
it('AC-IMP-ONB V3 映射与业务码同查、同对象去重、不同对象歧义、停用与缺失分列', async () => {
  const ids = { ...x.ids, directManagerId: x.boss };
  expect(
    await x.run([
      row(2, full),
      row(3, { ...full, F: 'mapped', H: 'mapPos', I: 'mapPost', J: 'mapLevel' }),
      row(4, { F: 'SAME' }),
      row(5, { F: 'OTHER' }),
      row(6, { F: 'missing' }),
      row(7, { AA: '已停用', M: '110101', W: '999999' }),
      row(8, { AA: '缺失', AB: 'BOSS' }),
    ]),
  ).toMatchObject([
    { ids, errors: [] },
    { ids, errors: [] },
    { ids: { departmentId: x.same }, errors: [] },
    { errors: [issue('F', 'REF_AMBIGUOUS')] },
    { errors: [issue('F')] },
    { errors: [issue('M'), issue('W'), disabled('AA')] },
    { errors: [issue('AA'), issue('AB', 'REF_AMBIGUOUS')] },
  ]);
});

function scoped(scopes: Record<string, ModuleScope>, deny?: string): Authorizer {
  const authorize: Authorizer = (r) => r.action !== 'object.view' || r.resource !== deny;
  registerScopeProvider(authorize, {
    authorize: async (r) => authorize(r),
    scope: async (q, tx) => {
      expect(tx).toBeDefined();
      expect(q.objectCode).not.toBe(deny);
      return scopes[q.objectCode!] ?? all;
    },
    fields: async () => new Set(),
  });
  return authorize;
}

it('AC-IMP-ONB V4 D-02/D-09 范围外不披露，范围内有效业务码或映射均可独立命中', async () => {
  const limited = (id: string): ModuleScope => ({
    ...all,
    all: false,
    terms: [{ dimension: 'organization', orgIds: [id], personIds: [] }],
  });
  const org = MODULE_OBJECTS.organization.code;
  const position = MODULE_OBJECTS.jobPosition.code;
  const employee = MODULE_OBJECTS.employee.code;
  const authorize = scoped({ [org]: limited(x.other), [position]: limited(x.other), [employee]: limited(x.other) });
  const result = await x.run(
    [
      row(2, { F: 'OTHER' }),
      row(3, { F: 'OFF' }),
      row(4, { F: 'onlyOff' }),
      row(5, { F: 'absent' }),
      row(6, { F: 'OTHER', H: 'POS', AB: 'LATE', C: 'boss', B: 'Source' }),
    ],
    { authorize },
  );
  expect(result).toMatchObject([
    { ids: { departmentId: x.other }, errors: [] },
    { ids: { departmentId: x.other }, errors: [] },
    { errors: [issue('F')] },
    { errors: [issue('F')] },
    { errors: [issue('H'), issue('AB')] },
  ]);
  expect(result[4]?.byCode).toBeUndefined();
  expect(result[4]?.bySource).toBeUndefined();
  const offOnly = scoped({ [org]: limited(x.off) });
  expect((await x.run([row(2, { F: 'OTHER' })], { authorize: offOnly }))[0]?.errors).toEqual([issue('F')]);
  const hidden = await x.run([row(2, { H: 'POS' }), row(3, { H: 'missing' })], { authorize: scoped({}, position) });
  expect(hidden.map((r) => r.errors)).toEqual([[issue('H')], [issue('H')]]);
  expect(hidden[0]?.ids).toEqual({ departmentId: x.ids.departmentId });
});

it('AC-IMP-ONB V5 T-03 其他租户的组织 id、映射和业务码均不可见', async () => {
  const db = database().db;
  const s = await employmentSession(db, 'onboard-other');
  const org = await s.org('合成外租户', { code: 'FOREIGN', establishedOn: before });
  await withTenant(db, s.tenant.id, (tx) =>
    tx.execute(sql`INSERT INTO org_import_mappings
    (tenant_id,source_code,org_id) VALUES (${s.tenant.id},'foreignMap',${org.id})`),
  );
  const result = await x.run([org.id, 'foreignMap', 'FOREIGN'].map((F, i) => row(i + 2, { F })));
  expect(result.map((r) => r.errors)).toEqual([[issue('F')], [issue('F')], [issue('F')]]);
});

it('AC-IMP-ONB V6 DEC-1596 启用日前、当天、后一天，按下属日期独立选版', async () => {
  for (const [column, code] of [
    ['F', 'START'],
    ['H', 'POS'],
    ['I', 'POST'],
    ['J', 'LEVEL'],
  ] as const) {
    const rows = await x.run([before, day, after].map((G, i) => row(i + 2, { G, [column]: code })));
    expect(
      rows.map((r) => r.errors),
      column,
    ).toEqual([[disabled(column)], [], []]);
  }
  const rows = await x.run([
    row(2, { F: 'onlyOff' }),
    row(3, { F: 'SAME', H: 'POS', I: 'POST2' }),
    row(4, { H: 'POS', I: 'POST2' }),
    row(5, { F: 'missing', H: 'missing' }),
    row(6, { H: 'missing', I: 'POST2' }),
    row(7, { I: 'REV', G: before }),
    row(8, { I: 'REV' }),
  ]);
  expect(rows.map((r) => r.errors)).toEqual([
    [disabled('F')],
    [invalid('H')],
    [invalid('I')],
    [issue('F')],
    [issue('H')],
    [],
    [disabled('I')],
  ]);
});

it('AC-IMP-ONB V6 上级以本人入职日判在职，文件内先于库内，离职前后的任职区间分开判', async () => {
  expect(
    await x.run([row(2, { AB: 'late' }), row(3, { C: 'Late', G: after }), row(4, { AB: 'src3', G: after })]),
  ).toMatchObject([
    { errors: [invalid('AB')], managerRowNo: 3, level: 1 },
    { errors: [], level: 0 },
    { errors: [], managerRowNo: 3, level: 1 },
  ]);
  expect(
    await x.run([
      row(2, { AB: 'late' }),
      row(3, { AB: 'LATE', G: after }),
      row(4, { AB: x.left.code }),
      row(5, { AB: 'boss' }),
      row(6, { AB: 'Source', G: before }),
    ]),
  ).toMatchObject([
    { errors: [invalid('AB')] },
    { errors: [], ids: { directManagerId: x.late } },
    { errors: [invalid('AB')] },
    { errors: [], ids: { directManagerId: x.boss } },
    { errors: [invalid('AB')] },
  ]);
});

it('AC-IMP-ONB V7 P-07 同一时刻 UTC 尚未跨日，租户已到次日', async () => {
  const rows = [row(2, { G: '2026-09-25' })];
  expect(await x.run(rows)).toMatchObject([{ errors: [] }]);
  expect(await x.run(rows, { timezone: 'UTC' })).toMatchObject([{ errors: [issue('G', 'DATE_IN_FUTURE')] }]);
});

it('AC-IMP-ONB V8 P-09/P-12 环、重复、上级命中两人，均标明列号', async () => {
  const cycle = issue('AB', 'MANAGER_CYCLE');
  const duplicate = ['B', 'C', 'E'].map((column) => issue(column, 'DUPLICATE_IN_FILE'));
  const result = await x.run([
    row(2, { AB: 'c3' }),
    row(3, { AB: 'C2' }),
    row(4),
    row(5, { B: 'src4', C: 'c4', E: 'U4@example.com' }),
    row(6, { B: 'C7' }),
    row(7),
    row(8, { AB: 'C7' }),
    row(9, { AB: 'C2' }),
  ]);
  expect(result.map((r) => r.errors)).toEqual([
    [cycle],
    [cycle],
    duplicate,
    duplicate,
    [],
    [],
    [issue('AB', 'REF_AMBIGUOUS')],
    [failed],
  ]);
});

it('AC-IMP-ONB V8 P-10 上级解析或查库失败均向下传两层，跨组也生效', async () => {
  for (const parent of [row(4, { D: '' }), row(4, { F: 'missing' })]) {
    const rows = [
      row(2, { AB: 'c3' }),
      row(3, { AB: 'src4' }),
      ...Array.from({ length: 198 }, (_, i) => row(i + 5)),
      parent,
    ];
    const result = await x.run(rows);
    expect(result.slice(0, 2)).toMatchObject([
      { managerRowNo: 3, level: 2, errors: [failed] },
      { managerRowNo: 4, level: 1, errors: [failed] },
    ]);
    expect(result.at(-1)?.errors).toHaveLength(1);
  }
});

it('AC-IMP-ONB V9/V10 READ ONLY 全量引用，200 行与 1 行等次，201 行至多再加一组', async () => {
  const count = (n: number) =>
    x.read(async (tx) => {
      const mode = rowsOf<{ transaction_read_only: string }>(await tx.execute(sql`SHOW transaction_read_only`));
      expect(mode[0]?.transaction_read_only).toBe('on');
      const execute = vi.spyOn(tx, 'execute');
      const select = vi.spyOn(tx, 'select');
      const input = Array.from({ length: n }, (_, i) => row(i + 2, { ...full, G: i % 2 ? day : after }));
      const result = await resolveOnboardRows(tx, x.ctx, input);
      expect(result).toHaveLength(n);
      expect(result.every((r) => !r.errors.length && r.ids.directManagerId === x.boss)).toBe(true);
      return execute.mock.calls.length + select.mock.calls.length;
    });
  const one = await count(1);
  expect(one).toBeGreaterThan(0);
  expect(await count(200)).toBe(one);
  const next = await count(201);
  expect(next).toBeGreaterThan(one);
  expect(next).toBeLessThanOrEqual(2 * one);
});

it('AC-IMP-ONB V6 DEC-139 部门入职日可用、次日停用，整段不可任职', async () => {
  const [result] = await x.run([row(2, { F: 'onlyOff', G: before })]);
  expect(result?.errors).toEqual([disabled('F')]);
  expect(result?.ids.departmentId).toBeUndefined();
});

async function reuseFixture(db: Db) {
  const { tenantId, userId, clock } = x.ctx;
  const api = tenantApi(db, { clock });
  const path = '/api/tenant/org/organizations';
  async function department(name: string, establishedOn: string) {
    const response = await api.request('POST', path, {
      tenant: tenantId,
      user: userId,
      ifMatch: 0,
      body: { name, establishedOn, code: 'DA', parents: { admin: { parentId: tenantId } } },
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string; revision: number };
  }
  const first = await department('合成甲部门', before);
  const changed = await api.request('PATCH', path + '/' + first.id, {
    tenant: tenantId,
    user: userId,
    ifMatch: first.revision,
    body: { code: 'DA2', effectiveDate: day },
  });
  expect(changed.status, await changed.clone().text()).toBe(200);
  const second = await department('合成乙部门', after);

  const oldPost = randomUUID();
  const newPost = randomUUID();
  const laterPost = randomUUID();
  const oldLevel = randomUUID();
  const newLevel = randomUUID();
  await withTenant(db, tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO job_post_objects(tenant_id,id) VALUES
      (${tenantId},${oldPost}),(${tenantId},${newPost}),(${tenantId},${laterPost})`);
    await tx.execute(sql`INSERT INTO job_post_versions
      (tenant_id,object_id,version_no,code,name,start_date,stop_date) VALUES
      (${tenantId},${oldPost},1,'RP','合成旧职务',${before},${before}),
      (${tenantId},${newPost},1,'RP','合成新职务',${day},'9999-12-31'),
      (${tenantId},${laterPost},1,'LATER','合成未启用职务',${after},'9999-12-31')`);
    await tx.execute(sql`INSERT INTO job_level_objects(tenant_id,id) VALUES
      (${tenantId},${oldLevel}),(${tenantId},${newLevel})`);
    await tx.execute(sql`INSERT INTO job_level_versions
      (tenant_id,object_id,version_no,code,name,start_date,stop_date,level) VALUES
      (${tenantId},${oldLevel},1,'RL','合成旧职级',${before},${day},1),
      (${tenantId},${newLevel},1,'RL','合成新职级',${after},'9999-12-31',2)`);
    // 旧对象同时靠映射命中，即使已失效也不能在选择当天持有者时被去掉。
    await tx.execute(sql`INSERT INTO job_import_mappings(tenant_id,kind,source_code,level_id)
      VALUES (${tenantId},'levels','RL',${oldLevel})`);

    async function position(
      code: string,
      postId: string,
      start: string,
      stop = '9999-12-31',
      orgId = x.ids.departmentId,
      enabled = true,
    ) {
      const id = randomUUID();
      await tx.execute(sql`INSERT INTO job_position_objects(tenant_id,id) VALUES (${tenantId},${id})`);
      await tx.execute(sql`INSERT INTO job_position_versions
        (tenant_id,object_id,version_no,code,name,start_date,stop_date,org_id,post_id,enabled)
        VALUES (${tenantId},${id},1,${code},${'合成职位' + code},${start},${stop},${orgId},${postId},${enabled})`);
      return id;
    }
    const [revised] = rowsOf<{ object_id: string }>(
      await tx.execute(sql`SELECT object_id FROM job_post_versions
      WHERE tenant_id=${tenantId} AND code='REV' AND version_no=1`),
    );
    await position('IMPLICIT', revised!.object_id, before);
    await position('EXPIRED', oldPost, before);
    await position('FUTURE', laterPost, day);
    await position('DISABLED', revised!.object_id, before, before);
    await position('CUT', oldPost, before, before, x.other);
    await position('CUT', newPost, day, '9999-12-31', x.ids.departmentId, false);
    await position('REUSE', oldPost, before, before, x.other);
    await position('REUSE', newPost, day);
  });
  return { first, second, oldPost, newPost, oldLevel };
}

let reuse: Awaited<ReturnType<typeof reuseFixture>>;
beforeAll(async () => {
  reuse = await reuseFixture(database().db);
});

it('AC-IMP-ONB DEC-1602 P2-1 部门改码后让出 DA，前后入职各取当天持有者', async () => {
  expect(await x.run([row(2, { F: 'DA', G: before }), row(3, { F: 'DA', G: after })])).toMatchObject([
    { errors: [], ids: { departmentId: reuse.first.id } },
    { errors: [], ids: { departmentId: reuse.second.id } },
  ]);
});

it('AC-IMP-ONB DEC-1602 P2-1 同一职务编码在失效日取旧职务、次日取新职务', async () => {
  expect(await x.run([row(2, { I: 'RP', G: before }), row(3, { I: 'RP', G: day })])).toMatchObject([
    { errors: [], ids: { postId: reuse.oldPost } },
    { errors: [], ids: { postId: reuse.newPost } },
  ]);
});

it('AC-IMP-ONB DEC-1602 P2-1 职级在入职日持码，忽略首版未到启用日的同码对象', async () => {
  expect(await x.run([row(2, { J: 'RL' })])).toMatchObject([{ errors: [], ids: { levelId: reuse.oldLevel } }]);
});

it('AC-IMP-ONB DEC-1602 P2-1 稳定映射仍命中旧职级，当天业务码已给新职级，保留歧义', async () => {
  expect(await x.run([row(2, { J: 'RL', G: after })])).toMatchObject([
    { errors: [issue('J', 'REF_AMBIGUOUS')], ids: { departmentId: x.ids.departmentId } },
  ]);
});

it('AC-IMP-ONB DEC-1602 P2-1 当天没有持有者，未设立与已失效仍为 REF_DISABLED', async () => {
  const results = await x.run([row(2, { I: 'LATER' }), row(3, { H: 'DISABLED' })]);
  expect(results.map((r) => r.errors)).toEqual([[disabled('I')], [disabled('H')]]);
});

it('AC-IMP-ONB DEC-1602 P2-1 已停用但仍持码的职位排除过期对象，停用和歧义分开判', async () => {
  expect(await x.run([row(2, { H: 'CUT' }), row(3, { H: 'REUSE' })])).toMatchObject([
    { errors: [disabled('H')] },
    { errors: [] },
  ]);
});

it('AC-IMP-ONB DEC-1602 P2-1 DEC-1456 被排除的旧职位在范围外，仍遮蔽停用原因', async () => {
  const authorize = scoped({
    [MODULE_OBJECTS.jobPosition.code]: {
      ...all,
      all: false,
      terms: [{ dimension: 'organization', orgIds: [x.ids.departmentId], personIds: [] }],
    },
  });
  const input = [row(2, { H: 'CUT' }), row(3, { H: 'REUSE' })];
  const results = await x.run(input, { authorize });
  expect(results[0]?.errors).toEqual([issue('H')]);
  expect(results[0]?.ids).toEqual({ departmentId: x.ids.departmentId });
  expect(results[1]?.errors).toEqual([]);
  expect(results[1]?.ids.positionId).toBeDefined();
});

it.each([
  ['同日末版已停用', 'IMPLICIT'],
  ['已失效', 'EXPIRED'],
  ['尚未启用', 'FUTURE'],
])('AC-IMP-ONB DEC-1602 P2-2 只填职位，自带职务%s，两种查看权回执逐字一致', async (_, H) => {
  const input = [row(2, { H })];
  const visible = await x.run(input);
  const hidden = await x.run(input, { authorize: scoped({}, MODULE_OBJECTS.jobPost.code) });
  expect(JSON.stringify(hidden)).toBe(JSON.stringify(visible));
  expect(visible[0]?.errors).toEqual([invalid('H')]);
  expect(visible[0]?.ids.postId).toBeUndefined();
  expect(visible[0]?.data?.postCode).toBeUndefined();
});

it('AC-IMP-ONB DEC-1602 P2-2 自带职务当天可用，后续停用不影响，隐藏职务不影响', async () => {
  const input = [row(2, { H: 'IMPLICIT', G: before }), row(3, { H: 'FUTURE', G: after })];
  const result = await x.run(input);
  expect(result.map((r) => r.errors)).toEqual([[], []]);
  expect(JSON.stringify(await x.run(input, { authorize: scoped({}, MODULE_OBJECTS.jobPost.code) }))).toBe(
    JSON.stringify(result),
  );
});

it('AC-IMP-ONB DEC-1602 P2-2 职位未解析或归属不符不叠加，显式 I 列仍按职务报错', async () => {
  const rows = await x.run([
    row(2, { H: 'DISABLED' }),
    row(3, { H: 'missing' }),
    row(4, { F: 'SAME', H: 'IMPLICIT' }),
    row(5, { H: 'IMPLICIT', I: 'REV' }),
    row(6, { H: 'IMPLICIT', I: 'POST' }),
  ]);
  expect(rows.map((r) => r.errors)).toEqual([
    [disabled('H')],
    [issue('H')],
    [invalid('H')],
    [disabled('I')],
    [invalid('I')],
  ]);
});

function visibleOrgs(orgIds: string[]): ModuleScope {
  return { ...all, all: false, terms: [{ dimension: 'organization', orgIds, personIds: [] }] };
}

it('AC-IMP-ONB DEC-1605 H 列范围外职位是否在入职日持码，整行均为同一 REF_NOT_FOUND 回执', async () => {
  const { tenantId, userId, clock } = x.ctx;
  const { departmentId, positionId } = x.ids;
  const db = database().db;
  const api = tenantApi(db, { clock });
  const code = 'R2POS';
  async function create(kind: 'posts' | 'positions', body: object) {
    const response = await api.request('POST', '/api/tenant/job/' + kind, {
      tenant: tenantId,
      user: userId,
      ifMatch: 0,
      body,
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }
  const postId = await create('posts', { name: '合成职务甲乙', code: 'R2POST', startDate: before });
  const position = (name: string, orgId: string, startDate: string, stopDate?: string) =>
    create('positions', { name, code, orgId, postId, startDate, stopDate });
  await withTenant(db, tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO job_import_mappings(tenant_id,kind,source_code,position_id)
      VALUES (${tenantId},'positions',${code},${positionId})`);
  });
  await position('甲部门过期职位', departmentId, before, before);
  await position('乙部门次日职位', x.other, after);
  const authorize = scoped({ [MODULE_OBJECTS.jobPosition.code]: visibleOrgs([departmentId]) });
  const input = [row(2, { H: code })];
  const withoutHolder = await x.run(input, { authorize });
  expect(withoutHolder[0]?.errors).toEqual([issue('H')]);
  expect(withoutHolder[0]?.ids).toEqual({ departmentId });

  await position('乙部门当日职位', x.other, day, day);
  const withHolder = await x.run(input, { authorize });
  expect(JSON.stringify(withHolder)).toBe(JSON.stringify(withoutHolder));
});

it('AC-IMP-ONB DEC-1605 F 列范围外部门是否在入职日持码，整行均为同一 REF_NOT_FOUND 回执', async () => {
  const { tenantId } = x.ctx;
  const { departmentId } = x.ids;
  const db = database().db;
  const code = 'R2ORG';
  async function department(name: string, start: string, stop = '9999-12-31') {
    const id = randomUUID();
    await withTenant(db, tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO org_objects(tenant_id,id) VALUES (${tenantId},${id})`);
      await tx.execute(sql`INSERT INTO org_versions
        (tenant_id,org_id,version_no,code,name,full_name,established_on,start_date,stop_date)
        VALUES (${tenantId},${id},1,${code},${name},${name},${start},${start},${stop})`);
    });
    return id;
  }
  await withTenant(db, tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO org_import_mappings(tenant_id,source_code,org_id)
      VALUES (${tenantId},${code},${departmentId})`);
  });
  const expired = await department('可见过期部门', before, before);
  await department('不可见次日部门', after);
  const authorize = scoped({ [MODULE_OBJECTS.organization.code]: visibleOrgs([departmentId, expired]) });
  const input = [row(2, { F: code })];
  const withoutHolder = await x.run(input, { authorize });
  expect(withoutHolder[0]?.errors).toEqual([issue('F')]);
  expect(withoutHolder[0]?.ids).toEqual({});

  await department('不可见当日部门', day, day);
  const withHolder = await x.run(input, { authorize });
  expect(JSON.stringify(withHolder)).toBe(JSON.stringify(withoutHolder));
});
