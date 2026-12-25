// DEC-1515：只输出模式。诊断不回显命令错误、查询内容或作业日志。
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const sha = /^[a-f0-9]{40}$/;
const shards = (label, n) => Array.from({ length: n }, (_, i) => `test (${label}, shard ${i + 1}/${n})`);
const expected = [
  ...shards('PGlite, Node 24', 10),
  ...shards('PostgreSQL 16', 9),
  ...shards('PostgreSQL 16 app_owner', 9),
  'test (PostgreSQL 16, F-043 race)',
];

function requireProof(ok) {
  if (!ok) throw new Error('缺少复用证据');
}

function decide({ GITHUB_SHA: m, BEFORE: before, GITHUB_REPOSITORY: repo }, execute) {
  const git = (...args) => execute('git', args).trim();
  const api = (path) => execute('gh', ['api', `repos/${repo}/actions/${path}`]);
  let reason = '[a] 未取得两个父提交、before 或推送涉及 .github/';
  try {
    requireProof(sha.test(m) && sha.test(before) && git('rev-parse', '--is-shallow-repository') === 'false');
    const parents = git('show', '-s', '--format=%P', m).split(' ');
    const [first, head] = parents;
    requireProof(parents.length === 2 && parents.every((p) => sha.test(p)));
    git('cat-file', '-e', before + '^{commit}');
    git('diff', '--quiet', '--no-renames', before, m, '--', '.github');

    reason = '[b] 未找到完整成功的 PR 运行或作业清单不可用';
    const path = `workflows/ci.yml/runs?head_sha=${head}&event=pull_request&per_page=100`;
    const { workflow_runs: runs } = JSON.parse(api(path));
    for (const run of runs) {
      if (
        run.head_sha !== head ||
        run.event !== 'pull_request' ||
        run.path !== '.github/workflows/ci.yml' ||
        run.status !== 'completed' ||
        run.conclusion !== 'success'
      )
        continue;
      const { id, run_attempt: attempt } = run;
      requireProof(Number.isSafeInteger(id) && Number.isSafeInteger(attempt));
      // 绑定同一次尝试，避免重跑期间把旧结论和新日志拼在一起。
      const { jobs, total_count: count } = JSON.parse(api(`runs/${id}/attempts/${attempt}/jobs?per_page=100`));
      requireProof(Array.isArray(jobs) && jobs.length === count);
      const passed = (name) => {
        const matches = jobs.filter((job) => job.name === name);
        return matches.length === 1 && matches[0].conclusion === 'success';
      };
      if (!expected.every(passed) || !passed('classify changes')) continue;

      reason = '[c] 分类日志不可用、合并记录不唯一、头或基线不符';
      const job = jobs.find((j) => j.name === 'classify changes');
      requireProof(Number.isSafeInteger(job.id));
      const log = api(`jobs/${job.id}/logs`);
      const pattern = /(?:^|Z )HEAD is now at [a-f0-9]+ Merge ([a-f0-9]{40}) into ([a-f0-9]{40})\r?$/gm;
      const records = [...log.matchAll(pattern)];
      const base = records[0]?.[2];
      requireProof(base && records.every((r) => r[1] === head && r[2] === base));
      git('merge-base', '--is-ancestor', base, first);

      reason = '[d] 无法无冲突地重算 PR 合并树';
      const tree = git('merge-tree', '--write-tree', base, head);
      requireProof(sha.test(tree));

      reason = '[e] 未确认严格检查或 PR 合并树与头不同';
      requireProof(/##\[notice\]GENERATED_STRICT=1，严格/.test(log) && !log.includes('GENERATED_STRICT=0'));
      requireProof(tree === git('rev-parse', head + '^{tree}'));

      reason = '[f] 有非文档差异或无法确认差异';
      const script = fileURLToPath(new URL('../ci-classify.sh', import.meta.url));
      const diff = execute('bash', [script, '--push-diff', tree, m]);
      const paths = diff.split('\0');
      requireProof(paths.pop() === '');
      const detail = paths.length ? paths.map((p) => JSON.stringify(p)).join('、') : '完全相同';
      const link = `https://github.com/${repo}/actions/runs/${id}`;
      return { mode: 'reuse', note: `M=${m} M^2=${head} B=${base} PR 运行 ${id} ${link} 29/29 差异：${detail}` };
    }
  } catch {
    // 包括子进程超时、无效 JSON、日志不可读。只报告当前校验步骤。
  }
  return { mode: 'full', note: reason };
}

const deadline = Date.now() + 60000;
const { mode, note } = decide(process.env, (command, args) => {
  const timeout = deadline - Date.now();
  requireProof(timeout > 0);
  const out = execFileSync(command, args, { timeout, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
  return new TextDecoder('utf-8', { fatal: true }).decode(out);
});
if (process.env.GITHUB_STEP_SUMMARY) {
  const safe = note.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `<pre>${safe}</pre>\n`);
}
console.error(`::notice title=main push::${note.replaceAll('%', '%25')}`);
console.log(`mode=${mode}`);
