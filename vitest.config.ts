import { defaultServerConditions } from 'vite';
import { defineConfig } from 'vitest/config';

// 工作区包通过 `@italent/source` 条件直接解析到 src/*.ts，测试无需先构建。
const sourceConditions = ['@italent/source', ...defaultServerConditions];

/**
 * F-592：钩子超时（含 useTestDb 的建库钩子）默认 60 秒，CI 值不变；高负载的本机冒烟可放宽。
 * 优先级：命令行 `--hookTimeout`（vitest 自带，覆盖配置文件）> 环境变量 `TEST_HOOK_TIMEOUT_MS` > 60_000。
 * 变量给了却不是正整数时直接报错，不静默回退成默认值，免得本机以为放宽了其实没有。
 */
const DEFAULT_HOOK_TIMEOUT_MS = 60_000;
function hookTimeoutMs(raw = process.env.TEST_HOOK_TIMEOUT_MS): number {
  if (raw === undefined || raw === '') return DEFAULT_HOOK_TIMEOUT_MS;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`TEST_HOOK_TIMEOUT_MS 必须是正整数毫秒，收到 ${JSON.stringify(raw)}`);
  return Number(raw);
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
