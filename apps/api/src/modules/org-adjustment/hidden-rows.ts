/**
 * 组织对象范围外的明细行（读接口“隐藏行”的同一判定）：整单校验信封要把这些行的问题折叠掉（F-339 ②）。
 * 判定本身在 disclosure.ts 的 `visibleItems`（目标 / 新上级 / 转移目标逐个在组织范围，引用的行也须可见），这里只取它的补集。
 */
import type { ItemWorld } from './item-tree.js';
import { loadAdjustment } from './service.js';
import { establishmentOrganizations, loadEstablishments } from './establishment-items.js';
import { establishmentSectionShown, visibleEstablishments } from './establishment-read.js';
import { loadPartTimes, type PartTimeItem } from './part-time-items.js';
import { partTimeSectionShown, visiblePartTimes } from './part-time-read.js';
import { loadPositions, positionOrganizations } from './position-items.js';
import { positionSectionShown, visiblePositions } from './position-read.js';
import { isUuid, type Tx } from '@italent/db';
import { MODULE_OBJECTS, ORG_ADJUSTMENT_OBJECT_CODE } from '@italent/domain';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import {
  authorizeInTransaction,
  getModuleViewableFieldsInTransaction,
  resolveModuleScopeInTransaction,
  type ModuleScope,
} from '../permission/module-access.js';
import { AppError } from '../../errors.js';
import { foreignVisibility } from '../approval/foreign-fields.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
import { visibleEmploymentRecords } from '../employment/visibility.js';
import {
  loadOrgCreators,
  orgAdjustmentDisclosure,
  orgInScope,
  orgSectionDisclosed,
  visibleItems,
  type Disclosure,
} from './disclosure.js';
import { hiddenLinkageKey, linkageFields } from './envelope.js';
import { loadItems, type OrgItem } from './items-store.js';
import { establishmentReadable } from './later-versions.js';
import { transferSectionDisclosed, visibleContractCodes, visibleTransfers } from './transfer-read.js';
import { loadTransfers, type TransferItem } from './transfer-items-store.js';
import { contractEntries } from './transfer-snapshot.js';

export const ROW_NOT_FOUND = '组织调整明细不存在';

/**
 * 按明细 ID 取行时，隐藏行（含其连带行中有隐藏的）与不存在的行同一 404（F-343 ①）。
 * 放在写服务取行的位置（`editable` 之后），与行不存在时的先后一致，旧 revision 也不会把两者区分开。
 */
export function assertRowReachable(items: readonly OrgItem[], itemId: string, hidden: ReadonlySet<string>): void {
  const touched = items.filter((item) => item.id === itemId || item.cascadedFromItemId === itemId);
  if (touched.some((item) => hidden.has(item.id))) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
}

type RowRef = { readonly itemId?: string } | { readonly orgId?: string } | null | undefined;

/**
 * 请求里按本单行引用的上级 / 转移组织 / 同级来源（`{itemId}`）：引用隐藏行与引用不存在的行同一 404，
 * 不能用虚拟引用探测范围外组织（F-343 ④）。
 */
export function assertRefsReachable(
  input: { readonly parent?: RowRef; readonly transferTo?: RowRef; readonly siblingOf?: RowRef },
  hidden: ReadonlySet<string>,
): void {
  for (const ref of [input.parent, input.transferTo, input.siblingOf]) {
    if (ref && 'itemId' in ref && ref.itemId && hidden.has(ref.itemId)) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
  }
}

type Deps = Pick<TenantRouteDeps, 'authorize' | 'clock'>;

// DEC-1607：锁单后共享同一事务、同一请求的任职范围。此处不判任职新增权。
const scopes = new WeakMap<Tx, { ctx: TenantContext; scope: Promise<ModuleScope> }>();
export function employmentScopeFor(tx: Tx, deps: Deps, ctx: TenantContext) {
  const cached = scopes.get(tx);
  if (cached?.ctx === ctx) return cached.scope;
  const scope = resolveModuleScopeInTransaction(deps, ctx, tx, EMPLOYMENT_OBJECT);
  scopes.set(tx, { ctx, scope });
  return scope;
}

