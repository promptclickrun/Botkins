// The optional words an approval card shows beside its command: how risky it is, the tool, where it
// runs (folder, computer), why the bot wants it and how to undo it. A harness fills what it knows;
// the card shows only what is there (desktop/src/RequestPanel.tsx, mobile request/approval.ts).

const RISKS = new Set(["low", "medium", "high"]);
const str = (value, max = 500) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);

/** What a kind of request does, for the card's heading ("Glory wants to run a command"). */
export function actionOf(request) {
  switch (request?.kind) {
    case "shell":
      return "run a command";
    case "write":
      return "change a file";
    case "read":
      return "read a file";
    case "url":
      return "open a web page";
    case "mcp":
    case "custom-tool":
      return request.toolName ? "use " + String(request.toolName).slice(0, 80) : undefined;
    default:
      return undefined;
  }
}

/** The rich fields of a permission request, cleaned, for the card's view. */
export function approvalFields(request) {
  const risk = RISKS.has(request?.risk) ? request.risk : undefined;
  const toolName = str(request?.toolName, 120);
  const cwd = str(request?.cwd, 1000);
  const host = str(request?.host, 120);
  const reason = str(request?.reason, 1000);
  const undo = str(request?.undo, 1000);
  const changes = str(request?.changes, 1000);
  const expiresAt = Number.isFinite(request?.expiresAt) ? request.expiresAt : undefined;
  const action = str(request?.action, 120) ?? actionOf(request);
  return {
    ...(action && { action }),
    ...(risk && { risk }),
    ...(toolName && { toolName }),
    ...(cwd && { cwd }),
    ...(host && { host }),
    ...(reason && { reason }),
    ...(undo && { undo }),
    ...(changes && { changes }),
    ...(expiresAt && { expiresAt }),
  };
}

const DANGER = /\brm\s+(-\w*r\w*f|-\w*f\w*r|--recursive\s+--force|--force\s+--recursive)\b|\bdrop\s+(table|database|schema)\b|\btruncate\s+table\b|\bpush\b[^\n]*(\s-f\b|--force)|\bforce[- ]push|\bdelete\b|\bmkfs\b|\bdd\s+if=|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-\w*f/i;

/**
 * A risk from what a harness already knows about a request: a read is low, a command that looks
 * destructive or a step out of the sandbox is high, anything else that changes things is medium.
 */
export function riskOf({ kind, readOnly, sandboxEscape, preview } = {}) {
  if (sandboxEscape || (typeof preview === "string" && DANGER.test(preview))) return "high";
  if (readOnly || kind === "read" || kind === "url") return "low";
  return "medium";
}
