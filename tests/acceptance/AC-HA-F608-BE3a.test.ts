import { randomUUID } from 'node:crypto';
import type { Authorizer } from '@italent/api';
import { sql, withTenant } from '@italent/db';
import { HR_PROCESS_DASHBOARD_OBJECT, type HrProcessComponentCode } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { EMPTY_SCOPE, type ModuleScope } from '../../apps/api/src/modules/permission/scope-types.js';
import { permissionAdmin, type InstanceView } from './AC-APV-support.js';
import { managementScope } from './AC-HA-13a-support.js';
import {
  PROCESS_BASE,
  processClient,
  sorted,
  type ProcessClient,
  type ProcessDetail,
  type ProcessOverview,
} from './AC-HA-13c-support.js';
import { parseCsv } from './AC-HA-roster-support.js';
import { offerApprovalWorld } from './AC-OF-BE14a3-support.js';
import { employmentSession } from './AC-EMP-support.js';
import { BASE as PERMISSION_BASE, createProfile, grant, makeGrantable, setObjectPermission } from './AC-PRM-support.js';

const database = useTestDb();
const AS_OF = '2026-10-20';
const at = (day: string) => new Date(`${day}T01:00:00.000Z`);
const WINDOW = `asOf=${AS_OF}&from=2026-10-01&to=${AS_OF}`;
const list = `${PROCESS_BASE}/components/inFlightList`;
const outlets = [PROCESS_BASE, list, `${list}/export`];
const object = HR_PROCESS_DASHBOARD_OBJECT;

const values = (field: string, op: 'eq' | 'ne', ...values: string[]) => ({ field, op, values });
const conditions = (...conditions: object[]) =>
  new URLSearchParams({ conditions: JSON.stringify(conditions) }).toString();
const query = (filter: string) => `${WINDOW}&${filter}`;

async function seed() {
  const db = database().db;
  const w = await offerApprovalWorld(db, 'f608-be3a');
  w.setNow(at('2026-09-01').toISOString());
  const a = w.department;
  const b = await w.org('同名候选部门', a);
  const c = await w.org('同名候选部门');
  const boss = await w.person('合成审批人', b);
  await w.setOrgRoles(b, { head: boss.employeeId });
  const employee = await w.person('合成调动人', b, { directManagerId: boss.employeeId });
  const stranger = await w.member('没有审批参与关系的合成成员');
  await w.publishedProcess({
    nodes: [{ key: 'mgr', name: '合成调动审批', approver: { type: 'object_field', value: 'direct_manager' } }],
  });

  w.setNow(at('2026-10-05').toISOString());
  const transfer = await w.application(employee.employeeId, { departmentId: c }, { effectiveDate: '2026-10-30' });
  const transferFlow = await w.submit(transfer);
  const transferTask = w.pending(transferFlow)[0]!;
  w.setNow(at('2026-10-08').toISOString());
  await w.json<InstanceView>(await w.taskAction(boss.userId, transferTask.id, 'approve', transferFlow.revision));

  const passed = await w.offer(w.applicant, a);
  await w.json(await w.submitRaw(passed));
  const approved = await w.instance(passed.id);
  const offerTask = w.pending(approved)[0]!;
  w.setNow(at('2026-10-09').toISOString());
  await w.decide(approved, w.head, 'approve');
  const direct = await w.offer(w.applicant, b);
  const excluded = await w.offer(w.applicant, c);

  const batch = async (...departments: string[]) => {
    const offerIds: string[] = [];
    for (const dept of departments) offerIds.push((await w.offer(w.applicant, dept)).id);
    const { id } = await w.json<{ id: string }>(await w.batchRaw({ offerIds }), 201);
    return (await w.instance(id)).id;
  };
  const singleDept = await batch(a, a);
  const multiDept = await batch(a, b);
  const noDept = await w.offer(w.applicant, a);
  await w.json(await w.submitRaw(noDept));
  const emptyDeptFlow = (await w.instance(noDept.id)).id;
  const uncategorized = await w.offer(w.applicant, a);
  await w.json(await w.submitRaw(uncategorized));
  const emptyCategoryFlow = (await w.instance(uncategorized.id)).id;
  await withTenant(db, w.tenant.id, async (tx) => {
    // 构造真实表允许的空部门与无分类实例；空值谓词不能改变基础候选定义。
    await tx.execute(sql`UPDATE offers SET department_id=NULL WHERE tenant_id=${w.tenant.id} AND id=${noDept.id}`);
    await tx.execute(sql`UPDATE approval_instances SET approval_category=NULL
      WHERE tenant_id=${w.tenant.id} AND id=${emptyCategoryFlow}`);
  });

  const other = await employmentSession(db, 'f608-be3a-other');
  const foreign = await other.org('同名候选部门', { code: 'F608-OTHER' });
  return {
    w,
    a,
    b,
    c,
    stranger,
    transfer,
    transferFlow,
    transferTask,
    passed,
    approved,
    offerTask,
    direct,
    excluded,
    batch,
    singleDept,
    multiDept,
    emptyDeptFlow,
    foreign,
    foreignTenant: other.tenant.id,
  };
}

