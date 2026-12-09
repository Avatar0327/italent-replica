/**
 * 按租户恢复的导入与隔离校验（DEC-061；AGENTS.md §10「恢复」「幂等」「审计」；R1-T17，PR #60 第二轮 P2-1 / 4 / 5 / 9）。
 *
 * - 导入只进隔离环境：目标库必须**完全没有租户**；备份里只能有一个租户、每一行的 tenant_id 都属于它——这些都在
 *   任何写入之前校验（P2-1）。导入、序列推进、隔离校验、平台审计与命令台账在**同一事务**提交（P2-9）。
 * - 运行身份：迁移角色（表属主），非超级用户、不带 BYPASSRLS，受 FORCE RLS 约束（命令行在启动时检查，见
 *   apps/api/src/ops/platform-cli.ts 与 docs/06_部署/01_部署运行手册.md）。行级校验不依赖这一点，超级用户下同样拒绝。
 * - 导入期间暂时卸下外键与业务触发器（版本链、只追加等护栏针对业务写入，不是原样搬回已校验的历史），导入后原样加回
 *   外键——加回即对全部已导入行重新校验引用完整性。
 * - 同一命令 ID 重试：每个阶段在隔离库的平台命令台账登记（键 = 命令 ID + 阶段），同键同内容重放首次结果，
 *   同键异内容 409；结果未知时按原命令 ID 重试即可查回（P2-9）。
 */
