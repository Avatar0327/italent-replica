// @vitest-environment happy-dom
import { HR_PROCESS_COMPONENTS } from '@italent/domain';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SessionProvider, type Session } from '../foundation/Session.js';
import { ProcessBoard } from './ProcessBoard.js';

const asOf = '2026-10-20';
const windowData = { asOf, from: '2026-09-21', to: asOf, hasDataPermission: true };
const component = HR_PROCESS_COMPONENTS.find(({ code }) => code === 'inFlightList')!;
const overview = { ...windowData, components: [{ ...component, total: 0, groups: [] }] };
const detail = { ...windowData, ...component, total: 0, page: 1, pageSize: 20, items: [] };
const session: Session = {
  tenantId: '10000000-0000-4000-8000-000000000041',
  identityKey: '合成会话甲',
  tenantName: '合成租户甲',
  displayName: '合成操作人',
  timezone: 'Asia/Shanghai',
  source: 'server',
};

it.each([
  ['会话', { identityKey: '合成会话乙' }],
  ['租户', { tenantId: '10000000-0000-4000-8000-000000000042' }],
])('AC-HA-F547-09 B51 切换%s使页内明细的迟到 CSV 失效', async (_kind, next) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const file = vi.spyOn(URL, 'createObjectURL');
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const signals: AbortSignal[] = [];
  vi.stubGlobal('fetch', (input: string, options: RequestInit = {}) => {
    const path = input.split('?')[0];
    if (path?.endsWith('/export')) {
      signals.push(options.signal!);
      expect(new Headers(options.headers).get('x-tenant-id')).toBe(session.tenantId);
      return pending;
    }
    if (path?.endsWith('/inFlightList')) return Promise.resolve(Response.json(detail));
    if (path?.endsWith('/organization-candidates')) return Promise.resolve(Response.json({ items: [] }));
    return Promise.resolve(Response.json(overview));
  });
  const render = (context: Session) =>
    act(async () => {
      root.render(
        h(SessionProvider, {
          session: context,
          children: h(ProcessBoard, { title: '人事流程看板', today: asOf, refresh() {} }),
        }),
      );
    });
  try {
    await render(session);
    const action = host.querySelector<HTMLButtonElement>('.hr-board-export button');
    expect(action).not.toBeNull();
    await act(async () => action!.click());
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    await render({ ...session, ...next });
    expect(signals[0]?.aborted).toBe(true);
    await act(async () => release(new Response('合成流程', { headers: { 'content-type': 'text/csv' } })));
    expect(file).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
