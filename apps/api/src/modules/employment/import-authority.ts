import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import type { JobKind } from '../job/metadata.js';
import { authorizeInTransaction } from '../permission/module-access.js';
import type { ImportReader } from './import-kind.js';

export type ImportObject =
  | JobKind
  | 'organization'
  | 'job_namespace'
  | 'management_unit'
  | 'employee'
  | 'profile'
  | 'education'
  | 'hire'
  | 'transfer'
  | 'regularization'
  | 'org_adjustment'
  | 'transfer_request'
  | 'regularization_request'
  | 'probation_assessment'
  | 'regularization_assessment';
type Purpose = 'precheck' | 'execute' | 'view';
export interface Authority {
  readonly keyDomainAll: boolean;
  readonly writeKeys: ReadonlySet<string>;
  scopePredicate(target: { id: string } | { detailFields: readonly string[] }): Promise<boolean>;
}
type Resolve = (tx: Tx, ctx: ImportReader, purpose: Purpose) => Promise<Authority>;

export class ImportAuthorities {
  private readonly handlers = new Map<ImportObject, Resolve>();
  register(object: ImportObject, resolve: Resolve) {
    if (this.handlers.has(object)) throw new Error(`重复登记导入对象：${object}`);
    this.handlers.set(object, resolve);
  }
  get(object: ImportObject) {
    const handler = this.handlers.get(object);
    if (!handler) throw new AppError('FORBIDDEN', '未登记导入对象');
    return handler;
  }
}

export type ImportViewer = ImportReader & { authorities: ImportAuthorities };
export async function importAuthority(tx: Tx, ctx: ImportViewer, object: ImportObject, purpose: Purpose) {
  return ctx.authorities.get(object)(tx, { ...ctx, authorize: authorizeInTransaction(ctx.authorize, tx) }, purpose);
}
