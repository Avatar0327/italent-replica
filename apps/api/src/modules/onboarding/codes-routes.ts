import { withTenant, type Tx } from '@italent/db';
import { onboardingCodePurposes, type OnboardingCodePurpose } from '@italent/db';
import { Hono, type Context } from 'hono';
import { runCommand, type CommandResult } from '../../commands.js';
import { AppError } from '../../errors.js';
import { policedSub } from '../../route-policy/index.js';
import type { TenantRouteDeps, TenantRouteModule } from '../../routes.js';
import { tenantOf, type TenantEnv } from '../../tenant-context.js';
import { pageQuery, parseBody, revision, uuidParam, type BusinessContext } from '../job/context.js';
import {
  authorizeInTransaction,
  getModuleViewableFieldsInTransaction,
  resolveModuleScopeInTransaction,
  type ModuleScope,
} from '../permission/module-access.js';
import { addSchemeBody, addSchemePatch, addSchemeWriteTarget, readAddSchemes, writeAddScheme } from './add-scheme.js';
import {
  QR_OBJECT,
  requireCodeList,
  requireCodePreview,
  requireCodeWrite,
  requireSchemeView,
  requireSchemeWrite,
} from './codes-access.js';
import {
  codeIssueBody,
  codeResetBody,
  CODE_TOKEN_HEADER,
  MAX_TOKEN,
  codeTarget,
  explainCode,
  issueCode,
  listCodes,
  lockCodes,
  previewCode,
  resetCode,
  revokeCode,
  unavailableExplanation,
} from './codes.js';
import { codeAccess, type CodeAccess } from './codes-scope.js';
import { SETTINGS } from './collection-config-scope.js';
import { PUBLIC_CODE_POLICIES, QR_CODE_POLICIES } from './codes-policy.js';

type Ctx = Context<TenantEnv>;
type Receipt = { id: string; revision: number };
type SchemeChange = Parameters<typeof writeAddScheme>[3];

const baseContext = (c: Ctx, deps: TenantRouteDeps, expectedRevision = 0): BusinessContext => ({
  ...tenantOf(c),
  expectedRevision,
  commandId: '',
  now: deps.clock(),
});

function purposeQuery(c: Ctx): OnboardingCodePurpose | undefined {
  const raw = c.req.query('purpose');
  if (raw === undefined) return undefined;
  if (!(onboardingCodePurposes as readonly string[]).includes(raw))
    throw new AppError('VALIDATION_FAILED', 'purpose 无效');
  return raw as OnboardingCodePurpose;
}

/** 添加码与方案同用当前任职设置范围（DEC-043 数据范围按用户 × 应用）；范围每次请求在事务内重新解析。 */
async function accessOf(deps: TenantRouteDeps, ctx: BusinessContext, tx: Tx): Promise<CodeAccess> {
  return codeAccess(ctx, await resolveModuleScopeInTransaction(deps, ctx, tx, SETTINGS));
}

async function listRoute(c: Ctx, deps: TenantRouteDeps) {
  const ctx = baseContext(c, deps);
  const page = pageQuery(c);
  const purpose = purposeQuery(c);
  const body = await withTenant(deps.db, ctx.tenantId, async (tx) => {
    await requireCodeList(authorizeInTransaction(deps.authorize, tx), ctx);
    const access = await accessOf(deps, ctx, tx);
    const fields = await getModuleViewableFieldsInTransaction(deps, ctx, QR_OBJECT, tx);
    // 筛选条件本身也是读取该字段：无 purpose 查看权的成员不得用它筛选（否则凭“有无结果”即可推断，设计 §9.3）。
    // 与采集状态等其他列表一致，拒绝为 403，不静默忽略筛选（忽略会把别的结果误当成筛选结果）。
    if (purpose !== undefined && fields && !fields.has('purpose')) throw new AppError('FORBIDDEN', '用途不可查看');
    return listCodes(tx, ctx, { purpose, page, access, fields });
  });
  return c.json(body);
}

/** 预览：令牌明文只在这一条响应里出现；不入命令台账，禁止缓存。 */
async function previewRoute(c: Ctx, deps: TenantRouteDeps) {
  const ctx = baseContext(c, deps);
  const id = uuidParam(c);
  const body = await withTenant(deps.db, ctx.tenantId, async (tx) => {
    await requireCodePreview(authorizeInTransaction(deps.authorize, tx), ctx);
    return previewCode(tx, ctx, await accessOf(deps, ctx, tx), id);
  });
  c.header('Cache-Control', 'no-store');
  return c.json(body);
}

type CodeKind = 'issue' | 'reset' | 'revoke';
async function codeCommand(
  c: Ctx,
  deps: TenantRouteDeps,
  kind: CodeKind,
  input: { id?: string; body?: unknown },
  run: (tx: Tx, ctx: BusinessContext, access: CodeAccess) => Promise<unknown>,
) {
  // 签发也读取并校验 If-Match：新建要求 0，缺失 400、非 0 为 409；指纹用校验过的 revision（设计 §9.1）。
  const ctx = baseContext(c, deps, revision(c));
  const status: CommandResult['status'] = kind === 'issue' ? 201 : 200;
  let access: CodeAccess;
  const result = await runCommand(deps.db, ctx, {
    id: c.req.header('idempotency-key'),
    fingerprint: { method: c.req.method, path: c.req.path, revision: ctx.expectedRevision, input },
    guard: {
      before: async (tx) => {
        await requireCodeWrite(authorizeInTransaction(deps.authorize, tx), ctx, kind);
        access = await accessOf(deps, ctx, tx);
      },
      // 重放不信任旧回执：权限与范围按当前状态重新验，范围外与不存在同 404。
      replayed: async (tx, stored) => {
        await requireCodeWrite(authorizeInTransaction(deps.authorize, tx), ctx, kind);
        const now = await accessOf(deps, ctx, tx);
        const { receipt } = stored.body as { receipt: Receipt };
        await codeTarget(tx, ctx, now, input.id ?? receipt.id);
      },
    },
    execute: async (tx, commandId) => ({
      status,
      body: { receipt: await run(tx, { ...ctx, commandId }, access) },
    }),
  });
  const { receipt } = result.body as { receipt: Receipt };
  c.header('ETag', `"${receipt.revision}"`);
  return c.json(receipt, status);
}

