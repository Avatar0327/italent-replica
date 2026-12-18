import { adminRegions } from './admin-regions.js';
import { employmentForms } from './employment-forms.js';
import { employmentTypes } from './employment-types.js';
/**
 * 任职业务的不可变快照与独立日期投影（R1-T05；07 §1–3、15 §1–2）。
 * 草稿、审批事件和生效记录分开保存；当前状态按租户业务日期从投影派生。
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
  numeric,
  pgSequence,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
  type PgTableExtraConfigValue,
} from 'drizzle-orm/pg-core';
import {
  jobGradeObjects,
  jobLevelObjects,
  jobPositionObjects,
  jobPostObjects,
  jobProfessionalLineObjects,
  jobSequenceObjects,
} from './job.js';
import { orgObjects } from './org.js';
import { tenants, users } from './tenancy.js';
import { daterange } from './types.js';

type CustomValues = Record<string, string | number | boolean | null>;
const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`gen_random_uuid()`);
const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id);
const utc = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const day = (name: string) => date(name, { mode: 'string' });
const customFields = () => jsonb('custom_fields').$type<CustomValues>().notNull().default({});

interface TargetColumns {
  readonly tenantId: AnyPgColumn;
  readonly id: AnyPgColumn;
}

function reference(name: string, tenant: AnyPgColumn, targetId: AnyPgColumn, target: TargetColumns) {
  return foreignKey({ name, columns: [tenant, targetId], foreignColumns: [target.tenantId, target.id] });
}

export const employmentEmployees = pgTable(
  'employment_employees',
  {
    id: id(),
    tenantId: tenantId(),
    // F-493 S1：工号可空（NULL 在唯一索引里互不相等）；全空白仍由 CHECK 拒绝
    code: text('code'),
    name: text('name').notNull(),
    revision: integer('revision').notNull().default(1),
    createdAt: utc(),
  },
  (t) => [
    unique('employment_employees_tenant_id').on(t.tenantId, t.id),
    uniqueIndex('employment_employees_tenant_code').on(t.tenantId, sql`lower(${t.code})`),
    index('employment_employees_tenant_created').on(t.tenantId, t.createdAt, t.id),
    check('employment_employees_revision_positive', sql`${t.revision} > 0`),
    check('employment_employees_code_nonempty', sql`btrim(${t.code}) <> ''`),
    check('employment_employees_name_nonempty', sql`btrim(${t.name}) <> ''`),
  ],
);

export const employmentCycles = pgTable(
  'employment_cycles',
  {
    id: id(),
    tenantId: tenantId(),
    employeeId: uuid('employee_id').notNull(),
    entryDate: day('entry_date').notNull(),
    entryType: text('entry_type').notNull(),
    employType: text('employ_type').notNull(),
    // DEC-797：实习转正开新周期时，原实习开始日单独保存在周期上（周期内各版本共用，不覆盖）。
    traineeStartDate: day('trainee_start_date'),
    createdAt: utc(),
  },
  (t) => [
    unique('employment_cycles_tenant_id').on(t.tenantId, t.id),
    unique('employment_cycles_employee_id').on(t.tenantId, t.employeeId, t.id),
    unique('employment_cycles_employee_entry').on(t.tenantId, t.employeeId, t.id, t.entryDate),
    reference('employment_cycles_employee_fk', t.tenantId, t.employeeId, employmentEmployees),
    index('employment_cycles_employee_date').on(t.tenantId, t.employeeId, t.entryDate, t.id),
    check(
      'employment_cycles_entry_type',
      sql`${t.entryType} IN ('hire', 'rehire', 'retire_rehire', 'intern_regularization')`,
    ),
    check(
      'employment_cycles_trainee_start',
      // 快照与 0201 迁移里该表达式是单行（IS NULL OR 后一个空格）；换行会让 db:generate 多出一条重建约束的迁移（F-497）。
      // 用 sql.join 拼接，既满足 120 字符行宽，又不在表达式里引入换行。
      sql.join(
        [
          sql`${t.traineeStartDate} IS NULL OR `,
          sql`(${t.entryType} = 'intern_regularization' AND ${t.traineeStartDate} <= ${t.entryDate})`,
        ],
        sql``,
      ),
    ),
    check('employment_cycles_employ_type', sql`${t.employType} IN ('internal', 'intern', 'external')`),
    check('employment_cycles_entry_finite', sql`isfinite(${t.entryDate})`),
  ],
);

export const employmentBusinessObjects = pgTable(
  'employment_business_objects',
  {
    id: id(),
    tenantId: tenantId(),
    employeeId: uuid('employee_id').notNull(),
    revision: integer('revision').notNull().default(1),
    createdAt: utc(),
  },
  (t) => [
    unique('employment_business_objects_tenant_id').on(t.tenantId, t.id),
    unique('employment_business_objects_employee_id').on(t.tenantId, t.employeeId, t.id),
    reference('employment_business_objects_employee_fk', t.tenantId, t.employeeId, employmentEmployees),
    index('employment_business_objects_employee_created').on(t.tenantId, t.employeeId, t.createdAt, t.id),
    check('employment_business_objects_revision_positive', sql`${t.revision} > 0`),
  ],
);

/** 预置字段显式存列；仅自定义字段值和服务端表单元数据使用 JSON。 */
function presetFields() {
  return {
    departmentId: uuid('department_id'),
    positionId: uuid('position_id'),
    postId: uuid('post_id'),
    levelId: uuid('level_id'),
    gradeId: uuid('grade_id'),
    place: text('place'),
    placeRegionCode: text('place_region_code'),
    placeRegionLevel: smallint('place_region_level').notNull().default(1),
    directManagerId: uuid('direct_manager_id'),
    dottedManagerId: uuid('dotted_manager_id'),
    employmentType: uuid('employment_type'),
    employType: text('employ_type'),
    employmentSource: text('employment_source'),
    workYearCompanyBefore: numeric('work_year_company_before', { mode: 'number' }).notNull().default(0),
    employmentForm: text('employment_form'),
    sequenceId: uuid('sequence_id'),
    professionalLineId: uuid('professional_line_id'),
    isKeyPerson: boolean('is_key_person'),
    dimension1: text('dimension1'),
    dimension2: text('dimension2'),
    dimension3: text('dimension3'),
    dimension4: text('dimension4'),
    dimension5: text('dimension5'),
    jobNumber: text('job_number'),
    remarks: text('remarks'),
    isDepartmentHead: boolean('is_department_head'),
    isStoreManager: boolean('is_store_manager'),
    addedSubordinateIds: uuid('added_subordinate_ids').array(),
  };
}

