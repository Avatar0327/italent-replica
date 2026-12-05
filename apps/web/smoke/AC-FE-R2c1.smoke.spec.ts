import type { Page } from '@playwright/test';
import { test, expect, employee, user } from './fixtures.js';
import { businessId, defaultEditable, openDetail, peer, person, setup, switchView } from './probation-fixtures.js';
import { chooseProvince, routeProvinces } from './province-fixtures.js';

const named = (name: string) => ({ name: new RegExp(`^${name.split('').join('\\s*')}$`) });
const dialog = (page: Page, title: string) => page.getByRole('dialog', { name: title, exact: true });
async function pickResult(page: Page, form: ReturnType<typeof dialog>) {
  await form
    .getByRole('combobox', { name: '试用结果', exact: true })
    .locator('xpath=ancestor::div[contains(@class,"ant-select-selector")]')
    .click();
  await page.locator('.ant-select-dropdown:visible').getByText('合成通过', { exact: true }).click();
}
const rowCount = (page: Page) => page.locator('.probation-table tr.ant-table-row');
// 加载中可访问名带“loading”前缀（DEC-1012②），定位只锚定结尾；点击会等到按钮可用
const save = (form: ReturnType<typeof dialog>) => form.getByRole('button', { name: /保\s*存$/ });
async function openBatch(page: Page, count: number) {
  await page.getByRole('button', { name: '批量转正', exact: true }).click();
  const form = dialog(page, `批量转正（已选 ${count} 人）`);
  await pickResult(page, form);
  return form;
}

test('AC-FE-R2c1-01 五视图切换：按视图请求、每页 15 条、空状态原文、不串数据', async ({ page }) => {
  const { queries } = await setup(page);
  await expect(page.getByRole('button', { name: '即将试用到期', exact: true, pressed: true })).toBeVisible();
  await expect(rowCount(page)).toHaveCount(1);
  // 演示身份切换前的首屏也会请求一次，只核对切换后的请求序列
  const start = queries.length;
  for (const view of ['assessing', 'in_review', 'all', 'regularized', 'expiring']) await switchView(page, view);
  expect(queries.slice(start - 1).map((query) => query.get('view'))).toEqual([
    'expiring',
    'assessing',
    'in_review',
    'all',
    'regularized',
    'expiring',
  ]);
  expect(queries.every((query) => query.get('pageSize') === '15' && query.get('page') === '1')).toBe(true);
  await switchView(page, 'in_review');
  await expect(rowCount(page)).toHaveCount(0);
  await expect(page.locator('.probation-table')).toContainText('这里什么都没有...');
  // 考核中视图的行只读打开考核详情，不给编辑 / 转正入口
  await switchView(page, 'assessing');
  await openDetail(page);
  await expect(page.getByRole('button', named('转正'))).toHaveCount(0);
  await page.getByRole('button', named('查看考核')).click();
  await expect(dialog(page, '考核详情')).toContainText('合成试用中考核');
  await expect(dialog(page, '考核详情')).toContainText('正常转正');
  // 考核类型按真实接口编码（ASSESSMENT_TYPES：probation）显示名称
  const type = dialog(page, '考核详情').locator('.ant-descriptions-item').filter({ hasText: '考核类型' });
  await expect(type).toContainText('试用中考核');
});

test('AC-FE-R2c1-02 编辑试用期：改月数推算预计结束日，PUT 带员工 revision 与整份试用信息', async ({ page }) => {
  const { server } = await setup(page);
  await openDetail(page);
  await page.getByRole('button', named('试用信息')).click();
  await expect(dialog(page, '试用信息')).toContainText('2026-10-31');
  await dialog(page, '试用信息')
    .getByRole('button', { name: /Close|关闭/ })
    .click();
  await page.getByRole('button', named('编辑试用期')).click();
  const form = dialog(page, '编辑试用期');
  await expect(form.getByLabel('预计试用结束日期', { exact: true })).toHaveValue('2026-10-31');
  await form
    .getByRole('combobox', { name: '试用期(月)', exact: true })
    .locator('xpath=ancestor::div[contains(@class,"ant-select-selector")]')
    .click();
  await page.locator('.ant-select-dropdown:visible').getByText('2个月', { exact: true }).click();
  await expect(form.getByLabel('预计试用结束日期', { exact: true })).toHaveValue('2026-09-30');
  await form.getByRole('button', named('保存')).click();
  await expect(form).toHaveCount(0);
  expect(server.writes).toEqual([
    {
      method: 'PUT',
      path: `/api/tenant/employment/employees/${employee}/probation`,
      ifMatch: '4',
      body: {
        hasProbation: true,
        startDate: '2026-08-01',
        months: 2,
        expectedEndDate: '2026-09-30',
        regularizationDate: null,
      },
    },
  ]);
});

