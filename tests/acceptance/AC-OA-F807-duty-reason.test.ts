/**
 * F-807 组织调整调动行的执行失败原因按读者遮（DEC-1641④）；变更合同的失败原因同口径（DEC-1639③，DEC-1631③），
 * 只带通用错误码的合同失败也一样（DEC-1647）；合同失败的原文只给相关合同字段都看得到的人（DEC-1651）。
 * 申请、审批、执行与读取都走真实权限内核；职责转交的失败由“审批后条件才变”自然造出。
 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { CONTRACT_OBJECT } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { E } from './AC-OA-exec-support.js';
import { BASE } from './AC-OA-head-support.js';
import { EMP, json, type RealSameDayWorld, realSameDayWorld } from './AC-OA-F601-permission-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import {
  body,
  DUTY_FAILURE,
  DUTY_HINT,
  DUTY_REASONS,
  DUTY_RECORDS,
  expectNoSpecificReason,
  GENERAL_FAILURE,
  GENERAL_HINT,
  type Reader,
  realReader,
} from './AC-DT-F807-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const DUTY = 'transferItems.dutyTransfer';
const CONTRACT = 'transferItems.contractChange';
const shown = (executionReason: string, executionMessage: string) => ({ executionReason, executionMessage });
const MASKED = { duty: shown('VALIDATION_FAILED', DUTY_HINT), general: shown('VALIDATION_FAILED', GENERAL_HINT) };

const stored = async (w: RealSameDayWorld, itemId: string) => {
  const rows = await w.read(async (tx) =>
    resultRows<Record<string, unknown>>(
      await tx.execute(sql`SELECT execution_result AS "executionResult", execution_reason AS "executionReason",
        execution_message AS "executionMessage" FROM org_adjustment_transfer_items WHERE id=${itemId}::uuid`),
    ),
  );
  return rows[0];
};

/** 明细分页里的那一行；单据详情不带明细，一并断言全文没有职责转交的具体原因。 */
async function itemOf(read: Reader, { id, itemId }: { id: string; itemId: string }) {
  expectNoSpecificReason((await body(await read('GET', `${BASE}/${id}`))).text);
  const page = await body<{ items: ({ id: string } & Record<string, unknown>)[] }>(
    await read('GET', `${BASE}/${id}/items/transfer`),
  );
  const row = page.value.items.find((item) => item.id === itemId)!;
  expect(row, page.text).toBeDefined();
  const { executionResult, executionReason, executionMessage, contractChange } = row;
  return { text: page.text, contractChange, outcome: { executionResult, executionReason, executionMessage } };
}

/** 审批通过后下属改汇报、组织换负责人：两张单各因职责转交失败；第三张没带职责转交，照常成功。 */
async function dutyWorld(label: string) {
  const w = await realSameDayWorld(database().db, label);
  const [mover, holder, plain] = [await w.hire(w.a, false), await w.hire(w.a, false), await w.hire(w.a, false)];
  const receiver = (await w.hire(w.b, false)).employeeId;
  const other = (await w.hire(w.b, false)).employeeId;
  const subordinate = (await w.hire(w.a, false, mover.employeeId)).employeeId;
  await w.seed.setOrgRoles(w.a, { head: holder.employeeId });
  const duty = (dutyTransfer: object) => ({ linkage: { dutyTransfer } });
  const reporting = await w.approved(
    mover.employeeId,
    duty({ subordinates: [{ employeeId: subordinate, receiverId: receiver, relation: 'direct' }], orgRoles: [] }),
  );
  const role = await w.approved(
    holder.employeeId,
    duty({ subordinates: [], orgRoles: [{ orgId: w.a, role: 'person_in_charge', receiverId: receiver }] }),
  );
  const without = await w.approved(plain.employeeId);
  const record = (await w.record(subordinate))!;
  await json(
    await w.seed.request(w.seed.hr.id, 'PATCH', `${EMP}/records/${record.id}`, {
      ifMatch: record.revision,
      body: { fields: { directManagerId: other } },
    }),
  );
  await w.seed.setOrgRoles(w.a, { head: other });
  await w.run();
  return { w, reporting, role, without };
}

