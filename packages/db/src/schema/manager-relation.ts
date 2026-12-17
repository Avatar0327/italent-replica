import {
  bigint,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  integer,
  pgSchema,
  primaryKey,
  text,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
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
    slotMask: integer('slot_mask').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.objectId] })],
);

export const managerRelationBlocks = privateRelation.table(
  'blocks',
  {
    tenantId: uuid('tenant_id').notNull(),
    objectId: oid('object_id').notNull(),
    page: integer('page').notNull(),
    incoming: integer('incoming').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.objectId, t.page] }),
    foreignKey({
      name: 'blocks_object_fk',
      columns: [t.tenantId, t.objectId],
      foreignColumns: [managerRelationObjects.tenantId, managerRelationObjects.objectId],
    }).onDelete('cascade'),
    check('blocks_incoming_nonnegative', sql`${t.incoming} >= 0`),
  ],
);

export const managerRelationSourceRows = privateRelation.table(
  'source_rows',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    isOrg: boolean('is_org').notNull(),
    sourceId: uuid('source_id').notNull(),
    manager: uuid('manager').notNull(),
    startDate: date('start_date').notNull(),
    untilDate: date('until_date').notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.isOrg, t.sourceId, t.startDate] })],
);

export const managerRelationPending = privateRelation.table(
  'pending',
  {
    tenantId: uuid('tenant_id').notNull(),
    txId: bigint('tx_id', { mode: 'bigint' }).notNull(),
    kind: text('kind').notNull(),
    sourceId: uuid('source_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.txId, t.tenantId, t.kind, t.sourceId] })],
);
