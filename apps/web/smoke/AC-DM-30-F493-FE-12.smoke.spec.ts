// F-493 S4c AC-DM-30-F493-FE-12：真后端导入 2 行（1 行 D 列无效）→ 导入历史页看到该批 → 两个下载读回。
// 后端为 f493-live-server.mjs 的隔离库与真实执行器；列名对照模板接口下载件，不另抄一份。
import { test, expect } from './fixtures.js';
import { setupExits } from './exit-list-fixtures.js';
import { buildXlsx, importHeader, requiredRows } from './exit-import-fixtures.js';
import { forwardImport, readDownload, spawnImportBackend, uploadImport, type LiveManifest } from './f493-live-spawn.js';
import { readXlsx } from '../src/exit/xlsx-reader.js';

let backend: Awaited<ReturnType<typeof spawnImportBackend>> | undefined;
let manifest: LiveManifest;
test.beforeAll(async () => {
  test.setTimeout(240_000);
  backend = await spawnImportBackend();
  manifest = backend.manifest;
});
test.afterAll(async () => {
  await backend?.stop();
});

test('FE-12 真后端导入后在导入历史看到结果，错误报告与导入附件读回', async ({ page }) => {
  test.setTimeout(120_000);
  await setupExits(page, [{ buttonCode: 'Employment.DimissionImport', level: 'list' }]);
  const requests = await forwardImport(page, manifest);
  const rows = requiredRows(2);
  rows[0]![3] = manifest.departmentCode;
  rows[1]![3] = 'SYNTHETIC-MISSING';
  await uploadImport(page, manifest, [importHeader, ...rows], '合成历史往返.xlsx');

  await page.getByRole('menuitem', { name: '导入历史', exact: true }).click();
  await expect(page).toHaveURL(/\/exit-import-history$/);
  const table = page.locator('.exit-import-history table');
  await expect(table.locator('thead th')).toHaveText([
    '导入类型',
    '导入时间',
    '导入者',
    '状态',
    '导入结果',
    '附件',
    '导入附件',
  ]);
  const row = table.locator('tbody tr.ant-table-row').filter({ hasText: '合成历史往返.xlsx' });
  await expect(row).toHaveCount(1);
  await expect(row.locator('td').nth(0)).toHaveText('离职人员');
  await expect(row.locator('td').nth(3)).toHaveText('成功');
  await expect(row.locator('td').nth(4)).toHaveText('尝试导入2条记录，出现1个错误。');

  const reportEvent = page.waitForEvent('download');
  await row.getByRole('button', { name: '下载导入错误报告', exact: true }).click();
  const report = await readDownload(await reportEvent);
  expect(report.rows).toHaveLength(2);
  expect(report.rows[1]!.cells[3]).toBe('SYNTHETIC-MISSING');

  const sourceEvent = page.waitForEvent('download');
  await row.getByRole('button', { name: '合成历史往返.xlsx', exact: true }).click();
  const sourceDownload = await sourceEvent;
  expect(sourceDownload.suggestedFilename()).toBe('合成历史往返.xlsx');
  const source = await readDownload(sourceDownload);
  const template = await page.request.get(`${manifest.url}/api/tenant/employment/exits/import/template`);
  expect(template.ok()).toBe(true);
  const header = (await readXlsx(new Uint8Array(await template.body()))).rows[0]!.cells;
  expect(header).toEqual([...source.rows[0]!.cells, '工作地省份编码', '籍贯省份编码']);
  expect(source.rows.slice(1).map((item) => item.cells[1])).toEqual(['合成1', '合成2']);
  expect(await page.locator('body').textContent()).not.toMatch(/\b(running|succeeded|failed|EXIT_[A-Z_]+)\b/);
  expect(requests.filter((item) => item.path.endsWith('/batches')).map((item) => item.status)).toContain(200);
});

test('AC-HA-F605-06 弹窗展示 AA 公式和 AB 数值的独立错误，修正为文本后才能保存', async ({ page }) => {
  await setupExits(page, [{ buttonCode: 'Employment.DimissionImport', level: 'list' }]);
  const requests = await forwardImport(page, manifest);
  await page.getByRole('button', { name: '导入历史离职人员', exact: true }).click();
  const modal = page.getByRole('dialog');
  const download = page.waitForEvent('download');
  await modal.getByRole('button', { name: '下载模板' }).click();
  const template = await readDownload(await download);
  expect(template.rows[0]!.cells.slice(26)).toEqual(['工作地省份编码', '籍贯省份编码']);
  const header = template.rows[0]!.cells;
  const row = requiredRows(1)[0]!;
  row[2] = 'synthetic.f605f2@example.com';
  row[3] = manifest.departmentCode;
  const invalid = await buildXlsx([header, row], {
    rowsXml: '<row r="3"><c r="AA3" t="str"><f>"440000"</f><v>440000</v></c><c r="AB3"><v>110000</v></c></row>',
  });
  const pick = (buffer: Uint8Array) =>
    modal.getByLabel('选择 Excel 文件').setInputFiles({
      name: '合成省份导入.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: Buffer.from(buffer),
    });
  const save = modal.getByRole('button', { name: /^保\s*存$/ });
  await pick(invalid);
  await expect(modal.getByText(/第 3 行.*AA.*工作地省份编码/)).toBeVisible();
  await expect(modal.getByText(/第 3 行.*AB.*籍贯省份编码/)).toBeVisible();
  await expect(save).toBeDisabled();
  expect(requests.filter(({ path }) => path.endsWith('/exits/import'))).toEqual([]);
  await pick(await buildXlsx([header, [...row, '440000', '110000']]));
  await expect(modal.getByText(/第 3 行/)).toHaveCount(0);
  await expect(save).toBeEnabled();
  await save.click();
  await expect(modal).toHaveCount(0);
  expect(requests.filter(({ path }) => path.endsWith('/exits/import')).map(({ status }) => status)).toEqual([202]);
  expect((await page.request.get(`${manifest.url}/__smoke/idle`)).ok()).toBe(true);
});
