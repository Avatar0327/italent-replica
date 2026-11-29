import { onboardingAddSchemes as schemes, onboardingPublicCodes as codes, sql } from '@italent/db';
import type { SQL } from 'drizzle-orm';
import type { ModuleScope } from '../permission/module-access.js';
import { addSchemeScope } from './add-scheme.js';
import type { ScopeContext } from './collection-config-scope.js';

/**
 * 添加码复用当前任职设置的数据范围（设计 §9.1～9.3，数据范围按「用户 × 应用」存一份，DEC-043）：
 * - 添加码绑方案，方案的目标组织须落在范围内（与方案管理同一判定）；
 * - 采集码是租户级共用码，不属于某个组织，要求范围非空；默认空范围一律不可见（fail-closed）。
 * 所有查询在 LIMIT 之前套用，范围外与不存在返回同一个 404。
 */
export interface CodeAccess {
  /** 方案是否在范围内（可直接放进 WHERE）。 */
  readonly scheme: SQL;
  /** 码是否在范围内（可直接放进 WHERE，查询码表）。 */
  readonly code: SQL;
  /** 租户级共用码（采集码）是否可见 / 可管。 */
  readonly shared: boolean;
}

export function codeAccess(ctx: ScopeContext, scope: ModuleScope): CodeAccess {
  const shared = scope.all || scope.hasDataPermission;
  const scheme = addSchemeScope(ctx, scope);
  const code = sql`(CASE WHEN ${codes.schemeId} IS NULL THEN ${shared} ELSE EXISTS (
    SELECT 1 FROM ${schemes} WHERE ${schemes.tenantId} = ${ctx.tenantId} AND ${schemes.id} = ${codes.schemeId}
      AND ${scheme}) END)`;
  return { scheme, code, shared };
}
