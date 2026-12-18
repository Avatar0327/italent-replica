/** “我的”列表：待办、通知、我发起 / 参与的实例，按接收人过滤；管理员留痕日志按数据范围过滤。均为有界分页。 */
import { sql, type Tx } from '@italent/db';
import { renderEsignNotice, renderExitNotice, renderPreparationNotice, tenantLocalDate } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import { resolveIntegrationAssignees } from '../onboarding/integration-assignee.js';
import { myDelegationSql } from '../onboarding/integration-task-access.js';
import { MATERIAL_NOTICE_BUSINESS, renderMaterialNotice } from '../onboarding/material-work-notices.js';
import { type ApprovalContext, type Row, rowsOf } from './context.js';
import { visibleRecordInstances } from './disclosure.js';
import { withActorNames } from './store.js';

export interface Page {
  readonly limit: number;
  readonly offset: number;
}

const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);

export async function listTodos(tx: Tx, tenantId: string, userId: string, page: Page) {
  const rows = rowsOf(
    await tx.execute(sql`SELECT t.id AS task_id,t.instance_id,t.node_key,t.is_exception_admin,t.origin,t.created_at,
        i.title,i.approval_type,n.name AS node_name,e.batch_id
      FROM approval_tasks t
      JOIN approval_instances i ON i.tenant_id=t.tenant_id AND i.id=t.instance_id
      JOIN approval_process_nodes n ON n.tenant_id=i.tenant_id AND n.version_id=i.version_id AND n.node_key=t.node_key
      LEFT JOIN exit_requests e ON i.business_type='employment' AND e.tenant_id=i.tenant_id
        AND e.business_id=i.business_id
      WHERE t.tenant_id=${tenantId} AND t.assignee_user_id=${userId}::uuid AND t.status='pending'
      ORDER BY t.created_at DESC,t.id LIMIT ${page.limit} OFFSET ${page.offset}`),
  );
  return rows.map((row) => ({
    taskId: String(row.task_id),
    instanceId: String(row.instance_id),
    title: String(row.title),
    approvalType: String(row.approval_type),
    nodeKey: String(row.node_key),
    // `14` §8.7：异常管理员的待办醒目标注。
    nodeName: row.is_exception_admin ? `${String(row.node_name)}（异常管理员）` : String(row.node_name),
    isExceptionAdmin: Boolean(row.is_exception_admin),
    origin: String(row.origin),
    // R2-T03 §9 合并待办：同一批量离职申请的待办带同一批次号，前端按它分组展示
    batchId: (row.batch_id as string | null) ?? null,
    createdAt: iso(row.created_at),
  }));
}

type NoticeCandidate = Row & {
  id: string;
  cursor_at: string;
  subject: Parameters<typeof resolveIntegrationAssignees>[1];
  rule: Parameters<typeof resolveIntegrationAssignees>[2];
};

export async function listNotifications(
  tx: Tx,
  ctx: ApprovalContext,
  page: Page,
  material: { filter: SQL; names: SQL },
) {
  const today = tenantLocalDate(ctx.now, ctx.timezone);
  const rows: Row[] = [];
  const batchSize = Math.min(100, page.offset + page.limit);
  let skip = page.offset;
  let cursor = sql`true`;
  // F-087〔20〕历史指派可能仍为 active，只让当前仍可办理的催办占用分页名额。
  while (rows.length < page.limit) {
    const batch = rowsOf<NoticeCandidate>(
      await tx.execute(sql`SELECT n.*,n.created_at::text AS cursor_at,
        COALESCE(n.business_type,i.business_type) AS ref_type,
        COALESCE(n.business_id,i.business_id) AS ref_id,${material.names} AS material_names,
        jsonb_build_object('tenantId',p.tenant_id,'employeeId',p.employee_id,'staffId',p.staff_id) AS subject,
        jsonb_build_object('employeeVisible',t.employee_visible,'assignee',t.assignee) AS rule
      FROM approval_notifications n
      LEFT JOIN approval_instances i ON i.tenant_id=n.tenant_id AND i.id=n.instance_id
      LEFT JOIN onboarding_integration_tasks t ON n.business_type='onboarding_integration_task'
        AND t.tenant_id=n.tenant_id AND t.id=n.business_id
      LEFT JOIN onboarding_integration_plans p ON p.tenant_id=t.tenant_id AND p.id=t.plan_id
      WHERE n.tenant_id=${ctx.tenantId} AND n.recipient_user_id=${ctx.userId}::uuid
        AND ${material.filter}
        AND (n.business_type IS DISTINCT FROM 'onboarding_integration_task'
          OR (t.status='open' AND ${myDelegationSql(ctx)}))
        AND ${cursor} ORDER BY n.created_at DESC,n.id LIMIT ${batchSize}`),
    );
    for (const row of batch) {
      if (row.business_type === 'onboarding_integration_task') {
        const current = await resolveIntegrationAssignees(tx, row.subject, row.rule, today, ctx.userId);
        if (!current.users?.includes(ctx.userId)) continue;
      }
      if (skip) skip--;
      else rows.push(row);
      if (rows.length === page.limit) break;
    }
    if (batch.length < batchSize) break;
    // 保留 PostgreSQL 微秒精度，避免同一毫秒内的通知在批次边界跳过。
    const last = batch.at(-1)!;
    cursor = sql`(n.created_at < ${last.cursor_at}::timestamptz
      OR (n.created_at = ${last.cursor_at}::timestamptz AND n.id > ${last.id}::uuid))`;
  }
  return rows.map((row) => {
    const template = (row.template_code as string | null) ?? null;
    // 目录里有的模板码渲染标题 / 正文（DEC-045：界面不显示模板码）；没有的为 null
    const payload = (row.payload as Record<string, unknown> | null) ?? null;
    const isMaterial = row.business_type === MATERIAL_NOTICE_BUSINESS;
    const rendered = isMaterial
      ? renderMaterialNotice(row.material_names)
      : template === 'onboarding_integration_remind'
        ? { title: '融入任务催办', body: '请在我的融入任务中查看待办。', sender: null }
        : template?.startsWith('esign_')
          ? { ...renderEsignNotice(template, payload), sender: null }
          : (renderPreparationNotice(template, payload) ?? renderExitNotice(template, payload));
    return {
      id: String(row.id),
      instanceId: (row.instance_id as string | null) ?? null,
      businessType: (row.ref_type as string | null) ?? null,
      businessId: isMaterial ? null : ((row.ref_id as string | null) ?? null),
      taskId: (row.task_id as string | null) ?? null,
      kind: String(row.kind),
      channel: String(row.channel),
      template,
      title: rendered?.title ?? null,
      body: rendered?.body ?? null,
      // 发送人显示名（F-493 §8.1，DEC-839②）：登记时快照在 payload 里，改名不回溯；系统消息为 null
      sender: rendered?.sender ?? null,
      status: String(row.status),
      createdAt: iso(row.created_at),
    };
  });
}

