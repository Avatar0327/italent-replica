/**
 * 审计的请求来源上下文（docs/02_业务建模/20 §2：来源动作、来源页面类型、来源页面、终端内核、前端版本、IP、TraceID）。
 * 中间件按请求取值放进 AsyncLocalStorage，统一写入函数（record.ts）在同一请求的事务里读取，不必让每个模块的
 * 上下文对象都携带这些字段；定时任务等不经 HTTP 的写入没有上下文，来源动作记“定时任务”。
 *
 * - IP：取反向代理写入的 X-Forwarded-For 第一跳（部署须由代理覆盖该头，见 docs/06_部署），其次 X-Real-IP、套接字地址；
 * - 来源页面 / 动作等由前端随请求带上，中文按 URL 编码传输，这里解码并去掉控制字符、截断长度；
 * - TraceID：取 X-Trace-Id 或 W3C traceparent 的 trace-id，都没有则生成，并回写响应头 X-Trace-Id 便于排查。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { AuditSource, PlatformFailureScope } from '@italent/db';
import type { MiddlewareHandler } from 'hono';

export interface AuditRequest {
  readonly source: AuditSource;
  readonly method: string;
  readonly path: string;
  /** 客户端原键。派生的批量子命令不参加 DEC-956 的对外恢复。 */
  readonly commandId?: string;
  /** 与业务写入同一个时钟（测试注入），失败命令审计的事件时间与业务时间口径一致。 */
  readonly clock: () => Date;
  /** 同一请求只记一次失败命令审计：执行器记过后，入口兜底（capture.ts）不再重复记录。 */
  readonly state: {
    failureRecorded: boolean;
    usedDerivedCommand?: true;
    failureAuditExempt?: true;
    /** F-783b：HTTP 入口共享同一计数，隔离多事务总回执和独立投影。 */
    commands?: PlatformFailureScope;
    tenantDeadlock?: unknown;
  };
  /** 外层对异常的映射，失败审计据此记实际响应状态（见 mapErrors）。 */
  readonly mapError?: ErrorMapper;
}

/** 异常 → 外层最终抛出的错误；认不出的原样返回。 */
export type ErrorMapper = (error: unknown) => unknown;

const storage = new AsyncLocalStorage<AuditRequest>();

export function currentAuditRequest(): AuditRequest | undefined {
  return storage.getStore();
}

/**
 * 外层包装把异常映射成 4xx / 503 时，失败命令审计（runCommand 在错误离开执行器时就写）看不到映射结果，
 * 只能记 500，与实际响应、F-120 回查不一致（F-598 第 3 轮）。映射只写一份：既用于抛出，也登记给审计取状态；
 * 嵌套时先内后外，与异常冒泡顺序一致。
 */
export async function mapErrors<T>(mapper: ErrorMapper, run: () => Promise<T>): Promise<T> {
  const request = storage.getStore();
  const outer = request?.mapError;
  const mapError: ErrorMapper = outer ? (error) => outer(mapper(error)) : mapper;
  try {
    return await (request ? storage.run({ ...request, mapError }, run) : run());
  } catch (error) {
    throw mapper(error);
  }
}

const pathMappers = new Map<string, ErrorMapper>();

/** 子应用 `onError` 在 handler 之外映射：按路径前缀登记同一映射，入口放进上下文（不走路由中间件，F-039 登记不变）。 */
export function mapErrorsUnder(prefix: string, mapper: ErrorMapper): void {
  pathMappers.set(prefix, mapper);
}

/** 登记过映射则返回映射后的错误，否则原样返回。 */
export function mappedError(error: unknown): unknown {
  return storage.getStore()?.mapError?.(error) ?? error;
}

/**
 * 只读预览（POST 但不写任何数据、不进命令台账）声明自己不是写命令：校验失败时入口兜底（capture.ts）不记失败命令审计，
 * 否则带 Idempotency-Key 的预览请求会在审计里留下“失败命令”，而业务根本没有命令可言。
 */
export function exemptFromFailureAudit(): void {
  const request = storage.getStore();
  if (request) request.state.failureAuditExempt = true;
}

/** 在指定的请求上下文里运行（测试 / 进程内可信端口造数时补上 HTTP 中间件本来放进去的时钟与来源）。 */
export function runWithAuditRequest<T>(request: Pick<AuditRequest, 'clock' | 'method' | 'path'>, fn: () => T): T {
  return storage.run({ source: {}, state: { failureRecorded: false }, ...request }, fn);
}

export const TRACE_HEADER = 'x-trace-id';

export function auditRequestContext(clock: () => Date): MiddlewareHandler {
  return async (c, next) => {
    const traceId = token(c.req.header(TRACE_HEADER)) ?? traceparentId(c.req.header('traceparent')) ?? randomUUID();
    c.header('X-Trace-Id', traceId);
    const socket = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket;
    const source: AuditSource = {
      sourceAction: text(c.req.header('x-source-action'), 100),
      sourcePageType: text(c.req.header('x-source-page-type'), 100),
      sourcePage: text(c.req.header('x-source-page'), 300),
      terminal: text(c.req.header('user-agent'), 512, false),
      clientVersion: text(c.req.header('x-client-version'), 64, false),
      ip:
        ip(c.req.header('x-forwarded-for')?.split(',')[0]) ??
        ip(c.req.header('x-real-ip')) ??
        ip(socket?.remoteAddress),
      traceId,
    };
    const state = { failureRecorded: false, commands: { recorded: false } };
    const commandId = c.req.header('idempotency-key');
    const path = c.req.path;
    const mapError = [...pathMappers].find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`))?.[1];
    await storage.run({ source, method: c.req.method, path, commandId, clock, state, mapError }, () => next());
  };
}

function text(raw: string | undefined, max: number, decode = true): string | null {
  if (raw === undefined) return null;
  let value = raw;
  if (decode) {
    try {
      value = decodeURIComponent(raw);
    } catch {
      value = raw;
    }
  }
  // eslint-disable-next-line no-control-regex -- 去掉控制字符，防止日志注入
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

function ip(raw: string | undefined): string | null {
  const value = raw?.trim().replace(/^::ffff:/, '');
  return value && /^[0-9A-Fa-f:.]{2,45}$/.test(value) ? value : null;
}

function token(raw: string | undefined): string | null {
  const value = raw?.trim();
  return value && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : null;
}

function traceparentId(raw: string | undefined): string | null {
  const match = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(raw?.trim() ?? '');
  return match ? match[1]! : null;
}
