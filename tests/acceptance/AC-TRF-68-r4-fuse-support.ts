/**
 * AC-TRF-68（F-640 第 4 轮 P2-1）：隐藏候选的数量跨过内部物理熔断线（原始扫描 100,000 条）时，受限操作人的公开结果
 * 与“没有这些候选”逐字一致：不能是 REBUILD_REQUIRED / PAYLOAD_TOO_LARGE。候选集只有一个出口（按范围分页的
 * readScopedWindow），匹配、规划、计数共用它（设计 §11.13）。有权者路径不变：可见候选真的超限仍报 truncated，
 * 见 AC-TRF-68-r3-boundary 的“1001 条可见”。
 */
import { useTestDb } from '@italent/testkit';

export function useFuseDb() {
  const database = useTestDb();
  return () => database().db;
}
