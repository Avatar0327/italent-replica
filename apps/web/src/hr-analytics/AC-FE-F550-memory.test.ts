import { describe, expect, it } from 'vitest';
import { boardFilterMemory, boardMemoryFilters, type RememberedFilters } from './board-filter-memory.js';

const scope = { tenantId: 'tenant', userId: 'user', identityKey: 'identity' };
const record: RememberedFilters = { filters: { departmentId: '10000000-0000-4000-8000-000000000001' } };

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    values,
  };
}

describe('AC-FE-F550 看板筛选记忆', () => {
  it('分别隔离租户、用户、身份和看板；没有用户标识不得记忆', () => {
    const store = storage();
    boardFilterMemory(scope, 'movement', store).save(record, true);
    expect(boardFilterMemory(scope, 'movement', store).load()).toEqual(record);
    for (const field of Object.keys(scope)) {
      expect(boardFilterMemory({ ...scope, [field]: 'other' }, 'movement', store).load()).toBeUndefined();
    }
    expect(boardFilterMemory(scope, 'process', store).load()).toBeUndefined();
    expect(boardFilterMemory({ ...scope, userId: undefined }, 'movement', store).load()).toBeUndefined();
  });

  it('未成功应用不覆盖上一份记忆，重置删除', () => {
    const store = storage();
    const memory = boardFilterMemory(scope, 'movement', store);
    memory.save(record, false);
    expect(store.values.size).toBe(0);
    memory.save(record, true);
    memory.save({ filters: {} }, false);
    expect(memory.load()).toEqual(record);
    memory.clear();
    expect(memory.load()).toBeUndefined();
    expect(store.values.size).toBe(0);
  });

  it.each([
    ['movement', { filters: {} }],
    ['structure', { filters: {} }],
    ['process', { filters: {}, preset: 'last30Days' }],
    ['contract', { filters: {}, preset: 'thisYear' }],
  ] as const)('%s 成功应用空条件时删除键而非写入空记录', (code, cleared) => {
    const store = storage();
    const memory = boardFilterMemory(scope, code, store);
    const filters =
      code === 'structure'
        ? { conditions: JSON.stringify([{ field: 'departmentId', op: 'eq', values: [record.filters.departmentId] }]) }
        : code === 'contract'
          ? { termType: 'fixed' }
          : record.filters;
    memory.save({ filters }, true);
    expect(store.values.size).toBe(1);
    memory.save(cleared, true);
    expect(store.values.size, '无有效条件时不得留下记忆键').toBe(0);
  });

  it.each([
    '{',
    '{"version":2,"filters":{}}',
    '{"version":1,"filters":{"departmentId":["a","b"]}}',
    '{"version":1,"filters":{"employeeName":"不应保存"}}',
    '{"version":1,"filters":{},"preset":"thisYear"}',
  ])('版本或格式不匹配即丢弃：%s', (invalid) => {
    const store = storage();
    const memory = boardFilterMemory(scope, 'movement', store);
    memory.save(record, true);
    const key = [...store.values.keys()][0]!;
    store.setItem(key, invalid);
    expect(memory.load()).toBeUndefined();
    expect(store.values.size).toBe(0);
  });

  it('读取、写入和删除抛错都不阻断页面', () => {
    const fail = () => {
      throw new Error('storage unavailable');
    };
    const memory = boardFilterMemory(scope, 'movement', { getItem: fail, setItem: fail, removeItem: fail });
    expect(memory.load()).toBeUndefined();
    expect(() => memory.save(record, true)).not.toThrow();
    expect(() => memory.clear()).not.toThrow();
  });

  it.each([
    ['process', 'last30Days', { from: '2026-11-01', to: '2026-11-30' }],
    ['contract', 'thisYear', { changeFrom: '2027-01-01', changeTo: '2027-12-31' }],
  ] as const)('按当前默认日期恢复 %s 的预设，不改写自定义日期', (code, preset, defaults) => {
    const memory = boardFilterMemory(scope, code, storage());
    const filters = code === 'contract' ? { termType: 'fixed' } : record.filters;
    memory.save({ filters, preset }, true);
    expect(boardMemoryFilters(defaults, memory.load()!)).toEqual({ ...defaults, ...filters });
    const custom = Object.fromEntries(Object.keys(defaults).map((key) => [key, '2026-10-01']));
    memory.save({ filters: custom }, true);
    expect(boardMemoryFilters(defaults, memory.load()!)).toEqual(custom);
  });
});
