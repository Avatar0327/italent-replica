/** AC-ORG-45（F-036 S4′）夹具：迟到调动 L 与人员 / 入职状态读取，状态重放的集成用例共用。 */
import { runEmploymentActivations } from '@italent/api';
import { expect } from 'vitest';
import { approveTask } from './AC-ORG-38-support.js';
import type { PbWorld } from './AC-PB-support.js';
import { cmd } from './support/tenant-api.js';

/** L：计划日 plannedDate 的调动申请，经审批中心通过，由定时任务在 10-10 迟到落地。 */
export async function lateTransfer(w: PbWorld, employeeId: string, plannedDate: string) {
  const draft = await w.session.business(
    employeeId,
    { kind: 'transfer', mode: 'application', effectiveDate: plannedDate, fields: { place: '落地地点' } },
    (await w.session.getEmployee(employeeId)).revision,
  );
  const submitted = await w.session.request('POST', `/businesses/${draft.id}/submit`, {
    ifMatch: draft.revision,
    body: {},
  });
  expect(submitted.status, await submitted.clone().text()).toBe(200);
  await approveTask(w.db, w.session.tenant.id, draft.id, '2026-10-01T02:00:00Z');
  return draft;
}

export async function runLate(w: PbWorld, lateId: string) {
  const { runs } = await runEmploymentActivations(
    w.db,
    cmd(),
    { tenantId: w.session.tenant.id },
    { clock: () => new Date('2026-10-10T01:00:00Z') },
  );
  expect(runs[0]).toMatchObject({ activated: [lateId], failed: [], errors: [] });
}

export async function statusOf(w: PbWorld, id: string) {
  const response = await w.session.request('GET', `/businesses/${id}`);
  expect(response.status, await response.clone().text()).toBe(200);
  const { employeeStatus, entryStatus } = (await response.json()) as {
    employeeStatus: number;
    entryStatus: number | null;
  };
  return { employeeStatus, entryStatus };
}
