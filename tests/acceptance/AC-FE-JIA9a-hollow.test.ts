import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build, createServer, normalizePath, type Plugin } from 'vite';
import { expect, it, vi } from 'vitest';

const web = resolve('apps/web');
const stubDir = join(web, 'src/demo-stubs');
const stubs = readdirSync(stubDir).sort();

// 每个替身里在同一次构建的其他模块中找不到的字面量，即该文件独有的内容。
function uniqueLiterals(others: string) {
  return stubs.map((file) => {
    const source = readFileSync(join(stubDir, file), 'utf8');
    const literals = [...source.matchAll(/'([^'\n]{4,})'/g)].map(([, text = '']) => text);
    return [file, literals.filter((text) => !others.includes(text))] as const;
  });
}

it('AC-FE-JIA9a 正式生产构建把 8 个替身全部换成空壳，产物不含替身独有内容，内部员工占位列保留', async () => {
  const loaded = new Map<string, string>();
  const others: string[] = [];
  const probe: Plugin = {
    name: 'probe',
    transform(code, id) {
      if (normalizePath(id).includes('/src/demo-stubs/')) loaded.set(id.slice(stubDir.length + 1), code);
      else others.push(code);
    },
  };
  vi.stubEnv('NODE_ENV', 'production');
  const result = await build({
    root: web,
    configFile: join(web, 'vite.config.ts'),
    mode: 'production',
    logLevel: 'silent',
    plugins: [probe],
    build: { write: false },
  }).finally(() => vi.unstubAllEnvs());
  if (!('output' in result)) throw new Error('预期一次构建');
  const text = result.output.map((file) => (file.type === 'chunk' ? file.code : String(file.source))).join('\n');
  const literals = uniqueLiterals(others.join('\n'));
  expect(literals.filter(([, list]) => !list.length).map(([file]) => file)).toEqual(['evaluation.ts']);
  const leaks = literals.flatMap(([file, list]) =>
    list.filter((literal) => text.includes(literal) || loaded.get(file)?.includes(literal)).map((t) => `${file}：${t}`),
  );
  expect(leaks).toEqual([]);
  expect([...loaded.keys()].sort()).toEqual(stubs);
  for (const code of loaded.values()) expect(code).not.toMatch(/ITALENT#DEMO_STUB|import /);
  expect(loaded.get('evaluation.ts')).toMatch(/evaluationDemoStages = \[\]/);
  expect(loaded.get('self-service.ts')).toMatch(/sections: \[\],\s*widgets: \[\]/);
  // DEC-1281：内部员工 7 个原站占位列只有列标题和宽度，不属于替身，生产构建照常保留（宽度同 F474 验收）。
  const gaps = { loginPhone: 128, contactPhone: 128, department: 128, job: 128, employeeCode: 128, hireDate: 93 };
  for (const [key, width] of Object.entries({ ...gaps, manager: 118 }))
    expect(text).toMatch(new RegExp(`key:\\s*["'\`]${key}["'\`],\\s*title:[^,{}]+,\\s*width:\\s*${width}\\b`));
});

it('AC-FE-JIA9a 开发服务器仍加载替身原文', async () => {
  const server = await createServer({
    root: web,
    configFile: join(web, 'vite.config.ts'),
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    const approval = await server.transformRequest('/src/demo-stubs/approval.ts');
    expect(approval?.code).toContain('demo-completed-transfer');
    const transfer = await server.transformRequest('/src/demo-stubs/transfer.ts');
    expect(transfer?.code).toContain('demo-transfer-1');
  } finally {
    await server.close();
  }
});
