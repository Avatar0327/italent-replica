import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { EntriesPage } from './EntriesPage.js';
import { object } from './model.js';

const operations = { create: true };
let omitted = '';
vi.mock('../foundation/Permissions.js', () => ({
  usePermissions: () => ({
    snapshot: { objects: { [object]: { dataOperations: operations } } },
    can: (button: string) => button !== omitted,
    field: (key: string) => ({ visible: key !== omitted, editable: key !== omitted }),
  }),
}));

it('F-649b 工具栏同时要求新增操作、按钮、选人及实际写入字段权限', () => {
  const render = () => renderToStaticMarkup(createElement(EntriesPage));
  expect(render()).toContain('添加待入职');
  for (omitted of ['Employment.Create', 'name', 'kind', 'mode', 'departmentId', 'employType', 'effectiveDate'])
    expect(render()).not.toContain('添加待入职');
  omitted = '';
  operations.create = false;
  expect(render()).not.toContain('添加待入职');
});
