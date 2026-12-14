import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { entryWorld } from '../../../../tests/acceptance/AC-EN-BE2a-support.js';
import { pendingBody } from './model.js';

const database = useTestDb();
it('F-649b 创建待入职校验人员版本，同命令重放只产生一条可按状态查到的记录', async () => {
  const { session, org } = await entryWorld(database().db, 'f649b');
  const person = await session.employee('合成待入职');
  const body = pendingBody({
    departmentId: org.id,
    employType: 'internal',
    effectiveDate: '2026-10-16',
    loginEmail: 'entry@example.com',
    probation: false,
    employeeId: person.id,
  });
  const create = (ifMatch: number, idempotencyKey?: string) =>
    session.request('POST', `/employees/${person.id}/businesses`, { ifMatch, body, idempotencyKey });
  expect((await create(person.revision + 1)).status).toBe(409);
  const key = crypto.randomUUID();
  const created = await create(person.revision, key);
  expect(created.status).toBe(201);
  const { id } = await created.json();
  expect(await (await create(person.revision, key)).json()).toMatchObject({ id, employeeId: person.id, revision: 1 });
  const list = async (filter: string) => (await session.request('GET', '/pending-entries?view=all&' + filter)).json();
  expect(await list('collectionStatus=not_started&materialStatus=no_materials')).toMatchObject({
    items: [{ id, employeeId: person.id, name: person.name, probation: false }],
  });
  expect(await list('collectionStatus=completed')).toMatchObject({ items: [] });
});