export async function hiddenItemIds(
  tx: Tx,
  deps: Deps,
  ctx: TenantContext,
  adjustmentId: string,
): Promise<ReadonlySet<string>> {
  return hiddenAmong(tx, deps, ctx, await loadItems(tx, ctx.tenantId, adjustmentId));
}

/** 已取出的本单明细里，组织范围外的隐藏行 ID。 */
export async function hiddenAmong(
  tx: Tx,
  deps: Deps,
  ctx: TenantContext,
  items: readonly OrgItem[],
): Promise<ReadonlySet<string>> {
  const bound = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
  const orgScope = await resolveModuleScopeInTransaction(bound, ctx, tx, MODULE_OBJECTS.organization.code);
  const orgCreators = await loadOrgCreators(tx, ctx.tenantId, orgScope);
  const shown = new Set(visibleItems({ orgScope, orgCreators }, items).items.map((item) => item.id));
  return new Set(items.filter((item) => !shown.has(item.id)).map((item) => item.id));
}

/**
 * 本单调动行里本人看不到的行 ID（任职对象范围、目标部门组织范围、引用的新增组织行可见性，与读接口 `visibleTransfers` 同一判定）。
 * 写路径的冲突信封只能带本人看得见的调动行 ID，免得借“被引用”探测范围外员工的调动（P2-1）。
 */
export async function hiddenTransferIds(
  tx: Tx,
  deps: Deps,
  ctx: TenantContext,
  adjustmentId: string,
  hiddenOrg: ReadonlySet<string>,
  scope?: ModuleScope,
): Promise<ReadonlySet<string>> {
  const bound = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
  const orgScope = await resolveModuleScopeInTransaction(bound, ctx, tx, MODULE_OBJECTS.organization.code);
  const orgCreators = await loadOrgCreators(tx, ctx.tenantId, orgScope);
  const employmentScope = scope ?? (await resolveModuleScopeInTransaction(bound, ctx, tx, EMPLOYMENT_OBJECT));
  const transfers = await loadTransfers(tx, ctx.tenantId, adjustmentId);
  const orgItems = await loadItems(tx, ctx.tenantId, adjustmentId);
  const visibleOrg = new Set(orgItems.filter((item) => !hiddenOrg.has(item.id)).map((item) => item.id));
  const { rows } = await visibleTransfers(
    tx,
    ctx.tenantId,
    { orgScope, orgCreators, employmentScope },
    { transfers },
    visibleOrg,
  );
  const shown = new Set(rows.map((row) => row.id));
  return new Set(transfers.filter((row) => !shown.has(row.id)).map((row) => row.id));
}

/** 调动分区对本人是否披露，与读接口同一判定：分区字段全被遮蔽时整区不披露，连行数也不能回显（第 5 轮 P2-02）。 */
export async function transferSectionShown(tx: Tx, deps: Deps, ctx: TenantContext): Promise<boolean> {
  const fields = await getModuleViewableFieldsInTransaction(deps, ctx, ORG_ADJUSTMENT_OBJECT_CODE, tx);
  return transferSectionDisclosed({ fields });
}

/**
 * 错误信封里调动行的隐藏集合 = 读接口看不到的行 ∪（调动分区字段全被遮蔽时的全部行）（第 3 轮 P2-2）。
 * 读接口在分区字段全遮蔽时整个分区不披露，信封也不能带任何调动行 ID。写路径的“行不可达”判定仍用 `hiddenTransferIds`。
 */
export async function hiddenTransferRows(
  tx: Tx,
  deps: Deps,
  ctx: TenantContext,
  adjustmentId: string,
  hiddenOrg: ReadonlySet<string>,
  scope?: ModuleScope,
): Promise<ReadonlySet<string>> {
  if (await transferSectionShown(tx, deps, ctx))
    return hiddenTransferIds(tx, deps, ctx, adjustmentId, hiddenOrg, scope);
  return new Set((await loadTransfers(tx, ctx.tenantId, adjustmentId)).map((row) => row.id));
}

