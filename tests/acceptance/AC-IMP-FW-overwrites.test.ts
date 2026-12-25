import { randomUUID } from 'node:crypto';
import {
  auditEvents,
  createPgDb,
  importAuditLinks,
  importRowResults,
  sql,
  withTenant,
  type Db,
  type Tx,
} from '@italent/db';
import { PERSONNEL_OBJECT, SUBSETS, diffAuditFields } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { AppError } from '../../apps/api/src/errors.js';
import { ImportAuthorities } from '../../apps/api/src/modules/employment/import-authority.js';
import { ImportKindRegistry, type ImportKind } from '../../apps/api/src/modules/employment/import-kind.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { batchWorld, fakeKind } from './AC-IMP-FW-S27-support.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const clock = () => new Date('2025-04-01T08:00:00Z');
const profile = PERSONNEL_OBJECT;
const education = SUBSETS.education.objectCode;
const pg = it.skipIf(!process.env.TEST_DATABASE_URL);

async function fixture(kind: ImportKind = 'onboard', db: Db = database().db, eventTimes: readonly Date[] = []) {
  const { ctx, id, peer, other } = await batchWorld(db, kind);
  const { tenantId, userId, kinds } = ctx;
  const rights = { audit: true, full: true, allow: true, code: true, school: true };
  const hidden = new Set<string>();
  const calls = new Map<string, Set<Tx | undefined>>();
  function record(key: string, tx?: Tx) {
    if (!calls.has(key)) calls.set(key, new Set());
    calls.get(key)!.add(tx);
  }
  const hooks: {
    error?: Error;
    revoke?: 'fields' | 'scope';
    map?: 'unknown' | 'unregistered';
  } = {};
  // 仅双连接测试用本批的文件名做合成授权标志，读取走被测路径实际收到的事务。
  async function granted(tx: Tx) {
    const [row] = rowsOf<{ allowed: boolean }>(
      await tx.execute(sql`
      SELECT file_name='test.xlsx' AS allowed FROM exit_import_batches WHERE tenant_id=${tenantId} AND id=${id}`),
    );
    return row!.allowed;
  }
  let settings: { level: string; readonly: string } | undefined;
  // 档案 A 的范围由审计谓词控制，档案 C 还要过逐目标判据。混用快照时会看到 A 却看不到 C。
  const secondary = randomUUID();
  const authorities = new ImportAuthorities();
  for (const object of ['profile', 'education'] as const) {
    authorities.register(object, async (tx, _ctx, purpose) => {
      record('authority', tx);
      return {
        keyDomainAll: false,
        writeKeys: new Set<string>(),
        scopePredicate: async (target) => {
          if (!('id' in target) || target.access !== 'read' || purpose !== 'view') return false;
          if (hooks.revoke === 'scope' && target.id === secondary && !(await granted(tx))) return false;
          return !hidden.has(target.id);
        },
      };
    });
  }
  if (kind !== 'exit')
    kinds.register(
      fakeKind(kind, {
        authorize: async () => rights.allow,
        readObjects: ['profile', 'education'],
        object: () => 'profile',
        canReadTenantResults: async (tx) => {
          record('gate', tx);
          if (database().driver === 'pg') {
            [settings] = rowsOf<{ level: string; readonly: string }>(
              await tx.execute(sql`
                SELECT current_setting('transaction_isolation') AS level,
                       current_setting('transaction_read_only') AS readonly`),
            );
          }
          return rights.full;
        },
        overwriteObject: (type) => {
          if (type === education) {
            if (hooks.map === 'unknown') return undefined;
            return hooks.map === 'unregistered' ? 'hire' : 'education';
          }
          return type === profile ? 'profile' : undefined;
        },
        targetCode: async (tx, _viewer, _type, target) => {
          record('code', tx);
          if (hooks.error) throw hooks.error;
          if (!rights.code || (hooks.revoke === 'fields' && !(await granted(tx)))) return null;
          return 'S-' + target;
        },
      }),
    );
  const authorize: Authorizer = ({ action, userId: actor }) =>
    action !== 'admin.audit_log' || (rights.audit && actor === peer);
  let committed = false;
  async function readGrant(tx?: Tx) {
    return tx ? granted(tx) : withTenant(db, tenantId, granted);
  }
  registerScopeProvider(authorize, {
    authorize: async (request, tx) => {
      record('authorize', tx);
      return authorize(request);
    },
    scope: async (_query, tx) => {
      record('scope', tx);
      const all = (await readGrant(tx)) || hooks.revoke !== 'scope';
      return { ...EMPTY_SCOPE, all, hasDataPermission: all };
    },
    fields: async (_tenant, user, object, tx) => {
      record('fields', tx);
      const allowed = await readGrant(tx);
      if (hooks.revoke && !committed && object === profile) {
        // 准入已过，审计字段已读，覆盖记录尚未查询。在另一连接提交，禁止靠 sleep 猜时序。
        await withTenant(database().db, tenantId, (writer) =>
          writer.execute(sql`
          UPDATE exit_import_batches SET file_name='revoked.xlsx' WHERE tenant_id=${tenantId} AND id=${id}`),
        );
        committed = true;
      }
      const fields = new Set(['name', 'gender']);
      if (rights.school) fields.add('school');
      if (user === userId && (hooks.revoke !== 'fields' || allowed)) fields.add('email');
      return fields;
    },
  });
  function reader(registry = kinds, objects = authorities) {
    const api = tenantApi(db, { imports: { kinds: registry, authorities: objects }, authorize, clock });
    return (suffix = '', user = peer, batch: string = id, tenant = tenantId) =>
      api.request(
        'GET',
        '/api/tenant/imports/batches/' + batch + '/' + (suffix === 'rows' ? suffix : 'overwrites' + suffix),
        { user, tenant },
      );
  }
  const get = reader();
  async function denied(request: Promise<Response>) {
    const response = await request;
    const missing = await get('', peer, randomUUID());
    expect(missing.status).toBe(404);
    const body = await missing.text();
    expect(body).toBe(JSON.stringify({ error: { code: 'NOT_FOUND', message: '导入批次不存在' } }));
    expect(response.status).toBe(404);
    expect(await response.text()).toBe(body);
  }
  const seed = { tenantId, batchId: id, sheet: '人员' };
  const expected = [];
  const events: string[] = [];
  const statuses = ['overwritten', 'succeeded_with_warning', 'succeeded', 'skipped', 'failed'];
  for (const [index, status] of statuses.entries()) {
    const rowNo = index + 1;
    const main = index === 1 ? secondary : randomUUID();
    await withTenant(db, tenantId, (tx) =>
      tx.insert(importRowResults).values({
        ...seed,
        rowNo,
        targetId: main,
        status,
        ...(index === 1 ? { decision: 'overwrite', conflictKind: 'ASSIGNMENT_EXISTS' } : {}),
      }),
    );
    const types = index === 0 ? [profile, education] : [profile];
    for (const [seq, targetType] of types.entries()) {
      const targetId = seq ? randomUUID() : main;
      const before =
        targetType === profile ? { name: '甲', email: 'first@example.com', gender: '不变' } : { school: '合成一校' };
      const after =
        targetType === profile ? { name: '乙', email: 'second@example.com', gender: '不变' } : { school: '合成二校' };
      const auditEventId = randomUUID();
      const occurredAt = eventTimes[events.length] ?? clock();
      events.push(auditEventId);
      await withTenant(db, tenantId, async (tx) => {
        await tx.insert(auditEvents).values({
          id: auditEventId,
          tenantId,
          actorUserId: userId,
          objectType: targetType,
          objectId: targetId,
          scopeEmployeeId: targetId,
          action: 'profile.update',
          occurredAt,
          before,
          after,
          changes: diffAuditFields(before, after),
        });
        await tx.insert(importAuditLinks).values({ ...seed, rowNo, seq, targetType, targetId, auditEventId });
      });
      if (rowNo <= 2)
        expected.push({
          sheet: seed.sheet,
          rowNo,
          targetType,
          targetId,
          targetCode: 'S-' + targetId,
          operatorId: userId,
          operatedAt: occurredAt.toISOString(),
          fields: [
            targetType === profile
              ? { field: 'name', before: '甲', after: '乙' }
              : { field: 'school', before: '合成一校', after: '合成二校' },
          ],
        });
    }
  }
  return {
    get,
    reader,
    denied,
    rights,
    hidden,
    hooks,
    tenantId,
    authorize,
    rows: expected,
    events,
    userId,
    peer,
    other,
    id,
    calls,
    kinds,
    settings: () => settings,
    committed: () => committed,
  };
}

