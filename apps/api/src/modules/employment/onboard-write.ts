import type { Tx } from '@italent/db';
import type { ImportReader } from './import-kind.js';
import type { ResolvedOnboardRow } from './onboard-resolve.js';

export async function writeOnboardRow(
  _tx: Tx,
  _ctx: ImportReader,
  _batch: { readonly id: string },
  _row: ResolvedOnboardRow,
): Promise<string> {
  return '';
}
