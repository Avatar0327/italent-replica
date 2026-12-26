import type { ImportObject, Authority } from './import-authority.js';
import type { importRowResults, Tx } from '@italent/db';
import type { Authorizer } from '../../authorization.js';
import type { TenantContext } from '../../tenant-context.js';

export interface ImportReader extends TenantContext {
  authorize: Authorizer;
  clock: () => Date;
  kinds: ImportKindRegistry;
}

export type ImportKind = 'exit' | 'onboard' | 'assignment' | 'tenant';

// DEC-1536：行号和列字母与 Excel 及 errors[].column 一致。
export type ImportSourceRow = { rowNo: number; values: Record<string, string> };
export type ImportFileColumn = { letter: string; title: string } & (
  { object: string; field: string } | { object: null; field: null }
);

interface ImportContext {
  readonly tx: Tx;
  readonly tenantId: string;
  readonly batchId: string;
  readonly submittedBy: string;
}

type Row = typeof importRowResults.$inferSelect;
type Read = (object: ImportObject) => Promise<Authority>;
type Conflict = { key: unknown; summary: Record<string, unknown>; overwriteFields: readonly string[] };

// F-645 §9.1 提交单元由处理器组织，可以是行、员工组或块。
export interface ImportKindHandler {
  readonly kind: ImportKind;
  readonly columns: readonly string[];
  // 仅非业务列可显式登记双 null。未提供此方法的类型没有下载入口。
  fileColumns?(sheet: string): readonly ImportFileColumn[];
  parseRow(row: Readonly<Record<string, unknown>>): unknown;
  precheckUnit(context: ImportContext, unit: unknown): Promise<void>;
  writeUnit(context: ImportContext, unit: unknown): Promise<void>;
  authorize(context: ImportContext): Promise<boolean>;
  // §8.1、DEC-1509：按现权返回可覆盖行，缺省全部拒绝。S1b / S2 的 writeUnit 在写入事务内再次判权。
  canOverwrite?(tx: Tx, viewer: ImportReader, rows: readonly Row[]): Promise<readonly Pick<Row, 'sheet' | 'rowNo'>[]>;
  canReadTenantResults?(tx: Tx, viewer: ImportReader): Promise<boolean>;
  // DEC-1485：列全行目标、门禁来源和键域对象，不含仅供 DEC-1456 引用解析的对象。
  readObjects?: readonly ImportObject[];
  object?(row: Row): ImportObject;
  // §8.4 写入方（S1b / S2）保证一个审计事件只登记一条 import_audit_links。
  overwriteObject?(targetType: string): ImportObject | undefined;
  // 按查看人当前字段权返回编码，无权时只隐去编码。
  targetCode?(tx: Tx, viewer: ImportReader, targetType: string, targetId: string): Promise<string | null>;
  referencesVisible?(row: Row, column: string | null, read: Read): Promise<boolean>;
  // 返回当前查看人有权看的键、摘要和字段名。
  conflict?(tx: Tx, viewer: ImportReader, row: Row): Promise<Conflict>;
  reasonText(reason: string): string;
  purge(tx: Tx, tenantId: string, batchIds: readonly string[]): Promise<void>;
}

export class ImportKindRegistry {
  private readonly handlers = new Map<string, ImportKindHandler>();

  register(handler: ImportKindHandler): void {
    if (handler.kind === 'exit') throw new Error('Import kind exit is reserved for built-in purge');
    if (this.handlers.has(handler.kind)) throw new Error(`Duplicate import handler: ${handler.kind}`);
    this.handlers.set(handler.kind, handler);
  }

  get(kind: string): ImportKindHandler {
    const handler = this.handlers.get(kind);
    if (!handler) throw new Error(`Unregistered import kind: ${kind}`);
    return handler;
  }

  kinds(): string[] {
    return [...this.handlers.keys()];
  }
}
