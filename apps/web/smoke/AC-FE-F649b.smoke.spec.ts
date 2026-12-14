import type { Page, Route } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { capture, choose, item, named, pickDate, save } from './contracts-fixtures.js';
import { departmentId, entryId, objectGrant, personId, setupEntries } from './entry-fixtures.js';

const otherId = '71000000-0000-4000-8000-000000000009';
async function prepare(page: Page, url: string, listed = false, before?: () => Promise<void>) {
  const state = await setupEntries(page, url);
  state.removed = !listed;
  const checked: string[] = [];
  await page.route('**/permission/me/objects/*', (route) => {
    checked.push(route.request().url());
    const grant = objectGrant(new URL(route.request().url()).pathname.split('/').at(-1)!);
    grant.buttons.push({ buttonCode: 'Employment.Create', level: 'detail' });
    grant.editableFields = [...grant.editableFields, 'kind', 'mode'];
    grant.viewableFields.push('mode', 'collectionStatus', 'materialStatus', 'status', 'required');
    return route.fulfill({ json: grant });
  });
  const people = [
    { id: personId, name: state.row.name, revision: 8 },
    { id: otherId, name: '合成入职乙', revision: 2 },
  ];
  const find = (url: string) => people.find((p) => url.includes(p.id))!;
  await page.route('**/employment/employees?*', (r) => r.fulfill({ json: { items: people } }));
  await page.route('**/employment/employees/*', (r) => r.fulfill({ json: find(r.request().url()) }));
  const department = { id: departmentId, name: '合成部门', children: [] };
  await page.route('**/org/organizations/tree**', (r) => r.fulfill({ json: { roots: [department] } }));
  const replies: number[] = [];
  await page.route('**/employees/*/businesses', (route) => {
    capture(state.writes, route.request());
    const status = replies.shift() ?? 201;
    const who = find(route.request().url());
    if (status === 409) who.revision++;
    if (status === 403) state.removed = true;
    if (status === 201) {
      state.removed = false;
      // 后端照常递增人员版本，无 employeeRevision 查看权时只在回执里裁掉该键（context.ts trimEmploymentResponse）。
      const employeeRevision = ++who.revision;
      const json = { id: entryId, employeeId: who.id, revision: 1, employeeRevision };
      if (state.hidden.includes('employeeRevision')) delete (json as Partial<typeof json>).employeeRevision;
      return route.fulfill({ status, json });
    }
    const code = status === 409 ? 'REVISION_CONFLICT' : 'FORBIDDEN';
    const details = { fieldErrors: { loginEmail: ['不可披露字段'] } };
    return route.fulfill({ status, json: { error: { code, message: '不可披露详情', details } } });
  });
  await page.reload();
  const button = (label: string) => page.getByRole('button', named(label));
  await expect(button('添加待入职')).toBeVisible();
  await before?.();
  if (listed) await page.getByRole('row').filter({ hasText: state.row.name }).getByRole('checkbox').check();
  await button('添加待入职').click();
  const dialog = page.getByRole('dialog');
  const person = (name = state.row.name) => choose(dialog, '人员', name);
  const refs = async () => {
    await person();
    await item(dialog, '待入职部门').locator('.ant-select-selector').click();
    await page.getByText(department.name, { exact: true }).click();
  };
  await refs();
  await pickDate(dialog, '计划入职日期', '2026-10-15');
  await choose(dialog, '雇佣关系', '内部员工');
  await item(dialog, '登录邮箱').getByRole('textbox').fill('entry@example.com');
  return { ...state, state, checked, replies, dialog, button, person, refs, submit: dialog.getByRole('button', save) };
}

