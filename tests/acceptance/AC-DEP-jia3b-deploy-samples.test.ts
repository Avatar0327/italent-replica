/**
 * 甲-3b（v1.0 必须·部署形态余项）：生产部署形态的样例文件与手册 §2.6 的静态核对。
 * 作用对象：复刻系统。不起容器、不连真实云：只核对 deploy/ 下样例与手册文字是否满足卡片要求——
 * - AC-DEP-jia3b-01 Dockerfile 非 root、不 COPY .env、终态只带 apps/api 的 dist 与 assets；
 * - AC-DEP-jia3b-02 代理样例含 301、HSTS、覆盖 X-Forwarded-For、/api 转发、单页回退、前端与 API 同域；
 * - AC-DEP-jia3b-03 单机守护单元与 compose 的机密注入方式（环境文件 / Secret），样例里不写值；
 * - AC-DEP-jia3b-04 样例与手册里出现的环境变量键名都在 .env.example 里；
 * - AC-DEP-jia3b-05 手册 §2.6：拓扑、域名要求、全部机密键的用途 / 丢失后果 / 轮换做法、引用的文件都存在。
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');
const exists = (path: string): boolean => existsSync(new URL(path, root));

const DOCKERFILE = 'deploy/api.Dockerfile';
const DOCKERIGNORE = 'deploy/api.Dockerfile.dockerignore';
const COMPOSE = 'deploy/compose.example.yml';
const UNIT = 'deploy/italent-api.service';
const NGINX = 'deploy/nginx.conf.example';
const SAMPLES = [DOCKERFILE, DOCKERIGNORE, COMPOSE, UNIT, NGINX];

/** 去掉整行注释与空行，核对只看真正生效的指令（注释里写“不要 COPY .env”不应误判）。 */
const effective = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

/** compose 里某个服务的原始文本块（按缩进切，trim 后的行丢了层级，不能用来判断归属）。 */
function serviceBlock(text: string, name: string): string[] {
  const rows = text.split('\n');
  const start = rows.findIndex((row) => row === `  ${name}:`);
  if (start < 0) return [];
  const end = rows.findIndex((row, index) => index > start && /^( {0,2})\S/.test(row) && !row.startsWith('   '));
  return rows.slice(start + 1, end < 0 ? undefined : end);
}

const exampleKeys = new Set([...read('.env.example').matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]!));

