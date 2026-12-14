/**
 * F-650a1 r2b：P2-2 编辑用的现值读取（GET /offers/:id/editing）与 P2-6 本人命令摘要的权威关联字段。
 * 普通详情的冻结语义由 AC-F476-08-p6 守住，这里只补“已办审批人兼有编辑权”的编辑读取。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { changeSingle, handledSingle, NAME_A1, NAME_B1, offerDetail } from './AC-F476-p6-support.js';
import { offerApprovalWorld, type OfferView } from './AC-OF-BE14a3-support.js';
import { fullSocial, syncWorld } from './AC-OF-BE14b2-support.js';

const testDb = useTestDb();
const OFFERS = '/api/tenant/offers';
const resultOf = (commandId: string) => `/api/tenant/commands/${commandId}/result`;

describe('P2-2 编辑用的现值读取', () => {
  it('已办审批人兼有编辑权：普通详情仍是冻结快照，编辑读取返回现值、revision 与 rowActions', async () => {
    const w = await offerApprovalWorld(testDb().db, 'r2b-edit-read');
    const s = await handledSingle(w);
    await changeSingle(w, s.offer.id);
    const frozen = await offerDetail(w, s.offer.id, w.head.userId);
    expect(frozen.body).toMatchObject({ name: NAME_A1, contentView: { mode: 'frozen' } });
    expect(frozen.body.revision).toBeUndefined();
    const current = await w.request(w.head.userId, 'GET', `${OFFERS}/${s.offer.id}/editing`);
    expect(current.status, await current.clone().text()).toBe(200);
    expect(await current.json()).toMatchObject({
      id: s.offer.id,
      name: NAME_B1,
      revision: expect.any(Number),
      rowActions: { primary: expect.any(Array) },
    });
  });

  it('无 Offer 编辑权时编辑读取 403，不退回冻结快照', async () => {
    const w = await offerApprovalWorld(testDb().db, 'r2b-edit-denied');
    const s = await handledSingle(w);
    const denied = await w.denyRead(w.head, `/${s.offer.id}/editing`);
    expect(denied.status).toBe(403);
  });
});

describe('P2-6 命令摘要给出权威关联', () => {
  it('编辑失效重建：摘要带 replacedOfferId，新单号即 businessId', async () => {
    const w = await offerApprovalWorld(testDb().db, 'r2b-replaced');
    const put = (o: Pick<OfferView, 'id' | 'revision'>, body: object, key?: string) =>
      w.request(w.applicant.userId, 'PUT', `${OFFERS}/${o.id}`, { ifMatch: o.revision, body, idempotencyKey: key });
    for (const [key, value] of [
      ['offer.send_requires_approval', { social: true, campus: false, intern: false }],
      ['offer.review_fields', { social: ['salaryAfterRegular'], campus: [], intern: [] }],
      ['offer.linkage', { entryCancelRejects: true, reapprovalAllowed: false }],
    ] as const) {
      const set = await w.request(w.hr.id, 'PUT', `/api/tenant/settings/${key}`, { ifMatch: 0, body: { value } });
      expect(set.status, await set.clone().text()).toBe(200);
    }
    const created = await w.social(w.applicant);
    const salaried = await w.json<OfferView>(await put(created, { salaryAfterRegular: 10000 }));
    await w.json(await w.submitRaw(salaried));
    await w.decide(await w.instance(salaried.id), w.head, 'approve');
    const approved = await w.get(salaried.id);
    const copy = await w.json<OfferView & { replacedOfferId?: string }>(
      await put(approved, { salaryAfterRegular: 12000 }, 'r2b-replaced-key'),
    );
    expect(copy.replacedOfferId).toBe(approved.id);
    const summary = await w.request(w.applicant.userId, 'GET', resultOf('r2b-replaced-key'));
    expect(await summary.json()).toMatchObject({ businessId: copy.id, replacedOfferId: approved.id });
  });

  it('同步被跳过：摘要带 entrySync，普通保存的摘要不带多余字段', async () => {
    const w = await syncWorld(testDb().db, 'r2b-skipped');
    const as = { user: w.user.id, tenant: w.tenant.id };
    const offer = await w.accepted(await fullSocial(w));
    const plain = await w.social();
    const sent = await (await w.send(plain)).json();
    const edit = (o: { id: string; revision: number }, body: object, key: string) =>
      w.request('PUT', `/${o.id}`, { ifMatch: o.revision, body, idempotencyKey: key });
    expect((await edit(sent, { plannedEntryDate: '2026-12-01', syncPendingEntry: true }, 'r2b-skip')).status).toBe(200);
    const skipped = await w.seeder.request('GET', resultOf('r2b-skip'), as);
    expect(await skipped.json()).toMatchObject({ businessId: sent.id, entrySync: 'skipped' });
    expect((await edit(offer, { costCenter: 'CC-NEW' }, 'r2b-plain')).status).toBe(200);
    const plainSummary = (await (await w.seeder.request('GET', resultOf('r2b-plain'), as)).json()) as object;
    expect(plainSummary).not.toHaveProperty('entrySync');
    expect(plainSummary).not.toHaveProperty('replacedOfferId');
  });
});
