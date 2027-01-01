/**
 * 组织调整申请路由的现状声明（F-039；R2-T08 §9.3 路由 1～15、28，BE-10b1 头字段与调整范围，BE-10b2 组织明细与基线，
 * BE-10c 提交 / 撤回，BE-10d 读取，BE-10e 导出）。对象 OrganizationApproval：
 * 主体组织按 OrganizationApproval 范围，调整范围所选组织逐个按组织对象范围（`authorizeHead`，§6.3）；范围外与不存在同为 404。
 * 写入口经 runCommand（同键同内容重放），守卫 before 在命令事务内（首次与重放都经过）跑 `authorizeHead`，改头 / 作废先锁行读现值，
 * 现值与改后值两侧都判；replayed 再按当前权限复核结果的主体组织与调整范围（与现值同口径，F-339 ①）。
 *
 * 与附录 A 的差异 / 本片取舍：
 * 1. 提交（10）：编辑按钮 EditAdjustOrgDetailBtn@detail + 主体组织与调整范围（`authorizeOwnerAction`），全部明细涉及的组织
 *    按新建口径逐个在组织范围（before = null，守卫 orgAdjustment.item）；非暂存行基线过期 409、整单校验不过 400（信封按查看权裁剪），通过后交审批
 *    引擎（前提 orgAdjustment.submitGate）。撤回（11）没有按钮（`authorizeWithdraw`），主体组织与调整范围同路由 1，申请人本人、状态 1 在锁内判
 *    （前提 orgAdjustment.reviewingStatus）。两者都不执行、不写执行队列。
 * 2. POST /adjustments：路由层 requireNew（If-Match 须为 0）。
 * 3. POST /:id/check：只读校验，不进台账、不写数据；结果为校验信封（valid / errors / warnings），看不到
 *    `orgItems.targetOrgId` 时隐去明细问题里的组织 ID。
 *    现值的调整范围逐个按组织范围复核（authorizeOrgResult），登记为结果复核 orgAdjustment.rangeOrgs。
 * 4. 申请人、状态（0 / 6 可改）与 revision 在命令内锁行后判定（service.editable），登记为 preconditions。
 * 5. 组织明细（4～6、8～9）：数据操作为主对象 update，字段按主对象 `orgItems.*`；按钮由入口决定（路由 4：编辑器入口挂
 *    主对象 app_page、明细列表入口挂明细对象 list，九选一），改 / 刷新单行为明细对象 EditOrgApprovalDetail@list_row，
 *    删行为 DelteOrgApprovalDetail@list_row，整单刷新为主对象编辑按钮。命令守卫 before 锁申请单后经 `authorizeItem`
 *    再判同一按钮、主体组织与行涉及的组织（请求里的与库里现有行及其连带行的；停用连带下级在写服务内逐个判），
 *    范围外与不存在同为 404；replayed 按当前组织范围复核结果行涉及的组织。响应按 `orgItems.*` 查看权裁剪。
 * 6. 读取（BE-10d，路由 12～15）：列表为主对象 view + 主体组织列表范围（谓词 orgAdjustment.subjectScope）；详情 / 明细 /
 *    预览为 any（主对象 view + 守卫 orgAdjustment.disclosure，或关系 orgAdjustment.approvalCanOpen），都不是 → 404。
 *    路由 28 架构图导出（BE-10e）与预览同一声明（DEC-650①：能看详情即能导出，不注册按钮）。
 *    §4.5 写“无查看权或范围外 → 404”，列表无对象查看权按 objectContext 现行口径 403（偏离记结果文件）。
 * 本文件新起的登记名：守卫 orgAdjustment.head（authorizeHead / authorizeHeadAction）、orgAdjustment.headReplay
 * （replayed 复核）、校验复核 orgAdjustment.rangeOrgs、形状 orgAdjustment.adjustment、
 * 前提 orgAdjustment.lock / assertRevision / applicant / editableStatus / orgsActive；BE-10b2 起：守卫 orgAdjustment.item
 * （authorizeItem）、orgAdjustment.itemReplay（replayed 复核）、形状 orgAdjustment.items、前提 orgAdjustment.itemLimits
 * （上限 / 范围 / 叠树 / 引用，写服务内判定）。
 */
