/**
 * F-645 人员导入预检：冲突分类、目标指纹与文件内上级重判（设计 §3.4、§6.1、§6.4，DEC-1610）。全部只读。
 * 调用方必须先过 requireOnboardImportEntry（四个对象都能看整租户）：工号和源编码只命中提交人可见的人员，
 * 范围不全时“新增”不等于键没被占用；登录邮箱的绑定按整租户查，范围不全时会透露范围外有人占用。
 * 指纹含证件号等内容的摘要，不得写日志或放进错误消息。
 */
import { createHash } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import { EXIT_IMPORT_COLUMNS } from '@italent/domain';
import { camel, type Row } from '../personnel/store.js';
import { profilePatch } from './exit-import-row.js';
import type { ImportRowInput } from './exit-import-shape.js';
import type { ImportReader } from './import-kind.js';
import {
  checkManagers,
  managerServingOn,
  resolveReferences,
  servingOn,
  type ResolvedOnboardRow,
} from './onboard-resolve.js';
import { rowsOf } from './record-store.js';

/** 新增行的固定标记：预检时键不存在。不是 64 位十六进制，不会与指纹相同。 */
export const KEY_ABSENT = 'absent';
const GROUP = 200;

export type OnboardTarget = {
  id: string;
  /** 档案最新版本号，与档案写入的并发检查同源；还没有档案版本时为 0。 */
  revision: number;
  /** 已有任一原系统编码映射。 */
  mapped: boolean;
  /** 租户当日已离职或退休。离职日在将来、从未任职都不算。 */
  left: boolean;
  /** 档案各字段的当前值。 */
  current: Row;
};

export type OnboardVerdict = Omit<ResolvedOnboardRow, 'byCode' | 'bySource' | 'employTypeFilled'> & {
  /** overwrite 即 PERSON_EXISTS，可以勾选覆盖；failed 不可勾选，也没有目标和指纹。 */
  outcome: 'create' | 'overwrite' | 'failed';
  targetId: string | null;
  targetRevision: number | null;
  fingerprint: string | null;
  overwriteFields: string[];
};

/** §6.4：写入前按同一批字段重算比对。字段先排序，空值与空串不同。 */
export function targetFingerprint(
  target: Pick<OnboardTarget, 'id' | 'revision' | 'current'>,
  fields: readonly string[],
): string {
  const values = [...fields].sort().map((key) => [key, target.current[key] ?? null]);
  return createHash('sha256')
    .update(JSON.stringify([target.id, target.revision, values]))
    .digest('hex');
}

const emptyRow = Object.fromEntries(EXIT_IMPORT_COLUMNS.flatMap(({ key }) => (key ? [[key, null]] : [])));

/** §6.2：姓名加档案补丁真正会写的键（含随证件号带出的证件类型）；空单元格、教育和任职类列不在内。 */
export function overwriteFieldsOf(row: { rowNo: number; data?: object | null }): string[] {
  const input = { ...emptyRow, ...row.data, rowNo: row.rowNo } as ImportRowInput;
  return ['name', ...Object.keys(profilePatch(input))].sort();
}

export async function onboardTargets(
  tx: Tx,
  tenantId: string,
  ids: readonly string[],
  today: string,
): Promise<Map<string, OnboardTarget>> {
  const found = rowsOf<Omit<OnboardTarget, 'current'> & { name: string; profile: Row | null }>(
    await tx.execute(sql`SELECT e.id,e.name,COALESCE(p.revision,0) AS revision,to_jsonb(p) AS profile,
      EXISTS (
        SELECT 1 FROM employee_import_mappings m WHERE m.tenant_id=e.tenant_id AND m.employee_id=e.id
      ) AS mapped,
      ${servingOn(tenantId, sql`e.id`, sql`${today}::date`)} IS FALSE AS "left"
      FROM employment_employees e LEFT JOIN LATERAL (
        SELECT * FROM personnel_employee_versions v WHERE v.tenant_id=e.tenant_id AND v.employee_id=e.id
        ORDER BY v.revision DESC LIMIT 1
      ) p ON true
      WHERE e.tenant_id=${tenantId}
        AND e.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)`),
  );
  return new Map(
    found.map(({ name, profile, ...target }) => {
      const current = camel(profile ?? {});
      return [target.id, { ...target, current: { ...current, name: current.name ?? name } }];
    }),
  );
}

