/**
 * 合同情况看板（B55，docs/02_业务建模/35“补充：BE-13…”）的取数。每个组件是一份候选行（id / employee_id / org_id /
 * creator_id / group_key），先套看板筛选、再叠加 DEC-177 可见谓词（boardRows）；分组计数与分页明细都从这一份行集取，
 * 数字 = 明细条数。签署情况三个分组组件在可见谓词之后按（组 × 员工）去重，数字是人数（F-387）。
 * - 变动统计：已生效的初签 / 变更 / 续签 / 终止申请单，日期取生效日（终止取实际终止日）；更正（edit）与在途单不计；
 * - 签署情况：asOf 当天有效（contractInForce，与时点花名册同一谓词）、本人当天在职的合同（🟡 推测口径，见 PR 假设）；
 * - 3.1.17：人事看板 contractExpiring30 的候选集（indicatorRows），只再套看板筛选。
 */
import { sql, type Tx } from '@italent/db';
import {
  CONTRACT_BOARD_COMPONENTS,
  CONTRACT_BOARD_TOP_COMPANIES,
  SEGMENT_NONE,
  TERM_TYPE_LABELS,
} from '@italent/domain';
import type { ContractBoardCode } from '@italent/domain';
import { inArray, isNotNull, isNull, notInArray, type SQL } from 'drizzle-orm';
import { contractInForce } from '../contracts/queries.js';
import { rowsOf } from '../employment/read-model.js';
import { unavailableBoardSelection, type BoardQuery } from './board-query.js';
import { CONTRACT_TERM_TYPES, type ContractField, type ContractSource } from './contract-board-query.js';
import { ratio } from './hr-structure-board.js';
import { employmentVisible, indicatorRows, inServiceFrom, pageRows, type DashboardAsOf } from './hr-dashboard.js';

export interface ContractBoardFilter {
  readonly changeFrom: string;
  readonly changeTo: string;
}
export interface ContractBoardContext {
  readonly a: DashboardAsOf;
  readonly filter: ContractBoardFilter;
  readonly query: BoardQuery<ContractField, ContractSource>;
}

/** 字段条件都作用于同一合同记录或申请单；SQL 的 NOT IN 在 WHERE 中排除 NULL。 */
function filtered(k: SQL, { conditions }: ContractBoardContext['query']): SQL {
  const fields: Record<ContractField, SQL> = {
    companyId: sql`${k}.company_id`,
    typeId: sql`${k}.type_id`,
    termType: sql`${k}.term_type`,
  };
  return sql.join(
    [
      sql`true`,
      ...conditions.map((condition) => {
        const field = fields[condition.field];
        if ('values' in condition) {
          const values = [...condition.values];
          return condition.op === 'eq' ? inArray(field, values) : notInArray(field, values);
        }
        return condition.op === 'is_empty' ? isNull(field) : isNotNull(field);
      }),
    ],
    sql` AND `,
  );
}

const CHANGE_OPERATIONS = {
  changeCreate: 'create',
  changeChange: 'change',
  changeRenew: 'renew',
  changeTerminate: 'terminate',
} as const;

function changes({ a, filter, query }: ContractBoardContext, operation: string): SQL {
  return sql`SELECT q.id, q.employee_id, NULL::uuid AS org_id, q.created_by AS creator_id, NULL::text AS group_key
    FROM contract_requests q WHERE q.tenant_id=${a.tenantId} AND q.status='effective' AND q.operation=${operation}
      AND CASE WHEN q.operation='terminate' THEN q.actual_termination_date ELSE q.effective_date END
        BETWEEN ${filter.changeFrom}::date AND ${filter.changeTo}::date
      AND ${filtered(sql`q`, query)}`;
}

const SIGN_GROUPS = {
  signByCompany: sql`m.company_id::text`,
  signByType: sql`m.type_id::text`,
  signByTermType: sql`COALESCE(m.term_type, ${SEGMENT_NONE})`,
} satisfies Record<ContractSource, SQL>;

function signed({ a, query }: ContractBoardContext): SQL {
  return sql`SELECT k.id, k.employee_id, NULL::uuid AS org_id, k.created_by AS creator_id,
      k.effective_date, k.company_id, k.type_id, k.term_type
    FROM contract_records k WHERE k.tenant_id=${a.tenantId} AND ${contractInForce(sql`k`, a.asOf)}
      AND ${filtered(sql`k`, query)}
      AND EXISTS (SELECT 1 ${inServiceFrom(a, sql`r.employee_id=k.employee_id`)})`;
}

/** 3.1.17：人事看板第 6 项的同一候选集（已按范围裁剪），再套看板筛选。 */
function expiring({ a, query }: ContractBoardContext): SQL {
  return sql`SELECT m.id, m.employee_id, m.org_id, NULL::uuid AS creator_id, NULL::text AS group_key
    FROM (${indicatorRows('contractExpiring30', a)}) m
    JOIN contract_records k ON k.tenant_id=${a.tenantId} AND k.id=m.id
    WHERE ${filtered(sql`k`, query)}`;
}

export function isGroupedContractComponent(code: ContractBoardCode): code is ContractSource {
  return Object.hasOwn(SIGN_GROUPS, code);
}

function visibleSigned(x: ContractBoardContext): SQL {
  return sql`SELECT m.* FROM (${signed(x)}) m WHERE ${employmentVisible(x.a, sql`m`)}`;
}

