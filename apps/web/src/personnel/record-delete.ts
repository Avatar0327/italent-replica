import { ApiError, type Command } from '../foundation/client.js';
import { ui } from '../foundation/messages.js';
import { recordReceipt } from './edit-model.js';
import { m } from './messages.js';

type PendingApplication = Partial<Record<'id' | 'effectiveDate' | 'status', unknown>>;
type ErrorEnvelope = { error?: { code?: unknown; message?: unknown; details?: Record<string, unknown> } };
type DisplayLines = readonly string[];

export class RecordDeleteError extends ApiError {
  constructor(
    status: number,
    code: string,
    message: string,
    readonly lines: DisplayLines,
  ) {
    super(status, code, 'unknown', message);
  }
}

function readRejection(status: number, raw: ErrorEnvelope | null) {
  const error = raw?.error;
  const code = typeof error?.code === 'string' ? error.code : 'REQUEST_FAILED';
  const basic: Record<number, string> = { 401: ui.login, 403: ui.denied, 404: ui.missing, 429: ui.rateLimit };
  const message = basic[status] ?? (typeof error?.message === 'string' ? error.message : ui.failed);
  const pending =
    status === 409 && error?.details?.reason === 'EMPLOYMENT_PENDING_APPLICATION_EXISTS' ? error.details : undefined;
  const states = m.recordDelete.applicationStates;
  const lines = Array.isArray(pending?.applications)
    ? pending.applications
        .map((item: PendingApplication) => {
          const state = item?.status;
          const label = typeof state === 'string' && Object.hasOwn(states, state) ? states[state] : undefined;
          return [item?.id, item?.effectiveDate, label].filter((value) => typeof value === 'string').join(' · ');
        })
        .filter(Boolean)
    : [];
  const count = pending?.hiddenCount;
  if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) lines.push(m.recordDelete.hidden(count));
  return new RecordDeleteError(status, code, message, lines);
}

export async function deleteRecord(tenantId: string, path: string, id: string, command: Command) {
  const response = await fetch(path, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: new Headers({
      'content-type': 'application/json',
      'x-tenant-id': tenantId,
      'If-Match': String(command.revision),
      'Idempotency-Key': command.id,
    }),
    body: JSON.stringify(command.body),
  });
  const raw = await response.json().catch(() => null);
  if (!response.ok) throw readRejection(response.status, raw);
  if (raw?.status !== undefined && raw.status !== 'deleted') throw new Error(m.editing.badReceipt);
  return recordReceipt(raw, { id, revision: (command.revision ?? -1) + 1 });
}
