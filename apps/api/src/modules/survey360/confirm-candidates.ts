import { sql, type Tx } from '@italent/db';
import { PERSONNEL_OBJECT, tenantLocalDate } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { managerRelationCounts } from '../permission/manager-identity.js';
import { authorizeInTransaction, resolveModuleScopeInTransaction, scopeSql } from '../permission/module-access.js';
import { firstCreatorSql } from '../permission/scope-audit.js';
import { fail, rows, type Writer } from './context.js';
import { createPerson, findPersonByEmail, loadPerson, type PersonInput } from './people.js';
import { withStatementFloor } from './statement-floor.js';

/**
 * 确认人当前可用的挂接账号（F-648，DEC-1176）：令牌持有人没有会话，只能经确认人本人的员工挂接找到账号。
 * 成员关系已撤销、或当前挂接与链接签发时的快照（账号 ID、账号侧挂接版本、360 人员挂接版本）对不上——
 * 含签发时未挂接、迁移前已发出（旧链接不继承后来账号的范围，DEC-1188）——一律返回 null。
 * 账号未停用与成员关系一起在同一条语句里核（tenant_account_active，SECURITY DEFINER，租户事务内可用），
 * 各种“没有账号”的情形因此走同一条查询路径，调用方不必再分两段读（F-648 第 3 轮 P2-4）。
 */
export async function confirmerAccount(
  tx: Tx,
  tenant: Pick<TenantContext, 'tenantId'>,
  link: { readonly id: string },
): Promise<{ userId: string; employeeId: string } | null> {
  const [bound] = rows<{ userId: string; employeeId: string; active: boolean }>(
    await tx.execute(sql`WITH matched AS MATERIALIZED (
      SELECT l.user_id, l.employee_id FROM survey360_links k
      JOIN survey360_people c ON c.tenant_id = k.tenant_id AND c.id = k.person_id
      JOIN permission_user_person_links l ON l.tenant_id = c.tenant_id AND l.employee_id = c.employee_id
      JOIN tenant_memberships m ON m.tenant_id = l.tenant_id AND m.user_id = l.user_id AND m.status = 'active'
      WHERE k.id = ${link.id}::uuid AND k.tenant_id = ${tenant.tenantId}
        AND l.user_id = k.issued_account_id AND l.revision = k.issued_binding_revision
        AND c.binding_revision = k.issued_person_binding
      )
      SELECT user_id AS "userId", employee_id AS "employeeId", tenant_account_active(user_id) AS active FROM matched`),
  );
  return bound?.active ? bound : null;
}

const LIST_PAGE = `${PERSONNEL_OBJECT}.list`;

/** 候选入口语句数的下限（见 statement-floor.ts）：高于常见空范围账号的条数。 */
const STATEMENT_FLOOR = 48;

/**
 * 没有可用账号时代入范围解析的占位账号：只为让语句条数与有账号时一致；解析结果一律丢弃（不依赖授权器对
 * 陌生账号的返回），没有账号恒为“无范围”。
 */
export const NO_ACCOUNT = '00000000-0000-0000-0000-000000000000';

/**
 * 确认链接候选人范围：只按确认人账号的员工信息数据范围给，与管理端 .list 同一口径（AGENTS §2：数据范围默认为空；
 * 创建人维度与员工列表同用 employment.employee.create）。账号没有员工信息查看权、范围为空返回 null（无查看权时不用真实账号解析范围）
 * （候选为空，响应形状与状态码不变，不暴露范围外人员或其存在性）。
 */
export async function confirmerCandidateFilter(
  tx: Tx,
  deps: Pick<TenantRouteDeps, 'authorize' | 'clock'>,
  tenant: Pick<TenantContext, 'tenantId' | 'timezone'>,
  account: Awaited<ReturnType<typeof confirmerAccount>>,
  alias: SQL = sql`p`,
): Promise<SQL | null> {
  const subject = { tenantId: tenant.tenantId, userId: account?.userId ?? NO_ACCOUNT, timezone: tenant.timezone };
  // 验权先做；范围只在“有账号且有查看权”时才用真实账号解析。其余一切“必为空”的情形（无账号、无查看权）都用固定的占位账号
  // 走同一段解析：真实账号的范围配置（含超上限）因此不能影响响应、状态码或异常（F-648 第 5 轮 P2-4）。
  // 再补齐语句数：占位账号解析与真实账号空范围的语句条数不同，不补齐的话库里的语句条数能区分。
  const now = deps.clock();
  const scope = await withStatementFloor(tx, STATEMENT_FLOOR, async () => {
    const day = tenantLocalDate(now, tenant.timezone);
    const employee = account?.employeeId ?? NO_ACCOUNT;
    const counts = await managerRelationCounts(tx, tenant.tenantId, employee, day);
    // DEC-1219：真实负责人和保留空键均走相同深度。拒绝时只用计数，永不读取组织成员页。
    const managerActive = !!account && !!counts && (counts.organizations > 0 || counts.reports > 0);
    const canView = await authorizeInTransaction(deps.authorize, tx, { managerActive })({
      ...subject,
      action: 'object.view',
      resource: PERSONNEL_OBJECT,
      fields: [],
    });
    const allowed = canView && account !== null;
    const resolveFor = allowed ? subject : { ...subject, userId: NO_ACCOUNT };
    const resolved = await resolveModuleScopeInTransaction(
      { ...deps, clock: () => now },
      resolveFor,
      tx,
      PERSONNEL_OBJECT,
      LIST_PAGE,
    );
    return allowed ? resolved : null;
  });
  if (!scope) return null;
  const columns = {
    person: sql`${alias}.employee_id`,
    creator: firstCreatorSql(tenant.tenantId, sql`${alias}.employee_id`, 'employment.employee.create'),
  };
  return sql`(${alias}.employee_id IS NOT NULL AND ${scopeSql(scope, columns)})`;
}

