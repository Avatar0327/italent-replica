import { randomUUID } from 'node:crypto';
import {
  and,
  desc,
  eq,
  onboardingAddSchemes as schemes,
  onboardingCodePurposes,
  onboardingPublicCodes as codes,
  sql,
  withTenant,
  type Db,
  type OnboardingCodePurpose,
  type Tx,
} from '@italent/db';
import { isNull } from 'drizzle-orm';
import { z } from 'zod';
import { asUuid, lockKey } from '../../advisory-lock.js';
import { recordAudit } from '../../audit/record.js';
import { AppError } from '../../errors.js';
import { assertRevision } from '../employment/context.js';
import type { BusinessContext } from '../job/context.js';
import { digestMatches, mintToken, openToken, parseToken, sealToken } from './codes-token.js';

const uuid = z.uuid().transform((value) => value.toLowerCase());
const validityDays = z.number().int().min(1).max(365);
export const codeIssueBody = z.strictObject({
  purpose: z.enum(onboardingCodePurposes),
  schemeId: uuid.optional(),
  validityDays: validityDays.optional(),
});
export const codeResetBody = z.strictObject({ validityDays: validityDays.optional() });
export const explainQuery = z.enum(onboardingCodePurposes);
export const CODE_TOKEN_HEADER = 'x-code-token';
export const MAX_TOKEN = 300;

type Row = typeof codes.$inferSelect;
export type CodeStatus = 'active' | 'expired' | 'revoked';
export type CodeReceipt = { id: string; revision: number; status: CodeStatus; expiresAt: string | null };

const DAY_MS = 86_400_000;
export const codeMissing = (): never => {
  throw new AppError('NOT_FOUND', '二维码不存在');
};
const notActive = (): never => {
  throw new AppError('CONFLICT', '二维码已失效，请重置', { reason: 'CODE_NOT_ACTIVE' });
};

