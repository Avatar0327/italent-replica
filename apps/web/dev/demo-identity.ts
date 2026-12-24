/**
 * 本地演示的开发身份切换（F-025），只在 vite 开发服务器（serve + development）里存在：
 * 浏览器只在 Cookie 里记“选了哪个演示用户”，由本插件在 /api 代理上按 identity.ts 的 HMAC 方案签名身份头。
 * 签名密钥 DEV_IDENTITY_SECRET 只在本地 vite 进程里（来自未入库的 .env.local），不下发到浏览器；
 * 浏览器自带的身份头一律剥掉；只给种子清单里的演示用户签名。生产构建与 preview 不挂本插件；非 development 模式、
 * NODE_ENV≠development 时只剥头不签名（#92 第二轮 P2-2）。
 */
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';

export const DEMO_USER_COOKIE = 'italent_demo_user';
export const DEMO_TENANT_COOKIE = 'italent_demo_tenant';
export const DEMO_PERSONAS_PATH = '/__demo/personas';

// 与 apps/api/src/identity.ts 的 DEV_IDENTITY_HEADER 一致；一致性由 AC-DEMO-F025-dev-identity 用后端解析器验证
const USER_HEADER = 'x-dev-user-id';
const SIGNATURE_HEADER = 'x-dev-identity-signature';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MIN_SECRET_LENGTH = 32;

export interface DemoPersona {
  readonly userId: string;
  readonly name: string;
  readonly role: string;
  readonly entry: string;
}

/** 种子脚本写出的演示清单（`.demo/personas.json`，不入库）。 */
export interface DemoManifest {
  readonly tenantId: string;
  readonly personas: readonly DemoPersona[];
}

export function readCookie(header: string, name: string): string | null {
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

/** 按 Cookie 选中的演示用户生成签名身份头；未选、不在清单、缺密钥时返回 null（后端回 401）。 */
export function demoIdentityHeaders(
  cookieHeader: string,
  manifest: DemoManifest | null,
  secret: string | undefined,
): Record<string, string> | null {
  if (!manifest || !secret || secret.length < MIN_SECRET_LENGTH) return null;
  const userId = readCookie(cookieHeader, DEMO_USER_COOKIE);
  if (!userId || !UUID.test(userId)) return null;
  if (!manifest.personas.some((persona) => persona.userId === userId)) return null;
  const signature = createHmac('sha256', secret).update(userId).digest('hex');
  return { [USER_HEADER]: userId, [SIGNATURE_HEADER]: signature };
}

export function readManifest(path: string): DemoManifest | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as DemoManifest;
  } catch {
    return null;
  }
}

interface ProxyRequestLike {
  removeHeader(name: string): void;
  setHeader(name: string, value: string): void;
}

export function stripDevHeaders(proxyReq: ProxyRequestLike) {
  proxyReq.removeHeader(USER_HEADER);
  proxyReq.removeHeader(SIGNATURE_HEADER);
}

export interface DemoIdentityOptions {
  readonly secret: string | undefined;
  readonly manifestPath: string;
  readonly apiTarget?: string;
}

export function demoIdentityPlugin(options: DemoIdentityOptions) {
  // 只有 vite 开发服务器会调用 configureServer（preview 走 configurePreviewServer），由它置位；见 #92 第二轮 P2-2
  let devServer = false;
  let mode = '';
  const canSign = () => devServer && mode === 'development' && process.env.NODE_ENV === 'development';

  /** 先剥掉浏览器带来的身份头；只有开发服务器 + development 模式 + NODE_ENV=development 才按清单签名。 */
  function signProxyRequest(proxyReq: ProxyRequestLike, req: Pick<IncomingMessage, 'headers'>): void {
    stripDevHeaders(proxyReq);
    if (!canSign()) return;
    const headers = demoIdentityHeaders(req.headers.cookie ?? '', readManifest(options.manifestPath), options.secret);
    for (const [name, value] of Object.entries(headers ?? {})) proxyReq.setHeader(name, value);
  }

  function servePersonas(req: IncomingMessage, res: ServerResponse): void {
    const manifest = readManifest(options.manifestPath);
    const current = readCookie(req.headers.cookie ?? '', DEMO_USER_COOKIE);
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ...(manifest ?? { tenantId: null, personas: [] }), current }));
  }

  // 开发服务器与 preview 的 /api 代理都挂上：preview 里只剥头不签名
  const apiProxy = {
    '/api': {
      target: options.apiTarget ?? 'http://127.0.0.1:3000',
      configure: (proxy: { on(event: 'proxyReq', listener: typeof signProxyRequest): void }) =>
        proxy.on('proxyReq', signProxyRequest),
    },
  };

  const plugin = {
    name: 'italent-demo-identity',
    // 构建不挂；serve（含 preview）挂上以便剥掉伪造身份头，是否签名由 canSign 在每次请求时判定
    apply: (_config: object, env: { command: string }) => env.command === 'serve',
    config: () => ({ server: { proxy: apiProxy }, preview: { proxy: apiProxy } }),
    configResolved(config: { mode: string; server: { host?: string | boolean } }) {
      const host = config.server.host;
      if (typeof host !== 'string' || !['127.0.0.1', '::1', 'localhost'].includes(host))
        throw new Error('开发身份代理只能监听回环地址');
      // B-01 §9：命令行也能覆盖 host，必须在 Vite 实际监听前固定回环地址。
      if (host === 'localhost') config.server.host = '127.0.0.1';
      mode = config.mode;
    },
    configureServer(server: { middlewares: { use(path: string, handler: typeof servePersonas): void } }) {
      devServer = true;
      if (!canSign()) return;
      if (!options.secret || options.secret.length < MIN_SECRET_LENGTH)
        console.warn('[demo] 缺少 DEV_IDENTITY_SECRET（≥32 字符，见 .env.example），/api 请求将不带身份（401）');
      server.middlewares.use(DEMO_PERSONAS_PATH, servePersonas);
    },
    signProxyRequest,
  } satisfies Plugin & { signProxyRequest: typeof signProxyRequest };
  return plugin;
}
