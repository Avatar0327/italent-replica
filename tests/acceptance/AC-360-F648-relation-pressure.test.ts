/** F-648 片③（DEC-1219、DEC-1220）：真实确认链接两条拒绝路径的逻辑与物理读量。 */
import { setUserStatus } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { fullAccess, world360 } from './AC-360-support.js';
import { accountOf, grantEmployeeView } from './support/f648-accounts.js';
import { externalConfirmerScene } from './support/f648-confirmer-scene.js';
import { countStatements, tablesOf } from './support/statement-counter.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const NOW = new Date('2026-10-01T01:00:00Z');
const EMPTY_KEY = '00000000-0000-0000-0000-000000000000';
const FORBIDDEN_TABLES = [
  'org_charge_spans',
  'org_versions',
  'employment_manager_spans',
  'employment_timeline',
  'employment_records',
  'employment_payload_versions',
  'source_rows',
  'pending',
];

async function scene(reports: number) {
  const w = await world360(database().db, `f648pressure${reports}`, { access: fullAccess() });
  const s = await externalConfirmerScene(w, { leaf: reports === 0 });
  await s.attach();
  await s.setSuperior(s.personOf(s.P1.id));
  const token = await s.inviteToken(s.P1.id);
  const account = await accountOf(w, s.confirmer.id);
  await w.revokeGrant(await grantEmployeeView(w, account.userId));
  return { w, s, token };
}

type Scene = Awaited<ReturnType<typeof scene>>;

async function read({ w, token }: Scene) {
  const counter = countStatements(database().db);
  const api = tenantApi(counter.db, { clock: () => NOW, authorize: undefined });
  const response = await api.request('GET', '/api/survey360/link/confirmation/candidates', {
    tenant: w.tenantId,
    headers: { 'x-survey360-token': token },
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('{"items":[]}');
  return counter;
}

async function setStatus({ w, s }: Scene, status: 'active' | 'disabled') {
  const account = await accountOf(w, s.confirmer.id);
  await setUserStatus(w.db, { userId: account.userId, status, expectedRevision: account.userRevision }, cmd());
}

function assertRelationKeys(counter: Awaited<ReturnType<typeof read>>, tenant: string, employee: string) {
  const points = counter.calls().filter((call) => /\bpublic\.f648_relation_counts\(/.test(call.sql));
  expect(
    points.map((point) => point.params),
    '拒绝入口按租户、负责人、业务日读取同一读模型',
  ).toEqual([[tenant, employee, '2026-10-01']]);
  expect(tablesOf(counter.statements()).filter((name) => FORBIDDEN_TABLES.includes(name))).toEqual([]);
}

it.each([0, 2])('拒绝路径使用同一稳定键读模型（当前直属 %i）', async (reports) => {
  const fixture = await scene(reports);
  const enabled = await read(fixture);
  await setStatus(fixture, 'disabled');
  const disabled = await read(fixture);
  assertRelationKeys(enabled, fixture.w.tenantId, fixture.s.confirmer.id);
  assertRelationKeys(disabled, fixture.w.tenantId, EMPTY_KEY);
});
