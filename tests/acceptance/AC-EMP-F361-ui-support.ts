/// <reference lib="dom" />
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { grantMembership, withTenant } from '@italent/db';
import { Window } from 'happy-dom';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { assignUserAppScope } from '../../apps/api/src/modules/permission/data-scope-admin.js';
import { replaceObjectRows } from '../../apps/api/src/modules/permission/profiles.js';
import {
  grantStandardProfile,
  installStandardProfiles,
} from '../../apps/api/src/modules/permission/standard-profiles.js';
import { loadObjectPermissions } from '../../apps/api/src/modules/permission/subject.js';
import { longDate } from '../../apps/web/src/personnel/model.js';
import { AT, EMPLOYMENT, type RecordWorld } from './AC-EMP-F361-support.js';
import { newUser } from './support/platform-api.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const dom = new Window({ url: 'http://localhost', settings: { disableIframePageLoading: true } });
for (const key of Object.getOwnPropertyNames(dom)) {
  if (key in globalThis || key === 'XMLHttpRequest') continue;
  const value = (dom as unknown as Record<string, unknown>)[key];
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(dom) : value,
  });
}
Object.assign(globalThis, { window: dom, document: dom.document, Event: dom.Event });

const requireWeb = createRequire(resolve('apps/web/package.json'));
const { createElement, act } = requireWeb('react');
const { createRoot } = requireWeb('react-dom/client');
const { App, ConfigProvider } = requireWeb('antd');
const { SessionProvider } = await import(resolve('apps/web/src/foundation/Session.tsx'));
const { PermissionsProvider } = await import(resolve('apps/web/src/foundation/Permissions.tsx'));
const { StaffDetail } = await import(resolve('apps/web/src/personnel/StaffDetail.tsx'));
const { EmploymentRecords } = await import(resolve('apps/web/src/personnel/ProfileSections.tsx'));
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', dom.matchMedia.bind(dom));
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  dom.localStorage.clear();
  vi.unstubAllGlobals();
});

const installedProfiles = new WeakMap<RecordWorld, Awaited<ReturnType<typeof installStandardProfiles>>>();
export async function standardActors(world: RecordWorld) {
  const now = new Date(AT);
  const { tenant: tenantId, user: userId } = world.as;
  const profiles =
    installedProfiles.get(world) ??
    (await withTenant(world.db, tenantId, (tx) =>
      installStandardProfiles(tx, { tenantId, actorUserId: null, now, commandId: randomUUID() }),
    ));
  installedProfiles.set(world, profiles);
  const api = tenantApi(world.db, { authorize: undefined, clock: () => now });
  return async (code: string, orgIds = [world.a.id, world.b.id, world.c.id, world.to.id]) => {
    const profile = profiles.find((entry) => entry.code === code)!;
    const user = await newUser(world.db, code);
    await grantMembership(world.db, { tenantId, userId: user.id, expectedRevision: 0 }, cmd());
    await withTenant(world.db, tenantId, async (tx) => {
      await grantStandardProfile(
        tx,
        { tenantId, actorUserId: null, now, commandId: randomUUID() },
        { userId: user.id, profile },
      );
      await assignUserAppScope(tx, { tenantId, userId, now, commandId: randomUUID() }, user.id, 'TenantBase', 0, {
        kind: 'org_range',
        orgRanges: orgIds.map((orgId) => ({ orgId, dimension: 'admin', includeDescendants: false })),
      });
    });
    const request: RequestApi = (method, path, options) =>
      api.request(method, path, { ...options, user: user.id, tenant: tenantId });
    let baseline: Awaited<ReturnType<typeof loadObjectPermissions>>[number] | undefined;
    async function restrict(hidden = '', removeButton = false) {
      await withTenant(world.db, tenantId, async (tx) => {
        baseline ??= (await loadObjectPermissions(tx, [profile.id], EMPLOYMENT))[0]!;
        await replaceObjectRows(tx, tenantId, profile.id, {
          ...baseline,
          fields: baseline.fields.filter((field) => field.fieldCode !== hidden),
          buttons: baseline.buttons.filter((button) => !removeButton || button.buttonCode !== 'Employment.Delete'),
        });
      });
    }
    return { tenantId, userId: user.id, request, restrict };
  };
}

type Wire = { ifMatch?: string; idempotencyKey: string | null; body?: object };
export type RequestApi = (method: string, path: string, options?: Wire) => Promise<Response>;
type Actor = Awaited<ReturnType<Awaited<ReturnType<typeof standardActors>>>>;
type Options = { employeeId?: string; detail?: boolean; request?: RequestApi; onSaved?: () => void };

