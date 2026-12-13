import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { registerScopeProvider } from '../../../api/src/modules/permission/module-access.js';
import { addPending, entryWorld } from '../../../../tests/acceptance/AC-EN-BE2a-support.js';
import { tenantApi } from '../../../../tests/acceptance/support/tenant-api.js';
import { collection, object } from './model.js';

const database = useTestDb();
it('F-649a 真实列表按两项状态取交集，字段被裁剪时不允许按隐藏状态筛选', async () => {
  const { db } = database();
  const w = await entryWorld(db, 'f649a');
  const { employee, recordId } = await addPending(w);
  const actor = { tenant: w.session.tenant.id, user: w.session.user.id };
  const authorize = () => true;
  let limited = false;
  registerScopeProvider(authorize, {
    authorize: async () => true,
    scope: async () => ({ all: true, hasDataPermission: true, orgIds: [], personIds: [] }),
    fields: async (_tenant, _user, code) => {
      if (limited) return new Set(['id']);
      if (code === object)
        return new Set(['id', 'effectiveDate', 'collectionStatus', 'materialStatus', 'preparationStatus']);
      return new Set(['name', 'required', 'status']);
    },
  });
  const api = tenantApi(db, { authorize });
  const list = (query = '') => api.request('GET', collection + '?view=all' + query, actor);
  const task = '&collectionStatus=not_started';
  const material = '&materialStatus=no_materials';
  const row = { id: recordId, name: employee.name, effectiveDate: '2026-10-10', preparationStatus: 'not_started' };
  expect(await (await list(task + material)).json()).toMatchObject({
    items: [{ ...row, collectionStatus: 'not_started', materialStatus: 'no_materials' }],
  });
  for (const query of [task + '&materialStatus=received', material + '&collectionStatus=sent'])
    expect(await (await list(query)).json()).toMatchObject({ items: [] });
  limited = true;
  const { items } = await (await list()).json();
  expect(items[0].id).toBe(recordId);
  for (const key of ['name', 'effectiveDate', 'preparationStatus', 'collectionStatus', 'materialStatus'])
    expect(items[0]).not.toHaveProperty(key);
  for (const query of [task, material]) expect((await list(query)).status).toBe(403);
});
