/**
 * 甲-6b（安全基线·接口限频，DEC-1431 Q1～Q3）：代理层给 /api 整体加通用洪泛限速。
 * 作用对象：复刻系统。只静态核对 deploy/nginx.conf.example 与部署手册 §2.6.4 / §6.3，不起 nginx。
 * - 限速区键复用 $italent_client_bucket（与应用 clientBucket 同口径），每地址每分钟 3000 次、突发 3000；
 * - 代理限出的 429 走 @italent_rate_limited（契约①同形）；全文不开 proxy_intercept_errors（契约③透传）；
 * - 360 登录 location 仍只挂 italent_login；手册两处写的数值与样例一致（从两边分别解析后比对）。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mapRules, parseNginx, type NgxNode } from './support/deploy-samples.js';

const root = new URL('../../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');
const nginx = read('deploy/nginx.conf.example');
const manual = read('docs/06_部署/01_部署运行手册.md');

const BUCKET = '$italent_client_bucket';
const RATE_LIMITED = '@italent_rate_limited';

const walk = (nodes: readonly NgxNode[]): NgxNode[] => nodes.flatMap((n) => [n, ...walk(n.children)]);
const named = (nodes: readonly NgxNode[], name: string): NgxNode[] => nodes.filter((n) => n.name === name);
const has = (nodes: readonly NgxNode[], name: string, args: readonly string[]): boolean =>
  nodes.some((n) => n.name === name && JSON.stringify(n.args) === JSON.stringify(args));

/** 样例里 /api/ 通用限速的数值；结构不对时返回 undefined，由 apiLimitProblems 报具体原因。 */
function apiLimit(text: string): { perMinute: number; burst: number } | undefined {
  const conf = parseNginx(text);
  const zone = named(conf, 'limit_req_zone').find((n) => n.args.some((a) => a.startsWith('zone=italent_api:')));
  const api = walk(conf).find((n) => n.name === 'location' && JSON.stringify(n.args) === '["/api/"]');
  const limit = named(api?.children ?? [], 'limit_req').find((n) => n.args[0] === 'zone=italent_api');
  const rate = /^rate=(\d+)r\/m$/.exec(zone?.args.find((a) => a.startsWith('rate=')) ?? '');
  const burst = /^burst=(\d+)$/.exec(limit?.args.find((a) => a.startsWith('burst=')) ?? '');
  return rate && burst ? { perMinute: Number(rate[1]), burst: Number(burst[1]) } : undefined;
}

function apiLimitProblems(text: string): string[] {
  const conf = parseNginx(text);
  const all = walk(conf);
  const problems: string[] = [];
  const zones = named(conf, 'limit_req_zone');
  const zoneNames = zones.map((z) => /^zone=([^:]+):/.exec(z.args[1] ?? '')?.[1]);
  const apiZone = zones.filter((z) => /^zone=italent_api:\d+m$/.test(z.args[1] ?? ''));
  if (
    apiZone.length !== 1 ||
    JSON.stringify(apiZone[0]!.args.filter((a) => a !== apiZone[0]!.args[1])) !==
      JSON.stringify([BUCKET, 'rate=3000r/m'])
  )
    problems.push(`缺少 limit_req_zone ${BUCKET} zone=italent_api:… rate=3000r/m（键必须复用地址聚合 map）`);
  if (mapRules(conf, BUCKET).length === 0) problems.push(`没有定义 ${BUCKET} 的 map`);

  const api = all.filter((n) => n.name === 'location' && JSON.stringify(n.args) === '["/api/"]');
  const apiChildren = api.length === 1 ? api[0]!.children : [];
  if (!has(apiChildren, 'limit_req', ['zone=italent_api', 'burst=3000', 'nodelay']))
    problems.push('location /api/ 缺少 limit_req zone=italent_api burst=3000 nodelay');
  if (!has(apiChildren, 'error_page', ['429', '=', RATE_LIMITED]))
    problems.push(`location /api/ 缺少 error_page 429 = ${RATE_LIMITED}`);
  for (const ref of all.filter((n) => n.name === 'limit_req').map((n) => n.args[0]?.replace(/^zone=/, '')))
    if (!zoneNames.includes(ref)) problems.push(`limit_req 引用的区 ${ref} 没有对应的 limit_req_zone`);
  if (!all.some((n) => n.name === 'location' && JSON.stringify(n.args) === JSON.stringify([RATE_LIMITED])))
    problems.push(`缺少命名 location ${RATE_LIMITED}`);

  if (all.some((n) => n.name === 'proxy_intercept_errors'))
    problems.push('出现 proxy_intercept_errors：上游 429 必须原样透传（手册 §2.6.4 契约③）');

  const login = all.filter((n) => n.name === 'location' && n.args.join(' ') === '= /api/survey360/portal/login');
  const loginLimits = login.flatMap((n) => named(n.children, 'limit_req')).map((n) => n.args.join(' '));
  if (login.length !== 1 || JSON.stringify(loginLimits) !== '["zone=italent_login burst=600 nodelay"]')
    problems.push(`360 登录 location 必须只挂 italent_login，实际 ${JSON.stringify(loginLimits)}`);
  return problems;
}

