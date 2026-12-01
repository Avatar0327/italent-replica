import {
  approvalNotifications,
  onboardingMaterialReminders as jobs,
  sql,
  withTenant,
  type Db,
  type OnboardingEntryCase,
  type Tx,
} from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { recordAudit } from '../../audit/record.js';
import { userOfPerson } from '../approval/resolver.js';
import { activeTenants } from '../employment/active-tenants.js';
import { rowsOf } from '../employment/read-model.js';
import type { EntryLifecycleContext } from '../employment/onboarding-entry-port.js';
import { tryLockEmployee } from './employee-try-lock.js';
import { materialEmployment } from './material-work-access.js';

const BUSINESS = 'onboarding_material';
const TEMPLATE = 'onboarding_material_remind';
const limit = 100;
const automaticRule = (
  day: string,
  hiredOn: ReturnType<typeof sql>,
) => sql`AND r.enabled AND NOT r.archived AND r.remind_after_hire
  AND ${day}::date - ${hiredOn}::date < r.remind_days`;

export async function enqueueMaterialReminder(tx: Tx, ctx: EntryLifecycleContext, stage: OnboardingEntryCase) {
  await tx.execute(sql`INSERT INTO onboarding_material_reminders(tenant_id,case_id,next_remind_on)
    SELECT ${ctx.tenantId}::uuid,${stage.id}::uuid,${stage.hiredOn}::date
    WHERE EXISTS (SELECT 1 FROM onboarding_material_items WHERE tenant_id=${ctx.tenantId} AND case_id=${stage.id}::uuid)
    ON CONFLICT DO NOTHING`);
}

export async function remindMaterials(
  tx: Tx,
  ctx: EntryLifecycleContext,
  stage: OnboardingEntryCase,
  day: string | null,
) {
  const outstanding = rowsOf<{ name: string }>(
    await tx.execute(sql`SELECT i.definition_name AS name
    FROM onboarding_material_items i JOIN onboarding_material_rules r ON r.tenant_id=i.tenant_id AND r.id=i.rule_id
    WHERE i.tenant_id=${ctx.tenantId} AND i.case_id=${stage.id}::uuid AND i.status<>'received'
      ${day ? automaticRule(day, sql`${stage.hiredOn}`) : sql``}
    ORDER BY i.position,i.id`),
  );
  if (!outstanding.length) return 'no_outstanding' as const;
  const userId = await userOfPerson(tx, ctx.tenantId, stage.employeeId);
  if (!userId) return 'unavailable' as const;
  if (
    day &&
    rowsOf(
      await tx.execute(sql`SELECT 1 FROM approval_notifications WHERE tenant_id=${ctx.tenantId}
    AND business_type=${BUSINESS} AND payload->>'day'=${day} AND payload->>'employeeId'=${stage.employeeId} LIMIT 1`),
    ).length
  )
    return 'pending' as const;
  await tx.insert(approvalNotifications).values({
    tenantId: ctx.tenantId,
    businessType: BUSINESS,
    businessId: stage.id,
    recipientUserId: userId,
    kind: 'urge',
    channel: 'inbox',
    templateCode: TEMPLATE,
    payload: { employeeId: stage.employeeId, day, items: outstanding.map(({ name }) => name) },
    commandId: ctx.commandId,
    createdAt: ctx.now,
  });
  await recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: 'onboarding.material_item.remind',
    objectType: 'onboarding-entry-case',
    objectId: stage.id,
    scope: { employeeId: stage.employeeId },
    before: null,
    after: { status: 'pending' },
    occurredAt: ctx.now,
    commandId: ctx.commandId,
  });
  return 'pending' as const;
}

export function materialNoticeAccess(tenantId: string, userId: string) {
  return sql`(n.business_type IS DISTINCT FROM ${BUSINESS} OR EXISTS (
    SELECT 1 FROM permission_user_person_links l JOIN onboarding_entry_cases c ON c.tenant_id=l.tenant_id
      AND c.employee_id=l.employee_id AND c.id=n.business_id AND c.state<>'deleted'
    WHERE l.tenant_id=${tenantId} AND l.user_id=${userId}::uuid
  ))`;
}

export function renderMaterialNotice(template: string | null, payload: Record<string, unknown> | null) {
  if (template !== TEMPLATE) return null;
  const items = Array.isArray(payload?.items)
    ? payload.items.filter((name): name is string => typeof name === 'string')
    : [];
  return { title: '入职材料催办', body: `以下入职材料尚未办结：${items.join('、')}`, sender: null };
}