async function readScheme(c: Ctx, deps: TenantRouteDeps, id?: string) {
  const ctx = baseContext(c, deps);
  const value = await withTenant(deps.db, ctx.tenantId, async (tx) => {
    await requireSchemeView(authorizeInTransaction(deps.authorize, tx), ctx);
    const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, SETTINGS);
    return readAddSchemes(tx, ctx, scope, pageQuery(c), id);
  });
  if ('revision' in value) c.header('ETag', `"${value.revision}"`);
  return c.json(value);
}

async function writeScheme(c: Ctx, deps: TenantRouteDeps, change: SchemeChange, id?: string) {
  const ctx = baseContext(c, deps, revision(c));
  // DEC-983：新建、编辑、归档都用任职设置字段的编辑权；已归档方案仍可定位，供重放复核当前范围。
  const status: 200 | 201 | 204 = change === null ? 204 : id ? 200 : 201;
  let scope: ModuleScope;
  let target: Awaited<ReturnType<typeof addSchemeWriteTarget>> | undefined;
  const result = await runCommand(deps.db, ctx, {
    id: c.req.header('idempotency-key'),
    fingerprint: { method: c.req.method, path: c.req.path, revision: ctx.expectedRevision, change },
    guard: {
      before: async (tx) => {
        await requireSchemeWrite(authorizeInTransaction(deps.authorize, tx), ctx);
        await lockCodes(tx, ctx.tenantId);
        scope = await resolveModuleScopeInTransaction(deps, ctx, tx, SETTINGS);
        if (id) target = await addSchemeWriteTarget(tx, ctx, scope, id);
      },
      replayed: async (tx, stored) => {
        const { receipt } = stored.body as { receipt: Receipt };
        if (!id) await addSchemeWriteTarget(tx, ctx, scope, receipt.id);
      },
    },
    execute: async (tx, commandId) => ({
      status: status as CommandResult['status'],
      body: { receipt: await writeAddScheme(tx, { ...ctx, commandId }, scope, change, target) },
    }),
  });
  if (status === 204) return c.body(null, 204);
  const { receipt } = result.body as { receipt: Receipt };
  c.header('ETag', `"${receipt.revision}"`);
  return c.json(receipt, status);
}

export const registerQrCodes: TenantRouteModule = (router, deps) => {
  const module = policedSub(router, QR_CODE_POLICIES, () => new Hono<TenantEnv>());
  module.get('/codes', (c) => listRoute(c, deps));
  module.get('/codes/:id/preview', (c) => previewRoute(c, deps));
  module.post('/codes', async (c) => {
    const input = await parseBody(c, codeIssueBody);
    return codeCommand(c, deps, 'issue', { body: input }, (tx, ctx, access) => issueCode(tx, ctx, access, input));
  });
  module.post('/codes/:id/reset', async (c) => {
    const id = uuidParam(c);
    const input = await parseBody(c, codeResetBody);
    return codeCommand(c, deps, 'reset', { id, body: input }, (tx, ctx, access) =>
      resetCode(tx, ctx, access, id, input),
    );
  });
  module.post('/codes/:id/revoke', (c) => {
    const id = uuidParam(c);
    return codeCommand(c, deps, 'revoke', { id }, (tx, ctx, access) => revokeCode(tx, ctx, access, id));
  });
  module.get('/add-schemes', (c) => readScheme(c, deps));
  module.get('/add-schemes/:id', (c) => readScheme(c, deps, uuidParam(c)));
  module.post('/add-schemes', async (c) => writeScheme(c, deps, await parseBody(c, addSchemeBody)));
  module.patch('/add-schemes/:id', async (c) => writeScheme(c, deps, await parseBody(c, addSchemePatch), uuidParam(c)));
  module.delete('/add-schemes/:id', (c) => writeScheme(c, deps, null, uuidParam(c)));
  router.route('/api/tenant/onboarding', module);

  // 公共说明页：不经租户成员中间件，不接收任何申请（设计 §11.1）；验证、挑战、会话由 16a-6b1 / 6b2 接入。
  const sub = policedSub(router, PUBLIC_CODE_POLICIES, () => new Hono<TenantEnv>());
  sub.get('/code-explanation', async (c) => {
    // 所有失败（非法用途、无令牌、库异常……）同一状态与响应体，且一律禁止缓存、不带 Referer（P2-4）。
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    try {
      // 令牌只放请求头，不进 URL 与请求体；缺失或超长一律按不可用应答，不区分原因。
      const token = c.req.header(CODE_TOKEN_HEADER) ?? '';
      return c.json(
        await explainCode(deps.db, c.req.query('purpose'), token.length <= MAX_TOKEN ? token : '', deps.clock()),
      );
    } catch {
      return c.json(unavailableExplanation());
    }
  });
  router.route('/api/onboarding/public', sub);
};
