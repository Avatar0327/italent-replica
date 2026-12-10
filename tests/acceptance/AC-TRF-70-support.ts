/**
 * F-036 S6′（AC-TRF-70 / 71 / 75，设计 §6.8）共用夹具：同一周期内多笔迟到调动，经真实审批入口批准。
 * 员工 2020 年入职，工作地 甲（'原地点'）；L1 计划日 10-05 填 乙、L2 计划日 10-07 填 丙、L3 计划日 10-08 填 戊，
 * 都在 10-01 经真实入口提交申请；区间内的独立业务（调动申请）在自己的生效日当天批准、按期生效；
 * 迟到批准时钟 10-12，因此每笔迟到的生效日是 10-12。批准人是调出部门负责人，任职范围由 `restrict` 收窄（默认不限）。
 * 审批通过的调动落地时按批准人的任职范围与字段写权重建目标（S2b′），所以多笔迟到必须走这条真实入口。
 * 前序挂起只看“已批准未落地”的前序，在审的前序不挡后序，所以落地顺序可以任意排列。
 */
import { randomUUID } from 'node:crypto';
import { runEmploymentActivations } from '@italent/api';
import { and, employmentActivationAttempts as attempts, eq, sql, withTenant } from '@italent/db';
import { effectiveOrigin, foldFieldOrigins, MODULE_OBJECTS, type FieldOriginKind } from '@italent/domain';
import { approvalWorld, type InstanceView } from './AC-APV-support.js';
import { landingState } from './AC-ORG-38-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { deniesFieldWrite, orgScope, revocable } from './support/revocable-rights.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import type { Db } from '@italent/db';
import { expect } from 'vitest';

export const 甲 = '原地点';
export const 乙 = '乙地';
export const 丙 = '丙地';
export const 丁 = '丁地';
export const 戊 = '戊地';
export const LANDING_AT = '2026-10-12';
const EMP = '/api/tenant/employment';

export interface Place {
  readonly value: unknown;
  /** 字段折叠后最后写入者的来源类别、来源业务与值（不含行数，行数两种顺序可以不同）。 */
  readonly writer: { readonly kind: string | null; readonly source: string | null; readonly value: unknown };
}

/** 一笔已提交的调动申请：业务单、审批实例与待办。 */
export interface Application {
  readonly id: string;
  readonly view: InstanceView;
  readonly taskId: string;
}

type JobKind = 'sequences' | 'posts' | 'positions';
type JobFactory = (kind: JobKind, extra?: Record<string, unknown>) => Promise<{ id: string }>;

