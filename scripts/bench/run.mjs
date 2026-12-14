import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { createServer } from 'vite';

assert(URL.canParse(process.env.TEST_DATABASE_URL), '请设置本机 PG16 的 TEST_DATABASE_URL');
const url = new URL(process.env.TEST_DATABASE_URL);
assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.username === 'app_owner');
const sizes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [5000];
const gate = process.env.MEMGATE ?? `${homedir()}/Code/italent-ops/memgate.sh`;
function load(check) {
  const mem = spawnSync('zsh', [gate], { encoding: 'utf8', env: { ...process.env, PRE_MEM_MIN: '15' } });
  const status = mem.stdout.trim() + ' ' + execFileSync('uptime').toString().trim();
  console.log(status);
  assert(mem.stdout.includes('mem_ok='));
  if (!check) return;
  assert.equal(mem.status, 0, '内存门禁未通过');
  const processes = execFileSync('ps', ['-axo', 'pcpu=,command='], { encoding: 'utf8' }).split('\n');
  const busy = processes.some(
    (p) =>
      /^\s*[\d.]+\s+(\S*\/)?node\s+.*vitest.*\brun\b/.test(p) ||
      /postgres: \w+ italent_t_/.test(p) ||
      (/vitest|postgres/i.test(p) && parseFloat(p) >= 5),
  );
  assert(!busy, '有其他 vitest / PostgreSQL 负载，稍后重跑');
}

if (sizes[0] === 20000) load(true);
const server = await createServer({
  configFile: false,
  server: { middlewareMode: true, watch: null, hmr: false },
  ssr: { resolve: { conditions: ['@italent/source', 'node', 'import'] } },
});
try {
  const { run } = await server.ssrLoadModule('/scripts/bench/baseline.mjs');
  for (const size of sizes) {
    assert([5000, 20000].includes(size));
    load(size === 20000);
    await run(size, load);
  }
} finally {
  await server.close();
}
