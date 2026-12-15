// "Needs you": what bots wait on the person for, as one list for the top of the desktop side menu
// and the phone's Home and drawer. Which requests may be answered right in the row (Deny and Allow),
// and in what order they show. Platform-neutral: the phone re-exports it (features/home/needsYouList.ts),
// and test/needs-you.test.mjs runs it.

/** The parts of a bot's request this needs. Both apps' AgentRequest fit. */
export type NeedsYouRequest = {
  id: string;
  kind: string;
  title: string;
  label?: string;
  preview?: string;
  botId: string;
  chatId?: string;
  /** When it was asked (ms); older first. */
  at?: number;
  review?: unknown;
  dispatch?: unknown;
  nodeJob?: unknown;
  credentialGrant?: unknown;
  artifactGrant?: unknown;
  recipientGrant?: unknown;
  otpGrant?: unknown;
};

/** A command or words that look destructive: these open where they can be read whole, never Allowed from a list. */
const DANGER = /\brm\s+(-\w*r\w*f|-\w*f\w*r|--recursive\s+--force|--force\s+--recursive)\b|\bdrop\s+(table|database|schema)\b|\btruncate\s+table\b|\bpush\b[^\n]*(\s-f\b|--force)|\bforce[- ]push|\bdelete\b|\bformat\b|\bmkfs\b|\bdd\s+if=|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-\w*f/i;

export const looksRisky = (request: Pick<NeedsYouRequest, "preview" | "label" | "title">): boolean =>
  DANGER.test([request.preview, request.label, request.title].filter(Boolean).join("\n"));

/**
 * Whether the row answers it (Deny and Allow), as a notification does: an ordinary approval only. A
 * risky command, a script to read whole (review), one handed on from another computer (dispatch,
 * node job), a credential or file grant, a question, a form and a secure input open where they can be read.
 */
export function answersInline(request: NeedsYouRequest): boolean {
  return request.kind === "permission" && !request.review && !request.dispatch && !request.nodeJob && !request.credentialGrant && !request.artifactGrant && !request.recipientGrant && !request.otpGrant && !looksRisky(request);
}

export type NeedsYouRow<R extends NeedsYouRequest = NeedsYouRequest> = { request: R; inline: boolean };

/**
 * The list: oldest first (the longest wait leads), the ones answered inline before the ones that
 * open, at most `max` rows, and how many more are left out.
 */
export function needsYouList<R extends NeedsYouRequest>(requests: readonly R[] | undefined, max = 3): { rows: NeedsYouRow<R>[]; more: number; total: number } {
  const all = (requests ?? []).map((request, at) => ({ request, inline: answersInline(request), at }));
  all.sort((a, b) => Number(b.inline) - Number(a.inline) || (a.request.at ?? 0) - (b.request.at ?? 0) || a.at - b.at);
  const rows = all.slice(0, Math.max(0, max)).map(({ request, inline }) => ({ request, inline }));
  return { rows, more: Math.max(0, all.length - rows.length), total: all.length };
}

/** The section's title: "Needs you · 3". */
export const needsYouTitle = (total: number) => "Needs you · " + total;
