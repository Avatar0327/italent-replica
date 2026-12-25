import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { sql, withTenant, type Db } from '@italent/db';
import { createTestDb, testDbMode } from '@italent/testkit';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import { installRuntimeLog } from '../../apps/api/src/runtime-log.js';

const sample = randomUUID();
const fault = Object.assign(new Error(sample, { cause: new Error(sample) }), {
  query: 'select ' + sample,
  params: [sample],
  code: '23505',
});
const output = vi.fn();
const error = vi.fn();
const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
beforeAll(() => {
  Object.assign(console, { log: output, info: output, warn: error, error });
  installRuntimeLog();
});
afterAll(() => {
  Object.assign(console, original);
});
beforeEach(() => {
  output.mockReset();
  error.mockReset();
});
function lines(sink: typeof error) {
  return sink.mock.calls.map((args) => {
    expect(args).toEqual([expect.any(String)]);
    const line = String(args[0]);
    expect(line).not.toMatch(/[\r\n]/);
    expect(line).not.toContain(sample);
    const { time, ...fields } = JSON.parse(line);
    expect(new Date(time).toISOString()).toBe(time);
    return fields;
  });
}

it('AC-DEP-jia5b B1 并发请求分别沿用传入和自动生成的 TraceID，未知异常仍返回原 500', async () => {
  const id = randomUUID();
  const app = createApp({
    db: {} as Db,
    identity: {
      async resolve(req) {
        await Promise.resolve();
        if (req.headers.has('X-Trace-Id')) throw fault;
        throw new Error(sample);
      },
    },
  });
  const url = '/api/tenant/succession/records';
  const responses = await Promise.all([app.request(url), app.request(url, { headers: { 'X-Trace-Id': id } })]);
  const generated = responses[0].headers.get('X-Trace-Id');
  expect(generated).toBeTruthy();
  expect(generated).not.toBe(id);
  expect(responses[1].headers.get('X-Trace-Id')).toBe(id);
  for (const res of responses) {
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' } });
  }
  expect(lines(error)).toHaveLength(2);
  expect(lines(error)).toEqual(
    expect.arrayContaining([
      { event: 'runtime.error', level: 'error', code: 'INTERNAL_ERROR', requestId: generated },
      { event: 'runtime.error', level: 'error', code: '23505', requestId: id },
    ]),
  );
});

it('AC-DEP-jia5b B2 任务日志合并原字段，拒绝自带时间和请求号', () => {
  const job = { event: 'job.failure', job: 'contracts', tenantId: randomUUID(), code: 'CONFLICT', count: 3 };
  for (const level of ['error', 'alert'])
    console.error(JSON.stringify({ ...job, level, time: sample, requestId: sample }));
  expect(lines(error)).toEqual([
    { ...job, level: 'error' },
    { ...job, level: 'alert' },
  ]);
});

it('AC-DEP-jia5b B3 文字换行转义，多参数一行，异常和普通对象均只取码', () => {
  console.log('第一行\n第二行');
  console.info('启动', '完成');
  console.warn('后台失败', fault);
  console.error({ ...fault, code: sample, stack: sample });
  console.error('ECONNRESET');
  expect(lines(output)).toEqual([
    { level: 'info', message: '第一行\n第二行' },
    { level: 'info', message: '启动' },
  ]);
  expect(lines(error)).toEqual([
    { event: 'runtime.error', level: 'warn', message: '后台失败', code: '23505' },
    { event: 'runtime.error', level: 'error', code: 'INTERNAL_ERROR' },
    { event: 'runtime.error', level: 'error', code: 'ECONNRESET' },
  ]);
});

it('AC-DEP-jia5b B3 已编码为 JSON 的异常也不带出驱动详情，保留原事件与错误码', () => {
  const detail = { message: sample, cause: sample, stack: sample, sql: sample, query: sample, params: [sample] };
  console.error(JSON.stringify({ event: 'job.failure', code: '40001', ...detail, error: detail }));
  expect(lines(error)).toEqual([{ event: 'job.failure', level: 'error', code: '40001' }]);
});

const contact = sample + '@example.com';
const { PostgresError } = createRequire(new URL('../../packages/db/package.json', import.meta.url))('postgres') as {
  PostgresError: new (fields: Record<string, string>) => Error;
};
const duplicate = new PostgresError({
  severity_local: 'ERROR',
  severity: 'ERROR',
  code: '23505',
  message: 'duplicate key value violates unique constraint',
  detail: `Key (contact)=(${contact}) already exists.`,
  schema_name: 'pg_temp',
  table_name: 'contacts',
  constraint_name: 'contacts_contact_key',
  file: 'nbtinsert.c',
  line: '666',
  routine: '_bt_check_unique',
});

