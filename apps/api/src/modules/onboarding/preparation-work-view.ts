import { sql, type Tx } from '@italent/db';
import type { TenantRouteDeps } from '../../routes.js';
import { rowsOf } from '../employment/read-model.js';
import type { EmploymentContext } from '../employment/types.js';
import { getModuleViewableFieldsInTransaction } from '../permission/module-access.js';
import { PREPARATION } from './preparation-work-access.js';

/** 入职详情里的准备清单：按准备事项对象的可见字段投影，办理结果值不外露给发起方；附当前可用动作（§9.1）。 */
export async function listEntryPreparations(
  tx: Tx,
  deps: Pick<TenantRouteDeps, 'authorize' | 'clock'>,
  ctx: EmploymentContext,
  caseId: string,
  actions: { start: boolean; remind: boolean },
) {
  const rows = rowsOf<Record<string, unknown>>(
    await tx.execute(sql`
    SELECT t.id, t.revision, t.status, t.item_id AS "itemId", t.rule_id AS "ruleId",
      COALESCE(t.next_due_on::text, NULL) AS "dueOn", t.completed_at AS "completedAt", t.completed_by AS "completedBy",
      t.form_snapshot->>'name' AS name,
      COALESCE((SELECT jsonb_agg(a.user_id ORDER BY a.user_id) FROM onboarding_preparation_assignees a
        WHERE a.tenant_id=t.tenant_id AND a.task_id=t.id AND a.status='open'), '[]'::jsonb) AS assignees
    FROM onboarding_preparation_tasks t
    WHERE t.tenant_id=${ctx.tenantId} AND t.case_id=${caseId}::uuid AND t.status<>'closed'
    ORDER BY t.created_at, t.id
  `),
  );
  const fields = await getModuleViewableFieldsInTransaction(deps, ctx, PREPARATION, tx);
  // availableActions 与 name 一样是披露字段，不受回执字段白名单限制；动作只在写入口同权限、同状态时给出
  return rows.map((row) => {
    const availableActions = row.status === 'scheduled' && actions.start ? ['start'] : [];
    if (row.status === 'open' && actions.remind) availableActions.push('remind');
    const shown = fields
      ? Object.fromEntries(Object.entries(row).filter(([key]) => key === 'name' || fields.has(key)))
      : row;
    return { ...shown, availableActions };
  });
}
