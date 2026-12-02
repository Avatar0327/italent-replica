import { describe, expect, it } from 'vitest';
import { legalEntityAsOf, type LegalEntityVersion } from './legal-entity.js';

const version = (over: Partial<LegalEntityVersion> & Pick<LegalEntityVersion, 'companyId' | 'startDate'>) => ({
  versionNo: 1,
  stopDate: '9999-12-31',
  ...over,
});

describe('legalEntityAsOf 部门法人归属按生效日取值（F-574，DEC-1025）', () => {
  it('没有任何版本 → 无归属（fail-closed，不兜底成某一法人）', () => {
    expect(legalEntityAsOf([], '2026-11-01')).toBeNull();
  });

  it('生效日早于最早版本的开始日 → 无归属；开始日当天起生效', () => {
    const versions = [version({ companyId: 'X', startDate: '2026-06-01' })];

    expect(legalEntityAsOf(versions, '2026-05-31')).toBeNull();
    expect(legalEntityAsOf(versions, '2026-06-01')?.companyId).toBe('X');
  });

  it('多个版本：取开始日不晚于查询日的最近一版，未来版本在开始日前不可见', () => {
    const versions = [
      version({ companyId: 'X', startDate: '2026-01-01' }),
      version({ companyId: 'Y', startDate: '2026-12-01', versionNo: 2 }),
    ];

    expect(legalEntityAsOf(versions, '2026-11-30')?.companyId).toBe('X');
    expect(legalEntityAsOf(versions, '2026-12-01')?.companyId).toBe('Y');
  });

  it('结束日当天仍有效，次日起无归属（除非有新版本接续）', () => {
    const versions = [version({ companyId: 'X', startDate: '2026-01-01', stopDate: '2026-06-30' })];

    expect(legalEntityAsOf(versions, '2026-06-30')?.companyId).toBe('X');
    expect(legalEntityAsOf(versions, '2026-07-01')).toBeNull();
  });

  it('同一开始日有更正版本：版本号大的覆盖版本号小的，与传入顺序无关', () => {
    const older = version({ companyId: 'X', startDate: '2026-01-01' });
    const corrected = version({ companyId: 'Z', startDate: '2026-01-01', versionNo: 2 });

    expect(legalEntityAsOf([corrected, older], '2026-03-01')?.companyId).toBe('Z');
    expect(legalEntityAsOf([older, corrected], '2026-03-01')?.companyId).toBe('Z');
  });
});