/** 直接改一行的执行结果（可信夹具，只验读取投影）：自然失败只造得出其中几种原因。 */
const overwrite = (w: RealSameDayWorld, itemId: string, reason: string, message: string) =>
  w.read((tx) =>
    tx.execute(sql`UPDATE org_adjustment_transfer_items SET execution_result=2, execution_reason=${reason},
      execution_message=${message} WHERE id=${itemId}::uuid`),
  );

describe('F-807（DEC-1641）组织调整调动行：职责转交失败原因', () => {
  it('自然失败：看得到职责转交字段给统一文案，看不到给通用提示；库里仍是具体原因', async () => {
    const { w, reporting, role } = await dutyWorld('f807-oa-real');
    const full = await realReader(w.permission, 'f807-oa-full');
    const masked = await realReader(w.permission, 'f807-oa-none', { deny: [DUTY] });
    for (const [target, reason] of [
      [reporting, 'TRANSFER_SUBORDINATE_NOT_REPORTING'],
      [role, 'TRANSFER_ORG_ROLE_NOT_HELD'],
    ] as const) {
      expect(await stored(w, target.itemId)).toEqual({ executionResult: 2, ...shown(reason, DUTY_REASONS[reason]) });
      for (const [read, expected] of [
        [full, MASKED.duty],
        [masked, MASKED.general],
      ] as const) {
        const { text, outcome } = await itemOf(read, target);
        expectNoSpecificReason(text);
        expect(outcome).toEqual({ executionResult: 2, ...expected });
      }
    }
  });

  it('只换“带职责转交且原因属于职责转交”的行：别的原因、没带职责转交的行原样', async () => {
    const { w, reporting, without } = await dutyWorld('f807-oa-scope');
    const full = await realReader(w.permission, 'f807-oa-scope-full');
    const masked = await realReader(w.permission, 'f807-oa-scope-none', { deny: [DUTY] });
    const duty = [
      shown('TRANSFER_PERSON_NOT_ELIGIBLE', '联动人员须为本租户在职员工且不能为调动人本人'),
      shown('TRANSFER_PERSON_NOT_ELIGIBLE', '联动人员不可用'),
      shown('TRANSFER_SUBORDINATE_NOT_REPORTING', DUTY_REASONS.TRANSFER_SUBORDINATE_NOT_REPORTING),
      shown('TRANSFER_ORG_ROLE_NOT_HELD', DUTY_REASONS.TRANSFER_ORG_ROLE_NOT_HELD),
      shown('LINKED_RECORD_OUT_OF_SCOPE', '联动记录不在当前数据范围，请由覆盖该范围的人员操作'),
    ];
    const others = [
      shown('EXECUTION_ERROR', '多次执行出错，已停止重试'),
      shown('BASELINE_CHANGED', '合成基线已变化'),
      shown('APPLICANT_OUT_OF_SCOPE', '申请人已无权调整该组织'),
      shown('NOT_FOUND', '员工不存在'),
    ];
    for (const reason of [...duty, ...others]) {
      for (const target of [reporting, without]) {
        await overwrite(w, target.itemId, reason.executionReason, reason.executionMessage);
        const replaced = target === reporting && duty.includes(reason);
        for (const [read, expected] of [
          [full, MASKED.duty],
          [masked, MASKED.general],
        ] as const) {
          const { text, outcome } = await itemOf(read, target);
          expect(outcome).toEqual({ executionResult: 2, ...(replaced ? expected : reason) });
          if (replaced) expect(text).not.toContain(reason.executionReason);
        }
        expect(await stored(w, target.itemId)).toEqual({ executionResult: 2, ...reason });
      }
    }
  });
});

