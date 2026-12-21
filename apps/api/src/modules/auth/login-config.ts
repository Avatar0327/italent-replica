/** B-01 登录的口令配置（设计 §5.2）：当前 scrypt 档与 pepper 版本表；密钥只来自环境变量，库里不存。 */
import type { ScryptParams } from '../survey360/credential-config.js';

export type Peppers = { readonly keys: ReadonlyMap<string, Buffer>; readonly current: string };

/** 设计 §5.2 当前档：N=2^15、r=8、p=3。 */
export const CURRENT_SCRYPT: ScryptParams = { N: 32768, r: 8, p: 3 };
const MIN_PEPPER_BYTES = 32;
const VERSION = /^[A-Za-z0-9.-]{1,32}$/;

/** AUTH_PASSWORD_PEPPERS=“版本:base64,版本:base64”，AUTH_PASSWORD_PEPPER_CURRENT=当前版本；
 *  任何一项格式不合格（多余字段、版本不合规、不足 32 字节、base64 非规范形式、版本重复、当前版本不在列表）整体返回 undefined（登录一律走哑摘要）。 */
export function readPeppers(env: Readonly<Record<string, string | undefined>> = process.env): Peppers | undefined {
  const keys = new Map<string, Buffer>();
  for (const item of (env['AUTH_PASSWORD_PEPPERS'] ?? '').split(',')) {
    const [version = '', encoded = '', ...extra] = item.trim().split(':');
    const key = Buffer.from(encoded, 'base64');
    const canonical = key.toString('base64') === encoded; // 只收规范标准字母表：填充恰好、不夹 =、不用 URL-safe
    if (extra.length || !VERSION.test(version) || keys.has(version) || !canonical || key.length < MIN_PEPPER_BYTES)
      return undefined;
    keys.set(version, key);
  }
  const current = env['AUTH_PASSWORD_PEPPER_CURRENT']?.trim() ?? '';
  return keys.has(current) ? { keys, current } : undefined;
}