interface PresetColumns {
  readonly workYearCompanyBefore: AnyPgColumn;
  readonly employmentForm: AnyPgColumn;
  readonly employmentType: AnyPgColumn;
  readonly placeRegionCode: AnyPgColumn;
  readonly placeRegionLevel: AnyPgColumn;
  readonly tenantId: AnyPgColumn;
  readonly departmentId: AnyPgColumn;
  readonly positionId: AnyPgColumn;
  readonly postId: AnyPgColumn;
  readonly levelId: AnyPgColumn;
  readonly gradeId: AnyPgColumn;
  readonly directManagerId: AnyPgColumn;
  readonly dottedManagerId: AnyPgColumn;
  readonly sequenceId: AnyPgColumn;
  readonly professionalLineId: AnyPgColumn;
  readonly employType: AnyPgColumn;
  readonly customFields: AnyPgColumn;
}

function presetRules(name: string, t: PresetColumns): PgTableExtraConfigValue[] {
  return [
    // F-605 §2：辅助列固定省级，组合外键保留业务字段 NULL。
    check(`${name}_place_region_level`, sql`${t.placeRegionLevel} = 1`),
    foreignKey({
      name: `${name}_place_region_fk`,
      columns: [t.placeRegionCode, t.placeRegionLevel],
      foreignColumns: [adminRegions.code, adminRegions.level],
    }),
    foreignKey({
      name: `${name}_form_fk`,
      columns: [t.tenantId, t.employmentForm],
      foreignColumns: [employmentForms.tenantId, employmentForms.code],
    }),
    reference(`${name}_type_fk`, t.tenantId, t.employmentType, employmentTypes),
    reference(`${name}_department_fk`, t.tenantId, t.departmentId, orgObjects),
    reference(`${name}_position_fk`, t.tenantId, t.positionId, jobPositionObjects),
    reference(`${name}_post_fk`, t.tenantId, t.postId, jobPostObjects),
    reference(`${name}_level_fk`, t.tenantId, t.levelId, jobLevelObjects),
    reference(`${name}_grade_fk`, t.tenantId, t.gradeId, jobGradeObjects),
    reference(`${name}_direct_manager_fk`, t.tenantId, t.directManagerId, employmentEmployees),
    reference(`${name}_dotted_manager_fk`, t.tenantId, t.dottedManagerId, employmentEmployees),
    reference(`${name}_sequence_fk`, t.tenantId, t.sequenceId, jobSequenceObjects),
    reference(`${name}_professional_line_fk`, t.tenantId, t.professionalLineId, jobProfessionalLineObjects),
    check(
      `${name}_seniority_correction`,
      sql`${t.workYearCompanyBefore} >= 0
      AND ${t.workYearCompanyBefore} <= 90071992547409.9
      AND ${t.workYearCompanyBefore} = trunc(${t.workYearCompanyBefore}, 2)`,
    ),
    check(`${name}_employ_type`, sql`${t.employType} IN ('internal', 'intern', 'external')`),
    check(`${name}_custom_object`, sql`jsonb_typeof(${t.customFields}) = 'object'`),
  ];
}

/**
 * 人员状态 / 入职状态（F-022，15 §9）：随任职版本存储，表示该版本的目标状态。只能经业务流转写入：
 * 未显式给出时由插入触发器按版本链继承（快照继承记录当前值，其余继承上一版本或时间轴前一条，迁移 0062）。
 */
function statusColumns() {
  return {
    employeeStatus: smallint('employee_status').notNull(),
    entryStatus: smallint('entry_status'),
  };
}

function statusRules(name: string, t: { employeeStatus: AnyPgColumn; entryStatus: AnyPgColumn }) {
  return [
    check(`${name}_employee_status`, sql`${t.employeeStatus} IN (1, 2, 3, 4, 5, 6, 8, 12)`),
    check(`${name}_entry_status`, sql`${t.entryStatus} IN (0, 1, 2)`),
  ];
}

/** part_time：兼职记录的底层业务（R2-T05 §1.1 / §1.3），只出现在数据库与兼职模块，不加进应用层 BusinessKind。 */
function kindRule(name: string, kind: AnyPgColumn) {
  return check(
    name,
    sql`${kind} IN ('hire', 'rehire', 'retire_rehire', 'regularization', 'transfer',
      'org_adjustment', 'leave', 'retirement', 'intern_regularization', 'part_time')`,
  );
}

/**
 * “变动类型”（原站与业务类型、异动类型并列的分类，W-416）。职位变更同步直线经理写入“职位调整”（F-006）；
 * 实习转正写入“实习转正”（BE-6a，R2f B41 / 31 Q-M0-122 ④）；结束实习写入“实习结束”（BE-6b，R2d B41）。
 * 审批路径的组织调整写入“组织调整”（R2-T08 DEC-526①）；直接改组织路径仍为空（DEC-137）。
 * 职责转交菜单转交下属写入“数据调整”（`30` DT-R7 / AC-DT-04，R2-T09a）。
 * 其余业务与存量记录没有原站依据，保持空值，不回填。
 */
