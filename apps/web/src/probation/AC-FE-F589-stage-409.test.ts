// @vitest-environment happy-dom
/**
 * F-589：转正申请弹窗点“暂存”遇 409，拒绝不得漏成全局未处理 Promise 拒绝；冲突提示与自动重读照旧。
 * 冒烟 v819 的调用栈：ProbationForm stage → useProbationCommand.submit → ConflictCommands run（非 done 即抛）。
 * 整页渲染真实 RegularizeForm、点真实暂存按钮，纯函数单测覆盖不到 onClick 这段接线。
 */
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConflictCommands } from '../foundation/forms/ConflictCommands.js';
import { messages as kernel } from '../foundation/forms/messages.js';
import { PermissionsProvider } from '../foundation/Permissions.js';
import { SessionProvider } from '../foundation/Session.js';
import { m } from './messages.js';
import { object } from './model.js';
import { RegularizeForm } from './ProbationForm.js';

const tenant = '10000000-0000-4000-8000-000000000589';
const employeeId = '30000000-0000-4000-8000-000000000589';
const session = {
  tenantId: tenant,
  identityKey: 'synthetic-f589',
  tenantName: '合成租户',
  timezone: 'Asia/Shanghai',
  displayName: '合成用户',
  source: 'server' as const,
};
const snapshot = { session: { tenantId: tenant, timezone: 'Asia/Shanghai' }, apps: [], scope: [], adminMenus: [] };
// 同 probation-fixtures.ts routePermissions：转正申请要 create + update 与 Create / Submit 按钮权
const permission = (objectCode: string) => ({
  objectCode,
  dataOperations: { read: true, create: true, update: true },
  viewableFields: ['effectiveDate'],
  editableFields: objectCode === object ? ['effectiveDate'] : [],
  buttons: ['Employment.Create', 'Employment.Submit'].map((buttonCode) => ({ buttonCode, level: 'detail' })),
});
// 形状照 probation-routes.ts probationDetail（GET /employees/:id/probation）
const detail = {
  employeeId,
  revision: 4,
  recordId: '40000000-0000-4000-8000-000000000589',
  entryDate: '2026-08-01',
  hasProbation: true,
  startDate: '2026-08-01',
  months: 3,
  expectedEndDate: '2026-10-31',
  regularizationDate: null,
  actualEndDate: null,
  regularizationBusinessId: null,
  regularizationState: null,
  regularizationMode: null,
  probationResult: null,
  records: [],
};
// 形状照 regularization-drafts.ts 暂存视图：别人已暂存过一次（revision 1），本页打开时还是 0
let draftRevision: number;
const draftView = () => ({ id: employeeId, employeeId, revision: draftRevision, temporary: null, applicationId: null });
// 形状照 apps/api errors.ts handleError（RevisionConflictError）
const conflict = {
  error: { code: 'REVISION_CONFLICT', message: '暂存已变更，请刷新后显式重提', details: { expected: 1 } },
};

let root: Root;
let calls: { method: string; path: string }[];
let unhandled: unknown[];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);
const draftPath = `/api/tenant/employment/employees/${employeeId}/regularization-draft`;

function stub() {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = init?.method ?? 'GET';
    calls.push({ method, path: url.pathname });
    if (url.pathname.endsWith('/permission/me/snapshot')) return Response.json(snapshot);
    const objectCode = /\/permission\/me\/objects\/([^/]+)$/.exec(url.pathname)?.[1];
    if (objectCode) return Response.json(permission(decodeURIComponent(objectCode)));
    if (url.pathname.endsWith(`/employees/${employeeId}/probation`)) return Response.json(detail);
    if (url.pathname === draftPath) {
      if (method === 'PUT') return Response.json(conflict, { status: 409 });
      return Response.json(draftView());
    }
    if (url.pathname.endsWith('/probation-results'))
      return Response.json({ items: [{ code: 'pass', name: '合成通过', enabled: true }] });
    return Response.json({ items: [] });
  });
}
const text = () => document.body.textContent ?? '';
const button = (label: string) => {
  const found = [...document.querySelectorAll('button')].find((node) => node.textContent?.replace(/\s/g, '') === label);
  expect(found, label).toBeDefined();
  return found!;
};
/** 等 fetch 回执、React 提交与 Node 的未处理拒绝检测（宏任务之后）都跑完。 */
async function settle(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  draftRevision = 0;
  calls = [];
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
  stub();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  process.off('unhandledRejection', onUnhandled);
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AC-FE-F589 暂存遇 409 不留未处理拒绝', () => {
  it('点暂存遇 409：提示冲突、自动重读暂存视图，且不产生全局未处理拒绝', async () => {
    const row = { id: detail.recordId, employeeId, revision: 4 };
    const props = { row, application: true, onClose() {}, onDone() {}, refresh: async () => undefined };
    const form = h(ConflictCommands, { children: h(RegularizeForm, props) });
    const page = h(PermissionsProvider, { children: form });
    await act(async () => root.render(h(SessionProvider, { session, children: page })));
    await settle();
    expect(text()).toContain(m.entries.apply);
    draftRevision = 1;
    const before = calls.filter((call) => call.method === 'GET' && call.path === draftPath).length;
    await act(async () => button(m.stage).click());
    await settle();
    expect(calls.filter((call) => call.method === 'PUT').map((call) => call.path)).toEqual([draftPath]);
    // 409 时界面与重读不变：冲突提示在、内核自动重读同一个暂存视图、不提示“已暂存”
    expect(text()).toContain(kernel.conflict);
    expect(calls.filter((call) => call.method === 'GET' && call.path === draftPath).length).toBe(before + 1);
    expect(text()).not.toContain(m.staged);
    expect(unhandled.map((reason) => (reason as Error)?.message)).toEqual([]);
  });
});
