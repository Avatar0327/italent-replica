import { randomUUID } from 'node:crypto';
import { bootstrapTenantAdmin } from '@italent/api';
import { pgErrorCode, sql, withTenant } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { testDbMode, useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as expiry from '../../apps/api/src/modules/esign/expiry.js';
import * as access from '../../apps/api/src/modules/esign/record-access.js';
import * as records from '../../apps/api/src/modules/esign/records.js';
import { addMember, createProfile, grant, makeGrantable, setObjectPermission } from './AC-PRM-support.js';
import { SIGN_AT } from './AC-TRF-F481-s2-support.js';
import { BASE, json, RECORD, recordsWorld } from './AC-TRF-F481-s3b-support.js';
import { settledOrBlocked, withRelease } from './support/pg-interleave.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
afterEach(() => {
  vi.restoreAllMocks();
});

async function world() {
  const { db } = database();
  const w = await recordsWorld(db, uniqueSuffix());
  const person = await w.hire('合成调动员工', {}, w.to.id);
  const contract = await w.contract(person.employee.id);
  const end = new Date(SIGN_AT);
  end.setUTCFullYear(end.getUTCFullYear() + 3);
  await w.saved(
    await w.transfer(person, {
      mode: 'direct',
      submit: false,
      fields: { departmentId: w.from.id },
      linkage: {
        contract: { targetId: contract.id, fields: { endDate: end.toISOString().slice(0, 10) } },
        esign: { templateIds: [w.templates[0]!.id] },
      },
    }),
  );
  // 小编号先处理，以便在首个保存点中改变第二人的部门，不依赖随机 UUID 顺序。
  const tasks = (await w.tasks()).sort((a, b) => a.id.localeCompare(b.id));
  expect(tasks.map((t) => t.status)).toEqual(['signing', 'signing']);
  const inside = tasks[0]!;
  const outside = tasks[1]!;
  const department = inside.id === w.task.id ? w.to.id : w.from.id;
  const next = new Date(SIGN_AT);
  next.setUTCDate(next.getUTCDate() + 1);
  w.session.setNow(next.toISOString());
  const api = tenantApi(db, { authorize: undefined, clock: () => next });
  const seed = {
    db,
    tenant: w.session.tenant,
    admin: w.session.user,
    asAdmin: w.as,
    api,
    adminRecord: await bootstrapTenantAdmin(db, { tenantId: w.tenantId, userId: w.session.user.id }, cmd()),
  };
  const hr = await addMember(seed, 'ScopeHR');
  const profile = await createProfile(seed, 'ScopeHR');
  const definition = MODULE_OBJECTS.eSignRecord;
  expect(
    (
      await setObjectPermission(
        seed,
        profile,
        {
          dataOperations: { create: false, update: false, delete: false },
          fields: definition.fields.map((f) => ({ fieldCode: f.code, view: true, edit: false })),
          buttons: definition.buttons.map((b) => ({ buttonCode: b.code, level: b.level })),
        },
        RECORD,
      )
    ).status,
  ).toBe(200);
  await makeGrantable(seed, [profile.id]);
  expect((await grant(seed, hr.id, profile.id)).status).toBe(201);
  async function assign(orgs: string[], revision: number) {
    const unit = await json(
      await api.request('POST', '/api/tenant/permission/mous', {
        ...w.as,
        ifMatch: 0,
        body: {
          code: uniqueSuffix(),
          name: '测试范围' + revision,
          orgRanges: orgs.map((orgId) => ({ orgId, includeDescendants: false })),
        },
      }),
      201,
    );
    await json(
      await api.request('PUT', '/api/tenant/permission/scopes/' + hr.id + '/TenantBase', {
        ...w.as,
        ifMatch: revision,
        body: { kind: 'mou', mouId: unit.id },
      }),
    );
  }
  const as = { tenant: w.tenantId, user: hr.id };
  const list = async () =>
    (await json(await api.request('GET', BASE + '/records', as))).items.map((t: { id: string }) => t.id).sort();
  await assign([w.to.id, w.from.id], 0);
  expect(await list()).toEqual([inside.id, outside.id]);
  await assign([department], 1);
  expect(await list()).toEqual([inside.id]);
  const batch = (action: string, items: records.RecordItem[]) =>
    api.request('POST', BASE + '/records/' + action, {
      ...as,
      body: { items: items.map(({ id, revision }) => ({ id, revision })) },
    });
  async function moveInside() {
    await w.saved(
      await w.transfer(
        { employee: { id: outside.employeeId } },
        {
          mode: 'direct',
          submit: false,
          effectiveDate: next.toISOString().slice(0, 10),
          fields: { departmentId: department },
        },
      ),
    );
    expect(await list()).toEqual([inside.id, outside.id]);
  }
  return { w, inside, outside, batch, list, moveInside };
}

const missing = (id: string) => ({ id, ok: false, code: 'NOT_FOUND' });

describe.skipIf(testDbMode() !== 'pg')('AC-AUTH-S1c3a2 DEC-1506 签署记录预锁范围', () => {
  it.each(['revoke', 'remind'])('%s 失去人员范围后不得等待员工的签署锁', async (action) => {
    const { w, outside, batch } = await world();
    const signer = w.request({}, outside.employeeSignerUserId!);
    let held!: () => void;
    let resume!: () => void;
    const ready = new Promise<void>((resolve) => {
      held = resolve;
    });
    const release = new Promise<void>((resolve) => {
      resume = resolve;
    });
    // signMine 已按本人身份锁定任务，尚未检查到期或写入签署结果。
    const expire = expiry.expireSignTask;
    vi.spyOn(expiry, 'expireSignTask').mockImplementationOnce(async (...args) => {
      expect(args[2]).toBe(outside.id);
      held();
      await release;
      return expire(...args);
    });
    await withRelease(resume, async ({ track }) => {
      const sign = track(
        signer('POST', BASE + '/mine/' + outside.id + '/sign', { body: { revision: outside.revision } }),
      );
      expect(await Promise.race([ready, sign])).toBeUndefined();
      for (const id of [randomUUID(), outside.id]) {
        const request = track(batch(action, [{ id, revision: outside.revision }]));
        expect(await settledOrBlocked(w.db, request, 1)).toBe('settled');
        expect(await json(await request)).toEqual({ items: [missing(id)] });
      }
      resume();
      expect(await json(await sign)).toMatchObject({ id: outside.id, currentNode: 'enterprise' });
    });
  });

  it.each([false, true])('混合批次只锁范围内任务，预锁后调入=%s', async (move) => {
    const { w, inside, outside, batch, moveInside } = await world();
    const read = access.loadVisibleSignTask;
    const checked: string[] = [];
    vi.spyOn(access, 'loadVisibleSignTask').mockImplementation(async (...args) => {
      if (args[4]) {
        checked.push(args[2]);
        if (move && args[2] === inside.id) await moveInside();
      }
      return read(...args);
    });
    // 批次已处理完各项，外层命令仍未提交。另一连接 NOWAIT 探测两条任务。
    const probe = (id: string) =>
      withTenant(w.db, w.tenantId, async (tx) => {
        await tx.execute(sql`SELECT id FROM esign_tasks WHERE tenant_id=${w.tenantId}
        AND id=${id}::uuid FOR UPDATE NOWAIT`);
        return 'free';
      }).catch(pgErrorCode);
    const act = records.actOnRecords;
    const locks: string[] = [];
    vi.spyOn(records, 'actOnRecords').mockImplementation(async (...args) => {
      const result = await act(...args);
      for (const task of [inside, outside]) locks.push(String(await probe(task.id)));
      return result;
    });
    const response = await json(await batch('remind', [outside, inside]));
    expect(response.items).toEqual([missing(outside.id), { id: inside.id, ok: true }]);
    expect(locks).toEqual(['55P03', 'free']);
    expect(checked).toEqual([inside.id]);
    expect((await w.notices()).map((row) => row.business_id)).toEqual([inside.id]);
  });
});
