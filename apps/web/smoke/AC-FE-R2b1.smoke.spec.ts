import { test, expect, snapshotFixture, tenant, user } from './fixtures.js';
import type { Page } from '@playwright/test';
import { listFixture, offerFields, offerPermission, offerRow } from './offer-list-fixture.js';

const named = (name: string) => ({ name, exact: true });
const failures = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page, baseURL }) => {
  const unexpected: string[] = [];
  failures.set(page, unexpected);
  page.on('pageerror', (error) => unexpected.push(error.message));
  page.on('request', (request) => {
    if (request.url().includes('/api/') && request.method() !== 'GET') unexpected.push(request.url());
  });
  await page.context().addCookies([
    { name: 'italent_demo_tenant', value: tenant, url: baseURL! },
    { name: 'italent_demo_user', value: user, url: baseURL! },
  ]);
  await page.route('**/permission/me/objects/**', (route) => route.fulfill({ json: offerPermission }));
  await page.route('**/api/tenant/offers**', (route) => {
    const url = new URL(route.request().url());
    const view = url.searchParams.get('view') ?? 'pending';
    const row = {
      ...Object.fromEntries(offerFields.map((field) => [field, null])),
      ...offerRow,
      status: ['unsubmitted', 'approving', 'approved', 'all'].includes(view) ? 'pending' : view,
    };
    if (url.pathname.endsWith(offerRow.id)) return route.fulfill({ json: offerRow });
    const count = url.searchParams.get('pageSize') === '1';
    const second = url.searchParams.get('page') === '2';
    const filtered = url.searchParams.has('name');
    const items = Array.from({ length: count || filtered ? 1 : second ? 2 : 15 }, (_, index) => ({
      ...row,
      id: index ? `40000000-0000-4000-8000-${String(index).padStart(12, '0')}` : offerRow.id,
      name: index ? `合成分页候选人${index}` : offerRow.name,
    }));
    return route.fulfill({ json: { ...listFixture(items), total: filtered ? 1 : 17 } });
  });
});
test.afterEach(async ({ page }) => {
  expect(failures.get(page)).toEqual([]);
});
async function open(page: Page) {
  await page.goto('/offers');
  await expect(page.getByRole('heading', named('Offer管理'))).toBeVisible();
  await expect(page.getByRole('button', named(offerRow.name))).toBeVisible();
}
async function view(page: Page, name: string) {
  if (['未发起审批', '审批中', '审批通过'].includes(name)) {
    await page.getByRole('button', named('待发二级视图')).click();
    await page.getByRole('menuitem', named(name)).click();
  } else await page.getByRole('button', named(name)).click();
  await expect(page.getByRole('button', named(offerRow.name))).toBeVisible();
}
async function menu(page: Page) {
  await page.getByRole('row').filter({ hasText: offerRow.name }).getByRole('button', named('行操作')).click();
  return page.getByRole('menu').last();
}

