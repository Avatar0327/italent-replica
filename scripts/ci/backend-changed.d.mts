export interface NameStatusEntry {
  status: string;
  paths: string[];
}
export interface BackendChangedResult {
  backendChanged: boolean;
  reason: string;
  files: string[];
}
export declare function isFrontendOrDocPath(file: string): boolean;
export declare function parseNameStatus(raw: string): NameStatusEntry[] | null;
export declare function classifyChanges(input: {
  eventName: string;
  entries: readonly NameStatusEntry[] | null;
}): BackendChangedResult;
export declare function renderFileList(files: readonly string[]): string;
export declare function enforceListLimit(result: BackendChangedResult): BackendChangedResult;
export declare function render(result: BackendChangedResult): string;
