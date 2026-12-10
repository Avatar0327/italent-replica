#!/usr/bin/env node
// 以开发签名身份向已启动的 API 发一次请求，只打印状态、revision（取自 ETag）与响应体的白名单摘要（甲-3，DEC-1177；手册 §3）。
// 签名是 userId 的固定 HMAC，拿到就能冒充该账号：不打印（会进滚动缓冲与录屏）、不进命令行（会进进程列表），
// 所以在本进程内签名并直接发请求；也不跟随重定向，响应体与 ETag 只给白名单摘要。
// 机密与地址只从环境变量读：
//   API_BASE_URL         已启动的 API 地址
//   IDENTITY_USER_ID     要冒充的账号 ID（平台运营或租户成员）
//   DEV_IDENTITY_SECRET  与 API 进程相同的签名主密钥（不打印）
// 用法：node scripts/dev-identity-request.mjs <METHOD> <PATH> [-H "名称: 值"]...；请求体（PUT/POST/PATCH）从标准输入读。
// -H 只用来传 If-Match、x-tenant-id、Idempotency-Key 这类非机密头；身份头由本脚本负责，不能覆盖。
// 退出码：响应为 2xx 时 0，否则 1（调用方不会把 4xx / 5xx 当成功）。
import { readFileSync } from 'node:fs';
import { fail, httpBase, missingEnv, requestNoRedirect, secretEnv, signIdentity } from './lib/secret-env.mjs';

const missing = missingEnv(['API_BASE_URL', 'IDENTITY_USER_ID', 'DEV_IDENTITY_SECRET']);
if (missing.length > 0) fail(`缺少环境变量：${missing.join('、')}`);

const [method, path, ...rest] = process.argv.slice(2);
const headers = {};
for (let i = 0; i < rest.length; i += 2) {
  const [name, ...value] = (rest[i + 1] ?? '').split(':');
  if (rest[i] !== '-H' || !name?.trim() || value.length === 0) {
    fail(
      '用法：node scripts/dev-identity-request.mjs <METHOD> <PATH> [-H "名称: 值"]...（机密只走环境变量，不接受别的参数）',
    );
  }
  const key = name.trim().toLowerCase();
  if (key.startsWith('x-dev-') || key === 'authorization' || key === 'cookie') {
    fail(`不允许用 -H 传 ${key}（身份由本脚本按环境变量生成，机密不要放进命令行）`);
  }
  headers[key] = value.join(':').trim();
}
if (!/^[A-Za-z]+$/.test(method ?? '') || !/^\/(?!\/)/.test(path ?? '')) {
  fail('用法：node scripts/dev-identity-request.mjs <METHOD> <PATH> [-H "名称: 值"]...（PATH 以单个 / 开头）');
}

let base;
try {
  base = httpBase('API_BASE_URL');
} catch (error) {
  fail(error.message);
}
const userId = process.env.IDENTITY_USER_ID;
const hasBody = ['PUT', 'POST', 'PATCH'].includes(method.toUpperCase());
let body;
if (hasBody) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  body = Buffer.concat(chunks).toString('utf8');
  headers['content-type'] ??= 'application/json';
}

// 已知错误码以 API 的 ERROR_STATUS 为准；读不到时一律不显示错误码
const KNOWN_CODES = (() => {
  try {
    const text = readFileSync(new URL('../apps/api/src/errors.ts', import.meta.url), 'utf8');
    return new Set(
      text
        .split('ERROR_STATUS = {')[1]
        .split('}')[0]
        .match(/(?<=^\s+)[A-Z][A-Z0-9_]+(?=:)/gm),
    );
  } catch {
    return new Set();
  }
})();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 响应体只给固定白名单：响应自带的键名与取值可能含签名或个人数据，一律不原样转述，其余只计数。 */
function summarize(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return `(非 JSON，${text.length} 字符)`;
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return `body: ${typeof data}`;
  const parts = [`字段 ${Object.keys(data).length} 个`];
  if (Array.isArray(data.items)) parts.push(`items[${data.items.length}]`);
  // 先判类型：UUID.test 会把非字符串隐式转换，对象的 toString 可能抛错或被构造成任意文本
  const uuid = (value) => typeof value === 'string' && UUID.test(value);
  if (uuid(data.id)) parts.push(`id=${data.id}`);
  if (uuid(data.tenant?.id)) parts.push(`tenant.id=${data.tenant.id}`);
  if (['active', 'suspended'].includes(data.status)) parts.push(`status=${data.status}`);
  const code = data.code ?? data.error?.code;
  if (KNOWN_CODES.has(code)) parts.push(`code=${code}`);
  return `body: ${parts.join(' ')}`;
}

try {
  const response = await requestNoRedirect(`${base}${path}`, {
    method: method.toUpperCase(),
    headers: {
      ...headers,
      'x-dev-user-id': userId,
      'x-dev-identity-signature': signIdentity(secretEnv('DEV_IDENTITY_SECRET'), userId),
    },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  console.log(`HTTP ${response.status}`);
  const revision = /^(?:W\/)?"(\d+)"$/.exec(response.headers.get('etag') ?? '')?.[1];
  if (revision) console.log(`revision: ${revision}`);
  console.log(summarize(await response.text()));
  process.exitCode = response.ok ? 0 : 1;
} catch {
  // 底层异常文本可能带地址与凭据，只报“连不上”
  fail('请求失败：连不上 API_BASE_URL 指向的服务');
}
