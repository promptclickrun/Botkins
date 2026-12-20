// Settings › Hooks ("hooks-v1"): the person's own hooks, each a command that runs on the computer
// at one event of a chat. The list, an editor with Test and a short history of runs. The owner's
// alone (desktop/link/team.mjs); the words for events and runs are src/shared/hooks.ts's.
import { useEffect, useId, useMemo, useState } from "react";
import { ArrowLeft, ChevronRight, FlaskConical, Plus, ShieldAlert, Trash2, Webhook } from "lucide-react";
import { Glass, Switch } from "glisse";
import type { State } from "./types";
import {
  HOOK_EVENT_INFO,
  HOOK_OUTCOME_LABEL,
  HOOKS_CAPABILITY,
  hookBotsLine,
  hookConditionsLine,
  hookDuration,
  hookEventLabel,
  hookOutcomeTone,
  isToolEvent,
  type Hook,
  type HookEvent,
  type HookRun,
  type HookRunOutcome,
  type HookTestResult,
} from "./shared/hooks";
import {
  commandChanged,
  draftDirty,
  draftFromHook,
  draftProblem,
  HOOK_STARTERS,
  hookInput,
  hookPatch,
  newDraft,
  runTrigger,
  takeHookToOpen,
  type HookDraft,
} from "./hooksModel";
import { useAsk } from "./Pages";
import { ago } from "./shared/askCard";
import { Group, errorText } from "./SettingsRows";
import { InstallBotsPicker, resolveInstallTarget, type InstallTarget } from "./InstallBotsPicker";
import { needsUpdate, UpdateHost } from "./UpdateHost";
import { Skeleton } from "./Skeleton";
import { stopCancel } from "./SkillsSettings";
import "./integrations.css";
import "./plugins.css";
import "./hooks.css";

const api = window.botkins;

/** Whether the computer in use keeps standalone hooks: this one does, another one says so. */
export function supportsHooks(state: State) {
  const using = state.remote?.using;
  return typeof api["hooks.list"] === "function" && (!using || !!using.capabilities?.includes(HOOKS_CAPABILITY));
}

/** The bot picker for a hook: any owner's computer takes "all" or a list, whatever its install-bots version. */
function hookTarget(state: State): InstallTarget {
  const target = resolveInstallTarget(state);
  return { ...target, needsUpdate: false, supported: !target.offline };
}

export function OutcomeBadge({ outcome }: { outcome: HookRunOutcome }) {
  return <span className={"hook-badge tone-" + hookOutcomeTone(outcome)}>{HOOK_OUTCOME_LABEL[outcome]}</span>;
}

type Open = { id: string } | { draft: HookDraft };

