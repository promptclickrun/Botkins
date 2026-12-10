// The plain logic of the question and approval cards, shared by the desktop app and the phone
// (mobile/src/features/chat/request/askCard.ts re-exports it). No React here, so both apps' tests
// can run it. The computer builds the requests in desktop/desktop/ask.mjs and approval-fields.mjs.

export type AskOption = { label: string; description?: string; recommended?: true; badge?: string };
export type AskSection = { heading: string; text?: string; table?: { columns: string[]; rows: string[][] } };
export type AskLink = { label: string; url: string };
export type AskQuestion = {
  id: string;
  prompt: string;
  header?: string;
  description?: string;
  options: AskOption[];
  allowCustom: boolean;
  skippable?: true;
  multiSelect?: true;
};
export type Risk = "low" | "medium" | "high";

/** The fields of a request these cards read. Both apps' AgentRequest has them. */
export type AskRequest = {
  kind: string;
  title: string;
  label?: string;
  choices?: string[];
  freeform?: boolean;
  options?: AskOption[];
  questions?: AskQuestion[];
  multiSelect?: true;
  topic?: string;
  summary?: string;
  context?: AskSection[];
  links?: AskLink[];
  defaultIfSkipped?: string;
  time?: number;
  risk?: Risk;
  toolName?: string;
  action?: string;
  cwd?: string;
  host?: string;
  hostName?: string;
  reason?: string;
  undo?: string;
  changes?: string;
  expiresAt?: number;
  remember?: string;
  dispatch?: true;
  artifactGrant?: true;
  credentialGrant?: true;
  recipientGrant?: true;
  recipient?: string;
  recipientLabel?: string;
  channel?: "email" | "imessage";
  connector?: string;
  account?: string;
  otpGrant?: true;
  otpSubmit?: true;
  otpOrigin?: string;
  otpSource?: string;
  otpSender?: string;
};

// --- Questions ---------------------------------------------------------------------------------

/** The steps a question card walks through: its questions, or the one question it is. */
export function questionSteps(request: AskRequest): AskQuestion[] {
  if (request.questions && request.questions.length > 1) return request.questions;
  const choices = request.choices ?? [];
  const options = request.options?.length ? request.options : choices.map((label) => ({ label }));
  return [
    {
      id: "",
      prompt: request.title,
      options,
      allowCustom: !!request.freeform || !options.length,
      ...(request.multiSelect && options.length > 1 && { multiSelect: true as const }),
    },
  ];
}

/** One step's answer: what was typed, else what was picked (several joined by ", "), else nothing. */
export function stepAnswer(step: AskQuestion, picked: string[], typed: string): string | null {
  const free = typed.trim();
  if (free) return free;
  const chosen = step.options.map((o) => o.label).filter((label) => picked.includes(label));
  return chosen.length ? chosen.join(", ") : null;
}

/** What tapping an option does to what is picked: one at a time, or a toggle when several may be picked. */
export function togglePick(step: AskQuestion, picked: string[], label: string): string[] {
  if (!step.multiSelect) return [label];
  return picked.includes(label) ? picked.filter((p) => p !== label) : [...picked, label];
}

/** The answer a card sends: one `value`, or `answers` keyed by question for a card of several. */
export function cardAnswer(request: AskRequest, values: Record<string, string | null>): { action: "answer"; value?: string; answers?: Record<string, string> } {
  const steps = questionSteps(request);
  if (steps.length === 1) return { action: "answer", value: values[steps[0].id] ?? "" };
  const answers: Record<string, string> = {};
  for (const step of steps) {
    const value = values[step.id];
    if (value) answers[step.id] = value;
  }
  return { action: "answer", answers };
}

/** The card's title and its line under it. */
export const questionHeading = (bot?: string) => (bot?.trim() || "Your bot") + " has a question";

/** "Deploy · 3 min ago": the topic and when it was asked. */
export function questionCaption(request: AskRequest, now = Date.now()): string {
  return [request.topic, request.time ? ago(request.time, now) : undefined].filter(Boolean).join(" · ");
}

/** "Question 2 of 3". */
export const stepLabel = (index: number, count: number) => "Question " + (index + 1) + " of " + count;

/** The main button of a step: Next, or "Send to Glory" on the last. */
export const sendLabel = (bot?: string) => "Send to " + (bot?.trim() || "your bot");

export function ago(time: number, now = Date.now()): string {
  const minutes = Math.floor((now - time) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + " min ago";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + " h ago";
  return Math.floor(hours / 24) + " d ago";
}

/** Whether a card has background to fold under Show context. */
export const hasContext = (request: AskRequest) => !!(request.context?.length || request.links?.length);

// --- Approvals ---------------------------------------------------------------------------------

/** "Glory wants to run a command", or the older words when the computer didn't say what it is. */
export function approvalHeading(request: AskRequest, bot?: string, danger = false): string {
  const name = bot?.trim() || "Your bot";
  if (request.action && !request.dispatch && !request.credentialGrant && !request.artifactGrant && !request.recipientGrant && !request.otpGrant) return name + " wants to " + request.action;
  return name + (danger ? " wants to do something risky" : " needs approval");
}

/** The tone of a risk's badge. */
export const riskTone = (risk: Risk): "positive" | "warning" | "negative" => (risk === "low" ? "positive" : risk === "medium" ? "warning" : "negative");
export const riskLabel = (risk: Risk) => (risk === "low" ? "Low risk" : risk === "medium" ? "Medium risk" : "High risk");

/** The card's badges, in order: risk, the tool, the computer. */
export function approvalBadges(request: AskRequest): { label: string; tone: "positive" | "warning" | "negative" | "neutral" | "accent" }[] {
  const host = request.host ?? request.hostName;
  return [
    ...(request.risk ? [{ label: riskLabel(request.risk), tone: riskTone(request.risk) }] : []),
    ...(request.toolName ? [{ label: request.toolName, tone: "neutral" as const }] : []),
    ...(host ? [{ label: host, tone: "accent" as const }] : []),
  ];
}

/** The details table: only the rows the request has. */
export function approvalRows(request: AskRequest): [string, string][] {
  const rows: [string, string | undefined][] = [
    ["Directory", request.cwd],
    ["What changes", request.changes],
    ["Why", request.reason],
    ["Undo", request.undo],
  ];
  return rows.filter((row): row is [string, string] => !!row[1]);
}

/** "Expires in 4 min", when the request ends on its own. */
export function expiryCaption(expiresAt: number | undefined, now = Date.now()): string | undefined {
  if (!expiresAt) return undefined;
  const minutes = Math.ceil((expiresAt - now) / 60000);
  if (minutes <= 0) return "Expired";
  return minutes < 60 ? "Expires in " + minutes + " min" : "Expires in " + Math.ceil(minutes / 60) + " h";
}

/** The Always allow checkbox's words for a plain approval ("Always allow this exact command in this chat"). */
export function rememberCheckLabel(remember: string): string {
  return /^allow\b/i.test(remember) ? remember : "Always allow " + remember + " in this chat";
}

/** Whether the card shows the Always allow checkbox in place of a separate button. */
export const rememberAsCheck = (request: AskRequest) =>
  !!request.remember && !request.dispatch && !request.artifactGrant && !request.credentialGrant && !request.recipientGrant && !request.otpGrant;
