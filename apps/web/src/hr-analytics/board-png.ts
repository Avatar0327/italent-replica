import { captureScale, styleText, type StyleSource } from './board-png-model.js';

/**
 * 不入图的节点（docs/08_设计/R2-T10 §5.2 第 2 条）：筛选编辑区（含脏草稿）、校验提示、下载区、
 * 「查看详情」等操作入口；抽屉与下拉通过 portal 挂在根外，天然不在图里。
 * 已应用筛选回显（`.page-filters > p`）与统计日期留在图里。
 */
export const PNG_EXCLUDE = [
  '[data-board-png="exclude"]',
  '.page-filters > .ant-space',
  '.page-filters > [role="alert"]',
  '[role="dialog"]',
  '.ant-select-dropdown',
].join(',');

export class BoardTooLarge extends Error {}

const XHTML = 'http://www.w3.org/1999/xhtml';
const SVG = 'http://www.w3.org/2000/svg';
type Overrides = Record<string, string>;

/** 用隐藏的 about:blank 文档取各标签默认计算样式，只写出与默认或父节点不同的属性，控制图像体积。 */
class Defaults {
  private frame = document.createElement('iframe');
  private cache = new Map<string, CSSStyleDeclaration>();
  constructor() {
    this.frame.setAttribute('aria-hidden', 'true');
    this.frame.tabIndex = -1;
    this.frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:100px;height:100px;border:0;visibility:hidden';
    document.body.append(this.frame);
  }
  of(element: Element) {
    const key = `${element.namespaceURI}|${element.localName}`;
    let style = this.cache.get(key);
    if (!style) {
      const doc = this.frame.contentDocument!;
      const host = element.namespaceURI === SVG ? doc.body.appendChild(doc.createElementNS(SVG, 'svg')) : doc.body;
      const sample = host.appendChild(doc.createElementNS(element.namespaceURI ?? XHTML, element.localName));
      style = doc.defaultView!.getComputedStyle(sample);
      this.cache.set(key, style);
    }
    return style;
  }
  dispose() {
    this.frame.remove();
  }
}

class Cloner {
  readonly rules: string[] = [];
  private serial = 0;
  constructor(private defaults: Defaults) {}

  /**
   * 不入图节点（`hidden`）连同子树原样克隆但整体隐藏：空位尺寸与基线都与屏幕一致，后续版面不漂移；
   * 隐藏内容（含草稿值）只在内存中的中间 SVG 里，不进入图像像素。
   */
  element(source: Element, parent?: StyleSource, extra: Overrides = {}, hidden = false): Node {
    const own = getComputedStyle(source);
    const overrides: Overrides = { ...extra };
    const blank = hidden || source.matches(PNG_EXCLUDE);
    if (blank) overrides.visibility = 'hidden';
    if (own.display === 'none' || (blank && source instanceof HTMLCanvasElement))
      return this.shallow(source, own, parent, overrides);
    if (source instanceof HTMLCanvasElement) return this.canvas(source, own, parent, overrides);
    const scrolled = /auto|scroll|hidden/.test(own.overflow) && (source.scrollTop || source.scrollLeft);
    if (/auto|scroll/.test(own.overflow)) Object.assign(overrides, clientClip(source, own));
    const clone = this.shallow(source, own, parent, overrides);
    if (source instanceof HTMLImageElement && !source.src.startsWith('data:')) clone.removeAttribute('src');
    this.pseudo(source, own, clone);
    for (const child of source.childNodes) {
      if (child instanceof Element) {
        // 滚动视口只呈现当前可见行：子节点按滚动量平移，容器裁剪（§5.2 第 3 条）。
        const shift: Overrides = {};
        if (scrolled) {
          const transform = getComputedStyle(child).transform;
          const offset = `translate(${-source.scrollLeft}px, ${-source.scrollTop}px)`;
          shift.transform = transform === 'none' ? offset : `${offset} ${transform}`;
        }
        clone.append(this.element(child, own, shift, blank));
      } else if (child.nodeType === Node.TEXT_NODE) clone.append(child.cloneNode());
    }
    return clone;
  }

  private shallow(source: Element, own: StyleSource, parent: StyleSource | undefined, overrides: Overrides) {
    const clone = source.cloneNode(false) as Element;
    clone.removeAttribute('style');
    const style = styleText(own, this.defaults.of(source), parent, overrides);
    if (style) clone.setAttribute('style', style);
    return clone;
  }

