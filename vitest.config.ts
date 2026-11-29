import { defaultServerConditions } from 'vite';
import { defineConfig } from 'vitest/config';

// 工作区包通过 `@italent/source` 条件直接解析到 src/*.ts，测试无需先构建。
const sourceConditions = ['@italent/source', ...defaultServerConditions];

/**
 * F-592：钩子超时（含 useTestDb 的建库钩子）默认 60 秒，CI 值不变；高负载的本机冒烟可放宽。
 * 优先级：命令行 `--hookTimeout`（vitest 自带，覆盖配置文件）> 环境变量 `TEST_HOOK_TIMEOUT_MS` > 60_000。
 * 变量给了却不是 1～2147483647 的整数时直接报错，不静默回退成默认值，免得本机以为放宽了其实没有。
 */
const DEFAULT_HOOK_TIMEOUT_MS = 60_000;
// Node 定时器上限（32 位有符号整数）：超出会被 Node 改成 1ms，超长数字串还会解析成 Infinity 让 vitest 跳过超时包装。
const MAX_HOOK_TIMEOUT_MS = 2_147_483_647;
function hookTimeoutMs(raw = process.env.TEST_HOOK_TIMEOUT_MS): number {
  if (raw === undefined || raw === '') return DEFAULT_HOOK_TIMEOUT_MS;
  const ms = /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(ms) || ms > MAX_HOOK_TIMEOUT_MS) {
    throw new Error(`TEST_HOOK_TIMEOUT_MS 必须是 1～${MAX_HOOK_TIMEOUT_MS} 的整数毫秒，收到 ${JSON.stringify(raw)}`);
  }
  return ms;
}

export default defineConfig({
  resolve: { conditions: sourceConditions },
  ssr: { resolve: { conditions: sourceConditions, externalConditions: ['@italent/source'] } },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts', 'tests/**/*.test.ts'],
    environment: 'node',
    // 每个测试文件各建一个库；PGlite 冷启动较慢，放宽超时
    testTimeout: 30_000,
    hookTimeout: hookTimeoutMs(),
  },
});
