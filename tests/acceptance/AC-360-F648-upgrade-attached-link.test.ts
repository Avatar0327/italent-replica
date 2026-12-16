/**
 * F-648 第 4 轮 P3（DEC-1188、DEC-913）：迁移前“已挂接”时发出的确认链接，升级后同样返回空列表。
 * 与 AC-360-F648-upgrade-link-snapshot（挂接前发出的旧链接）互补：这里链接签发时确认人已经挂接了账号，
 * 迁移不回填快照，升级后这些链接也不能凭当前挂接关系读到候选；升级后新发的链接才给候选。
 * 一个文件一个升级场景（迁移只跑一次），故单独成文件。
 */
import { useTestDb, withCurrentWriteColumns } from '@italent/testkit';
import { expect, it } from 'vitest';
import { fullAccess, world360 } from './AC-360-support.js';
import { externalConfirmerScene } from './support/f648-confirmer-scene.js';

const database = useTestDb({ migrateBefore: '_f648_link_snapshot' });

it('AC-360-F648-upgrade-attached：迁移前已挂接时发出的确认链接升级后同形空列表；升级后新发的链接才给候选', async () => {
  const handle = database();
  const w = await world360(handle.db, 'f648ua', { access: fullAccess() });
  const issuedWhileAttached = await withCurrentWriteColumns(handle.db, async () => {
    const scene = await externalConfirmerScene(w);
    await scene.attach();
    await scene.setSuperior(scene.personOf(scene.P1.id));
    return { scene, link: await scene.invite(scene.P1.id) };
  });
  await handle.migrate();

  const stale = await issuedWhileAttached.link('GET', '/confirmation/candidates');
  const text = await stale.text();
  expect(stale.status, text).toBe(200);
  expect(JSON.parse(text), '迁移前已挂接时发出的链接没有快照：fail-closed').toEqual({ items: [] });
  expect(text).not.toContain('同部门P1');

  w.setNow('2026-10-01T02:00:00Z');
  const fresh = await issuedWhileAttached.scene.inviteNew('升级后新对象');
  const res = await fresh('GET', '/confirmation/candidates');
  const body = (await res.json()) as { items: { name: string }[] };
  expect(res.status).toBe(200);
  expect(body.items.map((item) => item.name)).toContain('同部门P1');
});
