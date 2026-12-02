import { fork } from 'node:child_process';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { choose, item, named, pickDate, save } from './contracts-fixtures.js';
import type { startRetirementBackend } from './retirement-live-backend.js';
import { switchView } from './retirement-fixtures.js';
import { chooseProvince, routeProvinces } from './province-fixtures.js';

type Manifest = Awaited<ReturnType<typeof startRetirementBackend>>['manifest'];
type Call = { path: string; method: string; body: unknown; status: number; json: Record<string, unknown> };
const root = '/api/tenant/employment';
const dialog = (page: Page) => page.getByRole('dialog').last();
let backend: ReturnType<typeof fork>;
let manifest: Manifest;

test.beforeAll(async () => {
  backend = fork(new URL('./retirement-live-server.mjs', import.meta.url));
  manifest = await new Promise((resolve, reject) => {
    backend.once('message', (message) => resolve(message as Manifest));
    backend.once('error', reject);
    backend.once('exit', (code) => reject(new Error(`退休冒烟后端启动失败 ${code}`)));
  });
});

test.afterEach(async ({ context, page }) => {
  await page.goto('about:blank');
  await context.unrouteAll({ behavior: 'wait' });
});

test.afterAll(async () => {
  if (!backend?.connected) return;
  const exited = new Promise<void>((resolve) => backend.once('exit', () => resolve()));
  backend.disconnect();
  await exited;
});

async function setupLive(page: Page) {
  const calls: Call[] = [];
  const context = page.context();
  const url = test.info().project.use.baseURL!;
  await context.addCookies([
    { name: 'italent_demo_tenant', value: manifest.tenantId, url },
    { name: 'italent_demo_user', value: manifest.userId, url },
  ]);
  await context.route('**/__demo/personas', (route) =>
    route.fulfill({
      json: {
        tenantId: manifest.tenantId,
        current: manifest.userId,
        personas: [{ userId: manifest.userId, name: '合成演示用户', role: '演示身份', entry: '/staff' }],
      },
    }),
  );
  await context.route('**/api/tenant/**', (route) =>
    route.fulfill({ json: { items: [], total: 0, hasDataPermission: true } }),
  );
  // 权限快照与对象权限也由后端按合成身份的真实授权解析。
  await context.route(/\/api\/tenant\/(employment|org|personnel|permission\/me)\//, async (route) => {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    const all = request.headers();
    expect(all['x-tenant-id']).toBe(manifest.tenantId);
    const headers = Object.fromEntries(
      ['content-type', 'if-match', 'idempotency-key'].flatMap((key) => (all[key] ? [[key, all[key]]] : [])),
    );
    const response = await context.request.fetch(`${manifest.url}${pathname}${search}`, {
      method: request.method(),
      headers,
      data: request.postDataBuffer() ?? undefined,
    });
    if (request.method() !== 'GET')
      calls.push({
        path: pathname,
        method: request.method(),
        body: request.postDataJSON(),
        status: response.status(),
        json: await response.json(),
      });
    // 切换视图时浏览器可能取消旧的引用读取；写响应及其它路由错误仍进入测试结果。
    await route.fulfill({ response }).catch((error: unknown) => {
      if (request.method() !== 'GET' || !String(error).includes('Route is already handled')) throw error;
    });
  });
  await page.goto('/retirements');
  return calls;
}

async function openPerson(page: Page, name: string, view: 'upcoming' | 'all' | 'processing' = 'all') {
  await switchView(page, view);
  const row = page.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) });
  await row.getByRole('button', named('查看详情')).click();
}
const preview = (form: Locator) => form.getByRole('button', named('预览')).click();
const readNotice = '读取最新记录失败，请重读后再提交';

const trial = { probation: true, probationMonths: 3, probationEndDate: '2027-01-26' };
async function fillTrial(form: Locator) {
  const checkbox = form.getByRole('checkbox', { name: '是否试用' });
  await expect(checkbox).toBeVisible({ timeout: 5000 });
  await checkbox.check();
  const months = item(form, '试用期（月）').getByRole('spinbutton');
  await months.fill(String(trial.probationMonths));
  await months.press('Tab');
  await pickDate(form, '试用到期日', trial.probationEndDate);
}

