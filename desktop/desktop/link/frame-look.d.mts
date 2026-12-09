export type FrameLook = "auto" | "app" | "own";
export function frameLook(html: unknown): FrameLook;
export function schemeMeta(html: unknown): string;
export function lookStyle(look: FrameLook, mode?: "light" | "dark"): string;
export const APP_TOKENS: Readonly<Record<string, string>>;
export const LIGHT_VARS: string;
