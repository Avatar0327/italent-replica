import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { PERSONNEL_OBJECT } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { AppError } from '../../apps/api/src/errors.js';
import { EMPLOYEE_OBJECT } from '../../apps/api/src/modules/employment/context.js';
import { requireImportBatch } from '../../apps/api/src/modules/employment/import-access.js';
import { ImportKindRegistry } from '../../apps/api/src/modules/employment/import-kind.js';
import { batchWorld, fakeKind } from './AC-IMP-FW-S27-support.js';

const database = useTestDb();

it.each(['exit', 'onboard', 'assignment', 'tenant'] as const)(
  'S-09 / S-11～13 / S-31 / A-06 %s 只开放本人和覆盖审计，失权与随机 id 同形',
  async (kind) => {
    const { db } = database();
    const { ctx, id, peer, other } = await batchWorld(db, kind);
    let allowed = true;
    let audit = false;
    let full = true;
    let deniedAction = '';
    let deniedScope = '';
    const access = async (
      op: 'rows' | 'overwrites' | 'source-file' | 'error-file' | 'receipt-file' | 'decisions' | 'execute' | 'retry',
      userId = ctx.userId,
      batchId = id,
      tenantId = ctx.tenantId,
      kinds = ctx.kinds,
    ) => {
      const authorize: Authorizer = ({ action, resource }) => {
        if (action === 'admin.audit_log') return audit;
        if (action === 'data.scope.all' && resource === deniedScope) return false;
        return allowed && action !== deniedAction;
      };
      try {
        return await withTenant(db, tenantId, (tx) =>
          requireImportBatch(tx, { ...ctx, kinds, tenantId, userId, authorize }, batchId, op),
        );
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        return JSON.stringify({
          status: error.status,
          error: { code: error.code, message: error.message, details: error.details },
        });
      }
    };
    const missing = await access('rows', ctx.userId, randomUUID());
    expect(missing).toBe(JSON.stringify({ status: 404, error: { code: 'NOT_FOUND', message: '导入批次不存在' } }));
    if (kind !== 'exit') {
      expect(await access('rows')).toBe(missing);
      audit = true;
      expect(await access('overwrites', peer)).toBe(missing);
      audit = false;
      ctx.kinds.register(
        fakeKind(kind, {
          authorize: async ({ submittedBy, batchId, tenantId }) => {
            expect([submittedBy, batchId, tenantId]).toEqual([ctx.userId, id, ctx.tenantId]);
            return allowed;
          },
          canReadTenantResults: async (_tx, viewer) => full && [ctx.userId, peer].includes(viewer.userId),
        }),
      );
    }
    expect(await access('rows')).toBe(kind);
    expect(await access('overwrites')).toBe(kind);
    expect(await access('rows', peer)).toBe(missing);
    expect(await access('overwrites', peer)).toBe(missing);
    expect(await access('rows', peer, id, other)).toBe(missing);
    allowed = false;
    expect(await access('rows')).toBe(missing);
    expect(await access('overwrites')).toBe(missing);
    audit = true;
    for (const op of ['rows', 'source-file', 'error-file', 'receipt-file', 'decisions', 'execute', 'retry'] as const)
      expect(await access(op, peer)).toBe(missing);
    expect(await access('overwrites', peer)).toBe(kind);
    expect(await access('overwrites', peer, id, other)).toBe(missing);
    allowed = true;
    if (kind === 'tenant') {
      const noCheck = new ImportKindRegistry();
      noCheck.register(fakeKind('tenant'));
      expect(await access('rows', ctx.userId, id, ctx.tenantId, noCheck)).toBe(missing);
      expect(await access('overwrites', peer, id, ctx.tenantId, noCheck)).toBe(missing);
      deniedAction = 'admin.other_settings';
      expect(await access('rows')).toBe(missing);
      deniedAction = '';
      full = false;
      expect(await access('rows')).toBe(missing);
      expect(await access('overwrites', peer)).toBe(missing);
      full = true;
      expect(await access('overwrites', peer)).toBe(kind);
    } else if (kind === 'exit') {
      for (deniedAction of ['object.create', 'object.button', 'data.scope.all'])
        expect(await access('rows')).toBe(missing);
      deniedAction = '';
      for (deniedScope of [EMPLOYEE_OBJECT, PERSONNEL_OBJECT]) expect(await access('rows'), deniedScope).toBe(missing);
      deniedScope = '';
    } else {
      const rejected = new ImportKindRegistry();
      rejected.register(
        fakeKind(kind, {
          authorize: async () => {
            throw new AppError('FORBIDDEN', '拒绝');
          },
        }),
      );
      expect(await access('rows', ctx.userId, id, ctx.tenantId, rejected)).toBe(missing);
    }
    await withTenant(db, ctx.tenantId, (tx) =>
      tx.execute(sql`UPDATE tenant_memberships SET status='revoked'
      WHERE tenant_id=${ctx.tenantId} AND user_id=${peer}`),
    );
    expect(await access('overwrites', peer)).toBe(missing);
  },
);
