import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defaultClientConditions, defineConfig, loadEnv } from 'vite';
import { demoIdentityPlugin, stripDevHeaders } from './dev/demo-identity.ts';
import { demoStubGuard } from './dev/demo-stub-guard.ts';
import { secretEnv } from '../api/src/secret-env.ts';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

export default defineConfig(({ mode, command, isPreview }) => {
  // 只在本 node 进程读取签名密钥（仓库根 .env.local，不入库）；不加 VITE_ 前缀，不会下发到浏览器
  const devServer = command === 'serve' && !isPreview;
  return {
    plugins: [
      react(),
      demoStubGuard(),
      // F-025：开发身份切换，插件自身只在 serve + development 挂载
      devServer &&
        demoIdentityPlugin({
          secret: secretEnv('DEV_IDENTITY_SECRET', loadEnv(mode, repoRoot, '')),
          manifestPath: `${repoRoot}.demo/personas.json`,
        }),
    ],
    worker: { plugins: () => [demoStubGuard()] },
    resolve: { conditions: ['@italent/source', ...defaultClientConditions] },
    server: { host: '127.0.0.1' },
    // preview 不加载代签插件，仍须剥掉浏览器自带的开发身份头。
    preview: {
      proxy: {
        '/api': {
          target: 'http://127.0.0.1:3000',
          configure: (proxy) => proxy.on('proxyReq', stripDevHeaders),
        },
      },
    },
  };
});