/**
 * 确认人添加评价者时目标人员是否在其候选范围内（F-693，DEC-1187），与候选搜索同一口径；范围外与不存在同走这段查询。
 * externalOk：手工录入复用 / 引用的外部人员（未挂接员工）不受员工范围约束，只有挂接员工的人员才按范围判。
 */
export async function confirmerCanSee(
  tx: Tx,
  deps: Pick<TenantRouteDeps, 'authorize' | 'clock'>,
  tenant: Pick<TenantContext, 'tenantId' | 'timezone'>,
  link: { readonly id: string },
  personId: string,
  externalOk = false,
): Promise<boolean> {
  const account = await confirmerAccount(tx, tenant, link);
  const scope = (await confirmerCandidateFilter(tx, deps, tenant, account, sql`p`)) ?? sql`FALSE`;
  const visible = externalOk ? sql`(p.employee_id IS NULL OR ${scope})` : scope;
  const found = rows<{ id: string }>(
    await tx.execute(sql`SELECT p.id FROM survey360_people p WHERE p.id = ${personId}::uuid AND ${visible}`),
  );
  return found.length > 0;
}

/** 同键重放命中台账时复核回执里的评价者：撤权 / 范围收窄后与新命令同为 404（外部人员不受员工范围约束）。 */
export const receiptStillVisible =
  (deps: Parameters<typeof confirmerCanSee>[1], tenant: Parameters<typeof confirmerCanSee>[2]) =>
  async (tx: Tx, link: { readonly id: string }, receipt: unknown): Promise<void> => {
    const { appraiserPersonId } = receipt as { appraiserPersonId: string };
    if (!(await confirmerCanSee(tx, deps, tenant, link, appraiserPersonId, true))) fail('NOT_FOUND', '人员不存在');
  };

/** personId 分支：范围外与不存在都是同一个 NOT_FOUND（状态码、错误码、消息都相同），不泄露范围外人员是否存在。 */
export async function loadConfirmablePerson(
  tx: Tx,
  deps: Pick<TenantRouteDeps, 'authorize' | 'clock'>,
  tenant: Pick<TenantContext, 'tenantId' | 'timezone'>,
  link: { readonly id: string },
  personId: string,
) {
  if (!(await confirmerCanSee(tx, deps, tenant, link, personId))) fail('NOT_FOUND', '人员不存在');
  return loadPerson(tx, personId);
}

/**
 * 手工录入（F-693 r1）：邮箱命中已挂接员工时同 personId 分支（须在范围内，否则 404）；命中外部人员照旧复用；
 * 新建客户时引用的上级同样按范围校验，范围外与不存在同为 400 SUPERIOR_NOT_FOUND。
 */
export async function manualAppraiser(
  tx: Tx,
  ctx: Writer,
  deps: Pick<TenantRouteDeps, 'authorize' | 'clock'>,
  tenant: Pick<TenantContext, 'tenantId' | 'timezone'>,
  link: { readonly id: string },
  input: PersonInput,
) {
  const existing = await findPersonByEmail(tx, input.email);
  if (existing) {
    if (!(await confirmerCanSee(tx, deps, tenant, link, existing.id, true))) fail('NOT_FOUND', '人员不存在');
    return existing;
  }
  const superior = input.superiorPersonId;
  if (superior && !(await confirmerCanSee(tx, deps, tenant, link, superior, true)))
    fail('VALIDATION_FAILED', '上级人员不存在', 'SUPERIOR_NOT_FOUND');
  return createPerson(tx, ctx, input);
}
