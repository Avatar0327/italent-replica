/**
 * 甲-3b 部署样例的静态分析器（Dockerfile / .dockerignore / systemd / compose / nginx）。
 * 都按“生效指令”判断，不是按文本里出现过什么：续行、JSON 形式的 COPY、多键赋值、后写覆盖前写、
 * 子 location 覆盖父级的 proxy_set_header / add_header 都在这里展开。每个函数返回问题列表，空数组表示通过。
 * fail-closed：.dockerignore 只接受样例实际用到的有限写法子集；nginx 改为“规范化结构逐项等值”（第 4 轮）：
 * 样例解析成每个上下文的指令名 + 参数，与写死的期望结构逐项相等，增、删、改、换位置都判红，不再维护白名单。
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
    // 与 docker 一致：先 clean（去 ./、合并 //、/.. 回到根），再去前导 /，所以 /../.env 就是 .env
    const cleaned = posix.normalize((negated ? raw.slice(1) : raw) || '.');
    const glob = (cleaned.length > 1 ? cleaned.replace(/^\//, '') : cleaned).replace(/\/+$/, '');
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
  readonly block: boolean;
  readonly children: NgxNode[];
}

// ngx_conf_file.c 的转义解码：\" \' \\ 取字符本身，\t \r \n 取控制字符，其余反斜线原样保留
const NGX_ESCAPES: Readonly<Record<string, string>> = { t: '\t', r: '\r', n: '\n', '"': '"', "'": "'", '\\': '\\' };
const ngxWord = (token: string): string =>
  token.replace(/^(["'])([\s\S]*)\1$/, '$2').replace(/\\([\s\S])/g, (m, c: string) => NGX_ESCAPES[c] ?? m);

const NGX_QUOTED = /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'/y;
// 裸词只收可见 ASCII，且不含引号、# 与 { } ;（部署样例的语法比 nginx 更严：nginx 对其中一部分按普通字节收，样例用不到，宁可判红）
const NGX_BARE = /[!$%&()*+,\-./0-9:<=>?@A-Z[\\\]^_`a-z|~]+/y;
const NGX_SPACE = ' \t\r\n';

/**
 * 切词只接受“部署样例接受的语法”，比 nginx 本身更严：nginx 在闭引号后还接受 )，裸词里的 # 等字符也按普通字节读，
 * 样例用不到这些，宁可判红。参照 ngx_conf_read_token：分隔符只认 ASCII 空格、制表、回车、换行（U+00A0 等一律不是）；
 * 引号词结束后、裸词结束后，下一个字符必须是分隔符、; 或 {，否则按词法错误处理。
 * 任何不合规的写法记一条词法错误，并继续往后切，让后面的结构比较也能给出提示。
 */
