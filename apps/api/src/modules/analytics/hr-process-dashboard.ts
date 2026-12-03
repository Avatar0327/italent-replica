/**
 * 人事分析 - 人事流程看板 24 个组件（docs/02_业务建模/35 B51，R2 BE-13c）。
 * 单一入口：每个组件只有一份“候选行”SQL（id / instance_id / grp / label / series / value / hit / cols），
 * 组件数字 = count(DISTINCT id)，副值 = 命中的 id 数，分组 = 按 (grp, series) 计数；明细 = 同一份候选行的分页。
 * 审批实例先按发起时间窗口、审批类别、流程所属部门筛选，可见 = 审批模块现有披露（参与人或审批管理员范围）∩ 人事分析范围；
 * ④ 的业务单据（任职业务 / Offer / 合同申请）不经审批披露，只按人事分析范围裁剪。存量实例类别为空（DEC-402），不进看板。
 */
import { sql, type Tx } from '@italent/db';
import { HR_PROCESS_COMPONENTS, HR_PROCESS_WAIT_DAYS } from '@italent/domain';
import type { HrProcessComponentCode } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import { employmentCreator } from '../employment/context.js';
import { rowsOf } from '../employment/read-model.js';
import { employmentVisibilitySql } from '../employment/visibility.js';
import { scopeSql, type ModuleScope } from '../permission/module-access.js';
import type { BoardCondition } from './board-query.js';
import type { ProcessField } from './hr-process-dashboard-query.js';
import { current, SNAPSHOT, SUBMITTED_OR_DIRECT_JOIN } from './hr-dashboard.js';

/** 看板的计算上下文。approval 是对 approval_instances 别名 i 的审批披露谓词（路由按调用者解析）。 */
export interface ProcessContext {
  readonly tenantId: string;
  readonly asOf: string;
  readonly from: string;
  readonly to: string;
  readonly timezone: string;
  readonly scope: ModuleScope;
  readonly approval: SQL;
  readonly conditions: readonly BoardCondition<ProcessField>[];
}

export interface DetailFilter {
  readonly group?: string;
  readonly series?: string;
  readonly hit?: boolean;
}

const NULL = sql`NULL`;
const localDate = (c: ProcessContext, column: SQL) => sql`(${column} AT TIME ZONE ${c.timezone})::date`;
const inWindow = (c: ProcessContext, column: SQL) =>
  sql`${localDate(c, column)} BETWEEN ${c.from}::date AND ${c.to}::date`;
const days = (from: SQL, to: SQL) => sql`(extract(epoch FROM (${to} - ${from})) / 86400)`;
const iso = (column: SQL) => sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const week = (column: SQL) => sql`to_char(date_trunc('week', ${column}::timestamp)::date, 'YYYY-MM-DD')`;
const [WAIT_LONG, WAIT_LONGER] = HR_PROCESS_WAIT_DAYS;

/** F-608 §3.2：部门集合取交集；反选还要求原集合非空，空元素在形成行集时已剔除。 */
function matchesCondition(c: ProcessContext, field: ProcessField, actual: SQL): SQL {
  const condition = c.conditions.find((item) => item.field === field);
  if (condition === undefined) return sql`true`;
  const empty = sql`cardinality(${actual}) = 0`;
  if (!('values' in condition)) return condition.op === 'is_empty' ? empty : sql`NOT (${empty})`;
  const selected = condition.values.map((value) =>
    field === 'departmentId' ? sql`${value}::uuid` : sql`${value}::text`,
  );
  const overlaps = sql`${actual} && ARRAY[${sql.join(selected, sql`, `)}]`;
  return condition.op === 'eq' ? overlaps : sql`NOT (${empty} OR ${overlaps})`;
}

/** 员工 asOf 当天的主职任职（部门、直线经理取记录当前值，同 BE-12b 在职人员口径）。 */
const employmentAt = (c: ProcessContext, employee: SQL) => sql`LEFT JOIN LATERAL (
  SELECT ${current('department_id')} AS department_id, ${current('direct_manager_id')} AS direct_manager_id
  FROM employment_timeline et JOIN employment_records r ON r.tenant_id=et.tenant_id AND r.id=et.record_id
  ${SNAPSHOT}
  WHERE et.tenant_id=${c.tenantId} AND et.employee_id=${employee} AND et.valid_during @> ${c.asOf}::date
    AND r.service_type='primary' ORDER BY et.sort_order LIMIT 1) emp ON true`;

