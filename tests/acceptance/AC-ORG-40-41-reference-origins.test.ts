/**
 * AC-ORG-40 / AC-ORG-41（F-634，F-036 field-origins-r5 第①组取回补测）：
 * 组织调整上的序列、职级、职等，在迟到调动落地后的重建里“本业务输入 / 派生”与“前驱继承”各走各的（R4-P2-01）。
 * 取自 3b2bb4b 的 AC-ORG-32-field-origins-r5 第①组，期望值按 F-036 设计 §4.2、§4.4.2 #1、§6.5.1～§6.5.3 改写：
 * - 直接方式建单时请求里填写的字段记覆盖行（hr-input），与前驱值相同也记（同值显式，§4.4.1）；重建不改写它（§6.5.2 第 1 步）。
 * - 没有覆盖行的继承 / 复制字段，值取最终时间轴上直接前驱的规划结果，并追加新的来源行（带新的 source_record_id）。
 * - 序列由职务带出时记 derive 锚点，引用没变就沿用，不跟前驱走（§6.5.3）。
 * 入口：HTTP 路由建单、F-006（职位改上级）、F-007（组织改名联动），定时任务 runEmploymentActivations 落地迟到调动。
 */
import { runEmploymentActivations } from '@italent/api';
import { sql, withTenant, type Db } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { versions } from './AC-JOB-sequence-support.js';
import { orgPeopleWorld, resultRows } from './AC-ORG-people-support.js';
import { grantJobUnit } from './support/job-unit.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

type Field = 'sequenceId' | 'levelId' | 'gradeId';
type Chain = 'single' | 'F-007' | 'F-006→F-007';
interface Case {
  readonly field: Field;
  readonly chain: Chain;
  readonly explicit: boolean;
}

const JOB_KIND = { sequenceId: 'sequences', levelId: 'levels', gradeId: 'grades' } as const;
const NUMBER_FIELD = { levelId: 'level', gradeId: 'grade' } as const;
const FIELDS: readonly Field[] = ['sequenceId', 'levelId', 'gradeId'];
const CHAINS: readonly Chain[] = ['single', 'F-007', 'F-006→F-007'];
const cases: Case[] = FIELDS.flatMap((field) =>
  CHAINS.flatMap((chain) => [false, true].map((explicit) => ({ field, chain, explicit }))),
);

