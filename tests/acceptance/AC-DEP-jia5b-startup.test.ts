import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, it } from 'vitest';
import { LOCAL_DEMO_DIR } from '../../apps/api/src/database.js';
import { apiDir } from './support/jia3-deploy.js';

const docker = `
case "$*" in
  "compose -f deploy/compose.example.yml up "*--force-recreate*--wait*" api") step=up ;;
  *"exec -T api node -e "*127.0.0.1:3000/readyz*) step=readyz ;;
  *"exec -T proxy nginx -t") step=config ;;
  *"exec -T proxy nginx -s reload") step=reload ;;
  *) exit 90 ;;
esac
echo "$step" >>calls
if [ "$SCENARIO" = "$step" ]; then exit 7; fi
`;
const curl = `
echo curl >>calls
case "$*" in
  *"--resolve synthetic.example.com:443:127.0.0.1"*"https://synthetic.example.com/api/auth/session") ;;
  *) exit 91 ;;
esac
case "$SCENARIO" in
  offline) exit 7 ;;
  gateway) printf '<html>bad gateway</html>\\n502'; exit 0 ;;
  wrong) printf '{"error":{"code":"OTHER"}}\\n401'; exit 0 ;;
  wrongstatus) printf '{"error":{"code":"UNAUTHENTICATED"}}\\n200'; exit 0 ;;
  spa) printf '<html>index</html>\\n200'; exit 0 ;;
  invalid) printf 'not-json\\n401'; exit 0 ;;
  recover)
    if [ ! -f attempted ]; then
      : >attempted
      printf '<html>bad gateway</html>'
      # 旧命令的 --retry 将两次响应体写入同一个 stdout。
      case "$*" in *--retry*) ;; *) printf '\\n502'; exit 0 ;; esac
    fi ;;
esac
printf '{"error":{"code":"UNAUTHENTICATED"}}\\n401'
`;

function runCheck(scenario: string) {
  const manual = readFileSync(new URL('../../docs/06_部署/01_部署运行手册.md', import.meta.url), 'utf8');
  const section = manual.split('### 容器收集与保留')[1]!.split('### ')[0]!;
  const commands = section.split('```sh')[1]!.split('```')[0]!;
  const dir = mkdtempSync(join(tmpdir(), 'jia5b-'));
  try {
    for (const [name, body] of Object.entries({ docker, curl, sleep: 'echo sleep >>calls' })) {
      writeFileSync(join(dir, name), '#!/bin/sh\n' + body, { mode: 0o700 });
    }
    // 直接执行整个代码块，保留最后一条命令的退出码。jq 使用运行环境的真实程序。
    const result = spawnSync('sh', ['-c', commands], {
      cwd: dir,
      env: { PATH: dir + delimiter + process.env.PATH, SCENARIO: scenario },
      input: 'synthetic.example.com\n',
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    const calls = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
    return { status: result.status, passed: result.stdout.includes('检查通过'), calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const preparation = ['up', 'readyz', 'config', 'reload'];
it.each(preparation)('AC-DEP-jia5b R2 容器轮转 %s 失败，整块非零退出并立即停止', (step) => {
  const result = runCheck(step);
  expect(result.status).not.toBe(0);
  expect(result.passed).toBe(false);
  expect(result.calls).toEqual(preparation.slice(0, preparation.indexOf(step) + 1));
});

it.each([
  ['ok', true, 1],
  ['recover', true, 2],
  ['offline', false, 3],
  ['gateway', false, 3],
  ['wrong', false, 3],
  ['wrongstatus', false, 3],
  ['spa', false, 3],
  ['invalid', false, 3],
] as const)('AC-DEP-jia5b R2 代理检查 %s 只判当次响应，整块退出码和提示一致', (scenario, pass, attempts) => {
  const result = runCheck(scenario);
  expect(result.status === 0).toBe(pass);
  expect(result.passed).toBe(pass);
  expect(result.calls).toEqual([
    ...preparation,
    'curl',
    ...Array(attempts - 1)
      .fill(['sleep', 'curl'])
      .flat(),
  ]);
});

it('AC-DEP-jia5b B5 development 真实 PGlite 启动逐行输出 JSON，原样保留监听地址', async () => {
  const dir = join(LOCAL_DEMO_DIR, randomUUID());
  const child = spawn(process.execPath, ['--conditions=@italent/source', '--import', 'tsx', 'src/server.ts'], {
    cwd: apiDir,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'development',
      DEV_IDENTITY_SECRET: randomUUID(),
      LOCAL_PGLITE_DIR: dir,
      PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60000,
    killSignal: 'SIGKILL',
  });
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
    if (!child.killed && /api listening on http:.*\n/.test(stdout)) child.kill('SIGTERM');
  });
  try {
    const [code] = await once(child, 'close');
    expect(code).toBe(0);
    // F656-server 以首个空白结束 URL，JSON 的引号不能被读进端口。
    const base = stdout.match(/http:\/\/\S+/)?.[0];
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const records = (stdout + stderr)
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(records).toContainEqual(expect.objectContaining({ message: expect.stringContaining('PGlite') }));
    expect(records).toContainEqual(
      expect.objectContaining({
        level: 'info',
        message: `api listening on ${base} `,
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 70000);
