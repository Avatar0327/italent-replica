// F-329（DEC-705）：员工档案三类编辑入口。接口全是合成桩，回执形态按后端：
// 人员 PATCH 回整份人员 DTO（revision + 1）；子集 POST / PATCH / DELETE 回整行，按查看权裁剪（personnel/http.ts
// write → trim）：deleted 不在可查看字段里，删除回执不带它（第 2 轮 P2-4）；
// 任职 PATCH /records/:id 回任职业务 DTO（id 为记录 id、revision + 1）。
import type { Page } from '@playwright/test';
import { actionButton } from './action-button.js';
import { capture, item, named, save, type Write } from './contracts-fixtures.js';
import { test, expect, user, employee } from './fixtures.js';

const recordId = '60000000-0000-4000-8000-000000000001';
const educationId = '60000000-0000-4000-8000-000000000002';
const personFields = [
  'id',
  'name',
  'email',
  'workDate',
  'idType',
  'idNumber',
  'birthday',
  'gender',
  'mobilePhone',
  'code',
  'entryDate',
  'employeeStatus',
  'expectedRetirementDate',
  'expectedRetirementConfirmed',
  'dailyWageStandard',
];
const educationFields = ['id', 'school', 'major', 'startDate', 'endDate', 'isHighestEducation'];
const recordFields = ['id', 'revision', 'status', 'kind', 'effectiveDate', 'stopDate', 'isCurrent', 'place', 'remarks'];
const permissions: Record<string, unknown> = {
  'TenantBase.EmployeeInformation': {
    dataOperations: { view: true, update: true },
    viewableFields: personFields,
    // 授了日工资标准的编辑权，表单也不出现（DEC-705）
    editableFields: personFields.filter((name) => !['id', 'code', 'entryDate', 'employeeStatus'].includes(name)),
    buttons: [{ buttonCode: 'update', level: 'detail' }],
  },
  'TenantBase.Education': {
    dataOperations: { view: true, create: true, update: true, delete: true },
    viewableFields: educationFields,
    editableFields: educationFields.slice(1),
    buttons: [
      { buttonCode: 'create', level: 'list' },
      { buttonCode: 'update', level: 'detail' },
      { buttonCode: 'delete', level: 'detail' },
    ],
  },
  'TenantBase.EmploymentRecord': {
    dataOperations: { view: true, update: true },
    viewableFields: recordFields,
    editableFields: ['place', 'remarks'],
    buttons: [{ buttonCode: 'Employment.Edit', level: 'detail' }],
  },
};
type Reply = { status: number; json: unknown } | 'abort';
type Route = Parameters<Parameters<Page['route']>[1]>[0];
const stale = { status: 409, json: { error: { code: 'REVISION_CONFLICT', message: '版本冲突' } } };

function seed() {
  const person = {
    id: employee,
    name: '合成林晓',
    email: 'lin@example.com',
    code: 'DEMO-001',
    gender: '女',
    entryDate: '2024-01-01',
    employeeStatus: 3,
    mobilePhone: null as string | null,
    dailyWageStandard: '300.00',
    revision: 1,
  };
  const education = [{ id: educationId, school: '合成示例大学', major: '合成专业', revision: 1 }];
  const record = {
    id: recordId,
    employeeId: employee,
    revision: 3,
    status: 'effective',
    kind: 'hire',
    effectiveDate: '2024-01-01',
    stopDate: '9999-12-31',
    isCurrent: true,
    fields: { place: '合成城市', remarks: null as string | null },
  };
  return { person, education, record, writes: [] as Write[], next: [] as Reply[] };
}
type Server = ReturnType<typeof seed>;

/** 记下写请求；排队的应答（409 / 断连）优先，否则按服务端状态应答。 */
function answer(server: Server, route: Route, fallback: (write: Write) => Reply) {
  capture(server.writes, route.request());
  const result = server.next.shift() ?? fallback(server.writes.at(-1)!);
  return result === 'abort' ? route.abort('connectionreset') : route.fulfill(result);
}