  private canvas(source: HTMLCanvasElement, own: StyleSource, parent: StyleSource | undefined, extra: Overrides) {
    const image = document.createElementNS(XHTML, 'img');
    image.setAttribute('src', source.toDataURL('image/png'));
    image.setAttribute('style', styleText(own, this.defaults.of(source), parent, extra));
    return image;
  }

  private pseudo(source: Element, own: StyleSource, clone: Element) {
    for (const kind of ['::before', '::after'] as const) {
      const style = getComputedStyle(source, kind);
      if (style.content === 'none' || style.content === 'normal') continue;
      const name = `board-png-${(this.serial += 1)}`;
      clone.setAttribute('class', `${clone.getAttribute('class') ?? ''} ${name}`.trim());
      this.rules.push(`.${name}${kind}{${styleText(style, this.defaults.of(source), own)}}`);
    }
  }
}

const px = (value: string) => Number.parseFloat(value) || 0;

/**
 * 滚动容器改成 overflow:hidden 后滚动条不再占位，裁切区会扩进原滚动条位置，吃进视口外的行列。
 * 外盒尺寸保持不变，把原滚动条占位并进右 / 下边框（原边框为 0 时用透明边框），
 * 使裁切用的 padding 盒等于原表体客户区 clientWidth × clientHeight（§5.2 第 3 条）。
 */
function clientClip(source: Element, own: StyleSource): Overrides {
  const clip: Overrides = { overflow: 'hidden' };
  if (!(source instanceof HTMLElement) || own.getPropertyValue('display') === 'inline') return clip;
  const border = (side: string) => px(own.getPropertyValue(`border-${side}-width`));
  const gutters = {
    right: source.offsetWidth - source.clientWidth - Math.round(border('left') + border('right')),
    bottom: source.offsetHeight - source.clientHeight - Math.round(border('top') + border('bottom')),
  };
  if (gutters.right < 1 && gutters.bottom < 1) return clip;
  const rect = source.getBoundingClientRect();
  Object.assign(clip, { 'box-sizing': 'border-box', width: `${rect.width}px`, height: `${rect.height}px` });
  for (const [side, gutter] of Object.entries(gutters)) {
    if (gutter < 1) continue;
    const width = border(side);
    clip[`border-${side}-width`] = `${width + gutter}px`;
    if (width > 0) continue;
    clip[`border-${side}-style`] = 'solid';
    clip[`border-${side}-color`] = 'transparent';
  }
  return clip;
}

function background(element: Element | null): string {
  for (let node = element; node; node = node.parentElement) {
    const color = getComputedStyle(node).backgroundColor;
    if (color && color !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(color)) return color;
  }
  return '#fff';
}

function loadImage(url: string) {
  const image = new Image();
  image.decoding = 'sync';
  image.src = url;
  return image.decode().then(() => image);
}

function toPng(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('empty png'))), 'image/png'),
  );
}

/**
 * 把捕获根按屏幕版面画成 PNG：整板纵向全长、滚动表格只取当前视口；只用内联资源，不发请求。
 * 超出像素预算抛 BoardTooLarge；被取消时抛 AbortError。
 */
export async function boardPng(root: HTMLElement, signal: AbortSignal): Promise<Blob> {
  await document.fonts.ready;
  signal.throwIfAborted();
  const rect = root.getBoundingClientRect();
  const width = Math.ceil(rect.width);
  const height = Math.ceil(rect.height);
  const size = captureScale(width, height, window.devicePixelRatio);
  if (!size) throw new BoardTooLarge();
  const defaults = new Defaults();
  let markup: string;
  try {
    const cloner = new Cloner(defaults);
    const clone = cloner.element(root, undefined, { margin: '0' }) as Element;
    if (cloner.rules.length) {
      const sheet = document.createElementNS(XHTML, 'style');
      sheet.textContent = cloner.rules.join('\n');
      clone.prepend(sheet);
    }
    clone.setAttribute('xmlns', XHTML);
    markup = new XMLSerializer().serializeToString(clone);
  } finally {
    defaults.dispose();
  }
  const svg =
    `<svg xmlns="${SVG}" width="${size.width}" height="${size.height}" viewBox="0 0 ${width} ${height}">` +
    `<foreignObject x="0" y="0" width="${width}" height="${height}">${markup}</foreignObject></svg>`;
  const image = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  signal.throwIfAborted();
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d')!;
  context.fillStyle = background(root);
  context.fillRect(0, 0, size.width, size.height);
  context.drawImage(image, 0, 0, size.width, size.height);
  const blob = await toPng(canvas);
  signal.throwIfAborted();
  return blob;
}
