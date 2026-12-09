// 对 DATABASE_URL 指向的库执行全部迁移：pnpm db:migrate
import { readFileSync } from 'node:fs';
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

// Drizzle 只拿台账最新的 created_at 与 journal 的 when 比较（Number(最新) < when 就执行），决定执行还是跳过 0054 / 0055
const { entries } = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, 'utf8'));
function whenOf(tag) {
  const when = entries.find((entry) => entry.tag.endsWith(`_${tag}`))?.when;
  if (typeof when !== 'number') fail(`迁移目录的 journal 里没有 ${tag}，无法做 DEC-190 判定`);
  return when;
}
const calibrationAt = whenOf('contract_calibration');
const quarantineAt = whenOf('contract_inflight_quarantine');
const at0054 = (passed) => (passed ? '已过 0054' : '停在 0054 之前');

// DEC-190 的两份证据分别读：台账（迁移器据此跳过或重放）与库结构（0054 第一条语句加的列）。
// 台账会被截断、补录或单独恢复，业务表也会单独从旧备份恢复，所以两边各自判定，不拿一边代替另一边。
async function readMigrationState() {
  const [{ present }] = await client`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present`;
  const [ledger] = present
    ? await client`SELECT count(*)::int AS rows, max(created_at)::text AS latest FROM drizzle.__drizzle_migrations`
    : [{ rows: 0, latest: null }];
  const [{ structure }] = await client`SELECT EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'permission_admins'
      AND column_name = 'contract_configuration') AS structure`;
  const recorded = ledger.rows > 0;
  // 迁移器判定式取反：有记录且最新不早于该迁移的 when，迁移器就会跳过它，即“已应用”。0054 与 0055 共用这一口径
  const applied = (when) => recorded && Number(ledger.latest) >= when;
  return { recorded, ledger: applied(calibrationAt), quarantined: applied(quarantineAt), structure };
}

const MANUAL = 'docs/06_部署/01_部署运行手册.md §2.1';

// 迁移角色口径（手册 §2.1），全部判定都在任何 DDL 之前：
// 1) 台账与结构任一方向不一致，任何角色都拒绝：迁移器会跳过 0054 / 0055 报成功，或重放 0054 半途失败；
// 2) 已有台账记录而 0055 尚未执行（停在 0054 之前，或停在 0054）只能按 DEC-190 用特权角色并显式设
//    MIGRATE_ALLOW_PRIVILEGED_UPGRADE=1：表属主受 FORCE RLS 约束，0055 扫不到任何租户的行，跑完也是假成功。
//    0055 是纯数据迁移、没有结构标记，是否已执行只能看台账；
// 3) 其余情况必须用表属主 app_owner（非超级用户、无 BYPASSRLS），特权连接拒绝。
async function assertMigrationAllowed() {
  const state = await readMigrationState();
  if (state.ledger !== state.structure) {
    throw new Error(
      `迁移台账${at0054(state.ledger)}、库结构${at0054(state.structure)}，两者不一致，拒绝迁移（未执行任何 DDL）：` +
        `请先查明台账或业务表是否从不同时点的备份恢复（${MANUAL}）。`,
    );
  }
  const upgrade = state.recorded && !state.quarantined;
  const [role] = await client`SELECT current_user AS name, (rolsuper OR rolbypassrls) AS privileged
    FROM pg_roles WHERE rolname = current_user`;
  if (!role?.privileged) {
    if (!upgrade) return;
    throw new Error(
      `迁移台账${state.ledger ? '已过 0054、0055 待执行' : '停在 0054 之前'}，迁移连接角色 ${role?.name} ` +
        '受 FORCE RLS 约束，0055 扫不到任何租户的行，拒绝迁移（未执行任何 DDL）：' +
        `这次升级须按 DEC-190 用专用升级角色并设置 MIGRATE_ALLOW_PRIVILEGED_UPGRADE=1（${MANUAL}）。`,
    );
  }
  if (process.env.MIGRATE_ALLOW_PRIVILEGED_UPGRADE === '1' && upgrade) {
    console.warn(
      `警告：迁移连接角色 ${role.name} 是超级用户或带 BYPASSRLS；本次按 DEC-190 例外升级 0055 尚未执行的旧库，` +
        `升级后请改回表属主 app_owner（见 ${MANUAL}）。`,
    );
    return;
  }
  throw new Error(
    `迁移连接角色 ${role.name} 是超级用户或带 BYPASSRLS，拒绝迁移（未执行任何 DDL）：请改用表属主 app_owner` +
      `（${MANUAL}）。仅 0055 尚未执行的旧库升级（DEC-190）可在设置 ` +
      'MIGRATE_ALLOW_PRIVILEGED_UPGRADE=1 后用特权角色执行。',
  );
}

try {
  await assertMigrationAllowed();
  await migrate(drizzle(client), { migrationsFolder });
  console.log('迁移完成');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
