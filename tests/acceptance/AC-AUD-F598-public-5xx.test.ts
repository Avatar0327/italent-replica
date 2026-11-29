/**
 * F-598 第 4 轮：360 两个公开作答写入口（令牌链接、作答门户）各自登记错误映射，且都不经过租户入口的审计兜底
 * （survey360/answering.ts 链接子应用、portal.ts 门户子应用各调一次 dbErrorBoundary）。
 * 租户 360 设置的用例只覆盖租户前缀，漏登记某个公开前缀时它们仍全绿，所以这两个入口各用一条真实 HTTP 回归：
 * 真实令牌 / 真实门户会话发起作答保存，在答卷表写入阶段注入 40001，断言响应 409 REVISION_CONFLICT、
 * 失败审计按请求原键记 409（不是 500）。公开入口的主体是系统主体，没有租户成员“本人回查”，
 * 本文件改断言普通租户成员持同一原键回查仍是 404（F-120 口径，不放宽权限）。
 */
import { randomUUID } from 'node:crypto';
import { auditCommandFailures, sql, withTenant, type Db } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { resetCredentialConfig } from './AC-360-F076-support.js';
import { issuedScene, loginOk, sessionCall } from './AC-360-F076-portal-support.js';

const database = useTestDb();
afterEach(resetCredentialConfig);

/** 在答卷表写入阶段（早于命令台账写入）抛出指定 SQLSTATE；用完撤掉触发器。 */
async function withFault<T>(db: Db, table: string, code: string, run: () => Promise<T>): Promise<T> {
  const name = `f598_fault_${randomUUID().replaceAll('-', '')}`;
  await db.execute(
    sql.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic fault' USING ERRCODE = '${code}'; END $$`),
  );
  await db.execute(
    sql.raw(`CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`),
  );
  try {
    return await run();
  } finally {
    await db.execute(sql.raw(`DROP TRIGGER ${name} ON ${table}`));
    await db.execute(sql.raw(`DROP FUNCTION ${name}()`));
  }
}

async function publicScene(label: string) {
  const { s, w, creds } = await issuedScene(database().db, label);
  const cred = creds.get(s.person.P1.id)!;
  const options = s.q.scales[0]!.options;
  const answers = s.q.questions.map((question) => ({ itemId: question.id, optionId: options[0]!.id }));
  const path = `/tasks/${s.rel.p1.id}/questionnaires/${s.q.id}`;
  return { s, w, cred, answers, path };
}

/** 断言：响应 409，失败审计按请求原键记 409，普通租户成员持原键回查仍 404。 */
async function expectMapped(scene: Awaited<ReturnType<typeof publicScene>>, response: Response, commandId: string) {
  const { w } = scene;
  expect(response.status, await response.clone().text()).toBe(409);
  expect(((await response.clone().json()) as { error: { code: string } }).error.code).toBe('REVISION_CONFLICT');
  const rows = await withTenant(database().db, w.tenantId, (tx) => tx.select().from(auditCommandFailures));
  expect(rows.filter((row) => row.commandId === commandId)).toEqual([
    expect.objectContaining({ commandId, outcome: 'business_failed', errorCode: '40001', httpStatus: 409 }),
  ]);
  // 公开入口是系统主体，没有“本人回查”；租户成员持同一原键也读不到，权限不放宽
  const lookup = await w.api.request('GET', `/api/tenant/commands/${commandId}/result`, {
    user: w.admin,
    tenant: w.tenantId,
  });
  expect(lookup.status, await lookup.clone().text()).toBe(404);
}

describe('F-598 第 4 轮：360 公开作答写入口的错误映射登记', () => {
  it('令牌链接保存作答：答卷写入遇 40001 → 409 REVISION_CONFLICT，审计按请求原键记 409', async () => {
    const scene = await publicScene('f598-link');
    const commandId = randomUUID();
    const call = scene.w.link(scene.cred.token);
    const response = await withFault(database().db, 'survey360_sheets', '40001', () =>
      call('PUT', scene.path, { ifMatch: 0, idempotencyKey: commandId, body: { answers: scene.answers } }),
    );
    await expectMapped(scene, response, commandId);
  });

  it('作答门户保存作答：答卷写入遇 40001 → 409 REVISION_CONFLICT，审计按请求原键记 409', async () => {
    const scene = await publicScene('f598-portal');
    const commandId = randomUUID();
    const { session } = await loginOk(scene.w, scene.cred);
    const call = sessionCall(scene.w, session);
    const response = await withFault(database().db, 'survey360_sheets', '40001', () =>
      call('PUT', scene.path, { ifMatch: 0, idempotencyKey: commandId, body: { answers: scene.answers } }),
    );
    await expectMapped(scene, response, commandId);
  });
});
