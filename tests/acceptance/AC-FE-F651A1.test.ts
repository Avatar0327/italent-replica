import { MODULE_OBJECTS } from '@italent/domain';
import { expect, it } from 'vitest';
import { menuNodes, type ServerSnapshot } from '../../apps/web/src/foundation/permission-snapshot.js';
import { appRoute, PAGES } from '../../apps/web/src/foundation/routes.js';

it('AC-FE-F651A1 新员工融入使用任职应用的融入入口权，任职记录权限不能代替', () => {
  const integration = MODULE_OBJECTS.onboardingIntegration.code;
  const menu = (visible: boolean, entryObjects: string[]) => {
    const snapshot: ServerSnapshot = {
      apps: [{ app: 'transfer', visible, entryObjects }],
      adminMenus: [],
      scope: [],
      session: {
        tenantId: 'tenant',
        tenantName: '合成租户',
        timezone: 'Asia/Shanghai',
        today: '2026-03-16',
        userId: 'reader',
        displayName: '合成读者',
        employeeId: null,
      },
    };
    return menuNodes(PAGES.menus, snapshot).find((item) => item.key === 'integration');
  };
  expect(menu(true, [MODULE_OBJECTS.employmentRecord.code])).toBeUndefined();
  expect(menu(false, [integration])).toBeUndefined();
  expect(menu(true, [integration])).toMatchObject({ label: '新员工融入', path: '/integration', group: 'people' });
  expect(appRoute('/integration')?.page?.name).toBe('IntegrationPage');
});