import { ORG_ADJUSTMENT_DETAIL_OBJECT_CODE, ORG_ADJUSTMENT_OBJECT_CODE, ORG_ITEM_ENTRY_BUTTONS } from '@italent/domain';
import { defineTable, type FieldsFrom, type RoutePolicy } from '../../route-policy/index.js';
import {
  all,
  any,
  BAD_REQUEST,
  button,
  buttonOnly,
  FORBIDDEN,
  guardScope,
  listScope,
  noButton,
  noFields,
  none,
  NOT_FOUND,
  object,
  projector,
  relation,
  shape,
  write,
} from '../../route-policy/presets.js';

const BASE = '/api/tenant/org-adjustment/adjustments';
const OBJECT = ORG_ADJUSTMENT_OBJECT_CODE;
/** `uuidParam` 路径 id 非法 → 400 VALIDATION_FAILED。 */
const byId = { invalidId: BAD_REQUEST };
const adjustmentShape = shape('orgAdjustment.adjustment');
/** `authorizeHead`：主体组织不在 OrganizationApproval 范围 → 404「组织调整申请不存在」；范围组织不在组织范围 → 404。 */
const headScope = guardScope('orgAdjustment.head', NOT_FOUND);
const CREATE = ['orgAdjustment.orgsActive'];
const EDIT = [
  'orgAdjustment.lock',
  'orgAdjustment.assertRevision',
  'orgAdjustment.applicant',
  'orgAdjustment.editableStatus',
];
const headWrite = (fields: FieldsFrom, preconditions: readonly string[]) =>
  write(fields, 'orgAdjustment.head', 'orgAdjustment.headReplay', { ledger: 'single', preconditions });

const DETAIL = ORG_ADJUSTMENT_DETAIL_OBJECT_CODE;
const ITEMS = `${BASE}/:id/org-items`;
const itemsShape = shape('orgAdjustment.items');
/** 换负责人生成调动行（BE-11c2-a）走人工调动同一条授权链：来源员工范围与联动写权。 */
const GENERATED_GUARDS = ['transfer.source', 'employment.linkage'] as const;
/** `authorizeItem`：主体组织不在 OrganizationApproval 范围 → 404「组织调整申请不存在」；行涉及的组织不在组织范围 → 404。 */
const itemScope = guardScope('orgAdjustment.item', NOT_FOUND);
const ITEM_EDIT = [...EDIT, 'orgAdjustment.itemLimits'];
const itemWrite = (fields: FieldsFrom) =>
  write(fields, 'orgAdjustment.item', 'orgAdjustment.itemReplay', { ledger: 'single', preconditions: ITEM_EDIT });
/** 明细写入口：主对象 update（按钮另由 `buttons` 声明）AND 按钮；字段 / 范围 / 写都挂在主对象节点上。 */
const itemRoute = (buttons: RoutePolicy, fields: FieldsFrom, guards: readonly string[] = []) =>
  all(
    [
      object({
        object: OBJECT,
        operation: 'update',
        button: noButton('按钮由入口 / 行操作决定，在 buttonOnly 分支'),
        scope: itemScope,
        ...(guards.length ? { guards } : {}),
        fields: itemsShape,
      }),
      buttons,
    ],
    itemsShape,
    { write: itemWrite(fields), ...byId },
  );

/**
 * 调动明细写路由（BE-11c-b，路由 16～18）：主对象 update + 按钮 EditAdjustOrgDetailBtn@detail（§9.3），字段按
 * `transferItems.*`（含合同外部字段容器与逐行编码）；守卫 `orgAdjustment.item`（authorizeItem）在命令事务内（首次与重放都经过）
 * 判主体组织范围、来源员工与目标部门范围、联动授权（不登记 `transfer.direct`，理由同提交路由）；上限 / 范围 / 基线 / 同日入职等在写服务内判（前提 transferLimits）。
 */
const transferShape = shape('orgAdjustment.transferItems');
const transferScope = guardScope('orgAdjustment.item', NOT_FOUND);
const POSITIONS = `${BASE}/:id/position-items`;
const positionRoute = (fields: FieldsFrom) =>
  object({
    object: OBJECT,
    operation: 'update',
    button: button('EditAdjustOrgDetailBtn', 'detail'),
    scope: guardScope('orgAdjustment.item', NOT_FOUND),
    fields: shape('orgAdjustment.positionItems'),
    write: write(fields, 'orgAdjustment.positionItem', 'orgAdjustment.positionItemReplay', {
      ledger: 'single',
      preconditions: EDIT,
    }),
    ...byId,
  });