async function personRoutes(page: Page, server: Server) {
  const { person } = server;
  await page.route('**/personnel/employees?*', (route) =>
    route.fulfill({
      json: { items: [{ id: employee, name: person.name, code: person.code }], hasDataPermission: true },
    }),
  );
  await page.route(`**/personnel/employees/${employee}`, (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { ...person } });
    return answer(server, route, (write) => {
      if (write.revision !== String(person.revision)) return stale;
      Object.assign(person, write.body, { revision: person.revision + 1 });
      return { status: 200, json: { ...person } };
    });
  });
}

function subsetWrite(server: Server, method: string, id: string | undefined, write: Write): Reply {
  const { education } = server;
  if (method === 'POST') {
    const row = { id: '60000000-0000-4000-8000-000000000003', ...(write.body as object), revision: 1 };
    education.push(row as (typeof education)[number]);
    return { status: 201, json: row };
  }
  const index = education.findIndex((entry) => entry.id === id);
  const row = education[index]!;
  if (write.revision !== String(row.revision)) return stale;
  const next = { ...row, ...(write.body as object), revision: row.revision + 1 };
  if (method === 'DELETE') {
    education.splice(index, 1);
    return { status: 200, json: next };
  }
  education[index] = next;
  return { status: 200, json: next };
}

async function subsetRoutes(page: Page, server: Server) {
  await page.route(`**/personnel/employees/${employee}/subsets/**`, (route) => {
    const request = route.request();
    const [kind, id] = new URL(request.url()).pathname.split('/subsets/')[1]!.split('/');
    const rows = kind === 'education' ? server.education : [];
    if (request.method() !== 'GET')
      return answer(server, route, (write) => subsetWrite(server, request.method(), id, write));
    if (!id) return route.fulfill({ json: { items: rows.map((row) => ({ ...row })) } });
    const row = rows.find((entry) => entry.id === id);
    return row ? route.fulfill({ json: { ...row } }) : route.fulfill({ status: 404, json: { error: {} } });
  });
}

async function recordRoutes(page: Page, server: Server) {
  const { record } = server;
  await page.route('**/employment/employees/*/records?*', (route) =>
    route.fulfill({ json: { items: [structuredClone(record)] } }),
  );
  await page.route(`**/employment/records/${recordId}`, (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: structuredClone(record) });
    return answer(server, route, (write) => {
      if (write.revision !== String(record.revision)) return stale;
      Object.assign(record.fields, (write.body as { fields: object }).fields);
      record.revision += 1;
      return { status: 200, json: structuredClone(record) };
    });
  });
}

async function setup(page: Page, grants = permissions) {
  const server = seed();
  await page.route('**/permission/me/objects/*', (route) => {
    const code = decodeURIComponent(route.request().url().split('/').at(-1)!);
    const granted = grants[code];
    return granted ? route.fulfill({ json: { objectCode: code, ...granted } }) : route.fallback();
  });
  await personRoutes(page, server);
  await subsetRoutes(page, server);
  await recordRoutes(page, server);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/staff');
  await page.getByLabel('切换演示身份').selectOption(user);
  await expect(page.getByRole('button', { name: '合成林晓', exact: true })).toBeVisible();
  return server;
}
const personPath = `/api/tenant/personnel/employees/${employee}`;
const drawer = (page: Page) => page.getByRole('dialog', { name: '编辑人员', exact: true });
const brief = (writes: Write[]) => writes.map(({ method, path, revision, body }) => [method, path, revision, body]);