const CHANGE_TYPES = sql.raw(
  ['position_adjustment', 'intern_regularization', 'intern_end', 'org_adjustment', 'data_adjustment']
    .map((type) => `'${type}'`)
    .join(', '),
);

function changeTypeRule(name: string, changeType: AnyPgColumn) {
  return check(name, sql`${changeType} IN (${CHANGE_TYPES})`);
}

export const employmentOriginSeq = pgSequence('employment_origin_seq');

const propagationKinds = ['forward-update', 'status-propagate'] as const;
const propagationTriggers = [
  'record-edit',
  'materialize',
  'import',
  'rehire-seniority',
  'late-execution',
  'regularization',
  'entry-completion',
  'probation-adjustment',
] as const;

export const employmentPropagationCommands = pgTable(
  'employment_propagation_commands',
  {
    tenantId: tenantId(),
    id: id(),
    seq: bigint('seq', { mode: 'bigint' })
      .notNull()
      .default(sql`nextval('employment_origin_seq')`),
    employeeId: uuid('employee_id').notNull(),
    kind: text('kind', { enum: propagationKinds }).notNull(),
    trigger: text('trigger', { enum: propagationTriggers }).notNull(),
    sourceBusinessId: uuid('source_business_id').notNull(),
    sourceVersionNo: integer('source_version_no').notNull(),
    sourceRecordId: uuid('source_record_id'),
    sourcePointDate: day('source_point_date').notNull(),
    sourcePointOrder: integer('source_point_order').notNull(),
    untilDate: day('until_date'),
    untilOrder: integer('until_order'),
    changes: jsonb('changes').$type<readonly { field: string; before: unknown; after: unknown }[]>().notNull(),
    config: jsonb('config').$type<readonly string[]>().notNull(),
    targetCount: integer('target_count').notNull(),
    commandId: text('command_id'),
    actorUserId: uuid('actor_user_id').notNull(),
    createdAt: utc(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: 'employment_propagation_commands_business_fk',
      columns: [table.tenantId, table.employeeId, table.sourceBusinessId],
      foreignColumns: [
        employmentBusinessObjects.tenantId,
        employmentBusinessObjects.employeeId,
        employmentBusinessObjects.id,
      ],
    }),
    foreignKey({
      name: 'employment_propagation_commands_version_fk',
      columns: [table.tenantId, table.sourceBusinessId, table.sourceVersionNo],
      foreignColumns: [
        employmentPayloadVersions.tenantId,
        employmentPayloadVersions.businessId,
        employmentPayloadVersions.versionNo,
      ],
    }),
    foreignKey({
      name: 'employment_propagation_commands_record_fk',
      columns: [table.tenantId, table.employeeId, table.sourceRecordId],
      foreignColumns: [employmentRecords.tenantId, employmentRecords.employeeId, employmentRecords.id],
    }),
    check(
      'employment_propagation_commands_kind_check',
      sql`${table.kind} IN (${sql.raw(propagationKinds.map((kind) => `'${kind}'`).join(', '))})`,
    ),
    check(
      'employment_propagation_commands_trigger_check',
      sql`${table.trigger} IN (${sql.raw(propagationTriggers.map((trigger) => `'${trigger}'`).join(', '))})`,
    ),
    check('employment_propagation_commands_target_count_check', sql`${table.targetCount} >= 0`),
    check(
      'employment_propagation_commands_until_check',
      sql`(${table.untilDate} IS NULL) = (${table.untilOrder} IS NULL)`,
    ),
    index('employment_propagation_commands_employee_seq').on(table.tenantId, table.employeeId, table.seq),
  ],
);

export const employmentFieldOrigins = pgTable(
  'employment_field_origins',
  {
    tenantId: tenantId(),
    id: id(),
    seq: bigint('seq', { mode: 'bigint' })
      .notNull()
      .default(sql`nextval('employment_origin_seq')`),
    employeeId: uuid('employee_id').notNull(),
    businessId: uuid('business_id').notNull(),
    payloadVersionId: uuid('payload_version_id').notNull(),
    recordId: uuid('record_id'),
    fieldCode: text('field_code').notNull(),
    originKind: text('origin_kind').notNull(),
    value: jsonb('value'),
    sourceBusinessId: uuid('source_business_id'),
    sourceVersionNo: integer('source_version_no'),
    sourceRecordId: uuid('source_record_id'),
    matchBefore: jsonb('match_before'),
    derivationRule: text('derivation_rule'),
    referenceId: uuid('reference_id'),
    refSeq: bigint('ref_seq', { mode: 'bigint' }),
    reason: text('reason'),
    commandId: text('command_id'),
    actorUserId: uuid('actor_user_id').notNull(),
    createdAt: utc(),
  },
  (t): PgTableExtraConfigValue[] => [
    foreignKey({
      name: 'employment_field_origins_payload_fk',
      columns: [t.tenantId, t.employeeId, t.businessId, t.payloadVersionId],
      foreignColumns: [
        employmentPayloadVersions.tenantId,
        employmentPayloadVersions.employeeId,
        employmentPayloadVersions.businessId,
        employmentPayloadVersions.id,
      ],
    }),
    check(
      'employment_field_origins_kind_check',
      sql`${t.originKind} IN ('inherit','deferred','resolved','none','copy','employee-input','hr-input',
        'system-input','approval-edit','hr-record','forward-update','derive','derive-edit','sequence-sync',
        'status-propagate','retain','fallback','restore')`,
    ),
    index('employment_field_origins_business_field').on(t.tenantId, t.businessId, t.fieldCode, t.seq.desc()),
    index('employment_field_origins_source').on(t.tenantId, t.employeeId, t.sourceBusinessId),
    // 限制每次折叠的索引扫描：最新策略、覆盖或判定可能远早于字段最近一次写入。
    index('employment_field_origins_kind_head').on(t.tenantId, t.businessId, t.fieldCode, t.originKind, t.seq.desc()),
    index('employment_field_origins_decision_head')
      .on(t.tenantId, t.businessId, t.fieldCode, t.refSeq, t.seq.desc())
      .where(sql`${t.originKind} IN ('fallback','restore')`),
    index('employment_field_origins_anchor')
      .on(t.tenantId, t.businessId, t.fieldCode, t.derivationRule, t.referenceId, t.seq.desc())
      .where(sql`${t.derivationRule} IS NOT NULL`),
  ],
);

