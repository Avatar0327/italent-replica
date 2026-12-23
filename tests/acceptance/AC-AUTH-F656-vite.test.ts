import { fileURLToPath } from 'node:url';
import { resolveConfig } from 'vite';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../apps/web/', import.meta.url));
const config = (host?: string | boolean, preview = false) =>
  resolveConfig({ root, server: host === undefined ? {} : { host } }, 'serve', 'development', 'development', preview);

it('F656-02 Vite 缺省只监听回环，代理直连 IPv4，不加转发头', async () => {
  const { server, plugins } = await config();
  expect(server.host).toBe('127.0.0.1');
  expect(plugins.some((plugin) => plugin.name === 'italent-demo-identity')).toBe(true);
  const proxy = server.proxy?.['/api'];
  expect(proxy).toMatchObject({ target: 'http://127.0.0.1:3000' });
  expect(typeof proxy === 'object' && proxy.xfwd).toBeFalsy();
});

it.each(['0.0.0.0', '::', true])('F656-02 Vite --host 覆盖为 %s 时拒启', async (host) => {
  await expect(config(host)).rejects.toThrow(/回环/);
});

it('F656-02 preview 和构建均不加载代签插件', async () => {
  for (const result of [await config(undefined, true), await resolveConfig({ root }, 'build')])
    expect(result.plugins.some((plugin) => plugin.name === 'italent-demo-identity')).toBe(false);
});
