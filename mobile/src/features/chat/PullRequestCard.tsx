// A chat's pull requests: the github.com pull requests named in its messages, newest first. They
// appear in a pill at the left edge above the message box. One pull request opens at a tap;
// several open a sheet with one compact row each (state, number, title, checks, review, +/−;
// then repository, branches and time), and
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
import { Chip, EmptyState, Group, Sheet, T, Tap, space, useTheme } from "@/ui";
import { chatPullRequests, pullRequestPill, pullRequestUrlOf, rowOf } from "../pane/pullRequest";
import { DiffStat, LookIcon } from "../pane/pullRequestLook";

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

export function usePullRequestPill(chatId: string, messages: readonly Message[] | undefined) {
  const urls = useMemo(() => chatPullRequests(messages), [messages]);
  const words = pullRequestPill(urls.length);
  if (!words) return null;
  return (
    <Chip icon={GitPullRequestArrow} label={words.label} accessibilityLabel={words.spoken} accessibilityHint={words.hint}
      onPress={() => router.push(urls.length === 1 ? pullSheet(chatId, urls[0]!) : pullsSheet(chatId))} />
  );
}

/**
 * The pull requests a chat names and what the computer says about each. Reads go through
 * `link.pullRequest` (cached and shared on the computer) only while `enabled`, once per link. A
 * link the computer can't read (no gh, no access) is left out.
 */
export function useChatPullRequests(messages: readonly Message[] | undefined, enabled: boolean): CardRow[] {
  const urls = useMemo(() => chatPullRequests(messages), [messages]);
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

function PullRow({ row, chatId, last, select }: { row: CardRow; chatId: string; last: boolean; select?: (url: string) => void }) {
  const { colors } = useTheme();
  // The list gives its place to the pull request: closing that goes back to the chat.
  const open = () => select ? select(row.url) : router.replace(pullSheet(chatId, row.url));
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

/** The PR pill opens the list when the chat names several pull requests. */
export function ChatPullRequestsSheet({ chatId, select }: { chatId: string; select?: (url: string) => void }) {
  const allowed = useCanShowPulls();
  const messages = useApp((state) => state.chats[chatId]?.messages);
  const rows = useChatPullRequests(allowed ? messages : undefined, allowed);
  return (
    <Sheet title="Pull requests">
      {rows.length > 0 ? (
        <Group>
          {rows.map((row, index) => <PullRow key={row.url} row={row} chatId={chatId} last={index === rows.length - 1} select={select} />)}
        </Group>
      ) : (
        <EmptyState title="No pull requests to show" text="This computer couldn't read the pull requests this chat names. Check that the GitHub CLI is signed in on it." />
      )}
    </Sheet>
  );
}
