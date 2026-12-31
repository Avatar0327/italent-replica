import { sql } from '@italent/db';
import { ONBOARD_SHEET } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeAll, expect, it } from 'vitest';
import * as worker from '../../apps/api/src/modules/employment/exit-import-worker.js';
import { onboardRefsHash, onboardRowHash } from '../../apps/api/src/modules/employment/onboard-precheck.js';
import { classifyOnboardRows, KEY_ABSENT } from '../../apps/api/src/modules/employment/onboard-verdict.js';
import { loginEmailOf } from './AC-EMP-support.js';
import {
  FILE,
  issue,
  many,
  precheckWorld,
  row,
  trace,
  type Cells,
  type PrecheckWorld,
} from './AC-IMP-ONB-precheck-support.js';

const database = useTestDb();
const sha256 = /^[0-9a-f]{64}$/;
let x: PrecheckWorld;
let people: Record<'plain' | 'mapped' | 'second' | 'third' | 'other' | 'left', string>;
beforeAll(async () => {
  x = await precheckWorld(database().db);
  await x.allExcept();
  const org = await x.department('合成部门', 'ORG');
  people = {
    plain: await x.employee('PLAIN', org),
    mapped: await x.employee('MAPPED', org),
    second: await x.employee('SECOND', org),
    third: await x.employee('THIRD', org),
    other: await x.employee('OTHER', org),
    left: await x.employee('LEFT', org),
  };
  await x.business(people.left, 2, { kind: 'leave', lastWorkDate: '2026-09-20' });
  await x.map({ srcMapped: people.mapped, srcSecond: people.second, srcThird: people.third });
});
afterEach(() => worker.exitImportIdle(database().db));

type Rows = ReturnType<typeof row>[];
async function stored(rows: Rows) {
  const { batchId } = await x.precheck(rows);
  return x.facts(batchId);
}
const hashes = async (rows: Rows) =>
  (await stored(rows)).rows.map(({ rowHash, resolvedRefsHash }) => ({ rowHash, resolvedRefsHash }));

const mixed = () => [
  row(2),
  row(3, { AB: 'src2' }),
  row(4, { AB: 'C3' }),
  row(5, { C: 'plain' }),
  row(6, { C: 'MAPPED', B: 'srcMapped' }),
  row(7, { C: 'SECOND' }),
  row(8, { B: 'srcSecond' }),
  row(9, { C: 'OTHER', B: 'srcThird' }),
  row(10, { C: 'LEFT' }),
  row(11, { E: loginEmailOf(people.other) }),
  row(12, { F: 'NOPE', J: 'NOPE' }),
  row(13, { D: '', G: 'x' }),
  row(14, { AB: 'src12' }),
];

