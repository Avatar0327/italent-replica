/**
 * AC-EXIT-F036-05 夹具（F-641，DEC-1147）：真实审批入口批准一笔迟到离职，区间内另有一条同员工的调动草稿。
 * 草稿的部门决定它对受限审批人是否可见；成对用例只改“草稿是否存在”，权限与顺序完全相同。
 */
import { and, employmentActivationAttempts as attempts, eq, sql, withTenant } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { approvalWorld, transferScene, type InstanceView } from './AC-APV-support.js';
import { insertPartTimeRequest } from './AC-PT-support.js';
import { installExitSeeds } from './AC-EXIT-support.js';
import { landingState } from './AC-ORG-38-support.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { EMPTY_SCOPE, type ModuleScope } from '../../apps/api/src/modules/permission/scope-types.js';
import { orgScope, revocable } from './support/revocable-rights.js';
import { setExitTermination, UNTICKED_REGULARIZATIONS } from './support/exit-termination.js';
import { tenantApi } from './support/tenant-api.js';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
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

/** 把响应拍平成 路径 → 叶子值，供“两份响应只有登记的这些路径不同”的整体比较。 */
export const flatten = (value: unknown, path = '', into: Record<string, unknown> = {}) => {
  if (Array.isArray(value)) value.forEach((item, i) => flatten(item, `${path}[${i}]`, into));
  else if (value && typeof value === 'object')
    for (const [key, item] of Object.entries(value)) flatten(item, path ? `${path}.${key}` : key, into);
  else into[path] = value;
  return into;
};

/** a、b 两份响应里取值不同的路径：{ 路径: [a 的值, b 的值] }；任何一侧缺失记 undefined。 */
export function differences(a: unknown, b: unknown) {
  const left = flatten(a);
  const right = flatten(b);
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
  return Object.fromEntries(
    keys
      .filter((key) => JSON.stringify(left[key]) !== JSON.stringify(right[key]))
      .map((key) => [key, [left[key], right[key]]]),
  );
}

/**
 * 离职 L：最后工作日 10-05（计划生效日 10-06），10-10 才批准，所以是迟到离职，区间 [10-06, 10-10)。
 * hidden：区间内再有一条同员工的调动草稿（计划日 10-08，晚于 L 创建）；`hidden` 部门在调入部门（受限范围外），
 * `visible` 部门在调出部门（受限范围内）。
 */
