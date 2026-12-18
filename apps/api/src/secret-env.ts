// API 侧读机密类环境变量的唯一入口（甲-3 第 4 轮，DEC-1177），与 scripts/lib/secret-env.mjs 同口径（API 镜像不带 scripts/）。
// 格式错误的连接串会被 URL 解析器 / 驱动原样放进异常，所以只报变量名，不带原值与底层异常；别处直接读由静态守卫拦截。
type Env = Record<string, string | undefined>;

/** 机密类变量原值（签名密钥、备份密钥）；调用方不得打印。 */
export function secretEnv(name: string, env: Env = process.env): string | undefined {
  return env[name];
}

/** 数据库连接串：未设返回 undefined；不是 postgres:// 或 postgresql:// 完整地址则只报变量名。 */
export function connectionUrl(name: string, env: Env = process.env): string | undefined {
  const value = env[name];
  if (!value) return undefined;
  let protocol = '';
  try {
    protocol = new URL(value).protocol;
  } catch {
    // 统一走下面的固定报错
  }
  if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
    throw new Error(`环境变量 ${name} 格式不正确（应为 postgres:// 开头的完整连接串；出于安全不显示其内容）`);
  }
  return value;
}

/**
 * 共用连接入口：驱动（postgres.js）对 URL 预检能通过的串（如首主机为空）仍会在初始化时同步抛错，
 * 异常的 message / input 带完整连接串。这里丢弃原异常（不传 cause），只报变量名。
 */
export function openConnection<T>(name: string, open: (url: string) => T, env: Env = process.env): T | undefined {
  const url = connectionUrl(name, env);
  if (url === undefined) return undefined;
  try {
    return open(url);
  } catch {
    throw new Error(`环境变量 ${name} 无法建立数据库连接配置（出于安全不显示其内容与驱动原始报错）`);
  }
}
