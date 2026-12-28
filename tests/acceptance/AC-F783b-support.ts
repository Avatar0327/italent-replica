import { eq, auditCommandFailures, platformCommandFailures, withPlatform, withTenant, type Db } from '@italent/db';
import { expect } from 'vitest';

export const conflict = {
  code: 'CONFLICT',
  message: '并发写入冲突，请刷新后重试',
  details: { reason: 'CONCURRENT_WRITE' },
};

export function failures(db: Db, tenantId: string, key: string) {
  return withTenant(db, tenantId, (tx) =>
    tx.select().from(auditCommandFailures).where(eq(auditCommandFailures.commandId, key)),
  );
}

export async function expectPlatformFailure(db: Db, key: string) {
  const rows = await withPlatform(db, (tx) =>
    tx.select().from(platformCommandFailures).where(eq(platformCommandFailures.commandId, key)),
  );
  expect(rows).toEqual([expect.objectContaining({ outcome: 'business_failed', errorCode: '40P01', reason: null })]);
}
