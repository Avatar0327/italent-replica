import type { Page, Request } from '@playwright/test';
import { employee, snapshotFixture, user } from './fixtures.js';

// 形态对照 probation-routes.ts：视图行 = ProbationViewItem 裁剪后平铺（id 为当前主职任职记录，revision 为员工 revision）；
// GET /employees/:id/probation = probationDetail；PUT 回执去掉 records / recordId / entryDate；
// POST /regularizations = regularization.ts 逐人回执；建草稿 / 提交 / 读单据 = types.ts EmploymentBusiness。
export const department = '60000000-0000-4000-8000-000000000021';
export const recordId = '40000000-0000-4000-8000-000000000021';
export const businessId = '80000000-0000-4000-8000-000000000021';
export const assessmentId = '90000000-0000-4000-8000-000000000021';
export const person = { name: '合成试用员工', code: 'PB-DEMO-001' };
/** 同视图里的第二名试用员工（批量转正用）：没有预计试用结束日期。 */
export const peer = {
  id: '40000000-0000-4000-8000-000000000022',
  employeeId: '30000000-0000-4000-8000-000000000022',
  name: '合成试用员工乙',
  code: 'PB-DEMO-002',
};

export interface Business {
  revision: number;
  status: string;
  mode: 'direct' | 'application';
  effectiveDate: string;
  probationResult: string;
  fields?: Record<string, unknown>;
  /** 保存时的名称快照（regularization_results.result_name）；不写时取字典当前名称（旧行回落，DEC-402）。 */
  probationResultName?: string | null;
}
/** 服务端暂存（GET / PUT /employees/:id/regularization-draft，F-347）：每员工一份，覆盖写。 */
export interface Temporary {
  effectiveDate: string | null;
  probationResult: string | null;
}
export interface ResultItem {
  code: string;
  name: string;
  enabled: boolean;
}
/** 可变的“服务端状态”：写接口改它，列表、详情与写后回读都按它返回。 */
export interface Server {
  employeeRevision: number;
  probation: { hasProbation: boolean; startDate: string | null; months: number | null; expectedEndDate: string | null };
  regularizationDate: string | null;
  business?: Business;
  /** 列表里再放一名同事（peer），只在即将到期 / 全部视图。 */
  peer?: boolean;
  /** 申请第二步（submit）还要拒绝几次：模拟没有可用的转正流程。 */
  rejectSubmits?: number;
  rejectProvince?: boolean;
  temporary?: Temporary;
  temporaryRevision: number;
  /** 试用结果字典（默认一项“合成通过”）；下拉只取启用项。 */
  results: ResultItem[];
  writes: { method: string; path: string; body: Record<string, unknown>; ifMatch?: string }[];
}

const posted = (request: Request) => ({
  method: request.method(),
  path: new URL(request.url()).pathname,
  body: (request.postDataJSON() ?? {}) as Record<string, unknown>,
  ifMatch: request.headers()['if-match'],
});

