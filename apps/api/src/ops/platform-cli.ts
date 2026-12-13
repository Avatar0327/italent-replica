/**
 * 平台运维命令行（R1-T17；docs/06_部署/01_部署运行手册.md）。只做参数解析与文件读写，业务全部委托给已测试的函数：
 *   bootstrap-operator --email <登录邮箱> [--name <显示名>]               首位平台运营：只在全库还没有有效平台运营时成功
 *                   （建账号 + 登记运营，同一事务）；已有运营时拒绝并以非零退出，不改任何数据，
 *                   新增运营改用 grant-operator（pnpm platform:bootstrap-operator，手册 §2.4）
 *   grant-operator  --email <登录邮箱>                                   给已存在的账号登记 / 新增平台运营身份（以“系统”记账）
 *   export          --tenant <租户ID> --out <文件>                       按租户导出加密备份（DATABASE_URL = 迁移角色）
 *   backup-all                                                           每小时调度入口，逐个导出活跃租户
 *   inspect         --in <文件>                                          离线查看备份清单
 *   check-wal                                                            核查连续归档
 *   drill           --tenant <租户ID> --witness-tenant <B> --verify-command <程序> --probe-command <程序>
 *                   执行隔离库恢复演练并输出 JSON 记录
 *   restore         --in <文件> [--hashes <json>] [--command-id <ID>]
 *                   导入隔离环境（目标库取环境变量 TARGET_DATABASE_URL）、隔离校验、授权对账（不开放）
 *   open            --in <文件> [--command-id <ID>]                       开放前再次对账现网，通过后开放访问
 *   rebind-calc-formulas --tenant <租户ID> [--retry-unresolved] [--command-id <ID>]
 *                   F-082：把该租户的存量计算公式改绑为按字段 ID（契约 §6.1；开关打开后对每个租户执行一次，报告里
 *                   unresolved 的租户通知其管理员修公式）。报告只有 ID 与原因码
 * 恢复与开放可带 --command-id：结果未知时用同一 ID 重试，已完成的阶段直接返回首次结果（不重复执行）。
 * 连接角色必须是迁移角色（表属主），非超级用户、不带 BYPASSRLS（受 FORCE RLS 约束），否则拒绝执行。
 * 机密不进进程参数（进程列表里别的用户可见）：连接串只从环境变量读，命令行不再有 --target-url
 * （第 3 轮：按“有没有口令”过滤挡不住编码后的口令键、重复参数等写法，直接取消这个入口，出现即拒绝且不回显）。
 * 环境变量：DATABASE_URL（现网，迁移角色）、TARGET_DATABASE_URL（隔离库）、BACKUP_ENCRYPTION_KEY（base64 的 32 字节密钥，导出与读取都用）、
 * BACKUP_ENCRYPTION_KEY_PREVIOUS（可选，轮换期的旧密钥，只用于读取旧备份）、APP_VERSION（代码版本）。
 * 构建后运行：node apps/api/dist/ops/platform-cli.js <命令> ...
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createPgDb, type Db, type DbHandle, sql, openBackup, type TenantBackup } from '@italent/db';
import { applicationNameFromEnv } from '../database.js';
import { openConnection, secretEnv } from '../secret-env.js';
import { bootstrapOperator } from './bootstrap-operator.js';
import { openRestoredTenant, restoreTenant } from '../modules/platform/restore.js';
import { rebindCalcFormulas } from '../modules/talent-review/calc-rebind-command.js';
import { backupActiveTenants, checkWalArchive, fileExporter, inspectManifest } from './tenant-backup-jobs.js';
import { runTenantDrill } from './tenant-restore-drill.js';

const meta = (commandId?: string) => ({ actorUserId: null, commandId: commandId ?? `cli-${randomUUID()}` });

function required(name: string, value: string | undefined): string {
  if (!value) throw new Error(`缺少 ${name}`);
  return value;
}

function decodeBackupKey(name: string, value: string | undefined, strict = false): Buffer {
  const text = required(name, value);
  const key = Buffer.from(text, 'base64');
  // strict 只给新增的 _PREVIOUS：Node 宽松解码会忽略标点，要求规范写法才放行
  if (key.length !== 32 || (strict && key.toString('base64') !== text.trim()))
    throw new Error(`${name} 须为 base64 编码的 32 字节`);
  return key;
}

/** 写入（导出）一律用新密钥。 */
function backupKey(): Buffer {
  return decodeBackupKey('BACKUP_ENCRYPTION_KEY', secretEnv('BACKUP_ENCRYPTION_KEY'));
}

