// A project's Notebook ("project-notebook-v1"): what its bots and the owner noted while working.
// Overview shows what's still open by kind, Journal every note by day and topic, Wiki the project's
// pages beside the notes suggested for them. It reads when shown and after each write; it never polls.
import { MenuView } from "@react-native-menu/menu";
import { router } from "expo-router";
import { BookOpen, Ellipsis, NotebookPen, Plus, RotateCw, Search, X } from "lucide-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Linking, TextInput, View } from "react-native";
import { editPage, openPage } from "@/features/wiki/nav";
import type { Bot, Project } from "@/link/types";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { clockTime } from "@/state/time";
import { parseScopedId, scopeId } from "@/state/unified";
import { Badge, BotAvatar, Button, EmptyState, Field, Group, HoldMenu, IconButton, Label, radius, Row, Segmented, Skeleton, space, T, Tap, useTextPrompt, useTheme } from "@/ui";
import {
  appendNotes,
  authorsIn,
  DATE_RANGES,
  type DateRange,
  draftOf,
  emptyDraft,
  filtering,
  isOpen,
  journalDays,
  KIND_CHOICES,
  KIND_LABEL,
  NO_FILTERS,
  NOTE_MAX,
  type NotebookFilters,
  type NotebookNote,
  type NotebookPage,
  notebookQuery,
  notebookSections,
  type NotebookView,
  NOTEBOOK_VIEWS,
  type NoteDraft,
  hasHistory,
  noteInput,
  noteTime,
  overviewGroups,
  prLabel,
  shortCommit,
  tasksIn,
  TOPIC_MAX,
  topicsIn,
} from "../../../../desktop/src/shared/notebookView";

type Loaded = NotebookPage & { key: string; pages: NonNullable<NotebookPage["pages"]> };
type Composer = { draft: NoteDraft; editing?: NotebookNote; error?: string };

const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric", year: "numeric" });
const KIND_TONE = { blocker: "danger", decision: "accent", handoff: "info", finding: "success" } as const;
const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();
const shortWhen = (time: number, now = Date.now()) => (sameDay(time, now) ? clockTime(time) : dateFormat.format(time));

