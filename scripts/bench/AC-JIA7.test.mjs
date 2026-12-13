import assert from 'node:assert/strict';
import test from 'node:test';
import { summarize } from './stats.mjs';
import { staffPath, checkPage, checkTree, withDatabase } from './support.mjs';

test('甲-7 按最近秩统计耗时，保留每轮 SQL 数的范围', () => {
  const samples = Array.from({ length: 20 }, (_, i) => ({ ms: 20 - i, queries: 30 + i }));
  assert.deepEqual(summarize(samples), { n: 20, p50: 10, p95: 19, max: 20, sql: [30, 49] });
  assert.deepEqual(summarize(samples.slice(-3)), { n: 3, p50: 2, p95: 3, max: 3, sql: [47, 49] });
});

test('甲-7 空样本、计时无效或漏计 SQL 不出基准', () => {
  assert.throws(() => summarize([]));
  assert.throws(() => summarize([{ ms: NaN, queries: 1 }]));
  assert.throws(() => summarize([{ ms: 1, queries: 0 }]));
});

test('甲-7 员工信息页按默认 15 人翻页，姓名参数仅筛选时发送', () => {
  assert.equal(staffPath(100, ''), 'personnel/employees?page=100&pageSize=15');
  assert.equal(staffPath(1, 'A&B'), 'personnel/employees?page=1&pageSize=15&employeeName=A%26B');
});

test('甲-7 拒绝第 100 页回显首页 ID 和总数正确的空树', () => {
  const ids = Array.from({ length: 1500 }, (_, i) => String(i));
  const items = ids.slice(0, 15).map((id) => ({ id }));
  checkPage({ page: 1, items }, 1, ids);
  assert.throws(() => checkPage({ page: 100, items }, 100, ids), assert.AssertionError);
  assert.throws(() => checkTree({ roots: [], total: 300 }, ids.slice(0, 300)), assert.AssertionError);
});

test('甲-7 迁移失败后关闭工作连接并删库，删库也失败时仍关闭管理连接', async () => {
  for (const failDrop of [false, true]) {
    const events = [];
    const client = (parts) => {
      if (typeof parts === 'string') return parts;
      events.push(parts[0].split(' ')[0]);
      if (failDrop && parts[0].startsWith('DROP')) throw Error('删库失败');
    };
    const admin = { db: { $client: client }, close: () => events.push('管理关闭') };
    const handle = { migrate: () => Promise.reject(Error('迁移失败')), close: () => events.push('工作关闭') };
    const connect = () => (events.length ? handle : admin);
    await assert.rejects(withDatabase('postgres://localhost/db', connect, assert.fail), failDrop ? /删库/ : /迁移/);
    assert.deepEqual(events, ['CREATE', '工作关闭', 'DROP', '管理关闭']);
  }
});
