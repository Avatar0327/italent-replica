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
  resolveModuleScopeInTransaction,
  type ModuleScope,
} from '../permission/module-access.js';
import { addSchemeBody, addSchemePatch, addSchemeWriteTarget, readAddSchemes, writeAddScheme } from './add-scheme.js';
import {
  requireCodeList,
  requireCodePreview,
  requireCodeWrite,
  requireSchemeView,
  requireSchemeWrite,
} from './codes-access.js';
import {
  codeIssueBody,
  codeResetBody,
  explainQuery,
  CODE_TOKEN_HEADER,
  MAX_TOKEN,
  explainCode,
  issueCode,
  listCodes,
  lockCodes,
  previewCode,
  resetCode,
  revokeCode,
} from './codes.js';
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

async function listRoute(c: Ctx, deps: TenantRouteDeps) {
  const ctx = baseContext(c, deps);
  const page = pageQuery(c);
  const purpose = purposeQuery(c);
  const body = await withTenant(deps.db, ctx.tenantId, async (tx) => {
    await requireCodeList(authorizeInTransaction(deps.authorize, tx), ctx);
    return listCodes(tx, ctx, purpose, page);
  });
  return c.json(body);
}

/** 预览：令牌明文只在这一条响应里出现；不入命令台账，禁止缓存。 */
async function previewRoute(c: Ctx, deps: TenantRouteDeps) {
  const ctx = baseContext(c, deps);
  const id = uuidParam(c);
  const body = await withTenant(deps.db, ctx.tenantId, async (tx) => {
    await requireCodePreview(authorizeInTransaction(deps.authorize, tx), ctx);
    return previewCode(tx, ctx, id);
  });
  c.header('Cache-Control', 'no-store');
  return c.json(body);
}

type CodeKind = 'issue' | 'reset' | 'revoke';
async function codeCommand(
  c: Ctx,
  deps: TenantRouteDeps,
  kind: CodeKind,
  input: unknown,
  run: (tx: Tx, ctx: BusinessContext) => Promise<unknown>,
) {
  const ctx = baseContext(c, deps, kind === 'issue' ? 0 : revision(c));
  const status: CommandResult['status'] = kind === 'issue' ? 201 : 200;
  const result = await runCommand(deps.db, ctx, {
    id: c.req.header('idempotency-key'),
    fingerprint: { method: c.req.method, path: c.req.path, revision: ctx.expectedRevision, input },
    guard: {
      before: (tx) => requireCodeWrite(authorizeInTransaction(deps.authorize, tx), ctx, kind),
      replayed: (tx) => requireCodeWrite(authorizeInTransaction(deps.authorize, tx), ctx, kind),
    },
    execute: async (tx, commandId) => ({ status, body: { receipt: await run(tx, { ...ctx, commandId }) } }),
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
    return codeCommand(c, deps, 'issue', input, (tx, ctx) => issueCode(tx, ctx, input));
  });
  module.post('/codes/:id/reset', async (c) => {
    const id = uuidParam(c);
    const input = await parseBody(c, codeResetBody);
    return codeCommand(c, deps, 'reset', { id, input }, (tx, ctx) => resetCode(tx, ctx, id, input));
  });
  module.post('/codes/:id/revoke', (c) => {
    const id = uuidParam(c);
    return codeCommand(c, deps, 'revoke', { id }, (tx, ctx) => revokeCode(tx, ctx, id));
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
    const purpose = explainQuery.safeParse(c.req.query('purpose'));
    if (!purpose.success) throw new AppError('VALIDATION_FAILED', 'purpose 无效');
    // 令牌只放请求头，不进 URL 与请求体；缺失或超长一律按不可用应答，不区分原因。
    const token = c.req.header(CODE_TOKEN_HEADER) ?? '';
    const body = await explainCode(deps.db, purpose.data, token.length <= MAX_TOKEN ? token : '', deps.clock());
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.json(body);
  });
  router.route('/api/onboarding/public', sub);
};
