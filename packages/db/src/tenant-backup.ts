/**
 * 按租户的逻辑备份与恢复导入（DEC-061；AGENTS.md §10「恢复」；R1-T17）。恢复单元 =
 * 租户数据的一致快照（REPEATABLE READ 只读事务）+ 附件清单与哈希 + 代码 / 迁移版本，整体带校验和。
 *
 * 运行身份：与 db:migrate 相同的迁移角色（表属主）。读写一律先设 app.tenant_id——FORCE RLS 对表属主同样生效，
 * 租户隔离由数据库保证；每张表另带 tenant_id 条件，超级用户（绕过 RLS）下结果也不变。
 * 恢复只导入到隔离环境（新建并迁移到同一版本的空库）：导入期间暂时卸下外键与业务触发器（版本链、只追加等护栏
 * 针对的是业务写入，不是原样搬回已校验过的历史），导入完成后原样加回外键——加回即对全部行重新校验引用完整性。
 * 业务层的授权对账与开放访问见 apps/api/src/modules/platform/restore.ts。
 */
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { type SQL, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import type { PlatformCommandMeta } from './platform-command.js';
import { platformAuditEvents } from './schema/index.js';
import { isUuid, type Tx, withPlatform } from './tenant-context.js';

export type BackupRow = Record<string, unknown>;

export interface BackupAttachment {
  readonly id: string;
  readonly employeeId: string;
  readonly sha256: string;
  readonly byteSize: number;
  readonly status: string;
}

export interface MigrationVersion {
  /** 已执行的迁移条数。 */
  count: number;
  /** 最后一条迁移的哈希（drizzle 迁移台账）。 */
  lastHash: string;
}

/** 备份格式版本。2 = 带按表内容哈希与 JSON null 记录（DEC-1174②）；旧格式不做兼容（DEC-402），读到即报错。 */
export const BACKUP_FORMAT_VERSION = 2;

export interface BackupManifest {
  readonly format: 'italent-tenant-backup';
  readonly formatVersion: typeof BACKUP_FORMAT_VERSION;
  readonly tenantId: string;
  /** 快照时点（数据库事务时间，UTC）。恢复出的数据即这一时点的状态（RPO 由备份频率决定）。 */
  readonly takenAt: string;
  /** 产出备份的代码版本（部署时注入，如镜像标签 / 提交号）。 */
  readonly codeVersion: string;
  migration: MigrationVersion;
  readonly rowCounts: Record<string, number>;
  /** 每张租户表的内容哈希（行与 JSON null 记录的规范化序列化，与行顺序无关）；恢复时对写入前后的内容各核一遍。 */
  readonly tableHashes: Record<string, string>;
  readonly attachments: BackupAttachment[];
  /** tables、platform 与清单其余部分的 SHA-256（键排序后的 JSON）。 */
  checksum: string;
}

export interface TenantBackup {
  manifest: BackupManifest;
  /** 平台级表的行：租户本身、该租户引用到的全局账号、全部系统预置（租户依赖的有效值）。 */
  platform: { tenants: BackupRow[]; users: BackupRow[]; systemSettings: BackupRow[] };
  /** 每张带 tenant_id 的表中该租户的全部行（列名即数据库列名）。 */
  tables: Record<string, BackupRow[]>;
  /**
   * json / jsonb 列里值为 JSON null（而非 SQL NULL）的单元格：to_jsonb 把两者都写成 null，恢复时无从区分，
   * 所以单独记。键为表名（平台级表为 platform.<表名>）→ 行下标 → 列名；没有的表不出现。
   */
  jsonNulls: Record<string, JsonNulls>;
}

/** 行下标（字符串）→ 该行值为 JSON null 的 json / jsonb 列名。 */
export type JsonNulls = Record<string, string[]>;

export type BackupIntegrityReason =
  | 'TENANT_NOT_FOUND'
  | 'TARGET_NOT_EMPTY'
  | 'COUNT_MISMATCH'
  | 'TABLE_HASH_MISMATCH'
  | 'NATIVE_JSON_UNSUPPORTED'
  | 'FORMAT_UNSUPPORTED'
  | 'CHECKSUM_MISMATCH'
  | 'MIGRATION_VERSION_MISMATCH'
  | 'TENANT_EXISTS'
  | 'FOREIGN_ROW'
  | 'DECRYPT_FAILED'
  | 'RESTORE_NOT_VERIFIED';

/** 备份 / 恢复的完整性问题：一律拒绝继续，原因机器可读。 */
export class BackupIntegrityError extends Error {
  constructor(
    readonly reason: BackupIntegrityReason,
    message: string,
  ) {
    super(message);
    this.name = 'BackupIntegrityError';
  }
}

const PAGE = 1000;

export function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

export const ident = (name: string) => sql.identifier(name);
export const textArray = (values: readonly string[]) =>
  values.length === 0
    ? sql`ARRAY[]::text[]`
    : sql`ARRAY[${sql.join(
        values.map((v) => sql`${v}`),
        sql`, `,
      )}]::text[]`;

/** public 中带 tenant_id 列的全部表（与 guard-rls 的口径一致），按名称排序。 */
export async function tenantTables(tx: Tx): Promise<string[]> {
  const rows = rowsOf<{ name: string }>(
    await tx.execute(sql`
      SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
         AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id'
                       AND NOT a.attisdropped)
       ORDER BY c.relname`),
  );
  return rows.map((r) => r.name);
}

/** 目标库已执行到的迁移版本（drizzle 迁移台账）。 */
export async function migrationVersion(tx: Tx): Promise<MigrationVersion> {
  const [row] = rowsOf<{ count: number; last_hash: string | null }>(
    await tx.execute(sql`
      SELECT count(*)::int AS count,
             (SELECT hash FROM drizzle.__drizzle_migrations ORDER BY created_at DESC, id DESC LIMIT 1) AS last_hash
        FROM drizzle.__drizzle_migrations`),
  );
  return { count: row?.count ?? 0, lastHash: row?.last_hash ?? '' };
}

export async function setTenant(tx: Tx, tenantId: string) {
  await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`);
}

export interface TableRows {
  rows: BackupRow[];
  nulls: JsonNulls;
}

interface JsonColumn {
  readonly name: string;
  /** 只有纯 pg_catalog.jsonb：其余 JSON 族列已被 bindBackupScope 拒绝。 */
  readonly type: 'jsonb';
}

/** public 里全部表的 jsonb 列（按类型 OID 认，按列名排序，使 JSON null 记录的列序稳定）；一次查完，逐表复用。 */
export async function allJsonColumns(tx: Tx): Promise<Map<string, JsonColumn[]>> {
  const found = rowsOf<JsonColumn & { table: string }>(
    await tx.execute(sql`
      SELECT c.relname::text AS "table", a.attname::text AS name, 'jsonb' AS type
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
         AND a.atttypid = 'pg_catalog.jsonb'::regtype
       ORDER BY c.relname, a.attname`),
  );
  const byTable = new Map<string, JsonColumn[]>();
  for (const { table, ...column } of found) byTable.set(table, [...(byTable.get(table) ?? []), column]);
  return byTable;
}

export const jsonColumns = async (tx: Tx, table: string): Promise<JsonColumn[]> =>
  (await allJsonColumns(tx)).get(table) ?? [];

/** pg_catalog.json / jsonb 及其派生类型（域、数组、复合 / 行类型、区间）的类型 OID 闭包 fam。 */
const JSON_FAMILY = sql`WITH RECURSIVE inner_of(oid, inner_oid) AS MATERIALIZED (
    SELECT oid, typbasetype FROM pg_type WHERE typtype = 'd'
    UNION ALL SELECT oid, typelem FROM pg_type WHERE typcategory = 'A' AND typelem <> 0
    UNION ALL SELECT c.reltype, a.atttypid FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
     WHERE c.reltype <> 0 AND a.attnum > 0 AND NOT a.attisdropped
    UNION ALL SELECT rngtypid, rngsubtype FROM pg_range UNION ALL SELECT rngmultitypid, rngsubtype FROM pg_range),
  fam(oid) AS (SELECT 'pg_catalog.json'::regtype::oid UNION SELECT 'pg_catalog.jsonb'::regtype::oid
    UNION SELECT i.oid FROM fam JOIN inner_of i ON i.inner_oid = fam.oid)`;

/**
 * 原生 json 门禁的唯一卡点（DEC-1174②）：备份、恢复各事务的第一步。先固定名字解析、锁住范围内全部 public 表
 * （两步都不建快照），锁后核对表集与名字解析，再按类型 OID 查 JSON 族列：只允许纯 jsonb（原生 json 的数值原文、
 * 派生类型里的 JSON null 经 to_jsonb 都会被改写）。此后本事务只能命中这批已锁、已核对的关系。
 * names 缺省时现场枚举，只用于 READ COMMITTED 事务。
 */
export async function bindBackupScope(tx: Tx, names?: readonly string[]): Promise<string[]> {
  await tx.execute(sql`SET LOCAL search_path = pg_catalog, public, pg_temp`);
  const scope = names ?? (await tenantTables(tx));
  const all = [...new Set([...scope, 'tenants', 'users', 'system_settings'])];
  const locked = sql.join(
    all.map((n) => sql`public.${ident(n)}`),
    sql`, `,
  );
  await tx.execute(sql`LOCK TABLE ${locked} IN ACCESS SHARE MODE`);
  const now = await tenantTables(tx);
  const moved = rowsOf(
    await tx.execute(sql`SELECT n FROM unnest(${textArray(all)}) n
      WHERE to_regclass(quote_ident(n)) IS DISTINCT FROM to_regclass('public.' || quote_ident(n))`),
  );
  if (now.join() !== scope.join() || moved.length > 0) {
    throw new BackupIntegrityError('MIGRATION_VERSION_MISMATCH', '备份范围的表在执行期间变化或被同名对象遮蔽，请重试');
  }
  const found = rowsOf<{ col: string }>(
    await tx.execute(sql`${JSON_FAMILY} SELECT c.relname || '.' || a.attname AS col
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
       WHERE c.oid IN (SELECT to_regclass('public.' || quote_ident(n)) FROM unnest(${textArray(all)}) n)
         AND a.attnum > 0 AND NOT a.attisdropped AND a.atttypid IN (SELECT oid FROM fam)
         AND a.atttypid <> 'pg_catalog.jsonb'::regtype
       ORDER BY 1`),
  ).map((r) => r.col);
  if (found.length)
    throw new BackupIntegrityError('NATIVE_JSON_UNSUPPORTED', `不支持原生 json 列：${found.join('、')}`);
  return now;
}

/** 一行里值为 JSON null 的 jsonb 列名数组（别名 x 为该表）；没有这类列时恒为空数组。 */
function jsonNullMarks(columns: readonly JsonColumn[]) {
  if (columns.length === 0) return sql`ARRAY[]::text[]`;
  const cells = columns.map(
    (c) => sql`CASE WHEN ${sql.raw(c.type)}_typeof(x.${ident(c.name)}) = 'null' THEN ${c.name}::text END`,
  );
  return sql`array_remove(ARRAY[${sql.join(cells, sql`, `)}]::text[], NULL)`;
}

/**
 * 解析 JSON 并保住每个数值的原文：重新序列化与原文逐字相同的数值才用 Number（整数计数、revision 等要运算的字段
 * 都属此类）；否则（如 1.2300、1e+3、9007199254740993、4e-324）一律用 JSON.rawJSON 包住原文，
 * stringify 与规范化序列化都按原文输出。判据是文本恒等，不推理二进制是否精确。
 * 导出、读回、读取备份文件共用这一个解析入口。
 */
export function parseLossless<T>(text: string): T {
  const rawJSON = (JSON as unknown as { rawJSON(source: string): object }).rawJSON;
  return JSON.parse(text, (_key, value, context?: { source?: string }) => {
    if (typeof value !== 'number' || !context?.source) return value;
    return JSON.stringify(value) === context.source ? value : rawJSON(context.source);
  }) as T;
}

/** 行以 to_jsonb(...)::text 取回（驱动按 Number 解析 jsonb 会丢精度），这里无损解析。 */
function collect(page: readonly { r: string; n: string[] }[], into: TableRows) {
  for (const { r, n } of page) {
    if (n.length > 0) into.nulls[String(into.rows.length)] = n;
    into.rows.push(parseLossless<BackupRow>(r));
  }
}

/** 按 ctid 分页读出一张表中该租户的全部行（同一快照内 ctid 稳定），不一次读入整表；同时记下 JSON null 单元格。 */
export async function readTableWithNulls(
  tx: Tx,
  table: string,
  tenantId: string,
  columns?: readonly JsonColumn[],
): Promise<TableRows> {
  const json = columns ?? (await jsonColumns(tx, table));
  const out: TableRows = { rows: [], nulls: {} };
  let after: string | null = null;
  for (;;) {
    const page: { r: string; n: string[]; t: string }[] = rowsOf<{ r: string; n: string[]; t: string }>(
      await tx.execute(sql`
        SELECT to_jsonb(x)::text AS r, ${jsonNullMarks(json)} AS n, x.ctid::text AS t FROM ${ident(table)} x
         WHERE x.tenant_id = ${tenantId}::uuid ${after ? sql`AND x.ctid > ${after}::tid` : sql``}
         ORDER BY x.ctid LIMIT ${PAGE}`),
    );
    collect(page, out);
    if (out.rows.some((row) => row.tenant_id !== tenantId)) {
      throw new BackupIntegrityError('FOREIGN_ROW', `${table} 读到了其他租户的行`);
    }
    if (page.length < PAGE) return out;
    after = page.at(-1)!.t;
  }
}

export async function readTable(tx: Tx, table: string, tenantId: string): Promise<BackupRow[]> {
  return (await readTableWithNulls(tx, table, tenantId)).rows;
}

/** 内容哈希统一按 UTC 渲染时间戳：导出库与恢复库的会话时区不同，to_jsonb 的文本也不同（同一时刻、不同写法）。 */
export async function pinUtc(tx: Tx) {
  await tx.execute(sql`SELECT set_config('TimeZone', 'UTC', true)`);
}

/**
 * 一张表的内容哈希：每行（含该行的 JSON null 记录）规范化序列化后排序再取 SHA-256，与行的物理顺序无关。
 * 导出时算一份存进清单；恢复时对备份里的行、以及写入后从库里读回的行各算一份来比。
 */
export function tableHash(rows: readonly BackupRow[], nulls: JsonNulls = {}): string {
  const lines = rows.map((row, i) => canonical({ row, jsonNull: [...(nulls[String(i)] ?? [])].sort() }));
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}

/** 平台级表在表哈希里的键（与租户表同名的风险不存在：租户表名不含点）。 */
export const PLATFORM_HASH_KEYS = ['platform.tenants', 'platform.users', 'platform.system_settings'] as const;

/** 备份内容的逐表哈希：全部租户表加三张平台级表，导出写进清单、恢复写入前按备份内容重算比对。 */
export function backupTableHashes(content: Pick<TenantBackup, 'tables' | 'platform' | 'jsonNulls'>) {
  const { tenants, users, systemSettings } = content.platform;
  const sets: Record<string, BackupRow[]> = {
    ...content.tables,
    'platform.tenants': tenants,
    'platform.users': users,
    'platform.system_settings': systemSettings,
  };
  return Object.fromEntries(
    Object.entries(sets).map(([key, rows]) => [key, tableHash(rows, content.jsonNulls?.[key])]),
  );
}

export interface ForeignKey {
  readonly table: string;
  readonly name: string;
  readonly definition: string;
  readonly target: string;
  readonly columns: string[];
}

/** 指定子表上的外键定义（恢复时卸下再原样加回；导出时用于找出引用到的平台级行）。 */
export async function foreignKeys(tx: Tx, tables: readonly string[]): Promise<ForeignKey[]> {
  if (tables.length === 0) return [];
  return rowsOf<ForeignKey>(
    await tx.execute(sql`
      SELECT c.relname AS "table", k.conname AS "name", pg_get_constraintdef(k.oid) AS "definition",
             p.relname AS "target",
             ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY u(n, i)
                     JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.n ORDER BY u.i) AS "columns"
        FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE k.contype = 'f' AND n.nspname = 'public'
         AND c.relname = ANY(${textArray(tables)})
       ORDER BY c.relname, k.conname`),
  );
}

/** 子表行中引用到某平台级表（单列外键）的值。 */
export function referencedValues(tables: Record<string, BackupRow[]>, fks: readonly ForeignKey[], target: string) {
  const values = new Set<string>();
  for (const fk of fks.filter((f) => f.target === target && f.columns.length === 1)) {
    for (const row of tables[fk.table] ?? []) {
      const value = row[fk.columns[0]!];
      if (typeof value === 'string') values.add(value);
    }
  }
  return [...values].sort();
}

async function platformSelect(tx: Tx, table: 'tenants' | 'users' | 'system_settings', tail: SQL): Promise<TableRows> {
  const page = rowsOf<{ r: string; n: string[] }>(
    await tx.execute(sql`
      SELECT to_jsonb(x)::text AS r, ${jsonNullMarks(await jsonColumns(tx, table))} AS n
        FROM ${ident(table)} x ${tail}`),
  );
  const out: TableRows = { rows: [], nulls: {} };
  collect(page, out);
  return out;
}

export async function platformRowsWithNulls(
  tx: Tx,
  table: 'tenants' | 'users' | 'system_settings',
  column: string,
  values: string[],
): Promise<TableRows> {
  if (values.length === 0) return { rows: [], nulls: {} };
  const tail = sql`WHERE x.${ident(column)}::text = ANY(${textArray(values)}) ORDER BY x.${ident(column)}`;
  return platformSelect(tx, table, tail);
}

export async function platformRows(tx: Tx, table: 'users' | 'system_settings', column: string, values: string[]) {
  return (await platformRowsWithNulls(tx, table, column, values)).rows;
}

/** 键排序后的 JSON：校验和不受对象键顺序影响。 */
export function canonical(value: unknown): string {
  // rawJSON 数值按原文输出：不能当普通对象遍历，否则与 {"rawJSON":"…"} 这个对象无法区分
  if ((JSON as unknown as { isRawJSON(v: unknown): boolean }).isRawJSON(value)) {
    return (value as { rawJSON: string }).rawJSON;
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function backupChecksum(backup: TenantBackup): string {
  const { checksum: _checksum, ...manifest } = backup.manifest;
  return createHash('sha256')
    .update(canonical({ manifest, platform: backup.platform, tables: backup.tables, jsonNulls: backup.jsonNulls }))
    .digest('hex');
}

export interface BackupOptions {
  readonly tenantId: string;
  readonly codeVersion: string;
}

/**
 * 导出某租户的一致快照（只读 REPEATABLE READ 事务，所有表同一快照），并在平台审计记一笔导出。
 * 导出内容只含该租户的行与它引用到的平台级行，读到任何他租户行即中止（FOREIGN_ROW）。
 */
export async function exportTenantBackup(db: Db, options: BackupOptions, meta: PlatformCommandMeta) {
  const { tenantId } = options;
  if (!isUuid(tenantId)) throw new BackupIntegrityError('TENANT_NOT_FOUND', '租户 ID 不合法');
  const scope = await db.transaction((tx) => tenantTables(tx));
  const backup = await db.transaction(
    async (tx) => {
      // 门禁先于一切读（第 7 轮 P2-1）：锁在快照之前，快照建在锁后的第一条 SELECT
      const names = await bindBackupScope(tx, scope);
      await setTenant(tx, tenantId);
      await pinUtc(tx);
      const [taken] = rowsOf<{ at: string }>(
        await tx.execute(sql`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`),
      );
      const tenant = await platformSelect(tx, 'tenants', sql`WHERE x.id = ${tenantId}::uuid`);
      if (tenant.rows.length === 0) throw new BackupIntegrityError('TENANT_NOT_FOUND', '租户不存在');
      const jsonByTable = await allJsonColumns(tx);
      const tables: Record<string, BackupRow[]> = {};
      const jsonNulls: Record<string, JsonNulls> = {};
      const keep = (key: string, nulls: JsonNulls) => {
        if (Object.keys(nulls).length > 0) jsonNulls[key] = nulls;
      };
      for (const name of names) {
        const read = await readTableWithNulls(tx, name, tenantId, jsonByTable.get(name) ?? []);
        tables[name] = read.rows;
        keep(name, read.nulls);
      }
      const fks = await foreignKeys(tx, names);
      const users = await platformRowsWithNulls(tx, 'users', 'id', referencedValues(tables, fks, 'users'));
      // P2-5：系统预置整表导出（租户依赖的有效值，含没有租户覆盖的键），恢复时按备份值写回
      const settings = await platformSelect(tx, 'system_settings', sql`ORDER BY x.key`);
      keep('platform.tenants', tenant.nulls);
      keep('platform.users', users.nulls);
      keep('platform.system_settings', settings.nulls);
      const platform = { tenants: tenant.rows, users: users.rows, systemSettings: settings.rows };
      const tableHashes = backupTableHashes({ tables, platform, jsonNulls });
      const manifest: BackupManifest = {
        format: 'italent-tenant-backup',
        formatVersion: BACKUP_FORMAT_VERSION,
        tenantId,
        takenAt: taken!.at,
        codeVersion: options.codeVersion,
        migration: await migrationVersion(tx),
        rowCounts: Object.fromEntries(names.map((n) => [n, tables[n]!.length])),
        tableHashes,
        attachments: attachmentManifest(tables.personnel_attachments ?? []),
        checksum: '',
      };
      const result: TenantBackup = { manifest, platform, tables, jsonNulls };
      result.manifest.checksum = backupChecksum(result);
      return result;
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
  await platformAudit(db, meta, 'tenant.backup.export', tenantId, {
    takenAt: backup.manifest.takenAt,
    codeVersion: backup.manifest.codeVersion,
    migration: backup.manifest.migration,
    rows: Object.values(backup.manifest.rowCounts).reduce((a, b) => a + b, 0),
    attachments: backup.manifest.attachments.length,
    checksum: backup.manifest.checksum,
  });
  return backup;
}

/** 附件清单：元数据行里登记的对象与内容哈希（对象存储里的文件按此清单核对，见 verifyAttachments）。 */
function attachmentManifest(rows: readonly BackupRow[]): BackupAttachment[] {
  return rows
    .map((r) => ({
      id: String(r.id),
      employeeId: String(r.employee_id),
      sha256: String(r.sha256),
      byteSize: Number(r.byte_size),
      status: String(r.status),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** 对象存储的只读端口：按附件 ID 返回实际内容的 SHA-256，找不到返回 null（部署时接入真实存储）。 */
export interface AttachmentStore {
  sha256(attachmentId: string): Promise<string | null>;
}

export interface AttachmentReport {
  readonly ok: boolean;
  readonly checked: number;
  readonly missing: string[];
  readonly mismatched: string[];
}

/** 逐个核对附件：待清理（pending_cleanup）的不要求存在；其余缺失或哈希不符都判不通过。 */
export async function verifyAttachments(
  attachments: readonly BackupAttachment[],
  store: AttachmentStore,
): Promise<AttachmentReport> {
  const missing: string[] = [];
  const mismatched: string[] = [];
  const live = attachments.filter((a) => a.status !== 'pending_cleanup');
  for (const attachment of live) {
    const actual = await store.sha256(attachment.id);
    if (actual === null) missing.push(attachment.id);
    else if (actual !== attachment.sha256) mismatched.push(attachment.id);
  }
  return { ok: missing.length === 0 && mismatched.length === 0, checked: live.length, missing, mismatched };
}

/**
 * 平台审计（备份 / 恢复各步骤）。恢复写在隔离环境里，平台运营账号不在那里，操作人记在 after 中、actor 为空。
 * 传入 tx 时与该步骤的业务变更同事务写入（AGENTS.md §10「审计」）。
 */
export async function platformAuditIn(
  tx: Tx,
  meta: PlatformCommandMeta,
  action: string,
  tenantId: string,
  after: Record<string, unknown>,
  options: { readonly actorInTarget?: boolean } = {},
): Promise<void> {
  await tx.insert(platformAuditEvents).values({
    actorUserId: (options.actorInTarget ?? true) ? meta.actorUserId : null,
    action,
    objectType: 'tenant',
    objectId: tenantId,
    before: null,
    after: { ...after, operatorUserId: meta.actorUserId },
    commandId: meta.commandId,
    subjectTenantId: tenantId,
  });
}

export async function platformAudit(
  db: Db,
  meta: PlatformCommandMeta,
  action: string,
  tenantId: string,
  after: Record<string, unknown>,
): Promise<void> {
  await withPlatform(db, (tx) => platformAuditIn(tx, meta, action, tenantId, after));
}

const CIPHER = 'aes-256-gcm';
const MAGIC = Buffer.from('ITB1');

/** 备份加密封装（DEC-061 传输与存储加密）：AES-256-GCM，密钥 32 字节，只放在密钥管理里，不入库不入仓。 */
export function sealBackup(backup: TenantBackup, key: Buffer): Buffer {
  if (key.length !== 32) throw new TypeError('备份密钥必须是 32 字节');
  const iv = randomBytes(12);
  const cipher = createCipheriv(CIPHER, key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(backup), 'utf8'), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

/** 轮换期「读旧写新」（甲-6a③-1）：keys 按新、旧顺序给，逐把试；GCM 认证标签保证只有对的那把能解开。 */
export function openBackup(sealed: Buffer, keys: Buffer | readonly Buffer[]): TenantBackup {
  let backup: TenantBackup | undefined;
  try {
    if (!sealed.subarray(0, 4).equals(MAGIC)) throw new Error('magic');
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      try {
        const decipher = createDecipheriv(CIPHER, key, sealed.subarray(4, 16));
        decipher.setAuthTag(sealed.subarray(16, 32));
        const body = Buffer.concat([decipher.update(sealed.subarray(32)), decipher.final()]);
        backup = parseLossless<TenantBackup>(body.toString('utf8'));
        break;
      } catch {
        // 换下一把
      }
    }
    if (!backup) throw new Error('no key matched');
  } catch {
    throw new BackupIntegrityError('DECRYPT_FAILED', '备份无法解密：密钥不对或内容被篡改');
  }
  assertSupportedFormat(backup);
  return backup;
}

/** 旧格式备份不做兼容（DEC-402）：读到即明确报错，须用当前版本重新导出。 */
export function assertSupportedFormat(backup: TenantBackup): void {
  const { format, formatVersion } = backup.manifest ?? {};
  if (format !== 'italent-tenant-backup' || formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new BackupIntegrityError(
      'FORMAT_UNSUPPORTED',
      `不支持的备份格式（版本 ${String(formatVersion)}，当前为 ${BACKUP_FORMAT_VERSION}）：旧格式备份不做兼容，须重新导出`,
    );
  }
}
