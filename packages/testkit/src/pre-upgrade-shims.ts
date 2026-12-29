import { type ShimTransaction, withPreApprovalSources } from './pre-approval-sources.js';
import { type DbHandle, sql } from '@italent/db';

/**
 * 升级类测试（createTestDb 的 migrateBefore）的升级前兼容垫片：升级前夹具用**当前代码**（API、台账）写数据，
 * 而当前代码已经依赖更新迁移才加的列或表，旧结构就会报 column / relation does not exist。真实升级先跑完全部迁移再启动新代码
 * （docs/06_部署 §迁移），不存在这个窗口，所以这是测试夹具的问题，不改迁移、不改业务代码。
 *
 * 做法（单一入口，各升级测试文件不各写一份）：
 * - 升级前阶段：对登记表里“库里还没有”的列临时 ADD COLUMN（可空，类型与正式迁移一致）；
 * - 第一次 `handle.migrate()` 之前先把自己加的列 DROP 掉，再由正式迁移用不带 IF NOT EXISTS 的 ADD COLUMN 加回；
 * - 库里已有的列（migrateBefore 切在它的迁移之后）不动，也不会被删。
 * - 缺失的登记表临时建最小列结构，保留租户隔离及 SELECT / INSERT 权限；首次 migrate 前 DROP，再由正式迁移建回。
 * - 仅撤除本句柄添加的对象；临时表中的夹具数据不进入正式迁移，已有正式表及其数据不动。
 * 新依赖集中登记在这里；测试核对登记对应真实迁移，升级后结构与完整迁移一致。
 */
export interface PreUpgradeShim {
  readonly table: string;
  readonly column: string;
  /** 与正式迁移一致的列类型（升级前垫片只补可空列）。 */
  readonly type: string;
  /** 加这一列的迁移标签（不含编号前缀以外的部分）；只用于测试核对与说明。 */
  readonly migration: string;
}

export const PRE_UPGRADE_SHIMS: readonly PreUpgradeShim[] = [
  { table: 'command_ledger', column: 'actor_user_id', type: 'uuid', migration: 'command_ledger_actor' },
  { table: 'command_ledger', column: 'command_type', type: 'text', migration: 'command_ledger_actor' },
  { table: 'audit_command_failures', column: 'http_status', type: 'integer', migration: 'command_failure_http_status' },
  {
    table: 'audit_command_failures',
    column: 'confirmed_rollback',
    type: 'boolean',
    migration: 'f537_confirmed_rollback',
  },
  {
    table: 'approval_process_nodes',
    column: 'empty_approver_policy',
    type: 'text',
    migration: 'f316_handover_empty_approver',
  },
  // F-140：升级前垫片列为空，计划日函数取回退值（记录 / 载荷生效日）；正式迁移 0130 回填并加触发器。
  {
    table: 'employment_payload_versions',
    column: 'planned_effective_date',
    type: 'date',
    migration: 'employment_planned_effective_date',
  },
  // F-255：当前离职夹具查询兼职最新快照，旧库也需临时具备该查询读取的机构列。
  { table: 'employment_payload_versions', column: 'institution_id', type: 'uuid', migration: 'gray_firestar' },
  // F-261 叠在 F-140b 上：当前任职写入与离职读取已依赖人工计划、替代来源两列。
  { table: 'employment_payload_versions', column: 'manual_plan', type: 'boolean', migration: 'ancient_nitro' },
  { table: 'exit_requests', column: 'supersedes_business_id', type: 'uuid', migration: 'ancient_nitro' },
  // BE-13c：当前审批发起代码会写审批类别与业务日期（规格 35 B51）。
  { table: 'approval_instances', column: 'approval_category', type: 'text', migration: 'be13c_approval_category' },
  { table: 'approval_instances', column: 'business_date', type: 'date', migration: 'be13c_approval_category' },
  // F-432（DEC-793）：当前任职写入会写司龄校正值（载荷版本与任职记录两处）。
  {
    table: 'employment_payload_versions',
    column: 'work_year_company_before',
    type: 'numeric',
    migration: 'f432_seniority_correction',
  },
  {
    table: 'employment_records',
    column: 'work_year_company_before',
    type: 'numeric',
    migration: 'f432_seniority_correction',
  },
  // F-605 P1：旧库夹具通过当前 API 追加任职时，业务列由 0245 在正式迁移中重新加入。
  {
    table: 'employment_payload_versions',
    column: 'place_region_code',
    type: 'text',
    migration: 'f605_employment_region',
  },
  { table: 'employment_records', column: 'place_region_code', type: 'text', migration: 'f605_employment_region' },
  {
    table: 'personnel_employee_versions',
    column: 'native_region_code',
    type: 'text',
    migration: 'f605_personnel_region',
  },
  // F-036 S5（DEC-991）：删除已生效业务时墓碑记下删除前在时间轴上的生效日。
  {
    table: 'employment_record_tombstones',
    column: 'timeline_start_date',
    type: 'date',
    migration: 'f036_tombstone_timeline_start',
  },
];

