/**
 * AC-EXIT-F036-05 夹具（F-641，DEC-1147）：真实审批入口批准一笔迟到离职，区间内另有一条同员工的调动草稿。
 * 草稿的部门决定它对受限审批人是否可见；成对用例只改“草稿是否存在”，权限与顺序完全相同。
 */
import { and, employmentActivationAttempts as attempts, eq, withTenant } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { approvalWorld, transferScene, type InstanceView } from './AC-APV-support.js';
import { installExitSeeds } from './AC-EXIT-support.js';
import { landingState } from './AC-ORG-38-support.js';
import { orgScope, revocable } from './support/revocable-rights.js';
import { tenantApi } from './support/tenant-api.js';
import type { Db } from '@italent/db';

const EMP = '/api/tenant/employment';
const DAY = '2026-10-10';

export type Hidden = 'none' | 'hidden' | 'visible';

/** 把 UUID 与时间戳换成占位，比较“回执逐字一致”时不被各夹具自己的编号干扰。 */
export const stripIds = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
      .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<time>'),
  );

/**
 * 离职 L：最后工作日 10-05（计划生效日 10-06），10-10 才批准，所以是迟到离职，区间 [10-06, 10-10)。
 * hidden：区间内再有一条同员工的调动草稿（计划日 10-08，晚于 L 创建）；`hidden` 部门在调入部门（受限范围外），
 * `visible` 部门在调出部门（受限范围内）。
 */
export async function lateLeaveScene(db: Db, label: string, hidden: Hidden) {
  const w = await approvalWorld(db, label);
  const s = await transferScene(w);
  await installExitSeeds(w.db, w.tenant.id);
  await w.publishedProcess({
    approvalType: 'leave',
    conditions: { items: [{ no: 1, field: 'processCode', operator: 'eq', value: 'DimissionProcessNew' }] },
    nodes: [
      {
        key: 'out_head',
        approver: { type: 'department', value: 'latest_record_department_head' },
        formFields: ['lastWorkDate', 'effectiveDate', 'exitTypeCode', 'actualLeaveDate'],
        editableFields: ['exitTypeCode'],
        editMode: 'separate',
      },
    ],
  });
  const employeeId = s.subject.employeeId;
  const current = await w.json<{ revision: number }>(await w.request(w.hr.id, 'GET', `${EMP}/employees/${employeeId}`));
  const leave = await w.json<{ id: string; revision: number }>(
    await w.request(w.hr.id, 'POST', `${EMP}/employees/${employeeId}/businesses`, {
      ifMatch: current.revision,
      body: {
        kind: 'leave',
        mode: 'application',
        lastWorkDate: '2026-10-05',
        fields: {},
        exit: { exitTypeCode: 'voluntary' },
      },
    }),
    201,
  );
  const instance = await w.submit(leave);
  const task = w.pending(instance)[0]!;
  const draft =
    hidden === 'none'
      ? undefined
      : await w.application(
          employeeId,
          { departmentId: hidden === 'hidden' ? s.to : s.from },
          { effectiveDate: '2026-10-08' },
        );

  const { rights, authorize } = revocable();
  const api = tenantApi(db, { authorize, clock: w.clock });
  /** 审批人只在调出部门范围内可见记录（不含员工当前任职这一条，否则员工名下的草稿都可见）。 */
  const restrict = () => {
    const base = orgScope(w.tenant.id, DAY, s.from);
    rights.objectScopes = {
      [MODULE_OBJECTS.employmentRecord.code]: {
        ...base,
        terms: [{ dimension: 'organization' as const, orgIds: [s.from], personIds: [] }],
      },
    };
  };
  w.setNow(`${DAY}T01:00:00Z`);
  const approve = async () => {
    const response = await api.request('POST', `/api/tenant/approval/tasks/${task.id}/approve`, {
      ...w.as(s.outHead.userId),
      ifMatch: instance.revision,
      body: {},
    });
    return { status: response.status, body: (await response.json()) as InstanceView };
  };
  const retry = async () =>
    api.request('POST', `${EMP}/businesses/${leave.id}/activation/retry`, {
      ...w.as(w.hr.id),
      ifMatch: (await w.business(leave.id)).revision,
      body: {},
    });
  const failures = () =>
    withTenant(db, w.tenant.id, (tx) =>
      tx
        .select({
          trigger: attempts.trigger,
          outcome: attempts.outcome,
          reason: attempts.reason,
          detail: attempts.detail,
        })
        .from(attempts)
        .where(and(eq(attempts.tenantId, w.tenant.id), eq(attempts.businessId, leave.id)))
        .orderBy(attempts.attemptNo),
    );
  return {
    w,
    s,
    leave,
    draft,
    restrict,
    approve,
    retry,
    failures,
    business: () => w.business(leave.id) as Promise<Record<string, unknown> & { status: string; revision: number }>,
    state: () => landingState(db, w.tenant.id, employeeId),
  };
}
