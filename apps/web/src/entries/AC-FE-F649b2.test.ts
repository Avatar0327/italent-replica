// @vitest-environment happy-dom
/**
 * F-649b-b2：结果未知后关闭重开仍锁定，回查原单后按原命令重发（同键、同版本、同请求体），
 * 重发再未知仍锁定，重放被拒或查询确认失败才解锁、换新键重提。
 * 接线：真实 AddEntry + 真实提交内核 + 真实 API 客户端；FormOverlay 换成只转交 props 的替身（表单控件不在本测范围）。
 * 回执形状照 employment/routes.ts 创建业务（id / employeeId / revision / employeeRevision）与 F-120 结果查询。
 */
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { createFormStore } from '../foundation/forms/store.js';
import { FormCommands } from '../foundation/forms/useCommandForm.js';
import type { FormOverlayProps } from '../foundation/FormOverlay.js';
import { AddEntry } from './AddEntry.js';
import { object } from './model.js';

const overlay = vi.hoisted(() => ({ props: undefined as FormOverlayProps | undefined }));
vi.mock('../foundation/FormOverlay.js', async () => {
  const { createElement } = await import('react');
  return {
    FormOverlay(props: FormOverlayProps) {
      overlay.props = props;
      return createElement('div', { role: 'dialog' }, props.footerExtra);
    },
  };
});
vi.mock('../foundation/Permissions.js', () => ({
  usePermissions: () => ({
    snapshot: { objects: { [object]: { dataOperations: { create: true } } } },
    can: () => true,
    field: () => ({ visible: true, editable: true }),
  }),
}));

const personId = '71000000-0000-4000-8000-000000000001';
const entryId = '72000000-0000-4000-8000-000000000001';
const session = {
  tenantId: 'synthetic-tenant',
  identityKey: 'synthetic-user',
  tenantName: '合成租户',
  timezone: 'Asia/Shanghai',
  displayName: '合成用户',
  source: 'server' as const,
};
const values = {
  employeeId: personId,
  effectiveDate: '2026-10-15',
  departmentId: '73000000-0000-4000-8000-000000000001',
  employType: 'internal',
  loginEmail: 'entry@example.com',
};
type Reply = 503 | 400 | 403 | 201;
interface Write {
  path: string;
  method: string;
  key: string | null;
  revision: string | null;
  body: string;
}
const fail = (status: number, code: string) => Response.json({ error: { code, message: '合成拒绝' } }, { status });
let writes: Write[];
let replies: Reply[];
let verdict: 'failed' | undefined;
let refresh: Mock<() => Promise<void>>;
let denied: Mock<() => Promise<void>>;
let root: ReturnType<typeof createRoot>;
let revision: number;
let hold: Promise<void> | undefined;
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  [writes, replies, verdict, revision, hold] = [[], [], undefined, 8, undefined];
  refresh = vi.fn(async () => {});
  denied = vi.fn(async () => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit) => {
      if (path.includes('/commands/')) {
        const commandId = decodeURIComponent(path.split('/').at(-2)!);
        if (!verdict) return fail(404, 'NOT_FOUND');
        const result = { commandId, status: verdict, commandType: null, businessType: null, businessId: null };
        return Response.json({ ...result, revision: null, httpStatus: 400, completedAt: '2026-10-15T01:00:00Z' });
      }
      if (init.method !== 'POST') return Response.json({ id: personId, name: '合成入职甲', revision });
      const headers = new Headers(init.headers);
      const [key, ifMatch] = [headers.get('idempotency-key'), headers.get('if-match')];
      writes.push({ path, method: init.method, key, revision: ifMatch, body: String(init.body) });
      const status = replies.shift() ?? 201;
      await hold;
      if (status === 503) return fail(503, 'SERVICE_UNAVAILABLE');
      if (status === 400) return fail(400, 'VALIDATION_FAILED');
      if (status === 403) return fail(403, 'FORBIDDEN');
      const employeeRevision = ++revision;
      return Response.json({ id: entryId, employeeId: personId, revision: 1, employeeRevision }, { status });
    }),
  );
  root = createRoot(document.body.appendChild(document.createElement('div')));
  const props = { refresh, denied, gate: 'open' as const, retry() {} };
  const tree = h(FormCommands, { store: createFormStore(), children: h(AddEntry, props) });
  await act(async () => root.render(h(SessionProvider, { session, children: tree })));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  overlay.props = undefined;
  vi.unstubAllGlobals();
});

