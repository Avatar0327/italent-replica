/**
 * 组织调整申请（R2-T08 设计 §2.1 / §2.2；docs/02_业务建模/33）。
 * 申请单是独立业务对象（DEC-526②）：审批状态与执行状态各一列，各自 CHECK，不加跨列组合约束（BE-10c～11b 之间合法存在
 * “审批通过 + 未执行”，组合由服务端状态机保证）。“变更前”值不建列：明细只存目标稳定 ID + 基线版本，原上级 / 原名称 /
 * 原负责人一律从基线版本读（硬规则 3 同口径）。所有表带 tenant_id、FORCE RLS（迁移里 enable_tenant_isolation）。
 * 其余明细与执行表（§2.3）随各自批次的迁移追加。
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { establishmentVersions } from './establishment.js';
import { employmentBusinessObjects, employmentEmployees, employmentRecords } from './employment.js';
import { jobLevelObjects, jobPositionObjects, jobPositionVersions, jobPostObjects } from './job.js';
import { orgObjects, orgVersions } from './org.js';
import { tenantMemberships, tenants } from './tenancy.js';
import { transferLinkageVersions } from './transfer.js';

const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`gen_random_uuid()`);
const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id);
const utc = (name: string) => timestamp(name, { withTimezone: true });

/** 申请单头（§2.1）；组织多选调整范围在 §2.1A 子表。 */
export const orgAdjustments = pgTable(
  'org_adjustments',
  {
    id: id(),
    tenantId: tenantId(),
    code: text('code').notNull(),
    subject: text('subject').notNull(),
    effectiveDate: date('effective_date', { mode: 'string' }).notNull(),
    content: text('content'),
    approvalSubjectOrgId: uuid('approval_subject_org_id').notNull(),
    /** 0 已暂存（列表另有“草稿”同筛 0）/ 1 审批中 / 2 审批通过 / 3 审批未通过 / 4 生效（复刻不写入）/ 5 作废 / 6 已驳回。 */
    approvalStatus: smallint('approval_status').notNull().default(0),
    /** 1 未执行 / 2 已执行 / 3 执行中。 */
    executionStatus: smallint('execution_status').notNull().default(1),
    executionNote: text('execution_note'),
    dataVolume: integer('data_volume').notNull().default(0),
    successCount: integer('success_count').notNull().default(0),
    failureCount: integer('failure_count').notNull().default(0),
    approvedAt: utc('approved_at'),
    executedAt: utc('executed_at'),
    createdBy: uuid('created_by').notNull(),
    revision: integer('revision').notNull().default(1),
    createdAt: utc('created_at').notNull().defaultNow(),
    updatedAt: utc('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('org_adjustments_tenant_id').on(t.tenantId, t.id),
    unique('org_adjustments_tenant_code').on(t.tenantId, t.code),
    foreignKey({
      name: 'org_adjustments_subject_org_fk',
      columns: [t.tenantId, t.approvalSubjectOrgId],
      foreignColumns: [orgObjects.tenantId, orgObjects.id],
    }),
    foreignKey({
      name: 'org_adjustments_creator_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [tenantMemberships.tenantId, tenantMemberships.userId],
    }),
    index('org_adjustments_subject_org').on(t.tenantId, t.approvalSubjectOrgId, t.effectiveDate),
    index('org_adjustments_status').on(t.tenantId, t.approvalStatus, t.createdAt),
    check('org_adjustments_approval_status', sql`${t.approvalStatus} IN (0, 1, 2, 3, 4, 5, 6)`),
    check('org_adjustments_execution_status', sql`${t.executionStatus} IN (1, 2, 3)`),
    check('org_adjustments_subject', sql`btrim(${t.subject}) <> '' AND char_length(${t.subject}) <= 100`),
    check('org_adjustments_content', sql`char_length(COALESCE(${t.content}, '')) <= 2000`),
    check('org_adjustments_counts', sql`${t.dataVolume} >= 0 AND ${t.successCount} >= 0 AND ${t.failureCount} >= 0`),
    check('org_adjustments_revision_positive', sql`${t.revision} > 0`),
  ],
);

/** R2-T08 §2.1A：选择顺序独立保存，同租户外键；数量/生效日启用校验随 10b1 写入口落地。 */
export const orgAdjustmentRangeOrgs = pgTable(
  'org_adjustment_range_orgs',
  {
    tenantId: tenantId(),
    adjustmentId: uuid('adjustment_id').notNull(),
    orgId: uuid('org_id').notNull(),
    seq: integer('seq').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.adjustmentId, t.orgId] }),
    foreignKey({
      name: 'org_adjustment_range_adjustment_fk',
      columns: [t.tenantId, t.adjustmentId],
      foreignColumns: [orgAdjustments.tenantId, orgAdjustments.id],
    }),
    foreignKey({
      name: 'org_adjustment_range_org_fk',
      columns: [t.tenantId, t.orgId],
      foreignColumns: [orgObjects.tenantId, orgObjects.id],
    }),
    index('org_adjustment_range_org').on(t.tenantId, t.orgId),
  ],
);