test('AC-FE-R2c3c-01 同时返聘预览和创建走退休专用入口，详情读回返聘计划', async ({ page }) => {
  const calls = await setupLive(page);
  await openPerson(page, '合成同时返聘员工', 'upcoming');
  await page.getByRole('button', named('退休办理')).click();
  const form = dialog(page);
  await pickDate(form, '最后工作日', '2026-10-25');
  await expect(form.getByRole('checkbox', { name: '是否同时返聘' })).toBeVisible({ timeout: 5000 });
  await form.getByRole('checkbox', { name: '是否同时返聘' }).check();
  await choose(form, '雇佣关系', '内部员工');
  await fillTrial(form);
  const remarks = form.getByLabel('备注', { exact: true });
  await remarks.fill('合成返聘计划');
  await choose(form, '部门', '合成将停用返聘部门');
  await preview(form);
  await expect
    .poll(() => calls[0]?.json.rehire)
    .toMatchObject({
      blockers: [{ reason: 'RETIREMENT_REHIRE_INVALID', message: expect.any(String) }],
    });
  const blocked = (calls[0]!.json.rehire as { blockers: { message: string }[] }).blockers[0]!;
  await expect(form.getByText(blocked.message, { exact: true })).toBeVisible();
  await expect(remarks).toHaveValue('合成返聘计划');
  await expect(form.getByRole('button', named('提交'))).toBeDisabled();
  await choose(form, '部门', '合成返聘部门');
  await expect(form.getByRole('button', named('提交'))).toBeDisabled();
  await preview(form);
  await expect(form.getByText('2026-10-27', { exact: true })).toBeVisible();
  await form.getByRole('button', named('提交')).click();
  await expect(page.getByText('退休办理成功', { exact: true })).toBeVisible();
  const path = `${root}/retirements/employees/${manifest.simultaneous}`;
  const body = {
    lastWorkDate: '2026-10-25',
    reEmployed: true,
    rehire: {
      entry: trial,
      fields: {
        employType: 'internal',
        remarks: '合成返聘计划',
        departmentId: manifest.target,
      },
    },
  };
  expect(calls).toEqual([
    expect.objectContaining({
      path: `${path}/preview`,
      body: { ...body, rehire: { ...body.rehire, fields: { ...body.rehire.fields, departmentId: manifest.closing } } },
      status: 200,
    }),
    expect.objectContaining({ path: `${path}/preview`, body, status: 200 }),
    expect.objectContaining({ path, body: { mode: 'direct', ...body }, status: 201 }),
  ]);
  await openPerson(page, '合成同时返聘员工');
  const plan = dialog(page).getByRole('region', { name: '返聘计划' });
  await expect(plan).toContainText('合成返聘计划');
  await expect(plan).toContainText('合成返聘部门');
  await expect(plan).toContainText(trial.probationEndDate);
  await expect(plan.getByRole('checkbox')).toHaveCount(0);
  await expect(dialog(page).getByText('无编制部门', { exact: true })).toBeVisible();
});

