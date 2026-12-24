import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { LOCAL_DEMO_DIR } from '../../apps/api/src/database.js';
import { apiDir } from './support/jia3-deploy.js';

it('AC-DEP-jia5b R1 容器轮转先等 API 就绪，重载代理后从 HTTPS 验证真实 API 响应', () => {
  const manual = readFileSync(new URL('../../docs/06_部署/01_部署运行手册.md', import.meta.url), 'utf8');
  const section = manual.split('### 容器收集与保留')[1]!.split('### ')[0]!;
  const commands = section.split('```sh')[1]!.split('```')[0]!;
  expect(commands).toMatch(/--force-recreate.*--wait.*api[\s\S]*\/readyz[\s\S]*proxy nginx -s reload/);
  expect(commands).toMatch(/nginx -s reload[\s\S]*curl[\s\S]*:443:127\.0\.0\.1[\s\S]*\/api\/auth\/session/);
  expect(commands).toContain('401');
  expect(commands).toContain('UNAUTHENTICATED');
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