const manualText = read('docs/06_部署/01_部署运行手册.md');
const sectionStart = manualText.search(/^### 2\.6 生产部署形态/m);
const section = (() => {
  if (sectionStart < 0) return '';
  const rest = manualText.slice(sectionStart + 3);
  const next = rest.search(/^#{1,3} /m);
  return manualText.slice(sectionStart, next < 0 ? undefined : sectionStart + 3 + next);
})();

describe('AC-DEP-jia3b-01 / API 的 Dockerfile', () => {
  it('样例文件都在 deploy/ 下', () => {
    expect(SAMPLES.filter((path) => !exists(path))).toEqual([]);
  });

  const lines = (): string[] => effective(read(DOCKERFILE));
  const finalStage = (): string[] => {
    const all = lines();
    const last = all.map((line, index) => (/^FROM\s/i.test(line) ? index : -1)).filter((i) => i >= 0);
    return all.slice(last.at(-1) ?? 0);
  };

  it('终态镜像以非 root 用户运行（最后一条 USER 不是 root / 0）', () => {
    const users = finalStage().filter((line) => /^USER\s/i.test(line));
    expect(users.length).toBeGreaterThan(0);
    expect(users.at(-1)).not.toMatch(/^USER\s+(root|0)(:|\s|$)/i);
  });

  it('任何阶段都不 COPY / ADD .env*；构建上下文的忽略文件把 .env* 排除在外', () => {
    const copies = lines().filter((line) => /^(COPY|ADD)\s/i.test(line));
    expect(copies.length).toBeGreaterThan(0);
    expect(copies.filter((line) => /(^|[\s/])\.env/.test(line))).toEqual([]);
    expect(effective(read(DOCKERIGNORE))).toEqual(expect.arrayContaining(['.env*']));
  });

  it('终态只从构建阶段拷 apps/api 的 dist、assets 与运行依赖，不拷源码与整个仓库', () => {
    const copies = finalStage().filter((line) => /^COPY\s/i.test(line));
    expect(copies.length).toBeGreaterThan(0);
    for (const line of copies) expect(line, line).toMatch(/^COPY\s+--from=\S+\s/i);
    const targets = copies.map((line) => line.split(/\s+/).at(-1)!);
    expect(targets).toEqual(expect.arrayContaining(['/app/apps/api/dist', '/app/apps/api/assets']));
    expect(copies.filter((line) => /\bsrc\b|\s\.\s|\s\/app\/?$/.test(line))).toEqual([]);
  });

  it('镜像里不写机密：没有 ENV / ARG 给机密键赋值，不用 ADD 取远程文件', () => {
    const lineSet = lines();
    expect(
      lineSet.filter((line) => /^(ENV|ARG)\s+\S*(SECRET|PASSWORD|KEY|DATABASE_URL)\S*\s*=?\s*\S+/i.test(line)),
    ).toEqual([]);
    expect(lineSet.filter((line) => /^ADD\s+https?:/i.test(line))).toEqual([]);
  });

  it('入口是生产进程 node apps/api/dist/server.js，且带存活探针 /healthz', () => {
    const text = finalStage().join('\n');
    expect(text).toMatch(/^(CMD|ENTRYPOINT)\s.*dist\/server\.js/m);
    expect(text).toContain('/healthz');
  });
});

describe('AC-DEP-jia3b-02 / 反向代理样例（nginx）', () => {
  const conf = (): string => effective(read(NGINX)).join('\n');

  it('http 只做 301 跳转到 https，并配 HSTS', () => {
    expect(conf()).toMatch(/listen\s+80\b/);
    expect(conf()).toMatch(/return\s+301\s+https:\/\/\$host\$request_uri/);
    expect(conf()).toMatch(/add_header\s+Strict-Transport-Security\s+"max-age=\d+[^"]*"\s+always/);
  });

  it('TLS 在代理终止，证书路径是占位，不含真实证书', () => {
    expect(conf()).toMatch(/listen\s+443\s+ssl/);
    expect(conf()).toMatch(/ssl_certificate\s+\/etc\/ssl\/italent\/fullchain\.pem/);
    expect(conf()).toMatch(/ssl_certificate_key\s+\/etc\/ssl\/italent\/privkey\.pem/);
    expect(read(NGINX)).not.toMatch(/BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE)/);
  });

  it('覆盖（不是追加）X-Forwarded-For；保留 Host，使同源校验按浏览器地址比较', () => {
    expect(conf()).toMatch(/proxy_set_header\s+X-Forwarded-For\s+\$remote_addr;/);
    expect(conf()).not.toContain('$proxy_add_x_forwarded_for');
    expect(conf()).toMatch(/proxy_set_header\s+Host\s+\$host;/);
  });

  it('/api 转发后端，单页应用的未知路径回退 index.html，前端与 API 在同一个 server 块里（同域）', () => {
    const text = conf();
    expect(text).toMatch(/location\s+\/api\/\s*\{[^}]*proxy_pass\s+http:\/\/\S+;/);
    expect(text).toMatch(/location\s+\/\s*\{[^}]*try_files\s+\$uri\s+\/index\.html;/);
    const tlsBlocks = text.split(/server\s*\{/).filter((block) => /listen\s+443/.test(block));
    expect(tlsBlocks).toHaveLength(1);
    expect(tlsBlocks[0]).toMatch(/location\s+\/api\//);
    expect(tlsBlocks[0]).toMatch(/location\s+\/\s*\{/);
  });

  it('不开 CORS：没有 Access-Control-* 头；§6.3 的登录接口代理限速（300 次 / 分，突发 600，429）在', () => {
    expect(conf()).not.toMatch(/Access-Control-/i);
    expect(conf()).toMatch(/limit_req_zone\s+\$remote_addr\s+zone=\w+:\d+m\s+rate=300r\/m;/);
    expect(conf()).toMatch(/limit_req_status\s+429;/);
    expect(conf()).toMatch(/location\s+=?\s*\/api\/survey360\/portal\/login\s*\{[^}]*limit_req\s+zone=\w+\s+burst=600/);
  });
});

describe('AC-DEP-jia3b-03 / 单机守护单元与 compose 的机密注入', () => {
  it('systemd 单元：非 root 用户、机密只经 EnvironmentFile、不用 Environment= 写机密键', () => {
    const unit = effective(read(UNIT));
    expect(unit.some((line) => /^User=(?!root$)\S+/.test(line))).toBe(true);
    expect(unit.some((line) => /^EnvironmentFile=\/etc\/italent\/\S+\.env$/.test(line))).toBe(true);
    expect(unit.some((line) => /^NoNewPrivileges=true$/.test(line))).toBe(true);
    expect(unit.some((line) => /^ExecStart=.*apps\/api\/dist\/server\.js/.test(line))).toBe(true);
    const inline = unit.filter((line) => /^Environment=/.test(line));
    expect(inline.filter((line) => /(SECRET|PASSWORD|KEY|DATABASE_URL)/.test(line))).toEqual([]);
  });

  it('systemd 单元：API 默认监听所有网卡，用 IP 访问控制只放行本机与数据库主机（占位）', () => {
    const unit = effective(read(UNIT));
    expect(unit).toContain('IPAddressDeny=any');
    expect(unit.some((line) => /^IPAddressAllow=.*localhost/.test(line))).toBe(true);
  });

  it('compose：API 经 env_file 载入环境文件，数据库口令走 secrets 文件；没有内联的机密值', () => {
    const compose = effective(read(COMPOSE)).join('\n');
    expect(compose).toMatch(/env_file:/);
    expect(compose).toMatch(/^secrets:/m);
    expect(compose).toMatch(/POSTGRES_PASSWORD_FILE:\s*\/run\/secrets\//);
    expect(compose).not.toMatch(/^\s*POSTGRES_PASSWORD:/m);
    expect(compose).not.toMatch(/(DATABASE_URL|SECRET|_KEY|_KEYS)\s*[:=]\s*\S*[A-Za-z0-9+/]{16,}/);
    expect(compose).not.toMatch(/postgres(ql)?:\/\/\S+:\S+@/);
  });

  it('compose：PostgreSQL 带 max_locks_per_transaction=256（手册 §2.2），API 端口只在内部网络，不发布到宿主机', () => {
    const compose = effective(read(COMPOSE)).join('\n');
    expect(compose).toContain('max_locks_per_transaction=256');
    const api = serviceBlock(read(COMPOSE), 'api');
    expect(api.length).toBeGreaterThan(0);
    expect(api.filter((row) => /^ {4}ports:/.test(row))).toEqual([]);
    expect(compose).toMatch(/\bproxy:/);
  });
});

describe('AC-DEP-jia3b-04 / 样例里的环境变量键名都在 .env.example 里', () => {
  /** 样例里“给应用进程设置的变量”：Dockerfile ENV、systemd Environment=、compose api 的 environment、手册 §2.6 的 text 环境文件块。 */
  function appKeys(): { source: string; key: string }[] {
    const found: { source: string; key: string }[] = [];
    for (const line of effective(read(DOCKERFILE))) {
      const m = /^(?:ENV|ARG)\s+([A-Z][A-Z0-9_]*)[=\s]/.exec(line);
      if (m) found.push({ source: DOCKERFILE, key: m[1]! });
    }
    for (const line of effective(read(UNIT))) {
      const m = /^Environment="?([A-Z][A-Z0-9_]*)=/.exec(line);
      if (m) found.push({ source: UNIT, key: m[1]! });
    }
    let inEnvironment = false;
    for (const row of serviceBlock(read(COMPOSE), 'api')) {
      if (/^ {4}\S/.test(row)) inEnvironment = /^ {4}environment:\s*$/.test(row);
      const m = inEnvironment ? /^ {6}"?([A-Z][A-Z0-9_]*)"?\s*:/.exec(row) : null;
      if (m) found.push({ source: COMPOSE, key: m[1]! });
    }
    for (const block of section.matchAll(/```text\n([\s\S]*?)```/g)) {
      for (const m of block[1]!.matchAll(/^[ \t]*([A-Z][A-Z0-9_]*)=/gm))
        found.push({ source: '手册 §2.6', key: m[1]! });
    }
    return found;
  }

  it('至少有若干键被核对到（防止解析退化成空集合而假通过）', () => {
    const keys = appKeys().map((entry) => entry.key);
    expect(keys.length).toBeGreaterThanOrEqual(6);
    expect(keys).toEqual(expect.arrayContaining(['NODE_ENV', 'PORT']));
  });

  it('每个键都在 .env.example', () => {
    expect(appKeys().filter(({ key }) => !exampleKeys.has(key))).toEqual([]);
  });

  it('env_file / EnvironmentFile 指向的是只存键值的环境文件，仓库里没有提交的 .env', () => {
    expect(exists('.env')).toBe(false);
    expect(exists('deploy/.env')).toBe(false);
  });
});

describe('AC-DEP-jia3b-05 / 手册 §2.6 生产部署形态', () => {
  it('有 §2.6，写明进程清单与哪些进程可多实例（调度器靠行锁去重）', () => {
    expect(section).not.toBe('');
    for (const word of ['API', '静态前端', '反向代理', 'PostgreSQL']) expect(section).toContain(word);
    expect(section).toMatch(/单机形态/);
    expect(section).toMatch(/容器形态/);
    expect(section).toMatch(/多实例/);
    expect(section).toMatch(/行锁/);
  });

  it('引用的样例文件都存在，并在文中给出注入方式（环境文件 / Secret）', () => {
    const referenced = [...section.matchAll(/`(deploy\/[\w./-]+)`/g)].map((m) => m[1]!);
    expect(new Set(referenced)).toEqual(new Set([DOCKERFILE, DOCKERIGNORE, COMPOSE, UNIT, NGINX]));
    expect(referenced.filter((path) => !exists(path))).toEqual([]);
    expect(section).toMatch(/EnvironmentFile/);
    expect(section).toMatch(/env_file/);
    expect(section).toMatch(/Secret/);
  });

  it('域名与同源要求：对外入口同一域名、不开 CORS、PUBLIC_BASE_URL / TRUSTED_PROXY_CIDRS 怎么配', () => {
    expect(section).toMatch(/同一域名/);
    expect(section).toMatch(/不开 CORS|无 CORS|没有 CORS/);
    expect(section).toContain('`PUBLIC_BASE_URL`');
    expect(section).toContain('`TRUSTED_PROXY_CIDRS`');
    expect(section).toContain('X-Forwarded-For');
  });

  describe('机密键清单', () => {
    const secretKeys = [...exampleKeys].filter((key) => /(SECRET|KEYS?|DATABASE_URL)$/.test(key));
    const rows = new Map<string, string[]>();
    for (const line of section.split('\n')) {
      const cells = line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim());
      const key = /^`([A-Z][A-Z0-9_]*)`/.exec(cells[0] ?? '')?.[1];
      if (key && cells.length >= 5) rows.set(key, cells);
    }

    it('.env.example 里每个机密键都有一行：键 | 用途 | 丢失后果 | 轮换做法 | 注入', () => {
      expect(secretKeys.length).toBeGreaterThanOrEqual(10);
      expect(secretKeys.filter((key) => !rows.has(key))).toEqual([]);
      for (const key of secretKeys) for (const cell of rows.get(key)!) expect(cell, key).not.toBe('');
      expect(section).toMatch(/\|\s*键\s*\|\s*用途\s*\|\s*丢失后果\s*\|\s*轮换做法\s*\|/);
    });

    it('轮换做法：360 凭据密钥引用 §6.1；没有在线轮换的一律写“暂不支持在线轮换，更换须停机重签”', () => {
      for (const key of ['SURVEY360_CREDENTIAL_KEYS', 'SURVEY360_OUTBOX_KEYS'])
        expect(rows.get(key)![3]).toContain('§6.1');
      for (const key of ['DEV_IDENTITY_SECRET', 'ONBOARDING_CODE_KEY', 'EXIT_ACK_TOKEN_KEY', 'SURVEY360_THROTTLE_KEY'])
        expect(rows.get(key)![3], key).toContain('暂不支持在线轮换，更换须停机重签');
    });

    it('清单里不出现任何看起来像真实值的内容（base64 长串、连接串口令）', () => {
      expect(section).not.toMatch(/[A-Za-z0-9+/]{40,}={0,2}/);
      expect(section).not.toMatch(/postgres(ql)?:\/\/[^\s<:]+:(?!<)[^\s@<]+@/);
    });
  });

  it('样例与手册里没有凭据形状的内容（AGENTS.md §5）', () => {
    for (const path of SAMPLES) {
      const text = read(path);
      expect(text, path).not.toMatch(new RegExp('quark' + '_s'));
      expect(text, path).not.toMatch(/postgres(ql)?:\/\/[^\s<:]+:(?!<)[^\s@<]+@/);
      expect(text, path).not.toMatch(/[A-Za-z0-9+/]{40,}={0,2}/);
    }
  });
});