test('AC-FE-R2c1-03 直接转正：试用结果必填，默认预计结束日次日，转正后人员在“已转正”', async ({ page }) => {
  const { server } = await setup(page, { editableFields: [...defaultEditable, 'placeRegionCode'] });
  await routeProvinces(page);
  await page.route('**/employment/employees/*/records*', (route) =>
    route.fulfill({
      json: { items: [{ isCurrent: true, serviceType: 'primary', fields: { placeRegionCode: '110000' } }] },
    }),
  );
  await openDetail(page);
  await page.getByRole('button', named('转正')).click();
  const form = dialog(page, '转正');
  await chooseProvince(page, form.getByRole('combobox', { name: '工作地省份' }), '广东省');
  await expect(form.getByLabel('转正日期', { exact: true })).toHaveValue('2026-11-01');
  await form.getByRole('button', named('保存')).click();
  expect(server.writes).toHaveLength(0);
  await pickResult(page, form);
  await form.getByRole('button', named('保存')).click();
  await expect(form).toHaveCount(0);
  expect(server.writes).toHaveLength(1);
  expect(server.writes[0]).toMatchObject({
    path: '/api/tenant/employment/regularizations',
    ifMatch: undefined,
    body: {
      mode: 'direct',
      effectiveDate: '2026-11-01',
      probationResult: 'pass',
      items: [{ employeeId: employee, revision: 4, fields: { placeRegionCode: '440000' } }],
    },
  });
  await expect(page.getByRole('button', { name: '已转正', exact: true, pressed: true })).toBeVisible();
  await expect(rowCount(page)).toHaveCount(1);
  await expect(rowCount(page)).toContainText(person.name);
  await expect(rowCount(page)).toContainText('审批通过');
  await switchView(page, 'expiring');
  await expect(rowCount(page)).toHaveCount(0);
  // 试用信息里的试用结果按租户字典显示名称，不显示编码（P3）
  await switchView(page, 'regularized');
  await openDetail(page);
  await page.getByRole('button', named('试用信息')).click();
  const result = dialog(page, '试用信息').locator('.ant-descriptions-item').filter({ hasText: '试用结果' });
  await expect(result).toContainText('合成通过');
});

test('AC-FE-R2c1-04 转正申请：建草稿后提交同一张单，人员进入“转正审批中”', async ({ page }) => {
  const { server } = await setup(page);
  await openDetail(page);
  await page.getByRole('button', named('转正申请')).click();
  const form = dialog(page, '转正申请');
  await pickResult(page, form);
  await form.getByRole('button', named('提交')).click();
  await expect(form).toHaveCount(0);
  expect(server.writes.map(({ path, ifMatch }) => [path, ifMatch])).toEqual([
    [`/api/tenant/employment/employees/${employee}/businesses`, '4'],
    [`/api/tenant/employment/businesses/${businessId}/submit`, '1'],
  ]);
  expect(server.writes[0]!.body).toEqual({
    kind: 'regularization',
    mode: 'application',
    effectiveDate: '2026-11-01',
    probationResult: 'pass',
  });
  expect(server.writes[1]!.body).toEqual({});
  await expect(page.getByRole('button', { name: '转正审批中', exact: true, pressed: true })).toBeVisible();
  await expect(rowCount(page)).toContainText('审批中');
  // 审批中的申请只给撤回 / 撤销，不再给转正
  await openDetail(page);
  await expect(page.getByRole('button', named('撤回'))).toBeEnabled();
  await expect(page.getByRole('button', named('撤销'))).toBeEnabled();
  await expect(page.getByRole('button', named('转正'))).toHaveCount(0);
});

