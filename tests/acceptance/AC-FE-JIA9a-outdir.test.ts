import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { build } from 'vite';
import { expect, it, vi } from 'vitest';

const marker = 'ITALENT#DEMO_STUB:approval.ts';
const approval = `// ${marker}\nexport const sample = 42;`;
const legacy = "import {sample} from '../demo-stubs/approval.ts'; console.log(sample)";
const svg = `<svg id="${marker}"></svg>`;
const icon = "console.log(new URL('../demo-stubs/icon.svg', import.meta.url))";

async function publish(files: Record<string, string>, entry = legacy, env = 'production') {
  const root = mkdtempSync(join(tmpdir(), 'jia9a4-'));
  const input = 'src/approval/api.ts';
  try {
    for (const [file, content] of Object.entries({
      'src/demo-stubs/approval.ts': approval,
      [input]: entry,
      ...files,
    })) {
      const path = join(root, file);
      mkdirSync(dirname(path), { recursive: true });
      if (content === 'link') symlinkSync(join(root, 'src/demo-stubs/approval.ts'), path);
      else writeFileSync(path, content);
    }
    vi.stubEnv('NODE_ENV', env);
    await build({
      root,
      configFile: resolve('apps/web/vite.config.ts'),
      mode: 'production',
      logLevel: 'silent',
      build: { outDir: 'release', rolldownOptions: { input: join(root, input), output: { entryFileNames: 'app.js' } } },
    });
    return readFileSync(join(root, 'release/app.js'), 'utf8');
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}

it('AC-FE-JIA9a public 下审批替身的改名拷贝也必须拒绝', async () => {
  await expect(publish({ 'public/sub/copy.txt': approval })).rejects.toThrow(/copy\.txt.*demo-stubs\/approval\.ts/);
});

it('AC-FE-JIA9a public 禁止符号链接和普通 src 文件的副本', async () => {
  await expect(publish({ 'public/sub/ref.ts': 'link' })).rejects.toThrow(/符号链接.*ref\.ts/);
  await expect(publish({ 'public/api.txt': legacy })).rejects.toThrow(/api\.txt.*approval\/api\.ts/);
});

it('AC-FE-JIA9a 替身目录只允许 ts，拒绝 new URL 内联 SVG', async () => {
  await expect(publish({ 'src/demo-stubs/icon.svg': svg }, icon)).rejects.toThrow(/demo-stubs\/icon\.svg/);
});

it('AC-FE-JIA9a 移除 SVG 源文件后仍从 outDir 识别 Vite 百分号编码产物', async () => {
  const built = await publish({ 'src/demo-stubs/icon.svg': svg }, icon, 'development');
  expect(built).toMatch(/data:image\/svg\+xml,%3csvg.*ITALENT%23DEMO_STUB/i);
  expect(built).not.toContain(marker);
  await expect(publish({ 'public/nested/icon.js': built })).rejects.toThrow(/icon\.js.*approval\.ts/);
});

it.each([
  ['标记', marker],
  ['模块 id', 'src/demo-stubs/approval.ts'],
  ['Base64', `data:text/plain;base64,${Buffer.from(marker).toString('base64')}`],
])('AC-FE-JIA9a outDir 检查 HTML 中的%s', async (_, value) => {
  await expect(publish({ 'public/nested/a.html': `<p>${value}</p>` })).rejects.toThrow(/a\.html.*approval\.ts/);
});

// 后半段含百分号编码字节，中间夹空格、%20、换行和制表符；Fetch 去掉空白后整体解码。
async function mixed(text: string) {
  const b64 = Buffer.from(`${'-'.repeat(30)}${text}`).toString('base64');
  const tail = [...b64.slice(12)].map((c, i) => (i % 5 ? c : `%${c.charCodeAt(0).toString(16)}`)).join('');
  const url = `data:text/plain;base64,${b64.slice(0, 12)} %20\n\t${tail}`;
  expect(await (await fetch(url)).text()).toContain(text);
  return `<img src="${url}">`;
}

it.each([
  ['标记', marker],
  ['模块 id', 'src/demo-stubs/approval.ts'],
])('AC-FE-JIA9a outDir 完整解码含空白和百分号的 Base64，%s在后半段也拒绝', async (_, value) => {
  const html = await mixed(value);
  await expect(publish({ 'public/nested/a.html': html })).rejects.toThrow(/a\.html.*approval\.ts/);
});

it('AC-FE-JIA9a 同样组合编码的无害 data URL 放行', async () => {
  await expect(publish({ 'public/nested/a.html': await mixed('harmless sample text') })).resolves.toContain('42');
});

it('AC-FE-JIA9a 合法模块保留唯一标记，普通 data 资源放行，同一 chunk 额外标记仍拒绝', async () => {
  const built = await publish({ 'public/ok.css': 'a{background:url(data:image/svg+xml,%3csvg%3e%3c/svg%3e)}' });
  expect(built.split(marker)).toHaveLength(2);
  await expect(publish({}, `${legacy}; console.log('${marker}')`)).rejects.toThrow(/app\.js.*approval\.ts/);
});

it('AC-FE-JIA9a 每个替身模块有对应路径的标记', () => {
  const dir = 'apps/web/src/demo-stubs';
  for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    expect(readFileSync(join(dir, file), 'utf8').split(`ITALENT#DEMO_STUB:${file}`)).toHaveLength(2);
  }
});
