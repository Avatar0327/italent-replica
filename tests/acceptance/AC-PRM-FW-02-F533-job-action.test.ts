import type { ManifestRoute, RouteManifest } from '@italent/api';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { JOB_POLICIES } from '../../apps/api/src/modules/job/policy.js';
import { observeContract, readFrozenContract } from './support/route-policy/baseline.js';
import * as probe from './support/route-policy/probe.js';
import { checkRequired } from './support/route-policy/required.js';
import { JOB } from './support/route-policy/required/job.js';
import * as scan from './support/route-policy/scan.js';

vi.mock('./support/route-policy/probe.js', () => ({ probeEdges: vi.fn() }));

const PATCH = 'PATCH /api/tenant/job/:kind/:id';
const PATCH_PATH = '/api/tenant/job/:kind/:id';
const ACTION = 'object.* 动作';
const EMPLOYMENT_LITERAL = "action: 'object.create'";
const NEIGHBORS = ['GET /api/tenant/job/:kind', 'GET /api/tenant/job/:kind/:id', 'POST /api/tenant/job/:kind'];
const route = (key: string): ManifestRoute => {
  const [method, path] = key.split(' ') as [string, string];
  return { key, method, path, ...JOB_POLICIES.lookup(key)! };
};
const patch = route(PATCH);
const manifest: RouteManifest = { declared: [patch, ...NEIGHBORS.map(route)], middleware: [] };
let index: scan.SourceIndex;

beforeAll(() => {
  index = scan.indexSources();
});
afterEach(() => vi.restoreAllMocks());

function withSource(file: string, before: string, after: string, append = ''): scan.SourceIndex {
  const absolute = path.join(scan.API_SRC, file);
  const info = index.files.get(absolute)!;
  expect(info.sf.text.split(before)).toHaveLength(2);
  const text = info.sf.text.replace(before, after) + append;
  const sf = ts.createSourceFile(absolute, text, ts.ScriptTarget.ES2022, true);
  const defs = new Map(info.defs);
  for (const statement of sf.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) defs.set(statement.name.text, statement.getText(sf));
  }
  return { files: new Map(index.files).set(absolute, { ...info, sf, defs }) };
}

async function observe(source: scan.SourceIndex, literalIsNear: boolean) {
  const { dirs } = scan.moduleDirs(PATCH_PATH);
  const routeFile = path.join(scan.API_SRC, 'modules/job/routes.ts');
  const registrations = scan.scanRegistrations({ files: new Map([[routeFile, source.files.get(routeFile)!]]) });
  const hits = scan.matchRegistrations(registrations, patch.method, patch.path, dirs);
  expect(hits).toHaveLength(1);
  expect(scan.closureText(source, hits[0]!, 4)).toContain(EMPLOYMENT_LITERAL);
  expect(scan.closureText(source, hits[0]!, 3).includes(EMPLOYMENT_LITERAL)).toBe(literalIsNear);

  const frozen = readFrozenContract()!;
  vi.spyOn(scan, 'indexSources').mockReturnValue(source);
  // 用同一份真实注册扫描结果，避免每个源码变异用例重复处理全仓路由。
  vi.spyOn(scan, 'scanRegistrations').mockReturnValue(registrations);
  vi.mocked(probe.probeEdges).mockResolvedValue(
    Object.fromEntries(manifest.declared.map(({ key }) => [key, frozen.routes[key]!.edge])),
  );
  const db = {} as Parameters<typeof observeContract>[0];
  const api = {} as Parameters<typeof observeContract>[1];
  const observed = await observeContract(db, api, manifest);
  for (const key of NEIGHBORS) {
    expect(observed.routes[key]!.primitives, key).toEqual(frozen.routes[key]!.primitives);
  }
  return { facts: observed.routes[PATCH]!.primitives.object, findings: checkRequired(JOB, observed, [patch]) };
}

describe('AC-PRM-FW-02 / F-533（DEC-1043）job PATCH 动作观测', () => {
  it('任职链多一层转发，仍观测到 job PATCH 的对象动作且通过 R8', async () => {
    const source = withSource(
      'modules/employment/write-service.ts',
      'await prepareInheritance(tx, ctx, {\n    ...normalized,',
      'await forwardInheritance(tx, ctx, {\n    ...normalized,',
      '\nfunction forwardInheritance(...args: Parameters<typeof prepareInheritance>) { ' +
        'return prepareInheritance(...args); }\n',
    );
    const { facts, findings } = await observe(source, false);
    expect.soft(facts).toContain(ACTION);
    expect(findings).toEqual([]);
  });

  it.each([
    [
      '处理器调用',
      'modules/job/routes.ts',
      "objectContext(c, deps, objectCode, 'update', revision(c))",
      "objectContext(c, deps, objectCode, 'view', revision(c))",
    ],
    ['共享实现', 'modules/permission/module-route-access.ts', 'action: `object.${operation}`', "action: 'object.view'"],
  ])('%s失配，任职字面量不能代替 job PATCH 授权', async (_anchor, file, before, after) => {
    const { facts, findings } = await observe(withSource(file, before, after), true);
    expectStaleAction(facts, findings);
  });

  it.each([
    ['赋值', "operation = 'view';"],
    ['复合赋值', "operation &&= 'view';"],
    ['解构重赋', "({ fallback: operation } = { fallback: 'view' });"],
    ['变量初始化中的赋值', "const overwritten = (operation = 'view');"],
  ])('授权前%s覆盖操作时，保留两处锚点也必须报 R8 过期', async (_kind, rewrite) => {
    const authorization =
      'await requirePermission(deps.authorize, { ...ctx, action: ' +
      '`object.${operation}`, resource: objectCode, fields: [] });';
    const source = withSource(
      'modules/permission/module-route-access.ts',
      authorization,
      `${rewrite}\n  ${authorization}`,
    );
    const { facts, findings } = await observe(source, true);
    expectStaleAction(facts, findings);
  });
});

function expectStaleAction(facts: readonly string[] | undefined, findings: ReturnType<typeof checkRequired>): void {
  expect.soft(facts).not.toContain(ACTION);
  expect(findings).toEqual([
    { route: PATCH, code: 'REQUIRED_STALE_FACT', detail: '义务登记的事实 object:object.* 动作 探测器已观测不到' },
  ]);
}