test('AC-FE-R2c1-07 直接转正版本冲突：重读核对后重提带最新员工 revision 并转正成功（P2-1）', async ({ page }) => {
  const { server } = await setup(page);
  await openDetail(page);
  await page.getByRole('button', named('转正')).click();
  const form = dialog(page, '转正');
  await expect(form.getByLabel('转正日期', { exact: true })).toHaveValue('2026-11-01');
  // 打开后别人改了这名员工（4 → 5）
  server.employeeRevision = 5;
  await pickResult(page, form);
  await form.getByRole('button', named('保存')).click();
  await expect(form.getByText('版本冲突：输入已保留，请重读最新版本并核对差异后重提。')).toBeVisible();
  // 冲突后自动重读最新版本；读完（重读按钮不再转圈）才可确认
  const reload = form.getByRole('button', { name: /重读最新版本$/ });
  await expect(reload).not.toHaveClass(/ant-btn-loading/);
  // 读完后可访问名只剩按钮文字，不再带 loading（F-582 / F-584）
  await expect(reload).toHaveAccessibleName('重读最新版本');
  await form.getByRole('button', { name: '已核对差异，继续编辑' }).click();
  await save(form).click();
  await expect.poll(() => server.writes.length).toBe(2);
  expect(server.writes.map((write) => (write.body.items as { revision: number }[])[0]!.revision)).toEqual([4, 5]);
  await expect(form).toHaveCount(0);
  await expect(page.getByRole('button', { name: '已转正', exact: true, pressed: true })).toBeVisible();
  await expect(rowCount(page)).toContainText('审批通过');
});

test('AC-FE-R2c1-08 批量转正部分失败：回执按打开时的人员快照列出姓名，人数不变（P2-3）', async ({ page }) => {
  const { server } = await setup(page, { peer: true });
  await expect(rowCount(page)).toHaveCount(2);
  await page.getByRole('checkbox', { name: 'Select all' }).check();
  const form = await openBatch(page, 2);
  await save(form).click();
  await expect(page.getByText('1 人转正成功')).toBeVisible();
  // 成功后列表已刷新、勾选已清空；弹窗仍按打开时的两人显示
  await expect(form).toContainText(`${peer.name}：没有预计试用结束日期，请填写转正日期`);
  expect(server.writes).toHaveLength(1);
  expect(server.writes[0]!.body.items).toEqual(
    expect.arrayContaining([
      { employeeId: employee, revision: 4 },
      { employeeId: peer.employeeId, revision: 7 },
    ]),
  );
  await form.getByRole('button', named('取消')).click();
  await expect(form).toHaveCount(0);
  await expect(rowCount(page)).toHaveCount(1);
  await expect(rowCount(page)).toContainText(peer.name);
});

test('AC-FE-R2c1-09 只选一人批量转正遇版本冲突：列为这一人的失败并刷新列表，重选后可再转正（P2-2）', async ({
  page,
}) => {
  const { server, queries } = await setup(page);
  await rowCount(page).first().getByRole('checkbox').check();
  // 列表行是 revision 4；打开批量前别人改了这名员工
  server.employeeRevision = 5;
  const form = await openBatch(page, 1);
  const listed = queries.length;
  await save(form).click();
  await expect(form).toContainText(`${person.name}：任职数据已变更，请刷新后显式重提`);
  await expect.poll(() => queries.length).toBeGreaterThan(listed);
  await form.getByRole('button', named('取消')).click();
  await expect(form).toHaveCount(0);
  await rowCount(page).first().getByRole('checkbox').check();
  const again = await openBatch(page, 1);
  await save(again).click();
  await expect(again).toHaveCount(0);
  expect(server.writes.map((write) => write.body.items)).toEqual([
    [{ employeeId: employee, revision: 4 }],
    [{ employeeId: employee, revision: 5 }],
  ]);
  await expect(page.getByText('1 人转正成功')).toBeVisible();
});

const create = `/api/tenant/employment/employees/${employee}/businesses`;
const submitPath = `/api/tenant/employment/businesses/${businessId}/submit`;
const withdrawPath = `/api/tenant/employment/businesses/${businessId}/withdraw`;
const sentPaths = (server: { writes: { path: string; ifMatch?: string }[] }) =>
  server.writes.map(({ path, ifMatch }) => [path, ifMatch]);