export const employmentPayloadVersions = pgTable(
  'employment_payload_versions',
  {
    id: id(),
    tenantId: tenantId(),
    employeeId: uuid('employee_id').notNull(),
    businessId: uuid('business_id').notNull(),
    versionNo: integer('version_no').notNull(),
    previousVersionId: uuid('previous_version_id'),
    commandId: text('command_id'),
    triggerBusinessId: uuid('trigger_business_id'),
    isRecordSnapshot: boolean('is_record_snapshot').notNull().default(false),
    kind: text('kind').notNull(),
    changeType: text('change_type'),
    mode: text('mode').notNull(),
    effectiveDate: day('effective_date').notNull(),
    /**
     * 人工计划生效日（F-140 约束 2）：只有人工写日期的版本取本版本的生效日，系统派生版本（迟到顺延、向后更新、
     * 序列同步、状态传播）一律沿用上一版本的值；effective_date 是实际写入日。由插入触发器维护（迁移 0130）。
     */
    plannedEffectiveDate: day('planned_effective_date').notNull(),
    /** F-140：专用人工重定位快照；系统派生不得继承。 */
    manualPlan: boolean('manual_plan').notNull().default(false),
    lastWorkDate: day('last_work_date'),
    formId: text('form_id').notNull(),
    selectedStaffId: uuid('selected_staff_id'),
    sourceRecordId: uuid('source_record_id'),
    sourceStaffId: uuid('source_staff_id'),
    /** F255A：兼职机构保存时固化；主职不使用。 */
    institutionId: uuid('institution_id'),
    ...presetFields(),
    ...statusColumns(),
    customFields: customFields(),
    deferredFieldCodes: text('deferred_field_codes')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    explicitFieldCodes: text('explicit_field_codes')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    formSnapshot: jsonb('form_snapshot').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: utc(),
  },
  (t): PgTableExtraConfigValue[] => [
    reference('employment_payload_versions_institution_fk', t.tenantId, t.institutionId, orgObjects),
    unique('employment_payload_versions_tenant_id').on(t.tenantId, t.id),
    unique('employment_payload_versions_employee_id').on(t.tenantId, t.employeeId, t.id),
    unique('employment_payload_versions_business_id').on(t.tenantId, t.employeeId, t.businessId, t.id),
    unique('employment_payload_versions_business_version').on(t.tenantId, t.businessId, t.versionNo),
    index('employment_payload_versions_cycle_date').on(
      t.tenantId,
      t.employeeId,
      t.selectedStaffId,
      t.effectiveDate,
      t.businessId,
      t.versionNo,
    ),
    index('employment_payload_versions_snapshot_position')
      .on(t.tenantId, t.positionId, t.businessId, t.versionNo)
      .where(sql`${t.isRecordSnapshot}`),
    index('employment_payload_versions_latest_snapshot')
      .on(t.tenantId, t.businessId, t.versionNo.desc())
      .where(sql`${t.isRecordSnapshot}`),
    foreignKey({
      name: 'employment_payload_versions_business_fk',
      columns: [t.tenantId, t.employeeId, t.businessId],
      foreignColumns: [
        employmentBusinessObjects.tenantId,
        employmentBusinessObjects.employeeId,
        employmentBusinessObjects.id,
      ],
    }),
    foreignKey({
      name: 'employment_payload_versions_previous_fk',
      columns: [t.tenantId, t.employeeId, t.businessId, t.previousVersionId],
      foreignColumns: [t.tenantId, t.employeeId, t.businessId, t.id],
    }),
    foreignKey({
      name: 'employment_payload_versions_trigger_business_fk',
      columns: [t.tenantId, t.employeeId, t.triggerBusinessId],
      foreignColumns: [
        employmentBusinessObjects.tenantId,
        employmentBusinessObjects.employeeId,
        employmentBusinessObjects.id,
      ],
    }),
    foreignKey({
      name: 'employment_payload_versions_selected_cycle_fk',
      columns: [t.tenantId, t.employeeId, t.selectedStaffId],
      foreignColumns: [employmentCycles.tenantId, employmentCycles.employeeId, employmentCycles.id],
    }),
    foreignKey({
      name: 'employment_payload_versions_source_fk',
      columns: [t.tenantId, t.employeeId, t.sourceRecordId, t.sourceStaffId],
      foreignColumns: [
        employmentRecords.tenantId,
        employmentRecords.employeeId,
        employmentRecords.id,
        employmentRecords.staffId,
      ],
    }),
    ...presetRules('employment_payload_versions', t),
    ...statusRules('employment_payload_versions', t),
    kindRule('employment_payload_versions_kind', t.kind),
    changeTypeRule('employment_payload_versions_change_type', t.changeType),
    check('employment_payload_versions_version_positive', sql`${t.versionNo} > 0`),
    check('employment_payload_versions_previous_not_self', sql`${t.previousVersionId} <> ${t.id}`),
    check('employment_payload_versions_command_pair', sql`(${t.commandId} IS NULL) = (${t.triggerBusinessId} IS NULL)`),
    check('employment_payload_versions_snapshot_command', sql`NOT ${t.isRecordSnapshot} OR ${t.commandId} IS NOT NULL`),
    check('employment_payload_versions_command_nonempty', sql`${t.commandId} IS NULL OR btrim(${t.commandId}) <> ''`),
    check('employment_payload_versions_mode', sql`${t.mode} IN ('direct', 'application')`),
    check('employment_payload_versions_form_nonempty', sql`btrim(${t.formId}) <> ''`),
    check('employment_payload_versions_source_pair', sql`(${t.sourceRecordId} IS NULL) = (${t.sourceStaffId} IS NULL)`),
    check('employment_payload_versions_form_object', sql`jsonb_typeof(${t.formSnapshot}) = 'object'`),
    check('employment_payload_versions_date_finite', sql`isfinite(${t.effectiveDate})`),
  ],
);