/** 成员关联的员工在 asOf 当天的主职记录是离职 / 退休：即“已离职”。 */
const userLeft = (c: ProcessContext, user: SQL) => sql`EXISTS (SELECT 1 FROM permission_user_person_links pl
  JOIN employment_timeline lt ON lt.tenant_id=pl.tenant_id AND lt.employee_id=pl.employee_id
  JOIN employment_records lr ON lr.tenant_id=lt.tenant_id AND lr.id=lt.record_id
  WHERE pl.tenant_id=${c.tenantId} AND pl.user_id=${user} AND lt.valid_during @> ${c.asOf}::date
    AND lr.service_type='primary' AND lr.kind IN ('leave','retirement'))`;

/** 组织 → asOf 当天行政维度的二级组织（租户根组织的直接下级；根自身没有二级组织）。 */
const SECOND_LEVEL = (c: ProcessContext) => sql`org_now AS (
    SELECT DISTINCT ON (org_id) id, org_id FROM org_versions
    WHERE tenant_id=${c.tenantId} AND start_date<=${c.asOf}::date ORDER BY org_id, start_date DESC, version_no DESC),
  up(org_id, node_id, depth) AS (
    SELECT org_id, org_id, 0 FROM org_now
    UNION ALL
    SELECT u.org_id, l.parent_org_id, u.depth + 1 FROM up u
    JOIN org_now v ON v.org_id=u.node_id
    JOIN org_hierarchy_links l ON l.tenant_id=${c.tenantId} AND l.version_id=v.id AND l.dimension='admin'
    WHERE u.node_id<>${c.tenantId}::uuid AND u.depth < 64),
  org_second AS (
    SELECT u.org_id, u.node_id AS second_id FROM up u
    JOIN org_now v ON v.org_id=u.node_id
    JOIN org_hierarchy_links l ON l.tenant_id=${c.tenantId} AND l.version_id=v.id AND l.dimension='admin'
      AND l.parent_org_id=${c.tenantId}::uuid)`;

/**
 * 批量 Offer 单内各 Offer 的录用部门，及“每一份 Offer 都在人事分析范围内”（同审批中心 access.ts offerInstanceScopeSql：
 * 一份范围外即整单不可见；空单按范围外处理，fail-closed）。录用部门为空的 Offer 按 scopeSql 原样判定：组织类范围不通过，
 * 看全部、创建人本人范围仍可能通过。
 */
const batchOffers = (c: ProcessContext) => sql`LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT bo.department_id) FILTER (WHERE bo.department_id IS NOT NULL) AS orgs,
    COALESCE(bool_and(COALESCE(${scopeSql(c.scope, { org: sql`bo.department_id`, creator: sql`bo.created_by` })},
      false)), false) AS in_scope
  FROM offer_batch_approval_items bi JOIN offers bo ON bo.tenant_id=bi.tenant_id AND bo.id=bi.offer_id
  WHERE i.business_type='offer_batch' AND bi.tenant_id=i.tenant_id AND bi.batch_id=i.business_id) ob ON true`;

/**
 * 审批实例事实表：窗口内发起、有类别、调用者可见。流程所属部门（orgs）= Offer 的录用部门、批量 Offer 单内各 Offer 的录用部门，
 * 其余取主体员工 asOf 当天的主职部门；部门筛选命中其中任一个即保留（批量单跨部门时不丢单），
 * 归属单一部门（org_id：明细的部门、二级组织分组）只在恰有一个部门时成立，跨部门批量单为空。
 * 当前审批人取最早到达的待办，“当前审批人已离职”看任一待办的处理人。
 */
