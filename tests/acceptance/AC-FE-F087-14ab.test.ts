/// <reference lib="dom" />
// @vitest-environment happy-dom
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const web = createRequire(resolve('apps/web/package.json'));
const { createElement: h, act } = web('react');
const { Form } = web('antd');
const { createRoot } = web('react-dom/client');
const load = (path: string) => import(resolve('apps/web/src', path + '.tsx'));
const { SessionProvider } = await load('foundation/Session');
const { FormCommands } = await load('foundation/forms/useCommandForm');
const fields = ['lastWorkDate', 'kind', 'mode', 'dutyTransfer', 'dottedManagerId', 'hrbpId'];
const buttonsFor = ['Employment.Dimission', 'Employment.DimissionApproval'];
const permission = {
  dataOperations: { create: true, update: true },
  viewableFields: fields,
  editableFields: fields,
  buttons: buttonsFor.map((buttonCode) => ({ buttonCode, level: 'detail' })),
};
vi.mock('../../apps/web/src/foundation/Permissions.js', () => ({
  usePermissions: () => {
    const objects = { 'TenantBase.EmploymentRecord': permission, 'TenantBase.Organization': permission };
    return { snapshot: { objects } };
  },
}));
function DateInput({ onChange }: { onChange(v: string): void }) {
  return h('button', { type: 'button', onClick: () => onChange('2026-12-15') }, '填日期');
}
vi.mock('../../apps/web/src/exit/ExitFields.js', () => ({
  ExitFields: () => h(Form.Item, { name: 'lastWorkDate' }, h(DateInput)),
}));
type Picker = {
  disabled: boolean;
  value?: { label: string };
  onChange(v: object): void;
  load(query: string, signal: AbortSignal): Promise<unknown>;
};
vi.mock('../../apps/web/src/foundation/selectors.js', () => ({
  PersonSelect: ({ disabled, value, onChange, load }: Picker) => {
    const search = () => load('合成', new AbortController().signal).catch(() => undefined);
    return h(
      'div',
      null,
      value?.label,
      h('button', { disabled, type: 'button', onClick: () => onChange({ value: 'r', label: '合成接收人' }) }, '选人'),
      h('button', { disabled, type: 'button', onClick: search }, '搜索'),
    );
  },
}));
const { ExitForm } = await load('exit/ExitForm');
const items = [
  { key: 's', dutyType: 2, description: '合成下属', subordinateId: 's', relation: 'dotted', pending: { revision: 7 } },
  { key: 'o', dutyType: 1, description: '合成组织', orgId: 'o', orgRole: 'hrbp' },
  { key: 'c', dutyType: 1, description: '已清空', cleared: { revision: 9 } },
];
const denied = (status = 403) => Response.json({ error: { message: '受限内容' } }, { status });
let root: ReturnType<typeof createRoot>;
let sent: unknown;
const render = async (id: string, child = h(ExitForm, { mode: 'direct', employee: { value: id, label: id } })) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root ??= createRoot(document.createElement('div'));
  const session = { tenantId: 't', identityKey: 'u' };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/duties'))
      return url.endsWith('/a/duties') ? Response.json({ employeeId: 'a', items }) : denied(id === 'c' ? 404 : 403);
    if (url.endsWith('/preview'))
      return Response.json({ ...JSON.parse(String(init.body)), blockers: [], warnings: [], ack: null });
    if (init.method === 'POST') {
      sent = JSON.parse(String(init.body));
      return denied();
    }
    return Response.json({ id, revision: 1 });
  });
  await act(async () => root.render(h(SessionProvider, { session }, h(FormCommands, null, child))));
};
afterEach(async () => {
  await act(() => root?.unmount());
  root = undefined;
  permission.dataOperations.create = true;
  permission.editableFields = fields;
  sent = undefined;
  vi.unstubAllGlobals();
});
const buttons = (text: string) =>
  Array.from(document.querySelectorAll('button')).filter((b) => b.textContent?.replace(/\s/g, '') === text);
const click = (text: string, i = 0) => act(async () => buttons(text)[i]!.click());

