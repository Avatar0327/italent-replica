import { lazyPage, type ModulePages } from '../foundation/page-registry.js';
import { m } from './messages.js';

// 原站在 组织员工 > 职责转交（规格 30 DT-R2）；本系统按 DEC-577 挂在任职应用下、与离职管理同层。
// 入口按本对象显隐（DEC-1427：app-directory 只登记归属、不加授权）；Playwright 在 Node 侧加载本文件，不经 domain 引入。
export const pages: ModulePages = {
  entries: [
    {
      id: 'duty-transfers',
      app: 'transfer',
      label: m.title,
      group: 'people',
      objectCode: 'TenantBase.DutyTransferCommon',
      page: lazyPage('DutyTransferPage', () => import('./DutyTransferPage.js')),
    },
  ],
};
