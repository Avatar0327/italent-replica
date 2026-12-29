/** DEC-1582：锁覆盖整次产品调用（含提交）。内部导入与授权镜像不能再取锁，开放也会重新镜像。 */
import { openRestoredTenant as open, restoreTenant as restore } from '@italent/api';
import { importTenantBackup as loadBackup } from '@italent/db';
import { withMigrationQuietLock } from '@italent/testkit';

export const restoreTenant: typeof restore = (...args) => withMigrationQuietLock(() => restore(...args));
export const openRestoredTenant: typeof open = (...args) => withMigrationQuietLock(() => open(...args));
export const importTenantBackup: typeof loadBackup = (...args) => withMigrationQuietLock(() => loadBackup(...args));