test('AC-HA-F605-05 档案省份：字典失败后重试、按编码搜索、保存回读及显式清空', async ({ page }) => {
  const field = 'nativeRegionCode';
  const profile = permissions['TenantBase.EmployeeInformation'] as {
    editableFields: string[];
    viewableFields: string[];
  };
  let unavailable = true;
  await page.route('**/insurance/regions*', (route) => {
    return unavailable
      ? route.fulfill({ status: 503, json: { error: { code: 'SERVICE_UNAVAILABLE' } } })
      : route.fulfill({
          json: { items: [{ code: '440000', parentCode: null, level: 1, name: '广东省' }] },
        });
  });
  const server = await setup(page, {
    ...permissions,
    'TenantBase.EmployeeInformation': {
      ...profile,
      editableFields: [...profile.editableFields, field],
      viewableFields: [...profile.viewableFields, 'registAddress', field],
    },
  });
  Object.assign(server.person, { registAddress: '合成籍贯', [field]: null });
  await page
    .getByRole('row', { name: /合成林晓/ })
    .getByRole('button', named('编辑人员'))
    .click();
  await expect(drawer(page).getByText('籍贯省份', { exact: true })).toHaveCount(0);
  await drawer(page).getByRole('button', named('取消')).click();
  await page.getByRole('button', { name: '合成林晓', exact: true }).click();
  const basic = page.getByRole('region', { name: '员工信息', exact: true });
  await expect(basic.getByText('合成籍贯', { exact: true })).toBeVisible();
  const edit = basic.getByRole('button', named('编辑籍贯省份'));
  await edit.click();
  const form = page.getByRole('dialog', { name: '编辑籍贯省份', exact: true });
  const province = item(form, '籍贯省份');
  const select = province.getByRole('combobox');
  await expect(province.getByRole('alert')).toContainText('省份字典读取失败');
  await expect(select).toBeDisabled();
  expect(server.writes).toHaveLength(0);
  unavailable = false;
  await province.getByRole('button', named('重试')).click();
  await select.fill('440000');
  await page.getByRole('option', { name: '广东省', exact: true }).click();
  await form.getByRole('button', save).click();
  await expect(form).toHaveCount(0);
  await expect(basic.getByRole('cell', { name: '籍贯省份 广东省 编辑籍贯省份', exact: true })).toBeVisible();
  await edit.click();
  await expect(province).toContainText('广东省');
  await province.locator('.ant-select').hover();
  await province.locator('.ant-select-clear').click();
  await form.getByRole('button', save).click();
  await expect(form).toHaveCount(0);
  expect(brief(server.writes)).toEqual([
    ['PATCH', personPath, '1', { [field]: '440000' }],
    ['PATCH', personPath, '2', { [field]: null }],
  ]);
  await edit.click();
  await select.fill('440000');
  await page.getByRole('option', { name: '广东省', exact: true }).click();
  server.next.push('abort');
  await form.getByRole('button', save).click();
  await expect(form.getByText('结果待确认', { exact: false })).toBeVisible();
  await form.getByRole('button', named('取消')).click();
  await page.getByRole('dialog', { name: '员工档案', exact: true }).getByRole('button', named('编辑人员')).click();
  await expect(drawer(page).getByRole('button', save)).toBeDisabled();
  expect(brief(server.writes).slice(2)).toEqual([['PATCH', personPath, '3', { [field]: '440000' }]]);
});

test('AC-HA-F605-05 任职省份：读取字典全名，保存断线后仍锁定原任职且不重提', async ({ page }) => {
  const field = 'placeRegionCode';
  const employment = permissions['TenantBase.EmploymentRecord'] as {
    editableFields: string[];
    viewableFields: string[];
  };
  await page.route('**/insurance/regions*', (route) =>
    route.fulfill({
      json: {
        items: [
          { code: '110000', parentCode: null, level: 1, name: '北京市' },
          { code: '440000', parentCode: null, level: 1, name: '广东省' },
        ],
      },
    }),
  );
  const server = await setup(page, {
    ...permissions,
    'TenantBase.EmploymentRecord': {
      ...employment,
      editableFields: [...employment.editableFields, field],
      viewableFields: [...employment.viewableFields, field],
    },
  });
  Object.assign(server.record.fields, { [field]: '110000' });
  await page.getByRole('button', { name: '合成林晓', exact: true }).click();
  await page.getByRole('tab', { name: '任职记录', exact: true }).click();
  await expect(page.locator('.staff-record').getByText('北京市', { exact: true })).toBeVisible();
  const edit = page.getByRole('button', named('编辑任职'));
  const form = page.getByRole('dialog', { name: '编辑任职', exact: true });
  await edit.click();
  await item(form, '工作地省份').getByRole('combobox').fill('广东');
  await page.getByRole('option', { name: '广东省', exact: true }).click();
  server.next.push('abort');
  await form.getByRole('button', save).click();
  await expect(form.getByText('结果待确认', { exact: false })).toBeVisible();
  await form.getByRole('button', named('取消')).click();
  await edit.click();
  await expect(form.getByRole('button', save)).toBeDisabled();
  expect(brief(server.writes)).toEqual([
    ['PATCH', `/api/tenant/employment/records/${recordId}`, '3', { fields: { [field]: '440000' } }],
  ]);
  expect(server.record.fields).toHaveProperty(field, '110000');
});