type Candidate = { id: string; employeeId: string; nextOn: string };
const window = (now: Date, timezone: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(now) === '06';

async function candidates(tx: Tx, ctx: EntryLifecycleContext, today: string, cursor?: Candidate) {
  return rowsOf<Candidate>(
    await tx.execute(sql`SELECT j.case_id AS id, c.employee_id AS "employeeId",
      j.next_remind_on::text AS "nextOn"
    FROM onboarding_material_reminders j JOIN onboarding_entry_cases c ON c.tenant_id=j.tenant_id AND c.id=j.case_id
    WHERE j.tenant_id=${ctx.tenantId} AND j.next_remind_on<=${today}::date
      AND (j.retry_at IS NULL OR j.retry_at<=${ctx.now.toISOString()}::timestamptz)
      AND (c.state<>'hired' OR EXISTS (
        SELECT 1 FROM onboarding_material_items i
        JOIN onboarding_material_rules r ON r.tenant_id=i.tenant_id AND r.id=i.rule_id
        WHERE i.tenant_id=j.tenant_id AND i.case_id=j.case_id AND i.status<>'received'
          ${automaticRule(today, sql`c.hired_on`)}
      ))
      ${cursor ? sql`AND (j.next_remind_on,j.case_id)>(${cursor.nextOn}::date,${cursor.id}::uuid)` : sql``}
    ORDER BY j.next_remind_on,j.case_id LIMIT ${limit}`),
  );
}

async function consume(tx: Tx, ctx: EntryLifecycleContext, target: Candidate, today: string) {
  if (!(await tryLockEmployee(tx, ctx.tenantId, target.employeeId))) return;
  const [stage] = rowsOf<OnboardingEntryCase & { nextOn: string }>(
    await tx.execute(sql`SELECT c.id,c.state,
    c.employee_id AS "employeeId",c.hired_record_id AS "hiredRecordId",c.hired_on::text AS "hiredOn",
    j.next_remind_on::text AS "nextOn"
    FROM onboarding_material_reminders j JOIN onboarding_entry_cases c ON c.tenant_id=j.tenant_id AND c.id=j.case_id
    WHERE j.tenant_id=${ctx.tenantId} AND j.case_id=${target.id}::uuid AND j.next_remind_on<=${today}::date
      AND (j.retry_at IS NULL OR j.retry_at<=${ctx.now.toISOString()}::timestamptz) FOR UPDATE OF j`),
  );
  if (!stage) return;
  const key = sql`${jobs.tenantId}=${ctx.tenantId} AND ${jobs.caseId}=${target.id}::uuid`;
  if (
    stage.state !== 'hired' ||
    !stage.hiredRecordId ||
    !(await materialEmployment(tx, ctx.tenantId, stage.employeeId, stage.hiredRecordId, today))?.active
  ) {
    await tx.delete(jobs).where(key);
    return;
  }
  await remindMaterials(tx, ctx, stage, today);
  await tx
    .update(jobs)
    .set({ nextRemindOn: sql`${today}::date + 1`, retryAt: null, failures: 0 })
    .where(key);
}

async function backoff(tx: Tx, ctx: EntryLifecycleContext, target: Candidate) {
  if (!(await tryLockEmployee(tx, ctx.tenantId, target.employeeId))) return;
  await tx.update(jobs).set({
    failures: sql`${jobs.failures} + 1`,
    retryAt: sql`${ctx.now.toISOString()}::timestamptz + make_interval(mins => LEAST(${jobs.failures} + 1, 10))`,
  }).where(sql`${jobs.tenantId}=${ctx.tenantId} AND ${jobs.caseId}=${target.id}::uuid
    AND ${jobs.nextRemindOn}=${target.nextOn}::date
    AND (${jobs.retryAt} IS NULL OR ${jobs.retryAt}<=${ctx.now.toISOString()})`);
}

export async function runMaterialReminderSlot(db: Db, clock: () => Date, onError: (error: unknown) => void) {
  for await (const tenant of activeTenants(db, null)) {
    const start = clock();
    if (!window(start, tenant.timezone)) continue;
    const today = tenantLocalDate(start, tenant.timezone);
    const tenantCtx = { tenantId: tenant.id, timezone: tenant.timezone, now: start, userId: null, commandId: '' };
    let cursor: Candidate | undefined;
    for (;;) {
      const targets = await withTenant(db, tenant.id, (tx) => candidates(tx, tenantCtx, today, cursor));
      for (const target of targets) {
        const now = clock();
        if (!window(now, tenant.timezone) || tenantLocalDate(now, tenant.timezone) !== today) break;
        const ctx = { ...tenantCtx, now, commandId: `material-remind:${target.employeeId}:${today}` };
        try {
          await withTenant(db, tenant.id, (tx) => consume(tx, ctx, target, today));
        } catch {
          onError(new Error('MATERIAL_REMINDER_FAILED'));
          await withTenant(db, tenant.id, (tx) => backoff(tx, ctx, target)).catch(() =>
            onError(new Error('MATERIAL_REMINDER_BACKOFF_FAILED')),
          );
        }
      }
      cursor = targets.at(-1);
      if (targets.length < limit || !window(clock(), tenant.timezone)) break;
    }
  }
}
