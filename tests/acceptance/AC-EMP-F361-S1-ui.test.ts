import { useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import { notes } from '../../apps/web/src/employment-records/annotations.js';
import { commandResultPath } from '../../apps/web/src/foundation/forms/command-result.js';
import { controlledApi, everyField, type ControlledGrants } from './AC-LNK-support.js';
import { AT, EMPLOYMENT, ORGANIZATION, employmentFieldsAll, recordWorld } from './AC-EMP-F361-support.js';
import * as view from './AC-EMP-F361-ui-support.js';
import { orgScope } from './support/revocable-rights.js';
import { pauseOrgs, seedAdjustment } from './support/org-adjustment-execution.js';
import { tenantApi } from './support/tenant-api.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const { buttons, browserDelete, click, confirmDelete, eventually, mount, record, standardActors, text } = view;
const database = useTestDb();
const roles = ['standard_hr_specialist', 'standard_hr_admin', 'standard_org_system_admin'];
const action = '删除任职';
const refreshHint = '记录已变更，请刷新后重试';
const success = '删除任职记录成功';
const recordsPath = (employeeId: string) => `/api/tenant/employment/employees/${employeeId}/records?page=1&pageSize=15`;
const deletePath = (id: string) => `/api/tenant/employment/records/${id}`;
const worldAt = (label: string) => recordWorld(database().db, `f361-s1-${label}`);
const forWorld = (world: Awaited<ReturnType<typeof worldAt>>, grants: ControlledGrants): view.RequestApi => {
  const request = controlledApi(world.db, world.as.tenant, world.as.user, grants, AT);
  return (method, path, sent) =>
    request(method, path, {
      ifMatch: sent?.ifMatch === undefined ? undefined : Number(sent.ifMatch),
      body: sent?.body,
      key: sent?.idempotencyKey ?? undefined,
    });
};

it('AC-EMP-F361-01 三种标准角色均显示档案入口；按钮或关键字段缺失时隐藏，范围外返回 404', async () => {
  const world = await worldAt('visibility');
  const actorFor = await standardActors(world);
  for (const role of roles) {
    const actor = await actorFor(role);
    await mount(world, actor);
    await eventually(() => expect(buttons(action), role).toHaveLength(2));
  }
  const outsider = await actorFor(roles[0]!, [world.c.id]);
  await mount(world, outsider);
  expect((await outsider.request('GET', recordsPath(world.subject.employee.id))).status).toBe(404);
  await eventually(() => expect(text()).toContain('页面或记录不存在'));
  expect(buttons(action)).toHaveLength(0);

  const restricted = await actorFor(roles[0]!);
  for (const field of ['status', 'id', 'revision', 'kind']) {
    await restricted.restrict(field);
    const response = await restricted.request('GET', recordsPath(world.subject.employee.id));
    expect(response.status).toBe(200);
    const { items } = (await response.json()) as { items: object[] };
    expect(items).toHaveLength(2);
    expect(items[0]).not.toHaveProperty(field);
    for (const allowed of ['id', 'revision', 'kind'].filter((key) => key !== field))
      expect(items[0]).toHaveProperty(allowed);
    await mount(world, restricted);
    if (field === 'status') await eventually(() => expect(buttons(action)).toHaveLength(2));
    else {
      await eventually(() => expect(document.querySelectorAll('section.staff-record')).toHaveLength(2));
      expect(buttons(action)).toHaveLength(0);
    }
  }
  const noButton = await actorFor(roles[1]!);
  await noButton.restrict('', true);
  await mount(world, noButton);
  await eventually(() => expect(buttons('编辑任职')).toHaveLength(2));
  expect(buttons(action)).toHaveLength(0);
});

it('AC-EMP-F361-02 / 13 页面提交原因、头部版本与命令 ID；刷新档案与记录，前驱成当前；同键不重复删除', async () => {
  const world = await worldAt('reason');
  const actor = await (await standardActors(world))(roles[1]!);
  const onSaved = vi.fn();
  const wire = await mount(world, actor, { detail: true, onSaved });
  await eventually(() => expect(text(record('调动'))).toContain('生效中'));
  const revision = (await world.business(world.toB.id)).revision;
  await confirmDelete('调动', '  合成删除原因  ');
  await eventually(() => expect(wire.deletes, '确认后发出 DELETE 请求').toHaveLength(1));
  const { response, sent, path } = wire.deletes[0]!;
  expect(path).toBe(deletePath(world.toB.id));
  expect(response.status, await response.clone().text()).toBe(200);
  expect(sent).toMatchObject({ ifMatch: String(revision), body: { reason: '合成删除原因' } });
  expect(sent.idempotencyKey).toMatch(/^[\da-f-]{36}$/);
  await eventually(() => {
    expect(text()).toContain(success);
    expect(record('调动')).toBeUndefined();
    expect(text(record('入职'))).toContain('生效中');
    expect(wire.reads.filter((path) => path === recordsPath(world.subject.employee.id)).length).toBeGreaterThan(1);
    expect(
      wire.reads.filter((path) => path === `/api/tenant/personnel/employees/${world.subject.employee.id}`),
    ).toHaveLength(2);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
  const audit = await world.auditReader(employmentFieldsAll).deleteDetail(world.toB.id);
  expect(audit?.snapshot).toMatchObject({ deleteReason: '合成删除原因' });
  const replay = await actor.request('DELETE', path, sent);
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect(await replay.json()).toEqual(await response.json());
  expect(await world.deleteAudit(world.toB.id)).toHaveLength(1);
});

it.each([false, true])('AC-EMP-F361-13 结果未知关闭重开保留原因，确认失败后显式重提（修改原因=%s）', async (edit) => {
  const world = await worldAt(`reason-recovery-${edit}`);
  const actor = await (await standardActors(world))(roles[1]!);
  const original = '合成首次删除原因';
  const finalReason = edit ? '合成修改后删除原因' : original;
  let allowResult!: () => void;
  const pendingResult = new Promise<void>((resolve) => {
    allowResult = resolve;
  });
  const rejectedRevision = (await world.business(world.toB.id)).revision + 1;
  let deleteCount = 0;
  let lostCommandId: string | null = null;
  const request = vi.fn<view.RequestApi>(async (method, path, sent) => {
    if (method === 'DELETE' && ++deleteCount === 1) {
      lostCommandId = sent?.idempotencyKey ?? null;
      expect(sent?.body).toEqual({ reason: original });
      const rejected = await actor.request(method, path, { ...sent!, ifMatch: String(rejectedRevision) });
      expect(rejected.status).toBe(409);
      throw new TypeError('模拟服务端拒绝后连接断开');
    }
    if (lostCommandId && path === commandResultPath(lostCommandId)) await pendingResult;
    return actor.request(method, path, sent);
  });
  const wire = await mount(world, actor, { request });
  await confirmDelete('调动', original);
  const dialog = () => document.querySelector('[role="dialog"].ant-modal')!;
  await eventually(() => expect(text(dialog())).toContain('结果待确认'));
  await click('取消', dialog());
  await eventually(() => expect(dialog()).toBeNull());
  await click(action, record('调动'));
  expect(dialog().querySelector('textarea')?.value, '重开确认层回填原删除原因').toBe(original);
  expect(dialog().querySelector('textarea')?.disabled).toBe(true);
  try {
    await click('查询结果', dialog());
    expect(lostCommandId).not.toBeNull();
    expect(request.mock.calls.map(([method, path]) => [method, path])).toContainEqual([
      'GET',
      commandResultPath(lostCommandId!),
    ]);
    expect(buttons('确定', dialog())[0]?.disabled).toBe(true);
    expect(deleteCount).toBe(1);
  } finally {
    allowResult();
  }
  await eventually(() => expect(text(dialog())).toContain('已确认原命令未执行成功'));
  expect(dialog().querySelector('textarea')?.value).toBe(original);
  expect(dialog().querySelector('textarea')?.disabled).toBe(false);
  expect(deleteCount).toBe(1);
  expect(await world.deleteAudit(world.toB.id)).toHaveLength(0);
  if (edit) await view.fillDeleteReason(dialog(), `  ${finalReason}  `);
  await click('确定', dialog());
  await eventually(() => expect(text()).toContain(success));
  expect(deleteCount).toBe(2);
  expect(wire.deletes[0]?.sent.body).toEqual({ reason: finalReason });
  expect(wire.deletes[0]?.sent.idempotencyKey).not.toBe(lostCommandId);
  const audit = await world.auditReader(employmentFieldsAll).deleteDetail(world.toB.id);
  expect(audit?.snapshot).toMatchObject({ deleteReason: finalReason });
});

it('AC-EMP-F361-04 真实过期版本拒绝；刷新后显式重提才删除，不填原因可成功', async () => {
  const world = await worldAt('revision');
  const actor = await (await standardActors(world))(roles[1]!);
  const wire = await mount(world, actor);
  await eventually(() => expect(buttons(action)).toHaveLength(2));
  const staleRevision = (await world.business(world.toB.id)).revision;
  const patch = await world.session.request('PATCH', `/records/${world.toB.id}`, {
    ifMatch: staleRevision,
    body: { fields: { remarks: '合成并发修改' } },
  });
  expect(patch.status, await patch.clone().text()).toBe(200);
  await confirmDelete();
  await eventually(() => expect(text()).toContain(refreshHint));
  expect(wire.deletes).toHaveLength(1);
  expect(wire.deletes[0]?.response.status).toBe(409);
  expect(await wire.deletes[0]?.response.json()).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
  expect(await world.deleteAudit(world.toB.id)).toHaveLength(0);
  await click('刷新列表');
  await eventually(() => expect(buttons(action)).toHaveLength(2));
  expect(wire.deletes).toHaveLength(1);
  await confirmDelete();
  await eventually(() => expect(text()).toContain(success));
  expect(wire.deletes).toHaveLength(2);
  expect(wire.deletes[1]?.sent).toMatchObject({ ifMatch: String(staleRevision + 1), body: {} });
  expect(wire.deletes[1]?.sent.idempotencyKey).not.toBe(wire.deletes[0]?.sent.idempotencyKey);
  expect((await world.deleteAudit(world.toB.id))[0]?.before).not.toHaveProperty('deleteReason');
});

it('AC-EMP-F361-05 已生效离职、退休行可读但无删除入口', async () => {
  const world = await worldAt('exit');
  const actor = await (await standardActors(world))(roles[1]!);
  for (const [kind, label] of [
    ['leave', '离职'],
    ['retirement', '退休'],
  ] as const) {
    const { employee } = await world.hired(`合成${label}员工`);
    await world.session.business(
      employee.id,
      { kind, mode: 'direct', lastWorkDate: '2026-09-20', fields: {} },
      (await world.session.getEmployee(employee.id)).revision,
    );
    await mount(world, actor, { employeeId: employee.id });
    await eventually(() => expect(buttons(action, record('入职'))).toHaveLength(1));
    expect(record(label)).toBeDefined();
    expect(buttons(action, record(label))).toHaveLength(0);
  }
});

it('AC-EMP-F361-12 列表说明引导到档案，不再把删除任职列为不实现', () => {
  const decision = notes['employment-records']!.decision;
  expect(decision).toContain('删除任职请进员工档案任职记录页签');
  expect(decision).not.toContain('“删除任职”、导入');
});

async function refuse(
  world: Awaited<ReturnType<typeof worldAt>>,
  options: {
    status?: number;
    code?: string;
    reason?: string;
    kind?: string;
    date?: string;
    setup?: Parameters<typeof mount>[2];
  },
) {
  const { setup } = options;
  const actor = await (await standardActors(world))(roles[1]!);
  const wire = await mount(world, actor, setup);
  const before = await world.effects();
  await eventually(() => expect(record(options.kind ?? '调动')).toBeDefined());
  const rows = document.querySelectorAll('section.staff-record').length;
  await confirmDelete(options.kind, undefined, options.date);
  await eventually(() => expect(wire.deletes, '拒绝只提交一次').toHaveLength(1));
  const response = wire.deletes[0]!.response;
  const raw = await response.clone().text();
  const body = (await response.json()) as { error: { message: string; details?: unknown } };
  expect(response.status, raw).toBe(options.status ?? 409);
  if (options.code) expect(body.error).toMatchObject({ code: options.code });
  if (options.reason) expect(body.error.details).toMatchObject({ reason: options.reason });
  await eventually(() => expect(text()).toContain(body.error.message.replace(/\s+/g, '')));
  expect(text()).not.toContain(refreshHint);
  expect(document.querySelectorAll('section.staff-record')).toHaveLength(rows);
  expect(wire.deletes).toHaveLength(1);
  expect(await world.effects()).toEqual(before);
  return raw;
}

it('AC-EMP-F361-03 后续记录、组织暂停与停用部门：真实拒绝文案、列表不变、不自动重试', async () => {
  const future = await worldAt('future');
  await refuse(future, { code: 'EMPLOYMENT_FUTURE_VERSION_EXISTS', kind: '入职' });
  const paused = await worldAt('paused');
  const adjustment = await seedAdjustment(paused.db, paused.as.tenant, {
    createdBy: paused.as.user,
    subjectOrgId: paused.a.id,
    effectiveDate: '2026-10-01',
  });
  await pauseOrgs(paused.db, paused.as.tenant, adjustment.id, [paused.a.id]);
  await refuse(paused, { reason: 'ORG_ADJUSTMENT_EXECUTING' });
  const disabled = await worldAt('disabled');
  const api = tenantApi(disabled.db, { clock: () => new Date(AT) });
  const patch = await api.request('PATCH', `/api/tenant/org/organizations/${disabled.a.id}`, {
    ...disabled.as,
    ifMatch: disabled.a.revision,
    body: { enabled: false, effectiveDate: '2026-09-15' },
  });
  expect(patch.status, await patch.clone().text()).toBe(200);
  await disabled.addBusiness(transferOn('2026-09-25', { departmentId: disabled.c.id }));
  await refuse(disabled, {
    status: 400,
    code: 'VALIDATION_FAILED',
    reason: 'EMPLOYMENT_DEPARTMENT_DISABLED',
    date: '2026-09-10',
  });
});

it('AC-EMP-F361-03 在途申请：范围内列真实单号，范围外只显示件数', async () => {
  for (const visible of [true, false]) {
    const world = await worldAt(`pending-${visible}`);
    await world.addBusiness(transferOn('2026-09-20', { departmentId: world.c.id }));
    const application = await world.apply(world.subject.employee.id, '2026-10-20', { departmentId: world.to.id });
    const orgIds = visible ? [world.a.id, world.b.id, world.c.id, world.to.id] : [world.a.id, world.b.id];
    const request = forWorld(world, {
      scopes: { [EMPLOYMENT]: orgScope(world.as.tenant, '2026-10-01', ...orgIds) },
    });
    const raw = await refuse(world, {
      reason: 'EMPLOYMENT_PENDING_APPLICATION_EXISTS',
      setup: { request },
      date: '2026-09-10',
    });
    if (visible) {
      expect(raw).toContain(application.id);
      expect(text()).toContain(application.id);
    } else {
      expect(raw).not.toContain(application.id);
      expect(text()).not.toContain(application.id);
      expect(text()).toContain('另有1个无权查看的申请');
    }
  }
});

it('AC-EMP-F361-03 联动有权显示角色及组织名；撤回组织角色读权后，信封及页面均不披露', async () => {
  const world = await worldAt('linkage');
  const { employee } = await world.hired('合成联动人员');
  await world.session.business(
    employee.id,
    transferOn('2026-09-20', { departmentId: world.to.id, isDepartmentHead: true, isStoreManager: true }),
    (await world.session.getEmployee(employee.id)).revision,
  );
  for (const visible of [true, false]) {
    const request = forWorld(world, {
      fields: visible
        ? {}
        : {
            [ORGANIZATION]: everyField(ORGANIZATION).filter(
              (field) => !['personInChargeId', 'shopOwnerId'].includes(field),
            ),
          },
    });
    const raw = await refuse(world, {
      reason: 'EMPLOYMENT_LINKED_CHANGES_EXIST',
      setup: { employeeId: employee.id, request },
    });
    for (const item of ['调入部门', '负责人', '店长']) {
      if (visible) {
        expect(raw).toContain(item);
        expect(text()).toContain(item);
      } else {
        expect(raw).not.toContain(item);
        expect(text()).not.toContain(item);
      }
    }
    for (const item of ['orgId', 'roles', world.to.id]) {
      if (!visible) expect(raw).not.toContain(item);
      expect(text(document.querySelector('[role="dialog"].ant-modal')!)).not.toContain(item);
    }
  }
});

it('AC-EMP-F361-03 有权看负责人和店长但不能看 HRBP 时，联动整体脱敏', async () => {
  const world = await worldAt('mixed');
  const employee = world.subject.employee;
  const receiver = await world.hired('合成转交接收人');
  const api = tenantApi(world.db, { clock: () => new Date(AT) });
  const patch = await api.request('PATCH', `/api/tenant/org/organizations/${world.b.id}`, {
    ...world.as,
    ifMatch: world.b.revision,
    body: { effectiveDate: '2026-09-10', hrbpId: employee.id },
  });
  expect(patch.status, await patch.clone().text()).toBe(200);
  const transfer = await world.session.request('POST', `/transfers/employees/${employee.id}`, {
    ifMatch: (await world.session.getEmployee(employee.id)).revision,
    body: {
      initiator: 'hr',
      transferTypeCode: 'cross_department',
      mode: 'direct',
      effectiveDate: '2026-09-20',
      fields: { departmentId: world.to.id, isDepartmentHead: true, isStoreManager: true },
      linkage: { dutyTransfer: { orgRoles: [{ orgId: world.b.id, role: 'hrbp', receiverId: receiver.employee.id }] } },
    },
  });
  expect(transfer.status, await transfer.clone().text()).toBe(201);
  const visible = await refuse(world, {
    reason: 'EMPLOYMENT_LINKED_CHANGES_EXIST',
    date: '2026-09-20',
    setup: { request: forWorld(world, {}) },
  });
  expect(visible).toContain('HRBP');
  const raw = await refuse(world, {
    reason: 'EMPLOYMENT_LINKED_CHANGES_EXIST',
    date: '2026-09-20',
    setup: {
      request: forWorld(world, {
        fields: { [ORGANIZATION]: everyField(ORGANIZATION).filter((field) => field !== 'hrbpId') },
      }),
    },
  });
  const dialog = document.querySelector('[role="dialog"].ant-modal')!;
  for (const secret of ['负责人', '店长', 'HRBP', 'B部门', '调入部门', 'orgId', 'roles', world.b.id, world.to.id]) {
    expect(raw).not.toContain(secret);
    expect(text(dialog)).not.toContain(secret);
  }
});

const directOn = (kind: string, effectiveDate: string, fields: object) => ({
  kind,
  mode: 'direct',
  effectiveDate,
  fields,
});
const transferOn = (date: string, fields: object) => directOn('transfer', date, fields);

it('AC-EMP-F361-03 编制、转正传播与循环汇报：按真实信封提示，拒绝后列表不变', async () => {
  const limit = await worldAt('capacity');
  const api = tenantApi(limit.db, { clock: () => new Date(AT) });
  const post = (path: string, body: object) =>
    api.request('POST', `/api/tenant/establishment/${path}`, { ...limit.as, ifMatch: 0, body });
  const scheme = await post('schemes', {
    name: '合成严格编制',
    periodType: 'annual',
    maintenanceMode: 'local',
    startDate: '2026-01-01',
    occupancyRanges: [{ employmentType: 'internal' }],
  });
  expect(scheme.status, await scheme.clone().text()).toBe(201);
  const capacity = await post('capacities', {
    orgId: limit.a.id,
    schemeId: ((await scheme.json()) as { id: string }).id,
    periodStart: '2026-01-01',
    localCapacity: 1,
    strictControl: true,
  });
  expect(capacity.status, await capacity.clone().text()).toBe(201);
  const add = async (world: Awaited<ReturnType<typeof worldAt>>, id: string, body: ReturnType<typeof directOn>) =>
    world.session.business(id, body, (await world.session.getEmployee(id)).revision);
  const peer = await limit.session.employee('合成占编员工');
  await add(limit, peer.id, directOn('hire', '2026-09-01', { departmentId: limit.c.id }));
  await add(limit, peer.id, transferOn('2026-09-15', { departmentId: limit.a.id }));
  await refuse(limit, { reason: 'ESTABLISHMENT_EXCEEDED', setup: { request: forWorld(limit, {}) } });

  const promotion = await worldAt('promotion');
  const probationer = await promotion.hired('合成转正员工', { probation: true });
  await add(promotion, probationer.employee.id, transferOn('2026-12-01', { departmentId: promotion.to.id }));
  await add(promotion, probationer.employee.id, directOn('regularization', '2026-11-01', {}));
  await refuse(promotion, {
    reason: 'REGULARIZATION_STATUS_PROPAGATED',
    kind: '转正',
    setup: { employeeId: probationer.employee.id, request: forWorld(promotion, {}) },
  });

  const cycle = await worldAt('cycle');
  const manager = await cycle.hired('合成前驱经理');
  const staff = await cycle.session.employee('合成循环汇报员工');
  await add(
    cycle,
    staff.id,
    directOn('hire', '2026-09-01', {
      departmentId: cycle.a.id,
      directManagerId: manager.employee.id,
    }),
  );
  await add(cycle, staff.id, transferOn('2026-09-10', { departmentId: cycle.to.id, directManagerId: null }));
  await add(cycle, staff.id, transferOn('2026-09-25', { departmentId: cycle.a.id, directManagerId: null }));
  await add(
    cycle,
    manager.employee.id,
    transferOn('2026-09-15', { departmentId: cycle.a.id, directManagerId: staff.id }),
  );
  await refuse(cycle, {
    status: 400,
    code: 'VALIDATION_FAILED',
    reason: 'REPORTING_CYCLE',
    date: '2026-09-10',
    setup: { employeeId: staff.id, request: forWorld(cycle, {}) },
  });
});

it.runIf(!!process.env.F361_BROWSER_URL)('AC-EMP-F361-02 / 12 浏览器：列表无删除，档案删除并刷新当前任职', async () => {
  const world = await worldAt('browser');
  await browserDelete(await (await standardActors(world))(roles[1]!));
});
