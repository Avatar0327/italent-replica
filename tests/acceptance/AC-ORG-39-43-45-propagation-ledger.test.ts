import { randomUUID } from 'node:crypto';
import { employmentPropagationCommands, pgErrorCode, sql, withTenant, type Db } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { runEmploymentTransition } from '../../apps/api/src/modules/employment/transitions.js';
import type { EmploymentBusiness } from './AC-EMP-support.js';
import { forwardFixture } from './AC-FWD-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import {
  adjust,
  hire,
  pbWorld,
  probationOf,
  regularizeAt,
  rescheduleRegularization,
  transferAt,
} from './AC-PB-support.js';

const database = useTestDb();

function commands(db: Db, tenantId: string, employeeId: string, kind: string) {
  return withTenant(db, tenantId, async (tx) => {
    const [relation] = resultRows<{ present: boolean }>(
      await tx.execute(sql`SELECT to_regclass('employment_propagation_commands') IS NOT NULL AS present`),
    );
    if (!relation?.present) return [];
    return resultRows<Record<string, unknown>>(
      await tx.execute(sql`SELECT *, seq::text AS seq FROM employment_propagation_commands
        WHERE tenant_id = ${tenantId} AND employee_id = ${employeeId} AND kind = ${kind} ORDER BY seq::bigint`),
    );
  });
}

function fieldHistory(db: Db, tenantId: string, businessId: string) {
  return withTenant(db, tenantId, async (tx) => {
    const versions = resultRows<{ id: string; version_no: number }>(
      await tx.execute(sql`SELECT id, version_no FROM employment_payload_versions
        WHERE tenant_id = ${tenantId} AND business_id = ${businessId} ORDER BY version_no`),
    );
    const origins = resultRows<{ kind: string; seq: string; field: string; source: string | null }>(
      await tx.execute(sql`SELECT origin_kind AS kind, seq::text AS seq, field_code AS field,
          source_business_id AS source, value, payload_version_id, record_id, ref_seq::text AS ref, reason
        FROM employment_field_origins
        WHERE tenant_id = ${tenantId} AND business_id = ${businessId} ORDER BY employment_field_origins.seq`),
    );
    return { versions, origins };
  });
}

async function ok(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  return response;
}

