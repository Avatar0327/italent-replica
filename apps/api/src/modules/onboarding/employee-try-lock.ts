import { sql, type Tx } from '@italent/db';
import { rowsOf } from '../employment/record-store.js';

/**
 * 定时作业取员工锁：与 HR 事务同强度（FOR NO KEY UPDATE），遇忙锁跳过而不等待。
 * 共享定时槽里一个被 HR 事务持锁的员工，不能拖住同一槽里后面的作业（BE-16 16a-7 修补）；
 * 返回 false 时调用方原样留下作业（状态、尝试次数都不动），下一轮再取。
 */
export async function tryLockEmployee(tx: Tx, tenantId: string, employeeId: string) {
  const rows = await tx.execute(sql`SELECT id FROM employment_employees
    WHERE tenant_id = ${tenantId} AND id = ${employeeId}::uuid FOR NO KEY UPDATE SKIP LOCKED`);
  return rowsOf(rows).length > 0;
}