/**
 * 信封折叠用：组织行隐藏集合 ∪ 调动行隐藏集合（两种行的 ID 互不相同，可并在一个集合里）。
 * 组织分区字段全被遮蔽时整区折叠（与读接口同一规则，第 5 轮同根因）；调动行的引用可见性仍只看组织范围（`org`），
 * 不随组织分区是否披露变化（detail.ts）。
 */
async function hiddenPositions(
  tx: Tx,
  ctx: TenantContext,
  view: { id: string; effectiveDate: string },
  disclosure: Pick<Disclosure, 'fields' | 'orgScope' | 'orgCreators'>,
  candidate?: ItemWorld,
) {
  const positions = candidate?.positions ?? (await loadPositions(tx, ctx.tenantId, view.id));
  const items = candidate?.items ?? (await loadItems(tx, ctx.tenantId, view.id));
  const positionOrgs = Object.fromEntries(
    await Promise.all(
      positions.map(async (row) => [row.id, await positionOrganizations(tx, row, view.effectiveDate, items)] as const),
    ),
  );
  const visible = new Set(
    positionSectionShown(disclosure)
      ? visiblePositions({ positions, items, positionOrgs }, disclosure).map((row) => row.id)
      : [],
  );
  const hidden = positions.filter((row) => !visible.has(row.id)).map((row) => row.id);
  return { hidden, visible, items, positions, positionOrgs };
}

/**
 * 编制行除组织范围外还要过编制读授权：编制问题（基线变化、负数等）源自编制对象现状，读不到的不能借整单校验探测（DEC-1149 ⑦）。
 * `detail` = 只按申请单明细可见性判（删组织行时的免写权级联例外，P2-5）：申请详情里看得见的引用照样拦，不因底层编制读权被撤就当隐藏。
 */
async function hiddenEstablishments(
  tx: Tx,
  deps: Deps,
  ctx: TenantContext,
  view: { id: string },
  disclosure: Pick<Disclosure, 'fields' | 'orgScope' | 'orgCreators'>,
  detail: boolean,
) {
  const establishments = await loadEstablishments(tx, ctx.tenantId, view.id);
  const items = await loadItems(tx, ctx.tenantId, view.id);
  const establishmentOrgs = Object.fromEntries(
    await Promise.all(establishments.map(async (e) => [e.id, await establishmentOrganizations(tx, e, items)] as const)),
  );
  const orgIds = Object.values(establishmentOrgs).flat();
  const readable = detail ? new Set(orgIds) : await establishmentReadable(tx, deps, ctx)(orgIds);
  const visible = new Set(
    establishmentSectionShown(disclosure.fields)
      ? visibleEstablishments({ establishments, items, establishmentOrgs }, disclosure)
          .filter((row) => establishmentOrgs[row.id]!.every((orgId) => readable.has(orgId)))
          .map((row) => row.id)
      : [],
  );
  return establishments.filter((row) => !visible.has(row.id)).map((row) => row.id);
}

async function hiddenPartTimes(
  tx: Tx,
  ctx: TenantContext,
  view: { id: string; effectiveDate: string },
  disclosure: Pick<Disclosure, 'fields' | 'orgScope' | 'orgCreators'> & Partial<Pick<Disclosure, 'employmentScope'>>,
  deps: Deps,
  positions: Pick<Awaited<ReturnType<typeof hiddenPositions>>, 'items' | 'visible'>,
  rows?: PartTimeItem[],
) {
  const partTimes = rows ?? (await loadPartTimes(tx, ctx.tenantId, view.id));
  if (!partTimes.length || !partTimeSectionShown(disclosure.fields)) return partTimes.map((row) => row.id);
  const employmentScope =
    disclosure.employmentScope === undefined
      ? await resolveModuleScopeInTransaction(deps, ctx, tx, EMPLOYMENT_OBJECT)
      : disclosure.employmentScope;
  const source = { partTimes, items: positions.items };
  const viewer = { ...disclosure, employmentScope };
  const shown = await visiblePartTimes(tx, ctx.tenantId, viewer, source, view.effectiveDate, positions.visible);
  const ids = new Set(shown.map((row) => row.id));
  return partTimes.filter((row) => !ids.has(row.id)).map((row) => row.id);
}

