import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql, type DbHandle } from '@italent/db';
import { deferredConfirmationRelationFiles } from './f648-deferred-files.generated.js';

const acceptanceDir = fileURLToPath(new URL('../../../tests/acceptance/', import.meta.url));
const deferredPaths = new Set(deferredConfirmationRelationFiles.map((name) => join(acceptanceDir, name)));

/** 只有登记的完整路径可推迟维护。Vitest 的文件元数据缺失时保留真维护。 */
export function needsConfirmationRelations(testPath: string | undefined): boolean {
  return testPath === undefined || !deferredPaths.has(testPath);
}

export async function prepareConfirmationRelations(
  handle: DbHandle,
  readTestPath: () => string | undefined,
): Promise<(() => Promise<void>) | undefined> {
  try {
    if (needsConfirmationRelations(readTestPath())) return;
  } catch {
    // 元数据判定失败时没有登记依据，继续使用真实维护夹具。
    return;
  }
  return deferConfirmationRelations(handle);
}

/**
 * 只在已经建好的独立验收库使用。其他模块无需为每个合成租户建确认关系页，
 * 仍经原触发器维护组织和任职范围。调用确认读入口时必须补上真实维护夹具。
 */
async function deferConfirmationRelations(handle: DbHandle): Promise<() => Promise<void>> {
  await handle.db.transaction(async (tx) => {
    await tx.execute(sql`ALTER TABLE public.tenants DISABLE TRIGGER f648_relation_tenant_insert`);
    await tx.execute(sql`ALTER TABLE public.org_versions DISABLE TRIGGER f648_source_org`);
    await tx.execute(sql`ALTER TABLE public.employment_timeline DISABLE TRIGGER f648_source_timeline`);
    await tx.execute(sql`ALTER TABLE public.employment_payload_versions DISABLE TRIGGER f648_source_snapshot`);
    await tx.execute(sql`CREATE SEQUENCE f648_relation.test_confirmation_read`);
    // 序列值跨回滚保留。即使 API 接住异常或用例本来就预期拒绝，文件收尾时仍报红。
    await tx.execute(sql`
      CREATE OR REPLACE FUNCTION public.f648_relation_counts(p_tenant uuid, p_employee uuid, p_day date)
      RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      BEGIN
        PERFORM nextval('f648_relation.test_confirmation_read'::regclass);
        RAISE EXCEPTION '确认关系验收需要完整维护夹具' USING ERRCODE = '55000';
      END
      $$`);
  });
  return async () => {
    const result = (await handle.db.execute(sql`
      SELECT is_called FROM f648_relation.test_confirmation_read
    `)) as { rows: { is_called: boolean }[] } | { is_called: boolean }[];
    const [row] = Array.isArray(result) ? result : result.rows;
    if (row?.is_called !== false)
      throw new Error('调用了确认关系读取，请使用 useTestDb({ confirmationRelations: true })');
  };
}