test('AC-FE-F329-01 列表行与抬头「编辑人员」：两节整表、只提交改动字段，日工资标准不出现', async ({ page }) => {
  const server = await setup(page);
  await page
    .getByRole('row', { name: /合成林晓/ })
    .getByRole('button', named('编辑人员'))
    .click();
  const form = drawer(page);
  await expect(form.getByText('员工信息', { exact: true })).toBeVisible();
  await expect(form.getByText('任职信息', { exact: true })).toBeVisible();
  await expect(form).not.toContainText('日工资标准');
  // 工号、入职日期不是人员对象可写字段：只读显示
  await expect(item(form, '工号')).toContainText('DEMO-001');
  await expect(item(form, '工号').getByRole('textbox')).toHaveCount(0);
  await item(form, '手机号码').getByRole('textbox').fill('00000000000');
  await form.getByRole('button', save).click();
  await expect(form).toHaveCount(0);

  await page.getByRole('button', { name: '合成林晓', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '员工档案', exact: true });
  await expect(detail.getByRole('tab', { name: '人员信息', exact: true })).toBeVisible();
  await expect(detail).not.toContainText('日工资标准');
  await expect(detail).not.toContainText('300.00');
  await detail.getByRole('button', named('编辑人员')).click();
  await expect(item(drawer(page), '手机号码').getByRole('textbox')).toHaveValue('00000000000');
  await item(drawer(page), '员工姓名').getByRole('textbox').fill('合成林晓改');
  await drawer(page).getByRole('button', save).click();
  await expect(drawer(page)).toHaveCount(0);
  await expect(detail.getByRole('heading', { name: '合成林晓改' })).toBeVisible();
  expect(brief(server.writes)).toEqual([
    ['PATCH', personPath, '1', { mobilePhone: '00000000000' }],
    ['PATCH', personPath, '2', { name: '合成林晓改' }],
  ]);
});

test('AC-FE-F329-02 「编辑人员」409 重读后按新版本重提；结果未知关闭重开仍锁定', async ({ page }) => {
  const server = await setup(page);
  await page
    .getByRole('row', { name: /合成林晓/ })
    .getByRole('button', named('编辑人员'))
    .click();
  await item(drawer(page), '手机号码').getByRole('textbox').fill('00000000001');
  // 别人先改了邮箱：服务端版本前进到 2
  Object.assign(server.person, { email: 'other@example.com', revision: 2 });
  await drawer(page).getByRole('button', save).click();
  await expect(drawer(page).getByText('版本冲突', { exact: false })).toBeVisible();
  await actionButton(drawer(page), '重读最新版本').click();
  await drawer(page).getByRole('button', { name: '已核对差异，继续编辑', exact: true }).click();
  await expect(item(drawer(page), '手机号码').getByRole('textbox')).toHaveValue('00000000001');
  await drawer(page).getByRole('button', save).click();
  await expect(drawer(page)).toHaveCount(0);
  expect(server.person).toMatchObject({ email: 'other@example.com', mobilePhone: '00000000001', revision: 3 });

  server.next.push('abort');
  await page
    .getByRole('row', { name: /合成林晓/ })
    .getByRole('button', named('编辑人员'))
    .click();
  await item(drawer(page), '证件类型').getByRole('textbox').fill('合成证件');
  await drawer(page).getByRole('button', save).click();
  await expect(drawer(page).getByText('结果待确认', { exact: false })).toBeVisible();
  await drawer(page).getByRole('button', named('取消')).click();
  await page
    .getByRole('row', { name: /合成林晓/ })
    .getByRole('button', named('编辑人员'))
    .click();
  await expect(drawer(page).getByText('结果待确认', { exact: false })).toBeVisible();
  await expect(drawer(page).getByRole('button', save)).toBeDisabled();
  expect(brief(server.writes).map(([method, , revision, body]) => [method, revision, body])).toEqual([
    ['PATCH', '1', { mobilePhone: '00000000001' }],
    ['PATCH', '2', { mobilePhone: '00000000001' }],
    ['PATCH', '3', { idType: '合成证件' }],
  ]);
});

