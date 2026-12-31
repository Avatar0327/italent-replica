/** DEC-1495：只对组织调整提交、整单刷新和审批中心重提追加整单快照；F-800 起停用行三种写入也先开快照判权。 */
import { commandLedger, eq, withTenant, type Db, type Tx } from '@italent/db';
import {
  commandHash,
  runCommand,
  voidedCommandHttpStatus,
  type Command,
  type CommandGuard,
  type CommandResult,
} from '../../commands.js';
import type { TenantContext } from '../../tenant-context.js';

export interface WholeGuard extends CommandGuard {
  whole?: boolean;
  before(tx: Tx, lock?: boolean): Promise<void>;
  first?(tx: Tx): Promise<unknown>;
  /** 只开快照（F-800）：答是则首次在快照里试跑 execute 判权，答否照普通命令走；`stored` 是同键回执的正文。 */
  judge?(tx: Tx, stored: unknown): Promise<boolean>;
}

const readOnly = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

export async function runWholeCommand(
  db: Db,
  ctx: TenantContext,
  command: Omit<Command, 'guard' | 'execute'> & {
    guard?: WholeGuard;
    execute(tx: Tx, commandId: string, judgeOnly?: boolean): Promise<CommandResult>;
  },
) {
  const { guard, id } = command;
  if (!(guard?.whole || guard?.judge) || id === undefined) return runCommand(db, ctx, command);

  // ledgerExit 会持有会话锁。这里只读台账，冲突和作废的最终错误仍交命令产生。
  let judging = true;
  const inspect = async (tx: Tx) => {
    const [entry] = await tx.select().from(commandLedger).where(eq(commandLedger.commandId, id));
    judging = (await guard.judge?.(tx, entry?.responseBody)) ?? true;
    if (!judging) return false;
    await guard.before(tx, false);
    if (!entry) {
      await (guard.judge ? command.execute(tx, id, true) : guard.first?.(tx));
      return false;
    }
    const original = { status: entry.responseStatus as CommandResult['status'], body: entry.responseBody };
    const voided = voidedCommandHttpStatus(entry) !== undefined;
    if (voided || entry.requestHash !== commandHash(ctx.userId, command.fingerprint)) {
      await guard.conflicted?.(tx, original, voided);
      return false;
    }
    await guard.replayed?.(tx, original);
    return true;
  };

  let hit: boolean;
  try {
    hit = await withTenant(db, ctx.tenantId, inspect, readOnly);
  } catch (error) {
    // 保留命令的键校验、会话复核、失败回查及失败审计次序。
    return runCommand(db, ctx, {
      ...command,
      guard: {
        snapshotError: error,
        before: async () => {
          throw error;
        },
      },
    });
  }

  let replayed = false;
  const result = await runCommand(db, ctx, {
    ...command,
    guard: {
      ...guard,
      replayed: async (tx, stored) => {
        await guard.replayed?.(tx, stored);
        replayed = true;
      },
    },
  });
  // 另一请求在快照结束后先提交，同键败者必须按实际返回的回执再判，不能在命令事务内另占连接。
  if (judging && !hit && replayed) {
    await withTenant(
      db,
      ctx.tenantId,
      async (tx) => {
        await guard.before(tx, false);
        await guard.replayed?.(tx, result);
      },
      readOnly,
    );
  }
  return result;
}
