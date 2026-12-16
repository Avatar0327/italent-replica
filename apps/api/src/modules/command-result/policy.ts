/**
 * 本人命令结果查询（F-120）路由的现状声明（F-039）：
 * - GET /api/tenant/commands/:commandId/result：只返回当前登录用户自己发起的命令；台账按（租户，命令 ID）
 *   取归属并比对 actor_user_id = 当前用户（不是本人含发起人为空即 404，不回退失败审计），失败审计再固定带 tenant_id 与
 *   actor_user_id = 当前用户（service.readOwnCommandResult）；不是本人的 / 不存在的 / 其他租户的 / 结果未知的
 *   同为 404 NOT_FOUND，不用 403，避免泄露命令是否存在；命令 ID 格式不合法为 400。
 * - F-537 / DEC-956：仅向本人返回台账已持久作废的 not_executed，沿用 F-120 摘要字段。
 * - F-553（DEC-968）：登记类型另按当前来源、任务和人员变量授权，仍是本人同租户回查。
 * - F-036 S6′：迟到调动的敏感重试回执也按本人当前的重试权限、调动单范围和原尝试涉及的离职可见性复核。
 * - F-650a1 r3b：Offer 编辑成功回执的 entrySync / replacedOfferId 仅在回查时本人仍有 Offer 编辑权且本单与原单在当前写范围内才返回。
 * - F-734：融入批量发起（start-batch）成功回执另带 items 逐条结果，回查时按当前权限重新过滤，一条都不可见或动作权限被撤一律 404。
 * - 不新增授权项编码。只读，不写台账、不写审计。
 */
import { defineTable } from '../../route-policy/index.js';
import { BAD_REQUEST, fixed, NOT_FOUND, own } from '../../route-policy/presets.js';

const RESULT = fixed(
  [
    'commandId',
    'status',
    'commandType',
    'businessType',
    'businessId',
    'revision',
    'httpStatus',
    'completedAt',
    'sourceId',
    'taskId',
    'items',
  ],
  'F-120 基础摘要；F-553 签署只回 sourceId、taskId；BE-16 任务池仅回状态、业务 ID、版本和命令信息；items 只在融入批量发起成功时出现（F-734，按当前权限重新过滤）',
);

export const COMMAND_RESULT_POLICIES = defineTable('command-result', {
  'GET /api/tenant/commands/:commandId/result': own({
    predicate: 'command.result.initiator',
    denied: NOT_FOUND,
    guards: ['command.result.registered', 'command.result.retryActivation', 'command.result.offerEdit'],
    fields: RESULT,
    invalidId: BAD_REQUEST,
  }),
});