/** `active`: the tab is on screen, the phone is online and synced. Reads and writes wait for it. */
export function ProjectNotebook({ project, bots, active }: { project: Project; bots: Bot[]; active: boolean }) {
  const prompt = useTextPrompt();
  const primary = useApp((state) => state.pairing?.serverId ?? null);
  const host = parseScopedId(project.id)?.hostId;
  // The wiki screens read the main computer; a project on another one keeps its pages there.
  const wikiHere = !host || host === primary;

  const [view, setView] = useState<NotebookView>("overview");
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<NotebookFilters>(NO_FILTERS);
  const [loaded, setLoaded] = useState<Loaded>();
  const [known, setKnown] = useState<ReadonlyMap<string, NotebookNote>>(() => new Map());
  const [failed, setFailed] = useState(false);
  const [more, setMore] = useState(false);
  const [tick, setTick] = useState(0);
  const [composer, setComposer] = useState<Composer>();
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [opened, setOpened] = useState<string>();
  const request = useRef(0);
  const key = JSON.stringify([project.id, view, filters]);

  // The search asks the computer once typing pauses.
  useEffect(() => {
    if (search === filters.query) return;
    const timer = setTimeout(() => setFilters((held) => ({ ...held, query: search })), 300);
    return () => clearTimeout(timer);
  }, [search, filters.query]);

  const remember = (notes: NotebookNote[]) =>
    setKnown((held) => {
      const next = new Map(held);
      for (const note of notes) next.set(note.id, note);
      return next;
    });

  useEffect(() => {
    if (!active) return;
    const mine = ++request.current;
    setSaving(false);
    setCreating(false);
    setMore(false);
    setFailed(false);
    const shownKey = JSON.stringify([project.id, view, filters]);
    void attempt(api.projectNotebook(project.id, notebookQuery(view, filters))).then((page) => {
      if (mine !== request.current) return;
      setFailed(!page);
      if (!page) return;
      remember(page.notes);
      setLoaded({ ...page, key: shownKey, pages: page.pages ?? [] });
    });
    return () => { request.current++; };
  }, [active, project.id, view, filters, tick]);

  const loadMore = async () => {
    const cursor = loaded?.next;
    if (!active || !cursor || more) return;
    const mine = request.current;
    setMore(true);
    const page = await attempt(api.projectNotebook(project.id, notebookQuery(view, filters, cursor)));
    if (mine !== request.current) return;
    setMore(false);
    if (!page) return;
    remember(page.notes);
    setLoaded((held) => (held && held.key === key ? { ...held, notes: appendNotes(held.notes, page.notes), next: page.next } : held));
  };

  const reload = () => setTick((n) => n + 1);
  const setSearchNow = (text: string) => {
    setSearch(text);
    setFilters((held) => ({ ...held, query: text }));
  };
  const filter = (change: Partial<NotebookFilters>) => setFilters((held) => ({ ...held, ...change }));

  const save = async () => {
    if (!active || !composer || saving) return;
    const { input, error } = noteInput(composer.draft, composer.editing?.id);
    if (!input) return setComposer({ ...composer, error });
    const mine = request.current;
    setSaving(true);
    const saved = await attempt(api.saveProjectNote(project.id, input), composer.editing ? "Note updated" : "Note added");
    if (mine !== request.current) return;
    setSaving(false);
    if (!saved) return;
    remember([saved]);
    setComposer(undefined);
    reload();
  };

  const finishResolve = async (note: NotebookNote, reason?: string) => {
    if (!active) return;
    const mine = request.current;
    const done = await attempt(api.resolveProjectNote(project.id, note.id, reason), "Resolved");
    if (!done || mine !== request.current) return;
    remember([done]);
    reload();
  };
  const resolve = (note: NotebookNote) =>
    Alert.alert("Resolve this note?", "It leaves the overview and stays in the journal.", [
      { text: "Cancel", style: "cancel" },
      { text: "Add a reason…", onPress: () => prompt.ask({ title: "Why is it resolved?", confirm: "Resolve", max: 200, onSubmit: (reason) => void finishResolve(note, reason) }) },
      { text: "Resolve", onPress: () => void finishResolve(note) },
    ]);
  const edit = (note: NotebookNote) => setComposer({ draft: draftOf(note), editing: note });
  const startNote = (kind?: NotebookNote["kind"]) => setComposer({ draft: emptyDraft(kind) });

  const createWiki = async () => {
    if (!active) return;
    const mine = request.current;
    setCreating(true);
    const path = await attempt(api.createWikiPageFor({ kind: "project", id: project.id }), "Wiki page added");
    if (mine !== request.current) return;
    setCreating(false);
    if (!path) return;
    reload();
    openPage(path);
  };

  const openLink = (link: NoteLink) => {
    if (link.kind === "task") filter({ task: link.value });
    else if (link.kind === "topic") filter({ topic: link.value });
    else if (link.kind === "artifact") router.push({ pathname: "/artifacts/view", params: { id: host ? scopeId(host, link.value) : link.value } });
    else if (/^https?:\/\//i.test(link.value)) void Linking.openURL(link.value);
    else setSearchNow(link.value);
  };

  const showing = loaded?.key === key ? loaded : undefined;
  const allKnown = useMemo(() => [...known.values()], [known]);
  const handlers: NoteHandlers = { bots, host, projectId: project.id, opened, writable: active, setOpened, edit, resolve, openLink };

  return (
    <View style={{ gap: space.md }}>
      {prompt.node}
      <Segmented options={NOTEBOOK_VIEWS} value={view} onChange={(next) => setView(next)} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <SearchField value={search} onChange={setSearch} onSubmit={() => setSearchNow(search)} />
        <IconButton icon={RotateCw} label="Refresh" size={44} onPress={reload} disabled={!active} />
        <IconButton icon={Plus} label="Add note" size={44} variant="soft" onPress={() => startNote()} disabled={!active || !!composer} />
      </View>
      <Filters filters={filters} notes={allKnown} change={filter} clear={() => { setSearch(""); setFilters(NO_FILTERS); }} />
      {composer && <NoteComposer composer={composer} saving={saving} writable={active} change={setComposer} save={() => void save()} cancel={() => setComposer(undefined)} />}

      {!showing ? (
        failed ? (
          <EmptyState title="Couldn't read the notebook" action="Try again" onAction={reload} />
        ) : (
          <Skeleton rows={4} avatar={28} lines={2} />
        )
      ) : view === "overview" ? (
        <Overview page={showing} filtered={filtering(filters)} handlers={handlers} add={startNote} journal={() => setView("journal")} />
      ) : view === "journal" ? (
        <Journal page={showing} filtered={filtering(filters)} handlers={handlers} add={startNote} />
      ) : (
        <WikiView page={showing} wikiHere={wikiHere} creating={creating} writable={active} create={() => void createWiki()} handlers={handlers} add={startNote} />
      )}
      {!!showing?.next && <Button title="Load more" variant="secondary" loading={more} onPress={() => void loadMore()} />}
    </View>
  );
}

type NoteLink = { kind: "task" | "topic" | "pr" | "branch" | "commit" | "artifact"; label: string; value: string };
type NoteHandlers = {
  bots: Bot[];
  host?: string;
  projectId: string;
  opened?: string;
  writable: boolean;
  setOpened: (id?: string) => void;
  edit: (note: NotebookNote) => void;
  resolve: (note: NotebookNote) => void;
  openLink: (link: NoteLink) => void;
};

function SearchField({ value, onChange, onSubmit }: { value: string; onChange: (text: string) => void; onSubmit: () => void }) {
  const { colors, dark, type, control } = useTheme();
  return (
    <View style={{ flex: 1, minWidth: 0, height: control.field, flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.md, borderRadius: radius.md, backgroundColor: colors.sunken }}>
      <Search size={17} color={colors.muted} strokeWidth={2.3} />
      <TextInput
        value={value}
        onChangeText={onChange}
        onSubmitEditing={onSubmit}
        placeholder="Search notebook"
        placeholderTextColor={colors.faint}
        keyboardAppearance={dark ? "dark" : "light"}
        selectionColor={colors.accent}
        autoCorrect={false}
        returnKeyType="search"
        maxFontSizeMultiplier={1.3}
        accessibilityLabel="Search notebook"
        accessibilityHint="Finds notes by text, author, task, branch, pull request or topic"
        style={[type.callout, { flex: 1, minWidth: 0, color: colors.ink, paddingVertical: 0, height: control.field }]}
      />
      {!!value && (
        <Tap onPress={() => onChange("")} accessibilityLabel="Clear search" feel="select" sink={0.9} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
          <View style={{ width: 18, height: 18, borderRadius: 9, backgroundColor: colors.faint, alignItems: "center", justifyContent: "center" }}>
            <X size={12} color={colors.sunken} strokeWidth={3} />
          </View>
        </Tap>
      )}
    </View>
  );
}

/** One filter as a native menu: its current choice on the pill, every choice in the menu. */
function FilterMenu({ title, label, set, choices, value, pick }: { title: string; label: string; set: boolean; choices: { id: string; title: string }[]; value?: string; pick: (id?: string) => void }) {
  const { colors } = useTheme();
  const ANY = "__any";
  return (
    <MenuView
      title={title}
      shouldOpenOnLongPress={false}
      actions={[{ id: ANY, title: "Any", state: value ? "off" : "on" }, ...choices.map((choice) => ({ id: choice.id, title: choice.title, state: choice.id === value ? ("on" as const) : ("off" as const) }))]}
      onPressAction={({ nativeEvent }) => pick(nativeEvent.event === ANY ? undefined : nativeEvent.event)}
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={title + ": " + label}
        accessibilityState={{ selected: set }}
        style={{ minHeight: 36, marginVertical: 4, paddingHorizontal: 14, borderRadius: radius.pill, borderWidth: 1, borderColor: set ? colors.primary : colors.line, backgroundColor: set ? colors.primary : colors.surface, justifyContent: "center", maxWidth: 220 }}
      >
        <T variant="subhead" weight="600" color={set ? colors.onPrimary : colors.ink} numberOfLines={1}>{label}</T>
      </View>
    </MenuView>
  );
}

function Filters({ filters, notes, change, clear }: { filters: NotebookFilters; notes: NotebookNote[]; change: (filters: Partial<NotebookFilters>) => void; clear: () => void }) {
  const authors = authorsIn(notes);
  const tasks = tasksIn(notes);
  const topics = topicsIn(notes);
  const range = DATE_RANGES.find((item) => item.value === filters.range) ?? DATE_RANGES[0];
  const taskTitle = tasks.find((task) => task.id === filters.task)?.title ?? filters.task;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.sm }}>
      <FilterMenu title="Kind" label={filters.kind ? notebookSections[filters.kind] : "All kinds"} set={!!filters.kind} value={filters.kind}
        choices={KIND_CHOICES.map((choice) => ({ id: choice.value, title: notebookSections[choice.value] }))} pick={(kind) => change({ kind: kind as NotebookFilters["kind"] })} />
      <FilterMenu title="Author" label={filters.author ?? "All authors"} set={!!filters.author} value={filters.author}
        choices={authors.map((name) => ({ id: name, title: name }))} pick={(author) => change({ author })} />
      <FilterMenu title="Date" label={range.label} set={filters.range !== "any"} value={filters.range === "any" ? undefined : filters.range}
        choices={DATE_RANGES.slice(1).map((item) => ({ id: item.value, title: item.label }))} pick={(value) => change({ range: (value ?? "any") as DateRange })} />
      {(tasks.length > 0 || !!filters.task) && (
        <FilterMenu title="Task" label={taskTitle ?? "All tasks"} set={!!filters.task} value={filters.task} choices={tasks} pick={(task) => change({ task })} />
      )}
      {(topics.length > 0 || !!filters.topic) && (
        <FilterMenu title="Topic" label={filters.topic ?? "All topics"} set={!!filters.topic} value={filters.topic} choices={topics.map((topic) => ({ id: topic, title: topic }))} pick={(topic) => change({ topic })} />
      )}
      {filtering(filters) && <Button title="Clear" variant="ghost" size="sm" onPress={clear} />}
    </View>
  );
}