async function applyAndReschedule({ page }: { page: Page }) {
  const calls = await setupLive(page);
  await openPerson(page, '合成提前返聘员工', 'processing');
  await expect(dialog(page).getByRole('button', named('退休返聘申请'))).toBeVisible({ timeout: 5000 });
  await dialog(page).getByRole('button', named('退休返聘申请')).click();
  const form = dialog(page);
  await pickDate(form, '返聘生效日期', '2026-10-16');
  await choose(form, '雇佣关系', '内部员工');
  await preview(form);
  await expect(form.getByText(/须先发起退休/)).toBeVisible();
  await expect(item(form, '返聘生效日期').locator('input')).toHaveValue('2026-10-16');
  await expect(form.getByRole('button', save)).toBeDisabled();

  await pickDate(form, '返聘生效日期', '2026-10-18');
  await preview(form);
  await expect(form.getByText('返聘预览通过')).toBeVisible();
  await form.getByRole('button', save).click();
  await expect(form.getByText('返聘申请已保存')).toBeVisible();
  await pickDate(form, '返聘生效日期', '2026-10-19');
  await preview(form);
  await form.getByRole('button', save).click();
  await expect(form.getByText('返聘日期已保存')).toBeVisible();

  const path = `${root}/employees/${manifest.applying}`;
  const create = calls.find((call) => call.path === `${path}/businesses`);
  expect(create).toMatchObject({ status: 201, json: { kind: 'retire_rehire', status: 'draft' } });
  expect(calls.filter((call) => call.path === `${path}/forward-update-preview`).map((call) => call.status)).toEqual([
    409, 200, 200,
  ]);
  expect(calls.at(-1)).toMatchObject({
    method: 'PATCH',
    path: `${root}/businesses/${String(create!.json.id)}`,
    body: { effectiveDate: '2026-10-19' },
    status: 200,
  });
  await form.getByRole('button', named('取消')).click();
  await dialog(page).getByRole('button', named('查看返聘申请')).click();
  await expect(item(dialog(page), '返聘生效日期').locator('input')).toHaveValue('2026-10-19');
  await page.route('**/permission/me/objects/TenantBase.EmploymentRecord', async (route) => {
    const { pathname } = new URL(route.request().url());
    const response = await page.request.get(`${manifest.url}${pathname}`);
    const permission = await response.json();
    permission.viewableFields.push('placeRegionCode');
    await route.fulfill({ json: permission });
  });
  await page.reload();
  await expect(item(dialog(page), '返聘生效日期').locator('input')).toHaveValue('2026-10-19');
  expect(calls.filter((call) => call.path === `${path}/businesses`)).toHaveLength(1);
  await assertRescheduleReadFailure(page, String(create!.json.id));
}

async function assertRescheduleReadFailure(page: Page, businessId: string) {
  const form = dialog(page);
  const date = item(form, '返聘生效日期').locator('input');
  const commit = form.getByRole('button', save);
  await pickDate(form, '返聘生效日期', '2026-10-18');
  await preview(form);
  await expect(form.getByText('返聘预览通过')).toBeVisible();
  let rejected = 0;
  let fail = true;
  await page.route(`**/employment/businesses/${businessId}`, (route) => {
    if (!fail) return route.fallback();
    if (route.request().method() === 'PATCH') {
      rejected += 1;
      return route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN', message: '需要重核权限' } } });
    }
    return route.fulfill({ status: 503 });
  });
  const failed = page.waitForResponse((response) => response.url().endsWith(businessId) && response.status() === 503);
  await commit.click();
  await failed;
  await expect(form.getByRole('button', named('预览'))).toBeDisabled();
  await expect(commit).toBeDisabled();
  await expect(date).not.toHaveValue('2026-10-18');
  await expect(form.getByText(readNotice)).toBeVisible();
  expect(rejected).toBe(1);
  fail = false;
  await form.getByRole('button', named('重读')).click();
  await expect(date).toHaveValue('2026-10-18');
  await preview(form);
  await commit.click();
  await expect(form.getByText('返聘日期已保存')).toBeVisible();
}

async function employeeRetry(page: Page, path: string) {
  let fail = false;
  await page.route(`**${path}`, (route) => (fail ? route.fulfill({ status: 503 }) : route.fallback()));
  return {
    expectFailure() {
      fail = true;
      return page.waitForResponse((response) => response.url().endsWith(path) && response.status() === 503);
    },
    async recover(form: Locator, failure: Promise<unknown>, assertWrites: () => void) {
      await failure;
      await expect(form.getByRole('button', named('预览'))).toBeDisabled();
      await expect(form.getByText(readNotice)).toBeVisible();
      assertWrites();
      fail = false;
      await form.getByRole('button', named('重读')).click();
    },
  };
}

