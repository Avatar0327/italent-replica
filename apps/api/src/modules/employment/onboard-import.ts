import {
  EXIT_IMPORT_ROW_LIMIT,
  normalizeExitImportDate,
  ONBOARD_COLUMNS,
  ONBOARD_SHEET,
  PERSONNEL_OBJECT,
  PROFILE_GENDER_OPTIONS,
  PROFILE_NATION_OPTIONS,
  PROFILE_POLITICAL_STATUS_OPTIONS,
  checkProfileOption,
} from '@italent/domain';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import { StatSheet } from '../analytics/stat-xlsx.js';
import { provinceCodeSchema } from '../insurance/province-code.js';
import { employeeInput } from '../personnel/validation.js';
import type { ImportSourceRow } from './import-kind.js';
import { isHiddenFieldText, type ImportReason } from './import-reasons.js';
import { importWorkbook } from './import-workbook.js';

export function onboardTemplate() {
  const sheet = new StatSheet();
  const notes = new StatSheet();
  ONBOARD_COLUMNS.forEach(({ letter, title, rule }, i) => {
    sheet.set(letter + '1', title);
    notes.set('A' + (i + 1), title);
    notes.set('B' + (i + 1), rule);
  });
  notes.set(
    'A' + (ONBOARD_COLUMNS.length + 1),
    '直接上级、部门、职位、职务的入职日或启用日晚于本人入职日的，预检会报错；上级可先留空，导入后再补',
  );
  const sheets = new Map([
    [ONBOARD_SHEET, sheet],
    ['填写说明', notes],
  ]);
  return importWorkbook(sheets, new Map([[ONBOARD_SHEET, [2, ONBOARD_COLUMNS.length]]]));
}

type Column = (typeof ONBOARD_COLUMNS)[number];
type Key = NonNullable<Column['key']>;
type Data = Partial<Record<Key, string>>;
type Issue = { column: string; reason: ImportReason };
type Row = {
  rowNo: number;
  data: Data;
  errors: Issue[];
  managerRowNo: number | null;
  level: number | null;
};
const letters = ONBOARD_COLUMNS.map((c) => c.letter);
const letterOf = (key: Key) => ONBOARD_COLUMNS.find((c) => c.key === key)!.letter;
const options: Partial<Record<Key, readonly string[]>> = {
  gender: PROFILE_GENDER_OPTIONS,
  nation: PROFILE_NATION_OPTIONS,
  politicalStatus: PROFILE_POLITICAL_STATUS_OPTIONS,
};
const types = new Map([
  ['内部员工', 'internal'],
  ['实习生', 'intern'],
  ['外部人员', 'external'],
]);

function parseCell(data: Data, column: Column, text: string, today: string): ImportReason | undefined {
  if (cleanOnboardCell(text) !== text || isHiddenFieldText(text)) return 'INVALID_FORMAT';
  if (!column.key) return;
  const { key, field, object, limit, required } = column;
  if (!text) return required ? 'REQUIRED' : undefined;
  // 非空键即使本列格式不合也参与文件内判重，错误行最终不返回 data。
  if (key === 'email' || key === 'sourceCode' || key === 'code') data[key] = text;
  if (text.length > limit) return 'TOO_LONG';
  let value = text;
  if (key === 'entryDate' || key === 'workDate' || key === 'birthday') {
    const date = normalizeExitImportDate(text);
    if (!date) return 'INVALID_DATE';
    if (key === 'entryDate' && date > today) return 'DATE_IN_FUTURE';
    value = date;
  }
  if (key === 'employType') {
    const type = types.get(text);
    if (!type) return 'INVALID_FORMAT';
    value = type;
  }
  if (key === 'placeRegionCode' || key === 'nativeRegionCode') {
    if (!provinceCodeSchema.safeParse(text).success) return 'INVALID_FORMAT';
  }
  const choices = options[key];
  if (choices && !checkProfileOption(choices, text).ok) return 'INVALID_FORMAT';
  const email = key === 'email' || key === 'personalEmail';
  if (email) value = text.toLowerCase();
  if (object === PERSONNEL_OBJECT || key === 'name') {
    try {
      employeeInput({ [field]: value }, { allowNativeRegion: true });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return email ? 'INVALID_EMAIL' : 'INVALID_FORMAT';
    }
  }
  data[key] = value;
}

function parseRow({ rowNo, values }: ImportSourceRow, today: string): Row {
  const data: Data = { employType: 'internal' };
  const errors: Issue[] = [];
  for (const column of ONBOARD_COLUMNS) {
    const text = Object.hasOwn(values, column.letter) ? values[column.letter]!.trim() : '';
    const reason = parseCell(data, column, text, today);
    if (reason) errors.push({ column: column.letter, reason });
  }
  return { rowNo, data, errors, managerRowNo: null, level: null };
}

