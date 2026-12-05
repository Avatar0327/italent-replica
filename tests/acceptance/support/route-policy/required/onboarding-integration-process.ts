import type { Evidence, Obligation } from './types.js';

const SRC = 'apps/api/src/modules';
const ADAPTER = `${SRC}/employment/integration-regularization-adapter.ts`;
const CTX = `${SRC}/employment/context.ts`;
const REPLAY = `${SRC}/employment/replay-guard.ts`;
const ACCESS = `${SRC}/employment/transition-access.ts`;
const WITHDRAW = `${SRC}/employment/withdraw-eligibility.ts`;
const RECORD = 'TenantBase.EmploymentRecord';

/**
 * F-617c：融入任务“转正申请”只在两处真正进入转正业务（DEC-1096），F-039 的义务只登记这两处实际执行的检查，
 * 不把“构造适配器”当授权：
 *   首发（本人办理入口）：转正创建（对象新增 + Employment.Create + 员工范围）与提交（Employment.Submit + 业务写范围）；
 *   终止（HR 命令）：原撤回入口的资格（Employment.Withdraw + 业务写范围）。
 * 业务写范围按员工数据范围裁剪、范围外按不存在，所以与创建的员工范围同登记为 guard:employment.scope；
 * 任职联动（employment.linkage）与 authorizeBusinessWrite 在静态探测的 6 层闭包之外，F-039 无法观测，不在此登记，
 * 由 AC-ON-BE16-10 的运行时验收覆盖。
 * 批量启动、同步文字、催办、重启、起计划只处理融入对象，适配器只读定位 / 判断可恢复，不登记任何转正义务。
 */
const impl = (unit: string, anchor: string): Evidence => ({ role: 'impl', unit, anchor });
const rights = (anchor: string) => impl(`${ADAPTER}#requireLaunchRights`, anchor);
const WRITE_OBJECT = impl(
  `${CTX}#requireEmploymentWrite`,
  'await requireObjectWrite(ctx.authorize, ctx, { objectCode, operation, payload: actual })',
);
const WRITE_BUTTON = impl(
  `${CTX}#requireEmploymentWrite`,
  "action: 'object.button', resource: buttonResource( objectCode, button,",
);
const RECORD_CONST: Evidence = {
  role: 'const',
  unit: `${CTX}#EMPLOYMENT_OBJECT`,
  anchor: "'TenantBase.EmploymentRecord'",
};
const BUSINESS_SCOPE: Evidence = {
  role: 'scope',
  unit: `${REPLAY}#requireBusinessWriteScope`,
  anchor:
    "if (!value || (employeeId && value.employeeId !== employeeId)) throw new AppError('NOT_FOUND', '任职业务不存在')",
};
const EMPLOYEE_SCOPE: Evidence = {
  role: 'scope',
  unit: `${CTX}#requireEmployeeInScope`,
  anchor: "throw new AppError('NOT_FOUND', '任职数据不存在')",
};

/** 首发：chain = 路由 → 办理端口的调用点（含 launchProcessRegistrations）。 */
export function launchObligations(chain: Evidence[]): Obligation[] {
  return [
    {
      perm: `obj:${RECORD}:create`,
      need: { scope: 'guard', guard: 'employment.scope' },
      facts: [],
      at: [
        ...chain,
        rights(
          "await requireEmploymentWrite(scoped, 'create', { ...REQUEST_BODY, effectiveDate }, 'Employment.Create');",
        ),
        WRITE_OBJECT,
        RECORD_CONST,
        EMPLOYEE_SCOPE,
      ],
    },
    {
      perm: `btn:${RECORD}#Employment.Create@detail`,
      facts: [],
      at: [
        ...chain,
        rights(
          "await requireEmploymentWrite(scoped, 'create', { ...REQUEST_BODY, effectiveDate }, 'Employment.Create');",
        ),
        WRITE_BUTTON,
        RECORD_CONST,
      ],
    },
    {
      perm: 'guard:employment.scope',
      facts: [],
      at: [...chain, rights('await requireEmployeeInScope(tx, scoped, employeeId);'), EMPLOYEE_SCOPE],
    },
    {
      perm: `obj:${RECORD}:update`,
      need: { scope: 'guard', guard: 'employment.scope' },
      facts: [],
      at: [
        ...chain,
        rights("await requireEmploymentTransitionWrite(scoped, 'submit');"),
        impl(`${ACCESS}#requireEmploymentTransitionWrite`, 'await requireEmploymentWrite(ctx, operation, {}, button)'),
        WRITE_OBJECT,
        RECORD_CONST,
        BUSINESS_SCOPE,
      ],
    },
    {
      perm: `btn:${RECORD}#Employment.Submit@detail`,
      facts: [],
      at: [
        ...chain,
        rights("await requireEmploymentTransitionWrite(scoped, 'submit');"),
        impl(`${ACCESS}#requireEmploymentTransitionWrite`, 'await requireEmploymentWrite(ctx, operation, {}, button)'),
        WRITE_BUTTON,
        RECORD_CONST,
      ],
    },
  ];
}

/** 终止：chain = 路由 → 收口端口的调用点（含 closeProcessRegistrations）。 */
export function withdrawObligations(chain: Evidence[]): Obligation[] {
  const call = (unit: string, anchor: string): Evidence => ({ role: 'call', unit, anchor });
  const eligibility = call(
    `${ADAPTER}#closeRegularization`,
    'const failure = await employmentWithdrawalFailure(tx, scoped, businessId);',
  );
  const write = impl(
    `${WITHDRAW}#employmentWithdrawalFailure`,
    "await requireEmploymentTransitionWrite(ctx, 'withdraw');",
  );
  const access = impl(
    `${ACCESS}#requireEmploymentTransitionWrite`,
    'await requireEmploymentWrite(ctx, operation, {}, button)',
  );
  const scope = call(
    `${WITHDRAW}#employmentWithdrawalFailure`,
    'const business = await requireBusinessWriteScope(tx, ctx.authorize!, ctx, businessId);',
  );
  return [
    {
      perm: `obj:${RECORD}:update`,
      need: { scope: 'guard', guard: 'employment.scope' },
      facts: [],
      at: [...chain, eligibility, write, access, WRITE_OBJECT, RECORD_CONST, BUSINESS_SCOPE],
    },
    {
      perm: `btn:${RECORD}#Employment.Withdraw@detail`,
      facts: [],
      at: [...chain, eligibility, write, access, WRITE_BUTTON, RECORD_CONST],
    },
    { perm: 'guard:employment.scope', facts: [], at: [...chain, scope, BUSINESS_SCOPE] },
  ];
}
