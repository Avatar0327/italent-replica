import { currentAuditRequest } from './audit/request-context.js';
import { errorLogCode } from './errors.js';

function safeCode(value: unknown): string {
  try {
    return errorLogCode(value);
  } catch {
    // 读取 code 本身也可能触发抛错的 getter。
    return 'INTERNAL_ERROR';
  }
}

export function logJobStepFailure(job: string, tenantId: string, error: unknown): void {
  try {
    const code = safeCode(error);
    console.error(JSON.stringify({ event: 'job.step.failure', job, tenantId, code }));
  } catch {
    // 未安装进程出口的调用方也不能因日志失败而回滚业务事务。
  }
}

type Fields = Record<string, unknown>;

// 已序列化的异常也只取事件元数据，其他结构化日志保留原字段。
// postgres.js 的 PostgresError 在 JSON 中没有 message 和 stack，但 detail 等字段仍可能包含业务值。
const errorFields = [
  'stack',
  'cause',
  'sql',
  'query',
  'params',
  'parameters',
  'severity_local',
  'severity',
  'detail',
  'hint',
  'position',
  'internal_position',
  'internal_query',
  'where',
  'schema_name',
  'table_name',
  'column_name',
  'data type_name',
  'data_type_name',
  'constraint',
  'constraint_name',
  'file',
  'line',
  'routine',
];
const metadata = new Set(['level', 'event', 'job', 'tenantId', 'code', 'count']);

function structured(text: string): Fields | undefined {
  const first = text.trimStart()[0];
  if (first !== '{' && first !== '[') return;
  try {
    const parsed = JSON.parse(text, (key: string, value: unknown) => {
      if (!value || typeof value !== 'object') return value;
      if (
        ('name' in value && value.name === 'PostgresError') ||
        errorFields.some((name) => Object.hasOwn(value, name))
      ) {
        return Object.fromEntries(Object.entries(value).filter(([name]) => metadata.has(name)));
      }
      return key === 'error' || key === 'err' ? undefined : value;
    }) as Fields | unknown[];
    return Array.isArray(parsed) ? { items: parsed } : parsed;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    return { event: 'runtime.error', code: 'INTERNAL_ERROR' };
  }
}

function format(level: string, args: unknown[]) {
  let fields: Fields = { level };
  let message: string | undefined;
  let code: string | undefined;
  for (const arg of args) {
    if (typeof arg !== 'string') {
      code ??= safeCode(arg);
      continue;
    }
    const record = structured(arg);
    if (record) fields = { ...fields, ...record };
    // CONNECTION_LOST 是由连接错误消息归一化得出的码，不能从 code 反查。
    else if (arg === 'CONNECTION_LOST' || safeCode({ code: arg }) === arg) code ??= arg;
    // 占位符后的诊断参数可能包含数据库原值。
    else message ??= arg;
  }
  if (code) {
    fields['code'] ??= code;
    fields['event'] ??= 'runtime.error';
  }
  if (message !== undefined) {
    // F656-server 按空白分隔监听地址，避免把 JSON 的结束引号读入端口。
    fields['message'] = message.startsWith('api listening on http://') ? message + ' ' : message;
  }
  return JSON.stringify({
    ...fields,
    time: new Date().toISOString(),
    requestId: currentAuditRequest()?.source.traceId ?? undefined,
  });
}

let installed = false;

export function installRuntimeLog(): void {
  if (installed) return;
  installed = true;
  let writing = false;
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    const write = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      if (writing) return;
      writing = true;
      try {
        write(format(method === 'log' ? 'info' : method, args));
      } catch {
        // 出口故障时不再调用 console，也不回退到输出原参数。
      } finally {
        writing = false;
      }
    };
  }
}
