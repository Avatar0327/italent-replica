// @vitest-environment happy-dom
/**
 * F-649b-b2：结果未知后关闭重开仍锁定，回查原单后按原命令重发（同键、同版本、同请求体），
 * 重发再未知仍锁定，重放被拒或查询确认失败才解锁、换新键重提。
 * 接线：真实 AddEntry + 真实提交内核 + 真实 API 客户端；FormOverlay 换成只转交 props 的替身（表单控件不在本测范围）。
 * 回执形状照 employment/routes.ts 创建业务（id / employeeId / revision / employeeRevision）与 F-120 结果查询。
 */
import { act, createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { createFormStore } from '../foundation/forms/store.js';
import { FormCommands } from '../foundation/forms/useCommandForm.js';
import type { FormOverlayProps } from '../foundation/FormOverlay.js';
import type { Values } from '../foundation/forms/values.js';
import { AddEntry } from './AddEntry.js';
import { EntryStore } from './commands.js';
import { object } from './model.js';

const overlay = vi.hoisted(() => ({ props: undefined as FormOverlayProps | undefined, controls: {} as Values }));
// 替身按 antd 表单的方式持有控件值：挂载时取 initialValues，内核草稿变化时回填（useDraftRefill），重新挂载才清空。
vi.mock('../foundation/FormOverlay.js', async () => {
  const { createElement, useRef } = await import('react');
  return {
    FormOverlay(props: FormOverlayProps) {
      const controls = useRef<Values>({ ...props.initialValues });
      Object.assign(controls.current, props.submission?.state?.values);
      [overlay.props, overlay.controls] = [props, controls.current];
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
let verdict: 'failed' | 'succeeded' | undefined;
let refresh: Mock<() => Promise<void>>;
let denied: Mock<() => Promise<void>>;
let root: ReturnType<typeof createRoot>;
let revision: number;
let hold: Promise<void> | undefined;
let querying: Promise<void> | undefined;
let refreshing: Promise<void> | undefined;
let switchTab: (shown: boolean) => void;
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  [writes, replies, verdict, revision] = [[], [], undefined, 8];
  [hold, querying, refreshing] = [undefined, undefined, undefined];
  refresh = vi.fn(async () => void (await refreshing));
  denied = vi.fn(async () => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit) => {
      if (path.includes('/commands/')) {
        const commandId = decodeURIComponent(path.split('/').at(-2)!);
        await querying;
        if (!verdict) return fail(404, 'NOT_FOUND');
        const result = { commandId, status: verdict, commandType: null, businessType: null, businessId: null };
        const httpStatus = verdict === 'failed' ? 400 : 201;
        return Response.json({ ...result, revision: null, httpStatus, completedAt: '2026-10-15T01:00:00Z' });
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
  // 与 EntriesPage 一致：命令存储在页面根部；切到“已取消入职”页签时 AddEntry 整个卸载，切回再挂载。
  function Tabs() {
    const [shown, setShown] = useState(true);
    switchTab = setShown;
    return shown ? h(AddEntry, props) : null;
  }
  const store = createFormStore();
  const tree = h(EntryStore.Provider, { value: store }, h(FormCommands, { store, children: h(Tabs) }));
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
// 落定时按页面层的状态处理当前弹窗（r2 P2-2）：普通关闭重开与切页签后重开同一结论。
const typedOnly = { effectiveDate: values.effectiveDate, employType: values.employType, loginEmail: values.loginEmail };
async function replayInFlight(reopen: () => Promise<void>) {
  let release = () => {};
  hold = new Promise((resolve) => (release = resolve));
  await click('按原命令重发');
  expect(form()).toMatchObject({ status: 'submitting', locked: true });
  await act(async () => overlay.props!.onClose());
  await reopen();
  await click('添加待入职');
  expect(overlay.controls).toMatchObject({ employeeId: personId, departmentId: values.departmentId });
  await act(async () => release());
}
const viaTabs = async () => {
  await act(async () => switchTab(false));
  await act(async () => switchTab(true));
};
for (const [name, reopen] of [
  ['关闭重开', async () => {}],
  ['切到别的页签再切回重开', viaTabs],
] as const)
  it(`F-649b-b2 重发在途时${name}，403 落定后清掉原草稿的人员与部门、复核权限`, async () => {
    replies.push(503, 403);
    await unknownThenReopen();
    await replayInFlight(reopen);
    expect(denied).toHaveBeenCalledTimes(1);
    expect(form().state).toBeUndefined();
    expect(overlay.controls).toEqual(typedOnly);
    expect(button('按原命令重发')).toBeUndefined();
    expect(writes).toHaveLength(2);
  });

it('F-649b-b2 重发在途时切到别的页签再切回重开，201 落定后关闭弹窗，不能再发第 3 次创建', async () => {
  replies.push(503, 201);
  await unknownThenReopen();
  await replayInFlight(viaTabs);
  expect(dialog()).toBeNull();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(writes).toHaveLength(2);
});

// r2 P2-1：回查资格绑定命令 ID；换键生成的新命令再次未知时，必须重新回查原单才给重发（关闭重开也绕不过）。
async function newKeyUnknownNeedsRecheck() {
  replies.push(503);
  await submit();
  expect(writes.at(-1)!.key).not.toBe(writes[0]!.key);
  expect(form()).toMatchObject({ status: 'unknown', locked: true });
  expect(button('按原命令重发')).toBeUndefined();
  await act(async () => overlay.props!.onClose());
  await click('添加待入职');
  expect(form()).toMatchObject({ status: 'unknown', locked: true });
  expect(button('按原命令重发')).toBeUndefined();
  await act(() => form().reload!());
  expect(button('按原命令重发')).toBeDefined();
}
it('F-649b-b2 重发再未知、确认失败后换键又未知：新命令回查前不给重发', async () => {
  replies.push(503, 503);
  await unknownThenReopen();
  await click('按原命令重发');
  verdict = 'failed';
  await act(() => form().queryResult!());
  verdict = undefined;
  await newKeyUnknownNeedsRecheck();
  expect(writes).toHaveLength(3);
});
it('F-649b-b2 重发被拒（400）后换键又未知：新命令回查前不给重发', async () => {
  replies.push(503, 400);
  await unknownThenReopen();
  await click('按原命令重发');
  await newKeyUnknownNeedsRecheck();
  expect(writes).toHaveLength(3);
});

// r2 P2-3：查询确认成功到列表刷新完成之间，跨弹窗都不能再提交（保留 afterWrite 暂停语义：刷新完才关闭）。
it('F-649b-b2 查询在途时关闭重开，确认成功后列表刷新完成前不能再次提交', async () => {
  replies.push(503);
  await click('添加待入职');
  await submit();
  let [answer, refreshed] = [() => {}, () => {}];
  querying = new Promise((resolve) => (answer = resolve));
  refreshing = new Promise((resolve) => (refreshed = resolve));
  verdict = 'succeeded';
  // 在 act 内启动查询（开始回查会更新 AddForm），保存 Promise，等屏障放行后再等它完成。
  let query: Promise<void> | undefined;
  await act(async () => void (query = form().queryResult!()));
  await act(async () => overlay.props!.onClose());
  await click('添加待入职');
  await act(async () => answer());
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(form().locked).toBe(true);
  await submit();
  expect(writes).toHaveLength(1);
  await act(async () => (refreshed(), await query));
  expect(dialog()).toBeNull();
  expect(writes).toHaveLength(1);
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
