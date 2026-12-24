export { pgErrorCode } from './pg-error.js';
export {
  afterTransactionCommit,
  beforeTransactionCommit,
  transactionKey,
  transactionLockLedger,
  type HeldLockMode,
} from './after-commit.js';
export {
  type AuditEventInput,
  type AuditSource,
  auditSourceSql,
  type CommandFailureInput,
  insertAuditEvent,
  insertCommandFailure,
  insertOperationLog,
  type OperationLogInput,
  type OperationLogItem,
  SCHEDULED_SOURCE_ACTION,
} from './audit.js';
export {
  type ClassifiedFailure,
  classifyCommandFailure,
  type CommandFailure,
  type CommandFailureOutcome,
  type CommandPhase,
  connectionCode,
  isClassifiedFailure,
  storageLogCode,
} from './command-failure.js';
export { createPgDb, createPgliteDb, type Db, type DbHandle, migrationsFolder, openPgliteDir } from './client.js';
export {
  type AuditEntry,
  findPlatformCommandResult,
  IdempotencyConflictError,
  platformFailureOf,
  type PlatformFailureScope,
  PLATFORM_SOURCE_ACTION,
  recordPlatformEntryFailure,
  runInPlatformFailureScope,
  type PlatformCommandContext,
  type PlatformCommandMeta,
  RevisionConflictError,
  runPlatformCommand,
} from './platform-command.js';
export {
  createTenant,
  createUser,
  getTenant,
  getUser,
  grantMembership,
  grantMembershipIn,
  grantPlatformOperator,
  insertTenant,
  isActivePlatformOperator,
  LastTenantAdminError,
  listActivePlatformOperators,
  type MembershipChange,
  type MembershipRegistration,
  type MembershipRevocation,
  type MembershipRevokeHook,
  type NewTenant,
  type PlatformOperatorChange,
  registerMembershipPrelockHook,
  registerMembershipRevokeHook,
  revokeMembership,
  revokePlatformOperator,
  setTenantStatus,
  setUserStatus,
  type SystemSettingInput,
  type TenantStatusChange,
  tenantValues,
  upsertSystemSetting,
  type UserStatusChange,
} from './platform-ops.js';
export * as schema from './schema/index.js';
export * from './schema/index.js';
export { isIsolatedTestDb, markIsolatedTestDb } from './test-marker.js';
export { APP_ROLE, isUuid, type Tx, withPlatform, withTenant } from './tenant-context.js';
// 查询构造器统一从这里取，保证整个工作区只用同一份 drizzle-orm 实例
export { and, asc, desc, eq, gte, inArray, lte, ne, sql } from 'drizzle-orm';
export {
  type AttachmentReport,
  type AttachmentStore,
  type BackupAttachment,
  BackupIntegrityError,
  type BackupIntegrityReason,
  type BackupManifest,
  type BackupOptions,
  type BackupRow,
  backupChecksum,
  exportTenantBackup,
  migrationVersion,
  type MigrationVersion,
  openBackup,
  platformAudit,
  platformAuditIn,
  sealBackup,
  type TenantBackup,
  tenantTables,
  verifyAttachments,
} from './tenant-backup.js';
export {
  advanceSequences,
  findLedger,
  importTenantBackup,
  type ImportReport,
  isolationIn,
  type IsolationReport,
  ledgerRecord,
  ledgerReplay,
  phaseKey,
  priorImport,
} from './tenant-restore.js';
export {
  AUTHORIZATION_TABLES,
  type AuthorizationSnapshot,
  captureAuthorization,
  type MirrorProblem,
  type MirrorReport,
  mirrorAuthorization,
} from './tenant-authorization-mirror.js';