export default function HooksSettings({ state }: { state: State }) {
  const target = useMemo(() => hookTarget(state), [state]);
  const where = target.remoteHost?.name ?? "this computer";
  const supported = supportsHooks(state);
  const [hooks, setHooks] = useState<Hook[]>();
  const [events, setEvents] = useState<HookEvent[]>();
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [open, setOpen] = useState<Open | undefined>(() => {
    const id = takeHookToOpen();
    return id ? { id } : undefined;
  });
  const [busy, setBusy] = useState<string>();
  const revision = state.hooks?.revision;
  const load = () =>
    api["hooks.list"]().then(
      (list) => {
        setHooks(list.hooks);
        setEvents(list.events);
        setError("");
      },
      (e) => setError(errorText(e)),
    );
  useEffect(() => {
    if (supported) void load();
  }, [supported, revision, target.hostId]);

  const names = (id: string) => target.bots.find((bot) => bot.id === id)?.name;
  async function toggle(hook: Hook, on: boolean) {
    setBusy(hook.id);
    setError("");
    setNote("");
    // Shown at once; the list read after the call is what the computer kept.
    setHooks((list) => list?.map((h) => (h.id === hook.id ? { ...h, enabled: on } : h)));
    try {
      await api["hooks.setEnabled"](hook.id, on);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(undefined);
      await load();
    }
  }

  if (!supported) {
    return target.remoteHost ? (
      <Group>
        <UpdateHost name={target.remoteHost.name} hostId={target.remoteHost.id} what="set up hooks from here" />
      </Group>
    ) : (
      <p className="set-status">Update Botkins to set up hooks.</p>
    );
  }
  if (error && target.remoteHost && needsUpdate(error)) {
    return (
      <Group>
        <UpdateHost name={target.remoteHost.name} hostId={target.remoteHost.id} what="set up hooks from here" />
      </Group>
    );
  }

  const selected = open && "id" in open ? hooks?.find((h) => h.id === open.id) : undefined;
  if (open && ("draft" in open || selected)) {
    return (
      <div className="int-section hooks-page" {...stopCancel}>
        <HookEditor
          key={"id" in open ? open.id : "new"}
          hook={selected}
          start={"draft" in open ? open.draft : undefined}
          events={events}
          target={target}
          where={where}
          revision={revision}
          back={(message) => {
            setOpen(undefined);
            setNote(message ?? "");
            void load();
          }}
          note={note}
          saved={(hook, message) => {
            setHooks((list) => (list?.some((h) => h.id === hook.id) ? list.map((h) => (h.id === hook.id ? hook : h)) : [...(list ?? []), hook]));
            setNote(message);
            setOpen({ id: hook.id });
          }}
        />
      </div>
    );
  }

  const newHook = (
    <button type="button" className="set-button primary hooks-new" onClick={() => { setNote(""); setOpen({ draft: newDraft() }); }}>
      <Plus size={14} aria-hidden="true" />
      New hook
    </button>
  );
  const on = hooks?.filter((h) => h.enabled).length ?? 0;
  return (
    <div className="int-section hooks-page" {...stopCancel}>
      <div className="hooks-intro">
        <p>
          A hook runs a command on {where} when something happens in a chat, such as before or after a tool runs. It runs with your account's access.
        </p>
        {!!hooks?.length && newHook}
      </div>
      {note && <p className="set-status" role="status">{note}</p>}
      {error && <p className="set-status error-text" role="alert">{error}</p>}
      {!hooks ? (
        !error && <Group><Skeleton rows={3} avatar={0} lines={2} label="Loading hooks" /></Group>
      ) : hooks.length === 0 ? (
        <>
          <Group>
            <div className="int-empty">
              <span className="int-empty-icon" aria-hidden="true">
                <Webhook size={20} />
              </span>
              <strong>No hooks yet</strong>
              <p>Format files after a bot edits them, block risky changes or remind a bot to run the tests.</p>
              {newHook}
            </div>
          </Group>
          <Group title="Start from an example" footer="Nothing is saved or run until you review the hook and save it.">
            {HOOK_STARTERS.map((starter) => (
              <div className="set-row int-item" key={starter.id}>
                <div className="set-label">
                  <span className="set-name">{starter.name}</span>
                  <small>{[hookEventLabel(starter.event), hookConditionsLine({ tools: starter.tools, files: starter.files })].filter(Boolean).join(" · ")}</small>
                  <small>{starter.description}</small>
                </div>
                <div className="set-control">
                  <button type="button" className="set-button" aria-label={"Use the example " + starter.name} onClick={() => { setNote(""); setOpen({ draft: newDraft(starter) }); }}>
                    Use
                  </button>
                </div>
              </div>
            ))}
          </Group>
        </>
      ) : (
        <Group title={hooks.length + (hooks.length === 1 ? " hook" : " hooks") + " · " + on + " on"}>
          {hooks.map((hook) => {
            const conditions = hookConditionsLine(hook.conditions);
            return (
              <div className={"set-row int-item hook-row" + (hook.enabled ? "" : " off")} key={hook.id}>
                <button type="button" className="hook-open" aria-label={"Open " + hook.name} onClick={() => { setNote(""); setOpen({ id: hook.id }); }}>
                  <span className="set-label">
                    <span className="set-name">{hook.name}</span>
                    <small>{[hookEventLabel(hook.event), conditions].filter(Boolean).join(" · ")}</small>
                    <small>{hookBotsLine(hook.bots, names)}</small>
                  </span>
                </button>
                <div className="set-control hook-trailing">
                  {hook.lastRun ? (
                    <span className="hook-last" title={new Date(hook.lastRun.started).toLocaleString()}>
                      <OutcomeBadge outcome={hook.lastRun.outcome} />
                      <small>{ago(hook.lastRun.started)}</small>
                    </span>
                  ) : (
                    <small className="hook-last">Not run yet</small>
                  )}
                  <Switch aria-label={hook.name + " on"} checked={hook.enabled} disabled={busy === hook.id} onCheckedChange={(next) => void toggle(hook, next)} />
                  <ChevronRight size={16} className="hook-chevron" aria-hidden="true" />
                </div>
              </div>
            );
          })}
        </Group>
      )}
    </div>
  );
}

