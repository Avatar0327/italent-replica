/**
 * F-551（DEC-1031 ③）B52 时点花名册新增返回列：邮箱（email，人员对象）与雇佣关系（employType，任职记录对象）。
 * 筛选参数早已支持，但没有对应的返回列；本批补齐：列沿用各自字段权（无权整列缺席，不是 null），CSV 导出同步。
 */
import './support/exit-gate-enforced.js';
import type { Authorizer } from '@italent/api';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { parseCsv, PERSON_OBJECT, RECORD_OBJECT, rosterWorld, stripBom } from './AC-HA-roster-support.js';

const database = useTestDb();
const ASOF = '2025-07-01';
const allow: Authorizer = () => true;

async function fixture(label: string) {
  const w = await rosterWorld(database().db, label);
  const dept = await w.org('列部门');
  await w.hire('HK0001', '内部员工甲', '2025-01-01', dept, {
    email: 'main1@example.com',
    backupMail: 'backup1@example.com',
  });
  await hireWithType(w, 'HK0002', '实习生乙', '2025-01-01', dept.id, 'intern', 'main2@example.com');
  await w.hire('HK0003', '无邮箱丙', '2025-01-01', dept);
  return { w };
}

/** 带 employType 的入职（w.hire 不带任职字段，这里直接走业务入口）。 */
async function hireWithType(
  w: Awaited<ReturnType<typeof rosterWorld>>,
  code: string,
  name: string,
  date: string,
  departmentId: string,
  employType: string,
  email: string,
) {
  const employee = await w.session.employee(name, code);
  await w.session.business(
    employee.id,
    { kind: 'hire', mode: 'direct', effectiveDate: date, fields: { departmentId, employType } },
    employee.revision,
  );
  await w.patchProfile(employee.id, { email });
  return employee;
}

describe('F-551 B52 新增返回列：邮箱 / 雇佣关系', () => {
  it('有权时：列目录含“邮箱”(email) 与“雇佣关系”(employType)，行里是各自的值；个人邮箱仍是 backupMail', async () => {
    const { w } = await fixture('ha-f551-cols');
    const page = await w.rosterOk(ASOF);
    const labels = new Map(page.columns.map((column) => [column.key, column.label]));
    expect(labels.get('email')).toBe('邮箱');
    expect(labels.get('employType')).toBe('雇佣关系');
    expect(labels.get('backupMail')).toBe('个人邮箱');
    const byCode = (code: string) => page.items.find((item) => item.code === code)!;
    expect(byCode('HK0001')).toMatchObject({ email: 'main1@example.com', employType: 'internal' });
    expect(byCode('HK0001')).toMatchObject({ backupMail: 'backup1@example.com' });
    expect(byCode('HK0002')).toMatchObject({ email: 'main2@example.com', employType: 'intern' });
    expect(byCode('HK0003')).toMatchObject({ email: null, employType: 'internal' });
  });

  it('字段权：无邮箱查看权 → email 整列缺席（列目录与行都没有），雇佣关系仍在；反之亦然', async () => {
    const { w } = await fixture('ha-f551-perm');
    const noEmail = w.restricted(allow, { hidden: { [PERSON_OBJECT]: ['email'] } });
    const a = await w.rosterOk(ASOF, '', noEmail);
    expect(a.columns.map((column) => column.key)).not.toContain('email');
    expect(a.columns.map((column) => column.key)).toContain('employType');
    for (const item of a.items) {
      expect(item).not.toHaveProperty('email');
      expect(item).toHaveProperty('employType');
    }
    expect(JSON.stringify(a.items)).not.toContain('main1@example.com');

    const noEmployType = w.restricted(allow, { hidden: { [RECORD_OBJECT]: ['employType'] } });
    const b = await w.rosterOk(ASOF, '', noEmployType);
    expect(b.columns.map((column) => column.key)).not.toContain('employType');
    expect(b.columns.map((column) => column.key)).toContain('email');
    for (const item of b.items) {
      expect(item).not.toHaveProperty('employType');
      expect(item).toHaveProperty('email');
    }
  });

  it('CSV 同步：表头有“邮箱”“雇佣关系”，雇佣关系写中文；无权的列表头里也缺席；导出列 = 列表列', async () => {
    const { w } = await fixture('ha-f551-csv');
    const lines = parseCsv(stripBom(await (await w.exported(ASOF)).text()));
    const header = lines[0]!;
    const cell = (code: string, label: string) => lines.find((line) => line[1] === code)![header.indexOf(label)];
    expect(header).toContain('邮箱');
    expect(header).toContain('雇佣关系');
    expect(cell('HK0001', '邮箱')).toBe('main1@example.com');
    expect(cell('HK0001', '雇佣关系')).toBe('内部员工');
    expect(cell('HK0002', '雇佣关系')).toBe('实习生');
    expect(cell('HK0003', '邮箱')).toBe('');
    const page = await w.rosterOk(ASOF);
    expect(header).toEqual(page.columns.map((column) => column.label));

    const noEmail = w.restricted(allow, { hidden: { [PERSON_OBJECT]: ['email'] } });
    const restricted = parseCsv(stripBom(await (await w.exported(ASOF, '', noEmail)).text()));
    expect(restricted[0]).not.toContain('邮箱');
    expect(restricted[0]).toContain('雇佣关系');
    expect(restricted.flat()).not.toContain('main1@example.com');
  });

  it('筛选与返回列一致：employType=intern / email 模糊匹配的行，返回列里的值就是筛选依据', async () => {
    const { w } = await fixture('ha-f551-filter');
    const interns = await w.rosterOk(ASOF, 'employType=intern');
    expect(w.codes(interns)).toEqual(['HK0002']);
    expect(interns.items[0]).toMatchObject({ employType: 'intern' });
    const byMail = await w.rosterOk(ASOF, 'email=main1');
    expect(w.codes(byMail)).toEqual(['HK0001']);
    expect(byMail.items[0]).toMatchObject({ email: 'main1@example.com' });
  });
});
