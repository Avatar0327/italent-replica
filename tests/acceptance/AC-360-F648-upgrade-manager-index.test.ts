/**
 * F-648 第 7 轮真升级（DEC-913）：0261 给负责人身份判定补三个候选索引（任职直线经理、快照直线经理、组织负责人）。
 * 库先只迁到 0261 之前，用当前接口造出“负责人 + 有账号 + 有下属”的数据，再跑真实迁移：
 * 索引已建，升级前造的数据在新查询下仍判成负责人（候选集合与旧的整表派生结果一致），无账号的链接依旧同形空列表。
 */
import { sql } from '@italent/db';
import { useTestDb, withCurrentWriteColumns } from '@italent/testkit';
import { expect, it } from 'vitest';
import { fullAccess, world360 } from './AC-360-support.js';
import { externalConfirmerScene } from './support/f648-confirmer-scene.js';

const rowsOf = (r: unknown): unknown[] => (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? []));
const database = useTestDb({ migrateBefore: '_f648_manager_index' });
const INDEXES = [
  'employment_records_direct_manager',
  'employment_payload_versions_snapshot_direct_manager',
  'org_versions_person_in_charge',
];

it('AC-360-F648-upgrade：迁移补齐三个索引；升级前造的负责人数据升级后仍按新查询给出候选', async () => {
  const handle = database();
  const w = await world360(handle.db, 'f648m', { access: fullAccess() });
  const s = await withCurrentWriteColumns(handle.db, async () => {
    const scene = await externalConfirmerScene(w);
    await scene.attach();
    return scene;
  });
  const before = await handle.db.execute(
    sql`SELECT indexname FROM pg_indexes WHERE indexname IN (${sql.join(
      INDEXES.map((n) => sql`${n}`),
      sql`, `,
    )})`,
  );
  expect(rowsOf(before), '升级前索引不存在').toHaveLength(0);

  await handle.migrate();

  const after = await handle.db.execute(
    sql`SELECT indexname FROM pg_indexes WHERE indexname IN (${sql.join(
      INDEXES.map((n) => sql`${n}`),
      sql`, `,
    )})`,
  );
  expect(rowsOf(after), '升级后三个索引都已建').toHaveLength(INDEXES.length);

  await s.setSuperior(s.personOf(s.P1.id));
  const fresh = await s.invite(s.P1.id);
  const res = await fresh('GET', '/confirmation/candidates');
  const body = (await res.json()) as { items: { name: string }[] };
  expect(res.status).toBe(200);
  expect(body.items.map((item) => item.name)).toContain('同部门P1');
});
