import type { Tx } from '@italent/db';
import type { Authority, ImportViewer } from './import-authority.js';
import type { ImportReader } from './import-kind.js';

type ObjectName = 'employee' | 'profile' | 'education' | 'hire';

export function onboardAuthority(_object: ObjectName) {
  return async (_tx: Tx, _ctx: ImportReader): Promise<Authority> => ({
    keyDomainAll: false,
    writeKeys: new Set(),
    scopePredicate: async () => false,
  });
}

export async function requireOnboardImportEntry(_tx: Tx, _ctx: ImportViewer): Promise<void> {}
