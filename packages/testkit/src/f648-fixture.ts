import { fileURLToPath } from 'node:url';
import { sql, type DbHandle } from '@italent/db';
import { deferredConfirmationRelationFiles } from './f648-deferred-files.generated.js';

const acceptanceDir = fileURLToPath(new URL('../../../tests/acceptance/', import.meta.url));

/** 只有登记的完整路径可推迟维护。Vitest 的文件元数据缺失时保留真维护。 */
export function needsConfirmationRelations(testPath: string | undefined): boolean {
  // 每个文件只判断一次，避免每个 worker 导入 testkit 时拼装整份登记表的绝对路径。
  return (
    !testPath?.startsWith(acceptanceDir) ||
    !deferredConfirmationRelationFiles.includes(testPath.slice(acceptanceDir.length))
  );
}

/**
 * 读探针（序列、替换读函数、收尾检查）是 F-648 专用工具，默认关（DEC-1295）：无关用例只推迟维护，其余与 main 一致。
 * 需要扫“意外读取”时，用环境变量 F648_READ_PROBE=1 或 useTestDb({ readProbe: true }) 显式打开。
 */
export function readProbeEnabled(explicit?: boolean): boolean {
  return explicit ?? process.env.F648_READ_PROBE === '1';
}

export async function prepareConfirmationRelations(
  handle: DbHandle,
  readTestPath: () => string | undefined,
  options: { readProbe?: boolean } = {},
): Promise<(() => Promise<void>) | undefined> {
  try {
    if (needsConfirmationRelations(readTestPath())) return;
  } catch {
    // 元数据判定失败时没有登记依据，继续使用真实维护夹具。
    return;
  }
  return deferConfirmationRelations(handle, readProbeEnabled(options.readProbe));
}

/**
 * 只在已经建好的独立验收库使用。其他模块无需为每个合成租户建确认关系页，
 * 仍经原触发器维护组织和任职范围。调用确认读入口时必须补上真实维护夹具。
 */
async function deferConfirmationRelations(
  handle: DbHandle,
  readProbe: boolean,
): Promise<(() => Promise<void>) | undefined> {
  await handle.db.execute(sql`DO $fixture$ BEGIN
    ALTER TABLE public.tenants DISABLE TRIGGER f648_relation_tenant_insert;
    ALTER TABLE public.org_versions DISABLE TRIGGER f648_source_org;
    ALTER TABLE public.employment_timeline DISABLE TRIGGER f648_source_timeline;
    ALTER TABLE public.employment_payload_versions DISABLE TRIGGER f648_source_snapshot;
  END $fixture$`);
  if (!readProbe) return;
  await handle.db.execute(sql`DO $fixture$ BEGIN
    CREATE SEQUENCE f648_relation.test_confirmation_read;
    -- 序列值跨回滚保留。即使 API 接住异常或用例本来就预期拒绝，文件收尾时仍报红。
    CREATE OR REPLACE FUNCTION public.f648_relation_counts(p_tenant uuid, p_employee uuid, p_day date)
      RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      BEGIN
        PERFORM nextval('f648_relation.test_confirmation_read'::regclass);
        RAISE EXCEPTION '确认关系验收需要完整维护夹具' USING ERRCODE = '55000';
      END
      $$;
  END $fixture$`);
  return async () => {
    const result = (await handle.db.execute(sql`
      SELECT is_called FROM f648_relation.test_confirmation_read
    `)) as { rows: { is_called: boolean }[] } | { is_called: boolean }[];
    const [row] = Array.isArray(result) ? result : result.rows;
    if (row?.is_called !== false)
      throw new Error('调用了确认关系读取，请使用 useTestDb({ confirmationRelations: true })');
  };
}
