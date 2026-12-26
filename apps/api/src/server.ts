import { url as inspectorUrl } from 'node:inspector';
import { startESignScheduler } from './modules/esign/scheduler.js';
import { startSequenceSyncScheduler } from './modules/job/sequence-worker.js';
import { maybeStartQualificationSyncScheduler } from './modules/qualification/sync-worker.js';
import { maybeStartLeaveConsumerScheduler } from './modules/evaluation/leave-consumer.js';
import { startReviewGroupExitScheduler } from './modules/evaluation/review-group-exit-worker.js';
import { startOrderCodeScheduler } from './modules/personnel/order-code-scheduler.js';
import { startContractScheduler } from './modules/contracts/scheduler.js';
import { startAttachmentCleanupScheduler } from './modules/attachments/cleanup-scheduler.js';
import { startOfferSyncScheduler } from './modules/offer/sync-scheduler.js';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { databaseFromEnv, localPgliteDir } from './database.js';
import { HTTP_SERVER_OPTIONS } from './middleware.js';
import { checkIdentityConfig, DEV_ENVS } from './identity-config.js';
import { identityResolverFromEnv } from './identity.js';
import { secretEnv } from './secret-env.js';
import { ImportAuthorities } from './modules/employment/import-authority.js';
import { ImportKindRegistry } from './modules/employment/import-kind.js';
import { startEmploymentActivationScheduler } from './modules/employment/activation-scheduler.js';
import { startAuditRetentionScheduler } from './audit/retention.js';
import { startSuccessionScheduler } from './modules/succession/scheduler.js';
import { exportStartupCheck } from './modules/survey360/export-runtime.js';
import { checkCredentialConfigAtStartup } from './modules/survey360/credential-config.js';
import { parseTrustedProxyCidrs } from './modules/survey360/client-ip.js';
import {
  assertNoKeyRollback,
  startCredentialMaintenanceScheduler,
} from './modules/survey360/credential-maintenance.js';
import { dummyDigest } from './modules/survey360/credentials.js';
import { startAuthMaintenanceScheduler } from './modules/auth/maintenance.js';
import { installRuntimeLog } from './runtime-log.js';

installRuntimeLog();

// 甲-6a-2：只检查已开启的调试监听，配置调试端口本身不会开启 Inspector。
const debugUrl = inspectorUrl();
if (process.env.NODE_ENV !== 'development' && debugUrl && ['0.0.0.0', '[::]'].includes(new URL(debugUrl).hostname)) {
  throw new Error('非开发环境禁止在所有网络接口开启调试监听');
}

// F-080：360 报告 PDF / 报表 PNG 用项目内置的中文字体；字体缺失或被改动时这里抛错，进程拒绝启动（不再有缺字体 503）
await exportStartupCheck((line) => console.log(line));

// B-01 §9：生产必须显式设置 TRUSTED_PROXY_CIDRS（直连写 none），先于身份检查，配置不对就拒绝启动
const trustedProxyCidrs = (() => {
  try {
    return parseTrustedProxyCidrs(process.env, { requireExplicit: !DEV_ENVS.has(process.env.NODE_ENV ?? '') });
  } catch (error) {
    throw new Error(`B-01 登录配置无效：${(error as Error).message}`);
  }
})();
// B-01 §9：配置错误不得触发本地建库。会话解析器在数据库就绪后装配。
const { hostname, production } = checkIdentityConfig(process.env);
// F-076：作答凭据 / outbox 加密密钥配置有误（缺失、长度不足、版本关系不合法）时进程拒绝启动
const credentialConfig = checkCredentialConfigAtStartup();
// 设 DATABASE_URL 连真 PG；只有 NODE_ENV=development 且未设时才用本地 PGlite 并自动迁移（F-025，见 database.ts）
const handle = await databaseFromEnv(process.env, { perProcessName: true });
if (production && !handle) throw new Error('缺少 DATABASE_URL');
const identity = identityResolverFromEnv(process.env, handle?.db);
if (handle?.driver === 'pglite') {
  console.log(`开发环境未设 DATABASE_URL：使用本地 PGlite（${localPgliteDir()}），已执行迁移`);
  // PGlite 落盘：退出前关库，避免数据目录处于未刷写状态
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void handle.close().finally(() => process.exit(0)));
  }
}
// F-076：已登记的凭据密钥版本只增不减——部署回滚把旧 CURRENT 带回来时拒绝启动；并预热哑摘要（设计 §2.4、§3.8）
if (handle) await assertNoKeyRollback(handle.db, credentialConfig);
await dummyDigest(credentialConfig.kdf);
const port = Number(process.env.PORT ?? 3000);
// 甲-5c：数据库指标端点的运维令牌（只放 Secret 管理）；未设则端点一律 401
const opsToken = secretEnv('OPS_METRICS_TOKEN');
const opsMetrics = {
  ...(opsToken ? { token: opsToken } : {}),
  ...(handle?.poolMax === undefined ? {} : { poolMax: handle.poolMax }),
  ...(handle?.applicationName ? { poolApplicationName: handle.applicationName } : {}),
  // 甲-5c2：数据卷路径不是机密，按普通环境变量读；未设则不报卷子项
  ...(process.env.OPS_METRICS_DISK_PATH ? { diskPath: process.env.OPS_METRICS_DISK_PATH } : {}),
};

