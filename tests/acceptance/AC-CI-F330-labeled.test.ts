/** DEC-694②：直接读取 workflow 的条件、名称、并发键和汇总 shell，验证 labeled 隔离与既有门禁。 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { beforeAll, describe, expect, it } from 'vitest';
import { EVIDENCE_STRICT_ENV, gateEvidence } from './support/route-policy/evidence-gate.js';
import { staleGroups } from './support/route-policy/evidence-report.js';

const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
const jobs = workflow.slice(workflow.indexOf('\njobs:\n'));
const required = ['lint / typecheck / test (PGlite, Node 24)', 'test (PostgreSQL 16)'];

function job(id: string): string {
  const body = new RegExp(`^  ${id}:\\n([\\s\\S]*?)(?=^  [a-z][a-z-]*:|$(?![\\s\\S]))`, 'm').exec(jobs)?.[1];
  if (!body) throw new Error(`未找到 job ${id}`);
  return body;
}

function scalar(body: string, key: string, indent: number): string {
  const match = new RegExp(`^ {${indent}}${key}: (.*)(?:\\n((?: {${indent + 2}}.*\\n)*))?`, 'm').exec(body);
  const value = match?.[1];
  if (value === undefined) throw new Error(`未找到 ${key}`);
  return value === '>-' ? (match?.[2] ?? '').trim().replace(/\s*\n\s*/g, ' ') : value;
}

function context(action = 'labeled', label = 'queue-head', mode = 'full', event = 'pull_request', draft = false) {
  return {
    github: {
      event_name: event,
      run_id: 101,
      ref: 'refs/heads/main',
      event: { action, label: { name: label }, pull_request: { number: 330, draft } },
    },
    needs: { changes: { outputs: { mode }, result: mode ? 'success' : 'skipped' } },
    matrix: { node: 24, shard: 1 },
    always: () => true,
    format: (template: string, ...args: unknown[]) => template.replace(/\{(\d+)\}/g, (_, i) => String(args[+i])),
  };
}

// 本文件只求值受信任仓库内的布尔/字符串表达式子集；不模拟 Actions 调度器或网络。
function evaluate(expression: string, ctx = context()): unknown {
  return runInNewContext(expression, ctx, { timeout: 1000 });
}
function render(template: string, ctx = context()): string {
  return template.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression) => String(evaluate(expression, ctx)));
}
function enabled(id: string, ctx = context()): unknown {
  return evaluate(scalar(job(id), 'if', 4).replace(/^\$\{\{\s*|\s*\}\}$/g, ''), ctx);
}
function checkNames(ctx = context()): string[] {
  return ['check', 'test-pg'].map((id) => render(scalar(job(id), 'name', 4), ctx));
}
function group(ctx = context()): string {
  return render(scalar(workflow, 'group', 2), ctx);
}

function aggregate(id: string, env: Record<string, string>): number | null {
  const script = / {8}run: \|\n((?: {10}.*\n|\n)*)/.exec(job(id))?.[1];
  if (!script) throw new Error(`未找到 ${id} 汇总脚本`);
  return spawnSync('bash', ['-c', script.replace(/^ {10}/gm, '')], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  }).status;
}

// 正常运行时两份快照一致，子进程只改变 levelOf 的摘要，复用 F-039 的真实差异计算和门禁。
const sample = 'AC-CI-P4 依赖摘要与登记一致';
it(sample, () => {
  const root = 'fixture.ts#gate';
  const dep = 'fixture.ts#levelOf';
  const snapshot = (hash: string) => ({
    units: { 'fixture.ts': { gate: 'same' } },
    unitBindings: { [root]: 'same' },
    graph: { [root]: [dep] },
    nodes: { [dep]: [hash, 'same'] as const },
  });
  const roots = new Map([[root, [{ route: 'GET /fixture', label: '校验' }]]]);
  const cur = snapshot(process.env['P4_DEP_DIGEST'] ?? 'before');
  const groups = staleGroups({ reg: snapshot('before'), cur, roots });
  const drift = groups.map((group) => ({ route: 'GET /fixture', code: 'EVIDENCE_STALE', detail: group.node, group }));
  expect(gateEvidence(drift, 'P4')).toEqual([]);
});

