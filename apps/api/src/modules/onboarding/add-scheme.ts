import {
  and,
  asc,
  eq,
  ne,
  onboardingAddSchemeFields as schemeFields,
  onboardingAddSchemes as schemes,
  sql,
  type Tx,
} from '@italent/db';
import { z } from 'zod';
import { recordAudit } from '../../audit/record.js';
import { AppError } from '../../errors.js';
import { assertRevision } from '../employment/context.js';
import type { BusinessContext } from '../job/context.js';
import type { ModuleScope } from '../permission/module-access.js';
import { revokeSchemeCodes } from './codes.js';
import { requireCollectionOrgScope, visibleRoots, type ScopeContext } from './collection-config-scope.js';

/** 扫码添加只收这几项（R2-T01 §3.2 A44）：候选人提交的值不能覆盖方案里的可信默认（目标组织）。 */
export const ADD_SCHEME_FIELDS = [
  'name',
  'mobile',
  'email',
  'certificateType',
  'certificateNumber',
  'expectedEntryDate',
] as const;

const uuid = z.uuid().transform((value) => value.toLowerCase());
const field = z.strictObject({ code: z.enum(ADD_SCHEME_FIELDS), required: z.boolean() });
const shape = {
  name: z.string().trim().min(1).max(200),
  orgId: uuid,
  validityDays: z.number().int().min(1).max(365),
  enabled: z.boolean(),
  fields: z.array(field).min(1).max(ADD_SCHEME_FIELDS.length),
};
export const addSchemeBody = z.strictObject({
  ...shape,
  validityDays: shape.validityDays.default(30),
  enabled: shape.enabled.default(true),
});
export const addSchemePatch = z
  .strictObject(shape)
  .partial()
  .refine((value) => Object.keys(value).length > 0);

type Scheme = typeof schemes.$inferSelect;
type Input = z.infer<typeof addSchemeBody>;
type Change = Input | z.infer<typeof addSchemePatch> | null;
type Detail = Awaited<ReturnType<typeof detailOf>>;

export function addSchemeMissing(): never {
  throw new AppError('NOT_FOUND', '添加方案不存在');
}

const schemeKey = (tenantId: string, id: string) => and(eq(schemes.tenantId, tenantId), eq(schemes.id, id));

/** 方案可见 = 目标组织的行政子树都在当前设置范围内；列表在 LIMIT 前使用同一判定。 */
export function addSchemeScope(ctx: ScopeContext, scope: ModuleScope) {
  return visibleRoots(ctx, scope, sql`SELECT ${schemes.orgId}`);
}

async function detailOf(tx: Tx, row: Scheme) {
  const fields = await tx
    .select({ code: schemeFields.code, required: schemeFields.required })
    .from(schemeFields)
    .where(and(eq(schemeFields.tenantId, row.tenantId), eq(schemeFields.schemeId, row.id)))
    .orderBy(asc(schemeFields.position), asc(schemeFields.code));
  const { id, revision, name, enabled, validityDays, orgId, createdAt, updatedAt } = row;
  return { id, revision, name, enabled, validityDays, orgId, createdAt, updatedAt, fields };
}

export async function readAddSchemes(
  tx: Tx,
  ctx: BusinessContext,
  scope: ModuleScope,
  page: { limit: number; offset: number },
  id?: string,
) {
  const rows = await tx
    .select()
    .from(schemes)
    .where(
      and(
        eq(schemes.tenantId, ctx.tenantId),
        eq(schemes.archived, false),
        addSchemeScope(ctx, scope),
        id === undefined ? undefined : eq(schemes.id, id),
      ),
    )
    .orderBy(asc(schemes.name), asc(schemes.id))
    .limit(id ? 1 : page.limit)
    .offset(id ? 0 : page.offset);
  if (id) return rows[0] ? detailOf(tx, rows[0]) : addSchemeMissing();
  return { items: await Promise.all(rows.map((row) => detailOf(tx, row))) };
}

/** 已归档的方案仍可定位，供命令台账重放复核当前范围。 */
export async function addSchemeWriteTarget(tx: Tx, ctx: BusinessContext, scope: ModuleScope, id: string) {
  const [row] = await tx
    .select()
    .from(schemes)
    .where(and(schemeKey(ctx.tenantId, id), addSchemeScope(ctx, scope)));
  return row ?? addSchemeMissing();
}

function validate(input: Input) {
  const codes = input.fields.map(({ code }) => code);
  if (new Set(codes).size !== codes.length || !input.fields.some(({ code, required }) => code === 'name' && required))
    throw new AppError('VALIDATION_FAILED', '添加方案字段重复，或缺少必填的姓名');
}

