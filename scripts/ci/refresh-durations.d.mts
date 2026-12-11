export declare const SKIPPED_MS: number;
export declare function parseVitestLog(text: string): Record<string, number>;
export declare function parseVitestLogChecked(text: string, label?: string): Record<string, number>;
export declare function mergeSamples(samples: readonly Record<string, number>[]): Record<string, number>;
export declare function formatDurations(kind: string, sources: string, files: Record<string, number>): string;