test('AC-FE-F329-03 子集逐条新增 / 编辑 / 删除，任职记录「编辑任职」只提交 fields 补丁', async ({ page }) => {
  const server = await setup(page);
  await page.getByRole('button', { name: '合成林晓', exact: true }).click();
  const section = page.getByRole('region', { name: '教育经历' });
  await expect(section).toContainText('合成示例大学');
  await section.getByRole('button', named('新增')).click();
  const create = page.getByRole('dialog', { name: '新增教育经历', exact: true });
  await item(create, '学校').getByRole('textbox').fill('合成第二大学');
  await create.getByRole('button', save).click();
  await expect(create).toHaveCount(0);
  await expect(section).toContainText('合成第二大学');

  const first = section.locator('.staff-subset-row').filter({ hasText: '合成示例大学' });
  await first.getByRole('button', named('编辑')).click();
  const update = page.getByRole('dialog', { name: '编辑教育经历', exact: true });
  await expect(item(update, '专业').getByRole('textbox')).toHaveValue('合成专业');
  await item(update, '专业').getByRole('textbox').fill('合成新专业');
  await update.getByRole('button', save).click();
  await expect(update).toHaveCount(0);
  await expect(section).toContainText('合成新专业');

  await section
    .locator('.staff-subset-row')
    .filter({ hasText: '合成第二大学' })
    .getByRole('button', named('删除'))
    .click();
  await page.getByRole('tooltip').getByRole('button', named('确定')).click();
  await expect(section).not.toContainText('合成第二大学');

  await page.getByRole('tab', { name: '任职记录', exact: true }).click();
  await page.getByRole('button', named('编辑任职')).click();
  const job = page.getByRole('dialog', { name: '编辑任职', exact: true });
  await expect(item(job, '工作地点').getByRole('textbox')).toHaveValue('合成城市');
  await item(job, '备注').getByRole('textbox').fill('合成备注');
  await job.getByRole('button', save).click();
  await expect(job).toHaveCount(0);

  const base = `${personPath}/subsets/education`;
  expect(brief(server.writes)).toEqual([
    ['POST', base, '0', { school: '合成第二大学' }],
    ['PATCH', `${base}/${educationId}`, '1', { major: '合成新专业' }],
    ['DELETE', `${base}/60000000-0000-4000-8000-000000000003`, '1', {}],
    ['PATCH', `/api/tenant/employment/records/${recordId}`, '3', { fields: { remarks: '合成备注' } }],
  ]);
});

