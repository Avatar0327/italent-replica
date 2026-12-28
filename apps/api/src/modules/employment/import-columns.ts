import type { Tx } from '@italent/db';
import { getModuleViewableFieldsInTransaction } from '../permission/module-access.js';
import type { ImportViewer } from './import-authority.js';
import type { ImportFileColumn, ImportKindHandler } from './import-kind.js';
import { REASON_DISCLOSURE } from './import-reasons.js';

type SheetColumns = { columns: readonly ImportFileColumn[]; visible: ReadonlySet<string> };

// DEC-1536② 每次读取只在当前租户事务内复用对象字段权，同一个列号在不同 sheet 上可以指向不同字段。
export function importColumnAccess(tx: Tx, ctx: ImportViewer, handler: ImportKindHandler) {
  const rights = new Map<string, ReadonlySet<string> | undefined>();
  const sheets = new Map<string, SheetColumns>();
  return async (sheet: string): Promise<SheetColumns> => {
    const cached = sheets.get(sheet);
    if (cached) return cached;
    const columns = handler.fileColumns?.(sheet) ?? [];
    const visible = new Set<string>();
    for (const { letter, object, field } of columns) {
      if (!/^[A-Z]{1,3}$/.test(letter)) continue;
      if (object === null && field === null) visible.add(letter);
      else if (object && field) {
        if (!rights.has(object)) rights.set(object, await getModuleViewableFieldsInTransaction(ctx, ctx, object, tx));
        if (rights.get(object)?.has(field)) visible.add(letter);
      }
    }
    const plan = { columns, visible };
    sheets.set(sheet, plan);
    return plan;
  };
}

const fieldReasons = new Set(['REF_NOT_FOUND', 'FIELD_WRITE_FORBIDDEN', 'IGNORED_ON_OVERWRITE']);

// DEC-1537① 本行和回滚归因共用。将来按原因码筛选或计数时，必须用本函数裁剪后的码。
export function visibleReason(visible: ReadonlySet<string>, reason: string, column?: string | null) {
  if (column !== null && column !== undefined) return visible.has(column) ? reason : 'FIELD_HIDDEN';
  const rule = REASON_DISCLOSURE.get(reason);
  if (rule === 'file' || rule === 'reference' || fieldReasons.has(reason)) return 'FIELD_HIDDEN';
  return reason;
}
