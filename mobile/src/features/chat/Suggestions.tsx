// The list (SuggestionList) is adapted from T3 Code (MIT): ComposerCommandPopover.tsx. See THIRD-PARTY-NOTICES.txt.
// The composer's pickers, as on the desktop: "/" for commands and skills, "#" for records
// (projects, wiki pages, files and artifacts) and then the chat's pull requests, "@" for bots (a
// group chat's members and "everyone", or a one-bot chat's teammates) and then the records too, so
// either key finds everything. The trigger is the word that ends at the caret (compose.ts).
import { BookOpen, CheckSquare, Cpu, FileText, FolderKanban, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, Layers, Shrink, Sparkles, SquareSlash, User, Users, Wrench } from "lucide-react-native";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { ScrollView, Touchable } from "react-native-gesture-handler";
import type { Bot, Capability, CommandOption, Mentionables, PullRequest } from "@/link/types";
import { type DraftMention, matchCommandOptions } from "./compose";
import type { RailRef } from "./rail";
import { api } from "@/state/link";
import { BotAvatar, Glass, haptic, space, T, tint, useTheme } from "@/ui";

export { type DraftMention, findTrigger, MAX_MENTIONS, mentionKey, type Sigil, type Trigger } from "./compose";

export type Option = {
  key: string;
  group: string;
  title: string;
  subtitle?: string;
  leading: ReactNode;
  /** A person, bot or pull request behind an inline label. */
  ref?: RailRef;
  externalName?: string;
  /** A record sent as a mention that the computer turns into context. */
  mention?: DraftMention;
  /** The slash command, skill, tool, or subcommand path to insert inline as a highlighted tag (without leading "/"). */
  slashCommand?: string;
  /** The chosen capability (remembered locally so inline highlighting & nested subcommands work right away). */
  capability?: Capability;
  /** A local command that does something instead of inserting text. */
  action?: "model" | "compact";
  /** A subcommand of a skill or command ("/skill sub"). */
  option?: CommandOption;
};