test('AC-FE-R2b1-01 十视图与列宽保留，列表不再标演示数据', async ({ page }) => {
  await open(page);
  expect(Math.round((await page.getByRole('columnheader', named('个人邮箱')).boundingBox())!.width)).toBe(140);
  await expect(page.locator('.offers-page').getByText('演示数据', { exact: true })).toHaveCount(0);
  for (const [name, column] of [
    ['待发Offer', '当前审批人'],
    ['未发起审批', '批量发起审批结果'],
    ['审批中', '当前审批节点'],
    ['审批通过', '面试评价'],
    ['已发Offer', 'Offer发送日期'],
    ['已接受Offer', '接受offer日期'],
    ['已拒绝Offer', '拒绝原因备注'],
    ['已入职Offer', '入职日期'],
    ['全部Offer', 'offer状态'],
    ['失效Offer', '失效时间'],
  ]) {
    await view(page, name!);
    await expect(page.getByRole('columnheader', named(column!))).toHaveCount(1);
  }
});
test('AC-FE-R2b1-02 转移和失效服从服务端行操作且只读，不再开放演示提交', async ({ page }) => {
  await open(page);
  const items = await menu(page);
  await expect(items.getByRole('menuitem', named('转移状态'))).toHaveAttribute('aria-disabled', 'true');
  await expect(items.getByRole('menuitem', named('失效Offer'))).toHaveAttribute('aria-disabled', 'true');
});
test('AC-FE-R2b1-03 工具栏写操作禁用，不创建写请求', async ({ page }) => {
  await open(page);
  await view(page, '已发Offer');
  await expect(page.locator('.page-heading').getByRole('button', named('转移状态'))).toBeDisabled();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
test('AC-FE-R2b1-04 详情独立读取，保留分区与拒绝历史隐藏边界', async ({ page }) => {
  await open(page);
  await page.getByRole('button', named(offerRow.name)).click();
  const detail = page.getByRole('dialog');
  await expect(detail).toContainText('合同信息');
  await expect(detail).not.toContainText('拒绝offer时间');
  await expect(detail).not.toContainText('拒绝原因');
});
test('AC-FE-R2b1-05 查看行操作打开真实详情，关闭后列表仍在', async ({ page }) => {
  await open(page);
  await (await menu(page)).getByRole('menuitem', named('查看Offer')).click();
  await expect(page.getByRole('dialog')).toContainText(offerRow.departmentFullName);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', named(offerRow.name))).toBeVisible();
});
test('AC-FE-R2b1-06 设置21项没有可编辑控件或写入口', async ({ page }) => {
  const fields = ['preparationItems', 'addSchemes', 'entryEmailRules', 'integrationSchemes', 'materialRules'];
  await page.route('**/objects/TenantBase.EmploymentSettings', (route) =>
    route.fulfill({
      json: { ...offerPermission, objectCode: 'TenantBase.EmploymentSettings', viewableFields: fields },
    }),
  );
  const paths = ['preparation-items', 'add-schemes', 'entry-email-rules', 'integration/schemes', 'material-rules'];
  const titles = ['入职准备事项', '扫码添加待入职方案', '生成邮箱规则', '新员工融入设置', '材料设置'];
  for (const path of ['offers/dictionaries/refusal-reasons', ...paths]) {
    const key = path === 'entry-email-rules' ? 'entryEmailRules' : 'items';
    await page.route(`**/${path}`, (r) => r.fulfill({ json: { [key]: [{ id: 'r1', name: `测试-${path}` }] } }));
  }
  await open(page);
  await page.getByRole('link', named('入职设置')).click();
  const nav = page.getByRole('navigation', named('设置目录'));
  await expect(nav.getByRole('button')).toHaveCount(21);
  const summary = page.getByRole('region', named('设置摘要'));
  await expect(summary).toContainText('测试-offers/dictionaries/refusal-reasons');
  await expect(page.locator('.offers-page')).not.toContainText('演示数据');
  await page.screenshot({ animations: 'disabled', path: '../../.demo/fer2b1-settings.png' });
  for (const button of await nav.getByRole('button').all()) {
    await button.click();
    const content = page.getByRole('region', named('设置摘要'));
    const index = titles.indexOf((await button.textContent())!);
    if (index >= 0) await expect(content).toContainText(`测试-${paths[index]}`);
    await expect(content).not.toContainText(/合成|原站|HSoffer|自动催办入职准备事项开/);
    if ((await button.textContent()) === '入职信息采集规则')
      await expect(content.getByRole('button', { name: /采集链接.*v1\.1 提供/ })).toBeDisabled();
    await expect(
      content.locator('input:not([disabled]), textarea:not([disabled]), select:not([disabled])'),
    ).toHaveCount(0);
    await expect(content.getByRole('button', { name: /新建|编辑|删除|保存|启用|停用/ })).toHaveCount(0);
  }
  await nav.getByRole('button', named('Offer管理授权模式')).click();
  await expect(page.getByRole('region', named('设置摘要'))).toContainText('仅按管理单元授权');
});

test('AC-FE-F650d-R2-1 OF-R8 保留同步规则字段，未读取的值逐行显示占位', async ({ page }) => {
  await page.goto('/offers/settings');
  await page.getByRole('button', named('Offer同步规则')).click();
  const summary = page.getByRole('region', named('设置摘要'));
  for (const label of ['在职实习生正式Offer同步待入职', '同步时机', '其他同步时机', 'Offer自动同步待入职']) {
    const row = summary.getByRole('row').filter({ has: page.getByText(label, { exact: true }) });
    await expect(row.locator('.ant-descriptions-item-content')).toHaveText('--');
  }
});

test('AC-FE-F650d-R2-2 直达设置等待 Offer 明细期间显示加载，200 前后从未显示拒权', async ({ page }) => {
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.body?.textContent?.includes('暂无访问权限')) document.documentElement.dataset.sawDenial = 'yes';
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  await page.route('**/permission/me/snapshot', (r) =>
    r.fulfill({
      json: {
        ...snapshotFixture,
        apps: snapshotFixture.apps.map((app) => ({
          ...app,
          entryObjects: app.app === 'transfer' ? [...app.entryObjects, offerPermission.objectCode] : app.entryObjects,
        })),
      },
    }),
  );
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  const url = '**/objects/TenantBase.Offer';
  await page.route(url, async (r) => {
    await wait;
    await r.fulfill({ json: offerPermission });
  });
  try {
    await Promise.all([page.waitForRequest(url), page.goto('/offers/settings')]);
    await expect(page.locator('.offers-page')).toContainText('正在加载…');
    await expect(page.getByRole('navigation', named('设置目录'))).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.getByRole('navigation', named('设置目录'))).toBeVisible();
  expect(await page.locator('html').getAttribute('data-saw-denial')).toBeNull();
});

test('AC-FE-F650d-R2-3 任职设置权限 500 只影响五项，局部重试不重载 Offer 字典', async ({ page }) => {
  let attempts = 0;
  let dictionaries = 0;
  let unavailable = true;
  const reads: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (/\/(preparation-items|add-schemes|entry-email-rules|integration\/schemes|material-rules)$/.test(path))
      reads.push(path);
  });
  await page.route('**/offers/dictionaries/refusal-reasons', (r) => {
    dictionaries++;
    return r.fulfill({ json: { items: [{ id: 'r1', name: '测试拒绝原因' }] } });
  });
  await page.route('**/objects/TenantBase.EmploymentSettings', (r) => {
    attempts++;
    if (unavailable) return r.fulfill({ status: 500, json: { error: { message: '内部错误细节' } } });
    return r.fulfill({
      json: { ...offerPermission, objectCode: 'TenantBase.EmploymentSettings', viewableFields: ['materialRules'] },
    });
  });
  await page.goto('/offers/settings');
  const retry = page.getByRole('button', named('重新加载'));
  await expect(retry).toBeVisible();
  const nav = page.getByRole('navigation', named('设置目录'));
  await expect(nav).toBeVisible();
  await expect(page.getByText('测试拒绝原因')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('内部错误细节');
  const titles = ['入职准备事项', '扫码添加待入职方案', '生成邮箱规则', '新员工融入设置', '材料设置'];
  for (const title of titles) await expect(nav.getByRole('button', named(title))).toBeDisabled();
  const expected = { attempts: attempts + 1, dictionaries, reads: [] };
  unavailable = false;
  await retry.click();
  await expect(nav.getByRole('button', named('材料设置'))).toBeEnabled();
  await expect(nav.getByRole('button', named('生成邮箱规则'))).toBeDisabled();
  await expect(retry).toHaveCount(0);
  await expect(page.getByText('测试拒绝原因')).toBeVisible();
  expect({ attempts, dictionaries, reads }).toEqual(expected);
});

