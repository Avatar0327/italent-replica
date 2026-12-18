import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { EMPLOYMENT_OBJECT } from '../../apps/api/src/modules/employment/context.js';
import {
  DUE,
  EMP,
  effectRows,
  json,
  realSameDayWorld,
  type RealSameDayWorld,
} from './AC-OA-F601-permission-support.js';
import { E } from './AC-OA-exec-support.js';
import { BASE, MAIN, expectError } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { seedTenantWithMember } from './support/tenant-api.js';

const database = useTestDb();
const createWorld = (label: string, future = false) => realSameDayWorld(database().db, label, future);

it('AC-OA-21 真实角色无经理字段编辑权：新增及撤权后提交 403，未指定时保留原经理', async () => {
  const w = await createWorld('f601-manager');
  const original = await w.hire(w.a, false);
  const chosen = await w.hire(w.b, false);
  const employee = await w.hire(w.a, true, original.employeeId);
  const affected = [employee.employeeId, original.employeeId, chosen.employeeId];
  const view = await w.create();
  const before = await effectRows(w, affected);
  const addManager = () => w.add(view.id, view.revision, employee.employeeId, { directManagerId: chosen.employeeId });

  await w.writeObject(MAIN, { manager: false });
  await w.writeObject(EMPLOYMENT_OBJECT, { manager: false });
  await expectError(await addManager(), 403, 'FORBIDDEN');
  expect(await w.results(view.id)).toEqual([]);
  expect(await effectRows(w, affected)).toEqual(before);

  await w.writeObject(MAIN);
  await w.writeObject(EMPLOYMENT_OBJECT);
  const { revision } = await json<{ revision: number }>(await addManager(), 201);
  await w.writeObject(MAIN, { manager: false });
  await w.writeObject(EMPLOYMENT_OBJECT, { manager: false });
  const stored = await w.results(view.id);
  await expectError(await w.submit(view.id, revision), 403, 'FORBIDDEN');
  expect(await w.results(view.id)).toEqual(stored);
  expect(await effectRows(w, affected)).toEqual(before);
  expect(
    await w.read(async (tx) =>
      resultRows(await tx.execute(sql`SELECT approval_status, revision FROM org_adjustments WHERE id=${view.id}`)),
    ),
  ).toEqual([{ approval_status: 0, revision }]);

  const allowed = await w.approved(employee.employeeId, { linkage: { adjustSalary: true } });
  expect((await w.run()).completed).toEqual([allowed.id]);
  expect(await w.record(employee.employeeId)).toMatchObject({
    id: employee.businessId,
    fields: { departmentId: w.b, directManagerId: original.employeeId },
  });
});

it('AC-OA-21 终审后收窄真实申请人管理单元，执行组失败且任职与联动原样', async () => {
  const w = await createWorld('f601-scope');
  const employee = await w.hire(w.a, true);
  const view = await w.approved(employee.employeeId, { linkage: { adjustSalary: true } });
  const before = await effectRows(w, [employee.employeeId]);
  await w.setScope(w.applicant, [w.subject, w.a]);

  expect((await w.run()).completed).toEqual([view.id]);
  expect(await w.results(view.id)).toEqual([
    {
      id: view.itemId,
      execution_result: 2,
      execution_reason: 'APPLICANT_OUT_OF_SCOPE',
      in_place_business_id: null,
      linkage_version_id: null,
    },
  ]);
  expect(await effectRows(w, [employee.employeeId])).toEqual(before);
  expect(await w.record(employee.employeeId)).toMatchObject({ id: employee.businessId, fields: { departmentId: w.a } });
});

it('AC-OA-21 真实范围只有调入侧：同日调动行、前值及补齐项状态一起裁剪', async () => {
  const w = await createWorld('f601-disclosure');
  const employee = await w.hire(w.a, true);
  const view = await w.approved(employee.employeeId, { linkage: { adjustSalary: true } });
  expect((await w.run()).completed).toEqual([view.id]);
  const before = await effectRows(w, [employee.employeeId]);
  const read = () => w.call('GET', `${BASE}/${view.id}/items/transfer`);
  expect(await json(await read())).toMatchObject({
    items: [
      {
        id: view.itemId,
        sameDay: true,
        originalDepartmentId: w.a,
        linkageStatus: { status: 'executed' },
      },
    ],
  });

  await w.setScope(w.applicant, [w.subject, w.b]);
  const response = await read();
  const text = await response.clone().text();
  expect(await json(response)).toMatchObject({ items: [], hiddenRowCount: 1 });
  for (const value of [view.itemId, w.a, employee.employeeId, 'originalDepartmentId', 'linkageStatus'])
    expect(text).not.toContain(value);
  expect(await effectRows(w, [employee.employeeId])).toEqual(before);
});

async function recoverableContract(w: RealSameDayWorld, employeeId: string) {
  const master = (kind: string) =>
    w
      .fixturePost(`/api/tenant/contracts/master-data/${kind}`, {
        name: '合成合同主数据',
        code: randomUUID(),
      })
      .then((res) => json<{ id: string }>(res, 201));
  const type = await master('types');
  const company = await master('companies');
  const { id } = await json<{ id: string }>(
    await w.fixturePost('/api/tenant/contracts/commands', {
      operation: 'create',
      mode: 'direct',
      employeeId,
      fields: {
        typeId: type.id,
        companyId: company.id,
        effectiveDate: '2026-09-01',
        endDate: '2028-08-31',
        termType: 'fixed',
        termMonths: 24,
        signingDate: '2026-08-25',
      },
    }),
    201,
  );
  return {
    linkage: { contract: { targetId: id, fields: { endDate: '2029-01-01' } } },
    setDeleted: (deleted: boolean) =>
      w.read((tx) => tx.execute(sql`UPDATE contract_records SET deleted=${deleted} WHERE id=${id}`)),
  };
}

