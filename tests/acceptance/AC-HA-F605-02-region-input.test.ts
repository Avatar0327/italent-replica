import { describe, expect, it } from 'vitest';
import { normalizeBusinessPatch, parseEmploymentInput } from '../../apps/api/src/modules/employment/fields.js';

const hire = { kind: 'hire', mode: 'direct', effectiveDate: '2026-01-01' };

describe('AC-HA-F605-02 任职输入契约', () => {
  it('接收有效省级编码和显式清空，省略时保持稀疏', () => {
    expect(() => parseEmploymentInput({ ...hire, fields: { placeRegionCode: '110000' } })).not.toThrow();
    expect(parseEmploymentInput({ ...hire, fields: { placeRegionCode: '110000' } }).fields).toEqual({
      placeRegionCode: '110000',
    });
    expect(normalizeBusinessPatch({ fields: { placeRegionCode: null } }).fields).toEqual({ placeRegionCode: null });
    expect(normalizeBusinessPatch({ fields: { place: '合成地点' } }).fields).toEqual({ place: '合成地点' });
  });

  it.each([440000, '', '广东省', '440000.0', ' 440000', '１２３４５６', '440000\n'])('拒绝无效格式 %j', (value) => {
    const fields = { placeRegionCode: value };
    for (const parse of [() => parseEmploymentInput({ ...hire, fields }), () => normalizeBusinessPatch({ fields })]) {
      expect(parse).toThrow(
        expect.objectContaining({
          status: 400,
          code: 'VALIDATION_FAILED',
          details: { field: 'placeRegionCode', reason: 'REGION_CODE_INVALID' },
        }),
      );
    }
  });
});
