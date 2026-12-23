// One hook, new or saved: its fields, Save, Test and Delete, and its History. The fields, words and
// checks are the desktop app's (desktop/src/HooksSettings.tsx): the whole command is shown as it
// will run, tools and files only for a tool event, the bots it runs for, and a time limit. Test
// runs the saved version on the computer and shows its result here. Save and Test float on glass
// over the page. Delete asks first. Leaving with changes asks too.
import { router, useLocalSearchParams } from "expo-router";
import { Check, ChevronDown, FlaskConical, ShieldAlert, Trash2, Webhook } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { InstallBotsPicker } from "@/features/settings/InstallBotsPicker";
import { api } from "@/state/link";
import { Button, EmptyState, Field, Glass, Group, IconTile, Label, More, Page, radius, Row, Skeleton, space, T, useTheme } from "@/ui";
import { useDraftExit } from "@/ui/useDraftExit";
import { dropHook, keepHook, useHookBots, useHooks, useHostName } from "./data";
import { HooksUnavailable } from "./Hooks";
import {
  commandChanged,
  draftDirty,
  draftFromHook,
  draftProblem,
  type Hook,
  HOOK_EVENT_INFO,
  type HookDraft,
  type HookEvent,
  hookEventLabel,
  hookInput,
  hookPatch,
  type HookRun,
  type HookTestResult,
  isToolEvent,
  newDraft,
  runWarning,
  starterById,
} from "./model";
import { RunRow, TestResult } from "./parts";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : "That didn't work. Try again.");

export default function HookPage() {
  const params = useLocalSearchParams<{ id: string; starter?: string }>();
  const { gate, hooks, events, revision, error } = useHooks();
  const where = useHostName();
  const isNew = params.id === "new";
  const hook = isNew ? undefined : hooks?.find((item) => item.id === params.id);
  if (gate !== "open") return <Page title="Hook"><HooksUnavailable gate={gate} where={where} /></Page>;
  if (!isNew && !hook)
    return (
      <Page title="Hook">
        {hooks ? <EmptyState icon={Webhook} title="This hook is gone" action="Go back" onAction={() => router.back()} /> : error ? <EmptyState icon={Webhook} title="The hooks didn't load" text={error} /> : <Group><Skeleton rows={4} avatar={0} /></Group>}
      </Page>
    );
  // A new hook becomes its saved page once it is created: the editor starts again from what the computer kept.
  return <Editor key={hook?.id ?? "new"} hook={hook} starter={params.starter} events={events} where={where} revision={revision} />;
}