/** 手册某一节里写的 `/api/` 通用限速数值；必须恰好写一次。 */
function manualLimit(heading: RegExp): { perMinute: number; burst: number }[] {
  const start = manual.search(heading);
  if (start < 0) return [];
  const body = manual.indexOf('\n', start) + 1;
  const next = manual.slice(body).search(/^#{1,4} /m);
  const text = manual.slice(start, next < 0 ? undefined : body + next);
  const phrase = /`\/api\/` 下其余接口[^。\n]*?洪泛限速[^。\n]*?每分钟 (\d+) 次、突发 (\d+)/g;
  return [...text.matchAll(phrase)].map((m) => ({ perMinute: Number(m[1]), burst: Number(m[2]) }));
}

/** 把样例里的一处改掉；找不到要改的原文就报错，防止反例空转通过。 */
function mutate(text: string, from: string | RegExp, to: string): string {
  const out = text.replace(from, to);
  if (out === text) throw new Error(`反例没有命中样例原文：${String(from)}`);
  return out;
}

describe('AC-SEC-jia6b / 代理层 /api 通用洪泛限速', () => {
  it('样例：italent_api 区键复用地址聚合 map，/api/ 挂 limit_req 与同形 429，无 proxy_intercept_errors', () => {
    expect(apiLimitProblems(nginx)).toEqual([]);
    expect(apiLimit(nginx)).toEqual({ perMinute: 3000, burst: 3000 });
  });

  it('手册 §2.6.4 与 §6.3 写的通用限速数值与样例一致', () => {
    const sample = apiLimit(nginx);
    expect(sample).toBeDefined();
    expect(manualLimit(/^#### 2\.6\.4 /m)).toEqual([sample]);
    expect(manualLimit(/^## 6\.3 /m)).toEqual([sample]);
  });

  describe('反例（必须判红）', () => {
    const apiZone = /limit_req_zone \$italent_client_bucket (zone=italent_api:)/;
    const apiErrorPage = /(limit_req zone=italent_api burst=\d+ nodelay;)\n\s*error_page 429 = @\w+;/;

    it('键改成 $remote_addr', () => {
      const bad = mutate(nginx, apiZone, 'limit_req_zone $remote_addr $1');
      expect(apiLimitProblems(bad).some((p) => p.includes('zone=italent_api'))).toBe(true);
    });

    it('/api/ 删掉 error_page 429：代理限出的 429 不再同形', () => {
      const bad = mutate(nginx, apiErrorPage, '$1');
      expect(apiLimitProblems(bad).some((p) => p.includes('error_page 429'))).toBe(true);
    });

    it('加上 proxy_intercept_errors on：上游 429 会被改写', () => {
      const bad = mutate(
        nginx,
        /(limit_req zone=italent_api burst=\d+ nodelay;)/,
        '$1\n        proxy_intercept_errors on;',
      );
      expect(apiLimitProblems(bad).some((p) => p.includes('proxy_intercept_errors'))).toBe(true);
    });

    it('zone 改名，location 引用不到', () => {
      const bad = mutate(nginx, 'zone=italent_api:10m', 'zone=italent_api2:10m');
      const problems = apiLimitProblems(bad);
      expect(problems.some((p) => p.includes('italent_api 没有对应的 limit_req_zone'))).toBe(true);
    });

    it('360 登录 location 也挂上 italent_api', () => {
      const bad = mutate(
        nginx,
        /(limit_req zone=italent_login burst=\d+ nodelay;)/,
        '$1\n        limit_req zone=italent_api;',
      );
      expect(apiLimitProblems(bad).some((p) => p.includes('只挂 italent_login'))).toBe(true);
    });

    it('手册数值与样例不一致', () => {
      const bad = mutate(nginx, 'rate=3000r/m', 'rate=1200r/m');
      expect(apiLimit(bad)).not.toEqual(manualLimit(/^## 6\.3 /m)[0]);
    });
  });
});
