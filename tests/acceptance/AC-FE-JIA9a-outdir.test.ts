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

it.each([
  ['标记', marker],
  ['模块 id', 'src/demo-stubs/approval.ts'],
])('AC-FE-JIA9a outDir 检查 HTML 中的%s', async (_, value) => {
  await expect(publish({ 'public/nested/a.html': `<p>${value}</p>` })).rejects.toThrow(/a\.html.*approval\.ts/);
});

// r5 审出的两种媒体类型写法 × 两类载荷：放进替身后整文件换成空壳，产物里不再出现。
const heads = ['data:text/plain;base64,', 'data:text/plain;charset="utf-8";base64,'];
it.each(heads.flatMap((head) => [marker, 'src/demo-stubs/approval.ts'].map((value) => [head, value])))(
  'AC-FE-JIA9a 替身中的 %s 载荷（%s）在生产构建里被空壳替换',
  async (head, value) => {
    const payload = Buffer.from(value).toString('base64');
    const built = await publish({
      'src/demo-stubs/approval.ts': `// ${marker}\nexport const sample = '${head}${payload}';`,
    });
    expect(built).toContain('console.log');
    expect(built).not.toContain(payload);
    expect(built).not.toContain('data:text/plain');
  },
);

it('AC-FE-JIA9a 6000 条并列无害 CSS data URL 放行', async () => {
  const gif = 'url(data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7)';
  const css = Array.from({ length: 6000 }, (_, i) => `.icon-${i}{background-image:${gif};background-size:1px}`);
  expect(css.join('\n').length).toBeGreaterThan(560_000);
  await expect(publish({ 'public/ok.css': css.join('\n') })).resolves.toContain('console.log');
});

it('AC-FE-JIA9a 合法模块换成空壳不留标记，普通 data 资源放行，同一 chunk 额外标记仍拒绝', async () => {
  const built = await publish({ 'public/ok.css': 'a{background:url(data:image/svg+xml,%3csvg%3e%3c/svg%3e)}' });
  expect(built).toContain('console.log');
  expect(built).not.toContain(marker);
  expect(built).not.toContain('42');
  await expect(publish({}, `${legacy}; console.log('${marker}')`)).rejects.toThrow(/app\.js.*approval\.ts/);
});

it('AC-FE-JIA9a 每个替身模块有对应路径的标记', () => {
  const dir = 'apps/web/src/demo-stubs';
  for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    expect(readFileSync(join(dir, file), 'utf8').split(`ITALENT#DEMO_STUB:${file}`)).toHaveLength(2);
  }
});
