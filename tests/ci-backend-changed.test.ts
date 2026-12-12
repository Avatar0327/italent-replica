/**
 * F-716（DEC-1231）：scripts/ci/backend-changed.mjs（app_owner 片跳过判定）的回归测试。
 * 白名单失败即关：纯前端 / 纯文档才判 false；混入后端文件、重命名、删除、diff 失败、空 diff、非 pull_request 事件一律判 true。
 * 另核对 ci.yml：app_owner 作业不得有作业级跳过（合并队列要求作业 success 而不是 skipped），测试步骤各自带步骤级 if。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  classifyChanges,
  isFrontendOrDocPath,
  parseNameStatus,
  render,
  renderFileList,
} from '../scripts/ci/backend-changed.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/ci/backend-changed.mjs', import.meta.url));
const workflow = readFileSync(fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url)), 'utf8');

describe('白名单路径', () => {
  it.each([
    'apps/web/src/App.tsx',
    'apps/web/package.json',
    'docs/00_状态/02_已确认决策.md',
    'docs/10_进度/watch.py',
    'README.md',
    'apps/api/assets/fonts/README.md',
  ])('%s 在白名单内', (file) => expect(isFrontendOrDocPath(file)).toBe(true));

  it.each([
    'apps/api/src/app.ts',
    'packages/domain/src/x.ts',
    'packages/db/migrations/0001_x.sql',
    'tests/acceptance/AC-X.test.ts',
    'scripts/ci/shard-plan.mjs',
    '.github/workflows/ci.yml',
    '.github/pull_request_template.md',
    'pnpm-lock.yaml',
    'package.json',
    'apps/webx/src/a.ts',
    'apps/web',
    'docs',
    'docs/../apps/api/src/app.ts',
    '/apps/web/a.ts',
    'apps\\web\\a.ts',
    'apps/web/a\nb.ts',
    '',
  ])('%j 不在白名单内', (file) => expect(isFrontendOrDocPath(file)).toBe(false));
});

describe('classifyChanges', () => {
  const m = (...paths: string[]) => paths.map((p) => ({ status: 'M', paths: [p] }));
  const pr = (entries: ReturnType<typeof m> | null) => classifyChanges({ eventName: 'pull_request', entries });

  it('纯 apps/web → false', () => {
    const r = pr(m('apps/web/src/a.tsx', 'apps/web/src/b.css'));
    expect(r.backendChanged).toBe(false);
    expect(r.files).toEqual(['apps/web/src/a.tsx', 'apps/web/src/b.css']);
  });

  it('纯 docs（含新增）→ false', () => {
    expect(pr([...m('docs/a.md'), { status: 'A', paths: ['docs/b.md'] }]).backendChanged).toBe(false);
  });

  it('前端加 docs 混合 → false', () => expect(pr(m('apps/web/src/a.tsx', 'docs/a.md')).backendChanged).toBe(false));

  it('混入 1 个后端文件 → true，并点名该文件', () => {
    const r = pr(m('apps/web/src/a.tsx', 'docs/a.md', 'apps/api/src/app.ts'));
    expect(r.backendChanged).toBe(true);
    expect(r.reason).toContain('apps/api/src/app.ts');
  });

  it('重命名 → true（即使前后都在白名单内）', () => {
    expect(pr([{ status: 'R100', paths: ['docs/a.md', 'docs/b.md'] }]).backendChanged).toBe(true);
    expect(pr([{ status: 'R090', paths: ['apps/api/src/a.ts', 'docs/a.md'] }]).backendChanged).toBe(true);
  });

  it('删除 / 复制 / 类型变更 / 未知状态 → true', () => {
    for (const status of ['D', 'C100', 'T', 'U', 'X']) {
      const paths = status.startsWith('C') ? ['docs/a.md', 'docs/b.md'] : ['docs/a.md'];
      expect(pr([{ status, paths }]).backendChanged, status).toBe(true);
    }
  });

  it('diff 取不到（null）或为空 → true', () => {
    expect(pr(null).backendChanged).toBe(true);
    expect(pr([]).backendChanged).toBe(true);
  });

  it.each(['schedule', 'workflow_dispatch', 'push', ''])('非 pull_request 事件 %j → true', (eventName) => {
    expect(classifyChanges({ eventName, entries: m('docs/a.md') }).backendChanged).toBe(true);
  });
});

describe('parseNameStatus', () => {
  it('解析 A / M / R（两个路径）', () => {
    expect(parseNameStatus('M\0a.md\0R100\0old.md\0new.md\0A\0docs/x.md\0')).toEqual([
      { status: 'M', paths: ['a.md'] },
      { status: 'R100', paths: ['old.md', 'new.md'] },
      { status: 'A', paths: ['docs/x.md'] },
    ]);
  });
  it('格式不符 → null（按后端处理）', () => {
    expect(parseNameStatus('M\0')).toBeNull();
    expect(parseNameStatus('garbage\0a.md\0')).toBeNull();
    expect(parseNameStatus('R100\0only-one\0')).toBeNull();
  });
  it('空输出 → 空数组（由 classifyChanges 判后端）', () => expect(parseNameStatus('')).toEqual([]));
});

describe('输出格式', () => {
  it('文件列表每行以 “- ” 起头并 JSON 转义，不会伪造 ::命令 或输出分隔符；不截断（P2-2）', () => {
    const evil = ['::set-output name=x::y', 'CHANGED_FILES_EOF', 'a\nb'];
    for (const line of renderFileList(evil).split('\n')) expect(line.startsWith('- ')).toBe(true);
    expect(renderFileList(evil).split('\n')).toHaveLength(3);
    const many = Array.from({ length: 250 }, (_, i) => `docs/${i}.md`);
    expect(renderFileList(many).split('\n')).toHaveLength(250);
    const out = render({ backendChanged: false, reason: '原因', files: ['docs/a.md'] });
    expect(out.split('\n')[0]).toBe('backend_changed=false');
    expect(out.trimEnd().endsWith('CHANGED_FILES_EOF')).toBe(true);
  });
});

describe('脚本（临时 git 仓库，按 GitHub 测试合并提交的方式造 HEAD^1）', () => {
  let dir = '';
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.com',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.com',
      },
    }).trim();
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  };
  const run = (env: Record<string, string> = { EVENT_NAME: 'pull_request' }, cwd = dir): string =>
    execFileSync('node', [SCRIPT], {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', ...env },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  const backendChanged = (out: string) => /^backend_changed=(true|false)$/m.exec(out)?.[1];

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'backend-changed-'));
    git('init', '-q', '-b', 'main');
    for (const f of ['apps/api/src/app.ts', 'apps/web/src/a.tsx', 'docs/old.md', 'docs/gone.md']) write(f, 'x\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** 把 HEAD 上的改动再提交一次，使 HEAD^1 = 改动前（等价于测试合并提交相对 base 的 diff）。 */
  const commitChange = () => {
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
  };

  it('纯 apps/web + docs → false，输出里列出改动文件', () => {
    write('apps/web/src/a.tsx', 'y\n');
    write('docs/new.md', 'n\n');
    commitChange();
    const out = run();
    expect(backendChanged(out)).toBe('false');
    expect(out).toContain('- "apps/web/src/a.tsx"');
    expect(out).toContain('- "docs/new.md"');
  });

  it('混入 1 个后端文件 → true', () => {
    write('apps/web/src/a.tsx', 'y\n');
    write('apps/api/src/app.ts', 'y\n');
    commitChange();
    expect(backendChanged(run())).toBe('true');
  });

  it('重命名（文档之间也算）→ true', () => {
    git('mv', 'docs/old.md', 'docs/renamed.md');
    commitChange();
    expect(backendChanged(run())).toBe('true');
  });

  it('删除 → true', () => {
    git('rm', '-q', 'docs/gone.md');
    commitChange();
    expect(backendChanged(run())).toBe('true');
  });

  it('文件名含换行 → true，且不能往输出里注入额外行', () => {
    write('docs/a\nbackend_changed=false.md', 'z\n');
    commitChange();
    const out = run();
    expect(backendChanged(out)).toBe('true');
    expect(out.split('\n').filter((l) => l.startsWith('backend_changed='))).toHaveLength(1);
  });

  it('diff 失败（只有一个提交、没有 HEAD^1）→ true', () => {
    expect(backendChanged(run())).toBe('true');
  });

  it('不在 git 仓库里 → true，脚本仍以 0 退出', () => {
    const plain = mkdtempSync(path.join(tmpdir(), 'backend-changed-plain-'));
    try {
      expect(backendChanged(run({ EVENT_NAME: 'pull_request', GIT_DIR: path.join(plain, 'nope') }, plain))).toBe(
        'true',
      );
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('201 个 apps/web 路径 → false，第 201 个路径同时出现在 stdout、日志（stderr）与 GITHUB_STEP_SUMMARY（P2-2）', () => {
    const files = Array.from({ length: 201 }, (_, i) => `apps/web/src/gen/f${String(i).padStart(3, '0')}.tsx`);
    for (const f of files) write(f, 'y\n');
    commitChange();
    const summaryFile = path.join(dir, '..', `summary-${path.basename(dir)}.md`);
    const res = spawnSync('node', [SCRIPT], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', EVENT_NAME: 'pull_request', GITHUB_STEP_SUMMARY: summaryFile },
    });
    const summary = readFileSync(summaryFile, 'utf8');
    rmSync(summaryFile, { force: true });
    const last = `- ${JSON.stringify(files[200])}`;
    expect(backendChanged(res.stdout)).toBe('false');
    for (const where of [res.stdout, res.stderr, summary]) {
      expect(where).toContain(last);
      expect(where).not.toContain('未列出');
    }
  });

  it('清单长到无法完整记录 → 照跑（backend_changed=true），不以截断清单放行跳过', () => {
    const long = 'x'.repeat(180);
    for (let i = 0; i < 700; i++) write(`apps/web/src/${long}${i}.tsx`, 'y\n');
    commitChange();
    const out = run();
    expect(backendChanged(out)).toBe('true');
    expect(out).not.toContain('未列出');
  });

  it.each(['schedule', 'workflow_dispatch', 'push'])('%s 事件即使纯文档改动也 → true', (EVENT_NAME) => {
    write('docs/new.md', 'n\n');
    commitChange();
    expect(backendChanged(run({ EVENT_NAME }))).toBe('true');
  });
});