let f: Awaited<ReturnType<typeof seed>>;
beforeAll(async () => {
  f = await seed();
}, 300_000);

function client(user = f.w.hr.id, scope = { ...EMPTY_SCOPE, all: true, hasDataPermission: true } as ModuleScope) {
  let view = true;
  const authorize: Authorizer = ({ action, resource }) => action === 'object.view' && resource === object && view;
  registerScopeProvider(authorize, {
    scope: async () => scope,
    authorize: async (request) => authorize(request),
    fields: async () => new Set(),
  });
  const read = processClient(f.w.db, { tenant: f.w.tenant.id, user }, { now: () => at(AS_OF), authorize });
  return { ...read, revoke: () => (view = false) };
}
const admin = () => processClient(f.w.db, { tenant: f.w.tenant.id, user: f.w.hr.id }, { now: () => at(AS_OF) });

async function expectRows(read: ProcessClient, code: HrProcessComponentCode, filter: string, ids: readonly string[]) {
  const overview = await read.component(code, query(filter));
  expect(overview.total, `${code} 概览计数`).toBe(ids.length);
  const items = await read.detail(code, query(filter));
  expect(
    items.map(({ id }) => id),
    `${code} 明细按 ID 排序且去重`,
  ).toEqual(sorted(ids));
  const response = await read.get(`${PROCESS_BASE}/components/${code}/export?${query(filter)}`);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const [header, ...data] = parseCsv(await response.text());
  expect(header?.[1]).toBe('审批实例 ID');
  expect(data).toEqual(
    items.map(({ id, instanceId, group, series, value, hit }) => [
      id,
      instanceId ?? '',
      group ?? '',
      series ?? '',
      String(value ?? ''),
      String(hit ?? ''),
    ]),
  );
  return { overview, items };
}

async function exportLogs() {
  return withTenant(f.w.db, f.w.tenant.id, async (tx) =>
    rowsOf<{ id: string }>(
      await tx.execute(sql`SELECT id FROM audit_operation_logs
      WHERE tenant_id=${f.w.tenant.id} AND object_type=${object} AND behavior='export' ORDER BY id`),
    ),
  );
}

