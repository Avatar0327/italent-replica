import { auditApi } from '../AC-AUD-support.js';
import { restricted, restrictedAuthorizer, type World } from './integration-plans-world.js';

const at = (date: string) => new Date(`${date}T08:00:00Z`);

/**
 * 某计划在“仅有这些部门范围”的人事专员眼中的可见性：已发起列表、页签计数、计划详情、审计四处同口径（BE-16 16b-2）。
 * 任职与融入对象用同一份范围；`date` 为租户业务日。
 */
export async function scopeProbe(w: World, plan: { id: string }, cycleId: string, orgs: string[], date: string) {
  const config = { employment: orgs, plan: orgs };
  const api = restricted(w, config, at(date));
  const counts = await w.json<{ counts: Record<string, number> }>(await w.get('/views', api));
  const list = await w.json<{ items: { id: string; cycleId: string }[]; total: number }>(
    await w.get('/views/initiated', api),
  );
  const detail = (await w.get(`/plans/${plan.id}`, api)).status;
  const audit = (
    await auditApi(w.db, () => at(date), { authorize: restrictedAuthorizer(config) }).dataChanges(w.as, {
      objectId: plan.id,
    })
  ).items.length;
  return {
    count: counts.counts.initiated,
    listed: list.items.some((item) => item.cycleId === cycleId),
    total: list.total,
    detail,
    audit,
  };
}

export const visible = { count: 1, listed: true, total: 1, detail: 200, audit: 1 };
export const hidden = { count: 0, listed: false, total: 0, detail: 404, audit: 0 };

/** 未发起视图在指定业务日的列表与页签计数。 */
export async function notStarted(w: World, date: string) {
  const api = restricted(w, { employment: 'all', plan: 'all' }, at(date));
  const list = await w.json<{ items: { cycleId: string }[]; total: number }>(await w.get('/views/not-started', api));
  const counts = await w.json<{ counts: Record<string, number> }>(await w.get('/views', api));
  return { cycles: list.items.map((item) => item.cycleId), total: list.total, count: counts.counts['not-started']! };
}