async function applyOnce(page: Page) {
  await openDetail(page);
  await page.getByRole('button', named('转正申请')).click();
  const form = dialog(page, '转正申请');
  await pickResult(page, form);
  await form.getByRole('button', named('提交')).click();
  return form;
}
/** 重开“转正申请”：按服务端读投影找回仍是草稿的原申请单（F-347 起可改），提交同一张单。 */
async function submitRecovered(page: Page) {
  await expect(rowCount(page)).toHaveCount(1);
  await openDetail(page);
  await page.getByRole('button', named('转正申请')).click();
  const form = dialog(page, '转正申请');
  await expect(form).toContainText('已带出原申请，修改后提交的仍是同一申请。');
  await form.getByRole('button', { name: /提\s*交$/ }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByRole('button', { name: '转正审批中', exact: true, pressed: true })).toBeVisible();
}

test('AC-FE-R2c1-10 申请第二步失败后刷新页面：找回原草稿同单提交，不再建第二张（P2-4）', async ({ page }) => {
  const { server } = await setup(page);
  server.rejectSubmits = 1;
  const form = await applyOnce(page);
  await expect(form).toContainText('没有可用的转正流程');
  await page.reload();
  await submitRecovered(page);
  expect(sentPaths(server)).toEqual([
    [create, '4'],
    [submitPath, '1'],
    [submitPath, '1'],
  ]);
});

test('AC-HA-F605-05 转正申请编辑工作地省份，重新打开从同一草稿回读并清空', async ({ page }) => {
  const { server } = await setup(page, { editableFields: [...defaultEditable, 'placeRegionCode'] });
  server.rejectSubmits = 1;
  await routeProvinces(page);
  await page.route(`**/employment/employees/${employee}/records?*`, (route) =>
    route.fulfill({
      json: { items: [{ isCurrent: true, serviceType: 'primary', fields: { placeRegionCode: '110000' } }] },
    }),
  );
  const open = async () => {
    await openDetail(page);
    await page.getByRole('button', named('转正申请')).click();
    return dialog(page, '转正申请');
  };
  const form = await open();
  const select = form.getByRole('combobox', { name: '工作地省份' });
  await expect(select).toBeVisible();
  await expect(form.getByText('北京市', { exact: true })).toBeVisible();
  await chooseProvince(page, select, '广东省');
  await pickResult(page, form);
  await form.getByRole('button', { name: /提\s*交$/ }).click();
  await expect(form).toContainText('没有可用的转正流程');
  expect(server.writes[0]!.body.fields).toEqual({ placeRegionCode: '440000' });
  await page.reload();
  await open();
  await expect(form.getByText('广东省', { exact: true })).toBeVisible();
  const item = form.locator('.ant-form-item').filter({ has: page.getByRole('combobox', { name: '工作地省份' }) });
  await item.locator('.ant-select').hover();
  await item.locator('.ant-select-clear').click();
  await form.getByRole('button', { name: /提\s*交$/ }).click();
  await expect(form).toHaveCount(0);
  expect(server.writes.slice(2).map(({ method, ifMatch, body }) => [method, ifMatch, body])).toEqual([
    ['PATCH', '1', { fields: { placeRegionCode: null } }],
    ['POST', '2', {}],
  ]);
});

