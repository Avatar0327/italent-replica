import type { Page } from '@playwright/test';
import { EVALUATION_OBJECTS } from '../../../packages/domain/src/evaluation/catalog.js';
import { actionButton } from './action-button.js';
import { test, expect } from './fixtures.js';
import { ev, id, setupR3b } from './r3b-fixtures.js';

const formRow = {
  id,
  revision: 1,
  name: '合成评价表',
  ownerOrgId: id,
  enabled: true,
  createdBy: id,
  scoreMode: 'by_indicator',
  fullScore: 100,
  passScore: 60,
  totalRule: 'average',
  votePassRatio: null,
  indicatorReference: false,
  weightWarning: null,
  items: [{ kind: 'general', generalItemId: id, name: '合成通用项', weight: 100 }],
};
const edit = { name: /编\s*辑/, exact: true };
const cancel = { name: /取\s*消/, exact: true };
const confirm = { name: /确\s*定/, exact: true };
const menu = (page: Page, name: string) =>
  page.locator('.evaluation-layout > .ant-menu').getByRole('menuitem', { name, exact: true });
async function formsReady(page: Page) {
  await setupR3b(page, '/evaluation');
  await page.route('**/evaluation/evaluation-forms?*', (route) =>
    route.fulfill({ json: { items: [formRow], total: 1 } }),
  );
  await page.route(`**/evaluation/evaluation-forms/${id}`, (route) => route.fulfill({ json: formRow }));
}
async function editForm(page: Page) {
  // F-581：BrowserRouter 以 transition 更新 location，点菜单后旧的活动列表可能仍在页面上；
  // 页面级「编辑」会点中活动行，须等评价表行出现后在行内点编辑。
  const row = page.getByRole('row').filter({ has: page.getByRole('cell', { name: formRow.name, exact: true }) });
  await expect(row).toBeVisible();
  await row.getByRole('button', edit).click();
  return page.locator('.evaluation-full-page');
}
async function forms(page: Page) {
  await formsReady(page);
  await menu(page, '评价表').click();
  return editForm(page);
}

// F-581：点「评价表」时挂起 React 调度，地址已换、旧活动列表仍在的窗口确定性出现；
// 修前 forms() 在这段窗口里点中活动行「编辑」，打开的是活动编辑页。
// 释放只看页面上可观测的同步点，不用计时器：挂起期间收到点击（已派发到旧页面）就放行；
// 或者 Playwright 解析定位器一个元素都没命中（forms() 在等尚未渲染的评价表行）时放行。
// 页面级「编辑」每次解析都命中旧活动行，只能靠真正点下去放行，点击派发再晚也落在窗口里。
test('AC-EV-F475 切换评价表时旧活动列表尚未换下，forms() 仍打开评价表编辑', async ({ page }) => {
  await page.addInitScript(() => {
    const channel = new MessageChannel();
    const queue: (() => void)[] = [];
    const post = () => channel.port2.postMessage(null);
    let held = false;
    let armed = true;
    // 挂起期间已投递的消息也不执行调度任务，留在队列里等释放后补投。
    channel.port1.onmessage = () => {
      if (!held) queue.shift()?.();
    };
    // React scheduler 优先用 setImmediate 排任务；不挂起时与默认的 MessageChannel 调度等价。
    type Hooks = { setImmediate(run: () => void): void; releaseF581(): void; f581HeldClick?: string };
    const win = window as unknown as Hooks;
    win.setImmediate = (run) => {
      queue.push(run);
      if (!held) post();
    };
    win.releaseF581 = () => {
      if (!held) return;
      held = false;
      queue.forEach(post);
    };
    let holdClick: Event | null = null;
    const hold = (event: MouseEvent) => {
      const item = event.target instanceof Element ? event.target.closest('[role="menuitem"]') : null;
      if (!armed || item?.textContent !== '评价表') return;
      armed = false;
      held = true;
      holdClick = event;
    };
    // 放行挂在冒泡阶段：点击已派发到挂起时的旧页面、React 也已处理过，记下所在行再放行。
    // trial 点击同样派发真实事件，但在 window 捕获阶段被 Playwright 拦下，到不了这里。
    const releaseOnClick = (event: MouseEvent) => {
      if (!held || event === holdClick) return;
      const target = event.target instanceof Element ? event.target : null;
      win.f581HeldClick = target?.closest('tr')?.textContent ?? target?.textContent ?? '';
      win.releaseF581();
    };
    // Playwright 每次解析定位器先在 document 上派发 reset，再给每个命中元素派发 mark（markTargetElements）；
    // reset 之后同步段里没有 mark，说明这次解析落空。事件名改了只会一直挂起而超时，不会假绿。
    let marked = false;
    const releaseOnMiss = () => {
      if (!held) return;
      marked = false;
      queueMicrotask(() => {
        if (!marked) win.releaseF581();
      });
    };
    window.addEventListener('click', hold, true);
    window.addEventListener('click', releaseOnClick);
    document.addEventListener('__playwright_mark_target__', () => (marked = true), true);
    document.addEventListener('__playwright_reset_targets__', releaseOnMiss, true);
  });
  await formsReady(page);
  const activityRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: ev.name, exact: true }) });
  const activityEdit = activityRow.getByRole('button', edit);
  await expect(activityEdit).toBeVisible();
  await menu(page, '评价表').click();
  // 窗口存在：地址已切到评价表，旧活动行仍在且「编辑」可点（trial 只做可操作检查，不真点）。
  await expect(page).toHaveURL(/[?&]view=forms\b/);
  await activityEdit.click({ trial: true });
  const form = await editForm(page);
  await expect(form.getByLabel('评价表名称', { exact: true })).toHaveValue(formRow.name);
  // 挂起期间 forms() 没有点击任何东西，放行来自落空的解析而不是点击。
  expect(await page.evaluate(() => (window as unknown as { f581HeldClick?: string }).f581HeldClick)).toBeUndefined();
});

