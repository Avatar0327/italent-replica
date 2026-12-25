import type { Tx } from '@italent/db';
import { exitPostEffectHooks } from './exit-post-effect-hooks.js';
import { queueExitAccount } from './exit-account-store.js';
import { applyRehireAccount, withdrawRehireAccount } from './rehire-account.js';
import { registerEmployeeStatusHooks, type EmployeeStatusHooks } from './status-hooks.js';

// DEC-1498：每次换单只处理最后一条重聘。按实际保存点句柄隔离，不能用整笔命令共享的 transactionKey。
interface Replacement {
  afterAccount?: (() => Promise<void>)[];
  last?: { recordId: string; apply: () => Promise<void> };
}
const replacements = new WeakMap<Tx, Replacement>();

/** 仅换单时推后依赖有效账号的判断。业务行须在登记前锁齐，回调只操作当前事务。 */
export async function afterReplacementAccount(tx: Tx, run: () => Promise<void>, lock?: () => Promise<void>) {
  const replacement = replacements.get(tx);
  if (!replacement) return run();
  await lock?.();
  (replacement.afterAccount ??= []).push(run);
}

/** 业务回调成功才执行账号步骤，调用方拿到结果前必已执行；回调抛错时丢弃登记。 */
export async function withReplacementAccountLast<T>(tx: Tx, business: () => Promise<T>): Promise<T> {
  if (replacements.has(tx)) throw new Error('同一事务内不能嵌套换单');
  const replacement: Replacement = {};
  replacements.set(tx, replacement);
  let result: T;
  try {
    result = await business();
  } finally {
    replacements.delete(tx);
  }
  await replacement.last?.apply();
  for (const run of replacement.afterAccount ?? []) await run();
  return result;
}

const rehireAccountHooks: EmployeeStatusHooks = {
  async onRecordMaterialized(tx, ctx, event) {
    const replacement = replacements.get(tx);
    if (!replacement) return applyRehireAccount(tx, ctx, event);
    if (event.kind === 'rehire')
      replacement.last = { recordId: event.recordId, apply: () => applyRehireAccount(tx, ctx, event) };
  },
  async onRecordDeleted(tx, ctx, event) {
    const replacement = replacements.get(tx);
    if (replacement?.last?.recordId === event.recordId) delete replacement.last;
    await withdrawRehireAccount(tx, ctx, event);
  },
};

let installed = false;
export function installExitAccount() {
  // 状态钩子按名称幂等登记，每次装配都登记（测试复位登记表后重新装配仍生效）；离职后处理钩子只装一次
  registerEmployeeStatusHooks('exit-account', rehireAccountHooks);
  if (installed) return;
  installed = true;
  exitPostEffectHooks.onEffective((tx, ctx, e) => queueExitAccount(tx, ctx, e.businessId));
  exitPostEffectHooks.onCancelled((tx, ctx, e) => queueExitAccount(tx, ctx, e.businessId, true));
  exitPostEffectHooks.onReplanned((tx, ctx, e) => queueExitAccount(tx, ctx, e.businessId, true));
}
