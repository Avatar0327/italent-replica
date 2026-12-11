import { customType, pgSchema, primaryKey, uuid } from 'drizzle-orm/pg-core';
import { tenants } from './tenancy.js';

const oid = customType<{ data: number }>({ dataType: () => 'oid' });
export const privateRelation = pgSchema('f648_relation');

/** DEC-1219：发布对象的回收登记。私有 schema 中的数据由源事实重建，不进入租户逻辑备份。 */
export const managerRelationObjects = privateRelation.table(
  'objects',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    objectId: oid('object_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.objectId] })],
);
