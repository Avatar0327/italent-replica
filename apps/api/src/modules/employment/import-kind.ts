import type { Tx } from '@italent/db';
import type { Authorizer } from '../../authorization.js';
import type { TenantContext } from '../../tenant-context.js';

export interface ImportReader extends TenantContext {
  authorize: Authorizer;
  clock: () => Date;
  kinds: ImportKindRegistry;
}

export type ImportKind = 'exit' | 'onboard' | 'assignment' | 'tenant';

interface ImportContext {
  readonly tx: Tx;
  readonly tenantId: string;
  readonly batchId: string;
  readonly submittedBy: string;
}

// F-645 §9.1 提交单元由处理器组织，可以是行、员工组或块。
export interface ImportKindHandler {
  readonly kind: ImportKind;
  readonly columns: readonly string[];
  parseRow(row: Readonly<Record<string, unknown>>): unknown;
  precheckUnit(context: ImportContext, unit: unknown): Promise<void>;
  writeUnit(context: ImportContext, unit: unknown): Promise<void>;
  authorize(context: ImportContext): Promise<boolean>;
  canReadTenantResults?(tx: Tx, viewer: ImportReader): Promise<boolean>;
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
