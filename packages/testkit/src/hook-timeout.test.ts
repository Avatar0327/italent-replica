/**
 * F-592：useTestDb 的建库钩子超时必须能被覆盖，且优先级固定为
 * 命令行 `--hookTimeout` > 环境变量 `TEST_HOOK_TIMEOUT_MS` > 默认 60 秒（vitest.config.ts，CI 值不变）。
 * 夹具里建库耗时 1.5 秒：钩子超时设 0.5 秒必然报 `Hook timed out in 500ms`，设 20 秒则通过。
 * 在子进程里真实跑 vitest，证明的是“钩子实际用了哪个超时”，而不是调用参数的形状。
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const vitestBin = fileURLToPath(new URL('../../../node_modules/vitest/vitest.mjs', import.meta.url));

function runFixture(args: string[], env: Record<string, string>) {
  const childEnv = { ...process.env, ...env };
  // 父进程是 vitest worker：带着它的 VITEST* 变量，子 vitest 会误以为自己也是 worker。
  for (const key of Object.keys(childEnv)) if (key.startsWith('VITEST')) delete childEnv[key];
  if (!('TEST_HOOK_TIMEOUT_MS' in env)) delete childEnv.TEST_HOOK_TIMEOUT_MS;
  const result = spawnSync(
    process.execPath,
    [vitestBin, 'run', '--config', 'packages/testkit/fixtures/vitest.hook-timeout.config.ts', ...args],
    { cwd: repoRoot, env: childEnv, encoding: 'utf8', timeout: 120_000 },
  );
  return { code: result.status, output: `${result.stdout}\n${result.stderr}` };
}

describe('useTestDb 建库钩子超时可覆盖（F-592）', () => {
  it('未给任何覆盖：沿用默认 60 秒，1.5 秒的建库通过', () => {
    const { code, output } = runFixture([], {});
    expect(output).not.toContain('Hook timed out');
    expect(code).toBe(0);
  }, 150_000);

  it('命令行 --hookTimeout 生效：放宽到 20 秒通过，收紧到 0.5 秒超时', () => {
    expect(runFixture(['--hookTimeout=20000'], {}).code).toBe(0);
    const tight = runFixture(['--hookTimeout=500'], {});
    expect(tight.output).toContain('Hook timed out in 500ms');
    expect(tight.code).not.toBe(0);
  }, 300_000);

  it('环境变量 TEST_HOOK_TIMEOUT_MS 生效', () => {
    expect(runFixture([], { TEST_HOOK_TIMEOUT_MS: '20000' }).code).toBe(0);
    const tight = runFixture([], { TEST_HOOK_TIMEOUT_MS: '500' });
    expect(tight.output).toContain('Hook timed out in 500ms');
    expect(tight.code).not.toBe(0);
  }, 300_000);

  it('两者都给时命令行优先：环境变量收紧、命令行放宽 → 通过；反过来 → 超时', () => {
    expect(runFixture(['--hookTimeout=20000'], { TEST_HOOK_TIMEOUT_MS: '500' }).code).toBe(0);
    const tight = runFixture(['--hookTimeout=500'], { TEST_HOOK_TIMEOUT_MS: '20000' });
    expect(tight.output).toContain('Hook timed out in 500ms');
  }, 300_000);

  it('环境变量超出 1～2147483647（Node 定时器上限）时在加载配置阶段报错：2147483648、超长数字串', () => {
    for (const raw of ['2147483648', '9'.repeat(309)]) {
      const { code, output } = runFixture([], { TEST_HOOK_TIMEOUT_MS: raw });
      expect(output).toContain('TEST_HOOK_TIMEOUT_MS');
      expect(output).not.toContain('Test Files');
      expect(code).not.toBe(0);
    }
  }, 150_000);

  it('环境变量取上限 2147483647 时有效', () => {
    expect(runFixture([], { TEST_HOOK_TIMEOUT_MS: '2147483647' }).code).toBe(0);
  }, 150_000);

  it('环境变量不是正整数时在加载配置阶段直接报错，不静默回退', () => {
    const { code, output } = runFixture([], { TEST_HOOK_TIMEOUT_MS: 'abc' });
    expect(output).toContain('TEST_HOOK_TIMEOUT_MS');
    expect(code).not.toBe(0);
  }, 150_000);
});
