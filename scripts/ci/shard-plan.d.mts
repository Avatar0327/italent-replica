export interface ShardBin {
  totalMs: number;
  files: string[];
}
export declare const RACE_FILE: string;
export declare const INCLUDE_ROOTS: readonly { pattern: string; base: string; sub: string }[];
export declare function listTestFiles(root?: string): string[];
export declare function median(values: readonly number[]): number;
export declare function estimate(
  files: readonly string[],
  recorded: Readonly<Record<string, number>>,
): { file: string; ms: number }[];
export declare function planShards(
  files: readonly string[],
  recorded: Readonly<Record<string, number>>,
  count: number,
): ShardBin[];
export declare function selectShard(input: {
  kind: 'pglite' | 'pg';
  shard: number;
  count: number;
  files: readonly string[];
  recorded: Readonly<Record<string, number>>;
}): ShardBin & { all: ShardBin[]; poolSize: number };
export declare function loadDurations(kind: string, dir?: string): Record<string, number>;
export declare function assertSafePaths(files: readonly string[]): void;
export declare function findSubstringCollisions(files: readonly string[]): [string, string][];
