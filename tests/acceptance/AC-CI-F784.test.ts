/** DEC-1515 / DEC-1519。执行真实工作流 shell，Git 用临时仓库，gh 只认夹具指定的三种 GET。 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
function job(id: string) {
  return workflow.split(`\n  ${id}:\n`)[1]!.split(/\n {2}[\w-]+:\n/)[0]!;
}
function shell(body: string) {
  return / {8}run: \|\n((?: {10}.*\n?)+)/.exec(body)![1]!.replace(/^ {10}/gm, '');
}
function render(body: string, key: string, event: string, runId = 101, action = '', label = '', shard = 1) {
  const text = body
    .split(` ${key}: >-\n`)[1]!
    .split(/\n *(?:[\w-]+:|#)/)[0]!
    .trim();
  const github = {
    event_name: event,
    run_id: runId,
    ref: 'refs/heads/main',
    event: { action, label: { name: label }, pull_request: { number: event === 'pull_request' ? 784 : '' } },
  };
  const format = (s: string, ...values: unknown[]) => s.replace(/\{(\d+)\}/g, (_, n) => String(values[+n]));
  return text.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expr) =>
    String(runInNewContext(expr, { github, format, matrix: { node: 24, shard } }, { timeout: 1000 })),
  );
}

const shardJobs = ['check-shards', 'test-pg-shards', 'test-pg-app-role-shards', 'test-pg-race'];
const names = shardJobs.flatMap((id) => {
  const list = /shard: (\[.*\])/.exec(job(id))?.[1];
  const shards: number[] = list ? JSON.parse(list) : [1];
  return shards.map((n) => render(job(id), 'name', 'pull_request', 101, 'labeled', 'queue-head', n));
});
const dir = mkdtempSync(join(tmpdir(), 'f784-'));
const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
function put(file: string, content = file) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), content);
  git('add', '--', file);
}
function commit(...parents: string[]) {
  return git('commit-tree', git('write-tree'), '-m', 'fixture', ...parents.flatMap((p) => ['-p', p]));
}
let base: string, head: string, merge: string, later: string;
beforeAll(() => {
  git('init', '-q');
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'commit.gpgSign', 'false');
  put('base.ts');
  base = commit();
  put('app.ts');
  head = commit(base);
  merge = commit(base, head);
  git('read-tree', base);
  put('later.ts');
  later = commit(base);
  mkdirSync(join(dir, 'fail'));
  writeFileSync(join(dir, 'fail/node'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });
  mkdirSync(join(dir, 'full'));
  writeFileSync(join(dir, 'full/node'), '#!/bin/sh\necho mode=full\n', { mode: 0o755 });
  symlinkSync(resolve('scripts'), join(dir, 'scripts'));
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/sh
[ "$1" = api ] || exit 2
[ "$2" = "repos/demo/repo/actions/jobs/42/logs" ] || [ "$#" = 2 ] || exit 2
case "$2" in
"repos/demo/repo/actions/workflows/ci.yml/runs?head_sha=$HEAD_SHA&event=pull_request&per_page=100") printf %s "$RUNS" ;;
  "repos/demo/repo/actions/runs/77/attempts/1/jobs?per_page=100") printf %s "$JOBS" ;;
  "repos/demo/repo/actions/jobs/42/logs")
    if [ "\${LOG_ERROR+x}" = x ]; then
      printf %s "$LOG"
      printf %s "$LOG_ERROR" >&2
      exit 1
    fi
    if [ "$3" != --allow-escape-sequences ]; then
      [ -z "$REQUIRE_LOG_FLAG" ] || exit 2
      case "$LOG" in
        *"$(printf '\\033')"*)
          echo 'the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway' >&2
          exit 1 ;;
      esac
    fi
    [ -n "$LOG" ] || exit 3
    printf %s "$LOG" ;;
  *) exit 4 ;;
esac
`,
    { mode: 0o755 },
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const runShell = '##[group]Run set -euo pipefail';
const checkoutStep = '##[group]Run actions/checkout@v4';
const strictNotice = '##[notice]GENERATED_STRICT=1，严格（不一致判红）：PR 头已包含最新 main';
const endGroup = '##[endgroup]';
function jobLog(
  checkedOut: string,
  classified: string[] = [],
  generated = [runShell, endGroup, 'strict=1', strictNotice],
) {
  return [
    checkoutStep,
    endGroup,
    checkedOut,
    runShell,
    endGroup,
    ...classified,
    'mode=full',
    'evidence_check=false',
    '##[notice]full（完整测试）',
    ...generated,
    'Post job cleanup.',
  ]
    .map((text, i) => `2020-01-01T00:00:00.${String(i).padStart(7, '0')}Z ${text}`)
    .join('\n');
}

function fixture() {
  const run = {
    id: 77,
    path: '.github/workflows/ci.yml',
    event: 'pull_request',
    head_sha: head,
    status: 'completed',
    conclusion: 'success',
    run_attempt: 1,
  };
  const jobs = ['classify changes', ...names, 'lint / typecheck / test (PGlite, Node 24)', 'test (PostgreSQL 16)'].map(
    (name, i) => ({ name, id: 42 + i, conclusion: 'success' }),
  );
  const line = `HEAD is now at abcdef0 Merge ${head} into ${base}`;
  return { run, jobs, line, log: jobLog(line) };
}

function classify(data = fixture(), overrides: Record<string, string> = {}) {
  const output = join(dir, 'output'),
    summary = join(dir, 'summary');
  for (const file of [output, summary]) writeFileSync(file, '');
  const env = {
    PATH: dir + ':' + dirname(process.execPath) + ':/usr/bin:/bin',
    EVENT_NAME: 'push',
    HISTORY: 'success',
    BEFORE: base,
    GITHUB_SHA: merge,
    GITHUB_REPOSITORY: 'demo/repo',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
    HEAD_SHA: head,
    RUNS: JSON.stringify({ workflow_runs: [data.run] }),
    JOBS: JSON.stringify({ total_count: data.jobs.length, jobs: data.jobs }),
    LOG: data.log,
    ...overrides,
  };
  const result = spawnSync('bash', ['-c', shell(job('changes').split('- id: classify')[1]!)], {
    env,
    cwd: dir,
    encoding: 'utf8',
    timeout: 10000,
  });
  expect(result.status, result.stderr).toBe(0);
  return {
    mode: /^mode=(.*)$/m.exec(readFileSync(output, 'utf8'))?.[1],
    summary: readFileSync(summary, 'utf8'),
    transcript: result.stdout + result.stderr,
    notice: (result.stdout + result.stderr)
      .split('\n')
      .filter((l) => l.includes('::notice'))
      .join('\n'),
  };
}

function full(rule: string, data = fixture(), env: Record<string, string> = {}) {
  const result = classify(data, env);
  expect(result.mode).toBe('full');
  expect(result.summary).toContain(`[${rule}]`);
}
function reuse(m: string, files = ['完全相同']) {
  const result = classify(fixture(), { GITHUB_SHA: m });
  expect(result.mode).toBe('reuse');
  for (const part of [m, head, base, 'https://github.com/demo/repo/actions/runs/77', '29/29', ...files]) {
    expect(result.summary).toContain(part);
    expect(result.notice).toContain(part);
  }
}

describe('AC-CI-F784 / F-791 分类日志', () => {
  const reason = '[c] 分类日志不可用、合并记录不唯一、头或基线不符';
  function logFailure(LOG_ERROR: string, tokens: Record<string, string> = {}) {
    const result = classify(fixture(), { LOG: 'private-log-body', LOG_ERROR, ...tokens });
    expect(result.mode).toBe('full');
    expect(result.summary + result.transcript).not.toContain('private-log-body');
    const summary = /^<pre>(.*)<\/pre>$/m.exec(result.summary)?.[1];
    const notice = /^::notice title=main push::(.*)$/m.exec(result.notice)?.[1];
    expect(summary).toContain(reason);
    expect(notice).toBe(summary);
    return { note: summary!, output: result.summary + result.transcript };
  }

  it('V1 gh 2.106.0 遇到带颜色的分类日志仍能复用', () => {
    const data = fixture();
    expect(classify(data, { LOG: jobLog(data.line, ['\x1b[32mapp.ts\x1b[0m']) }).mode).toBe('reuse');
  });
  it('V2 只有取日志带 --allow-escape-sequences，运行和作业清单拒绝附加参数', () => {
    expect(classify(fixture(), { REQUIRE_LOG_FLAG: '1' }).mode).toBe('reuse');
  });
  it('V3 取日志失败只附标准错误首行，摘要和 notice 均保留 [c]', () => {
    const first = 'gh: Not Found (HTTP 404)';
    const { note, output } = logFailure(first + '\r\nprivate-second-line');
    expect(note).toContain(first);
    expect(output).not.toContain('private-second-line');
    expect(output).not.toContain('Command failed');
  });
  it('V4 去控制字符，两个令牌都在截到 200 字前整体遮盖', () => {
    const GH_TOKEN = 'fake-alpha';
    const GITHUB_TOKEN = 'fake-bravo-cross-boundary';
    const prefix = 'gh:\x1b\t拒绝\x7f\x80 ' + GH_TOKEN + ' ';
    const line = prefix.padEnd(191, '.') + GITHUB_TOKEN + ' ' + '尾'.repeat(220);
    const { note, output } = logFailure(line, { GH_TOKEN, GITHUB_TOKEN });
    expect(output).not.toMatch(/fake-|alpha|bravo|boundary/);
    expect(note).not.toMatch(/\p{Cc}/u);
    expect(note).toContain('gh:拒绝 ');
    expect(note.slice(note.indexOf('gh:'))).toHaveLength(200);
  });
  it('V5 标准错误为空时原样保留 [c]', () => {
    expect(logFailure('').note).toBe(reason);
  });
});

describe('AC-CI-F784 push 复用', () => {
  it('P2-1 真实步骤次序和输出与工作流绑定，正常日志可复用', () => {
    const changes = job('changes');
    expect(changes).toContain(checkoutStep.replace('##[group]Run ', 'uses: '));
    for (const id of ['classify', 'generated']) {
      expect(shell(changes.split('- id: ' + id)[1]!).split('\n')[0]).toBe(runShell.slice('##[group]Run '.length));
    }
    const generated = shell(changes.split('- id: generated')[1]!);
    expect(generated).toContain('echo "strict=$strict"');
    expect(generated).toContain('::notice title=生成物新鲜度::GENERATED_STRICT=$strict，$mode：$reason');
    reuse(merge);
  });
  it('P2-1 两个标记都只在分类的文件名输出中', () => {
    const data = fixture();
    full('c', data, { LOG: jobLog('checkout', [data.line, strictNotice], [runShell, endGroup]) });
  });
  it('P2-1 只有分类步骤打印严格标记', () => {
    const data = fixture();
    full('e', data, { LOG: jobLog(data.line, [strictNotice], [runShell, endGroup, 'strict=1']) });
  });
  it('P2-1 分类输出假冒生成物步骤，真实分界存在或被遮盖都不复用', () => {
    const data = fixture();
    const fake = [runShell, endGroup, 'strict=1', strictNotice];
    for (const boundary of [runShell, '##[group]Run ***']) {
      const LOG = jobLog(data.line, fake, [boundary, endGroup, '***']);
      expect(classify(data, { LOG }).mode).toBe('full');
    }
  });
  it('P2-1 checkout 和 shell 分界缺失或重复不得采信', () => {
    const { log } = fixture();
    for (const marker of [checkoutStep, runShell]) {
      full('c', fixture(), { LOG: log.replace(marker, '***') });
      full('c', fixture(), { LOG: jobLog(fixture().line, [marker]) });
    }
  });
  it('P2-2 推送中间改动 .github 再还原，末次合入与已测树一致也完整', () => {
    git('read-tree', base);
    put('.github/workflows/example.yml');
    const changed = commit(base);
    git('read-tree', base);
    const reverted = commit(changed);
    git('read-tree', head);
    const m = commit(reverted, head);
    expect(git('diff', '--name-only', base, m, '--', '.github')).toBe('');
    full('a', fixture(), { GITHUB_SHA: m });
  });
  it('P2-2 被合并结果隐藏的侧支修改仍算，含合并提交自己产生的修改', () => {
    for (const parents of [[base], [base, later]]) {
      git('read-tree', base);
      put('.github/workflows/example.yml');
      const changed = commit(...parents);
      git('read-tree', base);
      const first = commit(base, changed);
      git('read-tree', head);
      full('a', fixture(), { GITHUB_SHA: commit(first, head) });
    }
  });
  it('P2-2 侧支合并时退回 before 已替换的旧版本再还原，不是同步现有内容', () => {
    git('read-tree', base);
    put('.github/workflows/example.yml', 'current');
    const before = commit(base);
    put('app.ts');
    const feature = commit(before);
    git('read-tree', head);
    const rolledBack = commit(feature, base);
    git('read-tree', feature);
    const restored = commit(rolledBack, before);
    const data = fixture();
    data.run.head_sha = restored;
    data.log = data.log.replace(head, restored).replace(base, before);
    full('a', data, { BEFORE: before, GITHUB_SHA: commit(before, restored), HEAD_SHA: restored });
  });
  it('P2-2 分支合入 main 仅带进 before 已有的 .github 内容仍复用', () => {
    git('read-tree', base);
    put('.github/workflows/example.yml');
    const before = commit(base);
    put('app.ts');
    const synced = commit(head, before);
    const m = commit(before, synced);
    const data = fixture();
    data.run.head_sha = synced;
    data.log = data.log.replace(head, synced).replace(base, before);
    expect(classify(data, { BEFORE: before, GITHUB_SHA: m, HEAD_SHA: synced }).mode).toBe('reuse');
  });
  it('矩阵的 29 个名字逐一成功且树完全相同', () => {
    expect(new Set(names).size).toBe(29);
    reuse(merge);
  });
  it('B 早于第一父，差异仅中文文档、图片和 TSV', () => {
    const files = ['说明.md', 'docs/进度 表.tsv', 'reference/a.png'];
    git('read-tree', base);
    for (const f of files) put(f);
    const first = commit(base);
    put('app.ts');
    reuse(commit(first, head), files);
  });
  it.each(['x.ts', 'docs/x.py', 'docs/x.json', 'docs/x.html'])('混有 %s 则完整', (file) => {
    git('read-tree', head);
    put('说明.md');
    put(file);
    full('f', fixture(), { GITHUB_SHA: commit(base, head) });
  });
  it('代码改名成文档仍计旧路径', () => {
    git('read-tree', head);
    renameSync(join(dir, 'app.ts'), join(dir, 'app.md'));
    git('update-index', '--remove', 'app.ts');
    git('add', 'app.md');
    full('f', fixture(), { GITHUB_SHA: commit(base, head) });
  });
  it('非两父、before 缺失或推送含 .github/ 改动', () => {
    full('a', fixture(), { GITHUB_SHA: head });
    full('a', fixture(), { BEFORE: '0'.repeat(40) });
    git('read-tree', head);
    full('a', fixture(), { GITHUB_SHA: commit(base, head, later) });
    put('.github/notes.md');
    full('a', fixture(), { GITHUB_SHA: commit(base, head) });
  });
  it.each(['failure', 'cancelled', 'skipped'])('分片或竞态 %s', (result) => {
    for (const i of [1, 11, 20, 29]) {
      const data = fixture();
      data.jobs[i]!.conclusion = result;
      full('b', data);
    }
  });
  it.each(['docs', 'light'])('%s 结论 success 但分片跳过', (mode) => {
    const data = fixture();
    for (const j of data.jobs.slice(1, 30)) j.conclusion = 'skipped';
    if (mode === 'light') for (const j of data.jobs.slice(30)) j.name += ' 待队首运行';
    full('b', data);
  });
  it('红运行、头不符、查无、查询失败、坏 JSON、作业清单不全、缺片、重名', () => {
    for (const change of [{ conclusion: 'failure' }, { head_sha: base }, { event: 'push' }, { path: 'other.yml' }]) {
      const data = fixture();
      Object.assign(data.run, change);
      full('b', data);
    }
    full('b', fixture(), { RUNS: '{"workflow_runs":[]}' });
    full('b', fixture(), { GITHUB_REPOSITORY: 'error' });
    full('b', fixture(), { RUNS: '{' });
    const data = fixture();
    full('b', data, { JOBS: JSON.stringify({ total_count: 99, jobs: data.jobs }) });
    data.jobs.push(data.jobs[1]!);
    full('b', data);
    data.jobs.splice(1, 2);
    full('b', data);
  });
  it('日志缺失、无 Merge 行、头不对、基线不是祖先、两种取值', () => {
    const { log, line } = fixture();
    for (const LOG of [
      '',
      log.replace(line, ''),
      log.replace(head, base),
      log.replace(base, later),
      log + '\n' + line.replace(base, later),
    ])
      full('c', fixture(), { LOG });
  });
  it('合并冲突、未严格检查、重算的树不同于 PR 头', () => {
    const data = fixture();
    full('e', data, { LOG: data.log.replace('STRICT=1', 'STRICT=0') });
    git('read-tree', head);
    full('e', data, { GITHUB_SHA: commit(later, head), LOG: data.log.replace(base, later) });
    git('read-tree', base);
    put('app.ts', 'conflict');
    const conflict = commit(base);
    full('d', data, { GITHUB_SHA: commit(conflict, head), LOG: data.log.replace(base, conflict) });
  });
});

describe('AC-CI-F784 工作流接线', () => {
  it.each(['历史失败', '脚本异常', '脚本返回 full', '实际脚本写失败'])('P2-3 摘要是目录，%s 仍输出 full', (cause) => {
    const overrides: Record<string, string> = { GITHUB_STEP_SUMMARY: dir };
    if (cause === '历史失败') overrides.HISTORY = 'failure';
    if (cause === '脚本异常' || cause === '脚本返回 full') {
      overrides.PATH = join(dir, cause === '脚本异常' ? 'fail' : 'full') + ':/usr/bin:/bin';
    }
    expect(classify(fixture(), overrides).mode).toBe('full');
  });
  it('P2-3 生成物步骤写摘要失败仍成功输出 strict', () => {
    const output = join(dir, 'generated-output');
    const env = { EVENT_NAME: 'push', GITHUB_STEP_SUMMARY: dir, GITHUB_OUTPUT: output };
    const generated = shell(job('changes').split('- id: generated')[1]!);
    const result = spawnSync('bash', ['-c', generated], { env, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(output, 'utf8').trim()).toBe('strict=1');
  });
  it('只在 push 取历史，历史和脚本失败照跑，两个日志标记来自 PR checkout 和 generated', () => {
    const changes = job('changes');
    expect(changes).toMatch(/permissions:\n {6}contents: read\n {6}actions: read/);
    const history = changes.split('- id: history')[1]?.split('- id: classify')[0];
    expect(history).toContain("if: github.event_name == 'push'");
    expect(history).toContain('fetch-depth: 0');
    expect(history).toContain('continue-on-error: true');
    expect(changes).toContain('HISTORY: ${{ steps.history.outcome }}');
    expect(changes).toContain('BEFORE: ${{ github.event.before }}');
    expect(changes).toMatch(
      /uses: actions\/checkout@v4\n +if: github.event_name == 'pull_request'\n +with:\n +fetch-depth: 2/,
    );
    expect(changes).toContain('::GENERATED_STRICT=$strict');
    expect(changes).toContain("git diff --quiet 'HEAD^2' HEAD");
    for (const HISTORY of ['failure', 'skipped']) expect(classify(fixture(), { HISTORY }).mode).toBe('full');
    for (const EVENT_NAME of ['schedule', 'workflow_dispatch']) {
      const result = classify(fixture(), { EVENT_NAME });
      expect(result.mode).toBe('full');
      expect(result.summary).not.toContain('29/29');
    }
    expect(classify(fixture(), { PATH: join(dir, 'fail') + ':/usr/bin:/bin' }).mode).toBe('full');
  });
  it('reuse 运行轻量检查与审计，跳过全部分片与竞态', () => {
    for (const id of ['light', 'light-evidence', 'audit-prod', ...shardJobs]) {
      const condition = /^ {4}if: (.*)$/m.exec(job(id))![1]!;
      const ctx = { github: { event: { pull_request: {} } }, needs: { changes: { outputs: { mode: 'reuse' } } } };
      expect(runInNewContext(condition, ctx)).toBe(!shardJobs.includes(id));
    }
  });
  it.each(['check', 'test-pg'])('%s 真实汇总 shell 五种模式', (id) => {
    const body = job(id);
    const run = (MODE: string, override: Record<string, string> = {}) => {
      const shards = MODE === 'full' ? 'success' : 'skipped';
      const env = {
        MODE,
        CHANGES_RESULT: 'success',
        LIGHT_RESULT: MODE === 'docs' ? 'skipped' : 'success',
        EVIDENCE_RESULT: MODE === 'docs' ? 'skipped' : 'success',
        AUDIT_RESULT: MODE === 'docs' ? 'skipped' : 'success',
        SHARDS_RESULT: shards,
        APP_ROLE_SHARDS_RESULT: shards,
        RACE_RESULT: shards,
        ...override,
      };
      return spawnSync('bash', ['-c', shell(body)], { env }).status;
    };
    for (const mode of ['docs', 'light', 'full', 'reuse']) expect(run(mode), mode).toBe(0);
    expect(run('unknown')).toBe(1);
    for (const key of ['CHANGES_RESULT', 'LIGHT_RESULT', 'AUDIT_RESULT']) {
      expect(run('reuse', { [key]: 'failure' })).toBe(1);
      expect(run('reuse', { [key]: 'skipped' })).toBe(1);
    }
    expect(body).toContain('AUDIT_RESULT: ${{ needs.audit-prod.result }}');
    expect(body).toContain('LIGHT_RESULT: ${{ needs.light.result }}');
    const keys = id === 'check' ? ['SHARDS_RESULT'] : ['SHARDS_RESULT', 'APP_ROLE_SHARDS_RESULT', 'RACE_RESULT'];
    for (const key of keys)
      for (const value of ['failure', 'success', 'cancelled']) {
        expect(run('reuse', { [key]: value })).toBe(1);
      }
  });
  it('DEC-1519 定时、手动各自独立，push、PR、队首、无关标签保持原组与取消行为', () => {
    const group = (event: string, run = 101, action = '', label = '') =>
      render(workflow, 'group', event, run, action, label);
    expect(workflow).toMatch(/^ {2}cancel-in-progress: true$/m);
    expect(group('pull_request', 101, 'synchronize')).toBe('ci-784');
    expect(group('pull_request', 101, 'labeled', 'queue-head')).toBe('ci-784');
    expect(group('pull_request', 101, 'labeled', 'reviewed')).toBe('ci-ignored-label-101');
    expect(group('push')).toBe('ci-refs/heads/main');
    const groups = [
      group('push'),
      group('schedule'),
      group('schedule', 102),
      group('workflow_dispatch', 103),
      group('workflow_dispatch', 104),
    ];
    expect(new Set(groups).size).toBe(5);
    expect(groups[1]).toContain('101');
    expect(groups[3]).toContain('103');
  });
});

describe('AC-CI-F792 E4 快检不计入复用所需的 29 项', () => {
  function withEvidence() {
    const data = fixture();
    data.jobs.push({ name: 'light checks (F090b evidence, Node 24)', id: 100, conclusion: 'success' });
    return data;
  }

  it('新增快检作业后仍复用', () => {
    expect(classify(withEvidence()).mode).toBe('reuse');
  });

  it.each(names)('有快检但缺少 %s 时仍跑完整测试', (missing) => {
    const data = withEvidence();
    data.jobs = data.jobs.filter((item) => item.name !== missing);
    full('b', data);
  });
});
