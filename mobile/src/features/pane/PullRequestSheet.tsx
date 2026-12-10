// A github.com pull request, read only: a header (state, title, author, branches, totals) and four
// tabs, Summary, Timeline, Code and Checks, in one recycling list so a long diff scrolls smoothly.
// The layout follows T3 Code's pull request view (apps/web/src/components/pullRequest/
// PullRequestDetailLayout.tsx, apps/mobile/src/features/pull-requests/PullRequestRouteScreen.tsx;
// MIT, see THIRD-PARTY-NOTICES.txt). The words, icons and tones are desktop/src/shared/pullRequest.ts.
import { LegendList } from "@legendapp/list/react-native";
import { ChevronLeft, ChevronRight, ExternalLink, FileText, GitCommitHorizontal, MessageSquare, Tag } from "lucide-react-native";
import { memo, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { Calls, PullRequestDetail } from "@/link/types";
import { api } from "@/state/link";
import { useCapability } from "@/state/hooks";
import { Group, Markdown, Row, Segmented, Sheet, T, Tap, radius, slopFor, space, tint, useTheme } from "@/ui";
import { codePalette, highlightCode } from "@/ui/highlight";
import { openLink } from "@/ui/LinkHold";
import { patchRows } from "../../../link-host/pr-review.mjs";
import {
  CHECKS_LOOK, REVIEW_LOOK, ago, branchWords, checkDuration, checkLook, checksStateOf, conflictOf, diffLines, diffStatOf, filesWords, languageOf,
  mergeLook, pullRequestUrlOf, reviewDecisionOf, reviewEventLook, stateLookOf, timelineOf, updatedWords,
  type DiffLine, type Look, type PullRequestCheck, type TimelineItem,
} from "./pullRequest";
import { DiffStat, LookIcon, toneColor } from "./pullRequestLook";

type Tab = "summary" | "timeline" | "code" | "checks";
type ChangedFile = PullRequestDetail["files"][number];
type Item =
  | { type: "summary"; key: string }
  | { type: "event"; key: string; event: TimelineItem }
  | { type: "file"; key: string; file: ChangedFile }
  | { type: "back"; key: string; file: ChangedFile }
  | { type: "line"; key: string; line: DiffLine }
  | { type: "check"; key: string; check: PullRequestCheck }
  | { type: "note"; key: string; text: string };

const UPDATE = "Update the app on your computer to see this.";

/** The state as a small pill: icon and word in the state's tone. */
function LookPill({ look }: { look: Look }) {
  const { colors } = useTheme();
  const color = toneColor(colors, look.tone);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 24, paddingHorizontal: space.sm, borderRadius: radius.pill, backgroundColor: tint(color, 0.14) }}>
      <LookIcon look={look} size={14} hidden />
      <T variant="caption" weight="600" style={{ color }}>{look.label}</T>
    </View>
  );
}

function Header({ pr, tab, setTab }: { pr: PullRequestDetail; tab: Tab; setTab: (tab: Tab) => void }) {
  const { colors } = useTheme();
  const stat = diffStatOf(pr);
  const conflict = conflictOf(pr);
  const repository = pr.repository || pullRequestUrlOf(pr.url)?.repository;
  const updated = updatedWords(pr.updatedAt);
  return (
    <View style={{ gap: space.sm, paddingBottom: space.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
        <LookPill look={stateLookOf(pr)} />
        {conflict && <LookPill look={conflict} />}
        <T variant="footnote" color="muted" numberOfLines={1} style={{ flex: 1, minWidth: 80 }}>{repository} #{pr.number}</T>
        <Tap onPress={() => openLink(pr.url)} accessibilityRole="link" accessibilityLabel="Open on GitHub" hitSlop={slopFor(28)} style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 28 }}>
          <T variant="footnote" color="accentText">GitHub</T>
          <ExternalLink size={13} color={colors.accentText} />
        </Tap>
      </View>
      <T variant="title3" selectable>{pr.title}</T>
      <T variant="footnote" color="muted" numberOfLines={1}>
        {[pr.author && "@" + pr.author, updated].filter(Boolean).join(" · ")}
      </T>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
        <T variant="mono" color="muted" numberOfLines={1} style={{ flex: 1, fontSize: 12 }} accessibilityLabel={pr.base && pr.head ? pr.base + " receives changes from " + pr.head : undefined}>{branchWords(pr)}</T>
        <T variant="caption" color="muted">{filesWords(stat.files)}</T>
        <DiffStat additions={stat.additions} deletions={stat.deletions} />
      </View>
      <Segmented<Tab>
        value={tab}
        onChange={setTab}
        options={[
          { value: "summary", label: "Summary" },
          { value: "timeline", label: "Timeline" },
          { value: "code", label: "Code · " + stat.files },
          { value: "checks", label: "Checks · " + pr.checks.length },
        ]}
      />
    </View>
  );
}

