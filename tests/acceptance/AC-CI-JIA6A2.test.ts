import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';

const script = 'scripts/ci/audit-prod.mjs';
const cwd = mkdtempSync(join(tmpdir(), 'audit-prod-'));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
mkdirSync(join(cwd, 'scripts/ci'), { recursive: true });
writeFileSync(
  join(cwd, 'pnpm'),
  `#!/bin/sh
[ "$*" = "audit --prod --audit-level=high --json" ] || exit 2
echo "$REPORT"
exit "$CODE"
`,
  { mode: 0o755 },
);

function run(allow: unknown[], advisories: unknown[], code = Number(advisories.length > 0)) {
  writeFileSync(join(cwd, 'scripts/ci/audit-allowlist.json'), JSON.stringify(allow));
  const REPORT = JSON.stringify({ advisories: { ...advisories }, metadata: { vulnerabilities: {} } });
  const env = { PATH: cwd, REPORT, CODE: String(code) };
  return spawnSync(process.execPath, [resolve(script)], { cwd, env, encoding: 'utf8' });
}

const entry = { package: 'left-pad', id: 'GHSA-2345-6789-cfgh', reason: '上游尚无修复版本', expires: '2099-12-31' };
const high = { module_name: 'left-pad', github_advisory_id: entry.id, severity: 'high', patched_versions: '<0.0.0' };

it('AC-CI-JIA6A2 独立执行生产依赖审计，扫描异常不能放行', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  const job = ci.split('\n  audit-prod:\n')[1]?.split(/\n {2}\S/)[0] ?? '';
  expect(job).toContain(`run: node ${script}`);
  const actions = [...job.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
  expect(actions).toHaveLength(3);
  for (const action of actions) expect(action).toMatch(/^[\w.-]+\/[\w.-]+@[a-f0-9]{40}$/);
  expect(run([], []).status).toBe(0);
  expect(run([], [], 1).status).toBe(1);
  expect(run([entry], [high], 2).status).toBe(1);
});

function blocked(message: string) {
  return { status: 1, stderr: expect.stringContaining(message) };
}

it('AC-CI-JIA6A2 只有精确匹配且无修复版的公告可豁免，不能连带放过其他高危或严重公告', () => {
  expect(run([entry], [high]).status).toBe(0);
  expect(run([], [high])).toMatchObject(blocked(entry.id));
  expect(run([entry], [{ ...high, patched_versions: '>=2' }])).toMatchObject(blocked(entry.id));
  expect(run([entry], [{ ...high, module_name: 'right-pad' }])).toMatchObject(blocked(entry.id));
  const other = { github_advisory_id: 'GHSA-2345-6789-cfgj', severity: 'critical' };
  expect(run([entry], [high, other])).toMatchObject(blocked(other.github_advisory_id));
});

it.each([
  { reason: ' ' },
  { expires: '2000-01-01' },
  { expires: '2099-02-29' },
  { id: '*' },
  { id: 'GHSA-2345-6789-cf_h' },
  { package: undefined },
  { package: '' },
  { package: 'a'.repeat(215) },
  ...['Bad Name', ' left-pad', 'left-pad ', 'left\tpad', 'left\npad', 'left\u00a0pad'].map((name) => ({
    package: name,
  })),
])('AC-CI-JIA6A2 无命中也校验白名单 %j', (invalid) =>
  expect(run([{ ...entry, ...invalid }], [])).toMatchObject(blocked('白名单')),
);

// 包名格式只查非空、≤214 字符、无空白；是否真实存在以 pnpm 报告的 module_name 逐字匹配为准。
it.each(['@demo/sample', '@demo/_sample', 'a'.repeat(214), 'left-pad', 'Sample', 'a~b', '_sample', 'node_modules'])(
  'AC-CI-JIA6A2 合法包名放行 %s',
  (name) => expect(run([{ ...entry, package: name }], []).status).toBe(0),
);

// 包名与 module_name 逐字相同才豁免，大小写不同不豁免。
it('AC-CI-JIA6A2 白名单包名大小写与报告不同时不豁免', () => {
  const upper = { ...entry, package: 'Lodash' };
  const report = { ...high, module_name: 'lodash' };
  expect(run([upper], [report])).toMatchObject(blocked(entry.id));
  expect(run([upper], [{ ...report, module_name: 'Lodash' }]).status).toBe(0);
});

