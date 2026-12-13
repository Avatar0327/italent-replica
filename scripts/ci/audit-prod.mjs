import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// 甲-6a-2：每次都校验整份白名单，到期日按 UTC 当天结束计算。
const entries = JSON.parse(readFileSync('scripts/ci/audit-allowlist.json', 'utf8'));
assert(Array.isArray(entries), '审计白名单必须是数组');
const today = new Date().toISOString().slice(0, 10);
const allowed = new Set();
// 包名规则对齐 npm 的 validate-npm-package-name（新包规则）；scope 后的名字部分允许以 _ 开头。
function validPackageName(name) {
  if (typeof name !== 'string' || !name || name.length > 214 || name !== name.toLowerCase()) return false;
  if (/^[._]/.test(name) || ['node_modules', 'favicon.ico'].includes(name)) return false;
  const parts = /^@([^/]+)\/([^/]+)$/.exec(name)?.slice(1) ?? [name];
  return parts.every((part) => encodeURIComponent(part) === part && !/[~'!()*]/.test(part));
}
for (const { package: name, id, reason, expires } of entries) {
  // 豁免按包名与公告编号成对匹配；GHSA 字符集取 GitHub 实际使用的 20 个字母数字。
  assert(validPackageName(name), '白名单包名无效');
  assert(typeof id === 'string' && /^GHSA(-[2-9cfghjmpqrvwx]{4}){3}$/.test(id), '白名单编号无效');
  assert(!allowed.has(`${name} ${id}`), '白名单条目重复');
  assert(typeof reason === 'string' && reason.trim(), `白名单 ${id} 缺少理由`);
  const time = Date.parse(expires);
  assert(Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === expires, `白名单 ${id} 日期无效`);
  assert(expires >= today, `白名单 ${id} 已过期`);
  allowed.add(`${name} ${id}`);
}

// pnpm 10 的 JSON 模式按阈值过滤 advisories。仅有公告时的退出码 1 可以由白名单消解。
const result = spawnSync('pnpm', ['audit', '--prod', '--audit-level=high', '--json'], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
});
if (result.error) throw result.error;
const report = JSON.parse(result.stdout);
assert(!report.error && report.metadata?.vulnerabilities, 'pnpm audit 未返回有效报告');
const findings = Object.values(report.advisories);
assert.equal(result.status, findings.length ? 1 : 0, 'pnpm audit 退出码异常');
for (const { module_name: name, github_advisory_id: id, severity, patched_versions: patched } of findings) {
  // 与 pnpm 的无修复版本判定一致，有修复版时原豁免自动失效。
  if (patched === '<0.0.0' && allowed.has(`${name} ${id}`)) continue;
  console.error(`生产依赖审计未通过：${severity} ${name} ${id}`);
  process.exitCode = 1;
}
