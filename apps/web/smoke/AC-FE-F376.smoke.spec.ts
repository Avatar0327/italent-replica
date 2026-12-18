import type { Page, Request } from '@playwright/test';
import { test, expect, employee } from './fixtures.js';
import { applicationId, business, employeeRevision, manager, openDetail, rows, setup } from './intern-fixtures.js';
import { choose } from './contracts-fixtures.js';
import {
  company,
  editor,
  fillCreate,
  openCreate,
  receipt as createReceipt,
  saveCreate,
  sent,
  setupCreate,
} from './intern-create-fixtures.js';
import { chooseProvince, routeProvinces } from './province-fixtures.js';

// F-376（F-285 R3 P2-R3-F1）：已发出的写命令照常确认，但离页 / 期间发生导航后，迟到回调不得再导航。
const dialog = (page: Page) => page.getByRole('dialog', { name: '实习转正申请', exact: true });
const heading = (page: Page) => page.getByRole('heading', { name: '实习生', exact: true });
const posted = (request: Request) => ({ body: request.postDataJSON() as Record<string, unknown> });

/** 与站内进入等价的同文档历史：先在 /staff，再 PUSH 进入 entry（History API + router popstate）。 */
async function enterFrom(page: Page, from: string, entry = '/interns') {
  await page.evaluate((path) => {
    history.replaceState({ ...history.state, key: 'f376-from' }, '', path);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  }, from);
  await page.evaluate((path) => {
    const old = history.state as { idx?: number } | null;
    history.pushState({ ...old, key: 'f376-entry', idx: (old?.idx ?? 0) + 1 }, '', path);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  }, entry);
  await expect(heading(page)).toBeVisible();
}

/** 实习转正申请两步真实回执（POST 创建 → submit），提交后的本单 GET 回读可受控挂起。 */
async function application(page: Page, from = '/staff', withProvince = false) {
  const extraFields = withProvince ? ['placeRegionCode'] : [];
  const extraEditableFields = [...extraFields];
  const readOnlyFields: string[] = [];
  const fixture = await setup(page, { extraFields, extraEditableFields, readOnlyFields });
  if (withProvince) {
    fixture.server.record.placeRegionCode = '110000';
    await routeProvinces(page);
  }
  const created: ReturnType<typeof posted>[] = [];
  const submitted: ReturnType<typeof posted>[] = [];
  const state = {
    submitted: false,
    hold: false,
    release: undefined as (() => void) | undefined,
    holdCreate: false,
    releaseCreate: undefined as (() => void) | undefined,
    revokeProvince(...fields: string[]) {
      extraEditableFields.pop();
      readOnlyFields.push(...fields);
    },
  };
  const receipt = (status: string, revision: number) =>
    business('intern_regularization', {
      id: applicationId,
      status,
      revision,
      mode: 'application',
      probation: false,
      probationMonths: null,
      probationEndDate: null,
      ...created.at(-1)?.body,
    });
  await page.route(`**/employment/employees/${employee}/businesses`, async (route) => {
    created.push(posted(route.request()));
    if (!extraEditableFields.length && Object.hasOwn((created.at(-1)?.body.fields ?? {}) as object, 'placeRegionCode'))
      return route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN', message: '字段编辑权已撤销' } } });
    if (state.holdCreate) await new Promise<void>((resolve) => (state.releaseCreate = resolve));
    fixture.server.employeeRevision = employeeRevision + 1;
    return route.fulfill({ status: 201, json: receipt('draft', 1) });
  });
  await page.route(`**/employment/businesses/${applicationId}`, async (route) => {
    if (state.submitted && state.hold) await new Promise<void>((resolve) => (state.release = resolve));
    await route.fulfill({ json: state.submitted ? receipt('in_review', 2) : receipt('draft', 1) });
  });
  await page.route(`**/employment/businesses/${applicationId}/submit`, (route) => {
    submitted.push(posted(route.request()));
    state.submitted = true;
    return route.fulfill({ json: receipt('in_review', 2) });
  });
  await page.route('**/employment/interns?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    const view = query.get('view') ?? 'interning';
    // 提交后只有实习转正中有本单（revision 2）；提交前各视图按夹具一行
    const converting = view === 'converting' ? [{ ...rows.converting, revision: 2 }] : [];
    const items = state.submitted ? converting : [rows[view as keyof typeof rows]];
    return route.fulfill({ json: { items, page: Number(query.get('page')), pageSize: 30, hasDataPermission: true } });
  });
  await enterFrom(page, from);
  await openDetail(page, 'interning');
  await page.getByRole('button', { name: '实习转正申请', exact: true }).click();
  const input = dialog(page).locator('.ant-form-item').filter({ hasText: '实习转正日期' }).locator('input');
  await input.fill('2026-10-16');
  await input.press('Enter');
  await dialog(page).locator('.ant-modal-title').click();
  await dialog(page).getByRole('radio', { name: '否', exact: true }).check();
  return { created, submitted, state };
}

