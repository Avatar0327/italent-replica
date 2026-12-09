// 对 DATABASE_URL 指向的库执行全部迁移：pnpm db:migrate
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { fail, missingEnv, openConnection } from '../../../scripts/lib/secret-env.mjs';

// 缺变量与格式错误都只报变量名：URL 解析异常会把整串连同口令原样打到终端
if (missingEnv(['DATABASE_URL']).length > 0) fail('缺少环境变量 DATABASE_URL（见 .env.example）');
const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url));
// 与应用进程同一前缀（italent-api:<APP_VERSION>）：F-082 的部署检查脚本按它数目标库上的应用连接
const applicationName = `italent-api:${process.env.APP_VERSION?.trim() || 'dev'}`;
let client;
try {
  // 驱动初始化在共用入口里：URL 预检能过、驱动拒绝的串（如首主机为空）也只报变量名
  const options = { max: 1, onnotice: () => undefined, connection: { application_name: applicationName } };
  client = openConnection('DATABASE_URL', (url) => postgres(url, options));
} catch (error) {
  fail(error.message);
}

// DEC-190 例外的前置：库里已有迁移记录，且 0054（_contract_calibration）建的对象实际不在。
// 按库里的真实对象判定（0054 第一条语句加的列），不看台账时间戳：台账会被截断、补录或重建。
async function isPre0054Upgrade() {
  const [{ present }] = await client`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present`;
  if (!present) return false;
  const [{ recorded, applied }] = await client`SELECT
    EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations) AS recorded,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
      AND table_name = 'permission_admins' AND column_name = 'contract_configuration') AS applied`;
  return recorded && !applied;
}

// 迁移角色口径（手册 §2.1）：常规迁移必须用表属主 app_owner（非超级用户、无 BYPASSRLS），特权连接在任何 DDL 之前拒绝；
// 唯一例外是 DEC-190 的 0054 之前旧库升级：须显式设 MIGRATE_ALLOW_PRIVILEGED_UPGRADE=1，且库里确有 0054 之前的迁移记录。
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
