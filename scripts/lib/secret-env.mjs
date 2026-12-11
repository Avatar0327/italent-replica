// 部署脚本读取机密环境变量的唯一入口（甲-3 第 3 轮，DEC-1177）。
// 为什么集中：机密在每个出口都可能被回显（格式错误的连接串会被 URL 解析器原样放进异常）。
// 统一规则：缺变量只报变量名；格式错误只报变量名与固定说明，不带原值，也不带底层异常文本。
import { createHmac } from 'node:crypto';

/** 缺少的变量名；非空即应报“缺少环境变量”并退出。 */
export function missingEnv(names) {
  return names.filter((name) => !process.env[name]);
}

/** 读取并校验地址类变量；格式错误固定提示变量名，绝不回显原值。 */
function readUrl(name, protocols) {
  let url;
  try {
    url = new URL(process.env[name] ?? '');
  } catch {
    url = undefined;
  }
  if (!url || !protocols.includes(url.protocol)) {
    throw new Error(
      `环境变量 ${name} 格式不正确（应为 ${protocols.join(' 或 ')} 开头的完整地址；出于安全不显示其内容）`,
    );
  }
  return url;
}

/** 数据库连接串（postgres:// 或 postgresql://），返回原字符串。 */
export function connectionUrl(name) {
  readUrl(name, ['postgres:', 'postgresql:']);
  return process.env[name];
}

/** 共用连接入口：驱动初始化同步抛错时原异常带完整连接串，丢弃原异常，只报变量名（与 API 侧同口径）。 */
export function openConnection(name, open) {
  const url = connectionUrl(name);
  try {
    return open(url);
  } catch {
    throw new Error(`环境变量 ${name} 无法建立数据库连接配置（出于安全不显示其内容与驱动原始报错）`);
  }
}

/** 读机密类变量原值（签名密钥等）；调用方不得打印。 */
export function secretEnv(name) {
  return process.env[name];
}

/** HTTP(S) 基础地址，去掉末尾斜杠。 */
export function httpBase(name) {
  return readUrl(name, ['http:', 'https:']).href.replace(/\/+$/, '');
}

/** 开发身份签名：HMAC-SHA256(DEV_IDENTITY_SECRET, userId) 的十六进制；与 apps/api/src/identity.ts 同口径。 */
export function signIdentity(secret, userId) {
  return createHmac('sha256', secret).update(userId).digest('hex');
}

/** 脚本入口的统一收口：只打印固定诊断，退出码 1。 */
export function fail(message) {
  console.error(message);
  process.exit(1);
}

/** 带签名的请求不跟随重定向（跨源会把签名头带给第三方）：3xx 直接退出，不发第二次请求。 */
export async function requestNoRedirect(url, init) {
  const response = await fetch(url, { ...init, redirect: 'manual' });
  if (response.status >= 300 && response.status < 400) {
    fail(`收到重定向（HTTP ${response.status}），出于安全不跟随；请把 API_BASE_URL 改为 API 的真实地址`);
  }
  return response;
}