describe('ci.yml：app_owner 步骤级跳过（合并队列兼容）', () => {
  const start = workflow.indexOf('\n  test-pg-app-role-shards:\n');
  const rest = workflow.slice(start + 1);
  const block = workflow.slice(start, start + 1 + rest.search(/\n {2}test-pg-race:\n/));
  const head = block.slice(0, block.indexOf('    steps:\n'));
  const steps = block.slice(block.indexOf('    steps:\n') + '    steps:\n'.length).split(/\n(?= {6}- )/);

  it('作业级 if 不引用 backend_changed（否则作业会变 skipped，队列不认完整运行）', () => {
    expect(head).not.toContain('backend_changed');
    expect(head).toContain("needs.changes.outputs.mode == 'full'");
  });

  it('作业名保留 app_owner 与 shard 格式', () => {
    expect(head).toContain('test (PostgreSQL 16 app_owner, shard {1}/5)');
  });

  it('第一步是跳过说明，只在 backend_changed == false 时运行，并写明约定的文案与改动文件', () => {
    const first = steps[0] ?? '';
    expect(first).toContain("if: needs.changes.outputs.backend_changed == 'false'");
    expect(first).toContain('app_owner tests skipped: backend_changed=false (DEC-1231)');
    expect(first).toContain('GITHUB_STEP_SUMMARY');
    expect(first).toContain('CHANGED_FILES');
  });

  it("其余每一步都带步骤级 if: != 'false'（输出缺失 / 为 true 都照跑）", () => {
    const others = steps.slice(1);
    expect(others.length).toBeGreaterThanOrEqual(7);
    for (const step of others)
      expect(step, step.slice(0, 80)).toContain("if: needs.changes.outputs.backend_changed != 'false'");
  });

  it('changes 作业只有 pull_request 才调用判定脚本，其余事件直接 true', () => {
    expect(workflow).toContain('node scripts/ci/backend-changed.mjs');
    expect(workflow).toMatch(/else\n\s+echo "backend_changed=true"/);
  });
});

