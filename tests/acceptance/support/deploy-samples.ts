/**
 * 甲-3b 部署样例的静态分析器（Dockerfile / .dockerignore / systemd / compose / nginx）。
 * 都按“生效指令”判断，不是按文本里出现过什么：续行、JSON 形式的 COPY、多键赋值、后写覆盖前写、
 * 子 location 覆盖父级的 proxy_set_header / add_header 都在这里展开。每个函数返回问题列表，空数组表示通过。
 * fail-closed（第 3 轮）：nginx 与 .dockerignore 只接受样例实际用到的有限写法子集，认不出的写法一律判红
 * （“不支持的写法：…”），不再逐个枚举等价写法。
 * 只读文本，不起容器、不连真实云。
 */
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { parsers } from 'prettier/plugins/yaml';

export const SECRET_NAME = /(SECRET|PASSWORD|TOKEN|KEY|DATABASE_URL)/;

// ───────────────────────────── Dockerfile ─────────────────────────────

export interface Instruction {
  readonly cmd: string;
  readonly args: string;
  readonly stage: number;
}

/** 续行合并、跳过注释与空行，按 FROM 切阶段。 */
export function dockerfileInstructions(text: string): Instruction[] {
  const out: Instruction[] = [];
  let stage = -1;
  let buffer: string | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const continued = line.endsWith('\\');
    const piece = continued ? line.slice(0, -1).trim() : line;
    buffer = buffer === undefined ? piece : `${buffer} ${piece}`;
    if (continued) continue;
    const [cmd = '', ...rest] = buffer.split(/\s+/);
    if (cmd.toUpperCase() === 'FROM') stage += 1;
    out.push({ cmd: cmd.toUpperCase(), args: rest.join(' '), stage });
    buffer = undefined;
  }
  return out;
}

/** 按空白切词，引号内的空白保留（够 ENV / ARG 用）。 */
function words(text: string): string[] {
  return [...text.matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)].map((m) => m[0]);
}

export interface CopySpec {
  readonly from: string | undefined;
  readonly sources: string[];
  readonly dest: string;
}

