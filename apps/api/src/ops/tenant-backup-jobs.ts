import { spawn } from 'node:child_process';
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  BackupIntegrityError,
  type BackupManifest,
  type Db,
  eq,
  exportTenantBackup,
  isUuid,
  type PlatformCommandMeta,
  sealBackup,
  sql,
  tenants,
  withPlatform,
} from '@italent/db';

export const HOUR_MS = 3_600_000;
const RETENTION_MS = 30 * 24 * HOUR_MS;
const FILE_NAME = /^(\d{4}-\d{2}-\d{2}T\d{2})(\d{2})(\d{2}\.\d{3}Z)\.itb$/;

export function executable(command: string): string {
  if (!isAbsolute(command)) throw new Error('外部命令须为可执行文件的绝对路径');
  return command;
}

const commonHookEnvironment = ['PATH', 'HOME', 'LANG', 'TZ'];
const hookFileVariable = {
  upload: 'TENANT_BACKUP_UPLOAD_CREDENTIALS_FILE',
  probe: 'DRILL_PROBE_CONFIG_FILE',
  check: 'DRILL_CHECK_CONNECTION_FILE',
} as const;

/** 手册 §4.1 / §5.4：每种程序只拿到本用途的文件路径，文件由它自己读取。 */
export function runHook(
  purpose: keyof typeof hookFileVariable,
  command: string,
  args: string[],
  timeout: number,
): Promise<boolean> {
  const parent = process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const name of [...commonHookEnvironment, hookFileVariable[purpose]]) {
    const value = parent[name];
    if (value !== undefined) env[name] = value;
  }
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: 'ignore', timeout, killSignal: 'SIGKILL' });
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
}

export function inspectManifest(manifest: BackupManifest) {
  const { format, formatVersion, tenantId, takenAt, codeVersion, migration, rowCounts, tableHashes, checksum } =
    manifest;
  return { format, formatVersion, tenantId, takenAt, codeVersion, migration, rowCounts, tableHashes, checksum };
}

export type ExportFile = (tenantId: string, path: string) => Promise<{ takenAt: string; checksum: string }>;

export function fileExporter(db: Db, key: Buffer, codeVersion: string, meta: () => PlatformCommandMeta): ExportFile {
  return async (tenantId, path) => {
    const backup = await exportTenantBackup(db, { tenantId, codeVersion }, meta());
    const { takenAt, checksum } = backup.manifest;
    writeFileSync(path, sealBackup(backup, key), { mode: 0o600, flush: true });
    return { takenAt, checksum };
  };
}

function ensureDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error('备份目录须为真实目录');
}

function snapshotTime(name: string): number {
  const parts = FILE_NAME.exec(name);
  if (!parts) return NaN;
  const parsed = new Date(`${parts[1]}:${parts[2]}:${parts[3]}`);
  const time = parsed.getTime();
  return Number.isFinite(time) && fileName(parsed.toISOString()) === name ? time : NaN;
}

function fileName(takenAt: string): string {
  return `${takenAt.replaceAll(':', '')}.itb`;
}

function cleanExpired(root: string, cutoff: number) {
  let removed = 0;
  let cleanupErrors = 0;
  for (const tenant of readdirSync(root, { withFileTypes: true })) {
    if (!tenant.isDirectory() || !isUuid(tenant.name)) continue;
    const dir = join(root, tenant.name);
    try {
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        const takenAt = snapshotTime(file.name);
        if (!file.isFile() || !Number.isFinite(takenAt) || takenAt > cutoff) continue;
        try {
          unlinkSync(join(dir, file.name));
          removed++;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') cleanupErrors++;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') cleanupErrors++;
    }
  }
  return { removed, cleanupErrors };
}

type BackupOutcome =
  | { tenantId: string; ok: true; objectKey: string; takenAt: string; checksum: string }
  | { tenantId: string; ok: false; reason: string };

/** §4.1：一次调度为活跃租户逐份产出密文，隔离单份失败；仅本地模式清理受管文件。 */
export async function backupActiveTenants(
  db: Db,
  exportFile: ExportFile,
  options: { directory: string; upload?: string },
) {
  const upload = options.upload ? executable(options.upload) : undefined;
  const root = upload ? tmpdir() : resolve(options.directory);
  if (!upload) ensureDirectory(root);
  const active = await withPlatform(db, (tx) =>
    tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.status, 'active')).orderBy(tenants.id),
  );
  const outcomes: BackupOutcome[] = [];
  const stage = mkdtempSync(join(root, '.italent-backup-'));
  let stagingCleanupErrors = 0;
  try {
    for (const { id } of active) {
      const stagedFile = join(stage, `${id}.itb`);
      let reason = 'EXPORT_FAILED';
      try {
        const { takenAt, checksum } = await exportFile(id, stagedFile);
        const name = fileName(takenAt);
        const objectKey = `${id}/${name}`;
        if (upload) {
          reason = 'UPLOAD_FAILED';
          if (!(await runHook('upload', upload, [stagedFile, objectKey], HOUR_MS))) throw new Error(reason);
        } else {
          reason = 'LOCAL_PUBLISH_FAILED';
          const directory = join(root, id);
          ensureDirectory(directory);
          // 暂存和最终目录在同一文件系统。发布完整密文，不覆盖同名历史快照。
          linkSync(stagedFile, join(directory, name));
        }
        outcomes.push({ tenantId: id, ok: true, takenAt, checksum, objectKey });
      } catch (error) {
        outcomes.push({
          tenantId: id,
          ok: false,
          reason: error instanceof BackupIntegrityError ? error.reason : reason,
        });
      } finally {
        try {
          rmSync(stagedFile, { force: true });
        } catch {
          stagingCleanupErrors++;
        }
      }
    }
  } finally {
    try {
      rmSync(stage, { recursive: true, force: true });
    } catch {
      stagingCleanupErrors++;
    }
  }
  const retention = upload ? { removed: 0, cleanupErrors: 0 } : cleanExpired(root, Date.now() - RETENTION_MS);
  const cleanupErrors = retention.cleanupErrors + stagingCleanupErrors;
  const failed = outcomes.filter((outcome) => !outcome.ok).length;
  return {
    ok: failed === 0 && cleanupErrors === 0,
    mode: upload ? 'upload' : 'local',
    total: outcomes.length,
    succeeded: outcomes.length - failed,
    failed,
    removed: retention.removed,
    cleanupErrors,
    tenants: outcomes,
  };
}

export async function checkWalArchive(db: Db) {
  const rows = (await db.execute(sql`
    SELECT current_setting('archive_mode') AS "archiveMode",
      last_archived_time AS "lastArchivedAt", last_failed_time AS "lastFailedAt",
      COALESCE(clock_timestamp() - last_archived_time BETWEEN interval '0' AND interval '1 hour', false) AS fresh,
      pg_is_in_recovery() AS standby
    FROM pg_catalog.pg_stat_archiver`)) as unknown as {
    archiveMode: string;
    lastArchivedAt: string | null;
    lastFailedAt: string | null;
    fresh: boolean;
    standby: boolean;
  }[];
  const sample = rows[0];
  const ok = !!sample && ['on', 'always'].includes(sample.archiveMode) && sample.fresh && !sample.standby;
  return { ok, status: ok ? '满足' : '不满足', ...sample };
}