/** `hire`：入职时另填的字段（可先用职位体系工厂建对象），缺省只填部门与工作地 甲。 */
export async function multiLateScene(
  db: Db,
  label: string,
  options: {
    hire?: (job: JobFactory, departmentId: string) => Promise<Record<string, unknown>>;
    bindEmployee?: boolean;
  } = {},
) {
  const w = await approvalWorld(db, label);
  const tenant = w.tenant;
  /** 职位体系对象（序列 / 职务 / 职位），2020 年起有效。 */
  const job: JobFactory = async (kind, extra = {}) =>
    w.json<{ id: string }>(
      await w.request(w.hr.id, 'POST', `/api/tenant/job/${kind}`, {
        ifMatch: 0,
        body: {
          name: `${kind}-${randomUUID()}`,
          code: `J${randomUUID().replaceAll('-', '')}`,
          startDate: '2020-01-01',
          ...extra,
        },
      }),
      201,
    );
  const from = await w.org('调出部门');
  const to = await w.org('调入部门');
  const head = await w.person('调出负责人', from);
  const hireFields = { place: 甲, ...(await options.hire?.(job, from)) };
  const person = options.bindEmployee ? await w.person('合成多笔迟到员工', from, hireFields) : undefined;
  const employee = person ? { id: person.employeeId } : await w.employee('合成多笔迟到员工');
  if (!person) await w.hire(employee.id, { departmentId: from, ...hireFields });
  let orgRevision = (
    await w.json<{ revision: number }>(
      await w.request(w.hr.id, 'PATCH', `/api/tenant/org/organizations/${from}`, {
        ifMatch: 1,
        body: { personInChargeId: head.employeeId, effectiveDate: '2026-10-01' },
      }),
    )
  ).revision;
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
  const { rights, authorize } = revocable();
  const api = tenantApi(db, { authorize, clock: w.clock });
  let restrictedOrgs: readonly string[] | undefined;
  /** 该身份对本人创建的申请（L）的范围：组织范围之外加“使用用户”维度，看不到别人创建的离职记录。 */
  const ownTerm = { dimension: 'using_user', orgIds: [], personIds: [], creatorId: w.hr.id } as const;
  const scopeOf = (orgIds: readonly string[], withOwn: boolean) => {
    const scope = orgScope(tenant.id, '2026-10-12', ...orgIds);
    return withOwn ? { ...scope, terms: [...(scope.terms ?? []), ownTerm] } : scope;
  };
  /**
   * 批准人的任职范围收窄到给定组织（默认不收窄）；`writePlace: false` 收回工作地的字段写权；
   * `own: true` 另让带事务的命令也按“本人创建的申请”放行（受限重试需要，读取入口始终带这一维度）。
   */
  const restrict = (orgIds: readonly string[], { writePlace = true, own = false } = {}) => {
    restrictedOrgs = orgIds;
    rights.objectScopes = { [MODULE_OBJECTS.employmentRecord.code]: scopeOf(orgIds, own) };
    rights.deny = writePlace ? undefined : deniesFieldWrite('place');
  };
  const unrestrict = () => {
    restrictedOrgs = undefined;
    rights.objectScopes = undefined;
    rights.deny = undefined;
  };

  /** F-007：调出部门改名并选择调整在职员工 → 该部门在职员工在生效日各追加一条组织调整。 */
  const rename = async (date: string) => {
    const result = await w.json<{ revision: number }>(
      await w.request(w.hr.id, 'PATCH', `/api/tenant/org/organizations/${from}`, {
        ifMatch: orgRevision,
        body: { name: `调出部门-${date}`, effectiveDate: date, addEmployment: true },
      }),
    );
    orgRevision = result.revision;
    return (await state()).timeline.find((row) => row.date === date)!;
  };
  const state = () => landingState(db, tenant.id, employee.id);

  /** 提交一笔调动申请（未批准）：在途，不算已生效。 */
  const submit = async (date: string, fields: Record<string, unknown>): Promise<Application> => {
    w.setNow('2026-10-01T01:00:00Z');
    const draft = await w.application(employee.id, fields, { effectiveDate: date });
    const view = await w.submit(draft);
    const [task] = w.pending(view);
    expect(task).toBeDefined();
    return { id: draft.id, view, taskId: task!.id };
  };
  const approveRaw = (target: Application, at: string) => {
    w.setNow(at);
    return api.request('POST', `/api/tenant/approval/tasks/${target.taskId}/approve`, {
      ...w.as(head.userId),
      ifMatch: target.view.revision,
      body: {},
    });
  };
  const approveAt = async (target: Application, minute: number) => {
    const response = await approveRaw(target, `${LANDING_AT}T02:${String(minute).padStart(2, '0')}:00Z`);
    expect(response.status, await response.clone().text()).toBe(200);
    return w.business(target.id);
  };
  /**
   * 区间内的独立业务：与 L 同样是调动申请，在自己的生效日当天批准、按期生效。
   * 有在审的调动时不能建直接调动（TRANSFER_IN_REVIEW），所以都走申请入口。
   */
  const direct = async (date: string, fields: Record<string, unknown>) => {
    const target = await submit(date, fields);
    const response = await approveRaw(target, `${date}T02:00:00Z`);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await w.business(target.id)).toMatchObject({ status: 'effective' });
    return target;
  };
  const late = (date: string, place: string) => submit(date, { place });
  /** 一个属于给定部门的职位（职务另建）：构造“部门、职位同时变化”的整条跳过场景用（DEC-120）。 */
  const position = async (orgId: string) => {
    const post = await job('posts');
    return (await job('positions', { orgId, postId: post.id })).id;
  };

  /** 某字段的有效来源（折叠后的最后写入者），带派生规则与引用。 */
  const originOf = async (id: string, field: string) => {
    const business = await w.business(id);
    const fields = (business.record as { fields: Record<string, unknown> } | null)?.fields ?? business.fields;
    // 直接读来源行再折叠：不套“相对最终次序是否作废”的过滤——迟到调动落在 10-12，位置在 X、Y、V 之后，
    // 按默认次序它给前面记录的向后更新行会被判作废，而重建自己读的是带最终次序的版本。
    const rows = await withTenant(db, tenant.id, async (tx) =>
      resultRows<{
        seq: string;
        fieldCode: string;
        originKind: FieldOriginKind;
        value: unknown;
        refSeq: string | null;
        reason: string | null;
        sourceBusinessId: string | null;
        rule: string | null;
        ref: string | null;
      }>(
        await tx.execute(sql`SELECT seq::text AS seq, field_code AS "fieldCode", origin_kind AS "originKind", value,
          ref_seq::text AS "refSeq", reason, source_business_id AS "sourceBusinessId", derivation_rule AS rule,
          reference_id AS ref FROM employment_field_origins
          WHERE tenant_id=${tenant.id} AND business_id=${id} AND field_code=${`preset:${field}`}`),
      ),
    );
    const state = foldFieldOrigins(
      rows.map((row) => ({ ...row, seq: BigInt(row.seq), refSeq: row.refSeq === null ? null : BigInt(row.refSeq) })),
    ).get(`preset:${field}`);
    const { lastWriter } = effectiveOrigin(state);
    return {
      value: fields[field] ?? null,
      kind: lastWriter?.originKind ?? null,
      source: lastWriter?.sourceBusinessId ?? null,
      rule: lastWriter?.rule ?? null,
      ref: lastWriter?.ref ?? null,
      writerValue: lastWriter?.value ?? null,
    };
  };
  const placeOf = async (id: string): Promise<Place> => {
    const { value, kind, source, writerValue } = await originOf(id, 'place');
    return { value, writer: { kind, source, value: writerValue } };
  };
  /** 某字段的来源行账本（按序号，缺省工作地）：种类、值、来源业务、来源版本、命中时的变动前值。 */
  const ledgerOf = (id: string, field = 'preset:place') =>
    withTenant(db, tenant.id, async (tx) =>
      resultRows<{
        originKind: string;
        value: unknown;
        sourceBusinessId: string | null;
        sourceVersionNo: number | null;
        matchBefore: unknown;
      }>(
        await tx.execute(sql`SELECT origin_kind AS "originKind", value, source_business_id AS "sourceBusinessId",
          source_version_no AS "sourceVersionNo", match_before AS "matchBefore" FROM employment_field_origins
          WHERE tenant_id=${tenant.id} AND business_id=${id} AND field_code=${field} ORDER BY seq`),
      ),
    );
  /** HR 更正已生效记录的备注（PATCH /records/:id）：追加一个新的载荷版本，不碰工作地。 */
  const editRemarks = async (id: string, remarks: string) => {
    const { revision } = await w.business(id);
    const response = await w.request(w.hr.id, 'PATCH', `${EMP}/records/${id}`, {
      ifMatch: revision,
      body: { fields: { remarks } },
    });
    expect(response.status, await response.clone().text()).toBe(200);
  };
  /** 版本数、来源行数、传播命令数：零写入断言用。`late` 只数迟到执行登记的命令。 */
  const counts = () =>
    withTenant(db, tenant.id, async (tx) => {
      const [row] = resultRows<{ versions: number; origins: number; commands: number; late: number }>(
        await tx.execute(sql`SELECT
          (SELECT count(*)::int FROM employment_payload_versions WHERE tenant_id=${tenant.id}
            AND employee_id=${employee.id}) AS versions,
          (SELECT count(*)::int FROM employment_field_origins WHERE tenant_id=${tenant.id}
            AND employee_id=${employee.id}) AS origins,
          (SELECT count(*)::int FROM employment_propagation_commands WHERE tenant_id=${tenant.id}
            AND employee_id=${employee.id}) AS commands,
          (SELECT count(*)::int FROM employment_propagation_commands WHERE tenant_id=${tenant.id}
            AND employee_id=${employee.id} AND trigger='late-execution') AS late`),
      );
      return row!;
    });
  /** 向后更新审计事件（meta 随 outbox 事件保存，字段 overrodeManualIntent 在 meta 里）；`after` 即 meta。 */
  const audits = (businessId: string) =>
    withTenant(db, tenant.id, async (tx) => {
      const rows = resultRows<{
        payload: { meta?: { sourceBusinessId?: string; overrodeManualIntent?: string[] } };
      }>(
        await tx.execute(sql`SELECT payload FROM employment_outbox WHERE tenant_id=${tenant.id}
          AND object_id=${businessId} AND event_type='employment.forward-update' ORDER BY created_at, id`),
      );
      return rows.map(({ payload }) => ({ after: payload.meta ?? null }));
    });
  /** 在途草稿（未提交）：工作地不填，按前驱继承 甲（建单当刻的前驱值）。 */
  const draft = async (date: string) => {
    w.setNow('2026-10-01T01:00:00Z');
    return w.application(employee.id, {}, { effectiveDate: date });
  };
  /** HR 人工改在途草稿的工作地（PATCH /businesses/:id）。 */
  const editDraft = async (id: string, place: string) => {
    const { revision } = await w.business(id);
    const response = await w.request(w.hr.id, 'PATCH', `${EMP}/businesses/${id}`, {
      ifMatch: revision,
      body: { fields: { place } },
    });
    expect(response.status, await response.clone().text()).toBe(200);
  };
  const forwardRows = (businessId: string) =>
    withTenant(
      db,
      tenant.id,
      async (tx) =>
        resultRows<{ n: number }>(
          await tx.execute(sql`SELECT count(*)::int AS n FROM employment_field_origins WHERE tenant_id=${tenant.id}
          AND business_id=${businessId} AND origin_kind='forward-update'`),
        )[0]!.n,
    );
  /** 定时任务：平台入口，系统身份，按注入的时钟运行（DEC-056）。 */
  const runScheduler = async (at: string) => {
    const result = await runEmploymentActivations(db, cmd(), { tenantId: tenant.id }, { clock: () => new Date(at) });
    expect(result.runs).toHaveLength(1);
    return result.runs[0]!;
  };
  /**
   * 读取 / 重试入口（事务外）的数据范围另按收窄后的组织解析，与带事务的写入口同一份范围。
   * 组织范围外另加“使用用户”维度：该身份能看到自己创建的申请（L），看不到别人创建的离职记录。
   */
  const withOwnScope = async <T>(run: () => Promise<T>) => {
    if (restrictedOrgs) rights.entryScope = scopeOf(restrictedOrgs, true);
    try {
      return await run();
    } finally {
      rights.entryScope = undefined;
    }
  };
  /** HR 重试生效（POST …/activation/retry）：已生效的业务返回 409；收窄后按同一份范围放行本人创建的申请。 */
  const retry = async (target: { id: string }, at: string, options: { key?: string; revision?: number } = {}) => {
    w.setNow(at);
    const revision = options.revision ?? (await w.business(target.id)).revision;
    return withOwnScope(() =>
      api.request('POST', `${EMP}/businesses/${target.id}/activation/retry`, {
        ...w.as(w.hr.id),
        ifMatch: revision,
        idempotencyKey: options.key,
        body: {},
      }),
    );
  };
  const retryCommandResult = (key: string) => api.request('GET', `/api/tenant/commands/${key}/result`, w.as(w.hr.id));
  /** 以当前（可能已收窄的）授权读取：同一身份的申请详情与待办原文，用来比对披露口径。 */
  const readAs = (path: string) =>
    withOwnScope(async () => {
      const response = await api.request('GET', `${EMP}${path}`, w.as(w.hr.id));
      return { status: response.status, text: await response.text() };
    });
  const todos = async () => {
    const response = await w.request(w.hr.id, 'GET', `${EMP}/activation-todos`);
    expect(response.status).toBe(200);
    return ((await response.json()) as { items: { id: string; activation: { failureReason: string | null } }[] }).items;
  };
  const failures = (businessId: string) =>
    withTenant(db, tenant.id, (tx) =>
      tx
        .select({ trigger: attempts.trigger, reason: attempts.reason, detail: attempts.detail })
        .from(attempts)
        .where(
          and(eq(attempts.tenantId, tenant.id), eq(attempts.businessId, businessId), eq(attempts.outcome, 'failed')),
        )
        .orderBy(attempts.attemptNo),
    );
  return {
    w,
    api,
    employee,
    employeeUserId: person?.userId,
    from,
    to,
    head,
    restrict,
    unrestrict,
    rename,
    state,
    submit,
    direct,
    late,
    job,
    position,
    approveAt,
    approveRaw,
    placeOf,
    originOf,
    ledgerOf,
    editRemarks,
    counts,
    audits,
    draft,
    editDraft,
    forwardRows,
    failures,
    runScheduler,
    retry,
    retryCommandResult,
    readAs,
    todos,
  };
}

export type MultiLateScene = Awaited<ReturnType<typeof multiLateScene>>;
