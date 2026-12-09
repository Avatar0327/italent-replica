// 对 DATABASE_URL 指向的库执行全部迁移：pnpm db:migrate
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('缺少环境变量 DATABASE_URL（见 .env.example）');
  process.exit(1);
}
// 与应用进程同一前缀（italent-api:<APP_VERSION>）：F-082 的部署检查脚本按它数目标库上的应用连接
const applicationName = `italent-api:${process.env.APP_VERSION?.trim() || 'dev'}`;
const client = postgres(url, { max: 1, onnotice: () => undefined, connection: { application_name: applicationName } });
try {
  // 迁移角色口径（手册 §2.1）：常规迁移用表属主 app_owner（非超级用户、无 BYPASSRLS），建出的表才归它，
  // 之后 platform-cli（拒绝特权角色）与升级才能继续用同一个角色。仅 DEC-190 的 0054 之前升级例外，故只告警不拒绝。
  const [role] = await client`SELECT current_user AS name, (rolsuper OR rolbypassrls) AS privileged
    FROM pg_roles WHERE rolname = current_user`;
  if (role?.privileged) {
    console.warn(
      `警告：迁移连接角色 ${role.name} 是超级用户或带 BYPASSRLS；常规部署应改用表属主 app_owner ` +
        '（见 docs/06_部署/01_部署运行手册.md §2.1）。仅已有租户数据的库从 0054 之前升级那一次允许特权角色。',
    );
  }
  await migrate(drizzle(client), { migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)) });
  console.log('迁移完成');
} finally {
  await client.end();
}