it('AC-DT-01 接收人搜索 403 保留职责和已选接收人，未分配完仍禁止直接离职', async () => {
  await render('a');
  await click('填日期');
  await click('选人');
  const request = vi.fn(async () => denied());
  vi.stubGlobal('fetch', request);
  await click('搜索', 1);
  expect(request).toHaveBeenCalledWith(expect.stringContaining('employeeName='), expect.anything());
  expect(document.body.textContent).toContain('暂无访问权限');
  expect(buttons('提交')[0]?.disabled).toBe(true);
  expect(document.body.textContent).toContain('1 个职责未设置接收人');
  expect(document.body.textContent).toMatch(/合成下属.*合成接收人.*合成组织/);
  expect(document.body.textContent).not.toContain('受限内容');
});

it('AC-FE-F087-14ab 预览 403 提示拒权并清空职责和接收人', async () => {
  await render('a');
  await click('填日期');
  await click('选人');
  await click('选人', 1);
  expect(document.body.textContent).toContain('合成接收人');
  const request = vi.fn(async () => denied());
  vi.stubGlobal('fetch', request);
  await click('提交');
  expect(request).toHaveBeenCalledWith(expect.stringMatching(/\/preview$/), expect.anything());
  expect(document.body.textContent).toContain('暂无访问权限');
  expect(document.body.textContent).not.toMatch(/职责转交|合成下属|合成组织|合成接收人|受限内容/);
});

it('AC-DT-01 直接离职逐条分配，再预览提交。严格投影离职计划，写入 403 清屏', async () => {
  await render('a');
  expect(document.body.textContent).toContain('2 个职责未设置接收人');
  expect(document.body.textContent).not.toContain('已清空');
  await click('填日期');
  await click('选人');
  expect(buttons('提交')[0]?.disabled).toBe(true);
  await click('选人', 1);
  await click('提交');
  await click('提交');
  expect(sent).toMatchObject({ mode: 'direct', exit: { dutyTransfer: expect.anything() } });
  expect((sent as { exit: unknown }).exit).toEqual({
    dutyTransfer: {
      subordinates: [{ employeeId: 's', relation: 'dotted', receiverId: 'r' }],
      orgRoles: [{ orgId: 'o', role: 'hrbp', receiverId: 'r' }],
    },
  });
  expect(document.body.textContent).not.toMatch(/受限内容|合成下属|合成组织/);
  await render('c');
  expect(document.body.textContent).toContain('页面或记录不存在');
  expect(buttons('提交')[0]?.disabled).toBe(false);
});

it('AC-DT-01 申请只交已分配项，未填的职责不阻断', async () => {
  await render('a', h(ExitForm, { mode: 'application', employee: { value: 'a', label: 'a' } }));
  await click('填日期');
  await click('选人', 1);
  await click('提交');
  await click('提交');
  expect(sent).toMatchObject({ exit: { dutyTransfer: { subordinates: [], orgRoles: [{ receiverId: 'r' }] } } });
});

it('AC-FE-F087-14ab 无目标字段权禁用对应行，撤销新增权隐藏转交并禁止提交', async () => {
  permission.editableFields = fields.filter((f) => f !== 'hrbpId');
  await render('a');
  expect(buttons('选人').map((b) => b.disabled)).toEqual([false, true]);
  permission.dataOperations.create = false;
  await render('a');
  expect(buttons('选人')).toHaveLength(0);
  expect(buttons('提交')[0]?.disabled).toBe(true);
});

it('AC-FE-F087-14ab 共用清单保留两类 revision，换人后读取 403 不返回旧行', async () => {
  const { useDuties } = await load('exit/Duties');
  let rows: unknown;
  function Probe({ id }: { id: string }) {
    rows = useDuties(id).rows;
    return null;
  }
  await render('a', h(Probe, { id: 'a' }));
  expect(rows).toMatchObject([{ revision: 7 }, {}, { revision: 9 }]);
  await render('b', h(Probe, { id: 'b' }));
  expect(rows).toBeUndefined();
});