for (const draft of [false, true]) {
  test(`AC-HA-F605-05 拒权清理：转正申请${draft ? '草稿 PATCH 后只读' : '建单后隐藏'}且重提不写省份`, async ({
    page,
  }) => {
    const province = 'placeRegionCode';
    const editableFields = [...defaultEditable, province];
    const { server } = await setup(page, { editableFields, visible: draft ? [province] : [] });
    let view = true;
    await routeProvinces(page);
    await page.route(`**/employment/employees/${employee}/records?*`, (route) =>
      route.fulfill({
        json: { items: [{ isCurrent: true, serviceType: 'primary', fields: view ? { [province]: '110000' } : {} }] },
      }),
    );
    if (draft)
      server.business = {
        revision: 1,
        mode: 'application',
        status: 'draft',
        effectiveDate: '2026-11-01',
        probationResult: 'pass',
        fields: { [province]: '110000' },
      };
    await openDetail(page);
    await page.getByRole('button', named('转正申请')).click();
    const form = dialog(page, '转正申请');
    const select = form.getByRole('combobox', { name: '工作地省份' });
    await expect(select).toBeVisible();
    await chooseProvince(page, select, '广东省');
    if (!draft) await pickResult(page, form);
    editableFields.pop();
    view = draft;
    if (server.business) {
      server.business.revision += 1;
      server.business.fields = { [province]: null };
    }
    server.rejectProvince = true;
    await form.getByRole('button', { name: /提\s*交$/ }).click();
    await expect.poll(() => server.writes[0]?.body.fields).toEqual({ [province]: '440000' });
    await expect(select).toHaveCount(0);
    await expect(form.getByText('广东省', { exact: true })).toHaveCount(0);
    await expect(form.getByText('北京市', { exact: true })).toHaveCount(0);
    const region = form.locator('.ant-form-item').filter({ has: page.getByText('工作地省份', { exact: true }) });
    await expect(region.getByText('未填', { exact: true })).toHaveCount(draft ? 1 : 0);
    await form.getByRole('button', { name: /提\s*交$/ }).click();
    await expect(form).toHaveCount(0);
    expect(server.writes[1]!.path).toBe(draft ? submitPath : create);
    expect(server.writes[1]!.ifMatch).toBe(draft ? '2' : '4');
    expect(server.writes[1]!.body.fields ?? {}).not.toHaveProperty(province);
  });
}

for (const revokeDate of [false, true]) {
  test(`AC-HA-F605-05 拒权回填：${revokeDate ? '双字段只读取回读值' : '日期仍可编辑，PATCH 后按新版本提交原单'}`, async ({
    page,
  }) => {
    const province = 'placeRegionCode';
    const editableFields = [...defaultEditable, province];
    const { server } = await setup(page, { editableFields, visible: [province] });
    server.business = {
      revision: 1,
      status: 'draft',
      mode: 'application',
      effectiveDate: '2026-11-01',
      probationResult: 'pass',
      fields: { [province]: '110000' },
    };
    await routeProvinces(page);
    await openDetail(page);
    await page.getByRole('button', named('转正申请')).click();
    const form = dialog(page, '转正申请');
    const provinceSelect = form.getByRole('combobox', { name: '工作地省份' });
    const date = form.getByLabel('转正日期', { exact: true });
    const submit = form.getByRole('button', { name: /提\s*交$/ });
    await chooseProvince(page, provinceSelect, '广东省');
    await date.fill('2026-11-20');
    editableFields.pop();
    if (revokeDate) editableFields.splice(editableFields.indexOf('effectiveDate'), 1);
    server.rejectProvince = true;
    server.business.revision = 2;
    server.business.effectiveDate = '2026-11-06';
    const rejected = { effectiveDate: '2026-11-20', fields: { [province]: '440000' } };
    await submit.click();
    await expect.poll(() => server.writes[0]?.body).toEqual(rejected);
    await expect(provinceSelect).toHaveCount(0);
    await expect(submit).toBeEnabled();
    if (revokeDate) await expect(date).toBeDisabled();
    await expect(date).toHaveValue(revokeDate ? '2026-11-06' : '2026-11-20');
    await submit.click();
    const held = `/api/tenant/employment/businesses/${businessId}`;
    const expected = revokeDate
      ? [['POST', submitPath, '2', {}]]
      : [
          ['PATCH', held, '2', { effectiveDate: '2026-11-20' }],
          ['POST', submitPath, '3', {}],
        ];
    await expect
      .poll(() => server.writes.map(({ method, path, ifMatch, body }) => [method, path, ifMatch, body]))
      .toEqual([['PATCH', held, '1', rejected], ...expected]);
    await expect(form).toHaveCount(0);
  });
}