function facts(c: ProcessContext): SQL {
  const employment = employmentCreator(c.tenantId, sql`i.business_id`, true);
  const creator = sql`CASE WHEN i.business_type='employment' THEN ${employment}
    WHEN i.business_type='offer' THEN o.created_by ELSE i.initiator_user_id END`;
  const inner = sql`SELECT i.id, i.business_type, i.approval_category AS category, i.business_date, i.status, i.title,
      i.initiator_user_id AS initiator, i.subject_employee_id AS subject, i.created_at, i.completed_at,
      i.version_id, i.round,
      ${localDate(c, sql`i.created_at`)} AS started_on, ${localDate(c, sql`i.completed_at`)} AS completed_on,
      CASE WHEN i.business_type='offer' THEN array_remove(ARRAY[o.department_id], NULL)
        WHEN i.business_type='offer_batch' THEN COALESCE(ob.orgs, ARRAY[]::uuid[])
        ELSE array_remove(ARRAY[emp.department_id], NULL) END AS orgs,
      ob.in_scope AS batch_in_scope, emp.direct_manager_id, ${creator} AS creator_id,
      cur.assignee_user_id AS approver, cur.created_at AS arrived_at, n.name AS node_name,
      EXISTS (SELECT 1 FROM approval_tasks t WHERE t.tenant_id=i.tenant_id AND t.instance_id=i.id
        AND t.status='pending' AND ${userLeft(c, sql`t.assignee_user_id`)}) AS approver_left
    FROM approval_instances i
    LEFT JOIN offers o ON o.tenant_id=i.tenant_id AND o.id=i.business_id AND i.business_type='offer'
    ${batchOffers(c)}
    ${employmentAt(c, sql`i.subject_employee_id`)}
    LEFT JOIN LATERAL (SELECT t.assignee_user_id, t.created_at, t.node_key FROM approval_tasks t
      WHERE t.tenant_id=i.tenant_id AND t.instance_id=i.id AND t.status='pending'
      ORDER BY t.created_at, t.seq LIMIT 1) cur ON true
    LEFT JOIN approval_process_nodes n ON n.tenant_id=i.tenant_id AND n.version_id=i.version_id
      AND n.node_key=cur.node_key
    WHERE i.tenant_id=${c.tenantId} AND i.approval_category IS NOT NULL AND ${inWindow(c, sql`i.created_at`)}
      AND ${c.approval} AND ${matchesCondition(c, 'category', sql`ARRAY[i.approval_category::text]`)}`;
  const visible = sql`CASE WHEN x.business_type='offer_batch' THEN x.batch_in_scope
    WHEN x.business_type='offer' THEN ${scopeSql(c.scope, { org: sql`x.org_id`, creator: sql`x.creator_id` })}
    ELSE ${employmentVisibilitySql(c.scope, {
      employee: sql`x.subject`,
      department: sql`x.org_id`,
      creator: sql`x.creator_id`,
    })} END`;
  return sql`SELECT x.*, s.second_id,
      x.category<>'other' AS core, (x.status='running'
        OR (x.status='returned' AND x.business_type NOT IN ('offer','offer_batch'))) AS in_flight,
      x.business_date IS NOT NULL AND x.started_on > x.business_date AS late_submit,
      x.business_date IS NOT NULL AND x.completed_on > x.business_date AND x.started_on < x.business_date
        AS late_approval,
      ${c.asOf}::date - ${localDate(c, sql`x.arrived_at`)} AS wait_days
    FROM (SELECT y.*, CASE WHEN cardinality(y.orgs)=1 THEN y.orgs[1] END AS org_id FROM (${inner}) y) x
    LEFT JOIN org_second s ON s.org_id=x.org_id
    WHERE ${visible} AND ${matchesCondition(c, 'departmentId', sql`x.orgs`)}`;
}

// F-611 / F-543：t 是候选任务，f 是已通过范围与审批披露校验的实例。
// 按 approval/task-history.ts 排除撤回原同意及不同激活的失效下游；同一激活的会签其他席位仍有效。
const EFFECTIVE_TASK = sql`t.round=f.round AND NOT EXISTS (
  SELECT 1 FROM approval_tasks r JOIN approval_tasks p ON p.tenant_id=r.tenant_id AND p.id=r.parent_task_id
  WHERE r.tenant_id=t.tenant_id AND r.instance_id=t.instance_id AND r.round=t.round
    AND r.origin='retrieve' AND (r.parent_task_id=t.id
      OR (t.seq>p.seq AND t.seq<r.seq AND t.activation_id IS DISTINCT FROM r.activation_id)))`;

/**
 * 已通过实例当前轮的有效同意任务（时效 08 / 09）。
 * F-416 / 规格 35 B51：节点按名称跨流程、版本归并；概览与钻取共用原始名称，不截断或规范化。
 */