const EMPLOYMENT_STATES =
  "'draft', 'in_review', 'approved', 'rejected', 'disapproved', 'voided', 'effective', 'deleted'";

export const employmentStateEvents = pgTable(
  'employment_state_events',
  {
    id: id(),
    tenantId: tenantId(),
    employeeId: uuid('employee_id').notNull(),
    businessId: uuid('business_id').notNull(),
    payloadVersionId: uuid('payload_version_id').notNull(),
    state: text('state').notNull(),
    eventNo: integer('event_no').notNull(),
    commandId: text('command_id').notNull(),
    createdAt: utc(),
    // 操作先后（DEC-108）：数据库在持员工行锁写入状态事件时分配，同员工内严格递增；created_at 取请求时钟，
    // 同一毫秒或锁等待时不能代表先后。申请的操作时点 = 最近一次提交，直接业务 = 保存（见 timeline.ts）。
    // BY DEFAULT 以便按租户恢复（DEC-061）原样写回
    eventSeq: bigint('event_seq', { mode: 'number' }).generatedByDefaultAsIdentity(),
  },
  (t) => [
    unique('employment_state_events_tenant_id').on(t.tenantId, t.id),
    unique('employment_state_events_business_number').on(t.tenantId, t.businessId, t.eventNo),
    foreignKey({
      name: 'employment_state_events_payload_fk',
      columns: [t.tenantId, t.employeeId, t.businessId, t.payloadVersionId],
      foreignColumns: [
        employmentPayloadVersions.tenantId,
        employmentPayloadVersions.employeeId,
        employmentPayloadVersions.businessId,
        employmentPayloadVersions.id,
      ],
    }),
    // R1-T08：定时任务只扫描审批通过的申请（再判断是否仍是最新状态），避免逐租户全表扫描
    index('employment_state_events_approved')
      .on(t.tenantId, t.businessId, t.eventNo)
      .where(sql`${t.state} = 'approved'`),
    check('employment_state_events_number_positive', sql`${t.eventNo} > 0`),
    // disapproved：审批沿「不同意」流转到结束（DEC-144），申请办结、不生效，不能再提交（F-003 第二轮）。
    // voided：HR 撤销未审批完成的申请后置“作废”，不生成任职，之后只能删除（R1-T11，AC-TRF-07 / W-224）。
    check('employment_state_events_state', sql`${t.state} IN (${sql.raw(EMPLOYMENT_STATES)})`),
    check('employment_state_events_command_nonempty', sql`btrim(${t.commandId}) <> ''`),
  ],
);

export const employmentRecords = pgTable(
  'employment_records',
  {
    id: id(),
    tenantId: tenantId(),
    employeeId: uuid('employee_id').notNull(),
    payloadVersionId: uuid('payload_version_id').notNull(),
    staffId: uuid('staff_id').notNull(),
    entryDate: day('entry_date').notNull(),
    kind: text('kind').notNull(),
    changeType: text('change_type'),
    startDate: day('start_date').notNull(),
    lastWorkDate: day('last_work_date'),
    serviceType: text('service_type').notNull().default('primary'),
    isInserted: boolean('is_inserted').notNull().default(false),
    inheritanceSourceId: uuid('inheritance_source_id'),
    /** F255A：兼职机构保存时固化；主职不使用。 */
    institutionId: uuid('institution_id'),
    ...presetFields(),
    ...statusColumns(),
    employType: text('employ_type').notNull(),
    customFields: customFields(),
    createdAt: utc(),
  },
  (t): PgTableExtraConfigValue[] => [
    reference('employment_records_institution_fk', t.tenantId, t.institutionId, orgObjects),
    unique('employment_records_tenant_id').on(t.tenantId, t.id),
    unique('employment_records_employee_id').on(t.tenantId, t.employeeId, t.id),
    unique('employment_records_employee_staff').on(t.tenantId, t.employeeId, t.id, t.staffId),
    unique('employment_records_employee_start_id').on(t.tenantId, t.employeeId, t.id, t.startDate),
    index('employment_records_position_start').on(t.tenantId, t.positionId, t.startDate, t.employeeId),
    foreignKey({
      name: 'employment_records_payload_fk',
      columns: [t.tenantId, t.employeeId, t.id, t.payloadVersionId],
      foreignColumns: [
        employmentPayloadVersions.tenantId,
        employmentPayloadVersions.employeeId,
        employmentPayloadVersions.businessId,
        employmentPayloadVersions.id,
      ],
    }),
    foreignKey({
      name: 'employment_records_cycle_fk',
      columns: [t.tenantId, t.employeeId, t.staffId, t.entryDate],
      foreignColumns: [
        employmentCycles.tenantId,
        employmentCycles.employeeId,
        employmentCycles.id,
        employmentCycles.entryDate,
      ],
    }),
    foreignKey({
      name: 'employment_records_inheritance_source_fk',
      columns: [t.tenantId, t.employeeId, t.inheritanceSourceId],
      foreignColumns: [t.tenantId, t.employeeId, t.id],
    }),
    ...presetRules('employment_records', t),
    ...statusRules('employment_records', t),
    kindRule('employment_records_kind', t.kind),
    changeTypeRule('employment_records_change_type', t.changeType),
    // R2-T05 §1.1：任职类型白名单（原站 ServiceType 主职 / 兼职 / 借调 / 外派，Q-M0-121①），兼职记录的业务类型固定为
    // part_time、主职记录不能是 part_time。时间轴只承载主职（触发器 employment_timeline_primary_only，迁移手写部分）。
    check(
      'employment_records_service_type',
      sql`${t.serviceType} IN ('primary', 'part_time', 'secondment', 'expatriate')`,
    ),
    check('employment_records_service_kind', sql`(${t.serviceType} = 'primary') = (${t.kind} <> 'part_time')`),
    check('employment_records_start_valid', sql`isfinite(${t.startDate}) AND ${t.startDate} >= ${t.entryDate}`),
    check('employment_records_source_not_self', sql`${t.inheritanceSourceId} <> ${t.id}`),
  ],
);