// 同 probation.ts cycleRegularization：草稿不算本周期的转正业务，视图行与试用详情都不带草稿单
const picked = (server: Server) => (server.business?.status === 'draft' ? undefined : server.business);
function info(server: Server) {
  const business = picked(server);
  return {
    employeeId: employee,
    recordId,
    revision: server.employeeRevision,
    ...server.probation,
    regularizationDate: business?.effectiveDate ?? server.regularizationDate,
    actualEndDate: null,
    regularizationBusinessId: business ? businessId : null,
    regularizationState: business?.status ?? null,
    regularizationMode: business?.mode ?? null,
    probationResult: business?.probationResult ?? null,
  };
}
function peerRow() {
  return {
    id: peer.id,
    employeeId: peer.employeeId,
    revision: 7,
    hasProbation: true,
    canApplyRegularization: true,
    startDate: '2026-08-01',
    months: null,
    expectedEndDate: null,
    regularizationDate: null,
    regularizationBusinessId: null,
    regularizationState: null,
    regularizationMode: null,
    probationResult: null,
    departmentId: department,
    postId: null,
    employeeStatus: 2,
    organizationId: department,
    name: peer.name,
    code: peer.code,
    assessmentId: null,
    assessmentType: null,
  };
}
function row(server: Server, assessing: boolean) {
  const { actualEndDate: _actual, ...controls } = info(server);
  return {
    id: recordId,
    ...controls,
    canApplyRegularization: true,
    departmentId: department,
    postId: null,
    employeeStatus: 2,
    organizationId: department,
    ...person,
    assessmentId: assessing ? assessmentId : null,
    assessmentType: assessing ? 'probation' : null,
  };
}
/** 视图归属（probation-views.ts viewPredicate）：无转正业务在即将到期与全部；审批中在转正审批中与全部；审批通过 / 生效在已转正。 */
function inView(view: string, server: Server) {
  const state = picked(server)?.status;
  if (view === 'assessing') return true;
  if (view === 'regularized') return state === 'approved' || state === 'effective';
  if (view === 'in_review') return state === 'in_review';
  if (view === 'expiring') return !state;
  return state !== 'approved' && state !== 'effective';
}
function business(server: Server) {
  const current = server.business!;
  return {
    id: businessId,
    employeeId: employee,
    revision: current.revision,
    employeeRevision: server.employeeRevision,
    status: current.status,
    kind: 'regularization',
    changeType: 'regularization',
    mode: current.mode,
    formId: 'standard',
    effectiveDate: current.effectiveDate,
    probation: false,
    probationMonths: null,
    probationEndDate: null,
    fields: { departmentId: department, ...current.fields },
    customFields: {},
    employeeStatus: current.status === 'effective' ? 1 : 2,
    entryStatus: null,
    record: null,
    activation: null,
    probationResult: current.probationResult,
    probationResultName: current.probationResultName ?? resultName(server, current.probationResult),
  };
}
const resultName = (server: Server, code: string | null) =>
  code === null ? null : (server.results.find((item) => item.code === code)?.name ?? null);
const sameCode = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const conflict = { error: { code: 'REVISION_CONFLICT', message: '任职数据已变更，请刷新后显式重提' } };
/** 同 regularization-drafts.ts：本周期有停在草稿的转正申请。 */
const pendingApplication = (server: Server) =>
  server.business?.mode === 'application' && server.business.status === 'draft';
/** 同 regularization-drafts.ts：草稿单（撤回单 / 第二步失败的单）作为 applicationId 带回，暂存另行返回。 */
function regularizationDraft(server: Server) {
  const pending = pendingApplication(server);
  const temporary = server.temporary;
  return {
    id: employee,
    employeeId: employee,
    revision: server.temporaryRevision,
    temporary: temporary
      ? {
          ...temporary,
          probationResultName: resultName(server, temporary.probationResult),
          savedAt: '2026-10-01T01:00:00.000Z',
        }
      : null,
    applicationId: pending ? businessId : null,
  };
}

export const allButtons = [
  'Employment.Edit',
  'Employment.Create',
  'Employment.Submit',
  'Employment.Withdraw',
  'Employment.Revoke',
];
async function routePermissions(page: Page, buttons: string[], editableFields: string[], visible: string[] = []) {
  await page.route('**/permission/me/snapshot', (route) =>
    route.fulfill({
      json: {
        ...snapshotFixture,
        apps: snapshotFixture.apps.map((app) =>
          app.app === 'transfer' ? { ...app, entryObjects: ['TenantBase.EmploymentRecord'] } : app,
        ),
      },
    }),
  );
  await page.route('**/permission/me/objects/*', (route) =>
    route.fulfill({
      json: {
        objectCode: decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1)!),
        dataOperations: { read: true, create: true, update: true },
        viewableFields: [
          ...new Set(['name', 'code', 'departmentId', 'postId', 'effectiveDate', ...editableFields, ...visible]),
        ],
        editableFields,
        buttons: buttons.map((buttonCode) => ({ buttonCode, level: 'detail' })),
      },
    }),
  );
}