const ESTABLISHMENTS = `${BASE}/:id/establishment-items`;
const establishmentShape = shape('orgAdjustment.establishmentItems');
/** 编制明细写路由（BE-11e，路由 25～27）：主对象 update + 明细行按钮（detail 对象 list_row）；编制对象写权与组织范围由守卫判。 */
const establishmentRoute = (rowButton: string, fields: FieldsFrom) =>
  all(
    [
      object({
        object: OBJECT,
        operation: 'update',
        button: noButton('按钮由行操作决定，在 buttonOnly 分支'),
        scope: guardScope('orgAdjustment.item', NOT_FOUND),
        fields: establishmentShape,
      }),
      buttonOnly(DETAIL, button(rowButton, 'list_row'), FORBIDDEN),
    ],
    establishmentShape,
    {
      write: write(fields, 'orgAdjustment.establishmentItem', 'orgAdjustment.establishmentItemReplay', {
        ledger: 'single',
        preconditions: EDIT,
      }),
      ...byId,
    },
  );
const TRANSFERS = `${BASE}/:id/transfer-items`;
const transferRoute = (fields: FieldsFrom) =>
  object({
    object: OBJECT,
    operation: 'update',
    button: button('EditAdjustOrgDetailBtn', 'detail'),
    scope: transferScope,
    guards: ['transfer.source', 'employment.linkage'],
    fields: transferShape,
    write: write(fields, 'orgAdjustment.transferItem', 'orgAdjustment.transferItemReplay', {
      ledger: 'single',
      preconditions: [...EDIT, 'orgAdjustment.transferLimits'],
    }),
    ...byId,
  });

// ---- 读取（BE-10d，路由 12～15）----------------------------------------------------------------------------------
/** 读接口投影：头列按 OrganizationApproval 字段查看权，明细按 `orgItems.*`，派生列跟随源字段（§4.5）。 */
const readView = projector('orgAdjustment.readView', 'orgAdjustment.read');
/**
 * 详情 / 明细 / 预览共用 `orgAdjustmentDisclosure`：HR（主对象 view + 主体组织在 OrganizationApproval 范围），或可打开
 * 最新审批实例（assertCanOpen：发起人 / 审批人 / 抄送人 / 范围内流程管理员）；都不是 → 404，文案与不存在相同。
 */
const reader = any(
  [
    object({
      object: OBJECT,
      operation: 'view',
      button: noButton('读接口按对象查看权，不设按钮'),
      scope: guardScope('orgAdjustment.disclosure', NOT_FOUND),
      fields: readView,
    }),
    relation({
      relation: 'orgAdjustment.approvalCanOpen',
      target: { param: 'id' },
      denied: NOT_FOUND,
      fields: readView,
    }),
  ],
  byId,
);

