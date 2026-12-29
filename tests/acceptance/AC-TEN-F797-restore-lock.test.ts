/** DEC-1582：直接调用产品入口会绕过管理库上的计量互斥。 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const entry = 'tests/acceptance/support/tenant-restore.ts';
const guarded = new Set(['restoreTenant', 'openRestoredTenant', 'importTenantBackup', 'mirrorAuthorization']);

function testFiles(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((item) => {
    const path = join(dir, item.name);
    if (item.isDirectory()) {
      return ['node_modules', 'dist', 'build', 'coverage', '.turbo', '.vite'].includes(item.name)
        ? []
        : testFiles(path);
    }
    if (!/\.[cm]?[jt]sx?$/.test(path) || path === entry) return [];
    const inTests = /(^|\/)(tests?|__tests__|testkit|e2e|test-support|fixtures|test-utils)\//.test(path);
    return inTests || /\.(test|spec|test-support)\./.test(path) ? [path] : [];
  });
}

function bypasses(path: string, text: string): string[] {
  if (![...guarded].some((name) => text.includes(name))) return [];
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  const bad: string[] = [];
  const namespaces = new Set<string>();
  function publicEntry(from: ts.Expression): boolean {
    if (!ts.isStringLiteralLike(from)) return false;
    const source = relative(root, resolve(root, dirname(path), from.text));
    return source.replace(/\.[jt]s$/, '') === entry.slice(0, -3);
  }
  function imported(value: ts.Expression): boolean {
    if (ts.isIdentifier(value)) return namespaces.has(value.text);
    if (ts.isAwaitExpression(value) || ts.isParenthesizedExpression(value)) return imported(value.expression);
    if (!ts.isCallExpression(value)) return false;
    if (value.arguments[0] && publicEntry(value.arguments[0])) return false;
    return value.expression.kind === ts.SyntaxKind.ImportKeyword || value.expression.getText(file) === 'require';
  }
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
    const from = node.moduleSpecifier;
    if (!from || publicEntry(from)) continue;
    const names = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
    if (names && ts.isNamespaceImport(names)) namespaces.add(names.name.text);
    if (!names || !(ts.isNamedImports(names) || ts.isNamedExports(names))) continue;
    for (const item of names.elements) {
      const name = (item.propertyName ?? item.name).text;
      if (guarded.has(name)) bad.push(name);
    }
  }
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && imported(node.initializer))
      namespaces.add(node.name.text);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      let name: string | undefined;
      if (ts.isPropertyAccessExpression(node)) name = node.name.text;
      else if (ts.isStringLiteralLike(node.argumentExpression)) name = node.argumentExpression.text;
      if (name && guarded.has(name) && imported(node.expression)) bad.push(name);
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      imported(node.initializer)
    ) {
      for (const item of node.name.elements) {
        const key = item.propertyName ?? item.name;
        const name = ts.isComputedPropertyName(key) && ts.isStringLiteral(key.expression) ? key.expression : key;
        if ((ts.isIdentifier(name) || ts.isStringLiteral(name)) && guarded.has(name.text)) bad.push(name.text);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return bad;
}

it('DEC-1582：换行、别名、再导出与命名空间都不能绕过恢复夹具', () => {
  const path = 'tests/acceptance/sample.test.ts';
  expect(
    bypasses(
      path,
      `import {
    restoreTenant as restore,
    openRestoredTenant
  } from '@italent/api';`,
    ),
  ).toEqual(['restoreTenant', 'openRestoredTenant']);
  expect(bypasses(path, "export { mirrorAuthorization as write } from '@italent/db'")).toEqual(['mirrorAuthorization']);
  expect(bypasses(path, "import * as db from '@italent/db'; db.importTenantBackup()")).toEqual(['importTenantBackup']);
  expect(bypasses(path, "import * as db from '@italent/db'; const { ['importTenantBackup']: load } = db")).toEqual([
    'importTenantBackup',
  ]);
  expect(bypasses(path, "import * as api from '@italent/api'; api['restoreTenant']()")).toEqual(['restoreTenant']);
  expect(bypasses(path, "const { mirrorAuthorization: write } = await import('@italent/db')")).toEqual([
    'mirrorAuthorization',
  ]);
  expect(bypasses(path, "const db = require('@italent/db'); db.mirrorAuthorization()")).toEqual([
    'mirrorAuthorization',
  ]);
  expect(bypasses(path, "import * as restore from './support/tenant-restore.js'; restore.restoreTenant()")).toEqual([]);
  expect(bypasses(path, 'fixture.restoreTenant()')).toEqual([]);
  expect(bypasses(path, "import { restoreTenant } from './support/tenant-restore.js'")).toEqual([]);
});

it('DEC-1582：所有测试的整租户导入、恢复和授权镜像必须经过共享锁', () => {
  const files = ['tests', 'apps', 'packages'].flatMap(testFiles);
  const bad = files.flatMap((path) =>
    bypasses(path, readFileSync(join(root, path), 'utf8')).map((name) => path + ' ' + name),
  );
  expect(bad, '请改用公共入口 ' + entry).toEqual([]);
});
