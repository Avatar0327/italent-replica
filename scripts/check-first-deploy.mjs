#!/usr/bin/env node
// 首次部署的鉴权检查（甲-3，DEC-1177；docs/06_部署/01_部署运行手册.md §2.5）。
// 对已启动的 API 做两次真实 HTTP 调用，按状态码与响应体判定，而不是 curl 式的“连得上就算成功”：
//   1) 不带身份调平台接口 → 必须 401；
//   2) 带第一位平台运营的身份调同一接口 → 必须 200，且响应体恰为 { "items": [] }（空库没有命令失败记录；
//      非空或多出字段说明连的不是预期的新库或接口形状变了）。不跟随重定向（3xx 即未通过）。
// 机密只从环境变量读（命令行参数会出现在进程列表里）：
//   API_BASE_URL            已启动的 API 地址，如 http://127.0.0.1:3000
//   FIRST_OPERATOR_USER_ID  platform:bootstrap-operator 输出里的 userId
//   DEV_IDENTITY_SECRET     与 API 进程相同的开发身份签名密钥（签名在本进程内完成，不外传、不打印）
// 只输出结论与状态码；通过退出码 0，任何一项不符或连不上都输出“首次部署检查未通过”并退出码 1。
import { fail, httpBase, missingEnv, requestNoRedirect, secretEnv, signIdentity } from './lib/secret-env.mjs';

const PATH = '/api/platform/command-failures';
const REQUIRED = ['API_BASE_URL', 'FIRST_OPERATOR_USER_ID', 'DEV_IDENTITY_SECRET'];

const missing = missingEnv(REQUIRED);
if (process.argv.length > 2) console.error('本脚本不接受命令行参数，请改用环境变量（避免机密进入进程参数）。');
if (missing.length > 0) console.error(`缺少环境变量：${missing.join('、')}`);
if (missing.length > 0 || process.argv.length > 2) process.exit(1);

let base;
try {
  base = httpBase('API_BASE_URL');
} catch (error) {
  fail(error.message);
}
const userId = process.env.FIRST_OPERATOR_USER_ID;
const signature = signIdentity(secretEnv('DEV_IDENTITY_SECRET'), userId);
const failures = [];

async function call(headers) {
  try {
    const response = await requestNoRedirect(`${base}${PATH}`, { headers, signal: AbortSignal.timeout(10_000) });
    const text = await response.text();
    return { status: response.status, text };
  } catch {
    // 底层异常文本可能带地址与凭据，只报“连不上”
    return { status: 0, text: '', error: '连接失败' };
  }
}

function expect(label, ok, detail) {
  console.log(`${ok ? '通过' : '失败'}：${label}（${detail}）`);
  if (!ok) failures.push(label);
}

const anonymous = await call({});
expect('未带身份调平台接口应被拒绝', anonymous.status === 401, `期望 401，实际 ${anonymous.status || anonymous.error}`);

const signed = await call({ 'x-dev-user-id': userId, 'x-dev-identity-signature': signature });
let shapeOk = false;
try {
  const body = JSON.parse(signed.text);
  shapeOk = Object.keys(body).join() === 'items' && Array.isArray(body.items) && body.items.length === 0;
} catch {
  shapeOk = false;
}
expect(
  '首位平台运营带身份调平台接口应成功',
  signed.status === 200 && shapeOk,
  `期望 200 且响应体恰为 {"items":[]}，实际 ${signed.status || signed.error}` +
    (signed.status === 200 && !shapeOk ? '，响应体形状不符' : ''),
);

if (failures.length > 0) {
  console.log('首次部署检查未通过');
  process.exit(1);
}
console.log('首次部署检查通过');