/** 默认权限快照里任职对象可编辑的字段（F-344 起各场景可收窄，转正日期 effectiveDate 须在其中才可改）。 */
export const defaultEditable = ['departmentId', 'effectiveDate'];
export async function setup(
  page: Page,
  options: { buttons?: string[]; peer?: boolean; editableFields?: string[]; visible?: string[] } = {},
) {
  const queries: URLSearchParams[] = [];
  const server: Server = {
    employeeRevision: 4,
    probation: { hasProbation: true, startDate: '2026-08-01', months: 3, expectedEndDate: '2026-10-31' },
    regularizationDate: null,
    peer: options.peer,
    temporaryRevision: 0,
    results: [{ code: 'pass', name: '合成通过', enabled: true }],
    writes: [],
  };
  await routePermissions(
    page,
    options.buttons ?? allButtons,
    options.editableFields ?? defaultEditable,
    options.visible,
  );
  await page.route('**/employment/probation-views?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    queries.push(query);
    const view = query.get('view') ?? 'expiring';
    return route.fulfill({
      json: {
        items: [
          ...(inView(view, server) ? [row(server, view === 'assessing')] : []),
          ...(server.peer && ['expiring', 'all'].includes(view) ? [peerRow()] : []),
        ],
        page: Number(query.get('page')),
        pageSize: Number(query.get('pageSize')),
        hasDataPermission: true,
      },
    });
  });
  // 转正下拉只取启用项（?enabled=true），试用信息按全量字典显示历史结果的名称
  await page.route(/\/employment\/probation-results(\?.*)?$/, (route) => {
    const enabledOnly = new URL(route.request().url()).searchParams.get('enabled') === 'true';
    const items = server.results
      .filter((item) => !enabledOnly || item.enabled)
      .map((item, index) => ({ id: `a0000000-0000-4000-8000-00000000000${index + 1}`, ...item, displayOrder: index }));
    return route.fulfill({ json: { items } });
  });
  await page.route(/\/org\/organizations(\/[^/?]+)?(\?.*)?$/, (route) =>
    route.fulfill({
      json: route.request().url().includes('?')
        ? { items: [{ id: department, name: '合成试用部门' }] }
        : { id: department, name: '合成试用部门' },
    }),
  );
  await page.route(`**/personnel/employees/${employee}`, (route) =>
    route.fulfill({ json: { id: employee, ...person, revision: 1 } }),
  );
  await page.route(`**/employment/probation-assessments/${assessmentId}`, (route) =>
    route.fulfill({
      json: {
        id: assessmentId,
        employeeId: employee,
        assessmentType: 'probation',
        assessmentName: '合成试用中考核',
        assessmentDate: '2026-10-20',
        selfEvaluation: '合成自评',
        managerRating: 'meets',
        regularizationOpinion: 'normal',
        regularizationDate: null,
        status: 'in_review',
        revision: 2,
      },
    }),
  );
  await routeWrites(page, server);
  await page.goto('/probations');
  await page.getByLabel('切换演示身份').selectOption(user);
  await page.waitForURL('/staff');
  await page.goto('/probations');
  return { queries, server };
}

/**
 * F-347：暂存（PUT 覆盖写，If-Match = 暂存 revision；已有申请草稿单时 409 不写）与草稿单 PATCH
 * （同 write-service.ts：If-Match = 单据 revision，revision + 1；试用结果与当前相同不追加，换成别的须是启用项）。
 */