/** 码与方案的写入共用一把租户锁：重置、撤销、签发和方案变更撤码互相串行（AGENTS §10 并发）。 */
export async function lockCodes(tx: Tx, tenantId: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockKey('onboarding:codes:', asUuid(tenantId))})`);
}

/** 状态是派生的：撤销优先于过期；过期以有效期截止时刻（含）为界。 */
export const statusOf = (row: Pick<Row, 'revokedAt' | 'expiresAt'>, now: Date): CodeStatus =>
  row.revokedAt ? 'revoked' : row.expiresAt && row.expiresAt.getTime() <= now.getTime() ? 'expired' : 'active';

const receipt = (row: Row, now: Date): CodeReceipt => ({
  id: row.id,
  revision: row.revision,
  status: statusOf(row, now),
  expiresAt: row.expiresAt?.toISOString() ?? null,
});

const view = (row: Row, now: Date) => ({
  id: row.id,
  revision: row.revision,
  purpose: row.purpose,
  schemeId: row.schemeId,
  status: statusOf(row, now),
  expiresAt: row.expiresAt?.toISOString() ?? null,
  issuedAt: row.issuedAt.toISOString(),
  revokedAt: row.revokedAt?.toISOString() ?? null,
  version: row.versionNo,
});

const audited = (row: Row, now: Date) => ({
  purpose: row.purpose,
  schemeId: row.schemeId,
  version: row.versionNo,
  status: statusOf(row, now),
  expiresAt: row.expiresAt?.toISOString() ?? null,
});

async function audit(tx: Tx, ctx: BusinessContext, action: string, before: Row | null, after: Row) {
  await recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: `onboarding.codes.${action}`,
    // 审计只记用途、方案、版本与状态；令牌、摘要与密文都不进审计（AGENTS §5）。
    objectType: 'onboarding-public-code',
    objectId: after.id,
    before: before ? audited(before, ctx.now) : null,
    after: audited(after, ctx.now),
    occurredAt: ctx.now,
    commandId: ctx.commandId,
  });
}

export async function listCodes(tx: Tx, ctx: BusinessContext, purpose: OnboardingCodePurpose | undefined, page: Page) {
  const rows = await tx
    .select()
    .from(codes)
    .where(and(eq(codes.tenantId, ctx.tenantId), purpose ? eq(codes.purpose, purpose) : undefined))
    .orderBy(desc(codes.issuedAt), desc(codes.versionNo), desc(codes.id))
    .limit(page.limit)
    .offset(page.offset);
  return { items: rows.map((row) => view(row, ctx.now)) };
}
type Page = { limit: number; offset: number };

async function schemeFor(tx: Tx, ctx: BusinessContext, schemeId: string) {
  const [scheme] = await tx
    .select()
    .from(schemes)
    .where(and(eq(schemes.tenantId, ctx.tenantId), eq(schemes.id, schemeId)));
  if (!scheme || scheme.archived) codeMissing();
  if (!scheme!.enabled) throw new AppError('CONFLICT', '添加方案已停用', { reason: 'ADD_SCHEME_DISABLED' });
  return scheme!;
}

/** 采集码长期有效、不绑方案；添加码绑方案，有效期默认取方案值，不得超过方案值（≤365 天）。 */
async function window(tx: Tx, ctx: BusinessContext, purpose: OnboardingCodePurpose, schemeId?: string, days?: number) {
  if (purpose === 'collection_shared') {
    if (schemeId !== undefined || days !== undefined)
      throw new AppError('VALIDATION_FAILED', '采集码长期有效，不能指定方案或有效期');
    return { schemeId: null, expiresAt: null };
  }
  if (schemeId === undefined) throw new AppError('VALIDATION_FAILED', '添加码必须指定添加方案');
  const scheme = await schemeFor(tx, ctx, schemeId);
  if (days !== undefined && days > scheme.validityDays)
    throw new AppError('VALIDATION_FAILED', '有效期不得超过添加方案的有效期');
  return { schemeId, expiresAt: new Date(ctx.now.getTime() + (days ?? scheme.validityDays) * DAY_MS) };
}

const slot = (ctx: BusinessContext, purpose: OnboardingCodePurpose, schemeId: string | null) =>
  and(
    eq(codes.tenantId, ctx.tenantId),
    eq(codes.purpose, purpose),
    schemeId === null ? isNull(codes.schemeId) : eq(codes.schemeId, schemeId),
  );

async function revokeRow(tx: Tx, ctx: BusinessContext, row: Row) {
  const [revoked] = await tx
    .update(codes)
    .set({ revokedAt: ctx.now, revokedBy: ctx.userId, revision: sql`${codes.revision} + 1` })
    .where(and(eq(codes.tenantId, ctx.tenantId), eq(codes.id, row.id)))
    .returning();
  return revoked!;
}

async function insertCode(
  tx: Tx,
  ctx: BusinessContext,
  input: { purpose: OnboardingCodePurpose; schemeId: string | null; expiresAt: Date | null; previous?: Row },
) {
  const id = randomUUID();
  const minted = mintToken(ctx.tenantId);
  const [{ latest } = { latest: 0 }] = await tx
    .select({ latest: sql<number>`coalesce(max(${codes.versionNo}), 0)::int` })
    .from(codes)
    .where(slot(ctx, input.purpose, input.schemeId));
  const [row] = await tx
    .insert(codes)
    .values({
      tenantId: ctx.tenantId,
      id,
      purpose: input.purpose,
      schemeId: input.schemeId,
      versionNo: latest + 1,
      previousId: input.previous?.id ?? null,
      publicId: minted.publicId,
      secretDigest: minted.secretDigest,
      sealed: sealToken(minted.token, ctx.tenantId, id, input.purpose),
      issuedAt: ctx.now,
      issuedBy: ctx.userId,
      expiresAt: input.expiresAt,
    })
    .returning();
  return row!;
}

/** 在同一槽位（采集码每租户一个，添加码每方案一个）上让位：在用的拒绝，过期未撤的顺手撤销。 */
async function vacate(tx: Tx, ctx: BusinessContext, purpose: OnboardingCodePurpose, schemeId: string | null) {
  const [current] = await tx
    .select()
    .from(codes)
    .where(and(slot(ctx, purpose, schemeId), isNull(codes.revokedAt)));
  if (!current) return undefined;
  if (statusOf(current, ctx.now) === 'active')
    throw new AppError('CONFLICT', '已有在用的二维码，请重置', { reason: 'CODE_ACTIVE_EXISTS' });
  return revokeRow(tx, ctx, current);
}

export async function issueCode(tx: Tx, ctx: BusinessContext, input: z.infer<typeof codeIssueBody>) {
  assertRevision(ctx.expectedRevision, 0);
  await lockCodes(tx, ctx.tenantId);
  const { schemeId, expiresAt } = await window(tx, ctx, input.purpose, input.schemeId, input.validityDays);
  const superseded = await vacate(tx, ctx, input.purpose, schemeId);
  const row = await insertCode(tx, ctx, { purpose: input.purpose, schemeId, expiresAt, ...opt(superseded) });
  await audit(tx, ctx, 'issue', null, row);
  return receipt(row, ctx.now);
}
const opt = (previous: Row | undefined) => (previous ? { previous } : {});

async function writeTarget(tx: Tx, ctx: BusinessContext, id: string) {
  await lockCodes(tx, ctx.tenantId);
  const [row] = await tx
    .select()
    .from(codes)
    .where(and(eq(codes.tenantId, ctx.tenantId), eq(codes.id, id)));
  if (!row) codeMissing();
  assertRevision(ctx.expectedRevision, row!.revision);
  if (row!.revokedAt) notActive();
  return row!;
}

/** 重置 = 撤销旧码并新增下一版（旧行留作版本链），旧令牌立刻不可用。 */
export async function resetCode(tx: Tx, ctx: BusinessContext, id: string, input: z.infer<typeof codeResetBody>) {
  const old = await writeTarget(tx, ctx, id);
  const { schemeId, expiresAt } = await window(tx, ctx, old.purpose, old.schemeId ?? undefined, input.validityDays);
  await revokeRow(tx, ctx, old);
  const row = await insertCode(tx, ctx, { purpose: old.purpose, schemeId, expiresAt, previous: old });
  await audit(tx, ctx, 'reset', old, row);
  return receipt(row, ctx.now);
}

export async function revokeCode(tx: Tx, ctx: BusinessContext, id: string) {
  const old = await writeTarget(tx, ctx, id);
  const row = await revokeRow(tx, ctx, old);
  await audit(tx, ctx, 'revoke', old, row);
  return receipt(row, ctx.now);
}

/** 方案的目标组织、字段、有效期变化或停用 / 归档时，同一事务撤销其在用添加码；返回被撤码的 ID 供方案审计。 */
export async function revokeSchemeCodes(tx: Tx, ctx: BusinessContext, schemeId: string) {
  const rows = await tx
    .update(codes)
    .set({ revokedAt: ctx.now, revokedBy: ctx.userId, revision: sql`${codes.revision} + 1` })
    .where(and(eq(codes.tenantId, ctx.tenantId), eq(codes.schemeId, schemeId), isNull(codes.revokedAt)))
    .returning({ id: codes.id });
  return rows.map(({ id }) => id);
}

/** 预览：只有在用的码能取到可复制的链接；响应不入命令台账、不缓存。 */
export async function previewCode(tx: Tx, ctx: BusinessContext, id: string) {
  const [row] = await tx
    .select()
    .from(codes)
    .where(and(eq(codes.tenantId, ctx.tenantId), eq(codes.id, id)));
  if (!row) codeMissing();
  if (statusOf(row!, ctx.now) !== 'active') notActive();
  const token = openToken(row!.sealed, ctx.tenantId, row!.id, row!.purpose);
  // 令牌放在 URL 片段里，不进请求行，也不会随 Referer 外泄；公开域名由前端拼接。
  const link = `/onboarding/code#${token}`;
  return { purpose: row!.purpose, link, qrPayload: link, expiresAt: row!.expiresAt?.toISOString() ?? null };
}

