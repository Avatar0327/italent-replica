import { eq, employmentEmployees, sql, type Db, type Tx } from '@italent/db';
import { onboardFileColumns } from '@italent/domain';
import { expect } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { drainImports, exitImportIdle } from '../../apps/api/src/modules/employment/exit-import-worker.js';
import { ImportKindRegistry, type ImportKindHandler } from '../../apps/api/src/modules/employment/import-kind.js';
import { onboardConflict } from '../../apps/api/src/modules/employment/onboard-conflict.js';
import { onboardImportHandler } from '../../apps/api/src/modules/employment/onboard-worker.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { codes, objects, type Cells, type Person, type row } from './AC-IMP-ONB-precheck-support.js';
import { writeWorld } from './AC-IMP-ONB-write-support.js';
import { tenantApi } from './support/tenant-api.js';

type Rows = ReturnType<typeof row>[];
type Step = (rowNo: number, tx: Tx) => Promise<unknown> | void;
/** 真实处理器前后的插入点，与该行写入同一事务：before 抛普通错误就是“写到一半进程没了”，after 随本行一起提交。 */
export interface Hooks {
  claim?: (tx: Tx) => Promise<unknown>;
  before?: Step;
  after?: Step;
}
export const crashAt = (at: number): Step => {
  return (rowNo) => {
    if (rowNo === at) throw new Error('模拟中断');
  };
};
/** 一行的结果写成一句话：成功只有状态，失败带列号和原因码，没有列号的写“无列号”。 */
const said = (r: { status: string; errors: unknown }) => {
  const errors = r.errors as { column: string | null; reason: string }[];
  return [r.status, ...errors.map(({ column, reason }) => `${column ?? '无列号'} ${reason}`)].join(' ');
};
export const OK = 'succeeded';
export const STOPPED = 'failed 无列号 SUBMITTER_FORBIDDEN';
export const SYSTEM = 'failed 无列号 SYSTEM_ERROR';
export const MANAGER_FAILED = 'failed AB MANAGER_ROW_FAILED';
export const MANAGER_INVALID = 'failed AB VALIDATION_FAILED';

