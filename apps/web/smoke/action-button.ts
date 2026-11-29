import type { Locator, Page } from '@playwright/test';

/**
 * 跨加载态定位动作按钮：加载中 antd 的 loading 图标计入可访问名（「loading 保 存」，DEC-1012②），
 * 故容许 loading 前缀；加载结束后名称只剩按钮文字（F-582），由调用方用精确名断言（F-584）。
 * 保留动作名边界，只容许 loading 前缀和汉字间空格；禁用 / 加载状态仍由调用方断言。
 */
export function actionButton(scope: Page | Locator, label: string) {
  const escaped = [...label].map((character) => character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*');
  return scope.getByRole('button', { name: new RegExp(`^(?:loading\\s*)?${escaped}$`) });
}
