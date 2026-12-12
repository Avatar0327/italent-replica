import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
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
  ['settings/user-columns.tsx', 'demo-stubs/settings-columns.ts'],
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

function stubSources(src: string) {
  return files(resolve(src, 'demo-stubs')).map((id) => {
    if (!id.endsWith('.ts')) throw new Error(`替身目录只允许 .ts 文件：${id}`);
    return { id: normalizePath(relative(src, id)), source: readFileSync(id, 'utf8') };
  });
}

// DEC-1270：先截出完整 data URL 再解码，按 Fetch 标准处理。URL 解析会删掉制表符和换行，
// 媒体类型里允许空格；正文的百分号字节先还原，Base64 再去掉 ASCII 空白后整体解码。
// 边界按引号和尖括号截取，可能多截一段尾巴，Base64 只取开头连续的合法字符。
const dataUrl = /d[\t\n\r]*a[\t\n\r]*t[\t\n\r]*a[\t\n\r]*:([^,"\x60<>]*),([^"\x60<>]*)/gi;
const unwrap = (text: string) => text.replace(/[\t\n\r]/g, '');
const percent = (text: string) =>
  text.replace(/(?:%[\da-f]{2})+/gi, (hex) => Buffer.from(hex.replaceAll('%', ''), 'hex').toString());

// 返回原文及每一层解码结果，逐份检查。解码结果比所在的 URL 短，递归必然结束。
function decoded(text: string): string[] {
  const layers = [text];
  for (const [, head = '', body = ''] of text.matchAll(dataUrl)) {
    const plain = percent(unwrap(body));
    layers.push(...decoded(plain));
    if (!/;\s*base64\s*$/i.test(unwrap(head))) continue;
    const data = /^[\w+/=-]*/.exec(plain.replace(/[\t\n\f\r ]/g, ''))?.[0] ?? '';
    layers.push(...decoded(Buffer.from(data, 'base64').toString()));
  }
  return layers;
}

function scan(file: string, text: string, sources: ReturnType<typeof stubSources>) {
  for (const content of decoded(text)) {
    const named = /(?:ITALENT#DEMO_STUB:|demo-stubs\/)([\w./-]+)/.exec(content);
    const id = named ? `demo-stubs/${named[1]}` : sources.find(({ source }) => source && content.includes(source))?.id;
    if (id) throw new Error(`禁止新增 demo-stubs 引用：${file} → ${id}`);
  }
}

function outputDir({ dir, file }: Rolldown.NormalizedOutputOptions) {
  return resolve(dir ?? (file ? dirname(file) : '.'));
}

const stub = (id: string) => /(^|\/)demo-stubs\//.test(normalizePath(id));

function outputAudit(src: string, permitted: (ctx: Rolldown.PluginContext, id: string) => boolean) {
  const sources = stubSources(src);
  const outputs = new Set<string>();
  const stamps = new Map<string, string>();
  // 压缩可把常量折叠到引用方，模块本身从 moduleIds 消失。依赖仍保留在引用方的模块信息中。
  function stamp(ctx: Rolldown.PluginContext, ids: string[], file?: string) {
    const modules = new Set(ids.filter(stub));
    for (const from of ids) {
      for (const id of ctx.getModuleInfo(from)?.importedIds ?? []) if (stub(id)) modules.add(id);
    }
    let suffix = '';
    for (const id of modules) {
      if (file && !permitted(ctx, id)) ctx.error(`禁止新增 demo-stubs 引用：${file} → ${id}`);
      suffix += `\n// ITALENT#DEMO_STUB:${normalizePath(relative(resolve(src, 'demo-stubs'), id))}\n`;
    }
    return suffix;
  }

  return {
    outputs,
    stamp,
    generate(ctx: Rolldown.PluginContext, dir: string, bundle: Rolldown.OutputBundle) {
      for (const file of Object.values(bundle)) {
        const asset = file.type === 'asset' && file.originalFileNames.find(stub);
        if (asset) ctx.error(`禁止新增 demo-stubs 引用：${file.fileName} → ${asset}`);
        const content = file.type === 'chunk' ? file.code : file.source;
        scan(file.fileName, typeof content === 'string' ? content : Buffer.from(content).toString(), sources);
        if (file.type !== 'chunk') continue;
        const suffix = stamp(ctx, file.moduleIds, file.fileName);
        if (!suffix) continue;
        file.code += suffix;
        stamps.set(resolve(dir, file.fileName), suffix);
      }
    },
    finish() {
      for (const dir of outputs) {
        for (const file of files(dir)) {
          const text = readFileSync(file, 'utf8');
          // 仅扣除本次构建在这个文件末尾写入的一份标记，同名副本和额外命中仍拒绝。
          const suffix = stamps.get(file);
          if (suffix && !text.endsWith(suffix)) throw new Error(`替身标记不符：${file} → ${suffix}`);
          scan(file, suffix ? text.slice(0, -suffix.length) : text, sources);
        }
      }
    },
  };
}

export function demoStubGuard(): Plugin {
  let src: string;
  let publicDir: string;
  let audit: ReturnType<typeof outputAudit>;
  let worker: boolean;
  let ts: typeof typescript;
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
      audit = outputAudit(src, permitted);
      if (worker) return;
      checkPublic(src, publicDir);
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
    augmentChunkHash(chunk) {
      return audit.stamp(this, chunk.moduleIds) || undefined;
    },
    generateBundle: {
      order: 'post',
      handler(options, bundle) {
        audit.generate(this, outputDir(options), bundle);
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
