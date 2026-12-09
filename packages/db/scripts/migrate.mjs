// 对 DATABASE_URL 指向的库执行全部迁移：pnpm db:migrate
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { connectionUrl, fail, missingEnv } from '../../../scripts/lib/secret-env.mjs';

// 缺变量与格式错误都只报变量名：URL 解析异常会把整串连同口令原样打到终端
if (missingEnv(['DATABASE_URL']).length > 0) fail('缺少环境变量 DATABASE_URL（见 .env.example）');
let url;
try {
  url = connectionUrl('DATABASE_URL');
} catch (error) {
  fail(error.message);
}
const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url));
// 与应用进程同一前缀（italent-api:<APP_VERSION>）：F-082 的部署检查脚本按它数目标库上的应用连接
const applicationName = `italent-api:${process.env.APP_VERSION?.trim() || 'dev'}`;
const client = postgres(url, { max: 1, onnotice: () => undefined, connection: { application_name: applicationName } });

/**
 * DEC-190 例外的前置：库里已有迁移记录，且实际还没执行到 0054（journal 里 _contract_calibration 那一条）。
 * 按台账里最新一条的 created_at（= 迁移执行器写入的 journal when）与 0054 的 when 比，而不是数台账行数：
 * 行数会被截断、补录或重建台账扭曲，版本时间戳才对应“实际迁移到哪一版”。
 */
async function isPre0054Upgrade() {
  const { entries } = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, 'utf8'));
  const cut = entries.find((entry) => entry.tag.endsWith('_contract_calibration'));
  const [{ present }] = await client`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present`;
  if (!cut || !present) return false;
  const [{ latest }] = await client`SELECT max(created_at)::text AS latest FROM drizzle.__drizzle_migrations`;
  return latest !== null && Number(latest) < cut.when;
}

/**
 * 迁移角色口径（手册 §2.1）：常规迁移必须用表属主 app_owner（非超级用户、无 BYPASSRLS），建出的表才归它，
 * 之后 platform-cli（拒绝特权角色）与升级才能继续用同一个角色。特权连接在执行任何 DDL 之前就拒绝；
 * 唯一例外是 DEC-190 的 0054 之前旧库升级，须显式设 MIGRATE_ALLOW_PRIVILEGED_UPGRADE=1，且库里确有 0054 之前的迁移记录。
 */
async function assertMigrationRole() {
  const [role] = await client`SELECT current_user AS name, (rolsuper OR rolbypassrls) AS privileged
    FROM pg_roles WHERE rolname = current_user`;
  if (!role?.privileged) return;
  if (process.env.MIGRATE_ALLOW_PRIVILEGED_UPGRADE === '1' && (await isPre0054Upgrade())) {
    console.warn(
      `警告：迁移连接角色 ${role.name} 是超级用户或带 BYPASSRLS；本次按 DEC-190 例外升级 0054 之前的旧库，` +
        '升级后请改回表属主 app_owner（见 docs/06_部署/01_部署运行手册.md §2.1）。',
    );
    return;
  }
  throw new Error(
    `迁移连接角色 ${role.name} 是超级用户或带 BYPASSRLS，拒绝迁移（未执行任何 DDL）：请改用表属主 app_owner` +
      '（docs/06_部署/01_部署运行手册.md §2.1）。仅 0054 之前的旧库升级（DEC-190）可在设置 ' +
      'MIGRATE_ALLOW_PRIVILEGED_UPGRADE=1 后用特权角色执行。',
  );
}

try {
  await assertMigrationRole();
  await migrate(drizzle(client), { migrationsFolder });
  console.log('迁移完成');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
