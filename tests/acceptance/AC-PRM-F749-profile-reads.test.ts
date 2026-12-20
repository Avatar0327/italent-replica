import { sql, withTenant } from '@italent/db';
import { PERSONNEL_OBJECT } from '@italent/domain';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { MANAGER_PROFILE_CODE } from '../../apps/api/src/modules/permission/manager-identity.js';
import { loadGrantedObjectPermissions } from '../../apps/api/src/modules/permission/subject.js';
import { inlineParams } from './support/f648-workload.js';
import { countStatements } from './support/statement-counter.js';
import { seedTenantWithMember } from './support/tenant-api.js';

const database = useTestDb();

it('AC-PRM-F749 负责人身份只取同编码，查对象时显式限定租户，缺失身份才回退默认权限', async () => {
  const { db } = database();
  const { tenant, user } = await seedTenantWithMember(db, 'f749');
  const query = { tenantId: tenant.id, userId: user.id, asOf: '2026-10-01' };
  const counter = countStatements(db);
  await withTenant(counter.db, tenant.id, async (tx) => {
    const read = (active: boolean) => loadGrantedObjectPermissions(tx, user.id, PERSONNEL_OBJECT, query, active);
    await tx.execute(sql`INSERT INTO permission_profiles(tenant_id, code, name)
      VALUES (${tenant.id}, 'zz_other', '其他身份')`);
    expect(await loadGrantedObjectPermissions(tx, user.id, undefined, query, false)).toEqual([]);
    expect(await loadGrantedObjectPermissions(tx, user.id, undefined, query, true)).toHaveLength(2);
    await tx.execute(sql`INSERT INTO permission_profiles(tenant_id, code, name)
      VALUES (${tenant.id}, ${MANAGER_PROFILE_CODE}, '无查看权')`);
    expect(await read(true)).toEqual([]);
    const calls = counter.calls().filter((c) => /FROM "?permission_profile(s|_objects)"?\s/i.test(c.sql));
    const pair = calls.slice(-2);
    expect(pair[1]?.params).toContain(tenant.id);
    if (testDbMode() === 'pg') {
      const indexes = [
        'permission_profiles_tenant_code',
        'permission_profile_objects_tenant_id_profile_id_object_code_pk',
      ];
      for (const [i, call] of pair.entries()) {
        const plan = await tx.execute(sql.raw('EXPLAIN (ANALYZE, BUFFERS) ' + inlineParams(call)));
        expect(JSON.stringify(plan)).toContain(indexes[i]);
      }
    }
    await tx.execute(sql`INSERT INTO permission_profile_objects
      (tenant_id, profile_id, object_code, can_create, can_update, can_delete)
      SELECT tenant_id, id, ${PERSONNEL_OBJECT}, false, true, false FROM permission_profiles
      WHERE tenant_id = ${tenant.id} AND code = ${MANAGER_PROFILE_CODE}`);
    expect(await read(true)).toMatchObject([{ objectCode: PERSONNEL_OBJECT, dataOperations: { update: true } }]);
    expect(await read(false)).toEqual([]);
    for (const table of ['objects', 'fields', 'buttons']) {
      const call = counter.calls().find((c) => c.sql.includes(`from "permission_profile_${table}"`));
      expect(call?.params, table).toContain(tenant.id);
    }
  });
});
