import { sql, type DbHandle } from '@italent/db';

/** 这些验收覆盖确认入口、签发令牌或逻辑恢复，始终安装真实的关系维护。 */
export function needsConfirmationRelations(testPath: string | undefined): boolean {
  if (!testPath) return true;
  const name = testPath.match(/(?:^|[/\\])tests[/\\]acceptance[/\\]([^/\\]+)$/)?.[1];
  return !name || /F648|^AC-360-|^AC-EMP-F058-avatar-token\.|^AC-TEN-06/.test(name);
}

/**
 * 只在已经建好的独立 PG 验收库使用。其他模块无需为每个合成租户建确认关系页，
 * 仍经原触发器维护组织和任职范围。调用确认读入口时必须补上真实维护夹具。
 */
export async function deferConfirmationRelations(handle: DbHandle): Promise<() => Promise<void>> {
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
    const [row] = (await handle.db.execute(sql`
      SELECT is_called FROM f648_relation.test_confirmation_read`)) as unknown as { is_called: boolean }[];
    if (row?.is_called !== false)
      throw new Error('调用了确认关系读取，请使用 useTestDb({ confirmationRelations: true })');
  };
}