export const ORG_ADJUSTMENT_POLICIES = defineTable('org-adjustment', {
  // 路由 12：主对象 view（无权 403）；主体组织范围在 SQL 里先过滤再分页，没有范围为空
  [`GET ${BASE}`]: object({
    object: OBJECT,
    operation: 'view',
    button: noButton('列表按对象查看权，不设按钮'),
    scope: listScope('orgAdjustment.subjectScope'),
    fields: readView,
  }),
  [`GET ${BASE}/:id`]: reader,
  // 路由 14：section 只认 org，其它 404
  [`GET ${BASE}/:id/items/:section`]: reader,
  [`GET ${BASE}/:id/preview`]: reader,
  [`GET ${BASE}/:id/preview/export`]: reader,
  [`POST ${BASE}`]: object({
    object: OBJECT,
    operation: 'create',
    button: button('AddAdjustOrgApprovalBtn', 'list'),
    scope: headScope,
    fields: adjustmentShape,
    write: headWrite('body', CREATE),
  }),
  [`PATCH ${BASE}/:id`]: object({
    object: OBJECT,
    operation: 'update',
    button: button('EditAdjustOrgDetailBtn', 'detail'),
    scope: headScope,
    fields: adjustmentShape,
    write: headWrite('body', [...EDIT, 'orgAdjustment.orgsActive']),
    ...byId,
  }),
  // 作废：0 / 6 → 5，不物理删除；按钮 OrganizationApprovalDelete@list_row，空请求体
  [`POST ${BASE}/:id/void`]: object({
    object: OBJECT,
    operation: 'update',
    button: button('OrganizationApprovalDelete', 'list_row'),
    scope: headScope,
    fields: adjustmentShape,
    write: headWrite(none('作废无请求体，不提取字段'), EDIT),
    ...byId,
  }),
  // 只读校验：编辑按钮 + 主体组织 / 范围组织都在范围；信封不裁剪、不进台账
  [`POST ${BASE}/:id/check`]: object({
    object: OBJECT,
    operation: 'update',
    button: button('EditAdjustOrgDetailBtn', 'detail'),
    scope: headScope,
    // 职责转交内容判断里的联动复核（DEC-178）不带操作人任职范围，只核下属属于本租户，对范围恒放行（F-804）
    guards: ['employment.linkage'],
    fields: noFields('校验结果信封（valid / errors / warnings），不是对象字段'),
    write: write(none('只读校验，空请求体'), none('只读校验，不进台账'), 'orgAdjustment.rangeOrgs'),
    ...byId,
  }),
  // 路由 10：提交；审批引擎拒绝（无流程 / 首节点为空）时整笔回滚
  [`POST ${BASE}/:id/submit`]: object({
    object: OBJECT,
    operation: 'update',
    button: button('EditAdjustOrgDetailBtn', 'detail'),
    scope: headScope,
    // 全部明细涉及的组织按新建口径逐个在组织范围（orgScopeAuthorizer，§6.3）
    // 调动行逐行再走保存链：来源员工范围（transfer.source）同人工调动；不登记 transfer.direct：组织调整是审批后由受信执行
    // 端口落地（§8.3），保存链不消费“直接调动”开关（requireDirectTransfer / allowedActions），真实授权是下面的写权与联动授权
    guards: ['orgAdjustment.item', 'transfer.source', 'employment.linkage'],
    fields: adjustmentShape,
    // 提交无请求体；字段取库里明细行实际有值的 orgItems.*，经 authorizeItemFieldWrites 复核写权（F-428）
    write: headWrite({ guard: 'orgAdjustment.item' }, [...EDIT, 'orgAdjustment.submitGate']),
    ...byId,
  }),
  // 路由 11：撤回；没有按钮，只限申请人本人
  [`POST ${BASE}/:id/withdraw`]: object({
    object: OBJECT,
    operation: 'update',
    button: noButton('撤回没有按钮（§6.3 路由 11）'),
    scope: headScope,
    fields: adjustmentShape,
    write: headWrite(none('撤回无请求体，不提取字段'), [
      'orgAdjustment.lock',
      'orgAdjustment.assertRevision',
      'orgAdjustment.applicant',
      'orgAdjustment.reviewingStatus',
    ]),
    ...byId,
  }),
  // 路由 4：入口九选一决定调整类型与按钮；入口与类型不符 400（在按钮之前）
  [`POST ${ITEMS}`]: itemRoute(
    any(
      Object.values(ORG_ITEM_ENTRY_BUTTONS).map((entry) =>
        buttonOnly(entry.objectCode, button(entry.code, entry.level), FORBIDDEN),
      ),
    ),
    'body',
    GENERATED_GUARDS,
  ),
  [`PATCH ${ITEMS}/:itemId`]: itemRoute(
    buttonOnly(DETAIL, button('EditOrgApprovalDetail', 'list_row'), FORBIDDEN),
    'body',
    GENERATED_GUARDS,
  ),
  // 删行：连带行随发起行删；被引用 / 连带行本身 409。换负责人生成行（11c2-a）随组织行删，
  // 按调动行删除口径（gate.remove）判写权；字段写权由守卫 orgAdjustment.item 判
  [`DELETE ${ITEMS}/:itemId`]: itemRoute(
    buttonOnly(DETAIL, button('DelteOrgApprovalDetail', 'list_row'), FORBIDDEN),
    { guard: 'orgAdjustment.item' },
    GENERATED_GUARDS,
  ),
  // 路由 16～18：调动明细新增 / 修改 / 删除
  [`POST ${TRANSFERS}`]: transferRoute('body'),
  [`PATCH ${TRANSFERS}/:itemId`]: transferRoute('body'),
  // 删行无请求体，但命令内仍按旧联动判合同 / 职责转交等写权（gate.remove），字段写权由守卫 orgAdjustment.item 判
  [`DELETE ${TRANSFERS}/:itemId`]: transferRoute({ guard: 'orgAdjustment.item' }),
  [`POST ${POSITIONS}`]: positionRoute('body'),
  [`PATCH ${POSITIONS}/:itemId`]: positionRoute('body'),
  [`DELETE ${POSITIONS}/:itemId`]: positionRoute({ guard: 'orgAdjustment.item' }),
  [`POST ${ESTABLISHMENTS}`]: establishmentRoute('AddOrgEstApprovalOfOrgApprovalDetail', 'body'),
  [`PATCH ${ESTABLISHMENTS}/:itemId`]: establishmentRoute('EditOrgEstApprovalOfOrgApprovalDetail', 'body'),
  [`DELETE ${ESTABLISHMENTS}/:itemId`]: establishmentRoute('DelOrgEstApprovalOfOrgApprovalDetail', {
    guard: 'orgAdjustment.item',
  }),
  // 路由 8：单行刷新基线；section = org 按组织行，= transfer 按调动行（隐藏 / 不存在同一 404，再按当前权限重判）
  // 无请求体；调动行重判经保存链复核任职 / 联动写权，字段写权由守卫 orgAdjustment.item 判
  // 按钮按 section 分两条链（第 3 轮 P2-4，与路由 4 的入口九选一同形，用 any 逐支登记证据）：
  // section = org 为明细对象 EditOrgApprovalDetail@list_row；section = transfer 为主对象 EditAdjustOrgDetailBtn@detail
  [`POST ${BASE}/:id/items/:section/:itemId/rebase`]: itemRoute(
    any([
      buttonOnly(DETAIL, button('EditOrgApprovalDetail', 'list_row'), FORBIDDEN),
      // 调动行重判经保存链：来源员工范围同人工调动（transfer.source）、联动写权（employment.linkage）只挂调动备选，
      // 组织分支只走明细按钮与组织行授权（第 5 轮 P2-3：守卫不挂两分支共用的对象节点）
      buttonOnly(OBJECT, button('EditAdjustOrgDetailBtn', 'detail'), FORBIDDEN, {
        guards: ['transfer.source', 'employment.linkage'],
      }),
    ]),
    { guard: 'orgAdjustment.item' },
  ),
  // 路由 9：整单刷新基线；按钮同改头
  [`POST ${BASE}/:id/rebase`]: object({
    object: OBJECT,
    operation: 'update',
    button: button('EditAdjustOrgDetailBtn', 'detail'),
    scope: itemScope,
    guards: ['transfer.source', 'employment.linkage'],
    fields: itemsShape,
    // 无请求体；调动行按当前权限重判（保存链的任职 / 联动写权），字段写权由守卫 orgAdjustment.item 判
    write: itemWrite({ guard: 'orgAdjustment.item' }),
    ...byId,
  }),
});

// §9.3 路由 22～24：片 5 开放入口时再并入正式表，当前只由测试应用显式装配。
const PART_TIMES = `${BASE}/:id/part-time-items`;
const partTimeRoute = (fields: FieldsFrom) =>
  object({
    object: OBJECT,
    operation: 'update',
    button: button('EditAdjustOrgDetailBtn', 'detail'),
    scope: itemScope,
    fields: shape('orgAdjustment.partTimeItems'),
    write: write(fields, 'orgAdjustment.partTimeItem', 'orgAdjustment.partTimeItemReplay', {
      ledger: 'single',
      preconditions: ITEM_EDIT,
    }),
    ...byId,
  });

export const ORG_ADJUSTMENT_PART_TIME_POLICIES = defineTable('org-adjustment', {
  [`POST ${PART_TIMES}`]: partTimeRoute('body'),
  [`PATCH ${PART_TIMES}/:itemId`]: partTimeRoute('body'),
  [`DELETE ${PART_TIMES}/:itemId`]: partTimeRoute({ guard: 'orgAdjustment.partTimeItem' }),
});
