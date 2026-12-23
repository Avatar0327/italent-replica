/**
 * 平台接口的准入中间件（REQ-PLT-001 R1、R4；R1-T17）：只认平台运营身份，与租户内权限完全隔离——
 * 不读 X-Tenant-Id、不看任何租户成员关系或企业管理员身份；每次请求都重新校验账号与平台运营身份（撤销立即生效）。
 * 1. 身份无效或账号非 active → 401 UNAUTHENTICATED
 * 2. 不是有效的平台运营身份 → 403 FORBIDDEN（reason = PLATFORM_OPERATOR_REQUIRED）
 */
import { type Db, getUser, isActivePlatformOperator, isUuid, withPlatform } from '@italent/db';
import type { Context, MiddlewareHandler } from 'hono';
import { AppError } from '../../errors.js';
import { socketPeer } from '../survey360/client-ip.js';
import type { IdentityResolver } from '../../identity.js';
import { admitPlatformIn, isSessionResolver, touchSession } from '../auth/session-resolver.js';

export interface PlatformOperatorContext {
  readonly userId: string;
}

export type PlatformEnv = { Variables: { operator: PlatformOperatorContext } };

export function platformContext(db: Db, identity: IdentityResolver): MiddlewareHandler<PlatformEnv> {
  return async (c, next) => {
    if (isSessionResolver(identity)) {
      // B-01 会话路径（设计 §5.5）：会话与运营身份同一快照校验，会话无效优先 401；通过后单调刷新活动
      const [ref, now] = [await identity.session(c.req.raw), identity.now()];
      const admitted = ref ? (await withPlatform(db, (tx) => admitPlatformIn(tx, ref, now))).outcome : undefined;
      if (admitted === 'forbidden') {
        throw new AppError('FORBIDDEN', '仅平台运营身份可调用平台接口', { reason: 'PLATFORM_OPERATOR_REQUIRED' });
      }
      if (!ref || admitted !== 'ok' || !(await touchSession(db, ref, identity.lockNow()))) {
        throw new AppError('UNAUTHENTICATED', '未登录或身份无效');
      }
      c.set('operator', { userId: ref.userId });
      return next();
    }
    const userId = await identity.resolve(c.req.raw, socketPeer(c));
    if (!userId || !isUuid(userId)) throw new AppError('UNAUTHENTICATED', '未登录或身份无效');
    const user = await getUser(db, userId);
    if (!user || user.status !== 'active') throw new AppError('UNAUTHENTICATED', '未登录或身份无效');
    if (!(await isActivePlatformOperator(db, userId))) {
      throw new AppError('FORBIDDEN', '仅平台运营身份可调用平台接口', { reason: 'PLATFORM_OPERATOR_REQUIRED' });
    }
    c.set('operator', { userId });
    await next();
  };
}

export function operatorOf(c: Context<PlatformEnv>): PlatformOperatorContext {
  const operator = c.get('operator') as PlatformOperatorContext | undefined;
  if (!operator) throw new AppError('FORBIDDEN', '仅平台运营身份可调用平台接口');
  return operator;
}
