import { MODULE_OBJECTS } from '@italent/domain';
import { expect, it } from 'vitest';
import { menuNodes, type ServerSnapshot } from '../../apps/web/src/foundation/permission-snapshot.js';
import { PAGES } from '../../apps/web/src/foundation/routes.js';

it('AC-FE-F651E1 我的融入计划仅在应用可见且持有融入入口权时出现', () => {
  const entry = (visible: boolean, entryObjects: string[]) => {
    const snapshot: ServerSnapshot = {
      apps: [{ app: 'transfer', visible, entryObjects }],
      scope: [],
      adminMenus: [],
      session: {
        tenantId: 'tenant',
        tenantName: '合成租户',
        userId: 'user',
        employeeId: null,
        displayName: '合成用户',
        timezone: 'Asia/Shanghai',
        today: '2026-12-12',
      },
    };
    return menuNodes(PAGES.menus, snapshot).find((item) => item.key === 'my-integration');
  };
  const grant = [MODULE_OBJECTS.onboardingIntegration.code];
  expect(entry(true, [MODULE_OBJECTS.employmentRecord.code])).toBeUndefined();
  expect(entry(false, grant)).toBeUndefined();
  expect(entry(true, grant)).toMatchObject({ label: '我的融入计划', path: '/my-integration', group: 'work' });
});
