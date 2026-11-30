import { isUuid, type Tx } from '@italent/db';
import { hideDeniedVoided, type CommandResultRegistration } from '../command-result/registry.js';
import type { ModuleScope } from '../permission/module-access.js';
import {
  requireSchemeOrgs,
  requireSchemeWriteScope,
  SCHEME_PATH,
  schemeMissing,
} from './integration-schemes-access.js';
import { readScheme } from './integration-schemes-read.js';
import { requireDeletedSchemeScope } from './integration-schemes.js';

const commands = [
  { commandType: `POST ${SCHEME_PATH}`, operation: 'create', httpStatus: 201 },
  { commandType: `PATCH ${SCHEME_PATH}/:id`, operation: 'update', httpStatus: 200 },
  { commandType: `DELETE ${SCHEME_PATH}/:id`, operation: 'update', httpStatus: 204 },
] as const;

function receipt(body: unknown) {
  const { id, revision } = (body ?? {}) as { id?: string; revision?: number };
  if (typeof id !== 'string' || !isUuid(id) || typeof revision !== 'number' || !Number.isInteger(revision))
    throw schemeMissing();
  return { id, revision };
}

export async function requireSchemeResultScope(
  tx: Tx,
  tenantId: string,
  scope: ModuleScope,
  body: unknown,
  deleted: boolean,
) {
  const { id } = receipt(body);
  if (deleted) await requireDeletedSchemeScope(tx, tenantId, scope, id);
  else await readScheme(tx, tenantId, scope, id);
}

export const INTEGRATION_SCHEME_COMMAND_RESULTS: readonly CommandResultRegistration[] = commands.map(
  ({ commandType, operation, httpStatus }) => ({
    commandType,
    async authorize(tx, deps, ctx, body) {
      const scope = await requireSchemeWriteScope(tx, deps, ctx, operation);
      await requireSchemeResultScope(tx, ctx.tenantId, scope, body, httpStatus === 204);
    },
    // 作废行没有成功回执：PATCH / DELETE 凭路由登记的方案 ID 复核当前写权限与组织范围；创建没有对象，
    // 改组织的 PATCH 也要复核请求的目标组织，二者都按登记的 orgIds 重走入口的范围口径（F-599）
    authorizeVoided: (tx, deps, ctx, ref, orgIds) =>
      hideDeniedVoided(async () => {
        const scope = await requireSchemeWriteScope(tx, deps, ctx, operation);
        if (orgIds) requireSchemeOrgs(scope, orgIds);
        // 创建的作废行必带请求的目标组织（入口校验保证非空）；缺了就是台账异常，失败即关闭
        if (commandType.startsWith('POST ')) {
          if (!orgIds) throw schemeMissing();
          return;
        }
        if (!(ref && isUuid(ref))) throw schemeMissing();
        await readScheme(tx, ctx.tenantId, scope, ref);
      }),
    project(body) {
      const { id, revision } = receipt(body);
      return { status: 'succeeded', commandType, businessId: id, revision, httpStatus };
    },
  }),
);
