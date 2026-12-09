/**
 * 甲-3 第 3 轮 P0：机密不进终端、不进进程参数，且所有读取机密的入口行为一致。
 * 同一类问题第三轮仍在换出口出现（第 1 轮进参数、第 2 轮进终端回显），所以这里按“出口”逐个给反例：
 * - 格式错误的连接串 / 地址：迁移脚本、平台命令行、首次检查脚本、签名请求脚本的输出都不得带出其中的内容；
 * - 目标库连接串只认环境变量 TARGET_DATABASE_URL：--target-url 的各种写法（带口令、编码后的口令键、重复、等号形式）一律拒绝；
 * - 签名头不再打印：由 scripts/dev-identity-request.mjs 在进程内签名并发请求，输出里没有签名；
 * - 手册不让操作者把机密敲进终端（here-doc 写环境文件）或把生成的密钥打到终端；
 * - 第 4 轮：读机密类环境变量只走共用函数（静态守卫）；API 启动、部署检查同样不回显；
 *   两个带签名的脚本不跟随重定向、不打印响应体与 ETag 原文（只打状态、revision 与结构摘要）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { devIdentityHeaders } from '../../apps/api/src/identity.js';
import { describe, expect, it } from 'vitest';
import {
  repoRoot,
  runMigrate,
  runNode,
  runNodeAsync,
  runPlatformCli,
  startApi,
  startFakeApi,
} from './support/jia3-deploy.js';
import { uniqueSuffix } from './support/unique.js';

const MARK = `mark${uniqueSuffix().replaceAll('-', '')}`;
const malformed = (scheme: string) => `${scheme}://user:${MARK}@@@:bad host/db`;
const output = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

describe('AC-DEP-jia3 / P0：格式错误的连接串不回显', () => {
  it('pnpm db:migrate：DATABASE_URL 格式错误 → 非零退出、固定诊断、输出里没有原值', () => {
    const result = runMigrate({ DATABASE_URL: malformed('postgres') });
    expect(result.status).toBe(1);
    expect(output(result)).toContain('DATABASE_URL');
    expect(output(result)).not.toContain(MARK);
  });

  it('platform-cli：DATABASE_URL、TARGET_DATABASE_URL 格式错误 → 固定诊断，输出里没有原值', () => {
    const live = runPlatformCli(['grant-operator', '--email', 'a@example.com'], {
      DATABASE_URL: malformed('postgres'),
    });
    expect(live.status).toBe(1);
    expect(live.stderr).toContain('DATABASE_URL');
    expect(output(live)).not.toContain(MARK);

    const target = runPlatformCli(['restore', '--in', 'nonexistent.itb'], {
      DATABASE_URL: 'postgres://app_owner@127.0.0.1:1/live',
      TARGET_DATABASE_URL: malformed('postgres'),
    });
    expect(target.status).toBe(1);
    expect(target.stderr).toContain('TARGET_DATABASE_URL');
    expect(output(target)).not.toContain(MARK);
  });

  it('check-first-deploy：API_BASE_URL 格式错误 → 未通过，输出里没有原值', async () => {
    const result = await runNodeAsync(['scripts/check-first-deploy.mjs'], {
      API_BASE_URL: malformed('http'),
      FIRST_OPERATOR_USER_ID: '00000000-0000-4000-8000-000000000000',
      DEV_IDENTITY_SECRET: randomBytes(32).toString('hex'),
    });
    expect(result.status).toBe(1);
    expect(output(result)).toContain('API_BASE_URL');
    expect(output(result)).not.toContain(MARK);
  });

  it('部署检查脚本：DATABASE_URL 格式错误 → 非零退出，输出里没有原值', async () => {
    const result = await runNodeAsync(['scripts/check-deploy-target.mjs', '--phase=pre-enable', '--app-role=app'], {
      DATABASE_URL: malformed('postgres'),
    });
    expect(result.status).not.toBe(0);
    expect(output(result)).toContain('DATABASE_URL');
    expect(output(result)).not.toContain(MARK);
  });

  it('API 进程（手册 §2.5 的 server 入口）：DATABASE_URL 格式错误 → 启动失败，日志里没有原值', async () => {
    const started = startApi({ DATABASE_URL: malformed('postgres'), DEV_IDENTITY_SECRET: 'x'.repeat(40) });
    const message = await started.then(
      async (api) => (await api.stop(), '启动成功'),
      (error: Error) => error.message,
    );
    expect(message).toContain('DATABASE_URL');
    expect(message).not.toContain(MARK);
  });
});

describe('AC-DEP-jia3 / P0：读机密类环境变量只走共用函数（静态守卫）', () => {
  const SHARED = ['apps/api/src/secret-env.ts', 'scripts/lib/secret-env.mjs'];
  const SECRET_READ =
    /(process\.env|\benv)(\.|\[\s*['"])(DATABASE_URL|TARGET_DATABASE_URL|APP_DATABASE_URL|API_BASE_URL|DEV_IDENTITY_SECRET|BACKUP_ENCRYPTION_KEY)\b|process\.env\[\s*[a-z]/;

  it('apps/api/src、packages/db、scripts 里除共用函数外，没有直接读连接串 / 签名密钥 / 备份密钥的地方', () => {
    const offenders: string[] = [];
    for (const dir of ['apps/api/src', 'packages/db/src', 'packages/db/scripts', 'scripts']) {
      for (const file of readdirSync(`${repoRoot}${dir}`, { recursive: true, encoding: 'utf8' })) {
        const path = `${dir}/${file}`;
        if (!/\.(ts|mjs|js)$/.test(file) || file.includes('node_modules') || SHARED.includes(path)) continue;
        readFileSync(`${repoRoot}${path}`, 'utf8')
          .split('\n')
          .forEach((line, index) => {
            if (!/^\s*(\/\/|\*|\/\*)/.test(line) && SECRET_READ.test(line)) offenders.push(`${path}:${index + 1}`);
          });
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('AC-DEP-jia3 / P0：--target-url 不再是机密的入口，目标库只认 TARGET_DATABASE_URL', () => {
  const secret = `pw${uniqueSuffix().replaceAll('-', '')}`;
  const base = { DATABASE_URL: 'postgres://app_owner@127.0.0.1:1/live' };
  const cases: Record<string, string[]> = {
    普通口令: ['--target-url', `postgres://app_owner:${secret}@db.example.com/restore`],
    编码后的口令查询键: ['--target-url', `postgres://app_owner@db.example.com/restore?%70assword=${secret}`],
    先传带口令再传干净的: [
      '--target-url',
      `postgres://app_owner:${secret}@db.example.com/restore`,
      '--target-url',
      'postgres://app_owner@db.example.com/restore',
    ],
    等号形式: [`--target-url=postgres://app_owner:${secret}@db.example.com/restore`],
    不带口令也不再接受: ['--target-url', 'postgres://app_owner@db.example.com/restore'],
  };

  for (const [name, flags] of Object.entries(cases)) {
    it(`restore / open 遇到 ${name}：拒绝、提示 TARGET_DATABASE_URL、不回显、不继续读备份文件`, () => {
      for (const command of ['restore', 'open']) {
        const result = runPlatformCli([command, '--in', 'nonexistent.itb', ...flags], base);
        expect(result.status, command).toBe(1);
        expect(result.stderr, command).toContain('TARGET_DATABASE_URL');
        expect(result.stderr, command).not.toContain('ENOENT');
        expect(output(result), command).not.toContain(secret);
      }
    });
  }

  it('只设 TARGET_DATABASE_URL 时目标库照常通过校验（继续往下读备份文件）', () => {
    const result = runPlatformCli(['restore', '--in', 'nonexistent.itb'], {
      ...base,
      TARGET_DATABASE_URL: 'postgres://app_owner@db.example.com/restore',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ENOENT');
  });
});

describe('AC-DEP-jia3 / P0：签名由脚本在进程内完成，终端与进程参数里都没有签名', () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  const secret = randomBytes(32).toString('hex');
  const script = 'scripts/dev-identity-request.mjs';

  it('旧的“打印签名头”脚本已删除（单独运行会把可重放的签名打到终端）', () => {
    expect(existsSync(new URL('../../scripts/dev-identity-headers.mjs', import.meta.url))).toBe(false);
  });

  it('脚本带身份发请求；方法、路径、头、体原样转发；只打印状态、revision 与结构摘要，不打印响应体与 ETag 原文', async () => {
    const signature = devIdentityHeaders(secret, userId)['x-dev-identity-signature']!;
    const api = await startFakeApi(() => ({
      status: 200,
      body: { items: [1, 2], echo: signature, value: 'body-text' },
      headers: { etag: '"3"', 'x-echo': signature },
    }));
    try {
      const result = await runNodeAsync(
        [script, 'PUT', '/api/tenant/settings/x', '-H', 'If-Match: 3', '-H', 'x-tenant-id: t-1'],
        { API_BASE_URL: api.baseUrl, IDENTITY_USER_ID: userId, DEV_IDENTITY_SECRET: secret },
        '{"value":"v"}',
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('HTTP 200');
      expect(result.stdout).toContain('revision: 3');
      expect(result.stdout).toContain('items[2]');
      expect(output(result)).not.toContain('body-text');
      expect(output(result)).not.toContain('"3"');
      expect(output(result)).not.toContain(signature);
      expect(output(result)).not.toContain(secret);
      expect(api.requests).toHaveLength(1);
      const [request] = api.requests;
      expect(request).toMatchObject({ method: 'PUT', url: '/api/tenant/settings/x', body: '{"value":"v"}' });
      expect(request!.headers).toMatchObject({
        'x-dev-user-id': userId,
        'x-dev-identity-signature': signature,
        'if-match': '3',
        'x-tenant-id': 't-1',
      });
    } finally {
      await api.close();
    }
  });

  it.each([['scripts/dev-identity-request.mjs', 'GET', '/x'], ['scripts/check-first-deploy.mjs']])(
    '%s：API 返回跨源重定向 → 非零退出，不向第二个源发请求，输出里没有签名',
    async (...args) => {
      const sink = await startFakeApi(() => ({ status: 200, body: {} }));
      const api = await startFakeApi(() => ({ status: 302, body: {}, headers: { location: `${sink.baseUrl}/steal` } }));
      try {
        const result = await runNodeAsync(args, {
          API_BASE_URL: api.baseUrl,
          IDENTITY_USER_ID: userId,
          FIRST_OPERATOR_USER_ID: userId,
          DEV_IDENTITY_SECRET: secret,
        });
        expect(result.status).toBe(1);
        expect(output(result)).toContain('重定向');
        expect(sink.requests).toHaveLength(0);
        expect(output(result)).not.toContain(devIdentityHeaders(secret, userId)['x-dev-identity-signature']!);
        expect(output(result)).not.toContain(secret);
      } finally {
        await Promise.all([api.close(), sink.close()]);
      }
    },
  );

  it('响应不是 2xx 时退出码非零（调用方不会把 4xx / 5xx 当成功）；缺变量与格式错误都不回显', async () => {
    const api = await startFakeApi(() => ({ status: 403, body: { code: 'FORBIDDEN' } }));
    try {
      const env = { API_BASE_URL: api.baseUrl, IDENTITY_USER_ID: userId, DEV_IDENTITY_SECRET: secret };
      const denied = await runNodeAsync([script, 'GET', '/api/platform/command-failures'], env);
      expect(denied.status).toBe(1);
      expect(denied.stdout).toContain('HTTP 403');
    } finally {
      await api.close();
    }
    const missing = await runNodeAsync([script, 'GET', '/x'], { IDENTITY_USER_ID: userId });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('DEV_IDENTITY_SECRET');
    const bad = await runNodeAsync([script, 'GET', '/x'], {
      API_BASE_URL: malformed('http'),
      IDENTITY_USER_ID: userId,
      DEV_IDENTITY_SECRET: secret,
    });
    expect(bad.status).toBe(1);
    expect(output(bad)).not.toContain(MARK);
  });

  it('机密只走环境变量：带命令行参数形式的机密被拒绝', () => {
    const result = runNode([script, 'GET', '/x', `--secret=${secret}`], {
      API_BASE_URL: 'http://127.0.0.1:9',
      IDENTITY_USER_ID: userId,
      DEV_IDENTITY_SECRET: secret,
    });
    expect(result.status).toBe(1);
    expect(output(result)).not.toContain(secret);
  });
});

describe('AC-DEP-jia3 / P0：手册不让机密经过终端', () => {
  const manual = readFileSync(new URL('../../docs/06_部署/01_部署运行手册.md', import.meta.url), 'utf8');
  const blocks = [...manual.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].map((m) => m[1]!);

  it('不用 here-doc / cat 把口令、密钥敲进环境文件（交互终端会回显），改为先建 0600 空文件再用编辑器填', () => {
    for (const block of blocks) {
      expect(block).not.toMatch(/cat\s*>>?\s*\S*italent-deploy\.env/);
      expect(/<<-?\s*'?\w+'?/.test(block) && /(DATABASE_URL|SECRET|KEY)=/.test(block)).toBe(false);
    }
    expect(manual).toContain('install -m 600 /dev/null');
  });

  it('手册不给“把连接串填进交互命令”的模板：目标库连接串只从环境文件载入', () => {
    expect(manual).not.toMatch(/export\s+\w*DATABASE_URL=/);
  });

  it('生成随机密钥的 openssl rand 必须直接写入受限文件，不能输出到终端', () => {
    const lines = manual.split('\n').filter((line) => line.includes('openssl rand'));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line, line).toMatch(/>>\s*\S*italent-deploy\.env/);
  });

  it('手册里不再出现 --target-url 与已删除的签名头脚本，签名请求改用 dev-identity-request.mjs', () => {
    expect(manual).not.toContain('--target-url');
    expect(manual).not.toContain('dev-identity-headers');
    expect(manual).toContain('scripts/dev-identity-request.mjs');
  });
});