const doneTasks = (c: ProcessContext) => sql`SELECT t.id, t.instance_id,
    t.assignee_user_id AS approver,
    n.name AS node_name, ${days(sql`t.created_at`, sql`t.acted_at`)} AS duration, f.core
  FROM facts f JOIN approval_tasks t ON t.tenant_id=${c.tenantId} AND t.instance_id=f.id AND t.status='approved'
    AND t.acted_at IS NOT NULL AND t.assignee_user_id IS NOT NULL
  LEFT JOIN approval_process_nodes n ON n.tenant_id=t.tenant_id AND n.version_id=f.version_id AND n.node_key=t.node_key
  WHERE f.status='approved' AND ${EFFECTIVE_TASK}`;

/** 已通过实例 ID（业务单据的“审批总量”：走了流程且审批通过）。 */
const approvedInstance = (c: ProcessContext, type: string, id: SQL) => sql`(SELECT ai.id FROM approval_instances ai
  WHERE ai.tenant_id=${c.tenantId} AND ai.status='approved'
    AND ((ai.business_type=${type} AND ai.business_id=${id})
      OR (${type}='offer' AND ai.business_type='offer_batch' AND EXISTS (
        SELECT 1 FROM offer_batch_approval_items bi WHERE bi.tenant_id=ai.tenant_id
          AND bi.batch_id=ai.business_id AND bi.offer_id=${id})))
    ORDER BY ai.completed_at DESC, ai.id LIMIT 1)`;

/**
 * Offer 是否计入 ④ 业务总量（单一入口，明细与总量只经此处）。规格 35 ④：业务总量 = 近 30 天实际发生量（不论是否走流程）。
 * 判定看“审批子状态 + 当前业务状态”：
 * - 审批通过的计入；
 * - 已脱离待发（已发、已接受、已拒绝、已入职）且不在审批中的计入：没经审批通过而实际发生，包括驳回 / 撤回 / 作废 / 否决后
 *   免审批直接发送或转移、已拒绝退回待发（rules.ts 重置为未发起审批）后再发送；
 * - 仍待发的，只有从未关联过审批实例（单份 offer 实例、批量单 offer_batch 实例）的计入。“未发起审批”被驳回待重提、撤回、
 *   作废复用（domain offer/approval.ts OFFER_APPROVAL_OUTCOMES.returned），待发 + 未发起 + 关联过实例按待重提 / 撤回待定不计；
 *   待发的审批中、否决不计。
 */
const offerCounted = (c: ProcessContext, offer: { id: SQL; approvalStatus: SQL; status: SQL }) => sql`(
  ${offer.approvalStatus}='approved'
  OR (${offer.approvalStatus}<>'approving' AND ${offer.status}<>'pending')
  OR (${offer.approvalStatus}='unsubmitted'
    AND NOT EXISTS (SELECT 1 FROM approval_instances li WHERE li.tenant_id=${c.tenantId}
      AND li.business_type='offer' AND li.business_id=${offer.id})
    AND NOT EXISTS (SELECT 1 FROM offer_batch_approval_items lb JOIN approval_instances li
      ON li.tenant_id=lb.tenant_id AND li.business_type='offer_batch' AND li.business_id=lb.batch_id
      WHERE lb.tenant_id=${c.tenantId} AND lb.offer_id=${offer.id})))`;

/**
 * ④ 业务单据：按提交 / 办理（直接办理 = 保存）时刻或 Offer / 合同的创建时刻落入窗口；在途、撤回、作废的不算业务总量。
 * Offer 按 offerCounted 判定；任职业务按记录部门的二级组织分组，Offer 按录用部门，合同按签约公司。
 */
