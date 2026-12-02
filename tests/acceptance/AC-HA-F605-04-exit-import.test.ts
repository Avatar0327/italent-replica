import './support/exit-gate-enforced.js';
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import {
  installExitImportTestHooks,
  purgeExpiredExitImports,
} from '../../apps/api/src/modules/employment/exit-import-worker.js';
import { importWorld } from './AC-DM-30-support.js';
import { importOperator, PROFILE_OBJECT_CODE, RECORD_OBJECT_CODE } from './support/exit-import-operator.js';
import { tenantApi } from './support/tenant-api.js';
import { readXlsx, valueAt } from './support/xlsx-read.js';

const database = useTestDb();
const history = '/exits/import/batches';
const upload = '/api/tenant/employment/exits/import';
const provinceText = ' 440000 ';

async function json<T>(response: Response, status: number): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as T;
}

async function workbook(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  return readXlsx(Buffer.from(await response.arrayBuffer()));
}

async function fixture(label: string) {
  const world = await importWorld(database().db, `zz_f605p3_${label}`);
  const dept = await world.dept(`ZZ_F605P3_${label}`);
  const inputRow = (rowNo: number, extra: object = {}) => ({
    ...world.row(rowNo, dept.code),
    name: `ZZ_F605P3_${label}_${rowNo}`,
    email: `zz_f605p3_${label}_${rowNo}@example.com`,
    ...extra,
  });
  return { ...world, inputRow };
}

it('AC-HA-F605-04 AA/AB 落在各自版本，失败行不建档，原值与错误文件同步清理', async () => {
  const world = await fixture('Rows');
  const operator = await importOperator(world);
  const api = tenantApi(world.db, { authorize: undefined, clock: () => new Date('2026-11-05T01:00:00Z') });
  const options = {
    user: operator.userId,
    tenant: world.tenantId,
    idempotencyKey: randomUUID(),
    body: {
      fileName: 'ZZ_F605P3_Rows.xlsx',
      rows: [
        world.inputRow(2, {
          placeRegionCode: provinceText,
          nativeRegionCode: '110000',
          place: 'ZZ_F605P3_J',
          registAddress: 'ZZ_F605P3_S',
        }),
        world.inputRow(3, { placeRegionCode: ' ', nativeRegionCode: null }),
        world.inputRow(4, { placeRegionCode: '440100', nativeRegionCode: '999999' }),
        world.inputRow(5, { placeRegionCode: '4.4e5', nativeRegionCode: '110000' }),
      ],
    },
  };
  const beforeEmployees = await world.employeeCount();
  const beforeBatches = await world.batchCount();
  const first = await json<{ batchId: string }>(await api.request('POST', upload, options), 202);
  await world.settle();
  const { batchId } = first;
  expect(await world.batchOf(batchId)).toMatchObject({ status: 'completed', created_count: 2, error_row_count: 2 });
  const rows = await world.rowsOfBatch(batchId);
  expect(rows).toMatchObject([
    { row_no: 2, status: 'succeeded', errors: [] },
    { row_no: 3, status: 'succeeded', errors: [] },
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
    {
      row_no: 5,
      status: 'failed',
      employee_id: null,
      exit_business_id: null,
      errors: [{ column: 'AA', reason: 'REGION_CODE_INVALID' }],
    },
  ]);
  const records = (employeeId: string | null) =>
    world.q(world.sql`
    SELECT place_region_code AS province, place FROM employment_records WHERE employee_id=${employeeId}::uuid
    ORDER BY start_date`);
  expect(await records(rows[0]!.employee_id)).toEqual([
    { province: '440000', place: 'ZZ_F605P3_J' },
    { province: '440000', place: 'ZZ_F605P3_J' },
  ]);
  expect(await records(rows[1]!.employee_id)).toEqual([
    { province: null, place: null },
    { province: null, place: null },
  ]);
  expect(
    await world.q(world.sql`SELECT employee_id::text, native_region_code AS province, regist_address AS text
    FROM personnel_employee_versions
    WHERE employee_id IN (${rows[0]!.employee_id}::uuid, ${rows[1]!.employee_id}::uuid)`),
  ).toEqual(
    expect.arrayContaining([
      { employee_id: rows[0]!.employee_id, province: '110000', text: 'ZZ_F605P3_S' },
      { employee_id: rows[1]!.employee_id, province: null, text: null },
    ]),
  );
  expect(await json(await api.request('POST', upload, options), 202)).toEqual(first);
  await world.settle();
  expect(await world.employeeCount()).toBe(beforeEmployees + 2);
  expect(await world.batchCount()).toBe(beforeBatches + 1);
  expect(await world.rowsOfBatch(batchId)).toEqual(rows);

  const source = `${history}/${batchId}/source-file`;
  const errors = `${history}/${batchId}/error-file`;
  const original = await workbook(await operator.get(source));
  expect(valueAt(original, 'AA2')).toBe(provinceText);
  expect(valueAt(original, 'AB2')).toBe('110000');
  const failed = await workbook(await operator.get(errors));
  expect(valueAt(failed, 'AA1')).toBe('工作地省份编码');
  expect(valueAt(failed, 'AB1')).toBe('籍贯省份编码');
  expect(valueAt(failed, 'A2')).toContain('440100');
  expect(valueAt(failed, 'A2')).toContain('999999');

  await operator.reconfigure({ noView: [[RECORD_OBJECT_CODE, 'placeRegionCode']] });
  const trimmed = await workbook(await operator.get(errors));
  expect([...trimmed.cells.values()].map((cell) => cell.value).join(' ')).not.toMatch(/工作地省份编码|440100|4\.4e5/);
  expect(valueAt(trimmed, 'AA1')).toBe('籍贯省份编码');
  expect(valueAt(trimmed, 'AA2')).toBe('999999');
  expect(valueAt(trimmed, 'A2')).toContain('999999');
  const trimmedSource = await workbook(await operator.get(source));
  expect([...trimmedSource.cells.values()].map((cell) => cell.value).join(' ')).not.toContain('440000');
  expect(valueAt(trimmedSource, 'J2')).toBe('ZZ_F605P3_J');
  expect(await json(await api.request('POST', upload, options), 403)).toMatchObject({ error: { code: 'FORBIDDEN' } });
  expect(await world.batchCount()).toBe(beforeBatches + 1);

  const stranger = await fixture('Other');
  const exports = () => world.q(world.sql`SELECT id FROM audit_operation_logs WHERE behavior='export'`);
  const beforeExports = await exports();
  for (const path of [source, errors]) {
    for (const caller of [world.session, stranger.session]) {
      const denied = await caller.request('GET', path);
      expect(denied.headers.get('content-disposition')).toBeNull();
      expect(await json(denied, 404)).toMatchObject({ error: { code: 'NOT_FOUND' } });
    }
  }
  expect(await exports()).toEqual(beforeExports);
  expect(await world.employeeCount()).toBe(beforeEmployees + 2);
  expect(await world.rowsOfBatch(batchId)).toEqual(rows);

  const staging = () =>
    world.q(world.sql`SELECT row_no, place_region_code, native_region_code, errors
    FROM exit_import_rows WHERE batch_id=${batchId}::uuid ORDER BY row_no`);
  expect(await staging()).toMatchObject([
    { place_region_code: provinceText, native_region_code: '110000' },
    { place_region_code: null, native_region_code: null },
    { place_region_code: '440100', native_region_code: '999999' },
    { place_region_code: '4.4e5', native_region_code: '110000' },
  ]);
  await world.q(world.sql`UPDATE exit_import_batches SET expires_at=now()-interval '1 sec' WHERE id=${batchId}::uuid`);
  for (const path of [source, errors])
    expect(await json(await operator.get(path), 404)).toMatchObject({
      error: { details: { reason: 'EXIT_IMPORT_FILE_EXPIRED' } },
    });
  expect(await purgeExpiredExitImports(world.db, world.tenantId)).toBe(1);
  expect(await purgeExpiredExitImports(world.db, world.tenantId)).toBe(0);
  expect(await staging()).toEqual(
    rows.map((row) => ({ row_no: row.row_no, place_region_code: null, native_region_code: null, errors: row.errors })),
  );
  expect(await exports()).toEqual(beforeExports);
});

