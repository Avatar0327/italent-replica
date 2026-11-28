/** 整板 PNG 的纯规则：文件名、像素预算、样式差分与版本比较（docs/08_设计/R2-T10 §5.2，DEC-708）。 */

/** 浏览器可分配画布的保守上限：单边与总像素均留出余量，避免生成缺页或截断图（§5.2 第 4 条）。 */
export const PNG_LIMITS = { maxSide: 16_384, maxArea: 16_384 * 4_096, minScale: 0.5, maxRatio: 2 } as const;
type Limits = { maxSide: number; maxArea: number; minScale: number; maxRatio: number };

/** 以设备像素比输出；超预算时等比降采样，低于可读下限返回 null（「看板过大，无法生成图片」）。 */
export function captureScale(width: number, height: number, ratio: number, limits: Limits = PNG_LIMITS) {
  if (!(width > 0 && height > 0)) return null;
  const preferred = Math.min(Math.max(ratio || 1, 1), limits.maxRatio);
  const scale = Math.min(
    preferred,
    limits.maxSide / width,
    limits.maxSide / height,
    Math.sqrt(limits.maxArea / (width * height)),
  );
  if (scale < limits.minScale) return null;
  const pixels = { width: Math.floor(width * scale), height: Math.floor(height * scale) };
  return pixels.width > 0 && pixels.height > 0 ? { scale, ...pixels } : null;
}

// Windows / macOS 文件名非法字符；控制字符另按码位替换。结尾的点和空格在 Windows 上会被吞掉。
const ILLEGAL = /[\\/:*?"<>|]/g;
const control = (char: string) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f;
const STAMP = ['year', 'month', 'day', 'hour', 'minute', 'second'] as const;

/** `看板名-yyyyMMddHHmmss.png`，时间按租户时区（DEC-056），不用浏览器本地时区。 */
export function pngFileName(title: string, instant: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const stamp = STAMP.map((type) => parts.find((part) => part.type === type)!.value).join('');
  const name = Array.from(title, (char) => (control(char) ? '_' : char))
    .join('')
    .replace(ILLEGAL, '_')
    .trim()
    .replace(/[. ]+$/, '');
  return `${name || '_'}-${stamp}.png`;
}

export interface StyleSource {
  readonly length: number;
  item(index: number): string;
  getPropertyValue(property: string): string;
}

// 动画、过渡和指针样式不影响静态画面；自定义属性已在计算值里解析。
const SKIPPED = /^(--|transition|animation|cursor|will-change|pointer-events|user-select|-webkit-user)/;
// 克隆在 SVG 图像中渲染，外链资源一律不加载；只保留内联的 data: 资源（§5.2 第 3 条）。
const EXTERNAL_URL = /url\(\s*(?!["']?data:)/i;
// 默认样本是空元素，其宽高与屏幕上的 0 宽 / 0 高节点可能碰巧相同；盒尺寸一律写出以冻结版面。
const FROZEN = new Set(['width', 'height']);

/**
 * 计算样式差分：与同标签默认值不同、或与父节点计算值不同（防止继承到父节点的非默认值）时写出。
 * `overrides` 在最后覆盖，用于捕获根边界、滚动视口与不入图节点。
 */
export function styleText(
  own: StyleSource,
  defaults?: StyleSource,
  parent?: StyleSource,
  overrides: Readonly<Record<string, string>> = {},
) {
  const out: string[] = [];
  for (let index = 0; index < own.length; index += 1) {
    const property = own.item(index);
    if (SKIPPED.test(property) || property in overrides) continue;
    let value = own.getPropertyValue(property);
    const differs =
      !defaults ||
      FROZEN.has(property) ||
      value !== defaults.getPropertyValue(property) ||
      (parent && value !== parent.getPropertyValue(property));
    if (!differs) continue;
    if (EXTERNAL_URL.test(value)) value = 'none';
    out.push(`${property}:${value}`);
  }
  for (const [property, value] of Object.entries(overrides)) out.push(`${property}:${value}`);
  return out.join(';');
}

/** 捕获开始与下载前的显示版本逐项同一（数据回执、已应用筛选、内嵌表回执、权限快照）。 */
export function sameVersion(left: readonly unknown[], right: readonly unknown[]) {
  return left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
}
