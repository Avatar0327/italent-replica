/**
 * 通用网址作答凭据的生成与摘要（F-076 设计 §2.2、§2.3、§3.8；DEC-401 Q3）。
 * - 序列号只存 `HMAC-SHA256(K_v, 'survey360:serial:' ‖ 规范化序列号)`（hex）；
 * - 密码只存 `scrypt(HMAC-SHA256(K_v, 'survey360:password:' ‖ 规范化密码), 随机盐, N, r, p)`，
 *   串格式 `scrypt$N$r$p$盐$哈希`（参数随行存储，可在登录成功时升级）；
 * - 比较一律 timingSafeEqual；scrypt 用异步版本（线程池）。字符集 / 长度 / 规范化在领域包（survey360.credential）。
 */
import { createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { survey360 } from '@italent/domain';
import type { CredentialConfig, ScryptParams } from './credential-config.js';
import { DEFAULT_SCRYPT } from './credential-config.js';

const SERIAL_LABEL = 'survey360:serial:';
const PASSWORD_LABEL = 'survey360:password:';
const SALT_BYTES = 16;
const HASH_BYTES = 32;

/** 测试用 KDF 计数与并发峰值（AC-02 命令内 0 次、AC-09 并发 ≤ 2、PR-2a AC-31）；B-01 启动预热只计按档、不计 calls。 */
let calls = 0;
let inflight = 0;
let peak = 0;
const byTier = new Map<string, number>();
export const kdfCallCount = () => calls;
/** 按参数档（N/r/p）的调用次数，档数有界；验收用来区分“正确档”与“错档”。 */
export const kdfCallsByTier = () => new Map(byTier);
export const kdfPeakConcurrency = () => peak;
export function resetKdfCallCount(): void {
  calls = 0;
  peak = 0;
  byTier.clear();
}

export function serialLookup(key: Buffer, normalizedSerial: string): string {
  return createHmac('sha256', key).update(SERIAL_LABEL).update(normalizedSerial).digest('hex');
}

function passwordPrehash(key: Buffer, normalizedPassword: string): Buffer {
  return createHmac('sha256', key).update(PASSWORD_LABEL).update(normalizedPassword).digest();
}

function derive(secret: Buffer, salt: Buffer, params: ScryptParams, counted = true): Promise<Buffer> {
  if (counted) calls += 1;
  const tier = `${params.N}/${params.r}/${params.p}`;
  byTier.set(tier, (byTier.get(tier) ?? 0) + 1);
  inflight += 1;
  peak = Math.max(peak, inflight);
  return new Promise<Buffer>((resolve, reject) => {
    // maxmem 留出余量：128 * N * r 是 scrypt 的主要内存（N=2^14、r=8 约 16MB，默认上限 32MB 也够用），参数升级时不被卡住
    const maxmem = 256 * params.N * params.r + 1024 * 1024;
    scrypt(secret, salt, HASH_BYTES, { N: params.N, r: params.r, p: params.p, maxmem }, (error, derived) => {
      inflight -= 1;
      if (error) reject(error);
      else resolve(derived);
    });
  });
}

const b64 = (bytes: Buffer) => bytes.toString('base64url');

async function digestOf(key: Buffer, password: string, params: ScryptParams, counted: boolean): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(passwordPrehash(key, password), salt, params, counted);
  return `scrypt$${params.N}$${params.r}$${params.p}$${b64(salt)}$${b64(hash)}`;
}

export function hashPassword(
  key: Buffer,
  normalizedPassword: string,
  params: ScryptParams = DEFAULT_SCRYPT,
): Promise<string> {
  return digestOf(key, normalizedPassword, params, true);
}

/** B-01 启动预热（设计 §5.2）：同样做真 KDF、计入按档计数，但不算“命令内 KDF”。 */
export function warmupHash(key: Buffer, normalizedPassword: string, params: ScryptParams): Promise<string> {
  return digestOf(key, normalizedPassword, params, false);
}

export interface ParsedDigest {
  readonly params: ScryptParams;
  readonly salt: Buffer;
  readonly hash: Buffer;
}

