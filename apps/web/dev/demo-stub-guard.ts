import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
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
  ['succession/SettingsPage.tsx', 'demo-stubs/succession.ts'],
  ['transfer/TransferList.tsx', 'demo-stubs/transfer.ts'],
  ['transfer/page-model.ts', 'type:demo-stubs/transfer.ts'],
]);

function files(dir: string) {
  const rejectLink = (path: string) => {
    throw new Error(`禁止符号链接：${path} → ${readlinkSync(path)}`);
  };
  const root = lstatSync(dir, { throwIfNoEntry: false });
  if (!root) return [];
  if (root.isSymbolicLink()) rejectLink(dir);
  return readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    const id = resolve(entry.parentPath, entry.name);
    if (entry.isSymbolicLink()) rejectLink(id);
    return entry.isFile() ? [id] : [];
  });
}

// DEC-1265：public 由 Vite 直接复制，不经过模块图。复制前拒绝链接及改名后的源码副本。
function checkPublic(src: string, dir: string) {
  if (!dir) return;
  const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  const copies = new Map(files(dir).map((file) => [digest(file), file]));
  if (!copies.size) return;
  for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const source = resolve(entry.parentPath, entry.name);
    const copy = copies.get(digest(source));
    if (copy) throw new Error(`public 禁止复制源码：${copy} → ${source}`);
  }
}

// DEC-1285：按解析后的真实文件识别替身并统一大小写。大小写不敏感的文件系统上，Demo-Stubs/ 等拼写
// 指向同一文件、模块 id 却不同；源码预检、空壳加载、模块图检查都走这一个判断。
// 每个模块 id 都要判断，按构建缓存（buildStart 盘点替身时清空）；虚拟模块等解析不到真实文件的 id 按原拼写判断。
const identities = new Map<string, string>();
function identity(id: string) {
  const path = normalizePath(id.replace(/[?#].*$/, ''));
  let real = identities.get(path);
  if (real !== undefined) return real;
  try {
    real = normalizePath(realpathSync.native(path)).toLowerCase();
  } catch {
    real = path.toLowerCase();
  }
  identities.set(path, real);
  return real;
}

const stub = (id: string) => /(^|\/)demo-stubs\//.test(identity(id));

// 替身原文都带唯一标记；Vite 内联资源时对整个文件做 Base64，按同样方式预先编码，产物里直接查找。
function stubFiles(src: string) {
  identities.clear();
  return files(resolve(src, 'demo-stubs')).map((file) => {
    if (!file.endsWith('.ts')) throw new Error(`替身目录只允许 .ts 文件：${file}`);
    const inlined = readFileSync(file).toString('base64');
    return { file, key: identity(file), id: normalizePath(relative(src, file)), inlined };
  });
}

// DEC-1274：生产构建把替身换成同名导出的空壳，原文一字不进产物。按字面量形态给空值，
// 读取方照常取属性、遍历，拿到的是空列表；认不出的导出形式直接让构建失败。
export function hollow(ts: typeof typescript, file: string) {
  const tree = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const fail = (node: typescript.Node): never => {
    throw new Error(`替身导出无法生成空壳：${file}@${node.getStart(tree)}`);
  };
  const empty = (node?: typescript.Expression): string => {
    while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)))
      node = node.expression;
    if (!node) return 'null';
    if (ts.isArrayLiteralExpression(node)) return '[]';
    if (ts.isCallExpression(node) && /\.(map|filter|flatMap|slice)$/.test(node.expression.getText(tree))) return '[]';
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) return "''";
    if (ts.isBinaryExpression(node) && ts.isStringLiteralLike(node.left)) return "''";
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node))
      return `() => ${ts.isBlock(node.body) ? returned(node.body) : empty(node.body)}`;
    if (!ts.isObjectLiteralExpression(node)) return 'null';
    const fields = node.properties.map((field) =>
      ts.isPropertyAssignment(field) && !ts.isComputedPropertyName(field.name)
        ? `${field.name.getText(tree)}: ${empty(field.initializer)}`
        : fail(field),
    );
    return `Object.freeze({ ${fields.join(', ')} })`;
  };
  const returned = (body?: typescript.Block) => empty(body?.statements.filter(ts.isReturnStatement).at(-1)?.expression);
  const exports = tree.statements.flatMap((node) => {
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isImportDeclaration(node)) return [];
    const kinds = (ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined)?.map((m) => m.kind) ?? [];
    if (ts.isExportDeclaration(node) || ts.isExportAssignment(node)) fail(node);
    if (!kinds.includes(ts.SyntaxKind.ExportKeyword)) return [];
    if (kinds.length !== 1) fail(node);
    if (ts.isFunctionDeclaration(node) && node.name)
      return `export function ${node.name.text}() { return ${returned(node.body)}; }`;
    if (!ts.isVariableStatement(node)) return fail(node);
    return node.declarationList.declarations.map((item) =>
      ts.isIdentifier(item.name) ? `export const ${item.name.text} = ${empty(item.initializer)};` : fail(item),
    );
  });
  return exports.join('\n');
}