interface Reference {
  id: string;
  anchors: string[];
  count: number;
}

export interface PartTimeRefs {
  rowId: string;
  department: Reference | null;
  position: Reference | null;
}

function matches(ref: Reference | null, id: string | null) {
  if (id === null) return ref === null;
  return (
    ref?.id === id &&
    Array.isArray(ref.anchors) &&
    ref.anchors.length > 0 &&
    ref.anchors.length === ref.count &&
    ref.anchors.every((org) => typeof org === 'string' && isUuid(org))
  );
}

export function completeRefs(row: PartTimeItem, refs: PartTimeRefs) {
  return (
    refs?.rowId === row.id &&
    matches(refs.department, row.departmentItemId) &&
    matches(refs.position, row.positionItemId)
  );
}

// DEC-1566：复用本次可见性判定读到的版本。组织行沿 visibleItems 的引用关系取全，不能另查一次正式职位。
function captureRefs(rows: PartTimeItem[], source: Awaited<ReturnType<typeof hiddenPositions>>) {
  const items = new Map(source.items.map((item) => [item.id, item]));
  const positions = new Map(source.positions.map((item) => [item.id, item]));
  function reference(id: string, orgItemId: string | null, anchors: string[]) {
    const pending = new Set([orgItemId]);
    for (const ref of pending) {
      const item = ref && items.get(ref);
      if (!item) continue;
      for (const org of [item.targetOrgId, item.parentOrgId, item.transferToOrgId]) {
        if (org && !anchors.includes(org)) anchors.push(org);
      }
      pending.add(item.parentItemId).add(item.transferToItemId).add(item.cascadedFromItemId);
    }
    return { id, anchors, count: anchors.length };
  }
  const refs = new Map<string, PartTimeRefs>();
  for (const { id, departmentItemId: dept, positionItemId: pos } of rows) {
    refs.set(id, {
      rowId: id,
      department: dept ? reference(dept, dept, []) : null,
      position: pos ? reference(pos, positions.get(pos)!.orgItemId, [...source.positionOrgs[pos]!]) : null,
    });
  }
  return refs;
}

// 回执可能对应已删行，按首次内容和当前权限走与读接口相同的可见性判定。
export async function assertPartTimesVisible(
  tx: Tx,
  deps: Deps,
  ctx: TenantContext,
  view: { id: string; effectiveDate: string },
  rows: PartTimeItem[],
  orgSection: 'required' | 'scopeOnly',
  candidate?: ItemWorld,
  saved?: PartTimeRefs[],
) {
  if (!rows.length) return { scope: undefined, refs: new Map<string, PartTimeRefs>() };
  const fields = await getModuleViewableFieldsInTransaction(deps, ctx, ORG_ADJUSTMENT_OBJECT_CODE, tx);
  const orgScope = await resolveModuleScopeInTransaction(deps, ctx, tx, MODULE_OBJECTS.organization.code);
  const orgCreators = await loadOrgCreators(tx, ctx.tenantId, orgScope);
  const employmentScope = await resolveModuleScopeInTransaction(deps, ctx, tx, EMPLOYMENT_OBJECT);
  const viewer = { fields, orgScope, orgCreators, employmentScope };
  if (orgSection === 'required' && !orgSectionDisclosed(viewer) && rows.some((row) => row.departmentItemId))
    throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
  if (saved) {
    for (const { department, position } of saved) {
      if (position && !positionSectionShown(viewer)) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
      for (const ref of [department, position]) {
        if (ref?.anchors.some((id) => !orgInScope(viewer, id))) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
      }
    }
    // 本单引用已按首次锚点复核。员工、直选部门、原兼职等仍走原来的可见性判定。
    const direct = rows.map((row) => ({ ...row, departmentItemId: null, positionItemId: null }));
    const empty = { items: [], visible: new Set<string>() };
    if ((await hiddenPartTimes(tx, ctx, view, viewer, deps, empty, direct)).length)
      throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
    return { scope: employmentScope, refs: new Map(saved.map((ref) => [ref.rowId, ref])) };
  }
  const positions = await hiddenPositions(tx, ctx, view, viewer, candidate);
  if ((await hiddenPartTimes(tx, ctx, view, viewer, deps, positions, rows)).length)
    throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
  return { scope: employmentScope, refs: captureRefs(rows, positions) };
}

