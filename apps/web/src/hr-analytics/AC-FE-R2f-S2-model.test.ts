import { HR_STRUCTURE_COMPONENTS, type HrStructureCode } from '@italent/domain';
import { expect, it } from 'vitest';
import { structureCards, structureDetailUrl, structureOrgUrl, structureOverviewUrl } from './structure-model.js';

const asOf = '2026-10-01';
const params = (path: string) => Object.fromEntries(new URL(path, 'https://example.com').searchParams);

it('AC-FE-R2f-03 两个包含下级独立传递，A、D、E 共用已应用条件', () => {
  const conditions = JSON.stringify([
    { field: 'institutionId', op: 'eq', values: ['10000000-0000-4000-8000-000000000001'], includeChildren: true },
    { field: 'departmentId', op: 'ne', values: ['10000000-0000-4000-8000-000000000002'], includeChildren: false },
    { field: 'employmentForm', op: 'eq', values: ['zz_full_time'] },
    { field: 'employmentType', op: 'eq', values: ['合成人员 & 类别'] },
  ]);
  const filters = { asOf, conditions };
  const points = [{ source: '6.14', sourceLabel: '性别结构', group: '男', label: '男' }];
  const linkage = JSON.stringify([{ source: '6.14', points: [{ group: '男' }] }]);
  expect(params(structureOverviewUrl(filters, points))).toEqual({ ...filters, linkage });
  expect(params(structureDetailUrl('6.14', filters, 2, '空/ & +', points))).toEqual({
    ...filters,
    linkage,
    group: '空/ & +',
    page: '2',
    pageSize: '20',
  });
  expect(params(structureDetailUrl('6.14', filters, undefined, '空/ & +', points))).toEqual({
    ...filters,
    linkage,
    group: '空/ & +',
  });
  expect(params(structureDetailUrl('6.02', { asOf }, 1))).not.toHaveProperty('group');
  expect(params(structureOrgUrl(asOf))).toEqual({ object: 'HrStructure', asOf });
});

it('AC-FE-R2f-03 平均卡对 count、前二十柱不重算总人数、占比条展示全量机构的各自分子分母', () => {
  const groups = Array.from({ length: 21 }, (_, n) => ({
    key: `ZZ_FER2F_${n}`,
    label: `机构 ${n}`,
    count: 2,
    total: 7,
    ratio: 0.2857,
  }));
  const components = HR_STRUCTURE_COMPONENTS.map((component) => {
    const code: HrStructureCode = component.code;
    if (code === '6.04') return { ...component, value: 42, groups: groups.slice(0, 20) };
    if (code === '6.11') return { ...component, value: 42, groups };
    if (code === '6.02') return { ...component, value: 36.3, count: 5, groups: null };
    if (code === '6.03') return { ...component, value: null, count: 0, groups: null };
    return { ...component, value: component.kind === 'unavailable' ? null : 0, groups: null };
  });
  const cards = structureCards({ asOf, hasDataPermission: true, components: components.reverse() });
  expect(cards.map(({ code }) => code)).toEqual(HR_STRUCTURE_COMPONENTS.map(({ code }) => code));
  expect(cards[1]).toMatchObject({ body: 'stat', text: '36.3 岁', wholeCount: 5 });
  expect(cards[2]).toMatchObject({ body: 'stat', text: '—', wholeCount: 0 });
  const column = cards.find(({ code }) => code === '6.04')!;
  expect(column).toMatchObject({ body: 'column', wholeCount: 42 });
  expect(column.points).toHaveLength(20);
  expect(column.points[0]).toMatchObject({ value: 2, text: '2' });
  const ratio = cards.find(({ code }) => code === '6.11')!;
  expect(ratio).toMatchObject({ body: 'bar', ratio: true });
  expect(ratio.points).toHaveLength(21);
  expect(ratio.points[20]).toMatchObject({ value: 0.2857, text: '28.57% · 2 / 7' });
  expect(cards.slice(8, 10)).toMatchObject([
    { body: 'map', wholeCount: null, points: [] },
    { body: 'map', wholeCount: null, points: [] },
  ]);
});
