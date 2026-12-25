/**
 * 原语目录（现状必测基准的来源 (a)，F-039 PR-A §4.2 限定版）：闭包文本里出现哪些现有授权 / 过滤 / 裁剪 / 前提原语，
 * 就记为该路由对哪些权限维度敏感。目录是**评审过的人工清单**（函数名来自 §3.2 对照表与现有代码），不读声明。
 * - 多态枢纽（contracts routeContext、employment readContext、personnel access、org context …）不展开，按调用点实参匹配；
 * - `unless`：闭包里出现该片段时不算（如配置对象没有数据范围）；`writeOnly`：只对写方法有意义；
 * - `near`：在近闭包（处理函数 + 3 层调用）匹配，用于命令内前提、字段提取、范围、复核等贴近处理函数的维度，
 *   避免把业务深处共用函数里的判定算到每条路由头上；`modules`：只对这些模块的路由生效（同名函数跨模块）。
 * `name` 是写进基准的名字：守卫 / 前提用声明里要出现的名字（守卫点分名、前提为真实函数名），其他维度只记原语本身。
 */
import { TALENT_OBJECTS } from '@italent/domain';

export type Dimension =
  | 'admin'
  | 'object'
  | 'button'
  | 'scope'
  | 'scopePoint'
  | 'fieldsOut'
  | 'fieldsIn'
  | 'relation'
  | 'self'
  | 'own'
  | 'command'
  | 'postcheck'
  | 'precondition'
  | 'guard'
  | 'failureAudit'
  /** 本路由处理函数绑定的分支域（名字 = domains.ts 的域键）。 */
  | 'domain';

export interface Primitive {
  readonly dimension: Dimension;
  readonly name: string;
  readonly pattern: RegExp;
  readonly unless?: RegExp;
  readonly writeOnly?: boolean;
  readonly getOnly?: boolean;
  readonly near?: boolean;
  readonly modules?: readonly string[];
  /** 只对最终路径匹配的路由生效（同一处理函数注册到多条路径、按路径参数有无走不同分支时）。 */
  readonly paths?: RegExp;
}

