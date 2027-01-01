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
import type { Authority } from './import-authority.js';
import type { ImportReader } from './import-kind.js';
import { ImportUnitError } from './import-worker.js';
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

const emptyRow = Object.fromEntries(EXIT_IMPORT_COLUMNS.flatMap(({ key }) => (key ? [[key, null]] : [])));

// §3.3、§8.0：模板给出业务键，复用补丁计划补出证件类型和教育标志。姓名还会写入档案。
function candidateKeys(object: ObjectName) {
  const fields = ONBOARD_COLUMNS.flatMap((c) => (c.object === writes[object].code ? [c.field] : []));
  if (object === 'hire') return [...fields, 'kind', 'mode', 'effectiveDate'];
  if (object === 'employee') return fields;
  const row = { ...emptyRow, rowNo: 1, idNumber: 'x', school: 'x', major: 'x' } as ImportRowInput;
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

/** 这些键里当前可写的。授权器不带字段清单时逐键判定。 */
async function writable(tx: Tx, ctx: ImportReader, object: ObjectName, keys: Iterable<string>) {
  const { code, operation } = writes[object];
  const editable = await editableModuleFields(ctx.authorize, tx, { ...ctx, now: ctx.clock() }, code);
  const allowed = new Set<string>();
  for (const key of keys) {
    const permitted = editable
      ? editable.has(key)
      : await ctx.authorize({ ...ctx, action: `object.${operation}`, resource: code, fields: [key] });
    if (permitted) allowed.add(key);
  }
  return allowed;
}

async function scopes(tx: Tx, ctx: ImportReader, object: ObjectName, asOf: string) {
  const read = await resolveModuleScopeInTransaction(ctx, ctx, tx, writes[object].code);
  // DEC-082：本人创建的旧教育记录仍可读，新增要按当前管理范围判定。
  const write =
    object === 'education' ? await personnelCreationScope(tx, { ...ctx, appCode: 'TenantBase', asOf }, read) : read;
  return { read, write, keyDomainAll: write.all };
}

export function onboardAuthority(object: ObjectName) {
  const { code } = writes[object];
  const candidates = new Set(candidateKeys(object));
  return async (tx: Tx, ctx: ImportReader): Promise<Authority> => {
    const now = ctx.clock();
    const asOf = tenantLocalDate(now, ctx.timezone);
    const { read, write, keyDomainAll } = await scopes(tx, ctx, object, asOf);
    const granted = await permits(() => requireFunction(ctx, object));
    const writeKeys = granted ? await writable(tx, ctx, object, candidates) : new Set<string>();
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

/** 先判功能与按钮，再判整租户范围；不足一律 403，与只缺字段写权分得开。返回绑定本事务的授权器。 */
async function requireObjects(tx: Tx, ctx: ImportReader, names: readonly ObjectName[]) {
  const asOf = tenantLocalDate(ctx.clock(), ctx.timezone);
  const { employeeId } = await getPersonLink(tx, ctx.userId);
  // 与确认链接同源，只读当日身份计数，不查提交人或下属的任职记录。
  const counts = employeeId ? await managerRelationCounts(tx, ctx.tenantId, employeeId, asOf) : null;
  const managerActive = !!counts && (counts.organizations > 0 || counts.reports > 0);
  const authorize = authorizeInTransaction(ctx.authorize, tx, { managerActive });
  for (const object of names) await requireFunction({ ...ctx, authorize }, object);

  // DEC-1584③：每个对象各读一次“看全部”，避免撤权后再次展开默认管理单元而查询任职记录。
  const { tenantId, userId } = ctx;
  const domains: boolean[] = [];
  for (const object of names) {
    const objectCode = writes[object].code;
    const appCode = scopeAppOf(objectCode);
    domains.push(await identityAll(tx, { tenantId, userId, appCode, objectCode, asOf }));
  }
  if (!domains.every(Boolean)) {
    throw new AppError('FORBIDDEN', '请联系具备整租户人员范围的管理员代办', { reason: 'IMPORT_SCOPE_REQUIRED' });
  }
  return authorize;
}

// 新增和覆盖共用。先校验功能与按钮，再判四个键域，行字段权由写入前的授权点校验。
// 第 6 片在 runCommand 的首次、重放、键冲突三处都要先过这里，再返回或报别的错。
export async function requireOnboardImportEntry(tx: Tx, ctx: ImportReader): Promise<void> {
  await requireObjects(tx, ctx, objects);
}

/** 没有自己那一列的写入键，以及写入端口报错用的资源名，都回指到来源字段。 */
const SOURCE_FIELD: Readonly<Record<string, string>> = {
  idType: 'idNumber',
  kind: 'effectiveDate',
  mode: 'effectiveDate',
  positions: 'positionId',
  posts: 'postId',
  sequences: 'postId',
  levels: 'levelId',
  managerId: 'directManagerId',
};

/** 字段对应的模板列号，没有对应列时为 null。 */
export function onboardColumn(field: string, data: ResolvedOnboardRow['data']): string | null {
  let source = SOURCE_FIELD[field] ?? field;
  if (field === 'isHighestEducation' || field === 'isMainMajor') source = data?.school ? 'school' : 'major';
  // 职务列为空时，职务和序列都由职位带出
  if (source === 'postId' && !data?.postCode) source = 'positionId';
  // 原系统编码（B）和工号（C）登记的是同一个字段，写入主档的是后一个
  return ONBOARD_COLUMNS.findLast((c) => c.field === source)?.letter ?? null;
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

/** 引用列的填写值，对应解析出的 ID。 */
const REFERENCES = [
  ['departmentCode', 'departmentId'],
  ['positionCode', 'positionId'],
  ['postCode', 'postId'],
  ['levelCode', 'levelId'],
  ['employmentType', 'employmentType'],
  ['directManagerCode', 'directManagerId'],
] as const;

function writePlan({ rowNo, data, errors, ids, employTypeFilled }: ResolvedOnboardRow): OnboardWritePlan {
  // DEC-1629④：填了却没有 ID 的引用不能静默丢掉。文件内上级由调用方先补上 ID
  if (!data || errors.length || REFERENCES.some(([value, id]) => data[value] && !ids[id]))
    throw new Error('导入行尚未解析完成');
  const input = { ...emptyRow, ...data, rowNo } as ImportRowInput;
  const { place, placeRegionCode, remarks } = data;
  // DEC-1629③：填了就算这一行写了该字段，填的正好是默认值也算；没填时由写入端口取默认的内部员工
  const employType = employTypeFilled ? data.employType : undefined;
  const fields = Object.entries({ ...ids, place, placeRegionCode, remarks, employType }).filter(([, value]) => value);
  return {
    employee: { code: data.code!, name: data.name! },
    profile: { name: data.name!, ...profilePatch(input) },
    education: educationPatch(input),
    hire: { kind: 'hire', mode: 'direct', effectiveDate: data.entryDate!, fields: Object.fromEntries(fields) },
  };
}

/** 本行涉及的对象：没填学校和专业就不涉及教育。成功路径和记行错误之前的判权共用这一份。 */
const rowObjects = ({ education }: ResolvedOnboardRow) => objects.filter((name) => name !== 'education' || education);

/** 记成行错误之前判一次权：只判本行涉及的对象，别的对象失权不挡这一行，也不停批。 */
export async function requireOnboardRowObjects(tx: Tx, ctx: ImportReader, row: ResolvedOnboardRow): Promise<void> {
  await requireObjects(tx, ctx, rowObjects(row));
}

/** 一行写入前的授权（S-24）。对象级不足抛 403，由调用方停整批；只缺字段写权抛行错误，逐列一次列全。 */
export async function requireOnboardImportAccess(
  tx: Tx,
  ctx: ImportReader,
  row: ResolvedOnboardRow,
): Promise<OnboardWritePlan> {
  const plan = writePlan(row);
  const names = rowObjects(row);
  const authorize = await requireObjects(tx, ctx, names);
  const denied = new Set<string | null>();
  const { fields, ...hire } = plan.hire;
  for (const object of names) {
    const keys = Object.keys(object === 'hire' ? { ...hire, ...fields } : plan[object]!);
    const allowed = await writable(tx, { ...ctx, authorize }, object, keys);
    for (const key of keys) if (!allowed.has(key)) denied.add(onboardColumn(key, row.data));
  }
  if (!denied.size) return plan;
  const order = ONBOARD_COLUMNS.map(({ letter }): string | null => letter);
  const columns = [...denied].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  throw new ImportUnitError(columns.map((column) => ({ column, reason: 'FIELD_WRITE_FORBIDDEN' })));
}
