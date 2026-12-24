/**
 * F-061 PR-1（契约 PR）：标准身份授权补装的台账与编码（docs/08_设计/F-061_标准身份授权补装_方案.md §3、§7.2）。
 * 覆盖 T-14（台账租户隔离与只追加）、T-16（编码 / 指纹守卫），以及 T-01、T-07 里 PR-1 就落地的“装入即记账”：
 * - 授权项编码唯一、可解析、可往返；只有身份定义授予的项才进编码；指纹与 version 匹配（目录变了守卫就失败）；
 * - seed_grant_ledger：租户 RLS、只追加（表属主也不能改删）、同一编码第一次登记的来源为准；
 * - 开通、旧路由补整个身份都走 installProfile，装入即记账；installProfileRows 只写权限行；
 * - 开通后各身份的权限表内容与身份定义逐项一致（拆分 installProfile 不改变落库结果）。
 * 补装、接管、保存登记属于 PR-2 / PR-3，不在本文件。
 */
import { createHash, randomUUID } from 'node:crypto';
import { bootstrapTenantAdmin } from '@italent/api';
import {
  eq,
  permissionProfileApps,
  permissionProfileButtons,
  permissionProfileFields,
  permissionProfileObjects,
  permissionProfiles,
  pgErrorCode,
  seedGrantLedger,
  sql,
  type Tx,
  withTenant,
} from '@italent/db';
import {
  grantCodesDigest,
  grantParentCode,
  objectModifiedMarker,
  parseGrantCode,
  profileLedgerMarker,
  STANDARD_GRANT_CODES,
  STANDARD_GRANT_DIGEST,
  STANDARD_GRANT_ENTRY,
  STANDARD_GRANT_VERSION,
  STANDARD_PROFILES,
  standardGrantItems,
  type StandardProfile,
  validateObjectPermission,
} from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { ERROR_STATUS } from '../../apps/api/src/errors.js';
import { objectCatalog } from '../../apps/api/src/modules/permission/catalog.js';
import { installProfileRows } from '../../apps/api/src/modules/permission/standard-profiles.js';
import { lockTenantSeeds, readLedger, recordLedger } from '../../apps/api/src/seeds/grant-ledger.js';
import { sha256Hex } from '../../packages/domain/src/platform/sha256.js';
import { activeGrantChanges, checkGrantChanges, GRANT_CHANGES_PATH } from '../../scripts/merge-main-lib.mjs';
import { fileAt, fileNow, grantCodesAt, resolveGrantBase } from './support/grant-baseline.js';
import { newUser, PLATFORM, provisioned, seedOperator } from './support/platform-api.js';
import { cmd, seedTenantWithMember, tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
const NOW = new Date('2026-10-10T08:00:00Z');

describe('AC-PLAT-F061 T-16 授权项编码与指纹守卫', () => {
  const items = standardGrantItems();

  it('编码唯一、可解析、往返不变；任何编码段里都不含分隔符', () => {
    expect(new Set(STANDARD_GRANT_CODES).size).toBe(STANDARD_GRANT_CODES.length);
    expect(items.map((item) => item.code)).toEqual([...STANDARD_GRANT_CODES]);
    for (const item of items) {
      const parsed = parseGrantCode(item.code);
      expect(parsed, item.code).toEqual(item);
    }
    for (const profile of STANDARD_PROFILES) {
      for (const object of profile.objects) {
        expect(object.objectCode).not.toMatch(/[/]/);
        for (const field of object.fields) expect(field.fieldCode).not.toMatch(/[/]/);
        for (const button of object.buttons) expect(button.buttonCode).not.toMatch(/[/@]/);
      }
    }
  });

  it('无法识别的编码返回 null，不抛错、不猜测', () => {
    for (const bad of ['', 'x', 'p/o/op:drop', 'p/o/field:f', 'p/o/field:f:x', 'p/o/button:b', 'p/app:', '/app:A'])
      expect(parseGrantCode(bad), bad).toBeNull();
  });

  it('标记编码不在授权项编码里，且可解析为标记', () => {
    const profile = STANDARD_PROFILES[0]!;
    const object = profile.objects[0]!.objectCode;
    expect(profileLedgerMarker(profile.code)).toBe(`${profile.code}/@ledger`);
    expect(objectModifiedMarker(profile.code, object)).toBe(`${profile.code}/${object}/@modified`);
    expect(parseGrantCode(profileLedgerMarker(profile.code))).toEqual({
      kind: 'ledger',
      code: `${profile.code}/@ledger`,
      profileCode: profile.code,
    });
    expect(parseGrantCode(objectModifiedMarker(profile.code, object))).toMatchObject({
      kind: 'modified',
      profileCode: profile.code,
      objectCode: object,
    });
    const codes = new Set(STANDARD_GRANT_CODES);
    expect(codes.has(profileLedgerMarker(profile.code))).toBe(false);
    expect(codes.has(objectModifiedMarker(profile.code, object))).toBe(false);
  });

  it('只有身份定义授予的项才进编码：只读身份无按钮 / 数据操作，系统字段无 edit，未授予的按钮不出现', () => {
    const manager = STANDARD_PROFILES.find((p) => p.code === 'standard_manager')!;
    const managerItems = standardGrantItems([manager]);
    expect(managerItems.some((i) => i.kind === 'button' || i.kind === 'op')).toBe(false);
    expect(managerItems.some((i) => i.kind === 'field' && i.mode === 'view')).toBe(true);
    expect(managerItems.some((i) => i.kind === 'field' && i.mode === 'edit')).toBe(false);

    for (const profile of STANDARD_PROFILES) {
      const granted = new Set(standardGrantItems([profile]).map((i) => i.code));
      for (const object of profile.objects) {
        const definition = objectCatalog.get(object.objectCode)!;
        for (const field of definition.fields.filter((f) => f.system))
          expect(granted.has(`${profile.code}/${object.objectCode}/field:${field.code}:edit`)).toBe(false);
        for (const button of definition.buttons) {
          const code = `${profile.code}/${object.objectCode}/button:${button.code}@${button.level}`;
          expect(granted.has(code), code).toBe(object.buttons.some((b) => b.buttonCode === button.code));
        }
      }
    }
    // 360 一般管理员排除的按钮不是增量（编码里没有）
    const general = STANDARD_PROFILES.find((p) => p.code === 'standard_360_general_admin')!;
    const excluded = general.objects.flatMap((o) =>
      (objectCatalog.get(o.objectCode)?.buttons ?? [])
        .filter((b) => !o.buttons.some((x) => x.buttonCode === b.code))
        .map((b) => `${general.code}/${o.objectCode}/button:${b.code}@${b.level}`),
    );
    expect(excluded.length).toBeGreaterThan(0);
    for (const code of excluded) expect(STANDARD_GRANT_CODES).not.toContain(code);
  });

  it('依赖关系：应用 → 对象查看 → 数据操作 / 字段查看 / 按钮；字段查看 → 字段编辑；应用没有父项', () => {
    const appOf = (objectCode: string) => objectCatalog.get(objectCode)?.application;
    const chain = (code: string) => {
      const out: string[] = [];
      for (let c: string | null = code; c; c = grantParentCode(c, appOf)) out.push(c);
      return out;
    };
    const p = STANDARD_PROFILES.find((x) => x.code === 'standard_hr_admin')!;
    const object = p.objects[0]!.objectCode;
    const edit = items.find(
      (i) => i.kind === 'field' && i.profileCode === p.code && i.objectCode === object && i.mode === 'edit',
    )!;
    expect(chain(edit.code).map((c) => parseGrantCode(c)!.kind)).toEqual(['field', 'field', 'object', 'app']);
    const button = items.find((i) => i.kind === 'button' && i.profileCode === p.code && i.objectCode === object)!;
    expect(chain(button.code).map((c) => parseGrantCode(c)!.kind)).toEqual(['button', 'object', 'app']);
    // 每个授权项的父项都是编码本身的一员；应用项的父项为空
    for (const item of items) {
      const parent = grantParentCode(item.code, appOf);
      if (item.kind === 'app') expect(parent).toBeNull();
      else expect(STANDARD_GRANT_CODES, item.code).toContain(parent);
    }
  });

  it('指纹与 version 匹配（目录变了：version +1 并更新 STANDARD_GRANT_DIGEST）', () => {
    expect(Number.isInteger(STANDARD_GRANT_VERSION) && STANDARD_GRANT_VERSION >= 1).toBe(true);
    expect(grantCodesDigest(STANDARD_GRANT_CODES), '目录变了：version +1 并更新 STANDARD_GRANT_DIGEST').toBe(
      STANDARD_GRANT_DIGEST,
    );
    // 与顺序无关；少一个编码指纹就变
    expect(grantCodesDigest([...STANDARD_GRANT_CODES].reverse())).toBe(STANDARD_GRANT_DIGEST);
    expect(grantCodesDigest(STANDARD_GRANT_CODES.slice(1))).not.toBe(STANDARD_GRANT_DIGEST);
  });

  it('版本历史：编码集合每变一次 version 必须递增（#203 P3，DEC-404）', () => {
    // 每次改动授权项编码集合：version +1，并在这里追加一行“version → 指纹”。只改指纹不改 version 时，这一行对不上而失败；
    // 只改 version 不改编码时，指纹与上一行相同而失败。
    // 合并时定号（DEC-439④，取代 DEC-404 的手工重定）：开发中写占位（当时 main + 1、注释写 PR / 任务），合并前 pnpm merge:main
    // 按合并结果把这一行定为 main 最后一行 + 1 并重算指纹（本分支多次递增并成一行）。这里只放条目与 // 注释行，脚本整块改写。
    const HISTORY: Record<number, string> = {
      7: 'de040eb38bfcd54a',
      8: '1892446da0d1f77c',
      // C1-2b（DEC-399）：新增员工身份 employee_self_service 的授权项
      9: '9805dbb4eadff84b',
      // R3-T04 B2b（#219）：新增字段映射对象，评价规则 / 模块等级预置看全部（DEC-408②）
      10: '622b3592d3bddc96',
      // R3-T04 B3（#229）：新增盘点内容表单 / 流程定义对象
      11: '23cb2ad23825abd9',
      // B5（R3-T02）：评定活动 EvaluationActivity 对象 / 字段授权项
      12: '2077da982ac181f1',
      // R3-T04 B6a：盘点模板及 DEC-415 预置看全部
      13: '547b4d9da5397954',
      // F-091（DEC-413）：评价表投票比例、参考评分与只读权重合计警示
      14: '057bfa81674d414f',
      // R3-T04 B6a-2：步骤表单与结果规则字段授权项
      15: '507b6cf9f37e4f62',
      // R3-T04 B7a：新增项目对象与状态按钮；盘点管理员预置看全部（DEC-415）
      16: 'b3f81d2ad41dd5ab',
      // R3-T04 B7b：项目人才标准引用字段
      17: '02db592a85571f4f',
      // R3-T04 B6b：盘点模板 copy 按钮
      18: '1782e8b0f7923b5a',
      // F-141（DEC-500）：新增 IDP 管理员 / 员工 / 经理标准身份（评定字典看全部按 DEC-503 不进标准身份）
      19: '2b3c3ef8b3ecd838',
      // R2-T03 B1a：任职记录新增离职四个按钮与离职扩展字段（设计 §4A）
      20: 'b5714fcfa1ee115f',
      // BE-7 PT-1：任职记录新增兼职六个按钮与兼职字段（R2-T05 §7.2）
      21: '574b5179e1719f2d',
      // R2 BE-8a：新增黑名单对象，标准版系统管理员 / 人事管理员预置看全部（DEC-415）
      22: 'b0edfe8938d3d701',
      // R2 BE-14a：新增 Offer 对象（TenantBase.Offer）字段 / 按钮授权项
      23: '91de7da514fc2bf7',
      // R2 BE-14a3：新增 Offer 批量审批单对象（TenantBase.OfferBatchApproval，字段 + create / withdraw 按钮），Offer 加当前审批人 / 节点只读字段
      24: '0c846449a622c96a',
      // F-222：Offer 批量审批单按 codex-F185b B1/B2 替换为两个详情页不同意按钮（版本占位，合并时按 main + 1 定号）
      25: '53f228cbbebfe6a7',
      // F-185（DEC-543 / DEC-615）：职业发展新增发展条线 / 拟晋升职级 / 拟晋升职务与当前职级 / 职位 / 职务字段授权项（版本占位，合并时按 main + 1 定号）
      26: '60e4577cfd28309e',
      // R2 BE-14b2：Offer 新增 10 个同步待入职只读系统字段、任职记录新增 2 个（merge:main 定号，DEC-439④）
      27: '7fe93cf66e1b6cb1',
      // R2 BE-15b1：新增试用期考核对象（TenantBase.ProbationAssessment，字段 + Assessment.Create / Assessment.Edit 两个按钮），进标准身份
      // R2 BE-15b1 第 1 轮 P2-2（DEC-415）：试用期考核对象的看全部预置给标准版系统管理员 / 人事管理员（版本占位，合并时按 main + 1 定号）
      28: 'dbfe9141fe60b633',
      // R2-T04 BE-5a：退休四个按钮（DEC-637 A-2）与退休扩展字段；实际退休日期改系统字段（版本占位，合并时按 main + 1 定号）
      29: '2b8399af9a4fd7c1',
      // R2 BE-5c1a：人事新增 6 个退休字段的员工信息字段授权项（版本占位，合并时按 main + 1 定号）
      30: '4430ca0006c0dcba',
      // R2 BE-5d2：任职记录新增意向退休申请按钮 Employment.RetireIntention 与意向日期 / 原因 / 快照三项字段授权项（版本占位，合并时按 main + 1 定号）
      31: 'd377733df73b381b',
      // claude/R2-BE-8b1-exit-blacklist（merge:main 定号，DEC-439④）
      32: 'fd09fce1ad5dde6d',
      // R2 BE-12a：新增人事分析 - 时点员工花名册对象（TenantBase.HrRoster，查看 + 导出按钮），标准版系统管理员 / 人事管理员（DEC-415；版本占位，合并时按 main + 1 定号）
      33: 'ce9992a23cfc6fc6',
      // R2 BE-12b：新增只读对象 TenantBase.HrDashboard（人事看板 查看）及管理员看全部（版本占位，合并时按 main + 1 定号）
      34: '317a95a6b957b4e9',
      // F255A：机构存值 / 申请来源只读字段，版本占位，恢复后由 03 合 main 定号
      35: 'eeae8e14155ed823',
      // F-325：日工资标准仅默认授予组织员工模块管理员（占位，合并时 main + 1）
      36: 'ec8ed8d7ea948c06',
      // BE-10a2：组织调整两对象与申请单看全部（占位，合并时定号）。
      37: 'af83d59e6a2c0208',
      // F-305 / DEC-674：重新提交交接独立详情按钮，本地以前序 32 + 1 占位，合并窗口统一定号。
      // F-250 / DEC-683、DEC-684：HR 首次发起交接原站详情编码，前序 33 + 1 占位；合并时统一定号。
      // F-317：列表行与批量首次发起按钮，前序 34 + 1 占位；合并窗口统一定号。
      38: '60c89fdeb79dd5a2',
      // R2 BE-13a：新增只读对象 TenantBase.HrStructure / HrStructureReport / ContractBoard（人员结构分析、员工结构报表、合同情况 查看）
      // 及管理员看全部（DEC-415；版本占位，合并时按 main + 1 定号）
      39: 'cae83cbcf38de49c',
      // R2 BE-13c：新增只读对象 TenantBase.HrProcessDashboard（人事流程看板 查看）及管理员看全部（版本占位，合并时按 main + 1 定号）
      40: '51ec9097c46fd902',
      // R2 BE-13b：新增只读对象 TenantBase.HrMovement / HrMovementReport（人员流动分析、流动情况报表 查看）
      // 及管理员看全部（DEC-415；版本占位，合并时按 main + 1 定号）
      41: '8ccd03148dfe5d7d',
      // R2-T09a：新增职责转交记录对象 TenantBase.DutyTransferCommon 及两个预置管理员看全部（DEC-415；版本占位，合并时按 main + 1 定号）
      42: 'a453a0856ab8f655',
      // F-323（DEC-706）：人员类别字典对象授权项（两预置管理员）
      43: '10be3d89590b6cf1',
      // F-472（DEC-767）：新增 HR 专员 / HR 经理预置身份；人事管理员去掉看板类授权项（合并时统一定号，DEC-439④）
      44: '04a3bdabbd936e11',
      // F-020 / DEC-790：本人离职、兼职专属授权（占位 44，合并时按 main + 1 定号）。
      45: '79acc91437c2ab79',
      // F-432：司龄校正标准字段；版本为 main + 1 占位，合并时重算。
      46: '2836fdc4e1b54269',
      // F-139a / DEC-814：新增历史离职导入按钮 Employment.DimissionImport@list（三个预置管理员）；版本为 main + 1 占位，合并时重算。
      47: '852cc4f73fe34ee8',
      // F-479 S1（DEC-819）：本人离职申请专属字段 attachmentRefs（员工身份可查看 / 编辑）；版本为 main + 1 占位，合并时重算。
      48: 'acea7ac6a18b528e',
      // F-474-4a（DEC-776 / DEC-778）：员工列表补四列与培训 / 奖励 / 语言子集补字段；版本为 main + 1 占位，合并时重算。
      49: '037c84bc0ad5afb2',
      // F-480（DEC-797，占位同号）：任职记录新增只读系统字段 traineeStartDate（实习开始日）的查看授权
      50: '9a513a1f39304868',
      // F-474-2b（DEC-778②）：组织对象新增只读系统字段 headcount（在岗人数）、establishment（编制），授给能看组织的三个标准管理身份
      51: '43a1b3e881b76d7c',
      // F-474-2a（DEC-776 / DEC-778）：职位职责说明 / 任职要求，职级资源集合与薪资上中下限的字段授权；版本为 main + 1 占位，合并时重算。
      52: 'acbafd07e26b55e1',
      // F-474-7b（DEC-896 U1/U8）：职务职级图谱对象的查看与 rebuild / export 按钮，仅授给系统管理员；main + 1 占位，合并时重算。
      53: 'c0f9b17371601828',
      // F-474-8c-2a（DEC-896④，授权类）：社保档案 / 社保方案两个只读对象授给系统管理员与人事管理员，任职记录新增三个调整字段（仅这两个身份）；main + 1 占位，合并时重算。
      54: '36827d498bb0e95c',
      // F-481-S2：调动电子签署两字段，版本占位 main + 1。
      55: '1a33bcf7af9d536b',
      // F-481-S3a：HR 类身份补发按钮，占位 main + 1，合并阶段统一定号。
      56: '2ceb5a8b5a976b7e',
      // F-481-S3b：签署记录 HR 对象、只读字段与三个按钮（占位 main + 1）。
      57: '2f79070a2978cfe5',
      // F-535：按既有任职字段预置增加返聘计划两项试用期查看权（占位 main + 1）。
      58: 'e7c1b997f9c70f86',
      // BE-16 16a-0（DEC-967 / DEC-415）：五类 HR 按钮及入职域对象与字段（占位 main + 1）。
      59: 'bebebc15f976c1d9',
      // F-602：沿用组织变更的三种预置身份，增加部门法人归属按钮与字段。
      60: '90830bf3a9edd709',
      // F-361① S2（DEC-1026①）：任职对象新增系统字段 deleteReason，四个预置角色同备注可见（占位 main + 1）。
      61: '6933ea3f5d10b17c',
      // F-605 C1（DEC-1035）：两类管理员新增两个省份字段的查看和编辑权限（占位 main + 1）。
      62: '2878016cca5355ab',
      // F-548 S0（DEC-415 / DEC-1032）：两个模块管理员各新增一项报表定义看全部（占位 main + 1）。
      63: '4cc24fa8bbf9cc38',
      // A86（DEC-967 / DEC-1218）：收窄三类 HR 的对象新增权和通用详情按钮（占位 main + 1）。
      64: 'c5a1432001080fc2',
      // FE-R2e2-4c0（DEC-1481 / DEC-1483）两类管理员新增调动原因的查看和编辑权限（占位 main + 1）。
      65: '4f8f25a76d9406d6',
    };
    expect(HISTORY[STANDARD_GRANT_VERSION], `version ${STANDARD_GRANT_VERSION} 没有登记指纹：追加一行`).toBe(
      STANDARD_GRANT_DIGEST,
    );
    const versions = Object.keys(HISTORY)
      .map(Number)
      .sort((a, b) => a - b);
    expect(versions[versions.length - 1], '当前 version 必须是历史里最大的').toBe(STANDARD_GRANT_VERSION);
    for (let i = 1; i < versions.length; i++)
      expect(HISTORY[versions[i]!], `version ${versions[i]} 与上一版指纹相同：编码没变就不该递增`).not.toBe(
        HISTORY[versions[i - 1]!],
      );
  });

  it('编码增删与本 PR 的声明一致：以分叉点的编码为动态基线（F-097）', async (context) => {
    // 实际增删 = 当前编码 − 基线编码（CI 上基线是测试合并提交的 base，即合进最新 main 后本 PR 带来的增删；本地是 merge-base）。
    // 改了授权项编码的 PR 在 standard-grant-changes.json 整份写本 PR 的 reason / add / remove（条目可用“前缀*”）；
    // 文件与基线相同（从 main 继承的上一个 PR 的声明）视为没有声明。新增 / 删除了未声明的编码，或声明的没发生，都判红。
    const base = resolveGrantBase();
    if ('skip' in base) return context.skip(`F-097 动态基线：${base.skip}`);
    const declared = activeGrantChanges(fileAt(base.sha, GRANT_CHANGES_PATH), fileNow(GRANT_CHANGES_PATH));
    const { added, removed, problems } = checkGrantChanges({
      baseCodes: await grantCodesAt(base.sha),
      headCodes: STANDARD_GRANT_CODES,
      declared,
    });
    expect(
      problems,
      `基线 ${base.how}（${base.sha.slice(0, 8)}）：实际新增 ${added.length} 项、删除 ${removed.length} 项；` +
        `把本 PR 有意增删的编码写进 ${GRANT_CHANGES_PATH}`,
    ).toEqual([]);
  });

  it('纯 TS 的 SHA-256 与 node:crypto 一致（含多块、中文、空串）', () => {
    for (const text of [
      '',
      'abc',
      '盘点管理员/TalentReview.Settings/op:view',
      'x'.repeat(55),
      'x'.repeat(56),
      'y'.repeat(1000),
      '😀 emoji 𠮷',
    ])
      expect(sha256Hex(text)).toBe(createHash('sha256').update(text).digest('hex'));
  });

  it('所有标准身份按对象目录校验通过（身份定义不引用未登记的对象 / 字段 / 按钮）', () => {
    for (const profile of STANDARD_PROFILES) {
      for (const permission of profile.objects) {
        const definition = objectCatalog.get(permission.objectCode);
        expect(definition, `${profile.code}/${permission.objectCode}`).toBeDefined();
        expect(validateObjectPermission(definition!, permission)).toEqual([]);
      }
    }
  });

  it('错误码 CATALOG_CHANGED 为 409（统一错误码，PR-3 使用）', () => {
    expect(ERROR_STATUS.CATALOG_CHANGED).toBe(409);
  });
});

/** 一个身份落库后的权限内容（应用、对象 × 数据操作、字段、按钮），与定义逐项比较。 */
async function storedContent(tx: Tx, profileId: string) {
  const [apps, objects, fields, buttons] = await Promise.all([
    tx.select().from(permissionProfileApps).where(eq(permissionProfileApps.profileId, profileId)),
    tx.select().from(permissionProfileObjects).where(eq(permissionProfileObjects.profileId, profileId)),
    tx.select().from(permissionProfileFields).where(eq(permissionProfileFields.profileId, profileId)),
    tx.select().from(permissionProfileButtons).where(eq(permissionProfileButtons.profileId, profileId)),
  ]);
  return {
    apps: apps.map((r) => r.appCode).sort(),
    objects: objects.map((r) => `${r.objectCode}:${r.canCreate}:${r.canUpdate}:${r.canDelete}`).sort(),
    fields: fields.map((r) => `${r.objectCode}/${r.fieldCode}:${r.canView}:${r.canEdit}`).sort(),
    buttons: buttons.map((r) => `${r.objectCode}/${r.buttonCode}@${r.level}`).sort(),
  };
}

function definedContent(profile: StandardProfile) {
  return {
    apps: [...profile.apps].sort(),
    objects: profile.objects
      .map((o) => `${o.objectCode}:${o.dataOperations.create}:${o.dataOperations.update}:${o.dataOperations.delete}`)
      .sort(),
    fields: profile.objects
      .flatMap((o) => o.fields.map((f) => `${o.objectCode}/${f.fieldCode}:${f.view}:${f.edit}`))
      .sort(),
    buttons: profile.objects.flatMap((o) => o.buttons.map((b) => `${o.objectCode}/${b.buttonCode}@${b.level}`)).sort(),
  };
}

const ledgerOf = (tenantId: string, entry = STANDARD_GRANT_ENTRY) =>
  withTenant(testDb().db, tenantId, (tx) => readLedger(tx, entry));
const expectedLedgerCodes = (profiles: readonly StandardProfile[] = STANDARD_PROFILES) =>
  [...standardGrantItems(profiles).map((i) => i.code), ...profiles.map((p) => profileLedgerMarker(p.code))].sort();

describe('AC-PLAT-F061 T-01 装入即记账：开通', () => {
  it('新租户开通：台账含全部标准授权项编码与每个身份的 @ledger（来源 install、同一命令 ID）；权限表与身份定义一致', async () => {
    const { db } = testDb();
    const api = tenantApi(db, { authorize: undefined });
    const operator = await seedOperator(db, 'ops-f061-prov');
    const admin = await newUser(db, 'admin-f061-prov');
    const exception = await newUser(db, 'exception-f061-prov');
    const result = await provisioned(api, operator, {
      firstAdminUserId: admin.id,
      exceptionAdminUserId: exception.id,
      licenses: [{ licenseType: 'core_hr', quota: 10 }],
    });
    const tenantId = result.tenant.id;

    const ledger = await ledgerOf(tenantId);
    expect([...ledger.keys()].sort()).toEqual(expectedLedgerCodes());
    expect(new Set(ledger.values())).toEqual(new Set(['install']));
    const rows = await withTenant(db, tenantId, (tx) => tx.select().from(seedGrantLedger));
    expect(new Set(rows.map((r) => r.commandId)).size).toBe(1);
    expect(rows[0]!.commandId).toBeTruthy();
    expect(new Set(rows.map((r) => r.entry))).toEqual(new Set([STANDARD_GRANT_ENTRY]));
    expect(new Set(rows.map((r) => r.tenantId))).toEqual(new Set([tenantId]));

    await withTenant(db, tenantId, async (tx) => {
      const stored = await tx.select().from(permissionProfiles);
      for (const profile of STANDARD_PROFILES) {
        const row = stored.find((p) => p.code === profile.code)!;
        expect(row.source).toBe('standard');
        expect(await storedContent(tx, row.id), profile.code).toEqual(definedContent(profile));
      }
    });
  });
});

describe('AC-PLAT-F061 T-07 旧路由补整个身份：装入即记账', () => {
  it('新装身份记 install；已装身份再补不新增台账行；租户手工同编码身份（CODE_TAKEN）不记账', async () => {
    const { db } = testDb();
    const api = tenantApi(db, { authorize: undefined });
    const operator = await seedOperator(db, 'ops-f061-legacy');
    const { tenant, user } = await seedTenantWithMember(db, 'f061legacy');
    await bootstrapTenantAdmin(db, { tenantId: tenant.id, userId: user.id }, cmd());
    const manual = await api.request('POST', '/api/tenant/permission/profiles', {
      user: user.id,
      tenant: tenant.id,
      body: { code: 'standard_manager', name: '租户手工建的同编码', apps: ['TenantBase'], licenseType: null },
    });
    expect(manual.status, await manual.clone().text()).toBe(201);

    const backfill = () =>
      api.request('POST', `${PLATFORM}/tenants/${tenant.id}/standard-profiles/backfill`, {
        user: operator.id,
        body: {},
      });
    const first = await backfill();
    expect(first.status, await first.clone().text()).toBe(200);
    const body = (await first.json()) as { installed: string[]; skipped: { code: string; reason: string }[] };
    expect(body.skipped).toEqual([{ code: 'standard_manager', reason: 'CODE_TAKEN' }]);

    const installedProfiles = STANDARD_PROFILES.filter((p) => p.code !== 'standard_manager');
    const ledger = await ledgerOf(tenant.id);
    expect([...ledger.keys()].sort()).toEqual(expectedLedgerCodes(installedProfiles));
    expect(new Set(ledger.values())).toEqual(new Set(['install']));
    expect([...ledger.keys()].some((code) => code.startsWith('standard_manager/'))).toBe(false);

    const second = await backfill();
    expect(second.status).toBe(200);
    expect(((await second.json()) as { installed: string[] }).installed).toEqual([]);
    expect([...(await ledgerOf(tenant.id)).keys()].sort()).toEqual(expectedLedgerCodes(installedProfiles));
  });

  it('installProfileRows 只写权限行与审计，不写台账（F-061 上线前租户夹具）', async () => {
    const { db } = testDb();
    const { tenant } = await seedTenantWithMember(db, 'f061rows');
    const profile = STANDARD_PROFILES.find((p) => p.code === 'standard_hr_specialist')!;
    const write = { tenantId: tenant.id, actorUserId: null, now: NOW, commandId: 'f061-rows' };
    const installed = await withTenant(db, tenant.id, (tx) => installProfileRows(tx, write, profile));
    expect(installed.code).toBe(profile.code);
    await withTenant(db, tenant.id, async (tx) => {
      expect(await storedContent(tx, installed.id)).toEqual(definedContent(profile));
    });
    expect((await ledgerOf(tenant.id)).size).toBe(0);
  });
});

describe('AC-PLAT-F061 T-14 台账租户隔离与只追加', () => {
  const record = (
    tenantId: string,
    codes: string[],
    source: 'install' | 'adopted' | 'tenant_saved' | 'withheld',
    commandId: string | null = 'cmd-1',
  ) =>
    withTenant(testDb().db, tenantId, (tx) =>
      recordLedger(tx, { entry: 'test/entry', codes, source, commandId, now: NOW }),
    );

  it('同一编码第一次登记的来源为准；重复登记返回空；空编码不写', async () => {
    const { tenant } = await seedTenantWithMember(testDb().db, 'f061first');
    expect(await record(tenant.id, ['a', 'b'], 'install')).toEqual(['a', 'b']);
    expect(await record(tenant.id, ['b', 'c'], 'adopted', null)).toEqual(['c']);
    expect(await record(tenant.id, ['a', 'b', 'c'], 'withheld')).toEqual([]);
    expect(await record(tenant.id, [], 'install')).toEqual([]);
    const ledger = await withTenant(testDb().db, tenant.id, (tx) => readLedger(tx, 'test/entry'));
    expect(Object.fromEntries(ledger)).toEqual({ a: 'install', b: 'install', c: 'adopted' });
    const rows = await withTenant(testDb().db, tenant.id, (tx) => tx.select().from(seedGrantLedger));
    expect(rows.find((r) => r.code === 'c')).toMatchObject({ commandId: null, tenantId: tenant.id, recordedAt: NOW });
  });

  it('一次登记很多编码（超过单条语句的参数上限）也整笔成功', async () => {
    const { tenant } = await seedTenantWithMember(testDb().db, 'f061many');
    const codes = Array.from({ length: 21_000 }, (_, i) => `p/o${i}/op:view`);
    expect((await record(tenant.id, codes, 'install')).length).toBe(codes.length);
    const ledger = await withTenant(testDb().db, tenant.id, (tx) => readLedger(tx, 'test/entry'));
    expect(ledger.size).toBe(codes.length);
  });

  it('按登记项 entry 分开读；租户之间互相读不到、也不能以别的租户身份写入', async () => {
    const { db } = testDb();
    const a = await seedTenantWithMember(db, 'f061iso-a');
    const b = await seedTenantWithMember(db, 'f061iso-b');
    await record(a.tenant.id, ['x'], 'install');
    await withTenant(db, a.tenant.id, (tx) =>
      recordLedger(tx, { entry: 'other/entry', codes: ['y'], source: 'adopted', commandId: null, now: NOW }),
    );
    expect([...(await ledgerOf(a.tenant.id, 'test/entry')).keys()]).toEqual(['x']);
    expect([...(await ledgerOf(a.tenant.id, 'other/entry')).keys()]).toEqual(['y']);
    expect((await ledgerOf(b.tenant.id, 'test/entry')).size).toBe(0);
    expect(await withTenant(db, b.tenant.id, (tx) => tx.select().from(seedGrantLedger))).toEqual([]);

    // 在 B 的上下文里直接写 A 的行：RLS WITH CHECK 拒绝
    await expect(
      withTenant(db, b.tenant.id, (tx) =>
        tx.execute(
          sql`INSERT INTO seed_grant_ledger (tenant_id, entry, code, source, recorded_at)
              VALUES (${a.tenant.id}::uuid, 'test/entry', 'forged', 'install', now())`,
        ),
      ),
    ).rejects.toThrow();
    expect((await ledgerOf(a.tenant.id, 'test/entry')).has('forged')).toBe(false);
  });

  it('来源只能是 install / adopted / tenant_saved / withheld', async () => {
    const { tenant } = await seedTenantWithMember(testDb().db, 'f061source');
    await expect(
      withTenant(testDb().db, tenant.id, (tx) =>
        tx.execute(
          sql`INSERT INTO seed_grant_ledger (tenant_id, entry, code, source, recorded_at)
              VALUES (${tenant.id}::uuid, 'test/entry', 'z', 'whatever', now())`,
        ),
      ),
    ).rejects.toThrow();
  });

  it('只追加：应用角色没有改删权限；表属主的 UPDATE / DELETE / TRUNCATE 也被触发器拒绝（55000），行内容不变', async () => {
    const { db } = testDb();
    const { tenant } = await seedTenantWithMember(db, 'f061append');
    await record(tenant.id, ['k'], 'install');
    const before = await withTenant(db, tenant.id, (tx) => tx.select().from(seedGrantLedger));

    for (const statement of [
      sql`UPDATE seed_grant_ledger SET source = 'withheld'`,
      sql`DELETE FROM seed_grant_ledger`,
      sql`TRUNCATE seed_grant_ledger`,
    ])
      await expect(withTenant(db, tenant.id, (tx) => tx.execute(statement))).rejects.toThrow();

    for (const statement of [
      sql`UPDATE seed_grant_ledger SET source = 'withheld'`,
      sql`DELETE FROM seed_grant_ledger`,
      sql`TRUNCATE seed_grant_ledger`,
    ]) {
      const error = await db
        .transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenant.id}, true)`);
          await tx.execute(statement);
        })
        .then(
          () => null,
          (thrown: unknown) => thrown,
        );
      expect(pgErrorCode(error)).toBe('55000');
    }
    expect(await withTenant(db, tenant.id, (tx) => tx.select().from(seedGrantLedger))).toEqual(before);
  });

  it('lockTenantSeeds 接受大小写不同的同一租户 UUID（与 installMissingSeeds 同一把锁，SQL 不变）', async () => {
    const { db } = testDb();
    const { tenant } = await seedTenantWithMember(db, 'f061lock');
    await withTenant(db, tenant.id, async (tx) => {
      await lockTenantSeeds(tx, tenant.id.toUpperCase());
      await lockTenantSeeds(tx, tenant.id);
    });
    await expect(
      withTenant(db, tenant.id, (tx) => lockTenantSeeds(tx, `not-a-uuid-${randomUUID()}`)),
    ).rejects.toThrow();
  });
});