function NoteComposer({ composer, saving, writable, change, save, cancel }: { composer: Composer; saving: boolean; writable: boolean; change: (composer: Composer) => void; save: () => void; cancel: () => void }) {
  const { colors } = useTheme();
  const { draft, editing, error } = composer;
  const set = (patch: Partial<NoteDraft>) => change({ ...composer, draft: { ...draft, ...patch }, error: undefined });
  return (
    <View style={{ gap: space.md, padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line }}>
      <T variant="headline" accessibilityRole="header">{editing ? "Edit note" : "Add note"}</T>
      {!!editing && <T variant="footnote" color="muted">The edit replaces the note. The earlier version stays in its history.</T>}
      <Segmented options={KIND_CHOICES} value={draft.kind} onChange={(kind) => set({ kind })} />
      <Field label="Note" area autoFocus value={draft.text} onChangeText={(text) => set({ text })} maxLength={NOTE_MAX} hint={draft.text.length + " of " + NOTE_MAX} error={error} />
      <Field label="Topic" placeholder="Route map" value={draft.topic} onChangeText={(topic) => set({ topic })} maxLength={TOPIC_MAX} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
        <Field label="Branch" mono autoCapitalize="none" autoCorrect={false} value={draft.branch} onChangeText={(branch) => set({ branch })} containerStyle={{ flexGrow: 1, flexBasis: 140 }} />
        <Field label="Pull request" autoCapitalize="none" autoCorrect={false} placeholder="42 or a link" value={draft.pr} onChangeText={(pr) => set({ pr })} containerStyle={{ flexGrow: 1, flexBasis: 140 }} />
        <Field label="Commit" mono autoCapitalize="none" autoCorrect={false} value={draft.commit} onChangeText={(commit) => set({ commit })} containerStyle={{ flexGrow: 1, flexBasis: 140 }} />
        <Field label="Artifact" autoCapitalize="none" autoCorrect={false} value={draft.artifact} onChangeText={(artifact) => set({ artifact })} containerStyle={{ flexGrow: 1, flexBasis: 140 }} />
      </View>
      <Group>
        <Row title="Suggest for the wiki" subtitle="It shows beside the channel’s wiki. Nothing is published until you edit the page." subtitleLines={3} toggled={draft.suggestWiki} onToggle={(suggestWiki) => set({ suggestWiki })} />
      </Group>
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
        <Button title="Cancel" variant="ghost" onPress={cancel} />
        <Button title={editing ? "Save edit" : "Add note"} onPress={save} loading={saving} disabled={!writable || !draft.text.trim()} />
      </View>
    </View>
  );
}