for (const [status, code, text] of [
  [401, 'UNAUTHENTICATED', '请选择演示身份或提供会话上下文'],
  [403, 'TENANT_NOT_MEMBER', '加载失败，请稍后重试'],
  [403, 'TENANT_UNAVAILABLE', '加载失败，请稍后重试'],
] as const)
  test(`AC-FE-F650d-R3 任职设置权限 500 后重试遇 ${code}，交回全局错误并保留恢复入口`, async ({ page }) => {
    let reply = 500;
    await page.route('**/offers/dictionaries/refusal-reasons', (r) =>
      r.fulfill({ json: { items: [{ id: 'r1', name: '测试拒绝原因' }] } }),
    );
    const objectCode = 'TenantBase.EmploymentSettings';
    await page.route(`**/objects/${objectCode}`, (r) => {
      if (reply === 200) return r.fulfill({ json: { ...offerPermission, objectCode } });
      return r.fulfill({ status: reply, json: { error: { code: reply === 500 ? 'INTERNAL' : code } } });
    });
    await page.goto('/offers/settings');
    const nav = page.getByRole('navigation', named('设置目录'));
    const retry = page.getByRole('button', named('重新加载'));
    await expect(page.getByText('测试拒绝原因')).toBeVisible();
    reply = status;
    await retry.click();
    await expect(page.locator('.shell-workspace')).toContainText(text);
    await expect(nav).toHaveCount(0);
    await expect(page.getByText('测试拒绝原因')).toHaveCount(0);
    reply = 200;
    await retry.click();
    await expect(nav).toBeVisible();
    await expect(retry).toHaveCount(0);
  });