test('AC-HA-F605-05 实习转正申请可清空当前工作地省份，提交已有单时不重写', async ({ page }) => {
  const { created, submitted } = await application(page, '/staff', true);
  const form = dialog(page);
  const select = form.getByRole('combobox', { name: '工作地省份' });
  await expect(select).toBeVisible();
  await expect(form.getByText('北京市', { exact: true })).toBeVisible();
  const item = form.locator('.ant-form-item').filter({ has: page.getByRole('combobox', { name: '工作地省份' }) });
  await item.locator('.ant-select').hover();
  await item.locator('.ant-select-clear').click();
  await form.getByRole('button', { name: /提\s*交$/ }).click();
  await expect(page.getByText('实习转正申请提交成功')).toBeVisible();
  expect(created).toHaveLength(1);
  expect(created[0]!.body.fields).toHaveProperty('placeRegionCode', null);
  expect(submitted).toEqual([{ body: {} }]);
});

test('AC-HA-F605-05 拒权清理：实习转正申请不显示旧省份，重提不写省份', async ({ page }) => {
  const { created, state } = await application(page, '/staff', true);
  const form = dialog(page);
  const select = form.getByRole('combobox', { name: '工作地省份' });
  await chooseProvince(page, select, '广东省');
  state.revokeProvince();
  const submit = form.getByRole('button', { name: /提\s*交$/ });
  await submit.click();
  await expect.poll(() => created[0]?.body.fields).toHaveProperty('placeRegionCode', '440000');
  await expect(select).toHaveCount(0);
  await expect(form.getByText('广东省', { exact: true })).toHaveCount(0);
  await expect(form.getByText('北京市', { exact: true })).toBeVisible();
  await submit.click();
  await expect(page.getByText('实习转正申请提交成功')).toBeVisible();
  expect(created).toHaveLength(2);
  expect(created[1]!.body.fields).not.toHaveProperty('placeRegionCode');
});

test('AC-HA-F605-05 拒权回填：实习转正申请撤直线经理编辑权，回填为空且重提不写', async ({ page }) => {
  const { created, submitted, state } = await application(page, '/staff', true);
  const form = dialog(page);
  const province = form.getByRole('combobox', { name: '工作地省份' });
  const managerSelect = form.getByRole('combobox', { name: '直线经理' });
  const submit = form.getByRole('button', { name: /提\s*交$/ });
  await chooseProvince(page, province, '广东省');
  await choose(form, '直线经理', '合成经理');
  state.revokeProvince('directManagerId');
  await submit.click();
  await expect
    .poll(() => created[0]?.body.fields)
    .toMatchObject({
      placeRegionCode: '440000',
      directManagerId: manager,
    });
  await expect(province).toHaveCount(0);
  await expect(managerSelect).toBeDisabled();
  await expect(form.getByText('合成经理', { exact: true })).toHaveCount(0);
  await submit.click();
  await expect(page.getByText('实习转正申请提交成功')).toBeVisible();
  expect(created).toHaveLength(2);
  expect(created[1]!.body.fields).not.toHaveProperty('placeRegionCode');
  expect(created[1]!.body.fields).not.toHaveProperty('directManagerId');
  expect(submitted).toEqual([{ body: {} }]);
});

test('AC-HA-F605-05 拒权重读：实习员工回读 503，重试前锁定且不显示撤编经理', async ({ page }) => {
  const { created, submitted, state } = await application(page, '/staff', true);
  const form = dialog(page);
  const select = form.getByRole('combobox', { name: '工作地省份' });
  const submit = form.getByRole('button', { name: /提\s*交$/ });
  await chooseProvince(page, select, '广东省');
  await choose(form, '直线经理', '合成经理');
  state.revokeProvince('directManagerId');
  let fail = true;
  const records = `/employment/employees/${employee}/records`;
  await page.route(`**${records}?*`, (route) => (fail ? route.fulfill({ status: 503 }) : route.fallback()));
  const readFailure = page.waitForResponse((response) => response.url().includes(records) && response.status() === 503);
  await submit.click();
  await readFailure;
  await expect(form.getByText('合成经理', { exact: true })).toHaveCount(0);
  await expect(submit).toBeDisabled();
  await expect(form.getByText('读取最新记录失败，请重读后再提交')).toBeVisible();
  expect(created).toHaveLength(1);
  expect(submitted).toHaveLength(0);
  fail = false;
  await form.getByRole('button', { name: /重\s*读/ }).click();
  await expect(form.getByText('北京市', { exact: true })).toBeVisible();
  await expect(form.getByText('合成经理', { exact: true })).toHaveCount(0);
  await submit.click();
  await expect(page.getByText('实习转正申请提交成功')).toBeVisible();
  expect(created[1]!.body.fields).not.toHaveProperty('placeRegionCode');
  expect(created[1]!.body.fields).not.toHaveProperty('directManagerId');
  expect(submitted).toEqual([{ body: {} }]);
});