describe('F-807（DEC-1647）组织调整调动行：不在原因清单里的职责转交失败', () => {
  it('只落在转交子项上，调动行照常成功；联动读取和转交记录两类读者都读不到具体原因', async () => {
    const w = await realSameDayWorld(database().db, 'f807-oa-item');
    const mover = (await w.hire(w.a, false)).employeeId;
    const receiver = (await w.hire(w.b, false)).employeeId;
    const subordinate = (await w.hire(w.a, false, mover)).employeeId;
    const subordinates = [{ employeeId: subordinate, receiverId: receiver, relation: 'direct' }];
    const target = await w.approved(mover, { linkage: { dutyTransfer: { subordinates, orgRoles: [] } } });
    // 审批后接收人改为汇报给下属：下属再转给接收人就成循环汇报，执行转交时才报错。
    const record = (await w.record(receiver))!;
    await json(
      await w.seed.request(w.seed.hr.id, 'PATCH', `${EMP}/records/${record.id}`, {
        ifMatch: record.revision,
        body: { fields: { directManagerId: subordinate } },
      }),
    );
    await w.run();
    const query = <T>(statement: ReturnType<typeof sql>) =>
      w.read(async (tx) => resultRows<T>(await tx.execute(statement)));
    const items = () =>
      query<{ businessId: string; code: string; message: string; rule: string | null }>(sql`SELECT
        business_id AS "businessId", failure_code AS code, failure_message AS message, failure_rule AS rule
        FROM transfer_linkage_items WHERE employee_id=${mover}::uuid`);
    const [failed] = await items();
    expect(failed).toMatchObject({ code: 'VALIDATION_FAILED', rule: 'REPORTING_CYCLE' });
    const succeeded = { executionResult: 1, executionReason: null, executionMessage: null };
    expect(await stored(w, target.itemId)).toEqual(succeeded);

    const full = await realReader(w.permission, 'f807-item-full');
    const masked = await realReader(w.permission, 'f807-item-none', {
      deny: [DUTY, 'dutyTransfer', 'dutyType', 'dutyDetails'],
    });
    const expectHidden = async (message: string) => {
      for (const [read, linked, recorded] of [
        [full, [DUTY_FAILURE], DUTY_FAILURE],
        [masked, undefined, GENERAL_FAILURE],
      ] as const) {
        const row = await itemOf(read, target);
        expect(row.outcome).toEqual(succeeded);
        const linkage = await body<{ dutyTransfer: { items: { failure: unknown }[] } | null }>(
          await read('GET', `${EMP}/transfers/${failed!.businessId}/linkage`),
        );
        expect(linkage.value.dutyTransfer?.items.map((item) => item.failure)).toEqual(linked);
        const records = await body<{ items: { failure: unknown }[] }>(await read('GET', DUTY_RECORDS));
        expect(records.value.items.map((item) => item.failure)).toEqual([recorded]);
        for (const { text } of [row, linkage, records]) expect(text).not.toContain(message);
      }
    };
    await expectHidden(failed!.message);

    // “下属不存在”只带通用码，真实执行走不到（先要查到下属的当前任职）；按落库形态写入，只验读取投影。
    const missing = { code: 'NOT_FOUND', message: '下属不存在', rule: null };
    await query(sql`UPDATE transfer_linkage_items SET failure_code=${missing.code}, failure_message=${missing.message},
      failure_rule=NULL WHERE employee_id=${mover}::uuid`);
    await expectHidden(missing.message);
    expect(await items()).toEqual([{ businessId: failed!.businessId, ...missing }]);
  });
});

/** 合同主数据，和“给新员工建一份有效合同、审批通过一张只变更该合同的单”。 */
async function contractFixture(w: RealSameDayWorld) {
  const post = async (path: string, payload: object) =>
    (await json<{ id: string }>(await w.fixturePost(`/api/tenant/contracts/${path}`, payload), 201)).id;
  const typeId = await post('master-data/types', { code: randomUUID(), name: '合成劳动合同' });
  const companyId = await post('master-data/companies', { code: randomUUID(), name: '合成法人公司' });
  const approved = async (change: object, original: object = {}) => {
    const { employeeId } = await w.hire(w.a, false);
    const fields = {
      typeId,
      companyId,
      effectiveDate: '2026-09-01',
      endDate: '2028-08-31',
      termType: 'fixed',
      termMonths: 24,
      signingDate: '2026-08-25',
      ...original,
    };
    await post('commands', { operation: 'create', mode: 'direct', employeeId, fields });
    const [contract] = await w.read(async (tx) =>
      resultRows<{ id: string; number: string }>(
        await tx.execute(sql`SELECT id, number FROM contract_records WHERE employee_id=${employeeId}::uuid`),
      ),
    );
    const { id: contractId, number } = contract!;
    const linkage = { contract: { targetId: contractId, fields: change } };
    return { contractId, number, ...(await w.approved(employeeId, { linkage })) };
  };
  return { post, approved };
}