function businesses(c: ProcessContext): SQL {
  const employment = sql`SELECT b.id, ${approvedInstance(c, 'employment', sql`b.id`)} AS instance_id,
      CASE WHEN p.kind='leave' THEN 'exit' WHEN p.kind='transfer' THEN 'transfer' ELSE 'regularization' END AS kind,
      p.department_id AS org_id, b.employee_id,
      ${employmentVisibilitySql(c.scope, {
        employee: sql`b.employee_id`,
        department: sql`p.department_id`,
        creator: employmentCreator(c.tenantId, sql`b.id`, true),
      })} AS visible
    FROM employment_business_objects b
    JOIN LATERAL (SELECT p.* FROM employment_payload_versions p
      WHERE p.tenant_id=b.tenant_id AND p.business_id=b.id ORDER BY p.version_no DESC LIMIT 1) p ON true
    JOIN LATERAL (SELECT s.state FROM employment_state_events s
      WHERE s.tenant_id=b.tenant_id AND s.business_id=b.id ORDER BY s.event_no DESC LIMIT 1) s ON true
    ${SUBMITTED_OR_DIRECT_JOIN}
    WHERE b.tenant_id=${c.tenantId} AND p.kind IN ('transfer','leave','regularization','intern_regularization')
      AND s.state IN ('approved','effective') AND ${inWindow(c, sql`sub.at`)}`;
  const offer = sql`SELECT o.id, ${approvedInstance(c, 'offer', sql`o.id`)} AS instance_id, 'offer' AS kind,
      o.department_id AS org_id, NULL::uuid AS employee_id, o.approval_status='approved' AS approved,
      ${scopeSql(c.scope, { org: sql`o.department_id`, creator: sql`o.created_by` })} AS visible
    FROM offers o WHERE o.tenant_id=${c.tenantId} AND o.status<>'invalid'
      AND ${offerCounted(c, { id: sql`o.id`, approvalStatus: sql`o.approval_status`, status: sql`o.status` })}
      AND ${inWindow(c, sql`o.created_at`)}`;
  const contract = sql`SELECT q.id, ${approvedInstance(c, 'contract', sql`q.id`)} AS instance_id, 'contract' AS kind,
      emp.department_id AS org_id, q.employee_id, q.company_id,
      ${employmentVisibilitySql(c.scope, {
        employee: sql`q.employee_id`,
        department: sql`emp.department_id`,
        creator: sql`q.created_by`,
      })} AS visible
    FROM contract_requests q ${employmentAt(c, sql`q.employee_id`)}
    WHERE q.tenant_id=${c.tenantId} AND q.status IN ('approved','effective') AND ${inWindow(c, sql`q.created_at`)}`;
  return sql`SELECT u.id, u.instance_id, u.kind, u.org_id, u.hit,
      CASE WHEN u.kind='offer' THEN u.org_id::text WHEN u.kind='contract' THEN u.company_id::text
        ELSE s.second_id::text END AS grp
    FROM (
      SELECT id, instance_id, kind, org_id, NULL::uuid AS company_id, instance_id IS NOT NULL AS hit, visible
        FROM (${employment}) e
      UNION ALL SELECT id, instance_id, kind, org_id, NULL::uuid, approved, visible FROM (${offer}) o
      UNION ALL SELECT id, instance_id, kind, org_id, company_id, instance_id IS NOT NULL, visible FROM (${contract}) q
    ) u LEFT JOIN org_second s ON s.org_id=u.org_id
    WHERE u.visible AND ${matchesCondition(c, 'departmentId', sql`array_remove(ARRAY[u.org_id], NULL)`)}
      AND ${matchesCondition(c, 'category', sql`ARRAY[u.kind]`)}`;
}

interface Pick {
  readonly id?: SQL;
  readonly instance?: SQL;
  readonly grp?: SQL;
  readonly label?: SQL;
  readonly series?: SQL;
  readonly value?: SQL;
  readonly hit?: SQL;
  readonly cols?: SQL;
}
/** 候选行的统一列（UNION ALL 各组件时列序一致）。 */
const select = (code: HrProcessComponentCode, p: Pick, from: SQL) =>
  sql`SELECT ${code}::text AS code, (${p.id ?? sql`f.id`})::text AS id,
    (${p.instance ?? sql`f.id`})::text AS instance_id,
    (${p.grp ?? NULL})::text AS grp, (${p.label ?? NULL})::text AS label, (${p.series ?? NULL})::text AS series,
    (${p.value ?? NULL})::numeric AS value, (${p.hit ?? NULL})::boolean AS hit, (${p.cols ?? NULL})::jsonb AS cols
    ${from}`;

