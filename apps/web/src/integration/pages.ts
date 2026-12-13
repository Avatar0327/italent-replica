import { lazyPage, type ModulePages } from '../foundation/page-registry.js';
import { m } from './messages.js';

export const pages: ModulePages = {
  entries: [
    {
      id: 'integration',
      app: 'transfer',
      group: 'people',
      label: m.title,
      objectCode: 'TenantBase.OnboardingIntegration',
      page: lazyPage('IntegrationPage', () => import('./IntegrationPage.js')),
    },
  ],
};
