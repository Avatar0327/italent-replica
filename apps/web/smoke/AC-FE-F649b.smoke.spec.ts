import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { capture, choose, item, named, pickDate, save } from './contracts-fixtures.js';
import { departmentId, entryId, objectGrant, personId, setupEntries } from './entry-fixtures.js';

async function prepare(page: Page, url: string) {
  const state = await setupEntries(page, url);
  state.removed = true;
  await page.route('**/permission/me/objects/*', (route) => {
    const grant = objectGrant(new URL(route.request().url()).pathname.split('/').at(-1)!);
    grant.buttons.push({ buttonCode: 'Employment.Create', level: 'detail' });
    grant.editableFields = [...grant.editableFields, 'kind', 'mode'];
    grant.viewableFields.push('mode', 'collectionStatus', 'materialStatus', 'status', 'required');
    return route.fulfill({ json: grant });
  });
  const employee = { id: personId, name: state.row.name, revision: 8 };
  await page.route('**/employment/employees?*', (r) => r.fulfill({ json: { items: [employee] } }));
  await page.route('**/employment/employees/' + personId, (r) => r.fulfill({ json: employee }));
  const department = { id: departmentId, name: '合成部门', children: [] };
  await page.route('**/org/organizations/tree**', (r) => r.fulfill({ json: { roots: [department] } }));
  const replies: number[] = [];
  await page.route('**/employees/*/businesses', (route) => {
    capture(state.writes, route.request());
    const status = replies.shift() ?? 201;
    if (status === 409) employee.revision++;
    if (status === 201) {
      state.removed = false;
      return route.fulfill({ status, json: { id: entryId, employeeId: personId, revision: 1, employeeRevision: 10 } });
    }
    const code = status === 409 ? 'REVISION_CONFLICT' : 'FORBIDDEN';
    const details = { fieldErrors: { loginEmail: ['不可披露字段'] } };
    return route.fulfill({ status, json: { error: { code, message: '不可披露详情', details } } });
  });
  await page.reload();
  const button = (label: string) => page.getByRole('button', named(label));
  await expect(button('添加待入职')).toBeVisible();
  await button('添加待入职').click();
  const dialog = page.getByRole('dialog');
  await choose(dialog, '人员', employee.name);
  await pickDate(dialog, '计划入职日期', '2026-10-15');
  await item(dialog, '待入职部门').locator('.ant-select-selector').click();
  await page.getByText(department.name, { exact: true }).click();
  await choose(dialog, '雇佣关系', '内部员工');
  await item(dialog, '登录邮箱').getByRole('textbox').fill('entry@example.com');
  return { ...state, replies, dialog, button, submit: dialog.getByRole('button', save) };
}

test('F-649b 拒权不回显详情，冲突核对后显式提交，刷新后按状态查到', async ({ page, baseURL }) => {
  const { replies, dialog, submit, button, row, writes, reads } = await prepare(page, baseURL!);
  replies.push(403, 409);
  await submit.click();
  await expect(dialog.getByText('暂无访问权限')).toBeVisible();
  await expect(page.getByText(/不可披露/)).toHaveCount(0);
  await submit.click();
  await button('重读最新版本').click();
  await button('已核对差异，继续编辑').click();
  expect(writes).toHaveLength(2);
  await submit.click();
  const found = page.getByRole('row').filter({ hasText: row.name });
  await expect(found).toBeVisible();
  expect(writes.map((w) => w.revision)).toEqual(['8', '8', '9']);
  expect(writes[2]).toMatchObject({
    path: `/api/tenant/employment/employees/${personId}/businesses`,
    method: 'POST',
    command: expect.any(String),
    body: { kind: 'hire', mode: 'direct', pendingEntry: true, fields: { departmentId, employType: 'internal' } },
  });
  await page.locator('.entry-status-filter').first().click();
  await page.getByTitle('未发起', { exact: true }).click();
  await expect.poll(() => reads.join(' ')).toContain('collectionStatus=not_started');
  await expect(found).toBeVisible();
});

test('F-649b 结果未知时锁定，按原命令查询确认失败后由用户显式重提', async ({ page, baseURL }) => {
  const { replies, submit, button, writes, row } = await prepare(page, baseURL!);
  replies.push(503);
  await submit.click();
  await expect(submit).toBeDisabled();
  const commandId = writes[0]!.command!;
  await page.route(`**/commands/${commandId}/result`, (r) => r.fulfill({ json: { commandId, status: 'failed' } }));
  await button('查询结果').click();
  await submit.click();
  await expect(page.getByRole('row').filter({ hasText: row.name })).toBeVisible();
  expect(writes.map((w) => w.command)).toEqual([commandId, expect.not.stringMatching(commandId)]);
});

test('F-649b 未知时重开仍锁定，回查后原命令重放，确认失败后换键重提', async ({ page, baseURL }) => {
  test.skip(true, 'F-649b-b2 实现');
  const { replies, submit, button, writes, row } = await prepare(page, baseURL!);
  replies.push(503, 503);
  await submit.click();
  await button('取消').click();
  await button('添加待入职').click();
  await expect(submit).toBeDisabled();
  await button('回查原单').click();
  await button('按原命令重发').click();
  await expect.poll(() => writes[1]).toEqual(writes[0]);
  const commandId = writes[0]!.command;
  await page.route(`**/commands/${commandId}/result`, (r) => r.fulfill({ json: { commandId, status: 'failed' } }));
  await button('查询结果').click();
  await submit.click();
  await expect(page.getByRole('row').filter({ hasText: row.name })).toBeVisible();
  expect(writes[2]!.command).not.toBe(commandId);
});

test('F-649b 无新增权时全部与今日均无按钮', async ({ page, baseURL }) => {
  const state = await setupEntries(page, baseURL!);
  await expect(page.getByText(state.row.name, { exact: true })).toBeVisible();
  await expect(page.getByText('添加待入职', { exact: true })).toHaveCount(0);
  await page.getByRole('tab', { name: '今日待入职' }).click();
  await expect(page.getByText('添加待入职', { exact: true })).toHaveCount(0);
});