test('AC-EV-F475 评价表冲突重读保留草稿，改回原值按最新版本提交', async ({ page }) => {
  const form = await forms(page);
  const writes: { revision: string; body: unknown }[] = [];
  let latest = formRow;
  await page.route(`**/evaluation/evaluation-forms/${id}`, async (route) => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: latest });
    writes.push({ revision: request.headers()['if-match']!, body: request.postDataJSON() });
    if (writes.length === 1) {
      latest = { ...formRow, name: '合成服务器新值', revision: 2 };
      return route.fulfill({ status: 409, json: { error: { code: 'REVISION_CONFLICT' } } });
    }
    return route.fulfill({ json: { ...latest, ...request.postDataJSON(), revision: 3 } });
  });
  await form.getByLabel('评价表名称', { exact: true }).fill('合成草稿');
  await form.getByRole('button', confirm).click();
  await expect(form).toContainText('版本冲突');
  await form.getByRole('button', { name: '重读最新版本', exact: true }).click();
  await form.getByRole('button', { name: '已核对差异，继续编辑', exact: true }).click();
  await expect(form.getByLabel('评价表名称', { exact: true })).toHaveValue('合成草稿');
  await form.getByLabel('评价表名称', { exact: true }).fill(formRow.name);
  await form.getByRole('button', confirm).click();
  await expect(form).toHaveCount(0);
  expect(writes).toEqual([
    { revision: '1', body: { name: '合成草稿' } },
    { revision: '2', body: { name: formRow.name } },
  ]);
});

test('AC-EV-F475 回执丢失后跨菜单、后退前进及重开仍锁定同一评价表', async ({ page }) => {
  const form = await forms(page);
  const commands: string[] = [];
  await page.route(`**/evaluation/evaluation-forms/${id}`, (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: formRow });
    commands.push(route.request().headers()['idempotency-key']!);
    return route.abort();
  });
  await form.getByLabel('评价表名称', { exact: true }).fill('合成待确认');
  await form.getByRole('button', confirm).click();
  await expect(form).toContainText('结果待确认');
  await form.getByRole('button', cancel).click();
  await menu(page, '评定记录').click();
  await page.goBack();
  await page.goForward();
  await menu(page, '评价表').click();
  await page.getByRole('button', edit).click();
  await expect(form).toContainText('结果待确认');
  await expect(form.getByLabel('评价表名称', { exact: true })).toBeDisabled();
  await expect(form.getByRole('button', confirm)).toBeDisabled();
  expect(commands).toHaveLength(1);
});

