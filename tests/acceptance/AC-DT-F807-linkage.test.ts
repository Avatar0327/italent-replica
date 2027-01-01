/**
 * F-807 联动子项（DEC-1641）：职责转交子项的失败原因按读者遮，读取与重试一致；兼职、社保子项逐字不变。
 * 库里与审计仍存具体原因；数据变更日志对看不到 dutyTransfer 字段的人整条不返回（DEC-1642③）。
 */
import { AppError } from '@italent/api';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import {
  registerTransferPartTimePort,
  resetTransferPartTimePortForTest,
} from '../../apps/api/src/modules/transfer/linkage/part-time.js';
import { type LinkageItem, type LinkageView, linkageWorld } from './AC-LNK-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import {
  body,
  DATA_CHANGES,
  DUTY_FAILURE,
  DUTY_REASONS,
  DUTY_RECORDS,
  EMPLOYMENT,
  expectNoSpecificReason,
  GENERAL_FAILURE,
  type Reader,
  realPermission,
  realReader,
} from './AC-DT-F807-support.js';

const database = useTestDb();
const PART_TIME_FAILURE = { code: 'CONFLICT', message: '兼职记录已变更', rule: 'PART_TIME_CHANGED' };
const INSURANCE_FAILURE = { code: 'CONFLICT', message: '合成社保档案已变更', rule: 'INSURANCE_ARCHIVE_CHANGED' };
afterEach(() => resetTransferPartTimePortForTest());

/** 真实端口由 createApp 装配时登记，所以每建完一个应用都要重新登记替身（同 AC-LNK-01-06）。 */
const failPartTime = () =>
  registerTransferPartTimePort({
    exists: async () => true,
    end: async () => {
      throw new AppError('CONFLICT', PART_TIME_FAILURE.message, { reason: PART_TIME_FAILURE.rule });
    },
  });

/** 直接调动生效前下属改汇报、组织换负责人：两条职责转交与一条兼职都失败，调动照常生效。 */
async function failedTransfer(label: string) {
  const w = await linkageWorld(database().db, label);
  failPartTime();
  const tenantId = w.session.tenant.id;
  const mover = await w.hire('合成调动人');
  await w.setHead(w.from, mover.employee.id);
  const subordinate = await w.hire('合成下属', { directManagerId: mover.employee.id });
  const receiver = await w.hire('合成接收人');
  const other = await w.hire('合成另一负责人');
  const business = await w.saved(
    await w.transfer(mover, {
      mode: 'direct',
      submit: false,
      linkage: {
        dutyTransfer: {
          subordinates: [{ employeeId: subordinate.employee.id, receiverId: receiver.employee.id, relation: 'direct' }],
          orgRoles: [{ orgId: w.from.id, role: 'person_in_charge', receiverId: receiver.employee.id }],
        },
        partTimes: [{ recordId: crypto.randomUUID() }],
      },
    }),
  );
  const record = await w.business(subordinate.hire.id);
  const moved = await w.session.request('PATCH', `/records/${subordinate.hire.id}`, {
    ifMatch: record.revision,
    body: { fields: { directManagerId: other.employee.id } },
  });
  expect(moved.status, await moved.clone().text()).toBe(200);
  await w.setHead(w.from, other.employee.id);
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ activated: [business.id], errors: [] });
  const query = <T>(statement: ReturnType<typeof sql>) =>
    withTenant(w.db, tenantId, async (tx) => resultRows<T>(await tx.execute(statement)));
  // 社保档案子项的真实失败要另配参保方案，这里按子项表结构补一条失败行（可信夹具，只验读取投影）。
  await query(sql`INSERT INTO transfer_linkage_items(tenant_id,employee_id,business_id,line_no,item_type,
      effective_date,status,attempt_count,failure_code,failure_message,failure_rule)
    VALUES (${tenantId},${mover.employee.id}::uuid,${business.id}::uuid,99,'insurance_archive','2026-10-10',
      'failed',1,${INSURANCE_FAILURE.code},${INSURANCE_FAILURE.message},${INSURANCE_FAILURE.rule})`);
  const stored = () =>
    query<{ type: string; rule: string; message: string; attempts: number }>(sql`SELECT item_type AS type,
      failure_rule AS rule, failure_message AS message, attempt_count AS attempts FROM transfer_linkage_items
      WHERE tenant_id=${tenantId} AND business_id=${business.id}::uuid AND item_type LIKE 'duty%' ORDER BY item_type`);
  const clock = () => new Date('2026-10-10T02:00:00Z');
  const permission = await realPermission(w.db, w.session.tenant, w.session.user, clock);
  failPartTime();
  return { w, query, stored, permission, business, tenantId, path: `${EMPLOYMENT}/transfers/${business.id}/linkage` };
}

const STORED = (attempts: number) => [
  {
    type: 'duty_org_role',
    rule: 'TRANSFER_ORG_ROLE_NOT_HELD',
    message: DUTY_REASONS.TRANSFER_ORG_ROLE_NOT_HELD,
    attempts,
  },
  {
    type: 'duty_subordinate',
    rule: 'TRANSFER_SUBORDINATE_NOT_REPORTING',
    message: DUTY_REASONS.TRANSFER_SUBORDINATE_NOT_REPORTING,
    attempts,
  },
];

