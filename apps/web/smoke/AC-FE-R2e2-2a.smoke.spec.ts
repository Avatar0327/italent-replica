import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { EFFECTIVE, ROOT, STOP } from './fer2e1-scenarios.js';

// FE-R2e2-2a 浏览器验收：复用 FE-R2e1 的真后端（PGlite 种子），每条用例新建一张以范围根为调整范围的草稿。
// 范围根下有两个下级组织（STOP、旧名），正好覆盖 AC-OA-04“停用有 2 个下级的组织”。
interface Manifest {
  url: string;
  tenant: string;
  writer: string;
  root: string;
}
const API = '/api/tenant/org-adjustment/adjustments';
const OLD = 'ZZ_FER2E1_旧名';
const SHOTS = process.env.FER2E2A_SHOTS;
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
const shot = (page: Page, name: string) =>
  SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }) : Promise.resolve();

test('AC-OA-01 前半：变更上级未选是否新增任职被拒，选后保存显示变更', async ({ page, baseURL }) => {
  const editor = await openEditor(page, baseURL!, `ZZ_FER2E2A_变更_${randomUUID().slice(0, 8)}`);
  await node(page, OLD).click();
  await editor.getByRole('button', { name: '变更组织' }).click();
  const modal = page.locator('.ant-modal').filter({ hasText: '变更组织' });
  const parent = modal.getByLabel('上级组织');
  expect(await parent.locator('option').allTextContents()).not.toContain(OLD);
  await parent.selectOption({ label: STOP });
  await modal.getByRole('button', { name: /^保\s*存$/ }).click();
  await expect(modal.getByText('改名或调整上级时，须选择是否新增任职')).toBeVisible();
  await shot(page, 'AC-OA-01-rejected');
  const posted = page.waitForResponse((r) => r.url().endsWith('/org-items') && r.request().method() === 'POST');
  await modal.getByLabel('是否新增任职').getByText('否').click();
  await modal.getByRole('button', { name: /^保\s*存$/ }).click();
  expect((await posted).status()).toBe(201);
  await expect(node(page, OLD)).toContainText('变更');
  await shot(page, 'AC-OA-01-changed');
});

test('AC-OA-04：停用有 2 个下级的组织，3 个节点都显示停用', async ({ page, baseURL }) => {
  const editor = await openEditor(page, baseURL!, `ZZ_FER2E2A_停用_${randomUUID().slice(0, 8)}`);
  await node(page, ROOT).click();
  await editor.getByRole('button', { name: '停用组织' }).click();
  const modal = page.locator('.ant-modal').filter({ hasText: '停用组织' });
  await modal.getByLabel('是否分批转移').getByText('否').click();
  await modal.getByRole('button', { name: /^保\s*存$/ }).click();
  await expect(modal).toBeHidden();
  for (const name of [ROOT, STOP, OLD]) await expect(node(page, name)).toContainText('停用');
  await shot(page, 'AC-OA-04-stopped');
});