/** 组织明细的列（拆出来是为了让约束回调保持短小）。 */
const itemColumns = {
  id: id(),
  tenantId: tenantId(),
  adjustmentId: uuid('adjustment_id').notNull(),
  seq: integer('seq').notNull(),
  adjustType: smallint('adjust_type').notNull(),
  targetOrgId: uuid('target_org_id'),
  baseVersionId: uuid('base_version_id'),
  baseOrgRevision: integer('base_org_revision'),
  /** 被连带停用的下级行指向发起停用的行（OA-R5）。 */
  cascadedFromItemId: uuid('cascaded_from_item_id'),
  name: text('name'),
  code: text('code'),
  shortName: text('short_name'),
  /** 新上级（行政维度）二选一：既有组织用 ID，同单新增组织用明细 ID（§2.6）。 */
  parentOrgId: uuid('parent_org_id'),
  parentItemId: uuid('parent_item_id'),
  displayOrder: integer('display_order'),
  level: smallint('level'),
  /** 1 高半级显示 / 2 低半级显示。 */
  halfLevel: smallint('half_level'),
  updateDescendantLevels: boolean('update_descendant_levels'),
  personInChargeId: uuid('person_in_charge_id'),
  hrbpId: uuid('hrbp_id'),
  addEmployment: boolean('add_employment'),
  transferOldHeadSubordinates: boolean('transfer_old_head_subordinates'),
  adjustNewHeadManager: boolean('adjust_new_head_manager'),
  newHeadManagerId: uuid('new_head_manager_id'),
  /** 同步调整编制与停用方式 1 在 A-4 拍板前关闭（BE-10b 拦截）。 */
  syncEstablishment: boolean('sync_establishment'),
  /** 1 各上级编制同步减少 / 2 编制转移至目标组织。 */
  deactivationEstablishmentMode: smallint('deactivation_establishment_mode'),
  establishmentTransferAmount: integer('establishment_transfer_amount'),
  batchTransfer: boolean('batch_transfer'),
  transferToOrgId: uuid('transfer_to_org_id'),
  transferToItemId: uuid('transfer_to_item_id'),
  /** 原站明细字段“是否暂存”：A-8b 拍板前含暂存行的单据不能提交。 */
  isStaged: boolean('is_staged').notNull().default(false),
  /** OA-R6 组织自定义字段成对调整（规格要求的自定义字段例外，AGENTS §7）。 */
  oldCustomFields: jsonb('old_custom_fields'),
  newCustomFields: jsonb('new_custom_fields'),
  /** 执行结果（§2.6 / §7.5）：新增落下的正式组织 ID、本行落下的组织版本、1 成功 / 2 失败、恢复阶段与任职联动进度。 */
  createdOrgId: uuid('created_org_id'),
  executedVersionId: uuid('executed_version_id'),
  executionResult: smallint('execution_result'),
  executionReason: text('execution_reason'),
  executionMessage: text('execution_message'),
  execPhase: smallint('exec_phase').notNull().default(0),
  employmentCursor: uuid('employment_cursor'),
  employmentDone: integer('employment_done').notNull().default(0),
  employmentFailed: integer('employment_failed').notNull().default(0),
};
type ItemColumns = Record<keyof typeof itemColumns, AnyPgColumn>;

