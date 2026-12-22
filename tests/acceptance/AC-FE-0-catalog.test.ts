/// <reference lib="dom" />
import {
  MODULE_OBJECTS as M,
  PERSONNEL_OBJECTS,
  PERSONNEL_REQUEST_OBJECT,
  APPROVAL_OBJECTS,
  TALENT_OBJECTS,
  QUALIFICATION_OBJECTS,
  QUALIFICATION_PAGES,
  EVALUATION_OBJECTS,
  EVALUATION_FLOW_OBJECTS,
  TALENT_REVIEW_OBJECTS,
  SUCCESSION_OBJECTS,
  IDP_OBJECTS,
  survey360,
} from '@italent/domain';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JOB_OBJECT_CODES } from '../../apps/api/src/modules/permission/module-route-access.js';
import { createApiClient } from '../../apps/web/src/foundation/client.js';
import { APP_ROUTES } from '../../apps/web/src/foundation/routes.js';
import { menuObjects } from '../../apps/web/src/foundation/permission-snapshot.js';
import { loadSnapshot } from '../../apps/web/src/foundation/permission-snapshot.js';

// 对照 API 的 catalog/access 登记及 JOB_OBJECT_CODES；自助、经理、企业设置继续用专用入口判定。
const expected = {
  org: [M.organization.code, M.establishment.code],
  job: Object.values(JOB_OBJECT_CODES),
  staff: [
    M.employee,
    M.contract,
    M.contractType,
    M.contractCompany,
    M.offer,
    M.offerBatchApproval,
    M.hrRoster,
    M.hrMovementReport,
    M.hrStructureReport,
    M.hrDashboard,
    M.hrStructure,
    M.hrMovement,
    M.hrProcessDashboard,
    M.contractBoard,
    M.hrReportDesign,
    ...PERSONNEL_OBJECTS,
  ]
    .map((object) => object.code)
    .filter((code) => code !== PERSONNEL_REQUEST_OBJECT),
  // BE-16 16a-0：入职域对象沿 R2-T01 设计 §9.3 / §10 登记在 transfer。
  transfer: [
    M.employmentRecord.code,
    M.probationAssessment.code,
    M.onboardingCollection.code,
    M.onboardingQrCode.code,
    M.onboardingPreparation.code,
    M.onboardingMaterial.code,
    M.onboardingIntegration.code,
    // F-087-14c1（DEC-1427）：职责转交菜单入口按本对象显隐，仅登记归属。
    M.dutyTransfer.code,
  ],
  approval: APPROVAL_OBJECTS.map((object) => object.code),
  self: [PERSONNEL_REQUEST_OBJECT],
  manager: [],
  // F-323（DEC-706）：设置 / 员工 / 人员类别字典与 app-directory 顺序一致；F-481 S1 加电子签署配置。
  settings: [
    M.employmentSettings,
    M.employmentCustomField,
    M.employmentType,
    M.contractSettings,
    M.contractRules,
    M.eSignSettings,
  ].map((object) => object.code),
  talent: Object.values(TALENT_OBJECTS).map((object) => object.code),
  qualification: [...Object.values(QUALIFICATION_OBJECTS), QUALIFICATION_PAGES].map((object) => object.code),
  evaluation: [...Object.values(EVALUATION_OBJECTS), ...Object.values(EVALUATION_FLOW_OBJECTS)].map(
    (object) => object.code,
  ),
  survey360: Object.values(survey360.SURVEY360_OBJECTS).map((object) => object.code),
  'talent-review': Object.values(TALENT_REVIEW_OBJECTS).map((object) => object.code),
  succession: Object.values(SUCCESSION_OBJECTS).map((object) => object.code),
  idp: Object.values(IDP_OBJECTS).map((object) => object.code),
};
afterEach(() => vi.unstubAllGlobals());

describe('AC-FE-0-07 公共对象目录与后端逐应用核对', () => {
  it.each(APP_ROUTES)('$id 完整登记实际对象，不依赖编码前缀', (route) => {
    expect([...menuObjects(route)].sort()).toEqual([...expected[route.id]].sort());
  });
  const singleGrants = APP_ROUTES.filter((route) => route.objectCode).flatMap((route) =>
    expected[route.id].map((code) => ({ app: route.id, code })),
  );
  it.each(singleGrants)('只授予 $code 时仍可进入 $app', async ({ app, code }) => {
    vi.stubGlobal('fetch', async (path: string) => {
      if (path.endsWith('/me/snapshot'))
        return Response.json({
          session: { tenantId: 'tenant', userId: 'user' },
          apps: [{ app, visible: true, entryObjects: [code] }],
          scope: [],
          adminMenus: [],
        });
      if (path.endsWith(`/objects/${code}`))
        return Response.json({
          objectCode: code,
          dataOperations: { create: false, update: false, delete: false },
          viewableFields: ['name'],
          editableFields: [],
          buttons: [],
        });
      if (path.endsWith('/admin-menus')) return Response.json({ items: [] });
      return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 });
    });
    const api = createApiClient(() => ({ tenantId: 'tenant', identityKey: 'user' }));
    const { snapshot: result } = await loadSnapshot(api, new AbortController().signal);
    expect(result.menus.map((menu) => menu.key)).toEqual([
      app,
      ...(code === M.contract.code ? ['contracts'] : []),
      // FE-R2f S1/S2/S3/S4/S5/S7/S8/S9a：数据分析在任一已交付子项可见时显示。
      ...([
        M.hrRoster.code,
        M.hrDashboard.code,
        M.hrStructureReport.code,
        M.hrStructure.code,
        M.hrMovement.code,
        M.hrMovementReport.code,
        M.hrProcessDashboard.code,
        M.contractBoard.code,
      ].includes(code)
        ? ['hr-analytics']
        : []),
      // F-465b：人事报表子菜单按三张报表任一对象显示。
      ...([M.hrRoster.code, M.hrMovementReport.code, M.hrStructureReport.code].includes(code) ? ['hr-reports'] : []),
      ...(code === M.hrReportDesign.code ? ['hr-report-design'] : []),
      ...(code === M.onboardingIntegration.code ? ['integration'] : []),
      ...(app === 'transfer' && code === M.employmentRecord.code
        ? [
            'all-people',
            'employment-records',
            'entries',
            'exit-import-history',
            'exit-settings',
            'exits',
            'interns',
            'offers',
            'part-time',
            'probation-settings',
            'probations',
            'retirement-settings',
            'retirements',
          ]
        : []),
      ...(code === M.onboardingIntegration.code ? ['my-integration'] : []),
      ...(code === M.dutyTransfer.code ? ['duty-transfers'] : []),
      // F-190b：带教信息分组，子项仍沿用原路径。
      ...(app === 'idp' && code === 'IDP.TutorShip' ? ['tutorship-information-group'] : []),
    ]);
    expect(result.objects[code]?.objectCode).toBe(code);
    expect(result.scope.items).toEqual([]);
  });
});
