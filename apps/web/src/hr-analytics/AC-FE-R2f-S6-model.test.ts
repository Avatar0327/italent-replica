import { describe, expect, it } from 'vitest';
import { captureScale, pngFileName, sameVersion, styleText, type StyleSource } from './board-png-model.js';

const style = (values: Record<string, string>): StyleSource => {
  const keys = Object.keys(values);
  return { length: keys.length, item: (index) => keys[index]!, getPropertyValue: (key) => values[key] ?? '' };
};

describe('AC-FE-R2f-10 文件名按租户时区并处理非法字符', () => {
  const instant = new Date('2026-11-27T16:30:05.000Z');

  it('时间戳取租户时区而非浏览器时区，跨日也按租户日期', () => {
    expect(pngFileName('人员流动分析', instant, 'Asia/Shanghai')).toBe('人员流动分析-20261128003005.png');
    expect(pngFileName('人员流动分析', instant, 'America/New_York')).toBe('人员流动分析-20261127113005.png');
    expect(pngFileName('人事流程看板', new Date('2026-01-01T00:00:00.000Z'), 'UTC')).toBe(
      '人事流程看板-20260101000000.png',
    );
  });

  it('B55 名称中的全角竖线合法保留，半角非法字符与控制字符替换，结尾点和空格去掉', () => {
    expect(pngFileName('合同变动｜签署情况统计', instant, 'Asia/Shanghai')).toBe(
      '合同变动｜签署情况统计-20261128003005.png',
    );
    const illegal = 'a/b\\c:d*e?f"g<h>i|j\u0001k. ';
    expect(pngFileName(illegal, instant, 'UTC')).toBe('a_b_c_d_e_f_g_h_i_j_k-20261127163005.png');
    expect(pngFileName(' .. ', instant, 'UTC')).toBe('_-20261127163005.png');
  });
});

describe('AC-FE-R2f-10 像素预算与等比降采样', () => {
  it('按设备像素比输出，比例限在 1～2', () => {
    expect(captureScale(1048, 1992, 2)).toEqual({ scale: 2, width: 2096, height: 3984 });
    expect(captureScale(1048, 1992, 1)).toEqual({ scale: 1, width: 1048, height: 1992 });
    expect(captureScale(1048, 1992, 3)?.scale).toBe(2);
    expect(captureScale(1048, 1992, 0)?.scale).toBe(1);
  });

  it('超出单边或总像素时等比缩小，宽高同比', () => {
    const tall = captureScale(1000, 12_000, 2)!;
    expect(tall.height).toBeLessThanOrEqual(16_384);
    expect(tall.width / tall.height).toBeCloseTo(1000 / 12_000, 3);
    const wide = captureScale(4_000, 8_000, 2)!;
    expect(wide.width * wide.height).toBeLessThanOrEqual(16_384 * 4_096);
    expect(wide.scale).toBeGreaterThan(1);
  });

  it('降到可读下限以下或尺寸无效时返回 null（看板过大）', () => {
    expect(captureScale(1000, 40_000, 2)).toBeNull();
    expect(captureScale(0, 100, 2)).toBeNull();
    expect(captureScale(100, Number.NaN, 2)).toBeNull();
  });
});

describe('AC-FE-R2f-10 克隆样式只写差分并冻结版面', () => {
  const defaults = style({ color: 'black', display: 'block', width: '0px', height: '0px', 'background-image': 'none' });

  it('与默认和父节点都相同的属性不写；宽高总写出', () => {
    const own = style({ color: 'black', display: 'block', width: '0px', height: '0px' });
    expect(styleText(own, defaults, style({ color: 'black', display: 'block' }))).toBe('width:0px;height:0px');
  });

  it('与父节点不同（继承了非默认值）时写出；动画与自定义属性跳过', () => {
    const own = style({ color: 'black', '--token': '1', transition: 'all 1s', cursor: 'pointer' });
    expect(styleText(own, defaults, style({ color: 'red' }))).toBe('color:black');
  });

  it('外链背景替换为 none，data: 资源保留，覆盖项最后写出', () => {
    const own = style({ 'background-image': 'url("https://example.com/a.png")', display: 'flex' });
    expect(styleText(own, defaults, undefined, { display: 'grid' })).toBe('background-image:none;display:grid');
    const inline = style({ 'background-image': 'url("data:image/png;base64,AAAA")' });
    expect(styleText(inline, defaults)).toBe('background-image:url("data:image/png;base64,AAAA")');
  });
});

describe('AC-FE-R2f-10/11 显示版本逐项同一才可下载', () => {
  it('同一回执与筛选引用视为同一版本，换引用、换长度即为新版本', () => {
    const data = { hasDataPermission: true };
    const filters = { asOf: '2026-11-22' };
    expect(sameVersion([data, filters, true], [data, filters, true])).toBe(true);
    expect(sameVersion([data, filters, true], [{ ...data }, filters, true])).toBe(false);
    expect(sameVersion([data, filters, true], [data, filters, false])).toBe(false);
    expect(sameVersion([data], [data, filters])).toBe(false);
  });
});
