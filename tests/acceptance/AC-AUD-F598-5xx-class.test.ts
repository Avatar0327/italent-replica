/**
 * F-598：业务命令 5xx（未预期异常 / 依赖失败）的审计分类口径统一。
 * 口径取自 runCommand（commands.ts）：确定回滚的未分类异常记 business_failed，并把 HTTP 边界实际返回的 500
 * 写进 http_status；F-120 据此（http_status>=500）把该命令判为“结果未知”，不对外说成确定失败。
 * 入口兜底（audit/capture.ts）与批量发起交接（exit-handover-batch.ts）两个出口曾不回填，本文件补回归。
 * 第 2 轮：入口兜底记的状态须与 `await next()` 之后实际发出的响应一致——合同 / 360 模块错误边界把 40001 等原异常
 * 映射成 409 REVISION_CONFLICT 时，不能被补记成 500（否则本人原键回查被误判为“结果未知”404）。
 */
import './support/exit-gate-enforced.js';
import { randomUUID } from 'node:crypto';
import { auditCommandFailures, eq, sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { handoverWorld } from './AC-EXIT-handover-support.js';
import { seedTenantWithMember, tenantApi } from './support/tenant-api.js';

const database = useTestDb();

/** 合成的 PostgreSQL 错误：SQLSTATE 22023 不属存储 / 连接类，业务写入已整体回滚。 */
const pgFault = () => Object.assign(new Error('合成数据库非存储类错误'), { code: '22023' });

async function failureRows(tenantId: string, commandId: string) {
  return withTenant(database().db, tenantId, (tx) =>
    tx.select().from(auditCommandFailures).where(eq(auditCommandFailures.commandId, commandId)),
  );
}

describe('F-598 入口兜底（capture.ts）：执行器之前抛出的未预期异常', () => {
  async function putSettingWith(fault: () => never) {
    const { tenant, user } = await seedTenantWithMember(database().db, 'f598-capture');
    const api = tenantApi(database().db, { authorize: fault });
    const commandId = randomUUID();
    const response = await api.request('PUT', '/api/tenant/settings/audit.retention', {
      user: user.id,
      tenant: tenant.id,
      ifMatch: 0,
      idempotencyKey: commandId,
      body: { value: { queryMonths: 1, retainMonths: 1 } },
    });
    return { api, tenant, user, commandId, response };
  }

  it('裸异常：HTTP 返回 500，审计记 business_failed / INTERNAL_ERROR，并记下 http_status=500', async () => {
    const w = await putSettingWith(() => {
      throw new Error('合成依赖失败');
    });
    expect(w.response.status, await w.response.clone().text()).toBe(500);
    expect(await failureRows(w.tenant.id, w.commandId)).toEqual([
      expect.objectContaining({ outcome: 'business_failed', errorCode: 'INTERNAL_ERROR', httpStatus: 500 }),
    ]);
  });

  it('非存储类数据库错误：审计记 SQLSTATE，http_status=500，F-120 回查按结果未知处理（404）而非确定失败', async () => {
    const w = await putSettingWith(() => {
      throw pgFault();
    });
    expect(w.response.status, await w.response.clone().text()).toBe(500);
    expect(await failureRows(w.tenant.id, w.commandId)).toEqual([
      expect.objectContaining({ outcome: 'business_failed', errorCode: '22023', httpStatus: 500 }),
    ]);
    const lookup = await w.api.request('GET', `/api/tenant/commands/${w.commandId}/result`, {
      user: w.user.id,
      tenant: w.tenant.id,
    });
    expect(lookup.status, await lookup.clone().text()).toBe(404);
  });

  /** 模块错误边界（合同 / 360）会把这些原异常映射成 409；入口兜底必须按实际响应记，不补 500。 */
  async function putWithMappedFault(path: string, tag: string, body: unknown) {
    const { tenant, user } = await seedTenantWithMember(database().db, tag);
    const api = tenantApi(database().db, {
      authorize: () => {
        throw Object.assign(new Error('合成并发中止'), { code: '40001' });
      },
    });
    const commandId = randomUUID();
    const response = await api.request('PUT', path, {
      user: user.id,
      tenant: tenant.id,
      ifMatch: 0,
      idempotencyKey: commandId,
      body,
    });
    const lookup = await api.request('GET', `/api/tenant/commands/${commandId}/result`, {
      user: user.id,
      tenant: tenant.id,
    });
    return { tenant, commandId, response, lookup };
  }

  it('合同 40001：写响应 409 REVISION_CONFLICT，审计记实际 409 而非 500，本人原键回查 200 failed', async () => {
    const w = await putWithMappedFault('/api/tenant/contracts/settings', 'f598-contract-40001', {});
    expect(w.response.status, await w.response.clone().text()).toBe(409);
    expect((await w.response.clone().json()).error.code).toBe('REVISION_CONFLICT');
    expect(await failureRows(w.tenant.id, w.commandId)).toEqual([
      expect.objectContaining({ outcome: 'business_failed', errorCode: '40001', httpStatus: 409 }),
    ]);
    expect(w.lookup.status, await w.lookup.clone().text()).toBe(200);
    expect(await w.lookup.json()).toMatchObject({ status: 'failed' });
  });

  it('360 40001（mapDbError 同类映射）：写响应 409 REVISION_CONFLICT，审计记 409，回查 200 failed', async () => {
    const w = await putWithMappedFault('/api/tenant/survey360/people/' + randomUUID(), 'f598-s360-40001', {});
    expect(w.response.status, await w.response.clone().text()).toBe(409);
    expect((await w.response.clone().json()).error.code).toBe('REVISION_CONFLICT');
    expect(await failureRows(w.tenant.id, w.commandId)).toEqual([
      expect.objectContaining({ outcome: 'business_failed', errorCode: '40001', httpStatus: 409 }),
    ]);
    expect(w.lookup.status, await w.lookup.clone().text()).toBe(200);
    expect(await w.lookup.json()).toMatchObject({ status: 'failed' });
  });

  it('对照：应用错误本来就带状态，口径不变（403 / FORBIDDEN）', async () => {
    const { tenant, user } = await seedTenantWithMember(database().db, 'f598-capture-app');
    const api = tenantApi(database().db, { authorize: () => false });
    const commandId = randomUUID();
    const response = await api.request('PUT', '/api/tenant/settings/audit.retention', {
      user: user.id,
      tenant: tenant.id,
      ifMatch: 0,
      idempotencyKey: commandId,
      body: { value: { queryMonths: 1, retainMonths: 1 } },
    });
    expect(response.status).toBe(403);
    expect(await failureRows(tenant.id, commandId)).toEqual([
      expect.objectContaining({ outcome: 'business_failed', errorCode: 'FORBIDDEN', httpStatus: 403 }),
    ]);
  });
});

describe('F-598 批量发起交接（exit-handover-batch.ts）：整批原键的失败审计', () => {
  it('整批清单写入遇非存储类数据库错误：HTTP 500，原键失败审计记 http_status=500，F-120 回查 404', async () => {
    const x = await handoverWorld(database().db, 'f598-batch');
    await x.addSettingItems();
    await x.publishHandoverProcess();
    const employee = await x.colleague('批量口径合成员工');
    await x.applicantAccount(employee.id);
    const exit = await x.createdExit(employee.id, '2026-10-21', 'direct', {
      exitTypeCode: 'voluntary',
      handoverEmployeeId: x.workOwner.employeeId,
    });
    const key = randomUUID();
    await x.db.execute(
      sql.raw(`
      CREATE FUNCTION f598_manifest_fault() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic non-storage failure' USING ERRCODE = '22023'; END $$`),
    );
    await x.db.execute(
      sql.raw(`
      CREATE TRIGGER f598_manifest_fault BEFORE INSERT ON command_ledger FOR EACH ROW
      WHEN (NEW.command_id LIKE 'f317:%') EXECUTE FUNCTION f598_manifest_fault()`),
    );
    try {
      const response = await x.session.request('POST', '/exits/handover/batch-submit', {
        idempotencyKey: key,
        body: { items: [{ exitRequestId: exit.id, revision: exit.revision }] },
      });
      expect(response.status, await response.clone().text()).toBe(500);
    } finally {
      await x.db.execute(sql`DROP TRIGGER f598_manifest_fault ON command_ledger`);
      await x.db.execute(sql`DROP FUNCTION f598_manifest_fault()`);
    }
    expect(await failureRows(x.tenantId, key)).toEqual([
      expect.objectContaining({ outcome: 'business_failed', errorCode: '22023', httpStatus: 500 }),
    ]);
    const lookup = await x.api.request('GET', `/api/tenant/commands/${key}/result`, x.tenantAs(x.session.user.id));
    expect(lookup.status, await lookup.clone().text()).toBe(404);
  });
});