for (const [step, revokeRemarks, failEmployee] of [
  ['preview', false],
  ['create', false],
  ['preview', true],
  ['create', true],
  ['preview', true, true],
  ['create', true, true],
] as const) {
  const effect = [
    revokeRemarks ? '拒权回填：备注撤编后不得复活' : '拒权清理：不再显示或发送省份',
    ...(failEmployee ? ['拒权重读：员工 GET 503'] : []),
  ].join(' ');
  test(`AC-HA-F605-05 返聘申请 ${step} ${effect}`, async ({ page }) => {
    await setupLive(page);
    const province = 'placeRegionCode';
    let granted = true;
    let restoreRemarks = false;
    let rejectPreview = false;
    await routeProvinces(page);
    await page.route('**/permission/me/objects/TenantBase.EmploymentRecord', async (route) => {
      const { pathname } = new URL(route.request().url());
      const response = await page.request.get(`${manifest.url}${pathname}`);
      const permission = await response.json();
      for (const key of ['viewableFields', 'editableFields']) {
        permission[key] = permission[key].filter((field: string) => field !== province);
        if (granted || (revokeRemarks && key === 'viewableFields')) permission[key].push(province);
        if (revokeRemarks && !granted && !restoreRemarks && key === 'editableFields')
          permission[key] = permission[key].filter((field: string) => field !== 'remarks');
      }
      await route.fulfill({ json: permission });
    });
    const base = `${root}/employees/${manifest.applying}`;
    const employeeRead = await employeeRetry(page, base);
    const attempts: { endpoint: string; fields: Record<string, unknown> }[] = [];
    await page.route(`**${base}/*`, async (route) => {
      const endpoint = new URL(route.request().url()).pathname.split('/').at(-1)!;
      if (!['forward-update-preview', 'businesses'].includes(endpoint)) return route.fallback();
      const { fields } = route.request().postDataJSON();
      attempts.push({ endpoint, fields });
      if (rejectPreview && endpoint === 'forward-update-preview') {
        rejectPreview = false;
        return route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN', message: '重新核对权限' } } });
      }
      if (!Object.hasOwn(fields, province)) {
        if (endpoint === 'forward-update-preview') return route.fallback();
        return route.fulfill({ status: 409, json: { error: { code: 'CONFLICT', message: '合成：阻止实际建单' } } });
      }
      if (endpoint === 'forward-update-preview' && step === 'create') return route.fulfill({ json: {} });
      return route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN', message: '字段编辑权已撤销' } } });
    });
    await openPerson(page, '合成提前返聘员工', 'processing');
    await dialog(page).getByRole('button', named('退休返聘申请')).click();
    const form = page.getByRole('dialog', { name: '退休返聘申请', exact: true });
    await pickDate(form, '返聘生效日期', '2026-10-18');
    await choose(form, '雇佣关系', '内部员工');
    const select = form.getByRole('combobox', { name: '工作地省份' });
    const remarks = form.getByLabel('备注', { exact: true });
    if (revokeRemarks) await remarks.fill('合成未保存备注');
    await chooseProvince(page, select, '广东省');
    if (step === 'create') {
      await preview(form);
      await expect(form.getByText('返聘预览通过')).toBeVisible();
    }
    granted = false;
    const failed = failEmployee ? employeeRead.expectFailure() : undefined;
    if (step === 'preview') await preview(form);
    else await form.getByRole('button', save).click();
    await expect.poll(() => attempts.at(-1)?.fields).toHaveProperty(province, '440000');
    await expect(select).toHaveCount(0);
    await expect(form).toBeVisible();
    await expect(form.getByText('广东省', { exact: true })).toHaveCount(0);
    await expect(form.getByRole('button', save)).toBeDisabled();
    if (failed)
      await employeeRead.recover(form, failed, () => expect(attempts).toHaveLength(step === 'preview' ? 1 : 2));
    if (revokeRemarks) {
      expect(attempts.at(-1)?.fields).toHaveProperty('remarks', '合成未保存备注');
      await expect(remarks).toHaveCount(0);
      restoreRemarks = rejectPreview = true;
      await preview(form);
      await expect(remarks).toHaveValue('');
    }
    await preview(form);
    await expect(form.getByText('返聘预览通过')).toBeVisible();
    await form.getByRole('button', save).click();
    await expect(form.getByText('合成：阻止实际建单')).toBeVisible();
    expect(attempts.at(-1)).toMatchObject({ endpoint: 'businesses' });
    for (const attempt of attempts.slice(-2)) {
      expect(attempt.fields).not.toHaveProperty(province);
      if (revokeRemarks) expect(attempt.fields).not.toHaveProperty('remarks');
    }
  });
}

