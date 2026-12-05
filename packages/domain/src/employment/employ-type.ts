export type EmployType = 'internal' | 'intern' | 'external';

/** 同周期前驱优先，前驱缺值时沿用任职周期的雇佣关系。 */
export function resolveCycleEmployType(
  predecessor: EmployType | null | undefined,
  cycle: EmployType | undefined,
): EmployType {
  return predecessor ?? cycle ?? 'internal';
}
