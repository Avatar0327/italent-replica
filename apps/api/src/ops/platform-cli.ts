/**
 * 平台运维命令行（R1-T17；docs/06_部署/01_部署运行手册.md）。只做参数解析与文件读写，业务全部委托给已测试的函数：
 *   bootstrap-operator --email <登录邮箱> [--name <显示名>]               首位平台运营：只在全库还没有有效平台运营时成功
 *                   （建账号 + 登记运营，同一事务）；已有运营时拒绝并以非零退出，不改任何数据，
 *                   新增运营改用 grant-operator（pnpm platform:bootstrap-operator，手册 §2.4）
 *   grant-operator  --email <登录邮箱>                                   给已存在的账号登记 / 新增平台运营身份（以“系统”记账）
 *   export          --tenant <租户ID> --out <文件>                       按租户导出加密备份（DATABASE_URL = 迁移角色）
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
 * 环境变量：DATABASE_URL（现网，迁移角色）、TARGET_DATABASE_URL（隔离库）、BACKUP_ENCRYPTION_KEY（base64 的 32 字节密钥）、APP_VERSION（代码版本）。
 * 构建后运行：node apps/api/dist/ops/platform-cli.js <命令> ...
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createPgDb, type Db, type DbHandle, exportTenantBackup, sql, openBackup, sealBackup } from '@italent/db';
import { applicationNameFromEnv } from '../database.js';
import { bootstrapOperator } from './bootstrap-operator.js';
import { openRestoredTenant, restoreTenant } from '../modules/platform/restore.js';
import { rebindCalcFormulas } from '../modules/talent-review/calc-rebind-command.js';

const meta = (commandId?: string) => ({ actorUserId: null, commandId: commandId ?? `cli-${randomUUID()}` });

function required(name: string, value: string | undefined): string {
  if (!value) throw new Error(`缺少 ${name}`);
  return value;
}

function backupKey(): Buffer {
  const key = Buffer.from(required('BACKUP_ENCRYPTION_KEY', process.env.BACKUP_ENCRYPTION_KEY), 'base64');
  if (key.length !== 32) throw new Error('BACKUP_ENCRYPTION_KEY 须为 base64 编码的 32 字节');
  return key;
}

/** 恢复 / 导出只用迁移角色：超级用户或 BYPASSRLS 会绕过租户隔离的数据库兜底，一律拒绝。 */
async function assertRestrictedRole(handle: DbHandle) {
  const result = await handle.db.execute(
    sql`SELECT rolsuper OR rolbypassrls AS privileged FROM pg_roles WHERE rolname = current_user`,
  );
  const [row] = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as { privileged: boolean }[];
  if (row?.privileged !== false) throw new Error('连接角色是超级用户或带 BYPASSRLS，拒绝执行；请改用迁移角色');
}

async function withDb<T>(url: string, fn: (handle: DbHandle) => Promise<T>): Promise<T> {
  // 带 italent-api: 前缀：F-082 的部署检查脚本把它也算作应用连接（运维命令没跑完就不能首次启用）
  const handle = createPgDb(url, { max: 2, applicationName: applicationNameFromEnv() });
  try {
    await assertRestrictedRole(handle);
    return await fn(handle);
  } finally {
    await handle.close();
  }
}

/** 连接串只从环境变量读；格式错误只报变量名，不回显原值（URL 解析异常会把整串连同口令带出来）。 */
function connectionUrlFromEnv(name: 'DATABASE_URL' | 'TARGET_DATABASE_URL'): string {
  const value = required(name, process.env[name]);
  let protocol = '';
  try {
    protocol = new URL(value).protocol;
  } catch {
    // 落到下面统一报错
  }
  if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
    throw new Error(`环境变量 ${name} 格式不正确（应为 postgres:// 开头的完整连接串；出于安全不显示其内容）`);
  }
  return value;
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
  '用法：platform-cli <bootstrap-operator|grant-operator|export|restore|open|rebind-calc-formulas> [参数]，' +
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
    },
  }).values;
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
  const live = () => connectionUrlFromEnv('DATABASE_URL');
  const sealed = () => openBackup(readFileSync(required('--in', values.in)), backupKey());
  switch (command) {
    case 'bootstrap-operator':
    case 'grant-operator':
      return withDb(live(), ({ db }) => registerOperator(db, command === 'bootstrap-operator', values));
    case 'export':
      return withDb(live(), async ({ db }) => {
        const tenantId = required('--tenant', values.tenant);
        const backup = await exportTenantBackup(
          db,
          { tenantId, codeVersion: process.env.APP_VERSION ?? 'unknown' },
          meta(),
        );
        writeFileSync(required('--out', values.out), sealBackup(backup, backupKey()), { mode: 0o600 });
        return { tenantId, takenAt: backup.manifest.takenAt, checksum: backup.manifest.checksum };
      });
    case 'restore': {
      const target = connectionUrlFromEnv('TARGET_DATABASE_URL');
      const backup = sealed();
      return withDb(live(), (source) =>
        withDb(target, ({ db }) =>
          restoreTenant(
            db,
            { backup, live: source.db, attachments: hashStore(values.hashes) },
            meta(values['command-id']),
          ),
        ),
      );
    }
    case 'open': {
      const target = connectionUrlFromEnv('TARGET_DATABASE_URL');
      const backup = sealed();
      return withDb(live(), (source) =>
        withDb(target, ({ db }) =>
          openRestoredTenant(
            db,
            { tenantId: backup.manifest.tenantId, live: source.db, backup },
            meta(values['command-id']),
          ),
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

main(process.argv.slice(2)).then(
  (result) => console.log(JSON.stringify(result, null, 2)),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  },
);