it('AC-IMP-FW V1 S-12 一键整租户审计员只看获准字段，部分范围和 rows 同形拒绝', async () => {
  const x = await fixture('tenant');
  x.rights.code = false;
  const response = await x.get();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(x.rows.map((row) => ({ ...row, targetCode: null })));
  await x.denied(x.get('rows'));
  x.rights.full = false;
  await x.denied(x.get());
  await x.denied(x.get('', x.userId));
});

it('AC-IMP-FW V2 S-11/S-13/T-01/D-03 批次不可达或撤权均与未知 id 同形', async () => {
  const x = await fixture();
  await x.denied(x.get('', x.peer, 'bad'));
  await x.denied(x.get('', x.peer, x.id, x.other));
  await x.denied(x.reader(new ImportKindRegistry())());
  const incomplete = new ImportAuthorities();
  incomplete.register('profile', async () => {
    throw new Error('不应进入投影');
  });
  await x.denied(x.reader(x.kinds, incomplete)());
  x.rights.audit = false;
  await x.denied(x.get());
  x.rights.allow = false;
  await x.denied(x.get('', x.userId));
  const exit = await fixture('exit');
  await exit.denied(exit.get());
  await exit.denied(exit.get('', exit.userId));
});

it('AC-IMP-FW V3 先准入再校验游标和条数', async () => {
  const x = await fixture();
  x.rights.audit = false;
  for (const query of ['?cursor=bad', '?limit=0']) {
    await x.denied(x.get(query));
    await x.denied(x.get(query, x.userId, randomUUID()));
    await x.denied(x.reader(x.kinds, new ImportAuthorities())(query, x.userId));
    const response = await x.get(query, x.userId);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
  }
});

