/**
 * F-361① S2 AC-EMP-F361-09（DEC-939 U3-B、DEC-1026 ①②）：删除原因的完整链路（HTTP 层）。
 * `DELETE /records/:id` 接可选体 { reason?, confirmed? }：首尾空白去除、≤200 字、去除后为空视为未填；
 * 原因并入审计 `before.deleteReason`（after 仍为 null），经数据变更日志详情按查看人对任职对象的字段权限裁剪。
 * 读取走真实 `GET /audit/data-changes/:id`；有权 / 无权两个方向都要有断言。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import {
  employmentFieldsAll,
  employmentFieldsWithout,
  recordWorld,
  REASON_FIELD,
  uniqueKey,
} from './AC-EMP-F361-support.js';

// 夹具建库在满载机器上较慢：与同类验收一样放宽单例超时
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();

describe('AC-EMP-F361-09 原因落审计、按字段权限裁剪', () => {
  it('有“删除原因”字段权的查看人在日志详情的 before / snapshot 读到归一化后的原因；after 仍为 null', async () => {
    const w = await recordWorld(database().db, 'f361-09-visible');
    const removed = await w.removeRecord(w.toB.id, { body: { reason: '  录入有误，撤销该次调动  ' } });
    expect(removed.status, await removed.clone().text()).toBe(200);
    const [audit] = await w.deleteAudit(w.toB.id);
    expect(audit!.before).toMatchObject({ [REASON_FIELD]: '录入有误，撤销该次调动' });
    expect(audit!.after).toBeNull();

    const detail = await w.auditReader(employmentFieldsAll).deleteDetail(w.toB.id);
    expect(detail, '有权查看人应能读到删除日志').toBeDefined();
    expect(detail!.snapshot).toMatchObject({ [REASON_FIELD]: '录入有误，撤销该次调动' });
    expect(detail!.after).toBeNull();
  });

  it('无该字段权的查看人读不到该键，其余快照照常显示', async () => {
    const w = await recordWorld(database().db, 'f361-09-hidden');
    const removed = await w.removeRecord(w.toB.id, { body: { reason: '无权者不应读到这句话' } });
    expect(removed.status, await removed.clone().text()).toBe(200);

    const detail = await w.auditReader(employmentFieldsWithout(REASON_FIELD)).deleteDetail(w.toB.id);
    expect(detail, '无原因字段权者仍可读删除日志').toBeDefined();
    const text = JSON.stringify(detail);
    expect(text).not.toContain('无权者不应读到这句话');
    expect(detail!.snapshot).not.toHaveProperty(REASON_FIELD);
    expect(detail!.snapshot).toHaveProperty('departmentId');
  });

  it('① 超过 200 字的原因首次提交被拒（400），无任何成功副作用（基线 1）', async () => {
    const w = await recordWorld(database().db, 'f361-09-long');
    const before = await w.effects();
    const refused = await w.removeRecord(w.toB.id, { body: { reason: '长'.repeat(201) } });
    expect(refused.status, await refused.clone().text()).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    expect(await w.effects()).toEqual(before);

    const exact = await w.removeRecord(w.toB.id, { body: { reason: '长'.repeat(200) } });
    expect(exact.status, await exact.clone().text()).toBe(200);
  });

  it('② 纯空白原因视为未填、删除成功、审计无 deleteReason；原键省略原因重提返回原成功回执', async () => {
    const w = await recordWorld(database().db, 'f361-09-blank');
    const key = uniqueKey('blank');
    const revision = (await w.business(w.toB.id)).revision;
    const removed = await w.removeRecord(w.toB.id, { key, revision, body: { reason: '   \n\t ' } });
    expect(removed.status, await removed.clone().text()).toBe(200);
    const first = await removed.json();
    const [audit] = await w.deleteAudit(w.toB.id);
    expect(audit!.before).not.toHaveProperty(REASON_FIELD);

    const detail = await w.auditReader(employmentFieldsAll).deleteDetail(w.toB.id);
    expect(detail!.snapshot).not.toHaveProperty(REASON_FIELD);

    const before = await w.effects();
    const replay = await w.removeRecord(w.toB.id, { key, revision });
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(first);
    expect(await w.effects()).toEqual(before);
  });

  it('③ 带非空原因成功后，同键换另一非空原因 → IDEMPOTENCY_CONFLICT，相对重提前快照无新增 / 删除 / 改写（基线 2）', async () => {
    const w = await recordWorld(database().db, 'f361-09-swap');
    const key = uniqueKey('swap');
    const revision = (await w.business(w.toB.id)).revision;
    const removed = await w.removeRecord(w.toB.id, { key, revision, body: { reason: '第一次的原因' } });
    expect(removed.status, await removed.clone().text()).toBe(200);
    const [kept] = await w.deleteAudit(w.toB.id);
    const before = await w.effects();

    const swapped = await w.removeRecord(w.toB.id, { key, revision, body: { reason: '换成另一个原因' } });
    expect(swapped.status, await swapped.clone().text()).toBe(409);
    expect(await swapped.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await w.effects()).toEqual(before);
    expect(await w.deleteAudit(w.toB.id)).toEqual([kept]);

    const same = await w.removeRecord(w.toB.id, { key, revision, body: { reason: ' 第一次的原因 ' } });
    expect(same.status, await same.clone().text()).toBe(200);
  });

  it('请求体只认 reason / confirmed：多余字段、非字符串原因、非布尔确认标记均 400，无成功副作用', async () => {
    const w = await recordWorld(database().db, 'f361-09-strict');
    const before = await w.effects();
    for (const body of [{ note: 'x' }, { reason: 123 }, { confirmed: 'yes' }, { reason: null }]) {
      const refused = await w.removeRecord(w.toB.id, { body });
      expect(refused.status, JSON.stringify(body) + (await refused.clone().text())).toBe(400);
    }
    expect(await w.effects()).toEqual(before);
  });
});
