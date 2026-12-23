export const AI_OFF_ERROR: string;
export const AI_OFF_HERE: string;
/** Whether this call would send something to an AI provider. */
export function carriesToAI(method: string, args?: readonly unknown[]): boolean;
