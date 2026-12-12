import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { normalizePath, type Plugin } from 'vite';

// 甲-9a：每个文件只放行一处既有引用。替换后同步删行，清空即全禁。
const existing = new Map<string, string>([
  ['approval/ApprovalDetail.tsx', 'demo-stubs/approval.ts'],
  ['approval/api.ts', 'demo-stubs/approval.ts'],
  ['contracts/ContractList.tsx', 'demo-stubs/contracts.ts'],
  ['evaluation/EvaluationPage.tsx', 'demo-stubs/evaluation.ts'],
  ['idp/PlanDetail.tsx', 'demo-stubs/idp.ts'],
  ['offers/settings-messages.ts', 'demo-stubs/offers.ts'],
  ['personnel/StaffFilters.tsx', 'demo-stubs/personnel.ts'],
  ['self-service/pages/ManagerPage.tsx', 'demo-stubs/self-service.ts'],
  ['self-service/pages/SelfPage.tsx', 'demo-stubs/self-service.ts'],
  ['self-service/pages/parts.tsx', 'type:demo-stubs/self-service.ts'],
  ['settings/user-columns.tsx', 'demo-stubs/settings-columns.ts'],
  ['succession/SettingsPage.tsx', 'demo-stubs/succession.ts'],
  ['transfer/TransferList.tsx', 'demo-stubs/transfer.ts'],
  ['transfer/page-model.ts', 'type:demo-stubs/transfer.ts'],
]);

export function demoStubGuard(): Plugin {
  let src: string;
  const local = (id: string) => normalizePath(relative(src, id));
  return {
    name: 'demo-stub-guard',
    apply: 'build',
    configResolved(config) {
      src = resolve(config.root, 'src');
    },
    async buildStart() {
      // 仅类型引用和未挂载模块不会进入打包图，在擦除前核对。
      const { default: ts } = await import('typescript');
      for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
        if (!/\.[cm]?[jt]sx?$/.test(file) || /\.test\.[jt]sx?$/.test(file)) continue;
        const code = readFileSync(resolve(src, file), 'utf8');
        if (!code.includes('demo-stubs')) continue;
        const refs = ts
          .preProcessFile(code, true, true)
          .importedFiles.filter(({ fileName }) => /(^|\/)demo-stubs(\/|$)/.test(fileName));
        const [ref] = refs;
        if (!ref) continue;
        const from = normalizePath(file);
        const path = local(resolve(src, dirname(file), ref.fileName)).replace(/\.js$/, '.ts');
        const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest);
        const typeOnly = tree.statements.some(
          (s) =>
            ts.isImportDeclaration(s) && s.importClause?.isTypeOnly && s.moduleSpecifier.getStart(tree) === ref.pos,
        );
        if (refs.length !== 1 || existing.get(from) !== (typeOnly ? `type:${path}` : path))
          this.error(`禁止新增 demo-stubs 引用：${from} → ${refs.map((item) => item.fileName).join(', ')}`);
      }
    },
    // 按解析结果再查别名、glob 和动态导入；仅类型白名单不能用于运行时。
    moduleParsed({ id, importedIds, dynamicallyImportedIds }) {
      for (const dep of [...importedIds, ...dynamicallyImportedIds]) {
        if (!dep.includes('/demo-stubs/')) continue;
        const from = local(id);
        if (local(dep) !== existing.get(from)) this.error(`禁止新增 demo-stubs 引用：${from} → ${local(dep)}`);
      }
    },
  };
}
