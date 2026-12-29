import { isUuid, sql, type Tx } from '@italent/db';
import {
  buttonResource,
  EXIT_IMPORT_COLUMNS,
  ONBOARD_COLUMNS,
  PERSONNEL_OBJECT,
  SUBSETS,
  tenantLocalDate,
} from '@italent/domain';
import { requirePermission } from '../../authorization.js';
import { AppError } from '../../errors.js';
import { managerRelationCounts } from '../permission/manager-identity.js';
import {
  authorizeInTransaction,
  editableModuleFields,
  resolveModuleScopeInTransaction,
  scopeSql,
} from '../permission/module-access.js';
import { getPersonLink } from '../permission/scope-policy-service.js';
import { personnelCreationScope } from '../permission/scope-resolver.js';
import { requirePerson } from '../personnel/access.js';
import { EMPLOYEE_OBJECT, EMPLOYMENT_OBJECT, permits } from './context.js';
import { getEmployee } from './employees.js';
import { educationPatch, profilePatch } from './exit-import-row.js';
import type { ImportRowInput } from './exit-import-shape.js';
import type { Authority, ImportViewer } from './import-authority.js';
import type { ImportReader } from './import-kind.js';
import { loadEmploymentBusiness } from './read-model.js';
import { rowsOf } from './record-store.js';

const objects = ['employee', 'profile', 'education', 'hire'] as const;
type ObjectName = (typeof objects)[number];
const writes = {
  employee: { code: EMPLOYEE_OBJECT, operation: 'create', button: 'Employee.Create', level: 'list' },
  profile: { code: PERSONNEL_OBJECT, operation: 'update', button: 'update', level: 'detail' },
  education: { code: SUBSETS.education.objectCode, operation: 'create', button: 'create', level: 'list' },
  hire: { code: EMPLOYMENT_OBJECT, operation: 'create', button: 'Employment.Create', level: 'detail' },
} as const;

// §3.3、§8.0：模板给出业务键，复用补丁计划补出证件类型和教育标志。姓名还会写入档案。
function candidateKeys(object: ObjectName) {
  const fields = ONBOARD_COLUMNS.flatMap((c) => (c.object === writes[object].code ? [c.field] : []));
  if (object === 'hire') return [...fields, 'kind', 'mode', 'effectiveDate'];
  if (object === 'employee') return fields;
  const empty = Object.fromEntries(EXIT_IMPORT_COLUMNS.flatMap(({ key }) => (key ? [[key, null]] : [])));
  const row = { ...empty, rowNo: 1, idNumber: 'x', school: 'x', major: 'x' } as ImportRowInput;
  return object === 'profile'
    ? [...fields, 'name', ...Object.keys(profilePatch(row))]
    : [...fields, ...Object.keys(educationPatch(row) ?? {})];
}

async function requireFunction(ctx: ImportReader, object: ObjectName) {
  const { code, operation, button, level } = writes[object];
  await requirePermission(ctx.authorize, { ...ctx, action: `object.${operation}`, resource: code, fields: [] });
  await requirePermission(ctx.authorize, {
    ...ctx,
    action: 'object.button',
    resource: buttonResource(code, button, level),
  });
}

async function scopes(tx: Tx, ctx: ImportReader, object: ObjectName, asOf: string) {
  const read = await resolveModuleScopeInTransaction(ctx, ctx, tx, writes[object].code);
  // DEC-082：本人创建的旧教育记录仍可读，新增要按当前管理范围判定。
  const write =
    object === 'education' ? await personnelCreationScope(tx, { ...ctx, appCode: 'TenantBase', asOf }, read) : read;
  return { read, write, keyDomainAll: write.all };
}