/** COPY / ADD：shell 形式与 JSON 数组形式，去掉 --flag。 */
export function copySpec(args: string): CopySpec {
  let from: string | undefined;
  let rest = args.trim();
  for (;;) {
    const flag = /^--([\w-]+)(?:=(\S+))?\s*/.exec(rest);
    if (!flag) break;
    if (flag[1] === 'from') from = flag[2];
    rest = rest.slice(flag[0].length);
  }
  let parts: string[];
  if (rest.startsWith('[')) {
    try {
      parts = (JSON.parse(rest) as unknown[]).map(String);
    } catch {
      parts = [];
    }
  } else {
    parts = words(rest).map((w) => w.replace(/^["']|["']$/g, ''));
  }
  return { from, sources: parts.slice(0, -1), dest: parts.at(-1) ?? '' };
}

/** ENV / ARG 一条指令里赋值的全部键（`ENV A=1 B=2`、`ENV A 1`、`ARG A`）。 */
export function assignedKeys(inst: Instruction): string[] {
  const tokens = words(inst.args);
  if (inst.cmd === 'ENV' && tokens[0] !== undefined && !tokens[0].includes('=')) return [tokens[0]];
  return tokens.map((token) => token.split('=')[0]!);
}

/** docker 的 .dockerignore 匹配：按序判断，后面的规则覆盖前面的，`!` 重新包含；目录被排除则其下文件也被排除。 */
export function dockerignored(patterns: readonly string[], path: string): boolean {
  const parts = path.split('/');
  const candidates = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  let ignored = false;
  for (const raw of patterns) {
    const negated = raw.startsWith('!');
    // 与 docker 一致：先清理路径（去 ./、合并 //、去首尾 /）再匹配
    const glob = posix.normalize((negated ? raw.slice(1) : raw).replace(/^\/+/, '') || '.').replace(/\/+$/, '');
    const body = glob
      .split('**/')
      .map((segment) =>
        segment
          .split('**')
          .map((chunk) =>
            chunk
              .replace(/[.+^${}()|[\]\\]/g, '\\$&')
              .replace(/\*/g, '[^/]*')
              .replace(/\?/g, '[^/]'),
          )
          .join('.*'),
      )
      .join('(?:.*/)?');
    const matcher = new RegExp(`^${body}$`);
    if (candidates.some((candidate) => matcher.test(candidate))) ignored = !negated;
  }
  return ignored;
}

export const dockerignorePatterns = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

/** 构建上下文里任何位置的环境文件与机密目录都必须被挡住（压测用的候选路径）。 */
export const SECRET_PATHS = [
  '.env',
  '.env.local',
  '.env.production',
  'deploy/.env',
  'apps/api/.env',
  'apps/api/.env.local',
  'secrets/pg_superuser_password',
  'deploy/secrets/pg_superuser_password',
  'apps/api/secrets/x',
];

export function dockerfileProblems(text: string, ignoreText: string, allowedKeys: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const all = dockerfileInstructions(text);
  const finalStage = Math.max(...all.map((inst) => inst.stage));
  const final = all.filter((inst) => inst.stage === finalStage);
  if (finalStage < 1) problems.push('须有构建阶段与终态阶段（多阶段）');

  const users = final.filter((inst) => inst.cmd === 'USER').map((inst) => inst.args.split(':')[0]!.trim());
  if (users.length === 0) problems.push('终态没有 USER');
  else if (/^(root|0|)$/i.test(users.at(-1)!)) problems.push(`终态最后一条 USER 是 root：${users.at(-1)}`);

  const copies = all.filter((inst) => inst.cmd === 'COPY' || inst.cmd === 'ADD');
  const patterns = dockerignorePatterns(ignoreText);
  for (const rule of patterns.filter((p) => p.startsWith('!')))
    problems.push(`.dockerignore 里有 ! 重新包含：${rule}（样例不需要，一律不接受）`);
  for (const inst of copies) {
    const spec = copySpec(inst.args);
    for (const source of spec.sources) {
      if (/^https?:/i.test(source)) problems.push(`${inst.cmd} 取远程文件：${source}`);
      if (/(^|\/)\.env/.test(source)) problems.push(`${inst.cmd} 拷环境文件：${source}`);
      if (/(^|\/)secrets?(\/|$)/.test(source)) problems.push(`${inst.cmd} 拷机密目录：${source}`);
    }
    if (inst.stage === finalStage && spec.from === undefined) problems.push(`终态阶段从构建上下文直接拷：${inst.args}`);
    if (inst.stage === finalStage && spec.sources.some((s) => /(^|\/)src(\/|$)|^\.$|^\/?$/.test(s)))
      problems.push(`终态拷了源码或整个目录：${inst.args}`);
  }
  if (copies.some((inst) => copySpec(inst.args).from === undefined)) {
    for (const path of SECRET_PATHS)
      if (!dockerignored(patterns, path)) problems.push(`构建上下文会带入 ${path}（.dockerignore 没挡住）`);
  }

  for (const inst of all.filter((i) => i.cmd === 'ENV' || i.cmd === 'ARG')) {
    for (const key of assignedKeys(inst)) {
      if (!allowedKeys.has(key)) problems.push(`${inst.cmd} 的键 ${key} 不在 .env.example`);
      if (SECRET_NAME.test(key)) problems.push(`${inst.cmd} 给机密键赋值：${key}`);
    }
  }

  const finalText = final.map((inst) => `${inst.cmd} ${inst.args}`).join('\n');
  if (!/^(CMD|ENTRYPOINT)\s.*dist\/server\.js/m.test(finalText)) problems.push('入口不是 dist/server.js');
  if (!/^HEALTHCHECK\s[\s\S]*\/healthz/m.test(finalText)) problems.push('没有 /healthz 存活探针');
  return problems;
}

/** 构建阶段里收窄工作区依赖的那条 RUN（含 rm -rf 的 src 清理）；没有则 undefined。 */
export const pruneRun = (text: string): string | undefined =>
  dockerfileInstructions(text).find(
    (inst) => inst.cmd === 'RUN' && /rm -rf/.test(inst.args) && /@italent/.test(inst.args),
  )?.args;

// ───────────────────────────── systemd ─────────────────────────────

interface Directive {
  readonly section: string;
  readonly key: string;
  readonly value: string;
}

export function unitDirectives(text: string): Directive[] {
  const out: Directive[] = [];
  let section = '';
  let buffer: string | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (buffer === undefined && (line === '' || line.startsWith('#') || line.startsWith(';'))) continue;
    const continued = line.endsWith('\\');
    const piece = continued ? line.slice(0, -1).trim() : line;
    buffer = buffer === undefined ? piece : `${buffer} ${piece}`;
    if (continued) continue;
    const header = /^\[(\w+)\]$/.exec(buffer);
    if (header) section = header[1]!;
    else {
      const eq = buffer.indexOf('=');
      if (eq > 0) out.push({ section, key: buffer.slice(0, eq).trim(), value: buffer.slice(eq + 1).trim() });
    }
    buffer = undefined;
  }
  return out;
}

/** 列表型指令：空赋值清空之前的，其余按序累加。 */
function listOf(directives: Directive[], key: string): string[] {
  let list: string[] = [];
  for (const d of directives.filter((x) => x.key === key)) list = d.value === '' ? [] : [...list, d.value];
  return list;
}

const lastOf = (directives: Directive[], key: string): string | undefined => listOf(directives, key).at(-1);

/** systemd 的 Environment= 值：`"A=1" "B=2"` 或 `A=1 B=2`。 */
function unitAssignments(value: string): string[] {
  return words(value).map((token) => token.replace(/^["']|["']$/g, ''));
}

export function unitProblems(text: string, allowedKeys: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const service = unitDirectives(text).filter((d) => d.section === 'Service');
  const user = lastOf(service, 'User');
  if (user === undefined || /^(root|0)$/.test(user)) problems.push(`生效的 User 是 ${user ?? '（未设，即 root）'}`);
  if (!/^(true|yes|on|1)$/i.test(lastOf(service, 'NoNewPrivileges') ?? '')) problems.push('NoNewPrivileges 未生效');
  const files = listOf(service, 'EnvironmentFile').map((f) => f.replace(/^-/, ''));
  if (files.length === 0) problems.push('没有 EnvironmentFile');
  for (const file of files)
    if (!/^\/etc\/italent\/[\w.-]+\.env$/.test(file)) problems.push(`环境文件不在 /etc/italent：${file}`);
  for (const assignment of listOf(service, 'Environment').flatMap(unitAssignments)) {
    const key = assignment.split('=')[0]!;
    if (!allowedKeys.has(key)) problems.push(`Environment 的键 ${key} 不在 .env.example`);
    if (SECRET_NAME.test(key)) problems.push(`Environment 写了机密键 ${key}`);
  }
  if (!/apps\/api\/dist\/server\.js/.test(lastOf(service, 'ExecStart') ?? ''))
    problems.push('ExecStart 不是 dist/server.js');
  if (!listOf(service, 'IPAddressDeny').some((v) => v.split(/\s+/).includes('any')))
    problems.push('IPAddressDeny=any 未生效');
  if (!listOf(service, 'IPAddressAllow').some((v) => v.split(/\s+/).includes('localhost')))
    problems.push('IPAddressAllow 没有 localhost');
  return problems;
}

// ───────────────────────────── compose ─────────────────────────────

interface YamlNode {
  type: string;
  value?: string;
  anchor?: unknown;
  children?: YamlNode[];
}

function yamlValue(node: YamlNode | undefined): unknown {
  if (!node) return null;
  if (node.anchor) throw new Error('compose 样例不用 YAML 锚点（审查方式不支持）');
  switch (node.type) {
    case 'plain':
    case 'quoteDouble':
    case 'quoteSingle':
    case 'blockLiteral':
    case 'blockFolded':
      return node.value ?? '';
    case 'mapping':
    case 'flowMapping':
      return Object.fromEntries(
        (node.children ?? []).map((item) => {
          const [key, value] = item.children ?? [];
          return [String(yamlValue(key?.children?.[0])), yamlValue(value?.children?.[0])];
        }),
      );
    case 'sequence':
    case 'flowSequence':
      return (node.children ?? []).map((item) => yamlValue(item.children?.[0]));
    default:
      throw new Error(`compose 样例用了不支持的 YAML 节点 ${node.type}`);
  }
}

export function parseCompose(text: string): Record<string, unknown> {
  const ast = parsers['yaml']!.parse(text, {} as never) as unknown as YamlNode;
  const body = ast.children?.[0]?.children?.[1]?.children?.[0];
  return (yamlValue(body) ?? {}) as Record<string, unknown>;
}

const asMap = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : value == null ? [] : [value]);

/** service.environment 的键：映射形式与 `K=V` 列表形式。 */
function composeEnvKeys(environment: unknown): string[] {
  if (Array.isArray(environment)) return environment.map((item) => String(item).split('=')[0]!);
  return Object.keys(asMap(environment));
}

/** 镜像自带的键（不是本应用的配置）：只允许对应镜像使用，单独列出并说明用途。 */
export const IMAGE_NATIVE_KEYS: Readonly<Record<string, readonly string[]>> = {
  // postgres 官方镜像：口令从 Docker Secret 文件读，不用明文的 POSTGRES_PASSWORD
  postgres: ['POSTGRES_PASSWORD_FILE'],
};

export interface ComposeContext {
  readonly repoRoot: string;
  readonly composeDir: string;
  readonly allowedKeys: ReadonlySet<string>;
  readonly ignorePatterns: readonly string[];
}

/** 取真实路径；文件还不存在时取最近的已存在祖先的真实路径再接上余下部分（经符号链接指进仓库的也认得出）。 */
function realish(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const up = dirname(path);
    return up === path ? path : join(realish(up), basename(path));
  }
}

/** 按完整路径段判断是否在仓库内：`..` 或 `../` 开头才算仓库外，`..secrets` 这种目录名在仓库内。 */
const insideRepo = (ctx: ComposeContext, path: string): boolean => {
  const rel = relative(realish(ctx.repoRoot), realish(path));
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

export function composeProblems(text: string, ctx: ComposeContext): string[] {
  const problems: string[] = [];
  const doc = parseCompose(text);
  const services = asMap(doc['services']);
  const secrets = asMap(doc['secrets']);
  for (const name of ['db', 'api', 'proxy']) if (!(name in services)) problems.push(`缺服务 ${name}`);

  for (const [name, raw] of Object.entries(services)) {
    const svc = asMap(raw);
    const image = typeof svc['image'] === 'string' ? svc['image'].split(':')[0]! : '';
    const native = IMAGE_NATIVE_KEYS[image] ?? [];
    const own = asList(svc['secrets']).map(String);
    for (const key of composeEnvKeys(svc['environment'])) {
      if (!ctx.allowedKeys.has(key) && !native.includes(key))
        problems.push(`${name}：环境键 ${key} 不在 .env.example，也不是镜像自带键`);
      if (SECRET_NAME.test(key) && !key.endsWith('_FILE'))
        problems.push(`${name}：内联机密键 ${key}（只能用 _FILE 指向 Secret）`);
    }
    const env = svc['environment'];
    const fileKeys = Array.isArray(env)
      ? env.map((item) => String(item).split(/=(.*)/s)).map(([k, v]) => [k!, v])
      : Object.entries(asMap(env));
    for (const [key, value] of fileKeys) {
      if (!String(key).endsWith('_FILE')) continue;
      const secretName = /^\/run\/secrets\/([\w.-]+)$/.exec(String(value ?? ''))?.[1];
      if (!secretName) problems.push(`${name}：${key} 不指向 /run/secrets/`);
      else if (!own.includes(secretName)) problems.push(`${name}：${key} 引用的 Secret ${secretName} 没挂到本服务`);
    }
    if (name !== 'proxy' && asList(svc['ports']).length > 0) problems.push(`${name}：不应发布端口`);
    for (const entry of asList(svc['env_file'])) {
      const file = typeof entry === 'string' ? entry : String(asMap(entry)['path'] ?? '');
      if (insideRepo(ctx, resolve(ctx.composeDir, file)))
        problems.push(`${name}：env_file ${file} 在仓库（构建上下文）内`);
    }
  }

  for (const [name, raw] of Object.entries(secrets)) {
    const file = asMap(raw)['file'];
    if (typeof file !== 'string') continue;
    const path = resolve(ctx.composeDir, file);
    if (insideRepo(ctx, path)) problems.push(`Secret ${name} 的源文件 ${file} 在仓库（构建上下文）内`);
  }

  const build = asMap(asMap(services['api'])['build']);
  const context = resolve(ctx.composeDir, String(build['context'] ?? '.'));
  if (context !== ctx.repoRoot) problems.push(`api 的构建上下文不是仓库根：${context}`);
  if (resolve(context, String(build['dockerfile'] ?? '')) !== resolve(ctx.composeDir, 'api.Dockerfile'))
    problems.push('api 的 dockerfile 不是 deploy/api.Dockerfile');
  const command = asList(asMap(services['db'])['command']).join(' ');
  if (!command.includes('max_locks_per_transaction=256')) problems.push('db 没有 max_locks_per_transaction=256');
  return problems;
}

// ───────────────────────────── nginx ─────────────────────────────

export interface NgxNode {
  readonly name: string;
  readonly args: string[];
  readonly children: NgxNode[];
}

export function parseNginx(text: string): NgxNode[] {
  const tokens: string[] = [];
  for (const m of text.matchAll(/#[^\n]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[{};]|[^\s{};#]+/g)) {
    if (!m[0].startsWith('#')) tokens.push(m[0]);
  }
  const root: NgxNode[] = [];
  const stack: NgxNode[][] = [root];
  let current: string[] = [];
  let pending: NgxNode | undefined;
  for (const token of tokens) {
    if (token === ';' || token === '{') {
      const [rawName = '', ...args] = current;
      const name = rawName.replace(/^(["'])([\s\S]*)\1$/, '$2');
      pending = { name, args: args.map((a) => a.replace(/^(["'])([\s\S]*)\1$/, '$2')), children: [] };
      stack.at(-1)!.push(pending);
      current = [];
      if (token === '{') stack.push(pending.children);
    } else if (token === '}') {
      stack.pop();
    } else current.push(token);
  }
  return root;
}

const find = (nodes: NgxNode[], name: string): NgxNode[] => nodes.filter((n) => n.name === name);

/** nginx 继承：数组型指令（proxy_set_header / add_header / error_page）只要本层写了任何一条，上层的就全部不生效。 */
function inherited(chain: NgxNode[][], name: string): NgxNode[] {
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const own = find(chain[i]!, name);
    if (own.length) return own;
  }
  return [];
}

const lastDirective = (chain: NgxNode[][], name: string): NgxNode | undefined => inherited(chain, name).at(-1);

function* locations(chain: NgxNode[][]): Generator<{ node: NgxNode; chain: NgxNode[][] }> {
  for (const node of find(chain.at(-1)!, 'location')) {
    const next = [...chain, node.children];
    yield { node, chain: next };
    yield* locations(next);
  }
}

const hasProxy = (chain: NgxNode[][]): boolean => find(chain.at(-1)!, 'proxy_pass').length > 0;

/** map 块 → 有序的 [正则, 值]；默认项 default。 */
export function mapRules(conf: NgxNode[], variable: string): { regex: RegExp; value: string }[] {
  const block = conf.find((n) => n.name === 'map' && n.args[1] === variable);
  return (block?.children ?? [])
    .filter((n) => /^~\*?/.test(n.name))
    .map((n) => ({
      regex: new RegExp(n.name.replace(/^~\*?/, ''), n.name.startsWith('~*') ? 'i' : ''),
      value: n.args[0] ?? '',
    }));
}

/** 按 nginx map 的语义（按序取第一个匹配的正则，值里的 $name / ${name} 取命名捕获）求限频键；没有匹配返回空串。 */
export function evalMap(rules: { regex: RegExp; value: string }[], key: string): string {
  for (const rule of rules) {
    const m = rule.regex.exec(key);
    if (m) return rule.value.replace(/\$\{(\w+)\}|\$(\w+)/g, (_, a: string, b: string) => m.groups?.[a ?? b] ?? '');
  }
  return '';
}

/** 允许的指令白名单（按上下文）：样例用到什么就列什么，其余一律“不支持的写法”（含 if、嵌套 location、rewrite、include）。 */
const NGX_ALLOWED: Readonly<Record<string, readonly string[]>> = {
  http: ['upstream', 'map', 'limit_req_zone', 'server'],
  upstream: ['server'],
  server: [
    ...['listen', 'server_name', 'return', 'ssl_certificate', 'ssl_certificate_key', 'ssl_protocols', 'location'],
    ...['add_header', 'client_max_body_size', 'limit_req_status', 'proxy_set_header', 'proxy_http_version', 'root'],
    'proxy_intercept_errors',
  ],
  location: [
    ...['limit_req', 'error_page', 'proxy_pass', 'try_files', 'default_type', 'add_header', 'proxy_set_header'],
    ...['return', 'proxy_intercept_errors'],
  ],
};
const NGX_BLOCKS = new Set(['upstream', 'map', 'server', 'location']);

/** map 里只有一个 default "" 和 `~正则 值` 项：字符串项、别的 default、hostnames 之类都会改变匹配优先级，不接受。 */
const mapItemOk = (n: NgxNode): boolean =>
  n.children.length === 0 &&
  n.args.length === 1 &&
  (/^~\*?./.test(n.name) || (n.name === 'default' && n.args[0] === ''));

function unsupported(nodes: NgxNode[], ctx: string): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    const nameOk =
      ctx === 'map'
        ? mapItemOk(n)
        : (NGX_ALLOWED[ctx] ?? []).includes(n.name) &&
          (n.name !== 'location' || n.args.length === 1 || (n.args.length === 2 && n.args[0] === '=')) &&
          (n.children.length === 0 || NGX_BLOCKS.has(n.name)) &&
          !(ctx === 'upstream' && n.children.length > 0);
    if (!nameOk) out.push(`不支持的写法：${ctx} 里的 ${[n.name, ...n.args].join(' ')}`);
    else out.push(...unsupported(n.children, n.name));
  }
  return out;
}

export function nginxProblems(text: string): string[] {
  const conf = parseNginx(text);
  const problems = unsupported(conf, 'http');
  const maps = find(conf, 'map');
  if (maps.length !== 1 || maps[0]!.children.filter((n) => n.name === 'default').length !== 1)
    problems.push('不支持的写法：须恰有 1 个 map，且恰有 1 个 default ""');
  if (find(conf, 'limit_req_zone').length !== 1) problems.push('不支持的写法：须恰有 1 个 limit_req_zone');
  const servers = find(conf, 'server');
  const tls = servers.filter((s) =>
    find(s.children, 'listen').some((l) => /^443\b/.test(l.args[0] ?? '') && l.args.includes('ssl')),
  );
  const plain = servers.filter((s) => find(s.children, 'listen').some((l) => /^80\b/.test(l.args[0] ?? '')));
  if (tls.length !== 1) problems.push(`监听 443 ssl 的 server 应恰有 1 个，实际 ${tls.length}`);
  if (plain.length !== 1) problems.push('监听 80 的 server 应恰有 1 个');

  for (const server of plain) {
    const ret = find(server.children, 'return')[0]?.args.join(' ');
    if (ret !== '301 https://$host$request_uri') problems.push(`80 端口没有 301 跳转到 https：${ret ?? '无 return'}`);
    if (
      find(server.children, 'location').length ||
      find(server.children, 'root').length ||
      hasProxy([conf, server.children])
    )
      problems.push('80 端口 server 里除了 301 还有别的处理');
  }

  for (const server of tls) {
    const base = [conf, server.children];
    const targets = [{ node: server, chain: base }, ...locations(base)];
    const names = new Set([...locations(base)].map((l) => l.node.args.join(' ')));
    if (find(server.children, 'return').length)
      problems.push('不支持的写法：443 server 里的 return（会盖过所有 location）');
    for (const need of ['/api/', '/']) if (!names.has(need)) problems.push(`443 server 没有 location ${need}`);
    if (find(server.children, 'server_name')[0]?.args[0] === undefined) problems.push('443 server 没有 server_name');
    for (const { node, chain } of targets) {
      const where = node === server ? 'server' : `location ${node.args.join(' ')}`;
      const hsts = inherited(chain, 'add_header').some(
        (h) =>
          h.args[0]?.toLowerCase() === 'strict-transport-security' &&
          /max-age=\d+/.test(h.args[1] ?? '') &&
          h.args[2] === 'always',
      );
      if (!hsts) problems.push(`${where}：HSTS 没有生效（本层的 add_header 会覆盖上层）`);
      if (!find(chain.at(-1)!, 'proxy_pass').length) continue;
      const headers = new Map<string, string[]>();
      for (const h of inherited(chain, 'proxy_set_header')) {
        const key = (h.args[0] ?? '').toLowerCase();
        headers.set(key, [...(headers.get(key) ?? []), h.args[1] ?? '']);
      }
      const need: [string, string][] = [
        ['x-forwarded-for', '$remote_addr'],
        ['host', '$host'],
        ['x-forwarded-proto', '$scheme'],
      ];
      for (const [header, value] of need) {
        const values = headers.get(header) ?? [];
        if (values.length === 0 || values.some((v) => v !== value))
          problems.push(
            `${where}：proxy_set_header ${header} 未按 ${value} 生效（本层写了 proxy_set_header 会让上层全部失效）`,
          );
      }
    }
    const dump = JSON.stringify(conf);
    if (/access-control-/i.test(dump)) problems.push('出现了 Access-Control-*（同域部署不开 CORS）');
    if (!find(server.children, 'ssl_certificate').length || !find(server.children, 'ssl_certificate_key').length)
      problems.push('没有证书路径');
    const spa = [...locations(base)].find((l) => l.node.args.join(' ') === '/');
    if (!spa || !find(spa.node.children, 'try_files').some((t) => t.args.join(' ') === '$uri /index.html'))
      problems.push('单页回退 try_files $uri /index.html 缺失');
    const api = [...locations(base)].find((l) => l.node.args.join(' ') === '/api/');
    if (!api || !find(api.node.children, 'proxy_pass').length) problems.push('/api/ 没有 proxy_pass');
  }
  return problems.concat(loginLimitProblems(conf, tls[0]));
}

/** 429 响应体按 JSON 解析后取 error.code；解析不了返回 undefined。 */
function bodyErrorCode(body: string | undefined): unknown {
  try {
    return (JSON.parse(body ?? '') as { error?: { code?: unknown } } | null)?.error?.code;
  } catch {
    return undefined;
  }
}

/** §6.3：登录接口代理限频——键按地址聚合口径，429 带 Retry-After 与 REQUEST_RATE_LIMITED，上游 429 原样透传。 */
function loginLimitProblems(conf: NgxNode[], server: NgxNode | undefined): string[] {
  const problems: string[] = [];
  if (!server) return problems;
  const zone = find(conf, 'limit_req_zone')[0];
  const base = [conf, server.children];
  const login = [...locations(base)].find((l) => l.node.args.join(' ') === '= /api/survey360/portal/login');
  if (!zone || !login) return ['缺 limit_req_zone 或登录接口 location'];
  const key = zone.args[0] ?? '';
  const rate = /rate=(\d+)r\/m/.exec(zone.args.join(' '))?.[1];
  if (rate !== '300') problems.push('限频速率不是每分钟 300 次');
  if (key === '$remote_addr' || !key.startsWith('$'))
    problems.push(`限频键 ${key} 不是地址聚合后的变量（须 map 出 IPv6 /64）`);
  else if (!conf.some((n) => n.name === 'map' && n.args[0] === '$remote_addr' && n.args[1] === key))
    problems.push(`限频键 ${key} 没有对应的 map $remote_addr`);
  const zoneName = /zone=(\w+):/.exec(zone.args[1] ?? '')?.[1];
  const limit = inherited(login.chain, 'limit_req')[0];
  if (!limit || !limit.args.includes(`zone=${zoneName}`) || !limit.args.includes('burst=600'))
    problems.push('登录接口没有 limit_req burst=600');
  if (lastDirective(login.chain, 'limit_req_status')?.args[0] !== '429') problems.push('limit_req_status 不是 429');
  if (lastDirective(login.chain, 'proxy_intercept_errors')?.args[0] === 'on')
    problems.push('proxy_intercept_errors on 会改写上游的 429（须原样透传）');
  const page = inherited(login.chain, 'error_page').find((e) => e.args.includes('429'));
  const target = page?.args.at(-1) ?? '';
  const named = find(server.children, 'location').find((l) => l.args.join(' ') === target);
  if (!page || !target.startsWith('@') || !named)
    problems.push('429 没有接到命名 location（自带 Retry-After 与错误码）');
  else {
    const headers = find(named.children, 'add_header');
    const retries = headers.filter((h) => h.args[0]?.toLowerCase() === 'retry-after');
    const retry = retries[0];
    if (retries.length !== 1 || !/^\d+$/.test(retry!.args[1] ?? '') || retry!.args[2] !== 'always')
      problems.push('429 响应没有整数秒的 Retry-After（always）');
    const ret = find(named.children, 'return')[0];
    if (ret?.args[0] !== '429' || bodyErrorCode(ret.args[1]) !== 'REQUEST_RATE_LIMITED')
      problems.push('429 响应体不是 JSON，或 error.code 不是 REQUEST_RATE_LIMITED（前端读的就是这个字段）');
    if (!find(named.children, 'default_type').some((d) => d.args[0] === 'application/json'))
      problems.push('429 响应不是 application/json');
  }
  return problems;
}
