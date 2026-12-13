import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import { drizzle as drizzlePg } from 'drizzle-orm/postgres-js';
import { migrate as migratePg } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { trackTransactionCommits } from './after-commit.js';
import { guardTransactions } from './pg-transaction-guard.js';
import * as schema from './schema/index.js';

/** 迁移目录（包内 `migrations/`，源码与 dist 运行时都从包根解析）。 */
export const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url));

/** 与驱动无关的数据库句柄：业务代码只依赖这个类型，便于 PGlite / 真 PG 互换。 */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface DbHandle {
  readonly db: Db;
  readonly driver: 'pg' | 'pglite';
  /** 本进程连接池上限（仅真 PG；PGlite 单连接不报）。 */
  readonly poolMax?: number;
  /** 本进程连接池实际写进连接的 application_name（仅真 PG 且设置了 applicationName；指标据此只数本进程的会话）。 */
  readonly applicationName?: string;
  /** 执行迁移；folder 默认包内迁移目录（升级测试可传只含前一部分迁移的目录）。 */
  migrate(folder?: string): Promise<void>;
  close(): Promise<void>;
}

/** application_name 最长 63 字节，超长会被服务端静默截断；基础名留 50 字节，加 `#` 与 12 位十六进制后缀共 13 字节。 */
const BASE_NAME_MAX_BYTES = 50;

/**
 * 连接名只在这里确定一次（甲-5c1 第 3 轮）：postgres.js 会让 URL 查询参数里的 application_name 覆盖连接选项，
 * 所以先把它从 URL 取出（取出后 URL 里不再带该参数），与选项合并成唯一的最终名称，再只通过连接选项下发。
 * 同时出现时沿用驱动原有优先级：URL 参数优先。
 * perProcessName 时：基础名按码点规范化为可见 ASCII（非 ASCII 一律换成 `_`，服务端不会再改写），
 * 截到 50 字节（ASCII 下字节数 = 字符数，不会切开多字节字符），再追加进程专属后缀。
 */
function resolveApplicationName(
  url: string,
  options: { applicationName?: string; perProcessName?: boolean },
): { cleanUrl: string; applicationName: string | undefined } {
  const queryAt = url.indexOf('?');
  let cleanUrl = url;
  let fromUrl: string | undefined;
  if (queryAt >= 0) {
    const params = new URLSearchParams(url.slice(queryAt + 1));
    fromUrl = params.get('application_name') || undefined;
    if (params.has('application_name')) {
      params.delete('application_name');
      const rest = params.toString();
      cleanUrl = rest ? `${url.slice(0, queryAt)}?${rest}` : url.slice(0, queryAt);
    }
  }
  const base = fromUrl ?? options.applicationName;
  if (!base || !options.perProcessName) return { cleanUrl, applicationName: base };
  const ascii = Array.from(base, (ch) => (/^[\x20-\x7e]$/.test(ch) ? ch : '_')).join('');
  return {
    cleanUrl,
    applicationName: `${ascii.slice(0, BASE_NAME_MAX_BYTES)}#${randomBytes(6).toString('hex')}`,
  };
}

/**
 * 连接真 PostgreSQL（生产与 `test:pg`）。
 * applicationName：写进连接的 application_name（pg_stat_activity 可见）。API 与后台进程设为 `italent-api:<版本>`，
 * F-082 的部署检查脚本据此确认目标库上已没有应用连接（契约 §6.5，DEC-386）。
 * perProcessName：在 application_name 后追加本进程专属后缀（`<名称>#<12 位十六进制>`，前缀不变，部署检查照常按前缀数），
 * 让 pg_stat_activity 能区分“本进程的池”和同库同角色的其他实例（甲-5c1 指标）；只有长驻 API 进程需要。
 */
export function createPgDb(
  url: string,
  options: { max?: number; applicationName?: string; perProcessName?: boolean } = {},
): DbHandle {
  const { cleanUrl, applicationName } = resolveApplicationName(url, options);
  const client = guardTransactions(
    postgres(cleanUrl, {
      max: options.max ?? 10,
      onnotice: () => undefined,
      ...(applicationName ? { connection: { application_name: applicationName } } : {}),
    }),
  );
  const db = drizzlePg(client, { schema });
  return {
    db: trackTransactionCommits(db as unknown as Db),
    driver: 'pg',
    poolMax: options.max ?? 10,
    ...(applicationName ? { applicationName } : {}),
    migrate: (folder = migrationsFolder) => migratePg(db, { migrationsFolder: folder }),
    close: () => client.end(),
  };
}

/**
 * 打开落盘的 PGlite（本地演示 F-025）：数据目录不存在时自动创建，加载迁移所需的 btree_gist。
 * 动态 import：只有调用方（apps/api 的开发环境分支）走到这里才加载 PGlite。
 */
export async function openPgliteDir(dataDir: string): Promise<DbHandle> {
  const [{ PGlite }, { btree_gist }] = await Promise.all([
    import('@electric-sql/pglite'),
    import('@electric-sql/pglite/contrib/btree_gist'),
  ]);
  mkdirSync(dataDir, { recursive: true });
  return createPgliteDb(await PGlite.create(dataDir, { extensions: { btree_gist } }));
}

/** 包装一个已创建的 PGlite 实例（调用方负责加载 btree_gist 等扩展）。 */
export function createPgliteDb(client: PGlite): DbHandle {
  const db = drizzlePglite(client, { schema });
  return {
    db: trackTransactionCommits(db as unknown as Db),
    driver: 'pglite',
    migrate: (folder = migrationsFolder) => migratePglite(db, { migrationsFolder: folder }),
    close: () => client.close(),
  };
}
