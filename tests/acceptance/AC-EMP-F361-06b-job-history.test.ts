/**
 * F-361① S2 AC-EMP-F361-06（设计 §5.2）：档案删除任职记录与通用删除同口径重算同步履历（`personnel_job_history`）。
 * 开启“调动同步任职经历”后：被删记录的履历软删并升 revision；删中间一条时，前一条履历的结束日随之延长到后一条前一天；
 * 删最后一条时前一条履历回到“至今”（end_date 为空）。拒绝（409）时履历一行不变。
 */
import { randomUUID } from 'node:crypto';
import { sql, upsertSystemSetting, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { recordWorld } from './AC-EMP-F361-support.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();
const SWITCHES = ['EntrySyncJobHistory', 'TransferSyncJobHistory'];

// 系统设置是库内全局的：整个文件只建一次，各用例再按租户覆盖开启
beforeAll(async () => {
  for (const key of SWITCHES)
    await upsertSystemSetting(
      database().db,
      { key, value: false, description: key, overridable: true, expectedVersion: 0 },
      { actorUserId: null, commandId: randomUUID() },
    );
});

interface History {
  recordId: string;
  startDate: string;
  endDate: string | null;
  revision: number;
  deleted: boolean;
}

async function syncedWorld(label: string) {
  const w = await recordWorld(database().db, label);
  for (const key of SWITCHES) {
    await withTenant(w.db, w.as.tenant, (tx) =>
      tx.execute(sql`INSERT INTO tenant_setting_overrides(tenant_id,key,value,active,revision,updated_by)
        VALUES (${w.as.tenant},${key},'true'::jsonb,true,1,${w.as.user})`),
    );
  }
  const transfer = (date: string, departmentId: string) =>
    w.addBusiness({ kind: 'transfer', mode: 'direct', effectiveDate: date, fields: { departmentId } });
  // 开关开启之后才新增的三次调动各有一行履历；入职 / 首次调动是开关开启前造的，没有履历行
  const first = await transfer('2026-09-20', w.c.id);
  const middle = await transfer('2026-09-25', w.to.id);
  const last = await transfer('2026-09-28', w.a.id);
  async function history(): Promise<History[]> {
    return withTenant(w.db, w.as.tenant, async (tx) => {
      const result = await tx.execute(sql`SELECT employment_record_id::text AS "recordId",
        start_date::text AS "startDate", end_date::text AS "endDate", revision, deleted
        FROM personnel_job_history WHERE tenant_id=${w.as.tenant} AND employee_id=${w.subject.employee.id}::uuid
        ORDER BY start_date, revision`);
      return (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as History[];
    });
  }
  const live = async () => (await history()).filter((row) => !row.deleted);
  return { w, first, middle, last, history, live };
}

describe('AC-EMP-F361-06 删除后履历重算', () => {
  it('删中间一条：其履历软删并升 revision，前一条履历的结束日延长到后一条的前一天', async () => {
    const { w, first, middle, last, history, live } = await syncedWorld('f361-06b-middle');
    expect(await live()).toEqual([
      expect.objectContaining({ recordId: first.id, startDate: '2026-09-20', endDate: '2026-09-24' }),
      expect.objectContaining({ recordId: middle.id, startDate: '2026-09-25', endDate: '2026-09-27' }),
      expect.objectContaining({ recordId: last.id, startDate: '2026-09-28', endDate: null }),
    ]);
    const before = (await history()).find((row) => row.recordId === middle.id)!;

    const response = await w.removeRecord(middle.id);
    expect(response.status, await response.clone().text()).toBe(200);

    const rows = await history();
    expect(rows.find((row) => row.recordId === middle.id)).toMatchObject({
      deleted: true,
      revision: before.revision + 1,
    });
    expect(await live()).toEqual([
      expect.objectContaining({ recordId: first.id, endDate: '2026-09-27' }),
      expect.objectContaining({ recordId: last.id, startDate: '2026-09-28', endDate: null }),
    ]);
  });

  it('删最后一条：前一条履历回到至今（end_date 为空）；拒绝（唯一记录之外的 revision 冲突）时履历不变', async () => {
    const { w, middle, last, history, live } = await syncedWorld('f361-06b-last');
    const stale = await w.removeRecord(last.id, { revision: last.revision - 1 });
    expect(stale.status).toBe(409);
    const unchanged = await history();
    expect(unchanged.filter((row) => row.deleted)).toEqual([]);

    const response = await w.removeRecord(last.id);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await live()).toEqual([
      expect.anything(),
      expect.objectContaining({ recordId: middle.id, startDate: '2026-09-25', endDate: null }),
    ]);
    expect((await history()).find((row) => row.recordId === last.id)).toMatchObject({ deleted: true });
  });
});