async function routeDrafts(page: Page, server: Server) {
  await page.route(`**/employment/employees/${employee}/regularization-draft`, (route) => {
    if (route.request().method() !== 'PUT') return route.fulfill({ json: regularizationDraft(server) });
    const write = posted(route.request());
    server.writes.push(write);
    if (write.ifMatch !== String(server.temporaryRevision) || pendingApplication(server))
      return route.fulfill({ status: 409, json: conflict });
    server.temporary = {
      effectiveDate: (write.body.effectiveDate as string | null | undefined) ?? null,
      probationResult: (write.body.probationResult as string | null | undefined) ?? null,
    };
    server.temporaryRevision += 1;
    return route.fulfill({ json: regularizationDraft(server) });
  });
  await page.route(`**/employment/businesses/${businessId}`, (route) => {
    if (route.request().method() !== 'PATCH') return route.fulfill({ json: business(server) });
    // write-service.ts updateEmploymentBusiness：草稿 / 撤回单按字段改，revision + 1
    const write = posted(route.request());
    server.writes.push(write);
    const current = server.business!;
    if (server.rejectProvince && 'placeRegionCode' in ((write.body.fields as Business['fields']) ?? {}))
      return route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN', message: '字段编辑权已撤销' } } });
    if (write.ifMatch !== String(current.revision)) return route.fulfill({ status: 409, json: conflict });
    const { effectiveDate, probationResult, fields } = write.body as Partial<Business>;
    const changed = !!probationResult && !sameCode(probationResult, current.probationResult);
    if (changed && !server.results.some((item) => item.enabled && sameCode(item.code, probationResult)))
      return route.fulfill({
        status: 400,
        json: {
          error: {
            code: 'VALIDATION_FAILED',
            message: '试用结果已停用',
            details: { reason: 'PROBATION_RESULT_DISABLED' },
          },
        },
      });
    server.business = {
      ...current,
      ...(effectiveDate ? { effectiveDate } : {}),
      ...(changed ? { probationResult, probationResultName: resultName(server, probationResult) } : {}),
      ...(fields ? { fields: { ...current.fields, ...fields } } : {}),
      revision: current.revision + 1,
    };
    return route.fulfill({ json: business(server) });
  });
}

type Item = { employeeId: string; revision: number };
const failure = (employeeId: string, error: Record<string, unknown>) => ({
  employeeId,
  status: 'failed',
  businessId: null,
  effectiveDate: null,
  businessStatus: null,
  error,
});
/** 同 regularization-drafts.ts clearRegularizationDraft：有暂存才清，revision + 1。 */
function clearTemporary(server: Server) {
  if (!server.temporary) return;
  server.temporary = undefined;
  server.temporaryRevision += 1;
}
function regularizeOne(server: Server, body: Record<string, unknown>, item: Item) {
  // context.ts requireRevision：details 带期望与实际 revision
  if (item.revision !== server.employeeRevision)
    return failure(employee, {
      code: 'REVISION_CONFLICT',
      message: '任职数据已变更，请刷新后显式重提',
      details: { expected: item.revision, actual: server.employeeRevision },
    });
  const effectiveDate = String(body.effectiveDate ?? '2026-11-01');
  server.business = {
    revision: 1,
    status: 'approved',
    mode: 'direct',
    effectiveDate,
    probationResult: String(body.probationResult),
    probationResultName: resultName(server, String(body.probationResult)),
  };
  server.employeeRevision += 1;
  // 直接转正与提交申请同一清暂存入口（regularization.ts createRegularizationBusiness，rf347_1 P3）
  clearTemporary(server);
  return {
    employeeId: employee,
    status: 'succeeded',
    businessId,
    effectiveDate,
    businessStatus: 'approved',
    error: null,
  };
}
// 同事没有预计试用结束日期：不填统一转正日期时这一人失败（regularization.ts regularizationDate）
const peerFailure = (item: Item) =>
  failure(item.employeeId, {
    code: 'VALIDATION_FAILED',
    message: '没有预计试用结束日期，请填写转正日期',
    details: { reason: 'PROBATION_END_DATE_MISSING' },
  });
