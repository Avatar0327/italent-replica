/**
 * AC-EN-BE16-06 第 4 轮（Sol r3 P2-R3-1）：准备配置的列表与详情不得回传租户级内部版本。
 * 真实授权器（createPermissionAuthorizer）、HTTP、合成数据：两个分属不同组织的租户管理员，
 * B 在自己的组织内保存一次规则后，A 读到的列表与详情必须与保存前逐字相同，不能借内部版本看出范围外的变更。
 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { realWorld } from './AC-EN-BE16-10-real-support.js';

const database = useTestDb();
type Receipt = { id: string; revision: number };
type Operator = Awaited<ReturnType<Awaited<ReturnType<typeof realWorld>>['operator']>>;

async function body<T>(response: Response, status: number): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as T;
}

it('P2-R3-1 B 在自己组织保存规则后，A 读配置列表与详情得到的响应不变且不含租户级版本', async () => {
  const w = await realWorld(database().db);
  const [orgA, orgB] = [await w.org('ZZ_BE16_R4_ORG_A'), await w.org('ZZ_BE16_R4_ORG_B')];
  const admin = (label: string, orgId: string) => w.operator(label, { admin: 'tenant_admin', orgs: [orgId] });
  const [a, b] = [await admin('r4-cfg-a', orgA.id), await admin('r4-cfg-b', orgB.id)];

  const item = await body<Receipt>(
    await a.request('POST', '/preparation-items', {
      ifMatch: 0,
      body: {
        category: 'other',
        code: 'ZZ_BE16_R4',
        name: 'ZZ_BE16_R4',
        fields: [{ code: 'remark', label: '说明', required: true }],
      },
    }),
    201,
  );
  const rule = (op: Operator, orgId: string, name: string) =>
    op.request('POST', '/preparation-rules', {
      ifMatch: 0,
      body: {
        itemId: item.id,
        name,
        priority: 10,
        orgIds: [orgId],
        startDaysBefore: 3,
        remindDaysBefore: 2,
        assignees: [{ kind: 'direct_manager' }],
      },
    });
  const ruleA = await body<Receipt>(await rule(a, orgA.id, 'ZZ_BE16_R4_A'), 201);
  const ruleB = await body<Receipt>(await rule(b, orgB.id, 'ZZ_BE16_R4_B'), 201);

  const read = async () => {
    const list = await body<{ items: { id: string }[] }>(await a.request('GET', '/preparation-rules?limit=100'), 200);
    const detail = await body<object>(await a.request('GET', `/preparation-rules/${ruleA.id}`), 200);
    const items = await body<object>(await a.request('GET', '/preparation-items?limit=100'), 200);
    return { list, detail, items };
  };
  const before = await read();
  expect(before.list.items.map(({ id }) => id)).toEqual([ruleA.id]);
  expect(JSON.stringify(before)).not.toContain('configVersion');

  await body(
    await b.request('PATCH', `/preparation-rules/${ruleB.id}`, { ifMatch: ruleB.revision, body: { priority: 20 } }),
    200,
  );

  expect(await read()).toEqual(before);
});
