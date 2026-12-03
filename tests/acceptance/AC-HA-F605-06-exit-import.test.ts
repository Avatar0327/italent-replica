import './support/exit-gate-enforced.js';
import { buildXlsx, requiredRows } from '../../apps/web/smoke/exit-import-fixtures.js';
import { importRowsOf } from '../../apps/web/src/exit/exit-import-model.js';
import { readXlsx as readUpload } from '../../apps/web/src/exit/xlsx-reader.js';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { importWorld } from './AC-DM-30-support.js';
import { importOperator } from './support/exit-import-operator.js';
import { readXlsx, valueAt } from './support/xlsx-read.js';

const database = useTestDb();

it('AC-HA-F605-06 现有模板准入下载 28 个表头，AA/AB 是文本列且无预填内容', async () => {
  const world = await importWorld(database().db, 'F605F2Template');
  const operator = await importOperator(world);
  const response = await operator.get('/exits/import/template');
  expect(response.status).toBe(200);
  const book = readXlsx(Buffer.from(await response.arrayBuffer()));
  expect([valueAt(book, 'Z1'), valueAt(book, 'AA1'), valueAt(book, 'AB1')]).toEqual([
    '离职说明',
    '工作地省份编码',
    '籍贯省份编码',
  ]);
  expect(book.cells.size).toBe(28);
  expect([...book.cells.keys()].every((ref) => ref.endsWith('1'))).toBe(true);
  expect(book.entries.get('xl/worksheets/sheet1.xml')).toContain('<col min="27" max="28" style="1"/>');
  expect(book.entries.get('xl/styles.xml')).toMatch(/<xf [^>]*numFmtId="49"[^>]*applyNumberFormat="1"/);
  expect(book.entries.get('xl/_rels/workbook.xml.rels')).toMatch(/\/styles" Target="styles.xml"/);
});

it('AC-HA-F605-06 下载表头回填后走浏览器解析与真实 HTTP；市级和未知值各报本列，其他行仍写入', async () => {
  const world = await importWorld(database().db, 'F605F2Rows');
  const departmentCode = 'F605F2-01';
  await world.dept('合成部门', { code: departmentCode });
  const operator = await importOperator(world);
  const template = await operator.get('/exits/import/template');
  expect(template.status).toBe(200);
  const [head] = (await readUpload(new Uint8Array(await template.arrayBuffer()))).rows;
  const body = requiredRows(3).map((row, i) => {
    row[2] = `zz_f605f2_${i}@example.com`;
    row[3] = departmentCode;
    row[9] = '合成工作地';
    row[18] = '合成籍贯';
    return row;
  });
  body[0]!.push(' 440000 ', '110000');
  body[1]!.push(' ', null);
  body[2]!.push('440100', '999999');
  const parsed = importRowsOf(await readUpload(await buildXlsx([head!.cells, ...body])));
  expect(parsed).toMatchObject({
    rows: [
      { place: '合成工作地', registAddress: '合成籍贯', placeRegionCode: ' 440000 ', nativeRegionCode: '110000' },
      { rowNo: 3 },
      { placeRegionCode: '440100', nativeRegionCode: '999999' },
    ],
  });
  if (!('rows' in parsed)) return;
  expect(parsed.rows[1]).not.toHaveProperty('placeRegionCode');
  expect(parsed.rows[1]).not.toHaveProperty('nativeRegionCode');
  const before = await world.employeeCount();
  const submitted = await operator.submit(parsed.rows, '合成省份.xlsx');
  expect(submitted.status, await submitted.clone().text()).toBe(202);
  const { batchId } = (await submitted.json()) as { batchId: string };
  await world.settle();
  const rows = await world.rowsOfBatch(batchId);
  expect(rows).toMatchObject([
    { row_no: 2, status: 'succeeded' },
    { row_no: 3, status: 'succeeded' },
    {
      row_no: 4,
      status: 'failed',
      employee_id: null,
      exit_business_id: null,
      errors: [
        { column: 'AA', reason: 'REGION_NOT_PROVINCE' },
        { column: 'AB', reason: 'REGION_CODE_NOT_FOUND' },
      ],
    },
  ]);
  expect(await world.employeeCount()).toBe(before + 2);
  const values = await world.q(world.sql`
    SELECT e.place_region_code, p.native_region_code, e.place, p.regist_address
    FROM employment_records e JOIN personnel_employee_versions p
      ON p.tenant_id=e.tenant_id AND p.employee_id=e.employee_id
    WHERE e.tenant_id=${world.tenantId}::uuid AND e.employee_id=${rows[0]!.employee_id}::uuid
    ORDER BY e.start_date`);
  expect(values).toEqual(
    Array.from({ length: 2 }, () => ({
      place_region_code: '440000',
      native_region_code: '110000',
      place: '合成工作地',
      regist_address: '合成籍贯',
    })),
  );
  const report = await operator.get(`/exits/import/batches/${batchId}/error-file`);
  expect(report.status).toBe(200);
  const errors = readXlsx(Buffer.from(await report.arrayBuffer()));
  expect(valueAt(errors, 'A2')).toMatch(/工作地省份编码.*440100.*籍贯省份编码.*999999/);
});