describe('F-807（DEC-1641）调动联动子项', () => {
  it('读取：看得到转交内容的人给统一文案，看不到的整块不返回；兼职、社保原因两类读者都不变', async () => {
    const f = await failedTransfer('f807-link-read');
    for (const deny of [[], ['dutyTransfer']]) {
      const read = await realReader(f.permission, `f807-read-${deny.length}`, { deny });
      const { text, value } = await body<LinkageView & { insuranceArchive: LinkageItem }>(await read('GET', f.path));
      expectNoSpecificReason(text);
      if (deny.length) expect(value.dutyTransfer).toBeNull();
      else {
        expect(value.dutyTransfer).toMatchObject({ total: 2, failedCount: 2 });
        expect(value.dutyTransfer!.items.map((item) => item.failure)).toEqual([DUTY_FAILURE, DUTY_FAILURE]);
      }
      expect(value.partTimes.map((item) => item.failure)).toEqual([PART_TIME_FAILURE]);
      expect(value.insuranceArchive.failure).toEqual(INSURANCE_FAILURE);
    }
    expect(await f.stored()).toEqual(STORED(1));
  });

  /**
   * 重试响应过任职对象的通用字段裁剪（trimEmploymentResponse）：真实权限内核总给出字段集合，failure、itemType 等子项键
   * 不在任职字段目录里，所以无论看不看得到转交内容都只剩四个键；只有“字段不受限”的调用方会带出 failure。
   */
  it('重试后仍失败：真实权限下两类读者都拿不到失败原因；字段不受限时给统一文案；同键重放逐字节一致', async () => {
    const f = await failedTransfer('f807-link-retry');
    const full = await realReader(f.permission, 'f807-retry-full');
    const masked = await realReader(f.permission, 'f807-retry-none', { deny: ['dutyTransfer'] });
    const unrestricted: Reader = (method, path, options) =>
      f.w.session.request(method, path.slice(EMPLOYMENT.length), options);
    const items = (await body<LinkageView>(await full('GET', f.path))).value;
    const retry = async (read: Reader, item: LinkageItem, ifMatch: number) => {
      const send = () =>
        read('POST', `${EMPLOYMENT}/transfers/linkage-items/${item.id}/retry`, {
          ifMatch,
          body: {},
          idempotencyKey: `f807-${item.id}-${ifMatch}`,
        });
      const first = await body<LinkageItem>(await send());
      const replay = await body<LinkageItem>(await send());
      expect(replay.text).toBe(first.text);
      return first;
    };
    for (const item of [...items.dutyTransfer!.items, ...items.partTimes]) {
      for (const [turn, read] of [full, masked].entries()) {
        const { value } = await retry(read, item, item.revision + turn);
        expect(value).toEqual({
          id: item.id,
          status: 'failed',
          revision: item.revision + turn + 1,
          effectiveDate: item.effectiveDate,
        });
      }
      const { text, value } = await retry(unrestricted, item, item.revision + 2);
      const duty = item.itemType.startsWith('duty_');
      if (duty) expectNoSpecificReason(text);
      expect(value).toMatchObject({ attemptCount: 4, failure: duty ? DUTY_FAILURE : PART_TIME_FAILURE });
    }
    expect(await f.stored()).toEqual(STORED(4));
    const audits = await f.query<{ rule: string }>(sql`SELECT DISTINCT after->'failure'->>'rule' AS rule
      FROM audit_events WHERE tenant_id=${f.tenantId} AND action='transfer.linkage.item.failed'
      AND after->>'itemType' LIKE 'duty%' ORDER BY 1`);
    expect(audits.map((row) => row.rule)).toEqual(STORED(4).map((row) => row.rule));
  });

  it('来源为调动的转交记录：两个内容字段都看得到给统一文案，缺任一给通用提示', async () => {
    const f = await failedTransfer('f807-link-record');
    for (const [deny, failure] of [
      [[], DUTY_FAILURE],
      [['dutyType'], GENERAL_FAILURE],
      [['dutyDetails'], GENERAL_FAILURE],
    ] as const) {
      const read = await realReader(f.permission, `f807-rec-${deny[0] ?? 'full'}`, { deny });
      const { text, value } = await body<{ items: { source: number; failure: unknown }[] }>(
        await read('GET', DUTY_RECORDS),
      );
      expectNoSpecificReason(text);
      expect(value.items.map(({ source, failure: shown }) => ({ source, failure: shown }))).toEqual([
        { source: 3, failure },
        { source: 3, failure },
      ]);
    }
  });

  it('数据变更日志（DEC-1642③ 不遮）：只缺 dutyTransfer 字段的人，职责转交失败事件整条不返回', async () => {
    const f = await failedTransfer('f807-link-audit');
    const query = `${DATA_CHANGES}?action=transfer.linkage.item.failed`;
    type Logs = { items: { id: string; after?: { itemType?: string } }[] };
    const full = await realReader(f.permission, 'f807-audit-full', { auditor: true });
    const masked = await realReader(f.permission, 'f807-audit-none', { auditor: true, deny: ['dutyTransfer'] });
    const shown = (await body<Logs>(await full('GET', query))).value.items;
    const hidden = (await body<Logs>(await masked('GET', query))).value.items;
    expect(shown.length - hidden.length).toBe(2);
    const visible = new Set(hidden.map((log) => log.id));
    for (const log of shown.filter((item) => !visible.has(item.id))) {
      const detail = await full('GET', `${DATA_CHANGES}/${log.id}`);
      expect(await detail.text()).toMatch(/TRANSFER_(SUBORDINATE_NOT_REPORTING|ORG_ROLE_NOT_HELD)/);
      expect((await masked('GET', `${DATA_CHANGES}/${log.id}`)).status).toBe(404);
    }
    expectNoSpecificReason(JSON.stringify(hidden));
  });
});
