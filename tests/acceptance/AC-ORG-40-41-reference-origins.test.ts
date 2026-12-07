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

type FieldCode = 'preset:sequenceId' | 'preset:levelId' | 'preset:gradeId' | 'preset:directManagerId';

/** 一条来源行写成“种类:值[规则@引用]←来源记录”，值、引用与来源记录换成可读标记（a / b / M / ∅、postB / position、H / L / O1…）。 */
async function originsOf(s: Scene, businessId: string, fieldCode: FieldCode): Promise<string[]> {
  const rows = await withTenant(s.db, s.w.tenant.id, async (tx) =>
    resultRows<{ kind: string; rule: string | null; ref: string | null; src: string | null; value: unknown }>(
      await tx.execute(sql`SELECT origin_kind AS kind, derivation_rule AS rule, reference_id AS ref,
          source_record_id AS src, value
        FROM employment_field_origins
        WHERE tenant_id=${s.w.tenant.id} AND business_id=${businessId} AND field_code=${fieldCode}
        ORDER BY seq`),
    ),
  );
  const refs = new Map([
    [s.postB, 'postB'],
    [s.position, 'position'],
  ]);
  return rows.map((row) => {
    const rule = row.rule ? `[${row.rule}@${refs.get(row.ref ?? '') ?? row.ref}]` : '';
    return `${row.kind}:${valueMark(s, row.value)}${rule}${row.src ? `←${s.roles.get(row.src)}` : ''}`;
  });
}

function valueMark(s: Scene, value: unknown) {
  if (value === null || value === undefined) return '∅';
  return value === s.a ? 'a' : value === s.b ? 'b' : value === s.manager ? 'M' : String(value);
}

/** 迟到调动 L 之前的最终前驱：沿链最后一条组织调整。 */
const lastAdjustment = (chain: Chain) => ({ single: 'O1', 'F-007': 'O2', 'F-006→F-007': 'O3' })[chain];
const adjustmentRoles = (chain: Chain) =>
  ['O1', 'O2', 'O3'].slice(0, { single: 1, 'F-007': 2, 'F-006→F-007': 3 }[chain]);

/** 被测字段的来源行（手写）。重建前：O1 先按 L 继承（序列 L 没填，继承入职值 a），再按本单输入覆盖或由职务带出。 */
function fieldBefore(c: Case): Record<string, string[]> {
  const sequence = c.field === 'sequenceId';
  const o1 = sequence ? ['inherit:a←L'] : ['inherit:b←L'];
  if (c.explicit) o1.push('hr-input:b');
  else if (sequence) o1.push('derive:b[post-sequence@postB]');
  // F-006 记录按表单继承前驱，F-007 记录复制前驱；值都是 b。
  const followers = { single: [], 'F-007': [['copy:b←O1']], 'F-006→F-007': [['inherit:b←O1'], ['copy:b←O2']] }[c.chain];
  const adjustments = [o1, ...followers].map((rows, index) => [adjustmentRoles(c.chain)[index]!, rows] as const);
  return {
    H: ['none:∅', 'hr-input:a'],
    // L 的序列没有显式，职级 / 职等显式写 B（hr-input）。
    L: sequence ? ['inherit:a←H'] : ['inherit:a←H', 'hr-input:b'],
    ...Object.fromEntries(adjustments),
  };
}

/**
 * 重建后（手写）：没有覆盖的职级 / 职等，组织调整各追加一行（值回到 a，依据换成新前驱）；序列与显式字段的组织调整一行不加；
 * L 的序列没有显式，值 a→b 并追加一条指向最终前驱的新 inherit 行（§6.5.1）。
 */
function fieldAfter(c: Case): Record<string, string[]> {
  const before = fieldBefore(c);
  const sequence = c.field === 'sequenceId';
  if (sequence) return { ...before, L: [...before.L!, `inherit:b←${lastAdjustment(c.chain)}`] };
  if (c.explicit) return before;
  const sources = { single: ['H'], 'F-007': ['H', 'O1'], 'F-006→F-007': ['H', 'O1', 'O2'] }[c.chain];
  const rebuilt: Record<string, string[]> = {};
  adjustmentRoles(c.chain).forEach((role, index) => {
    rebuilt[role] = [...before[role]!, `${kindOf(before[role]!)}:a←${sources[index]}`];
  });
  return { ...before, ...rebuilt };
}
const kindOf = (rows: string[]) => rows.at(-1)!.split(':')[0]!;

/** 直线经理的来源行（手写）：F-006 带出的经理是 derive(position-manager，引用职位)，F-007 的联动记录复制前驱。 */
function managerRows(c: Case, rebuilt: boolean): Record<string, string[]> {
  const rows: Record<string, string[]> = { H: ['none:∅'], L: ['inherit:∅←H'], O1: ['inherit:∅←L'] };
  if (c.chain === 'F-007') rows.O2 = ['copy:∅←O1'];
  if (c.chain === 'F-006→F-007') {
    rows.O2 = ['inherit:∅←O1', 'derive:M[position-manager@position]'];
    rows.O3 = ['copy:M←O2'];
  }
  if (!rebuilt) return rows;
  // 值同依据变（O1 的前驱由 L 换成 H，L 的前驱由 H 换成最终前驱）只追加来源行；F-006 / F-007 记录前驱没变，不写。
  const lastValue = c.chain === 'F-006→F-007' ? 'M' : '∅';
  return {
    ...rows,
    O1: [...rows.O1!, 'inherit:∅←H'],
    L: [...rows.L!, `inherit:${lastValue}←${lastAdjustment(c.chain)}`],
  };
}

const run = (s: Scene, date: string) =>
  runEmploymentActivations(s.db, cmd(), { tenantId: s.w.tenant.id }, { clock: () => new Date(`${date}T01:00:00Z`) });