/** 登录邮箱在本租户绑定的人员，按行号给出。只查本租户成员，别的租户有没有这个账号看不出差别。 */
async function loginOwners(tx: Tx, tenantId: string, rows: ResolvedOnboardRow[]) {
  const input = rows.map(({ rowNo, data }) => ({ n: rowNo, email: data!.email }));
  const owners = rowsOf<{ n: number; id: string }>(
    await tx.execute(sql`SELECT i.n,l.employee_id AS id
      FROM jsonb_to_recordset(${JSON.stringify(input)}::jsonb) AS i(n int,email text)
      JOIN tenant_member_accounts(ARRAY(
        SELECT user_id FROM permission_user_person_links WHERE tenant_id=${tenantId}
      )) a ON lower(btrim(a.email))=lower(btrim(i.email))
      JOIN permission_user_person_links l ON l.tenant_id=${tenantId} AND l.user_id=a.account_id`),
  );
  return new Map(owners.map(({ n, id }) => [n, id]));
}

/** §6.1：自上而下取第一条硬错误，每行只报一条。 */
function hardError(row: ResolvedOnboardRow, target: OnboardTarget | undefined, owner: string | undefined) {
  const { byCode, bySource } = row;
  if (bySource ? bySource !== byCode : target?.mapped) return { column: 'B', reason: 'KEY_MISMATCH' } as const;
  if (target?.left) return { column: 'C', reason: 'TARGET_LEFT' } as const;
  if (owner && owner !== byCode) return { column: 'E', reason: 'LOGIN_BOUND_OTHER' } as const;
}

/** DEC-1610：上级行是库内已有的人时，按其库内任职判下属入职日是否在职；无任职、入职更晚、待入职、已离职都算不在职。 */
async function managersServing(tx: Tx, tenantId: string, rows: ResolvedOnboardRow[]) {
  const codes = new Map(rows.map((row) => [row.rowNo, row.byCode]));
  const serving = new Map<number, boolean>();
  for (let i = 0; i < rows.length; i += GROUP) {
    const input = rows.slice(i, i + GROUP).flatMap(({ rowNo, data, managerRowNo }) => {
      const id = data && managerRowNo && codes.get(managerRowNo);
      return id ? [{ n: rowNo, id, day: data.entryDate }] : [];
    });
    const found = await tx.execute(sql`SELECT i.n,${managerServingOn(tenantId, sql`i.id`, sql`i.day`)} AS serving
      FROM jsonb_to_recordset(${JSON.stringify(input)}::jsonb) AS i(n int,id uuid,day date)`);
    for (const { n, serving: yes } of rowsOf<{ n: number; serving: boolean }>(found)) serving.set(n, yes);
  }
  return serving;
}

/** 每行给出新增、可覆盖或失败之一。先分类、再沿上级链检查一次，下属看到的就是上级行的最终结论。 */
export async function classifyOnboardRows(tx: Tx, ctx: ImportReader, input: unknown): Promise<OnboardVerdict[]> {
  const { rows, today } = await resolveReferences(tx, ctx, input);
  const targets = new Map<string, OnboardTarget>();
  for (let i = 0; i < rows.length; i += GROUP) {
    const batch = rows.slice(i, i + GROUP).filter((row) => row.data && !row.errors.length);
    const ids = batch.flatMap(({ byCode }) => byCode ?? []);
    for (const [id, target] of await onboardTargets(tx, ctx.tenantId, ids, today)) targets.set(id, target);
    const owners = await loginOwners(tx, ctx.tenantId, batch);
    for (const row of batch) {
      const error = hardError(row, targets.get(row.byCode ?? ''), owners.get(row.rowNo));
      if (error) row.errors.push(error);
    }
  }
  checkManagers(rows, await managersServing(tx, ctx.tenantId, rows));
  return rows.map(({ byCode, bySource: _source, employTypeFilled: _filled, ...row }) => {
    const none = { ...row, targetId: null, targetRevision: null, fingerprint: null, overwriteFields: [] };
    if (row.errors.length) return { ...none, outcome: 'failed' };
    const target = targets.get(byCode ?? '');
    if (!target) return { ...none, outcome: 'create', fingerprint: KEY_ABSENT };
    const overwriteFields = overwriteFieldsOf(row);
    return {
      ...row,
      outcome: 'overwrite',
      targetId: target.id,
      targetRevision: target.revision,
      fingerprint: targetFingerprint(target, overwriteFields),
      overwriteFields,
    };
  });
}
