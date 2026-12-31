import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it } from 'vitest';
import { issue, precheckWorld, row, type Cells, type PrecheckWorld } from './AC-IMP-ONB-precheck-support.js';

const database = useTestDb();
let x: PrecheckWorld;
let orgId: string;
const posts = {} as Record<'first' | 'second', string>;
beforeAll(async () => {
  x = await precheckWorld(database().db);
  await x.allExcept();
  await x.viewJobs();
  orgId = await x.department('合成部门', 'ORG');
  posts.first = await x.job('posts', 'FIRST');
  posts.second = await x.job('posts', 'SECOND');
});

const position = (code: string) => x.job('positions', code, { orgId, postId: posts.first });

async function check(cells: Cells) {
  const { batchId } = await x.precheck([row(2, cells)]);
  const { rowHash, resolvedRefsHash, errors, status } = (await x.facts(batchId)).rows[0]!;
  return { rowHash, resolvedRefsHash, errors, status };
}
const passed = { errors: [], status: 'pending' };

it('AC-IMP-ONB 4b2 DEC-1617 只填职位，两次预检之间换了入职日的所属职务，只有引用哈希变', async () => {
  const id = await position('MOVED');
  const first = await check({ H: 'MOVED' });
  await x.changeJob('positions', id, 1, { postId: posts.second });
  const second = await check({ H: 'MOVED' });
  expect([first, second]).toMatchObject([passed, passed]);
  expect(second.rowHash).toBe(first.rowHash);
  expect(second.resolvedRefsHash).not.toBe(first.resolvedRefsHash);
});

it('AC-IMP-ONB 4b2 DEC-1617 填了职务，两次预检之间换了该职务入职日的序列，只有引用哈希变', async () => {
  const [from, to] = [await x.job('sequences', 'FROM'), await x.job('sequences', 'TO')];
  const id = await x.job('posts', 'GRADED', { sequenceId: from });
  const first = await check({ I: 'GRADED' });
  await x.changeJob('posts', id, 1, { sequenceId: to });
  const second = await check({ I: 'GRADED' });
  expect([first, second]).toMatchObject([passed, passed]);
  expect(second.rowHash).toBe(first.rowHash);
  expect(second.resolvedRefsHash).not.toBe(first.resolvedRefsHash);
});

it('AC-IMP-ONB 4b2 DEC-1617 职位和职务都没变时两次哈希相同', async () => {
  await position('STILL');
  const each: Cells[] = [{ H: 'STILL' }, { H: 'STILL', I: 'FIRST' }, { I: 'FIRST' }];
  for (const cells of each) {
    const first = await check(cells);
    expect(first).toMatchObject(passed);
    expect(await check(cells)).toEqual(first);
  }
});

it('AC-IMP-ONB 4b2 DEC-1617 填了职务就由填的职务决定，职位换所属职务只让该行报错', async () => {
  const id = await position('FILLED');
  const first = await check({ H: 'FILLED', I: 'FIRST' });
  expect(first).toMatchObject(passed);
  await x.changeJob('positions', id, 1, { postId: posts.second });
  const second = await check({ H: 'FILLED', I: 'FIRST' });
  expect(second).toEqual({ ...first, status: 'failed', errors: [issue('I', 'VALIDATION_FAILED')] });
  const other = await check({ H: 'FILLED', I: 'SECOND' });
  expect(other).toMatchObject(passed);
  expect(other.resolvedRefsHash).not.toBe(first.resolvedRefsHash);
});
