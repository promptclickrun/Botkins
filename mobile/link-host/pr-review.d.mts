export type ChangeStat = { additions: number; deletions: number };
export function diffTotals(files: readonly ChangeStat[]): ChangeStat;
export function patchRows(text: string): { kind: 'add' | 'del' | 'context' | 'hunk' | 'meta'; old: number | null; next: number | null; text: string }[];
export function statusTone(label: string): 'success' | 'neutral' | 'danger' | 'warning' | 'info';
