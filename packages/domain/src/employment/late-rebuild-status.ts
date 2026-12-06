/**
 * F-036 §6.5.2 第 2 步（`status-propagate`）与第 4 步：状态传播单独判，不套值匹配。
 * 人员状态不在字段折叠的取值里（它在载荷的状态列），所以重建不改写它；这里只核对：
 * 按最终前驱重算、再重放仍然有效的状态传播命令，结果必须与库中当前状态一致。
 * 不一致说明需要改写状态，本片不写，交 HR 人工重建（调用方返回“不能自动重建”）。
 */
export interface StatusCommand {
  readonly seq: bigint;
  readonly from: number;
  readonly to: number;
}

export interface StatusRecord {
  readonly id: string;
  /** 库中当前人员状态；`entryStatus` 保留自身值，不参与这里的判断（F-007 设计 C-4）。 */
  readonly employeeStatus: number;
  /**
   * 只给有状态传播来源行或候选命令的记录。候选条件（来源仍有效、同周期、在来源之后、在区间上界 `until` 之前）
   * 由 API 层按最终位置判完；这里按 `seq` 依次匹配 `from`。
   */
  readonly commands?: readonly StatusCommand[];
}

/** 返回第一条算出的状态与库中不同的记录；没有则 `undefined`。迟到记录本身沿用前驱的状态。 */
export function statusDisagreement(
  records: readonly StatusRecord[],
  predecessorStatus: number,
  landingId: string,
): string | undefined {
  let previous = predecessorStatus;
  for (const record of records) {
    if (record.id === landingId || !record.commands) {
      if (record.id !== landingId) previous = record.employeeStatus;
      continue;
    }
    const planned = [...record.commands]
      .sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0))
      .reduce((status, { from, to }) => (status === from ? to : status), previous);
    if (planned !== record.employeeStatus) return record.id;
    previous = record.employeeStatus;
  }
  return undefined;
}