function SummaryItem({ pr, more, openChecks }: { pr: PullRequestDetail; more: boolean; openChecks: () => void }) {
  const { colors } = useTheme();
  const merge = mergeLook(pr);
  const checksState = checksStateOf(pr.checks);
  const decision = reviewDecisionOf(pr.review);
  const rows: { look: Look; onPress?: () => void }[] = [
    ...(merge ? [{ look: merge }] : []),
    ...(checksState ? [{ look: CHECKS_LOOK[checksState], onPress: openChecks }] : []),
    ...(decision ? [{ look: REVIEW_LOOK[decision] }] : []),
  ];
  return (
    <View style={{ gap: space.lg, paddingBottom: space.lg }}>
      <Markdown text={pr.body || "No description."} color={pr.body ? undefined : colors.muted} />
      {rows.length > 0 && (
        <Group>
          {rows.map(({ look, onPress }) => <Row key={look.label} title={look.label} leading={<LookIcon look={look} size={18} hidden />} onPress={onPress} chevron={!!onPress} />)}
        </Group>
      )}
      {!more && <T variant="footnote" color="muted">{UPDATE}</T>}
      {!!pr.labels?.length && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs, alignItems: "center" }} accessibilityLabel={"Labels: " + pr.labels.map((label) => label.name).join(", ")}>
          <Tag size={14} color={colors.muted} />
          {pr.labels.map((label) => (
            <View key={label.name} style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 24, paddingHorizontal: space.sm, borderRadius: radius.pill, backgroundColor: colors.sunken }}>
              {!!label.color && <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: "#" + label.color }} />}
              <T variant="caption" color="ink2">{label.name}</T>
            </View>
          ))}
        </View>
      )}
      {!!pr.reviewers?.length && <T variant="footnote" color="muted">Review asked of {pr.reviewers.join(", ")}</T>}
    </View>
  );
}

function EventItem({ event }: { event: TimelineItem }) {
  const { colors } = useTheme();
  const when = ago(event.at);
  const who = event.author ?? "Someone";
  const [Icon, color, line] =
    event.kind === "description" ? [FileText, colors.muted, who + " opened this"]
    : event.kind === "comment" ? [MessageSquare, colors.muted, who + " commented"]
    : event.kind === "commit" ? [GitCommitHorizontal, colors.muted, who + " pushed a commit"]
    : [null, "", who + " " + reviewEventLook(event.state).label];
  return (
    <View style={{ flexDirection: "row", gap: space.md, paddingVertical: space.md, borderTopWidth: 1, borderColor: colors.line }}>
      <View style={{ width: 18, paddingTop: 2 }}>{event.kind === "review" ? <LookIcon look={reviewEventLook(event.state)} size={16} hidden /> : Icon && <Icon size={16} color={color} />}</View>
      <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
        <T variant="footnote" color="muted" numberOfLines={1}>{line}{when ? " · " + when : ""}</T>
        {event.kind === "commit" ? (
          <View style={{ gap: 2 }}>
            <T variant="subhead" selectable>{event.title}</T>
            <T variant="mono" color="faint" style={{ fontSize: 11 }}>{event.sha.slice(0, 7)}</T>
          </View>
        ) : event.body ? (
          <Markdown text={event.body} size="small" />
        ) : event.kind === "description" ? (
          <T variant="subhead" color="muted">No description.</T>
        ) : null}
      </View>
    </View>
  );
}

function FileItem({ file, onPress }: { file: ChangedFile; onPress: () => void }) {
  const { colors } = useTheme();
  const slash = file.path.lastIndexOf("/");
  return (
    <Tap onPress={onPress} sink={1} accessibilityRole="button" accessibilityLabel={file.path + ", " + file.additions + " added, " + file.deletions + " removed"} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 48, borderTopWidth: 1, borderColor: colors.line }}>
      <FileText size={15} color={colors.muted} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T variant="subhead" numberOfLines={1}>{file.path.slice(slash + 1)}</T>
        {slash > 0 && <T variant="caption" color="muted" weight="400" numberOfLines={1} ellipsizeMode="middle">{file.path.slice(0, slash)}</T>}
      </View>
      <DiffStat additions={file.additions} deletions={file.deletions} />
      <ChevronRight size={16} color={colors.faint} />
    </Tap>
  );
}

