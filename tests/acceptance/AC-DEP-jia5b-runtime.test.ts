import { randomUUID } from 'node:crypto';
import type { Db } from '@italent/db';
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
    { level: 'info', message: '启动 完成' },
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
