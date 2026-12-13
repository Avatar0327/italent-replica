import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { build } from 'vite';
import { expect, it, vi } from 'vitest';

const approvalSource = "export const sample = 'demo-completed-transfer'";

// 使用正式 Vite 配置和可独立构建的最小应用，避免因文件缺失而误判拦截成功。
async function bundle(file: string, source: string, entry = file, nodeEnv = 'production', worker?: string) {
  const root = mkdtempSync(join(tmpdir(), 'jia9a-'));
  const put = (path: string, text: string) => {
    const target = join(root, 'src', path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  try {
    put('demo-stubs/approval.ts', approvalSource);
    put('demo-stubs/transfer.ts', 'export const sample = 2');
    put('fixture.test.ts', "import './demo-stubs/approval.js'");
    put('main.ts', 'export const ready = true');
    if (worker) put('job.ts', worker);
    put(file, source);
    vi.stubEnv('NODE_ENV', nodeEnv);
    return await build({
      root,
      configFile: resolve('apps/web/vite.config.ts'),
      resolve: { alias: { '@sample': join(root, 'src/demo-stubs/approval.ts') } },
      mode: 'production',
      logLevel: 'silent',
      build: { write: false, rolldownOptions: { input: join(root, 'src', entry) } },
    });
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}

it('AC-FE-JIA9a 允许现存文件与目标的配对，忽略测试夹具和注释', async () => {
  await bundle('approval/api.ts', "import '../demo-stubs/approval.js'; // import '../demo-stubs/transfer.js'");
});

it('AC-FE-JIA9a 显式开发环境构建允许新引用', async () => {
  await bundle('new/dev.ts', "import '@sample'", undefined, 'development');
});

const job = `const rows = import.meta.glob('./demo-stubs/approval.ts', { eager: true });
self.postMessage(rows['./demo-stubs/approval.ts'].sample);`;
const spawn = "new Worker(new URL('./job.ts', import.meta.url), { type: 'module' })";
const url = "console.log(new URL('./demo-stubs/approval.ts', import.meta.url).href)";

it('AC-FE-JIA9a 非生产对照确有 Worker 产物和内联源文件', async () => {
  const result = await bundle('main.ts', `${spawn}; ${url}`, 'main.ts', 'development', job);
  if (!('output' in result)) throw new Error('预期一次构建');
  const outputs = result.output.map((file) => {
    const text = file.type === 'chunk' ? file.code : file.source;
    return [file.type, typeof text === 'string' ? text : new TextDecoder().decode(text)];
  });
  expect(outputs).toContainEqual(['asset', expect.stringContaining('demo-completed-transfer')]);
  expect(outputs).toContainEqual([
    'chunk',
    expect.stringContaining(`;base64,${Buffer.from(approvalSource).toString('base64')}`),
  ]);
});

it.each([
  ['Worker eager glob', spawn],
  ['内联 Worker eager glob', "import Job from './job.ts?worker&inline'; new Job()"],
  ['new URL 内联源文件', url],
  ['new URL 独立资源', url.replace('approval.ts', 'approval.ts?no-inline')],
])('AC-FE-JIA9a 生产产物禁止 %s 引用替身', async (_, source) => {
  await expect(bundle('main.ts', source, 'main.ts', 'production', job)).rejects.toThrow(/禁止新增 demo-stubs 引用/);
});

it('AC-FE-JIA9a 生产构建保留普通 Worker 和非替身内联资源', async () => {
  await bundle(
    'main.ts',
    `${spawn}; ${url.replace('demo-stubs/approval', 'job')}`,
    'main.ts',
    'production',
    'postMessage(1)',
  );
});

// DEC-1285：大小写不敏感的文件系统上，另一种目录拼写指向同一个替身文件，必须同样拒绝；
// 大小写敏感时该路径不存在，构建失败或拿到空结果，产物同样不能出现替身原文。
const folded = existsSync(tmpdir().toUpperCase());
it.each([
  ['静态导入', "import { sample } from './Demo-Stubs/approval.js'; console.log(sample)"],
  ['eager glob', "console.log(import.meta.glob('./Demo-Stubs/approval.ts', { eager: true }))"],
])('AC-FE-JIA9a 正式生产构建拒绝替身目录大小写变体（%s）', async (_, source) => {
  const result = bundle('main.ts', source);
  if (folded) return expect(result).rejects.toThrow(/禁止新增 demo-stubs 引用/);
  const text = await result.then(
    (out) => ('output' in out ? out.output.map((f) => (f.type === 'chunk' ? f.code : String(f.source))).join() : ''),
    (error: Error) => error.message,
  );
  expect(text).not.toContain('demo-completed-transfer');
});

const legacy = "import '../demo-stubs/approval.js';";
it.each([
  ['approval/api.ts', `${legacy} export const extra = import.meta.glob('../demo-stubs/approval.ts')`],
  ['approval/api.ts', `${legacy} export const eager = import.meta.glob('../demo-stubs/approval.ts', { eager: true })`],
  ['approval/api.ts', `${legacy} import '@sample'`],
  ['new/type-alias.ts', "import type { sample } from '@sample'"],
  ['approval/api.ts', "void import('../demo-stubs/approval.js')"],
  ['new/page.ts', "export * from '../demo-stubs/approval.js'"],
  ['new/type.ts', "import type { sample } from '../demo-stubs/approval.js'"],
  ['new/lazy.ts', "void import('../demo-stubs/approval.js')"],
  ['new/alias.ts', "import '@sample'"],
  ['approval/api.ts', "import '../demo-stubs/transfer.js'"],
  ['transfer/page-model.ts', "import '../demo-stubs/transfer.js'"],
  ['approval/api.ts', `${legacy} void import('../demo-stubs/approval.js')`],
  ['transfer/page-model.ts', "import '../demo-stubs/transfer.js'", 'main.ts'],
])('AC-FE-JIA9a 生产构建拒绝新增引用 %# %s %s', async (file, source, entry = file) => {
  await expect(bundle(file, source, entry)).rejects.toThrow(/禁止新增 demo-stubs 引用/);
});
