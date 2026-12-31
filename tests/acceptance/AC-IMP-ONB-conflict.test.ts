import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { onboardConflict } from '../../apps/api/src/modules/employment/onboard-conflict.js';
import { precheckWorld, row, trace } from './AC-IMP-ONB-precheck-support.js';

const database = useTestDb();
const cells = {
  ...{ B: 'legacy-7', C: 'plain', D: '文件新名', E: 'file@example.com', N: '11010519491231002X' },
  ...{ O: '13800000000', P: 'home@example.com', X: '合成学校' },
};
const overwritten = ['backupMail', 'email', 'idNumber', 'idType', 'mobilePhone', 'name'];

async function world() {
  const x = await precheckWorld(database().db);
  await x.allExcept();
  const id = await x.employee('PLAIN', await x.department('合成所属部', 'ORG'));
  const { batchId } = await x.precheck([row(2, cells), row(3)]);
  async function list() {
    const response = await x.send('GET', batchId, 'rows?conflictKind=PERSON_EXISTS');
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return { text, items: (JSON.parse(text) as { items: Record<string, unknown>[] }).items };
  }
  const direct = async (overrides: object = {}) => {
    const { rows } = await x.facts(batchId);
    return x.run((tx) => onboardConflict(tx, x.ctx, { ...rows[0]!, ...overrides }));
  };
  return { ...x, id, batchId, list, direct };
}
const summary = { code: 'PLAIN', name: '库内PLAIN', status: 'employed', departmentName: '合成所属部' };
const key = { code: 'plain', sourceCode: 'legacy-7' };
const hidden = { key: {}, summary: {}, overwriteFields: [] };

it('AC-IMP-ONB 4b2 C10 冲突行给出键、四项摘要和将被覆盖的字段名，不给字段值', async () => {
  const x = await world();
  const { text, items } = await x.list();
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ rowNo: 2, conflictKind: 'PERSON_EXISTS', decision: null, targetId: x.id });
  expect(items[0]!.key).toStrictEqual(key);
  expect(items[0]!.summary).toStrictEqual(summary);
  expect(items[0]!.overwriteFields).toStrictEqual(overwritten);
  for (const value of [cells.D, cells.E, cells.N, cells.O, cells.P, cells.X]) expect(text).not.toContain(value);
});

it('AC-IMP-ONB 4b2 DEC-1617 原系统编码首尾空白留在原始行，行结果和冲突清单给去空白后的引用键', async () => {
  const x = await world();
  const B = '  legacy-8  ';
  const { batchId } = await x.precheck([row(2, { ...cells, B })]);
  const { chunks, rows } = await x.facts(batchId);
  expect(chunks[0]!.rows).toMatchObject([{ rowNo: 2, values: { B } }]);
  expect(rows.map((r) => r.sourceCode)).toEqual(['legacy-8']);
  const response = await x.send('GET', batchId, 'rows?conflictKind=PERSON_EXISTS');
  const { items } = (await response.json()) as { items: { key: object }[] };
  expect(items.map((item) => item.key)).toStrictEqual([{ code: 'plain', sourceCode: 'legacy-8' }]);
});

it('AC-IMP-ONB 4b2 C10 看不到工号，工号和原系统人员编码都不返回', async () => {
  const x = await world();
  await x.revoke('employee', 'code');
  const { text, items } = await x.list();
  expect(items[0]!.key).toStrictEqual({});
  const { code: _code, ...rest } = summary;
  expect(items[0]!.summary).toStrictEqual(rest);
  // 合成姓名里带着工号字样，先去掉姓名再查全文。
  const others = text.replaceAll(summary.name, '');
  for (const value of ['PLAIN', 'plain', 'legacy-7', '"code"', '"sourceCode"']) expect(others).not.toContain(value);
});

it('AC-IMP-ONB 4b2 C10 看不到姓名、邮箱、部门、在职状态时各自连键一起消失', async () => {
  const x = await world();
  await x.revoke('employee', 'name');
  let found = await x.list();
  expect(found.text).not.toContain(summary.name);
  expect(found.items[0]!.summary).not.toHaveProperty('name');
  expect(found.items[0]!.overwriteFields).toStrictEqual(overwritten.filter((f) => f !== 'name'));
  await x.revoke('profile', 'email');
  found = await x.list();
  expect(found.text).not.toContain('"email"');
  expect(found.items[0]!.overwriteFields).toStrictEqual(overwritten.filter((f) => f !== 'name' && f !== 'email'));
  await x.revoke('hire', 'departmentId');
  found = await x.list();
  expect(found.text).not.toContain(summary.departmentName);
  expect(found.items[0]!.summary).toStrictEqual({ code: 'PLAIN', status: 'employed' });
  await x.revoke('employee', 'status');
  expect((await x.list()).items[0]!.summary).toStrictEqual({ code: 'PLAIN' });
});