test('F-649b 拒权不回显详情，冲突核对后显式提交，刷新后按状态查到', async ({ page, baseURL }) => {
  const { replies, dialog, submit, button, row, writes, reads, refs } = await prepare(page, baseURL!);
  replies.push(403, 409);
  await submit.click();
  await expect(dialog.getByText('暂无访问权限')).toBeVisible();
  await expect(page.getByText(/不可披露/)).toHaveCount(0);
  await refs();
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

test('F-649b 列表有数据时撤权：403 后清掉旧列表、选择与人员引用，重新核验权限后再读', async ({ page, baseURL }) => {
  const { replies, dialog, submit, row, reads, checked } = await prepare(page, baseURL!, true);
  replies.push(403);
  const listed = () => reads.filter((r) => r.includes('pending-entries')).length;
  const [readsBefore, checksBefore] = [listed(), checked.length];
  await submit.click();
  await expect(dialog.getByText('暂无访问权限')).toBeVisible();
  await expect.poll(() => checked.length).toBeGreaterThan(checksBefore);
  await expect.poll(listed).toBeGreaterThan(readsBefore);
  await expect(page.getByText(row.name)).toHaveCount(0);
  await expect(page.getByText(/不可披露/)).toHaveCount(0);
  await expect(page.locator('.ant-checkbox-checked')).toHaveCount(0);
  await expect(item(dialog, '登录邮箱').getByRole('textbox')).toHaveValue('entry@example.com');
});

const unavailable = { status: 503, json: { error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂不可用' } } };
// P2-1：条件复核失败暂停期间创建成功，写回执直接确认，不发列表查询；复核成功后的首次查询自然刷新（DEC-1268）。
test('F-649b 条件复核失败期间创建成功：直接确认关闭，恢复后只按仍有权条件查询一次', async ({ page, baseURL }) => {
  const lists: URLSearchParams[] = [];
  const filter = async (label: string, option: string) => {
    const control = page.getByRole('combobox', { name: label });
    await page.locator('.page-filters .ant-select').filter({ has: control }).click();
    await page.locator('.ant-select-dropdown:visible').getByTitle(option, { exact: true }).click();
  };
  const reload = page.getByRole('button', { name: '重新加载' });
  const collection = 'TenantBase.OnboardingCollection';
  const { submit, dialog, writes, row, button } = await prepare(page, baseURL!, false, async () => {
    await filter('信息采集状态', '未发起');
    await page.route('**/pending-entries?*', (route) => {
      const query = new URL(route.request().url()).searchParams;
      lists.push(query);
      if (!query.has('collectionStatus')) return route.fallback();
      return route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN' } } });
    });
    // 信息采集状态查看权被撤（来源对象无 status），材料复核第一次 503。
    await page.route(`**/permission/me/objects/${collection}`, (r) => r.fulfill({ json: objectGrant(collection) }));
    await filter('入职材料状态', '未交齐');
    await expect(reload).toBeVisible();
    await page.route('**/permission/me/objects/TenantBase.OnboardingMaterial', (r) => r.fulfill(unavailable), {
      times: 1,
    });
    await reload.click();
    await expect(page.getByText('权限复核失败，请重新加载')).toBeVisible();
  });
  const paused = lists.length;
  await submit.click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toHaveLength(1);
  expect(lists).toHaveLength(paused);
  await button('添加待入职').click();
  await expect(submit).toBeEnabled();
  await button('取消').click();
  await reload.click();
  await expect(page.getByRole('row').filter({ hasText: row.name })).toBeVisible();
  expect(lists.slice(paused).map((q) => Object.fromEntries(q))).toEqual([
    { view: 'all', page: '1', pageSize: '30', materialStatus: 'partial' },
  ]);
  expect(writes).toHaveLength(1);
});

const brokenChecks = [
  ['任职权限网络失败', 'TenantBase.EmploymentRecord', (r: Route) => r.abort('failed')],
  ['人员权限 503', 'TenantBase.Employee', (r: Route) => r.fulfill(unavailable)],
] as const;
for (const [label, code, fail] of brokenChecks) {
  test(`F-649b 403 后${label}：入口保持不可用，重新核验成功后按最新授权恢复`, async ({ page, baseURL }) => {
    const { replies, dialog, submit, row, writes, button, refs } = await prepare(page, baseURL!, true);
    replies.push(403);
    let failing = true;
    await page.route(`**/permission/me/objects/${code}`, (r) => (failing ? fail(r) : r.fallback()));
    const rechecked = page.waitForRequest(`**/permission/me/objects/${code}`);
    await submit.click();
    await rechecked;
    await expect(page.getByText(row.name)).toHaveCount(0);
    await expect(submit).toBeDisabled();
    await expect(button('添加待入职')).toBeDisabled();
    expect(writes).toHaveLength(1);
    const recheck = dialog.getByRole('button', named('重新核验权限'));
    failing = false;
    await recheck.click();
    await expect(submit).toBeEnabled();
    await refs();
    await submit.click();
    await expect(dialog).toHaveCount(0);
    expect(writes).toHaveLength(2);
  });
  test(`F-649b 403 后${label}，进个人设置再后退：未复核成功前入口仍禁用`, async ({ page, baseURL }) => {
    const { replies, submit, writes, button } = await prepare(page, baseURL!, true);
    replies.push(403);
    let failing = true;
    await page.route(`**/permission/me/objects/${code}`, (r) => (failing ? fail(r) : r.fallback()));
    const rechecked = page.waitForRequest(`**/permission/me/objects/${code}`);
    await submit.click();
    await rechecked;
    await expect(submit).toBeDisabled();
    await button('取消').click();
    await button('个人菜单').click();
    await page.getByRole('menuitem', { name: '个人设置' }).click();
    await expect(page).toHaveURL(/\/settings\/account/);
    await page.goBack();
    await expect(button('添加待入职')).toBeDisabled();
    await expect(button('重新核验权限')).toBeVisible();
    expect(writes).toHaveLength(1);
    failing = false;
    await button('重新核验权限').click();
    await expect(button('添加待入职')).toBeEnabled();
    await expect(button('重新核验权限')).toHaveCount(0);
  });
}

test('F-649b 冲突核对后改选人员，按新人员自己的版本提交', async ({ page, baseURL }) => {
  const { replies, submit, button, writes, person } = await prepare(page, baseURL!);
  replies.push(409);
  await submit.click();
  await button('重读最新版本').click();
  await button('已核对差异，继续编辑').click();
  await person('合成入职乙');
  await submit.click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes.map((w) => [w.path.split('/').at(-2), w.revision])).toEqual([
    [personId, '8'],
    [otherId, '2'],
  ]);
});

test('F-649b 提交前读不到人员版本：提示尚未发送命令，不发创建', async ({ page, baseURL }) => {
  const { submit, dialog, writes } = await prepare(page, baseURL!);
  await page.route('**/employment/employees/' + personId, (r) => r.fulfill({ json: { id: personId, name: 'x' } }));
  await submit.click();
  await expect(dialog.getByText(/尚未发送命令/)).toBeVisible();
  await expect(dialog.getByText(/结果尚未确认/)).toHaveCount(0);
  expect(writes).toHaveLength(0);
});

const misses = [
  ['人员详情 503', (r: Route) => r.fulfill(unavailable)],
  ['回执缺 revision', (r: Route) => r.fulfill({ json: { id: personId, name: 'x' } })],
] as const;
for (const [label, miss] of misses) {
  test(`F-649b 查询确认失败后同人重提，${label}：提示尚未发送命令`, async ({ page, baseURL }) => {
    const { replies, submit, button, writes, dialog } = await prepare(page, baseURL!);
    replies.push(503);
    await submit.click();
    await expect.poll(() => writes.length).toBe(1);
    const commandId = writes[0]!.command!;
    await page.route(`**/commands/${commandId}/result`, (r) => r.fulfill({ json: { commandId, status: 'failed' } }));
    await button('查询结果').click();
    await expect(submit).toBeEnabled();
    await page.route('**/employment/employees/' + personId, miss);
    await submit.click();
    await expect(dialog.getByText(/尚未发送命令/)).toBeVisible();
    expect(writes).toHaveLength(1);
  });
}

test('F-649b 成功回执裁剪人员版本时回读确认，只创建一次并刷新', async ({ page, baseURL }) => {
  const { submit, dialog, writes, row, hidden } = await prepare(page, baseURL!);
  hidden.push('employeeRevision');
  await submit.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('row').filter({ hasText: row.name })).toBeVisible();
  expect(writes).toHaveLength(1);
});

// r2 P2-3：查询在途时关闭重开，防重锁跟着页面而不是弹窗；查询结果与列表刷新分别放行。
for (const reopen of [false, true])
  test(`F-649b 查询确认成功后到刷新关闭前不能再次提交${reopen ? '（查询在途时关闭重开）' : ''}`, async ({
    page,
    baseURL,
  }) => {
    const { replies, submit, button, writes, dialog, state } = await prepare(page, baseURL!);
    replies.push(503);
    await submit.click();
    // 保存禁用不代表创建请求已捕获（busy 早于人员版本读取），先等到 POST 再取命令 ID。
    await expect.poll(() => writes.length).toBe(1);
    const commandId = writes[0]!.command!;
    let [release, answer] = [() => {}, () => {}];
    const gate = new Promise<void>((resolve) => (release = resolve));
    const answered = new Promise<void>((resolve) => (answer = resolve));
    await page.route('**/pending-entries?*', async (r) => {
      await gate;
      await r.fallback();
    });
    await page.route(`**/commands/${commandId}/result`, async (r) => {
      await answered;
      await r.fulfill({ json: { commandId, status: 'succeeded' } });
    });
    state.removed = false;
    const asked = page.waitForRequest(/\/result$/);
    await button('查询结果').click();
    await asked;
    if (reopen) {
      await button('取消').click();
      await expect(dialog).toHaveCount(0);
      await button('添加待入职').click();
      await expect(dialog).toBeVisible();
    }
    const listing = page.waitForRequest(/pending-entries\?/);
    answer();
    await listing;
    await submit.click({ timeout: 1500 }).catch(() => {});
    release();
    await expect(dialog).toHaveCount(0);
    expect(writes).toHaveLength(1);
  });

test('F-649b 未知时重开仍锁定，回查后原命令重放，确认失败后换键重提', async ({ page, baseURL }) => {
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
