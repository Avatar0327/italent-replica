import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDb } from '@italent/testkit';
import { installSpecialist, limitPlanFields, specialistClient } from './support/integration-plans-identity.js';
import { world as buildWorld, type World } from './support/integration-plans-world.js';
import { uniqueSuffix } from './support/unique.js';
import type { InstalledProfile } from '../../apps/api/src/modules/permission/standard-profiles.js';

const database = useTestDb();

// 第 3 轮 P2：详情里 stageKey 受 name 字段权裁剪，/views/tasks 的 stageKey 筛选须同口径，不能当作枚举探针。
describe('AC-ON-BE16-02 第 4 轮 P2 阶段筛选沿用详情的 name 字段权（真实授权器）', () => {
  let w: World;
  let profile: InstalledProfile;
  let stageKey: string;
  let taskCount: number;
  beforeAll(async () => {
    w = await buildWorld(database, 'ZZ_BE16_R4_STAGE');
    profile = await installSpecialist(w);
    const plan = await w.start(await w.staff(`ZZ_BE16_阶段_${uniqueSuffix()}`, w.orgA), w.orgA);
    const rows = await w.taskRows(plan.id);
    stageKey = rows[0]!.stageKey;
    taskCount = rows.filter((row) => row.stageKey === stageKey).length;
  });
  const probe = async (get: Awaited<ReturnType<typeof specialistClient>>, id: string) => {
    const response = await get(`/views/tasks?stageKey=${id}`);
    const body = (await response.json()) as { total?: number; error?: { code: string } };
    return { status: response.status, code: body.error?.code ?? 'OK', total: body.total };
  };

  it('仅授 id、status：命中与未命中的阶段 ID 一律 403 FIELD_FORBIDDEN，不以条数披露归属', async () => {
    await limitPlanFields(w, profile, ['id', 'status']);
    const get = await specialistClient(w, profile);
    const hit = await probe(get, stageKey);
    const miss = await probe(get, randomUUID());
    expect({ hit: [hit.status, hit.code], miss: [miss.status, miss.code] }).toEqual({
      hit: [403, 'FIELD_FORBIDDEN'],
      miss: [403, 'FIELD_FORBIDDEN'],
    });
    expect(hit.total).toBeUndefined();
    expect(miss.total).toBeUndefined();
  });

  it('加授 name 字段权后：命中返回该阶段任务数，未命中返回 0', async () => {
    await limitPlanFields(w, profile, ['id', 'status', 'name']);
    const get = await specialistClient(w, profile);
    expect(await probe(get, stageKey)).toEqual({ status: 200, code: 'OK', total: taskCount });
    expect(await probe(get, randomUUID())).toEqual({ status: 200, code: 'OK', total: 0 });
  });
});
