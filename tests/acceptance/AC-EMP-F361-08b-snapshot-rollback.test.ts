/**
 * F-361① S2 AC-EMP-F361-08（设计 §6）补充证据：
 * - 删除审计 before 是完整删除前快照，**含自定义字段**（键 `custom:<字段 ID>`）；
 * - 写入之后才失败（审计写入阶段）时，时间轴、墓碑、业务状态、成功审计整体回滚，故障排除后显式重提成功。
 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { DELETE_ACTION, recordWorld } from './AC-EMP-F361-support.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();

describe('AC-EMP-F361-08 快照含自定义字段', () => {
  it('被删记录带自定义字段值：删除审计 before 里按 custom:<字段 ID> 留存，after 为 null', async () => {
    const w = await recordWorld(database().db, 'f361-08b-custom');
    const created = await w.session.request('POST', '/custom-fields', {
      ifMatch: 0,
      body: { name: '合成备注', valueType: 'text', objectType: 'employment' },
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const { id: fieldId } = (await created.json()) as { id: string };
    const custom = await w.addBusiness({
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-09-25',
      fields: { departmentId: w.c.id },
      customFields: { [fieldId]: '自定义值' },
    });
    const removed = await w.removeRecord(custom.id);
    expect(removed.status, await removed.clone().text()).toBe(200);
    const [audit] = await w.deleteAudit(custom.id);
    expect(audit!.before).toMatchObject({ id: custom.id, [`custom:${fieldId}`]: '自定义值' });
    expect(audit!.after).toBeNull();
  });
});

describe('AC-EMP-F361-08 写入之后失败整体回滚', () => {
  it('删除审计写入阶段故障（时间轴与墓碑已写）：500，无任何成功副作用；故障排除后显式重提 200', async () => {
    const w = await recordWorld(database().db, 'f361-08b-rollback');
    const before = await w.effects();
    const name = `f361_fail_${randomUUID().replaceAll('-', '')}`;
    await w.db.execute(
      sql.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.action = '${DELETE_ACTION}' THEN RAISE EXCEPTION 'synthetic audit fault'; END IF;
          RETURN NEW;
        END $$`),
    );
    await w.db.execute(
      sql.raw(`CREATE TRIGGER ${name} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${name}()`),
    );
    try {
      const failed = await w.removeRecord(w.toB.id);
      expect(failed.status, await failed.clone().text()).toBe(500);
      expect(await w.effects()).toEqual(before);
      expect(await w.deleteAudit(w.toB.id)).toEqual([]);
      expect(await w.business(w.toB.id)).toMatchObject({ status: 'effective' });
    } finally {
      await w.db.execute(sql.raw(`DROP TRIGGER ${name} ON audit_events`));
      await w.db.execute(sql.raw(`DROP FUNCTION ${name}()`));
    }
    const retried = await w.removeRecord(w.toB.id);
    expect(retried.status, await retried.clone().text()).toBe(200);
    expect(await w.deleteAudit(w.toB.id)).toHaveLength(1);
  });
});