describe('F608-BE3a 计算测试（注入权限夹具）', () => {
  it('F608-03 批量 Offer 部门交集去重，反选排除整批与空部门，精确匹配父子部门', async () => {
    const read = client(f.w.applicant.userId);
    const { a, b, singleDept, multiDept, emptyDeptFlow } = f;
    const offer = values('category', 'eq', 'offer');
    const matching = conditions(offer, values('departmentId', 'eq', a.toUpperCase(), a, b));
    await expectRows(read, 'inFlightCount', matching, [f.approved.id, singleDept, multiDept]);
    const inFlight = await read.detail('inFlightList', query(matching));
    expect(inFlight.map(({ id, departmentId }) => [id, departmentId])).toEqual(
      sorted([singleDept, multiDept]).map((id) => [id, id === singleDept ? a : null]),
    );
    await expectRows(read, 'inFlightCount', conditions(offer, values('departmentId', 'ne', b)), [
      f.approved.id,
      singleDept,
    ]);
    await expectRows(read, 'inFlightCount', conditions(offer, values('departmentId', 'ne', a, b)), []);
    await expectRows(read, 'inFlightCount', conditions(offer, { field: 'departmentId', op: 'is_empty' }), [
      emptyDeptFlow,
    ]);
    await expectRows(read, 'inFlightCount', conditions(offer, values('departmentId', 'eq', b)), [multiDept]);
  });

  it('F608-03 类别多值适用于实例和任务，平均值按过滤后的任务样本重算', async () => {
    const read = admin();
    const union = conditions(values('category', 'eq', 'offer', 'transfer'));
    await expectRows(read, 'durationByCategory', union, [f.approved.id, f.transferFlow.id]);
    const tasks = await expectRows(read, 'taskDurationByNode', union, [f.offerTask.id, f.transferTask.id]);
    expect(tasks.overview.average).toBe(2);
    const filtered = conditions(values('category', 'eq', 'offer', 'exit'));
    const single = await expectRows(read, 'taskDurationByNode', filtered, [f.offerTask.id]);
    expect(single.overview.average).toBe(1);
    await expectRows(read, 'durationByCategory', conditions(values('category', 'ne', 'transfer', 'exit')), [
      f.approved.id,
    ]);
    await expectRows(read, 'inFlightCount', conditions({ field: 'category', op: 'is_empty' }), []);
    const all = await read.detail('inFlightCount', query(conditions({ field: 'category', op: 'all' })));
    const nonEmpty = await read.detail('inFlightCount', query(conditions({ field: 'category', op: 'not_empty' })));
    expect(nonEmpty).toEqual(all);
    expect(all.map(({ id }) => id)).toEqual(
      sorted([f.approved.id, f.transferFlow.id, f.singleDept, f.multiDept, f.emptyDeptFlow]),
    );
  });

  it('F608-03 使用率按业务真实部门和同一过滤分母计算，hit 钻取及 CSV 保留命中且裁剪实例 ID', async () => {
    const read = client(f.stranger);
    const filter = conditions(values('category', 'eq', 'offer', 'transfer'), values('departmentId', 'eq', f.a, f.b));
    const { overview, items } = await expectRows(read, 'offerApprovalRate', filter, [f.passed.id, f.direct.id]);
    expect(overview).toMatchObject({ total: 2, hits: 1, rate: 0.5 });
    expect(items.map(({ id, instanceId, hit }) => [id, instanceId, hit])).toEqual(
      sorted([f.passed.id, f.direct.id]).map((id) => [id, null, id === f.passed.id]),
    );
    const hits = await read.detail('offerApprovalRate', query(filter), { hit: true });
    expect(hits.map(({ id }) => id)).toEqual([f.passed.id]);
    const file = await read.get(`${PROCESS_BASE}/components/offerApprovalRate/export?${query(filter)}&hit=true`);
    expect(file.status, await file.clone().text()).toBe(200);
    expect(parseCsv(await file.text()).slice(1)).toEqual([[f.passed.id, '', f.a, '', '', 'true']]);
    // 同一调动的流程归属为原部门 B，应用区业务单归属目标部门 C。
    expect((await admin().component('transferApprovalRate', query(filter))).total).toBe(0);
    const target = conditions(values('category', 'eq', 'transfer', 'exit'), values('departmentId', 'eq', f.b, f.c));
    const transfer = await expectRows(read, 'transferApprovalRate', target, [f.transfer.id]);
    expect(transfer.overview).toMatchObject({ total: 1, hits: 1, rate: 1 });
  });

  it.each(outlets)('F608-T %s 对照旧标量、新条件、异租户同名部门及旧新混用', async (path) => {
    const read = client(f.w.applicant.userId, managementScope(f.w.tenant.id, [f.a, f.b]));
    const legacy = await read.get(`${path}?${query(`departmentId=${f.b}`)}`);
    expect(legacy.status, await legacy.clone().text()).toBe(200);
    const authorized = await legacy.text();
    expect(authorized).toContain(path === PROCESS_BASE ? '"total":1' : f.multiDept);
    const before = await exportLogs();
    for (const filter of [
      `departmentId=${f.foreign.id}`,
      conditions(values('departmentId', 'eq', f.foreign.id)),
      conditions(values('departmentId', 'eq', f.b, f.foreign.id)),
      conditions(values('departmentId', 'ne', f.b, f.foreign.id)),
      conditions(values('departmentId', 'eq', randomUUID())),
    ]) {
      const response = await read.get(`${path}?${query(filter)}`);
      expect(response.status, '异租户或不可用候选必须拒绝').toBe(403);
      expect(response.headers.get('content-disposition')).toBeNull();
      expect(await response.json()).toEqual({ error: { code: 'FORBIDDEN', message: '部分筛选条件不可用' } });
    }
    for (const tail of ['conditions=%5B%5D', 'linkage=%5B%5D']) {
      const mixed = await read.get(`${path}?${query(`departmentId=${f.b}&${tail}`)}`);
      expect(mixed.status).toBe(400);
      expect(await mixed.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(mixed.headers.get('content-disposition')).toBeNull();
    }
    expect(await exportLogs()).toEqual(before);
    const normalized = await read.get(`${path}?${query(conditions(values('departmentId', 'eq', f.b)))}`);
    expect(normalized.status, await normalized.clone().text()).toBe(200);
    expect(await normalized.text()).toBe(authorized);
  });

  it('F608-N 范围外候选同形拒绝，匹配一项不能扩大批量单范围或审批实例披露', async () => {
    const selected = conditions(values('departmentId', 'eq', f.a, f.b));
    const owner = client(f.w.applicant.userId, managementScope(f.w.tenant.id, [f.a]));
    await expectRows(owner, 'inFlightCount', conditions(values('departmentId', 'eq', f.a)), [
      f.approved.id,
      f.singleDept,
    ]);
    for (const path of outlets) {
      const response = await owner.get(`${path}?${query(selected)}`);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: { code: 'FORBIDDEN', message: '部分筛选条件不可用' } });
    }
    const stranger = client(f.stranger);
    await expectRows(stranger, 'inFlightCount', selected, []);
    await expectRows(stranger, 'taskDurationByNode', selected, []);
    const before = await exportLogs();
    owner.revoke();
    for (const path of outlets) {
      const response = await owner.get(`${path}?${query(selected)}`);
      expect(response.status).toBe(403);
      expect(response.headers.get('content-disposition')).toBeNull();
      expect(await response.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    }
    const response = await owner.api.request('GET', `${list}/export?${query(selected)}`, {
      tenant: f.foreignTenant,
      user: f.w.applicant.userId,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'TENANT_NOT_MEMBER' } });
    expect(await exportLogs()).toEqual(before);
  });

  it.each(outlets)('F608-N %s 拒绝非法条件、重复参数、超值数及超字节', async (path) => {
    const read = admin();
    const before = await exportLogs();
    const repeated = (size: number, value: string) => Array<string>(size).fill(value);
    const linkage = [{ source: 'inFlightByApprover', points: [{ group: f.a, series: 'offer' }] }];
    for (const filter of [
      'unknown=1',
      'category=offer&%63ategory=transfer',
      conditions({ field: 'departmentId', op: 'contains', values: [f.a] }),
      conditions(values('unknown', 'eq', f.a)),
      conditions(values('category', 'eq', 'absent')),
      conditions({ ...values('departmentId', 'eq', f.a), includeChildren: true }),
      conditions(values('departmentId', 'eq', f.a), values('departmentId', 'ne', f.b)),
      conditions(values('departmentId', 'eq', ...repeated(21, f.a))),
      conditions(
        values('departmentId', 'eq', ...repeated(20, f.a)),
        values('category', 'ne', ...repeated(13, 'offer')),
      ),
      conditions(values('departmentId', 'eq', 'invalid')),
      conditions({ field: 'category', op: 'all', values: [] }),
      `linkage=${encodeURIComponent(JSON.stringify(linkage))}`,
    ]) {
      const response = await read.get(`${path}?${query(filter)}`);
      expect(response.status, filter).toBe(400);
      expect(response.headers.get('content-disposition')).toBeNull();
      expect(await response.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    }
    const oversized = await read.get(`${path}?${query(`conditions=${'%20'.repeat(2048)}`)}`);
    expect(oversized.status).toBe(413);
    expect(oversized.headers.get('content-disposition')).toBeNull();
    expect(await oversized.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } });
    expect(await exportLogs()).toEqual(before);
  });
});