/** 历史查询（HTTP 入口）按返回顺序列出：角色、前驱、直线经理、被测字段。 */
async function timeline(s: Scene) {
  const records = await s.w.records(s.person.id, '2026-10-12');
  const role = (id: string | null) => (id ? s.roles.get(id)! : null);
  return records.map((r) => [
    role(r.id),
    role(r.previousRecordId),
    valueMark(s, r.fields.directManagerId),
    valueMark(s, r.fields[s.field]),
  ]);
}

async function originsByRole(s: Scene, fieldCode: FieldCode) {
  const entries = await Promise.all(
    [...s.roles].map(async ([id, role]) => [role, await originsOf(s, id, fieldCode)] as const),
  );
  return Object.fromEntries(entries);
}

/** 该员工全部来源行与版本、HTTP 读到的全部记录和员工修订号：用来证明重复执行什么都没写。 */
async function everything(s: Scene) {
  const rows = await withTenant(s.db, s.w.tenant.id, async (tx) =>
    resultRows<Record<string, unknown>>(
      await tx.execute(sql`SELECT * FROM employment_field_origins
        WHERE tenant_id=${s.w.tenant.id} AND business_id IN (SELECT business_id FROM employment_payload_versions
          WHERE tenant_id=${s.w.tenant.id} AND employee_id=${s.person.id}::uuid)
        ORDER BY business_id, field_code, seq`),
    ),
  );
  return {
    rows,
    versions: await versions(s.db, s.w.tenant.id, s.person.id),
    records: await s.w.records(s.person.id, '2026-10-12'),
    current: await s.w.records(s.person.id, '2026-10-10'),
    employee: await s.w.getEmployee(s.person.id),
  };
}

const code = (c: Case): FieldCode => `preset:${c.field}`;

it.each(cases)(
  'AC-ORG-40/41 字段来源 $field / $chain / 同值显式=$explicit：显式与带出的值保持，继承的值随最终前驱',
  async (c) => {
    const s = await buildScene(database().db, c);
    const ids = [s.o1, ...s.followers];
    const keptValue = c.field === 'sequenceId' || c.explicit ? s.b : s.a;
    const hasManager = c.chain === 'F-006→F-007';

    // 重建前：HTTP 历史查询按计划日排序 H → L → O1…；建单时 L 的值已传给组织调整，所以组织调整上全是 B。
    const planned = adjustmentRoles(c.chain).map((role, i) => [
      role,
      i === 0 ? 'L' : adjustmentRoles(c.chain)[i - 1]!,
      hasManager && i > 0 ? 'M' : '∅',
      'b',
    ]);
    expect(await timeline(s)).toEqual([
      ['H', null, '∅', 'a'],
      ['L', 'H', '∅', c.field === 'sequenceId' ? 'a' : 'b'],
      ...planned,
    ]);
    expect(await originsByRole(s, code(c))).toEqual(fieldBefore(c));
    expect(await originsByRole(s, 'preset:directManagerId')).toEqual(managerRows(c, false));
    expect((await versions(s.db, s.w.tenant.id, s.person.id)).filter((v) => ids.includes(v.businessId))).toEqual(
      ids.map((businessId) => ({ businessId, count: 1 })).sort((x, y) => (x.businessId < y.businessId ? -1 : 1)),
    );

    expect((await run(s, '2026-10-10')).runs[0]).toMatchObject({ failed: [], errors: [] });

    // 重建后：L 排到所有组织调整之后，前驱依次为 H → O1 → … → 最终前驱 → L（§6.3、§6.5.2）。
    const chain = adjustmentRoles(c.chain);
    const kept = valueMark(s, keptValue);
    expect(await timeline(s)).toEqual([
      ['H', null, '∅', 'a'],
      ...chain.map((role, i) => [role, i === 0 ? 'H' : chain[i - 1]!, hasManager && i > 0 ? 'M' : '∅', kept]),
      ['L', lastAdjustment(c.chain), hasManager ? 'M' : '∅', 'b'],
    ]);
    // 每条组织调整的其余字段：职务、职位保持，工作地回到“原地点”。
    const rebuilt = (await s.w.records(s.person.id, '2026-10-09')).filter((r) => r.kind === 'org_adjustment');
    expect(rebuilt.map((r) => r.id)).toEqual(ids);
    for (const record of rebuilt)
      expect.soft(record.fields, s.roles.get(record.id)).toMatchObject({
        postId: s.postB,
        positionId: s.position,
        place: '原地点',
      });
    expect(await originsByRole(s, code(c))).toEqual(fieldAfter(c));
    expect(await originsByRole(s, 'preset:directManagerId')).toEqual(managerRows(c, true));
    // 每条组织调整都因工作地回到“原地点”而追加一版（共 2 版）。
    const afterVersions = await versions(s.db, s.w.tenant.id, s.person.id);
    for (const id of ids) expect.soft(afterVersions.find((v) => v.businessId === id)?.count, s.roles.get(id)).toBe(2);
    // L 落地在 10-10，是当前记录：被测字段为 B（显式的职级 / 职等，或随最终前驱的序列），工作地是调动地点。
    const current = (await s.w.records(s.person.id, '2026-10-10')).find((r) => r.isCurrent);
    expect(current).toMatchObject({
      id: s.late.id,
      effectiveDate: '2026-10-10',
      fields: { [c.field]: s.b, place: '调动地点' },
    });

    // 重复执行什么都不写：全部来源行（含 L 与工作地）、版本数、HTTP 读到的任职值与当前记录、员工修订号都不变。
    const settled = await everything(s);
    expect((await run(s, '2026-10-10')).runs[0]).toMatchObject({ failed: [], errors: [] });
    expect(await everything(s)).toEqual(settled);
  },
);