describe('AC-CI-P4 完整 CI 的 F-039 证据门禁', () => {
  let result: 'success' | 'failure';
  beforeAll(() => {
    // 三组分片共用顶层开关，隔离本机、light 步骤和父 Vitest worker 的环境。
    const env = /^env:\n((?: {2}.*\n)+)/m.exec(workflow)?.[1] ?? '';
    const value = /^ {2}ROUTE_POLICY_EVIDENCE_STRICT: '([01])'$/m.exec(env)?.[1];
    const childEnv: NodeJS.ProcessEnv = { ...process.env, GENERATED_STRICT: '0', P4_DEP_DIGEST: 'after' };
    childEnv[EVIDENCE_STRICT_ENV] = value;
    for (const key of Object.keys(childEnv)) if (key.startsWith('VITEST')) delete childEnv[key];
    const vitest = fileURLToPath(new URL('../../node_modules/vitest/vitest.mjs', import.meta.url));
    const child = spawnSync(process.execPath, [vitest, 'run', fileURLToPath(import.meta.url), '-t', sample], {
      env: childEnv,
      encoding: 'utf8',
    });
    const output = child.stdout + child.stderr;
    expect(child.error).toBeUndefined();
    if (child.status !== 0) {
      expect(child.status, output).toBe(1);
      expect(output).toContain('EVIDENCE_STALE');
      expect(output).toContain('fixture.ts#levelOf');
    }
    result = child.status === 0 ? 'success' : 'failure';
  });

  it.each([
    ['check-shards', 'check', 'SHARDS_RESULT'],
    ['test-pg-shards', 'test-pg', 'SHARDS_RESULT'],
    ['test-pg-app-role-shards', 'test-pg', 'APP_ROLE_SHARDS_RESULT'],
  ] as const)('%s 证据过期时必需检查失败', (shard, summary, resultKey) => {
    const body = job(shard);
    expect(enabled(shard)).toBe(true);
    expect(body).not.toContain(EVIDENCE_STRICT_ENV);
    expect(body).not.toMatch(/^ {4}continue-on-error:/m);
    const step = body.split(/^ {6}- /m).find((s) => s.includes('pnpm test'));
    expect(step).toContain('shard-files.txt');
    // full 条件在 job 上，测试步骤必须无条件执行。
    expect(step).not.toMatch(/^\s*if\s*:/m);
    expect(step).not.toContain('continue-on-error:');
    expect(step?.split('\n        env:')[0]).not.toContain('||');
    expect(job(summary)).toContain(resultKey + ': ${{ needs.' + shard + '.result }}');

    const green = {
      MODE: 'full',
      CHANGES_RESULT: 'success',
      LIGHT_RESULT: 'success',
      EVIDENCE_RESULT: 'success',
      SHARDS_RESULT: 'success',
      APP_ROLE_SHARDS_RESULT: 'success',
      RACE_RESULT: 'success',
    };
    expect(aggregate(summary, green)).toBe(0);
    expect(aggregate(summary, { ...green, [resultKey]: result })).toBe(1);
  });
});