function linksOf(note: NotebookNote, withTopic: boolean, hide?: NoteLink["kind"][]): NoteLink[] {
  const links: NoteLink[] = [];
  if (withTopic && note.topic) links.push({ kind: "topic", label: note.topic, value: note.topic });
  if (note.task) links.push({ kind: "task", label: note.task.title, value: note.task.id ?? note.task.title });
  if (note.pr) links.push({ kind: "pr", label: prLabel(note.pr), value: note.pr });
  if (note.branch) links.push({ kind: "branch", label: note.branch, value: note.branch });
  if (note.commit) links.push({ kind: "commit", label: shortCommit(note.commit), value: note.commit });
  if (note.artifact) links.push({ kind: "artifact", label: "Artifact", value: note.artifact });
  return hide ? links.filter((link) => !hide.includes(link.kind)) : links;
}

const LINK_HINT: Record<NoteLink["kind"], string> = {
  task: "Shows notes from this task",
  topic: "Shows notes on this topic",
  pr: "Opens or finds this pull request",
  branch: "Finds notes on this branch",
  commit: "Finds notes on this commit",
  artifact: "Opens the artifact",
};

function NoteCard({ note, handlers, full, withTopic = true, hide, suggested }: { note: NotebookNote; handlers: NoteHandlers; full?: boolean; withTopic?: boolean; hide?: NoteLink["kind"][]; suggested?: boolean }) {
  const { colors } = useTheme();
  const { bots, host, projectId, opened, writable } = handlers;
  const time = noteTime(note);
  const bot = note.author === "bot" ? bots.find((item) => item.id === note.botId || (host && note.botId && item.id === scopeId(host, note.botId))) : undefined;
  const open = isOpen(note) || (!!note.suggestWiki && !note.resolved);
  const showHistory = opened === note.id;
  const links = linksOf(note, withTopic, hide);
  const actions = [
    ...(open && writable ? [{ id: "edit", title: "Edit", image: "pencil" }, { id: "resolve", title: "Resolve…", image: "checkmark.circle" }] : []),
    ...(hasHistory(note) ? [{ id: "history", title: showHistory ? "Hide history" : "Show history", image: "clock.arrow.circlepath" }] : []),
  ];
  const act = (id: string) => {
    if (id === "edit") handlers.edit(note);
    else if (id === "resolve") handlers.resolve(note);
    else if (id === "history") handlers.setOpened(showHistory ? undefined : note.id);
  };
  const when = full ? clockTime(time) : shortWhen(time);
  const body = (
    <View style={{ paddingLeft: space.lg, paddingRight: space.xs, paddingVertical: space.sm, gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 }}>
        {note.author === "bot" && <BotAvatar bot={bot ?? { id: note.botId ?? note.by }} size={28} still />}
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", columnGap: space.xs }}>
          <T variant="footnote" weight="600" numberOfLines={1} style={{ flexShrink: 1 }}>{note.by}</T>
          <T variant="footnote" color="muted">{when}</T>
          {note.unattended && <T variant="footnote" color="muted">· Unattended</T>}
        </View>
        <Badge label={open ? KIND_LABEL[note.kind] : note.resolved?.replacedBy ? "Edited" : note.resolved ? "Resolved" : KIND_LABEL[note.kind]} tone={open ? KIND_TONE[note.kind] : "neutral"} />
        {actions.length > 0 ? (
          <MenuView title={KIND_LABEL[note.kind]} actions={actions} shouldOpenOnLongPress={false} onPressAction={({ nativeEvent }) => act(nativeEvent.event)}>
            <View accessible accessibilityRole="button" accessibilityLabel={"Note actions, " + note.by} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
              <Ellipsis size={18} color={colors.muted} strokeWidth={2.2} />
            </View>
          </MenuView>
        ) : (
          <View style={{ width: space.sm }} />
        )}
      </View>
      <T variant="callout" color={open ? "ink" : "ink2"} style={{ paddingRight: space.md }}>{note.text}</T>
      {links.length > 0 && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.md }}>
          {links.map((link) => (
            <Tap key={link.kind} onPress={() => handlers.openLink(link)} feel="select" hitSlop={0} accessibilityRole="link" accessibilityLabel={(link.kind === "pr" ? "" : link.kind === "commit" ? "Commit " : link.kind === "branch" ? "Branch " : link.kind === "task" ? "Task " : link.kind === "topic" ? "Topic " : "") + link.label} accessibilityHint={LINK_HINT[link.kind]}
              style={{ minHeight: 44, maxWidth: "100%", justifyContent: "center" }}>
              <T variant="footnote" weight="500" color="accentText" numberOfLines={1} style={link.kind === "branch" || link.kind === "commit" ? { fontFamily: "Menlo" } : undefined}>{link.label}</T>
            </Tap>
          ))}
        </View>
      )}
      {(!!note.resolved || note.historical || hasHistory(note) || suggested) && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.sm, paddingRight: space.md }}>
          {suggested && <Badge label="Suggested for the wiki" tone="accent" />}
          {note.resolved && !note.resolved.replacedBy && (
            <T variant="footnote" color="muted" style={{ flexShrink: 1 }}>
              {"Resolved by " + note.resolved.by + " · " + shortWhen(Date.parse(note.resolved.at) || 0) + (note.resolved.reason ? " · " + note.resolved.reason : "")}
            </T>
          )}
          {note.historical && <T variant="footnote" color="muted">In history</T>}
          {hasHistory(note) && (
            <Tap onPress={() => handlers.setOpened(showHistory ? undefined : note.id)} feel="select" hitSlop={0} accessibilityState={{ expanded: showHistory }} accessibilityLabel={showHistory ? "Hide history" : "Show history"} style={{ minHeight: 44, justifyContent: "center" }}>
              <T variant="footnote" weight="500" color="accentText">{showHistory ? "Hide history" : "Show history"}</T>
            </Tap>
          )}
        </View>
      )}
      {showHistory && writable && <History note={note} projectId={projectId} />}
    </View>
  );
  if (!actions.length) return body;
  return <HoldMenu title={KIND_LABEL[note.kind]} actions={actions} onPressAction={({ nativeEvent }) => act(nativeEvent.event)}>{body}</HoldMenu>;
}