/**
 * 摘要里能接受的 scrypt 参数。不合法的一律当作损坏摘要（走哑摘要路径、返回 false），不交给 scrypt 抛错，
 * 这样损坏行与其他失败分支一样恰好做一次 KDF（设计 §3.8）：
 * - N 为 2 的幂、至少 2，且 N < 2^(16·r)（scrypt 自身的要求：N=65536、r=1 会抛错）；
 * - r ≤ 32、p ≤ 16；
 * - 单次内存约 128·N·r 字节，上限 256MB（DEFAULT 的 N=2^14、r=8 约 16MB，升级留有余量），
 *   防止损坏或被篡改的行拖垮登录线程池。
 */
const MAX_MEMORY_BYTES = 256 * 1024 * 1024;
const validParams = ({ N, r, p }: ScryptParams) =>
  [N, r, p].every((n) => Number.isSafeInteger(n) && n > 0) &&
  N >= 2 &&
  (N & (N - 1)) === 0 &&
  r <= 32 &&
  p <= 16 &&
  N < 2 ** (16 * r) &&
  128 * N * r <= MAX_MEMORY_BYTES;

export function parseDigest(digest: string): ParsedDigest | undefined {
  const parts = digest.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return undefined;
  const params = { N: Number(parts[1]), r: Number(parts[2]), p: Number(parts[3]) };
  if (!validParams(params)) return undefined;
  const salt = Buffer.from(parts[4]!, 'base64url');
  const hash = Buffer.from(parts[5]!, 'base64url');
  if (salt.length !== SALT_BYTES || hash.length !== HASH_BYTES) return undefined;
  return { params, salt, hash };
}

/** 校验恰好做一次 KDF；摘要串损坏时返回 false（不抛错，调用方按失败处理）。 */
export async function verifyPassword(digest: string, key: Buffer, normalizedPassword: string): Promise<boolean> {
  const parsed = parseDigest(digest);
  if (!parsed) {
    // 摘要串损坏（段数、参数、盐 / 哈希长度不合法）也做一次缺省参数的 KDF 再返回假，各失败分支的工作量一致（设计 §3.8）
    await derive(passwordPrehash(key, normalizedPassword), randomBytes(SALT_BYTES), DEFAULT_SCRYPT);
    return false;
  }
  const derived = await derive(passwordPrehash(key, normalizedPassword), parsed.salt, parsed.params);
  return parsed.hash.length === derived.length && timingSafeEqual(parsed.hash, derived);
}

let dummy: Promise<string> | undefined;
/**
 * 哑摘要（设计 §3.8）：序列号不存在时仍做一次同参数的 KDF，结果恒为假。盐与密钥都是启动后随机生成，
 * 对应的密码没有人知道。
 */
export function dummyDigest(params: ScryptParams = DEFAULT_SCRYPT): Promise<string> {
  dummy ??= hashPassword(randomBytes(32), randomBytes(16).toString('hex'), params);
  return dummy;
}

/** B-01 哑摘要（设计 §5.2）：合成格式合法、哈希随机的摘要，不做 KDF；校验时恰好一次 KDF 且恒为假。 */
export function syntheticDigest(params: ScryptParams): string {
  return `scrypt$${params.N}$${params.r}$${params.p}$${b64(randomBytes(SALT_BYTES))}$${b64(randomBytes(HASH_BYTES))}`;
}

export interface IssuedCredential {
  readonly serial: string;
  readonly password: string;
  readonly serialLookup: string;
  readonly passwordHash: string;
  readonly version: number;
}

/** 生成一组凭据并用 version（缺省当前版本）的密钥算摘要。KDF 在这里发生一次，调用方不得放进命令事务。 */
export async function makeCredential(
  config: Pick<CredentialConfig, 'credentialKeys' | 'currentVersion' | 'kdf'>,
  random: (maxExclusive: number) => number = randomInt,
  version: number = config.currentVersion,
): Promise<IssuedCredential> {
  const key = config.credentialKeys.get(version);
  if (!key) throw new Error(`凭据密钥版本 ${version} 不在配置里`);
  const { serial, password } = survey360.generateCredentialPair(random);
  return {
    serial,
    password,
    version,
    serialLookup: serialLookup(key, serial),
    passwordHash: await hashPassword(key, password, config.kdf),
  };
}