test('AC-HA-F605-05 拒权重读：草稿 GET 503 锁定写入，重读后按新版本提交原单', async ({ page }) => {
  const province = 'placeRegionCode';
  const editableFields = [...defaultEditable, province];
  const { server } = await setup(page, { editableFields, visible: [province] });
  const held = `/api/tenant/employment/businesses/${businessId}`;
  server.business = {
    revision: 1,
    status: 'draft',
    mode: 'application',
    effectiveDate: '2026-11-01',
    probationResult: 'pass',
    fields: { [province]: '110000' },
  };
  await routeProvinces(page);
  await openDetail(page);
  await page.getByRole('button', named('转正申请')).click();
  const form = dialog(page, '转正申请');
  const select = form.getByRole('combobox', { name: '工作地省份' });
  const date = form.getByLabel('转正日期', { exact: true });
  const submit = form.getByRole('button', { name: /提\s*交$/ });
  await chooseProvince(page, select, '广东省');
  await date.fill('2026-11-20');
  editableFields.splice(0, editableFields.length);
  server.rejectProvince = true;
  let fail = true;
  await page.route(`**${held}`, (route) =>
    fail && route.request().method() === 'GET' ? route.fulfill({ status: 503 }) : route.fallback(),
  );
  const readFailure = page.waitForResponse((response) => response.url().endsWith(held) && response.status() === 503);
  await submit.click();
  await readFailure;
  await expect(date).not.toHaveValue('2026-11-20');
  await expect(submit).toBeDisabled();
  await expect(form.getByText('读取最新记录失败，请重读后再提交')).toBeVisible();
  expect(server.writes).toHaveLength(1);
  fail = false;
  server.business.revision = 2;
  await form.getByRole('button', named('重读')).click();
  await expect(date).toHaveValue('2026-11-01');
  await expect(date).toBeDisabled();
  await expect(select).toHaveCount(0);
  await submit.click();
  await expect(form).toHaveCount(0);
  expect(server.writes.map(({ method, path, ifMatch, body }) => [method, path, ifMatch, body])).toEqual([
    ['PATCH', held, '1', { effectiveDate: '2026-11-20', fields: { [province]: '440000' } }],
    ['POST', submitPath, '2', {}],
  ]);
});

test('AC-HA-F605-05 权限 GET 403：重新授权后只按服务端值提交转正原单', async ({ page }) => {
  const province = 'placeRegionCode';
  const { server } = await setup(page, { editableFields: [...defaultEditable, province] });
  const held = `/api/tenant/employment/businesses/${businessId}`;
  server.business = {
    revision: 1,
    status: 'draft',
    mode: 'application',
    effectiveDate: '2026-11-01',
    probationResult: 'pass',
    fields: { [province]: '110000' },
  };
  await routeProvinces(page);
  await openDetail(page);
  await page.getByRole('button', named('转正申请')).click();
  const form = dialog(page, '转正申请');
  const date = form.getByLabel('转正日期', { exact: true });
  const submit = form.getByRole('button', { name: /提\s*交$/ });
  await chooseProvince(page, form.getByRole('combobox', { name: '工作地省份' }), '广东省');
  await date.fill('2026-11-20');
  server.rejectProvince = true;
  let denied = true;
  await page.route('**/permission/me/objects/TenantBase.EmploymentRecord', (route) =>
    denied
      ? route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN', message: '整对象权限已撤销' } } })
      : route.fallback(),
  );
  await submit.click();
  await expect(form.getByText('读取最新记录失败，请重读后再提交')).toBeVisible();
  await expect(submit).toBeDisabled();
  expect(server.writes).toHaveLength(1);
  denied = false;
  server.business.revision = 2;
  await form.getByRole('button', named('重读')).click();
  await expect(submit).toBeEnabled();
  await expect(date).toHaveValue('2026-11-01');
  await submit.click();
  await expect(form).toHaveCount(0);
  expect(server.writes.map(({ method, path, ifMatch, body }) => [method, path, ifMatch, body])).toEqual([
    ['PATCH', held, '1', { effectiveDate: '2026-11-20', fields: { [province]: '440000' } }],
    ['POST', submitPath, '2', {}],
  ]);
});