it('AC-IMP-FW V4 D-04/A-04 提交人失去目标后只消失该条', async () => {
  const x = await fixture();
  const before = (await (await x.get('', x.userId)).json()) as unknown[];
  expect(before).toHaveLength(3);
  x.hidden.add(x.rows[2]!.targetId);
  expect(await (await x.get('', x.userId)).json()).toEqual(before.slice(0, 2));
});

it('AC-IMP-FW V5 同行两个目标分别撤权不影响另一条', async () => {
  const x = await fixture();
  for (const i of [0, 1]) {
    x.hidden.clear();
    x.hidden.add(x.rows[i]!.targetId);
    expect.soft(await (await x.get()).json()).toEqual(x.rows.filter((_, index) => index !== i));
  }
});

it('AC-IMP-FW V6 A-05 同行不同 id 的档案与教育均返回，缺映射或未登记的目标单独隐藏', async () => {
  const x = await fixture();
  expect(x.rows[0]!.targetId).not.toBe(x.rows[1]!.targetId);
  expect(await (await x.get()).json()).toEqual(x.rows);
  for (const map of ['unknown', 'unregistered'] as const) {
    x.hooks.map = map;
    expect(await (await x.get()).json()).toEqual([x.rows[0], x.rows[2]]);
  }
});

it('AC-IMP-FW V7 A-06 审计员与提交人所见字段不同，不返回未变字段或裁剪为空的事件', async () => {
  const x = await fixture();
  const own = await (await x.get('', x.userId)).text();
  expect(own).toContain('first@example.com');
  expect(own).not.toContain('不变');
  expect(await (await x.get()).json()).toEqual(x.rows);
  x.rights.school = false;
  expect(await (await x.get()).json()).toEqual([x.rows[0], x.rows[2]]);
});

it('AC-IMP-FW V8 无编码查看权时不丢事件，全文不含编码', async () => {
  const x = await fixture();
  x.rights.code = false;
  const body = await (await x.get()).text();
  for (const row of x.rows) expect(body).not.toContain(row.targetCode);
  expect(JSON.parse(body)).toEqual(x.rows.map((row) => ({ ...row, targetCode: null })));
});

async function singleConnection() {
  const [current] = rowsOf<{ name: string }>(await database().db.execute(sql`SELECT current_database() AS name`));
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = '/' + current!.name;
  return createPgDb(url.toString(), { max: 1 });
}