/** 同单明细之间的引用复合键含 adjustment_id，引用别的单的明细会被外键拒绝；其余指向组织 / 版本 / 员工。 */
const itemReferences = (t: ItemColumns) => [
  foreignKey({
    name: 'org_adjustment_org_items_adjustment_fk',
    columns: [t.tenantId, t.adjustmentId],
    foreignColumns: [orgAdjustments.tenantId, orgAdjustments.id],
  }),
  // 同单明细之间的引用：复合键含 adjustment_id，引用别的单的明细会被外键拒绝
  foreignKey({
    name: 'org_adjustment_org_items_cascade_fk',
    columns: [t.tenantId, t.adjustmentId, t.cascadedFromItemId],
    foreignColumns: [t.tenantId, t.adjustmentId, t.id],
  }),
  foreignKey({
    name: 'org_adjustment_org_items_parent_item_fk',
    columns: [t.tenantId, t.adjustmentId, t.parentItemId],
    foreignColumns: [t.tenantId, t.adjustmentId, t.id],
  }),
  foreignKey({
    name: 'org_adjustment_org_items_transfer_item_fk',
    columns: [t.tenantId, t.adjustmentId, t.transferToItemId],
    foreignColumns: [t.tenantId, t.adjustmentId, t.id],
  }),
  foreignKey({
    name: 'org_adjustment_org_items_target_fk',
    columns: [t.tenantId, t.targetOrgId],
    foreignColumns: [orgObjects.tenantId, orgObjects.id],
  }),
  foreignKey({
    name: 'org_adjustment_org_items_parent_org_fk',
    columns: [t.tenantId, t.parentOrgId],
    foreignColumns: [orgObjects.tenantId, orgObjects.id],
  }),
  foreignKey({
    name: 'org_adjustment_org_items_transfer_org_fk',
    columns: [t.tenantId, t.transferToOrgId],
    foreignColumns: [orgObjects.tenantId, orgObjects.id],
  }),
  foreignKey({
    name: 'org_adjustment_org_items_created_org_fk',
    columns: [t.tenantId, t.createdOrgId],
    foreignColumns: [orgObjects.tenantId, orgObjects.id],
  }),
  foreignKey({
    name: 'org_adjustment_org_items_base_version_fk',
    columns: [t.tenantId, t.baseVersionId],
    foreignColumns: [orgVersions.tenantId, orgVersions.id],
  }),
  foreignKey({
    name: 'org_adjustment_org_items_executed_version_fk',
    columns: [t.tenantId, t.executedVersionId],
    foreignColumns: [orgVersions.tenantId, orgVersions.id],
  }),
  foreignKey({
    name: 'org_adjustment_org_items_head_fk',
    columns: [t.tenantId, t.personInChargeId],
    foreignColumns: [employmentEmployees.tenantId, employmentEmployees.id],
  }),
  foreignKey({
    name: 'org_adjustment_org_items_hrbp_fk',
    columns: [t.tenantId, t.hrbpId],
    foreignColumns: [employmentEmployees.tenantId, employmentEmployees.id],
  }),
  foreignKey({
    name: 'org_adjustment_org_items_new_manager_fk',
    columns: [t.tenantId, t.newHeadManagerId],
    foreignColumns: [employmentEmployees.tenantId, employmentEmployees.id],
  }),
];

const itemChecks = (t: ItemColumns) => [
  check('org_adjustment_org_items_type', sql`${t.adjustType} IN (1, 2, 3)`),
  // 新增没有目标组织；变更 / 停用必须有目标
  check('org_adjustment_org_items_target_shape', sql`(${t.adjustType} = 1) = (${t.targetOrgId} IS NULL)`),
  check('org_adjustment_org_items_seq_positive', sql`${t.seq} > 0`),
  check('org_adjustment_org_items_level', sql`${t.level} IS NULL OR ${t.level} BETWEEN 1 AND 10`),
  check('org_adjustment_org_items_half_level', sql`${t.halfLevel} IS NULL OR ${t.halfLevel} IN (1, 2)`),
  check(
    'org_adjustment_org_items_deactivation_mode',
    sql`${t.deactivationEstablishmentMode} IS NULL OR ${t.deactivationEstablishmentMode} IN (1, 2)`,
  ),
  check('org_adjustment_org_items_parent_exclusive', sql`${t.parentOrgId} IS NULL OR ${t.parentItemId} IS NULL`),
  check(
    'org_adjustment_org_items_transfer_exclusive',
    sql`${t.transferToOrgId} IS NULL OR ${t.transferToItemId} IS NULL`,
  ),
  check(
    'org_adjustment_org_items_amount',
    sql`${t.establishmentTransferAmount} IS NULL OR ${t.establishmentTransferAmount} >= 0`,
  ),
  check('org_adjustment_org_items_result', sql`${t.executionResult} IS NULL OR ${t.executionResult} IN (1, 2)`),
  check('org_adjustment_org_items_phase', sql`${t.execPhase} IN (0, 1, 2)`),
  check('org_adjustment_org_items_progress', sql`${t.employmentDone} >= 0 AND ${t.employmentFailed} >= 0`),
];

