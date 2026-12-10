// The shared pull request looks (icon name, tone, words) drawn with the phone's own icons and
// theme colors. The logic is desktop/src/shared/pullRequest.ts.
import {
  CircleCheck, CircleDashed, CircleDot, CircleSlash, CircleX, FileText, GitBranch, GitCommitHorizontal, GitMerge, GitPullRequestArrow,
  GitPullRequestClosed, GitPullRequestDraft, LoaderCircle, type LucideIcon, MessageSquare, OctagonX, ShieldAlert, TriangleAlert, UserCheck,
  UserRound, UserRoundX,
} from "lucide-react-native";
import { View } from "react-native";
import { type Colors, T, space, useTheme } from "@/ui";
import { countWords, type IconName, type Look, type Tone } from "./pullRequest";

export const ICONS: Record<IconName, LucideIcon> = {
  GitPullRequestArrow, GitPullRequestDraft, GitPullRequestClosed, GitMerge, TriangleAlert, CircleCheck, CircleX, CircleDot, LoaderCircle,
  OctagonX, CircleSlash, CircleDashed, UserCheck, UserRoundX, UserRound, MessageSquare, GitCommitHorizontal, GitBranch, ShieldAlert, FileText,
};

export function toneColor(colors: Colors, tone: Tone): string {
  return tone === "muted" ? colors.muted : colors[tone];
}

/** A look's icon in its tone. Labelled for a screen reader unless `hidden`. */
export function LookIcon({ look, size = 16, hidden }: { look: Look; size?: number; hidden?: boolean }) {
  const { colors } = useTheme();
  const Icon = ICONS[look.icon];
  return (
    <View accessible={!hidden} accessibilityRole={hidden ? undefined : "image"} accessibilityLabel={hidden ? undefined : look.label} importantForAccessibility={hidden ? "no-hide-descendants" : "yes"}>
      <Icon size={size} color={toneColor(colors, look.tone)} strokeWidth={2.2} />
    </View>
  );
}

/** "+12 −3", in the success and danger colors, in tabular figures. */
export function DiffStat({ additions, deletions, variant = "caption" }: { additions: number; deletions: number; variant?: "caption" | "footnote" }) {
  return (
    <View style={{ flexDirection: "row", gap: space.xs }} accessibilityLabel={additions + " added, " + deletions + " removed"}>
      <T variant={variant} color="success" style={{ fontVariant: ["tabular-nums"] }}>+{countWords(additions)}</T>
      <T variant={variant} color="danger" style={{ fontVariant: ["tabular-nums"] }}>−{countWords(deletions)}</T>
    </View>
  );
}