test('AC-HA-F605-05 权限 GET 503：弹窗保持锁定直至权限与原单重读成功', async ({ page }) => {
  const province = 'placeRegionCode';
  const editableFields = [...defaultEditable, province];
  const { server } = await setup(page, { editableFields, visible: [province] });
  const held = `/api/tenant/employment/businesses/${businessId}`;
  server.business = {
    revision: 1,
    status: 'draft',
    mode: 'application',
    effectiveDate: '2026-11-01',
    probationResult: 'pass',
    fields: { [province]: '110000' },
  };
  await routeProvinces(page);
  await openDetail(page);
  await page.getByRole('button', named('转正申请')).click();
  const form = dialog(page, '转正申请');
  const submit = form.getByRole('button', { name: /提\s*交$/ });
  await chooseProvince(page, form.getByRole('combobox', { name: '工作地省份' }), '广东省');
  editableFields.pop();
  server.rejectProvince = true;

  const unavailable = { status: 503, json: { error: { code: 'SERVICE_UNAVAILABLE', message: '权限服务暂不可用' } } };
  const permissionPath = '**/permission/me/objects/TenantBase.EmploymentRecord';
  const reads: string[] = [];
  await page.route(permissionPath, (route) => {
    reads.push('permission');
    return reads.length === 1 ? route.fulfill(unavailable) : route.fallback();
  });
  let releaseDraft!: () => void;
  const draftRead = new Promise<void>((resolve) => {
    releaseDraft = resolve;
  });
  await page.route(`**${held}`, async (route) => {
    if (route.request().method() === 'GET') {
      reads.push('draft');
      await draftRead;
    }
    await route.fallback();
  });

  await submit.click();
  await expect(form.getByText('读取最新记录失败，请重读后再提交')).toBeVisible();
  await expect(submit).toBeDisabled();
  expect(reads).toEqual(['permission']);
  expect(server.writes).toHaveLength(1);
  server.business.revision = 2;
  await form.getByRole('button', named('重读')).click();
  try {
    await expect.poll(() => reads).toEqual(['permission', 'permission', 'draft']);
    await expect(submit).toBeDisabled();
    expect(server.writes).toHaveLength(1);
  } finally {
    releaseDraft();
  }
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(form).toHaveCount(0);
  expect(server.writes.map(({ method, path, ifMatch, body }) => [method, path, ifMatch, body])).toEqual([
    ['PATCH', held, '1', { fields: { [province]: '440000' } }],
    ['POST', submitPath, '2', {}],
  ]);

  // 首次加载相同对象时，503 仍由页面级错误页接管。
  await page.route(permissionPath, (route) => route.fulfill(unavailable));
  await page.reload();
  await expect(page.getByRole('alert').getByText('加载失败，请稍后重试', { exact: true })).toBeVisible();
});

test('AC-FE-R2c1-11 申请第二步失败后重新进入页面：找回原草稿同单提交，不再建第二张（P2-4）', async ({ page }) => {
  const { server } = await setup(page);
  server.rejectSubmits = 1;
  const form = await applyOnce(page);
  await expect(form).toContainText('没有可用的转正流程');
  await page.goto('/staff');
  await page.goto('/probations');
  await submitRecovered(page);
  expect(sentPaths(server)).toEqual([
    [create, '4'],
    [submitPath, '1'],
    [submitPath, '1'],
  ]);
});

test('AC-FE-R2c1-13 本机存储写不进时关闭重开：按服务端草稿找回原单同单提交，不再建第二张（P2，F-347）', async ({
  page,
}) => {
  // 配额已满 / 浏览器策略禁止写入：读照常，写一律抛错
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException('synthetic quota', 'QuotaExceededError');
    };
  });
  const { server } = await setup(page);
  server.rejectSubmits = 1;
  const form = await applyOnce(page);
  await expect(form).toContainText('没有可用的转正流程');
  await form.getByRole('button', named('取消')).click();
  await expect(form).toHaveCount(0);
  // 不刷新、不离开：详情仍开着，直接再点“转正申请”
  await page.getByRole('button', named('转正申请')).click();
  await expect(form).toContainText('已带出原申请，修改后提交的仍是同一申请。');
  await form.getByRole('button', { name: /提\s*交$/ }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByRole('button', { name: '转正审批中', exact: true, pressed: true })).toBeVisible();
  expect(sentPaths(server)).toEqual([
    [create, '4'],
    [submitPath, '1'],
    [submitPath, '1'],
  ]);
});

test('AC-FE-R2c1-12 撤回后再申请：沿用原申请单同单重提，不再建第二张（P2-4，DEC-103）', async ({ page }) => {
  const { server } = await setup(page);
  const form = await applyOnce(page);
  await expect(form).toHaveCount(0);
  await openDetail(page);
  await page.getByRole('button', named('撤回')).click();
  await page.locator('.ant-popconfirm').getByRole('button', named('确定')).click();
  await expect(page.getByText('已撤回')).toBeVisible();
  await switchView(page, 'expiring');
  await submitRecovered(page);
  expect(sentPaths(server)).toEqual([
    [create, '4'],
    [submitPath, '1'],
    [withdrawPath, '2'],
    [submitPath, '3'],
  ]);
});