/** 提交后等到本单回读确实在途（挂起中）。 */
async function submitAndHold(page: Page, state: { hold: boolean; release?: () => void }) {
  state.hold = true;
  await dialog(page)
    .getByRole('button', { name: /提\s*交$/ })
    .click();
  await expect.poll(() => !!state.release).toBe(true);
}

test('AC-FE-F376-01 本单回读在途时后退离开，迟到成功不把用户拉回实习转正中', async ({ page }) => {
  const { created, submitted, state } = await application(page);
  await submitAndHold(page, state);
  await page.goBack();
  await expect(heading(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/staff$/);
  state.release!();
  await expect(page.getByText('实习转正申请提交成功')).toBeVisible();
  await expect(page).toHaveURL(/\/staff$/);
  await expect(heading(page)).toHaveCount(0);
  expect(created).toHaveLength(1);
  expect(submitted).toHaveLength(1);
});

test('AC-FE-F376-02 回读在途时页内后退换了视图，迟到成功不再切回实习转正中', async ({ page }) => {
  const { created, submitted, state } = await application(page, '/interns?view=converted');
  await submitAndHold(page, state);
  await page.goBack();
  await expect(page).toHaveURL(/\/interns\?view=converted$/);
  await expect(page.getByRole('button', { name: '已转正', exact: true })).toHaveAttribute('aria-pressed', 'true');
  state.release!();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByText('实习转正申请提交成功')).toBeVisible();
  await expect(page).toHaveURL(/\/interns\?view=converted$/);
  await expect(page.getByRole('button', { name: '已转正', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(created).toHaveLength(1);
  expect(submitted).toHaveLength(1);
});

test('AC-FE-F376-03 正向：页面仍在时回读返回，照常切到实习转正中并定位', async ({ page }) => {
  const { created, submitted, state } = await application(page);
  await submitAndHold(page, state);
  state.release!();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/interns\?view=converting$/);
  await expect(page.getByRole('button', { name: '实习转正中', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('cell', { name: '审批中', exact: true })).toBeVisible();
  expect(created).toHaveLength(1);
  expect(submitted).toHaveLength(1);
});

test('AC-FE-F376-05 回读在途时页内后退再前进（a→b→a），迟到成功不按旧票据切视图', async ({ page }) => {
  const { created, submitted, state } = await application(page, '/interns?view=converted');
  await submitAndHold(page, state);
  await page.goBack();
  await expect(page).toHaveURL(/\/interns\?view=converted$/);
  await expect(page.getByRole('button', { name: '已转正', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.goForward();
  await expect(page).toHaveURL(/\/interns$/);
  state.release!();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByText('实习转正申请提交成功')).toBeVisible();
  await expect(page).toHaveURL(/\/interns$/);
  expect(created).toHaveLength(1);
  expect(submitted).toHaveLength(1);
});

test('AC-FE-F376-06 第一步建草稿在途时页内后退，自动提交第二步后不再切回实习转正中', async ({ page }) => {
  const { created, submitted, state } = await application(page, '/interns?view=converted');
  state.holdCreate = true;
  await dialog(page)
    .getByRole('button', { name: /提\s*交$/ })
    .click();
  await expect.poll(() => !!state.releaseCreate).toBe(true);
  await page.goBack();
  await expect(page).toHaveURL(/\/interns\?view=converted$/);
  await expect(page.getByRole('button', { name: '已转正', exact: true })).toHaveAttribute('aria-pressed', 'true');
  state.releaseCreate!();
  await expect(page.getByText('实习转正申请提交成功')).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/interns\?view=converted$/);
  await expect(page.getByRole('button', { name: '已转正', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(created).toHaveLength(1);
  expect(submitted).toHaveLength(1);
});

test('AC-FE-F376-04 新增实习生保存在途时后退离开，迟到回执不跳到待入职', async ({ page }) => {
  const state = await setupCreate(page);
  let release: (() => void) | undefined;
  await page.route('**/employment/interns', async (route) => {
    state.requests.push(sent(route.request()));
    await new Promise<void>((resolve) => (release = resolve));
    await route.fulfill({
      status: 201,
      json: createReceipt({
        view: 'pendingEntry',
        contract: { stage: 'pending', id: null, startDate: '2026-11-01', endDate: '2027-10-11', companyId: company },
      }),
    });
  });
  await enterFrom(page, '/staff');
  await openCreate(page);
  await fillCreate(page, true);
  await saveCreate(page).click();
  await expect.poll(() => !!release).toBe(true);
  await page.goBack();
  await expect(heading(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/staff$/);
  release!();
  await expect(page.getByText('新增实习生成功')).toBeVisible();
  await expect(page).toHaveURL(/\/staff$/);
  await expect(editor(page)).toHaveCount(0);
  expect(state.requests).toHaveLength(1);
});