const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.replace(/\s/g, '') === text);
async function click(text: string) {
  expect(button(text), text).toBeDefined();
  await act(async () => button(text)!.click());
}
const dialog = () => document.querySelector('[role=dialog]');
const form = () => overlay.props!.submission!;
// 与 FormOverlay 一致：提交成功后关闭弹窗，失败只保留在表单里。
async function submit() {
  await act(async () => {
    const props = overlay.props!;
    if (props.submission?.locked) return;
    await props.onSubmit(values).then(props.onClose, () => {});
  });
}
async function unknownThenReopen() {
  await click('添加待入职');
  await submit();
  expect(form().status).toBe('unknown');
  await act(async () => overlay.props!.onClose());
  expect(dialog()).toBeNull();
  await click('添加待入职');
  expect(form()).toMatchObject({ status: 'unknown', locked: true });
  expect(button('按原命令重发')).toBeUndefined();
  await act(() => form().reload!());
}

it('F-649b-b2 结果未知后关闭重开仍锁定，回查原单后才提供按原命令重发', async () => {
  replies.push(503);
  await unknownThenReopen();
  expect(form()).toMatchObject({ status: 'unknown', locked: true });
  expect(button('按原命令重发')).toBeDefined();
  await submit();
  expect(writes).toHaveLength(1);
});

it('F-649b-b2 按原命令重发：键、版本、请求体与第一次逐字节相同，再次未知仍锁定', async () => {
  replies.push(503, 503);
  await unknownThenReopen();
  await click('按原命令重发');
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[0]).toMatchObject({ revision: '8', key: expect.any(String) });
  expect(form()).toMatchObject({ status: 'unknown', locked: true });
  await submit();
  expect(writes).toHaveLength(2);
});

it('F-649b-b2 重发被拒（400）时解锁并给出可恢复提示，换新键重提只写一次新命令', async () => {
  replies.push(503, 400);
  await unknownThenReopen();
  await click('按原命令重发');
  expect(form()).toMatchObject({ status: 'rejected', locked: false });
  expect(button('按原命令重发')).toBeUndefined();
  await submit();
  expect(dialog()).toBeNull();
  expect(writes.map((w) => w.key)).toEqual([
    writes[0]!.key,
    writes[0]!.key,
    expect.not.stringMatching(writes[0]!.key!),
  ]);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('F-649b-b2 重发 403 按拒权清屏处理：解锁、复核权限，不再提供原命令重发', async () => {
  replies.push(503, 403);
  await unknownThenReopen();
  await click('按原命令重发');
  expect(denied).toHaveBeenCalledTimes(1);
  expect(form()).toMatchObject({ locked: false });
  expect(form().state).toBeUndefined();
  expect(button('按原命令重发')).toBeUndefined();
  expect(writes).toHaveLength(2);
});

// 重发在途时弹窗可关（提交内核处理中不占 FormOverlay 的 busy）：重开的弹窗按原命令草稿回填过人员、部门。
it('F-649b-b2 重发在途时关闭重开，403 落定后关掉重开的弹窗，不留原草稿的人员与部门', async () => {
  replies.push(503, 403);
  await unknownThenReopen();
  let release = () => {};
  hold = new Promise((resolve) => (release = resolve));
  await click('按原命令重发');
  expect(form()).toMatchObject({ status: 'submitting', locked: true });
  await act(async () => overlay.props!.onClose());
  await click('添加待入职');
  expect(dialog()).not.toBeNull();
  await act(async () => release());
  expect(denied).toHaveBeenCalledTimes(1);
  expect(dialog()).toBeNull();
  await click('添加待入职');
  expect(form().state).toBeUndefined();
  expect(writes).toHaveLength(2);
});

it('F-649b-b2 重发再未知后查询确认失败，才允许换新键重提（新键不同于原键）', async () => {
  replies.push(503, 503);
  await unknownThenReopen();
  await click('按原命令重发');
  verdict = 'failed';
  await act(() => form().queryResult!());
  expect(form()).toMatchObject({ status: 'rejected', locked: false });
  await submit();
  expect(writes).toHaveLength(3);
  expect(writes[2]!.key).not.toBe(writes[0]!.key);
  expect(writes[2]!.body).toBe(writes[0]!.body);
  expect(dialog()).toBeNull();
});

it('F-649b-b2 按原命令重发成功：关闭弹窗、列表刷新一次，只写一次（同键重发）', async () => {
  replies.push(503, 201);
  await unknownThenReopen();
  await click('按原命令重发');
  expect(dialog()).toBeNull();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  await click('添加待入职');
  expect(form()).toMatchObject({ status: 'idle', locked: false });
});