/** 目标合同对读者不可见的行（与读接口同一判定，一个合同字段都看不到）：合同内容问题只给通用提示（DEC-1631①）。 */
export async function hiddenContracts(
  tx: Tx,
  tenantId: string,
  viewer: Pick<Disclosure, 'fields' | 'foreign'>,
  rows: readonly TransferItem[],
) {
  const linked = rows.filter((row) => row.linkage?.contract);
  const visible = await visibleContractCodes(tx, tenantId, viewer, linked);
  return linked
    .filter((row) => !contractEntries(row).some((entry) => visible.has(entry.code)))
    .map((row) => hiddenLinkageKey(linkageFields.contract, row.id));
}

/** 职责转交里有读者看不到的下属的行：按下属本人判任职可见性（DEC-177），职责转交的问题只给通用提示（F-804）。 */
async function hiddenDuties(tx: Tx, deps: Deps, ctx: TenantContext, rows: readonly TransferItem[]) {
  const people = rows.flatMap((row) =>
    (row.linkage?.dutyTransfer?.subordinates ?? []).map(({ employeeId }) => ({ row, employeeId, departmentId: null })),
  );
  if (!people.length) return [];
  const visible = await visibleEmploymentRecords(tx, ctx.tenantId, await employmentScopeFor(tx, deps, ctx), people);
  return people
    .filter((_, index) => !visible[index])
    .map(({ row }) => hiddenLinkageKey(linkageFields.dutyTransfer, row.id));
}

/** `detail`：编制行只按申请单明细可见性判，不叠加编制读授权（删组织行的级联例外用，见 hiddenEstablishments）。 */
export async function hiddenEnvelopeIds(
  tx: Tx,
  deps: Deps,
  ctx: TenantContext,
  adjustmentId: string,
  detail = false,
): Promise<ReadonlySet<string>> {
  const org = await hiddenItemIds(tx, deps, ctx, adjustmentId);
  const fields = await getModuleViewableFieldsInTransaction(deps, ctx, ORG_ADJUSTMENT_OBJECT_CODE, tx);
  const orgRows = orgSectionDisclosed({ fields })
    ? org
    : new Set((await loadItems(tx, ctx.tenantId, adjustmentId)).map((item) => item.id));
  const view = await loadAdjustment(tx, ctx.tenantId, adjustmentId);
  const orgScope = await resolveModuleScopeInTransaction(deps, ctx, tx, MODULE_OBJECTS.organization.code);
  const orgCreators = await loadOrgCreators(tx, ctx.tenantId, orgScope);
  const employmentScope = detail ? await employmentScopeFor(tx, deps, ctx) : undefined;
  const viewer = { fields, orgScope, orgCreators, employmentScope };
  const positions = view ? await hiddenPositions(tx, ctx, view, viewer) : null;
  const establishments = view
    ? await hiddenEstablishments(tx, deps, ctx, view, { fields, orgScope, orgCreators }, detail)
    : [];
  const transfers = await loadTransfers(tx, ctx.tenantId, adjustmentId);
  return new Set([
    ...orgRows,
    ...(await hiddenTransferRows(tx, deps, ctx, adjustmentId, org, employmentScope)),
    ...(await hiddenContracts(tx, ctx.tenantId, { fields, foreign: foreignVisibility(deps, ctx, tx) }, transfers)),
    ...(await hiddenDuties(tx, deps, ctx, transfers)),
    ...(positions?.hidden ?? []),
    ...establishments,
    ...(view && positions ? await hiddenPartTimes(tx, ctx, view, viewer, deps, positions) : []),
  ]);
}

