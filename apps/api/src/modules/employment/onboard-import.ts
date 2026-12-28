import { StatSheet } from '../analytics/stat-xlsx.js';
import { importWorkbook } from './import-workbook.js';

export const onboardTemplate = () => importWorkbook(new Map([['empty', new StatSheet()]]));

export function parseOnboardRows(
  _input: unknown,
  _today: string,
): {
  rowNo: number;
  data: Record<string, string> | null;
  errors: { column: string; reason: string }[];
  managerRowNo: number | null;
  level: number | null;
}[] {
  return [];
}