function BackItem({ file, onBack }: { file: ChangedFile; onBack: () => void }) {
  const { colors } = useTheme();
  return (
    <View style={{ gap: space.xs, paddingBottom: space.sm }}>
      <Tap onPress={onBack} sink={1} accessibilityRole="button" accessibilityLabel="All files" style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 44, alignSelf: "flex-start" }}>
        <ChevronLeft size={18} color={colors.accentText} />
        <T variant="subhead" color="accentText">All files</T>
      </Tap>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <T variant="mono" selectable style={{ flex: 1, fontSize: 12 }}>{file.path}</T>
        <DiffStat additions={file.additions} deletions={file.deletions} />
      </View>
    </View>
  );
}

/** One line of a diff: a colored bar, old and new numbers, and the code with its word marks. */
const LineItem = memo(function LineItem({ line, digits }: { line: DiffLine; digits: number }) {
  const { colors, type } = useTheme();
  const palette = useMemo(() => codePalette(colors), [colors]);
  const added = line.kind === "add";
  const removed = line.kind === "del";
  const tone = added ? colors.success : removed ? colors.danger : undefined;
  const mono = type.mono;
  const small = { fontFamily: mono.fontFamily, fontSize: Math.round(mono.fontSize * 0.85), lineHeight: mono.lineHeight };
  if (line.kind === "hunk" || line.kind === "meta")
    return (
      <View style={{ backgroundColor: line.kind === "hunk" ? colors.sunken : undefined, paddingVertical: 2, paddingHorizontal: space.sm }}>
        <Text style={[small, { color: colors.muted }]} numberOfLines={1}>{line.parts.map((part) => part.text).join("")}</Text>
      </View>
    );
  const gutter = Math.ceil(digits * small.fontSize * 0.62) + 6;
  return (
    <View
      style={{ flexDirection: "row", backgroundColor: tone ? tint(tone, 0.1) : undefined }}
      accessibilityLabel={(added ? "Added line " + line.next : removed ? "Removed line " + line.old : "Line " + line.next) + ": " + line.parts.map((part) => part.text).join("")}
    >
      <View style={{ width: 3, backgroundColor: tone ?? "transparent" }} />
      <Text style={[small, { width: gutter, textAlign: "right", color: colors.faint }]}>{line.old ?? ""}</Text>
      <Text style={[small, { width: gutter, textAlign: "right", color: colors.faint }]}>{line.next ?? ""}</Text>
      <Text style={[small, { width: 14, textAlign: "center", color: tone ?? colors.faint }]}>{added ? "+" : removed ? "−" : ""}</Text>
      <Text selectable style={[mono, { flex: 1, color: colors.ink, paddingRight: space.xs }]}>
        {line.parts.map((part, index) => (
          <Text key={index} style={[palette(part.scope), part.changed && tone ? { backgroundColor: tint(tone, 0.32) } : null]}>{part.text}</Text>
        ))}
      </Text>
    </View>
  );
});

function CheckItem({ check }: { check: PullRequestCheck }) {
  const { colors } = useTheme();
  const look = checkLook(check);
  const duration = checkDuration(check);
  const subtitle = [look.label, duration, check.workflow].filter(Boolean).join(" · ");
  const body = (
    <>
      <LookIcon look={look} size={18} hidden />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T variant="subhead" numberOfLines={2}>{check.name}</T>
        <T variant="caption" weight="400" color="muted" numberOfLines={1}>{subtitle}</T>
      </View>
      {!!check.url && <ExternalLink size={14} color={colors.faint} />}
    </>
  );
  const style = { flexDirection: "row" as const, alignItems: "center" as const, gap: space.md, minHeight: 48, borderTopWidth: 1, borderColor: colors.line };
  return check.url ? (
    <Tap onPress={() => openLink(check.url!)} sink={1} accessibilityRole="link" accessibilityLabel={check.name + ", " + subtitle + ". Open on GitHub"} style={style}>{body}</Tap>
  ) : (
    <View style={style} accessible accessibilityLabel={check.name + ", " + subtitle}>{body}</View>
  );
}

/** One file's patch as diff lines, colored and word-marked once when it arrives. */
function useDiff(url: string, path: string | undefined) {
  const [answer, setAnswer] = useState<ReturnType<Calls["link.pullRequestDiff"]>>();
  useEffect(() => {
    if (!path) return;
    let live = true;
    setAnswer(undefined);
    api["link.pullRequestDiff"]({ url, path }).then((result) => live && setAnswer(result), () => live && setAnswer({ available: false, reason: "Couldn't load the diff." }));
    return () => {
      live = false;
    };
  }, [url, path]);
  const text = answer?.available ? answer.text : undefined;
  const language = path ? languageOf(path) : undefined;
  const lines = useMemo(() => (text === undefined ? undefined : diffLines(patchRows(text), language ? (code) => highlightCode(code, language) : undefined)), [text, language]);
  return { lines, reason: answer && !answer.available ? answer.reason : undefined };
}