for (const [status, code, text] of [
  [401, 'UNAUTHENTICATED', '请选择演示身份或提供会话上下文'],
  [403, 'TENANT_NOT_MEMBER', '加载失败，请稍后重试'],
  [403, 'TENANT_UNAVAILABLE', '加载失败，请稍后重试'],
  [400, 'TENANT_CONTEXT_REQUIRED', '加载失败，请稍后重试'],
] as const)
  test(`AC-FE-F650d-R4 先进离职退休设置缓存任职设置权限，站内进 Offer 设置 500 后重试遇 ${code} 交回全局`, async ({
    page,
  }) => {
    let reply = 200;
    await page.route('**/offers/dictionaries/refusal-reasons', (r) =>
      r.fulfill({ json: { items: [{ id: 'r1', name: '测试拒绝原因' }] } }),
    );
    const objectCode = 'TenantBase.EmploymentSettings';
    const url = `**/objects/${objectCode}`;
    await page.route(url, (r) => {
      if (reply === 200) return r.fulfill({ json: { ...offerPermission, objectCode } });
      return r.fulfill({ status: reply, json: { error: { code: reply === 500 ? 'INTERNAL' : code } } });
    });
    // 离职退休设置经权限底座读取同一对象并缓存；随后站内 PUSH 进入 Offer 设置（History API + router popstate）。
    await Promise.all([page.waitForResponse(url), page.goto('/exit-settings')]);
    reply = 500;
    await page.evaluate(() => {
      history.pushState({ ...history.state, key: 'f650d-r4' }, '', '/offers/settings');
      window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    });
    const nav = page.getByRole('navigation', named('设置目录'));
    const retry = page.getByRole('button', named('重新加载'));
    await expect(retry).toBeVisible();
    await expect(page.getByText('测试拒绝原因')).toBeVisible();
    reply = status;
    await retry.click();
    await expect(page.locator('.shell-workspace')).toContainText(text);
    await expect(nav).toHaveCount(0);
    await expect(page.getByText('测试拒绝原因')).toHaveCount(0);
    reply = 200;
    await retry.click();
    await expect(nav).toBeVisible();
    await expect(retry).toHaveCount(0);
  });

// r5（DEC-1297 方案 B）：先缓存任职设置权限，站内进 Offer 设置后按 replies 依次应答；用尽后回 fallback。
// 跳转前一律 200，跳转后到点局部重试前一律 500：开发态 StrictMode 挂载会重复读取，不能消耗 replies。
type Reply = readonly [status: number, code?: string];
const ok: Reply = [200];
const internal: Reply = [500, 'INTERNAL'];
const accessFailed = '任职设置权限加载失败，部分设置暂不可用。';
const phases: Record<string, Reply | undefined> = { cache: ok, failing: internal };
async function cachedSettings(page: Page, replies: Reply[], fallback: () => Reply) {
  const objectCode = 'TenantBase.EmploymentSettings';
  const url = `**/objects/${objectCode}`;
  const state = { requests: 0, phase: 'cache', replies };
  await page.route('**/offers/dictionaries/refusal-reasons', (r) =>
    r.fulfill({ json: { items: [{ id: 'r1', name: '测试拒绝原因' }] } }),
  );
  await page.route(url, (r) => {
    state.requests++;
    const [status, code] = phases[state.phase] ?? state.replies.shift() ?? fallback();
    if (status === 200) return r.fulfill({ json: { ...offerPermission, objectCode } });
    return r.fulfill({ status, json: { error: { code } } });
  });
  await Promise.all([page.waitForResponse(url), page.goto('/exit-settings')]);
  state.phase = 'failing';
  await page.evaluate(() => {
    history.pushState({ ...history.state, key: 'f650d-r5' }, '', '/offers/settings');
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  });
  await expect(page.getByText('测试拒绝原因')).toBeVisible();
  await expect(page.getByText(accessFailed)).toBeVisible();
  state.phase = 'replies';
  await page.getByRole('button', named('重新加载')).click();
  return state;
}
const globalCases = [
  [401, 'UNAUTHENTICATED', 'status', '请选择演示身份或提供会话上下文'],
  [403, 'TENANT_NOT_MEMBER', 'alert', '加载失败，请稍后重试'],
  [403, 'TENANT_UNAVAILABLE', 'alert', '加载失败，请稍后重试'],
  [400, 'TENANT_CONTEXT_REQUIRED', 'alert', '加载失败，请稍后重试'],
] as const;
// 与外壳同形：401 为登录态（status），其余为错误态（alert）；目录、旧字典和局部提示一并撤掉。
async function expectGlobalState(page: Page, role: 'status' | 'alert', text: string) {
  const workspace = page.locator('.shell-workspace');
  await expect(workspace.getByRole(role).filter({ hasText: text })).toBeVisible();
  await expect(page.getByRole('navigation', named('设置目录'))).toHaveCount(0);
  await expect(page.getByText('测试拒绝原因')).toHaveCount(0);
  await expect(page.getByText(accessFailed)).toHaveCount(0);
}
// 停在提示页期间不得自动重查；点重试后只重读有限次。
async function retryBounded(page: Page, state: { requests: number }) {
  const settled = state.requests;
  await page.waitForTimeout(800);
  expect(state.requests).toBe(settled);
  return async () => {
    await page.locator('.shell-workspace').getByRole('button', named('重新加载')).click();
    await expect(page.getByRole('navigation', named('设置目录'))).toBeVisible();
    await expect(page.getByText('测试拒绝原因')).toBeVisible();
    await page.waitForTimeout(800);
    expect(state.requests - settled).toBeGreaterThan(0);
    expect(state.requests - settled).toBeLessThanOrEqual(2);
  };
}