const EXPLANATIONS = {
  collection_shared: { title: '入职信息采集', summary: '请按提示填写入职所需信息；本页仅作说明，不接收任何申请。' },
  add_pending: { title: '扫码加入待入职', summary: '请通过入职办理入口提交加入申请；本页仅作说明，不接收任何申请。' },
} as const;
const UNAVAILABLE = { title: '二维码不可用', summary: '该二维码无效或已失效，请联系发放人重新获取。' };

/** 公共说明：任何失败（形状、校验位、用途、摘要、撤销、过期）都给同一个「不可用」，不含租户、组织或个人数据。 */
export async function explainCode(db: Db, purpose: OnboardingCodePurpose, token: string, now: Date) {
  const unavailable = { purpose, available: false, ...UNAVAILABLE };
  const parsed = parseToken(token);
  if (!parsed) return unavailable;
  const usable = await withTenant(db, parsed.tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(codes)
      .where(and(eq(codes.tenantId, parsed.tenantId), eq(codes.publicId, parsed.publicId)));
    if (!row || row.purpose !== purpose || !digestMatches(row.secretDigest, parsed.secretDigest)) return false;
    return statusOf(row, now) === 'active';
  });
  return usable ? { purpose, available: true, ...EXPLANATIONS[purpose] } : unavailable;
}