/** 两张只变更合同的单：审批后一份合同被终止、另一名员工多出同类型在途申请，执行时各自失败。 */
async function contractWorld(label: string) {
  const w = await realSameDayWorld(database().db, label);
  const { approved } = await contractFixture(w);
  const ended = await approved({ endDate: '2029-10-09' });
  const busy = await approved({ endDate: '2029-10-09' });
  await w.read((tx) =>
    tx.execute(sql`UPDATE contract_records SET status='terminated' WHERE id=${ended.contractId}::uuid`),
  );
  await w.read((tx) =>
    tx.execute(sql`INSERT INTO contract_requests (id, tenant_id, employee_id, number, type_id, company_id, term_type,
        term_months, effective_date, end_date, signing_count, operation, mode, status, created_by)
      SELECT gen_random_uuid(), tenant_id, employee_id, ${`ZZ${uniqueSuffix()}`}, type_id, company_id,
        'fixed', 12, '2026-12-01', '2027-11-30', 1, 'create', 'application', 'in_review', ${w.seed.hr.id}::uuid
      FROM contract_records WHERE id=${busy.contractId}::uuid`),
  );
  await w.run();
  return { w, ended, busy };
}

/**
 * 三张只变更合同的单，执行时由合同模块以通用错误码拒绝：新终止日期早于生效日、审批后换成的类型被停用、新编号已有人用。
 * `plain` 只换部门，不带合同变更。
 */
async function genericWorld(label: string) {
  const w = await realSameDayWorld(database().db, label);
  const { post, approved } = await contractFixture(w);
  const types = '/api/tenant/contracts/master-data/types';
  const retired = { code: randomUUID(), name: '合成另一类合同' };
  const typeId = await post('master-data/types', retired);
  const early = await approved({ endDate: '2026-09-15' });
  const disabled = await approved({ typeId });
  const taken = await approved({ number: early.number });
  const plain = await w.approved((await w.hire(w.a, false)).employeeId);
  const listed = await json<{ items: { id: string; revision: number }[] }>(
    await w.seed.request(w.seed.hr.id, 'GET', types),
  );
  await json(
    await w.seed.request(w.seed.hr.id, 'PUT', `${types}/${typeId}`, {
      ifMatch: listed.items.find((item) => item.id === typeId)!.revision,
      body: { ...retired, enabled: false },
    }),
  );
  await w.run();
  return { w, early, disabled, taken, plain };
}

const contractReaders = async (w: RealSameDayWorld, label: string) => [
  { read: await realReader(w.permission, `${label}-full`), visible: true },
  { read: await realReader(w.permission, `${label}-field`, { deny: [CONTRACT] }), visible: false },
  { read: await realReader(w.permission, `${label}-scope`, { unscoped: [CONTRACT_OBJECT] }), visible: false },
];

/** 三类读者一次比对：`masked` 为真时看不到合同变更的人只给通用提示，且全文没有具体文字。 */
async function expectOutcomes(
  readers: Awaited<ReturnType<typeof contractReaders>>,
  target: { id: string; itemId: string },
  reason: ReturnType<typeof shown>,
  masked: boolean,
) {
  const outcomes = [];
  for (const { read } of readers) {
    const { text, outcome } = await itemOf(read, target);
    outcomes.push({ ...outcome, told: text.includes(reason.executionMessage) });
  }
  expect.soft(outcomes).toEqual(
    readers.map(({ visible }) => {
      const hidden = masked && !visible;
      return { executionResult: 2, ...(hidden ? MASKED.general : reason), told: !hidden };
    }),
  );
}