test('AC-EV-F475 评定独立列表与评审组详情只读取真实接口结构', async ({ page }) => {
  await setupR3b(page, '/evaluation');
  await menu(page, '评定记录').click();
  await expect(page.getByRole('columnheader', { name: '入职日期', exact: true })).toBeVisible();
  const group = {
    id,
    revision: 1,
    name: '合成评审组',
    ownerOrgId: id,
    enabled: true,
    members: [{ employeeId: id, isLeader: true, name: '合成组长', code: 'SYNTHETIC' }],
  };
  await page.route('**/evaluation/review-groups?*', (route) => route.fulfill({ json: { items: [group], total: 1 } }));
  await page.route(`**/evaluation/review-groups/${id}`, (route) => route.fulfill({ json: group }));
  await menu(page, '评审组').click();
  await page.getByRole('button', { name: group.name }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByRole('columnheader').filter({ hasText: '任职类别' })).toBeVisible();
  await expect(drawer).toContainText('合成组长');
  await expect(drawer.locator('.ant-tag')).toHaveText('组长');
});

// F-580：保存经历过 loading 后，antd loading 图标的离场动画未结束时图标仍在按钮里（宽 0、透明）；
// 「动画未结束」变体在 409 前禁用过渡，确定性复现这一状态。F-582 起离场图标不计入可访问名，
// 冲突后按钮名须精确为「保 存」（F-584）。
for (const motion of ['正常', '动画未结束'] as const) {
  test(`AC-EV-F475 活动冲突后改回原值仍用重读版本，成功后返回详情（图标离场${motion}）`, async ({ page }) => {
    await setupR3b(page, '/evaluation');
    let attempts = 0;
    await page.route(`**/evaluation/activities/${id}`, async (route) => {
      const request = route.request();
      if (request.method() === 'GET')
        return route.fulfill({ json: attempts ? { ...ev, revision: 3, name: '合成并发值' } : ev });
      attempts++;
      if (attempts === 1) {
        if (motion === '动画未结束') await page.addStyleTag({ content: '* { transition: none !important; }' });
        return route.fulfill({ status: 409, json: { error: { code: 'REVISION_CONFLICT' } } });
      }
      expect(request.headers()['if-match']).toBe('3');
      expect(request.postDataJSON()).toMatchObject({ name: ev.name });
      return route.fulfill({ json: { ...ev, ...request.postDataJSON(), revision: 4 } });
    });
    await page.getByRole('button', edit).click();
    const form = page.locator('.evaluation-full-page');
    await form.getByLabel('名称', { exact: true }).fill('合成草稿');
    await form.getByRole('button', { name: '下一步' }).click();
    await form.getByRole('button', { name: '下一步' }).click();
    await actionButton(form, '保存').click();
    await expect(form).toContainText('版本冲突');
    await expect(actionButton(form, '保存')).toHaveAccessibleName('保 存');
    await form.getByRole('button', { name: '重读最新版本', exact: true }).click();
    await form.getByRole('button', { name: '已核对差异，继续编辑', exact: true }).click();
    await form.getByRole('button', { name: '上一步' }).click();
    await form.getByRole('button', { name: '上一步' }).click();
    await form.getByLabel('名称', { exact: true }).fill(ev.name);
    await form.getByRole('button', { name: '下一步' }).click();
    await form.getByRole('button', { name: '下一步' }).click();
    await actionButton(form, '保存').click();
    await expect(form).toHaveCount(0);
    expect(attempts).toBe(2);
  });
}

test('AC-EV-F475 评价表保存期间离开后迟到回执不改变当前页面，返回读取最新列表', async ({ page }) => {
  const form = await forms(page);
  let complete!: () => void;
  const delayed = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const latest = { ...formRow, name: '合成延迟更新', revision: 2 };
  await page.route(`**/evaluation/evaluation-forms/${id}`, async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: latest });
    await delayed;
    return route.fulfill({ json: latest });
  });
  await form.getByLabel('评价表名称', { exact: true }).fill(latest.name);
  const request = page.waitForRequest((request) => request.method() === 'PATCH');
  await form.getByRole('button', confirm).click();
  await request;
  await menu(page, '评定记录').click();
  const response = page.waitForResponse((response) => response.request().method() === 'PATCH');
  complete();
  await response;
  await expect(page).toHaveURL(/view=records/);
  await page.route('**/evaluation/evaluation-forms?*', (route) =>
    route.fulfill({ json: { items: [latest], total: 1 } }),
  );
  await menu(page, '评价表').click();
  await expect(page.getByRole('cell', { name: latest.name, exact: true })).toBeVisible();
});

