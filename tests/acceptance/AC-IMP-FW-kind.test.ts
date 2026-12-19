import './support/exit-gate-enforced.js';
import { ImportKindRegistry, type ImportKindHandler } from '../../apps/api/src/modules/employment/import-kind.js';
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import {
  drainExitImports,
  purgeExpiredExitImports,
  purgeExpiredImports,
  startExitImportScheduler,
} from '../../apps/api/src/modules/employment/exit-import-worker.js';
import { importWorld, type ImportWorld } from './AC-DM-30-support.js';

const database = useTestDb();

async function enqueue(x: ImportWorld, kind: string) {
  const id = randomUUID();
  await x.q(sql`INSERT INTO exit_import_batches (tenant_id,id,command_id,submitted_by,file_name,kind,total)
    VALUES (${x.tenantId},${id},${id},${x.session.user.id},'test.xlsx',${kind},1)`);
  return id;
}

it('F-01/F-02 混排只领取、收尾并通知离职，过租约的任职批次也不接管', async () => {
  const x = await importWorld(database().db, 'fw1');
  await enqueue(x, 'onboard');
  await enqueue(x, 'tenant');
  const running = await enqueue(x, 'assignment');
  await x.q(
    sql`UPDATE exit_import_batches SET status='running',lease_until=now()-interval '1 minute' WHERE id=${running}`,
  );
  const exit = await enqueue(x, 'exit');
  expect(await drainExitImports(x.db, x.tenantId)).toEqual({ batches: 1 });
  expect(await x.batchOf(exit)).toMatchObject({ status: 'completed', attempts: 1 });
  expect(
    await x.q(
      sql`SELECT status,attempts FROM exit_import_batches WHERE tenant_id=${x.tenantId} AND kind<>'exit' ORDER BY kind`,
    ),
  ).toEqual([
    { status: 'running', attempts: 0 },
    { status: 'queued', attempts: 0 },
    { status: 'queued', attempts: 0 },
  ]);
  expect(
    await x.q(
      sql`SELECT business_id FROM approval_notifications
        WHERE tenant_id=${x.tenantId} AND business_type='exit_import_batch'`,
    ),
  ).toEqual([{ business_id: exit }]);
});

it('F-02 自己提交的其他种类也不出现在离职历史和两种下载中', async () => {
  const x = await importWorld(database().db, 'fw2');
  const exit = await enqueue(x, 'exit');
  for (const kind of ['onboard', 'tenant']) {
    const id = await enqueue(x, kind);
    await x.q(sql`UPDATE exit_import_batches SET status='completed',error_count=1,error_row_count=1 WHERE id=${id}`);
    for (const file of ['source-file', 'error-file']) {
      const response = await x.session.request('GET', `/exits/import/batches/${id}/${file}`);
      expect(response.status).toBe(404);
    }
  }
  const response = await x.session.request('GET', '/exits/import/batches');
  expect(await response.json()).toMatchObject({ items: [{ id: exit }] });
});

function fake(kind: 'onboard' | 'tenant', calls: string[]): ImportKindHandler {
  return {
    kind,
    columns: [],
    parseRow: (row) => row,
    precheckUnit: async () => {},
    writeUnit: async () => {},
    authorize: async () => false,
    reasonText: (reason) => reason,
    async purge(tx, tenantId, ids) {
      for (const id of ids) {
        calls.push(`${kind}/${id}`);
        await tx.execute(sql`UPDATE import_sheet_chunks SET rows=NULL WHERE tenant_id=${tenantId} AND batch_id=${id}`);
      }
    },
  };
}
it('AC-IMP-FW 注册表拒绝未注册和重复注册，按 kind 返回处理器', () => {
  const registry = new ImportKindRegistry();
  const handler = fake('tenant', []);
  expect(() => registry.get('tenant')).toThrow();
  expect(() => registry.register({ ...handler, kind: 'exit' })).toThrow(/exit/);
  registry.register(handler);
  expect(registry.get('tenant')).toBe(handler);
  expect(() => registry.register(handler)).toThrow();
  expect(() => registry.get('assignment')).toThrow();
});

it('AC-IMP-FW F-02 离职只清自己的原始列，其他种类仅由各自处理器清块，未注册不标记', async () => {
  const x = await importWorld(database().db, 'fw3');
  const calls: string[] = [];
  const registry = new ImportKindRegistry();
  for (const kind of ['onboard', 'tenant'] as const) registry.register(fake(kind, calls));
  const exit = await enqueue(x, 'exit');
  const onboard = await enqueue(x, 'onboard');
  const tenant = await enqueue(x, 'tenant');
  await enqueue(x, 'assignment');
  await x.q(sql`UPDATE exit_import_batches SET status='completed',expires_at=now()-interval '1 day'
      WHERE tenant_id=${x.tenantId}`);
  await x.q(sql`INSERT INTO exit_import_rows (tenant_id,batch_id,row_no,name)
    SELECT tenant_id,id,1,kind FROM exit_import_batches WHERE tenant_id=${x.tenantId}`);
  await x.q(sql`INSERT INTO import_sheet_chunks (tenant_id,batch_id,sheet,chunk_no,rows,row_count)
    SELECT tenant_id,id,'人员',1,'[{}]',1 FROM exit_import_batches WHERE tenant_id=${x.tenantId}`);
  expect(await purgeExpiredExitImports(x.db, x.tenantId)).toBe(1);
  expect(await purgeExpiredImports(x.db, x.tenantId, registry)).toBe(2);
  expect(await purgeExpiredImports(x.db, x.tenantId, registry)).toBe(0);
  expect(calls.sort()).toEqual([`onboard/${onboard}`, `tenant/${tenant}`]);
  expect(
    await x.q(sql`SELECT b.kind,r.name,c.rows IS NULL AS cleared,b.purged_at IS NOT NULL AS purged
      FROM exit_import_batches b JOIN exit_import_rows r ON (r.tenant_id,r.batch_id)=(b.tenant_id,b.id)
      JOIN import_sheet_chunks c ON (c.tenant_id,c.batch_id)=(b.tenant_id,b.id)
      WHERE b.tenant_id=${x.tenantId} ORDER BY b.kind`),
  ).toEqual([
    { kind: 'assignment', name: 'assignment', cleared: false, purged: false },
    { kind: 'exit', name: null, cleared: false, purged: true },
    { kind: 'onboard', name: 'onboard', cleared: true, purged: true },
    { kind: 'tenant', name: 'tenant', cleared: true, purged: true },
  ]);
  expect(await x.batchOf(exit)).toMatchObject({ status: 'completed' });

  const nextOnboard = await enqueue(x, 'onboard');
  const nextTenant = await enqueue(x, 'tenant');
  await x.q(sql`UPDATE exit_import_batches SET status='completed',expires_at=now()-interval '1 day'
    WHERE tenant_id=${x.tenantId} AND id IN (${nextOnboard},${nextTenant})`);
  const errors: unknown[] = [];
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const scheduler = startExitImportScheduler(x.db, {
      clock: () => new Date(),
      onError: (error) => errors.push(error),
      intervalMs: 1000,
      registry,
    });
    vi.advanceTimersByTime(1000);
    await scheduler.stop();
  } finally {
    vi.useRealTimers();
  }
  expect(errors).toEqual([]);
  expect(calls.slice(2).sort()).toEqual([`onboard/${nextOnboard}`, `tenant/${nextTenant}`]);
});
