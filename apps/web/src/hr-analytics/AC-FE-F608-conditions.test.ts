import { expect, it } from 'vitest';
import {
  boardQueryFits,
  linkageParams,
  validConditions,
  withBoardPoint,
  type BoardPoint,
} from './board-interaction.js';

const fields = ['department', 'type'].map((key) => ({
  key,
  label: key,
  available: key === 'department',
  options: Array.from({ length: 22 }, (_, index) => ({ value: String(index), label: String(index) })),
}));
const values = (length: number) => fields[0]!.options.slice(0, length).map(({ value }) => value);
const dept = { field: 'department', op: 'eq', values: ['0', '1'] };

it('AC-FE-F608-N 仅接受已授权值和受支持的条件形状，数量在去重前判断', () => {
  expect(validConditions([dept], fields)).toBe(true);
  for (const input of [
    [dept, dept],
    [{ ...dept, field: 'unknown' }],
    [{ ...dept, field: 'type' }],
    [{ ...dept, values: ['0', 'missing'] }],
    [{ ...dept, values: [] }],
    [{ ...dept, values: ['0', '坏\u0000值'] }],
    [{ ...dept, values: Array(21).fill('0') }],
    [{ ...dept, op: 'is_empty' }],
    [{ ...dept, op: 'invalid' }],
    [{ ...dept, includeChildren: true }],
    [{ field: 'type', op: 'not_empty' }],
  ]) {
    expect(validConditions(input, fields), JSON.stringify(input)).toBe(false);
  }
  const both = fields.map((field) => ({ ...field, available: true }));
  expect(
    validConditions(
      [
        { ...dept, values: values(20) },
        { ...dept, field: 'type', values: values(12) },
      ],
      both,
    ),
  ).toBe(true);
  expect(
    validConditions(
      [
        { ...dept, values: values(20) },
        { ...dept, field: 'type', values: values(13) },
      ],
      both,
    ),
  ).toBe(false);
});

it('AC-FE-F608-N 按编码后查询串计字节，精确接受 6144 边界', () => {
  const suffix = new URLSearchParams({ value: '测' }).toString();
  expect(boardQueryFits('/board?' + suffix.padEnd(6144, 'a'))).toBe(true);
  expect(boardQueryFits('/board?' + suffix.padEnd(6145, 'a'))).toBe(false);
});

it('AC-FE-F608-N 联动保持组与系列成对，锁定四源、每源八点和总数十六点', () => {
  const point = (source: string, group: string, series?: string): BoardPoint => ({
    source,
    group,
    series,
    label: '合成点',
    sourceLabel: '合成来源',
  });
  const paired = [point('sourceA', 'groupA', 'seriesA'), point('sourceA', 'groupA', 'seriesB')];
  expect(linkageParams(paired)).toEqual([
    {
      source: 'sourceA',
      points: [
        { group: 'groupA', series: 'seriesA' },
        { group: 'groupA', series: 'seriesB' },
      ],
    },
  ]);
  expect(withBoardPoint(paired, paired[0]!)).toEqual([paired[1]]);
  const eight = (source: string) => Array.from({ length: 8 }, (_, index) => point(source, String(index)));
  expect(withBoardPoint(eight('sourceA'), point('sourceA', '9'))).toBeUndefined();
  expect(withBoardPoint([...eight('sourceA'), ...eight('sourceB')], point('sourceC', '1'))).toBeUndefined();
  expect(
    withBoardPoint(
      ['a', 'b', 'c', 'd'].map((source) => point(source, '1')),
      point('e', '1'),
    ),
  ).toBeUndefined();
  expect(withBoardPoint([], point('sourceA', ''))).toBeUndefined();
});
