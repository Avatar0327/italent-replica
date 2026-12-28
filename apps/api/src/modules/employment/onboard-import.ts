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
  if (isHiddenFieldText(text)) return 'INVALID_FORMAT';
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
    const reason = parseCell(data, column, values[column.letter]?.trim() ?? '', today);
    if (reason) errors.push({ column: column.letter, reason });
  }
  return { rowNo, data, errors, managerRowNo: null, level: null };
}

// 保留所有命中，避免引用重复键时任意挑选上级。
function indexRows(rows: Row[], key: Key) {
  const index = new Map<string, Row[]>();
  for (const row of rows) {
    const value = row.data[key]?.toLowerCase();
    if (!value) continue;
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

function rankManagers(rows: Row[]) {
  const sources = indexRows(rows, 'sourceCode');
  const codes = indexRows(rows, 'code');
  const column = letterOf('directManagerCode');
  const parents = new Map<Row, Row>();
  const done = new Set<Row>();
  for (const row of rows) {
    const key = row.data.directManagerCode?.toLowerCase() ?? '';
    const matches = new Set([...(sources.get(key) ?? []), ...(codes.get(key) ?? [])]);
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
      Object.entries(v).every(([k, value]) => letters.includes(k) && typeof value === 'string'),
  ),
});

export function parseOnboardRows(input: unknown, today: string) {
  if (!Array.isArray(input) || !input.length || input.length > EXIT_IMPORT_ROW_LIMIT)
    throw new AppError('VALIDATION_FAILED', '导入行数不合法');
  const parsed = z.array(sourceRow).safeParse(input);
  if (!parsed.success || new Set(parsed.data.map((r) => r.rowNo)).size !== input.length)
    throw new AppError('VALIDATION_FAILED', '请检查导入行号和单元格');
  const rows = parsed.data.map((row) => parseRow(row, today));
  indexRows(rows, 'email');
  rankManagers(rows);
  return rows.map((row) => {
    row.errors.sort((a, b) => letters.indexOf(a.column) - letters.indexOf(b.column));
    const data = row.errors.length ? null : row.data;
    const { school, major } = data ?? {};
    const education = school || major ? { ...(school && { school }), ...(major && { major }) } : null;
    return { ...row, data, education };
  });
}