export interface PreUpgradeTableShim {
  readonly table: string;
  readonly migration: string;
  /** 最小结构只声明列名和正式类型，不提前模拟后续迁移的业务约束。 */
  readonly columns: readonly { readonly name: string; readonly type: string }[];
}

export const PRE_UPGRADE_TABLE_SHIMS: readonly PreUpgradeTableShim[] = [
  {
    table: 'employment_propagation_commands',
    migration: 'f036_propagation_commands',
    columns: [
      { name: 'tenant_id', type: 'uuid' },
      { name: 'id', type: 'uuid' },
      { name: 'seq', type: 'bigint' },
      { name: 'employee_id', type: 'uuid' },
      { name: 'kind', type: 'text' },
      { name: 'trigger', type: 'text' },
      { name: 'source_business_id', type: 'uuid' },
      { name: 'source_version_no', type: 'integer' },
      { name: 'source_record_id', type: 'uuid' },
      { name: 'source_point_date', type: 'date' },
      { name: 'source_point_order', type: 'integer' },
      { name: 'until_date', type: 'date' },
      { name: 'until_order', type: 'integer' },
      { name: 'changes', type: 'jsonb' },
      { name: 'config', type: 'jsonb' },
      { name: 'target_count', type: 'integer' },
      { name: 'command_id', type: 'text' },
      { name: 'actor_user_id', type: 'uuid' },
      { name: 'created_at', type: 'timestamp with time zone' },
    ],
  },
  // F-036：旧结构用当前 API 造任职载荷时，来源行临时进同样受租户隔离的垫片。
  {
    table: 'employment_field_origins',
    migration: 'f036_field_origins',
    columns: [
      { name: 'tenant_id', type: 'uuid' },
      { name: 'id', type: 'uuid' },
      { name: 'employee_id', type: 'uuid' },
      { name: 'business_id', type: 'uuid' },
      { name: 'payload_version_id', type: 'uuid' },
      { name: 'record_id', type: 'uuid' },
      { name: 'source_business_id', type: 'uuid' },
      { name: 'source_record_id', type: 'uuid' },
      { name: 'reference_id', type: 'uuid' },
      { name: 'actor_user_id', type: 'uuid' },
      { name: 'seq', type: 'bigint' },
      { name: 'ref_seq', type: 'bigint' },
      { name: 'field_code', type: 'text' },
      { name: 'origin_kind', type: 'text' },
      { name: 'derivation_rule', type: 'text' },
      { name: 'reason', type: 'text' },
      { name: 'command_id', type: 'text' },
      { name: 'value', type: 'jsonb' },
      { name: 'match_before', type: 'jsonb' },
      { name: 'source_version_no', type: 'integer' },
      { name: 'created_at', type: 'timestamp with time zone' },
    ],
  },
  {
    table: 'employment_probation_versions',
    migration: 'be3_probation',
    columns: [
      { name: 'id', type: 'uuid' },
      { name: 'tenant_id', type: 'uuid' },
      { name: 'employee_id', type: 'uuid' },
      { name: 'business_id', type: 'uuid' },
      { name: 'version_no', type: 'integer' },
      { name: 'previous_version_id', type: 'uuid' },
      { name: 'has_probation', type: 'boolean' },
      { name: 'start_date', type: 'date' },
      { name: 'months', type: 'smallint' },
      { name: 'expected_end_date', type: 'date' },
      { name: 'source', type: 'text' },
      { name: 'command_id', type: 'text' },
      { name: 'created_at', type: 'timestamp with time zone' },
    ],
  },
  // BE-11a：任职 / 组织 / 职位写入口都先查执行期间暂停行（R2-T08 §7.6），旧库夹具也需这张表。
  {
    table: 'org_adjustment_pauses',
    migration: 'be11a_org_adjustment_execution',
    columns: [
      { name: 'tenant_id', type: 'uuid' },
      { name: 'org_id', type: 'uuid' },
      { name: 'adjustment_id', type: 'uuid' },
    ],
  },
];

