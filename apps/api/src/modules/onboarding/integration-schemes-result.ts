import { isUuid, type Tx } from '@italent/db';
import { z } from 'zod';
import {
  hideDeniedVoided,
  voidedRef,
  voidedSchema,
  type CommandResultRegistration,
} from '../command-result/registry.js';
import type { ModuleScope } from '../permission/module-access.js';
import {
  requireSchemeOrgs,
  requireSchemeWriteScope,
  SCHEME_PATH,
  schemeMissing,
} from './integration-schemes-access.js';
import { schemeOrgIds } from './integration-schemes-input.js';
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

/**
 * 三个写入口登记的作废行字段（F-599 第 4 轮）：创建只登记目标组织；PATCH 登记方案 ID 与“是否请求变更组织”，
 * 改了组织才带 orgIds，两者必须一致；DELETE 只登记方案 ID。组织按写入口同一份 schema 解析。
 */
/** 写入口落库的是 schema 规范化后的数组（小写、去重、升序）：解析后与原数组逐项不同的是异常台账，不拿规范化结果去验权。 */
const voidedOrgIds = z
  .array(z.unknown())
  .refine((ids) => {
    const parsed = schemeOrgIds.safeParse(ids);
    return parsed.success && parsed.data.length === ids.length && parsed.data.every((id, i) => id === ids[i]);
  })
  .pipe(schemeOrgIds);
const voidedPayloads = {
  create: voidedSchema({ orgIds: voidedOrgIds }),
  patch: voidedSchema({ ref: voidedRef, orgsChanged: z.boolean(), orgIds: voidedOrgIds.optional() }).refine(
    ({ orgsChanged, orgIds }) => orgsChanged === (orgIds !== undefined),
  ),
  delete: voidedSchema({ ref: voidedRef }),
};
const voidedPayloadOf = (commandType: string) =>
  voidedPayloads[commandType.startsWith('POST ') ? 'create' : commandType.startsWith('PATCH ') ? 'patch' : 'delete'];

export const INTEGRATION_SCHEME_COMMAND_RESULTS: readonly CommandResultRegistration[] = commands.map(
  ({ commandType, operation, httpStatus }) => ({
    commandType,
    async authorize(tx, deps, ctx, body) {
      const scope = await requireSchemeWriteScope(tx, deps, ctx, operation);
      await requireSchemeResultScope(tx, ctx.tenantId, scope, body, httpStatus === 204);
    },
    voidedPayload: voidedPayloadOf(commandType),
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