pg(
  'AC-IMP-FW V9 单连接请求的准入、授权、范围、字段和编码共用一个只读可重复读事务',
  async () => {
    const pool = await singleConnection();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      expect(pool.poolMax).toBe(1);
      const x = await fixture('tenant', pool.db);
      const response = await Promise.race([
        x.get(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error('单连接请求超过 5 秒，检查是否另开连接'));
          }, 5000);
        }),
      ]);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(x.rows);
      const gate = x.calls.get('gate')!;
      expect(gate.size).toBe(1);
      expect(gate.has(undefined)).toBe(false);
      for (const key of ['authorize', 'scope', 'fields', 'authority', 'code']) {
        const calls = x.calls.get(key)!;
        expect(calls.size, key).toBe(1);
        expect([...calls][0] === [...gate][0], key).toBe(true);
      }
      expect(x.settings()).toEqual({ level: 'repeatable read', readonly: 'on' });
    } finally {
      clearTimeout(timer);
      // DbHandle.close 没有时限。直接让 postgres.js 在一秒后收回仍被占用的连接。
      const db = pool.db as Db & { $client: { end(options: { timeout: number }): Promise<void> } };
      const closing = db.$client.end({ timeout: 1 });
      // 保留请求超时的原始诊断，正常路径仍报告清理失败。
      if (timedOut) await Promise.allSettled([closing]);
      else await closing;
    }
  },
  15000,
);

for (const revoke of ['fields', 'scope'] as const) {
  pg('AC-IMP-FW V10 双连接准入后撤权，当前请求快照完整，下一次按新权 ' + revoke, async () => {
    const x = await fixture('tenant');
    const before = await (await x.get('', x.userId)).json();
    expect(before).toHaveLength(3);
    expect(JSON.stringify(before)).toContain('first@example.com');
    x.hooks.revoke = revoke;
    const during = await x.get('', x.userId);
    expect(during.status).toBe(200);
    expect(x.committed()).toBe(true);
    expect.soft(await during.json()).toEqual(before);
    const after = await x.get('', x.userId);
    expect(after.status).toBe(200);
    expect(await after.json()).toEqual(revoke === 'scope' ? [] : x.rows.map((row) => ({ ...row, targetCode: null })));
  });
}

it('AC-IMP-FW V11 首项失权后沿原游标续翻，UUID 大小写等价，批外游标为空页', async () => {
  const x = await fixture();
  const first = await x.get('?limit=1');
  expect(await first.json()).toEqual(x.rows.slice(0, 1));
  const cursor = first.headers.get('X-Next-Cursor')!;
  expect(cursor).toBe(x.events[0]);
  x.hidden.add(x.rows[0]!.targetId);
  for (const anchor of [cursor, cursor.toUpperCase()]) {
    const second = await x.get('?limit=1&cursor=' + anchor);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(x.rows.slice(1, 2));
    const next = second.headers.get('X-Next-Cursor');
    expect(next).toBe(x.events[1]);
    const last = await x.get('?limit=1&cursor=' + next);
    expect(await last.json()).toEqual(x.rows.slice(2));
    expect(last.headers.has('X-Next-Cursor')).toBe(false);
  }
  const foreign = await fixture();
  const empty = await x.get('?cursor=' + foreign.events[0]);
  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual([]);
  expect(empty.headers.has('X-Next-Cursor')).toBe(false);
});

it('AC-IMP-FW V12 处理器业务冲突和普通异常各自保留状态', async () => {
  const x = await fixture();
  x.hooks.error = new AppError('CONFLICT', '合成冲突');
  const conflict = await x.get();
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: { code: 'CONFLICT', message: '合成冲突' } });
  x.hooks.error = new Error('合成异常');
  expect((await x.get()).status).toBe(500);
});

it('AC-IMP-FW V13 覆盖判据与 rows 一致，排除无决定的成功、跳过和失败行', async () => {
  const x = await fixture();
  const { overwrittenCount } = (await (await x.get('rows', x.userId)).json()) as { overwrittenCount: number };
  expect(overwrittenCount).toBe(2);
  const records = (await (await x.get()).json()) as typeof x.rows;
  expect(records).toEqual(x.rows);
  expect(new Set(records.map((row) => row.rowNo)).size).toBe(overwrittenCount);
});

for (const kind of ['onboard', 'tenant'] as const) {
  const callback = kind === 'tenant' ? 'canReadTenantResults' : 'authorize';

  it('AC-IMP-FW V14 ' + callback + ' 准入业务冲突保留 409 和完整错误体', async () => {
    const x = await fixture(kind);
    const error = { code: 'CONFLICT', message: '合成准入冲突', details: { reason: 'TEST_CONFLICT' } };
    vi.spyOn(x.kinds.get(kind), callback).mockRejectedValue(new AppError('CONFLICT', error.message, error.details));
    const response = await x.get('', x.userId);
    expect.soft(response.status).toBe(409);
    expect(await response.json()).toEqual({ error });
  });

  it('AC-IMP-FW V15 ' + callback + ' 先拒绝非本人非审计员，授权与可达性拒绝同形', async () => {
    const x = await fixture(kind);
    const gate = vi.spyOn(x.kinds.get(kind), callback).mockRejectedValue(new AppError('CONFLICT', '合成准入冲突'));
    x.rights.audit = false;
    await x.denied(x.get());
    expect(gate).not.toHaveBeenCalled();
    for (const code of ['FORBIDDEN', 'NOT_FOUND'] as const) {
      gate.mockRejectedValue(new AppError(code, '内部拒绝原因'));
      await x.denied(x.get('', x.userId));
    }
    gate.mockResolvedValue(false);
    await x.denied(x.get('', x.userId));
    expect(gate).toHaveBeenCalledTimes(3);
  });
}