it('AC-IMP-ONB 4b2 C4 混合文件逐行落结果，硬错误直接记失败，冲突不带默认决定', async () => {
  const rows = mixed();
  const { batchId, ...result } = await x.precheck(rows, 'command-c4');
  expect(result).toEqual({ total: 13, errorRowCount: 8, conflictCount: 2, createCount: 3 });
  const { batch, rows: found } = await x.facts(batchId);
  const verdicts = await x.run((tx) => classifyOnboardRows(tx, x.ctx, rows));
  const create = { status: 'pending', conflictKind: null, errors: [], targetFingerprint: KEY_ABSENT };
  const overwrite = (rowNo: number, targetId: string) => {
    const { targetRevision, fingerprint } = verdicts.find((v) => v.rowNo === rowNo)!;
    expect(fingerprint).toMatch(sha256);
    const target = { targetId, targetRevision, targetFingerprint: fingerprint };
    return { status: 'pending', conflictKind: 'PERSON_EXISTS', errors: [], ...target };
  };
  const failed = (...errors: ReturnType<typeof issue>[]) => ({ status: 'failed', errors });
  const mismatch = failed(issue('B', 'KEY_MISMATCH'));
  const expected: Record<number, object> = {
    2: create,
    3: { ...create, blockNo: 2 },
    4: { ...create, blockNo: 3 },
    5: overwrite(5, people.plain),
    6: overwrite(6, people.mapped),
    7: mismatch,
    8: mismatch,
    9: mismatch,
    10: failed(issue('C', 'TARGET_LEFT')),
    11: failed(issue('E', 'LOGIN_BOUND_OTHER')),
    12: failed(issue('F', 'REF_NOT_FOUND'), issue('J', 'REF_NOT_FOUND')),
    13: failed(issue('D', 'REQUIRED'), issue('G', 'INVALID_DATE')),
    14: { ...failed(issue('AB', 'MANAGER_ROW_FAILED')), blockNo: 2 },
  };
  const none = { targetId: null, targetRevision: null, targetFingerprint: null, conflictKind: null };
  const unused = {
    ...{ decision: null, decidedBy: null, decidedAt: null, rollbackCause: null },
    ...{ gateClass: null, gateSource: null, causeRowNo: null },
  };
  expect(found).toStrictEqual(
    rows.map(({ rowNo, values }) => ({
      ...{ tenantId: x.ctx.tenantId, batchId, sheet: ONBOARD_SHEET, stage: ONBOARD_SHEET, rowNo },
      ...{ unitKey: String(rowNo), blockNo: 1, sourceCode: values.B },
      ...{ rowHash: onboardRowHash(values), resolvedRefsHash: expect.stringMatching(sha256) as string },
      ...unused,
      ...none,
      ...expected[rowNo],
    })),
  );
  expect(batch).toMatchObject({
    ...{ kind: 'onboard', status: 'prechecked', total: 13, conflictCount: 2, fileName: FILE, commandId: 'command-c4' },
    ...{ submittedBy: x.ctx.userId, resumeOf: null, revision: 1, fileHash: expect.stringMatching(sha256) as string },
    sheetManifest: [{ sheet: ONBOARD_SHEET, chunks: 1, rows: 13 }],
    precheckExpiresAt: new Date(x.time.now.getTime() + 24 * 3600 * 1000),
    // 非离职批次的错误数由行投影得出，执行器收尾才写批次列，预检不重复累计。
    ...{ errorRowCount: 0, errorCount: 0, createdCount: 0, skippedCount: 0, overwrittenCount: 0 },
  });
});

it('AC-IMP-ONB 4b2 C4 历史与行结果的计数以行为准', async () => {
  const { batchId } = await x.precheck(mixed());
  const response = await x.send('GET', batchId, 'rows');
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toMatchObject({ total: 13, conflictCount: 2, counts: { failed: 8, pending: 5 } });
  // 已预检的批次在历史里显示进行中，此时不报错误数。
  const history = await x.history();
  expect(history.status, await history.clone().text()).toBe(200);
  const { items } = (await history.json()) as { items: { id: string }[] };
  expect(items.filter((item) => item.id === batchId)).toMatchObject([
    { kind: 'onboard', status: 'running', errorCount: null, total: 13, conflictCount: 2 },
  ]);
});

const ok = async (response: Response) => expect(response.status, await response.text()).toBeLessThan(300);
const code = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;

it('AC-IMP-ONB 4b2 C5 下属写在上级前面，执行时上级在先，成环和失败行不影响其他行', async () => {
  const rows = [
    row(2, { AB: 'src4' }),
    row(3, { AB: 'src2' }),
    row(4),
    row(5, { AB: 'src6' }),
    row(6, { AB: 'src5' }),
    row(7, { F: 'NOPE' }),
    row(8),
  ];
  const { batchId } = await x.precheck(rows);
  const blocks = (await x.facts(batchId)).rows.map(({ rowNo, blockNo, status }) => [rowNo, blockNo, status]);
  expect(blocks).toEqual([
    [2, 2, 'pending'],
    [3, 3, 'pending'],
    [4, 1, 'pending'],
    [5, null, 'failed'],
    [6, null, 'failed'],
    [7, 1, 'failed'],
    [8, 1, 'pending'],
  ]);
  x.written.length = 0;
  await ok(await x.send('POST', batchId, 'execute', { revision: 1 }));
  await worker.exitImportIdle(database().db);
  expect(x.written).toEqual([4, 8, 2, 3]);
});

const fill = (fillRemaining: string, revision = 1) => ({ revision, decisions: [], fillRemaining });