const IN_FLIGHT = sql`FROM facts f WHERE f.core AND f.in_flight`;
const APPROVED = sql`FROM facts f WHERE f.status='approved'`;
const QUALITY = sql`FROM facts f WHERE f.status='approved' AND f.core`;
const LAGGED = sql`FROM facts f WHERE f.status='approved' AND f.core AND f.business_date IS NOT NULL`;
const DURATION = days(sql`f.created_at`, sql`f.completed_at`);
const SUBMIT_LAG = sql`f.started_on - f.business_date`;
const APPROVE_LAG = sql`f.completed_on - f.business_date`;
const task = (p: Pick, where: SQL) => ({
  id: sql`t.id`,
  instance: sql`t.instance_id`,
  value: sql`t.duration`,
  ...p,
  from: sql`FROM done_tasks t WHERE ${where}`,
});
const usage = (kind: string) => ({
  id: sql`b.id`,
  instance: sql`b.instance_id`,
  grp: sql`b.grp`,
  hit: sql`b.hit`,
  from: sql`FROM businesses b WHERE b.kind=${kind}`,
});

/** 7.2.05 明细 14 列（实例 ID、名称、类别、当前节点 / 审批人 / 人员状态、部门、直线经理、发起人、时刻、业务日期、异常、等待段、审批计数）。 */
function listColumns(c: ProcessContext): SQL {
  return sql`jsonb_build_object('instanceId', f.id, 'title', f.title, 'category', f.category,
    'currentNode', f.node_name, 'currentApproverUserId', f.approver,
    'approverStatus', CASE WHEN f.approver IS NULL THEN NULL WHEN ${userLeft(c, sql`f.approver`)} THEN 'left'
      ELSE 'active' END,
    'departmentId', f.org_id, 'directManagerId', f.direct_manager_id, 'initiatorUserId', f.initiator,
    'startedAt', ${iso(sql`f.created_at`)}, 'arrivedAt', ${iso(sql`f.arrived_at`)},
    'businessDate', f.business_date::text,
    'abnormalTypes', to_jsonb(array_remove(ARRAY[CASE WHEN f.approver_left THEN 'approverLeft' END,
      CASE WHEN f.business_date < ${c.asOf}::date THEN 'expired' END], NULL)),
    'waitBucket', CASE WHEN f.wait_days IS NULL THEN NULL WHEN f.wait_days > ${WAIT_LONGER} THEN 'gt7'
      WHEN f.wait_days > ${WAIT_LONG} THEN 'gt3' ELSE 'le3' END,
    'approvedCount', (SELECT count(*) FROM approval_tasks t WHERE t.tenant_id=${c.tenantId} AND t.instance_id=f.id
      AND t.status='approved' AND ${EFFECTIVE_TASK}))`;
}

/** 7.2.15 无可归属审批人的办结实例所在的固定分组（DEC-1028 A）：键不会与用户 ID 冲突，展示名由 label 给出。 */
const SYSTEM_GROUP = 'system';
const SYSTEM_LABEL = '系统处理';

