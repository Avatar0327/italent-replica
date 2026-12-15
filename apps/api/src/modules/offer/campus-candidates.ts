/**
 * 校招生提前实习的校招 Offer 候选（F-728，DEC-1314）：GET /api/tenant/offers/campus-candidates。
 * 候选集合 = 当前用户用 entry=campus_early_intern 新建时 service.ts campusCarried 会接受的 Offer：offer_type = 'campus'、
 * status 不是 invalid、落在新建同一份数据范围内（POST 的范围不带页面编码，这里同样不用列表页的 TenantBase.Offer.list）。
 * 入口权限与前端“新建实习 Offer”入口同口径（审查 r1 P2-1）：对象新增开关（object.create）+ 列表级 create 按钮 + 实习入口的
 * entry / campusOfferId + 实习必填四项（name、personalEmail、departmentId、plannedEntryDate）编辑权，缺一返回 403；POST 本身不变。
 * 字段按 Offer 字段查看权裁剪（trimOffer），不借本接口绕过；没有 id 查看权时整体 403（没有 id 选不了，不从未裁剪行补回）。
 */
import { offers, sql, withTenant, type Tx } from '@italent/db';
import { OFFER_OBJECT, offerRequiredFields } from '@italent/domain';
import type { Hono } from 'hono';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantEnv } from '../../tenant-context.js';
import { pageQuery } from '../job/context.js';
import { getModuleViewableFields, resolveModuleScope, scopeSql } from '../permission/module-access.js';
import { button, objectContext, writeFields } from '../permission/module-route-access.js';
import { trimOffer, type OfferContext } from './context.js';
import { offerDepartmentNames } from './read-names.js';

const MAX_KEYWORD = 100;
/** 与「新建实习 Offer」工具栏同一组编辑资格：entry + 实习必填四项（复用 offerRequiredFields）+ 校招子入口的 campusOfferId。 */
const ENTRY_PAYLOAD = Object.fromEntries(
  ['entry', 'campusOfferId', ...offerRequiredFields('intern')].map((field) => [field, null]),
);
const escapeLike = (value: string) => value.replace(/[\\%_]/g, (char) => `\\${char}`);

interface CandidateQuery {
  readonly keyword: string;
  /** 参与关键字匹配的列：姓名必有，个人邮箱仅在有字段查看权时参与，不让看不见的字段经检索泄露。 */
  readonly searchPersonalEmail: boolean;
  readonly limit: number;
  readonly offset: number;
}

async function candidateRows(tx: Tx, ctx: OfferContext, query: CandidateQuery) {
  const conditions = [
    sql`${offers.tenantId} = ${ctx.tenantId}`,
    scopeSql(ctx.scope, { org: sql`${offers.departmentId}`, creator: sql`${offers.createdBy}` }),
    sql`${offers.offerType} = 'campus'`,
    sql`${offers.status} IS DISTINCT FROM 'invalid'`,
  ];
  if (query.keyword) {
    const pattern = `%${escapeLike(query.keyword)}%`;
    conditions.push(
      query.searchPersonalEmail
        ? sql`(${offers.name} ILIKE ${pattern} OR ${offers.personalEmail} ILIKE ${pattern})`
        : sql`${offers.name} ILIKE ${pattern}`,
    );
  }
  const where = sql.join(conditions, sql` AND `);
  const [count] = await tx
    .select({ total: sql<number>`count(*)::int` })
    .from(offers)
    .where(where);
  const rows = await tx
    .select({
      id: offers.id,
      name: offers.name,
      personalEmail: offers.personalEmail,
      departmentId: offers.departmentId,
    })
    .from(offers)
    .where(where)
    .orderBy(sql`${offers.createdAt} DESC`, sql`${offers.id} DESC`)
    .limit(query.limit)
    .offset(query.offset);
  const departments = await offerDepartmentNames(
    tx,
    ctx,
    rows.flatMap((row) => (row.departmentId ? [row.departmentId] : [])),
  );
  const items = rows.map((row) => ({
    ...row,
    departmentName: departments.get(row.departmentId ?? '')?.name ?? null,
  }));
  return { total: count!.total, items };
}

export function registerCampusCandidates(module: Hono<TenantEnv>, deps: TenantRouteDeps) {
  // 必须注册在 GET /:id 之前，否则 campus-candidates 会被当作 Offer ID 解析（400）
  module.get('/campus-candidates', async (c) => {
    const base = await objectContext(c, deps, OFFER_OBJECT, 'create');
    await button(deps, base, OFFER_OBJECT, 'create', 'list');
    await writeFields(deps, base, OFFER_OBJECT, 'create', ENTRY_PAYLOAD);
    const ctx = {
      ...base,
      scope: await resolveModuleScope(deps, base, undefined, OFFER_OBJECT),
    } satisfies OfferContext;
    const viewable = await getModuleViewableFields(deps, ctx, OFFER_OBJECT);
    // 准入类判定先于参数校验：没有 id 查看权时任何参数（含超长关键字）都只得到 403
    if (viewable && !viewable.has('id'))
      throw new AppError('FORBIDDEN', '无权查看 Offer 标识，候选不可用', { reason: 'CANDIDATE_ID_HIDDEN' });
    const keyword = (c.req.query('keyword') ?? '').trim();
    if (keyword.length > MAX_KEYWORD) throw new AppError('VALIDATION_FAILED', 'keyword 过长');
    if (keyword && viewable && !viewable.has('name'))
      throw new AppError('FORBIDDEN', '无权按该字段筛选', { reason: 'FILTER_FIELD_HIDDEN', fields: ['name'] });
    const page = pageQuery(c);
    const query = {
      keyword,
      searchPersonalEmail: !viewable || viewable.has('personalEmail'),
      limit: page.limit,
      offset: page.offset,
    };
    const { total, items } = await withTenant(deps.db, ctx.tenantId, (tx) => candidateRows(tx, ctx, query));
    const trimmed = (await trimOffer(deps, ctx, { items })) as { items: Record<string, unknown>[] };
    // departmentId 只用于名称裁剪，不返回；id 已由上面的查看权判定保证可见，随 trimOffer 原样保留
    const result = trimmed.items.map(({ departmentId: _department, ...row }) => row);
    return c.json({ items: result, total, page: page.page, pageSize: page.pageSize });
  });
}