it('AC-IMP-ONB 4b2 C6 预检结果 24 小时内可勾选，到点过期', async () => {
  const start = x.time.now;
  try {
    const { batchId } = await x.precheck([row(2, { C: 'PLAIN' })]);
    x.time.now = new Date(start.getTime() + 24 * 3600 * 1000 - 1);
    await ok(await x.send('PUT', batchId, 'decisions', fill('skip')));
    x.time.now = new Date(start.getTime() + 24 * 3600 * 1000);
    expect(await code(await x.send('PUT', batchId, 'decisions', fill('overwrite', 2)))).toBe('PRECHECK_EXPIRED');
    expect(await code(await x.send('POST', batchId, 'execute', { revision: 2 }))).toBe('PRECHECK_EXPIRED');
  } finally {
    x.time.now = start;
  }
});

it('AC-IMP-ONB 4b2 C7 走现有勾选和提交，预检失败的行不能勾选也不会被执行', async () => {
  const rows = [row(2), row(3, { C: 'PLAIN' }), row(4, { C: 'OTHER' }), row(5, { F: 'NOPE', J: 'NOPE' })];
  const { batchId } = await x.precheck(rows);
  const early = await x.send('POST', batchId, 'execute', { revision: 1 });
  expect(early.status).toBe(409);
  expect(await code(early)).toBe('DECISIONS_INCOMPLETE');
  const decide = (rowNo: number) => ({ revision: 1, decisions: [{ sheet: ONBOARD_SHEET, rowNo, decision: 'skip' }] });
  expect(await code(await x.send('PUT', batchId, 'decisions', decide(5)))).toBe('VALIDATION_FAILED');
  expect(await code(await x.send('PUT', batchId, 'decisions', decide(2)))).toBe('VALIDATION_FAILED');
  await ok(await x.send('PUT', batchId, 'decisions', decide(4)));
  await ok(await x.send('PUT', batchId, 'decisions', fill('overwrite', 2)));
  x.written.length = 0;
  await ok(await x.send('POST', batchId, 'execute', { revision: 3 }));
  await worker.exitImportIdle(database().db);
  expect(x.written).toEqual([2, 3]);
  const { batch, rows: found } = await x.facts(batchId);
  expect(found.map((r) => r.status)).toEqual(['succeeded', 'overwritten', 'skipped', 'failed']);
  expect(found[3]!.errors).toEqual([issue('F', 'REF_NOT_FOUND'), issue('J', 'REF_NOT_FOUND')]);
  const counts = { createdCount: 1, overwrittenCount: 1, skippedCount: 1, errorRowCount: 1, errorCount: 2 };
  expect(batch).toMatchObject({ total: 4, ...counts });
});

it('AC-IMP-ONB 4b2 C8 501 行分两块，存不进数据库的字符替换后照建批次，该行报格式错', async () => {
  const rows = many(501);
  rows[3]!.values.D = '合成\0甲';
  rows[4]!.values = { ...rows[4]!.values, B: 'src\uD800', AC: '备注\uDC00' };
  rows[500]!.values.AC = '配对\u{1F600}保留';
  const { batch, chunks, rows: found } = await stored(rows);
  expect(chunks.map((c) => [c.sheet, c.chunkNo, c.rowCount])).toEqual([
    [ONBOARD_SHEET, 1, 500],
    [ONBOARD_SHEET, 2, 1],
  ]);
  const kept = structuredClone(rows);
  kept[3]!.values.D = '合成\uFFFD甲';
  kept[4]!.values = { ...kept[4]!.values, B: 'src\uFFFD', AC: '备注\uFFFD' };
  expect(chunks.flatMap((c) => c.rows)).toEqual(kept);
  expect(batch.sheetManifest).toEqual([{ sheet: ONBOARD_SHEET, chunks: 2, rows: 501 }]);
  expect(found).toHaveLength(501);
  expect(found[3]).toMatchObject({ rowNo: 5, status: 'failed', errors: [issue('D', 'INVALID_FORMAT')] });
  expect(found[4]).toMatchObject({
    ...{ rowNo: 6, status: 'failed', sourceCode: 'src\uFFFD' },
    errors: [issue('B', 'INVALID_FORMAT'), issue('AC', 'INVALID_FORMAT')],
  });
  expect(found.filter((r) => r.status === 'pending')).toHaveLength(499);
});