/** 组织明细（§2.2）：新增 1 / 变更 2 / 停用 3，目标是稳定 ID，基线是生效日的现行版本（§2.5）。 */
export const orgAdjustmentOrgItems = pgTable('org_adjustment_org_items', itemColumns, (t) => [
  unique('org_adjustment_org_items_tenant_item').on(t.tenantId, t.adjustmentId, t.id),
  unique('org_adjustment_org_items_seq').on(t.tenantId, t.adjustmentId, t.seq),
  // 既有组织在一张单里只出现一次（新增行目标为空，NULL 不互斥）
  unique('org_adjustment_org_items_target').on(t.tenantId, t.adjustmentId, t.targetOrgId),
  uniqueIndex('org_adjustment_org_items_created_org')
    .on(t.tenantId, t.createdOrgId)
    .where(sql`${t.createdOrgId} IS NOT NULL`),
  ...itemReferences(t),
  ...itemChecks(t),
]);

const adjustmentFk = (name: string, t: { tenantId: AnyPgColumn; adjustmentId: AnyPgColumn }) =>
  foreignKey({
    name,
    columns: [t.tenantId, t.adjustmentId],
    foreignColumns: [orgAdjustments.tenantId, orgAdjustments.id],
  });

/** §2.3 / §7.6：审批通过时按执行组写入的涉及组织集合 S；选单相交判定（§7.3）与开始复核（§7.6A）的基准。 */
export const orgAdjustmentScopeOrgs = pgTable(
  'org_adjustment_scope_orgs',
  {
    tenantId: tenantId(),
    adjustmentId: uuid('adjustment_id').notNull(),
    groupItemId: uuid('group_item_id').notNull(),
    orgId: uuid('org_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.adjustmentId, t.groupItemId, t.orgId] }),
    adjustmentFk('org_adjustment_scope_adjustment_fk', t),
    index('org_adjustment_scope_org').on(t.tenantId, t.orgId),
  ],
);

/** §7.1 执行队列：每单一行；run_on_date 为租户业务日，run_from_hour 0 或 3（> 5000 次日 03:00）。 */
export const orgAdjustmentExecutions = pgTable(
  'org_adjustment_executions',
  {
    tenantId: tenantId(),
    adjustmentId: uuid('adjustment_id').notNull(),
    runOnDate: date('run_on_date', { mode: 'string' }).notNull(),
    runFromHour: smallint('run_from_hour').notNull(),
    state: text('state').notNull().default('pending'),
    startedAt: utc('started_at'),
    finishedAt: utc('finished_at'),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.adjustmentId] }),
    adjustmentFk('org_adjustment_executions_adjustment_fk', t),
    index('org_adjustment_executions_state').on(t.tenantId, t.state),
    check('org_adjustment_executions_hour', sql`${t.runFromHour} IN (0, 3)`),
    check('org_adjustment_executions_state', sql`${t.state} IN ('pending', 'running', 'done')`),
  ],
);

/** §7.2 每租户一行执行权：领取时 fencing_no + 1，组事务首句 FOR UPDATE 比对，旧持有者迟到提交被拒。 */
export const orgAdjustmentTenantRunners = pgTable(
  'org_adjustment_tenant_runners',
  {
    tenantId: tenantId().primaryKey(),
    holderToken: text('holder_token'),
    fencingNo: bigint('fencing_no', { mode: 'number' }).notNull().default(0),
    leaseUntil: utc('lease_until'),
    currentAdjustmentId: uuid('current_adjustment_id'),
  },
  (t) => [
    foreignKey({
      name: 'org_adjustment_runners_current_fk',
      columns: [t.tenantId, t.currentAdjustmentId],
      foreignColumns: [orgAdjustments.tenantId, orgAdjustments.id],
    }),
  ],
);

