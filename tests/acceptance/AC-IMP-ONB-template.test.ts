import { readFileSync } from 'node:fs';
import { EMPLOYEE_EDITABLE_FIELDS, SUBSETS, EXIT_IMPORT_BODY_LIMIT, IMPORT_BODY_LIMIT } from '@italent/domain';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { presetFieldsSchema } from '../../apps/api/src/modules/employment/fields.js';
import { onboardTemplate } from '../../apps/api/src/modules/employment/onboard-import.js';
import { ONBOARD_COLUMNS, onboardFileColumns } from '../../packages/domain/src/employment/onboard-import.js';
import { readXlsx, valueAt } from './support/xlsx-read.js';

const employee = 'TenantBase.Employee';
const profile = 'TenantBase.EmployeeInformation';
const record = 'TenantBase.EmploymentRecord';
const education = 'TenantBase.Education';

// 两个 z.strictObject 没有导出，直接读实际声明，遇到展开、计算属性或声明移走时先复核守卫。
function schemaKeys(file: string, marker: string) {
  const source = readFileSync('apps/api/src/modules/employment/' + file, 'utf8');
  const start = source.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const at = source.indexOf('z.strictObject(', start);
  let keys: string[] | undefined;
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.getStart() === at) {
      const object = node.arguments[0]!;
      if (!ts.isObjectLiteralExpression(object)) throw new Error(marker);
      keys = object.properties.map((prop) => {
        if (!prop.name || !ts.isIdentifier(prop.name)) throw new Error(marker);
        return prop.name.text;
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  expect(keys).toBeDefined();
  return keys!;
}

const excluded = {
  preset: [
    'gradeId',
    'dottedManagerId',
    'sequenceId',
    'professionalLineId',
    'employmentSource',
    'workYearCompanyBefore',
    'employmentForm',
    'dimension1',
    'dimension2',
    'dimension3',
    'dimension4',
    'dimension5',
    'jobNumber',
    'isKeyPerson',
    'isDepartmentHead',
    'isStoreManager',
    'addedSubordinateIds',
  ],
  business: ['kind', 'mode', 'formId', 'lastWorkDate', 'customFields'],
  profile: [
    'dailyWageStandard',
    'engName',
    'lastname',
    'firstname',
    'nationality',
    'marryCategory',
    'idPhoto',
    'idType',
    'idStartDate',
    'idEndDate',
    'idLongTerm',
    'idIssuer',
    'idFront',
    'idBack',
    'workEmail',
    'officePhone',
    'homePhone',
    'contactAddress',
    'householdCategory',
    'emergencyContact',
    'emergencyPhone',
    'emergencyRelationship',
    'isRehire',
    'rehireType',
    'confirmRehireUserId',
    'expectedRetirementDate',
    'allowToLoginIn',
    'namePinyin',
    'pinyinInitials',
    'lastNamePinyin',
    'firstNamePinyin',
    'expectedRetirementConfirmed',
    'identityType',
    'earliestRetirementDate',
    'latestRetirementDate',
    'flexibleRangeConfirmed',
  ],
  education: [
    'educationLevel',
    'degree',
    'schoolType',
    'majorCategory',
    'majorDescription',
    'mainCourses',
    'startDate',
    'endDate',
    'learningForm',
    'schoolingLength',
    'graduationType',
    'trainingMode',
    'isFirstEducation',
    'isHighestEducation',
    'isHighestDegree',
    'isMainMajor',
    'educationCertificate',
    'educationCertificateNumber',
    'degreeCertificate',
    'degreeCertificateNumber',
    'degreeCountry',
    'gpa',
    'classRank',
    'majorRank',
    'attachmentId',
  ],
};

function check(schema: string[], included: string[], omitted: string[] = []) {
  expect([...included, ...omitted].sort()).toEqual([...schema].sort());
}

it('AC-IMP-ONB DEC-1553 V1 M-03a 新建、档案、任职和教育逐一双向核对', () => {
  const fields = (object: string) => ONBOARD_COLUMNS.filter((c) => c.object === object).map((c) => c.field!);
  const master = ONBOARD_COLUMNS.filter((c) => c.object === employee && c.key !== 'sourceCode').map((c) => c.field!);
  if (ONBOARD_COLUMNS.some((c) => c.key === 'email')) master.push('loginEmail');
  check(schemaKeys('routes.ts', "router.post('/employees',"), master);
  const editable = EMPLOYEE_EDITABLE_FIELDS.filter((f) => !f.system).map((f) => f.code);
  check(editable, [...fields(profile), ...master.filter((f) => f === 'name')], excluded.profile);
  const business = schemaKeys('fields.ts', 'const businessSchema =');
  check(business, ['fields', ...fields(record).filter((f) => f === 'effectiveDate')], excluded.business);
  check(
    Object.keys(presetFieldsSchema.shape),
    fields(record).filter((f) => f !== 'effectiveDate'),
    excluded.preset,
  );
  check(
    SUBSETS.education.fields.map((f) => f.code),
    fields(education),
    excluded.education,
  );
  expect(() => check([...editable, 'fakeField'], editable)).toThrow();
  expect(() => check(editable, editable, ['obsolete'])).toThrow();
});

const titles = [
  '导入结果',
  '*原系统人员编码',
  '*工号',
  '*姓名',
  '*电子邮件',
  '*部门编码',
  '*入职日期',
  '职位编码',
  '职务编码',
  '职级编码',
  '参加工作日期',
  '工作地点',
  '工作地省份编码',
  '身份证号',
  '手机号码',
  '个人邮箱',
  '性别',
  '出生日期',
  '民族',
  '政治面貌',
  '户籍所在地',
  '籍贯',
  '籍贯省份编码',
  '毕业学校',
  '专业',
  '员工类型',
  '用工关系',
  '直接上级工号',
  '备注',
];
const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'AA', 'AB', 'AC'];

it('AC-IMP-ONB DEC-1553 V2 模板实际读回，两页签、表头、样式、逐列说明和 DEC-1546', () => {
  expect(IMPORT_BODY_LIMIT).toBe(1024 * 1024);
  expect(EXIT_IMPORT_BODY_LIMIT).toBe(IMPORT_BODY_LIMIT);
  const book = readXlsx(onboardTemplate());
  expect(book.sheetNames).toEqual(['人员', '填写说明']);
  expect(book.cells.size).toBe(29);
  expect(letters.map((l) => valueAt(book, l + '1'))).toEqual(titles);
  expect(ONBOARD_COLUMNS.map((c) => c.required)).toEqual(titles.map((t) => t.startsWith('*')));
  const xml = (name: string) => book.entries.get(name);
  expect(xml('xl/worksheets/sheet1.xml')).toContain('<col min="2" max="29" style="1"/>');
  expect(xml('xl/styles.xml')).toContain('numFmtId="49"');
  expect(xml('xl/_rels/workbook.xml.rels')).toContain('Target="styles.xml"');
  expect(xml('[Content_Types].xml')).toContain('/xl/styles.xml');
  const notes = xml('xl/worksheets/sheet2.xml')!;
  expect(notes).not.toContain('<cols>');
  for (const [i, title] of titles.entries()) {
    expect(notes).toContain('>' + title + '</t>');
    expect(notes).toMatch(new RegExp('<c r="B' + (i + 1) + '"[^>]*><is><t[^>]*>[^<]+</t>'));
  }
  expect(notes).toContain(
    '直接上级、部门、职位、职务的入职日或启用日晚于本人入职日的，预检会报错；上级可先留空，导入后再补',
  );
});

it('AC-IMP-ONB DEC-1553 V4 下载按列定义逐一绑定对象和字段，未知页签默认空', () => {
  const columns = onboardFileColumns('人员');
  expect(columns).toBe(ONBOARD_COLUMNS);
  expect(columns.map((c) => [c.letter, c.title])).toEqual(letters.map((l, i) => [l, titles[i]]));
  expect(columns.map((c) => [c.object, c.field])).toEqual([
    [null, null],
    [employee, 'code'],
    [employee, 'code'],
    [employee, 'name'],
    [profile, 'email'],
    [record, 'departmentId'],
    [record, 'effectiveDate'],
    [record, 'positionId'],
    [record, 'postId'],
    [record, 'levelId'],
    [profile, 'workDate'],
    [record, 'place'],
    [record, 'placeRegionCode'],
    [profile, 'idNumber'],
    [profile, 'mobilePhone'],
    [profile, 'backupMail'],
    [profile, 'gender'],
    [profile, 'birthday'],
    [profile, 'nation'],
    [profile, 'politicalStatus'],
    [profile, 'householdAddress'],
    [profile, 'registAddress'],
    [profile, 'nativeRegionCode'],
    [education, 'school'],
    [education, 'major'],
    [record, 'employType'],
    [record, 'employmentType'],
    [record, 'directManagerId'],
    [record, 'remarks'],
  ]);
  expect(onboardFileColumns('未知')).toEqual([]);
});
