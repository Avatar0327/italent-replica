import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackupIntegrityError, isUuid } from '@italent/db';
import type { OpenResult, RestoreReport } from '../modules/platform/restore.js';
import { executable, type ExportFile, HOUR_MS, runHook } from './tenant-backup-jobs.js';

type Phase = 'before' | 'isolated' | 'opened';
type WitnessSample = { phase: Phase; checkedAt: string; ok: boolean };

interface DrillOptions {
  tenantId: string;
  witnessTenantId: string;
  probeCommand: string;
  verifyCommand: string;
}

interface DrillSteps {
  exportFile: ExportFile;
  restore: (file: string) => Promise<RestoreReport>;
  open: (file: string) => Promise<OpenResult>;
}

function reconcileSummary(report: RestoreReport) {
  const { problems, ...counts } = report.reconciliation;
  return { ...counts, problems: problems.map((problem) => problem.reason) };
}

/** §5.4：隔离库部署检查与 B 租户现网访问是独立检查，零退出才算通过。 */
export async function runTenantDrill(options: DrillOptions, steps: DrillSteps) {
  const { tenantId, witnessTenantId } = options;
  if (!isUuid(tenantId) || !isUuid(witnessTenantId) || tenantId.toLowerCase() === witnessTenantId.toLowerCase()) {
    throw new Error('演练租户和见证租户须为两个不同的 UUID');
  }
  const probe = executable(options.probeCommand);
  const verify = executable(options.verifyCommand);
  const samples: WitnessSample[] = [];
  const record = {
    ok: false,
    tenantId,
    backupTakenAt: null as string | null,
    assumedFailureAt: null as string | null,
    rpoMs: null as number | null,
    startedAt: null as string | null,
    verifiedAt: null as string | null,
    openedAt: null as string | null,
    rtoMs: null as number | null,
    isolation: null as RestoreReport['isolation'] | null,
    attachments: null as { ok: boolean; checked: number; missing: number; mismatched: number } | null,
    reconciliation: null as ReturnType<typeof reconcileSummary> | null,
    deploymentCheck: null as boolean | null,
    witness: { tenantId: witnessTenantId, available: false, samples },
    failure: null as string | null,
  };
  const sample = async (phase: Phase) => {
    const ok = await runHook('probe', probe, [witnessTenantId, phase], 30_000);
    samples.push({ phase, checkedAt: new Date().toISOString(), ok });
    if (!ok) throw new Error('B 租户访问检查失败');
  };
  const stage = mkdtempSync(join(tmpdir(), 'italent-drill-'));
  const file = join(stage, 'snapshot.itb');
  let failure = 'WITNESS_BEFORE_FAILED';
  try {
    await sample('before');
    failure = 'EXPORT_FAILED';
    const exported = await steps.exportFile(tenantId, file);
    record.backupTakenAt = exported.takenAt;
    record.assumedFailureAt = new Date().toISOString();
    record.rpoMs = Date.parse(record.assumedFailureAt) - Date.parse(exported.takenAt);
    failure = 'RPO_OUT_OF_TARGET';
    if (!(record.rpoMs >= 0 && record.rpoMs <= HOUR_MS)) throw new Error(failure);

    failure = 'RESTORE_FAILED';
    const restored = await steps.restore(file);
    record.startedAt = restored.startedAt;
    record.verifiedAt = restored.verifiedAt;
    record.isolation = restored.isolation;
    const { ok, checked, missing, mismatched } = restored.attachments;
    record.attachments = { ok, checked, missing: missing.length, mismatched: mismatched.length };
    record.reconciliation = reconcileSummary(restored);
    failure = 'RESTORE_VERIFICATION_FAILED';
    if (!restored.ok) throw new Error(failure);

    failure = 'DEPLOYMENT_CHECK_FAILED';
    record.deploymentCheck = await runHook('check', verify, [tenantId], 5 * 60_000);
    if (!record.deploymentCheck) throw new Error(failure);
    failure = 'WITNESS_ISOLATED_FAILED';
    await sample('isolated');

    failure = 'OPEN_FAILED';
    const opened = await steps.open(file);
    record.openedAt = opened.openedAt;
    record.rtoMs = Date.parse(opened.openedAt) - Date.parse(restored.startedAt);
    failure = 'WITNESS_OPENED_FAILED';
    await sample('opened');
    record.witness.available = true;
    failure = 'RTO_OUT_OF_TARGET';
    if (!(record.rtoMs >= 0 && record.rtoMs <= 4 * HOUR_MS)) throw new Error(failure);
    record.ok = true;
  } catch (error) {
    record.failure = error instanceof BackupIntegrityError ? error.reason : failure;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return record;
}