function recordReference(name: string, tenant: AnyPgColumn, employee: AnyPgColumn, record: AnyPgColumn) {
  return foreignKey({
    name,
    columns: [tenant, employee, record],
    foreignColumns: [employmentRecords.tenantId, employmentRecords.employeeId, employmentRecords.id],
  });
}

export const employmentRecordTombstones = pgTable(
  'employment_record_tombstones',
  {
    id: id(),
    tenantId: tenantId(),
    employeeId: uuid('employee_id').notNull(),
    recordId: uuid('record_id').notNull(),
    commandId: text('command_id').notNull(),
    /**
     * DEC-991：删除时记录仍在时间轴上则记它在轴上的生效日，否则为空（已被摘下、或离职作废时先摘后删）。
     * 字段来源“是否已落地”据此判断删除前是否已实际生效；旧墓碑不回填（DEC-402）。
     */
    timelineStartDate: day('timeline_start_date'),
    createdAt: utc(),
  },
  (t) => [
    unique('employment_record_tombstones_tenant_id').on(t.tenantId, t.id),
    unique('employment_record_tombstones_record').on(t.tenantId, t.recordId),
    recordReference('employment_record_tombstones_record_fk', t.tenantId, t.employeeId, t.recordId),
  ],
);

/**
 * 可重排的日期元数据；EXCLUDE 与延迟连续覆盖检查由配套 SQL 迁移提供。
 * sort_order 是同一员工同一生效日内的操作先后（DEC-108），同日后操作的排在后面；
 * 同日被覆盖的记录区间为空，当天当前任职即最后一次操作。
 */
export const employmentTimeline = pgTable(
  'employment_timeline',
  {
    tenantId: tenantId(),
    employeeId: uuid('employee_id').notNull(),
    recordId: uuid('record_id').notNull(),
    staffId: uuid('staff_id').notNull(),
    sortOrder: integer('sort_order').notNull().default(1),
    startDate: day('start_date').notNull(),
    validDuring: daterange('valid_during').notNull(),
    createdAt: utc(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.recordId] }),
    foreignKey({
      name: 'employment_timeline_record_fk',
      columns: [t.tenantId, t.employeeId, t.recordId, t.staffId],
      foreignColumns: [
        employmentRecords.tenantId,
        employmentRecords.employeeId,
        employmentRecords.id,
        employmentRecords.staffId,
      ],
    }),
    unique('employment_timeline_day_order').on(t.tenantId, t.employeeId, t.startDate, t.sortOrder),
    check(
      'employment_timeline_lower_matches',
      sql`isempty(${t.validDuring}) OR (NOT lower_inf(${t.validDuring})
        AND lower(${t.validDuring}) = ${t.startDate})`,
    ),
    check('employment_timeline_sort_order', sql`${t.sortOrder} >= 0`),
  ],
);

/**
 * F-648 第 8 轮（DEC-1143②）：直线经理关系的生效区间（派生表，迁移 0261 的触发器维护，业务代码只读）。
 * 每条时间轴上非空的任职一行：direct_manager_id 是该任职当前生效的直线经理（最新一版记录快照，没有快照取任职记录本身），
 * [start_date, until_date) 是该任职在时间轴上的有效区间（无上界为 infinity）；没有直线经理的任职不建行。
 * 负责人身份判定按 until_date > asOf 取候选，已改挂给别人或已结束的任职不进候选；候选仍回时间轴、任职与快照核对。
 */
export const employmentManagerSpans = pgTable(
  'employment_manager_spans',
  {
    tenantId: tenantId(),
    recordId: uuid('record_id').notNull(),
    directManagerId: uuid('direct_manager_id').notNull(),
    startDate: day('start_date').notNull(),
    untilDate: day('until_date').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.recordId] }),
    foreignKey({
      name: 'employment_manager_spans_timeline_fk',
      columns: [t.tenantId, t.recordId],
      foreignColumns: [employmentTimeline.tenantId, employmentTimeline.recordId],
    }).onDelete('cascade'),
    index('employment_manager_spans_manager').on(t.tenantId, t.directManagerId, t.untilDate),
    check('employment_manager_spans_dates', sql`${t.untilDate} > ${t.startDate}`),
  ],
);

