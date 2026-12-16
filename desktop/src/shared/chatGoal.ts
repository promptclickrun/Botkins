import { pullRequestUrlOf } from "./pullRequest";

export type ChatGoalDraft = { title: string; description: string; links: string[] };
export type ChatGoal = ChatGoalDraft & {
  id: string;
  revision: string;
  status: "active" | "paused" | "complete";
  reason?: string;
};
export type GoalAgent = { botId: string; model?: { model: string; provider?: string; source?: string; reasoningEffort?: string } };
export type ChatGoalChange = (({ action: "start" | "edit"; agent?: GoalAgent } & ChatGoalDraft) | { action: "pause" | "resume" | "stop" }) & { expected?: string };

export function goalLinkUrl(value: string): string | null {
  const raw = value.trim();
  if (!/^https?:\/\//i.test(raw) || /\s/.test(raw)) return null;
  try {
    const url = new URL(raw);
    return url.hostname && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function goalLinkLabel(value: string): string {
  const link = goalLinkUrl(value);
  if (!link) return value;
  const pr = pullRequestUrlOf(link);
  if (pr) return `PR #${pr.number}`;
  const url = new URL(link);
  const parts = url.pathname.split("/").filter(Boolean);
  if (url.hostname === "github.com" && parts.length >= 2) {
    if (parts[2] === "issues" && /^\d+$/.test(parts[3])) return `Issue #${parts[3]}`;
    if (parts.length === 2) return parts.join("/");
  }
  return url.host;
}