async function recoverableDuty(w: RealSameDayWorld, mover: string) {
  const subordinate = await w.hire(w.a, false);
  const receiver = await w.hire(w.b, false);
  const at = async (manager: string | null) => {
    const record = (await w.record(subordinate.employeeId))!;
    await json(
      await w.seed.request(w.seed.hr.id, 'PATCH', `${EMP}/records/${record.id}`, {
        ifMatch: record.revision,
        body: { fields: { directManagerId: manager } },
      }),
    );
  };
  // 下属在 E 才汇报给未来入职的本人，同时在提交日已有可见的任职。
  w.seed.setNow(DUE);
  const { revision } = await json<{ revision: number }>(
    await w.seed.request(w.seed.hr.id, 'GET', `${EMP}/employees/${subordinate.employeeId}`),
  );
  await json(
    await w.fixturePost(
      `${EMP}/employees/${subordinate.employeeId}/businesses`,
      {
        kind: 'transfer',
        mode: 'direct',
        effectiveDate: E,
        fields: { departmentId: w.a, directManagerId: mover },
      },
      revision,
    ),
    201,
  );
  w.seed.setNow('2026-10-01T12:00:00Z');
  return {
    subordinate,
    receiver,
    at,
    linkage: {
      dutyTransfer: {
        subordinates: [
          {
            employeeId: subordinate.employeeId,
            receiverId: receiver.employeeId,
            relation: 'direct',
          },
        ],
      },
    },
  };
}

async function retryFixture(mode: '生效' | '子项') {
  const w = await createWorld('f601-retry', true);
  const employee = await w.hire(w.a, true);
  const affected = [employee.employeeId];
  if (mode === '生效') {
    const contract = await recoverableContract(w, employee.employeeId);
    const view = await w.approved(employee.employeeId, { linkage: contract.linkage });
    expect((await w.run()).completed).toEqual([view.id]);
    await contract.setDeleted(true);
    w.seed.setNow(DUE);
    expect((await w.schedule()).runs[0]).toMatchObject({ failed: [employee.businessId], errors: [] });
    await contract.setDeleted(false);
    const revision = (await w.record(employee.employeeId))!.revision;
    return { w, affected, view, employee, path: `${EMP}/businesses/${employee.businessId}/activation/retry`, revision };
  }
  const duty = await recoverableDuty(w, employee.employeeId);
  affected.push(duty.subordinate.employeeId, duty.receiver.employeeId);
  const view = await w.approved(employee.employeeId, { linkage: duty.linkage });
  expect((await w.run()).completed).toEqual([view.id]);
  w.seed.setNow(DUE);
  await duty.at(null);
  expect((await w.schedule()).runs[0]).toMatchObject({ activated: [employee.businessId], failed: [], errors: [] });
  const [item] = await w.read(async (tx) =>
    resultRows<{ id: string; revision: number; status: string }>(
      await tx.execute(
        sql`SELECT id, revision, status FROM transfer_linkage_items WHERE business_id=${employee.businessId}`,
      ),
    ),
  );
  expect(item?.status).toBe('failed');
  await duty.at(employee.employeeId);
  return {
    w,
    affected,
    view,
    employee,
    path: `${EMP}/transfers/linkage-items/${item!.id}/retry`,
    revision: item!.revision,
  };
}

it.each(['生效', '子项'] as const)('AC-OA-17/21 %s重试：真实无权、跨租户及撤权重放均拒绝且业务原样', async (mode) => {
  const { w, affected, view, employee, path, revision } = await retryFixture(mode);
  const { user: stranger } = await seedTenantWithMember(w.db, 'f601-foreign');
  const before = await effectRows(w, affected);
  const initialRows = await w.results(view.id);
  const retry = (user: string, idempotencyKey = randomUUID()) =>
    w.call('POST', path, { ifMatch: revision, body: {}, idempotencyKey }, user);

  await json(await w.call('GET', `${EMP}/businesses/${employee.businessId}`, {}, w.unprivileged));
  await expectError(await retry(w.unprivileged), 403, 'FORBIDDEN');
  expect(await effectRows(w, affected)).toEqual(before);
  expect(await w.results(view.id)).toEqual(initialRows);
  await expectError(await retry(stranger.id), 403, 'TENANT_NOT_MEMBER');
  expect(await effectRows(w, affected)).toEqual(before);
  expect(await w.results(view.id)).toEqual(initialRows);

  await w.writeObject(EMPLOYMENT_OBJECT, { retry: false });
  await expectError(await retry(w.applicant), 403, 'FORBIDDEN');
  expect(await effectRows(w, affected)).toEqual(before);
  expect(await w.results(view.id)).toEqual(initialRows);
  await w.writeObject(EMPLOYMENT_OBJECT);
  const key = randomUUID();
  const success = await json(await retry(w.applicant, key));
  expect(success).toMatchObject(mode === '生效' ? { activation: { status: 'effective' } } : { status: 'succeeded' });
  const settled = await effectRows(w, affected);
  expect(settled).not.toEqual(before);

  await w.writeObject(EMPLOYMENT_OBJECT, { retry: false });
  await expectError(await retry(w.applicant, key), 403, 'FORBIDDEN');
  expect(await effectRows(w, affected)).toEqual(settled);
  expect(await w.results(view.id)).toEqual(initialRows);
});