describe('F-807（DEC-1647）组织调整调动行：只带通用错误码的失败', () => {
  it('合同模块拒绝：看得到变更合同的人原样，看不到的只给通用提示；库里仍是具体原因', async () => {
    const { w, early, disabled, taken } = await genericWorld('f807-oa-generic');
    const readers = await contractReaders(w, 'f807-gn');
    for (const [target, reason] of [
      [early, shown('VALIDATION_FAILED', '合同终止日期必须晚于生效日期')],
      [disabled, shown('VALIDATION_FAILED', '合同类型已停用')],
      [taken, shown('CONFLICT', '合同编号已存在')],
    ] as const) {
      expect(await stored(w, target.itemId)).toEqual({ executionResult: 2, ...reason });
      await expectOutcomes(readers, target, reason, true);
    }
  });

  it('三个通用码按行判：带合同变更的行看不到的人只给通用提示，不带合同变更的行原样', async () => {
    const { w, early, plain } = await genericWorld('f807-oa-codes');
    const readers = await contractReaders(w, 'f807-cd');
    // 与合同无关的失败也分不出来，带合同变更的行一并只给通用提示（DEC-1647 认可的代价）。直接写结果行，只验读取投影。
    for (const reason of [
      shown('VALIDATION_FAILED', '合成任职字段未通过校验'),
      shown('CONFLICT', '合成任职记录已变更'),
      shown('NOT_FOUND', '员工不存在'),
    ]) {
      for (const target of [early, plain]) {
        await overwrite(w, target.itemId, reason.executionReason, reason.executionMessage);
        await expectOutcomes(readers, target, reason, target === early);
        expect(await stored(w, target.itemId)).toEqual({ executionResult: 2, ...reason });
      }
    }
  });
});

describe('F-807（DEC-1639）组织调整调动行：变更合同失败原因', () => {
  it('看得到变更合同的人原样；没有字段查看权、目标合同不在范围的人只给通用提示', async () => {
    const { w, ended, busy } = await contractWorld('f807-oa-contract');
    const readers = [
      { read: await realReader(w.permission, 'f807-ct-full'), visible: true },
      { read: await realReader(w.permission, 'f807-ct-field', { deny: [CONTRACT] }), visible: false },
      { read: await realReader(w.permission, 'f807-ct-scope', { unscoped: [CONTRACT_OBJECT] }), visible: false },
    ];
    // 第三种要在执行途中被别人改合同才会出现，直接写结果行，只验读取投影。
    for (const [target, reason, overwritten] of [
      [ended, shown('TRANSFER_CONTRACT_NOT_VALID', '只能变更当前有效的合同'), false],
      [busy, shown('TRANSFER_CONTRACT_IN_FLIGHT', '员工有同类型在途的合同，请先处理在途合同后再变更合同'), false],
      [busy, shown('TRANSFER_CONTRACT_CHANGED', '合同已变更，请核对后重试'), true],
    ] as const) {
      if (overwritten) await overwrite(w, target.itemId, reason.executionReason, reason.executionMessage);
      expect(await stored(w, target.itemId)).toEqual({ executionResult: 2, ...reason });
      const outcomes = [];
      for (const { read, visible } of readers) {
        const { text, outcome } = await itemOf(read, target);
        const leaked =
          !visible && [reason.executionReason, reason.executionMessage].some((word) => text.includes(word));
        outcomes.push({ ...outcome, leaked });
      }
      // 三类读者一次比对、三种原因都比完再报，失败时能看出是哪一类读者看到了哪种原因。
      expect
        .soft(outcomes)
        .toEqual(
          readers.map(({ visible }) => ({ executionResult: 2, ...(visible ? reason : MASKED.general), leaked: false })),
        );
    }
  });
});

/** 合同校验会用到的目标合同字段：没填的由合同模块从原合同带过来一起校验（DEC-1651）。 */
const CHECKED_FIELDS = [
  ...['number', 'typeId', 'companyId', 'termType', 'termMonths', 'effectiveDate', 'endDate'],
  ...['probationStartDate', 'probationEndDate', 'employmentRecordId', 'status', 'approvalStatus'],
];

/** 一名字段齐全的读者，和各缺几个合同字段的读者；合同对象的查看权和数据范围都有。 */
async function partialReaders(w: RealSameDayWorld, label: string, missing: readonly (readonly string[])[]) {
  const readers = [{ read: await realReader(w.permission, `${label}-full`), visible: true }];
  for (const [index, denyContract] of missing.entries())
    readers.push({ read: await realReader(w.permission, `${label}-${index}`, { denyContract }), visible: false });
  return readers;
}

