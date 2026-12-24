// Settings › Chat › Position after response completes, the same rule on the computer and the phone.
export type CompletionPosition = "latest" | "beginning";

/**
 * A saved value as it is used: the reply's beginning, unless the person chose "latest". The record is
 * saved whole, so "latest" without `picked` was the old default and not a choice.
 */
export const completionPositionOf = (value: unknown, picked: unknown): CompletionPosition =>
  value === "latest" && picked === true ? "latest" : "beginning";