export async function listInstances(
  tx: Tx,
  tenantId: string,
  userId: string,
  filter: { role: 'initiated' | 'participated'; businessId?: string },
  page: Page,
) {
  const mine =
    filter.role === 'initiated'
      ? sql`i.initiator_user_id=${userId}::uuid`
      : sql`(EXISTS (SELECT 1 FROM approval_tasks t WHERE t.tenant_id=i.tenant_id AND t.instance_id=i.id
          AND t.assignee_user_id=${userId}::uuid AND t.origin NOT IN ('self_skip','subject_skip'))
        OR EXISTS (SELECT 1 FROM approval_instance_ccs c WHERE c.tenant_id=i.tenant_id AND c.instance_id=i.id
          AND c.user_id=${userId}::uuid))`;
  const rows = rowsOf(
    await tx.execute(sql`SELECT i.* FROM approval_instances i WHERE i.tenant_id=${tenantId} AND ${mine}
      ${filter.businessId ? sql`AND i.business_id=${filter.businessId}::uuid` : sql``}
      ORDER BY i.created_at DESC,i.id LIMIT ${page.limit} OFFSET ${page.offset}`),
  );
  return rows.map((row) => ({
    id: String(row.id),
    title: String(row.title),
    status: String(row.status),
    approvalType: String(row.approval_type),
    businessId: String(row.business_id),
    currentNodeKey: (row.current_node_key as string | null) ?? null,
    revision: Number(row.revision),
    createdAt: iso(row.created_at),
  }));
}

/** DEC-070：按“管理员转交自审”筛选实例日志；只看管理员数据范围内员工的实例。 */
export async function listAdminLogs(
  tx: Tx,
  tenantId: string,
  userId: string,
  scope: SQL,
  filter: { adminSelfTransfer?: boolean },
  page: Page,
) {
  const rows = rowsOf(
    await tx.execute(sql`SELECT l.* FROM approval_instance_logs l
      JOIN approval_instances i ON i.tenant_id=l.tenant_id AND i.id=l.instance_id
      WHERE l.tenant_id=${tenantId} AND ${scope}
        AND l.event IN ('admin_transfer','admin_intervene','approve','disagree','reject')
        ${filter.adminSelfTransfer === undefined ? sql`` : sql`AND l.admin_self_transfer=${filter.adminSelfTransfer}`}
      ORDER BY l.created_at DESC,l.id LIMIT ${page.limit} OFFSET ${page.offset}`),
  );
  // DEC-115 / DEC-656：与详情 / 历史同源，隐藏整条记录后再补姓名；分页窗口沿用历史接口的裁剪方式。
  const visible = await visibleRecordInstances(tx, tenantId, userId, [
    ...new Set(rows.map((row) => String(row.instance_id))),
  ]);
  return withActorNames(
    tx,
    rows
      .filter((row) => visible.has(String(row.instance_id)))
      .map((row) => ({
        instanceId: String(row.instance_id),
        event: String(row.event),
        nodeKey: (row.node_key as string | null) ?? null,
        actorUserId: (row.actor_user_id as string | null) ?? null,
        adminSelfTransfer: Boolean(row.admin_self_transfer),
        detail: row.detail as Record<string, unknown>,
        createdAt: iso(row.created_at),
      })),
  );
}