function History({ note, projectId }: { note: NotebookNote; projectId: string }) {
  const { colors } = useTheme();
  const [cursor, setCursor] = useState<string>();
  const [page, setPage] = useState<NotebookPage>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void attempt(api.projectNotebook(projectId, { history: note.id, cursor })).then(next => {
      if (!live) return;
      if (!next) return setFailed(true);
      setPage(prev => ({ ...next, notes: appendNotes(prev?.notes ?? [], next.notes) }));
    });
    return () => { live = false; };
  }, [projectId, note.id, cursor]);
  return (
    <View style={{ marginRight: space.md, paddingLeft: space.md, borderLeftWidth: 2, borderColor: colors.line, gap: space.sm }}>
      {page?.notes.map((version) => (
        <View key={version.id} style={{ gap: 2 }}>
          <T variant="caption" color="muted">{version.by + " · " + new Date(version.at).toLocaleString()}</T>
          <T variant="footnote" color="ink2">{version.text}</T>
          {!!version.resolved?.reason && <T variant="caption" color="muted">{"Resolved: " + version.resolved.reason}</T>}
        </View>
      ))}
      {failed ? <T variant="footnote" color="muted">Couldn't load history.</T> : !page || (!!cursor && cursor === page.next) ? <Skeleton rows={1} lines={2} /> :
        !!page.next && <Button title="Older versions" variant="ghost" onPress={() => setCursor(page.next)} />}
    </View>
  );
}