const imports = { kinds: new ImportKindRegistry(), authorities: new ImportAuthorities() };

serve(
  {
    fetch: createApp({
      imports,
      ...(handle ? { db: handle.db } : {}),
      identity,
      opsMetrics,
      auth: { trustedProxyCidrs, production },
      publicBaseUrl: process.env.PUBLIC_BASE_URL,
    }).fetch,
    hostname,
    port,
    serverOptions: HTTP_SERVER_OPTIONS,
  },
  (info) => {
    const address = info.address.includes(':') ? `[${info.address}]` : info.address;
    console.log(`api listening on http://${address}:${info.port}`);
  },
);

// R1-T08 定时生效：按租户时区到期落地（DEC-056）；多实例同时运行由员工行锁去重，可用环境变量关闭或调整间隔。
if (handle && process.env.EMPLOYMENT_ACTIVATION_SCHEDULER !== 'off') {
  const interval = Number(process.env.EMPLOYMENT_ACTIVATION_INTERVAL_MS || 300_000);
  startEmploymentActivationScheduler(handle.db, { intervalMs: interval, imports: imports.kinds });
}

if (handle && process.env.CONTRACT_SCHEDULER !== 'off') startContractScheduler(handle.db);

// F-481 §5.4：签署任务到期与员工节点提醒，按任务快照执行，不自动重新发起。
if (handle) startESignScheduler(handle.db);

// F-479 S3 附件清理：临时文件 24h 过期转待清理，再过 1h 删字节；单文件失败记次数并下轮重试，多实例靠行锁去重。
if (handle && process.env.ATTACHMENT_CLEANUP_SCHEDULER !== 'off') {
  startAttachmentCleanupScheduler(handle.db, {
    intervalMs: Number(process.env.ATTACHMENT_CLEANUP_INTERVAL_MS || 900_000),
  });
}

// R2 BE-14b2：Offer 夜间补同步待入职（OF-R8）；按租户时区业务日判定，扫描幂等、多实例靠 Offer 行锁去重。
if (handle && process.env.OFFER_SYNC_SCHEDULER !== 'off') {
  startOfferSyncScheduler(handle.db, { intervalMs: Number(process.env.OFFER_SYNC_INTERVAL_MS || 3_600_000) });
}

// F-010 / DEC-170 / 15 §12：默认每 3 小时重算，所有实例通过租户 + 周期命令去重。
if (handle && process.env.PERSONNEL_ORDER_CODE_SCHEDULER !== 'off') {
  startOrderCodeScheduler(handle.db, {
    intervalMs: Number(process.env.PERSONNEL_ORDER_CODE_INTERVAL_MS || 10_800_000),
  });
}

if (handle && process.env.JOB_SEQUENCE_SYNC_SCHEDULER !== 'off') startSequenceSyncScheduler(handle.db);
// R3-T02 C1-4：任职事件同步任职资格子集（状态队列消费者，多实例靠 SKIP LOCKED 与员工锁去重）；设为 off 时本进程不消费。
if (handle) maybeStartQualificationSyncScheduler(handle.db, process.env);
// DEC-447：离职事件消费者独立启动；C2-1b 按 kind 登记，不依赖资格同步开关。
if (handle) maybeStartLeaveConsumerScheduler(handle.db, process.env);
// F-092 / DEC-416⑦：未来直接离职到期退出评审组，不依赖任职资格同步开关。
if (handle && process.env.REVIEW_GROUP_EXIT_SCHEDULER !== 'off') startReviewGroupExitScheduler(handle.db);
// R1-T16 日志保留期：默认每天按各租户 audit.retention 清理一次过期日志（docs/02_业务建模/20 §5 第 4 条）。
if (handle && process.env.AUDIT_RETENTION_SCHEDULER !== 'off') {
  startAuditRetentionScheduler(handle.db, {
    intervalMs: Number(process.env.AUDIT_RETENTION_INTERVAL_MS || 86_400_000),
  });
}
// R3-T05 继任定时任务（离职自动结束 sweep、职位风险、组织统计，DEC-343①）：任务随 PR 登记，没有任务时不起定时器。
if (handle && process.env.SUCCESSION_SCHEDULER !== 'off') {
  startSuccessionScheduler(handle.db, {
    intervalMs: Number(process.env.SUCCESSION_SCHEDULER_INTERVAL_MS || 900_000),
  });
}

// F-076 通用网址作答凭据维护任务（认领发放、清理过期会话与限频行）：多实例靠认领 CAS 与 SKIP LOCKED 去重，可关闭或调整间隔。
if (handle && process.env.SURVEY360_CREDENTIAL_MAINTENANCE_SCHEDULER !== 'off') {
  startCredentialMaintenanceScheduler(handle.db, {
    intervalMs: Number(process.env.SURVEY360_CREDENTIAL_MAINTENANCE_INTERVAL_MS || 60_000),
  });
}
// B-01 §3.9 认证清理任务 auth-maintenance：回收到期锁与预留，清理过期会话、已结束限频窗口与超期安全事件；
// 多实例靠 SKIP LOCKED 分批去重，可关闭或调整间隔（缺省 15 分钟）。
if (handle && process.env.AUTH_MAINTENANCE_SCHEDULER !== 'off') {
  startAuthMaintenanceScheduler(handle.db, {
    intervalMs: Number(process.env.AUTH_MAINTENANCE_INTERVAL_MS || 900_000),
  });
}
