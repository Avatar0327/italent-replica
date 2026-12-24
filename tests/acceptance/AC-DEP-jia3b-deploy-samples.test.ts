/**
 * 甲-3b（v1.0 必须·部署形态余项）：生产部署形态的样例文件与手册 §2.6 的静态核对。
 * 作用对象：复刻系统。不起容器、不连真实云：只核对 deploy/ 下样例与手册文字是否满足卡片要求。
 * 断言一律按“生效指令”判（续行、JSON 形式 COPY、多键赋值、后写覆盖前写、子 location 覆盖父级头），
 * 分析器在 support/deploy-samples.ts；每个审查给出的反例都以“改一处样例文本”的方式加进回归，必须被判红：
 * - AC-DEP-jia3b-01 Dockerfile：非 root、不带 .env、构建上下文挡住机密、终态不含工作区源码与测试；
 * - AC-DEP-jia3b-02 nginx：301、HSTS、覆盖 X-Forwarded-For、同域、登录限频的 429 契约与地址聚合口径；
 * - AC-DEP-jia3b-03 systemd 与 compose：机密只走环境文件 / Secret、Secret 源文件在仓库外、所有服务的键；
 * - AC-DEP-jia3b-04 环境文件模板能过真实的 360 密钥解析、键名都在 .env.example、仓库未跟踪 .env；
 * - AC-DEP-jia3b-05 手册 §2.6：拓扑、域名、容器空库初始化、机密清单、已知限制。
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { clientBucket } from '../../apps/api/src/modules/survey360/client-ip.js';
import { parseCredentialConfig } from '../../apps/api/src/modules/survey360/credential-config.js';
import {
  SECRET_PATHS,
  composeProblems,
  dockerfileProblems,
  dockerignorePatterns,
  dockerignored,
  evalMap,
  mapRules,
  nginxProblems,
  parseCompose,
  parseNginx,
  pruneRun,
  unitProblems,
} from './support/deploy-samples.js';
import { uniqueSuffix } from './support/unique.js';

const root = new URL('../../', import.meta.url);
const repoRoot = resolve(root.pathname);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');
const exists = (path: string): boolean => existsSync(new URL(path, root));

const DOCKERFILE = 'deploy/api.Dockerfile';
const DOCKERIGNORE = 'deploy/api.Dockerfile.dockerignore';
const COMPOSE = 'deploy/compose.example.yml';
const UNIT = 'deploy/italent-api.service';
const NGINX = 'deploy/nginx.conf.example';
const SAMPLES = [DOCKERFILE, DOCKERIGNORE, COMPOSE, UNIT, NGINX];

const exampleKeys = new Set([...read('.env.example').matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]!));
const appKeys = new Set([...exampleKeys, 'NODE_ENV', 'PORT']);

const manualText = read('docs/06_部署/01_部署运行手册.md');
const sectionStart = manualText.search(/^### 2\.6 生产部署形态/m);
const section = (() => {
  if (sectionStart < 0) return '';
  const rest = manualText.slice(sectionStart + 3);
  const next = rest.search(/^#{1,3} /m);
  return manualText.slice(sectionStart, next < 0 ? undefined : sectionStart + 3 + next);
})();

/** 把样例文本里的一处改掉；找不到要改的原文就报错，防止反例用例因为原文变了而空转通过。 */
function mutate(text: string, from: string | RegExp, to: string): string {
  const out = text.replace(from, to);
  if (out === text) throw new Error(`反例没有命中样例原文：${String(from)}`);
  return out;
}
const flagged = (problems: string[], word: string): boolean => problems.some((p) => p.includes(word));

/** 把手册首检步骤里的 bash 代码块取出来，去掉列表缩进，<userId> 换成占位值，原样交给 sh 去跑。 */
function firstCheckScript(step: string): string {
  const body = /```bash\n([\s\S]*?)```/.exec(step)?.[1] ?? '';
  const indent = /^ */.exec(body)?.[0].length ?? 0;
  return body
    .split('\n')
    .map((line) => line.slice(indent))
    .join('\n')
    .replace('<userId>', 'u1');
}

interface StepRun {
  readonly code: number | null;
  readonly log: string[];
  readonly envLeft: boolean;
  /** 手册步骤自己退出用了多久；被测试框架到点强杀的（说明脚本自己没能退出）记 harnessKilled。 */
  readonly elapsedMs: number;
  readonly harnessKilled: boolean;
  /** 每次 docker rm 被调用时，密钥文件当时还在不在（env-present=yes/no） */
  readonly rmSawEnv: string[];
}

interface RunOpts {
  flags: string[];
  probe: 'ok' | 'hang';
  runFails?: boolean;
  checkExit?: number;
  /** 宿主机上的 docker exec 自己挂起（连容器里的 node 都没启动） */
  execHang?: boolean;
  /** docker rm -f 挂起，并且忽略 TERM（只能靠 timeout -k 的 KILL 收掉） */
  rmHang?: boolean;
  /** 第 7 轮：宿主机 docker exec 探针在脚本启动后这么多秒才开始成功（模拟晚就绪） */
  readyAfterS?: number;
  /** 模拟时钟：就绪探针成功时，date 已经走过了总截止 */
  clockJump?: boolean;
  limitMs?: number;
}

/** GNU coreutils timeout 的最小垫片（macOS 没有）：timeout [-k 秒] 秒数 命令…，到时给整组发 TERM，再过 -k 秒发 KILL，超时退出 124。 */
const TIMEOUT_SHIM = `#!${process.execPath}
const { spawn } = require('node:child_process');
let args = process.argv.slice(2);
let grace = 0;
if (args[0] === '-k') { grace = Number(args[1]); args = args.slice(2); }
const secs = Number(args[0]);
const cmd = args.slice(1);
const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', detached: true });
let timedOut = false;
const send = (sig) => { try { process.kill(-child.pid, sig); } catch {} };
const timer = setTimeout(() => {
  timedOut = true;
  send('SIGTERM');
  if (grace > 0) setTimeout(() => send('SIGKILL'), grace * 1000);
}, secs * 1000);
// 第 7 轮：与 GNU 一致，被管命令独立成组（setpgid），外层进程组收到的信号不转发进去；只靠到点 TERM / -k KILL 收口
child.on('error', () => process.exit(127));
child.on('close', (code, sig) => {
  clearTimeout(timer);
  process.exit(timedOut ? 124 : (code ?? 128 + (sig === 'SIGKILL' ? 9 : 15)));
});
`;
const hasRealTimeout = (): boolean => spawnSync('sh', ['-c', 'command -v timeout']).status === 0;
/** 第 8 轮：把本次用的是真 timeout 还是垫片写进 CI 日志（只在第一次决定时输出一次；直接写 fd 2，通过的用例 console 不显示） */
let timeoutEvidenceLogged = false;
function logTimeoutEvidence(): void {
  if (timeoutEvidenceLogged) return;
  timeoutEvidenceLogged = true;
  const found = spawnSync('sh', ['-c', 'command -v timeout'], { encoding: 'utf8' });
  const path = found.status === 0 ? found.stdout.trim() : '(无，改用测试垫片)';
  writeSync(2, `[jia3b-r8] timeout=${path} shim=${found.status === 0 ? 'no' : 'yes'}\n`);
}