type Spec = Pick & { readonly from: SQL };
function specs(c: ProcessContext): Readonly<Record<HrProcessComponentCode, Spec>> {
  const abnormal = sql`CROSS JOIN LATERAL (VALUES ('approverLeft', f.approver_left),
    ('expired', f.business_date < ${c.asOf}::date)) a(type, matched)`;
  return {
    inFlightCount: { hit: sql`f.in_flight`, from: sql`FROM facts f WHERE f.core` },
    inFlightAbnormal: {
      grp: sql`a.type`,
      from: sql`FROM facts f ${abnormal} WHERE f.core AND f.in_flight AND a.matched`,
    },
    inFlightWaiting: { hit: sql`f.wait_days > ${WAIT_LONGER}`, from: sql`${IN_FLIGHT} AND f.wait_days > ${WAIT_LONG}` },
    inFlightByApprover: {
      grp: sql`t.assignee_user_id`,
      series: sql`f.category`,
      from: sql`FROM facts f JOIN approval_tasks t ON t.tenant_id=${c.tenantId} AND t.instance_id=f.id
        AND t.status='pending' WHERE f.core AND f.in_flight`,
    },
    inFlightList: { cols: listColumns(c), from: IN_FLIGHT },
    durationByWeek: { grp: week(sql`f.started_on`), value: DURATION, from: APPROVED },
    durationByCategory: { grp: sql`f.category`, value: DURATION, from: APPROVED },
    taskDurationByNode: task({ grp: sql`t.node_name`, label: sql`t.node_name` }, sql`true`),
    taskDurationByApprover: task({ grp: sql`t.approver` }, sql`true`),
    durationByOrg: { grp: sql`f.second_id`, value: DURATION, from: APPROVED },
    nonCompliantByWeek: { grp: week(sql`f.started_on`), hit: sql`f.late_submit OR f.late_approval`, from: QUALITY },
    lateSubmitByCategory: { grp: sql`f.category`, from: sql`${QUALITY} AND f.late_submit` },
    lateSubmitByInitiator: { grp: sql`f.initiator`, from: sql`${QUALITY} AND f.late_submit` },
    lateApprovalByCategory: { grp: sql`f.category`, from: sql`${QUALITY} AND f.late_approval` },
    // F-543 / DEC-1027 A、DEC-1028 A：按审批实例聚合，合计 = 7.2.14 晚审批实例数。有效任务 = 最后一轮里未被撤回作废的
    // 已同意 / 已跳过任务（作废判定与 approval/task-history.ts 同源：被撤回的同意，及撤回点之后其他激活的下游任务）。
    // 归属人 = 最后进入的节点（按该节点本次激活的首个任务序号，没有激活编号的旧任务按自身序号）上办理最晚的已同意人，
    // 同刻取任务序号大者；该节点由系统处理（主体回避 / 自动跳过、无人审批自动通过）无可归属的人时，实例归固定分组 system。
    lateApprovalByApprover: {
      grp: sql`COALESCE(l.approver::text, ${SYSTEM_GROUP})`,
      label: sql`CASE WHEN l.approver IS NULL THEN ${SYSTEM_LABEL} END`,
      from: sql`FROM facts f LEFT JOIN LATERAL (SELECT t.assignee_user_id AS approver FROM approval_tasks t
        WHERE t.tenant_id=${c.tenantId} AND t.instance_id=f.id AND t.status IN ('approved','skipped')
          AND ${EFFECTIVE_TASK}
        ORDER BY COALESCE((SELECT MIN(e.seq) FROM approval_tasks e WHERE e.tenant_id=t.tenant_id
            AND e.instance_id=t.instance_id AND e.activation_id=t.activation_id), t.seq) DESC,
          (t.status='approved' AND t.assignee_user_id IS NOT NULL AND t.acted_at IS NOT NULL) DESC,
          t.acted_at DESC NULLS LAST, t.seq DESC LIMIT 1) l ON true
        WHERE f.status='approved' AND f.core AND f.late_approval`,
    },
    submitLag: { value: SUBMIT_LAG, from: LAGGED },
    submitLagByCategory: { grp: sql`f.category`, value: SUBMIT_LAG, from: LAGGED },
    approveLag: { value: APPROVE_LAG, from: LAGGED },
    approveLagByCategory: { grp: sql`f.category`, value: APPROVE_LAG, from: LAGGED },
    offerApprovalRate: usage('offer'),
    transferApprovalRate: usage('transfer'),
    exitApprovalRate: usage('exit'),
    regularizationApprovalRate: usage('regularization'),
    contractApprovalRate: usage('contract'),
  };
}

/** 有副值的组件（副值 = 命中的明细数，rate = 副值 ÷ 主值）。 */
const WITH_HITS = new Set<HrProcessComponentCode>([
  'inFlightCount',
  'inFlightWaiting',
  'nonCompliantByWeek',
  'offerApprovalRate',
  'transferApprovalRate',
  'exitApprovalRate',
  'regularizationApprovalRate',
  'contractApprovalRate',
]);

function statement(c: ProcessContext, codes: readonly HrProcessComponentCode[], tail: SQL): SQL {
  const all = specs(c);
  const rows = codes.map((code) => select(code, all[code], all[code].from));
  return sql`WITH RECURSIVE ${SECOND_LEVEL(c)},
    facts AS MATERIALIZED (${facts(c)}),
    done_tasks AS MATERIALIZED (${doneTasks(c)}),
    businesses AS MATERIALIZED (${businesses(c)}),
    candidates AS (${sql.join(rows, sql` UNION ALL `)})
    ${tail}`;
}

