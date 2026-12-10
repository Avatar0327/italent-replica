import type { Page, Locator } from '@playwright/test';
import { expect } from './fixtures.js';

export const boardExportPath = /\/api\/tenant\/analytics\/[^/]+\/(components|indicators)\/[^/]+\/export\?/;
export const exportAction = (detail: Page | Locator) => detail.getByRole('button', { name: /^导\s*出$/ });

export async function expectBoardDownload(
  page: Page,
  detail: Locator,
  fileName: string,
  filters: Record<string, string>,
) {
  await page.route(boardExportPath, (route) =>
    route.fulfill({ contentType: 'text/csv; charset=utf-8', body: '\ufeff明细行 ID\r\n合成明细\r\n' }),
  );
  await expect(exportAction(detail)).toBeVisible({ timeout: 5000 });
  const request = page.waitForRequest(boardExportPath);
  const file = page.waitForEvent('download');
  await exportAction(detail).click();
  const sent = await request;
  expect(sent.method()).toBe('GET');
  const url = new URL(sent.url());
  const [board, , code] = url.pathname.split('/').slice(-4);
  expect(`${board}-${code}-${filters.asOf}.csv`).toBe(fileName);
  expect(Object.fromEntries(url.searchParams)).toEqual(filters);
  expect((await file).suggestedFilename()).toBe(fileName);
}