async function retentionFixture() {
  const { db } = database();
  // 固定时钟为 4 月 1 日。上海时间 3 月 1 日零点及其前一毫秒跨过保留边界。
  const x = await fixture('onboard', db, [
    new Date('2025-02-15T12:00:00+08:00'),
    new Date('2025-02-28T23:59:59.999+08:00'),
    new Date('2025-03-01T00:00:00+08:00'),
  ]);
  const api = tenantApi(db, { authorize: x.authorize, clock });
  const detail = (index: number) =>
    api.request('GET', '/api/tenant/audit/data-changes/' + x.events[index], { user: x.peer, tenant: x.tenantId });
  async function shorten() {
    const result = await api.request('PUT', '/api/tenant/settings/audit.retention', {
      user: x.userId,
      tenant: x.tenantId,
      ifMatch: 0,
      body: { value: { queryMonths: 1, retainMonths: 1 } },
    });
    expect(result.status).toBe(200);
    await withTenant(db, x.tenantId, async (tx) => {
      const present = rowsOf(
        await tx.execute(sql`
        SELECT id FROM audit_events WHERE tenant_id=${x.tenantId} AND id=${x.events[0]}`),
      );
      expect(present).toHaveLength(1);
    });
  }
  return { ...x, detail, shorten };
}

it('AC-IMP-FW V16 DEC-198 未清理的过期事件不可见，租户零点与审计详情一致', async () => {
  const x = await retentionFixture();
  expect((await x.detail(0)).status).toBe(200);
  expect(await (await x.get()).json()).toEqual(x.rows);
  await x.shorten();
  expect((await x.detail(0)).status).toBe(404);
  expect((await x.detail(1)).status).toBe(404);
  expect((await x.detail(2)).status).toBe(200);
  expect(await (await x.get('rows', x.userId)).json()).toMatchObject({ overwrittenCount: 2 });
  for (const suffix of ['', '?from=bad&to=bad', '?from=2025-02-01&to=2025-02-28']) {
    const response = await x.get(suffix);
    expect(response.status).toBe(200);
    expect.soft(await response.json()).toEqual(x.rows.slice(2));
  }
});

it('AC-IMP-FW V17 锚点过期仍按批内位置续翻，跳过同样过期的下一项', async () => {
  const x = await retentionFixture();
  const first = await x.get('?limit=1');
  expect(await first.json()).toEqual(x.rows.slice(0, 1));
  const cursor = first.headers.get('X-Next-Cursor');
  expect(cursor).toBe(x.events[0]);
  await x.shorten();
  const next = await x.get('?limit=1&cursor=' + cursor);
  expect(next.status).toBe(200);
  expect.soft(await next.json()).toEqual(x.rows.slice(2));
  expect(next.headers.has('X-Next-Cursor')).toBe(false);
});

for (const kind of ['onboard', 'tenant'] as const) {
  const callback = kind === 'tenant' ? 'canReadTenantResults' : 'authorize';
  it('AC-IMP-FW V19 ' + callback + ' 准入范围超限与未知批次同形', async () => {
    const x = await fixture(kind);
    const gate = vi.spyOn(x.kinds.get(kind), callback).mockRejectedValue(new AppError('PAYLOAD_TOO_LARGE', '范围超限'));
    await x.denied(x.get('', x.userId));
    expect(gate).toHaveBeenCalledTimes(1);
  });
}

it('AC-IMP-FW V20 准入通过后目标投影的 413 保留完整错误体', async () => {
  const x = await fixture();
  const error = { code: 'PAYLOAD_TOO_LARGE', message: '合成投影超限', details: { reason: 'TEST_LIMIT' } };
  x.hooks.error = new AppError('PAYLOAD_TOO_LARGE', error.message, error.details);
  const response = await x.get('', x.userId);
  expect(response.status).toBe(413);
  expect(await response.json()).toEqual({ error });
});