test('AC-HA-F605-05 权限 GET 403：返聘重新授权后旧日期与备注不再进入预览或建单', async ({ page }) => {
  await setupLive(page);
  let denied = false;
  const forbidden = { status: 403, json: { error: { code: 'FORBIDDEN', message: '整对象权限已撤销' } } };
  await routeProvinces(page);
  await page.route('**/permission/me/objects/TenantBase.EmploymentRecord', async (route) => {
    if (denied) return route.fulfill(forbidden);
    const { pathname } = new URL(route.request().url());
    const response = await page.request.get(`${manifest.url}${pathname}`);
    const permission = await response.json();
    permission.viewableFields.push('placeRegionCode');
    permission.editableFields.push('placeRegionCode');
    await route.fulfill({ json: permission });
  });
  const attempts: { endpoint: string; body: Record<string, unknown> }[] = [];
  await page.route(`**${root}/employees/${manifest.applying}/*`, async (route) => {
    const endpoint = new URL(route.request().url()).pathname.split('/').at(-1)!;
    if (!['forward-update-preview', 'businesses'].includes(endpoint)) return route.fallback();
    attempts.push({ endpoint, body: route.request().postDataJSON() });
    if (denied) return route.fulfill(forbidden);
    if (endpoint === 'forward-update-preview') return route.fallback();
    return route.fulfill({ status: 409, json: { error: { code: 'CONFLICT', message: '合成：阻止实际建单' } } });
  });
  await openPerson(page, '合成提前返聘员工', 'processing');
  await dialog(page).getByRole('button', named('退休返聘申请')).click();
  const form = page.getByRole('dialog', { name: '退休返聘申请', exact: true });
  const date = item(form, '返聘生效日期').locator('input');
  const remarks = form.getByLabel('备注', { exact: true });
  const previewButton = form.getByRole('button', named('预览'));
  const saveButton = form.getByRole('button', save);
  await pickDate(form, '返聘生效日期', '2026-10-18');
  await choose(form, '雇佣关系', '内部员工');
  await remarks.fill('合成未保存备注');
  await chooseProvince(page, form.getByRole('combobox', { name: '工作地省份' }), '广东省');
  denied = true;
  await preview(form);
  await expect(form.getByText(readNotice)).toBeVisible();
  await expect(saveButton).toBeDisabled();
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({
    endpoint: 'forward-update-preview',
    body: { effectiveDate: '2026-10-18', fields: { remarks: '合成未保存备注', placeRegionCode: '440000' } },
  });
  denied = false;
  await form.getByRole('button', named('重读')).click();
  await expect(previewButton).toBeEnabled();
  await expect(date).toHaveValue('');
  await expect(remarks).toHaveValue('');
  await pickDate(form, '返聘生效日期', '2026-10-19');
  await choose(form, '雇佣关系', '内部员工');
  await preview(form);
  await expect(form.getByText('返聘预览通过')).toBeVisible();
  await saveButton.click();
  await expect(form.getByText('合成：阻止实际建单')).toBeVisible();
  expect(attempts.slice(1).map(({ endpoint }) => endpoint)).toEqual(['forward-update-preview', 'businesses']);
  for (const { body } of attempts.slice(1)) {
    expect(body.effectiveDate).toBe('2026-10-19');
    expect(body.fields).not.toHaveProperty('remarks');
    expect(body.fields).not.toHaveProperty('placeRegionCode');
  }
});

test('AC-FE-R2c3c-02 在途退休的返聘申请预览、真实拒绝保留日期、新增并改期', applyAndReschedule);

test('AC-FE-R2c3c-03 编辑退休只提交交接人，退休日期与返聘字段只读', async ({ page }) => {
  const calls = await setupLive(page);
  await openPerson(page, '合成编辑退休员工');
  await expect(dialog(page).getByRole('button', named('编辑'))).toBeVisible({ timeout: 5000 });
  await dialog(page).getByRole('button', named('编辑')).click();
  const form = dialog(page);
  for (const label of ['最后工作日', '退休生效日期', '是否同时返聘']) {
    await expect(form.getByText(label, { exact: true })).toBeVisible();
    await expect(item(form, label).locator('input')).toHaveCount(0);
  }
  await expect(form.getByText('暂无返聘计划', { exact: true })).toBeVisible();
  await choose(form, '工作交接人', '合成交接员工');
  await form.getByRole('button', save).click();
  await expect(page.getByText('退休信息已保存', { exact: true })).toBeVisible();
  expect(calls).toEqual([
    expect.objectContaining({ method: 'PATCH', status: 200, body: { handoverEmployeeId: manifest.handover } }),
  ]);
  await expect(dialog(page).getByText('合成交接员工', { exact: true })).toBeVisible();
});

