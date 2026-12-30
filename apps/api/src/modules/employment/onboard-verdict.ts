import type { Tx } from '@italent/db';
import type { Row } from '../personnel/store.js';
import type { ImportReader } from './import-kind.js';
import { resolveOnboardRows, type ResolvedOnboardRow } from './onboard-resolve.js';

export const KEY_ABSENT = 'absent';

export type OnboardTarget = { id: string; revision: number; mapped: boolean; left: boolean; current: Row };

export type OnboardVerdict = Omit<ResolvedOnboardRow, 'byCode' | 'bySource'> & {
  outcome: 'create' | 'overwrite' | 'failed';
  targetId: string | null;
  targetRevision: number | null;
  fingerprint: string | null;
  overwriteFields: string[];
};

export function targetFingerprint(
  _target: Pick<OnboardTarget, 'id' | 'revision' | 'current'>,
  _fields: readonly string[],
): string {
  return '';
}

export async function onboardTargets(
  _tx: Tx,
  _tenantId: string,
  _ids: readonly string[],
  _today: string,
): Promise<Map<string, OnboardTarget>> {
  return new Map();
}

export async function classifyOnboardRows(tx: Tx, ctx: ImportReader, input: unknown): Promise<OnboardVerdict[]> {
  const rows = await resolveOnboardRows(tx, ctx, input);
  return rows.map(({ byCode: _code, bySource: _source, ...row }) => ({
    ...row,
    outcome: 'create',
    targetId: null,
    targetRevision: null,
    fingerprint: null,
    overwriteFields: [],
  }));
}
