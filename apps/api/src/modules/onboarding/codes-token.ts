/**
 * 公共码令牌（R2-T01 §5.1 / §5.2，AGENTS §5）：令牌 = `<租户定位>.<校验>.<公开号>.<密钥>`。
 * - 租户定位是租户 UUID 的 base64url，校验是对「租户 + 公开号」的 HMAC：被改动的令牌在查库之前就被拒绝；
 * - 密钥是 32 字节 CSPRNG，库里只存 SHA-256 摘要，不存明文；
 * - 可复制的完整令牌用 AES-256-GCM 封存（AAD = 租户:行:用途），只由受控预览解封；
 * - 主密钥只来自环境变量 ONBOARDING_CODE_KEY（base64，32 字节）。development / test 缺省时进程内随机；
 *   生产缺失则签发与预览一律 503，公共说明按「不可用」应答，不泄露配置状态。
 * - 轮换期「读旧写新」（甲-6a③-1）：可选 ONBOARDING_CODE_KEY_PREVIOUS 放旧主密钥，只用于校验与解封，
 *   新签发与新封存永远用 ONBOARDING_CODE_KEY；全部旧码过期 / 重新封存后撤掉 PREVIOUS 即退役。
 *   add-auth 的联系方式指纹与验证码摘要是分钟级短命数据，只用新密钥，轮换瞬间在途挑战须重新发起。
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { SealedCodeMaterial } from '@italent/db';
import { AppError } from '../../errors.js';

const KEY_BYTES = 32;
const KID = 'k1';
let ephemeral: Buffer | undefined;

function decodeKey(name: string, text: string | undefined): Buffer | null {
  if (!text?.trim()) return null;
  const key = Buffer.from(text.trim(), 'base64');
  if (key.length !== KEY_BYTES) throw new Error(`${name} 须为 base64 编码的 32 字节`);
  return key;
}

/** 只用于 _PREVIOUS：Node 的 base64 解码会忽略标点，故要求规范写法（重新编码须与原文一致）且恰为 32 字节。 */
function decodePreviousKey(name: string, text: string | undefined): Buffer | null {
  const trimmed = text?.trim();
  if (!trimmed) return null;
  const key = Buffer.from(trimmed, 'base64');
  if (key.length !== KEY_BYTES || key.toString('base64') !== trimmed)
    throw new Error(`${name} 须为 base64 编码的 32 字节`);
  return key;
}

type Env = Readonly<Record<string, string | undefined>>;
type Domain = 'locator' | 'seal' | 'add-auth';

function masterKey(env: Env = process.env): Buffer | null {
  const key = decodeKey('ONBOARDING_CODE_KEY', env.ONBOARDING_CODE_KEY);
  if (key) return key;
  if (env.NODE_ENV === 'development' || env.NODE_ENV === 'test') return (ephemeral ??= randomBytes(KEY_BYTES));
  return null;
}

const derive = (master: Buffer, domain: Domain) =>
  createHmac('sha256', master).update(`onboarding-code:${domain}`).digest();

const subkey = (domain: Domain): Buffer | null => {
  const master = masterKey();
  return master && derive(master, domain);
};

/** 读取候选：新密钥在前，旧密钥（轮换期）在后；只有已配置新密钥或开发 / 测试环境才有旧密钥可言。 */
const readKeys = (domain: Domain): Buffer[] => {
  const current = subkey(domain);
  const previous = decodePreviousKey('ONBOARDING_CODE_KEY_PREVIOUS', process.env.ONBOARDING_CODE_KEY_PREVIOUS);
  return current ? [current, ...(previous ? [derive(previous, domain)] : [])] : [];
};

/** 签发与预览需要密钥；缺失（生产未配置）按服务暂不可用，不降级为明文或无校验。 */
function requireKey(domain: Domain): Buffer {
  const key = subkey(domain);
  if (!key) throw new AppError('SERVICE_UNAVAILABLE', '码服务暂不可用');
  return key;
}