/** F-608 §5.1：在当前字段条件及范围下验证全部来源，先于联动和前 10 截断。 */
export async function requireContractLinkage(tx: Tx, x: ContractBoardContext) {
  if (!x.query.linkage.length) return;
  const checks = x.query.linkage.map(({ source, points }) => {
    const key = SIGN_GROUPS[source];
    return sql`SELECT count(DISTINCT ${key}) = ${points.length}::int AS visible FROM visible_signed m
      WHERE ${inArray(
        key,
        points.map(({ group }) => group),
      )}`;
  });
  const result = rowsOf<{ visible: boolean }>(
    await tx.execute(sql`WITH visible_signed AS (${visibleSigned(x)}) ${sql.join(checks, sql` UNION ALL `)}`),
  );
  if (!result.every(({ visible }) => visible)) unavailableBoardSelection();
}

/**
 * 组件的候选集（可只取一组）：范围裁剪只在这里做一次（3.1.17 的候选集本身已裁剪）。计数与明细共用这一个入口。
 * 签署情况按人计（规格 35 B55“F-387 补”）：先裁剪再按（组 × 员工）去重——同一员工同组多份有效合同只计 1 人、
 * 明细 1 行，取生效日最新、同日取 id 较大的那份；落在不同组时各组各计 1，所以组件合计（各组之和）可因维度而异。
 */
function boardRows(code: ContractBoardCode, x: ContractBoardContext, group?: string, signingBase?: SQL): SQL {
  if (code === '3.1.17') return expiring(x);
  if (!isGroupedContractComponent(code)) {
    const rows = changes(x, CHANGE_OPERATIONS[code]);
    return sql`SELECT m.id, m.employee_id, m.org_id, m.group_key FROM (${rows}) m
      WHERE ${employmentVisible(x.a, sql`m`)}`;
  }
  const key = SIGN_GROUPS[code];
  const predicates = [group === undefined ? sql`true` : sql`${key}=${group}`];
  for (const { source, points } of x.query.linkage) {
    if (source !== code)
      predicates.push(
        inArray(
          SIGN_GROUPS[source],
          points.map((point) => point.group),
        ),
      );
  }
  return sql`SELECT DISTINCT ON (group_key, m.employee_id) m.id, m.employee_id, m.org_id, ${key} AS group_key
    FROM (${signingBase ?? visibleSigned(x)}) m WHERE ${sql.join(predicates, sql` AND `)}
    ORDER BY group_key, m.employee_id, m.effective_date DESC, m.id DESC`;
}

export function contractBoardPage(
  tx: Tx,
  code: ContractBoardCode,
  x: ContractBoardContext,
  group: string | undefined,
  page: { readonly limit: number; readonly offset: number },
) {
  return pageRows(tx, boardRows(code, x, group), page);
}

interface Named {
  readonly id: string;
  readonly name: string;
}
async function masterNames(tx: Tx, tenantId: string, table: 'contract_companies' | 'contract_types') {
  const rows = rowsOf<Named>(
    await tx.execute(sql`SELECT id::text, name FROM ${sql.identifier(table)} WHERE tenant_id=${tenantId}`),
  );
  return new Map(rows.map((row) => [row.id, row.name]));
}

/** 8 个组件：一条语句按组件、分组计数（同一快照），再按组件形态装配。 */
export async function contractBoardComponents(tx: Tx, x: ContractBoardContext) {
  const signingBase = sql`SELECT * FROM visible_signed`;
  const parts = CONTRACT_BOARD_COMPONENTS.map(
    ({ code }) => sql`SELECT ${code} AS code, b.group_key AS "group", count(*)::int AS count
      FROM (${boardRows(code, x, undefined, signingBase)}) b GROUP BY b.group_key`,
  );
  const counts = rowsOf<{ code: ContractBoardCode; group: string | null; count: number }>(
    await tx.execute(sql`WITH visible_signed AS (${visibleSigned(x)}) ${sql.join(parts, sql` UNION ALL `)}`),
  );
  const companies = await masterNames(tx, x.a.tenantId, 'contract_companies');
  const types = await masterNames(tx, x.a.tenantId, 'contract_types');
  const labels: Record<string, (key: string) => string> = {
    signByCompany: (key) => companies.get(key) ?? key,
    signByType: (key) => types.get(key) ?? key,
    signByTermType: (key) => TERM_TYPE_LABELS[key] ?? '空',
  };
  return CONTRACT_BOARD_COMPONENTS.map((component) => {
    const own = counts.filter((row) => row.code === component.code);
    const value = own.reduce((sum, row) => sum + Number(row.count), 0);
    if (!isGroupedContractComponent(component.code)) return { ...component, value, groups: null };
    const label = labels[component.code]!;
    let groups = own
      .map((row) => ({ key: row.group!, label: label(row.group!), count: Number(row.count) }))
      .sort((p, q) => q.count - p.count || p.label.localeCompare(q.label, 'zh') || p.key.localeCompare(q.key));
    if (component.code === 'signByCompany')
      return {
        ...component,
        value,
        groups: groups
          .slice(0, CONTRACT_BOARD_TOP_COMPANIES)
          .map((group) => ({ ...group, ratio: ratio(group.count, value) })),
      };
    // 期限类型三种 + 空全列（零值也列出）
    if (component.code === 'signByTermType')
      groups = [...CONTRACT_TERM_TYPES, SEGMENT_NONE].map(
        (key) => groups.find((group) => group.key === key) ?? { key, label: label(key), count: 0 },
      );
    return { ...component, value, groups };
  });
}