function inputOf({ id: _id, revision: _revision, createdAt: _c, updatedAt: _u, ...input }: Detail): Input {
  return { ...input, fields: input.fields.map(({ code, required }) => ({ code, required })) } as Input;
}

async function requireUniqueName(tx: Tx, ctx: BusinessContext, name: string, id?: string) {
  const [clash] = await tx
    .select({ id: schemes.id })
    .from(schemes)
    .where(
      and(
        eq(schemes.tenantId, ctx.tenantId),
        eq(schemes.name, name),
        eq(schemes.archived, false),
        id === undefined ? undefined : ne(schemes.id, id),
      ),
    );
  if (clash) throw new AppError('CONFLICT', '添加方案名称已存在', { reason: 'ADD_SCHEME_NAME_DUPLICATE' });
}

async function replaceFields(
  tx: Tx,
  ctx: BusinessContext,
  schemeId: string,
  fields: Input['fields'],
  replace: boolean,
) {
  if (replace)
    await tx
      .delete(schemeFields)
      .where(and(eq(schemeFields.tenantId, ctx.tenantId), eq(schemeFields.schemeId, schemeId)));
  await tx
    .insert(schemeFields)
    .values(
      fields.map((f, position) => ({ tenantId: ctx.tenantId, schemeId, code: f.code, required: f.required, position })),
    );
}

const sameFields = (before: Detail, fields: Input['fields']) =>
  JSON.stringify(inputOf(before).fields) === JSON.stringify(fields);

/** 影响候选人所见内容或有效期的变化、停用与归档，须让已发出的添加码立刻失效；改名不影响。 */
function invalidatesCodes(before: Detail, after: Input, archived: boolean) {
  return (
    archived ||
    before.orgId !== after.orgId ||
    before.validityDays !== after.validityDays ||
    (before.enabled && !after.enabled) ||
    !sameFields(before, after.fields)
  );
}

export async function writeAddScheme(
  tx: Tx,
  ctx: BusinessContext,
  scope: ModuleScope,
  change: Change,
  target?: Scheme,
) {
  if (target?.archived) addSchemeMissing();
  assertRevision(ctx.expectedRevision, target?.revision ?? 0);
  const before = target ? await detailOf(tx, target) : null;
  const archive = change === null && before !== null;
  const input = before ? { ...inputOf(before), ...change } : addSchemeBody.parse(change);
  if (!archive) {
    validate(input);
    await requireCollectionOrgScope(tx, ctx, scope, [input.orgId]);
    await requireUniqueName(tx, ctx, input.name, before?.id);
  }
  const stamp = { updatedAt: ctx.now, updatedBy: ctx.userId, revision: ctx.expectedRevision + 1 };
  const row = await saveRow(tx, ctx, { before, input, archive, stamp });
  const revoked = before && invalidatesCodes(before, input, archive) ? await revokeSchemeCodes(tx, ctx, row.id) : [];
  const after = await detailOf(tx, row);
  await recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: `onboarding.addSchemes.${row.archived ? 'archive' : target ? 'update' : 'create'}`,
    objectType: 'onboarding-add-scheme',
    objectId: row.id,
    before,
    after: { ...after, archived: row.archived, revokedCodes: revoked },
    occurredAt: ctx.now,
    commandId: ctx.commandId,
  });
  return { id: row.id, revision: row.revision, status: row.archived ? 'archived' : 'saved' };
}

interface Save {
  before: Detail | null;
  input: Input;
  archive: boolean;
  stamp: { updatedAt: Date; updatedBy: string; revision: number };
}

async function saveRow(tx: Tx, ctx: BusinessContext, { before, input, archive, stamp }: Save) {
  const { fields, ...values } = input;
  if (before && archive)
    return (
      await tx
        .update(schemes)
        .set({ ...stamp, archived: true, enabled: false })
        .where(schemeKey(ctx.tenantId, before.id))
        .returning()
    )[0]!;
  const row = before
    ? (
        await tx
          .update(schemes)
          .set({ ...values, ...stamp })
          .where(schemeKey(ctx.tenantId, before.id))
          .returning()
      )[0]!
    : (
        await tx
          .insert(schemes)
          .values({ ...values, ...stamp, tenantId: ctx.tenantId, createdAt: ctx.now, createdBy: ctx.userId })
          .returning()
      )[0]!;
  if (!before || !sameFields(before, fields)) await replaceFields(tx, ctx, row.id, fields, before !== null);
  return row;
}
