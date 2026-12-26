// DEC-1515：标准输出只写模式。取日志失败只附脱敏的标准错误首行，不回显作业日志。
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

// 不按路径裁剪历史，避免 Git 简化掉被还原或被合并结果遮住的侧支。
function checkWorkflowHistory(git, before, m) {
  const range = before + '..' + m;
  const mainline = new Set(git('rev-list', '--first-parent', range).split('\n'));
  const trees = new Map();
  function workflows(rev) {
    if (!trees.has(rev)) trees.set(rev, git('ls-tree', rev, '--', '.github'));
    return trees.get(rev);
  }
  for (const row of git('rev-list', '--parents', range).split('\n')) {
    const [commit, first, ...others] = row.split(' ');
    requireProof(sha.test(commit));
    const current = workflows(commit);
    if (current === (first ? workflows(first) : '')) continue;
    // 只豁免侧支从主线同步 before 已有的版本，不能借合并退回更老的版本。
    requireProof(current === workflows(before));
    requireProof(!mainline.has(commit) && others.length === 1 && current === workflows(others[0]));
    git('merge-base', '--is-ancestor', others[0], before);
  }
}

// PR 分类会逐行打印文件名。只接受唯一、顺序确定的三个步骤，拒绝分类输出开始后的遮盖或多余分界。
function evidenceSteps(log) {
  const lines = log.split(/\r?\n/).map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, ''));
  const starts = lines.flatMap((line, i) => (line.startsWith('##[group]Run ') ? [i] : []));
  const [checkout, classify, generated] = starts;
  const shell = '##[group]Run set -euo pipefail';
  requireProof(starts.length === 3 && lines[checkout] === '##[group]Run actions/checkout@v4');
  requireProof(lines[classify] === shell && lines[generated] === shell);
  const output = lines.indexOf('##[endgroup]', classify);
  requireProof(output > classify && output < generated && !lines.slice(output).some((s) => s.includes('***')));
  requireProof(!lines.slice(classify).some((s) => s.startsWith('HEAD is now at ')));
  const cleanup = lines.indexOf('Post job cleanup.');
  requireProof(cleanup > generated && cleanup === lines.lastIndexOf('Post job cleanup.'));
  return { checkout: lines.slice(checkout, classify), generated: lines.slice(generated, cleanup) };
}

function logFailureDetail(stderr) {
  if (!stderr?.length) return '';
  let line = stderr
    .toString()
    .split(/[\r\n\u2028\u2029]/, 1)[0]
    .replace(/\p{Cc}/gu, '');
  const tokens = [process.env.GH_TOKEN, process.env.GITHUB_TOKEN].filter(Boolean);
  // 先遮盖长令牌，避免共用前缀或截断时留下令牌片段。
  for (const token of tokens.sort((a, b) => b.length - a.length)) line = line.replaceAll(token, '***');
  return [...line.trim()].slice(0, 200).join('');
}

function decide({ GITHUB_SHA: m, BEFORE: before, GITHUB_REPOSITORY: repo }, execute) {
  const git = (...args) => execute('git', args).trim();
  const api = (path, ...flags) => execute('gh', ['api', `repos/${repo}/actions/${path}`, ...flags]);
  let reason = '[a] 未取得两个父提交、before 或推送涉及 .github/';
  try {
    requireProof(sha.test(m) && sha.test(before) && git('rev-parse', '--is-shallow-repository') === 'false');
    const parents = git('show', '-s', '--format=%P', m).split(' ');
    const [first, head] = parents;
    requireProof(parents.length === 2 && parents.every((p) => sha.test(p)));
    git('cat-file', '-e', before + '^{commit}');
    git('diff', '--quiet', '--no-renames', before, m, '--', '.github');
    checkWorkflowHistory(git, before, m);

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
      let log;
      try {
        log = api(`jobs/${job.id}/logs`, '--allow-escape-sequences');
      } catch (error) {
        const detail = logFailureDetail(error.stderr);
        if (detail) reason += `：${detail}`;
        throw error;
      }
      const steps = evidenceSteps(log);
      const pattern = /^HEAD is now at [a-f0-9]+ Merge ([a-f0-9]{40}) into ([a-f0-9]{40})$/;
      const records = steps.checkout.map((line) => pattern.exec(line)).filter(Boolean);
      const base = records[0]?.[2];
      requireProof(base && records.every((r) => r[1] === head && r[2] === base));
      git('merge-base', '--is-ancestor', base, first);

      reason = '[d] 无法无冲突地重算 PR 合并树';
      const tree = git('merge-tree', '--write-tree', base, head);
      requireProof(sha.test(tree));

      reason = '[e] 未确认严格检查或 PR 合并树与头不同';
      const end = steps.generated.indexOf('##[endgroup]');
      requireProof(end > 0 && steps.generated.length === end + 3 && steps.generated[end + 1] === 'strict=1');
      requireProof(steps.generated[end + 2].startsWith('##[notice]GENERATED_STRICT=1，严格'));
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
    // 包括子进程超时、无效 JSON、日志不可读，均回退到完整测试。
  }
  return { mode: 'full', note: reason };
}

const deadline = Date.now() + 60000;
let { mode, note } = decide(process.env, (command, args) => {
  const timeout = deadline - Date.now();
  requireProof(timeout > 0);
  const out = execFileSync(command, args, { timeout, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
  return new TextDecoder('utf-8', { fatal: true }).decode(out);
});
try {
  const safe = note.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `<pre>${safe}</pre>\n`);
} catch {
  mode = 'full';
  note = '无法记录运行摘要，执行完整测试';
}
console.error(`::notice title=main push::${note.replaceAll('%', '%25')}`);
console.log(`mode=${mode}`);
