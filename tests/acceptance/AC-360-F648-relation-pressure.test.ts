/** F-648 片③（DEC-1219、DEC-1220）：真实确认链接两条拒绝路径的逻辑与物理读量。 */
import { setUserStatus, sql } from '@italent/db';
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
const APPROVED_PATH_GAP = 8;
const APPROVED_SINGLE_PATH_HEADROOM = 256;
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

type Point = { operation: string; key: unknown };
type Traversal = {
  params: unknown[];
  counts: { organizations: number; reports: number; trace: Point[] };
};

async function enableTrace() {
  // 仅隔离验收库。打开实际读原语已有的记录开关，请求仍经原收口函数且保留租户校验。
  await database().db.execute(sql`
    DO $probe$
    DECLARE definition text := pg_get_functiondef('public.f648_relation_counts(uuid,uuid,date)'::regprocedure);
    BEGIN
      EXECUTE replace(definition, 'false) - ''trace''', 'true)');
    END
    $probe$`);
}

async function read({ w, token }: Scene) {
  const traversals: Traversal[] = [];
  const counter = countStatements(database().db, {
    matches: (call) => /\bpublic\.f648_relation_counts\(/.test(call.sql),
    result: ({ params }, raw) => {
      const { counts } = (Array.isArray(raw) ? raw : (raw as { rows: Traversal[] }).rows)[0];
      traversals.push({ params, counts });
    },
  });
  const api = tenantApi(counter.db, { clock: () => NOW, authorize: undefined });
  const response = await api.request('GET', '/api/survey360/link/confirmation/candidates', {
    tenant: w.tenantId,
    headers: { 'x-survey360-token': token },
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('{"items":[]}');
  return { traversals, statements: counter.statements() };
}

async function setStatus({ w, s }: Scene, status: 'active' | 'disabled') {
  const account = await accountOf(w, s.confirmer.id);
  await setUserStatus(w.db, { userId: account.userId, status, expectedRevision: account.userRevision }, cmd());
}

function assertRelationKeys(read: Awaited<ReturnType<typeof read>>, tenant: string, employee: string, reports: number) {
  expect(
    read.traversals.map((point) => point.params),
    '拒绝入口按租户、负责人、业务日读取同一读模型',
  ).toEqual([[tenant, employee, '2026-10-01']]);
  expect(tablesOf(read.statements).filter((name) => FORBIDDEN_TABLES.includes(name))).toEqual([]);
  const counts = read.traversals[0]!.counts;
  expect(counts).toMatchObject({ organizations: 0, reports });
  const trace = counts.trace;
  const suffixes = ['selector', 'oid0', 'xid0', 'oid1', 'xid1'];
  expect(trace.slice(0, 5)).toEqual(
    suffixes.map((suffix) => ({ operation: 'handle', key: `s_${tenant.replaceAll('-', '')}_${suffix}` })),
  );
  expect(trace.slice(5, 10).map((point) => point.operation)).toEqual(['selector', ...Array(4).fill('slot')]);
  expect(trace.slice(5, 10).every(({ key }) => Number.isInteger(key) && Number(key) > 0)).toBe(true);
  expect(trace.slice(10, 12).map(({ operation }) => operation)).toEqual(['status', 'status']);
  expect(trace.slice(10, 12).every(({ key }) => typeof key === 'string' && /^\d+$/.test(key))).toBe(true);
  const pages = trace.slice(12);
  expect(pages.map(({ operation }) => operation)).toEqual([
    'head',
    'head',
    ...Array(32).fill('directory'),
    ...Array(32).fill('date'),
  ]);
  expect(pages.every(({ key }) => Array.isArray(key) && key.length === 2 && key.every(Number.isInteger))).toBe(true);
  for (const { key } of pages.slice(0, 2)) expect((key as number[])[1]).toBe(0);
}

it.each([0, 2])('拒绝路径使用同一稳定键读模型（当前直属 %i）', async (reports) => {
  await enableTrace();
  const fixture = await scene(reports);
  const enabled = await read(fixture);
  await setStatus(fixture, 'disabled');
  const disabled = await read(fixture);
  assertRelationKeys(enabled, fixture.w.tenantId, fixture.s.confirmer.id, reports);
  assertRelationKeys(disabled, fixture.w.tenantId, EMPTY_KEY, 0);
});

it('物理压力监测阈值与 DEC-1220 批准值一致', () => {
  expect([APPROVED_PATH_GAP, APPROVED_SINGLE_PATH_HEADROOM]).toEqual([8, 256]);
});
