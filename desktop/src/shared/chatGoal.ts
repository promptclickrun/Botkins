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

export function goalLink(value: string): { href: string | null; label: string; kind: "pr" | "issue" | "repo" | "web" } {
  const href = goalLinkUrl(value);
  if (!href) return { href, label: "Invalid link", kind: "web" };
  const pr = pullRequestUrlOf(href);
  if (pr) return { href, label: `PR #${pr.number}`, kind: "pr" };
  const url = new URL(href);
  const parts = url.pathname.split("/").filter(Boolean);
  if (url.hostname === "github.com" && parts.length >= 2) {
    if (parts[2] === "issues" && /^\d+$/.test(parts[3])) return { href, label: `Issue #${parts[3]}`, kind: "issue" };
    if (parts.length === 2) return { href, label: parts.join("/"), kind: "repo" };
  }
  return { href, label: url.host, kind: "web" };
}