function Notes({ notes, handlers, full, withTopic, hide, suggested }: { notes: NotebookNote[]; handlers: NoteHandlers; full?: boolean; withTopic?: boolean; hide?: NoteLink["kind"][]; suggested?: (note: NotebookNote) => boolean }) {
  return (
    <Group inset={space.lg}>
      {notes.map((note) => <NoteCard key={note.id} note={note} handlers={handlers} full={full} withTopic={withTopic} hide={hide} suggested={suggested?.(note)} />)}
    </Group>
  );
}

function Nothing({ filtered, add }: { filtered: boolean; add: () => void }) {
  return filtered ? (
    <T variant="subhead" color="muted" center style={{ paddingVertical: space.xl }}>No notes match these filters.</T>
  ) : (
    <EmptyState icon={NotebookPen} title="Nothing noted yet" text="Bots note blockers, decisions, handoffs and findings as they work. You can add your own." action="Add note" onAction={add} />
  );
}

function Overview({ page, filtered, handlers, add, journal }: { page: Loaded; filtered: boolean; handlers: NoteHandlers; add: (kind?: NotebookNote["kind"]) => void; journal: () => void }) {
  const groups = overviewGroups(page.notes).filter(group => group.notes.length);
  if (!groups.length) return <Nothing filtered={filtered} add={() => add()} />;
  return (
    <>
      {groups.map((group) => (
        <View key={group.kind}>
          <Label>{group.kind === "finding" && group.notes.length === 1 ? "Latest finding" : group.title}</Label>
          <Notes notes={group.notes} handlers={handlers} />
        </View>
      ))}
      <Button title="View journal" variant="ghost" onPress={journal} />
    </>
  );
}

