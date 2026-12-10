// A chat's pull requests: the github.com pull requests named in its messages, newest first. They
// are a segment of the rail over the message box (ContextRail.tsx), registered here when this file
// is loaded: one pull request opens at a tap; several open a sheet that lists them, each one
// compact row (state, number, title, checks, review, +/−; then repository, branches and time), and
// a tap on a row opens the full view. Self-contained, with its own reads.
// Rows follow T3 Code's linked pull request rows (apps/mobile/src/features/threads/
// LinkedPullRequestList.tsx, apps/web/src/components/pullRequest/PullRequestListRow.tsx; MIT, see
// THIRD-PARTY-NOTICES.txt).
import { type Href, router } from "expo-router";
import { GitPullRequestArrow } from "lucide-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import type { Calls, Message, PullRequestDetail } from "@/link/types";
import { api } from "@/state/link";
import { usePart } from "@/state/hooks";
import { useApp } from "@/state/store";
import { EmptyState, Group, Sheet, T, Tap, space, useTheme } from "@/ui";
import { latestTurnTexts, pullRequestLinksIn, pullRequestUrlOf, rowOf } from "../pane/pullRequest";
import { DiffStat, LookIcon } from "../pane/pullRequestLook";
import { pullsRailSegment } from "../../../../desktop/src/shared/contextRail";
import { registerRailSegment } from "./ContextRail";

/** How many pull requests a chat's card reads: the newest few named. */
const CARD_LIMIT = 3;
/** How far back in the chat's loaded messages it looks. */
const MESSAGES_READ = 200;

type Answer = ReturnType<Calls["link.pullRequest"]>;
export type CardRow = { url: string; number: number; repository: string; pull?: PullRequestDetail };

/** The pane's sheet on one pull request, or on the chat's list of them. Typed routes are made when Metro starts; these are cast until then. */
const pullSheet = (chatId: string, pull: string) => ({ pathname: "/chat/pane", params: { chatId, pull } }) as unknown as Href;
const pullsSheet = (chatId: string) => ({ pathname: "/chat/pane", params: { chatId, pulls: "1" } }) as unknown as Href;

/** Whether this person, on this computer, can open pull requests in the app. */
function useCanShowPulls() {
  const meta = usePart("meta");
  return meta?.you?.kind !== "member" && !!meta?.capabilities.includes("pr-panel-v1");
}

/**
 * The pull requests a chat's latest turn names (the person's newest message and what followed).
 * Nothing is read from the computer for this. An earlier turn's pull request is not in the rail:
 * the rail holds only what is happening, or happened, this turn.
 */
function useChatPullRequestLinks(messages: readonly Message[] | undefined): string[] {
  const texts = useMemo(() => latestTurnTexts((messages ?? []).slice(-MESSAGES_READ)), [messages]);
  return useMemo(() => pullRequestLinksIn(texts, CARD_LIMIT), [texts]);
}

// The rail's segment: a pull request icon, with the count past one.
registerRailSegment("pulls", (chatId) => {
  const allowed = useCanShowPulls();
  const messages = useApp((state) => state.chats[chatId]?.messages);
  const urls = useChatPullRequestLinks(allowed ? messages : undefined);
  const words = pullsRailSegment(urls.length);
  if (!words) return null;
  return { ...words, Icon: GitPullRequestArrow, testID: "rail-pulls", onPress: () => router.push(urls.length === 1 ? pullSheet(chatId, urls[0]!) : pullsSheet(chatId)) };
});

/**
 * The pull requests a chat names and what the computer says about each. Reads go through
 * `link.pullRequest` (cached and shared on the computer) only while `enabled`, once per link. A
 * link the computer can't read (no gh, no access) is left out.
 */
