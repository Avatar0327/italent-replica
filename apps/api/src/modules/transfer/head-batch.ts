/** 审批中负责人联动只生成 HR 调动草稿。批量读取后按候选顺序复用单行表单规则。 */
import { sql, type Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { getCustomFieldsForInheritance } from '../employment/configuration.js';
import { requireScopedEmploymentObject } from '../employment/context.js';
import { prepareInheritance } from '../employment/inheritance.js';
import { transferCandidateRecords, rowsOf } from '../employment/read-model.js';
import type { EmploymentContext } from '../employment/types.js';
import { scopeSql } from '../permission/module-access.js';
import { requireHrTransferSources } from './access.js';
import { readTransferCatalog, readTransferSettings, resolveTransferForm } from './configuration.js';
import { normalizeTransferInput, requireTransferWrite } from './service.js';

function reuse<K, V>(load: (key: K) => Promise<V>) {
  const pending = new Map<K, Promise<V>>();
  return (key: K) => {
    const cached = pending.get(key);
    if (cached) return cached;
    const result = load(key);
    pending.set(key, result);
    return result;
  };
}

function once<T>(load: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () => (pending ??= load());
}

export async function prepareHeadTransferBatch(tx: Tx, ctx: EmploymentContext, ids: readonly string[], date: string) {
  const employees = await requireHrTransferSources(tx, ctx, ids);
  const { tenantId } = ctx;
  // 先判所有来源，再判经理。其余读取延迟到表单准备阶段，错误仍按原有顺序返回。
  const candidates = once(() => transferCandidateRecords(tx, tenantId, ids, date));
  const reads = {
    catalog: reuse((date: string) => readTransferCatalog(tx, tenantId, date)),
    form: reuse((id: string) => resolveTransferForm(tx, tenantId, id)),
  };
  const customFields = once(() => getCustomFieldsForInheritance(tx, tenantId));
  const settings = once(() => readTransferSettings(tx, tenantId));
  // requireTransferWrite 只按字段名判权。缓存键不含字段值，也不把不同候选的字段集合并起来。
  const writes = new Map<string, Promise<void>>();
  const allowedTargets = once(async () => {
    const scope = ctx.scope;
    if (!scope || scope.all) return new Set(ids);
    const targets = [...(await candidates())].flatMap(([id, record]) => {
      const org = record.current?.fields.departmentId;
      return org ? [{ id, org }] : [];
    });
    // 新建任职的创建人坐标是当前操作人；员工与目标部门仍用真实范围表达式。
    const allowed = scopeSql(scope, { person: sql`t.id`, org: sql`t.org`, creator: sql`${ctx.userId}::uuid` });
    const rows = rowsOf<{ id: string }>(
      await tx.execute(sql`
      SELECT t.id FROM jsonb_to_recordset(${JSON.stringify(targets)}::jsonb) t(id uuid, org uuid)
      WHERE ${allowed}
    `),
    );
    return new Set(rows.map(({ id }) => id));
  });

  return {
    async currentFields(employeeId: string) {
      return (await candidates()).get(employeeId)?.current?.fields;
    },
    async save(employeeId: string, raw: Record<string, unknown>) {
      const employee = employees.get(employeeId);
      if (!employee) throw new AppError('NOT_FOUND', '员工不存在');
      const input = await normalizeTransferInput(tx, ctx, raw, reads);
      const { fields, customFields: custom, ...metadata } = input.writable;
      const key = JSON.stringify([Object.keys(metadata), Object.keys(fields ?? {}), Object.keys(custom ?? {})]);
      if (!writes.has(key)) writes.set(key, requireTransferWrite(ctx, input));
      await writes.get(key);

      const record = (await candidates()).get(employeeId);
      const form = await reads.form(input.employment.formId);
      const prepared = await prepareInheritance(tx, ctx, { ...input.employment, employeeId }, undefined, undefined, {
        form,
        customFields: await customFields(),
        employee,
        predecessor: record?.predecessor ?? null,
      });
      const department = prepared.fields.departmentId;
      const config = await settings();
      const unrestricted = form.isStandard && config.unrestrictTargetDepartment;
      if (department && !unrestricted) {
        const known = department === record?.current?.fields.departmentId;
        if (!known || !(await allowedTargets()).has(employeeId)) {
          // 同一目标范围校验及 404 信封。保留表单给出不同目标部门时的逐行判定。
          await requireScopedEmploymentObject(tx, ctx, employeeId, department);
        }
      }
      return input;
    },
  };
}
