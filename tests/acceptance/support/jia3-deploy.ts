/**
 * 甲-3 部署验收的公共装配：数据库计数、空库、子进程。只给 AC-DEP-jia3-* 用。
 * 口令一律经环境变量传给子进程，不进命令行参数（进程参数本机其他用户可读）。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createHttpServer, type IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createPgDb, type Db, migrationsFolder, sql, withPlatform } from '@italent/db';
import { withMigrationQuietLock } from '@italent/testkit';

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
export const apiDir = `${repoRoot}apps/api/`;

/** execute 的返回：postgres-js 是数组，PGlite 是 { rows }。 */
export function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

/** 平台层关键表的行数：拒绝路径必须“零写入”，前后各取一次比较。 */
export interface PlatformCounts {
  readonly users: number;
  readonly operators: number;
  readonly audits: number;
  readonly ledger: number;
}

export async function platformCounts(db: Db): Promise<PlatformCounts> {
  return withPlatform(db, async (tx) => {
    const [row] = rowsOf<PlatformCounts>(
      await tx.execute(sql`SELECT
        (SELECT count(*) FROM users)::int AS users,
        (SELECT count(*) FROM platform_operators)::int AS operators,
        (SELECT count(*) FROM platform_audit_events)::int AS audits,
        (SELECT count(*) FROM platform_command_ledger)::int AS ledger`),
    );
    return row!;
  });
}

export async function userExists(db: Db, email: string): Promise<boolean> {
  return withPlatform(db, async (tx) => {
    const rows = rowsOf<{ n: number }>(
      await tx.execute(sql`SELECT count(*)::int AS n FROM users WHERE email = ${email}`),
    );
    return rows[0]!.n > 0;
  });
}

/** 当前连接角色是否为非超级用户、非 BYPASSRLS（迁移角色口径）。 */
export async function connectedRoleIsRestricted(db: Db): Promise<boolean> {
  const [row] = rowsOf<{ restricted: boolean }>(
    await db.execute(
      sql`SELECT NOT (rolsuper OR rolbypassrls) AS restricted FROM pg_roles WHERE rolname = current_user`,
    ),
  );
  return row!.restricted;
}

export interface EmptyDatabase {
  readonly url: string;
  readonly name: string;
  /** 在该库内跑一条查询（用库属主连接）。 */
  query<T>(statement: string): Promise<T[]>;
  drop(): Promise<void>;
}

/** 在 TEST_DATABASE_URL 所指集群新建一个空库（库名沿用测试库前缀，残留时由 dev-db.sh 清理）。 */
export async function createEmptyDatabase(adminUrl: string): Promise<EmptyDatabase> {
  const name = `italent_t_${randomUUID().replaceAll('-', '')}`;
  const admin = createPgDb(adminUrl, { max: 1 });
  await admin.db.execute(sql.raw(`CREATE DATABASE "${name}"`));
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    name,
    query: <T>(statement: string) => queryWithUrl<T>(url.toString(), statement),
    async drop() {
      await admin.db.execute(sql.raw(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
      await admin.close();
    },
  };
}

/** 同一个库换成运行时角色 app 的连接串（开发库约定 app/app；与迁移角色 app_owner 是两个独立连接）。 */
export function runtimeRoleUrl(db: EmptyDatabase): string {
  const url = new URL(db.url);
  url.username = 'app';
  url.password = 'app';
  return url.toString();
}

/** 用给定连接串跑一条查询（独立连接，用完即关）。 */
export async function queryWithUrl<T>(url: string, statement: string): Promise<T[]> {
  const own = createPgDb(url, { max: 1 });
  try {
    return rowsOf<T>(await own.db.execute(sql.raw(statement)));
  } finally {
    await own.close();
  }
}

/** 把空库迁移到“标签以 tagSuffix 结尾的那条迁移之前”，造出一个旧版本的库（升级例外的前置状态）。 */
export async function migrateEmptyDatabaseBefore(db: EmptyDatabase, tagSuffix: string): Promise<void> {
  const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta', '_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  const cut = journal.entries.findIndex((entry) => entry.tag.endsWith(tagSuffix));
  if (cut < 0) throw new Error(`没有标签以 ${tagSuffix} 结尾的迁移`);
  const entries = journal.entries.slice(0, cut);
  const folder = mkdtempSync(join(tmpdir(), 'italent-migrations-'));
  const own = createPgDb(db.url, { max: 1 });
  try {
    mkdirSync(join(folder, 'meta'));
    writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
    for (const { tag } of entries) copyFileSync(join(migrationsFolder, `${tag}.sql`), join(folder, `${tag}.sql`));
    await withMigrationQuietLock(() => own.migrate(folder));
  } finally {
    await own.close();
    rmSync(folder, { recursive: true, force: true });
  }
}

/** 把空库一次迁移到最新（造“已升级完成”的库；不走 migrate.mjs，因为它拒绝超级用户连接）。 */
export async function migrateEmptyDatabaseFully(db: EmptyDatabase): Promise<void> {
  const own = createPgDb(db.url, { max: 1 });
  try {
    await withMigrationQuietLock(() => own.migrate(migrationsFolder));
  } finally {
    await own.close();
  }
}

/** 除显式传入的之外，不继承父进程里的数据库连接串，免得子进程误连测试管理库。 */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const { DATABASE_URL: _live, TARGET_DATABASE_URL: _target, DEV_IDENTITY_SECRET: _secret, ...rest } = process.env;
  return { ...rest, ...extra };
}

