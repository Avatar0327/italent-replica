import type { Tx } from '@italent/db';
import type { ImportViewer } from './import-authority.js';
import type { ResolvedOnboardRow } from './onboard-resolve.js';

export type OnboardPrecheck = {
  batchId: string;
  total: number;
  errorRowCount: number;
  conflictCount: number;
  createCount: number;
};

export const onboardRowHash = (_values: Readonly<Record<string, string>>): string => '';
export const onboardRefsHash = (_ids: ResolvedOnboardRow['ids'], _managerSource: string | null): string => '';

export async function precheckOnboardBatch(
  _tx: Tx,
  _ctx: ImportViewer,
  _commandId: string,
  _file: { fileName: string; rows: unknown },
): Promise<OnboardPrecheck> {
  return {
    batchId: '00000000-0000-4000-8000-000000000000',
    total: 0,
    errorRowCount: 0,
    conflictCount: 0,
    createCount: 0,
  };
}
