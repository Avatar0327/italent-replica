/** F-645 S1b-5b 人员导入处理器：把单行写入接到通用执行循环。本提交只有空壳，供红测先行。 */
import type { Tx } from '@italent/db';
import { ONBOARD_COLUMNS } from '@italent/domain';
import type { ImportKindHandler, ImportReader } from './import-kind.js';

export interface OnboardImportDeps extends Pick<ImportReader, 'authorize' | 'clock' | 'kinds'> {
  /** 处理器由各租户共用，时区按租户在本行事务里取。 */
  readonly timezone: (tx: Tx, tenantId: string) => Promise<string>;
}

export function onboardImportHandler(_deps: OnboardImportDeps): ImportKindHandler {
  return {
    kind: 'onboard',
    columns: ONBOARD_COLUMNS.map(({ letter }) => letter),
    parseRow: (row) => row,
    precheckUnit: async () => {},
    writeUnit: async () => {},
    authorize: async () => true,
    reasonText: (reason) => reason,
    purge: async () => {},
  };
}