export async function lateLeaveScene(
  db: Db,
  label: string,
  hidden: Hidden,
  draftDate = '2026-10-08',
  kind: 'leave' | 'retirement' = 'leave',
) {
  const w = await approvalWorld(db, label);
  const s = await transferScene(w);
  await installExitSeeds(w.db, w.tenant.id);
  await w.publishedProcess({
    approvalType: kind,
    conditions:
      kind === 'leave'
        ? { items: [{ no: 1, field: 'processCode', operator: 'eq', value: 'DimissionProcessNew' }] }
        : { items: [] },
    ...(kind === 'retirement' ? { isFallback: true } : {}),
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
  const created =
    kind === 'leave'
      ? await w.request(w.hr.id, 'POST', `${EMP}/employees/${employeeId}/businesses`, {
          ifMatch: current.revision,
          body: {
            kind: 'leave',
            mode: 'application',
            lastWorkDate: '2026-10-05',
            fields: {},
            exit: { exitTypeCode: 'voluntary' },
          },
        })
      : await w.request(w.hr.id, 'POST', `${EMP}/retirements/employees/${employeeId}`, {
          ifMatch: current.revision,
          body: { mode: 'application', lastWorkDate: '2026-10-05' },
        });
  const leave = await w.json<{ id: string; revision: number }>(created, 201);
  const instance = await w.submit(leave);
  const task = w.pending(instance)[0]!;
  const draft =
    hidden === 'none'
      ? undefined
      : await w.application(
          employeeId,
          { departmentId: hidden === 'hidden' ? s.to : s.from },
          { effectiveDate: draftDate },
        );

  const { rights, authorize } = revocable();
  const api = tenantApi(db, { authorize, clock: w.clock });
  /** 审批人的任职范围：只含给定组织（默认调出部门）；不含员工当前任职这一条，否则员工名下的草稿都可见。 */
  const restrict = (...orgs: string[]) => {
    const org = orgs.length ? orgs : [s.from];
    scopeAs({
      ...orgScope(w.tenant.id, DAY, ...org),
      terms: [{ dimension: 'organization' as const, orgIds: org, personIds: [] }],
    });
  };
  /** 审批人（同时是受限读者）的任职范围原样替换为给定范围。 */
  const scopeAs = (scope: ModuleScope) => {
    rights.objectScopes = { [MODULE_OBJECTS.employmentRecord.code]: scope };
    rights.entryScope = scope;
  };
  /** 真实审批人但任职范围为空（没有任何授权项）：审批节点授权与数据范围互相独立。 */
  const emptyScope = () => {
    rights.objectScopes = { [MODULE_OBJECTS.employmentRecord.code]: EMPTY_SCOPE };
    rights.entryScope = EMPTY_SCOPE;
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
  /** 受限审批人看到的完整公开详情（通用详情与离职专用详情）；先确认他读不到隐藏的申请。 */
  const read = async (path: string) => {
    const response = await api.request('GET', path, w.as(s.outHead.userId));
    return { status: response.status, body: (await response.json()) as unknown };
  };
  /** 生效待办列表（受限审批人按当前数据范围读，全范围 HR 另传 actor）。 */
  const activationTodos = async (actor = s.outHead.userId) => {
    const response = await api.request('GET', `${EMP}/activation-todos`, w.as(actor));
    return { status: response.status, body: (await response.json()) as { items: Record<string, unknown>[] } };
  };
  const reads = async () => ({
    generic: await read(`${EMP}/businesses/${leave.id}`),
    exit: await read(`${EMP}/${kind === 'leave' ? 'exits' : 'retirements'}/${leave.id}`),
  });
  /** 关闭“离职生效时终止在途调动”：区间内的草稿不被作废，窗口判定与作废台账互不干扰（DEC-725）。 */
  const keepApplications = () =>
    setExitTermination(db, w.tenant.id, w.hr.id, { transfer: false, inter_org_transfer: false, batch_transfer: false });
  /** 把模板草稿原样复制 count 份（只改部门），用来铺满 1000 / 1001 的临界窗口，不逐条走 HTTP。 */
  const seed = async (template: string, count: number, department: string) =>
    withTenant(db, w.tenant.id, async (tx) => {
      const T = w.tenant.id;
      const columns = async (table: string) =>
        rowsOf<{ c: string }>(
          await tx.execute(sql`SELECT column_name AS c FROM information_schema.columns
            WHERE table_schema='public' AND table_name=${table}`),
        );
      const list = async (table: string, replace: Record<string, string>) =>
        (await columns(table)).map(({ c }) => ({ c, v: replace[c] ?? `src."${c}"` }));
      const insert = async (table: string, replace: Record<string, string>, key: string) => {
        const cols = await list(table, replace);
        await tx.execute(
          sql.raw(`INSERT INTO ${table} (${cols.map(({ c }) => `"${c}"`).join(',')})
            SELECT ${cols.map(({ v }) => v).join(',')} FROM ${table} src
            JOIN seed_map m ON true WHERE src.tenant_id='${T}' AND src.${key}='${template}'`),
        );
      };
      await tx.execute(
        sql.raw(`CREATE TEMP TABLE seed_map ON COMMIT DROP AS
        SELECT gen_random_uuid() AS nid, gen_random_uuid() AS pid FROM generate_series(1, ${count})`),
      );
      await insert('employment_business_objects', { id: 'm.nid' }, 'id');
      await insert(
        'employment_payload_versions',
        { id: 'm.pid', business_id: 'm.nid', department_id: `'${department}'::uuid` },
        'business_id',
      );
      const events = { id: 'gen_random_uuid()', business_id: 'm.nid', payload_version_id: 'm.pid' };
      await insert('employment_state_events', events, 'business_id');
    });
  /** 在区间内再落地一笔调动（部门 landed），之后可把它的部门改成 edited，使“记录初始部门”与“最新有效记录部门”不同。 */
  const land = async (landed: string, edited?: string) => {
    await w.publishedProcess({
      approvalType: 'transfer',
      nodes: [{ key: 'out_head', approver: { type: 'department', value: 'latest_record_department_head' } }],
    });
    w.setNow('2026-10-08T01:00:00Z');
    const transfer = await w.application(employeeId, { departmentId: landed }, { effectiveDate: '2026-10-08' });
    const submitted = await w.submit(transfer);
    const nodeTask = w.pending(submitted)[0]!;
    await w.json(await w.taskAction(s.outHead.userId, nodeTask.id, 'approve', submitted.revision));
    if (edited) {
      const revision = (await w.business(transfer.id)).revision;
      await w.json(
        await w.request(w.hr.id, 'PATCH', `${EMP}/records/${transfer.id}`, {
          ifMatch: revision,
          body: { fields: { departmentId: edited } },
        }),
      );
    }
    w.setNow(`${DAY}T01:00:00Z`);
    return transfer;
  };
  /** 区间内一张同员工的未办结兼职申请（新增，开始日晚于 L′ 所以离职生效必作废）；部门决定受限读者看不看得见。 */
  const partTimeRequest = (departmentId: string) =>
    withTenant(db, w.tenant.id, (tx) =>
      insertPartTimeRequest(tx, {
        tenantId: w.tenant.id,
        employeeId,
        initiatorUserId: w.hr.id,
        departmentId,
        requestType: 'add',
        state: 'draft',
        startDate: '2026-10-20',
      }),
    );
  /** 离职单上的作废台账行（实际作废的证据，与读者可见性无关）。 */
  const voidedLedger = () =>
    withTenant(db, w.tenant.id, async (tx) =>
      rowsOf<{ kind: string; target_id: string }>(
        await tx.execute(sql`SELECT kind, target_id::text FROM exit_effects WHERE tenant_id=${w.tenant.id}
          AND business_id=${leave.id}::uuid AND kind='part_time_request_voided' ORDER BY target_id`),
      ),
    );
  return {
    w,
    s,
    leave,
    partTimeRequest,
    voidedLedger,
    ids: {
      leave: leave.id,
      employee: employeeId,
      hr: w.hr.id,
      instance: instance.id,
      task: task.id,
      outHead: s.outHead.userId,
      from: s.from,
      to: s.to,
    },
    read,
    reads,
    activationTodos,
    keepApplications,
    seed,
    land,
    emptyScope,
    draft,
    restrict,
    scopeAs,
    approve,
    retry,
    failures,
    business: () => w.business(leave.id) as Promise<Record<string, unknown> & { status: string; revision: number }>,
    state: () => landingState(db, w.tenant.id, employeeId),
  };
}

/** 操作人能看到的全部对外结果：审批响应、业务状态与激活明细、生效尝试记录。 */
export async function receipt(x: Awaited<ReturnType<typeof lateLeaveScene>>) {
  const approval = await x.approve();
  const business = await x.business();
  return stripIds({
    approval,
    business: { status: business.status, kind: business.kind, activation: business.activation },
    attempts: (await x.failures()).map(({ trigger, outcome, reason }) => ({ trigger, outcome, reason })),
  }) as Record<string, unknown>;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

/**
 * 逐字对拍用：只把两套夹具事先对应的随机标识（各自的业务、员工、实例、人员、部门）换成同名占位，
 * 其余 UUID 不替换；还剩任何未映射的 UUID 就让用例失败，不会把不同的标识悄悄抹平。
 */
export function corresponding(x: Awaited<ReturnType<typeof lateLeaveScene>>, ...extra: [string, string][]) {
  const pairs = [...Object.entries(x.ids).map(([name, id]): [string, string] => [id, `<${name}>`]), ...extra];
  return (value: unknown) => {
    const text = pairs.reduce((json, [id, label]) => json.split(id).join(label), JSON.stringify(value));
    expect(text.match(UUID)?.[0], '仍有未映射的随机标识').toBeUndefined();
    return JSON.parse(text) as unknown;
  };
}

/**
 * 区间内一条审批中的实习转正（同员工，计划日 10-07：晚于最后工作日 10-05、早于顺延后的 10-09，创建时不被拦）。
 * 直接造库，部门决定受限审批人是否看得见：hidden = 调入部门（范围外），visible = 调出部门。
 */
export async function inFlightRegularization(
  x: Awaited<ReturnType<typeof lateLeaveScene>>,
  where: Exclude<Hidden, 'none'>,
) {
  const id = randomUUID();
  const versionId = randomUUID();
  const tenant = x.w.tenant.id;
  const department = where === 'hidden' ? x.s.to : x.s.from;
  await withTenant(x.w.db, tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO employment_business_objects(id,tenant_id,employee_id)
      VALUES (${id}::uuid,${tenant},${x.ids.employee}::uuid)`);
    await tx.execute(sql`INSERT INTO employment_payload_versions
        (id,tenant_id,employee_id,business_id,version_no,command_id,kind,mode,effective_date,form_id,employ_type,
         department_id,created_at)
      SELECT ${versionId}::uuid,tenant_id,employee_id,${id}::uuid,1,NULL,'intern_regularization','application',
        '2026-10-07'::date,form_id,employ_type,${department}::uuid,'2026-10-01T01:00:00Z'::timestamptz
      FROM employment_payload_versions WHERE tenant_id=${tenant} AND employee_id=${x.ids.employee}::uuid
        AND business_id<>${id}::uuid ORDER BY created_at, version_no LIMIT 1`);
    await tx.execute(sql`INSERT INTO employment_state_events
        (tenant_id,employee_id,business_id,payload_version_id,state,event_no,command_id,event_seq)
      VALUES (${tenant},${x.ids.employee}::uuid,${id}::uuid,${versionId}::uuid,'in_review',1,'synthetic-reg',1000)`);
  });
  // DEC-725：未勾选“终止在途实习转正”时，计划日 ≤ 最后工作日的在途转正才拦离职
  await setExitTermination(x.w.db, tenant, x.w.hr.id, UNTICKED_REGULARIZATIONS);
  return { id, department };
}
