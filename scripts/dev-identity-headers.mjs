#!/usr/bin/env node
// 打印开发签名身份的两行请求头，给 curl 的 `-H @-` 从标准输入读（甲-3，DEC-1177；手册 §2.5、§3）。
// 为什么不把头写进 curl 的命令行：签名是 userId 的固定 HMAC，拿到就能冒充该账号，而命令行参数会出现在进程列表里。
// 机密只从环境变量读：DEV_IDENTITY_SECRET（签名主密钥，不打印）、IDENTITY_USER_ID（要冒充的账号 ID）。
import { createHmac } from 'node:crypto';

const missing = ['DEV_IDENTITY_SECRET', 'IDENTITY_USER_ID'].filter((name) => !process.env[name]);
if (missing.length > 0 || process.argv.length > 2) {
  console.error(`缺少环境变量：${missing.join('、') || '（无）'}；本脚本不接受命令行参数`);
  process.exit(1);
}
const userId = process.env.IDENTITY_USER_ID;
const signature = createHmac('sha256', process.env.DEV_IDENTITY_SECRET).update(userId).digest('hex');
console.log(`x-dev-user-id: ${userId}`);
console.log(`x-dev-identity-signature: ${signature}`);