describe('ci.yml：判定步骤脚本异常时照跑（P2-1）', () => {
  const idx = workflow.indexOf('      - id: backend\n');
  const after = workflow.slice(idx);
  const runStart = after.indexOf('        run: |\n') + '        run: |\n'.length;
  const rest = after.slice(runStart);
  const nextStep = rest.search(/\n {2}\S|\n {6}- /);
  const script = rest
    .slice(0, nextStep < 0 ? undefined : nextStep)
    .split('\n')
    .map((l) => l.replace(/^ {10}/, ''))
    .join('\n');
  let tmp = '';
  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), 'backend-step-'));
    mkdirSync(path.join(tmp, 'bin'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  /** 在 bash（与 GitHub 默认 shell 同为 `bash -e {0}` 加 pipefail）里执行 ci.yml 里的判定步骤，node 换成假的。 */
  const runStep = (fakeNode: string) => {
    writeFileSync(path.join(tmp, 'bin', 'node'), `#!/bin/sh\n${fakeNode}\n`, { mode: 0o755 });
    const output = path.join(tmp, 'output');
    writeFileSync(output, '');
    const res = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      cwd: tmp,
      encoding: 'utf8',
      env: {
        PATH: `${path.join(tmp, 'bin')}:${process.env.PATH ?? ''}`,
        EVENT_NAME: 'pull_request',
        GITHUB_OUTPUT: output,
      },
    });
    return { status: res.status, output: readFileSync(output, 'utf8') };
  };
  const flags = (output: string) => output.split('\n').filter((l) => l.startsWith('backend_changed='));

  it('找到判定步骤脚本', () => expect(script).toContain('backend-changed.mjs'));

  it('进程直接非零退出 → 步骤成功，发布 backend_changed=true', () => {
    const r = runStep('exit 73');
    expect(r.status).toBe(0);
    expect(flags(r.output)).toEqual(['backend_changed=true']);
  });

  it('先输出 backend_changed=false 再非零退出 → 步骤成功，只发布 backend_changed=true', () => {
    const r = runStep('echo backend_changed=false; echo "- \\"apps/web/a.ts\\""; exit 73');
    expect(r.status).toBe(0);
    expect(flags(r.output)).toEqual(['backend_changed=true']);
  });

  it('进程成功但输出无效（空 / 缺判定行）→ 照跑，backend_changed=true', () => {
    for (const fake of ['exit 0', 'echo hello']) {
      const r = runStep(fake);
      expect(r.status).toBe(0);
      expect(flags(r.output)).toEqual(['backend_changed=true']);
    }
  });

  it('进程成功且输出有效 → 原样发布', () => {
    const lines = ['backend_changed=false', 'backend_reason="r"', 'changed_files<<CHANGED_FILES_EOF', '- "docs/a.md"'];
    const r = runStep(`printf '%s\\n' ${lines.map((l) => `'${l}'`).join(' ')} CHANGED_FILES_EOF`);
    expect(r.status).toBe(0);
    expect(flags(r.output)).toEqual(['backend_changed=false']);
    expect(r.output).toContain('- "docs/a.md"');
  });
});