for (const [status, code, role, text] of globalCases)
  test(`AC-FE-F650d-R5 缓存路径 500 后重试遇 ${code}、其后仍 500，页面显示同外壳的提示，重试恢复且请求有界`, async ({
    page,
  }) => {
    let recovered = false;
    const state = await cachedSettings(page, [[status, code]], () => (recovered ? ok : internal));
    await expectGlobalState(page, role, text);
    const retry = await retryBounded(page, state);
    recovered = true;
    await retry();
  });

test('AC-FE-F650d-R5 缓存路径 500 后重试遇 401、服务端随即恢复 200，不自动连续重查', async ({ page }) => {
  const state = await cachedSettings(page, [[401, 'UNAUTHENTICATED']], () => ok);
  await expectGlobalState(page, 'status', '请选择演示身份或提供会话上下文');
  const retry = await retryBounded(page, state);
  await retry();
});

test('AC-FE-F650d 设置权限不足时禁用相应入口，字典返回403不保留上次结果', async ({ page }) => {
  const url = '**/offers/dictionaries/refusal-reasons';
  await page.route(url, (r) => r.fulfill({ json: { items: [{ id: 'r1', name: '旧原因' }] } }));
  await page.goto('/offers/settings');
  await expect(page.getByText('旧原因')).toBeVisible();
  await expect(page.getByRole('button', named('材料设置'))).toBeDisabled();
  await page.getByRole('button', named('Offer模板')).click();
  await page.route(url, (r) => r.fulfill({ status: 403, json: { error: { message: '私有原因' } } }));
  await page.getByRole('button', named('Offer拒绝/取消入职原因')).click();
  const summary = page.getByRole('region', named('设置摘要'));
  await expect(summary).toContainText('暂无访问权限');
  await expect(summary).not.toContainText(/旧原因|私有原因|薪酬福利不满意/);
});

test('AC-FE-F650d 无编辑权隐藏工具栏发送，无Offer查看权隐藏设置入口', async ({ page }) => {
  await open(page);
  await view(page, '审批通过');
  await expect(page.locator('.page-heading')).not.toContainText('发送Offer');
  await page.route('**/objects/TenantBase.Offer', (r) =>
    r.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN' } } }),
  );
  await page.goto('/offers/settings');
  await expect(page.locator('.offers-page')).toContainText('暂无访问权限');
  await expect(page.getByRole('link', named('入职设置'))).toHaveCount(0);
  await expect(page.getByRole('navigation', named('设置目录'))).toHaveCount(0);
});

