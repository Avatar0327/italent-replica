/**
 * F-574 验收的归属服务入口。
 * 归属表还不存在的旧基线上，读映射为“无归属”、造数跳过，这样红用例失败在业务值比较（预置法人 ≠ 无归属），
 * 而不是停在模块加载（Cannot find module）。表存在时一律走真实服务函数造数和查询。
 */
import { sql, type Tx } from '@italent/db';
import { resultRows } from './AC-ORG-people-support.js';

import type * as Service from '../../apps/api/src/modules/org/legal-entity.js';

type Append = typeof Service.appendLegalEntityVersion;
type Attribution = Awaited<ReturnType<typeof Service.legalEntityOf>>;

export interface LegalEntityWorld {
  readonly tenant: { readonly id: string };
  readonly inTenant: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
}

export function legalEntityApi(w: LegalEntityWorld) {
  const load = async (): Promise<typeof Service | null> => {
    const [probe] = await w.inTenant(async (tx) =>
      resultRows<{ present: boolean }>(
        await tx.execute(sql`SELECT to_regclass('org_legal_entity_versions') IS NOT NULL AS present`),
      ),
    );
    return probe?.present ? import('../../apps/api/src/modules/org/legal-entity.js') : null;
  };
  /** 单独一次事务内造数；表不存在时返回占位回执，后续业务断言会失败。 */
  const append = async (input: Parameters<Append>[2]) => {
    const service = await load();
    if (!service) return { versionId: '', versionNo: 0 };
    return w.inTenant((tx) => service.appendLegalEntityVersion(tx, w.tenant.id, input));
  };
  const attribution = async (orgId: string, asOf: string): Promise<Attribution> => {
    const service = await load();
    if (!service) return null;
    return w.inTenant((tx) => service.legalEntityOf(tx, w.tenant.id, orgId, asOf));
  };
  return { append, attribution };
}
