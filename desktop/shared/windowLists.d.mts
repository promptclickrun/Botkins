export type ListChange = { order?: string[]; items: { id: string }[] };
export function positions(rows: { id: string }[]): Map<string, number>;
export function sameOrder<T>(previous: T[], rows: T[]): T[];
export function applyList<T extends { id: string }>(previous: T[], list: ListChange): T[] | null;
