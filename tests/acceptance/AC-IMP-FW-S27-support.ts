import { randomUUID } from 'node:crypto';
import { exitImportBatches, grantMembership, withTenant, type Db } from '@italent/db';
import {
  ImportKindRegistry,
  type ImportKind,
  type ImportKindHandler,
} from '../../apps/api/src/modules/employment/import-kind.js';
import { cmd, seedTenantWithMember } from './support/tenant-api.js';

export function fakeKind(kind: ImportKind, overrides: Partial<ImportKindHandler> = {}): ImportKindHandler {
  return {
    kind,
    columns: [],
    parseRow: (row) => row,
    precheckUnit: async () => {},
    writeUnit: async () => {},
    authorize: async () => true,
    reasonText: (reason) => reason,
    purge: async () => {},
    ...overrides,
  };
}

export async function batchWorld(db: Db, kind: ImportKind) {
  const { tenant, user } = await seedTenantWithMember(db, 'fw-' + kind);
  const peer = await seedTenantWithMember(db, 'peer');
  const tenantId = tenant.id;
  await grantMembership(db, { tenantId, userId: peer.user.id, expectedRevision: 0 }, cmd());
  const id = randomUUID();
  await withTenant(db, tenantId, (tx) =>
    tx.insert(exitImportBatches).values({
      tenantId,
      id,
      kind,
      commandId: id,
      submittedBy: user.id,
      fileName: 'test.xlsx',
      total: 10,
    }),
  );
  const kinds = new ImportKindRegistry();
  const ctx = { tenantId, userId: user.id, timezone: tenant.timezone, clock: () => new Date(), kinds };
  return { ctx, id, peer: peer.user.id, other: peer.tenant.id };
}