export function onboardAuthority(object: ObjectName) {
  const { code, operation } = writes[object];
  const candidates = new Set(candidateKeys(object));
  return async (tx: Tx, ctx: ImportReader): Promise<Authority> => {
    const now = ctx.clock();
    const asOf = tenantLocalDate(now, ctx.timezone);
    const { read, write, keyDomainAll } = await scopes(tx, ctx, object, asOf);
    const writeKeys = new Set<string>();
    if (await permits(() => requireFunction(ctx, object))) {
      const editable = await editableModuleFields(ctx.authorize, tx, { ...ctx, now }, code);
      for (const key of candidates) {
        const allowed = editable
          ? editable.has(key)
          : await ctx.authorize({ ...ctx, action: `object.${operation}`, resource: code, fields: [key] });
        if (allowed) writeKeys.add(key);
      }
    }
    return {
      keyDomainAll,
      writeKeys,
      async scopePredicate(target) {
        if (!('id' in target) || !isUuid(target.id)) return false;
        const { id, access } = target;
        const scope = access === 'read' ? read : write;
        const { tenantId } = ctx;
        // 看全部也须由带租户条件的查询确认目标归属。档案用员工 ID，教育和入职用各自记录 ID。
        if (object === 'employee') return permits(() => getEmployee(tx, tenantId, id, asOf, scope));
        if (object === 'hire') {
          const business = await loadEmploymentBusiness(tx, tenantId, id, asOf, scope, access);
          return business?.kind === 'hire';
        }
        if (object === 'profile') {
          const profile = { ...ctx, now, objectCode: code, scope, expectedRevision: 0, commandId: '' };
          return permits(() => requirePerson(tx, profile, id));
        }
        const filter = scopeSql(scope, { person: sql`s.employee_id`, creator: sql`s.created_by` });
        const result = await tx.execute(sql`SELECT 1 FROM personnel_education s
          WHERE s.tenant_id=${tenantId} AND s.id=${id} AND NOT s.deleted AND ${filter}`);
        return rowsOf(result).length === 1;
      },
    };
  };
}

// §8.3：缺少显式“看全部”时提前拒绝。直接展开默认管理单元会为已绑定员工的提交人
// 查任职时间线（managerIdentity）。这里仅筛掉不可能覆盖整租户的对象，放行仍由统一范围解析器决定。
async function explicitScopes(tx: Tx, ctx: ImportReader) {
  const result = await tx.execute(sql`SELECT DISTINCT d.target_code AS code
    FROM permission_identity_scopes d
    JOIN permission_grants g ON g.tenant_id=d.tenant_id AND g.profile_id=d.profile_id
    JOIN permission_profile_apps a ON a.tenant_id=d.tenant_id AND a.profile_id=d.profile_id AND a.app_code=d.app_code
    WHERE d.tenant_id=${ctx.tenantId} AND g.user_id=${ctx.userId} AND g.status='active'
      AND d.app_code='TenantBase' AND d.target_kind IN ('app','entity') AND d.see_all`);
  return new Set(rowsOf<{ code: string }>(result).map((row) => row.code));
}

// 新增和覆盖共用。先校验功能与按钮，再判四个键域，行字段权由写入前的授权点校验。
export async function requireOnboardImportEntry(tx: Tx, ctx: ImportViewer): Promise<void> {
  const asOf = tenantLocalDate(ctx.clock(), ctx.timezone);
  const { employeeId } = await getPersonLink(tx, ctx.userId);
  // 与确认链接同源，只读当日身份计数，不查提交人或下属的任职记录。
  const counts = employeeId ? await managerRelationCounts(tx, ctx.tenantId, employeeId, asOf) : null;
  const managerActive = !!counts && (counts.organizations > 0 || counts.reports > 0);
  const authorize = authorizeInTransaction(ctx.authorize, tx, { managerActive });
  for (const object of objects) await requireFunction({ ...ctx, authorize }, object);

  const granted = await explicitScopes(tx, ctx);
  const domains: boolean[] = [];
  for (const object of objects) {
    const explicit = granted.has('') || granted.has(writes[object].code);
    domains.push(explicit && (await scopes(tx, ctx, object, asOf)).keyDomainAll);
  }
  if (!domains.every(Boolean)) {
    throw new AppError('FORBIDDEN', '请联系具备整租户人员范围的管理员代办', { reason: 'IMPORT_SCOPE_REQUIRED' });
  }
}