export interface RunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** 同步跑一个 node 子进程；参数只放非机密内容，机密走 env。 */
export function runNode(args: string[], env: Record<string, string>, cwd = repoRoot): RunResult {
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: childEnv(env),
    encoding: 'utf8',
    timeout: 170_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** 异步版 runNode：被测脚本要访问本进程里的假 API 时用（同步子进程会卡住本进程的事件循环）。 */
export function runNodeAsync(
  args: string[],
  env: Record<string, string>,
  stdin = '',
  cwd = repoRoot,
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env: childEnv(env) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

export interface FakeRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

/** 假 API：按请求返回预设状态与 JSON，记下收到的请求；用来验证脚本按真实状态码与响应体判定。 */
export async function startFakeApi(
  respond: (request: FakeRequest) => { status: number; body: unknown; headers?: Record<string, string> },
): Promise<{ baseUrl: string; requests: FakeRequest[]; close(): Promise<void> }> {
  const requests: FakeRequest[] = [];
  const server = createHttpServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      const request: FakeRequest = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      requests.push(request);
      const reply = respond(request);
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** 平台命令行（走源码入口，与手册里的 node dist 同一份代码）。 */
export function runPlatformCli(args: string[], env: Record<string, string>): RunResult {
  return runNode(['--conditions=@italent/source', '--import', 'tsx', 'src/ops/platform-cli.ts', ...args], env, apiDir);
}

/** `pnpm db:migrate` 实际执行的脚本。 */
export function runMigrate(env: Record<string, string>): RunResult {
  return runNode(['packages/db/scripts/migrate.mjs'], env);
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

export interface RunningApi {
  readonly baseUrl: string;
  readonly output: () => string;
  stop(): Promise<void>;
}

/** 起真实的 API 进程（server.ts），等到它打印 listening 才返回。 */
export async function startApi(env: Record<string, string>): Promise<RunningApi> {
  const port = await freePort();
  let output = '';
  const child: ChildProcess = spawn(
    process.execPath,
    ['--conditions=@italent/source', '--import', 'tsx', 'src/server.ts'],
    {
      cwd: apiDir,
      env: childEnv({
        ...env,
        PORT: String(port),
        NODE_ENV: 'development',
        HOST: '127.0.0.1',
        DEV_IDENTITY_LOCAL: '1',
      }),
    },
  );
  child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const stop = () =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
    });
  const deadline = Date.now() + 90_000;
  while (!output.includes('api listening')) {
    if (child.exitCode !== null || Date.now() > deadline) {
      await stop();
      throw new Error(`API 未能启动：${output.slice(-2000)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return { baseUrl: `http://127.0.0.1:${port}`, output: () => output, stop };
}