/** 审批人回调信封的披露视图：折叠行集合 + 错误字段裁剪用的可见字段集（与读接口同一份 `disclosure.fields`）。 */
export interface EnvelopeView {
  readonly hidden: ReadonlySet<string>;
  /** 可见字段编码；undefined = 不受字段权限约束（HR 路径）。读不到本单时为空集（fail-closed）。 */
  readonly fields: ReadonlySet<string> | undefined;
}

/**
 * 审批人回调（审批中编辑 / 同意兜底 / 重提）的信封披露（第 4 轮 P2-3、第 5 轮 P2-1 / P2-2）：与读接口同一份披露
 * （`orgAdjustmentDisclosure`：HR 对象查看权走范围裁剪，否则走审批人路径——节点表单 ∩ 字段查看权，不按范围裁剪）。
 * 审批人出口（`approverFirst`，第 8 轮 DEC-1010）有可打开的审批实例时直接走审批人路径：审批人另有 HR 查看权也按审批中心的
 * 节点字段 ∩ 对象字段权披露，不被 HR 字段集抢先；发起人出口不传，沿用 F-427 口径。
 * - 行折叠：引用可见性与读接口同口径（`visibleItems` 不随分区是否披露变化，detail.ts），再按分区各自折叠：
 *   分区没披露整区折叠，披露了按行可见性折叠；读不到本单（404）一律全折叠，fail-closed；
 * - 字段裁剪：错误里的组织 ID / 编码用同一份 `disclosure.fields` 裁剪，不再回落对象级查看权。
 */
export async function envelopeViewForViewer(
  tx: Tx,
  deps: Pick<TenantRouteDeps, 'authorize' | 'clock'>,
  ctx: TenantContext,
  adjustmentId: string,
  approverFirst = false,
): Promise<EnvelopeView> {
  const [items, transfers] = [
    await loadItems(tx, ctx.tenantId, adjustmentId),
    await loadTransfers(tx, ctx.tenantId, adjustmentId),
  ];
  const disclosure = await orgAdjustmentDisclosure(
    tx,
    deps as Parameters<typeof orgAdjustmentDisclosure>[1],
    ctx,
    adjustmentId,
    { approverFirst },
  ).catch((error: unknown) => {
    if (error instanceof AppError && error.code === 'NOT_FOUND') return null;
    throw error;
  });
  if (!disclosure) {
    const positions = await loadPositions(tx, ctx.tenantId, adjustmentId);
    const establishments = await loadEstablishments(tx, ctx.tenantId, adjustmentId);
    const partTimes = await loadPartTimes(tx, ctx.tenantId, adjustmentId);
    const all = [...items, ...transfers, ...positions, ...establishments, ...partTimes];
    return { hidden: new Set(all.map((row) => row.id)), fields: new Set() };
  }
  const visibleOrg = new Set(visibleItems(disclosure, items).items.map((item) => item.id));
  const shownOrg = orgSectionDisclosed(disclosure) ? visibleOrg : new Set<string>();
  const shownTransfer = new Set(
    transferSectionDisclosed(disclosure)
      ? (await visibleTransfers(tx, ctx.tenantId, disclosure, { transfers }, visibleOrg)).rows.map((row) => row.id)
      : [],
  );
  const hidden = [
    ...items.filter((item) => !shownOrg.has(item.id)),
    ...transfers.filter((row) => !shownTransfer.has(row.id)),
  ];
  const positions = await hiddenPositions(tx, ctx, disclosure.view, disclosure);
  const establishments = await hiddenEstablishments(tx, deps, ctx, disclosure.view, disclosure, false);
  const partTimes = await hiddenPartTimes(tx, ctx, disclosure.view, disclosure, deps, positions);
  const contracts = await hiddenContracts(tx, ctx.tenantId, disclosure, transfers);
  const duties = await hiddenDuties(tx, deps, ctx, transfers);
  const rows = [...hidden.map((row) => row.id), ...positions.hidden, ...establishments, ...partTimes];
  return {
    hidden: new Set([...rows, ...contracts, ...duties]),
    fields: disclosure.fields,
  };
}