/** §7.6 OA-R9 暂停：执行开始时写、收尾同事务删；(tenant_id, org_id) 主键保证一个组织只被一张单暂停。 */
export const orgAdjustmentPauses = pgTable(
  'org_adjustment_pauses',
  {
    tenantId: tenantId(),
    orgId: uuid('org_id').notNull(),
    adjustmentId: uuid('adjustment_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.orgId] }),
    adjustmentFk('org_adjustment_pauses_adjustment_fk', t),
    index('org_adjustment_pauses_adjustment').on(t.tenantId, t.adjustmentId),
  ],
);

/** §7.7 执行组的可恢复基础设施失败：连续 5 次记 EXECUTION_ERROR 并继续后续组。 */
export const orgAdjustmentGroupAttempts = pgTable(
  'org_adjustment_group_attempts',
  {
    tenantId: tenantId(),
    adjustmentId: uuid('adjustment_id').notNull(),
    groupItemId: uuid('group_item_id').notNull(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    updatedAt: utc('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.adjustmentId, t.groupItemId] }),
    adjustmentFk('org_adjustment_attempts_adjustment_fk', t),
    check('org_adjustment_attempts_positive', sql`${t.attempts} >= 0`),
  ],
);

/**
 * §7.5 单据执行逐员工失败（BE-11b）：组织已调整、某员工任职追加失败（范围外、任职已变化等）记一行，
 * 明细结果记 EMPLOYMENT_PARTIAL。主键含员工，接管重跑同页时幂等。
 */
export const orgAdjustmentEmploymentFailures = pgTable(
  'org_adjustment_employment_failures',
  {
    tenantId: tenantId(),
    adjustmentId: uuid('adjustment_id').notNull(),
    itemId: uuid('item_id').notNull(),
    employeeId: uuid('employee_id').notNull(),
    reason: text('reason').notNull(),
    message: text('message').notNull(),
    createdAt: utc('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.itemId, t.employeeId] }),
    adjustmentFk('org_adjustment_employment_failures_adjustment_fk', t),
    // 失败行只能挂在同单明细上（复合键含 adjustment_id，别的单的明细会被拒）；员工必须是本租户员工（F-458）。
    foreignKey({
      name: 'org_adjustment_employment_failures_item_fk',
      columns: [t.tenantId, t.adjustmentId, t.itemId],
      foreignColumns: [orgAdjustmentOrgItems.tenantId, orgAdjustmentOrgItems.adjustmentId, orgAdjustmentOrgItems.id],
    }),
    foreignKey({
      name: 'org_adjustment_employment_failures_employee_fk',
      columns: [t.tenantId, t.employeeId],
      foreignColumns: [employmentEmployees.tenantId, employmentEmployees.id],
    }),
    // 详情读取：按单取、按明细顺序列出；(tenant, adjustment) 原索引被它覆盖，一并替换。
    index('org_adjustment_employment_failures_detail').on(t.tenantId, t.adjustmentId, t.itemId, t.employeeId),
  ],
);

/** 职位明细（R2-T08 §2.3）。原值从职位版本链读取。 */
export const orgAdjustmentPositionItems = pgTable(
  'org_adjustment_position_items',
  {
    id: id(),
    tenantId: tenantId(),
    adjustmentId: uuid('adjustment_id').notNull(),
    seq: integer('seq').notNull(),
    adjustType: smallint('adjust_type').notNull(),
    targetPositionId: uuid('target_position_id'),
    sourcePositionId: uuid('source_position_id'),
    baseVersionId: uuid('base_version_id'),
    orgId: uuid('org_id'),
    orgItemId: uuid('org_item_id'),
    name: text('name'),
    postId: uuid('post_id'),
    parentPositionId: uuid('parent_position_id'),
    parentSpecified: boolean('parent_specified').notNull().default(false),
    generatedByItemId: uuid('generated_by_item_id'),
    createdPositionId: uuid('created_position_id'),
    execPhase: smallint('exec_phase').notNull().default(0),
    executionResult: smallint('execution_result'),
    executionReason: text('execution_reason'),
    executionMessage: text('execution_message'),
  },
  (t) => [
    unique('org_adjustment_position_row').on(t.tenantId, t.adjustmentId, t.id),
    unique('org_adjustment_position_seq').on(t.tenantId, t.adjustmentId, t.seq),
    foreignKey({
      name: 'org_adjustment_position_adjustment_fk',
      columns: [t.tenantId, t.adjustmentId],
      foreignColumns: [orgAdjustments.tenantId, orgAdjustments.id],
    }).onDelete('cascade'),
    ...(
      [
        ['target', t.targetPositionId, jobPositionObjects],
        ['source', t.sourcePositionId, jobPositionObjects],
        ['base', t.baseVersionId, jobPositionVersions],
        ['org', t.orgId, orgObjects],
        ['post', t.postId, jobPostObjects],
        ['parent', t.parentPositionId, jobPositionObjects],
        ['created', t.createdPositionId, jobPositionObjects],
      ] as const
    ).map(([key, col, ref]) =>
      foreignKey({
        name: `org_adjustment_position_${key}_fk`,
        columns: [t.tenantId, col],
        foreignColumns: [ref.tenantId, ref.id],
      }),
    ),
    ...(
      [
        ['org_item', t.orgItemId],
        ['generated_by', t.generatedByItemId],
      ] as const
    ).map(([key, col]) =>
      foreignKey({
        name: `org_adjustment_position_${key}_fk`,
        columns: [t.tenantId, t.adjustmentId, col],
        foreignColumns: [orgAdjustmentOrgItems.tenantId, orgAdjustmentOrgItems.adjustmentId, orgAdjustmentOrgItems.id],
      }),
    ),
    check('org_adjustment_position_type', sql`${t.adjustType} IN (1, 2, 3, 4)`),
    check('org_adjustment_position_refs', sql`num_nonnulls(${t.orgId}, ${t.orgItemId}) <= 1`),
    check('org_adjustment_position_phase', sql`${t.execPhase} IN (0, 2) AND ${t.executionResult} IN (1, 2)`),
  ],
);

/**
 * 编制明细（R2-T08 §2.3 / §5.4）。operation：1 新建 / 2 调整 / 3 转移（转移与 sync_* 随 11f）。
 * 组织用 org_id（已有组织）或 org_item_id（本单新增组织）二选一；delta 对新建是初始编制、对调整是带符号增减；
 * “变更前”不建列：基线版本 base_version_id 指向编制版本链上执行前的现行版本，原值从版本链读。
 */
export const orgAdjustmentEstablishmentItems = pgTable(
  'org_adjustment_establishment_items',
  {
    id: id(),
    tenantId: tenantId(),
    adjustmentId: uuid('adjustment_id').notNull(),
    seq: integer('seq').notNull(),
    operation: smallint('operation').notNull(),
    orgId: uuid('org_id'),
    orgItemId: uuid('org_item_id'),
    delta: integer('delta').notNull(),
    targetOrgId: uuid('target_org_id'),
    baseVersionId: uuid('base_version_id'),
    generatedByItemId: uuid('generated_by_item_id'),
    execPhase: smallint('exec_phase').notNull().default(0),
    executionResult: smallint('execution_result'),
    executionReason: text('execution_reason'),
    executionMessage: text('execution_message'),
  },
  (t) => [
    unique('org_adjustment_establishment_row').on(t.tenantId, t.adjustmentId, t.id),
    unique('org_adjustment_establishment_seq').on(t.tenantId, t.adjustmentId, t.seq),
    foreignKey({
      name: 'org_adjustment_establishment_adjustment_fk',
      columns: [t.tenantId, t.adjustmentId],
      foreignColumns: [orgAdjustments.tenantId, orgAdjustments.id],
    }).onDelete('cascade'),
    ...(
      [
        ['org', t.orgId, orgObjects],
        ['target_org', t.targetOrgId, orgObjects],
        ['base', t.baseVersionId, establishmentVersions],
      ] as const
    ).map(([key, col, ref]) =>
      foreignKey({
        name: `org_adjustment_establishment_${key}_fk`,
        columns: [t.tenantId, col],
        foreignColumns: [ref.tenantId, ref.id],
      }),
    ),
    ...(
      [
        ['org_item', t.orgItemId],
        ['generated_by', t.generatedByItemId],
      ] as const
    ).map(([key, col]) =>
      foreignKey({
        name: `org_adjustment_establishment_${key}_fk`,
        columns: [t.tenantId, t.adjustmentId, col],
        foreignColumns: [orgAdjustmentOrgItems.tenantId, orgAdjustmentOrgItems.adjustmentId, orgAdjustmentOrgItems.id],
      }),
    ),
    check('org_adjustment_establishment_operation', sql`${t.operation} IN (1, 2, 3)`),
    check('org_adjustment_establishment_refs', sql`num_nonnulls(${t.orgId}, ${t.orgItemId}) <= 1`),
    check('org_adjustment_establishment_phase', sql`${t.execPhase} IN (0, 2) AND ${t.executionResult} IN (1, 2)`),
  ],
);

/** 调动明细（R2-T08 §2.3）；同日就地改的结果列随 11c2。 */
export const orgAdjustmentTransferItems = pgTable(
  'org_adjustment_transfer_items',
  {
    id: id(),
    tenantId: tenantId(),
    adjustmentId: uuid('adjustment_id').notNull(),
    seq: integer('seq').notNull(),
    employeeId: uuid('employee_id').notNull(),
    baseRecordId: uuid('base_record_id').notNull(),
    baseEmployeeRevision: integer('base_employee_revision').notNull(),
    departmentId: uuid('department_id'),
    departmentItemId: uuid('department_item_id'),
    positionId: uuid('position_id'),
    positionItemId: uuid('position_item_id'),
    postId: uuid('post_id'),
    levelId: uuid('level_id'),
    directManagerId: uuid('direct_manager_id'),
    dottedManagerId: uuid('dotted_manager_id'),
    // 虚线经理未提供时由调动表单继承；提供 null 时必须清空。
    dottedManagerSpecified: boolean('dotted_manager_specified').notNull().default(false),
    transferTypeCode: text('transfer_type_code').notNull(),
    formId: text('form_id').notNull(),
    reasonCode: text('reason_code'),
    withEstablishment: boolean('with_establishment').notNull().default(false),
    linkage: jsonb('linkage'),
    generatedByItemId: uuid('generated_by_item_id'),
    generatedReason: text('generated_reason'),
    createdBusinessId: uuid('created_business_id'),
    inPlaceBusinessId: uuid('in_place_business_id'),
    linkageVersionId: uuid('linkage_version_id'),
    execPhase: smallint('exec_phase').notNull().default(0),
    executionResult: smallint('execution_result'),
    executionReason: text('execution_reason'),
    executionMessage: text('execution_message'),
  },
  (t) => [
    unique('org_adjustment_transfer_seq').on(t.tenantId, t.adjustmentId, t.seq),
    unique('org_adjustment_transfer_business').on(t.tenantId, t.createdBusinessId),
    index('org_adjustment_transfer_employee').on(t.tenantId, t.employeeId),
    foreignKey({
      name: 'org_adjustment_transfer_adjustment_fk',
      columns: [t.tenantId, t.adjustmentId],
      foreignColumns: [orgAdjustments.tenantId, orgAdjustments.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'org_adjustment_transfer_base_fk',
      columns: [t.tenantId, t.employeeId, t.baseRecordId],
      foreignColumns: [employmentRecords.tenantId, employmentRecords.employeeId, employmentRecords.id],
    }),
    foreignKey({
      name: 'org_adjustment_transfer_business_fk',
      columns: [t.tenantId, t.employeeId, t.createdBusinessId],
      foreignColumns: [
        employmentBusinessObjects.tenantId,
        employmentBusinessObjects.employeeId,
        employmentBusinessObjects.id,
      ],
    }),
    foreignKey({
      name: 'org_adjustment_transfer_in_place_fk',
      columns: [t.tenantId, t.employeeId, t.inPlaceBusinessId],
      foreignColumns: [
        employmentBusinessObjects.tenantId,
        employmentBusinessObjects.employeeId,
        employmentBusinessObjects.id,
      ],
    }),
    foreignKey({
      name: 'org_adjustment_transfer_linkage_version_fk',
      columns: [t.tenantId, t.linkageVersionId],
      foreignColumns: [transferLinkageVersions.tenantId, transferLinkageVersions.id],
    }),
    ...(
      [
        ['department', t.departmentId, orgObjects],
        ['position', t.positionId, jobPositionObjects],
        ['post', t.postId, jobPostObjects],
        ['level', t.levelId, jobLevelObjects],
        ['direct_manager', t.directManagerId, employmentEmployees],
        ['dotted_manager', t.dottedManagerId, employmentEmployees],
      ] as const
    ).map(([key, column, target]) =>
      foreignKey({
        name: `org_adjustment_transfer_${key}_fk`,
        columns: [t.tenantId, column],
        foreignColumns: [target.tenantId, target.id],
      }),
    ),
    ...(
      [
        ['department_item', t.departmentItemId, orgAdjustmentOrgItems],
        ['generated_by', t.generatedByItemId, orgAdjustmentOrgItems],
        ['position_item', t.positionItemId, orgAdjustmentPositionItems],
      ] as const
    ).map(([key, column, target]) =>
      foreignKey({
        name: `org_adjustment_transfer_${key}_fk`,
        columns: [t.tenantId, t.adjustmentId, column],
        foreignColumns: [target.tenantId, target.adjustmentId, target.id],
      }),
    ),
    check('org_adjustment_transfer_department_ref', sql`num_nonnulls(${t.departmentId}, ${t.departmentItemId}) = 1`),
    check('org_adjustment_transfer_position_ref', sql`num_nonnulls(${t.positionId}, ${t.positionItemId}) <= 1`),
    check('org_adjustment_transfer_generation', sql`(${t.generatedByItemId} IS NULL) = (${t.generatedReason} IS NULL)`),
    check('org_adjustment_transfer_baseline', sql`${t.baseEmployeeRevision} > 0 AND ${t.seq} > 0`),
    check('org_adjustment_transfer_phase', sql`${t.execPhase} IN (0, 2)`),
    check('org_adjustment_transfer_result', sql`${t.executionResult} IN (1, 2)`),
  ],
);

/** 兼职明细（R2-T08 §2.3、§2.5、§2.6）。新增 1 无基线，结束 2 / 转移 3 取原兼职记录的业务头 revision。 */
export const orgAdjustmentPartTimeItems = pgTable(
  'org_adjustment_part_time_items',
  {
    id: id(),
    tenantId: tenantId(),
    adjustmentId: uuid('adjustment_id').notNull(),
    seq: integer('seq').notNull(),
    operation: smallint('operation').notNull(),
    employeeId: uuid('employee_id').notNull(),
    partTimeRecordId: uuid('part_time_record_id'),
    baseRecordRevision: integer('base_record_revision'),
    // DEC-1585①：审批展示用的历史值，不作为当前组织、职位的授权依据。
    baseDepartmentId: uuid('base_department_id'),
    basePositionId: uuid('base_position_id'),
    baseEndDate: date('base_end_date', { mode: 'string' }),
    departmentId: uuid('department_id'),
    departmentItemId: uuid('department_item_id'),
    positionId: uuid('position_id'),
    positionItemId: uuid('position_item_id'),
    endDate: date('end_date', { mode: 'string' }),
    generatedByItemId: uuid('generated_by_item_id'),
    createdRecordId: uuid('created_record_id'),
    execPhase: smallint('exec_phase').notNull().default(0),
    executionResult: smallint('execution_result'),
    executionReason: text('execution_reason'),
    executionMessage: text('execution_message'),
  },
  (t) => [
    unique('org_adjustment_part_time_seq').on(t.tenantId, t.adjustmentId, t.seq),
    adjustmentFk('org_adjustment_part_time_adjustment_fk', t).onDelete('cascade'),
    ...(
      [
        ['employee', t.employeeId, employmentEmployees],
        ['department', t.departmentId, orgObjects],
        ['position', t.positionId, jobPositionObjects],
      ] as const
    ).map(([key, column, target]) =>
      foreignKey({
        name: `org_adjustment_part_time_${key}_fk`,
        columns: [t.tenantId, column],
        foreignColumns: [target.tenantId, target.id],
      }),
    ),
    ...(
      [
        ['record', t.partTimeRecordId],
        ['created_record', t.createdRecordId],
      ] as const
    ).map(([key, column]) =>
      foreignKey({
        name: `org_adjustment_part_time_${key}_fk`,
        columns: [t.tenantId, t.employeeId, column],
        foreignColumns: [employmentRecords.tenantId, employmentRecords.employeeId, employmentRecords.id],
      }),
    ),
    ...(
      [
        ['department_item', t.departmentItemId, orgAdjustmentOrgItems],
        ['position_item', t.positionItemId, orgAdjustmentPositionItems],
        ['generated_by', t.generatedByItemId, orgAdjustmentOrgItems],
      ] as const
    ).map(([key, column, target]) =>
      foreignKey({
        name: `org_adjustment_part_time_${key}_fk`,
        columns: [t.tenantId, t.adjustmentId, column],
        foreignColumns: [target.tenantId, target.adjustmentId, target.id],
      }),
    ),
    check('org_adjustment_part_time_seq_positive', sql`${t.seq} > 0`),
    check('org_adjustment_part_time_operation', sql`${t.operation} IN (1, 2, 3)`),
    check(
      'org_adjustment_part_time_baseline',
      sql`CASE WHEN ${t.operation} = 1 THEN ${t.partTimeRecordId} IS NULL AND ${t.baseRecordRevision} IS NULL
        ELSE ${t.partTimeRecordId} IS NOT NULL AND COALESCE(${t.baseRecordRevision}, 0) > 0 END`,
    ),
    check(
      'org_adjustment_part_time_originals',
      sql`${t.operation} <> 1 OR num_nonnulls(${t.baseDepartmentId}, ${t.basePositionId}, ${t.baseEndDate}) = 0`,
    ),
    check(
      'org_adjustment_part_time_department_ref',
      sql`num_nonnulls(${t.departmentId}, ${t.departmentItemId}) = CASE WHEN ${t.operation} = 2 THEN 0 ELSE 1 END`,
    ),
    check('org_adjustment_part_time_position_ref', sql`num_nonnulls(${t.positionId}, ${t.positionItemId}) <= 1`),
    check(
      'org_adjustment_part_time_end_only',
      sql`${t.operation} <> 2 OR num_nonnulls(${t.positionId}, ${t.positionItemId}, ${t.createdRecordId}) = 0`,
    ),
    check('org_adjustment_part_time_phase', sql`${t.execPhase} IN (0, 2)`),
    check('org_adjustment_part_time_result', sql`${t.executionResult} IN (1, 2)`),
  ],
);
