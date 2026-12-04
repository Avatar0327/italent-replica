import type { Tx } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import {
  authorizeInTransaction,
  getModuleViewableFieldsInTransaction,
  resolveModuleScopeInTransaction,
} from '../permission/module-access.js';
import { EMPLOYEE_OBJECT, EMPLOYMENT_OBJECT, requireEmployeeInScope } from './context.js';
import { getEmployee } from './employees.js';
import type { EmploymentContext } from './types.js';
import { visibleEmploymentRecords } from './visibility.js';

export async function canShowReportingPath(
  tx: Tx,
  ctx: EmploymentContext,
  employeeIds: readonly string[],
): Promise<boolean> {
  const authorizer = ctx.reportingDisclosureAuthorize ?? ctx.authorize;
  if (!authorizer) return ctx.userId === SYSTEM_USER_ID;
  if (!employeeIds.length) return false;
  const authorize = authorizeInTransaction(authorizer, tx);
  const deps = { authorize, clock: () => ctx.now };
  try {
    if (!(await authorize({ ...ctx, action: 'object.view', resource: EMPLOYEE_OBJECT }))) return false;
    const peopleFields = await getModuleViewableFieldsInTransaction(deps, ctx, EMPLOYEE_OBJECT, tx);
    if (peopleFields && !peopleFields.has('name')) return false;
    const employmentFields = await getModuleViewableFieldsInTransaction(deps, ctx, EMPLOYMENT_OBJECT, tx);
    if (employmentFields && !employmentFields.has('directManagerId')) return false;
    const detail = (object: string) => resolveModuleScopeInTransaction(deps, ctx, tx, object, `${object}.detail`);
    const ids = [...new Set(employeeIds)];
    const targets = ids.map((employeeId) => ({ employeeId, departmentId: null }));
    const visible = await visibleEmploymentRecords(tx, ctx.tenantId, await detail(EMPLOYMENT_OBJECT), targets);
    if (!visible.every(Boolean)) return false;

    const scope = await detail(EMPLOYEE_OBJECT);
    const bypass = await authorize({ ...ctx, action: 'data.scope.all' });
    const asOf = tenantLocalDate(ctx.now, ctx.timezone);
    for (const id of ids) {
      if (bypass && !(await authorize({ ...ctx, action: 'tenant.employment.read', resource: id }))) return false;
      await requireEmployeeInScope(tx, { ...ctx, scope }, id);
      await getEmployee(tx, ctx.tenantId, id, asOf, scope);
    }
    return true;
  } catch {
    return false;
  }
}
