import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { createJobFailureMonitor } from '../../apps/api/src/job-failure-alert.js';

const a = '11111111-1111-4111-8111-111111111111';
const b = '22222222-2222-4222-8222-222222222222';
const job = 'employment.activation';

function capture(threshold?: string) {
  vi.stubEnv('JOB_FAILURE_ALERT_THRESHOLD', threshold);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const records = () =>
    log.mock.calls.map((args) => {
      expect(args).toEqual([expect.any(String)]);
      return JSON.parse(args[0]);
    });
  return { ...createJobFailureMonitor(), records };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('AC-DEP-jia5a-2 定时任务连续失败告警', () => {
  it('每次失败记 error，第三次加一条 alert，持续失败不重报，成功后重新计数', () => {
    const { failure, success, records } = capture();
    const error = new AppError('SERVICE_UNAVAILABLE', '合成业务值', { employeeId: '不得输出' });
    for (let i = 0; i < 4; i++) failure(job, a, error);
    success(job, a);
    for (let i = 0; i < 3; i++) failure(job, a, error);
    const entry = (count: number, level = 'error') => ({
      event: 'job.failure',
      level,
      job,
      tenantId: a,
      code: 'SERVICE_UNAVAILABLE',
      count,
    });
    const streak = [entry(1), entry(2), entry(3), entry(3, 'alert')];
    expect(records()).toEqual([...streak, entry(4), ...streak]);
  });

  it('按任务和租户独立累计，成功只复位本组，错误码变化不打断连续失败', () => {
    const { failure, success, records } = capture('2');
    failure(job, a, new Error('员工明细'));
    failure(job, b, { code: 'EMPLOYEE_123', details: '合成明细' });
    failure('offer.sync', a, null);
    success(job, a);
    failure(job, a, null);
    failure(job, b, new AppError('CONFLICT', '合成内容'));
    failure('offer.sync', a, null);
    const logs = records();
    expect(logs.map((r) => r.count)).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
    expect(logs[1]).toEqual({
      event: 'job.failure',
      job,
      tenantId: b,
      level: 'error',
      code: 'INTERNAL_ERROR',
      count: 1,
    });
    expect(logs.filter((r) => r.level === 'alert')).toEqual([
      { event: 'job.failure', job, tenantId: b, level: 'alert', code: 'CONFLICT', count: 2 },
      { event: 'job.failure', job: 'offer.sync', tenantId: a, level: 'alert', code: 'INTERNAL_ERROR', count: 2 },
    ]);
  });

  it('阈值为 1 时首次即告警，平台扫描和租户任务互不复位', () => {
    const { failure, success, records } = capture('1');
    failure(job, null, new Error('合成业务值'));
    success(job, a);
    failure(job, null, { code: 'constructor' });
    const row = { event: 'job.failure', job, tenantId: null, code: 'INTERNAL_ERROR' };
    expect(records()).toEqual([
      { ...row, level: 'error', count: 1 },
      { ...row, level: 'alert', count: 1 },
      { ...row, level: 'error', count: 2 },
    ]);
  });

  it.each(['', '0', '-1', '2.5', '2x', '9007199254740992'])('无效阈值 %j 回退到 3', (raw) => {
    const { failure, records } = capture(raw);
    for (let i = 0; i < 3; i++) failure(job, a, null);
    expect(records().map((r) => r.level)).toEqual(['error', 'error', 'error', 'alert']);
  });
});