test('AC-FE-F650d 发送、重发显示版本且禁用，历史邮件仍可查看', async ({ page }) => {
  await page.route('**/objects/TenantBase.Offer', (r) =>
    r.fulfill({ json: { ...offerPermission, dataOperations: { update: true } } }),
  );
  await open(page);
  await page.route('**/offers?view=*', (r) => {
    const sent = new URL(r.request().url()).searchParams.get('view') === 'sent';
    const rowActions = sent ? { primary: ['resend'], menu: ['view'] } : { primary: [], menu: ['send', 'view'] };
    const row = { ...offerRow, status: sent ? 'sent' : 'pending', rowActions };
    return r.fulfill({ json: listFixture([row]) });
  });
  await view(page, '审批通过');
  await expect(page.getByRole('button', { name: /发送Offer.*v1\.1 提供/ })).toBeDisabled();
  await expect((await menu(page)).getByRole('menuitem', { name: /发送Offer.*v1\.1 提供/ })).toBeDisabled();
  await view(page, '已发Offer');
  await expect(page.getByRole('button', { name: /重发Offer.*v1\.1 提供/ }).first()).toBeDisabled();
  await expect((await menu(page)).getByRole('menuitem', named('查看Offer邮件'))).toBeEnabled();
});

test('AC-FE-R2b1-07 入口遵守服务端快照，不能直达绕过', async ({ page }) => {
  await page.route('**/permission/me/snapshot', (route) =>
    route.fulfill({
      json: {
        ...snapshotFixture,
        apps: snapshotFixture.apps.map((app) => (app.app === 'transfer' ? { ...app, entryObjects: [] } : app)),
      },
    }),
  );
  await page.goto('/offers/settings');
  await expect(page.getByRole('menuitem', named('Offer管理'))).toHaveCount(0);
  await expect(page.getByText('暂无访问权限', { exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', named('设置目录'))).toHaveCount(0);
});

test('AC-FE-R2b1-08 已拒绝只开放读取，不再提供假的拒绝确认表单', async ({ page }) => {
  await open(page);
  await view(page, '已拒绝Offer');
  await expect((await menu(page)).getByRole('menuitem', named('转移状态'))).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
test('AC-FE-R2b1-09 每页15条、服务端筛选、筛选与视图切换复位分页', async ({ page }) => {
  await open(page);
  await expect(page.locator('tbody tr[data-row-key]')).toHaveCount(15);
  await page.getByRole('listitem', named('下一页')).click();
  await expect(page.locator('tbody tr[data-row-key]')).toHaveCount(2);
  await page.getByRole('button', named('姓名 ▾')).click();
  const request = page.waitForRequest((r) => new URL(r.url()).searchParams.get('name') === offerRow.name);
  await page.getByRole('textbox', named('姓名')).fill(offerRow.name);
  expect(new URL((await request).url()).searchParams.get('page')).toBe('1');
  await expect(page.locator('tbody tr[data-row-key]')).toHaveCount(1);
  await page.getByRole('heading', named('Offer管理')).click();
  await view(page, '已接受Offer');
  await expect(page.locator('tbody tr[data-row-key]')).toHaveCount(15);
});
test('AC-FE-R2b1-10 待发数量与二级视图下拉同行，切换后仍保持同行', async ({ page }) => {
  await open(page);
  for (const name of ['待发Offer', '未发起审批', '审批中', '审批通过']) {
    await view(page, name);
    const card = page.locator('.offer-view').first();
    const count = (await card.locator('strong').boundingBox())!;
    const dropdown = (await card.getByRole('button', named('待发二级视图')).boundingBox())!;
    expect(Math.abs(count.y + count.height / 2 - dropdown.y - dropdown.height / 2)).toBeLessThan(2);
    expect(dropdown.x).toBeGreaterThanOrEqual(count.x + count.width);
  }
  await page.screenshot({ animations: 'disabled', path: '../../.demo/fer2b1-r2-card.png' });
});

test('AC-FE-R2b1-11 全部视图齿轮始终固定右侧，操作列仍随横向滚动', async ({ page }) => {
  await open(page);
  await view(page, '全部Offer');
  const scroller = page.locator('.offers-page .ant-table-content');
  const gear = page.getByRole('columnheader', named('列设置'));
  const actions = page.getByRole('columnheader', named('操作'));
  const container = (await scroller.boundingBox())!;
  const actionStart = (await actions.boundingBox())!.x;
  for (const left of [0, 300, 10000]) {
    await scroller.evaluate((element, value) => {
      element.scrollLeft = value;
    }, left);
    await expect
      .poll(async () => {
        const box = (await gear.boundingBox())!;
        return Math.abs(box.x + box.width - container.x - container.width);
      })
      .toBeLessThan(2);
  }
  expect((await actions.boundingBox())!.x).toBeLessThan(actionStart - 100);
  await expect(actions).not.toHaveCSS('position', 'sticky');
  await page.screenshot({ animations: 'disabled', path: '../../.demo/fer2b1-r2-all-right.png' });
});
