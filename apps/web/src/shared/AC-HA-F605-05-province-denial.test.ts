// @vitest-environment happy-dom
import type { FormInstance } from 'antd';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ApiError } from '../foundation/client.js';
import type { CommandForm } from '../foundation/forms/useCommandForm.js';
import type { Latest } from '../foundation/forms/store.js';
import type { ObjectPermission } from '../foundation/permission-model.js';
import { useDeniedRefill, useProvinceDenial } from './useProvinceDenial.js';

const permissions = vi.hoisted(() => ({ ensure: vi.fn(), objects: {} as Record<string, ObjectPermission> }));
vi.mock('../foundation/Permissions.js', () => ({
  usePermissions: () => ({ ensure: permissions.ensure, snapshot: { objects: permissions.objects } }),
}));

it('权限快照更换后，旧省份回读不得发布或解除锁定', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const object = 'TenantBase.EmploymentRecord';
  const original = {
    objectCode: object,
    viewableFields: ['placeRegionCode'],
    editableFields: [],
    dataOperations: {},
    buttons: [],
  };
  const revoked = { ...original, viewableFields: [] };
  permissions.objects = { [object]: original };
  permissions.ensure.mockResolvedValue(original);
  const form = {
    getFieldsValue: () => ({ placeRegionCode: '440000' }),
    setFieldsValue: vi.fn(),
    setFieldValue: vi.fn(),
  } as unknown as FormInstance;
  const command = { peek: () => undefined, clear: vi.fn() } as unknown as CommandForm;
  let finishRead: (snapshot: Latest) => void = () => {};
  const read = vi.fn(() => new Promise<Latest>((resolve) => (finishRead = resolve)));
  function Editor() {
    const denial = useProvinceDenial(form, object, 'business');
    useDeniedRefill(denial.refill, []);
    return createElement(
      'div',
      null,
      createElement('button', {
        onClick: () => void denial.recover(new ApiError(403, 'FORBIDDEN', 'forbidden', '拒权'), command, read),
      }),
      createElement('button', { disabled: !denial.ready }, '提交'),
      createElement('output', null, String(denial.latest?.values.placeRegionCode ?? '')),
    );
  }
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(() => root.render(createElement(Editor)));
    await act(() => host.querySelector('button')!.click());
    expect(read).toHaveBeenCalledOnce();
    permissions.objects = { [object]: revoked };
    await act(() => {
      root.render(createElement(Editor));
      finishRead({ id: 'business', revision: 2, values: { placeRegionCode: '110000' } });
    });
    expect(host.querySelector('output')?.textContent).toBe('');
    expect(host.querySelectorAll('button')[1]?.disabled).toBe(true);
    expect(form.setFieldsValue).not.toHaveBeenCalledWith(expect.objectContaining({ placeRegionCode: '110000' }));
  } finally {
    await act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
