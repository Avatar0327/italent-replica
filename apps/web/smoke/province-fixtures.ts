import type { Locator, Page } from '@playwright/test';
import { expect } from './fixtures.js';

export async function routeProvinces(page: Page) {
  await page.route('**/insurance/regions', (route) =>
    route.fulfill({
      json: {
        items: [
          { level: 1, code: '110000', name: '北京市' },
          { level: 1, code: '440000', name: '广东省' },
        ],
      },
    }),
  );
}

export async function chooseProvince(page: Page, select: Locator, name: string) {
  await expect(select).toBeEnabled();
  await select.locator('xpath=ancestor::div[contains(@class,"ant-select-selector")]').click();
  const list = await select.getAttribute('aria-controls');
  expect(list).toBeTruthy();
  await page.locator(`[id="${list}"]`).getByText(name, { exact: true }).click();
}
