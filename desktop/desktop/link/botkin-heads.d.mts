export const headColors: Record<string, string>;
export const headIds: string[];
export const RETIRED_HEADS: Record<string, [head: string, palette: string]>;
export function isRetiredHead(id: string): boolean;
export function keptLook<T extends { head?: string; palette?: string } | null | undefined>(look: T): T;
export function defaultLook(botId: string): { head: string; palette: string };
export const HEADS_CAPABILITY: string;
export const headCapabilities: string[];
export function hostLook<T extends { head: string; palette: string }>(look: T, capabilities?: readonly string[]): T;
