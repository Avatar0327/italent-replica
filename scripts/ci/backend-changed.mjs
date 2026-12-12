#!/usr/bin/env node
// app_owner 片跳过判定（F-716，DEC-1231）：PR 的全部改动路径都落在“前端 / 文档白名单”内才判 backend_changed=false，
// 此时 ci.yml 的 app_owner 分片作业在步骤级跳过测试（作业照常启动并以 success 结束，合并队列按作业名认完整运行）。
// 失败即关：白名单之外的任何路径、重命名 / 删除 / 类型变更、空 diff、git 出错、非 pull_request 事件，一律判 backend_changed=true。
// 输入（环境变量）：EVENT_NAME（github.event_name）。pull_request 时在 GitHub 测试合并提交上运行：
// diff HEAD^1 HEAD 即本 PR 相对 base 的完整改动（口径同 scripts/ci-classify.sh）。
// 输出（stdout，由 ci.yml 追加到 GITHUB_OUTPUT）：backend_changed、backend_reason 与多行的 changed_files；
// 同时在 stderr 与 GITHUB_STEP_SUMMARY 写明参与判定的改动文件。本脚本永远以 0 退出：任何异常都按 true 输出。
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// 白名单只放前端与文档：apps/web 下的前端代码，docs 下的文档，以及仓库内各处的 *.md（.github 下除外）。
// 其余一律视为后端，包括 apps/api、packages/**、tests/**、scripts/**、.github/**、根配置与 pnpm-lock.yaml。
const FRONTEND_PREFIXES = ['apps/web/', 'docs/'];
// 清单要完整写进日志、摘要与作业输出（P2-2）。作业输出经环境变量传给 app_owner 作业，单个环境变量上限约 128KB，
// 所以完整清单超过该上限就无法完整记录：改判 backend_changed=true 照跑，而不是截断后放行跳过。
const MAX_LIST_BYTES = 100_000;
const LIST_EOF = 'CHANGED_FILES_EOF';

function hasControlChar(text) {
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** 该路径是否在前端 / 文档白名单内。路径形态可疑（绝对、含 ..、反斜杠、控制字符）一律不在。 */
export function isFrontendOrDocPath(file) {
  if (typeof file !== 'string' || file === '') return false;
  if (file.startsWith('/') || file.includes('\\') || hasControlChar(file)) return false;
  if (file.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')) return false;
  if (file.startsWith('.github/')) return false;
  if (FRONTEND_PREFIXES.some((p) => file.startsWith(p))) return true;
  return file.endsWith('.md');
}

/** 解析 `git diff -z --name-status -M` 的输出为 [{status, paths}]；格式不符时返回 null（按后端处理）。 */
export function parseNameStatus(raw) {
  const tokens = raw.split('\0');
  if (tokens.at(-1) === '') tokens.pop();
  const entries = [];
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i++];
    if (!/^[A-Z]\d*$/.test(status ?? '')) return null;
    const width = status[0] === 'R' || status[0] === 'C' ? 2 : 1;
    const paths = tokens.slice(i, i + width);
    if (paths.length !== width || paths.some((p) => p === undefined || p === '')) return null;
    entries.push({ status, paths });
    i += width;
  }
  return entries;
}

/**
 * 判定。entries 为 null 表示 diff 取不到 / 解析失败。
 * 只有 A（新增）与 M（修改）且路径在白名单内才算前端 / 文档；R / C / D / T / U 等一律判后端。
 */
export function classifyChanges({ eventName, entries }) {
  const files = (entries ?? []).flatMap((e) => e.paths);
  const backend = (reason) => ({ backendChanged: true, reason, files });
  if (eventName !== 'pull_request') return backend(`${eventName || '未知'} 事件：完整运行一律照跑`);
  if (entries === null) return backend('改动清单取不到或解析失败：按后端处理');
  if (entries.length === 0) return backend('改动清单为空：按后端处理');
  for (const { status, paths } of entries) {
    if (status !== 'A' && status !== 'M')
      return backend(`${JSON.stringify(paths.join(' → '))} 是 ${status}（重命名 / 删除等）`);
    if (!isFrontendOrDocPath(paths[0])) return backend(`${JSON.stringify(paths[0])} 不在前端 / 文档白名单内`);
  }
  return { backendChanged: false, reason: `全部 ${files.length} 个改动路径都在前端 / 文档白名单内`, files };
}

function readEntries() {
  try {
    const raw = execFileSync('git', ['diff', '-z', '--name-status', '-M', 'HEAD^1', 'HEAD'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return parseNameStatus(raw);
  } catch {
    return null;
  }
}

/** 列出参与判定的文件（完整，不截断）：每行以 “- ” 起头（不会被误当成 ::命令 或输出分隔符），路径用 JSON 转义。 */
export function renderFileList(files) {
  return files.map((f) => `- ${JSON.stringify(f)}`).join('\n');
}

/** 清单完整记录不下时不得放行跳过：判 true 并只留原因，不列文件。 */
export function enforceListLimit(result) {
  if (result.backendChanged || Buffer.byteLength(renderFileList(result.files)) <= MAX_LIST_BYTES) return result;
  return {
    backendChanged: true,
    reason: `参与判定的 ${result.files.length} 个改动文件清单超过 ${MAX_LIST_BYTES} 字节，无法完整记录：按后端处理`,
    files: [],
  };
}

export function render(result) {
  const list = renderFileList(result.files);
  return [
    `backend_changed=${result.backendChanged}`,
    `backend_reason=${JSON.stringify(result.reason)}`,
    `changed_files<<${LIST_EOF}`,
    ...(list ? [list] : []),
    LIST_EOF,
  ].join('\n');
}

function main() {
  const eventName = process.env.EVENT_NAME ?? '';
  let result;
  try {
    result = enforceListLimit(
      classifyChanges({ eventName, entries: eventName === 'pull_request' ? readEntries() : [] }),
    );
  } catch (err) {
    result = { backendChanged: true, reason: `判定异常：${err.message}`, files: [] };
  }
  console.log(render(result));
  const summary = `app_owner 跳过判定（DEC-1231）：backend_changed=${result.backendChanged}，${result.reason}`;
  console.error(`${summary}\n${renderFileList(result.files)}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n\n${renderFileList(result.files)}\n`);
    } catch {
      // 摘要写不进去不影响判定
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