// 保留所有命中，避免引用重复键时任意挑选上级。
function indexRows(rows: Row[], key: Key, normalize: (value: string) => string) {
  const index = new Map<string, Row[]>();
  for (const row of rows) {
    const raw = row.data[key];
    if (!raw) continue;
    const value = normalize(raw);
    const group = index.get(value) ?? [];
    group.push(row);
    index.set(value, group);
  }
  const column = letterOf(key);
  for (const group of index.values()) {
    if (group.length < 2) continue;
    for (const row of group) row.errors.push({ column, reason: 'DUPLICATE_IN_FILE' });
  }
  return index;
}

function rankManagers(rows: Row[], codeKey: (code: string) => string) {
  const sources = indexRows(rows, 'sourceCode', (value) => value);
  const codes = indexRows(rows, 'code', codeKey);
  const column = letterOf('directManagerCode');
  const parents = new Map<Row, Row>();
  const done = new Set<Row>();
  for (const row of rows) {
    const key = row.data.directManagerCode ?? '';
    const byCode = key ? codes.get(codeKey(key)) : undefined;
    const matches = new Set([...(sources.get(key) ?? []), ...(byCode ?? [])]);
    if (matches.size > 1) {
      row.errors.push({ column, reason: 'REF_AMBIGUOUS' });
      done.add(row);
    } else if (!matches.size) {
      row.level = 0;
      done.add(row);
    } else {
      const [parent] = matches;
      parents.set(row, parent!);
      row.managerRowNo = parent!.rowNo;
    }
  }
  // 沿唯一上级迭代回溯。已完成但层数为空表示链不可排，环下游只保留引用。
  for (const start of rows) {
    const path = new Set<Row>();
    let current = start;
    while (!done.has(current) && !path.has(current)) {
      path.add(current);
      current = parents.get(current)!;
    }
    let cycle = path.has(current);
    let level = current.level;
    for (const row of [...path].reverse()) {
      if (cycle) row.errors.push({ column, reason: 'MANAGER_CYCLE' });
      if (row === current) cycle = false;
      if (level !== null) row.level = ++level;
      done.add(row);
    }
  }
}

const sourceRow = z.strictObject({
  rowNo: z.int().min(1).max(1048576),
  values: z.custom<Record<string, string>>(
    (v) =>
      !!v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) &&
      Reflect.ownKeys(v).every(
        (k) =>
          typeof k === 'string' &&
          letters.includes(k) &&
          typeof Object.getOwnPropertyDescriptor(v, k)?.value === 'string',
      ),
  ),
});

export async function parseOnboardRows(
  input: unknown,
  today: string,
  // DEC-1568 调用方须由真实数据库按工号唯一索引的同一表达式 lower(code) 计算，按原序返回。
  lowerCodes: (codes: string[]) => Promise<string[]>,
) {
  if (!Array.isArray(input) || !input.length || input.length > EXIT_IMPORT_ROW_LIMIT)
    throw new AppError('VALIDATION_FAILED', '导入行数不合法');
  const parsed = z.array(sourceRow).safeParse(input);
  if (!parsed.success || new Set(parsed.data.map((r) => r.rowNo)).size !== input.length)
    throw new AppError('VALIDATION_FAILED', '请检查导入行号和单元格');
  const rows = parsed.data.map((row) => parseRow(row, today));
  indexRows(rows, 'email', (value) => value.toLowerCase());
  const codes = rows.flatMap(({ data }) => [data.code, data.directManagerCode]).filter((code) => code !== undefined);
  const keys = await lowerCodes([...codes]);
  if (keys.length !== codes.length) throw new Error('工号小写结果数量不符');
  const keyByCode = new Map(codes.map((code, i) => [code, keys[i]!]));
  rankManagers(rows, (code) => keyByCode.get(code)!);
  return rows.map((row) => {
    row.errors.sort((a, b) => letters.indexOf(a.column) - letters.indexOf(b.column));
    const data = row.errors.length ? null : row.data;
    const { school, major } = data ?? {};
    const education = school || major ? { ...(school && { school }), ...(major && { major }) } : null;
    return { ...row, data, education };
  });
}

export function cleanOnboardCell(text: string): string {
  // DEC-1596：u 模式保留配对代理项；4b 暂存原始行时也只替换不能进入 jsonb 的字符。
  return text.replaceAll('\0', '�').replace(/[\uD800-\uDFFF]/gu, '�');
}