describe('AC-CI-F330 labeled 触发与隔离', () => {
  it('DEC-694②：queue-head labeled 进入原 PR 并发组，正常推送仍可取消旧运行', () => {
    expect(group()).toBe('ci-330');
    expect(group(context('synchronize', '', 'full'))).toBe(group());
    expect(workflow).toContain('cancel-in-progress: true');
    expect(enabled('changes')).toBe(true);
    expect(checkNames()).toEqual(required);
    expect(render(scalar(job('changes'), 'name', 4))).toBe('classify changes');
    expect(render(scalar(job('light'), 'name', 4))).toBe('light checks (lint / typecheck / build / unit, Node 24)');
    expect(render(scalar(job('check-shards'), 'name', 4))).toBe('test (PGlite, Node 24, shard 1/10)');
  });

  it.each(['reviewed', 'queue-head-extra', ''])('DEC-694②：其他标签 %s 隔离且所有入口跳过，不占必需检查名', (label) => {
    const ignored = context('labeled', label, '');
    expect(group(ignored)).not.toBe(group());
    const next = context('labeled', label, '');
    next.github.run_id++;
    expect(group(next)).not.toBe(group(ignored));
    for (const id of ['changes', 'check', 'test-pg']) expect(enabled(id, ignored)).toBe(false);
    for (const name of checkNames(ignored)) expect(required).not.toContain(name);
    for (const id of [
      'changes',
      'light',
      'light-evidence',
      'check-shards',
      'test-pg-shards',
      'test-pg-app-role-shards',
      'test-pg-race',
    ]) {
      expect(render(scalar(job(id), 'name', 4), ignored)).not.toBe(render(scalar(job(id), 'name', 4)));
    }
    // 其余 job 依赖 changes 的成功，不能带 always() 绕过已跳过的分类 job。
    for (const id of [
      'light',
      'light-evidence',
      'check-shards',
      'test-pg-shards',
      'test-pg-app-role-shards',
      'test-pg-race',
    ]) {
      expect(scalar(job(id), 'needs', 4)).toBe('changes');
      expect(scalar(job(id), 'if', 4)).not.toMatch(/always\(|!cancelled\(/);
    }
  });

  it.each(['opened', 'synchronize', 'reopened', 'ready_for_review'])(
    'DEC-454①：常规 %s 事件名称与分类失败行为不变',
    (action) => {
      expect(checkNames(context(action, '', 'full'))).toEqual(required);
      expect(checkNames(context(action, '', 'docs'))).toEqual(required);
      expect(checkNames(context(action, '', ''))).toEqual(required);
      for (const name of checkNames(context(action, '', 'light'))) expect(required).not.toContain(name);
      expect(enabled('check', context(action, '', ''))).toBe(true);
    },
  );

  it('DEC-1519：Draft 不跑，push 保留原组，定时和手动按运行独立分组，必需名不变', () => {
    for (const id of ['changes', 'check', 'test-pg'])
      expect(enabled(id, context('labeled', 'queue-head', '', 'pull_request', true))).toBe(false);
    for (const event of ['push', 'schedule', 'workflow_dispatch']) {
      const ctx = context('', '', 'full', event);
      // 非 PR payload 没有 number；Actions 空属性以空串参与求值。
      Object.assign(ctx.github.event.pull_request, { number: '' });
      expect(group(ctx)).toBe(event === 'push' ? 'ci-refs/heads/main' : `ci-run-${ctx.github.run_id}`);
      expect(checkNames(ctx)).toEqual(required);
      expect(enabled('changes', ctx)).toBe(true);
    }
  });

  it('DEC-454①：full 汇总要求每个依赖成功，失败/取消/跳过/分类失败均不放行', () => {
    for (const id of ['check', 'test-pg']) {
      const env = {
        CHANGES_RESULT: 'success',
        MODE: 'full',
        LIGHT_RESULT: 'success',
        EVIDENCE_RESULT: 'success',
        SHARDS_RESULT: 'success',
        APP_ROLE_SHARDS_RESULT: 'success',
        RACE_RESULT: 'success',
      };
      expect(aggregate(id, env)).toBe(0);
      const keys =
        id === 'check'
          ? ['CHANGES_RESULT', 'LIGHT_RESULT', 'EVIDENCE_RESULT', 'SHARDS_RESULT']
          : ['CHANGES_RESULT', 'EVIDENCE_RESULT', 'SHARDS_RESULT', 'APP_ROLE_SHARDS_RESULT', 'RACE_RESULT'];
      for (const key of keys)
        for (const result of ['failure', 'cancelled', 'skipped']) {
          expect(aggregate(id, { ...env, [key]: result })).not.toBe(0);
        }
      expect(aggregate(id, { ...env, MODE: '' })).not.toBe(0);
    }
  });

  it('DEC-344：docs 汇总只允许跳过分片，light 继续使用原校验', () => {
    for (const mode of ['docs', 'light']) {
      const env = {
        CHANGES_RESULT: 'success',
        MODE: mode,
        LIGHT_RESULT: mode === 'docs' ? 'skipped' : 'success',
        EVIDENCE_RESULT: mode === 'docs' ? 'skipped' : 'success',
        SHARDS_RESULT: 'skipped',
        APP_ROLE_SHARDS_RESULT: 'skipped',
        RACE_RESULT: 'skipped',
      };
      for (const id of ['check', 'test-pg']) {
        expect(aggregate(id, env)).toBe(0);
        expect(aggregate(id, { ...env, SHARDS_RESULT: 'failure' })).not.toBe(0);
      }
    }
  });
});

describe('AC-CI-F792 证据快检独立作业（DEC-1567）', () => {
  for (const id of ['check', 'test-pg']) {
    it(`E1 ${id} 依赖快检并传入其结果`, () => {
      const body = job(id);
      expect(scalar(body, 'needs', 4).slice(1, -1).split(/,\s*/)).toContain('light-evidence');
      expect(scalar(body, 'EVIDENCE_RESULT', 10)).toBe('${{ needs.light-evidence.result }}');
    });

    it.each(['docs', 'light', 'full', 'reuse'])(`E1 ${id} 在 %s 只接受对应的快检结果`, (mode) => {
      const expected = mode === 'docs' ? 'skipped' : 'success';
      const shards = mode === 'full' ? 'success' : 'skipped';
      const env = {
        MODE: mode,
        CHANGES_RESULT: 'success',
        LIGHT_RESULT: expected,
        AUDIT_RESULT: expected,
        SHARDS_RESULT: shards,
        APP_ROLE_SHARDS_RESULT: shards,
        RACE_RESULT: shards,
      };
      for (const result of ['success', 'skipped', 'failure', 'cancelled', '']) {
        expect(aggregate(id, { ...env, EVIDENCE_RESULT: result }), `快检结果 "${result}"`).toBe(
          result === expected ? 0 : 1,
        );
      }
    });
  }

  it('E2 light 时限为 15 分钟', () => {
    expect(scalar(job('light'), 'timeout-minutes', 4)).toBe('15');
  });

  it('E2 快检固定 Node 24，名称隔离无关标签，启动条件与 light 相同，时限 10 分钟', () => {
    const body = job('light-evidence');
    const name = scalar(body, 'name', 4);
    expect(render(name)).toBe('light checks (F090b evidence, Node 24)');
    expect(render(name, context('labeled', 'reviewed', ''))).toBe('忽略无关标签 / ' + render(name));
    expect(scalar(body, 'needs', 4)).toBe('changes');
    expect(scalar(body, 'if', 4)).toBe(scalar(job('light'), 'if', 4));
    expect(scalar(body, 'timeout-minutes', 4)).toBe('10');
    expect(scalar(body, 'runs-on', 4)).toBe('ubuntu-24.04');
    expect(body).not.toMatch(/^ +matrix:/m);
    expect(scalar(body, 'node-version', 10)).toBe('24');
    expect(scalar(body, 'cache', 10)).toBe('pnpm');
  });

  it('E3 仅 light 且 evidence_check=true 执行全部五步', () => {
    const steps = job('light-evidence')
      .split(/^ {6}- /m)
      .slice(1);
    expect(steps.map((step) => step.split(/\n| #/)[0])).toEqual([
      'uses: actions/checkout@v4',
      'uses: pnpm/action-setup@v4',
      'uses: actions/setup-node@v4',
      'run: pnpm install --frozen-lockfile',
      'name: F090b 证据快检（F-573）',
    ]);
    for (const step of steps) {
      const condition = scalar(step, 'if', 8);
      expect(condition).toBe("needs.changes.outputs.mode == 'light' && needs.changes.outputs.evidence_check == 'true'");
      for (const mode of ['light', 'full', 'reuse']) {
        for (const flag of ['true', 'false']) {
          const ctx = context('synchronize', '', mode);
          Object.assign(ctx.needs.changes.outputs, { evidence_check: flag });
          expect(evaluate(condition, ctx)).toBe(mode === 'light' && flag === 'true');
        }
      }
    }
    expect(scalar(steps[4]!, 'GENERATED_STRICT', 10)).toBe('${{ needs.changes.outputs.generated_strict }}');
  });

  it('E5 队首 full 仍启动快检作业，只有 docs 跳过作业', () => {
    expect(enabled('light-evidence', context('labeled', 'queue-head', 'full'))).toBe(true);
    expect(enabled('light-evidence', context('synchronize', '', 'light'))).toBe(true);
    expect(enabled('light-evidence', context('synchronize', '', 'docs'))).toBe(false);
  });
});
