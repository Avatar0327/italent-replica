/**
 * 审计日志（R1-T16；DEC-019；docs/02_业务建模/20；REQ-AUD-001）的另外两类记录，均为租户级（RLS）、只追加：
 * - 对象操作日志：批量编辑 / 导入 / 导出 / 下载 / 打印等任务级日志（原站 TenantBase.SystemMetaObjOperateLog）；
 * - 失败命令审计：业务失败 / 存储不可写 / 结果未知三类（AGENTS.md §10「审计」），业务回滚后在独立事务里写入。
 * 字段级数据变更日志仍是 tenancy.ts 的 audit_events。
 */
import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { auditSourceColumns, tenants, users } from './tenancy.js';

const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`gen_random_uuid()`);
const utc = (name: string) => timestamp(name, { withTimezone: true }).notNull().defaultNow();
const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id);

export const auditOperationLogs = pgTable(
  'audit_operation_logs',
  {
    id: id(),
    tenantId: tenantId(),
    actorUserId: uuid('actor_user_id').references(() => users.id),
    behavior: text('behavior').notNull(),
    objectType: text('object_type').notNull(),
    // 批量 / 导入针对一类对象时为空；单个对象的下载、打印记对象编号
    objectId: text('object_id'),
    summary: text('summary').notNull(),
    totalCount: integer('total_count').notNull(),
    successCount: integer('success_count').notNull(),
    failureCount: integer('failure_count').notNull(),
    result: text('result').notNull(),
    // 错误报告（逐条失败原因）与导出附件 / 下载文件的登记信息；不存文件内容
    errorReport: jsonb('error_report'),
    attachment: jsonb('attachment'),
    commandId: text('command_id'),
    occurredAt: utc('occurred_at'),
    ...auditSourceColumns(),
    // DEC-197：可见性依据（同 audit_events，由迁移 0058 的触发器推导）
    scopeObject: text('scope_object'),
    scopeEmployeeId: uuid('scope_employee_id'),
    scopeOrgId: uuid('scope_org_id'),
    // 跨人员 / 组织的任务逐行归属（PR #75 第三轮 P1-2）：[{ rowIndex, outcome, objectId?, employeeId?, orgId? }]，
    // 不含字段值。查询按查看人当前范围逐行判断：任务至少有一行可见才返回，汇总与错误报告只按可见行计算。
    items: jsonb('items'),
  },
  (t) => [
    index('audit_operation_logs_tenant_occurred').on(t.tenantId, t.occurredAt),
    // 查询端按对象类型逐个解析权限（松散索引扫描，P3）
    index('audit_operation_logs_tenant_object_type').on(t.tenantId, t.objectType, t.occurredAt),
    check(
      'audit_operation_logs_behavior_valid',
      sql`${t.behavior} IN ('batch_update', 'import', 'export', 'download', 'print', 'purge')`,
    ),
    check('audit_operation_logs_result_valid', sql`${t.result} IN ('succeeded', 'partial', 'failed')`),
    check(
      'audit_operation_logs_counts_valid',
      sql`${t.successCount} >= 0 AND ${t.failureCount} >= 0
        AND ${t.totalCount} = ${t.successCount} + ${t.failureCount}`,
    ),
  ],
);

export const auditCommandFailures = pgTable(
  'audit_command_failures',
  {
    id: id(),
    tenantId: tenantId(),
    actorUserId: uuid('actor_user_id').references(() => users.id),
    commandId: text('command_id').notNull(),
    outcome: text('outcome').notNull(),
    // 业务失败为统一错误码（AGENTS.md §10「错误」），存储不可写 / 结果未知为 SQLSTATE 或连接错误码
    errorCode: text('error_code').notNull(),
    reason: text('reason'),
    // F-120：写接口对该失败实际返回的状态；错误本身不带状态时为空
    httpStatus: integer('http_status'),
    // F-537：由事务执行器证实回滚；一般失败审计和结果未知没有此证据。
    confirmedRollback: boolean('confirmed_rollback'),
    method: text('method'),
    path: text('path'),
    occurredAt: utc('occurred_at'),
    ...auditSourceColumns(),
  },
  (t) => [
    index('audit_command_failures_tenant_occurred').on(t.tenantId, t.occurredAt),
    index('audit_command_failures_tenant_command').on(t.tenantId, t.commandId),
    check(
      'audit_command_failures_outcome_valid',
      sql`${t.outcome} IN ('business_failed', 'storage_unwritable', 'unknown')`,
    ),
  ],
);

/**
 * 同键在途（F-617c 第 14 轮，DEC-1131）：登记的拒绝（未获披露授权）在业务事务退出后要等到共同截止才提交失败审计。
 * 这段时间命令锁已放，新审计尚不可读，同键回查（F-120、任职类型删除回查）会回退到同键旧失败记录而暴露两侧差异。
 * 本表在登记时由另一条连接留下标记，失败审计提交时在同一事务里删除；回查见到标记按“在途”处理，与命令锁仍被持有时同形。
 * 每次尝试一行（DEC-1133）。只存（租户、办理人、命令键、尝试），不存任何业务内容；标记超过 1 分钟视为遗留（等待期间进程退出，F-635），回查不再采信。
 */
export const commandRejectionsInFlight = pgTable(
  'command_rejections_in_flight',
  {
    tenantId: tenantId(),
    actorUserId: uuid('actor_user_id').notNull(),
    commandId: text('command_id').notNull(),
    /** 每次尝试一行（DEC-1133）：同键重叠的多笔各自登记、各自清除，只要还有一笔未结束，回查就仍按在途处理。 */
    attemptId: uuid('attempt_id').notNull().defaultRandom(),
    startedAt: timestamp('started_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    primaryKey({
      name: 'command_rejections_in_flight_pk',
      columns: [t.tenantId, t.actorUserId, t.commandId, t.attemptId],
    }),
  ],
);

/**
 * DEC-198：数据范围「创建人」判定所需的最小元数据（对象、创建人、创建时间），由 audit_events 的新增事件触发写入，
 * 每个对象只留首个；不含任何字段值。审计保留期清理不碰这张表，审计本身因此可以严格按期整条清理。
 */
export const auditObjectCreators = pgTable(
  'audit_object_creators',
  {
    tenantId: tenantId(),
    objectType: text('object_type').notNull(),
    objectId: text('object_id').notNull(),
    action: text('action').notNull(),
    creatorUserId: uuid('creator_user_id').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.objectId, t.action, t.objectType] })],
);

/**
 * DEC-199：平台运营命令（runPlatformCommand）的失败审计。平台层受限通道：不带 tenant_id、只授予平台角色，
 * 只有平台运营经 /api/platform/command-failures 可读，不进租户审计查询；只追加。
 */
export const platformCommandFailures = pgTable(
  'platform_command_failures',
  {
    id: id(),
    commandId: text('command_id').notNull(),
    operation: text('operation').notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id),
    subjectTenantId: uuid('subject_tenant_id').references(() => tenants.id),
    outcome: text('outcome').notNull(),
    errorCode: text('error_code').notNull(),
    reason: text('reason'),
    occurredAt: utc('occurred_at'),
  },
  (t) => [
    index('platform_command_failures_occurred').on(t.occurredAt),
    check(
      'platform_command_failures_outcome_valid',
      sql`${t.outcome} IN ('business_failed', 'storage_unwritable', 'unknown')`,
    ),
  ],
);

export type AuditOperationLog = typeof auditOperationLogs.$inferSelect;
export type AuditCommandFailure = typeof auditCommandFailures.$inferSelect;