/** 读取（检查 / 恢复 / 演练）：新密钥在前，轮换期可选的旧密钥在后（读旧写新）。 */
function backupReadKeys(): Buffer[] {
  const previous = secretEnv('BACKUP_ENCRYPTION_KEY_PREVIOUS');
  return [backupKey(), ...(previous ? [decodeBackupKey('BACKUP_ENCRYPTION_KEY_PREVIOUS', previous, true)] : [])];
}

/** 恢复 / 导出只用迁移角色：超级用户或 BYPASSRLS 会绕过租户隔离的数据库兜底，一律拒绝。 */
async function assertRestrictedRole(handle: DbHandle) {
  const result = await handle.db.execute(
    sql`SELECT rolsuper OR rolbypassrls AS privileged FROM pg_roles WHERE rolname = current_user`,
  );
  const [row] = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as { privileged: boolean }[];
  if (row?.privileged !== false) throw new Error('连接角色是超级用户或带 BYPASSRLS，拒绝执行；请改用迁移角色');
}

async function withDb<T>(handle: DbHandle, fn: (handle: DbHandle) => Promise<T>): Promise<T> {
  try {
    await assertRestrictedRole(handle);
    return await fn(handle);
  } finally {
    await handle.close();
  }
}

async function withRestoreDbs<T>(
  read: () => TenantBackup,
  fn: (live: Db, target: Db, backup: TenantBackup) => Promise<T>,
): Promise<T> {
  const target = open('TARGET_DATABASE_URL');
  try {
    const backup = read();
    return await withDb(open('DATABASE_URL'), async ({ db: live }) => {
      await assertRestrictedRole(target);
      return fn(live, target.db, backup);
    });
  } finally {
    await target.close();
  }
}

/** 连接只经共用入口建立：格式错误、驱动拒绝都只报变量名（secret-env.ts）。 */
function open(name: 'DATABASE_URL' | 'TARGET_DATABASE_URL'): DbHandle {
  // 带 italent-api: 前缀：F-082 的部署检查脚本把它也算作应用连接（运维命令没跑完就不能首次启用）
  const handle = openConnection(name, (url) => createPgDb(url, { max: 2, applicationName: applicationNameFromEnv() }));
  if (!handle) throw new Error(`缺少 ${name}`);
  return handle;
}

/** 命令行里任何 --target-url 写法（含 --target-url=…）一律拒绝：目标库只认环境变量 TARGET_DATABASE_URL。 */
function rejectTargetUrlFlag(args: string[]) {
  if (args.some((arg) => arg === '--target-url' || arg.startsWith('--target-url='))) {
    throw new Error('不再支持 --target-url（口令会出现在进程参数里）：请改用环境变量 TARGET_DATABASE_URL');
  }
}

/** 附件哈希表（运维从对象存储按清单算出的 { 附件ID: sha256 }）；部署接入对象存储后改为直接读取。 */
function hashStore(path: string | undefined) {
  const hashes = path ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>) : {};
  return { sha256: async (id: string) => hashes[id] ?? null };
}

const USAGE =
  '用法：platform-cli <bootstrap-operator|grant-operator|export|backup-all|inspect|restore|open|' +
  'check-wal|drill|rebind-calc-formulas> [参数]，' +
  '见 docs/06_部署/01_部署运行手册.md';

/** 登记平台运营（bootstrap 可顺带建账号）；已登记时返回“已登记”提示而不是 revision 冲突。 */
function registerOperator(db: Db, createAccount: boolean, values: { email?: string; name?: string }) {
  const email = required('--email', values.email);
  return bootstrapOperator(db, { email, displayName: values.name, createAccount }, () => meta());
}

function parseCliArgs(args: string[]) {
  return parseArgs({
    args,
    options: {
      email: { type: 'string' },
      name: { type: 'string' },
      tenant: { type: 'string' },
      out: { type: 'string' },
      in: { type: 'string' },
      hashes: { type: 'string' },
      'command-id': { type: 'string' },
      'retry-unresolved': { type: 'boolean' },
      'witness-tenant': { type: 'string' },
      'verify-command': { type: 'string' },
      'probe-command': { type: 'string' },
    },
  }).values;
}

