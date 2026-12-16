// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import { messages as kernel } from '../foundation/forms/messages.js';
import { ui } from '../foundation/messages.js';
import { SessionProvider, type Session } from '../foundation/Session.js';
import { IntegrationPage } from './IntegrationPage.js';
import { m } from './messages.js';

const session: Session = {
  tenantId: 'tenant',
  identityKey: 'reader',
  timezone: 'Asia/Shanghai',
  source: 'server',
  displayName: '',
  tenantName: '',
};
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((node) => node.textContent?.replace(/\s/g, '') === label);
const click = (label: string) => act(async () => button(label)!.click());

it.each([403, 404])('AC-FE-F738 同步结果未知，重开后查询返回 %i：仅拒权清屏，原命令仍锁定', async (status) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const row = { id: crypto.randomUUID(), revision: 3, employeeName: '合成员工', employeeCode: 'ZZ738' };
  const task = { id: crypto.randomUUID(), revision: 1, name: '合成任务', status: 'open', availableActions: ['remind'] };
  const detail = {
    ...row,
    name: { 'zh-CN': '合成方案' },
    tasks: [task],
    availableActions: ['terminate', 'syncTaskText'],
  };
  const posts: (string | null)[] = [];
  const queries: string[] = [];
  let revoked = false;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST') {
      posts.push(new Headers(init.headers).get('idempotency-key'));
      throw new TypeError('合成断网');
    }
    if (path.endsWith('/views')) return Response.json({ counts: { initiated: revoked ? 0 : 1 } });
    if (path.includes('/views/initiated?'))
      return Response.json({ items: revoked ? [] : [row], total: revoked ? 0 : 1 });
    if (path.endsWith('/plans/' + row.id)) return Response.json(detail);
    queries.push(path);
    return Response.json({ error: { code: status === 403 ? 'FORBIDDEN' : 'NOT_FOUND' } }, { status });
  });
  const open = async (key: number) => {
    const children = h(MemoryRouter, { key, children: h(IntegrationPage) });
    await act(async () => root.render(h(SessionProvider, { session, children })));
    await click(row.employeeName);
  };
  const { syncTaskText, terminate, remind } = m.actions;
  const fields = [row.employeeName, row.employeeCode, detail.name['zh-CN'], task.name];
  const visible = [...fields, syncTaskText, terminate, remind];
  const screen = () => document.body.textContent!.replace(/\s/g, '');
  try {
    await open(1);
    await click(syncTaskText);
    expect(posts[0]).toBeTruthy();
    // 重挂页面，保留模块持有的原命令槽。
    await open(2);
    for (const value of visible) expect(screen()).toContain(value);
    revoked = status === 403;
    await click(kernel.query);
    expect(queries).toEqual([`/api/tenant/commands/${posts[0]}/result`]);
    if (revoked) {
      expect(document.querySelector('.detail-drawer')?.textContent).toContain(ui.denied);
      for (const value of [...visible, kernel.query, kernel.original]) expect(screen()).not.toContain(value);
      revoked = false;
      await open(3);
    } else {
      expect(screen()).toContain(kernel.resultPending);
      for (const value of visible) expect(screen()).toContain(value);
    }
    expect(button(kernel.query)).toBeDefined();
    for (const action of [syncTaskText, terminate]) expect(button(action)?.disabled).toBe(true);
    expect(posts).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