const call = (fn: string) => new RegExp(`\\b${fn}\\s*\\(`);
const calls = (...fns: string[]) => new RegExp(`\\b(${fns.join('|')})\\s*\\(`);
const quoted = (text: string) => new RegExp(`['"\`]${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
/** personnel `access(c, deps, object, operation, payload, button?, …)`：按第 4 / 5 / 6 个实参判定。 */
const personnelAccess = (operations: string, withButton = false) =>
  new RegExp(
    `\\baccess\\(\\s*c,\\s*deps,\\s*[^,]+,\\s*'(${operations})'` + (withButton ? `,\\s*[^,]+,\\s*'[a-z-]+'` : ''),
  );
const CONFIG_OBJECTS = /ContractSettings|ContractRenewalRule|EmploymentSettings|EmploymentCustomField/;
/** transfer/routes.ts configurationContext：GET 查 object.view，写查 tenant.employment.configuration.write 别名。 */
const CONFIGURATION_TERNARY = /write \? 'tenant\.employment\.configuration\.write' : 'object\.view'/;
/** approval requireProcessButton(…, 'simulate' | 'simulateByObject') = requireProcessView。 */
const SIMULATE_BUTTON = /requireProcessButton\([^)]*'simulate/;

type Entry = readonly [string, RegExp, Partial<Omit<Primitive, 'dimension' | 'name' | 'pattern'>>?];
function dimension(dim: Dimension, entries: readonly Entry[]): Primitive[] {
  return entries.map(([name, pattern, extra]) => ({ dimension: dim, name, pattern, ...extra }));
}

const NEAR = { near: true } as const;
const WRITE = { writeOnly: true } as const;
const OBJECT_ACTION = 'object.* 动作';

export const PRIMITIVES: readonly Primitive[] = [
  ...dimension('admin', [
    ['adminGuard', /\b(guard|adminGuard|scopeAdminGuard|mouViewGuard)\(\s*c,/],
    ['admin.*', /action:\s*[`'"]admin\./],
    ['admin.* (变量)', /[`'"]admin\.\$\{/],
    ['readContext(admin.*)', /readContext\(\s*c,\s*deps,\s*'admin\./],
    ['org context(configuration)', /\bcontext\(\s*c,\s*deps,\s*'configuration'/],
    ['tenant.settings.*', quoted('tenant.settings.')],
    ['tenant.employment.configuration', quoted('tenant.employment.configuration'), WRITE],
    ['isProcessAdmin', call('isProcessAdmin')],
    // 仿真按钮 = 流程查看（管理员 或 对象查看），见 DISJUNCTIONS
    ['requireProcessButton', call('requireProcessButton'), { unless: SIMULATE_BUTTON }],
    ['auditContext', call('auditContext')],
  ]),
  ...dimension('object', [
    ['objectContext', call('objectContext')],
    // routeContext(write = true) 不查 object.view（字段权由 checkFields 逐项判定）
    ['routeContext', /\brouteContext\(\s*c,\s*deps\s*(?:,\s*[^,()]+)?\)/],
    ['readContext(object.*)', /readContext\(\s*c,\s*deps,\s*(?:'object\.|action)/],
    ['readPageContext', call('readPageContext')],
    ['personnel access', /\baccess\(\s*c,\s*deps/, { modules: ['personnel'] }],
    // 360 read() / write()：路由层 objectContext(need)（context.ts routeNeed）
    ['survey360 read/write(need)', /\b(read|write)(<[^>]*>)?\(\s*c,/, { modules: ['survey360'] }],
    ['idp part write', /\bwrite\(\s*'(templateModule|commonGoal)'/, { modules: ['idp'] }],
    [OBJECT_ACTION, /[`'"]object\.(view|create|update|delete)\b/, { unless: CONFIGURATION_TERNARY, near: true }],
    // 字段编辑权校验（requireObjectWrite）同时判定对象的新增 / 编辑开关
    ['requireObjectWrite（对象写操作权）', call('requireObjectWrite'), { near: true, writeOnly: true }],
    // 合同 checkFields(ctx, op, fields) 经 requireObjectWrite 同时判定对象的新增 / 编辑开关（contracts/context.ts）
    [
      'contracts checkFields（对象写操作权）',
      call('checkFields'),
      { near: true, writeOnly: true, modules: ['contracts'] },
    ],
    ['managerContext（readPageContext）', call('managerContext')],
    ['configurationContext(view)', CONFIGURATION_TERNARY, { getOnly: true }],
    ['org context(read|create|update|delete)', /\bcontext\(\s*c,\s*deps,\s*'(read|create|update|delete)'/],
  ]),
  ...dimension('button', [
    ['button()', /\bbutton\(\s*(c|deps|ctx|tx)\b/, NEAR],
    ['hasButton', call('hasButton')],
    ['object.button', quoted('object.button'), NEAR],
    ['buttonResource', call('buttonResource'), NEAR],
    ['requireTransferButton', calls('requireTransferButton', 'requireTransferSource'), NEAR],
    ['requireSelfServiceSubmit', call('requireSelfServiceSubmit')],
    ['personnel access(button)', personnelAccess('view|create|update|delete', true)],
    ['adminScope(buttons)', /adminScope\([^)]*\[/],
    ['commandButton', calls('commandButton', 'requireCommandButton')],
    // 任职写权枢纽带按钮实参：requireEmploymentWrite(ctx, op, payload, 'Employment.Edit' …)（employment/context.ts）
    [
      'requireEmploymentWrite(按钮)',
      /\brequireEmploymentWrite\(\s*\w+,\s*'(?:create|update|delete)',[^;]*?,\s*'(?!TenantBase\.)[A-Z]\w*\.[A-Z]\w*'\s*[,)]/,
      { near: true, modules: ['employment'] },
    ],
    // 360 need：显式按钮，或 create / update / delete 的同名按钮（buttonOf）；SYNC / EDIT 常量同理
    ['survey360 need button', /\bbutton:\s*\S|operation:\s*'(create|update|delete)'/, { modules: ['survey360'] }],
    ['idp part write', /\bwrite\(\s*'(templateModule|commonGoal)'/, { modules: ['idp'] }],
  ]),
  ...dimension('scope', [
    ['requestScope', call('requestScope'), NEAR],
    ['scopeSql', call('scopeSql'), NEAR],
    ['visible()', /\bvisible\(/, NEAR],
    ['visibleJob', call('visibleJob'), NEAR],
    ['visibleParents', call('visibleParents'), NEAR],
    [
      'establishment visible*/check*',
      calls('visibleCapacity', 'visibleScheme', 'visibleCopyJob', 'checkCapacity', 'checkScheme'),
    ],
    ['resolveModuleScope', call('resolveModuleScope'), NEAR],
    ['adminScope', call('adminScope')],
    ['instanceScopeSql', calls('instanceScopeSql', 'memberInstanceScope')],
    ['personScope', call('personScope'), { near: true, modules: ['personnel'] }],
    ['requirePerson / preflight', calls('requirePerson', 'preflight'), { near: true, modules: ['personnel'] }],
    ['personnel access', /\baccess\(\s*c,\s*deps/, { modules: ['personnel'] }],
    ['checkScope', calls('checkScope', 'checkOperationScope'), NEAR],
    ['requireMasterScope', call('requireMasterScope'), NEAR],
    [
      'employment scope',
      calls('requireEmploymentScope', 'requireScopedEmploymentObject', 'employmentRecordVisibleTo'),
      NEAR,
    ],
    ['employment visibility', calls('visibleEmploymentRecords', 'employmentVisibilitySql'), NEAR],
    ['auditViewer', call('auditViewer')],
    ['manager team', call('inTeam'), NEAR],
    // 退休规则读取（F-269）同口径：租户配置，无组织 / 人员字段
    // 离职字典 / 试用结果字典读取（R2-T03 §9.1、BE-3）：持任职记录查看权即可读，字典无组织字段，只用上下文、不按范围过滤
    // （listExitDictionary / listProbationResults）
    // 人员类别（F-323）：租户字典，readContext 按配置对象跳过范围解析（EMPLOYMENT_TYPE_OBJECT）
    [
      'readContext（非配置对象）',
      /readContext\(\s*c,\s*deps,\s*(?:'object\.|action)/,
      {
        unless: new RegExp(
          `${CONFIG_OBJECTS.source}|listExitDictionary|listProbationResults|` +
            'listRetirementIdentityTypes|listRetirementRules|EMPLOYMENT_TYPE_OBJECT',
        ),
      },
    ],
    // 目录路由只用上下文、不按范围过滤（readTransferCatalog）
    ['readPageContext', call('readPageContext'), { unless: /readTransferCatalog/ }],
    ['scope.all', /scope\??\.all\b/, NEAR],
    // 360：活动可见、评价对象 / 人员可见，与 routePeople（need 对象为 person / relation / result 时取人员范围）
    [
      'survey360 visibility',
      /\b(requireActivity|activityVisibleSql|requireVisibleObject|visiblePerson|personFilter|filterOf)\(|object:\s*'(person|relation|result)'/,
      { modules: ['survey360'] },
    ],
    ['creator scope', calls('hasCreatorScope', 'creatorSql', 'scopeAllows'), NEAR],
  ]),
  // 点校验：按单个目标（路径参数 / 请求体 / 记录属性）判定范围，范围外拒绝（与列表谓词区分，审查第 1 轮 P2-1）
  ...dimension('scopePoint', [
    // 子集列表与按员工子集列表共用处理函数：只有带 :employeeId 的路径才做 preflight（subset-routes.ts）
    [
      'requirePerson / preflight',
      calls('requirePerson', 'preflight'),
      { near: true, modules: ['personnel'], paths: /^(?!\/api\/tenant\/personnel\/subsets\/)/ },
    ],
    // 候选列表里的 visibleJob 是 assignmentReferences 守卫内部对 query 引用的校验（守卫 job.assignmentReferences 已登记）
    ['visibleJob', call('visibleJob'), { near: true, unless: /\bassignmentReferences\(/ }],
    ['employment point', calls('requireEmploymentScope', 'requireScopedEmploymentObject'), NEAR],
    ['survey360 point', calls('requireActivity', 'requireVisibleObject'), { modules: ['survey360'] }],
  ]),
  ...dimension('fieldsOut', [
    ['trimModuleResponse', call('trimModuleResponse')],
    ['trim()', /\btrim\(\s*deps/],
    ['trimWithFields / trimSubset', calls('trimWithFields', 'trimSubset', 'trimCapacities')],
    ['trimEmploymentResponse', call('trimEmploymentResponse')],
    ['trimProcess', call('trimProcess')],
    ['disclose*', /\bdisclose[A-Z]\w*\(/],
    ['visibleFields', call('visibleFields')],
    ['fixedFields', call('fixedFields')],
    ['audit views', calls('visibleChanges', 'dataChangeView', 'operationView', 'visibleTask')],
    [
      'approval views',
      calls('respondDetail', 'respondHistory', 'detailViewable', 'ownViewable', 'respondOutcome', 'processResponse'),
    ],
    ['visibleTransferForm', call('visibleTransferForm')],
    // 写入口的出口裁剪在枢纽里：org / contracts write()、employment runWrite（trimEmploymentResponse）、personnel write()
    // write(…, trim = false) 的配置写入口不裁剪（org settings）
    ['org write()', /\bwrite\(\s*c,/, { modules: ['org', 'contracts', 'personnel'], unless: /\}\),\s*false,?\s*\)/ }],
    ['employment runWrite()', call('runWrite'), { modules: ['employment', 'self-service'] }],
  ]),
  ...dimension('fieldsIn', [
    ['writeFields', call('writeFields'), NEAR],
    ['requireEmploymentWrite', call('requireEmploymentWrite'), NEAR],
    ['checkFields', call('checkFields'), NEAR],
    ['requireObjectWrite', /\brequireObjectWrite\(\s*(?![^)]*payload:\s*\{\}\s*\})/, NEAR],
    ['fieldRights', call('fieldRights'), NEAR],
    ['assertSelfServiceFields', call('assertSelfServiceFields'), NEAR],
    ['linkage write', calls('authorizeLinkageWrite', 'preauthorizeLinkage'), NEAR],
    // 空载荷 `{}` 的 update（附件登记）不提取字段
    ['personnel access(create|update)', /\baccess\(\s*c,\s*deps,\s*[^,]+,\s*'(create|update)',(?!\s*\{\s*\})/, NEAR],
    // 360 write()：fields 为 'body' 或按载荷列出（函数）时校验字段编辑权（routeFields）；'none' 不校验
    ['survey360 write(fields)', /fields:\s*(?:'body'|\()/, { near: true, writeOnly: true, modules: ['survey360'] }],
    // IDP 模板组成部分 write(object, 'create' | 'update', …)：checkWriteFields；删除不校验
    [
      'idp part write',
      /\bwrite\(\s*'(templateModule|commonGoal)',\s*'(create|update)'/,
      { writeOnly: true, modules: ['idp'] },
    ],
    ['transfer write', calls('requireTransferWrite', 'requireEmployeeTransferFields'), NEAR],
  ]),
  ...dimension('relation', [
    ['assertCanOpen', calls('assertCanOpen', 'viewerOf'), { near: true, modules: ['approval', 'contracts'] }],
    ['instanceOfTask', call('instanceOfTask'), NEAR],
    ['currentAssignee（assertOpen / openTask）', calls('assertOpen', 'openTask'), NEAR],
    ['retrievable（retrievableTask）', call('retrievableTask'), NEAR],
    // 离职交接（BE-8b2）：参与人 = 发起人员工本人或该审批实例上有任务的审批人；办理 = 当前待办节点负责的类别（exit-handover.ts）
    [
      'exit handover participant（isHandoverParticipant）',
      call('isHandoverParticipant'),
      { near: true, modules: ['employment'] },
    ],
    ['exit handover assignee（tickHandoverItem）', call('tickHandoverItem'), { near: true, modules: ['employment'] }],
    // IDP 执行人：当前阶段在办待办人 + 节点按钮（plan-access.ts requireExecutor）
    ['idp executor（requireExecutor）', call('requireExecutor'), { near: true, modules: ['idp'] }],
    [
      'initiator（withdraw / resubmit right）',
      calls('requireWithdrawRight', 'requireResubmitRight', 'mayResubmit'),
      NEAR,
    ],
  ]),
  ...dimension('self', [
    ['requireSelf', call('requireSelf'), NEAR],
    ['selfAccess', call('selfAccess')],
    ['requireSelfServiceSubmit', call('requireSelfServiceSubmit')],
    ['transferFieldAccess', call('transferFieldAccess')],
  ]),
  ...dimension('own', [
    ['ownRecords / ownApplications', calls('ownRecords', 'ownApplications?', 'applicationStatus')],
    ['listTodos / listNotifications / listInstances', calls('listTodos', 'listNotifications', 'listInstances')],
    ['recipientUserId = 本人', /recipientUserId[^;]{0,60}ctx\.userId/, { getOnly: true }],
  ]),
  ...dimension('command', [
    ['runCommand / runWrite', calls('runCommand', 'runWrite', 'runPlatformCommand')],
    ['write() / command()', /\b(write|command)\(\s*c,/],
    ['adminCommand', calls('adminCommand', 'scopeAdminCommand', 'platformCommandId')],
    ['revision(c)', /\brevision\(c\)/],
    ['ifMatch / meta', calls('ifMatch', 'meta')],
    ['assertRevision', call('assertRevision')],
  ]),
  ...dimension('postcheck', [
    ['employment result', calls('authorizeEmploymentResult', 'importWithTransferAuthorization'), NEAR],
    ['establishment replay', call('authorizeEstablishmentReplay'), NEAR],
    ['job result', calls('authorizeJobResult', 'importRows'), NEAR],
    ['org result', calls('authorizeOrgResult', 'authorizeOrgImportRows'), NEAR],
    ['contracts result', calls('checkResult', 'requireMasterScope'), NEAR],
    ['discloseHandover', call('discloseHandover'), NEAR],
    ['establishment check*', calls('checkCapacity', 'checkScheme'), NEAR],
  ]),
  ...dimension('precondition', [
    ...[
      'assertOpen',
      'openTask',
      'openRun',
      'blindReview',
      'assertNotRecused',
      'assertBusinessUnchanged',
      'assertExit',
      'assertRejectEnabled',
      'assertReviewer',
      'assertNotNodeAssignee',
      'assertTargetInScope',
      'assertApprovalEdit',
      'assertNotBlindAfterEdit',
      'addSignAllowed',
      'assertAddSignType',
      'assertAddSigners',
      'retrievableTask',
      'transferBusinessContext',
      'lockEmployee',
      'ownTransferInput',
      // C1-2b（DEC-402②）：本人调动三个按钮；预览事务第一步与提交的 CommandGuard.before（selfTransferGuard）各调一次
      'requireSelfServiceButtons',
      'requireSelf',
      // 业务内的联动范围（DEC-178）、直接调动开关（transfer.direct）：留在命令内，按名字登记
    ].map((fn): Entry => [fn, call(fn), NEAR]),
  ]),
  ...dimension('guard', [
    ['command.result.registered', call('readRegisteredCommandResult'), { modules: ['command-result'], near: true }],
    [
      'command.result.retryActivation',
      call('authorizeActivationRetryResult'),
      { modules: ['command-result'], near: true },
    ],
    ['command.result.offerEdit', call('offerEditResultVisible'), { modules: ['command-result'], near: true }],
    ['employment.businessWrite', call('authorizeBusinessWrite'), NEAR],
    // DEC-178 联动范围（LINKED_RECORD_OUT_OF_SCOPE）与直接调动开关：业务深处调用，按深闭包观测
    ['employment.linkage', call('requireLinkedEmploymentRecord')],
    ['transfer.direct', calls('requireDirectTransfer', 'transferDirectActions')],
    ['linkage.preauthorize', call('preauthorizeLinkage'), NEAR],
    [
      'employment.importTransferAccess',
      call('importWithTransferAuthorization'),
      { near: true, modules: ['employment'] },
    ],
    ['transfer.source', calls('requireTransferSource', 'requireManagerBusinessSource'), NEAR],
    ['transfer.managerIdentity', call('managerContext')],
    // F-465a 第 2 轮 P2-2：报表按编码强制的合同 / 任职对象准入（缺失 403），入口直接调用
    ['hrAnalysis.reportObjects', call('requireReportObjects'), { modules: ['hr-analysis'] }],
    ['linkage.source', call('requireLinkageSource'), NEAR],
    ['linkage.retry', call('authorizeRetry'), NEAR],
    ['approval.withdrawRight', call('requireWithdrawRight'), NEAR],
    // 管理员转交 / 改派目标须在操作人对业务对象的管理范围内（F-067；routes.ts 解析范围，actions.ts assertTargetInScope 判断）
    ['approval.adminTargetScope', call('adminTargetScope'), NEAR],
    ['approval.resubmitRight', calls('requireResubmitRight', 'mayResubmit'), NEAR],
    ['personnel.selfServiceFields', call('assertSelfServiceFields'), { near: true, modules: ['personnel'] }],
    // R3-T02 P0：人员子集按子集登记的策略（subset-policy.ts），在命令深处调用，按深闭包观测——落地前复核只登记
    // 人员子集写路由；自助申请准入覆盖首次提交与审批中心的同单重提
    ['personnel.subsetPolicy', call('runSubsetSavePolicy'), { modules: ['personnel'] }],
    ['personnel.subsetRequestPolicy', call('runSubsetRequestPolicy')],
    ['personnel.viewableFilters', call('listOptions'), { near: true, modules: ['personnel'] }],
    ['contracts.importScope', calls('authorizeImport', 'checkImportScope'), { near: true, modules: ['contracts'] }],
    [
      'contracts.importInitializeDelete',
      /initialize[\s\S]{0,300}object\.delete|object\.delete[\s\S]{0,300}initialize/,
      { modules: ['contracts'] },
    ],
    ['permission.grantScopesRequireOtherSettings', /scopes[\s\S]{0,160}other_settings/, { modules: ['permission'] }],
    ['permission.personLinksReadOnly', /\bUSER_BINDING_BY_PROFILE\b/],
    ['survey360.unrestricted', call('requireUnrestricted'), { modules: ['survey360'] }],
    // 导入评价者选“同步”（body.sync === true）时才要员工信息查看权与范围（relations.ts preflight）
    ['survey360.syncEmployees', /if \(body\?\.sync === true\) await routeEmployeeScope\(/, { modules: ['survey360'] }],
    // 确认人添加评价者：只有 personId 与“上级是员工”才解析员工范围；邮箱命中员工直接拒绝（confirm-candidates.ts）
    ['survey360.confirmAppraiserEmployee', call('manualAppraiser'), { modules: ['survey360-link'] }],
    ['hrStructure.candidates', call('requireStructureCandidates'), { modules: ['hr-structure'] }],
    ['contractBoard.candidates', call('requireContractCandidates'), { modules: ['contract-board'] }],
    ['contractBoard.linkage', call('requireContractLinkage'), { modules: ['contract-board'] }],
    // IDP 模板引用流程：流程查看权 + 流程范围（routes.ts processScopeFor）；新建计划所选模板须可见（plan-routes.ts templateCheck）
    ['idp.processReference', call('processScopeFor'), { modules: ['idp'] }],
    ['idp.templateVisible', call('templateCheck'), { modules: ['idp'] }],
    // IDP 转交目标须是已绑定员工且在操作人 IDP 范围内（intervention-service.ts requireTargetInScope，F-066）
    ['idp.transferTarget', call('requireTargetInScope'), { modules: ['idp'] }],
    // 人才盘点准备度：按 enabled 筛选须有该字段查看权；名称实际变化要求看全部（R3-T04 路由声明）
    ['talentReview.filterFieldVisible', call('requireFilterVisible'), { modules: ['talent-review'] }],
    ['talentReview.renameRequiresSeeAll', /\bREADINESS_NAME_REQUIRES_SEE_ALL\b/, { modules: ['talent-review'] }],
    // 人才盘点配置对象（分类 / 角色 / 字段目录）：改名要求看全部，判定在查重之前（config-kit.ts requireSeeAllToRename）
    ['talentReview.configRenameRequiresSeeAll', /\bNAME_REQUIRES_SEE_ALL\b/, { modules: ['talent-review'] }],
    // 新建字段时指定成对字段：另需字段更新权 + update 按钮 + pairFieldId 编辑权（config-routes.ts requirePairUpdate）
    ['talentReview.pairRequiresUpdate', call('requirePairUpdate'), { modules: ['talent-review'] }],
    // 字段映射引用来源 / 目标字段 = 读取字段对象：另需字段对象的查看权与范围（scoring-routes.ts requireMappingFields）
    ['talentReview.mappingFieldVisible', call('requireMappingFields'), { modules: ['talent-review'] }],
    // 人才盘点九宫格：改位置字段要求看全部（判定在查重之前）；引用盘点字段另需字段目录的对象查看权（matrix-routes.ts）
    [
      'talentReview.matrixPositionRequiresSeeAll',
      /\bMATRIX_POSITION_REQUIRES_SEE_ALL\b/,
      { modules: ['talent-review'] },
    ],
    ['talentReview.matrixFieldReference', call('requireFieldReference'), { modules: ['talent-review'] }],
    // 人才盘点计算规则：提交计算项目（公式 / 目标字段引用盘点字段目录）另需字段目录的对象查看权（calc-rule-routes.ts）
    // 盘点内容表单引用字段 / 流程节点引用角色 = 读取对应目录：请求带引用时另需目录对象的查看权（form-flow-routes.ts）
    ['talentReview.formFieldReference', call('requireFieldCatalog'), { modules: ['talent-review'] }],
    ['talentReview.flowRoleReference', call('requireRoleCatalog'), { modules: ['talent-review'] }],
    ['talentReview.calcRuleFieldCatalog', call('requireCatalogAccess'), { modules: ['talent-review'] }],
    // 盘点模板（B6a）：引用流程 / 评价规则 / 模块等级 / 盘点字段 = 读取目录，请求带引用时另需目录对象查看权（template-routes.ts）；
    // 向下公开的模板只读（template-access.ts requireEditable）
    ['talentReview.templateCatalogReference', call('requireCatalogs'), { modules: ['talent-review'] }],
    ['talentReview.projectCatalogReference', call('requireProjectCatalogs'), { modules: ['talent-review'] }],
    ['talentReview.projectReadonly', call('requireProjectEditable'), { modules: ['talent-review'] }],
    ['talentReview.templatePublicDownReadonly', /\bTEMPLATE_PUBLIC_DOWN_READONLY\b/, { modules: ['talent-review'] }],
    // 人才评定配置字典：按 enabled 筛选须有该字段查看权（R3-T02 B1a 路由声明）
    ['ev.filterFieldVisible', call('requireFilterVisible'), { modules: ['evaluation'] }],
    ['selfService.application', call('requireApplicationAccess'), { modules: ['self-service'] }],
    ['selfService.transferInput', call('ownTransferInput'), { modules: ['self-service'] }],
    ['selfService.referenceChoices', call('referenceChoices'), { modules: ['self-service'] }],
    ['selfService.ownApplication', call('ownApplication'), { modules: ['self-service'] }],
    ['selfService.developmentChannelPage', call('employeePageGranted'), { modules: ['self-service'] }],
    ['org.visibleParents', call('visibleParents'), { near: true, modules: ['org'] }],
    ['job.assignmentReferences', call('assignmentReferences'), { near: true, modules: ['job'] }],
    ['job.employmentScope', call('authorizeSequenceTargets'), { modules: ['job'] }],
    // 组织调整申请头：主体组织 + 调整范围逐个（命令守卫内；改头 / 作废 / 校验经 authorizeStored 对现值再判）
    [
      'orgAdjustment.head',
      calls('authorizeHead', 'authorizeHeadAction', 'authorizeStored'),
      { modules: ['org-adjustment'] },
    ],
    // 组织调整明细：按钮 + 主体组织 + 行涉及的组织（命令守卫内 authorizeItem；停用连带下级在写服务内逐个判）
    ['orgAdjustment.item', calls('authorizeItem', 'orgScopeAuthorizer'), { modules: ['org-adjustment'] }],
    // R2-T09a 职责转交：被转交人按 DutyTransferCommon 范围判定，范围外与不存在同为 404（routes.ts requireVisiblePerson）
    ['dutyTransfer.person', call('requireVisiblePerson'), { modules: ['duty-transfer'] }],
    // F-474-8c-2b 社保原值读取：员工须在任职数据范围内，范围外与不存在同为 404（routes.ts 经 readPageContext 绑定员工）
    ['insurance.employeeScope', call('readPageContext'), { modules: ['insurance'] }],
  ]),
  ...dimension('failureAudit', [['withFailedImportLog', call('withFailedImportLog'), NEAR]]),
  // 分支域绑定：处理函数按哪个有限域分派（声明的选择器键必须等于本路由绑定的域，不能借别的模块同形的域）
  ...dimension('domain', [
    ['job.kind', /\bJOB_KINDS\b|\bJOB_OBJECT_CODES\b|\bobjectKind\(/, { modules: ['job'] }],
    ['import.rowOperation', /'update'\s*:\s*'create'/, { modules: ['org', 'job'] }],
    ['personnel.subset', /\bsubsetKind\(|\bSUBSETS\[/, { modules: ['personnel'] }],
    ['approval.taskObject', call('fieldRights'), { modules: ['approval'] }],
    ['transfer.initiator', /\binitiator\b/, { modules: ['employment'] }],
    ['employment.importRowOperation', /operation === 'edit'/, { modules: ['employment'] }],
    ['employment.exitMode', /mode === 'direct' \? BUTTON\.direct/, { modules: ['employment'] }],
    ['employment.partTimeRequestType', call('isDateRequestBody'), { modules: ['employment'] }],
    ['contracts.operation', /\bcontractAction\(|\bCONTRACT_FLOW\b/, { modules: ['contracts'] }],
    ['contracts.commandButton', /\bcontractAction\(|\bCONTRACT_FLOW\b/, { modules: ['contracts'] }],
    ['contracts.importMode', /'initialize'/, { modules: ['contracts'] }],
    ['contracts.todoAction', /'decline'/, { modules: ['contracts'] }],
    ['talent.object', /\bforms\[object/, { modules: ['talent'] }],
    ['talent.formOperation', /operation !== 'create' && operation !== 'update'/, { modules: ['talent'] }],
    ['talent.ownerUnitObject', call('ownerObject'), { modules: ['talent'] }],
    ['qualification.ownerUnitObject', call('ownerObject'), { modules: ['qualification'] }],
    ['hrAnalysis.organizationCandidateObject', call('organizationCandidateObject'), { modules: ['hr-analysis'] }],
  ]),
];

/**
 * “或”关系原语：现状代码里的准入是几条路径之一成立即可。基准记为 `or` 维度（名字），比较器要求声明的每个备选
 * 至少满足其中一支；`absorbs` 里的维度只经这类原语观测到（如 HR 分支里解析查看权与范围但不拒绝），不再作必备维度。
 * 分支义务可以是维度名，也可以是对象 × 数据操作 `obj:<编码 | *>:<操作>`（* = 任一对象）；`absorbs` 里的 `obj:` 项
 * 是原语内部的对象判定事实（objects.ts），同样不再作必备事实。原语按调用点登记。
 */
export type Obligation = Dimension | `obj:${string}`;
export interface Disjunction {
  readonly name: string;
  readonly pattern: RegExp;
  readonly modules: readonly string[];
  readonly branches: readonly (readonly Obligation[])[];
  readonly absorbs: readonly Obligation[];
}

/** 人才标准对象编码（talent/access.ts codeOf）。 */
const CRITERION = TALENT_OBJECTS.criterion.code;

export const DISJUNCTIONS: readonly Disjunction[] = [
  {
    // §8.2：只在覆盖记录入口允许审计员与批次提交人二选一，两者都受当前可见范围约束。
    name: 'imports.overwriteReader',
    modules: ['imports'],
    pattern: /requireImportBatch\(tx, ctx, id, 'overwrites'\)/,
    branches: [['own'], ['admin', 'scope']],
    absorbs: ['admin'],
  },
  {
    // approval/access.ts requireProcessView：isProcessAdmin 或 object.view 流程对象；仿真按钮同此
    name: 'approval.requireProcessView',
    pattern: new RegExp(`\\brequireProcessView\\(|${SIMULATE_BUTTON.source}`),
    modules: ['approval'],
    branches: [['admin'], ['object']],
    absorbs: ['admin', 'object'],
  },
  {
    // idp/plan-access.ts requireViewer：HR（计划查看权且员工在范围内）或 参与人（本人 / 指导人 / 当前待办人），都不是 404
    name: 'idp.requireViewer',
    pattern: call('requireViewer'),
    modules: ['idp'],
    branches: [['object', 'scope'], ['relation']],
    absorbs: ['object', 'scope'],
  },
  {
    // idp/plan-access.ts requireExecutor：（参与人 或 HR 看得到）且 当前阶段在办待办人 且 节点按钮——关系必备，
    // HR 范围的解析只用于“看得到”判断，不单独拒绝
    name: 'idp.requireExecutor',
    pattern: call('requireExecutor'),
    modules: ['idp'],
    branches: [['relation']],
    absorbs: ['object', 'scope'],
  },
  {
    // org-adjustment/disclosure.ts orgAdjustmentDisclosure（BE-10d 读接口）：HR（对象查看权 + 主体组织在范围）或 可打开
    // 最新审批实例（assertCanOpen）；HR 分支查看权为假不拒绝，转判审批实例，都不是 404
    name: 'orgAdjustment.disclosure',
    pattern: call('orgAdjustmentDisclosure'),
    modules: ['org-adjustment'],
    branches: [['object'], ['relation']],
    absorbs: ['object', 'scope'],
  },
  {
    // survey360/confirm-candidates.ts：确认链接添加评价者，员工信息查看权与范围只在 personId / 已挂接员工邮箱 / 上级引用
    // 分支里解析并拒绝，手工新建外部客户不要（F-693 r1 P2-4）；准入本身只有链接令牌与命令
    name: 'survey360.confirmCandidate',
    pattern: /\b(?:loadConfirmablePerson|manualAppraiser)\s*\(/,
    modules: ['survey360-link'],
    branches: [['fieldsIn']],
    absorbs: ['object', 'scope'],
  },
  {
    // talent/candidates.ts candidateContext：所选对象的新建权；人才标准另接受 编辑数据操作权 + 编辑按钮（DEC-316③）
    name: 'talent.candidateContext',
    pattern: call('candidateContext'),
    modules: ['talent'],
    branches: [['obj:*:create'], [`obj:${CRITERION}:update`, 'button']],
    absorbs: ['button', `obj:${CRITERION}:update`],
  },
];

/** 目录里能观测到的守卫名（声明里出现这些名字时按双向比较）。 */
export const KNOWN_GUARDS: ReadonlySet<string> = new Set(
  PRIMITIVES.filter((p) => p.dimension === 'guard').map((p) => p.name),
);

/** 写方法才有意义的维度（GET 处理函数不提字段、不跑命令）；基准生成时按方法过滤。 */
export const WRITE_ONLY_DIMENSIONS: ReadonlySet<Dimension> = new Set([
  'fieldsIn',
  'command',
  'postcheck',
  'precondition',
]);

export interface Closures {
  /** 处理函数 + 6 层调用展开。 */
  readonly deep: string;
  /** 处理函数 + 3 层调用展开。 */
  readonly near: string;
  /** DEC-1043：已登记的独立观测锚点失配时为 false，不回落到无关闭包字面量。 */
  readonly objectAction?: boolean;
}

/** 对闭包文本匹配目录，得到 维度 → 命中的名字（排序去重）。 */
export function scanPrimitives(
  closures: Closures,
  method: string,
  module: string,
  routePath = '',
): Record<string, string[]> {
  const deep = closures.deep.replace(/\s+/g, ' '); // 跨行调用（`write(\n  c,`）也按单行匹配
  const near = closures.near.replace(/\s+/g, ' ');
  const found: Record<string, Set<string>> = {};
  for (const primitive of PRIMITIVES) {
    if (method === 'GET' && (WRITE_ONLY_DIMENSIONS.has(primitive.dimension) || primitive.writeOnly)) continue;
    if (method !== 'GET' && primitive.getOnly) continue;
    if (primitive.modules && !primitive.modules.includes(module)) continue;
    if (primitive.paths && !primitive.paths.test(routePath)) continue;
    const text = primitive.near ? near : deep;
    const anchored = primitive.name === OBJECT_ACTION ? closures.objectAction : undefined;
    if (!(anchored ?? primitive.pattern.test(text))) continue;
    if (primitive.unless?.test(text)) continue;
    (found[primitive.dimension] ??= new Set()).add(primitive.name);
  }
  for (const or of DISJUNCTIONS) {
    if (or.modules.includes(module) && or.pattern.test(deep)) (found['or'] ??= new Set()).add(or.name);
  }
  return Object.fromEntries(
    Object.entries(found)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([dim, names]) => [dim, [...names].sort()]),
  );
}
