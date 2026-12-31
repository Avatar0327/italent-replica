import type { importRowResults, Tx } from '@italent/db';
import type { ImportReader } from './import-kind.js';

export type OnboardConflict = {
  key: { code?: string | null; sourceCode?: string | null };
  summary: Record<string, unknown>;
  overwriteFields: string[];
};

export async function onboardConflict(
  _tx: Tx,
  _viewer: ImportReader,
  _row: typeof importRowResults.$inferSelect,
): Promise<OnboardConflict> {
  return { key: {}, summary: {}, overwriteFields: [] };
}
