import type { Tx } from '@italent/db';
import type { ImportReader } from './import-kind.js';
import type { parseOnboardRows } from './onboard-import.js';

type Parsed = Awaited<ReturnType<typeof parseOnboardRows>>[number];
type Reference = 'departmentId' | 'positionId' | 'postId' | 'levelId' | 'employmentType' | 'directManagerId';
export type ResolvedOnboardRow = Parsed & {
  ids: Partial<Record<Reference, string>>;
  byCode?: string;
  bySource?: string;
};

export async function resolveOnboardRows(_tx: Tx, _ctx: ImportReader, _input: unknown): Promise<ResolvedOnboardRow[]> {
  return [];
}