/** One hook, new or saved: its fields, Save, Test and Delete, and its history. */
function HookEditor({
  hook,
  start,
  events,
  target,
  where,
  revision,
  note: savedNote,
  back,
  saved,
}: {
  note?: string;
  hook?: Hook;
  start?: HookDraft;
  events?: HookEvent[];
  target: InstallTarget;
  where: string;
  revision?: number;
  back: (message?: string) => void;
  saved: (hook: Hook, message: string) => void;
}) {
  const initial = useMemo(() => (hook ? draftFromHook(hook) : start ?? newDraft()), [hook?.revision, hook?.enabled, hook?.updated]);
  const [draft, setDraft] = useState<HookDraft>(initial);
  const [busy, setBusy] = useState<"" | "save" | "test" | "delete">("");
  const [error, setError] = useState("");
  const [note, setNote] = useState(savedNote ?? "");
  const [test, setTest] = useState<HookTestResult>();
  const [runs, setRuns] = useState<HookRun[]>();
  const [runsRevision, setRunsRevision] = useState(0);
  const dialogs = useAsk();
  const id = useId();
  const tool = isToolEvent(draft.event);
  const problem = draftProblem(draft);
  const dirty = draftDirty(hook, draft, initial);
  const changedCommand = commandChanged(hook, draft);
  const shown = HOOK_EVENT_INFO.filter((info) => !events || events.includes(info.id));
  const set = <K extends keyof HookDraft>(key: K, value: HookDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  useEffect(() => {
    if (!hook) return;
    let live = true;
    api["hooks.runs"](hook.id, 20).then(
      (r) => live && setRuns(r.runs),
      (e) => live && setError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [hook?.id, hook?.runCount, revision, runsRevision]);

  async function save() {
    if (problem) {
      setError(problem);
      return;
    }
    setBusy("save");
    setError("");
    setNote("");
    try {
      const ran = changedCommand;
      const next = hook ? await api["hooks.update"](hook.id, hookPatch(hook, draft)) : await api["hooks.create"](hookInput(draft));
      const message = (hook ? "Saved." : "Created " + next.name + ".") + (ran && next.enabled ? " Its command now runs on " + where + " at each matching event." : "");
      setDraft(draftFromHook(next));
      setNote(message);
      saved(next, message);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  }
  async function runTest() {
    if (!hook) return;
    setBusy("test");
    setError("");
    setTest(undefined);
    try {
      setTest(await api["hooks.test"](hook.id));
      setRunsRevision((n) => n + 1);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  }
  async function remove() {
    if (!hook) return;
    const ok = await dialogs.ask({
      title: "Delete “" + hook.name + "”?",
      body: "The hook stops running on " + where + " and its history is removed.",
      confirm: "Delete hook",
      danger: true,
    });
    if (!ok) return;
    setBusy("delete");
    setError("");
    try {
      await api["hooks.remove"](hook.id);
      back("Deleted " + hook.name + ".");
    } catch (e) {
      setError(errorText(e));
      setBusy("");
    }
  }
  async function leave() {
    if (dirty && busy !== "save") {
      const ok = await dialogs.ask({ title: "Discard your changes?", body: "The hook stays as it was saved.", confirm: "Discard", danger: true });
      if (!ok) return;
    }
    back();
  }

  const commandLines = draft.command.split("\n").length;
  return (
    <div className="hook-editor">
      <button type="button" className="set-link plugin-back" onClick={() => void leave()}>
        <ArrowLeft size={14} aria-hidden="true" /> Back to hooks
      </button>
      <div className="plugin-detail-head">
        <div>
          <h3>{hook ? hook.name : "New hook"}</h3>
          <p>{hook ? hookEventLabel(hook.event) + (hook.source ? " · from Market, v" + hook.source.version : "") : "Runs a command on " + where + " at a chat event."}</p>
        </div>
      </div>
      <form
        className="hook-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Group>
          <div className="set-row stacked">
            <div className="set-label">
              <label htmlFor={id + "-name"}>Name</label>
            </div>
            <div className="set-control">
              <input id={id + "-name"} maxLength={80} placeholder="Format TypeScript after edits" value={draft.name} onChange={(e) => set("name", e.target.value)} />
            </div>
          </div>
          <div className="set-row stacked">
            <div className="set-label">
              <label htmlFor={id + "-about"}>Description</label>
              <small>Optional. For you; bots don't see it.</small>
            </div>
            <div className="set-control">
              <input id={id + "-about"} maxLength={300} value={draft.description} onChange={(e) => set("description", e.target.value)} />
            </div>
          </div>
          <div className="set-row">
            <div className="set-label">
              <span className="set-name" id={id + "-on"}>On</span>
              <small>{draft.enabled ? "Runs at each matching event." : "Saved, but doesn't run."}</small>
            </div>
            <div className="set-control">
              <Switch aria-labelledby={id + "-on"} checked={draft.enabled} onCheckedChange={(on) => set("enabled", on)} />
            </div>
          </div>
        </Group>

        <section className="set-group">
          <h3 id={id + "-event"}>When it runs</h3>
          <div className="set-card hook-events" role="radiogroup" aria-labelledby={id + "-event"}>
            {shown.map((info) => (
              <label key={info.id} className={"hook-event" + (draft.event === info.id ? " chosen" : "")}>
                <input type="radio" name={id + "-event"} value={info.id} checked={draft.event === info.id} onChange={() => set("event", info.id)} />
                <span>
                  <span className="hook-event-name">{info.label}</span>
                  <small>{info.about}</small>
                </span>
              </label>
            ))}
          </div>
        </section>

        <Group title="Only when" footer={tool ? "Separate patterns with commas. Leave both empty to run for every tool call. * matches within a folder, ** across folders." : "Tool and file conditions only apply to tool events."}>
          <div className="set-row stacked">
            <div className="set-label">
              <label htmlFor={id + "-tools"}>Tools</label>
              <small>Tool names, such as edit, write or bash.</small>
            </div>
            <div className="set-control">
              <input id={id + "-tools"} className="int-mono" disabled={!tool} spellCheck={false} placeholder={tool ? "edit, write" : "Any"} value={tool ? draft.tools : ""} onChange={(e) => set("tools", e.target.value)} />
            </div>
          </div>
          <div className="set-row stacked">
            <div className="set-label">
              <label htmlFor={id + "-files"}>Files</label>
              <small>Paths the tool call names, such as *.ts or src/**.</small>
            </div>
            <div className="set-control">
              <input id={id + "-files"} className="int-mono" disabled={!tool} spellCheck={false} placeholder={tool ? "*.ts, *.tsx" : "Any"} value={tool ? draft.files : ""} onChange={(e) => set("files", e.target.value)} />
            </div>
          </div>
        </Group>

        <Group title="Command" footer="Botkins sends the event as JSON on standard input. The last line the command prints, if it is JSON, is read as its answer.">
          <div className="set-row stacked">
            <div className="set-label">
              <label htmlFor={id + "-command"}>Runs in the chat's folder with your PATH and home folder, never Botkins' own keys.</label>
            </div>
            <div className="set-control">
              <textarea
                id={id + "-command"}
                className="int-mono-area hook-command-field"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                maxLength={4000}
                rows={Math.max(3, commandLines)}
                placeholder={'npx prettier --write "$FILE"'}
                value={draft.command}
                onChange={(e) => set("command", e.target.value)}
              />
            </div>
          </div>
          <div className="set-row">
            <div className="set-label">
              <label htmlFor={id + "-limit"}>Time limit</label>
              <small>Stopped after this many seconds, from 0.25 to 30.</small>
            </div>
            <div className="set-control">
              <input
                id={id + "-limit"}
                className="hook-limit"
                type="number"
                min={0.25}
                max={30}
                step={0.25}
                value={draft.timeoutSec}
                onChange={(e) => set("timeoutSec", e.target.valueAsNumber)}
              />
              <span className="hook-unit">s</span>
            </div>
          </div>
        </Group>

        {changedCommand && (
          <div className="plugin-notice hook-run-notice" role="note">
            <ShieldAlert size={16} aria-hidden="true" />
            <div>
              <strong>{hook ? "This changes what runs on " + where : "This command will run on " + where}</strong>
              <p>
                Once saved {draft.enabled ? "" : "and switched on "}it runs with your account's access {draft.event === "agentStop" ? "each time a bot finishes" : "at each " + hookEventLabel(draft.event).toLowerCase() + " event"}
                {draft.bots === "all" ? " for every bot" : ""}. Read it before you save.
              </p>
            </div>
          </div>
        )}

        <InstallBotsPicker target={target} value={draft.bots} onChange={(bots) => set("bots", bots)} disabled={busy !== ""} what="choose which bots run this hook" grouped />

        <Glass className="hook-actions" role="group" aria-label="Hook actions">
          {hook && (
            <button type="button" className="set-button danger" disabled={busy !== ""} onClick={() => void remove()}>
              <Trash2 size={14} aria-hidden="true" />
              Delete
            </button>
          )}
          <span className="hook-actions-status" role={error ? "alert" : "status"}>
            {error ? <span className="error-text">{error}</span> : note || (hook && dirty ? "Test runs the saved version." : !hook ? "Save the hook to test it." : "")}
          </span>
          <button type="button" className="set-button" disabled={!hook || busy !== ""} onClick={() => void runTest()} aria-describedby={id + "-test"}>
            <FlaskConical size={14} aria-hidden="true" />
            {busy === "test" ? "Testing…" : "Test"}
          </button>
          <button type="submit" className="set-button primary" disabled={busy !== "" || (!!hook && !dirty)}>
            {busy === "save" ? "Saving…" : hook ? "Save" : "Create hook"}
          </button>
        </Glass>
      </form>

      {test && <TestResult id={id + "-test"} result={test} />}

      {hook && (
        <Group title="History" footer={hook.runCount > (runs?.length ?? 0) ? "The latest " + (runs?.length ?? 0) + " of " + hook.runCount + " runs." : "Errors are cut to their end, with secrets replaced by [redacted]."}>
          {!runs ? (
            <Skeleton rows={2} avatar={0} label="Loading history" />
          ) : runs.length === 0 ? (
            <div className="set-row">
              <small>No runs yet. Test it, or wait for a chat to reach this event.</small>
            </div>
          ) : (
            runs.map((run) => <RunRow key={run.id} run={run} />)
          )}
        </Group>
      )}
      {dialogs.node}
    </div>
  );
}

function TestResult({ id, result }: { id: string; result: HookTestResult }) {
  const answer = result.result && Object.keys(result.result).length ? JSON.stringify(result.result, null, 2) : "";
  return (
    <section className="hook-test" id={id} aria-label="Test result" aria-live="polite">
      <div className="hook-test-head">
        <OutcomeBadge outcome={result.outcome} />
        <span>
          {hookDuration(result.ms)}
          {result.code != null ? " · exit " + result.code : ""}
          {result.outcome === "ok" && !answer ? " · no answer" : ""}
        </span>
      </div>
      {result.note && <p>{result.note}</p>}
      {answer && <pre className="plugin-command hook-pre">{answer}</pre>}
      {result.error && <pre className="plugin-command hook-pre hook-error">{result.error}</pre>}
    </section>
  );
}

function RunRow({ run }: { run: HookRun }) {
  const facts = [hookEventLabel(run.event), runTrigger(run.trigger), run.toolName, hookDuration(run.ms), run.code != null && run.outcome !== "ok" ? "exit " + run.code : ""].filter(Boolean).join(" · ");
  const more = run.error || run.note || run.result;
  const head = (
    <>
      <OutcomeBadge outcome={run.outcome} />
      <span className="hook-run-facts">{facts}</span>
      <time dateTime={new Date(run.started).toISOString()} title={new Date(run.started).toLocaleString()}>{ago(run.started)}</time>
    </>
  );
  if (!more) return <div className="set-row hook-run"><div className="hook-run-head">{head}</div></div>;
  return (
    <details className="set-row hook-run">
      <summary className="hook-run-head">
        {head}
        <ChevronRight size={14} className="hook-run-chevron" aria-hidden="true" />
      </summary>
      <div className="hook-run-body">
        {run.result && <p>Answer: {run.result}</p>}
        {run.note && <p>{run.note}</p>}
        {run.error && <pre className="plugin-command hook-pre hook-error">{run.error}</pre>}
      </div>
    </details>
  );
}
