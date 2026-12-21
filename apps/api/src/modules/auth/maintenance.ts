import type { Db } from '@italent/db';

// 红测试占位：导出形状先行，行为在实现提交里补齐。
export type AuthMaintenanceStep = 'reclaim' | 'sessions' | 'throttles' | 'events';
export type AuthMaintenanceReport = Record<AuthMaintenanceStep, number> & { failed: AuthMaintenanceStep[] };

export async function runAuthMaintenance(
  _db: Db,
  _options: { clock?: () => Date; batchSize?: number; maxBatches?: number } = {},
): Promise<AuthMaintenanceReport> {
  return { reclaim: 0, sessions: 0, throttles: 0, events: 0, failed: [] };
}

export function startAuthMaintenanceScheduler(
  _db: Db,
  _options: { intervalMs?: number; clock?: () => Date; onError?: (error: unknown) => void } = {},
) {
  return { async stop() {} };
}