it('AC-IMP-ONB 4b2 C10 有工号查看权而没有部门时给空值，与被裁剪分得开', async () => {
  const x = await precheckWorld(database().db);
  await x.allExcept();
  await x.department(undefined, 'ORG');
  const id = await x.employee('IDLE');
  const { batchId } = await x.precheck([row(2, { C: 'IDLE' })]);
  const { rows } = await x.facts(batchId);
  const read = () => x.run((tx) => onboardConflict(tx, x.ctx, rows[0]!));
  expect(rows[0]!.targetId).toBe(id);
  const idle = { code: 'IDLE', name: '库内IDLE', status: 'pending' };
  expect((await read()).summary).toStrictEqual({ ...idle, departmentName: null });
  await x.revoke('hire', 'departmentId');
  expect((await read()).summary).toStrictEqual(idle);
});

it('AC-IMP-ONB 4b2 C10 权限收回、目标不存在或不可见时不留任何目标信息', async () => {
  const x = await world();
  expect(await x.direct()).toStrictEqual({ key, summary, overwriteFields: overwritten });
  expect(await x.direct({ targetId: randomUUID() })).toStrictEqual(hidden);
  expect(await x.direct({ targetId: null })).toStrictEqual(hidden);
  const other = await world();
  expect(await x.direct({ targetId: other.id })).toStrictEqual(hidden);
  await x.allExcept('employee');
  expect(await x.direct()).toStrictEqual(hidden);
  await x.allExcept();
  expect(await x.direct()).toStrictEqual({ key, summary, overwriteFields: overwritten });
  await x.revoke('profile');
  expect(await x.direct()).toStrictEqual({ key, summary, overwriteFields: ['name'] });
  await x.revoke('employee');
  expect(await x.direct()).toStrictEqual(hidden);
  const { text } = await x.list();
  for (const value of ['PLAIN', 'plain', 'legacy-7', x.id, summary.departmentName]) expect(text).not.toContain(value);
});

it('AC-IMP-ONB 4b2 C10 四个字段都看不到时与目标不存在同形', async () => {
  const x = await world();
  for (const field of ['code', 'name', 'status']) await x.revoke('employee', field);
  await x.revoke('hire', 'departmentId');
  for (const field of overwritten.filter((f) => f !== 'name')) await x.revoke('profile', field);
  expect(await x.direct()).toStrictEqual(hidden);
});

it('AC-IMP-ONB 4b2 C10 一次事务里权限和原始行只取一份，逐行只查目标', async () => {
  const x = await precheckWorld(database().db);
  await x.allExcept();
  const org = await x.department(undefined, 'ORG');
  const people = ['P1', 'P2', 'P3'];
  for (const code of people) await x.employee(code, org);
  const { batchId } = await x.precheck(people.map((C, i) => row(i + 2, { C })));
  const { rows } = await x.facts(batchId);
  const read = (n: number) =>
    trace(x.db, () =>
      x.run(async (tx) => {
        for (const fact of rows.slice(0, n))
          expect((await onboardConflict(tx, x.ctx, fact)).key).toHaveProperty('code');
      }),
    );
  const [two, three] = [await read(2), await read(3)];
  const count = (statements: string[], table: string) => statements.filter((s) => s.includes(table)).length;
  expect(count(two, 'permission_grants')).toBeGreaterThan(0);
  expect(count(three, 'permission_grants')).toBe(count(two, 'permission_grants'));
  expect([count(two, 'import_sheet_chunks'), count(three, 'import_sheet_chunks')]).toEqual([1, 1]);
  // 多一行只多查目标人员、任职和部门名称。
  expect(three.length - two.length).toBe(3);
  // 收回权限后，下一个事务立即按新权限裁剪。
  await x.revoke('employee', 'code');
  expect((await x.run((tx) => onboardConflict(tx, x.ctx, rows[0]!))).key).toStrictEqual({});
});