function checkDuplicate(err: unknown) {
  expect(JSON.stringify(err)).toContain(contact);
  const code = { code: '23505' };
  const event = { event: 'job.step.failure', job: 'contracts', tenantId: randomUUID() };
  const cases = [
    [err, { event: 'runtime.error', ...code }],
    [JSON.stringify(err), code],
    [JSON.stringify({ ...event, failure: err }), { ...event, failure: code }],
    [JSON.stringify({ ...event, results: [err] }), { ...event, results: [code] }],
    [JSON.stringify([err]), { items: [code] }],
  ] as const;
  for (const [arg, expected] of cases) {
    error.mockClear();
    console.error(arg);
    expect(lines(error)).toEqual([{ level: 'error', ...expected }]);
  }
}

it('AC-DEP-jia5b R1 PostgresError 直接、序列化、嵌套和数组均只留安全字段', () => {
  checkDuplicate(duplicate);
});

it.skipIf(testDbMode() !== 'pg')('AC-DEP-jia5b R1 真实 PG 唯一冲突的五种日志形式均脱敏', async () => {
  const handle = await createTestDb();
  try {
    const err = await withTenant(handle.db, randomUUID(), async (tx) => {
      await tx.execute(sql`CREATE TEMP TABLE contacts (contact text UNIQUE) ON COMMIT DROP`);
      await tx.execute(sql`INSERT INTO contacts VALUES (${contact}), (${contact})`);
    }).catch((e: Error) => e.cause ?? e);
    expect(err).toMatchObject({ name: 'PostgresError', code: '23505' });
    checkDuplicate(err);
  } finally {
    await handle.close();
  }
});

it('AC-DEP-jia5b R1 单独的驱动诊断字段也不能穿过事件或数组', () => {
  for (const key of ['severity', 'detail', 'hint', 'where', 'routine', 'constraint', 'constraint_name']) {
    const item = { [key]: sample, message: sample, code: '23505' };
    console.error(JSON.stringify({ event: 'probe', results: [item] }));
    expect(lines(error)).toEqual([{ level: 'error', event: 'probe', results: [{ code: '23505' }] }]);
    error.mockClear();
  }
});

it('AC-DEP-jia5b R1 诊断值不拼入首条文字，保留结构化参数、裸码和非 JSON 方括号文字', () => {
  console.error('DB step failed: %s', contact, duplicate);
  console.info('[demo] 启动', contact, '多余文字');
  console.warn('23505', '首条文字', contact, JSON.stringify({ job: 'contracts' }));
  expect(lines(error)).toEqual([
    { level: 'error', event: 'runtime.error', code: '23505', message: 'DB step failed: %s' },
    { level: 'warn', event: 'runtime.error', code: '23505', message: '首条文字', job: 'contracts' },
  ]);
  expect(lines(output)).toEqual([{ level: 'info', message: '[demo] 启动' }]);
});

it('AC-DEP-jia5b R1 API 与数据库现有结构化事件逐项保留字段', () => {
  const tenantId = randomUUID();
  const code = 'INTERNAL_ERROR';
  const audit = { outcome: 'business_failed', errorCode: code, storageError: 'UNKNOWN' };
  const events = [
    { event: 'job.step.failure', job: 'contracts', tenantId, code },
    { event: 'job.failure.reset_failed', job: 'contracts', tenantId, code, count: null },
    { event: 'auth-maintenance.step_failed', step: 'sessions', code },
    { type: 'route_policy.unchecked', route: 'GET /probe' },
    { type: 'audit.command_failure.fallback', ...audit },
    { type: 'audit.platform_command_failure.fallback', ...audit },
    { type: 'transaction.after-commit.pending-recovery', code },
    { event: 'survey360.login.migration_skipped', linkId: randomUUID(), now: new Date().toISOString(), error: 'Error' },
    { event: 'survey360.login.tenant_failures', tenantId, failures: 3, windowMinutes: 15 },
    { level: 'warn', message: 'survey360.credential.pending_stale', count: 2 },
    { level: 'warn', message: 'survey360.credential.issue_failing', code },
    ...['employment.exit-import', 'employment.import'].flatMap((prefix) => [
      { type: prefix + '.wake-failed', tenantId, category: 'SYSTEM_ERROR' },
      { type: prefix + '.batch-failed', code: 'SYSTEM_ERROR' },
    ]),
  ];
  for (const event of events) console.error(JSON.stringify(event));
  expect(lines(error)).toEqual(events.map((event) => ({ level: 'error', ...event })));
});

it('AC-DEP-jia5b B4 重装、循环对象、抛错的访问器和出口重入均不影响调用方', () => {
  installRuntimeLog();
  const circular: Record<string, unknown> = { message: sample };
  circular['cause'] = circular;
  console.error(circular);
  console.error({
    get code() {
      console.log(sample);
      throw fault;
    },
  });
  expect(lines(error)).toEqual(Array(2).fill({ event: 'runtime.error', level: 'error', code: 'INTERNAL_ERROR' }));
  error.mockImplementationOnce(() => {
    console.info(sample);
    throw fault;
  });
  expect(() => console.error(fault)).not.toThrow();
  console.log('继续');
  expect(lines(output)).toEqual([{ level: 'info', message: '继续' }]);
});