describe('F608-BE3a 真实权限验收', () => {
  async function expectForbidden(response: Response, context: string, message: string) {
    expect(response.status, context).toBe(403);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('content-disposition')).toBeNull();
    expect(await response.json()).toEqual({ error: { code: 'FORBIDDEN', message } });
  }

  it('F608-T/P2-1 同一调用者在持久化缩范围、恢复范围、撤权及再授权后重放 A/D/E', async () => {
    const { w, a, b, foreign, singleDept, multiDept } = f;
    // 乙部独有的正向行放在计算测试的窗口之后，避免影响原有计数。
    const asOf = '2026-10-21';
    w.setNow(at(asOf).toISOString());
    const singleDeptB = await f.batch(b, b);
    const window = new URLSearchParams({ asOf, from: '2026-10-01', to: asOf });
    const permissions = await permissionAdmin(w.apv);
    const profile = await createProfile(permissions, 'f608-be3a-reader');
    await w.json(
      await setObjectPermission(
        permissions,
        profile,
        { dataOperations: { create: false, update: false, delete: false }, fields: [], buttons: [] },
        object,
      ),
    );
    await makeGrantable(permissions, [profile.id]);
    const reader = w.applicant.userId;
    const grantRecord = await w.json<{ id: string; revision: number }>(
      await grant(permissions, reader, profile.id),
      201,
    );
    async function setScope(ifMatch: number, orgIds: readonly string[]) {
      const payload = {
        kind: 'org_range',
        orgRanges: orgIds.map((orgId) => ({ orgId, includeDescendants: false })),
      };
      const scope = await w.json<{ revision: number }>(
        await permissions.api.request('PUT', `${PERMISSION_BASE}/scopes/${reader}/TenantBase`, {
          ...permissions.asAdmin,
          ifMatch,
          body: payload,
        }),
      );
      expect(scope.revision).toBe(ifMatch + 1);
      return scope.revision;
    }

    const get = (path: string, filter: string) =>
      permissions.api.request('GET', `${path}?${window}&${filter}`, w.as(reader));
    const offerConditions = (...departments: string[]) =>
      conditions(values('category', 'eq', 'offer'), values('departmentId', 'eq', ...departments));
    const filtersFor = (department: string) =>
      [
        new URLSearchParams({ category: 'offer', departmentId: department }).toString(),
        offerConditions(department),
      ] as const;
    const filtersA = filtersFor(a);
    const filtersB = filtersFor(b);
    const both = offerConditions(a, b);

    async function expectRowsAtOutlets(filters: readonly string[], ids: readonly string[], stage: string) {
      const expected = sorted(ids);
      for (const path of outlets) {
        let firstText: string | undefined;
        for (const filter of filters) {
          const response = await get(path, filter);
          const context = `${stage} ${path}`;
          expect(response.status, context).toBe(200);
          const text = await response.text();
          if (firstText !== undefined) expect(text, context).toEqual(firstText);
          firstText = text;
          if (path === PROCESS_BASE) {
            const overview = JSON.parse(text) as ProcessOverview;
            expect(overview.hasDataPermission, context).toBe(true);
            expect(overview.components.find(({ code }) => code === 'inFlightList')?.total, context).toBe(
              expected.length,
            );
          } else if (path === list) {
            const detail = JSON.parse(text) as ProcessDetail;
            expect(detail.total, context).toBe(expected.length);
            expect(
              detail.items.map(({ instanceId }) => instanceId),
              context,
            ).toEqual(expected);
          } else {
            expect(response.headers.get('content-disposition'), context).toContain('attachment');
            const [header, ...rows] = parseCsv(text);
            expect(header?.[0], context).toBe('审批实例 ID');
            expect(
              rows.map((row) => row[0]),
              context,
            ).toEqual(expected);
          }
        }
      }
    }

    async function expectScopedRows(stage: string, rowsA: readonly string[], rowsB: readonly string[]) {
      const before = await exportLogs();
      await expectRowsAtOutlets(filtersA, rowsA, `${stage}单选甲部`);
      await expectRowsAtOutlets(filtersB, rowsB, `${stage}单选乙部`);
      await expectRowsAtOutlets([both], [...new Set([...rowsA, ...rowsB])], `${stage}合选甲乙`);
      expect(await exportLogs(), stage).toHaveLength(before.length + 5);
    }

    const rowsA = [singleDept, multiDept];
    const rowsB = [singleDeptB, multiDept];
    const initialRevision = await setScope(0, [a, b]);
    await expectScopedRows('首次授权后', rowsA, rowsB);
    const beforeForeign = await exportLogs();
    for (const path of outlets) {
      for (const filter of filtersFor(foreign.id)) {
        await expectForbidden(await get(path, filter), `异租户部门 ${path}`, '部分筛选条件不可用');
      }
    }
    expect(await exportLogs()).toEqual(beforeForeign);

    const narrowedRevision = await setScope(initialRevision, [b]);
    for (const path of outlets) {
      for (const filter of [...filtersA, both]) {
        await expectForbidden(await get(path, filter), `缩范围后 ${path}`, '部分筛选条件不可用');
      }
    }
    expect(await exportLogs()).toEqual(beforeForeign);
    await expectRowsAtOutlets(filtersB, [singleDeptB], '缩范围后单选乙部');
    await setScope(narrowedRevision, [a, b]);
    await expectScopedRows('恢复范围后', rowsA, rowsB);

    const beforeRevocation = await exportLogs();
    await w.json(
      await permissions.api.request('POST', `${PERMISSION_BASE}/grants/${grantRecord.id}/revoke`, {
        ...permissions.asAdmin,
        ifMatch: grantRecord.revision,
        body: {},
      }),
    );
    for (const path of outlets) {
      for (const filter of [...filtersA, ...filtersB, both]) {
        await expectForbidden(await get(path, filter), `撤销持久化查看权后重放 ${path}`, '无权执行该操作');
      }
    }
    expect(await exportLogs()).toEqual(beforeRevocation);

    await w.json(await grant(permissions, reader, profile.id), 201);
    await expectScopedRows('重新授予查看权后', rowsA, rowsB);
  }, 120_000);
});
