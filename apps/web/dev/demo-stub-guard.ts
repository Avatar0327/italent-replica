import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import type typescript from 'typescript';
import { normalizePath, type Plugin, type Rolldown } from 'vite';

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
  let ts: typeof typescript;
  const declared = new Set<string>();
  const local = (id: string) => normalizePath(relative(src, id));
  const stub = (id: string) => id.includes('/demo-stubs/');
  // 按语法位置逐次解析。同一目标的多次导入在打包图里会合并。
  async function check(ctx: Rolldown.PluginContext, id: string, code: string) {
    let seen = false;
    for (const { fileName, pos } of ts.preProcessFile(code, true, true).importedFiles) {
      const target = (await ctx.resolve(fileName, id))?.id ?? fileName;
      if (!stub(target)) continue;
      const tree = ts.createSourceFile(id, code, ts.ScriptTarget.Latest);
      const site = tree.statements.filter(ts.isImportDeclaration).find((s) => s.moduleSpecifier.getStart(tree) === pos);
      const key = site?.importClause?.isTypeOnly ? `type:${local(target)}` : local(target);
      if (!site || seen || existing.get(local(id)) !== key)
        ctx.error(`禁止新增 demo-stubs 引用：${local(id)}@${pos} → ${fileName}`);
      seen = true;
    }
    return seen;
  }
  return {
    name: 'demo-stub-guard',
    apply: 'build',
    applyToEnvironment: (env) => env.config.isProduction,
    configResolved(config) {
      src = resolve(config.root, 'src');
    },
    async buildStart() {
      ts = (await import('typescript')).default;
      declared.clear();
      // 含尚未挂载的文件和会被擦除的类型别名。
      for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
        if (!/\.[cm]?[jt]sx?$/.test(file) || /\.test\.[jt]sx?$/.test(file)) continue;
        const id = resolve(src, file);
        if (await check(this, id, readFileSync(id, 'utf8'))) declared.add(id);
      }
    },
    // glob 展开后核对动态加载与 eager 生成的每处静态导入。
    async moduleParsed({ id, code, importedIds, dynamicallyImportedIds }) {
      if (dynamicallyImportedIds.some(stub)) this.error(`禁止新增 demo-stubs 引用：${local(id)} 动态加载`);
      if (importedIds.some(stub) && (!declared.has(id) || !code || !(await check(this, id, code))))
        this.error(`禁止新增 demo-stubs 引用：${local(id)}`);
    },
  };
}
