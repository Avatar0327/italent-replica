// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { AdjustmentPage } from './AdjustmentPage.js';
import { collection, path } from './model.js';

const rights = vi.hoisted(() => ({ update: true, edit: true }));
vi.mock('../foundation/Permissions.js', async (original) => ({
  ...(await original<object>()),
  usePermissions: () => ({
    snapshot: {
      objects: { 'TenantBase.OrganizationApproval': { dataOperations: { create: true, update: rights.update } } },
    },
    can: (code: string) => code === 'AddAdjustOrgApprovalBtn' || (code === 'EditAdjustOrgDetailBtn' && rights.edit),
    field: () => ({ visible: true, editable: true }),
  }),
}));

const session = {
  tenantId: 'tenant',
  identityKey: 'writer',
  userId: 'writer',
  tenantName: '合成租户',
  displayName: '合成申请人',
  timezone: 'Asia/Shanghai',
  source: 'server' as const,
};
const row = {
  id: 'oa1',
  revision: 2,
  subject: '合成申请',
  effectiveDate: '2026-12-20',
  createdBy: session.userId,
  approvalSubjectOrgId: 'root',
  adjustmentRange: [{ orgId: 'root', name: '合成部门', label: '合成部门（包含下级）' }],
  approvalStatus: 0,
  approvalInstanceId: null,
  contentView: { mode: 'live' },
  sections: {},
};
const node = { personInChargeName: null, masked: [], children: [], establishment: null };
const roots = [
  {
    ...node,
    key: 'root',
    name: '合成部门',
    mark: 'changed',
    establishment: 0,
    establishmentDelta: -3,
    children: [
      { ...node, key: 'new', name: '新部门', mark: 'added', positionDelta: 2 },
      { ...node, key: 'stop', name: '旧部门', mark: 'deactivated' },
      { ...node, key: 'hidden', name: '裁剪名称', masked: ['name'], mark: null },
    ],
  },
];
const detail = collection + '/' + row.id;
const button = (label: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll('button')].find((b) => b.textContent?.replace(/\s/g, '') === label);
const editor = () => document.querySelector('[aria-label="组织调整编辑器"]');
async function click(label: string, scope?: ParentNode) {
  const target = button(label, scope);
  expect(target, label).toBeDefined();
  await act(async () => target!.click());
}
let root: ReturnType<typeof createRoot>;
let previewStatus: number;
let reject: boolean;
let record: typeof row;
let writes: unknown[];
let reads: string[];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  rights.update = rights.edit = true;
  previewStatus = 200;
  reject = false;
  record = { ...row };
  writes = [];
  reads = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') {
      const body = JSON.parse(String(init.body));
      writes.push([init.method, url, new Headers(init.headers).get('if-match'), body]);
      if (reject)
        return Response.json({ error: { code: 'VALIDATION_FAILED', message: '申请被拒绝' } }, { status: 400 });
      record = { ...record, subject: body.subject, revision: record.revision + 1 };
      return Response.json({ ...record, adjustmentRange: ['root'] });
    }
    reads.push(url);
    if (url === detail) return Response.json(record);
    if (url === detail + '/preview') {
      if (previewStatus !== 200)
        return Response.json(
          { error: { code: previewStatus === 403 ? 'FORBIDDEN' : 'NOT_FOUND' } },
          { status: previewStatus },
        );
      return Response.json({ adjustmentId: row.id, effectiveDate: row.effectiveDate, roots });
    }
    return Response.json(url.startsWith(collection + '?') ? { total: 1, items: [record] } : { roots: [] });
  });
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});
async function open(query = '?id=oa1') {
  const children = h(MemoryRouter, { initialEntries: [path + query] }, h(AdjustmentPage));
  await act(async () => root.render(h(SessionProvider, { session, children })));
}

describe('AC-FE-R2e2-1a 组织调整编辑器', () => {
  it.each(['缺按钮', '无修改权', '审批中', '他人单据', '冻结快照'])('%s 不提供入口，直达也不能打开', async (reason) => {
    if (reason === '缺按钮') rights.edit = false;
    if (reason === '无修改权') rights.update = false;
    if (reason === '审批中') record.approvalStatus = 1;
    if (reason === '他人单据') record.createdBy = 'other';
    if (reason === '冻结快照') record.contentView = { mode: 'snapshot' };
    await open('?id=oa1&action=editor');
    expect(document.body.textContent).toContain('调整预览');
    expect(button('去调整')).toBeUndefined();
    expect(editor()).toBeNull();
  });

  it('仅有新建权时可保存申请，不显示去调整', async () => {
    rights.edit = false;
    await open('');
    await click('组织调整申请');
    expect(button('保存')).toBeDefined();
    expect(button('去调整')).toBeUndefined();
  });

  it('修改申请校验和保存失败时留在表单，成功后才进入编辑器', async () => {
    await open();
    await click('修改申请');
    const form = document.querySelector('.ant-modal')!;
    const input = form.querySelector<HTMLInputElement>('input[aria-label="调整主题"]')!;
    async function change(value: string) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      await act(async () => {
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    await change('');
    await click('去调整', form);
    expect(writes).toEqual([]);
    expect(editor()).toBeNull();
    await change('合成新主题');
    reject = true;
    await click('去调整', form);
    expect(form.textContent).toContain('申请被拒绝');
    expect(input.value).toBe('合成新主题');
    expect(editor()).toBeNull();
    reject = false;
    await click('去调整', form);
    expect(writes).toEqual(Array(2).fill(['PATCH', detail, '2', { subject: '合成新主题' }]));
    expect(editor()).toBeTruthy();
    expect(document.querySelector('.ant-modal')).toBeNull();
  });

  it('从本人已驳回详情直接进入，按路由 15 展示范围树、三类标记和已披露数值，返回详情', async () => {
    record.approvalStatus = 6;
    await open();
    reads = [];
    await click('去调整');
    expect(writes).toEqual([]);
    expect(reads).toEqual([detail + '/preview']);
    const content = editor()!.textContent!.replace(/\s/g, '');
    expect(content).toContain('合成部门变更');
    expect(content).toContain('新部门新增');
    expect(content).toContain('旧部门停用');
    expect(content).toContain('职位增减+2');
    expect(content).toContain('编制原值0');
    expect(content).toContain('编制增减-3');
    expect(content.match(/编制原值/g)).toHaveLength(1);
    expect(content).not.toMatch(/在岗|兼岗|人数|裁剪名称/);
    await click('返回');
    expect(editor()).toBeNull();
    expect(button('修改申请')).toBeDefined();
  });

  it.each([
    [403, '暂无访问权限'],
    [404, '页面或记录不存在'],
  ] as const)('预览 %i 给出提示并可返回', async (status, hint) => {
    previewStatus = status;
    await open('?id=oa1&action=editor');
    expect(editor()?.textContent).toContain(hint);
    await click('返回');
    expect(button('修改申请')).toBeDefined();
  });
});
