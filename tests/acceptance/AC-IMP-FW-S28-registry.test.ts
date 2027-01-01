import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
import { expect, it } from 'vitest';

// §8.2a 逐调用点登记（文件、所属函数、被调函数）。同时覆盖把外层入口接到建根 / 建档服务的跳转。
const registry = [
  'org/routes.ts registerWrites createOrganization',
  'org/routes.ts registerWrites writeOrgSettings',
  'org/routes.ts importOrgRows importOrganizations',
  'employment/intern-routes.ts registerInternCreate createInternEntry',
  'offer/sync-scheduler.ts syncOne syncOfferWhenDue',
  'offer/sync.ts syncOfferNow syncOffer',
  'offer/sync.ts syncOfferWhenDue syncOffer',
  'org/write-service.ts createOrganization ensureOrgSetup',
  'org/write-service.ts createOrganization consumeCode',
  'org/import-service.ts importOrganizations ensureOrgSetup',
  'org/import-service.ts importRow createOrganization',
  'org/settings.ts writeOrgSettings ensureOrgSetup',
  'org/codes.ts allocateCode ensureOrgSetup',
  'org/codes.ts reserveCode allocateCode',
  'org/codes.ts releaseCode ensureOrgSetup',
  'org/codes.ts consumeCode ensureOrgSetup',
  'org/codes.ts consumeCode reserveCode',
  'org/routes.ts registerReservations reserveCode',
  'org/routes.ts registerReservations releaseCode',
  'org-adjustment/executors/org-create.ts orgCreateExecutor allocateCode',
  'org-adjustment/executors/org-create.ts orgCreateExecutor createOrganization',
  'employment/routes.ts registerEmployees createEmployee',
  'employment/intern-create.ts resolveEmployee createEmployee',
  'offer/sync.ts createSyncTarget createEmployee',
  'offer/send.ts registerOfferSend syncOfferWhenDue',
  'offer/transitions.ts transferCommand syncOfferWhenDue',
  'offer/transitions.ts registerOfferTransitions syncOfferNow',
  'employment/exit-import-worker.ts runRow writeImportRow',
  'employment/exit-import-row.ts writeImportRow createEmployee',
  'employment/onboard-write.ts writeOnboardRow createEmployee',
  'employment/onboard-worker.ts writeRow writeOnboardRow',
];
const targets = new Set(registry.map((line) => line.split(' ')[2]!));
const candidate = new RegExp('\\b(' + [...targets].join('|') + ')\\b');

function calls(path: string, text: string) {
  if (!candidate.test(text)) return [];
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  const aliases = new Map<string, string>();
  const found: string[] = [];
  function visit(node: ts.Node, owner: string) {
    if (ts.isImportSpecifier(node) && node.propertyName) aliases.set(node.name.text, node.propertyName.text);
    if (ts.isFunctionDeclaration(node) && node.name) owner = node.name.text;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      let name = '';
      if (ts.isIdentifier(callee)) name = aliases.get(callee.text) ?? callee.text;
      if (ts.isPropertyAccessExpression(callee)) name = callee.name.text;
      if (ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression))
        name = callee.argumentExpression.text;
      if (targets.has(name)) found.push([path, owner, name].join(' '));
    }
    ts.forEachChild(node, (child) => visit(child, owner));
  }
  visit(file, '<module>');
  return found;
}

function checkRegistration(actual: string[]) {
  expect([...actual].sort()).toEqual([...registry].sort());
}

it('AC-IMP-FW S-28 非测试源码调用点逐处登记，重复、未登记或失效的调用均失败', () => {
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', 'apps', 'packages'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  }).split('\0');
  const actual = files
    .filter((path) => path.includes('/src/') && /\.[cm]?[jt]sx?$/.test(path) && !/\.(test|spec)\./.test(path))
    .flatMap((path) => calls(path.replace(/^apps\/api\/src\/modules\//, ''), readFileSync(path, 'utf8')));
  checkRegistration(actual);
});

it('AC-IMP-FW S-28 变异自证：已登记文件新增同名调用或别名调用仍被发现', () => {
  const path = 'org/codes.ts';
  const extra = calls(
    path,
    `import {createEmployee as add} from './other.js';
    function allocateCode(){ ensureOrgSetup(tx,ctx); ensureOrgSetup(tx,ctx); add(tx,ctx,input) }`,
  );
  for (const site of extra) expect(() => checkRegistration([...registry, site])).toThrow();
  expect(extra).toEqual([
    'org/codes.ts allocateCode ensureOrgSetup',
    'org/codes.ts allocateCode ensureOrgSetup',
    'org/codes.ts allocateCode createEmployee',
  ]);
});