test('AC-FE-R2c3c-04 仅服务器返回 restore 的详情提供恢复，展示真实 409 原因', async ({ page }) => {
  const calls = await setupLive(page);
  await openPerson(page, '合成编辑退休员工');
  await expect(dialog(page).getByText('退休信息', { exact: true })).toBeVisible();
  await expect(dialog(page).getByRole('button', named('恢复'))).toHaveCount(0);
  await dialog(page).locator('.ant-drawer-close').click();
  await openPerson(page, '合成已撤销退休员工');
  await expect(dialog(page).getByRole('button', named('恢复'))).toBeVisible({ timeout: 5000 });
  await dialog(page).getByRole('button', named('恢复')).click();
  await expect(dialog(page).getByText('已撤销的退休不能恢复，请重新办理退休')).toBeVisible();
  expect(calls).toEqual([
    expect.objectContaining({
      path: expect.stringMatching(/\/retirements\/[^/]+\/restore$/),
      status: 409,
      json: {
        error: {
          code: 'CONFLICT',
          message: '已撤销的退休不能恢复，请重新办理退休',
          details: { reason: 'EXIT_RESTORE_NOT_SUPPORTED' },
        },
      },
    }),
  ]);
});

test('AC-FE-R2c3c-05 取消同时返聘后，预览和创建均省略原试用期计划', async ({ page }) => {
  const calls = await setupLive(page);
  await openPerson(page, '合成取消同时返聘员工', 'upcoming');
  await page.getByRole('button', named('退休办理')).click();
  const form = dialog(page);
  const lastWorkDate = '2026-10-25';
  await pickDate(form, '最后工作日', lastWorkDate);
  const enabled = form.getByRole('checkbox', { name: '是否同时返聘' });
  await enabled.check();
  await fillTrial(form);
  await enabled.uncheck();
  await expect(form.getByRole('checkbox', { name: '是否试用' })).toHaveCount(0);
  await preview(form);
  await expect(form.getByRole('region', { name: '提交前预览' })).toBeVisible();
  await form.getByRole('button', named('提交')).click();
  await expect(page.getByText('退休办理成功', { exact: true })).toBeVisible();
  const path = `${root}/retirements/employees/${manifest.plain}`;
  expect(calls).toEqual([
    expect.objectContaining({ path: `${path}/preview`, body: { lastWorkDate }, status: 200 }),
    expect.objectContaining({ path, body: { mode: 'direct', lastWorkDate }, status: 201 }),
  ]);
});

test('AC-EN-F538-FE-02 退休编辑读回职责计划，更换接收人后保存并重开', async ({ page }) => {
  const calls = await setupLive(page);
  await openPerson(page, 'ZZ_F538_退休编辑员工');
  await dialog(page).getByRole('button', named('编辑')).click();
  const form = dialog(page);
  const section = form.getByRole('region', { name: '职责转交' });
  await expect(section.getByText('ZZ_F538_原接收人', { exact: true })).toBeVisible();
  await choose(section, '职责接收人', 'ZZ_F538_新接收人');
  await form.getByRole('button', save).click();
  await expect(page.getByText('退休信息已保存', { exact: true })).toBeVisible();
  expect(calls).toEqual([
    expect.objectContaining({
      method: 'PATCH',
      status: 200,
      body: {
        dutyTransfer: {
          subordinates: [
            { employeeId: manifest.dutySubordinate, receiverId: manifest.dutyReceiver, relation: 'direct' },
          ],
          orgRoles: [],
        },
      },
    }),
  ]);
  await dialog(page).locator('.ant-drawer-close').click();
  await openPerson(page, 'ZZ_F538_退休编辑员工');
  await dialog(page).getByRole('button', named('编辑')).click();
  await expect(
    dialog(page).getByRole('region', { name: '职责转交' }).getByText('ZZ_F538_新接收人', { exact: true }),
  ).toBeVisible();
});
