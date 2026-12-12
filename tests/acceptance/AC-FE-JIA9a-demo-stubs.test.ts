import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { build } from 'vite';
import { expect, it, vi } from 'vitest';

// 使用正式 Vite 配置和可独立构建的最小应用，避免因文件缺失而误判拦截成功。
async function bundle(file: string, source: string, entry = file, nodeEnv = 'production') {
  const root = mkdtempSync(join(tmpdir(), 'jia9a-'));
  const put = (path: string, text: string) => {
    const target = join(root, 'src', path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  try {
    put('demo-stubs/approval.ts', 'export const sample = 1');
    put('demo-stubs/transfer.ts', 'export const sample = 2');
    put('fixture.test.ts', "import './demo-stubs/approval.js'");
    put('main.ts', 'export const ready = true');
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
