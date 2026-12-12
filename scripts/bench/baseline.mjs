import assert from 'node:assert/strict';
import { sql, withTenant } from '@italent/db';
import { createTestDb } from '@italent/testkit';
import { DEMO_STAFF } from '../../apps/api/src/demo/scale-data.ts';
import { runEmploymentActivations } from '../../apps/api/src/modules/employment/activation-scheduler.ts';
import { cmd } from '../../tests/acceptance/support/tenant-api.ts';
import { cloneStaff, execWorld } from '../../tests/acceptance/AC-OA-exec-support.ts';
import { rename } from '../../tests/acceptance/AC-OA-items-support.ts';
import { TRANSFER_NODES } from '../../tests/acceptance/AC-APV-support.ts';
import { summarize } from './stats.mjs';

async function seed(db, size) {
  const w = await execWorld(db, 'bench');
  const ids = [w.head.employeeId, w.hrbp.employeeId];
  const orgs = [];
  const staff = [];
  // 行政树不返回租户根。夹具已含主体、甲、乙和两位审批人，预留五个百人部门。
  for (let i = 0; i < 297; i++) {
    const demo = DEMO_STAFF[i % DEMO_STAFF.length];
    const org = await w.org(`${demo.org}-${i}`, w.a);
    const id = await w.staff(org, demo.name);
    const count = i < 5 ? 100 : Math.ceil((size - ids.length) / (297 - i));
    orgs.push(org);
    staff.push(id);
    ids.push(id, ...(await cloneStaff(db, w.tenant.id, id, count - 1)));
    if (i % 50 === 0) console.log('已生成部门、员工', i + 1, ids.length);
  }
  const [row] = await withTenant(db, w.tenant.id, (tx) =>
    tx.execute(sql`SELECT count(*)::int AS n FROM employment_employees`),
  );
  assert.equal(row.n, size);
  return { w, orgs, staff, ids };
}

function sampler(db, size, load) {
  let queries = 0;
  db.$client.options.debug = () => queries++;
  return async (name, n, step) => {
    console.log(size, name);
    const samples = [];
    async function time(work) {
      queries = 0;
      const start = performance.now();
      const result = await work();
      samples.push({ ms: performance.now() - start, queries });
      return result;
    }
    load();
    for (let i = 0; i < n; i++) await step(time, i);
    assert.equal(samples.length, n);
    console.log(JSON.stringify({ size, name, ...summarize(samples) }));
  };
}

async function api(w, path, body, status = 200) {
  const res = await w.call(body ? 'POST' : 'GET', '/api/tenant/' + path, body ? { body, ifMatch: 0 } : {});
  const data = await res.json();
  if (res.status !== status) throw Error(`${path} ${res.status} ${data.error?.code} ${data.error?.message}`);
  return data;
}

async function reads(w, measure) {
  for (const [label, page, filter] of [
    ['首页', 1, ''],
    ['翻页', 100, ''],
    ['筛选', 1, DEMO_STAFF[0].name],
  ]) {
    const path = `employment/employees?page=${page}&pageSize=20&name=${encodeURIComponent(filter)}`;
    await measure(label, 20, async (time) => {
      const result = await time(() => api(w, path));
      assert.equal(result.page, page);
      assert.equal(result.items.length, 20);
      if (filter) assert(result.items.every((x) => x.name === filter));
    });
  }
  await measure('组织树', 20, async (time) => {
    const tree = await time(() => api(w, 'org/organizations/tree?dimension=admin'));
    assert.equal(tree.total, 300);
  });
}

async function writes({ w, orgs, staff, ids }, measure) {
  const tenantId = w.tenant.id;
  await w.publishedProcess({ nodes: [TRANSFER_NODES[2]] });
  await measure('定时生效', 5, async (time, i) => {
    const expected = [];
    for (const id of staff.slice(5 + i * 20, 25 + i * 20)) {
      const target = await w.application(id, { departmentId: w.subject }, { effectiveDate: '2026-10-02' });
      await w.json(await w.submitRaw(target));
      const view = await w.instanceOf(target.id);
      await w.json(await w.taskAction(w.head.userId, w.pending(view)[0].id, 'approve', view.revision));
      expected.push(target.id);
    }
    const clock = () => new Date('2026-10-02T01:00:00Z');
    const { runs } = await time(() => runEmploymentActivations(w.db, cmd(), { tenantId }, { clock }));
    assert.deepEqual(runs[0].activated.sort(), expected.sort());
    assert.equal(runs[0].errors.length + runs[0].failed.length + runs[0].suspended.length, 0);
  });
  await measure('组织调整', 5, async (time, i) => {
    const { id, itemIds } = await w.approved([w.a], [rename(orgs[i], { addEmployment: true })]);
    // 固定业务时钟下，同一进程应沿用执行权令牌（R2-T08 §7.2）。
    const run = await time(() => w.run({ holderToken: 'bench' }));
    assert(run.claimed && !run.stopped, run.stopped ?? '未领到执行权');
    assert.deepEqual(run.completed, [id]);
    const row = (await w.outcomes(id)).get(itemIds[0]);
    assert.deepEqual([row.execution_result, row.employment_done, row.employment_failed], [1, 100, 0]);
  });
  const master = (kind) => api(w, 'contracts/master-data/' + kind, { code: kind, name: '基准' + kind }, 201);
  const fields = {
    typeId: (await master('types')).id,
    companyId: (await master('companies')).id,
    effectiveDate: '2025-01-01',
    endDate: '2026-09-30',
    termType: 'fixed',
    termMonths: 21,
    signingDate: '2024-12-20',
  };
  await measure('合同导入', 5, async (time, i) => {
    const rows = ids.slice(i * 1000, i * 1000 + 1000).map((employeeId) => ({ employeeId, fields }));
    const result = await time(() => api(w, 'contracts/imports', { mode: 'add', rows }));
    assert.equal(result.count, 1000);
  });
}

export async function run(size, load) {
  const handle = await createTestDb();
  const { db } = handle;
  try {
    const [role] = await db.execute(sql`SELECT current_setting('server_version_num')::int / 10000 AS major
      FROM pg_roles WHERE rolname=current_user AND current_user='app_owner' AND NOT rolsuper AND NOT rolbypassrls`);
    assert.equal(role?.major, 16);
    const data = await seed(db, size);
    const measure = sampler(db, size, load);
    await reads(data.w, measure);
    await writes(data, measure);
  } finally {
    await handle.close();
  }
}
