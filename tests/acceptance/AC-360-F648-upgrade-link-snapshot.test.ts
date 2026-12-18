/**
 * F-648 P2-2 真升级（DEC-1188、DEC-913）：迁移前已发出的确认链接没有签发快照（迁移不回填）。
 * 升级后这些旧链接一律按“无账号”处理——同形空列表；升级后新发的链接按挂接账号的范围给候选。
 * 库先只迁到 0260 之前，用当前接口造数（签发时新列由 withCurrentWriteColumns 临时补出，退出即撤），再跑真实迁移。
 */
import { useTestDb, withCurrentWriteColumns } from '@italent/testkit';
import { expect, it } from 'vitest';
import { fullAccess, world360 } from './AC-360-support.js';
import { externalConfirmerScene } from './support/f648-confirmer-scene.js';

const database = useTestDb({ migrateBefore: '_f648_link_snapshot' });
const EMPTY_BODY = { items: [] };

it('AC-360-F648-upgrade：迁移前已发出的确认链接升级后同形空列表；升级后新发的链接才给候选', async () => {
  const handle = database();
  const w = await world360(handle.db, 'f648u', { access: fullAccess() });
  const s = await withCurrentWriteColumns(handle.db, async () => {
    const scene = await externalConfirmerScene(w);
    await scene.attach();
    return scene;
  });
  await handle.migrate();

  const stale = await s.oldLink('GET', '/confirmation/candidates');
  const text = await stale.text();
  expect(stale.status, text).toBe(200);
  expect(JSON.parse(text), '迁移前发出的链接没有快照：fail-closed').toEqual(EMPTY_BODY);
  expect(text).not.toContain('同部门P1');

  await s.setSuperior(s.personOf(s.P1.id));
  const fresh = await s.invite(s.P1.id);
  const res = await fresh('GET', '/confirmation/candidates');
  const body = (await res.json()) as { items: { name: string }[] };
  expect(res.status).toBe(200);
  expect(body.items.map((item) => item.name)).toContain('同部门P1');
});