export function lexNginx(text: string): { tokens: string[]; errors: string[] } {
  const tokens: string[] = [];
  const errors: string[] = [];
  const show = (ch: string): string => `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
  const fail = (at: number, why: string): number => {
    const lines = text.slice(0, at).split('\n');
    return errors.push(`不支持的写法：词法（第 ${lines.length} 行第 ${lines.at(-1)!.length + 1} 列）${why}`);
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (NGX_SPACE.includes(ch)) i += 1;
    else if (ch === '#') i = text.indexOf('\n', i) < 0 ? text.length : text.indexOf('\n', i);
    else if ('{};'.includes(ch)) {
      tokens.push(ch);
      i += 1;
    } else {
      const quoted = ch === '"' || ch === "'";
      const re = quoted ? NGX_QUOTED : NGX_BARE;
      re.lastIndex = i;
      const [word] = re.exec(text) ?? [];
      if (word === undefined) {
        fail(i, quoted ? '引号没有闭合' : `不认识的字符 ${show(ch)}`);
        i += 1;
        continue;
      }
      tokens.push(word);
      i += word.length;
      if (i < text.length && !(NGX_SPACE + ';{').includes(text[i]!))
        fail(
          i,
          `${quoted ? '引号词' : '裸词'}后面紧跟 ${text[i] === '}' ? '}' : show(text[i]!)}（nginx 只接受空白、; 或 {）`,
        );
    }
  }
  return { tokens, errors };
}

/** 词法单元切成指令树；缺分号、括号不配对都留成占位节点，让结构等值判红。 */
function buildTree(tokens: readonly string[]): NgxNode[] {
  const root: NgxNode[] = [];
  const stack = [root];
  let current: string[] = [];
  const leaf = (name: string, args: string[]): NgxNode => ({ name, args, block: false, children: [] });
  for (const token of tokens) {
    if (token === ';' || token === '{') {
      const [name, ...args] = current;
      const node: NgxNode = { ...leaf(name ?? (token === ';' ? '<空指令>' : '<空块>'), args), block: token === '{' };
      stack.at(-1)!.push(node);
      if (node.block) stack.push(node.children);
      current = [];
    } else if (token === '}') {
      if (current.length) stack.at(-1)!.push(leaf('<缺分号>', current));
      current = [];
      if (stack.length > 1) stack.pop();
      else root.push(leaf('<多余的 }>', []));
    } else current.push(ngxWord(token));
  }
  if (current.length) stack.at(-1)!.push(leaf('<缺分号>', current));
  if (stack.length > 1) root.push(leaf('<未闭合的 {>', []));
  return root;
}

export const parseNginx = (text: string): NgxNode[] => buildTree(lexNginx(text).tokens);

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

/**
 * 守卫不维护白名单、也不逐类建模：样例按上面的严格词法解出的指令树，必须与下面写死的期望树逐节点相等
 * （指令名、参数数组逐元素、是否块、子节点的顺序）；展示字符串只用来报错，不参与判定。
 */
const ngxShow = (arg: string): string => (/^[\w$.:/@=*+,-]+$/.test(arg) ? arg : `«${arg}»`);
const canonicalNginx = (nodes: NgxNode[], depth = 0): string[] =>
  nodes.flatMap((n) => [
    `${'  '.repeat(depth)}${[n.name, ...n.args].map(ngxShow).join(' ')}${n.block ? ' {' : ''}`,
    ...canonicalNginx(n.children, depth + 1),
  ]);

/** 每行带上祖先链（“server … > location … > 指令”），报错时能看出放错了哪一层。 */
function withAncestors(lines: readonly string[]): string[] {
  const chain: string[] = [];
  return lines.map((line) => {
    chain.length = (line.length - line.trimStart().length) / 2;
    const text = line.trim();
    const out = [...chain, text].join(' > ');
    if (text.endsWith(' {')) chain.push(text.slice(0, -2));
    return out;
  });
}

/** 第一处不相等的节点（名字、参数数组、是否块，或多一条 / 少一条），用来报“参数或顺序不同”。 */
function firstDiff(actual: readonly NgxNode[], expected: readonly NgxNode[], path = ''): string | undefined {
  const key = (n: NgxNode): string => JSON.stringify([n.name, n.args, n.block]);
  for (let i = 0; i < Math.max(actual.length, expected.length); i += 1) {
    const [x, y] = [actual[i], expected[i]];
    const here = `${path}第 ${i + 1} 条`;
    if (!x || !y) return `${here}${x ? '多出' : '缺少'} ${key((x ?? y)!)}`;
    if (key(x) !== key(y)) return `${here}实际 ${key(x)}，期望 ${key(y)}`;
    const deeper = firstDiff(x.children, y.children, `${here}（${x.name}）内`);
    if (deeper) return deeper;
  }
  return undefined;
}

function structureProblems(actual: readonly NgxNode[], expected: readonly NgxNode[]): string[] {
  if (JSON.stringify(actual) === JSON.stringify(expected)) return [];
  const [a, e] = [withAncestors(canonicalNginx([...actual])), withAncestors(canonicalNginx([...expected]))];
  const surplus = (xs: string[], ys: string[]): string[] => {
    const rest = [...ys];
    return xs.filter((x) => rest.splice(rest.indexOf(x), rest.includes(x) ? 1 : 0).length === 0);
  };
  const prefix = '不支持的写法（与期望的规范化结构不一致）';
  const diffs = [
    ...surplus(a, e).map((line) => `${prefix}：多出 ${line}`),
    ...surplus(e, a).map((line) => `${prefix}：缺少 ${line}`),
  ];
  return diffs.length > 0 ? diffs : [`${prefix}：指令顺序不同或参数边界不同，首处 ${firstDiff(actual, expected)}`];
}

const returns = (nodes: NgxNode[]): NgxNode[] =>
  nodes.flatMap((n) => [...(n.name === 'return' ? [n] : []), ...returns(n.children)]);

export function nginxProblems(text: string): string[] {
  const { tokens, errors } = lexNginx(text);
  const conf = buildTree(tokens);
  const problems = [...errors];
  for (const token of tokens.filter((t) => /\\(?![d.])/.test(t)))
    problems.push(`不支持的写法：转义 ${token}（样例只用到 \\d 与 \\.，其余转义一律不接受，不去猜 nginx 怎么解码）`);
  const expected = lexNginx(NGINX_EXPECTED);
  if (expected.errors.length) throw new Error(`期望结构自己有词法错误：${expected.errors.join('；')}`);
  problems.push(...structureProblems(conf, buildTree(expected.tokens)));
  // 429 响应体按 nginx 规则解码之后，必须是带 error.code 的 JSON（前端读的就是这个字段）
  for (const ret of returns(conf).filter((n) => n.args[0] === '429')) {
    let code: unknown;
    try {
      code = (JSON.parse(ret.args[1] ?? '') as { error?: { code?: unknown } } | null)?.error?.code;
    } catch {
      code = undefined;
    }
    if (code !== 'REQUEST_RATE_LIMITED')
      problems.push('429 响应体（按 nginx 解码后）不是 JSON，或 error.code 不是 REQUEST_RATE_LIMITED');
  }
  return problems;
}

/* eslint-disable max-len -- 期望结构里的 map 正则不能拆行，拆开就不是逐项等值了 */
/** 期望的指令树：写成 nginx 自己的语法（去掉注释与空行，右花括号接在上一行末），由同一个严格词法解析。 */
export const NGINX_EXPECTED = String.raw`
upstream italent_api {
  server 127.0.0.1:3000; }
map $remote_addr $italent_client_bucket {
  default "";
  "~^(?<v4>\d+\.\d+\.\d+\.\d+)$" $v4;
  "~^::ffff:(?<v4>\d+\.\d+\.\d+\.\d+)$" $v4;
  "~^(?<a>[0-9a-f]{1,4}):(?<b>[0-9a-f]{1,4}):(?<c>[0-9a-f]{1,4}):(?<d>[0-9a-f]{1,4}):" $a:$b:$c:$d::/64;
  "~^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$" "";
  "~^::(?:(?:[0-9a-f]{1,4}:){0,3}[0-9a-f]{1,4})?$" 0:0:0:0::/64;
  "~^(?<a>[0-9a-f]{1,4})::(?:(?:[0-9a-f]{1,4}:){0,3}[0-9a-f]{1,4})?$" $a:0:0:0::/64;
  "~^(?<a>[0-9a-f]{1,4}):(?<b>[0-9a-f]{1,4})::(?:(?:[0-9a-f]{1,4}:){0,3}[0-9a-f]{1,4})?$" $a:$b:0:0::/64;
  "~^(?<a>[0-9a-f]{1,4}):(?<b>[0-9a-f]{1,4}):(?<c>[0-9a-f]{1,4})::(?:(?:[0-9a-f]{1,4}:){0,3}[0-9a-f]{1,4})?$" $a:$b:$c:0::/64;
  "~^::(?<t1>[0-9a-f]{1,4}):(?:[0-9a-f]{1,4}:){3}[0-9a-f]{1,4}$" 0:0:0:$t1::/64;
  "~^::(?<t1>[0-9a-f]{1,4}):(?<t2>[0-9a-f]{1,4}):(?:[0-9a-f]{1,4}:){3}[0-9a-f]{1,4}$" 0:0:$t1:$t2::/64;
  "~^::(?<t1>[0-9a-f]{1,4}):(?<t2>[0-9a-f]{1,4}):(?<t3>[0-9a-f]{1,4}):(?:[0-9a-f]{1,4}:){3}[0-9a-f]{1,4}$" 0:$t1:$t2:$t3::/64;
  "~^(?<a>[0-9a-f]{1,4})::(?<t1>[0-9a-f]{1,4}):(?:[0-9a-f]{1,4}:){3}[0-9a-f]{1,4}$" $a:0:0:$t1::/64;
  "~^(?<a>[0-9a-f]{1,4})::(?<t1>[0-9a-f]{1,4}):(?<t2>[0-9a-f]{1,4}):(?:[0-9a-f]{1,4}:){3}[0-9a-f]{1,4}$" $a:0:$t1:$t2::/64;
  "~^(?<a>[0-9a-f]{1,4}):(?<b>[0-9a-f]{1,4})::(?<t1>[0-9a-f]{1,4}):(?:[0-9a-f]{1,4}:){3}[0-9a-f]{1,4}$" $a:$b:0:$t1::/64; }
limit_req_zone $italent_client_bucket zone=italent_login:10m rate=300r/m;
limit_req_zone $italent_client_bucket zone=italent_api:10m rate=3000r/m;
server {
  listen 80;
  server_name italent.example.com;
  return 301 https://$host$request_uri; }
server {
  listen 443 ssl;
  server_name italent.example.com;
  ssl_certificate     /etc/ssl/italent/fullchain.pem;
  ssl_certificate_key /etc/ssl/italent/privkey.pem;
  ssl_protocols       TLSv1.2 TLSv1.3;
  add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
  client_max_body_size 20m;
  limit_req_status 429;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_http_version 1.1;
  root /usr/share/nginx/html;
  location = /api/survey360/portal/login {
    limit_req zone=italent_login burst=600 nodelay;
    error_page 429 = @italent_rate_limited;
    proxy_pass http://italent_api; }
  location /api/ {
    limit_req zone=italent_api burst=3000 nodelay;
    error_page 429 = @italent_rate_limited;
    proxy_pass http://italent_api; }
  location @italent_rate_limited {
    default_type application/json;
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header Retry-After 1 always;
    return 429 '{"error":{"code":"REQUEST_RATE_LIMITED","message":"请求过于频繁，请稍后再试"}}'; }
  location / {
    try_files $uri /index.html; } }
`;
/* eslint-enable max-len */