/**
 * 函数垫片：当前代码在租户写入口先调用 0262 才创建的取锁函数（B-01 S1a-2，设计 §5.5.3）；旧库临时放一个空实现，
 * 第一次 migrate 前撤掉，由正式迁移建回。只在库里没有同名函数时放，不覆盖正式函数。
 */
const LOCK_FUNCTION_SHIM = 'tenant_lock_account(uuid, boolean)';

async function lockFunctionMissing(handle: DbHandle): Promise<boolean> {
  const result = await handle.db.execute(sql`SELECT 1 AS present FROM pg_proc WHERE proname = 'tenant_lock_account'`);
  const rows = Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? []);
  return rows.length === 0;
}

const ident = (name: string) => sql.raw(`"${name.replaceAll('"', '""')}"`);

async function existingColumns(handle: DbHandle): Promise<Set<string>> {
  const result = await handle.db.execute(sql`
    SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'
  `);
  const rows = (Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])) as {
    table_name: string;
    column_name: string;
  }[];
  return new Set(rows.map((row) => `${row.table_name}.${row.column_name}`));
}

/** 补上缺的垫片对象，并让第一次 migrate 先撤掉它们；不改变已有正式对象。 */
export async function withPreUpgradeShims(handle: DbHandle, transaction: ShimTransaction): Promise<DbHandle> {
  handle = await withPreApprovalSources(handle, transaction);
  const present = await existingColumns(handle);
  const tables = new Set([...present].map((key) => key.split('.')[0]));
  const added = PRE_UPGRADE_SHIMS.filter((s) => tables.has(s.table) && !present.has(`${s.table}.${s.column}`));
  const addedTables = PRE_UPGRADE_TABLE_SHIMS.filter((s) => !tables.has(s.table));
  const lockShim = await lockFunctionMissing(handle);
  if (!added.length && !addedTables.length && !lockShim) return handle;
  const temporaryOriginSeq = addedTables.some((shim) => shim.table === 'employment_field_origins');
  await transaction(async (tx) => {
    if (temporaryOriginSeq) {
      await tx.execute(sql`CREATE SEQUENCE employment_origin_seq`);
      await tx.execute(sql`GRANT USAGE, SELECT ON SEQUENCE employment_origin_seq TO app_user`);
    }
    for (const s of addedTables) {
      const columns = s.columns.map((column) => sql`${ident(column.name)} ${sql.raw(column.type)}`);
      await tx.execute(sql`CREATE TABLE ${ident(s.table)} (${sql.join(columns, sql`, `)})`);
      await tx.execute(sql`SELECT enable_tenant_isolation(${s.table}::regclass)`);
      await tx.execute(sql`GRANT SELECT, INSERT ON ${ident(s.table)} TO app_user`);
    }
    if (temporaryOriginSeq)
      await tx.execute(
        sql`ALTER TABLE employment_field_origins ALTER COLUMN seq SET DEFAULT nextval('employment_origin_seq')`,
      );
    for (const s of added) {
      await tx.execute(sql`ALTER TABLE ${ident(s.table)} ADD COLUMN ${ident(s.column)} ${sql.raw(s.type)}`);
    }
    if (lockShim)
      await tx.execute(sql`CREATE FUNCTION auth_lock_accounts(uuid[]) RETURNS void LANGUAGE sql AS 'SELECT'`);
    if (lockShim)
      await tx.execute(sql`CREATE FUNCTION tenant_lock_account(p_user uuid, p_exclusive boolean DEFAULT false)
        RETURNS void LANGUAGE sql AS 'SELECT'`);
  });
  let pending = true;
  return {
    ...handle,
    async migrate(folder) {
      if (pending) {
        await transaction(async (tx) => {
          for (const s of added) {
            await tx.execute(sql`ALTER TABLE ${ident(s.table)} DROP COLUMN ${ident(s.column)}`);
          }
          for (const s of [...addedTables].reverse()) {
            await tx.execute(sql`DROP TABLE ${ident(s.table)}`);
          }
          if (temporaryOriginSeq) await tx.execute(sql`DROP SEQUENCE employment_origin_seq`);
          if (lockShim) await tx.execute(sql`DROP FUNCTION auth_lock_accounts(uuid[])`);
          if (lockShim) await tx.execute(sql.raw(`DROP FUNCTION ${LOCK_FUNCTION_SHIM}`));
        });
        pending = false;
      }
      return handle.migrate(folder);
    },
  };
}