function Editor({ hook, starter, events, where, revision }: { hook?: Hook; starter?: string; events?: HookEvent[]; where: string; revision?: number }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [start] = useState<HookDraft>(() => (hook ? draftFromHook(hook) : newDraft(starterById(starter))));
  const [draft, setDraft] = useState<HookDraft>(start);
  const [busy, setBusy] = useState<"" | "save" | "test" | "delete">("");
  const [problem, setProblem] = useState("");
  const [note, setNote] = useState("");
  const [test, setTest] = useState<HookTestResult>();
  const [runs, setRuns] = useState<HookRun[]>();
  const [runsError, setRunsError] = useState("");
  const [tested, setTested] = useState(0);
  const [eventsOpen, setEventsOpen] = useState(false);
  // What few hooks need waits under More, unless this one already uses some of it.
  const [folded] = useState(() => !(start.tools || start.files || start.description || start.timeout !== newDraft().timeout));
  const set = <K extends keyof HookDraft>(key: K, value: HookDraft[K]) => setDraft((was) => ({ ...was, [key]: value }));
  const bots = useHookBots(draft.bots, (next) => set("bots", next));
  const tool = isToolEvent(draft.event);
  const dirty = draftDirty(hook, draft, start);
  const changedCommand = commandChanged(hook, draft);
  const warning = runWarning(hook, draft, where);
  const exit = useDraftExit(dirty && busy !== "save" && busy !== "delete");
  const shown = useMemo(() => HOOK_EVENT_INFO.filter((info) => !events || events.includes(info.id)), [events]);

  const hookId = hook?.id;
  const runCount = hook?.runCount;
  const loadRuns = useCallback(() => {
    if (!hookId) return () => {};
    let live = true;
    api["hooks.runs"](hookId, 20).then(
      (value) => {
        if (!live) return;
        setRuns(value.runs);
        setRunsError("");
      },
      (e: unknown) => live && setRunsError(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [hookId]);
  useEffect(() => loadRuns(), [loadRuns, runCount, revision, tested]);

  async function save() {
    const why = draftProblem(draft);
    if (why) {
      setProblem(why);
      return;
    }
    if (!bots.current()) {
      setProblem("Reconnect to the same computer and try again.");
      return;
    }
    setBusy("save");
    setProblem("");
    setNote("");
    try {
      const next = hook ? await api["hooks.update"](hook.id, hookPatch(hook, draft)) : await api["hooks.create"](hookInput(draft));
      keepHook(next);
      const ran = changedCommand && next.enabled ? " Its command now runs on " + where + " at each matching event." : "";
      if (hook) {
        setDraft(draftFromHook(next));
        setNote("Saved." + ran);
      } else router.setParams({ id: next.id, starter: undefined as unknown as string });
    } catch (e) {
      setProblem(messageOf(e));
    } finally {
      setBusy("");
    }
  }

  async function runTest() {
    if (!hook) return;
    setBusy("test");
    setProblem("");
    setTest(undefined);
    try {
      setTest(await api["hooks.test"](hook.id));
      setTested((n) => n + 1);
    } catch (e) {
      setProblem(messageOf(e));
    } finally {
      setBusy("");
    }
  }

  function remove() {
    if (!hook) return;
    Alert.alert("Delete “" + hook.name + "”?", "The hook stops running on " + where + " and its history is removed.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete hook",
        style: "destructive",
        onPress: () => {
          setBusy("delete");
          api["hooks.remove"](hook.id).then(
            () => {
              dropHook(hook.id);
              exit.finish();
            },
            (e: unknown) => {
              setProblem(messageOf(e));
              setBusy("");
            },
          );
        },
      },
    ]);
  }

  const status = problem || note || (hook && dirty ? "Test runs the saved version." : !hook ? "Save the hook to test it." : "");
  const bar = (
    <View pointerEvents="box-none" style={{ position: "absolute", left: space.xl, right: space.xl, bottom: insets.bottom + space.sm }}>
      <Glass interactive style={{ borderRadius: radius.pill, padding: 6, flexDirection: "row", gap: 6 }}>
        <Button title={busy === "test" ? "Testing…" : "Test"} icon={FlaskConical} variant="secondary" disabled={!hook || busy !== ""} loading={busy === "test"} style={{ flex: 1 }} onPress={() => void runTest()} />
        <Button title={busy === "save" ? "Saving…" : hook ? "Save" : "Create hook"} disabled={busy !== "" || (!!hook && !dirty)} loading={busy === "save"} style={{ flex: 1 }} onPress={() => void save()} />
      </Glass>
    </View>
  );

  return (
    <Page
      title={hook ? hook.name : "New hook"}
      caption={hook ? hookEventLabel(hook.event) + (hook.source ? " · from the Marketplace, v" + hook.source.version : "") : "Runs a command on " + where + " at a chat event."}
      keyboard
      footer={bar}
      contentStyle={{ paddingBottom: insets.bottom + 96 }}
    >
      <View style={{ gap: space.md }}>
        <Field label="Name" placeholder="Format TypeScript after edits" value={draft.name} onChangeText={(name) => set("name", name)} maxLength={80} returnKeyType="next" />
        <Group>
          <Row title="When it runs" value={hookEventLabel(draft.event)}
            expanded={eventsOpen} onPress={() => setEventsOpen(!eventsOpen)}
            trailing={<ChevronDown size={18} color={colors.faint} strokeWidth={2.2} style={eventsOpen ? { transform: [{ rotate: "180deg" }] } : undefined} />} />
          {eventsOpen && shown.map((info) => (
            <Row
              key={info.id}
              title={info.label}
              subtitle={info.about}
              subtitleLines={3}
              trailing={draft.event === info.id ? <Check size={20} color={colors.accentText} strokeWidth={2.6} accessibilityLabel="Chosen" /> : <View style={{ width: 20 }} />}
              onPress={() => { set("event", info.id); setEventsOpen(false); }}
            />
          ))}
        </Group>
        {!eventsOpen && (
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, marginTop: -space.xs }}>
            {HOOK_EVENT_INFO.find((info) => info.id === draft.event)?.about}
          </T>
        )}
      </View>

      <View style={{ gap: space.md }}>
        <Field
          label="Command"
          mono
          area
          scrollEnabled={false}
          hint="Runs in the chat's folder with your PATH and home folder, never Botkins' own keys."
          placeholder={'npx prettier --write "$FILE"'}
          value={draft.command}
          onChangeText={(text) => set("command", text)}
          maxLength={4000}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          autoComplete="off"
        />
        <Group>
          <Row title="On" subtitle={draft.enabled ? undefined : "Saved, but doesn't run."} toggled={draft.enabled} onToggle={(on) => set("enabled", on)} />
        </Group>
      </View>

      {changedCommand && (
        <View accessibilityRole="alert" style={{ flexDirection: "row", gap: space.md, padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.warningSoft }}>
          <ShieldAlert size={20} color={colors.warning} />
          <View style={{ flex: 1, gap: 2 }}>
            <T variant="subhead" weight="600">{warning.title}</T>
            <T variant="footnote" color="ink2">{warning.text}</T>
          </View>
        </View>
      )}

      <InstallBotsPicker selection={bots} busy={busy !== ""} />

      {!!status && (
        <T variant="footnote" color={problem ? "danger" : "muted"} accessibilityRole={problem ? "alert" : undefined} style={{ paddingHorizontal: space.xs }}>
          {status}
        </T>
      )}
      {test && <TestResult result={test} />}

      {hook && (
        <View>
          <Label>History</Label>
          <Group>
            {runs === undefined ? (
              runsError ? <Row title="History didn't load" subtitle={runsError} subtitleLines={3} /> : <Skeleton rows={2} avatar={0} rowHeight={52} />
            ) : runs.length === 0 ? (
              <Row title="No runs yet" subtitle="Test it, or wait for a chat to reach this event." subtitleLines={2} />
            ) : (
              runs.map((run) => <RunRow key={run.id} run={run} />)
            )}
          </Group>
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, paddingTop: space.sm }}>
            {hook.runCount > (runs?.length ?? 0) ? "The latest " + (runs?.length ?? 0) + " of " + hook.runCount + " runs." : "Errors are cut to their end, with secrets replaced by [redacted]."}
          </T>
        </View>
      )}

      <More open={!folded}>
        <View style={{ gap: space.md }}>
          <Label style={{ marginBottom: 0 }}>Only when</Label>
          {tool ? (
            <>
              <Field label="Tools" mono hint="Tool names, such as edit, write or bash." placeholder="edit, write" value={draft.tools} onChangeText={(text) => set("tools", text)} autoCapitalize="none" autoCorrect={false} spellCheck={false} />
              <Field label="Files" mono hint="Paths the tool call names, such as *.ts or src/**." placeholder="*.ts, *.tsx" value={draft.files} onChangeText={(text) => set("files", text)} autoCapitalize="none" autoCorrect={false} spellCheck={false} />
              <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
                Separate patterns with commas. Leave both empty to run for every tool call. * matches within a folder, ** across folders.
              </T>
            </>
          ) : (
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
              Tool and file conditions only apply to tool events.
            </T>
          )}
        </View>
        <View style={{ gap: space.md }}>
          <Field label="Description" hint="For you. Bots don't see it." value={draft.description} onChangeText={(text) => set("description", text)} maxLength={300} />
          <Field label="Time limit" hint="Stopped after this many seconds, from 0.25 to 30." value={draft.timeout} onChangeText={(text) => set("timeout", text)} keyboardType="decimal-pad" maxLength={5} />
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
            Botkins sends the event as JSON on standard input. The last line the command prints, if it is JSON, is read as its answer.
          </T>
        </View>
      </More>

      {hook && (
        <Group>
          <Row leading={<IconTile icon={Trash2} color={colors.danger} />} title="Delete hook" tone="danger" disabled={busy !== ""} onPress={remove} />
        </Group>
      )}
    </Page>
  );
}