test('AC-FE-F329-04 无修改权限时三类入口都不显示', async ({ page }) => {
  const readOnly = Object.fromEntries(
    Object.entries(permissions).map(([code, granted]) => [
      code,
      { ...(granted as object), editableFields: [], buttons: [] },
    ]),
  );
  await setup(page, readOnly);
  await expect(page.getByRole('button', named('编辑人员'))).toHaveCount(0);
  await page.getByRole('button', { name: '合成林晓', exact: true }).click();
  const section = page.getByRole('region', { name: '教育经历' });
  await expect(section).toContainText('合成示例大学');
  await expect(page.getByRole('button', named('编辑人员'))).toHaveCount(0);
  await expect(section.getByRole('button', named('新增'))).toHaveCount(0);
  await expect(section.getByRole('button', named('编辑'))).toHaveCount(0);
  await expect(section.getByRole('button', named('删除'))).toHaveCount(0);
  await page.getByRole('tab', { name: '任职记录', exact: true }).click();
  await expect(page.getByText('生效中', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', named('编辑任职'))).toHaveCount(0);
});

test('AC-FE-F329-05 结果未知后从实习生档案重开同一人员：仍锁定，不发第 2 次写（第 2 轮 P2-1）', async ({ page }) => {
  const server = await setup(page);
  await page.route('**/employment/interns?*', (route) =>
    route.fulfill({
      json: {
        items: [
          { id: employee, employeeId: employee, name: '合成林晓', code: 'DEMO-001', revision: 3, employeeStatus: 1 },
        ],
        hasDataPermission: true,
      },
    }),
  );
  await page
    .getByRole('row', { name: /合成林晓/ })
    .getByRole('button', named('编辑人员'))
    .click();
  await item(drawer(page), '手机号码').getByRole('textbox').fill('00000000001');
  server.next.push('abort');
  await drawer(page).getByRole('button', save).click();
  await expect(drawer(page).getByText('结果待确认', { exact: false })).toBeVisible();
  await drawer(page).getByRole('button', named('取消')).click();
  // 员工页卸载、实习生页另起页面根部：命令存储须跨入口共用
  await page.evaluate(() => {
    history.pushState({}, '', '/interns');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByRole('heading', { name: '实习生', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '查看详情', exact: true }).click();
  await page.getByRole('dialog', { name: '员工档案', exact: true }).getByRole('button', named('编辑人员')).click();
  await expect(drawer(page).getByText('结果待确认', { exact: false })).toBeVisible();
  await expect(drawer(page).getByRole('button', save)).toBeDisabled();
  expect(server.writes).toHaveLength(1);
});

test('AC-FE-F329-06 409 重读后只读字段显示最新值，可编辑字段保留草稿（第 2 轮 P2-5）', async ({ page }) => {
  const grants = structuredClone(permissions) as Record<string, { editableFields: string[] }>;
  const person = grants['TenantBase.EmployeeInformation']!;
  person.editableFields = person.editableFields.filter((field) => field !== 'email');
  const server = await setup(page, grants);
  await page
    .getByRole('row', { name: /合成林晓/ })
    .getByRole('button', named('编辑人员'))
    .click();
  await expect(item(drawer(page), '电子邮件')).toContainText('lin@example.com');
  await item(drawer(page), '手机号码').getByRole('textbox').fill('00000000001');
  Object.assign(server.person, { email: 'other@example.com', revision: 2 });
  await drawer(page).getByRole('button', save).click();
  await expect(drawer(page).getByText('版本冲突', { exact: false })).toBeVisible();
  await actionButton(drawer(page), '重读最新版本').click();
  await drawer(page).getByRole('button', { name: '已核对差异，继续编辑', exact: true }).click();
  await expect(item(drawer(page), '手机号码').getByRole('textbox')).toHaveValue('00000000001');
  await expect(item(drawer(page), '电子邮件')).toContainText('other@example.com');
  await expect(item(drawer(page), '电子邮件')).not.toContainText('lin@example.com');
});

test('AC-FE-F329-07 详情抬头保存姓名后关闭详情，员工列表显示新姓名（第 2 轮 P2-6）', async ({ page }) => {
  await setup(page);
  await page.getByRole('button', { name: '合成林晓', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '员工档案', exact: true });
  await detail.getByRole('button', named('编辑人员')).click();
  await item(drawer(page), '员工姓名').getByRole('textbox').fill('合成林晓改');
  await drawer(page).getByRole('button', save).click();
  await expect(drawer(page)).toHaveCount(0);
  await expect(detail.getByRole('heading', { name: '合成林晓改' })).toBeVisible();
  await detail.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(detail).toHaveCount(0);
  await expect(page.getByRole('row', { name: /合成林晓改/ })).toBeVisible();
  await expect(page.getByRole('button', { name: '合成林晓', exact: true })).toHaveCount(0);
});

test('AC-FE-F329-08 删除回执被裁掉 deleted 仍确认成功：旧行移除、不锁结果待确认（第 2 轮 P2-4）', async ({ page }) => {
  const server = await setup(page);
  await page.getByRole('button', { name: '合成林晓', exact: true }).click();
  const section = page.getByRole('region', { name: '教育经历' });
  await expect(section).toContainText('合成示例大学');
  await section.getByRole('button', named('删除')).click();
  await page.getByRole('tooltip').getByRole('button', named('确定')).click();
  await expect(section).not.toContainText('合成示例大学');
  await expect(section.getByText('结果待确认', { exact: false })).toHaveCount(0);
  expect(server.education).toHaveLength(0);
  expect(brief(server.writes)).toEqual([['DELETE', `${personPath}/subsets/education/${educationId}`, '1', {}]]);
});

test('AC-FE-F329-09 同步标识被裁剪的工作履历：同步字段只读、无删除（第 2 轮 P2-2）', async ({ page }) => {
  const viewable = ['id', 'revision', 'company', 'department', 'responsibilities'];
  const grants = {
    ...permissions,
    'TenantBase.jobhistory': {
      dataOperations: { view: true, update: true, delete: true },
      viewableFields: viewable,
      editableFields: ['company', 'department', 'responsibilities'],
      buttons: [
        { buttonCode: 'update', level: 'detail' },
        { buttonCode: 'delete', level: 'detail' },
      ],
    },
  };
  await setup(page, grants);
  // 服务端行带 isThisCompany: true，按查看权裁掉后前端拿不到
  const full = {
    id: '70000000-0000-4000-8000-000000000001',
    revision: 1,
    isThisCompany: true,
    company: '合成本单位',
    department: '合成同步部门',
    responsibilities: '合成职责',
  };
  const row = Object.fromEntries(Object.entries(full).filter(([field]) => viewable.includes(field)));
  await page.route(`**/personnel/employees/${employee}/subsets/jobhistory?*`, (route) =>
    route.fulfill({ json: { items: [row] } }),
  );
  await page.getByRole('button', { name: '合成林晓', exact: true }).click();
  const section = page.getByRole('region', { name: '工作履历' });
  await expect(section).toContainText('合成本单位');
  await expect(section.getByRole('button', named('删除'))).toHaveCount(0);
  await section.getByRole('button', named('编辑')).click();
  const form = page.getByRole('dialog', { name: '编辑工作履历', exact: true });
  await expect(item(form, '公司')).toContainText('合成本单位');
  await expect(item(form, '公司').getByRole('textbox')).toHaveCount(0);
  await expect(item(form, '部门').getByRole('textbox')).toHaveCount(0);
  await expect(item(form, '职责').getByRole('textbox')).toBeVisible();
});

test('AC-FE-F329-10 离职记录按 DimissionEdit 显示「编辑任职」，业务类型被裁剪时不显示（第 2 轮 P2-3）', async ({
  page,
}) => {
  const grants = structuredClone(permissions) as Record<string, { buttons: unknown[]; viewableFields: string[] }>;
  grants['TenantBase.EmploymentRecord']!.buttons.push({ buttonCode: 'Employment.DimissionEdit', level: 'detail' });
  const server = await setup(page, grants);
  let trimKind = false;
  await page.route('**/employment/employees/*/records?*', (route) => {
    const record: Record<string, unknown> = { ...structuredClone(server.record), kind: 'leave' };
    if (trimKind) delete record.kind;
    return route.fulfill({ json: { items: [record] } });
  });
  await page.getByRole('button', { name: '合成林晓', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '员工档案', exact: true });
  await page.getByRole('tab', { name: '任职记录', exact: true }).click();
  await expect(page.getByText('生效中', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', named('编辑任职'))).toHaveCount(1);

  trimKind = true;
  await detail.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '合成林晓', exact: true }).click();
  await page.getByRole('tab', { name: '任职记录', exact: true }).click();
  await expect(page.getByText('生效中', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', named('编辑任职'))).toHaveCount(0);
});