/** 在 sh 里真跑手册步骤：docker 换成桩（记调用；容器探针转成本机 node 去探测假的 /healthz 服务）。 */
async function runFirstCheck(step: string, opts: RunOpts): Promise<StepRun> {
  const dir = mkdtempSync(join(tmpdir(), `jia3b-r5-${uniqueSuffix()}-`));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const log = join(dir, 'docker.log');
    const stub = [
      '#!/bin/sh',
      'echo "$*" >> "$STUB_LOG"',
      'case "$1" in',
      '  rm) echo "env-present=$([ -e "$HOME/italent-dev-check.env" ] && echo yes || echo no)" >> "$STUB_DIR/rm.state"',
      '      [ -z "$STUB_RM_HANG" ] || { trap "" TERM; exec sleep 600; }',
      '      [ -z "$STUB_RUN_FAIL" ] || exit 43; exit 0 ;;',
      '  exec) [ -z "$STUB_EXEC_HANG" ] || exec sleep 600',
      '      [ -z "$STUB_READY_AT" ] || [ "$(date +%s)" -ge "$STUB_READY_AT" ] || exit 1; shift 2; exec "$@" ;;',
      '  compose)',
      '    case "$*" in',
      '      *" run -d "*) [ -z "$STUB_RUN_FAIL" ] || exit 1; exit 0 ;;',
      '      *check-first-deploy*) exit "${STUB_CHECK_EXIT:-0}" ;;',
      '    esac ;;',
      'esac',
    ].join('\n');
    writeFileSync(join(bin, 'docker'), stub, { mode: 0o755 });
    // 探针里写死的 127.0.0.1:3000 换成假服务的端口，其余（超时写法）原样执行
    writeFileSync(
      join(bin, 'node'),
      [
        '#!/bin/sh',
        'code=$(printf %s "$2" | sed "s/127.0.0.1:3000/127.0.0.1:$STUB_PORT/")',
        `exec ${process.execPath} -e "$code"`,
      ].join('\n'),
      { mode: 0o755 },
    );
    logTimeoutEvidence();
    if (!hasRealTimeout()) writeFileSync(join(bin, 'timeout'), TIMEOUT_SHIM, { mode: 0o755 });
    if (opts.clockJump) {
      // 第一次取时间（算总截止）得 1000，之后每次都得 1056：就绪成功时已过截止 1055
      const clock = [
        '#!/bin/sh',
        'f="$STUB_DIR/date.count"; n=$(cat "$f" 2>/dev/null || echo 0); echo $((n + 1)) > "$f"',
      ];
      clock.push('if [ "$n" -eq 0 ]; then echo 1000; else echo 1056; fi');
      writeFileSync(join(bin, 'date'), clock.join('\n'), { mode: 0o755 });
    }
    const editor = join(dir, 'editor');
    writeFileSync(editor, '#!/bin/sh\necho "DEV_IDENTITY_SECRET=placeholder-value" > "$1"\n', { mode: 0o755 });
    const server = createServer((_req, res) => {
      if (opts.probe === 'ok') res.end('ok');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const env = {
      PATH: `${bin}:${process.env['PATH'] ?? ''}`,
      HOME: dir,
      EDITOR: editor,
      STUB_LOG: log,
      STUB_DIR: dir,
      ...(opts.execHang ? { STUB_EXEC_HANG: '1' } : {}),
      ...(opts.rmHang ? { STUB_RM_HANG: '1' } : {}),
      ...(opts.readyAfterS ? { STUB_READY_AT: String(Math.floor(Date.now() / 1000) + opts.readyAfterS) } : {}),
      STUB_PORT: String((server.address() as AddressInfo).port),
      ...(opts.runFails ? { STUB_RUN_FAIL: '1' } : {}),
      ...(opts.checkExit ? { STUB_CHECK_EXIT: String(opts.checkExit) } : {}),
    };
    const child = spawn('sh', [...opts.flags, '-c', firstCheckScript(step)], { cwd: dir, env, detached: true });
    const lines = (): string[] => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
    const started = Date.now();
    let harnessKilled = false;
    const code = await new Promise<number | null>((done) => {
      child.on('close', done);
      const limit = started + (opts.limitMs ?? 15_000);
      const timer = setInterval(() => {
        if (Date.now() > limit) {
          clearInterval(timer);
          harnessKilled = true;
          process.kill(-child.pid!, 'SIGTERM');
        }
      }, 100);
      child.on('close', () => clearInterval(timer));
    });
    const elapsedMs = Date.now() - started;
    try {
      process.kill(-child.pid!, 'SIGKILL'); // 收尾：别让桩留下的 sleep 滞留
    } catch {
      /* 整组已退出 */
    }
    await new Promise((done) => server.close(done));
    const stateFile = join(dir, 'rm.state');
    const rmSawEnv = existsSync(stateFile) ? readFileSync(stateFile, 'utf8').split('\n').filter(Boolean) : [];
    return {
      code,
      log: lines(),
      envLeft: existsSync(join(dir, 'italent-dev-check.env')),
      elapsedMs,
      harnessKilled,
      rmSawEnv,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('AC-DEP-jia3b-01 / API 的 Dockerfile', () => {
  const docker = read(DOCKERFILE);
  const ignore = read(DOCKERIGNORE);
  const check = (d = docker, i = ignore): string[] => dockerfileProblems(d, i, appKeys);

  it('样例文件都在 deploy/ 下', () => {
    expect(SAMPLES.filter((path) => !exists(path))).toEqual([]);
  });

  it('生效指令全部合规：非 root、不带 .env、终态只从构建阶段拷、键都在 .env.example、入口与探针在', () => {
    expect(check()).toEqual([]);
  });

  it('构建上下文：.env 与机密目录在任何位置都被 .dockerignore 挡住，忽略文件按 <Dockerfile>.dockerignore 命名', () => {
    const patterns = dockerignorePatterns(ignore);
    expect(SECRET_PATHS.filter((path) => !dockerignored(patterns, path))).toEqual([]);
    expect(DOCKERIGNORE).toBe(`${DOCKERFILE}.dockerignore`);
  });

  describe('反例（审查给出的写法，必须判红）', () => {
    it('续行写的 USER root', () => {
      expect(flagged(check(mutate(docker, 'USER node', 'USER node\nUSER \\\n    root')), 'USER')).toBe(true);
    });

    it('JSON 形式的 COPY 拷 .env', () => {
      expect(flagged(check(mutate(docker, 'COPY . .', 'COPY . .\nCOPY [".env", "/app/.env"]')), '拷环境文件')).toBe(
        true,
      );
    });

    it('.dockerignore 重新包含 .env 之后，COPY . . 会把它带进上下文', () => {
      expect(flagged(check(docker, `${ignore}\n!.env\n`), '构建上下文会带入 .env')).toBe(true);
    });

    it('.dockerignore 里任何 ! 重新包含都判红（含 ./ 前缀与 secrets 深层例外），样例本来就不需要', () => {
      for (const rule of ['!./.env', '!deploy/secrets/keep.txt', '!**/secrets/ok', '! .env']) {
        expect(flagged(check(docker, `${ignore}\n${rule}\n`), '重新包含'), rule).toBe(true);
      }
    });

    it('.dockerignore 的清理顺序与 docker 一致：先 clean 再去前导斜杠，/../.env 与 /./.env 都就是 .env', () => {
      for (const rule of ['/../.env', '/./.env', '//.env']) expect(dockerignored([rule], '.env'), rule).toBe(true);
    });

    it('.dockerignore 只写根目录的 secrets，挡不住 deploy/secrets', () => {
      expect(flagged(check(docker, mutate(ignore, '**/secrets', 'secrets')), 'deploy/secrets')).toBe(true);
    });

    it('多键 ENV：夹带不在 .env.example 的键，或给机密键赋值', () => {
      const unknown = mutate(docker, 'ENV PORT=3000', 'ENV PORT=3000 FOO_BAR=1');
      expect(flagged(check(unknown), 'FOO_BAR')).toBe(true);
      const secret = mutate(
        docker,
        'ENV NODE_ENV=production',
        'ENV NODE_ENV=production \\\n    SURVEY360_THROTTLE_KEY=x',
      );
      expect(flagged(check(secret), '机密键')).toBe(true);
      expect(
        flagged(check(mutate(docker, 'ENV PORT=3000', 'ENV PORT 3000\nENV DB_PASSWORD hunter2')), 'DB_PASSWORD'),
      ).toBe(true);
      expect(flagged(check(mutate(docker, 'ENV PORT=3000', 'ENV PORT=3000\nARG API_TOKEN')), 'API_TOKEN')).toBe(true);
    });

    it('终态直接从构建上下文拷，或用 ADD 取远程文件', () => {
      const final = mutate(docker, 'USER node', 'COPY . /app\nUSER node');
      expect(flagged(check(final), '终态阶段从构建上下文直接拷')).toBe(true);
      expect(
        flagged(check(mutate(docker, 'USER node', 'ADD https://example.com/x.tgz /app\nUSER node')), '远程文件'),
      ).toBe(true);
    });

    it('终态丢了存活探针或入口', () => {
      expect(flagged(check(mutate(docker, '/healthz', '/health')), '探针')).toBe(true);
      expect(flagged(check(mutate(docker, 'CMD ["sh", "./start.sh"]', 'CMD ["sh", "./other.sh"]')), '入口')).toBe(true);
    });
  });

  describe('工作区依赖收窄（终态不带 @italent/* 的源码与测试）', () => {
    const dirs: string[] = [];
    afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

    /** 按 pnpm deploy --legacy 的真实布局造夹具：.pnpm 里是注入的包副本，node_modules/@italent 下是软链。 */
    function fixture(extra: (pkgDir: string) => void = () => {}): string {
      const out = mkdtempSync(join(tmpdir(), 'jia3b-prune-'));
      dirs.push(out);
      const pkg = join(out, 'node_modules/.pnpm/@italent+domain@file+packages+domain/node_modules/@italent/domain');
      for (const sub of ['src/a', 'dist']) mkdirSync(join(pkg, sub), { recursive: true });
      writeFileSync(join(pkg, 'src/index.ts'), 'export {};\n');
      writeFileSync(join(pkg, 'src/a/x.test.ts'), 'export {};\n');
      writeFileSync(join(pkg, 'dist/index.js'), 'export {};\n');
      writeFileSync(join(pkg, 'package.json'), '{}');
      writeFileSync(join(pkg, 'tsconfig.json'), '{}');
      mkdirSync(join(out, 'node_modules/@italent'), { recursive: true });
      symlinkSync(pkg, join(out, 'node_modules/@italent/domain'));
      // 第三方依赖自带的 src 与测试（真实输出里有上千个）不是工作区源码，收窄命令不能因此失败。
      const vendor = join(out, 'node_modules/.pnpm/left-pad@1.0.0/node_modules/left-pad');
      mkdirSync(join(vendor, 'src'), { recursive: true });
      writeFileSync(join(vendor, 'src/index.js'), 'export {};\n');
      writeFileSync(join(vendor, 'src/index.test.js'), 'export {};\n');
      mkdirSync(join(out, 'dist'), { recursive: true });
      mkdirSync(join(out, 'assets'), { recursive: true });
      extra(pkg);
      return out;
    }
    const run = (out: string): number => {
      const script = pruneRun(docker);
      expect(script, '构建阶段要有收窄工作区依赖的 RUN').toBeDefined();
      try {
        execFileSync('sh', ['-c', script!.replaceAll('/out', out)], { stdio: 'pipe' });
        return 0;
      } catch (error) {
        return (error as { status: number }).status;
      }
    };

    it('执行 Dockerfile 里的收窄命令后：src、tsconfig 没了，dist 与 package.json 在，且没有任何 *.test.* 与 src 文件', () => {
      const out = fixture();
      expect(run(out)).toBe(0);
      const pkg = join(out, 'node_modules/@italent/domain');
      expect(existsSync(join(pkg, 'src'))).toBe(false);
      expect(existsSync(join(pkg, 'tsconfig.json'))).toBe(false);
      expect(existsSync(join(pkg, 'dist/index.js'))).toBe(true);
      expect(existsSync(join(pkg, 'package.json'))).toBe(true);
    });

    it('API 自己的 dist 里混进测试文件时同样失败', () => {
      const out = fixture();
      writeFileSync(join(out, 'dist/leak.test.js'), 'export {};\n');
      expect(run(out)).not.toBe(0);
    });

    it('收窄之后仍有测试文件（例如混进 dist）时，构建阶段失败而不是悄悄带进终态', () => {
      const out = fixture((pkg) => writeFileSync(join(pkg, 'dist/leak.test.js'), 'export {};\n'));
      expect(run(out)).not.toBe(0);
    });
  });
});

describe('AC-DEP-jia3b-02 / 反向代理样例（nginx）', () => {
  const nginx = read(NGINX);

  it('生效配置合规：301、HSTS、覆盖 X-Forwarded-For、/api 转发、单页回退、同域、无 CORS、登录限频契约', () => {
    expect(nginxProblems(nginx)).toEqual([]);
  });

  it('证书路径是占位，不含真实证书', () => {
    expect(nginx).toMatch(/ssl_certificate\s+\/etc\/ssl\/italent\/fullchain\.pem/);
    expect(nginx).toMatch(/ssl_certificate_key\s+\/etc\/ssl\/italent\/privkey\.pem/);
    expect(nginx).not.toMatch(/BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE)/);
  });

  describe('反例（必须判红）', () => {
    const apiLocation = 'location /api/ {';
    it('子 location 写了 proxy_set_header 后，父级的 X-Forwarded-For 覆盖整体失效', () => {
      const bad = mutate(nginx, apiLocation, `${apiLocation}\n        proxy_set_header X-Request-Source web;`);
      expect(flagged(nginxProblems(bad), '多出 server > location /api/ > proxy_set_header X-Request-Source')).toBe(
        true,
      );
    });

    it('追加而不是覆盖 X-Forwarded-For，或不保留 Host', () => {
      expect(
        flagged(
          nginxProblems(mutate(nginx, 'X-Forwarded-For $remote_addr', 'X-Forwarded-For $proxy_add_x_forwarded_for')),
          '多出 server > proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for',
        ),
      ).toBe(true);
      expect(
        flagged(
          nginxProblems(mutate(nginx, 'proxy_set_header Host $host;', 'proxy_set_header Host $proxy_host;')),
          '缺少 server > proxy_set_header Host $host',
        ),
      ).toBe(true);
    });

    it('子 location 写了 add_header 后，父级的 HSTS 失效', () => {
      const bad = mutate(nginx, 'location / {', 'location / {\n        add_header Cache-Control no-store;');
      expect(flagged(nginxProblems(bad), '多出 server > location / > add_header Cache-Control')).toBe(true);
    });

    it('80 端口不是 301，或 HSTS 缺 always，或出现 CORS 头', () => {
      expect(flagged(nginxProblems(mutate(nginx, 'return 301', 'return 302')), '301')).toBe(true);
      expect(
        flagged(
          nginxProblems(mutate(nginx, /(max-age=\d+[^"]*)" always/, '$1"')),
          '缺少 server > add_header Strict-Transport-Security',
        ),
      ).toBe(true);
      expect(
        flagged(
          nginxProblems(
            mutate(nginx, apiLocation, `${apiLocation}\n        add_header Access-Control-Allow-Origin *;`),
          ),
          'Access-Control',
        ),
      ).toBe(true);
    });

    it('登录限频：用原始 $remote_addr 作键、没有 429 契约、改写上游 429', () => {
      expect(
        flagged(
          nginxProblems(mutate(nginx, /limit_req_zone \$\w+/, 'limit_req_zone $remote_addr')),
          '多出 limit_req_zone $remote_addr',
        ),
      ).toBe(true);
      expect(
        flagged(
          nginxProblems(mutate(nginx, /\n\s*error_page 429 = @\w+;/, '')),
          '缺少 server > location = /api/survey360/portal/login > error_page 429',
        ),
      ).toBe(true);
      expect(flagged(nginxProblems(mutate(nginx, /add_header Retry-After \d+ always;/, '')), 'Retry-After')).toBe(true);
      expect(
        flagged(
          nginxProblems(mutate(nginx, '"code":"REQUEST_RATE_LIMITED"', '"code":"TOO_MANY"')),
          'REQUEST_RATE_LIMITED',
        ),
      ).toBe(true);
      const intercept = mutate(
        nginx,
        /(limit_req zone=\w+ burst=600 nodelay;)/,
        '$1\n        proxy_intercept_errors on;',
      );
      expect(
        flagged(
          nginxProblems(intercept),
          '多出 server > location = /api/survey360/portal/login > proxy_intercept_errors on',
        ),
      ).toBe(true);
    });
  });

  describe('反例：不认识的写法一律判红（fail-closed，不逐个枚举等价写法）', () => {
    const mapHead = 'default "";';
    it('map 里的字符串项、改过的 default：优先级高于正则，会悄悄改掉限频键', () => {
      expect(flagged(nginxProblems(mutate(nginx, mapHead, `${mapHead}\n        ::1 "x";`)), '不支持的写法')).toBe(true);
      expect(flagged(nginxProblems(mutate(nginx, mapHead, 'default $remote_addr;')), '不支持的写法')).toBe(true);
    });

    it('location 里的 if（含 if 里的 add_header）与其他没建模的指令', () => {
      const apiLocation = 'location /api/ {';
      const withIf = mutate(nginx, apiLocation, `${apiLocation}\n        if ($request_method = POST) { return 200; }`);
      expect(flagged(nginxProblems(withIf), '不支持的写法')).toBe(true);
      const other = mutate(nginx, apiLocation, `${apiLocation}\n        rewrite ^/api/(.*)$ /$1 break;`);
      expect(flagged(nginxProblems(other), '不支持的写法')).toBe(true);
    });

    it('429 响应体按 JSON 解析：error.code 必须是 REQUEST_RATE_LIMITED，顶层 code 不算；Retry-After 须是整数秒', () => {
      const body = '{"error":{"code":"REQUEST_RATE_LIMITED","message":"请求过于频繁，请稍后再试"}}';
      const top = mutate(nginx, body, '{"code":"REQUEST_RATE_LIMITED","error":{"code":"OTHER","message":"x"}}');
      expect(flagged(nginxProblems(top), 'REQUEST_RATE_LIMITED')).toBe(true);
      const notJson = mutate(nginx, body, '{error: REQUEST_RATE_LIMITED}');
      expect(flagged(nginxProblems(notJson), 'REQUEST_RATE_LIMITED')).toBe(true);
      const soon = mutate(nginx, /add_header Retry-After \d+ always;/, 'add_header Retry-After soon always;');
      expect(flagged(nginxProblems(soon), 'Retry-After')).toBe(true);
    });
  });

  describe('第 4 轮：合法指令放错位置、合法词法的不同解码，也必须判红', () => {
    const login = 'location = /api/survey360/portal/login {';
    const message = '请求过于频繁，请稍后再试';

    it('登录 location 里加 return 204：nginx 在重写阶段就返回，登录与限频都到不了', () => {
      const bad = mutate(nginx, login, `${login}\n        return 204;`);
      expect(flagged(nginxProblems(bad), 'return 204')).toBe(true);
    });

    it('同一条合法指令换位置（把 limit_req 挪到 /api/）、换顺序，也判红', () => {
      const limit = 'limit_req zone=italent_login burst=600 nodelay;';
      const moved = mutate(
        mutate(nginx, `        ${limit}\n`, ''),
        'location /api/ {',
        `location /api/ {\n        ${limit}`,
      );
      expect(nginxProblems(moved).length).toBeGreaterThan(0);
    });

    it('429 消息里的单反斜线 \\n：静态 JSON.parse 能过，nginx 解码后是 JSON 字符串里的裸换行，判红', () => {
      const bad = mutate(nginx, message, '请求过于频繁\\n请稍后再试');
      expect(flagged(nginxProblems(bad), '转义')).toBe(true);
    });

    it('样例没用到的转义（\\\\n、\\t、\\"）一律不接受，不去猜 nginx 怎么解码', () => {
      for (const escape of ['\\\\n', '\\t', '\\"'])
        expect(flagged(nginxProblems(mutate(nginx, message, `请求过于频繁${escape}请稍后再试`)), '转义'), escape).toBe(
          true,
        );
    });
  });

  describe('第 5 轮：部署样例接受的语法（比 nginx 更严）之外的词法、拼成一个参数的写法，守卫也必须判红', () => {
    const hsts = 'add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;';

    it('429 location 里 HSTS 的结束引号与 always 之间没有空格：nginx 报 unexpected "a"，样例语法也不接受', () => {
      const bad = mutate(
        nginx,
        `${hsts}\n        add_header Retry-After`,
        `${hsts.replace('" always', '"always')}\n        add_header Retry-After`,
      );
      expect(flagged(nginxProblems(bad), '词法')).toBe(true);
    });

    it('listen 80 的空格换成不换行空格（U+00A0）：nginx 只认 ASCII 空白，这是另一个指令名，不接受', () => {
      const bad = mutate(nginx, 'listen 80;', 'listen\u00a080;');
      expect(flagged(nginxProblems(bad), '词法')).toBe(true);
      expect(flagged(nginxProblems(bad), 'U+00A0')).toBe(true);
    });

    it('mapped 排除规则的正则与空值拼成一个参数：展示串相同，但参数数组不同，判红', () => {
      const bad = mutate(nginx, '{1,4}$" "";', '{1,4}$» «";');
      const problems = nginxProblems(bad);
      expect(problems.length).toBeGreaterThan(0);
      expect(flagged(problems, '参数')).toBe(true);
    });

    it('引号后面紧跟引号、裸词里夹引号或 #、裸词后紧跟 }：都按词法错误判红', () => {
      for (const [from, to] of [
        ['return 301 https://$host$request_uri;', 'return 301 "https://$host""$request_uri";'],
        ['server_name italent.example.com;', 'server_name italent.exa"mple.com;'],
        ['client_max_body_size 20m;', 'client_max_body_size 20#m;'],
        ['limit_req_status 429;', 'limit_req_status 429}'],
      ] as const)
        expect(flagged(nginxProblems(mutate(nginx, from, to)), '词法'), to).toBe(true);
    });
  });

  describe('限频键沿用 §6.3 的地址聚合口径（与应用的 clientBucket 同结果）', () => {
    const rules = mapRules(parseNginx(nginx), '$italent_client_bucket');
    const peers = [
      '192.0.2.7',
      '198.51.100.200',
      '::ffff:192.0.2.7',
      '2001:db8:1:2:3:4:5:6',
      '2001:db8:1:2::9',
      '2001:db8:1:2::',
      '2001:db8:1::9',
      '2001:db8::1',
      '2001:db8::',
      '2001::5',
      'fe80::1',
      '::1',
      '::',
      '1:2:3::4',
      '1:2:3:4::',
      'fd12::2:3:4:5:6',
      'fd12:0:0:2::1',
      '1::2:3:4:5:6',
      '::2:3:4:5:6',
      '::2:3:4:5:6:7',
      '::1:2:3:4:5:6:7',
      '1::4:5:6:7:8',
      '1::3:4:5:6:7',
      '1:2::5:6:7:8',
      '1:2::6:7:8',
      '1:2:3::5:6:7',
      '::ffff:1.2.3.4',
      '::ffff:1:2:3:4:5',
      '0:0:ffff:1::7',
      '::ffff:1:2:3:4',
      '::ffff:1:2:3',
    ];

    it('IPv4 按地址本身、IPv4-mapped 按 IPv4、IPv6 按 /64，与应用一致', () => {
      expect(rules.length).toBeGreaterThanOrEqual(4);
      for (const peer of peers) {
        const expected = clientBucket({ peer, forwardedFor: undefined, trusted: [] });
        expect(evalMap(rules, peer), peer).toBe(expected);
      }
    });

    it('同一 /64 内的不同地址共用一个桶，不同 /64 不共用', () => {
      expect(evalMap(rules, '2001:db8:1:2::9')).toBe(evalMap(rules, '2001:db8:1:2:aaaa:bbbb:cccc:dddd'));
      expect(evalMap(rules, '2001:db8:1:2::9')).not.toBe(evalMap(rules, '2001:db8:1:3::9'));
    });

    it('压缩写法的 /64 按实际补零长度还原：fd12::2:3:4:5:6 与 fd12:0:0:2::1 同网络、同桶', () => {
      expect(evalMap(rules, 'fd12::2:3:4:5:6')).toBe(evalMap(rules, 'fd12:0:0:2::1'));
      expect(evalMap(rules, 'fd12::2:3:4:5:6')).not.toBe('');
      expect(evalMap(rules, '1::2:3:4:5:6')).toBe(
        clientBucket({ peer: '1::2:3:4:5:6', forwardedFor: undefined, trusted: [] }),
      );
    });

    it('::ffff:1:2:3:4:5 与 0:0:ffff:1::7 同属 /64 0:0:ffff:1::，必须同桶，不被 mapped 排除规则截断', () => {
      expect(evalMap(rules, '::ffff:1:2:3:4:5')).toBe('0:0:ffff:1::/64');
      expect(evalMap(rules, '0:0:ffff:1::7')).toBe('0:0:ffff:1::/64');
    });

    it('认不出的写法键为空（nginx 不对空键限频，由应用内限频兜底），不会把所有人并进一个桶', () => {
      for (const odd of ['::ffff:c000:207', '::ffff:1:2', 'garbage']) expect(evalMap(rules, odd), odd).toBe('');
    });
  });
});

describe('AC-DEP-jia3b-03 / 单机守护单元与 compose 的机密注入', () => {
  const unit = read(UNIT);
  const compose = read(COMPOSE);
  const ignoreRules = dockerignorePatterns(read(DOCKERIGNORE));
  const ctx = { repoRoot, composeDir: resolve(repoRoot, 'deploy'), allowedKeys: appKeys, ignorePatterns: ignoreRules };
  const check = (text = compose): string[] => composeProblems(text, ctx);

  it('systemd 单元：生效的 User 非 root、NoNewPrivileges、环境文件在 /etc/italent、键合规、ExecStart、IP 访问控制', () => {
    expect(unitProblems(unit, appKeys)).toEqual([]);
  });

  it('compose：所有服务的键合规、Secret 与 env_file 在仓库外、无内联机密、只有 proxy 发布端口', () => {
    expect(check()).toEqual([]);
  });

  it('compose：PostgreSQL 带 max_locks_per_transaction=256（手册 §2.2），样例里没有口令与连接串', () => {
    expect(compose).toContain('max_locks_per_transaction=256');
    expect(compose).not.toMatch(/^\s*POSTGRES_PASSWORD:/m);
    expect(compose).not.toMatch(/postgres(ql)?:\/\/\S+:\S+@/);
  });

  it('compose：ops 一次性运维服务与 api 用各自的环境文件（迁移与运行凭据分离），不发布端口', () => {
    const services = parseCompose(compose)['services'] as Record<string, Record<string, unknown>>;
    expect(Object.keys(services)).toEqual(expect.arrayContaining(['db', 'api', 'proxy', 'ops']));
    expect(services['ops']!['profiles']).toEqual(['ops']);
    expect(services['ops']!['env_file']).toEqual(['/etc/italent/migrate.env']);
    expect(services['api']!['env_file']).toEqual(['/etc/italent/api.env']);
    expect(services['ops']!['networks']).toEqual(services['db']!['networks']);
    expect(services['ops']!['ports']).toBeUndefined();
  });

  describe('反例（必须判红）', () => {
    it('systemd：后写的 User=root / NoNewPrivileges=false 覆盖前面的合规值', () => {
      expect(flagged(unitProblems(`${unit}\nUser=root\n`, appKeys), 'User')).toBe(false);
      const bad = mutate(unit, 'NoNewPrivileges=true', 'NoNewPrivileges=true\nUser=root\nNoNewPrivileges=no');
      const problems = unitProblems(bad, appKeys);
      expect(flagged(problems, 'User')).toBe(true);
      expect(flagged(problems, 'NoNewPrivileges')).toBe(true);
    });

    it('systemd：多键与续行的 Environment= 夹带未登记键或机密键', () => {
      const multi = mutate(unit, 'Environment=PORT=3000', 'Environment=PORT=3000 "FOO_BAR=1"');
      expect(flagged(unitProblems(multi, appKeys), 'FOO_BAR')).toBe(true);
      const cont = mutate(unit, 'Environment=PORT=3000', 'Environment=PORT=3000 \\\n  SURVEY360_THROTTLE_KEY=x');
      expect(flagged(unitProblems(cont, appKeys), '机密键')).toBe(true);
    });

    it('systemd：环境文件放进仓库目录，或被空赋值清空；IPAddressDeny 被清空', () => {
      expect(
        flagged(unitProblems(mutate(unit, '/etc/italent/api.env', '/opt/italent/.env'), appKeys), '环境文件'),
      ).toBe(true);
      expect(flagged(unitProblems(`${unit}\nEnvironmentFile=\n`, appKeys), 'EnvironmentFile')).toBe(false);
      const reset = mutate(unit, 'IPAddressAllow=localhost', 'IPAddressAllow=localhost\nIPAddressDeny=');
      expect(flagged(unitProblems(reset, appKeys), 'IPAddressDeny')).toBe(true);
    });

    it('compose：Secret 源文件放在构建上下文内（./secrets/…）', () => {
      const bad = mutate(compose, /file: \S+pg_superuser_password/, 'file: ./secrets/pg_superuser_password');
      expect(flagged(check(bad), '在仓库')).toBe(true);
    });

    it('compose：../..secrets 这类以 .. 开头的目录名在仓库内（按路径段判断，不是字符串前缀）', () => {
      const secret = mutate(compose, /file: \S+pg_superuser_password/, 'file: ../..secrets/pg_superuser_password');
      expect(flagged(check(secret), '在仓库'), 'Secret').toBe(true);
      const envFile = mutate(compose, /- \/etc\/italent\/api\.env/, '- ../..secrets/api.env');
      expect(flagged(check(envFile), 'env_file'), 'env_file').toBe(true);
    });

    it('compose：字面在仓库外、实际经符号链接指进仓库的路径按真实路径判红', () => {
      const dir = mkdtempSync(join(tmpdir(), 'jia3b-real-'));
      try {
        const repo = join(dir, 'repo');
        mkdirSync(join(repo, 'secrets'), { recursive: true });
        mkdirSync(join(repo, 'deploy'));
        writeFileSync(join(repo, 'secrets', 'pg'), 'x');
        mkdirSync(join(dir, 'out'));
        symlinkSync(join(repo, 'secrets'), join(dir, 'out', 'lnk'));
        const real = { ...ctx, repoRoot: repo, composeDir: join(repo, 'deploy') };
        const bad = mutate(compose, /file: \S+pg_superuser_password/, `file: ${join(dir, 'out', 'lnk', 'pg')}`);
        expect(flagged(composeProblems(bad, real), '在仓库')).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('compose：env_file 放在仓库内', () => {
      expect(flagged(check(mutate(compose, /- \/etc\/italent\/api\.env/, '- ./api.env')), 'env_file')).toBe(true);
    });

    it('compose：db 用了 .env.example 没有、也不是镜像自带的键，或明文口令', () => {
      const unknown = mutate(
        compose,
        'POSTGRES_PASSWORD_FILE:',
        'POSTGRES_PASSWORD: hunter2\n      POSTGRES_PASSWORD_FILE:',
      );
      const problems = check(unknown);
      expect(flagged(problems, '内联机密键 POSTGRES_PASSWORD')).toBe(true);
      expect(flagged(problems, 'POSTGRES_PASSWORD 不在')).toBe(true);
    });

    it('compose：镜像自带键只对对应镜像放行（proxy 用 POSTGRES_PASSWORD_FILE 判红）', () => {
      const bad = mutate(
        compose,
        /( proxy:\n {4}image: [^\n]+\n)/,
        '$1    environment:\n      POSTGRES_PASSWORD_FILE: /run/secrets/pg_superuser_password\n',
      );
      expect(flagged(check(bad), 'proxy：环境键 POSTGRES_PASSWORD_FILE')).toBe(true);
    });

    it('compose：api 的 environment 写成流式映射或 K=V 列表，夹带未登记键', () => {
      const flow = mutate(
        compose,
        / {4}environment:\n {6}PORT: '3000'\n/,
        "    environment: { PORT: '3000', FOO_BAR: x }\n",
      );
      expect(flagged(check(flow), 'FOO_BAR')).toBe(true);
      const list = mutate(
        compose,
        / {4}environment:\n {6}PORT: '3000'\n/,
        '    environment:\n      - PORT=3000\n      - FOO_BAR=1\n',
      );
      expect(flagged(check(list), 'FOO_BAR')).toBe(true);
    });

    it('compose：api / db 发布端口，或 api 的构建上下文不是仓库根', () => {
      expect(
        flagged(check(mutate(compose, /( api:\n)/, "$1    ports:\n      - '3000:3000'\n")), 'api：不应发布端口'),
      ).toBe(true);
      expect(flagged(check(mutate(compose, 'context: ..', 'context: .')), '构建上下文')).toBe(true);
    });

    it('compose：用 YAML 锚点绕开逐服务检查时，分析器直接报错而不是放过', () => {
      expect(() => check(mutate(compose, 'services:', 'x-env: &env\n  FOO_BAR: x\nservices:'))).toThrow(/锚点/);
    });
  });
});

describe('AC-DEP-jia3b-04 / 环境文件模板与键名', () => {
  const texts = [...section.matchAll(/```text\n([\s\S]*?)```/g)].map((m) => m[1]!);
  const templateKeys = texts.flatMap((block) => [...block.matchAll(/^[ \t]*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]!));

  it('手册 §2.6 环境文件模板里的键都在 .env.example', () => {
    expect(templateKeys.length).toBeGreaterThanOrEqual(8);
    expect(templateKeys.filter((key) => !exampleKeys.has(key))).toEqual([]);
  });

  it('按模板的键填上匹配的占位值（版本 / kid 对得上），真实的 360 密钥解析在生产与开发模式都通过', () => {
    const b64 = (): string => randomBytes(32).toString('base64');
    const values: Record<string, string> = {
      SURVEY360_CREDENTIAL_KEYS: `1:${b64()}`,
      SURVEY360_CREDENTIAL_KEY_CURRENT: '1',
      SURVEY360_THROTTLE_KEY: b64(),
      SURVEY360_OUTBOX_KEYS: `k1:${b64()}`,
      SURVEY360_OUTBOX_KEY_CURRENT: 'k1',
    };
    const env = Object.fromEntries(templateKeys.filter((key) => key in values).map((key) => [key, values[key]!]));
    for (const lenient of [false, true])
      expect(() => parseCredentialConfig(env, { lenient }), `lenient=${lenient}`).not.toThrow();
  });

  it('模板缺 CURRENT 时真实解析器会拒绝（反例：证明上一条不是空转）', () => {
    const env = { SURVEY360_CREDENTIAL_KEYS: `1:${randomBytes(32).toString('base64')}` };
    expect(() => parseCredentialConfig(env, { lenient: true })).toThrow(/SURVEY360_CREDENTIAL_KEY_CURRENT/);
  });

  it('模板里 CURRENT 的占位写明与 KEYS 里的版本 / kid 对应', () => {
    expect(texts.join('\n')).toMatch(/SURVEY360_CREDENTIAL_KEY_CURRENT=<[^>]*版本[^>]*>/);
    expect(texts.join('\n')).toMatch(/SURVEY360_OUTBOX_KEY_CURRENT=<[^>]*kid[^>]*>/);
  });

  it('.env 是否被提交按 Git 跟踪状态判断（本地被忽略的 .env 不算）', () => {
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 })
      .toString()
      .split('\0')
      .filter((path) => /(^|\/)\.env(\.(?!example$)[\w.-]+)?$/.test(path));
    expect(tracked).toEqual([]);
  });
});

describe('AC-DEP-jia3b-05 / 手册 §2.6 生产部署形态', () => {
  it('有 §2.6，写明进程清单与哪些进程可多实例（调度器靠行锁去重）', () => {
    expect(section).not.toBe('');
    for (const word of ['API', '静态前端', '反向代理', 'PostgreSQL']) expect(section).toContain(word);
    expect(section).toMatch(/单机形态/);
    expect(section).toMatch(/容器形态/);
    expect(section).toMatch(/多实例/);
    expect(section).toMatch(/行锁/);
  });

  it('引用的样例文件都存在，并在文中给出注入方式（环境文件 / Secret）', () => {
    const referenced = [...section.matchAll(/`(deploy\/[\w./-]+)`/g)].map((m) => m[1]!);
    expect(new Set(referenced)).toEqual(new Set([DOCKERFILE, DOCKERIGNORE, COMPOSE, UNIT, NGINX]));
    expect(referenced.filter((path) => !exists(path))).toEqual([]);
    expect(section).toMatch(/EnvironmentFile/);
    expect(section).toMatch(/env_file/);
    expect(section).toMatch(/Secret/);
  });

  it('域名与同源要求：对外入口同一域名、不开 CORS、PUBLIC_BASE_URL / TRUSTED_PROXY_CIDRS 怎么配', () => {
    expect(section).toMatch(/同一域名/);
    expect(section).toMatch(/不开 CORS|无 CORS|没有 CORS/);
    expect(section).toContain('`PUBLIC_BASE_URL`');
    expect(section).toContain('`TRUSTED_PROXY_CIDRS`');
    expect(section).toContain('X-Forwarded-For');
  });

  it('代理登录限频：写明 429 自带 Retry-After 与 REQUEST_RATE_LIMITED、/64 聚合、上游 429 原样透传', () => {
    for (const word of ['REQUEST_RATE_LIMITED', 'Retry-After', '/64', '原样']) expect(section).toContain(word);
  });

  describe('容器形态的空库初始化路径', () => {
    it('先起 db，再用接入同一网络的一次性运维进程执行 §2.3–§2.4，迁移与运行凭据用两份环境文件', () => {
      expect(section).toContain('up -d db');
      expect(section).toContain('--profile ops run --rm ops');
      expect(section).toMatch(/一次性运维/);
      expect(section).toMatch(/同一个 compose 网络/);
      expect(section).toContain('migrate.env');
      expect(section).toMatch(/api\.env[^\n]*(不|别)[^\n]*app_owner|app_owner[^\n]*(不|别)[^\n]*api\.env/);
      expect(section).toContain('§2.3');
      expect(section).toContain('§2.4');
    });
  });

  describe('容器形态的初始化：谁来跑 Compose、首次部署检查怎么在内网开发模式下单独做', () => {
    const init = section.slice(section.indexOf('空库初始化路径'), section.indexOf('#### 2.6.4'));
    it('Compose 由对环境文件有读权限的账号运行：环境文件与目录的属主写明，不是 root 独占', () => {
      expect(init).toMatch(/运行 Compose 的(账号|身份)[^\n]*(可读|读权限)/);
      for (const file of ['migrate.env', 'api.env']) {
        const line = init.split('\n').find((l) => l.includes('install') && l.includes(file));
        expect(line, file).toMatch(/install[^\n]* -o /);
      }
      expect(init.split('\n').find((l) => l.includes('install -d'))).toMatch(/install -d[^\n]* -o /);
    });

    it('甲-1 之前的首次部署检查是单独的内网 development 步骤，签名密钥只注入检查进程，migrate.env 里没有它', () => {
      expect(init).toMatch(/check-first-deploy/);
      expect(init).toMatch(/甲-1 之前[^\n]*(单独|独立)[^\n]*development|development[^\n]*内网[^\n]*(单独|独立)/);
      expect(init).toMatch(/签名密钥[^\n]*只[^\n]*检查进程/);
      expect(init).toMatch(/migrate\.env[^\n]*(只|仅)[^\n]*迁移/);
      expect(init).not.toMatch(/run --rm ops[^\n]*check-first-deploy/);
      expect(init).not.toMatch(/(须|要)[^\n]*DEV_IDENTITY_SECRET[^\n]*写进[^\n]*migrate\.env/);
      for (const line of init.split('\n')) {
        if (line.includes('migrate.env') && line.includes('DEV_IDENTITY_SECRET')) expect(line, line).toMatch(/不/);
      }
    });
  });

  describe('首次部署检查的时序与清理（第 4 轮）', () => {
    const init = section.slice(section.indexOf('空库初始化路径'), section.indexOf('#### 2.6.4'));
    const step = init.slice(init.indexOf('甲-1 之前的首次部署检查'), init.indexOf('6. 再起'));

    it('先限时轮询 /healthz 就绪，再跑首检；API 监听前有异步启动检查，立刻首检会把冷启动判成失败', () => {
      const probe = step.indexOf('/healthz');
      expect(probe).toBeGreaterThan(-1);
      expect(probe).toBeLessThan(step.indexOf('scripts/check-first-deploy.mjs'));
      // 第 6 轮：重试写成 until … do sleep；时限由外部 timeout 兜底（见“进程级时限”一组）
      expect(step).toMatch(/until docker exec [^\n]*; do sleep \d+; done/);
      expect(step).toMatch(/sleep \d/);
    });

    it('临时容器与密钥文件由退出处理（trap）独立清理，不用 && 串联；首检退出状态保留', () => {
      // 第 6 轮：先删密钥文件，再做有时限的容器清理
      expect(step).toMatch(
        /trap '[^\n]*rm -f ~\/italent-dev-check\.env[^\n]*docker rm -f italent-dev-check[^\n]*' EXIT/,
      );
      expect(step).not.toMatch(/docker rm -f italent-dev-check\s*&&/);
      expect(step).not.toMatch(/&&\s*rm [^\n]*italent-dev-check\.env/);
      expect(step).toMatch(/退出状态/);
    });
  });

  describe('首次部署检查的真跑回归（第 5 轮）：探针限时、sh -e 下清理互相独立、退出码保留', () => {
    const step = (): string => section.slice(section.indexOf('甲-1 之前的首次部署检查'), section.indexOf('6. 再起'));
    const cleaned = (run: StepRun): boolean =>
      !run.envLeft && run.log.some((line) => line.startsWith('rm -f italent-dev-check'));

    it('每次探针自带超时（AbortSignal.timeout）、整体有 date 算的总截止时间，且总截止小于 60 秒', () => {
      expect(step()).toMatch(/AbortSignal\.timeout\(\d+\)/);
      expect(step()).toMatch(/deadline=\$\(\( \$\(date \+%s\) \+ (\d+) \)\)/);
      expect(Number(/deadline=\$\(\( \$\(date \+%s\) \+ (\d+) \)\)/.exec(step())?.[1])).toBeLessThan(60);
      expect(step()).toMatch(/-lt [^\n]*deadline/);
    });

    it('sh -e 下容器创建失败：密钥文件仍被删，退出码保持创建失败的 1（不被清理里的 43 顶掉）', async () => {
      const run = await runFirstCheck(step(), { flags: ['-e'], probe: 'ok', runFails: true });
      expect(run.code).toBe(1);
      expect(cleaned(run)).toBe(true);
      expect(run.log.some((line) => line.startsWith('exec '))).toBe(false);
    });

    it('首检失败（退出码 17）：sh 与 sh -e 下都原样保留 17，容器与密钥文件都清理', async () => {
      for (const flags of [[], ['-e']]) {
        const run = await runFirstCheck(step(), { flags, probe: 'ok', checkExit: 17 });
        expect(run.code, flags.join()).toBe(17);
        expect(cleaned(run), flags.join()).toBe(true);
      }
    });

    // 第 7 轮：不再在第三次探测后由测试向外层进程组发 TERM（GNU timeout 把被管命令放进独立进程组，外层信号到不了），
    // 改成自然跑到外部截止；断言仍是“至少重试三次、不进首检、两项清理”，另加自行退出与退出码
    it('探针挂起（端口通但 /healthz 不回包）：单次探针按超时放弃并继续重试，跑到外部截止后自行退出 1', async () => {
      const runs = await Promise.all(
        [[], ['-e']].map((flags) => runFirstCheck(step(), { flags, probe: 'hang', limitMs: 70_000 })),
      );
      for (const [i, run] of runs.entries()) {
        writeSync(
          2,
          `[jia3b-r8] probe-hang sh=${i === 0 ? 'sh' : 'sh -e'} elapsed=${(run.elapsedMs / 1000).toFixed(2)}s\n`,
        );
        expect(run.harnessKilled).toBe(false);
        expect(run.elapsedMs).toBeLessThanOrEqual(60_000);
        expect(run.code).toBe(1);
        expect(run.log.filter((line) => line.startsWith('exec ')).length).toBeGreaterThanOrEqual(3);
        expect(run.log.some((line) => line.includes('check-first-deploy'))).toBe(false);
        expect(cleaned(run)).toBe(true);
      }
    }, 120_000);
  });

  describe('首次部署检查的进程级时限（第 6 轮）：任何一条宿主机命令挂起，整段也在 60 秒内自行退出并清理', () => {
    const step = (): string => section.slice(section.indexOf('甲-1 之前的首次部署检查'), section.indexOf('6. 再起'));
    const cleaned = (run: StepRun): boolean =>
      !run.envLeft && run.log.some((line) => line.startsWith('rm -f italent-dev-check'));
    const skippedCheck = (run: StepRun): boolean => !run.log.some((line) => line.includes('check-first-deploy'));

    it('就绪等待整体由外部 timeout 包住（不在循环里自查时间），手册写明依赖 coreutils timeout，时限小于 60 秒', () => {
      expect(step()).toMatch(/timeout -k \d+ (\d+) sh -c '/);
      expect(Number(/timeout -k \d+ (\d+) sh -c '/.exec(step())?.[1])).toBeLessThan(60);
      // 旧写法：在循环里 break 前自己比时间，只覆盖循环走得到的检查点
      expect(step()).not.toMatch(/-lt "\$deadline"\s*\]\s*\|\|\s*break/);
      expect(section).toMatch(/coreutils/);
      expect(section).toMatch(/`timeout`/);
    });

    it('清理先删密钥文件，再做有时限的容器清理（timeout … docker rm），两项都带 || true', () => {
      const trap = /trap '([^\n]*)' EXIT/.exec(step())?.[1] ?? '';
      expect(trap.indexOf('rm -f ~/italent-dev-check.env')).toBeGreaterThan(-1);
      expect(trap.indexOf('rm -f ~/italent-dev-check.env')).toBeLessThan(
        trap.indexOf('docker rm -f italent-dev-check'),
      );
      expect(trap).toMatch(/timeout (-k \d+ )?(\d+|\$\(\( [^)]*\)\)) docker rm -f italent-dev-check[^;]*\|\| true/);
      expect(trap).toMatch(/rm -f ~\/italent-dev-check\.env \|\| true/);
    });

    it('宿主机 docker exec 自己挂起（连容器里的 node 都没启动）：sh 与 sh -e 都在 60 秒内自行退出 1，不进首检', async () => {
      const runs = await Promise.all(
        [[], ['-e']].map((flags) => runFirstCheck(step(), { flags, probe: 'ok', execHang: true, limitMs: 70_000 })),
      );
      for (const run of runs) {
        expect(run.harnessKilled).toBe(false);
        expect(run.elapsedMs).toBeLessThanOrEqual(60_000);
        expect(run.code).toBe(1);
        expect(cleaned(run)).toBe(true);
        expect(skippedCheck(run)).toBe(true);
      }
    }, 120_000);

    it('就绪探针在总截止之后才返回成功：不进首检，退出 1，两项清理都做', async () => {
      for (const flags of [[], ['-e']]) {
        const run = await runFirstCheck(step(), { flags, probe: 'ok', clockJump: true });
        expect(run.code, flags.join()).toBe(1);
        expect(skippedCheck(run), flags.join()).toBe(true);
        expect(cleaned(run), flags.join()).toBe(true);
      }
    });

    it('docker rm -f 挂起（忽略 TERM）：密钥文件仍被删，整段在 60 秒内自行退出，退出码保持首检的 17', async () => {
      // 第 7 轮：清理用的是总预算剩下的时间（约 57 秒），不再是固定的 10 秒；两种 shell 并行跑
      const runs = await Promise.all(
        [[], ['-e']].map((flags) =>
          runFirstCheck(step(), { flags, probe: 'ok', checkExit: 17, rmHang: true, limitMs: 70_000 }),
        ),
      );
      for (const run of runs) {
        expect(run.harnessKilled).toBe(false);
        expect(run.elapsedMs).toBeLessThanOrEqual(60_000);
        expect(run.code).toBe(17);
        expect(run.envLeft).toBe(false);
      }
    }, 120_000);
  });

  describe('首次部署检查的共用 60 秒预算（第 7 轮）：就绪与清理分摊同一个总预算', () => {
    const step = (): string => section.slice(section.indexOf('甲-1 之前的首次部署检查'), section.indexOf('6. 再起'));

    it('清理的时限取总预算剩下的时间（含强杀余量），不是另起一个固定的 10 秒', () => {
      const trap = /trap '([^\n]*)' EXIT/.exec(step())?.[1] ?? '';
      expect(trap).toMatch(/\$deadline|\$\{deadline/);
      expect(trap).toMatch(/timeout -k \d+ \$\(\( [^)]*\)\) docker rm -f italent-dev-check/);
      expect(trap).not.toMatch(/timeout -k \d+ \d+ docker rm/);
    });

    it.concurrent(
      '第 51 秒才就绪（就绪窗口 53 秒的最晚段）、首检返回 17、仅 docker rm 挂起且忽略 TERM：sh 与 sh -e 都在 60 秒内自行退出，先删密钥再清容器，退出码仍是 17',
      async () => {
        const runs = await Promise.all(
          [[], ['-e']].map((flags) =>
            runFirstCheck(step(), {
              flags,
              probe: 'ok',
              readyAfterS: 51,
              checkExit: 17,
              rmHang: true,
              limitMs: 75_000,
            }),
          ),
        );
        for (const [i, run] of runs.entries()) {
          const sh = i === 0 ? 'sh' : 'sh -e';
          // 直接写 fd 2：vitest 默认只显示失败用例的 console 输出，CI 日志里要能核对通过时的实测耗时
          writeSync(2, `[jia3b-r7] late-ready+cleanup-hang sh=${sh} elapsed=${(run.elapsedMs / 1000).toFixed(2)}s\n`);
          expect(run.harnessKilled, sh).toBe(false);
          expect(run.elapsedMs, sh).toBeLessThanOrEqual(60_000);
          expect(run.code, sh).toBe(17);
          expect(
            run.log.some((line) => line.includes('check-first-deploy')),
            sh,
          ).toBe(true);
          expect(run.envLeft, sh).toBe(false);
          expect(run.rmSawEnv, sh).toEqual(['env-present=no']);
        }
      },
      150_000,
    );
  });

  describe('机密键清单', () => {
    const secretKeys = [...exampleKeys].filter((key) => /(SECRET|KEYS?|DATABASE_URL)$/.test(key));
    const rows = new Map<string, string[]>();
    for (const line of section.split('\n')) {
      const cells = line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim());
      const key = /^`([A-Z][A-Z0-9_]*)`/.exec(cells[0] ?? '')?.[1];
      if (key && cells.length >= 5) rows.set(key, cells);
    }

    it('.env.example 里每个机密键都有一行：键 | 用途 | 丢失后果 | 轮换做法 | 注入', () => {
      expect(secretKeys.length).toBeGreaterThanOrEqual(10);
      expect(secretKeys.filter((key) => !rows.has(key))).toEqual([]);
      for (const key of secretKeys) for (const cell of rows.get(key)!) expect(cell, key).not.toBe('');
      expect(section).toMatch(/\|\s*键\s*\|\s*用途\s*\|\s*丢失后果\s*\|\s*轮换做法\s*\|/);
    });

    it('轮换做法：360 凭据密钥引用 §6.1；没有在线轮换的一律写“暂不支持在线轮换，更换须停机重签”', () => {
      for (const key of ['SURVEY360_CREDENTIAL_KEYS', 'SURVEY360_OUTBOX_KEYS'])
        expect(rows.get(key)![3]).toContain('§6.1');
      for (const key of ['DEV_IDENTITY_SECRET', 'ONBOARDING_CODE_KEY', 'EXIT_ACK_TOKEN_KEY', 'SURVEY360_THROTTLE_KEY'])
        expect(rows.get(key)![3], key).toContain('暂不支持在线轮换，更换须停机重签');
    });

    it('outbox 旧 kid 的退役条件按 F-076 设计 §2.6：所有非终态行（含报告转发）处理完、终态密文清理后才可退役', () => {
      const rotation = rows.get('SURVEY360_OUTBOX_KEYS')![3]!;
      for (const word of ['非终态', 'awaiting_credential', 'pending', 'unknown', '报告转发', '终态', '清空', '泄露'])
        expect(rotation, word).toContain(word);
    });

    it('清单里不出现任何看起来像真实值的内容（base64 长串、连接串口令）', () => {
      expect(section).not.toMatch(/[A-Za-z0-9+/]{40,}={0,2}/);
      expect(section).not.toMatch(/postgres(ql)?:\/\/[^\s<:]+:(?!<)[^\s@<]+@/);
    });
  });

  describe('已知限制', () => {
    const limits = section.slice(Math.max(0, section.indexOf('#### 2.6.6')));

    it('同源校验：限定为携带 HTTPS Origin 的浏览器写请求，注明实测覆盖范围与 DEC-1229 已定方案 A（甲-1 合入后由 F-715 实施）', () => {
      expect(limits).toMatch(/携带 HTTPS `?Origin`?/);
      for (const word of ['头像', '附件', '人才模型图片', '适配器', '判定逻辑', 'DEC-1229', '方案 A', 'F-715', '甲-1'])
        expect(limits, word).toContain(word);
      expect(limits).not.toContain('待决定');
      expect(limits).not.toMatch(/写请求会被拒（实测/);
    });

    it('调度器说明按代码细分：只有开关 / 另有间隔键 / 电子签署随 API 启动；APP_DB_ROLE 属部署检查脚本', () => {
      const groups: Record<string, string[]> = {
        开关: ['CONTRACT_SCHEDULER', 'JOB_SEQUENCE_SYNC_SCHEDULER', 'REVIEW_GROUP_EXIT_SCHEDULER'],
        间隔: [
          'ATTACHMENT_CLEANUP_SCHEDULER',
          'ATTACHMENT_CLEANUP_INTERVAL_MS',
          'OFFER_SYNC_INTERVAL_MS',
          'AUDIT_RETENTION_INTERVAL_MS',
        ],
      };
      for (const keys of Object.values(groups)) for (const key of keys) expect(limits, key).toContain(key);
      expect(limits).toMatch(/只有开关[^\n]*CONTRACT_SCHEDULER/);
      expect(limits).toMatch(/另有间隔键[^\n]*ATTACHMENT_CLEANUP_INTERVAL_MS/);
      expect(limits).toMatch(/电子签署[^\n]*随[^\n]*(API|进程)[^\n]*启动/);
      expect(limits).toMatch(/APP_DB_ROLE[^\n]*(部署检查|check-deploy-target)/);
    });
  });

  it('样例与手册里没有凭据形状的内容（AGENTS.md §5）', () => {
    for (const path of SAMPLES) {
      const text = read(path);
      expect(text, path).not.toMatch(new RegExp('quark' + '_s'));
      expect(text, path).not.toMatch(/postgres(ql)?:\/\/[^\s<:]+:(?!<)[^\s@<]+@/);
      expect(text, path).not.toMatch(/[A-Za-z0-9+/]{40,}={0,2}/);
    }
  });
});
