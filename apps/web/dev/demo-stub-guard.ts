import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

// DEC-1264：Vite 把源码作为 URL 资源时可能只留下字节或 data URI，标记从本次构建的文件生成。
function stubSources(src: string) {
  const dir = resolve(src, 'demo-stubs');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    if (!entry.isFile()) return [];
    const id = resolve(entry.parentPath, entry.name);
    const bytes = readFileSync(id);
    if (!bytes.length) return [];
    return [{ id, source: bytes.toString(), inline: `;base64,${bytes.toString('base64')}` }];
  });
}

export function demoStubGuard(): Plugin {
  let src: string;
  let worker: boolean;
  let ts: typeof typescript;
  const declared = new Set<string>();
  const local = (id: string) => normalizePath(relative(src, id));
  const stub = (id: string) => /(^|\/)demo-stubs\//.test(normalizePath(id));

  // 仅主包里经过逐处检查的静态边可进入白名单。子构建有自己的模块图，不继承主包许可。
  function permitted(ctx: Rolldown.PluginContext, id: string) {
    const info = ctx.getModuleInfo(id);
    if (!info || info.isEntry || info.dynamicImporters.length || !info.importers.length) return false;
    return info.importers.every((from) => declared.has(from) && existing.get(local(from)) === local(id));
  }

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
      worker = config.isWorker;
    },
    async buildStart() {
      if (worker) return;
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
      if (worker) return;
      if (dynamicallyImportedIds.some(stub)) this.error(`禁止新增 demo-stubs 引用：${local(id)} 动态加载`);
      if (importedIds.some(stub) && (!declared.has(id) || !code || !(await check(this, id, code))))
        this.error(`禁止新增 demo-stubs 引用：${local(id)}`);
    },
    // 在 Worker 被封装为普通资源或内联字符串之前，以及主包收齐资源之后，核对同一套产物。
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const sources = stubSources(src);
        for (const file of Object.values(bundle)) {
          const ids = file.type === 'chunk' ? file.moduleIds : file.originalFileNames;
          const unexpected = ids.find((id) => stub(id) && (file.type === 'asset' || !permitted(this, id)));
          if (unexpected) this.error(`禁止新增 demo-stubs 引用：${file.fileName} → ${unexpected}`);

          const content = file.type === 'chunk' ? file.code : file.source;
          const text = typeof content === 'string' ? content : Buffer.from(content).toString();
          const match = sources.find(({ source, inline }) => text.includes(source) || text.includes(inline));
          if (match) this.error(`禁止新增 demo-stubs 引用：${file.fileName} → ${local(match.id)}`);
        }
      },
    },
  };
}