async function routeWrites(page: Page, server: Server) {
  await page.route(`**/employment/employees/${employee}`, (route) =>
    route.fulfill({ json: { id: employee, ...person, revision: server.employeeRevision } }),
  );
  await page.route(`**/employment/employees/${employee}/probation*`, (route) => {
    if (route.request().method() !== 'PUT')
      return route.fulfill({
        json: { ...info(server), recordId, entryDate: '2026-08-01', records: [] },
      });
    const write = posted(route.request());
    server.writes.push(write);
    const { regularizationDate, ...probation } = write.body as Partial<Server['probation']> & {
      hasProbation: boolean;
      regularizationDate?: string;
    };
    server.probation = { startDate: null, months: null, expectedEndDate: null, ...probation };
    server.regularizationDate = regularizationDate ?? null;
    server.employeeRevision += 1;
    return route.fulfill({ json: info(server) });
  });
  await page.route('**/employment/regularizations', (route) => {
    const write = posted(route.request());
    server.writes.push(write);
    // 同 regularizeEmployees：逐人办理，某人失败只记在他的回执里，整单仍 200；回执按请求顺序
    const items = (write.body.items as Item[]).map((item) =>
      item.employeeId === employee ? regularizeOne(server, write.body, item) : peerFailure(item),
    );
    const succeeded = items.filter((item) => item.status === 'succeeded').length;
    return route.fulfill({ json: { total: items.length, succeeded, failed: items.length - succeeded, items } });
  });
  await page.route(`**/employment/employees/${employee}/businesses`, (route) => {
    const write = posted(route.request());
    server.writes.push(write);
    if (server.rejectProvince && 'placeRegionCode' in ((write.body.fields as Business['fields']) ?? {}))
      return route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN', message: '字段编辑权已撤销' } } });
    server.business = {
      revision: 1,
      status: 'draft',
      mode: 'application',
      effectiveDate: String(write.body.effectiveDate),
      probationResult: String(write.body.probationResult),
      probationResultName: resultName(server, String(write.body.probationResult)),
      fields: write.body.fields as Business['fields'],
    };
    server.employeeRevision += 1;
    return route.fulfill({ status: 201, json: business(server) });
  });
  await routeDrafts(page, server);
  await page.route(`**/employment/businesses/${businessId}/submit`, (route) => {
    const write = posted(route.request());
    server.writes.push(write);
    // transitions.ts submit：If-Match = 单据 revision，不符 409（rf347_2 P2-1 第二条路径）
    if (write.ifMatch !== String(server.business?.revision)) return route.fulfill({ status: 409, json: conflict });
    if (server.rejectSubmits) {
      server.rejectSubmits -= 1;
      // approval/matching.ts：同类型流程都不满足即 409 CONFLICT（APPROVAL_PROCESS_NOT_MATCHED），单据仍是草稿
      const error = {
        code: 'CONFLICT',
        message: '没有可用的转正流程',
        details: { reason: 'APPROVAL_PROCESS_NOT_MATCHED' },
      };
      return route.fulfill({ status: 409, json: { error } });
    }
    server.business = { ...server.business!, status: 'in_review', revision: server.business!.revision + 1 };
    // 提交成功即清掉该员工的暂存（transitions.ts submit）
    clearTemporary(server);
    return route.fulfill({ json: business(server) });
  });
  // transitions.ts：发起人撤回审批中的申请，单据回到草稿（DEC-103 同单重提）
  await page.route(`**/employment/businesses/${businessId}/withdraw`, (route) => {
    server.writes.push(posted(route.request()));
    server.business = { ...server.business!, status: 'draft', revision: server.business!.revision + 1 };
    return route.fulfill({ json: business(server) });
  });
}

const labels: Record<string, string> = {
  expiring: '即将试用到期',
  assessing: '考核中',
  in_review: '转正审批中',
  all: '全部试用员工',
  regularized: '已转正',
};
/** 切到某视图并等该视图的列表返回（切换后再点，确保点到的是本视图的行）。 */
export async function switchView(page: Page, view: string) {
  const button = page.getByRole('button', { name: labels[view], exact: true });
  if ((await button.getAttribute('aria-pressed')) === 'true') return;
  const loaded = page.waitForResponse((response) => response.url().includes(`view=${view}`));
  await button.click();
  await loaded;
}
export async function openDetail(page: Page) {
  await page
    .locator('.probation-table tr.ant-table-row')
    .first()
    .getByRole('button', { name: '查看详情', exact: true })
    .click();
  await page.getByRole('heading', { name: person.name, exact: true }).waitFor();
}