function restore(read: () => TenantBackup, hashes?: string, commandId?: string) {
  return withRestoreDbs(read, (live, target, backup) =>
    restoreTenant(target, { backup, live, attachments: hashStore(hashes) }, meta(commandId)),
  );
}

function openRestored(read: () => TenantBackup, commandId?: string) {
  return withRestoreDbs(read, (live, target, backup) =>
    openRestoredTenant(target, { tenantId: backup.manifest.tenantId, live, backup }, meta(commandId)),
  );
}

function report<T extends { ok: boolean }>(result: T): T {
  if (!result.ok) process.exitCode = 1;
  return result;
}

async function walStatus() {
  try {
    const handle = open('DATABASE_URL');
    try {
      return await checkWalArchive(handle.db);
    } finally {
      await handle.close();
    }
  } catch {
    return { ok: false, status: '不满足', reason: 'ARCHIVE_STATS_UNAVAILABLE' };
  }
}

async function main(argv: string[]) {
  const [command, ...rest] = argv;
  rejectTargetUrlFlag(rest);
  let values: ReturnType<typeof parseCliArgs>;
  try {
    values = parseCliArgs(rest);
  } catch {
    throw new Error(USAGE); // 解析异常会带出参数原文，参数里若有机密就泄露了：只给固定用法提示
  }
  const live = () => open('DATABASE_URL');
  const readBackup = (file = required('--in', values.in), keys?: Buffer[]) =>
    openBackup(readFileSync(file), keys ?? backupReadKeys());
  switch (command) {
    case 'bootstrap-operator':
    case 'grant-operator':
      return withDb(live(), ({ db }) => registerOperator(db, command === 'bootstrap-operator', values));
    case 'export':
      return withDb(live(), async ({ db }) => {
        const tenantId = required('--tenant', values.tenant);
        const exported = await fileExporter(
          db,
          backupKey(),
          process.env.APP_VERSION ?? 'unknown',
          meta,
        )(tenantId, required('--out', values.out));
        return { tenantId, ...exported };
      });
    case 'backup-all':
      return withDb(live(), async ({ db }) =>
        report(
          await backupActiveTenants(db, fileExporter(db, backupKey(), deployedVersion(), meta), {
            directory: process.env.TENANT_BACKUP_DIR || 'tenant-backups',
            upload: process.env.TENANT_BACKUP_UPLOAD_COMMAND,
          }),
        ),
      );
    case 'inspect':
      return inspectManifest(readBackup().manifest);
    case 'check-wal':
      return report(await walStatus());
    case 'restore':
      return restore(readBackup, values.hashes, values['command-id']);
    case 'open':
      return openRestored(readBackup, values['command-id']);
    case 'drill': {
      const key = backupKey();
      const readKeys = backupReadKeys();
      const version = deployedVersion();
      return report(
        await runTenantDrill(
          {
            tenantId: required('--tenant', values.tenant),
            witnessTenantId: required('--witness-tenant', values['witness-tenant']),
            verifyCommand: required('--verify-command', values['verify-command']),
            probeCommand: required('--probe-command', values['probe-command']),
          },
          {
            exportFile: (tenantId, file) =>
              withDb(live(), ({ db }) => fileExporter(db, key, version, meta)(tenantId, file)),
            restore: (file) => restore(() => readBackup(file, readKeys), values.hashes),
            open: (file) => openRestored(() => readBackup(file, readKeys)),
          },
        ),
      );
    }
    case 'rebind-calc-formulas':
      return withDb(live(), ({ db }) =>
        rebindCalcFormulas(
          db,
          required('--tenant', values.tenant),
          { retryUnresolved: values['retry-unresolved'] === true },
          meta(values['command-id']),
        ),
      );
    default:
      throw new Error(USAGE);
  }
}

function deployedVersion() {
  return required('APP_VERSION', process.env.APP_VERSION?.trim());
}

main(process.argv.slice(2)).then(
  (result) => console.log(JSON.stringify(result, null, 2)),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  },
);
