/** B-01 §4.4、§9：生产只用会话；本地开发签名另由进程入口约束监听和请求来源。 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { type Db, isUuid } from '@italent/db';
import { checkIdentityConfig, DEV_ENVS, MIN_SECRET_LENGTH } from './identity-config.js';
import { createSessionIdentityResolver } from './modules/auth/session-resolver.js';
import { secretEnv } from './secret-env.js';

export interface IdentityResolver {
  /** 从请求得出已认证的用户 ID；无法认证时返回 null（由调用方统一回 401）。 */
  resolve(request: Request, peer?: string): Promise<string | null> | string | null;
}

/** 未配置身份实现时的缺省值：谁都不认（fail-closed）。 */
export const denyAllIdentity: IdentityResolver = { resolve: () => null };

export const DEV_IDENTITY_HEADER = {
  user: 'x-dev-user-id',
  signature: 'x-dev-identity-signature',
} as const;

function sign(secret: string, userId: string): string {
  return createHmac('sha256', secret).update(userId).digest('hex');
}

/** 测试 / 本地联调时构造身份头。 */
export function devIdentityHeaders(secret: string, userId: string): Record<string, string> {
  return { [DEV_IDENTITY_HEADER.user]: userId, [DEV_IDENTITY_HEADER.signature]: sign(secret, userId) };
}

export interface DevIdentityOptions {
  readonly secret: string;
  /** 默认取 process.env.NODE_ENV；只允许 test / development。 */
  readonly nodeEnv?: string | undefined;
}

export function createDevIdentityResolver(options: DevIdentityOptions): IdentityResolver {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
  if (!nodeEnv || !DEV_ENVS.has(nodeEnv)) {
    throw new Error(`开发身份实现只允许在 NODE_ENV=test|development 下使用（当前：${nodeEnv ?? '未设置'}）`);
  }
  if (options.secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`开发身份签名密钥至少 ${MIN_SECRET_LENGTH} 个字符`);
  }
  return {
    resolve(request) {
      const userId = request.headers.get(DEV_IDENTITY_HEADER.user);
      const signature = request.headers.get(DEV_IDENTITY_HEADER.signature);
      if (!userId || !signature || !isUuid(userId)) return null;
      const expected = Buffer.from(sign(options.secret, userId), 'hex');
      const actual = Buffer.from(signature, 'hex');
      return actual.length === expected.length && timingSafeEqual(actual, expected) ? userId : null;
    },
  };
}

const FORWARDED = ['x-forwarded-for', 'forwarded', 'via'];

export function identityResolverFromEnv(env: NodeJS.ProcessEnv = process.env, db?: Db): IdentityResolver {
  const { production, local } = checkIdentityConfig(env);
  if (!production) {
    const secret = secretEnv('DEV_IDENTITY_SECRET', env);
    if (!secret) throw new Error('开发环境缺少 DEV_IDENTITY_SECRET（见 .env.example）');
    if (local) {
      const signed = createDevIdentityResolver({ secret, nodeEnv: env.NODE_ENV });
      return {
        resolve(request, peer) {
          if (peer !== '127.0.0.1' && peer !== '::1' && peer !== '::ffff:127.0.0.1') return null;
          if (FORWARDED.some((name) => request.headers.has(name))) return null;
          return signed.resolve(request);
        },
      };
    }
  }
  // 未接数据库时 createApp 不挂租户和平台路由。
  return db ? createSessionIdentityResolver(db, { production }) : denyAllIdentity;
}