it('AC-IMP-ONB 4b2 C9 同内容哈希相同，改一格只变行哈希，换行号都不变', async () => {
  const rows = (at: number, extra: Cells = {}) => [
    row(at, { ...row(2).values }),
    row(at + 1, { ...row(3).values, AB: 'src2', ...extra }),
  ];
  const first = await hashes(rows(2));
  expect(await hashes(rows(2))).toEqual(first);
  expect(await hashes(rows(9))).toEqual(first);
  const changed = await hashes(rows(2, { D: '合成改名' }));
  expect(changed[0]).toEqual(first[0]);
  expect(changed[1]!.rowHash).not.toBe(first[1]!.rowHash);
  expect(changed[1]!.resolvedRefsHash).toBe(first[1]!.resolvedRefsHash);
  // 用工号还是源编码指同一个文件内上级，引用相同而原文不同。
  const byCode = await hashes(rows(2, { AB: 'C2' }));
  expect(byCode[1]!.rowHash).not.toBe(first[1]!.rowHash);
  expect(byCode[1]!.resolvedRefsHash).toBe(first[1]!.resolvedRefsHash);
  // 整批哈希同样只看内容。
  const files = [rows(2), rows(2), rows(2, { D: '合成改名' })];
  const [a, b, c] = await Promise.all(files.map(async (f) => (await stored(f)).batch.fileHash));
  expect(b).toBe(a);
  expect(c).not.toBe(a);
});

it('AC-IMP-ONB 4b2 C9 文件不改，编码改指另一对象时只有引用哈希变', async () => {
  const rows = [row(2, { AB: 'BOSS' })];
  const org = await x.department(undefined, 'BOSSORG');
  const [boss, next] = [await x.employee('BOSS', org), await x.employee('NEXT', org)];
  const [first] = await hashes(rows);
  await x.run(async (tx) => {
    await tx.execute(sql`UPDATE employment_employees SET code='OLDBOSS' WHERE id=${boss}`);
    await tx.execute(sql`UPDATE employment_employees SET code='BOSS' WHERE id=${next}`);
  });
  const [second] = await hashes(rows);
  expect(second!.rowHash).toBe(first!.rowHash);
  expect(second!.resolvedRefsHash).not.toBe(first!.resolvedRefsHash);
});

it('AC-IMP-ONB 4b2 C9 键序固定，没有这一格与空串分得开，每种引用都算在内', () => {
  expect(onboardRowHash({ C: 'c', B: 'b' })).toBe(onboardRowHash({ B: 'b', C: 'c' }));
  expect(onboardRowHash({ B: 'b', C: '' })).not.toBe(onboardRowHash({ B: 'b' }));
  expect(onboardRowHash({ B: 'b', C: 'c' })).not.toBe(onboardRowHash({ B: 'c', C: 'b' }));
  expect(onboardRowHash({ B: ' b\0 ' })).toBe(onboardRowHash({ B: 'b\uFFFD' }));
  expect(onboardRefsHash({ postId: 'p', levelId: 'l' }, null)).toBe(
    onboardRefsHash({ levelId: 'l', postId: 'p' }, null),
  );
  const keys = ['departmentId', 'positionId', 'postId', 'levelId', 'employmentType', 'directManagerId'] as const;
  const all = [
    onboardRefsHash({}, null),
    onboardRefsHash({}, ''),
    onboardRefsHash({}, 'v'),
    ...keys.flatMap((key) => [onboardRefsHash({ [key]: 'v' }, null), onboardRefsHash({ [key]: '' }, null)]),
  ];
  for (const hash of all) expect(hash).toMatch(sha256);
  expect(new Set(all).size).toBe(all.length);
});

it('AC-IMP-ONB 4b2 C13 语句条数随分组增长，不逐行增长', async () => {
  const count = async (n: number) => {
    const statements = await trace(database().db, () => x.precheck(many(n)));
    return statements.length;
  };
  const [half, one, all] = [await count(100), await count(200), await count(1000)];
  expect(one).toBeGreaterThan(5);
  expect(half).toBe(one);
  expect(all).toBeLessThanOrEqual(one * 5);
}, 60_000);

it('AC-IMP-ONB 4b2 C13 500 行预检', async () => {
  expect(await x.precheck(many(500))).toMatchObject({ total: 500, createCount: 500 });
}, 60_000);