/** 迟到调动 L 的计划日 10-05、组织调整的生效日 10-09、定时任务实际执行日 10-10：L 落地后排在所有组织调整之后。 */
async function buildScene(db: Db, { field, chain, explicit }: Case) {
  const w = await orgPeopleWorld(db, `f634-r5g1-${uniqueSuffix()}`);
  // 职级新建需要创建人有职务体系管理单元（DEC-339①）。
  if (field === 'levelId')
    await grantJobUnit(
      (method, path, init) => w.call(method, path.replace('/api/tenant/', ''), init),
      w.user.id,
      w.tenant.id,
    );
  const bySequence = field === 'sequenceId';
  const make = (name: string, n: number) =>
    w.job(JOB_KIND[field], name, bySequence ? {} : { [NUMBER_FIELD[field]]: n });
  const org = await w.org('部门');
  const [a, b] = [await make('A', 1), await make('B', 2)];
  const postA = await w.job('posts', '职务 A', bySequence ? { sequenceId: a.id } : {});
  const postB = await w.job('posts', '职务 B', bySequence ? { sequenceId: b.id } : {});
  const parent = await w.job('positions', '上级职位', { orgId: org.id, postId: postA.id });
  const position = await w.job('positions', '员工职位', { orgId: org.id, postId: postB.id });
  const manager = await w.hire('经理', { departmentId: org.id, positionId: parent.id });
  const person = await w.hire('员工', {
    departmentId: org.id,
    positionId: null,
    postId: postA.id,
    [field]: a.id,
    place: '原地点',
  });
  // L：序列没有显式，职级 / 职等显式写 B（hr-input），所以重建后 L 的职级 / 职等仍是 B。
  const late = await w.business(
    person.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-05',
      fields: { place: '调动地点', ...(bySequence ? {} : { [field]: b.id }) },
    },
    person.revision,
  );
  const adjustmentIds = async () =>
    new Set((await w.records(person.id, '2026-10-09')).filter((r) => r.kind === 'org_adjustment').map((r) => r.id));
  const created = await w.request('POST', `/employees/${person.id}/businesses`, {
    ifMatch: (await w.getEmployee(person.id)).revision,
    body: {
      kind: 'org_adjustment',
      mode: 'direct',
      effectiveDate: '2026-10-09',
      // 同值显式：显式写的 B 与建单时从 L 继承到的 B（序列则是职务 B 带出的 B）相同。
      fields: { positionId: position.id, postId: postB.id, ...(explicit ? { [field]: b.id } : {}) },
    },
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const o1 = ((await created.json()) as { id: string }).id;
  const followers: string[] = [];
  const addedBy = async (change: () => Promise<Response>) => {
    const before = await adjustmentIds();
    const response = await change();
    expect(response.status, await response.clone().text()).toBe(200);
    const added = [...(await adjustmentIds())].filter((id) => !before.has(id));
    expect(added).toHaveLength(1);
    followers.push(added[0]!);
  };
  if (chain === 'F-006→F-007')
    await addedBy(() =>
      w.call('PATCH', `job/positions/${position.id}`, {
        ifMatch: position.revision,
        body: {
          parents: { admin: { parentId: parent.id } },
          effectiveDate: '2026-10-09',
          adjustEmployeeDirectManager: true,
        },
      }),
    );
  if (chain !== 'single')
    await addedBy(() => w.patchOrg(org, { name: '新名称', effectiveDate: '2026-10-09', addEmployment: true }));
  const roles = new Map([
    [person.recordId, 'H'],
    [late.id, 'L'],
    [o1, 'O1'],
    ...followers.map((id, index) => [id, `O${index + 2}`] as const),
  ]);
  return {
    w,
    db,
    field,
    chain,
    a: a.id,
    b: b.id,
    postB: postB.id,
    position: position.id,
    manager: manager.id,
    person,
    late,
    o1,
    followers,
    roles,
  };
}
type Scene = Awaited<ReturnType<typeof buildScene>>;

/** 一个字段的来源行，写成“种类:值[规则]←来源记录”，值与来源记录换成可读标记（a / b、H / L / O1…）。 */
async function originsOf(s: Scene, businessId: string): Promise<string[]> {
  const rows = await withTenant(s.db, s.w.tenant.id, async (tx) =>
    resultRows<{ kind: string; rule: string | null; src: string | null; value: unknown }>(
      await tx.execute(sql`SELECT origin_kind AS kind, derivation_rule AS rule, source_record_id AS src, value
        FROM employment_field_origins
        WHERE tenant_id=${s.w.tenant.id} AND business_id=${businessId} AND field_code=${`preset:${s.field}`}
        ORDER BY seq`),
    ),
  );
  const mark = (value: unknown) => (value === s.a ? 'a' : value === s.b ? 'b' : String(value));
  return rows.map(
    (row) =>
      `${row.kind}:${mark(row.value)}${row.rule ? `[${row.rule}]` : ''}${row.src ? `←${s.roles.get(row.src)}` : ''}`,
  );
}

/** 建单时的来源行（手写）：O1 先按 L 继承（序列 L 没填，继承入职值 a），再按本单输入覆盖或由职务带出。 */
function createdOrigins({ field, explicit }: Case): string[] {
  const inherited = field === 'sequenceId' ? 'inherit:a←L' : 'inherit:b←L';
  if (explicit) return [inherited, 'hr-input:b'];
  return field === 'sequenceId' ? [inherited, 'derive:b[post-sequence]'] : [inherited];
}

/** 重建前，后接记录的来源行：F-006 记录按表单继承前驱，F-007 记录复制前驱；值都是 b。 */
function followerOrigins(chain: Chain): string[][] {
  if (chain === 'single') return [];
  return chain === 'F-007' ? [['copy:b←O1']] : [['inherit:b←O1'], ['copy:b←O2']];
}

/** 重建后，没有覆盖的职级 / 职等各追加一行（值回到 a，依据换成新前驱）；序列与显式字段一行不加（手写）。 */
function rebuiltOrigins(c: Case): string[][] {
  if (c.field === 'sequenceId' || c.explicit) return [createdOrigins(c), ...followerOrigins(c.chain)];
  if (c.chain === 'single') return [['inherit:b←L', 'inherit:a←H']];
  if (c.chain === 'F-007')
    return [
      ['inherit:b←L', 'inherit:a←H'],
      ['copy:b←O1', 'copy:a←O1'],
    ];
  return [
    ['inherit:b←L', 'inherit:a←H'],
    ['inherit:b←O1', 'inherit:a←O1'],
    ['copy:b←O2', 'copy:a←O2'],
  ];
}

const run = (s: Scene, date: string) =>
  runEmploymentActivations(s.db, cmd(), { tenantId: s.w.tenant.id }, { clock: () => new Date(`${date}T01:00:00Z`) });

async function snapshot(s: Scene, ids: string[]) {
  const origins = await Promise.all(ids.map((id) => originsOf(s, id)));
  return { origins, versions: await versions(s.db, s.w.tenant.id, s.person.id) };
}

it.each(cases)(
  'AC-ORG-40/41 字段来源 $field / $chain / 同值显式=$explicit：显式与带出的值保持，继承的值随最终前驱',
  async (c) => {
    const s = await buildScene(database().db, c);
    const ids = [s.o1, ...s.followers];
    const adjustments = async () =>
      (await s.w.records(s.person.id, '2026-10-09')).filter((r) => r.kind === 'org_adjustment');
    // 重建前：建单时 L 的值已传给组织调整（职级 / 职等从 L 继承到 B，序列由职务 B 带出 B），所以三条链上全是 B。
    const created = await adjustments();
    expect(created.map((r) => r.id).sort()).toEqual([...ids].sort());
    for (const record of created) expect.soft(record.fields[c.field], `重建前 ${s.roles.get(record.id)}`).toBe(s.b);
    expect(await Promise.all(ids.map((id) => originsOf(s, id)))).toEqual([
      createdOrigins(c),
      ...followerOrigins(c.chain),
    ]);
    expect((await versions(s.db, s.w.tenant.id, s.person.id)).filter((v) => ids.includes(v.businessId))).toEqual(
      ids.map((businessId) => ({ businessId, count: 1 })).sort((x, y) => (x.businessId < y.businessId ? -1 : 1)),
    );

    expect((await run(s, '2026-10-10')).runs[0]).toMatchObject({ failed: [], errors: [] });

    // 重建后：序列由职务 B 带出、职级 / 职等显式写了 B 的保持 B；没有覆盖的职级 / 职等跟随最终前驱（入职记录 H）回到 A。
    const keptValue = c.field === 'sequenceId' || c.explicit ? s.b : s.a;
    const rebuilt = await adjustments();
    expect(rebuilt.map((r) => r.id).sort()).toEqual([...ids].sort());
    for (const record of rebuilt) {
      const role = s.roles.get(record.id)!;
      expect.soft(record.fields, role).toMatchObject({
        postId: s.postB,
        positionId: s.position,
        place: '原地点',
        [c.field]: keptValue,
        // F-006 改写的直线经理（system-input）只出现在它自己和后接的 F-007 记录上，建单的 O1 没有。
        directManagerId: c.chain === 'F-006→F-007' && record.id !== s.o1 ? s.manager : null,
      });
    }
    const afterOrigins = await Promise.all(ids.map((id) => originsOf(s, id)));
    expect(afterOrigins).toEqual(rebuiltOrigins(c));
    // 每条组织调整都因工作地回到“原地点”而追加一版（共 2 版）。
    const afterVersions = await versions(s.db, s.w.tenant.id, s.person.id);
    for (const id of ids) expect.soft(afterVersions.find((v) => v.businessId === id)?.count, s.roles.get(id)).toBe(2);
    // L 落地在 10-10：显式的职级 / 职等保持 B；序列没显式，随最终前驱（组织调整，职务 B 带出的 B）取 B。
    const current = (await s.w.records(s.person.id, '2026-10-10')).find((r) => r.isCurrent);
    expect(current).toMatchObject({
      id: s.late.id,
      effectiveDate: '2026-10-10',
      fields: { [c.field]: s.b, place: '调动地点' },
    });

    // 重复执行不再改动：值、版本数、来源行都不变。
    const settled = await snapshot(s, ids);
    expect((await run(s, '2026-10-10')).runs[0]).toMatchObject({ failed: [], errors: [] });
    expect(await snapshot(s, ids)).toEqual(settled);
  },
);