function Journal({ page, filtered, handlers, add }: { page: Loaded; filtered: boolean; handlers: NoteHandlers; add: () => void }) {
  const { colors } = useTheme();
  const days = journalDays(page.notes);
  if (!days.length) return <Nothing filtered={filtered} add={add} />;
  return (
    <>
      {days.map((day) => (
        <View key={day.key} style={{ gap: space.sm }}>
          <T variant="headline" accessibilityRole="header">{dayFormat.format(day.time)}</T>
          {day.topics.map((topic) => (
            <View key={topic.key} style={{ gap: space.xs }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.sm, paddingHorizontal: space.xs }}>
                <T variant="subhead" weight="600" color={topic.topic ? "ink" : "muted"} style={{ flexShrink: 1 }}>{topic.topic ?? "No topic"}</T>
                {topic.prs.map((pr) => (
                  <Tap key={"pr:" + pr} onPress={() => handlers.openLink({ kind: "pr", label: prLabel(pr), value: pr })} feel="select" hitSlop={0} accessibilityRole="link" accessibilityLabel={prLabel(pr)} style={{ minHeight: 44, justifyContent: "center" }}>
                    <T variant="footnote" weight="500" color="accentText">{prLabel(pr)}</T>
                  </Tap>
                ))}
                {topic.branches.map((branch) => (
                  <Tap key={"branch:" + branch} onPress={() => handlers.openLink({ kind: "branch", label: branch, value: branch })} feel="select" hitSlop={0} accessibilityRole="link" accessibilityLabel={"Branch " + branch} style={{ minHeight: 44, maxWidth: "100%", justifyContent: "center" }}>
                    <T variant="footnote" color={colors.ink2} numberOfLines={1} style={{ fontFamily: "Menlo" }}>{branch}</T>
                  </Tap>
                ))}
              </View>
              {/* A topic with one pull request or branch names it once, in its heading. */}
              <Notes notes={topic.notes} handlers={handlers} full withTopic={false}
                hide={[...(topic.prs.length === 1 ? (["pr"] as const) : []), ...(topic.branches.length === 1 ? (["branch"] as const) : [])]} />
            </View>
          ))}
        </View>
      ))}
    </>
  );
}

