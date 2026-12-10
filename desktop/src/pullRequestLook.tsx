// The shared pull request looks (icon name, tone, words) drawn with this app's lucide icons and
// theme colors. The logic is src/shared/pullRequest.ts.
import {
  CircleCheck, CircleDashed, CircleDot, CircleSlash, CircleX, FileText, GitBranch, GitCommitHorizontal, GitMerge, GitPullRequestArrow,
  GitPullRequestClosed, GitPullRequestDraft, LoaderCircle, type LucideIcon, MessageSquare, OctagonX, ShieldAlert, TriangleAlert, UserCheck,
  UserRound, UserRoundX,
} from "lucide-react";
import { countWords, type IconName, type Look } from "./shared/pullRequest";

export const ICONS: Record<IconName, LucideIcon> = {
  GitPullRequestArrow, GitPullRequestDraft, GitPullRequestClosed, GitMerge, TriangleAlert, CircleCheck, CircleX, CircleDot, LoaderCircle,
  OctagonX, CircleSlash, CircleDashed, UserCheck, UserRoundX, UserRound, MessageSquare, GitCommitHorizontal, GitBranch, ShieldAlert, FileText,
};

/** A look's icon in its tone, with its words for a screen reader and as a tooltip unless `hidden`. */
export function LookIcon({ look, size = 16, hidden, className = "" }: { look: Look; size?: number; hidden?: boolean; className?: string }) {
  const Icon = ICONS[look.icon];
  return (
    <span className={"pr-icon tone-" + look.tone + " " + className} title={hidden ? undefined : look.label} role={hidden ? undefined : "img"} aria-label={hidden ? undefined : look.label} aria-hidden={hidden || undefined}>
      <Icon size={size} strokeWidth={2.2} aria-hidden />
    </span>
  );
}

/** The look as a small pill: icon and word in the look's tone. */
export function LookPill({ look }: { look: Look }) {
  return (
    <span className={"pr-pill tone-" + look.tone}>
      <LookIcon look={look} size={14} hidden />
      {look.label}
    </span>
  );
}

/** "+12 −3" in the success and danger colors. */
export function DiffStat({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="pr-counts" aria-label={additions + " added, " + deletions + " removed"}>
      <b>+{countWords(additions)}</b> <b>−{countWords(deletions)}</b>
    </span>
  );
}