function Review({ pr }: { pr: PullRequestDetail }) {
  const more = useCapability("pr-panel-v2") || pr.timeline !== undefined || pr.mergeable !== undefined;
  const [tab, setTab] = useState<Tab>("summary");
  const [path, setPath] = useState<string>();
  const { lines, reason } = useDiff(pr.url, tab === "code" ? path : undefined);
  const digits = useMemo(() => String(Math.max(1, ...(lines ?? []).map((line) => Math.max(line.old ?? 0, line.next ?? 0)))).length, [lines]);
  const items = useMemo<Item[]>(() => {
    if (tab === "summary") return [{ type: "summary", key: "summary" }];
    if (tab === "timeline") {
      const events: Item[] = timelineOf(pr).map((event, index) => ({ type: "event", key: "e" + index, event }));
      if (pr.timelineNote) events.push({ type: "note", key: "timeline-note", text: pr.timelineNote });
      else if (!more) events.push({ type: "note", key: "timeline-note", text: UPDATE });
      return events;
    }
    if (tab === "checks") return pr.checks.length ? pr.checks.map((check, index) => ({ type: "check", key: "c" + index, check })) : [{ type: "note", key: "no-checks", text: "No checks." }];
    const file = path ? pr.files.find((item) => item.path === path) : undefined;
    if (!file) return pr.files.length ? pr.files.map((item) => ({ type: "file", key: "f" + item.path, file: item })) : [{ type: "note", key: "no-files", text: "No changed files." }];
    const head: Item = { type: "back", key: "back", file };
    if (!lines) return [head, { type: "note", key: "diff-note", text: reason ?? "Loading the diff…" }];
    if (!lines.length) return [head, { type: "note", key: "diff-note", text: "No text changes." }];
    return [head, ...lines.map((line): Item => ({ type: "line", key: "l" + line.key, line }))];
  }, [tab, path, pr, lines, reason, more]);
  const openChecks = () => setTab("checks");
  const pick = (next: Tab) => {
    setTab(next);
    if (next !== "code") setPath(undefined);
  };
  return (
    <LegendList<Item>
      key={tab + (path ?? "")}
      data={items}
      keyExtractor={(item) => item.key}
      getItemType={(item) => item.type}
      recycleItems
      estimatedItemSize={tab === "code" && path ? 20 : 56}
      drawDistance={600}
      ListHeaderComponent={<Header pr={pr} tab={tab} setTab={pick} />}
      showsVerticalScrollIndicator
      style={{ flex: 1 }}
      renderItem={({ item }) => {
        switch (item.type) {
          case "summary": return <SummaryItem pr={pr} more={more} openChecks={openChecks} />;
          case "event": return <EventItem event={item.event} />;
          case "file": return <FileItem file={item.file} onPress={() => setPath(item.file.path)} />;
          case "back": return <BackItem file={item.file} onBack={() => setPath(undefined)} />;
          case "line": return <LineItem line={item.line} digits={digits} />;
          case "check": return <CheckItem check={item.check} />;
          case "note": return <T variant="footnote" color="muted" style={{ paddingVertical: space.md }}>{item.text}</T>;
        }
      }}
    />
  );
}

export function PullRequestSheet({ url }: { url: string }) {
  const [answer, setAnswer] = useState<ReturnType<Calls["link.pullRequest"]>>();
  useEffect(() => {
    let live = true;
    api["link.pullRequest"]({ url }).then((result) => live && setAnswer(result), () => live && setAnswer({ available: false, reason: "Couldn't load the pull request." }));
    return () => {
      live = false;
    };
  }, [url]);
  return (
    <Sheet title="Pull request" scroll={false} contentStyle={{ gap: 0 }}>
      {answer?.available ? (
        <Review key={answer.pull.url} pr={answer.pull} />
      ) : answer ? (
        <View style={{ gap: space.md }}>
          <T color="muted">{answer.reason}</T>
          <Row title="Open on GitHub" trailing={<ExternalLink size={16} />} onPress={() => openLink(url)} />
        </View>
      ) : (
        <T color="muted">Loading the pull request…</T>
      )}
    </Sheet>
  );
}