export function useChatPullRequests(messages: readonly Message[] | undefined, enabled: boolean): CardRow[] {
  const urls = useChatPullRequestLinks(messages);
  const key = urls.join(" ");
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  // Each link is asked for once while this is on screen; an answer that comes after it closed is dropped.
  const asked = useRef(new Set<string>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!enabled || !key) return;
    for (const url of key.split(" ")) {
      if (asked.current.has(url)) continue;
      asked.current.add(url);
      api["link.pullRequest"]({ url }).then(
        (answer) => alive.current && setAnswers((now) => ({ ...now, [url]: answer })),
        () => alive.current && setAnswers((now) => ({ ...now, [url]: { available: false, reason: "" } })),
      );
    }
  }, [enabled, key]);
  return urls.flatMap((url) => {
    const answer = answers[url];
    const target = pullRequestUrlOf(url)!;
    if (answer && !answer.available) return [];
    return [{ url, number: target.number, repository: target.repository, ...(answer?.available && { pull: answer.pull }) }];
  });
}

function PullRow({ row, chatId, last }: { row: CardRow; chatId: string; last: boolean }) {
  const { colors } = useTheme();
  // The list gives its place to the pull request: closing that goes back to the chat.
  const open = () => router.replace(pullSheet(chatId, row.url));
  const look = row.pull ? rowOf(row.pull) : null;
  return (
    <Tap
      onPress={open}
      sink={0.98}
      accessibilityRole="button"
      accessibilityLabel={look?.spoken ?? "Pull request " + row.number + ", loading"}
      accessibilityHint="Opens the pull request"
      style={{ flexDirection: "row", gap: space.sm, minHeight: 48, paddingHorizontal: space.md, paddingVertical: space.sm, borderBottomWidth: last ? 0 : 1, borderColor: colors.line }}
    >
      <View style={{ width: 18, paddingTop: 2 }}>
        {look ? <LookIcon look={look.state} size={16} hidden /> : <GitPullRequestArrow size={16} color={colors.faint} />}
        {look?.conflict && (
          <View style={{ position: "absolute", left: 9, top: 11, backgroundColor: colors.surface, borderRadius: 7 }}>
            <LookIcon look={look.conflict} size={11} hidden />
          </View>
        )}
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <T variant="caption" weight="400" color="muted" style={{ fontVariant: ["tabular-nums"] }}>#{row.number}</T>
          <T variant="subhead" weight="500" numberOfLines={1} style={{ flex: 1 }} color={look ? "ink" : "muted"}>{row.pull?.title ?? "Loading…"}</T>
          {look?.checks && <LookIcon look={look.checks} size={13} hidden />}
          {look?.review && <LookIcon look={look.review} size={13} hidden />}
          {look && look.stat.additions + look.stat.deletions > 0 && <DiffStat additions={look.stat.additions} deletions={look.stat.deletions} />}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <T variant="caption" weight="400" color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>{row.repository}</T>
          {!!look?.branches && <T variant="caption" weight="400" color="faint" numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 2, fontVariant: ["tabular-nums"] }}>{look.branches}</T>}
          <View style={{ flex: 1 }} />
          {!!look?.updated && <T variant="caption" weight="400" color="faint">{look.updated}</T>}
        </View>
      </View>
    </Tap>
  );
}

/** The sheet that lists a chat's pull requests: the rail's segment opens it when the chat names several. */
export function ChatPullRequestsSheet({ chatId }: { chatId: string }) {
  const allowed = useCanShowPulls();
  const messages = useApp((state) => state.chats[chatId]?.messages);
  const rows = useChatPullRequests(allowed ? messages : undefined, allowed);
  return (
    <Sheet title="Pull requests">
      {rows.length > 0 ? (
        <Group>
          {rows.map((row, index) => <PullRow key={row.url} row={row} chatId={chatId} last={index === rows.length - 1} />)}
        </Group>
      ) : (
        <EmptyState title="No pull requests to show" text="This computer couldn't read the pull requests this chat names. Check that the GitHub CLI is signed in on it." />
      )}
    </Sheet>
  );
}