import { createHash } from 'node:crypto';
import { eq, type SQL, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { IdempotencyConflictError, type PlatformCommandMeta, reviveEntityTimestamps } from './platform-command.js';
import { platformCommandLedger } from './schema/index.js';
import {
  assertSupportedFormat,
  BackupIntegrityError,
  backupTableHashes,
  type BackupRow,
  backupChecksum,
  foreignKeys,
  ident,
  type JsonNulls,
  allJsonColumns,
  bindBackupScope,
  jsonColumns,
  migrationVersion,
  PLATFORM_HASH_KEYS,
  pinUtc,
  platformAuditIn,
  platformRowsWithNulls,
  readTableWithNulls,
  rowsOf,
  setTenant,
  tableHash,
  type TenantBackup,
  tenantTables,
  textArray,
} from './tenant-backup.js';
import type { Tx } from './tenant-context.js';

const INSERT_BATCH = 500;

const COMMAND_ID = /^[A-Za-z0-9:_-]{1,100}$/;

/** 命令 ID 与平台命令同一规则（1～100 位字母数字与 : _ -），不合法直接拒绝，绝不截断（PR #60 P2-N5）。 */
export function assertCommandId(meta: PlatformCommandMeta): void {
  if (!COMMAND_ID.test(meta.commandId)) throw new TypeError('恢复命令必须携带合法的 commandId（1～100 位）');
}

/**
 * 恢复各阶段在隔离库命令台账中的键：阶段名 + 命令 ID 的 SHA-256，定长、不截断，同一命令 ID 的导入、校验、
 * 开放互不覆盖（PR #60 P2-N5：此前整体截断到 100 位，长命令 ID 会丢掉阶段后缀）。
 */
export function phaseKey(meta: PlatformCommandMeta, phase: 'import' | 'verify' | 'open'): string {
  assertCommandId(meta);
  return `restore-${phase}:${createHash('sha256').update(meta.commandId).digest('hex')}`;
}

const hashOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * 在调用方事务内查命令台账：同键同内容 → 首次结果；同键异内容 → IdempotencyConflictError；没有 → undefined。
 * 结果按台账原样返回（JSON），不重新执行。
 */
export async function ledgerReplay<T>(tx: Tx, key: string, request: unknown): Promise<T | undefined> {
  // 恢复各阶段（导入、校验、开放及事务外查台账）都以查台账开头：门禁放在这里，重放回执之前先过（第 7 轮 P2-3）
  await bindBackupScope(tx);
  const [entry] = await tx.select().from(platformCommandLedger).where(eq(platformCommandLedger.commandId, key));
  if (!entry) return undefined;
  if (entry.requestHash !== hashOf(request)) throw new IdempotencyConflictError(key);
  return reviveEntityTimestamps(entry.response) as T;
}

export async function ledgerRecord(tx: Tx, key: string, request: unknown, response: unknown): Promise<void> {
  await tx.insert(platformCommandLedger).values({ commandId: key, requestHash: hashOf(request), response });
}

/** 单独开事务查台账（各阶段开工前先查，已完成的阶段直接返回）。 */
export async function findLedger<T>(db: Db, key: string, request: unknown): Promise<T | undefined> {
  return db.transaction((tx) => ledgerReplay<T>(tx, key, request));
}

/** 在途事件 / 通知的状态列：恢复不补发消息（AGENTS.md §10「恢复」），pending 一律改记 unknown，由人工核对。 */
const MESSAGE_TABLE = /(_outbox|_outbox_attempts|_delivery_attempts|_notifications)$/;

function withoutPendingMessages(table: string, rows: BackupRow[]): { rows: BackupRow[]; changed: number } {
  if (!MESSAGE_TABLE.test(table)) return { rows, changed: 0 };
  let changed = 0;
  const out = rows.map((row) => {
    for (const column of ['state', 'status'] as const) {
      if (row[column] === 'pending') {
        changed++;
        return { ...row, [column]: 'unknown' };
      }
    }
    return row;
  });
  return { rows: out, changed };
}

/**
 * 分批导入。jsonb_populate_recordset 会把 json / jsonb 列里的 JSON null 变成 SQL NULL（NOT NULL 列还会整体失败，
 * DEC-1174②），所以这一批里有 JSON null 记录时，改为逐列取值、对记录在案的单元格写回 JSON null；没有记录的批保持原语句。
 * suffix 接在语句末尾（ON CONFLICT 等）。
 */
export async function insertRows(
  tx: Tx,
  table: string,
  rows: readonly BackupRow[],
  nulls: JsonNulls = {},
  suffix: SQL = sql``,
) {
  for (let i = 0; i < rows.length; i += INSERT_BATCH) {
    const slice = rows.slice(i, i + INSERT_BATCH);
    const marked = slice.map((_, k) => nulls[String(i + k)] ?? []);
    if (marked.every((m) => m.length === 0)) {
      const batch = JSON.stringify(slice);
      await tx.execute(sql`
        INSERT INTO ${ident(table)}
        SELECT * FROM jsonb_populate_recordset(NULL::${ident(table)}, ${batch}::jsonb) ${suffix}`);
    } else {
      await insertWithJsonNulls(tx, table, slice, marked, suffix);
    }
  }
}

async function insertWithJsonNulls(
  tx: Tx,
  table: string,
  rows: readonly BackupRow[],
  marked: readonly string[][],
  suffix: SQL,
) {
  const columns = rowsOf<{ name: string }>(
    await tx.execute(sql`
      SELECT a.attname::text AS name FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ${table} AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`),
  ).map((c) => c.name);
  const jsonTypes = new Map((await jsonColumns(tx, table)).map((c) => [c.name, c.type]));
  const value = (name: string) => {
    const type = jsonTypes.get(name);
    return type
      ? sql`CASE WHEN jsonb_exists(e.v->'n', ${name}::text) THEN 'null'::${sql.raw(type)} ELSE rec.${ident(name)} END`
      : sql`rec.${ident(name)}`;
  };
  const items = JSON.stringify(rows.map((r, k) => ({ r, n: marked[k] })));
  await tx.execute(sql`
    INSERT INTO ${ident(table)} (${sql.join(
      columns.map((c) => ident(c)),
      sql`, `,
    )})
    SELECT ${sql.join(columns.map(value), sql`, `)}
      FROM jsonb_array_elements(${items}::jsonb) WITH ORDINALITY AS e(v, ord),
           LATERAL jsonb_populate_record(NULL::${ident(table)}, e.v->'r') AS rec
     ORDER BY e.ord ${suffix}`);
}

/**
 * 写入前的全部校验（P2-1）：格式、迁移版本（必须与目标库完全一致）、校验和、目标库没有任何租户、
 * 备份里只有这一个租户、每一行的 tenant_id 都属于它、表都存在。任何一项不过即拒绝，目标库不发生任何写入。
 */
async function assertImportable(tx: Tx, backup: TenantBackup, names: readonly string[]) {
  const { manifest } = backup;
  assertSupportedFormat(backup);
  const target = await migrationVersion(tx);
  if (target.count !== manifest.migration.count || target.lastHash !== manifest.migration.lastHash) {
    throw new BackupIntegrityError(
      'MIGRATION_VERSION_MISMATCH',
      `备份的迁移版本（${manifest.migration.count}）与目标库（${target.count}）不一致，须先把隔离环境迁移到同一版本`,
    );
  }
  if (backupChecksum(backup) !== manifest.checksum) {
    throw new BackupIntegrityError('CHECKSUM_MISMATCH', '备份内容与校验和不符');
  }
  const [occupied] = rowsOf(await tx.execute(sql`SELECT 1 FROM tenants LIMIT 1`));
  if (occupied) throw new BackupIntegrityError('TARGET_NOT_EMPTY', '恢复只导入到空的隔离环境，目标库已有租户');
  const tenantId = manifest.tenantId;
  const tenantsInBackup = backup.platform.tenants;
  if (tenantsInBackup.length !== 1 || tenantsInBackup[0]!.id !== tenantId) {
    throw new BackupIntegrityError('FOREIGN_ROW', '备份必须恰好包含清单所指的一个租户');
  }
  for (const [table, rows] of Object.entries(backup.tables)) {
    if (!names.includes(table)) throw new BackupIntegrityError('FORMAT_UNSUPPORTED', `目标库没有表 ${table}`);
    if (rows.length !== (manifest.rowCounts[table] ?? -1)) {
      throw new BackupIntegrityError('COUNT_MISMATCH', `${table} 的行数与清单不一致`);
    }
    if (rows.some((row) => row.tenant_id !== tenantId)) {
      throw new BackupIntegrityError('FOREIGN_ROW', `${table} 含有其他租户的行`);
    }
  }
  // 按表内容哈希：行数与租户都对得上时，再逐表核内容（备份文件里有人改了行并重算整体校验和，也逃不过）。
  // 应有的表集 = 目标库（迁移版本与备份一致）的全部租户表 + 三张平台级表；缺表、多表一并算不一致
  const wanted: string[] = [...names, ...PLATFORM_HASH_KEYS];
  const claimed = manifest.tableHashes ?? {};
  const actual = backupTableHashes(backup);
  const drifted = [...new Set([...wanted, ...Object.keys(claimed), ...Object.keys(actual)])].filter(
    (table) => !wanted.includes(table) || claimed[table] === undefined || claimed[table] !== actual[table],
  );
  if (drifted.length > 0) {
    throw new BackupIntegrityError('TABLE_HASH_MISMATCH', `备份内容与清单里的表哈希不一致：${drifted.join('、')}`);
  }
}

/**
 * P2-4：显式导入 identity / serial 列后，把对应序列推进到已导入的最大值之后，恢复后新增的行排在历史之后
 * （如 employment_state_events.event_seq，同日任职排序依赖它）。逐列排查 public 下所有带序列的列。
 */
export async function advanceSequences(tx: Tx): Promise<number> {
  const columns = rowsOf<{ table: string; column: string; seq: string }>(
    await tx.execute(sql`
      SELECT c.relname AS "table", a.attname AS "column",
             pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) AS "seq"
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
         AND pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) IS NOT NULL`),
  );
  let advanced = 0;
  for (const { table, column, seq } of columns) {
    const [row] = rowsOf<{ max: string | null }>(
      await tx.execute(sql`SELECT max(${ident(column)})::text AS max FROM ${ident(table)}`),
    );
    if (row?.max === null || row?.max === undefined) continue;
    // pg_sequences.last_value 为空表示从未取号；取已导入最大值与已取号的较大者，下一个号即其后一位
    await tx.execute(sql`SELECT setval(${seq}::regclass, GREATEST(${row.max}::bigint,
      COALESCE((SELECT last_value FROM pg_sequences s
        WHERE format('%I.%I', s.schemaname, s.sequencename)::regclass = ${seq}::regclass), 0)), true)`);
    advanced++;
  }
  return advanced;
}

export interface ImportReport {
  readonly tenantId: string;
  readonly rowCounts: Record<string, number>;
  /** 恢复时由 pending 改记为 unknown 的在途事件 / 通知条数（不补发）。 */
  readonly unknownEvents: number;
  readonly isolation: IsolationReport;
}

/**
 * 把备份导入隔离环境：租户状态一律置为 restoring（除平台方外拒绝访问，DEC-061）。导入、序列推进、隔离校验、
 * 平台审计与命令台账同一事务提交，任何一步失败即整体回滚、隔离环境保持为空。
 */
export async function importTenantBackup(
  db: Db,
  backup: TenantBackup,
  meta: PlatformCommandMeta,
): Promise<ImportReport> {
  const tenantId = backup.manifest.tenantId;
  const key = phaseKey(meta, 'import');
  const request = { tenantId, checksum: backup.manifest.checksum };
  return db.transaction(async (tx) => {
    const replay = await ledgerReplay<ImportReport>(tx, key, request);
    if (replay) return replay;
    const names = await tenantTables(tx);
    await assertImportable(tx, backup, names);
    await setTenant(tx, tenantId);
    const { rowCounts, unknownEvents, written, platform } = await writeRows(tx, backup, names);
    await verifyWrittenTables(tx, tenantId, written, platform);
    await advanceSequences(tx);
    const isolation = await isolationIn(tx, tenantId, backup, true);
    if (!isolation.ok)
      throw new BackupIntegrityError('FOREIGN_ROW', `导入后隔离校验未通过：${JSON.stringify(isolation)}`);
    const report: ImportReport = { tenantId, rowCounts, unknownEvents, isolation };
    await platformAuditIn(
      tx,
      meta,
      'tenant.restore.import',
      tenantId,
      {
        dataAsOf: backup.manifest.takenAt,
        checksum: backup.manifest.checksum,
        unknownEvents,
        // 导入报告随审计保存：校验失败后以新命令重新校验时据此沿用这次导入（不重复导入，P2-N4）
        report,
      },
      { actorInTarget: false },
    );
    await ledgerRecord(tx, key, request, report);
    return report;
  });
}

async function writeRows(tx: Tx, backup: TenantBackup, names: readonly string[]) {
  const nulls = backup.jsonNulls ?? {};
  const fks = await foreignKeys(tx, names);
  for (const fk of fks) await tx.execute(sql`ALTER TABLE ${ident(fk.table)} DROP CONSTRAINT ${ident(fk.name)}`);
  for (const table of names) await tx.execute(sql`ALTER TABLE ${ident(table)} DISABLE TRIGGER USER`);

  const restoring = backup.platform.tenants.map((t) => ({
    ...t,
    status: 'restoring',
    revision: Number(t.revision) + 1,
  }));
  const platform = {
    users: backup.platform.users,
    system_settings: backup.platform.systemSettings,
    tenants: restoring,
  };
  await insertRows(tx, 'users', platform.users, nulls['platform.users'], sql`ON CONFLICT (id) DO NOTHING`);
  // P2-5：隔离库的系统预置一律按备份时点的值写回（含目标库迁移带来的默认值）
  await insertRows(
    tx,
    'system_settings',
    platform.system_settings,
    nulls['platform.system_settings'],
    sql`ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, description = EXCLUDED.description,
      overridable = EXCLUDED.overridable, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at`,
  );
  await insertRows(tx, 'tenants', platform.tenants, nulls['platform.tenants']);

  let unknownEvents = 0;
  const rowCounts: Record<string, number> = {};
  // 平台表与租户表走同一套：按“实际写入的行”算期望哈希，写后回读用同一个比较
  const written: Record<string, string> = {};
  for (const [table, rows] of Object.entries(platform))
    written[`platform.${table}`] = tableHash(rows, nulls[`platform.${table}`]);
  for (const table of names) {
    const { rows, changed } = withoutPendingMessages(table, backup.tables[table] ?? []);
    unknownEvents += changed;
    await insertRows(tx, table, rows, nulls[table]);
    rowCounts[table] = rows.length;
    // 期望哈希按“实际写入的行”算：pending 改记 unknown 的表与清单哈希本就不同，其余表与清单一致（写入前已核）
    written[table] = tableHash(rows, nulls[table]);
  }

  for (const table of names) await tx.execute(sql`ALTER TABLE ${ident(table)} ENABLE TRIGGER USER`);
  // 原样加回外键：ADD CONSTRAINT 会对全部已导入行重新校验引用完整性，引用缺失即整笔回滚
  for (const fk of fks) {
    await tx.execute(sql`ALTER TABLE ${ident(fk.table)} ADD CONSTRAINT ${ident(fk.name)} ${sql.raw(fk.definition)}`);
  }
  return { rowCounts, unknownEvents, written, platform };
}

/**
 * 写入后从库里读回每张表（租户表，加上平台级的 users / system_settings / tenants 里本次备份涉及的行），
 * 按同一规范化序列化算内容哈希，与实际写入的内容比对（只比行数发现不了值被改写，如 JSON null 变 SQL NULL；
 * ON CONFLICT 跳过的同 ID 账号也在此暴露）。不一致的表名全部列出；调用方事务内执行，抛错即整笔回滚。
 */
async function verifyWrittenTables(
  tx: Tx,
  tenantId: string,
  expected: Record<string, string>,
  platform: Record<string, BackupRow[]>,
) {
  await pinUtc(tx);
  const drifted: string[] = [];
  const jsonByTable = await allJsonColumns(tx);
  for (const [key, hash] of Object.entries(expected)) {
    const table = key.replace('platform.', '');
    const column = table === 'system_settings' ? 'key' : 'id';
    const read = key.startsWith('platform.')
      ? await platformRowsWithNulls(
          tx,
          table as 'users',
          column,
          platform[table]!.map((r) => String(r[column])),
        )
      : await readTableWithNulls(tx, table, tenantId, jsonByTable.get(table) ?? []);
    if (tableHash(read.rows, read.nulls) !== hash) drifted.push(table);
  }
  if (drifted.length > 0) {
    throw new BackupIntegrityError('TABLE_HASH_MISMATCH', `导入后表内容与备份不一致：${drifted.join('、')}`);
  }
}

export interface IsolationReport {
  readonly ok: boolean;
  /** 不属于该租户的行数（任何租户表）。 */
  readonly foreignRows: number;
  /** 隔离环境中的租户数（应为 1）。 */
  readonly tenants: number;
  /** 不在备份引用清单内的全局账号数（只在导入时比对）。 */
  readonly foreignUsers: number;
  /** 行数与备份清单不一致的表（只在导入事务内比对；对账之后行数本就会变化）。 */
  readonly countMismatches: string[];
}

class Rollback extends Error {
  constructor(readonly report: IsolationReport) {
    super('rollback');
  }
}

/**
 * 隔离校验：只有该租户的数据（无跨租户数据）。为了看见“不属于该租户”的行，在保存点内临时对表属主取消 FORCE RLS，
 * 读完回滚到保存点（不改动任何结构或数据）。compareCounts：与备份清单逐表比对行数（只在导入事务内）。
 */
export async function isolationIn(
  tx: Tx,
  tenantId: string,
  backup: TenantBackup,
  compareCounts: boolean,
): Promise<IsolationReport> {
  try {
    await tx.transaction(async (sp) => {
      const names = await tenantTables(sp);
      let foreignRows = 0;
      const countMismatches: string[] = [];
      for (const table of names) {
        await sp.execute(sql`ALTER TABLE ${ident(table)} NO FORCE ROW LEVEL SECURITY`);
        const [row] = rowsOf<{ foreign: number; own: number }>(
          await sp.execute(sql`
            SELECT count(*) FILTER (WHERE tenant_id IS DISTINCT FROM ${tenantId}::uuid)::int AS "foreign",
                   count(*) FILTER (WHERE tenant_id = ${tenantId}::uuid)::int AS "own"
              FROM ${ident(table)}`),
        );
        foreignRows += row!.foreign;
        if (compareCounts && row!.own !== (backup.manifest.rowCounts[table] ?? 0)) countMismatches.push(table);
      }
      // 账号只在导入时比对：对账会按现网补入被授权数据引用的账号（如开通时的平台运营），不属于跨租户数据
      const accounts = compareCounts ? textArray(backup.platform.users.map((x) => String(x.id))) : null;
      const foreignUsers = accounts
        ? sql`(SELECT count(*)::int FROM users u WHERE NOT (u.id::text = ANY(${accounts})))`
        : sql`0`;
      const [counts] = rowsOf<{ tenants: number; users: number }>(
        await sp.execute(sql`SELECT (SELECT count(*)::int FROM tenants) AS tenants, ${foreignUsers} AS users`),
      );
      const report: IsolationReport = {
        ok: foreignRows === 0 && counts!.tenants === 1 && counts!.users === 0 && countMismatches.length === 0,
        foreignRows,
        tenants: counts!.tenants,
        foreignUsers: counts!.users,
        countMismatches,
      };
      throw new Rollback(report);
    });
  } catch (error) {
    if (error instanceof Rollback) return error.report;
    throw error;
  }
  throw new Error('隔离校验未产出结果');
}

/**
 * 已导入、仍处于恢复隔离中的同一份备份（按校验和认定）的导入报告；没有则 undefined。
 * 供“校验失败 → 修复（如补齐附件）→ 以新命令 ID 重新校验”使用：不重复导入，也不放宽已开放租户（P2-N4）。
 */
export async function priorImport(db: Db, backup: TenantBackup): Promise<ImportReport | undefined> {
  const tenantId = backup.manifest.tenantId;
  return db.transaction(async (tx) => {
    const [tenant] = rowsOf<{ status: string }>(
      await tx.execute(sql`SELECT status FROM tenants WHERE id = ${tenantId}::uuid`),
    );
    if (tenant?.status !== 'restoring') return undefined;
    const [row] = rowsOf<{ report: ImportReport | null }>(
      await tx.execute(sql`SELECT after->'report' AS report FROM platform_audit_events
        WHERE subject_tenant_id = ${tenantId}::uuid AND action = 'tenant.restore.import'
          AND after->>'checksum' = ${backup.manifest.checksum}
        ORDER BY occurred_at DESC, id DESC LIMIT 1`),
    );
    return row?.report ?? undefined;
  });
}