const b64url = (buffer: Buffer) => buffer.toString('base64url');
const uuidBytes = (id: string) => Buffer.from(id.replaceAll('-', ''), 'hex');
function uuidText(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const mac = (key: Buffer, tenantPart: string, publicId: string) =>
  b64url(createHmac('sha256', key).update(`${tenantPart}.${publicId}`).digest().subarray(0, 16));

export const digestOf = (secret: string) => createHash('sha256').update(secret, 'utf8').digest('hex');

export const addAuthDigest = (parts: readonly string[]) =>
  createHmac('sha256', requireKey('add-auth')).update(JSON.stringify(parts)).digest('hex');

export interface MintedToken {
  readonly token: string;
  readonly publicId: string;
  readonly secretDigest: string;
}

export function mintToken(tenantId: string): MintedToken {
  const key = requireKey('locator');
  const publicId = b64url(randomBytes(9));
  const secret = b64url(randomBytes(KEY_BYTES));
  const tenantPart = b64url(uuidBytes(tenantId));
  const token = [tenantPart, mac(key, tenantPart, publicId), publicId, secret].join('.');
  return { token, publicId, secretDigest: digestOf(secret) };
}

export interface ParsedToken {
  readonly tenantId: string;
  readonly publicId: string;
  readonly secretDigest: string;
}

/** 四段固定长度（16 / 16 / 9 / 32 字节的 base64url），且必须是规范写法：形状不符在查库、算 HMAC 之前就拒绝。 */
const PART_LENGTHS = [22, 22, 12, 43] as const;
const canonical = (part: string, length: number) =>
  part.length === length &&
  /^[A-Za-z0-9_-]+$/.test(part) &&
  Buffer.from(part, 'base64url').toString('base64url') === part;

/** 形状、校验位任一不符都返回 null；调用方对外一律按「不可用」应答。 */
export function parseToken(token: string): ParsedToken | null {
  const parts = token.split('.');
  let keys: Buffer[] = [];
  try {
    keys = readKeys('locator');
  } catch {
    // 密钥配置格式错误：按不可用处理（null），不带配置细节
  }
  if (keys.length === 0 || parts.length !== 4 || !parts.every((part, index) => canonical(part, PART_LENGTHS[index]!)))
    return null;
  const [tenantPart, check, publicId, secret] = parts as [string, string, string, string];
  const given = Buffer.from(check);
  const tenantBytes = Buffer.from(tenantPart, 'base64url');
  // 不短路：新旧都算一遍，避免用时间差泄露令牌是用哪把密钥签的
  const matched = keys.map((key) => {
    const expected = Buffer.from(mac(key, tenantPart, publicId));
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!matched.includes(true) || tenantBytes.length !== 16) return null;
  return { tenantId: uuidText(tenantBytes), publicId, secretDigest: digestOf(secret) };
}

export const digestMatches = (stored: string, given: string) =>
  stored.length === given.length && timingSafeEqual(Buffer.from(stored), Buffer.from(given));

const aad = (tenantId: string, rowId: string, purpose: string) =>
  Buffer.from(`${tenantId.toLowerCase()}:${rowId.toLowerCase()}:${purpose}`, 'utf8');

export function sealToken(token: string, tenantId: string, rowId: string, purpose: string): SealedCodeMaterial {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', requireKey('seal'), iv, { authTagLength: 16 });
  cipher.setAAD(aad(tenantId, rowId, purpose));
  const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return {
    v: 1,
    kid: KID,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

export function openToken(sealed: SealedCodeMaterial, tenantId: string, rowId: string, purpose: string): string {
  if (sealed.v !== 1 || sealed.kid !== KID) throw new AppError('SERVICE_UNAVAILABLE', '码服务暂不可用');
  let keys: Buffer[] = [];
  try {
    keys = readKeys('seal');
  } catch {
    // 密钥配置格式错误：与此前一致，对外按暂不可用，不带配置细节
  }
  if (keys.length === 0) throw new AppError('SERVICE_UNAVAILABLE', '码服务暂不可用');
  // 封存记录不带哪把密钥的标记：按新、旧顺序逐把试，GCM 认证标签保证只有对的那把能解开
  for (const key of keys) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'), { authTagLength: 16 });
      decipher.setAAD(aad(tenantId, rowId, purpose));
      decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      // 换下一把
    }
  }
  throw new AppError('SERVICE_UNAVAILABLE', '码服务暂不可用');
}