describe('F-807（DEC-1651）组织调整调动行：只看得到部分合同字段的人', () => {
  it('编号重复、沿用的终止日期不晚于生效日期：缺编号或终止日期查看权都只见通用提示，合同内容照旧按字段显示', async () => {
    const w = await realSameDayWorld(database().db, 'f807-oa-partial');
    const { approved } = await contractFixture(w);
    const endDate = '2029-10-09';
    const existing = await approved({ endDate });
    const taken = await approved({ endDate, number: existing.number });
    // 只填编号：执行时生效日期取调整单的，终止日期沿用原合同，正好是同一天。
    const renumbered = `ZZ${uniqueSuffix()}`;
    const ending = await approved({ number: renumbered }, { termMonths: 1, endDate: E });
    await w.run();

    const readers = await partialReaders(w, 'f807-pt', [['number'], ['endDate']]);
    const content = async (target: { id: string; itemId: string }) => {
      const shownTo = [];
      for (const { read } of readers) shownTo.push((await itemOf(read, target)).contractChange);
      return shownTo;
    };
    const duplicated = shown('CONFLICT', '合同编号已存在');
    expect(await stored(w, taken.itemId)).toEqual({ executionResult: 2, ...duplicated });
    await expectOutcomes(readers, taken, duplicated, true);
    const target = { targetId: taken.contractId };
    expect.soft(await content(taken)).toEqual([
      { ...target, endDate, number: existing.number },
      { ...target, endDate },
      { ...target, number: existing.number },
    ]);

    const early = shown('VALIDATION_FAILED', '合同终止日期必须晚于生效日期');
    expect(await stored(w, ending.itemId)).toEqual({ executionResult: 2, ...early });
    await expectOutcomes(readers, ending, early, true);
    const own = { targetId: ending.contractId };
    expect.soft(await content(ending)).toEqual([{ ...own, number: renumbered }, own, { ...own, number: renumbered }]);
  });

  it('三个合同专用码同一判据：看不到目标合同状态或合同类型的人只见通用提示', async () => {
    const { w, ended, busy } = await contractWorld('f807-oa-partial-ct');
    const readers = await partialReaders(w, 'f807-pc', [['status'], ['approvalStatus'], ['typeId']]);
    for (const [target, reason, overwritten] of [
      [ended, shown('TRANSFER_CONTRACT_NOT_VALID', '只能变更当前有效的合同'), false],
      [busy, shown('TRANSFER_CONTRACT_IN_FLIGHT', '员工有同类型在途的合同，请先处理在途合同后再变更合同'), false],
      [busy, shown('TRANSFER_CONTRACT_CHANGED', '合同已变更，请核对后重试'), true],
    ] as const) {
      if (overwritten) await overwrite(w, target.itemId, reason.executionReason, reason.executionMessage);
      expect(await stored(w, target.itemId)).toEqual({ executionResult: 2, ...reason });
      await expectOutcomes(readers, target, reason, true);
    }
  });

  it('缺任何一个校验用到的字段、或缺本行填了的字段都不给原文；只缺没填也不参与校验的字段仍给', async () => {
    const w = await realSameDayWorld(database().db, 'f807-oa-partial-all');
    const { approved } = await contractFixture(w);
    const target = await approved({ endDate: '2026-09-15', regularSalary: '9000.00' });
    await w.run();
    const reason = shown('VALIDATION_FAILED', '合同终止日期必须晚于生效日期');
    expect(await stored(w, target.itemId)).toEqual({ executionResult: 2, ...reason });
    const missing = [...CHECKED_FIELDS, 'regularSalary'].map((field) => [field]);
    const readers = await partialReaders(w, 'f807-pa', missing);
    const unrelated = { denyContract: ['signingDate', 'probationSalary', 'sourceCode'] };
    readers.push({ read: await realReader(w.permission, 'f807-pa-unrelated', unrelated), visible: true });
    await expectOutcomes(readers, target, reason, true);
  });
});
