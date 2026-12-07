/**
 * AC-ORG-44（F-036 S5′，DEC-269、设计 §6.6，review r1 P1-1）：HR 重试入口落地迟到调动，超编警告同样只读——
 * 真超编照常出 `capacity_warning`；被替换的带编调动 B 的分配与全部编制对象的修订、版本落地前后一致。
 * 越权口径：重试人只有任职写权限，警告路径不能借可信上下文间接改写编制。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { lateEvents } from './AC-TRF-67-support.js';
import { capacityScene, WARNING } from './AC-TRF-69-support.js';

const database = useTestDb();

describe('AC-ORG-44 HR 重试入口的超编警告只读', () => {
  it('真超编：重试落地后区间内的独立业务被替换，记一条 capacity_warning，L 照常生效', async () => {
    const s = await capacityScene(database().db, 'f036-s5p-44-retry-over', false);
    await s.land('retry');
    expect((await s.w.business(s.late.id)).activation).toMatchObject({ status: 'effective' });
    expect((await s.w.business(s.inRange.id)).fields).toMatchObject({ departmentId: s.destination.id });
    const warnings = await lateEvents(s.w.db, s.w.session.tenant.id, WARNING);
    expect(warnings.map(({ objectId }) => objectId)).toEqual([s.inRange.id]);
    expect(warnings[0]!.payload.meta).toMatchObject({ sourceBusinessId: s.late.id });
  });

  it('带编 B 被替换：重试落地前后，带编分配、编制对象修订与版本一致', async () => {
    const s = await capacityScene(database().db, 'f036-s5p-44-retry-carried', true);
    const before = await s.trace();
    await s.land('retry');
    expect((await s.w.business(s.late.id)).activation).toMatchObject({ status: 'effective' });
    expect((await s.w.business(s.inRange.id)).fields).toMatchObject({ departmentId: s.destination.id });
    expect(await s.trace()).toEqual(before);
  });
});
