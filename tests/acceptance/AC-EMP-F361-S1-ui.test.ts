import { useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import { notes } from '../../apps/web/src/employment-records/annotations.js';
import { controlledApi, everyField, type ControlledGrants } from './AC-LNK-support.js';
import { AT, EMPLOYMENT, ORGANIZATION, employmentFieldsAll, recordWorld } from './AC-EMP-F361-support.js';
import {
  buttons,
  click,
  confirmDelete,
  eventually,
  mount,
  record,
  standardActors,
  text,
} from './AC-EMP-F361-ui-support.js';
import { orgScope } from './support/revocable-rights.js';
import { pauseOrgs, seedAdjustment } from './support/org-adjustment-execution.js';
import { tenantApi } from './support/tenant-api.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();
const roles = ['standard_hr_specialist', 'standard_hr_admin', 'standard_org_system_admin'];
const action = '删除任职';
const refreshHint = '记录已变更，请刷新后重试';
const success = '删除任职记录成功';
const recordsPath = (employeeId: string) => `/api/tenant/employment/employees/${employeeId}/records?page=1&pageSize=15`;
const deletePath = (id: string) => `/api/tenant/employment/records/${id}`;
const worldAt = (label: string) => recordWorld(database().db, `f361-s1-${label}`);
const forWorld = (world: Awaited<ReturnType<typeof worldAt>>, grants: ControlledGrants) => {
  const request = controlledApi(world.db, world.as.tenant, world.as.user, grants, AT);
  const forward: NonNullable<NonNullable<Parameters<typeof mount>[2]>['request']> = (method, path, sent) =>
    request(method, path, {
      ...(sent?.ifMatch === undefined ? {} : { ifMatch: Number(sent.ifMatch) }),
      ...(sent?.body === undefined ? {} : { body: sent.body }),
      ...(sent?.idempotencyKey ? { key: sent.idempotencyKey } : {}),
    });
  return forward;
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
  expect(response.status, await response.clone().text()).toBe(200);
  expect(path).toBe(deletePath(world.toB.id));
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

async function refuse(options: {
  world: Awaited<ReturnType<typeof worldAt>>;
  status: number;
  code?: string;
  reason?: string;
  kind?: string;
  date?: string;
  setup?: Parameters<typeof mount>[2];
}) {
  const { world, setup } = options;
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
  expect(response.status, raw).toBe(options.status);
  if (options.code) expect(body.error).toMatchObject({ code: options.code });
  if (options.reason) expect(body.error.details).toMatchObject({ reason: options.reason });
  await eventually(() => expect(text()).toContain(body.error.message.replace(/\s+/g, '')));
  expect(text()).not.toContain(refreshHint);
  expect(document.querySelectorAll('section.staff-record')).toHaveLength(rows);
  expect(wire.deletes).toHaveLength(1);
  expect(await world.effects()).toEqual(before);
  return { raw, body };
}

it('AC-EMP-F361-03 后续记录、组织暂停与停用部门：真实拒绝文案、列表不变、不自动重试', async () => {
  const future = await worldAt('future');
  await refuse({ world: future, status: 409, code: 'EMPLOYMENT_FUTURE_VERSION_EXISTS', kind: '入职' });
  const paused = await worldAt('paused');
  const adjustment = await seedAdjustment(paused.db, paused.as.tenant, {
    createdBy: paused.as.user,
    subjectOrgId: paused.a.id,
    effectiveDate: '2026-10-01',
  });
  await pauseOrgs(paused.db, paused.as.tenant, adjustment.id, [paused.a.id]);
  await refuse({ world: paused, status: 409, reason: 'ORG_ADJUSTMENT_EXECUTING' });
  const disabled = await worldAt('disabled');
  const api = tenantApi(disabled.db, { clock: () => new Date(AT) });
  const patch = await api.request('PATCH', `/api/tenant/org/organizations/${disabled.a.id}`, {
    ...disabled.as,
    ifMatch: disabled.a.revision,
    body: { enabled: false, effectiveDate: '2026-09-15' },
  });
  expect(patch.status, await patch.clone().text()).toBe(200);
  await disabled.addBusiness({
    kind: 'transfer',
    mode: 'direct',
    effectiveDate: '2026-09-25',
    fields: { departmentId: disabled.c.id },
  });
  await refuse({
    world: disabled,
    status: 400,
    code: 'VALIDATION_FAILED',
    reason: 'EMPLOYMENT_DEPARTMENT_DISABLED',
    date: '2026-09-10',
  });
});

it('AC-EMP-F361-03 在途申请：范围内列真实单号，范围外只显示件数', async () => {
  for (const visible of [true, false]) {
    const world = await worldAt(`pending-${visible}`);
    await world.addBusiness({
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-09-20',
      fields: { departmentId: world.c.id },
    });
    const application = await world.apply(world.subject.employee.id, '2026-10-20', { departmentId: world.to.id });
    const orgIds = visible ? [world.a.id, world.b.id, world.c.id, world.to.id] : [world.a.id, world.b.id];
    const request = forWorld(world, {
      scopes: { [EMPLOYMENT]: orgScope(world.as.tenant, '2026-10-01', ...orgIds) },
    });
    const { raw } = await refuse({
      world,
      status: 409,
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
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-09-20',
      fields: { departmentId: world.to.id, isDepartmentHead: true, isStoreManager: true },
    },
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
    const { raw } = await refuse({
      world,
      status: 409,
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
  const visible = await refuse({
    world,
    status: 409,
    reason: 'EMPLOYMENT_LINKED_CHANGES_EXIST',
    date: '2026-09-20',
    setup: { request: forWorld(world, {}) },
  });
  expect(visible.raw).toContain('HRBP');
  const { raw } = await refuse({
    world,
    status: 409,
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

const transferOn = (date: string, fields: object) => ({
  kind: 'transfer',
  mode: 'direct',
  effectiveDate: date,
  fields,
});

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
  const add = async (world: Awaited<ReturnType<typeof worldAt>>, id: string, body: object) =>
    world.session.business(id, body, (await world.session.getEmployee(id)).revision);
  const peer = await limit.session.employee('合成占编员工');
  await add(limit, peer.id, {
    kind: 'hire',
    mode: 'direct',
    effectiveDate: '2026-09-01',
    fields: { departmentId: limit.c.id },
  });
  await add(limit, peer.id, transferOn('2026-09-15', { departmentId: limit.a.id }));
  await refuse({
    world: limit,
    status: 409,
    reason: 'ESTABLISHMENT_EXCEEDED',
    setup: { request: forWorld(limit, {}) },
  });

  const promotion = await worldAt('promotion');
  const probationer = await promotion.hired('合成转正员工', { probation: true });
  await add(promotion, probationer.employee.id, transferOn('2026-12-01', { departmentId: promotion.to.id }));
  await add(promotion, probationer.employee.id, {
    kind: 'regularization',
    mode: 'direct',
    effectiveDate: '2026-11-01',
    fields: {},
  });
  await refuse({
    world: promotion,
    status: 409,
    reason: 'REGULARIZATION_STATUS_PROPAGATED',
    kind: '转正',
    setup: { employeeId: probationer.employee.id, request: forWorld(promotion, {}) },
  });

  const cycle = await worldAt('cycle');
  const manager = await cycle.hired('合成前驱经理');
  const staff = await cycle.session.employee('合成循环汇报员工');
  await add(cycle, staff.id, {
    kind: 'hire',
    mode: 'direct',
    effectiveDate: '2026-09-01',
    fields: { departmentId: cycle.a.id, directManagerId: manager.employee.id },
  });
  await add(cycle, staff.id, transferOn('2026-09-10', { departmentId: cycle.to.id, directManagerId: null }));
  await add(cycle, staff.id, transferOn('2026-09-25', { departmentId: cycle.a.id, directManagerId: null }));
  await add(
    cycle,
    manager.employee.id,
    transferOn('2026-09-15', { departmentId: cycle.a.id, directManagerId: staff.id }),
  );
  await refuse({
    world: cycle,
    status: 400,
    code: 'VALIDATION_FAILED',
    reason: 'REPORTING_CYCLE',
    date: '2026-09-10',
    setup: { employeeId: staff.id, request: forWorld(cycle, {}) },
  });
});