const inspector = vi.hoisted(() => vi.fn());
vi.mock('node:inspector', () => ({ url: inspector }));
vi.mock('../../apps/api/src/app.js', () => ({ createApp: vi.fn() }));
vi.mock('../../apps/api/src/modules/survey360/export-runtime.js', () => ({
  exportStartupCheck: () => Promise.reject(new Error('进入字体检查')),
}));
afterEach(() => {
  vi.unstubAllEnvs();
});
it.each([
  ['production', '0.0.0.0', '调试监听'],
  [undefined, '[::]', '调试监听'],
  ['development', '0.0.0.0', '进入字体检查'],
  ['production', '127.0.0.1', '进入字体检查'],
  ['production', undefined, '进入字体检查'],
] as const)('AC-CI-JIA6A2 启动时按实际调试监听检查 %s / %s', async (env, host, expected) => {
  vi.resetModules();
  vi.stubEnv('NODE_ENV', env);
  inspector.mockReturnValue(host && `ws://${host}:9229/test`);
  await expect(import('../../apps/api/src/server.js')).rejects.toThrow(expected);
});

// 启动暂停模式（--inspect-brk / --inspect-wait）在应用代码执行前就已监听，所以拦截必须发生在 Node 启动之前：
// 入口是 sh 脚本，PATH 里放一个假 node 来观察是否真的被启动。
const launcher = resolve('apps/api/start.sh');
writeFileSync(join(cwd, 'node'), '#!/bin/sh\necho started "$@"\n', { mode: 0o755 });
const start = (args: string[], env: Record<string, string>) =>
  spawnSync('/bin/sh', [launcher, ...args], { env: { PATH: cwd, ...env }, encoding: 'utf8', timeout: 20000 });

// 生产最外层入口以手册写明的命令为准：不经 pnpm / npm（它们自身由 Node 运行），检查先于首次 Node 启动。
const manual = readFileSync('docs/06_部署/01_部署运行手册.md', 'utf8');
const entryCommand = /`(sh apps\/api\/start\.sh)`/.exec(manual)?.[1] ?? '';
const mark = join(cwd, 'node-started');
mkdirSync(join(cwd, 'bin'));
writeFileSync(join(cwd, 'bin/node'), `#!/bin/sh\necho started >> "${mark}"\n`, { mode: 0o755 });
function chain(NODE_OPTIONS: string) {
  rmSync(mark, { force: true });
  const [sh = '', ...args] = entryCommand.split(' ');
  const env = { PATH: `${cwd}/bin:/bin:/usr/bin`, NODE_ENV: 'production', NODE_OPTIONS };
  const result = spawnSync(sh, args, { env, encoding: 'utf8', timeout: 20000 });
  return { result, started: existsSync(mark) };
}

it('AC-CI-JIA6A2 手册写明生产最外层入口，并禁止经 pnpm 或直接 node 启动', () => {
  expect(entryCommand).toBe('sh apps/api/start.sh');
  expect(manual).toContain('不要通过 pnpm 的 start 脚本，也不要直接用 node 运行 dist 下的 server.js 来启动生产');
});

it.each(['--inspect-brk="0.0.0.0:9229"', '--max-old-space-size=512 "--inspect-wait=[::]"', '--inspect="[::]:0"'])(
  'AC-CI-JIA6A2 完整启动链被拒时没有任何 Node 进程启动 %s',
  (options) => {
    const { result, started } = chain(options);
    expect(result).toMatchObject({ status: 1, stderr: expect.stringContaining('调试监听') });
    expect(started).toBe(false);
  },
);

it('AC-CI-JIA6A2 完整启动链放行带双引号的回环配置', () => {
  const { result, started } = chain('--inspect="127.0.0.1:9229"');
  expect(result.status).toBe(0);
  expect(started).toBe(true);
});

it.each([
  [['--inspect-brk=0.0.0.0:0'], {}],
  [['--inspect-wait=[::]:0'], {}],
  [['--inspect=example.com:0'], {}],
  [[], { NODE_OPTIONS: '--max-old-space-size=512 --inspect-brk=0.0.0.0' }],
  [[], { NODE_OPTIONS: '--inspect-brk="0.0.0.0"' }],
  [['--inspect="[::]:0"'], {}],
  [['--inspect-wait=0.0.0.0'], { NODE_ENV: 'test' }],
])('AC-CI-JIA6A2 生产启动入口在 Node 启动前拦截全接口调试参数 %j %j', (args, env) => {
  expect(start(args, { NODE_ENV: 'production', ...env })).toMatchObject({
    ...blocked('调试监听'),
    stdout: '',
  });
});

it.each([
  [['--inspect-brk'], 'production'],
  [['--inspect=127.0.0.1:9229'], 'production'],
  [['--inspect="127.0.0.1:9229"'], 'production'],
  [['--inspect-wait=localhost:0'], 'production'],
  [['--inspect=[::1]:0'], 'production'],
  [['--inspect=9230'], 'production'],
  [['--inspect-port=0.0.0.0:9229'], 'production'],
  [['--inspect-brk=0.0.0.0:0'], 'development'],
  [[], 'production'],
])('AC-CI-JIA6A2 回环监听、开发环境和未开启调试的启动正常放行 %j %s', (args, NODE_ENV) => {
  expect(start(args, { NODE_ENV })).toMatchObject({ status: 0, stdout: expect.stringContaining('started') });
});