const round = (value: unknown) => (value === null || value === undefined ? null : Number(value));
const ratio = (hits: number | null, total: number) =>
  hits === null || total === 0 ? null : Math.round((hits / total) * 10_000) / 10_000;

interface Aggregate {
  code: HrProcessComponentCode;
  whole: number;
  grp: string | null;
  series: string | null;
  label: string | null;
  count: number;
  hits: number;
  average: string | null;
}

/** 24 个组件的主数、副值、平均值与分组：一条语句、同一快照。 */
export async function hrProcessOverview(tx: Tx, c: ProcessContext) {
  const codes = HR_PROCESS_COMPONENTS.map((item) => item.code);
  const rows = rowsOf<Aggregate>(
    await tx.execute(
      statement(
        c,
        codes,
        sql`SELECT code, GROUPING(grp, series)::int AS whole, grp, series, max(label) AS label,
          count(DISTINCT id)::int AS count, (count(DISTINCT id) FILTER (WHERE hit))::int AS hits,
          round(avg(value), 2)::text AS average
        FROM candidates GROUP BY GROUPING SETS ((code), (code, grp, series)) ORDER BY code, grp, series`,
      ),
    ),
  );
  return HR_PROCESS_COMPONENTS.map((component) => {
    const mine = rows.filter((row) => row.code === component.code);
    const whole = mine.find((row) => Number(row.whole) !== 0);
    const total = Number(whole?.count ?? 0);
    const hits = WITH_HITS.has(component.code) ? Number(whole?.hits ?? 0) : null;
    const groups = mine
      .filter((row) => Number(row.whole) === 0 && row.grp !== null)
      .map((row) => {
        const groupHits = hits === null ? null : Number(row.hits);
        return {
          key: row.grp!,
          label: row.label,
          series: row.series,
          count: Number(row.count),
          hits: groupHits,
          rate: ratio(groupHits, Number(row.count)),
          average: round(row.average),
        };
      });
    return { ...component, total, hits, rate: ratio(hits, total), average: round(whole?.average), groups };
  });
}

interface DetailRow {
  total: number;
  id: string | null;
  instance_id: string | null;
  visible_instance: string | null;
  grp: string | null;
  series: string | null;
  value: string | null;
  hit: boolean | null;
  cols: Record<string, unknown> | null;
}

/** 组件明细一页：按组 / 系列 / 是否命中过滤后按 id 去重；总数与本页在同一条语句、同一份物化结果里取。 */
export async function hrProcessPage(
  tx: Tx,
  code: HrProcessComponentCode,
  c: ProcessContext,
  filter: DetailFilter,
  page: { readonly limit: number; readonly offset: number },
) {
  const where = [
    filter.group === undefined ? sql`true` : sql`grp=${filter.group}`,
    filter.series === undefined ? sql`true` : sql`series=${filter.series}`,
    filter.hit === undefined ? sql`true` : sql`hit=${filter.hit}`,
  ];
  const rows = rowsOf<DetailRow>(
    await tx.execute(
      statement(
        c,
        [code],
        sql`, picked AS MATERIALIZED (SELECT DISTINCT ON (id) * FROM candidates WHERE ${sql.join(where, sql` AND `)}
            ORDER BY id, grp, series),
          counted AS (SELECT count(*)::int AS total FROM picked)
        SELECT counted.total, page.*,
          (SELECT i.id FROM approval_instances i WHERE i.tenant_id=${c.tenantId} AND i.id=page.instance_id::uuid
            AND ${c.approval}) AS visible_instance
        FROM counted
        LEFT JOIN LATERAL (SELECT * FROM picked ORDER BY id LIMIT ${page.limit} OFFSET ${page.offset}) page ON true
        ORDER BY page.id`,
      ),
    ),
  );
  return {
    total: Number(rows[0]?.total ?? 0),
    items: rows
      .filter((row) => row.id)
      .map((row) => ({
        id: row.id!,
        // 业务类组件的实例 ID 取自业务单自己的关联，没过 facts 的审批披露谓词：这里按调用者的审批可见面再裁一次（F-415）
        instanceId: row.visible_instance,
        group: row.grp,
        series: row.series,
        value: round(row.value),
        hit: row.hit,
        ...(row.cols ?? {}),
      })),
  };
}
