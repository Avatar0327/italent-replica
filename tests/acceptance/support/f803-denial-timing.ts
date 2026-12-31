/**
 * F-803（DEC-1628②）：AC-ON-BE16-10 拒绝耗时用例的慢样本诊断，只供排查，不参与判定。
 * 包一层被测池，按“向失败审计表插入”认出失败审计那一次事务，采样时只在内存里记时刻；包装原样转发，不改次数、次序、参数、
 * 返回值和异常，不多发 SQL，不多占连接。采样全部结束后，审计时间与响应时刻相差超过 50ms 的样本才打印。
 */
import { auditCommandFailures, type Db, type Tx } from '@italent/db';

/** 除 occurredAt（写进审计行的对外时间，夹具时钟的 epoch 毫秒，即拒绝边界的截止时刻）外，都是 performance.now 毫秒。 */
interface AuditMarks {
  called: number;
  started: number;
  occurredAt?: number;
  written?: number;
  returned: number;
  settled: number;
}
/** answered：调用方拿到响应的时刻，由用例填。 */
export interface DenialTiming {
  audit?: AuditMarks;
  answered: number;
}

/** 只在这个事务句柄上转发 insert / delete：认出失败审计，并以随后的清标记语句发出时刻作为审计写完的时刻。 */
const watchWrites = (tx: Tx, marks: AuditMarks, timing: DenialTiming) => {
  const [insert, remove] = [tx.insert.bind(tx), tx.delete.bind(tx)];
  tx.insert = ((table: typeof auditCommandFailures) => {
    const builder = insert(table);
    if (table !== auditCommandFailures) return builder;
    const values = builder.values.bind(builder);
    builder.values = ((row: typeof auditCommandFailures.$inferInsert) => {
      if (row.occurredAt) timing.audit = Object.assign(marks, { occurredAt: row.occurredAt.getTime() });
      return values(row);
    }) as typeof builder.values;
    return builder;
  }) as Tx['insert'];
  tx.delete = ((table: Parameters<typeof remove>[0]) => {
    if (timing.audit === marks) marks.written ??= performance.now();
    return remove(table);
  }) as Tx['delete'];
};

/** 每个样本各用一份。 */
export const timedDenial = (db: Db) => {
  const timing: DenialTiming = { answered: 0 };
  const wrapped = Object.create(db) as Db;
  wrapped.transaction = async (fn, config) => {
    const marks: AuditMarks = { called: performance.now(), started: 0, returned: 0, settled: 0 };
    try {
      return await db.transaction(async (tx) => {
        marks.started = performance.now();
        watchWrites(tx, marks, timing);
        const result = await fn(tx);
        marks.returned = performance.now();
        return result;
      }, config);
    } finally {
      marks.settled = performance.now();
    }
  };
  return { db: wrapped, timing };
};

export interface DenialSample {
  readonly mode: string;
  readonly side: string;
  /** 响应时刻（夹具时钟的 epoch 毫秒），与用例的审计差同一个值。 */
  readonly answeredAt: number;
  /** 夹具时钟换算到 performance.now 的偏移。 */
  readonly offset: number;
  readonly timing: DenialTiming;
}
const SLOW_MS = 50;
/**
 * 六段首尾相接，合计即审计差的绝对值（夹具时钟只到整毫秒，误差不到 1ms，落在“等唤醒”和合计上）：
 * - 等唤醒：截止时刻到发起审计事务；业务事务退出晚于截止时也算在这里；
 * - 取连接：到事务回调开始，含驱动的 BEGIN（取池连接与 BEGIN 都在驱动内部，测试侧分不开）；
 * - 写失败审计：到审计行写完，含事务开头设租户、切角色两条语句；
 * - 收尾更新：清同键在途标记；没有这一步时为 0；
 * - 提交：回调返回到事务完成；返回：事务完成到拿到响应。
 */
const SEGMENTS = ['等唤醒', '取连接', '写失败审计', '收尾更新', '提交', '返回'];
const segmentsOf = ({ offset, timing }: DenialSample) => {
  const { occurredAt, called, started, returned, written = returned, settled } = timing.audit!;
  const edges = [occurredAt! + offset, called, started, written, returned, settled, timing.answered];
  return SEGMENTS.map((_, i) => edges[i + 1]! - edges[i]!);
};
const named = (values: number[]) =>
  Object.fromEntries(SEGMENTS.map((name, i) => [name, Number(values[i]!.toFixed(1))]));
/** 作废重采会让样本数变成偶数，此时取中间两个的平均。 */
const median = (values: number[]) => {
  const sorted = [...values].sort((x, y) => x - y);
  const half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
};
const print = (what: string, row: object) => console.info(`F-803 ${what}（毫秒）${JSON.stringify(row)}`);

/** 采样结束后调用：每个慢样本一行，有慢样本的档位再各一行两侧各段中位数（该档全部样本，含作废重采的）；没有慢样本不打印。 */
export const reportSlowDenials = (samples: readonly DenialSample[]) => {
  const timed = samples.filter(({ timing }) => timing.audit);
  const lagOf = ({ timing, answeredAt }: DenialSample) => timing.audit!.occurredAt! - answeredAt;
  const slow = timed.filter((sample) => Math.abs(lagOf(sample)) > SLOW_MS);
  if (slow.length === 0) return;
  if (timed.length < samples.length) console.info('F-803 有样本没记到失败审计事务，慢样本诊断不全');
  for (const sample of slow) {
    const { mode, side } = sample;
    print('慢样本', { 档位: mode, 侧别: side, 审计差: lagOf(sample), ...named(segmentsOf(sample)) });
  }
  for (const mode of new Set(slow.map((sample) => sample.mode))) {
    const medians = (side: string) => {
      const rows = timed.filter((sample) => sample.mode === mode && sample.side === side).map(segmentsOf);
      // 这一侧一个计时都没有：不汇总，不能抛错盖掉后面的耗时断言
      return rows.length === 0 ? '无计时' : named(SEGMENTS.map((_, i) => median(rows.map((row) => row[i]!))));
    };
    print('同档位各段中位数', { 档位: mode, bare: medians('bare'), hidden: medians('hidden') });
  }
};