test('AC-EV-F475 名称入口在编辑关闭后仍进入详情，不继承编辑状态', async ({ page }) => {
  await setupR3b(page, '/evaluation');
  await page.getByRole('button', edit).click();
  const editor = page.locator('.evaluation-full-page');
  await editor.getByRole('button', cancel).click();
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: ev.name, exact: true }).click();
  await expect(page.getByRole('dialog', { name: ev.name, exact: true })).toBeVisible();
  await expect(editor).toHaveCount(0);
});

for (const kind of ['activities', 'groups'] as const) {
  test(`AC-EV-F475 P2-1 ${kind} 名称裁剪且只读仍可打开安全详情`, async ({ page }) => {
    await setupR3b(page, '/evaluation', true);
    await expect(page.getByRole('button', { name: ev.name, exact: true })).toBeVisible();
    await page.route('**/permission/me/objects/TEvaluation.*', (route) => {
      const object = Object.values(EVALUATION_OBJECTS).find((item) => route.request().url().endsWith(item.code));
      if (!object) return route.fallback();
      return route.fulfill({
        json: {
          objectCode: object.code,
          dataOperations: { read: true },
          viewableFields: object.fields.filter((field) => field.code !== 'name').map((field) => field.code),
          editableFields: [],
          buttons: [],
        },
      });
    });
    const resource = kind === 'activities' ? 'activities' : 'review-groups';
    const source = kind === 'activities' ? ev : { id, revision: 1, name: '合成受限评审组', enabled: true, members: [] };
    const { name, ...cropped } = source;
    await page.route(`**/evaluation/${resource}?*`, (route) => route.fulfill({ json: { items: [cropped], total: 1 } }));
    await page.route(`**/evaluation/${resource}/${id}`, (route) => route.fulfill({ json: cropped }));
    await page.goto(`/evaluation?view=${kind}`);
    const row = page.locator(`tr[data-row-key="${id}"]`);
    await expect(row).toBeVisible();
    await expect(page.getByRole('columnheader', { name: '名称', exact: true })).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(name);
    const view = row.getByRole('button', { name: /^查\s*看$/, exact: true });
    await expect(view).toBeVisible();
    await view.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('.ant-drawer-title')).toHaveText('—');
    await expect(dialog.getByRole('button', edit).and(dialog.locator('button:enabled'))).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(name);
  });
}

test('AC-EV-F475 P2-3 过程活动选择清空后停止读取，重新选择恢复读取', async ({ page }) => {
  await setupR3b(page, '/evaluation');
  const reads: (string | null)[] = [];
  await page.route('**/evaluation/staff-evaluations?*', (route) => {
    const activity = new URL(route.request().url()).searchParams.get('activityId');
    reads.push(activity);
    return activity === id
      ? route.fulfill({ json: { items: [{ id, revision: 1, employeeId: id, activityId: id }], total: 1 } })
      : route.fulfill({ status: 400, json: { error: { code: 'INVALID_INPUT' } } });
  });
  await menu(page, '评定过程').click();
  const selector = page.getByRole('combobox', { name: '活动设置', exact: true });
  const row = page.locator(`tr[data-row-key="${id}"]`);
  const control = page.locator('.ant-select').filter({ has: selector });
  const selectActivity = async () => {
    await control.locator('.ant-select-selector').click();
    await page.getByTitle(ev.name, { exact: true }).click();
    await expect(row).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`activity=${id}`));
  };
  await selectActivity();
  expect(reads).toEqual([id]);
  await control.hover();
  await control.locator('.ant-select-clear').click();
  await expect(page).not.toHaveURL(/[?&]activity=/);
  await expect(row).toHaveCount(0);
  expect(reads).toEqual([id]);
  await selectActivity();
  expect(reads).toEqual([id, id]);
});