test('AC-FE-R2c1-05 无编辑 / 创建按钮权不显示对应入口', async ({ page }) => {
  await setup(page, { buttons: ['Employment.Submit'] });
  await openDetail(page);
  await expect(page.getByRole('button', named('试用信息'))).toBeVisible();
  for (const name of ['编辑试用期', '转正', '转正申请'])
    await expect(page.getByRole('button', named(name))).toHaveCount(0);
  await page
    .getByRole('button', { name: /Close|关闭/ })
    .first()
    .click();
  await expect(page.getByRole('button', named('批量转正'))).toHaveCount(0);
});

const instance = '70000000-0000-4000-8000-000000000297';
const task = '50000000-0000-4000-8000-000000000297';
// 形状照 assessment-approval-adapter.ts snapshot 与 presets.ts 经理评价节点（with_approve，可编辑三字段）
function assessment() {
  const values = {
    assessmentName: '合成试用中考核',
    assessmentDate: '2026-10-20',
    selfEvaluation: '合成自评',
    managerRating: null,
    regularizationOpinion: null,
    regularizationDate: null,
  };
  return {
    id: instance,
    title: '合成试用中考核申请',
    revision: 3,
    status: 'running',
    approvalType: 'probation_assessment',
    actions: ['approve'],
    recordsHidden: false,
    form: {
      values,
      edit: {
        taskId: task,
        mode: 'with_approve',
        fields: ['managerRating', 'regularizationOpinion', 'regularizationDate'].map((key) => ({
          key,
          required: false,
          value: null,
        })),
      },
    },
    tasks: [{ id: task, nodeName: '经理评价', status: 'pending', assigneeUserId: user }],
    logs: [],
  };
}
test('AC-FE-R2c1-06 F-297 考核审批编辑：提前转正时转正日期必填，填了才提交', async ({ page }) => {
  const current = assessment();
  const bodies: unknown[] = [];
  await page.route('**/api/tenant/approval/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith(`/tasks/${task}/approve`)) {
      bodies.push(route.request().postDataJSON());
      return route.fulfill({ json: { ...current, revision: 4 } });
    }
    if (path.endsWith('/todos'))
      return route.fulfill({
        json: {
          items: [
            {
              taskId: task,
              id: instance,
              instanceId: instance,
              title: current.title,
              nodeName: '经理评价',
              status: current.status,
              nodeKey: 'manager',
              isExceptionAdmin: false,
              initiatorName: '合成发起人',
              summary: [],
              approvalType: 'probation_assessment',
              createdAt: '2026-10-20T01:00:00Z',
            },
          ],
          total: 1,
          page: 1,
          pageSize: 15,
          categories: [{ key: 'employment', label: '人事变动', count: 1 }],
        },
      });
    if (path.endsWith('/instances')) return route.fulfill({ json: { items: [] } });
    return route.fulfill({ json: current });
  });
  await page.goto('/approval');
  await page.getByLabel('切换演示身份').selectOption(user);
  await page.waitForURL('**/staff');
  await page.goto('/approval');
  await page.getByRole('button', { name: current.title, exact: true }).click();
  await page.getByRole('button', named('同意')).click();
  const form = page.getByRole('dialog');
  await form.getByLabel('经理评价', { exact: true }).selectOption('exceeds');
  await form.getByLabel('转正意见', { exact: true }).selectOption('early');
  await expect(form.getByRole('note')).toContainText('提前转正 / 延期转正须填写转正日期');
  await expect(form.getByLabel('转正日期', { exact: true })).toHaveAttribute('aria-required', 'true');
  await form.getByRole('button', named('保存')).click();
  await expect(form.getByLabel('转正日期', { exact: true })).toHaveAttribute('aria-invalid', 'true');
  expect(bodies).toHaveLength(0);
  await form.getByLabel('转正日期', { exact: true }).fill('2026-11-01');
  await form.getByRole('button', named('保存')).click();
  await expect.poll(() => bodies.length).toBe(1);
  expect(bodies[0]).toMatchObject({
    fields: { managerRating: 'exceeds', regularizationOpinion: 'early', regularizationDate: '2026-11-01' },
  });
});