function scan(file: string, text: string, stubs: ReturnType<typeof stubFiles>) {
  const named = /(?:ITALENT#DEMO_STUB:|demo-stubs\/)([\w./-]+)/.exec(text);
  const id = named ? `demo-stubs/${named[1]}` : stubs.find(({ inlined }) => inlined && text.includes(inlined))?.id;
  if (id) throw new Error(`禁止新增 demo-stubs 引用：${file} → ${id}`);
}

function outputDir({ dir, file }: Rolldown.NormalizedOutputOptions) {
  return resolve(dir ?? (file ? dirname(file) : '.'));
}

function outputAudit(
  stubs: ReturnType<typeof stubFiles>,
  permitted: (ctx: Rolldown.PluginContext, id: string) => boolean,
) {
  const outputs = new Set<string>();
  return {
    outputs,
    generate(ctx: Rolldown.PluginContext, bundle: Rolldown.OutputBundle) {
      for (const file of Object.values(bundle)) {
        const asset = file.type === 'asset' && file.originalFileNames.find(stub);
        if (asset) ctx.error(`禁止新增 demo-stubs 引用：${file.fileName} → ${asset}`);
        const content = file.type === 'chunk' ? file.code : file.source;
        scan(file.fileName, typeof content === 'string' ? content : Buffer.from(content).toString(), stubs);
        if (file.type !== 'chunk') continue;
        // 压缩可把常量折叠到引用方，模块本身从 moduleIds 消失。依赖仍保留在引用方的模块信息中。
        const modules = new Set(file.moduleIds.filter(stub));
        for (const from of file.moduleIds) {
          for (const id of ctx.getModuleInfo(from)?.importedIds ?? []) if (stub(id)) modules.add(id);
        }
        for (const id of modules) {
          if (!permitted(ctx, id)) ctx.error(`禁止新增 demo-stubs 引用：${file.fileName} → ${id}`);
        }
      }
    },
    finish() {
      for (const dir of outputs) for (const file of files(dir)) scan(file, readFileSync(file, 'utf8'), stubs);
    },
  };
}

export function demoStubGuard(): Plugin {
  let src: string;
  let publicDir: string;
  let audit: ReturnType<typeof outputAudit>;
  let worker: boolean;
  let ts: typeof typescript;
  let stubs: ReturnType<typeof stubFiles>;
  const declared = new Set<string>();
  const local = (id: string) => normalizePath(relative(src, id));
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
      publicDir = config.publicDir;
      worker = config.isWorker;
    },
    async buildStart() {
      ts = (await import('typescript')).default;
      stubs = stubFiles(src);
      audit = outputAudit(stubs, permitted);
      if (worker) return;
      checkPublic(src, publicDir);
      declared.clear();
      // 含尚未挂载的文件和会被擦除的类型别名。
      for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
        if (!/\.[cm]?[jt]sx?$/.test(file) || /\.test\.[jt]sx?$/.test(file)) continue;
        const id = resolve(src, file);
        if (await check(this, id, readFileSync(id, 'utf8'))) declared.add(id);
      }
    },
    // 先于 Vite 自带的 ?raw / ?url 等加载，带查询参数的替身同样换成空壳。
    load: {
      order: 'pre',
      handler(id) {
        const target = stubs.find(({ key }) => key === identity(id));
        return target && hollow(ts, target.file);
      },
    },
    // glob 展开后核对动态加载与 eager 生成的每处静态导入。
    async moduleParsed({ id, code, importedIds, dynamicallyImportedIds }) {
      if (worker) return;
      if (dynamicallyImportedIds.some(stub)) this.error(`禁止新增 demo-stubs 引用：${local(id)} 动态加载`);
      if (importedIds.some(stub) && (!declared.has(id) || !code || !(await check(this, id, code))))
        this.error(`禁止新增 demo-stubs 引用：${local(id)}`);
    },
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        audit.generate(this, bundle);
      },
    },
    writeBundle(options) {
      audit.outputs.add(outputDir(options));
    },
    closeBundle: {
      order: 'post',
      handler(error) {
        if (!error) audit?.finish();
      },
    },
  };
}
