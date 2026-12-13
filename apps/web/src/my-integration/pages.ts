import { lazyPage, type ModulePages } from '../foundation/page-registry.js';
import { m } from './messages.js';

export const pages: ModulePages = {
  entries: [
    {
      id: 'my-integration',
      app: 'transfer',
      group: 'work',
      label: m.title,
      objectCode: 'TenantBase.OnboardingIntegration',
      page: lazyPage('MyIntegrationPage', () => import('./MyIntegrationPage.js')),
    },
  ],
};