describe("F-036 S1' 传播命令和删除保留", () => {
  it('AC-ORG-39：预览不写；同一来源的两次修改各记一条，第二次零命中也记', async () => {
    const { db } = database();
    const { session, employee, hired } = await forwardFixture(db, 'org39-ledger');
    const future = await session.business(
      employee.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-11-01', fields: { place: '原地点' } },
      hired.employeeRevision,
    );
    const read = () => commands(db, session.tenant.id, employee.id, 'forward-update');
    const history = () => fieldHistory(db, session.tenant.id, future.id);
    const first = { fields: { place: '新地点' } };
    const baseline = await read();
    const before = await history();
    const preview = await ok(
      await session.request('POST', `/records/${hired.id}/forward-update-preview`, { body: first }),
    );
    expect(await preview.json()).toMatchObject({ changes: [{ businessId: future.id }] });
    expect(await read(), '预览零命令').toEqual(baseline);
    expect(await history(), '预览零目标写入').toEqual(before);
    const patch = await ok(
      await session.request('PATCH', `/records/${hired.id}`, { ifMatch: hired.revision, body: first }),
    );
    expect((await session.record(future.id)).fields.place).toBe('新地点');
    const afterHit = await history();
    expect(afterHit.versions).toHaveLength(before.versions.length + 1);
    const hitOrigin = afterHit.origins.find(
      (origin) => origin.kind === 'forward-update' && origin.field === 'preset:place',
    );
    expect(hitOrigin).toBeDefined();
    const { revision } = (await patch.json()) as { revision: number };
    const futureHead = await session.record(future.id);
    await ok(
      await session.request('PATCH', `/records/${future.id}`, {
        ifMatch: (futureHead as typeof futureHead & { revision: number }).revision,
        body: { fields: { place: '独立地点' } },
      }),
    );
    const independent = await history();
    await ok(
      await session.request('PATCH', `/records/${hired.id}`, {
        ifMatch: revision,
        body: { fields: { place: '第三地点' } },
      }),
    );
    expect((await session.record(future.id)).fields.place).toBe('独立地点');
    expect(await history(), '零命中无目标载荷或来源写入').toEqual(independent);
    const issued = (await read()).filter((row) => row.source_business_id === hired.id && row.trigger === 'record-edit');
    expect(issued, '向后更新命令含零命中').toHaveLength(2);
    expect(issued).toMatchObject([
      {
        source_record_id: hired.id,
        source_version_no: 2,
        source_point_date: '2026-09-01',
        changes: [{ field: 'preset:place', before: '原地点', after: '新地点' }],
        target_count: 1,
      },
      {
        source_record_id: hired.id,
        source_version_no: 3,
        source_point_date: '2026-09-01',
        changes: [{ field: 'preset:place', before: '新地点', after: '第三地点' }],
        target_count: 0,
      },
    ]);
    expect(issued[0]?.config).toEqual(expect.arrayContaining(['preset:place', 'preset:positionId']));
    expect(BigInt(String(issued[0]?.seq))).toBeLessThan(BigInt(hitOrigin!.seq));
  });

  it('AC-ORG-43：删除来源只为仍依赖它的字段保留当前值，不追加目标载荷', async () => {
    const { db } = database();
    const { session, employee, hired } = await forwardFixture(db, 'org43-retain');
    const source = await session.business(
      employee.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-09-10', fields: { place: '来源地点' } },
      hired.employeeRevision,
    );
    const target = await session.business(
      employee.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-11-01' },
      source.employeeRevision,
    );
    const independent = await session.business(
      employee.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-12-01', fields: { place: '来源地点' } },
      target.employeeRevision,
    );
    const history = () => fieldHistory(db, session.tenant.id, target.id);
    const patch = await ok(
      await session.request('PATCH', `/records/${source.id}`, {
        ifMatch: source.revision,
        body: { fields: { place: '保留地点' } },
      }),
    );
    const { revision } = (await patch.json()) as { revision: number };
    const independentHead = await ok(await session.request('GET', `/businesses/${independent.id}`));
    const current = (await independentHead.json()) as { revision: number };
    await ok(
      await session.request('PATCH', `/records/${independent.id}`, {
        ifMatch: current.revision,
        body: { fields: { place: '人工地点' } },
      }),
    );
    const independentHistory = () => fieldHistory(db, session.tenant.id, independent.id);
    const beforeIndependent = await independentHistory();
    expect(beforeIndependent.origins.findLast((origin) => origin.field === 'preset:place')).toMatchObject({
      kind: 'hr-record',
    });
    const before = await history();
    const place = before.origins.findLast((origin) => origin.field === 'preset:place');
    expect(place).toMatchObject({ kind: 'forward-update', source: source.id });
    expect((await session.record(target.id)).fields.place).toBe('保留地点');
    await ok(await session.request('DELETE', `/businesses/${source.id}`, { ifMatch: revision }));
    expect((await session.record(target.id)).fields.place).toBe('保留地点');
    const after = await history();
    expect(after.versions).toEqual(before.versions);
    const retained = after.origins.filter((origin) => origin.kind === 'retain');
    expect(
      retained.find((origin) => origin.field === 'preset:place'),
      '删除来源后必须追加保留行',
    ).toMatchObject({
      value: '保留地点',
      reason: 'source-deleted',
      ref: place?.seq,
      payload_version_id: before.versions.at(-1)?.id,
      record_id: target.id,
    });
    expect(after.origins.slice(0, before.origins.length)).toEqual(before.origins);
    expect(await independentHistory()).toEqual(beforeIndependent);
  });

  it.each([
    ['同日后操作草稿', 'draft', '2026-11-01', '2026-10-01', false],
    ['同日后操作驳回申请', 'rejected', '2026-11-01', '2026-10-01', false],
    ['计划日在前但执行日投影靠后的草稿', 'draft', '2026-10-31', '2026-11-02', false],
    ['有异员工高版本的同日后操作草稿', 'draft', '2026-11-01', '2026-10-01', true],
    ['有异员工高版本的同日后操作驳回申请', 'rejected', '2026-11-01', '2026-10-01', true],
  ] as const)(
    'AC-ORG-43：删除来源为%s保留传播后的字段，不追加目标载荷',
    async (_title, state, planned, now, withUnrelated) => {
      const { db } = database();
      const { session, employee, hired, org } = await forwardFixture(db, `org43-${state}-${planned}`);
      const source = await session.business(
        employee.id,
        { kind: 'transfer', mode: 'direct', effectiveDate: '2026-11-01', fields: { place: '甲' } },
        hired.employeeRevision,
      );
      const target = await session.business(
        employee.id,
        { kind: 'transfer', mode: 'application', effectiveDate: planned, fields: { place: '甲' } },
        source.employeeRevision,
      );
      if (state === 'rejected') {
        let revision = target.revision;
        for (const action of ['submit', 'reject'] as const) {
          const result = await runEmploymentTransition(
            db,
            {
              tenantId: session.tenant.id,
              userId: session.user.id,
              timezone: session.tenant.timezone,
              now: new Date(`${now}T01:00:00Z`),
              commandId: randomUUID(),
              expectedRevision: revision,
            },
            { id: target.id, action },
          );
          expect(result.status).toBe(200);
          revision = (result.body as EmploymentBusiness).revision;
        }
      }
      const current = async () => (await ok(await session.request('GET', `/businesses/${target.id}`))).json();
      const history = () => fieldHistory(db, session.tenant.id, target.id);
      expect(await current()).toMatchObject({ status: state, record: null, fields: { place: '甲' } });
      session.setNow(`${now}T01:00:00Z`);
      const patch = await ok(
        await session.request('PATCH', `/records/${source.id}`, {
          ifMatch: source.revision,
          body: { fields: { place: '乙' } },
        }),
      );
      const { revision } = (await patch.json()) as { revision: number };
      expect(await current()).toMatchObject({ status: state, record: null, fields: { place: '乙' } });
      const before = await history();
      const place = before.origins.findLast((origin) => origin.field === 'preset:place');
      expect(place).toMatchObject({ kind: 'forward-update', source: source.id });
      const unrelated = withUnrelated
        ? await (async () => {
            const other = await session.employee('计划日干扰员工');
            const record = await session.business(
              other.id,
              {
                kind: 'hire',
                mode: 'direct',
                effectiveDate: '2026-09-01',
                fields: { employType: 'internal', departmentId: org.id, place: '独立地点' },
              },
              other.revision,
            );
            expect(record).toMatchObject({ employeeId: other.id, effectiveDate: '2026-09-01' });
            let currentRevision = record.revision;
            for (const place of ['地点一', '地点二', '地点三', '地点四']) {
              const updated = await ok(
                await session.request('PATCH', `/records/${record.id}`, {
                  ifMatch: currentRevision,
                  body: { fields: { place } },
                }),
              );
              currentRevision = ((await updated.json()) as { revision: number }).revision;
            }
            const otherHistory = await fieldHistory(db, session.tenant.id, record.id);
            const maxVersion = await withTenant(
              db,
              session.tenant.id,
              async (tx) =>
                resultRows<{ version_no: number }>(
                  await tx.execute(sql`SELECT version_no FROM employment_payload_versions
                WHERE tenant_id=${session.tenant.id} AND business_id<>${record.id} ORDER BY version_no DESC LIMIT 1`),
                )[0],
            );
            expect(otherHistory.versions.at(-1)?.version_no).toBeGreaterThan(maxVersion!.version_no);
            return { id: record.id, history: otherHistory };
          })()
        : undefined;
      await ok(await session.request('DELETE', `/businesses/${source.id}`, { ifMatch: revision }));
      if (unrelated) expect(await fieldHistory(db, session.tenant.id, unrelated.id)).toEqual(unrelated.history);
      expect(await current()).toMatchObject({ status: state, record: null, fields: { place: '乙' } });
      const after = await history();
      expect(after.versions).toEqual(before.versions);
      expect(after.origins.slice(0, before.origins.length)).toEqual(before.origins);
      const appended = after.origins.slice(before.origins.length);
      expect(appended.every((origin) => origin.kind === 'retain')).toBe(true);
      expect(
        appended.filter((origin) => origin.field === 'preset:place'),
        '删除来源后必须保留后续申请的传播值',
      ).toEqual([
        expect.objectContaining({
          kind: 'retain',
          field: 'preset:place',
          value: '乙',
          reason: 'source-deleted',
          ref: place?.seq,
          payload_version_id: before.versions.at(-1)?.id,
          record_id: null,
        }),
      ]);
    },
  );

  it('AC-ORG-45：关闭与恢复试用分别登记 2→3 与 3→2，另一员工零命中也登记', async () => {
    const { db } = database();
    const world = await pbWorld(db, 'org45-ledger');
    const { session } = world;
    const { employee, business } = await hire(world, { months: 3 });
    await session.business(
      employee.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-12-01' },
      business.employeeRevision,
    );
    const probe = await hire(world, { months: 3 });
    await ok(await adjust(world, employee.id, { hasProbation: false }));
    const statuses = async () =>
      (await probationOf(world, employee.id, '2026-12-01')).records.map((row) => row.employeeStatus);
    expect(await statuses()).toEqual([3, 3]);
    await ok(await adjust(world, employee.id, { hasProbation: true, startDate: '2026-09-01', months: 3 }));
    expect(await statuses()).toEqual([2, 2]);
    await ok(await adjust(world, probe.employee.id, { hasProbation: false }));
    const read = (employeeId: string) => commands(db, session.tenant.id, employeeId, 'status-propagate');
    const issued = await read(employee.id);
    expect.soft(issued, '试用调整两条状态传播命令').toHaveLength(2);
    const common = {
      trigger: 'probation-adjustment',
      source_point_date: '2026-09-01',
      until_date: null,
      until_order: null,
      config: ['status:employeeStatus'],
    };
    if (issued.length === 2) {
      expect(issued).toMatchObject([
        {
          ...common,
          source_business_id: business.id,
          source_record_id: business.id,
          source_version_no: 2,
          changes: [{ field: 'status:employeeStatus', before: 2, after: 3 }],
          target_count: 1,
        },
        {
          ...common,
          source_business_id: business.id,
          source_record_id: business.id,
          source_version_no: 3,
          changes: [{ field: 'status:employeeStatus', before: 3, after: 2 }],
          target_count: 1,
        },
      ]);
    }
    expect(await read(probe.employee.id), '状态传播零命中也登记').toMatchObject([
      {
        ...common,
        source_business_id: probe.business.id,
        changes: [{ field: 'status:employeeStatus', before: 2, after: 3 }],
        target_count: 0,
      },
    ]);
  });

  it.each([
    ['2026-12-01', '2026-11-01', 2, 3],
    ['2026-11-01', '2026-12-01', 3, 2],
  ] as const)('AC-ORG-45：转正改期 %s → %s，固定传播当时的下界、上界和目标数', async (old, next, from, to) => {
    const { db } = database();
    const world = await pbWorld(db, `org45-bounds-${from}`);
    const { session } = world;
    const { employee } = await hire(world, { months: 3 });
    const source = await regularizeAt(world, employee.id, old);
    const inside = await transferAt(world, employee.id, '2026-11-15', { place: '区间内' });
    const outside = await transferAt(world, employee.id, '2026-12-15', { place: '区间外' });
    const read = () => commands(db, session.tenant.id, employee.id, 'status-propagate');
    const before = await read();
    expect(before).toMatchObject([
      {
        source_business_id: source,
        trigger: 'regularization',
        until_date: null,
        target_count: 0,
      },
    ]);
    expect(await session.record(inside.id)).toMatchObject({ employeeStatus: from, entryStatus: null });
    const sourceBefore = await fieldHistory(db, session.tenant.id, source);
    const outsideBefore = await fieldHistory(db, session.tenant.id, outside.id);
    await ok(await rescheduleRegularization(world, source, next));
    expect(await session.record(inside.id)).toMatchObject({ employeeStatus: to, entryStatus: null });
    expect(await session.record(outside.id)).toMatchObject({ employeeStatus: 3, entryStatus: null });
    expect(await fieldHistory(db, session.tenant.id, outside.id)).toEqual(outsideBefore);
    const after = await read();
    expect(after.slice(0, -1)).toEqual(before);
    const sourceAfter = await fieldHistory(db, session.tenant.id, source);
    const commandVersion = next < old ? sourceAfter.versions.at(-1) : sourceAfter.versions.at(-2);
    expect(commandVersion?.version_no).toBe((sourceBefore.versions.at(-1)?.version_no ?? 0) + (next < old ? 2 : 1));
    expect(after.at(-1)).toMatchObject({
      source_business_id: source,
      trigger: 'regularization',
      source_point_date: '2026-11-01',
      source_point_order: expect.any(Number),
      source_version_no: commandVersion?.version_no,
      until_date: '2026-12-01',
      until_order: expect.any(Number),
      changes: [{ field: 'status:employeeStatus', before: from, after: to }],
      target_count: 1,
    });
    expect((await fieldHistory(db, session.tenant.id, inside.id)).origins.some(({ kind }) => kind === 'retain')).toBe(
      false,
    );
  });

  it('AC-ORG-39/43：跨租户不能读写台账，伪装为本租户也不能引用外租户载荷', async () => {
    const { db } = database();
    const source = await forwardFixture(db, 'org43-owner');
    const foreign = await forwardFixture(db, 'org43-foreign');
    const tenantId = source.session.tenant.id;
    const foreignId = foreign.session.tenant.id;
    const target = await source.session.business(
      source.employee.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-11-01' },
      source.hired.employeeRevision,
    );
    const before = await fieldHistory(db, tenantId, target.id);
    const original = await commands(db, tenantId, source.employee.id, 'forward-update');
    expect(original.length).toBeGreaterThan(0);
    const invisible = await withTenant(db, foreignId, async (tx) => ({
      commands: resultRows(
        await tx.execute(sql`SELECT id FROM employment_propagation_commands
        WHERE employee_id=${source.employee.id}`),
      ),
      origins: resultRows(
        await tx.execute(sql`SELECT id FROM employment_field_origins WHERE business_id=${target.id}`),
      ),
    }));
    expect(invisible).toEqual({ commands: [], origins: [] });
    const rejectCode = async (operation: Promise<unknown>, code: string) => {
      const result = await operation.then(() => 'unexpected-success', pgErrorCode);
      expect(result).toBe(code);
    };
    for (const [writtenTenant, code] of [
      [tenantId, '42501'],
      [foreignId, '23503'],
    ] as const) {
      await rejectCode(
        withTenant(db, foreignId, (tx) =>
          tx.insert(employmentPropagationCommands).values({
            tenantId: writtenTenant,
            employeeId: source.employee.id,
            sourceBusinessId: source.hired.id,
            sourceVersionNo: 1,
            sourceRecordId: source.hired.id,
            sourcePointDate: '2026-09-01',
            sourcePointOrder: 1,
            kind: 'forward-update',
            trigger: 'record-edit',
            changes: [],
            config: [],
            targetCount: 0,
            actorUserId: foreign.session.user.id,
          }),
        ),
        code,
      );
      await rejectCode(
        withTenant(db, foreignId, (tx) =>
          tx.execute(sql`INSERT INTO employment_field_origins
          (tenant_id, employee_id, business_id, payload_version_id, field_code, origin_kind, actor_user_id)
          VALUES (${writtenTenant}, ${source.employee.id}, ${target.id}, ${before.versions.at(-1)?.id},
            'preset:place', 'retain', ${foreign.session.user.id})`),
        ),
        code,
      );
    }
    const denied = await foreign.session.request('DELETE', `/businesses/${target.id}`, { ifMatch: target.revision });
    expect(denied.status).toBe(404);
    expect(await fieldHistory(db, tenantId, target.id)).toEqual(before);
    expect(await commands(db, tenantId, source.employee.id, 'forward-update')).toEqual(original);
  });
});
