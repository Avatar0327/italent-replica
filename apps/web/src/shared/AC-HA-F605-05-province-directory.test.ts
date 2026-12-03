// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { ProvinceName, provinceOptions } from './ProvinceField.js';

const row = (name: string) => ({ code: '440000', level: 1, parentCode: null, name });

it('省份字典只接受唯一的六位省级编码，不把城市降级为可选项', () => {
  expect(provinceOptions({ items: [row('广东省')] })).toEqual([{ label: '广东省', value: '440000' }]);
  expect(() => provinceOptions({ items: [{ ...row('广州市'), code: '440100', level: 2 }] })).toThrow();
  expect(() => provinceOptions({ items: [row('广东省'), row('重复')] })).toThrow();
});

it('切租户后丢弃旧字典响应，即使请求实现没有处理 abort', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let oldRequest: ((response: Response) => void) | undefined;
  const tenants: (string | null)[] = [];
  vi.stubGlobal('fetch', (_path: string, init: RequestInit) => {
    const tenant = new Headers(init.headers).get('x-tenant-id');
    tenants.push(tenant);
    if (tenant === 'original') return new Promise<Response>((resolve) => (oldRequest = resolve));
    return Promise.resolve(Response.json({ items: [row('当前租户回执')] }));
  });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const render = (tenantId: string) =>
    act(() =>
      root.render(
        createElement(SessionProvider, {
          session: {
            source: 'server',
            tenantId,
            identityKey: 'same-actor',
            tenantName: '合成租户',
            timezone: 'Asia/Shanghai',
            displayName: '合成 HR',
          },
          children: createElement(ProvinceName, { value: '440000' }),
        }),
      ),
    );
  try {
    await render('original');
    await render('current');
    expect(host.textContent).toBe('当前租户回执');
    await act(() => oldRequest?.(Response.json({ items: [row('旧租户回执')] })));
    expect(host.textContent).toBe('当前租户回执');
    expect(tenants).toEqual(['original', 'current']);
  } finally {
    await act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
