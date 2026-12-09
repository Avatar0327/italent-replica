import { and, employmentActivationAttempts as attempts, eq, sql, withTenant, type Db } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { expect } from 'vitest';
import { approvalWorld, type InstanceView } from './AC-APV-support.js';
import { installProbationSeeds } from './AC-EMP-support.js';
import { landingState } from './AC-ORG-38-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { deniesFieldWrite, orgScope, revocable } from './support/revocable-rights.js';
import { tenantApi } from './support/tenant-api.js';

const EMP = '/api/tenant/employment';
const AT = '2026-10-10T01:00:00Z';
const DAY = '2026-10-10';

/**
 * chain：H 的工作地是“乙地点”，L 显式写回“乙地点”；Q（10-06）手改成“原地点”，O（10-07）与 O2（10-11）复制它。
 * HR 在 10-02 把 H 改成“丙地点”再改回“原地点”，两条命令（乙→丙、丙→原）当时都没命中它们（它们是“原地点”）。
 * L 在 10-10 落地后 O2 改复制 L（乙），只有重放命令才能再回到“原地点”（设计 §6.5.2 第 2 步，P2-1 越权场景）。
 */
export async function operatorScene(
  db: Db,
  label: string,
  late = true,
  chain = false,
  /**
   * true：同周期的调动申请草稿；'regularization'：转正草稿（不顺延，计划日 10-08 早于 L 的实际执行日 10-10）；
   * 'none'：迟到但区间内既没有已落地目标也没有草稿（DEC-1158 成对对照的“没有 D”一侧）。
   */
  candidate: boolean | 'regularization' | 'none' = false,
  /**
   * true：L 提交之前先落一条区间内已生效的独立业务（10-07 直接调动，不填字段、全部继承），它是已落地的候选（P2-4）。
   * { place }：同上，但显式写工作地（第 3 轮 P2-3：隐藏的已落地 D 显式写的值，不得改变 L 的公开结果）。
   * { elsewhere }：同上，D 另落在第三个部门（读者范围含调出、调入部门而不含它时，H 与 L 可见、D 不可见，第 4 轮 P2-3）。
   */
  landed:
    | boolean
    | {
        readonly place?: string;
        readonly elsewhere?: true;
        /** 第 4 轮 P2-2：D 把备注改成这个值（H 的备注是“甲”）、由调出负责人而非 HR 创建、生效日取 date；L 不写备注。 */
        readonly remarks?: string;
        readonly date?: string;
      } = false,
) {
  const w = await approvalWorld(db, label);
  const probation = candidate === 'regularization';
  if (probation) await installProbationSeeds(w.db, w.tenant.id);
  const { tenant } = w;
  const from = await w.org('调出部门');
  const to = await w.org('调入部门');
  const assignee = await w.person('调出负责人', from);
  const employee = await w.employee('合成调动员工');
  const hire = await w.hire(
    employee.id,
    {
      departmentId: from,
      place: chain ? '乙地点' : '原地点',
      ...(typeof landed === 'object' && landed.remarks ? { remarks: '甲' } : {}),
      ...(probation ? { employType: 'internal' } : {}),
    },
    probation ? { probation: true } : {},
  );
  const org = await w.json<{ revision: number }>(
    await w.request(w.hr.id, 'PATCH', `/api/tenant/org/organizations/${from}`, {
      ifMatch: 1,
      body: { personInChargeId: assignee.employeeId, effectiveDate: '2026-10-01' },
    }),
  );
  await w.publishedProcess({
    nodes: [
      {
        key: 'out_head',
        approver: { type: 'department', value: 'latest_record_department_head' },
        formFields: ['departmentId', 'place', 'remarks', 'effectiveDate'],
        editableFields: ['remarks'],
        editMode: 'with_approve',
      },
    ],
  });
  const state = () => landingState(db, tenant.id, employee.id);
  /** S5′：区间内没有组织调整，只有一条同员工的在途申请草稿（计划日 10-08，部门仍是调出部门）作为向后更新候选。 */
  const inflight: { id?: string; place: string } = { place: probation ? '原地点' : '候选地点' };
  const prepare = async () => {
    if (!late || candidate === 'none') return;
    if (candidate) {
      // 转正草稿沿用入职的部门与工作地（继承），不显式填字段；调动草稿显式写“候选地点”。
      const draft = probation
        ? await w.application(
            employee.id,
            {},
            { kind: 'regularization', effectiveDate: '2026-10-08', extra: { probationResult: 'normal' } },
          )
        : await w.application(employee.id, { departmentId: from, place: '候选地点' }, { effectiveDate: '2026-10-08' });
      inflight.id = draft.id;
      return;
    }
    let revision = org.revision;
    const rename = async (effectiveDate: string) => {
      const result = await w.json<{ revision: number }>(
        await w.request(w.hr.id, 'PATCH', `/api/tenant/org/organizations/${from}`, {
          ifMatch: revision,
          body: { name: `调出部门-${effectiveDate}`, effectiveDate, addEmployment: true },
        }),
      );
      revision = result.revision;
    };
    const edit = async (id: string, fields: Record<string, unknown>) => {
      const current = await w.business(id);
      await w.json(
        await w.request(w.hr.id, 'PATCH', `${EMP}/records/${id}`, { ifMatch: current.revision, body: { fields } }),
      );
    };
    if (chain) {
      await rename('2026-10-06');
      w.setNow('2026-10-02T01:00:00Z');
      const q = (await state()).timeline.find(({ date }) => date === '2026-10-06')!;
      await edit(q.id, { place: '原地点' });
      for (const effectiveDate of ['2026-10-07', '2026-10-11']) await rename(effectiveDate);
      for (const place of ['丙地点', '原地点']) await edit(hire.id, { place });
    } else {
      for (const effectiveDate of ['2026-10-07', '2026-10-11']) await rename(effectiveDate);
      w.setNow('2026-10-09T01:00:00Z');
      await edit(hire.id, { place: '更正地点' });
    }
  };
  // chain：命令与改名都在申请之前完成，在途申请不会因改 H 刷新继承字段而使审批实例过期。
  if (chain) await prepare();
  let landedId: string | undefined;
  const elsewhere = typeof landed === 'object' && landed.elsewhere ? await w.org('第三部门') : undefined;
  if (landed) {
    const landedDate = typeof landed === 'object' ? (landed.date ?? '2026-10-07') : '2026-10-07';
    w.setNow(`${landedDate}T01:00:00Z`);
    const current = await w.json<{ revision: number }>(
      await w.request(w.hr.id, 'GET', `${EMP}/employees/${employee.id}`),
    );
    landedId = (
      await w.json<{ id: string }>(
        await w.request(
          typeof landed === 'object' && landed.remarks ? assignee.userId : w.hr.id,
          'POST',
          `${EMP}/employees/${employee.id}/businesses`,
          {
            ifMatch: current.revision,
            body: {
              kind: 'transfer',
              mode: 'direct',
              effectiveDate: landedDate,
              fields:
                typeof landed === 'object'
                  ? {
                      ...(landed.place ? { place: landed.place } : {}),
                      ...(landed.remarks ? { remarks: landed.remarks } : {}),
                      ...(elsewhere ? { departmentId: elsewhere } : {}),
                    }
                  : {},
            },
          },
        ),
        201,
      )
    ).id;
    w.setNow('2026-10-01T01:00:00Z');
  }
  const planned = late ? '2026-10-05' : DAY;
  const application = await w.application(
    employee.id,
    {
      departmentId: to,
      ...(typeof landed === 'object' && landed.remarks ? {} : { remarks: '原备注' }),
      ...(chain ? { place: '乙地点' } : {}),
    },
    { effectiveDate: planned },
  );
  const view = await w.submit(application);
  const [task] = w.pending(view);
  expect(task?.assigneeUserId).toBe(assignee.userId);

  if (!chain) await prepare();
  const before = await state();
  const targetIds = before.timeline.filter(({ id }) => id !== hire.id).map(({ id }) => id);
  expect(targetIds).toHaveLength((late && !candidate ? (chain ? 3 : 2) : 0) + (landed ? 1 : 0));
  if (chain) {
    // 两条工作地命令发出时目标都是“原地点”，与各自的变动前值（甲 → 丙、丙 → 原地点）都不匹配：登记的命中数为 0，
    // 迟到重建里它们才命中，所以过滤“零命中命令”会让 O2 的来源断言失败。
    const fromHire = before.commands.filter(({ source }) => source === hire.id);
    expect(fromHire.length).toBeGreaterThanOrEqual(2);
    expect(fromHire.every(({ targets }) => targets === 0)).toBe(true);
  }
  const explicitPlace = typeof landed === 'object' ? landed.place : undefined;
  for (const id of targetIds) {
    const own = id === landedId && explicitPlace;
    expect((await w.business(id)).fields).toMatchObject({
      departmentId: id === landedId && elsewhere ? elsewhere : from,
      place: own || '原地点',
    });
    const origins = before.origins.filter((origin) => origin.id === id);
    expect(origins.length).toBeGreaterThan(0);
    if (!chain && !own && !(id === landedId && typeof landed === 'object'))
      expect([...new Set(origins.map(({ kind }) => kind))]).toEqual([id === landedId ? 'inherit' : 'copy']);
  }

  w.setNow(AT);
  const { rights, authorize } = revocable();
  const api = tenantApi(db, { authorize, clock: w.clock });
  const restrict = (
    orgIds: readonly string[],
    {
      writePlace = true,
      currentEmployment = true,
      includeEmployee = false,
      deniedField = 'place',
      entry = false,
      creator,
    }: {
      writePlace?: boolean;
      currentEmployment?: boolean;
      includeEmployee?: boolean;
      deniedField?: string;
      entry?: boolean;
      /** 范围只含“使用用户”维度（创建人）：看得到该用户创建的记录，D 由别人创建而不可见（第 4 轮 P2-2）。 */
      creator?: string;
    } = {},
  ) => {
    // 仅在命令事务内返回收窄后的任职权限，验证入口权限不能替代重建权限。
    const scope = orgScope(tenant.id, DAY, ...orgIds);
    rights.objectScopes = {
      [MODULE_OBJECTS.employmentRecord.code]: {
        ...scope,
        terms: [
          ...(creator ? [{ dimension: 'using_user' as const, orgIds: [], personIds: [], creatorId: creator }] : []),
          ...(creator
            ? []
            : currentEmployment
              ? scope.terms!
              : [{ dimension: 'organization' as const, orgIds, personIds: [] }]),
          ...(includeEmployee ? [{ dimension: 'management' as const, orgIds: [], personIds: [employee.id] }] : []),
        ],
      },
    };
    rights.deny = writePlace ? undefined : deniesFieldWrite(deniedField);
    // entry：读取入口（事务外）也按同一范围解析，供真实 GET 区分新旧部门角色。
    rights.entryScope = entry ? rights.objectScopes[MODULE_OBJECTS.employmentRecord.code] : undefined;
  };
  const approve = (body: object = {}, user = assignee.userId) =>
    api.request('POST', `/api/tenant/approval/tasks/${task!.id}/approve`, {
      ...w.as(user),
      ifMatch: view.revision,
      body,
    });
  const retry = async (revision?: number, idempotencyKey?: string) =>
    api.request('POST', `${EMP}/businesses/${application.id}/activation/retry`, {
      ...w.as(w.hr.id),
      ifMatch: revision ?? (await business()).revision,
      idempotencyKey,
      body: {},
    });
  /** 以 HR 身份、按当前 restrict 的任职范围发起的真实 GET（候选替换后，新旧部门角色各自能否读到）。 */
  const read = (path: string) => api.request('GET', `${EMP}${path}`, { ...w.as(w.hr.id) });
  /** 以 HR 身份、按当前 restrict 的范围读数据变更日志（受限读者看不看得到“需补处理”提醒）。 */
  const auditRead = (path = '/data-changes?limit=100') =>
    api.request('GET', `/api/tenant/audit${path}`, { ...w.as(w.hr.id) });
  const business = () => w.business(application.id);
  const instance = () => w.detail(view.id);
  const failures = () =>
    withTenant(db, tenant.id, (tx) =>
      tx
        .select({
          trigger: attempts.trigger,
          reason: attempts.reason,
          detail: attempts.detail,
        })
        .from(attempts)
        .where(
          and(
            eq(attempts.tenantId, tenant.id),
            eq(attempts.businessId, application.id),
            eq(attempts.outcome, 'failed'),
          ),
        )
        .orderBy(attempts.attemptNo),
    );
  const audits = () =>
    withTenant(db, tenant.id, async (tx) =>
      resultRows<{ id: string; action: string }>(
        await tx.execute(sql`SELECT object_id AS id, action FROM audit_events WHERE tenant_id=${tenant.id}
      AND action='employment.org-adjustment.rebased' ORDER BY object_id`),
      ),
    );
  const expectApproved = (result: InstanceView) => {
    expect(result).toMatchObject({
      status: 'approved',
      currentNodeKey: null,
      tasks: expect.arrayContaining([expect.objectContaining({ id: task!.id, status: 'approved' })]),
    });
  };
  const expectRebuilt = async () => {
    if (chain) return expectChainRebuilt();
    expect(await business()).toMatchObject({
      status: 'effective',
      record: { effectiveDate: DAY, fields: { departmentId: to, place: '更正地点' } },
    });
    expect((await w.business(targetIds[0]!)).fields).toMatchObject({ departmentId: from, place: '更正地点' });
    expect((await w.business(targetIds[1]!)).fields).toMatchObject({ departmentId: to, place: '更正地点' });
    const after = await state();
    expect(after.commands.filter(({ trigger }) => trigger === 'late-execution')).toEqual([
      { source: application.id, trigger: 'late-execution', targets: 0 },
    ]);
  };
  /** O2 改复制 L（乙）后重放两条命令回到“原地点”：值不变，但覆盖来源要如实落成最后一条命令（丙→原）。 */
  const expectChainRebuilt = async () => {
    expect(await business()).toMatchObject({
      status: 'effective',
      record: { effectiveDate: DAY, fields: { departmentId: to, place: '乙地点' } },
    });
    const [, , last] = targetIds;
    for (const id of targetIds) expect((await w.business(id)).fields).toMatchObject({ place: '原地点' });
    expect((await w.business(last!)).fields.departmentId).toBe(to);
    const after = await state();
    const origins = after.origins.filter(({ id, field }) => id === last && field === 'preset:place');
    expect(origins.at(-1)).toMatchObject({ kind: 'forward-update', source: hire.id, value: '原地点' });
    expect(origins.filter(({ kind }) => kind === 'forward-update').map(({ value }) => value)).toEqual(
      expect.not.arrayContaining(['丙地点']),
    );
  };
  return {
    w,
    employee,
    landedId,
    elsewhere,
    from,
    to,
    planned,
    application,
    inflight,
    task: task!,
    before,
    targetIds,
    business,
    state,
    instance,
    failures,
    audits,
    restrict,
    read,
    auditRead,
    approve,
    retry,
    expectApproved,
    expectRebuilt,
  };
}

export function ruleFailure(code: string, trigger: 'approval' | 'retry' = 'approval') {
  return { trigger, reason: 'RULE_REJECTED', detail: { code, affected: 1 } };
}