const LIMIT = 40;
const has = (query: string, ...texts: (string | undefined)[]) => !query || texts.some((text) => text?.toLowerCase().includes(query));
function ranked<T>(list: T[], name: (item: T) => string, query: string): T[] {
  return list
    .map((item, index) => ({ item, index, rank: query && name(item).toLowerCase().startsWith(query) ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, LIMIT)
    .map((entry) => entry.item);
}

// --- "/" -------------------------------------------------------------------------------------

/** The chat's commands and skills, asked for the first time "/" is typed in this chat. */
export function useCatalog(active: boolean, botId: string | undefined, chatId: string) {
  const [items, setItems] = useState<Capability[]>();
  const [error, setError] = useState("");
  const asking = useRef(false);
  useEffect(() => {
    if (!active || !botId || items || asking.current) return;
    asking.current = true;
    setError("");
    api
      .catalog(botId, chatId)
      .then((catalog) => setItems(catalog.choices))
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Couldn't load commands."))
      .finally(() => (asking.current = false));
  }, [active, botId, chatId, items]);
  return { items, error, loading: active && !items && !error };
}

export function slashOptions(query: string, items: Capability[] | undefined, iconColor: string, atStart = true): Option[] {
  const q = query.toLowerCase();
  const local: Option[] = atStart
    ? [
        { key: "local:model", group: "Commands", title: "/model", subtitle: "Choose the model for this chat", leading: <Cpu size={16} color={iconColor} strokeWidth={2.2} />, action: "model" },
        { key: "local:compact", group: "Commands", title: "/compact", subtitle: "Summarize the chat to free up room", leading: <Shrink size={16} color={iconColor} strokeWidth={2.2} />, action: "compact" },
      ]
    : [];
  const nameOf = (item: Capability) => item.name.replace(/^\//, "");
  const matches = (item: Capability) => has(q, item.name, item.command, item.description, item.source, ...(item.aliases ?? []));
  const commands = atStart
    ? ranked(
        (items ?? []).filter((item) => item.kind === "Command" && !["model", "compact"].includes(nameOf(item)) && matches(item)),
        nameOf,
        q,
      )
    : [];
  const skills = ranked(
    (items ?? []).filter((item) => item.kind === "Skill" && matches(item)),
    nameOf,
    q,
  );
  const tools = ranked(
    (items ?? []).filter((item) => item.kind === "Tool" && matches(item)),
    nameOf,
    q,
  );
  const toOption = (item: Capability, group: string, icon: ReactNode): Option => {
    const slug = (item.command || item.name).replace(/^\//, "");
    const label = nameOf(item);
    return {
      key: item.kind + ":" + slug + ":" + item.source,
      group,
      title: label,
      subtitle: item.kind === "Tool" ? [item.source, item.description].filter(Boolean).join(" · ") : item.description || item.hint,
      leading: icon,
      slashCommand: slug,
      capability: item,
    };
  };
  return [
    ...local.filter((option) => has(q, option.title.slice(1), option.subtitle)),
    ...commands.map((item) => toOption(item, "Commands", <SquareSlash size={16} color={iconColor} strokeWidth={2.2} />)),
    ...skills.map((item) => toOption(item, "Skills", <Sparkles size={16} color={iconColor} strokeWidth={2.2} />)),
    ...tools.map((item) => toOption(item, "Tools", <Wrench size={16} color={iconColor} strokeWidth={2.2} />)),
  ];
}

/** A command's subcommands as rows (`prefix` is the command + subcommands already typed, with or without leading "/"), names that start with `query` first. */
export function optionRows(prefix: string, options: CommandOption[], query: string, iconColor: string): Option[] {
  const cleanPrefix = prefix.replace(/^\//, "");
  return matchCommandOptions(options, query)
    .slice(0, LIMIT)
    .map((option) => ({
      key: "option:" + cleanPrefix + " " + option.name,
      group: "/" + cleanPrefix + " options",
      title: option.name,
      subtitle: option.description || undefined,
      leading: <SquareSlash size={16} color={iconColor} strokeWidth={2.2} />,
      slashCommand: cleanPrefix + " " + option.name,
      option,
    }));
}

// --- "@" and "#" ------------------------------------------------------------------------------

// The lists read the computer's disk for files, so a few seconds' reuse saves asking on every key.
const mentionCache = new Map<string, { time: number; data: Promise<Mentionables> }>();
function loadMentionables(chatId: string, botId: string | undefined) {
  const key = chatId + "|" + (botId ?? "");
  const hit = mentionCache.get(key);
  if (hit && Date.now() - hit.time < 5000) return hit.data;
  const data = api.mentionables(chatId, botId);
  mentionCache.set(key, { time: Date.now(), data });
  data.catch(() => mentionCache.delete(key));
  return data;
}

export function useMentionables(active: boolean, chatId: string, botId: string | undefined) {
  const [data, setData] = useState<Mentionables>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!active) return;
    let live = true;
    setError("");
    loadMentionables(chatId, botId)
      .then((result) => live && setData(result))
      .catch((reason: unknown) => live && setError(reason instanceof Error ? reason.message : "Couldn't load the list."));
    return () => {
      live = false;
    };
  }, [active, chatId, botId]);
  return { data, error, loading: active && !data && !error };
}

/** Other people in this chat that "@" can notify with a mention. */
export function personOptions(query: string, people: { id: string; name: string; subtitle?: string }[], iconColor: string): Option[] {
  const q = query.toLowerCase();
  return ranked(
    people.filter((person) => has(q, person.name, person.subtitle)),
    (p) => p.name,
    q,
  ).map((person) => ({
    key: "person:" + person.id,
    group: "People",
    title: person.name,
    subtitle: person.subtitle || undefined,
    leading: <User size={16} color={iconColor} strokeWidth={2.2} />,
    ref: { kind: "person", id: person.id, name: person.name },
  }));
}

/** The bots "@" can address: a group chat's members and "everyone", or a one-bot chat's teammates. */
export function botOptions(query: string, roster: Bot[], group: boolean, iconColor: string, externalNames: string[] = [], channelLead?: string): Option[] {
  const q = query.toLowerCase();
  const heading = channelLead ? "Channel agents" : group ? "Bots" : "Teammates";
  const out: Option[] = ranked(
    roster.filter((bot) => has(q, bot.name, bot.role)),
    (b) => b.name,
    q,
  ).map((bot) => ({ key: "bot:" + bot.id, group: heading, title: bot.name, subtitle: channelLead === bot.id && roster.length > 1 ? "Lead" : bot.role || undefined, leading: <BotAvatar bot={bot} size={22} />, ref: { kind: "bot", id: bot.id, name: bot.name } }));
  // The desktop asks every member for "@everyone" (desktop/groups.mjs, `responders`).
  if (group && roster.length > 1 && has(q, "everyone", "all"))
    out.push({ key: "bot:everyone", group: heading, title: "everyone", subtitle: "Every member answers", leading: <Users size={16} color={iconColor} strokeWidth={2.2} />, ref: { kind: "everyone" } });
  for (const name of externalNames) {
    if (has(q, name)) out.push({ key: "external:" + name, group: "Teammates", title: name, subtitle: "External agent",
      leading: <Users size={16} color={iconColor} strokeWidth={2.2} />, externalName: name });
  }
  return out;
}

/** Projects (this chat's first), wiki pages, then files and artifacts, as the desktop's "#" lists them. */
export function recordOptions(query: string, data: Mentionables | undefined, iconColor: string): Option[] {
  const q = query.toLowerCase();
  const out: Option[] = [];
  const option = (key: string, group: string, title: string, subtitle: string | undefined, Icon: typeof FileText, mention: DraftMention): Option => ({
    key,
    group,
    title,
    subtitle: subtitle || undefined,
    leading: <Icon size={16} color={iconColor} strokeWidth={2.2} />,
    mention,
  });
  const projects = ranked(
    (data?.projects ?? []).filter((project) => has(q, project.name, project.hint)),
    (p) => p.name,
    q,
  ).sort((a, b) => Number(!!b.current) - Number(!!a.current));
  for (const project of projects) out.push(option("project:" + project.id, "Projects", project.name, project.current ? "This chat's project" : project.hint, FolderKanban, { kind: "project", id: project.id, label: project.name }));
  const epics = ranked(
    (data?.tasks ?? []).filter((task) => task.kind === "epic" && has(q, task.title, task.hint, task.status)),
    (t) => t.title,
    q,
  );
  for (const epic of epics) out.push(option("task:" + epic.id, "Epics", epic.title, epic.hint || "Epic", Layers, { kind: "task", id: epic.id, label: epic.title, taskKind: "epic" }));
  const tasks = ranked(
    (data?.tasks ?? []).filter((task) => task.kind !== "epic" && has(q, task.title, task.hint, task.status)),
    (t) => t.title,
    q,
  );
  for (const task of tasks) out.push(option("task:" + task.id, "Tasks", task.title, task.hint || task.status, CheckSquare, { kind: "task", id: task.id, label: task.title, taskKind: "task" }));
  const pages = ranked(
    (data?.wiki ?? []).filter((page) => has(q, page.title, page.hint)),
    (p) => p.title,
    q,
  );
  for (const page of pages) out.push(option("wiki:" + page.path, "Wiki", page.title, page.hint, BookOpen, { kind: "wiki", path: page.path, label: page.title }));
  const files = ranked(
    (data?.files ?? []).filter((file) => has(q, file.name, file.folder, file.where)),
    (f) => f.name,
    q,
  );
  for (const file of files) out.push(option("file:" + file.path, "Files and artifacts", file.name, [file.folder, file.where].filter(Boolean).join(" · "), FileText, { kind: "file", path: file.path, label: file.name }));
  return out;
}

// --- "#": pull requests ----------------------------------------------------------------------

type PullState = { available: boolean; reason?: string; items: PullRequest[] };

/** Pull requests of the chat's repository, asked for 200 ms after typing stops. */
export function usePullRequests(active: boolean, supported: boolean, chatId: string, query: string) {
  const [result, setResult] = useState<{ chatId: string; query: string; value: PullState }>();
  useEffect(() => {
    if (!active || !supported) return;
    let live = true;
    const timer = setTimeout(async () => {
      const value = await api["link.pullRequests"]({ chatId }, query || undefined)
        .catch(() => ({ available: false, reason: "Couldn't load pull requests.", items: [] }));
      if (live) setResult({ chatId, query, value });
    }, 200);
    return () => { live = false; clearTimeout(timer); };
  }, [active, supported, chatId, query]);
  const value = result?.chatId === chatId && result.query === query ? result.value : undefined;
  return { value, loading: active && supported && !value };
}

export function pullOptions(items: PullRequest[], colors: { success: string; faint: string; info: string; danger: string }): Option[] {
  return items.slice(0, LIMIT).map((pull) => {
    const Icon = pull.state === "merged" ? GitMerge : pull.state === "closed" ? GitPullRequestClosed : pull.draft ? GitPullRequestDraft : GitPullRequest;
    const stateColor = pull.state === "merged" ? colors.info : pull.state === "closed" ? colors.danger : pull.draft ? colors.faint : colors.success;
    const state = pull.draft && pull.state === "open" ? "draft" : pull.state;
    return {
      key: "pr:" + pull.number,
      group: "Pull requests",
      title: "#" + pull.number + " " + pull.title,
      subtitle: [state, pull.author].filter(Boolean).join(" · "),
      leading: <Icon size={16} color={stateColor} strokeWidth={2.2} accessibilityLabel={state} />,
      ref: { kind: "pr", number: pull.number, title: pull.title, url: pull.url },
    };
  });
}

// --- The list --------------------------------------------------------------------------------
// Adapted from T3 Code (MIT): apps/mobile/src/features/threads/ComposerCommandPopover.tsx.

/** Rows keep a 44pt target. */
const ROW = 44;
/** The list scrolls past this height. */
const LIST_MAX = 250;

/** Said for each row. Only where a command comes from is also written: the heading over the rows has the rest. */
function optionType({ capability, option, group }: Option) {
  if (option) return "Option";
  if (capability?.source === "Script") return "Script";
  if (capability?.source === "plugin") return "Plugin";
  if (group === "People") return "Person";
  if (group === "Files and artifacts") return "File";
  return group.replace(/s$/, "");
}

export function SuggestionList({ options, onPick, loading, note, label, argument }: { options: Option[]; onPick: (option: Option) => void; loading?: boolean; note?: string; label: string; argument?: string }) {
  const { colors } = useTheme();
  const quiet = (content: ReactNode) => <View style={{ minHeight: ROW, paddingHorizontal: 14, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: space.sm }}>{content}</View>;
  return (
    <View accessibilityLabel={label} style={{ borderRadius: 17, overflow: "hidden", borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
      <Glass glassEffectStyle="clear" tintColor={tint(colors.surface, 0.88)} style={{ borderRadius: 17 }}>
        <ScrollView accessibilityRole="list" keyboardShouldPersistTaps="always" keyboardDismissMode="none" showsVerticalScrollIndicator={false} style={{ maxHeight: LIST_MAX }} contentContainerStyle={{ padding: 6 }}>
          {options.map((option, index) => {
            const type = optionType(option);
            return (
              <Fragment key={option.key}>
                {option.group !== options[index - 1]?.group && (
                  <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ paddingHorizontal: space.sm, paddingTop: space.sm, paddingBottom: 2 }}>
                    <T variant="footnote" weight="600" color="muted">{option.group}</T>
                  </View>
                )}
                <Touchable
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel={[option.title, type, option.option?.hint, option.subtitle].filter(Boolean).join(", ")}
                  underlayColor={colors.sunken}
                  activeUnderlayOpacity={0.6}
                  onPress={() => {
                    haptic.select();
                    onPick(option);
                  }}
                  style={{ minHeight: ROW, padding: space.sm, flexDirection: "row", alignItems: "flex-start", gap: 9, borderRadius: 11, backgroundColor: index === 0 ? tint(colors.ink, 0.07) : undefined }}
                >
                  <View pointerEvents="none" style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}>{option.leading}</View>
                  <View pointerEvents="none" style={{ flex: 1, gap: 2 }}>
                    <T variant="body">{option.title.replace(/^\//, "")}</T>
                    {!!(option.subtitle || option.option?.hint) && <T variant="footnote" color="muted" numberOfLines={1}>{option.subtitle || option.option?.hint}</T>}
                  </View>
                  {(type === "Script" || type === "Plugin") && <T pointerEvents="none" variant="footnote" color="muted" style={{ maxWidth: "32%" }}>{type}</T>}
                </Touchable>
              </Fragment>
            );
          })}
          {!!argument && quiet(<><SquareSlash size={18} color={colors.muted} /><T variant="body" style={{ flex: 1 }}>{argument}</T><T variant="footnote" color="muted">Argument</T></>)}
          {loading &&
            quiet(
              <>
                <ActivityIndicator size="small" color={colors.muted} />
                <T variant="footnote" color="faint">
                  Loading…
                </T>
              </>,
            )}
          {!loading && !argument &&
            options.length === 0 &&
            quiet(
              <T variant="footnote" color="faint" numberOfLines={2} style={{ flex: 1 }}>
                {note || "No matches"}
              </T>,
            )}
          {!loading && options.length > 0 && !!note && quiet(<T variant="footnote" color="muted" numberOfLines={2} style={{ flex: 1 }}>{note}</T>)}
        </ScrollView>
      </Glass>
    </View>
  );
}