/** 批次由真实预检生成、走真实执行接口入队，再由真实执行循环处理；处理器读取侧的可选方法归第 6 片，这里自己登记。 */
export async function workerWorld(db: Db) {
  const x = await writeWorld(db);
  const { ctx, run } = x;
  const { tenantId, userId, clock, authorities } = ctx;
  const hooks: Hooks = {};
  const timezone = async (tx: Tx) =>
    rowsOf<{ zone: string }>(await tx.execute(sql`SELECT current_tenant_timezone() AS zone`))[0]!.zone;

  /** 一套执行端：同一个处理器挂到一个注册表和一套接口上。授权器可换，用来造“提交人看不到某人”。 */
  const engine = (authorize: Authorizer = ctx.authorize) => {
    const kinds = new ImportKindRegistry();
    const handler = onboardImportHandler({ authorize, clock, kinds, timezone });
    const wrapped: ImportKindHandler = {
      ...handler,
      object: () => 'employee',
      readObjects: objects,
      fileColumns: onboardFileColumns,
      canOverwrite: async (_tx, _viewer, rows) => rows,
      conflict: onboardConflict,
      async authorize(context) {
        // 接口入口也走这个判定；插入点只认已经领到、正在执行的批次
        const [running] = rowsOf(
          await context.tx.execute(sql`SELECT id FROM exit_import_batches
            WHERE id=${context.batchId} AND status='running'`),
        );
        if (running) await hooks.claim?.(context.tx);
        return handler.authorize(context);
      },
      async writeUnit(context, unit) {
        const [rowNo] = (unit as { rowNos: number[] }).rowNos;
        await hooks.before?.(rowNo!, context.tx);
        await handler.writeUnit(context, unit);
        await hooks.after?.(rowNo!, context.tx);
      },
    };
    kinds.register(wrapped);
    const api = tenantApi(db, { authorize: ctx.authorize, clock, imports: { kinds, authorities } });
    return { kinds, handler, wrapped, api };
  };
  const main = engine();

  type Engine = ReturnType<typeof engine>;
  const send = async (on: Engine, method: 'GET' | 'PUT' | 'POST', path: string, body?: object) => {
    const response = await on.api.request(method, '/api/tenant/imports/batches/' + path, {
      ...{ user: userId, tenant: tenantId, body },
    });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    return (await response.json()) as { revision: number; items: { rowNo: number; errors: object[] }[] };
  };
  /** 只预检；decisions 给冲突行做决定。 */
  const precheck = async (rows: Rows, decisions: Record<number, 'skip' | 'overwrite'> = {}) => {
    const { batchId } = await x.precheck(rows);
    const list = Object.entries(decisions).map(([n, decision]) => ({ sheet: '人员', rowNo: Number(n), decision }));
    if (list.length) await send(main, 'PUT', batchId + '/decisions', { revision: 1, decisions: list });
    return batchId;
  };
  const facts = async (batchId: string) => {
    const { batch, rows } = await x.facts(batchId);
    const results = Object.fromEntries(rows.map((r) => [r.rowNo, said(r)]));
    const targets = Object.fromEntries(rows.map((r) => [r.rowNo, r.targetId]));
    const { status, lastError, attempts, revision, createdCount, errorRowCount } = batch;
    return {
      status,
      lastError,
      attempts,
      revision,
      createdCount,
      errorRowCount,
      results,
      targets,
      raw: { batch, rows },
    };
  };
  const execute = async (batchId: string, on: Engine = main) => {
    const { revision } = await facts(batchId);
    await send(on, 'POST', batchId + '/execute', { revision });
    await exitImportIdle(db);
    return facts(batchId);
  };
  const importRows = async (rows: Rows, decisions?: Record<number, 'skip' | 'overwrite'>) =>
    execute(await precheck(rows, decisions));
  /** 上一个执行者的租约到期，新执行者接管。 */
  const expire = (batchId: string) =>
    run((tx) =>
      tx.execute(sql`UPDATE exit_import_batches SET lease_until=now() - interval '1 second'
        WHERE id=${batchId} AND status='running'`),
    );
  const drain = async (batchId: string, on: Engine = main) => {
    await expire(batchId);
    await drainImports(db, tenantId, on.kinds);
  };
  const takeOver = async (batchId: string, on: Engine = main) => {
    await drain(batchId, on);
    return facts(batchId);
  };
  /** 已提交执行、一行还没处理：领批时就中断。之后用 drain / takeOver 单独跑执行循环。 */
  const queue = async (batchId: string) => {
    hooks.claim = () => Promise.reject(new Error('模拟中断'));
    const waiting = await execute(batchId);
    hooks.claim = undefined;
    expect(waiting).toMatchObject({ status: 'running', createdCount: 0, attempts: 1 });
  };
  /** 提交人在结果页看到的各行错误。 */
  const seen = async (batchId: string, on: Engine = main) => {
    const { items } = await send(on, 'GET', batchId + '/rows');
    return Object.fromEntries(items.map(({ rowNo, errors }) => [rowNo, errors]));
  };

  /** 按工号找人：没建就是 null；managerId 取入职记录上的直接上级。 */
  const find = async (code: string) => {
    const ids = await run(async (tx) =>
      rowsOf<{ id: string }>(
        await tx.execute(sql`SELECT id FROM employment_employees
          WHERE tenant_id=${tenantId} AND lower(code)=lower(${code})`),
      ),
    );
    expect(ids.length, '同一工号不得有两个人').toBeLessThan(2);
    if (!ids.length) return null;
    const { records, mappings } = await x.person(ids[0]!.id);
    return {
      id: ids[0]!.id,
      managerId: records[0]?.directManagerId ?? null,
      sources: mappings.map((m) => m.sourceCode),
    };
  };
  const found = async (code: string) => {
    const person = await find(code);
    expect(person, '应已建人：' + code).not.toBeNull();
    return person!;
  };
  const manager = async (code: string) => (await found(code)).managerId;
  const idOf = async (code: string) => (await found(code)).id;

  const setup = tenantApi(db, { clock });
  /** 走现有业务入口给库内人员办一项业务。 */
  const step = async (id: string, body: object) => {
    const [employee] = await run((tx) => tx.select().from(employmentEmployees).where(eq(employmentEmployees.id, id)));
    return x.business(id, employee!.revision, body);
  };
  const fields = { employType: 'internal', departmentId: x.orgId };
  const later = {
    /** 先离职，再登记待入职，最后取消入职。 */
    async cancelEntry(id: string) {
      await step(id, { kind: 'leave', lastWorkDate: '2026-09-05' });
      const entry = { kind: 'rehire', pendingEntry: true, effectiveDate: '2026-09-10', fields };
      const added = (await step(id, entry)) as { id: string; revision: number };
      const path = `/api/tenant/employment/pending-entries/${added.id}/cancel`;
      const options = { user: userId, tenant: tenantId, ifMatch: added.revision, body: {} };
      const response = await setup.request('POST', path, options);
      expect(response.status, await response.clone().text()).toBe(200);
    },
    /** 入职日改到 09-25：任职记录的日期不能直接改，离职后按新日期重新入职。 */
    async enterLater(id: string) {
      await step(id, { kind: 'leave', lastWorkDate: '2026-09-05' });
      await step(id, { kind: 'rehire', effectiveDate: '2026-09-25', fields });
    },
  };

  /** 中途收权，直接在传入的事务里改权限表，随那一行一起提交。每个收权用例各用一个世界，不还原。 */
  const own = (object: Person) => sql`tenant_id=${tenantId} AND profile_id=${x.profileId}
    AND object_code=${codes[object]}`;
  const take = {
    object: (tx: Tx, object: Person = 'employee') =>
      tx.execute(sql`DELETE FROM permission_profile_objects WHERE ${own(object)}`),
    button: (tx: Tx, object: Person = 'employee') =>
      tx.execute(sql`DELETE FROM permission_profile_buttons WHERE ${own(object)}`),
    scope: (tx: Tx, object: Person = 'employee') =>
      tx.execute(sql`UPDATE permission_identity_scopes SET see_all=false
        WHERE tenant_id=${tenantId} AND profile_id=${x.profileId} AND target_code=${codes[object]}`),
    /** 移出租户：提交人不再是有效成员，授权行原样留着。 */
    async member(tx: Tx) {
      const gone = await tx.execute(sql`UPDATE tenant_memberships SET status='revoked'
        WHERE tenant_id=${tenantId} AND user_id=${userId} AND status='active' RETURNING user_id`);
      expect(rowsOf(gone)).toHaveLength(1);
    },
    async edit(tx: Tx, object: Person, field: string) {
      const gone = await tx.execute(sql`DELETE FROM permission_profile_fields
        WHERE ${own(object)} AND field_code=${field} RETURNING field_code`);
      expect(rowsOf(gone)).toHaveLength(1);
      await tx.execute(sql`INSERT INTO permission_profile_fields
        (tenant_id,profile_id,object_code,field_code,can_view,can_edit)
        VALUES (${tenantId},${x.profileId},${codes[object]},${field},true,false)`);
    },
  };

  return {
    ...{
      ...x,
      hooks,
      engine,
      main,
      precheckRows: precheck,
      results: facts,
      execute,
      importRows,
      takeOver,
      drain,
      queue,
    },
    ...{ seen, find, manager, idOf, step, later, take },
  };
}
export type WorkerWorld = Awaited<ReturnType<typeof workerWorld>>;
export type { Cells };