export async function browserDelete(actor: Actor) {
  const { chromium } = requireWeb('@playwright/test');
  const url = process.env.F361_BROWSER_URL!;
  const browser = await chromium.launch({ channel: process.env.FE0_BROWSER_CHANNEL });
  try {
    const page = await browser.newPage({ baseURL: url });
    page.setDefaultTimeout(12_000);
    await page.context().addCookies([{ name: 'italent_demo_tenant', value: actor.tenantId, url }]);
    await page.route(
      '**/api/tenant/**',
      async (route: {
        request(): {
          url(): string;
          method(): string;
          headers(): Record<string, string>;
          postDataJSON(): object | null;
        };
        fulfill(reply: { status: number; contentType: string; body: string }): Promise<void>;
      }) => {
        const req = route.request();
        const { pathname, search } = new URL(req.url());
        const headers = req.headers();
        const response = await actor.request(req.method(), pathname + search, {
          ifMatch: headers['if-match'],
          idempotencyKey: headers['idempotency-key'] ?? null,
          body: req.postDataJSON() ?? undefined,
        });
        await route.fulfill({ status: response.status, contentType: 'application/json', body: await response.text() });
      },
    );
    await page.goto('/employment-records', { waitUntil: 'domcontentloaded' });
    await page.locator('.ant-table-tbody .ant-table-row').first().waitFor();
    expect(await page.getByRole('button', { name: '删除任职' }).count()).toBe(0);
    await page.goto('/staff', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: '删除范围员工', exact: true }).click();
    await page.getByRole('tab', { name: '任职记录', exact: true }).click();
    const transfer = page.locator('section.staff-record').filter({ hasText: '调动' });
    await transfer.getByRole('button', { name: '删除任职' }).click();
    await page
      .getByRole('dialog')
      .last()
      .getByRole('button', { name: /确\s*定/ })
      .click();
    await page.getByText('删除任职记录成功').waitFor();
    await transfer.waitFor({ state: 'detached' });
    await page.locator('section.staff-record').filter({ hasText: '入职' }).getByText('生效中').waitFor();
  } finally {
    await browser.close();
  }
}

export async function mount(world: RecordWorld, actor: Actor, options: Options = {}) {
  await act(async () => root.render(null));
  const reads: string[] = [];
  const deletes: { path: string; sent: Wire; response: Response }[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    expect(headers.get('x-tenant-id')).toBe(actor.tenantId);
    const revision = headers.get('if-match');
    const sent = {
      ...(revision === null ? {} : { ifMatch: revision }),
      idempotencyKey: headers.get('idempotency-key'),
      ...(init.body === undefined ? {} : { body: JSON.parse(String(init.body)) as object }),
    };
    if (method === 'GET') reads.push(path);
    const request = path.startsWith('/api/tenant/permission/') ? actor.request : (options.request ?? actor.request);
    const response = await request(method, path, sent);
    if (method === 'DELETE') deletes.push({ path, sent, response: response.clone() });
    return response;
  });
  const employeeId = options.employeeId ?? world.subject.employee.id;
  await act(async () =>
    root.render(
      createElement(SessionProvider, {
        session: { tenantId: actor.tenantId, identityKey: actor.userId, source: 'server' },
        children: createElement(
          PermissionsProvider,
          {},
          createElement(
            ConfigProvider,
            { theme: { token: { motion: false } } },
            createElement(
              App,
              {},
              options.detail
                ? createElement(StaffDetail, {
                    key: `${actor.userId}/${employeeId}`,
                    employeeId,
                    initialTab: 'records',
                    onClose() {},
                    onSaved: options.onSaved,
                  })
                : createElement(EmploymentRecords, { key: `${actor.userId}/${employeeId}`, employeeId }),
            ),
          ),
        ),
      }),
    ),
  );
  return { reads, deletes };
}

export const text = (host: ParentNode = document.body) => host.textContent?.replace(/\s+/g, '') ?? '';
export const buttons = (label: string, host: ParentNode = document.body) =>
  Array.from(host.querySelectorAll('button')).filter((button) => text(button) === label.replace(/\s+/g, ''));
export function record(kind: string, date?: string) {
  return Array.from(document.querySelectorAll('section.staff-record')).find(
    (row) =>
      row.querySelector('strong')?.textContent === kind &&
      (!date || row.querySelector('header > span')?.textContent?.startsWith(longDate(date))),
  );
}
export async function eventually(check: () => void) {
  await vi.waitFor(
    async () => {
      await act(async () => {});
      check();
    },
    { timeout: 8_000 },
  );
}
export async function click(label: string, host?: ParentNode) {
  await eventually(() => expect(buttons(label, host), `按钮「${label}」`).toHaveLength(1));
  await act(async () => buttons(label, host)[0]!.click());
}
export async function fillDeleteReason(dialog: ParentNode, reason: string) {
  const input = dialog.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')!.set!.call(input, reason);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
export async function confirmDelete(kind = '调动', reason?: string, date?: string) {
  await eventually(() => expect(record(kind, date)).toBeDefined());
  await click('删除任职', record(kind, date));
  const dialog = document.querySelector('[role="dialog"].ant-modal')!;
  expect(dialog?.textContent).toContain('删除的任职将不可恢复，是否继续');
  if (reason !== undefined) await fillDeleteReason(dialog, reason);
  await click('确定', dialog);
}
