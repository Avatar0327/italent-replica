import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { uniqueSuffix } from '../../../tests/acceptance/support/unique.js';
import { EFFECTIVE, ROOT, STOP } from './fer2e1-scenarios.js';

// 范围根下有两个下级组织（STOP、旧名），正好覆盖 AC-OA-04“停用有 2 个下级的组织”。
interface Manifest {
  url: string;
  tenant: string;
  writer: string;
  writerProfile: string;
  root: string;
}
const API = '/api/tenant/org-adjustment/adjustments';
const OLD = 'ZZ_FER2E1_旧名';
let backend: ChildProcess;
let manifest: Manifest;

test.beforeAll(async () => {
  test.setTimeout(150_000);
  const server = fileURLToPath(new URL('./fer2e1-live-server.mjs', import.meta.url));
  backend = spawn(process.execPath, [server], { stdio: ['ignore', 'pipe', 'pipe'] });
  manifest = await new Promise<Manifest>((resolve, reject) => {
    let output = '';
    let errors = '';
    backend.stdout!.on('data', (chunk) => {
      output += String(chunk);
      const match = /^FE_R2E1_READY (.+)$/m.exec(output);
      if (match) resolve(JSON.parse(match[1]!));
    });
    backend.stderr!.on('data', (chunk) => {
      errors += String(chunk);
    });
    backend.once('error', reject);
    backend.once('exit', (code) => reject(new Error(`FE-R2e1 测试后端退出 ${code}\n${errors}`)));
  });
});
test.afterAll(async () => {
  if (backend?.pid && backend.exitCode === null && backend.signalCode === null) {
    const closed = new Promise<void>((resolve) => backend.once('exit', () => resolve()));
    backend.kill('SIGTERM');
    await closed;
  }
});

async function openEditor(page: Page, baseURL: string, subject: string) {
  const context = page.context();
  page.setDefaultTimeout(15_000);
  const headers = { 'x-fer2e1-user': manifest.writer, 'x-tenant-id': manifest.tenant };
  const created = await context.request.post(`${manifest.url}${API}`, {
    headers: { ...headers, 'if-match': '0', 'idempotency-key': randomUUID() },
    data: {
      subject,
      approvalSubjectOrgId: manifest.root,
      adjustmentRange: [manifest.root],
      effectiveDate: EFFECTIVE,
      content: subject,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  await context.addCookies([
    { name: 'italent_demo_tenant', value: manifest.tenant, url: baseURL },
    { name: 'italent_demo_user', value: manifest.writer, url: baseURL },
  ]);
  await context.route('**/api/tenant/**', async (route) => {
    const { pathname, search } = new URL(route.request().url());
    const response = await context.request.fetch(`${manifest.url}${pathname}${search}`, {
      method: route.request().method(),
      headers: { ...route.request().headers(), 'x-fer2e1-user': manifest.writer },
      data: route.request().postDataBuffer() ?? undefined,
    });
    await route.fulfill({ response }).catch(() => undefined);
  });
  await page.goto(`/org/adjustments?id=${id}&action=editor`);
  return page.getByRole('region', { name: '组织调整编辑器' });
}
const node = (page: Page, name: string) => page.locator('.ant-tree-title').filter({ hasText: name });

test('AC-OA-47 拖拽必填任职，保存后原部门挂在新上级下，单行与整单可刷新基线', async ({ page, baseURL }) => {
  const editor = await openEditor(page, baseURL!, `ZZ_FER2E2B_拖拽_${uniqueSuffix()}`);
  const source = node(page, OLD);
  await source.locator('[draggable=true]').dragTo(node(page, STOP));
  const modal = page.locator('.ant-modal').filter({ hasText: '是否新增任职' });
  const save = modal.getByRole('button', { name: /^保\s*存$/ });
  await save.click();
  await expect(modal.getByText('改名或调整上级时，须选择是否新增任职')).toBeVisible();
  await modal.getByLabel('是否新增任职').getByText('否').click();
  const posted = page.waitForResponse((r) => r.url().endsWith('/org-items') && r.request().method() === 'POST');
  await save.click();
  expect((await posted).status()).toBe(201);
  await expect(source).toContainText('变更');
  await expect(
    source.locator('xpath=ancestor::*[contains(@class,"ant-tree-treenode")][1]').locator('.ant-tree-indent-unit'),
  ).toHaveCount(2);
  await node(page, STOP)
    .locator('xpath=ancestor::*[contains(@class,"ant-tree-treenode")][1]')
    .locator('.ant-tree-switcher')
    .click();
  await expect(source).toBeHidden();
  await editor.locator('.ant-tree-switcher_close').click();
  await source.click();
  for (const name of ['单行刷新基线', '整单刷新基线']) {
    const rebase = page.waitForResponse((r) => r.url().endsWith('/rebase'));
    await editor.getByRole('button', { name }).click();
    expect((await rebase).status()).toBe(200);
    await expect(source).toContainText('变更');
  }
});

test('停用整支后校验列错，删除发起明细恢复整支，再校验通过', async ({ page, baseURL }) => {
  // R2e1 夹具只开了新建和编辑，必须经授权接口开启明细删除才会下发删除按钮。
  const headers = { 'x-fer2e1-user': manifest.writer, 'x-tenant-id': manifest.tenant };
  const profile = `${manifest.url}/api/tenant/permission/profiles/${manifest.writerProfile}`;
  const url = profile + '/objects/TenantBase.OrganizationApprovalDetail/data-operations';
  const current = await page.request.get(url, { headers });
  expect(current.status()).toBe(200);
  const { revision } = (await current.json()) as { revision: number };
  const allowed = await page.request.put(url, {
    headers: { ...headers, 'if-match': String(revision), 'idempotency-key': randomUUID() },
    data: { dataOperations: { create: true, update: true, delete: true } },
  });
  expect(allowed.status(), await allowed.text()).toBe(200);
  const editor = await openEditor(page, baseURL!, `ZZ_FER2E2B_删除_${uniqueSuffix()}`);
  await node(page, ROOT).click();
  await editor.getByRole('button', { name: '停用组织' }).click();
  const modal = page.locator('.ant-modal').filter({ hasText: '停用组织' });
  await modal.getByLabel('是否分批转移').getByText('否').click();
  await modal.getByRole('button', { name: /^保\s*存$/ }).click();
  const mark = (name: string) => node(page, name).locator('.ant-tag');
  for (const name of [ROOT, STOP, OLD]) await expect(mark(name)).toHaveText('停用');
  const check = editor.getByRole('button', { name: '整单校验' });
  await check.click();
  await expect(editor).toContainText('ORG_SUBTREE_NOT_EMPTY');
  await node(page, ROOT).click();
  await editor.getByRole('button', { name: /^删\s*除$/ }).click();
  const deleted = page.waitForResponse((r) => r.request().method() === 'DELETE');
  await page.getByRole('button', { name: '确认删除' }).click();
  expect((await deleted).status()).toBe(200);
  for (const name of [ROOT, STOP, OLD]) {
    await expect(node(page, name)).toBeVisible();
    await expect(mark(name)).toHaveCount(0);
  }
  await check.click();
  await expect(editor).toContainText('校验通过');
});