function WikiView({ page, wikiHere, creating, writable, create, handlers, add }: { page: Loaded; wikiHere: boolean; creating: boolean; writable: boolean; create: () => void; handlers: NoteHandlers; add: () => void }) {
  const { colors } = useTheme();
  const related = [...(page.related ?? []), ...page.notes];
  return (
    <>
      {!wikiHere ? (
        <EmptyState icon={BookOpen} title="This channel’s wiki is on another computer" text="Choose that computer to read and edit its pages." />
      ) : page.pages.length ? (
        <View>
          <Label>Wiki</Label>
          <Group>
            {page.pages.map((wiki) => (
              <HoldMenu key={wiki.path} title={wiki.title} actions={[{ id: "open", title: "Open", image: "doc.text" }, { id: "edit", title: "Edit", image: "pencil" }]}
                onPressAction={({ nativeEvent }) => (nativeEvent.event === "edit" ? editPage(wiki.path) : openPage(wiki.path))}>
                <Row
                  title={wiki.title}
                  subtitle={[wiki.summary, wiki.updatedAt ? "Updated " + dateFormat.format(wiki.updatedAt) : ""].filter(Boolean).join(" · ")}
                  subtitleLines={2}
                  trailing={<Button title="Edit" variant="ghost" size="sm" accessibilityLabel={"Edit " + wiki.title} onPress={() => editPage(wiki.path)} />}
                  onPress={() => openPage(wiki.path)}
                />
              </HoldMenu>
            ))}
          </Group>
        </View>
      ) : (
        <Group>
          <Row
            title="No wiki page for this channel yet"
            subtitle="Create a page in the shared wiki. Suggested notes stay here until you add them."
            subtitleLines={3}
            trailing={<Button title="Create page" variant="ghost" size="sm" loading={creating} disabled={!writable} onPress={create} />}
          />
        </Group>
      )}
      <View>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <View style={{ flex: 1 }}>
            <Label style={{ marginBottom: 0 }}>Related notes</Label>
          </View>
          <Button title="Add note" variant="ghost" size="sm" icon={Plus} onPress={add} disabled={!writable} />
        </View>
        {related.length ? (
          <Notes notes={related} handlers={handlers} suggested={(note) => !!note.suggestWiki} />
        ) : (
          <T variant="footnote" color={colors.muted} style={{ paddingHorizontal: space.xs }}>No notes are suggested for the wiki yet.</T>
        )}
      </View>
    </>
  );
}