export const employmentOutbox = pgTable(
  'employment_outbox',
  {
    id: id(),
    tenantId: tenantId(),
    employeeId: uuid('employee_id'),
    businessId: uuid('business_id'),
    objectType: text('object_type').notNull(),
    objectId: uuid('object_id').notNull(),
    eventType: text('event_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    state: text('state').notNull().default('pending'),
    commandId: text('command_id').notNull(),
    payloadVersionId: uuid('payload_version_id'),
    createdAt: utc(),
  },
  (t) => [
    unique('employment_outbox_tenant_id').on(t.tenantId, t.id),
    unique('employment_outbox_command_event').on(t.tenantId, t.commandId, t.eventType, t.objectId, t.payloadVersionId),
    reference('employment_outbox_employee_fk', t.tenantId, t.employeeId, employmentEmployees),
    reference('employment_outbox_business_fk', t.tenantId, t.businessId, employmentBusinessObjects),
    foreignKey({
      name: 'employment_outbox_employee_business_fk',
      columns: [t.tenantId, t.employeeId, t.businessId],
      foreignColumns: [
        employmentBusinessObjects.tenantId,
        employmentBusinessObjects.employeeId,
        employmentBusinessObjects.id,
      ],
    }),
    index('employment_outbox_tenant_created').on(t.tenantId, t.createdAt, t.id),
    index('employment_outbox_employee_created').on(t.tenantId, t.employeeId, t.createdAt),
    index('employment_outbox_business_created').on(t.tenantId, t.businessId, t.createdAt),
    // 兼职联动待执行事件（R2-T05 §4.8，PT-7）：定时生效逐租户扫描开始日已到的未办结联动，锁规划按员工取其下属，都只走这个小索引
    index('employment_outbox_part_time_linkage_pending')
      .on(t.tenantId, t.employeeId, t.businessId)
      .where(sql`${t.eventType} = 'employment.part_time.linkage.pending'`),
    check('employment_outbox_object_nonempty', sql`btrim(${t.objectType}) <> ''`),
    check('employment_outbox_event_nonempty', sql`btrim(${t.eventType}) <> ''`),
    check('employment_outbox_payload_object', sql`jsonb_typeof(${t.payload}) = 'object'`),
    check('employment_outbox_state', sql`${t.state} IN ('pending', 'sent', 'failed', 'unknown')`),
  ],
);

export const employmentOutboxAttempts = pgTable(
  'employment_outbox_attempts',
  {
    id: id(),
    tenantId: tenantId(),
    outboxId: uuid('outbox_id').notNull(),
    attemptNo: integer('attempt_no').notNull(),
    state: text('state').notNull().default('pending'),
    errorReason: text('error_reason'),
    createdAt: utc(),
  },
  (t) => [
    unique('employment_outbox_attempts_tenant_id').on(t.tenantId, t.id),
    unique('employment_outbox_attempts_number').on(t.tenantId, t.outboxId, t.attemptNo),
    foreignKey({
      name: 'employment_outbox_attempts_outbox_fk',
      columns: [t.tenantId, t.outboxId],
      foreignColumns: [employmentOutbox.tenantId, employmentOutbox.id],
    }),
    index('employment_outbox_attempts_pending').on(t.tenantId, t.state, t.createdAt),
    check('employment_outbox_attempts_number_positive', sql`${t.attemptNo} > 0`),
    check('employment_outbox_attempts_state', sql`${t.state} IN ('pending', 'sent', 'failed', 'unknown')`),
  ],
);

export const employmentCustomFieldObjects = pgTable(
  'employment_custom_field_objects',
  {
    id: id(),
    tenantId: tenantId(),
    revision: integer('revision').notNull().default(1),
    objectType: text('object_type').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    valueType: text('value_type').notNull(),
    options: jsonb('options')
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: utc(),
  },
  (t) => [
    unique('employment_custom_field_objects_tenant_id').on(t.tenantId, t.id),
    unique('employment_custom_field_objects_tenant_code').on(t.tenantId, t.code),
    index('employment_custom_field_objects_tenant_type').on(t.tenantId, t.objectType, t.id),
    check('employment_custom_field_objects_revision_positive', sql`${t.revision} > 0`),
    check(
      'employment_custom_field_objects_object_type',
      sql`${t.objectType} IN ('employment', 'contract', 'organization', 'personnel')`,
    ),
    check(
      'employment_custom_field_objects_value_type',
      sql`${t.valueType} IN ('text', 'integer', 'decimal', 'boolean', 'date', 'select')`,
    ),
    check('employment_custom_field_options_array', sql`jsonb_typeof(${t.options}) = 'array'`),
    check(
      'employment_custom_field_select_options',
      sql`(${t.valueType} = 'select') = (jsonb_array_length(${t.options}) > 0)`,
    ),
    check('employment_custom_field_objects_code_nonempty', sql`btrim(${t.code}) <> ''`),
    check('employment_custom_field_objects_name_nonempty', sql`btrim(${t.name}) <> ''`),
  ],
);

export const employmentCustomFieldInheritanceVersions = pgTable(
  'employment_custom_field_inheritance_versions',
  {
    id: id(),
    tenantId: tenantId(),
    fieldId: uuid('field_id').notNull(),
    versionNo: integer('version_no').notNull(),
    previousVersionId: uuid('previous_version_id'),
    inherit: boolean('inherit').notNull().default(true),
    createdAt: utc(),
  },
  (t) => [
    unique('employment_custom_field_inheritance_versions_tenant_id').on(t.tenantId, t.id),
    unique('employment_custom_field_inheritance_versions_field_id').on(t.tenantId, t.fieldId, t.id),
    unique('employment_custom_field_inheritance_versions_number').on(t.tenantId, t.fieldId, t.versionNo),
    reference(
      'employment_custom_field_inheritance_versions_field_fk',
      t.tenantId,
      t.fieldId,
      employmentCustomFieldObjects,
    ),
    foreignKey({
      name: 'employment_custom_field_inheritance_versions_previous_fk',
      columns: [t.tenantId, t.fieldId, t.previousVersionId],
      foreignColumns: [t.tenantId, t.fieldId, t.id],
    }),
    check('employment_custom_field_inheritance_versions_positive', sql`${t.versionNo} > 0`),
    check('employment_custom_field_inheritance_versions_not_self', sql`${t.previousVersionId} <> ${t.id}`),
  ],
);

export const employmentSettings = pgTable(
  'employment_settings',
  {
    tenantId: tenantId().primaryKey(),
    revision: integer('revision').notNull().default(0),
    createdAt: utc(),
  },
  (t) => [check('employment_settings_revision_nonnegative', sql`${t.revision} >= 0`)],
);

export const employmentSettingVersions = pgTable(
  'employment_setting_versions',
  {
    id: id(),
    tenantId: tenantId(),
    versionNo: integer('version_no').notNull(),
    previousVersionId: uuid('previous_version_id'),
    allowDirectTransfer: boolean('allow_direct_transfer').notNull().default(true),
    createdAt: utc(),
  },
  (t) => [
    unique('employment_setting_versions_tenant_id').on(t.tenantId, t.id),
    unique('employment_setting_versions_number').on(t.tenantId, t.versionNo),
    foreignKey({
      name: 'employment_setting_versions_settings_fk',
      columns: [t.tenantId],
      foreignColumns: [employmentSettings.tenantId],
    }),
    foreignKey({
      name: 'employment_setting_versions_previous_fk',
      columns: [t.tenantId, t.previousVersionId],
      foreignColumns: [t.tenantId, t.id],
    }),
    check('employment_setting_versions_positive', sql`${t.versionNo} > 0`),
    check('employment_setting_versions_not_self', sql`${t.previousVersionId} <> ${t.id}`),
  ],
);

/**
 * 定时生效尝试（R1-T08；DEC-052 失败分支、DEC-112 挂起）：只追加，一条记一次生效尝试的结果。
 * 申请单仍停在「审批通过」（DEC-125），本表不替代状态事件：failed 次数 = outcome='failed' 的条数，
 * 生效失败待办 = 仍为审批通过且最近一次尝试为 failed；suspended 记“因前序业务失败挂起”及挂在哪一条之后。
 */
export const employmentActivationAttempts = pgTable(
  'employment_activation_attempts',
  {
    id: id(),
    tenantId: tenantId(),
    employeeId: uuid('employee_id').notNull(),
    businessId: uuid('business_id').notNull(),
    attemptNo: integer('attempt_no').notNull(),
    outcome: text('outcome').notNull(),
    reason: text('reason'),
    detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
    blockedByBusinessId: uuid('blocked_by_business_id'),
    // 尝试当天的租户业务日（DEC-056）；created_at 是 UTC 瞬时
    businessDate: day('business_date').notNull(),
    trigger: text('trigger').notNull(),
    // 定时任务为空（系统），HR 重试为操作人
    actorUserId: uuid('actor_user_id').references(() => users.id),
    commandId: text('command_id').notNull(),
    createdAt: utc(),
  },
  (t) => [
    unique('employment_activation_attempts_tenant_id').on(t.tenantId, t.id),
    unique('employment_activation_attempts_number').on(t.tenantId, t.businessId, t.attemptNo),
    foreignKey({
      name: 'employment_activation_attempts_business_fk',
      columns: [t.tenantId, t.employeeId, t.businessId],
      foreignColumns: [
        employmentBusinessObjects.tenantId,
        employmentBusinessObjects.employeeId,
        employmentBusinessObjects.id,
      ],
    }),
    foreignKey({
      name: 'employment_activation_attempts_blocked_by_fk',
      columns: [t.tenantId, t.employeeId, t.blockedByBusinessId],
      foreignColumns: [
        employmentBusinessObjects.tenantId,
        employmentBusinessObjects.employeeId,
        employmentBusinessObjects.id,
      ],
    }),
    index('employment_activation_attempts_employee').on(t.tenantId, t.employeeId, t.businessId),
    check('employment_activation_attempts_number_positive', sql`${t.attemptNo} > 0`),
    check(
      'employment_activation_attempts_outcome',
      sql`${t.outcome} IN ('effective', 'failed', 'suspended', 'replanned')`,
    ),
    check(
      'employment_activation_attempts_reason',
      sql`(${t.outcome} = 'effective') = (${t.reason} IS NULL)
        AND (${t.outcome} = 'suspended') = (${t.blockedByBusinessId} IS NOT NULL)`,
    ),
    check(
      'employment_activation_attempts_trigger',
      sql`${t.trigger} IN ('scheduler', 'retry', 'approval', 'retirement_change')`,
    ),
    check('employment_activation_attempts_detail_object', sql`jsonb_typeof(${t.detail}) = 'object'`),
    check('employment_activation_attempts_command_nonempty', sql`btrim(${t.commandId}) <> ''`),
  ],
);

/** DEC-796：自动重聘累计只保存写入前版本指针；值仍从不可变任职版本链读取。 */
export const employmentRehireSenioritySnapshots = pgTable(
  'employment_rehire_seniority_snapshots',
  {
    tenantId: tenantId(),
    employeeId: uuid('employee_id').notNull(),
    businessId: uuid('business_id').notNull(),
    snapshotVersionId: uuid('snapshot_version_id').notNull(),
    createdAt: utc(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.businessId] }),
    foreignKey({
      name: 'employment_rehire_seniority_snapshot_fk',
      columns: [t.tenantId, t.employeeId, t.businessId, t.snapshotVersionId],
      foreignColumns: [
        employmentPayloadVersions.tenantId,
        employmentPayloadVersions.employeeId,
        employmentPayloadVersions.businessId,
        employmentPayloadVersions.id,
      ],
    }),
  ],
);