it.each([
  ['placeRegionCode', RECORD_OBJECT_CODE],
  ['nativeRegionCode', PROFILE_OBJECT_CODE],
] as const)('AC-HA-F605-04 提交后执行前撤 %s；HTTP 重放 403，后台零业务写入', async (field, object) => {
  const world = await fixture(field);
  const operator = await importOperator(world);
  const api = tenantApi(world.db, { authorize: undefined, clock: () => new Date('2026-11-05T01:00:00Z') });
  const options = {
    user: operator.userId,
    tenant: world.tenantId,
    idempotencyKey: randomUUID(),
    body: { fileName: 'ZZ_F605P3_Revoked.xlsx', rows: [world.inputRow(2, { [field]: '110000' })] },
  };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const before = await world.employeeCount();
  const beforeBatches = await world.batchCount();
  installExitImportTestHooks(world.db, { beforeBatch: () => gate });
  try {
    const { batchId } = await json<{ batchId: string }>(await api.request('POST', upload, options), 202);
    await operator.reconfigure({ noView: [[object, field]] });
    expect(await json(await api.request('POST', upload, options), 403)).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(await world.employeeCount()).toBe(before);
    expect(await world.batchCount()).toBe(beforeBatches + 1);
    release();
    await world.settle();
    expect(await world.rowsOfBatch(batchId)).toMatchObject([
      {
        status: 'failed',
        employee_id: null,
        exit_business_id: null,
        errors: [{ column: null, reason: 'SUBMITTER_FORBIDDEN' }],
      },
    ]);
    expect(await world.employeeCount()).toBe(before);
  } finally {
    release();
    await world.settle();
    installExitImportTestHooks(world.db, {});
  }
});

it('AC-HA-F605-04 F-493 拒绝伪造省份候选；不建立批次或员工', async () => {
  const world = await fixture('Forged');
  const before = [await world.batchCount(), await world.employeeCount()];
  const response = await world.submit([world.inputRow(2, { placeRegionCode: { code: '440000', level: 1 } })]);
  expect(await json(response, 400)).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
  expect([await world.batchCount(), await world.employeeCount()]).toEqual(before);
});
