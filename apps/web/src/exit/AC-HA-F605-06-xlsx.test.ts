import { expect, it } from 'vitest';
import { buildXlsx, importHeader, requiredRows } from '../../smoke/exit-import-fixtures.js';
import { importRowsOf } from './exit-import-model.js';
import { readXlsx } from './xlsx-reader.js';

const header = [...importHeader, '工作地省份编码', '籍贯省份编码'];

async function parse(cells: string) {
  const bytes = await buildXlsx([header, requiredRows(1)[0]!], { rowsXml: `<row r="9">${cells}</row>` });
  return importRowsOf(await readXlsx(bytes));
}

it('共享字符串与内联文本按表头各自映射，原文本列保留，空白省份不生成键', async () => {
  const [first, second] = requiredRows(2);
  first![9] = '合成工作地';
  first![18] = '合成籍贯';
  // 与撤掉 AA 查看权的错误报告一致，AB 的表头也能出现在物理 AA 列。
  const sheet = [
    [...importHeader, '籍贯省份编码', '工作地省份编码'],
    [...first!, ' 440000 ', '110000'],
    [...second!, '  ', null],
  ];
  const result = importRowsOf(await readXlsx(await buildXlsx(sheet)));
  expect(result).toMatchObject({
    rows: [
      { place: '合成工作地', registAddress: '合成籍贯', nativeRegionCode: ' 440000 ', placeRegionCode: '110000' },
      { rowNo: 3 },
    ],
  });
  if ('rows' in result) {
    expect(result.rows[1]).not.toHaveProperty('placeRegionCode');
    expect(result.rows[1]).not.toHaveProperty('nativeRegionCode');
  }
  expect(await parse('<c r="AA9" t="inlineStr"><is><t>440000</t></is></c><c r="AB9" s="1"/>')).toMatchObject({
    rows: [{ rowNo: 2 }, { rowNo: 9, placeRegionCode: '440000' }],
  });
});

it.each([
  ['数值', '<c r="AA9" t="n" s="1"><v>440000</v></c>', 'AA'],
  ['公式数字缓存', '<c r="AA9"><f>440000</f><v>440000</v></c>', 'AA'],
  ['公式文本缓存', '<c r="AB9" t="str"><f>"110000"</f><v>110000</v></c>', 'AB'],
  ['共享公式无缓存', '<c r="AB9"><f t="shared" si="0"/></c>', 'AB'],
  ['布尔值', '<c r="AB9" t="b"><v>1</v></c>', 'AB'],
  ['科学计数法文本', '<c r="AA9" t="inlineStr"><is><t>4.4E5</t></is></c>', 'AA'],
])('%s 无可发送的行，报实际行号与独立字段列', async (_label, cell, column) => {
  expect(await parse(cell)).toEqual({
    issues: [{ rowNo: 9, column, reason: 'REGION_CODE_INVALID' }],
  });
});
