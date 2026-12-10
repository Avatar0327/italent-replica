/**
 * BE-11e-2 第 2 轮 P2-4（DEC-1149⑦、DEC-1016）：整单校验的顶层状态 / 原因 / 截断标志也不得披露隐藏编制。
 * 编制读范围外的行，普通方案的基线变化（409）与职位细分方案的不支持（400）折叠后是同一份完整信封；
 * 路由 7 的 truncated 在折叠后再算，200 条与 201 条隐藏问题同形；提交与同意前出口同口径。业务阻断照旧。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld, EST } from './AC-OA-11e-support.js';
import { only } from './AC-OA-head-support.js';

const testDb = useTestDb();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

type Spoil = 'stale' | 'subdivision';

/** 已存编制行 +1；`spoil` 让该行在整单校验时有问题：基线过期（409 一族）或方案变成含职位细分（400 一族）。 */
async function scene(label: string, spoil: Spoil, copies = 1) {
  const w = await estWorld(testDb().db, label);
  const capacity = await w.capacity(w.a, 5);
  await w.estAdd({ operation: 2, orgId: w.a, delta: 1 });
  if (copies > 1)
    await w.inTenant((tx) =>
      tx.execute(sql`INSERT INTO org_adjustment_establishment_items
        SELECT (jsonb_populate_record(NULL::org_adjustment_establishment_items,
          to_jsonb(r) || jsonb_build_object('id', gen_random_uuid(), 'seq', r.seq + n))).*
        FROM org_adjustment_establishment_items r, generate_series(1, ${copies - 1}) n
        WHERE r.adjustment_id = ${w.view.id}`),
    );
  // 先取 revision：之后编制读范围收窄，管理员侧的夹具读不到了
  const revision = ((await (await w.detail(capacity.id)).json()) as { revision: number }).revision;
  const spoilIt = async () => {
    if (spoil === 'stale') {
      const res = await w.call('PATCH', `${EST}/capacities/${capacity.id}`, {
        ifMatch: revision,
        body: { effectiveDate: '2026-05-01', localCapacity: 6, inclusiveCapacity: 6 },
      });
      expect(res.status, await res.clone().text()).toBe(200);
      return;
    }
    await w.inTenant((tx) =>
      tx.execute(sql`INSERT INTO establishment_scheme_versions
        (tenant_id, scheme_id, version_no, code, name, cycle, maintenance_mode, start_month, subdivision,
         unmatched_policy, enabled, start_date)
        SELECT tenant_id, scheme_id, 2, code, name, cycle, maintenance_mode, start_month, 'position',
          unmatched_policy, enabled, '2026-06-01'::date
        FROM establishment_scheme_versions WHERE scheme_id = ${w.scheme.id} AND version_no = 1`),
    );
  };
  return { w, spoilIt };
}

type Scene = Awaited<ReturnType<typeof scene>>;

async function shape(w: Scene['w'], res: Response) {
  const seen = new Map<string, string>();
  const text = (await res.text())
    .replaceAll(w.view.id, '<view>')
    .replace(UUID, (id) => seen.get(id) ?? (seen.set(id, `<id${seen.size + 1}>`), seen.get(id)!))
    .replace(/"revision":\d+/g, '"revision":0');
  return { status: res.status, text };
}

/** 让整单校验有问题：同意前出口要先提交（此时仍可读），再破坏、再收窄编制读范围。 */
async function prepare(s: Scene, name: string, hidden: boolean) {
  if (name === '同意前') await s.w.submitted(s.w.view.id);
  await s.spoilIt();
  if (hidden) s.w.access.establishment = only(s.w.b);
}

const exits: Record<string, (s: Scene) => Promise<Response>> = {
  路由7整单校验: (s) => s.w.check(s.w.view.id),
  提交: (s) => s.w.submit(s.w.view.id),
  同意前: (s) => s.w.act(s.w.view.id, s.w.hrbp, 'approve'),
};

async function pair(name: string, hidden: boolean) {
  const label = `e2r2-env-${hidden ? 'hid' : 'vis'}-${name}`;
  const [stale, split] = [await scene(`${label}-stale`, 'stale'), await scene(`${label}-split`, 'subdivision')];
  for (const s of [stale, split]) await prepare(s, name, hidden);
  const exit = exits[name]!;
  return [await shape(stale.w, await exit(stale)), await shape(split.w, await exit(split))] as const;
}

for (const name of Object.keys(exits)) {
  it(`${name}：编制读范围外，基线变化与职位细分不支持折叠后是同一份完整信封（状态码、原因、文案）`, async () => {
    const [a, b] = await pair(name, true);
    expect(a.status).toBeGreaterThanOrEqual(name === '路由7整单校验' ? 200 : 400);
    expect(a).toEqual(b);
    expect(a.text).not.toContain('BASELINE_CHANGED');
    expect(a.text).not.toContain('SUBDIVISION');
    // 申请人提交时存在无权行整单 404（既有口径），审批人出口折叠成通用汇总
    if (name !== '提交') expect(a.text).toContain('ORG_ADJUSTMENT_HIDDEN_ROW_INVALID');
  });

  it(`${name}：对照——编制读范围含该组织时按原样给出各自的业务原因与状态码`, async () => {
    const [a, b] = await pair(name, false);
    const route7 = name === '路由7整单校验';
    expect([a.status, b.status]).toEqual(route7 ? [200, 200] : [409, 400]);
    expect(a.text).toContain('ORG_ADJUSTMENT_BASELINE_CHANGED');
    expect(b.text).toContain('ORG_ADJUSTMENT_ESTABLISHMENT_SUBDIVISION_UNSUPPORTED');
  });
}

it('路由 7：200 条与 201 条隐藏问题同形（truncated 在折叠之后才算）', async () => {
  const [few, many] = [await scene('e2r2-env-200', 'stale', 200), await scene('e2r2-env-201', 'stale', 201)];
  for (const s of [few, many]) await prepare(s, '路由7整单校验', true);
  const [a, b] = [
    await shape(few.w, await few.w.check(few.w.view.id)),
    await shape(many.w, await many.w.check(many.w.view.id)),
  ];
  expect(a.status).toBe(200);
  expect(JSON.parse(a.text)).toMatchObject({ valid: false });
  expect(a).toEqual(b);
  expect(b.text).not.toContain('truncated');
});
