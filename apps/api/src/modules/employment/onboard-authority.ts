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
  scopeAppOf,
  scopeSql,
} from '../permission/module-access.js';
import { getPersonLink } from '../permission/scope-policy-service.js';
import { identityAll, personnelCreationScope } from '../permission/scope-resolver.js';
import { requirePerson } from '../personnel/access.js';
import type { Row } from '../personnel/store.js';
import { EMPLOYEE_OBJECT, EMPLOYMENT_OBJECT, permits } from './context.js';
import { getEmployee } from './employees.js';
import { educationPatch, profilePatch } from './exit-import-row.js';
import type { ImportRowInput } from './exit-import-shape.js';
import type { Authority, ImportViewer } from './import-authority.js';
import type { ImportReader } from './import-kind.js';
import type { ResolvedOnboardRow } from './onboard-resolve.js';
import { loadEmploymentBusiness } from './read-model.js';
import { rowsOf } from './record-store.js';
import type { PresetFields } from './types.js';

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
        const { tenantId, userId, timezone } = ctx;
        if (access === 'read') {
          const visible = await ctx.authorize({ tenantId, userId, timezone, action: 'object.view', resource: code });
          if (!visible) return false;
        }
        const scope = access === 'read' ? read : write;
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

// 新增和覆盖共用。先校验功能与按钮，再判四个键域，行字段权由写入前的授权点校验。
// 第 6 片在 runCommand 的首次、重放、键冲突三处都要先过这里，再返回或报别的错。
export async function requireOnboardImportEntry(tx: Tx, ctx: ImportViewer): Promise<void> {
  const asOf = tenantLocalDate(ctx.clock(), ctx.timezone);
  const { employeeId } = await getPersonLink(tx, ctx.userId);
  // 与确认链接同源，只读当日身份计数，不查提交人或下属的任职记录。
  const counts = employeeId ? await managerRelationCounts(tx, ctx.tenantId, employeeId, asOf) : null;
  const managerActive = !!counts && (counts.organizations > 0 || counts.reports > 0);
  const authorize = authorizeInTransaction(ctx.authorize, tx, { managerActive });
  for (const object of objects) await requireFunction({ ...ctx, authorize }, object);

  // DEC-1584③：四个对象各读一次“看全部”，避免撤权后再次展开默认管理单元而查询任职记录。
  const { tenantId, userId } = ctx;
  const domains: boolean[] = [];
  for (const object of objects) {
    const objectCode = writes[object].code;
    const appCode = scopeAppOf(objectCode);
    domains.push(await identityAll(tx, { tenantId, userId, appCode, objectCode, asOf }));
  }
  if (!domains.every(Boolean)) {
    throw new AppError('FORBIDDEN', '请联系具备整租户人员范围的管理员代办', { reason: 'IMPORT_SCOPE_REQUIRED' });
  }
}

/** 一行实际写入四个对象的内容。授权和写入共用这一份，没有教育内容时 education 为空。 */
export interface OnboardWritePlan {
  readonly employee: { readonly code: string; readonly name: string };
  readonly profile: Row;
  readonly education: Row | null;
  readonly hire: {
    readonly kind: 'hire';
    readonly mode: 'direct';
    readonly effectiveDate: string;
    readonly fields: Partial<PresetFields>;
  };
}

export async function requireOnboardImportAccess(
  _tx: Tx,
  _ctx: ImportReader,
  _row: ResolvedOnboardRow,
): Promise<OnboardWritePlan | null> {
  return null;
}
