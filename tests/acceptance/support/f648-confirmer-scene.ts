/**
 * F-648 验收场景夹具：确认人先是外部人员（与尚未同步的员工同邮箱），对象的上级指向外部人员，确认链接发给外部人员。
 * 主验收与升级验收共用。
 */
import { expect } from 'vitest';
import { loginEmailOf } from '../AC-EMP-support.js';
import { type PersonView, type World360 } from '../AC-360-support.js';

export async function hire(w: World360, name: string, orgId: string, managerId?: string) {
  const employee = await w.session.employee(name);
  await w.session.business(
    employee.id,
    {
      kind: 'hire',
      mode: 'direct',
      effectiveDate: '2025-01-01',
      fields: { departmentId: orgId, ...(managerId ? { directManagerId: managerId } : {}) },
    },
    employee.revision,
  );
  return employee;
}

/** 确认人 Ext 先是外部人员（邮箱与尚未同步的员工 M 相同）；对象 E 的上级指向 Ext，确认链接发给 Ext。 */
export async function externalConfirmerScene(
  w: World360,
  opts: { leaf?: boolean; label?: string; weights?: Record<string, number> } = {},
) {
  const alpha = await w.session.org(`甲部门${opts.label ?? ''}`, { establishedOn: '2025-01-01' });
  const M = await hire(w, '确认人M', alpha.id);
  const E = await hire(w, '对象E', alpha.id, M.id);
  const P1 = await hire(w, '同部门P1', alpha.id, M.id);
  // 第 7 轮：leaf 场景的确认人是没有下属、不负责任何组织的普通员工（非负责人账号），默认仍是负责人 M
  const confirmer = opts.leaf ? await hire(w, '确认人L', alpha.id) : M;
  const ext = await w.ok<PersonView>(
    w.request('POST', '/people', { ifMatch: 0, body: { name: '外部确认人', email: loginEmailOf(confirmer.id) } }),
    201,
  );
  const sync = await w.ok<{ created: { personId: string; employeeId: string }[] }>(
    w.request('POST', '/people/sync', { body: {} }),
  );
  const pending = await w.ok<{ items: { employeeId: string }[] }>(w.request('GET', '/people/sync-conflicts'));
  expect(
    pending.items.map((c) => c.employeeId),
    '前提：确认人与外部人员同邮箱，等待管理员确认挂接',
  ).toEqual([confirmer.id]);
  const personOf = (id: string) => sync.created.find((c) => c.employeeId === id)!.personId;
  const setSuperior = async (personId: string) => {
    const target = await w.ok<PersonView>(w.request('GET', `/people/${personId}`));
    await w.ok(
      w.request('PUT', `/people/${personId}`, { ifMatch: target.revision, body: { superiorPersonId: ext.id } }),
    );
  };
  await setSuperior(personOf(E.id));
  const q = await w.enableQuestionnaire(await w.keyBehavior(opts.weights));
  const activity = await w.activity();
  const inviteToken = async (employeeId: string) => {
    const object = await w.object(activity.id, personOf(employeeId), [q.id]);
    await w.ok(
      w.request('POST', `/activities/${activity.id}/objects/${object.id}/confirmation`, { ifMatch: 0, body: {} }),
      201,
    );
    return w.token(activity.id, ext.id, 'survey360.confirm_invitation');
  };
  const invite = async (employeeId: string) => w.link(await inviteToken(employeeId));
  /** 再招一名员工、同步成人员、上级指向 Ext，并给 Ext 签发一条新的确认链接（挂接 / 改挂之后重新签发用）。 */
  const inviteNew = async (name: string) => {
    const employee = await hire(w, name, alpha.id, M.id);
    const created = await w.ok<{ created: { personId: string; employeeId: string }[] }>(
      w.request('POST', '/people/sync', { body: {} }),
    );
    const personId = created.created.find((c) => c.employeeId === employee.id)!.personId;
    await setSuperior(personId);
    const object = await w.object(activity.id, personId, [q.id]);
    await w.ok(
      w.request('POST', `/activities/${activity.id}/objects/${object.id}/confirmation`, { ifMatch: 0, body: {} }),
      201,
    );
    return w.link(await w.token(activity.id, ext.id, 'survey360.confirm_invitation'));
  };
  const oldToken = await inviteToken(E.id);
  const oldLink = w.link(oldToken);
  const attach = async () => {
    const [conflict] = (
      await w.ok<{ items: { id: string; revision: number }[] }>(w.request('GET', '/people/sync-conflicts'))
    ).items;
    await w.ok(
      w.request('POST', `/people/sync-conflicts/${conflict!.id}/resolve`, {
        ifMatch: conflict!.revision,
        body: { action: 'link', personId: ext.id },
      }),
    );
  };
  return {
    alpha,
    M,
    P1,
    confirmer,
    ext,
    personOf,
    setSuperior,
    invite,
    inviteToken,
    inviteNew,
    oldLink,
    oldToken,
    attach,
  };
}
