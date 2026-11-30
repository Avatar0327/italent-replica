/**
 * 部门法人归属按生效日取值（F-574，DEC-1025）。
 * 归属是只增不改的版本链（org_legal_entity_versions）：查询日取“开始日不晚于查询日”的最近一版，
 * 同一开始日以版本号大者为准；该版结束日早于查询日则当日无归属——不兜底成其他法人（fail-closed）。
 */
export interface LegalEntityVersion {
  readonly companyId: string;
  readonly versionNo: number;
  readonly startDate: string;
  readonly stopDate: string;
}

export function legalEntityAsOf<T extends LegalEntityVersion>(versions: readonly T[], asOf: string): T | null {
  let latest: T | null = null;
  for (const version of versions) {
    if (version.startDate > asOf) continue;
    const newer =
      !latest ||
      version.startDate > latest.startDate ||
      (version.startDate === latest.startDate && version.versionNo > latest.versionNo);
    if (newer) latest = version;
  }
  return latest && latest.stopDate >= asOf ? latest : null;
}
