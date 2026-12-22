import { useEffect, useId, useMemo, useState } from "react";
import { Switch as GlassSwitch } from "glisse";
import { CalendarClock, Plus } from "lucide-react";
import { GlassSegmented } from "./GlisseUI";
import { teamCan } from "./teamAccess";
import { Choices } from "./Preferences";
import { categories as goalCategories } from "./Board";
import type { Bot, Cadence, ChannelNotifyTarget, Chat, ChatSchedule, ModelChoice, PhoneLink, Run, RoutineDelivery, State } from "./types";
import ModelPicker, { ModelBadge } from "./ModelPicker";
import { listHost } from "./providers";
import { activeTargetsOnly, buildNotifyTargetView, countRemovedTargetIds, isDeviceChecked, normalizeTargets, toggleDeviceTarget, togglePersonTarget, type NotifyMode, type TargetPersonOption } from "./notifyTargets";
import { canPickChannels, ChannelTargetsPicker, useChannelDestinations } from "./ChannelTargetsPicker";
import "./routines.css";
import "./workflows.css";

const api = window.botkins;
const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/* ------------------------------------------------------------- cadence */

function clock(time: string) {
  const [h, m] = time.split(":").map(Number);
  return new Date(2000, 0, 1, h, m).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** "Weekdays at 9:00 AM". Mirrors describeCadence in desktop/routines.mjs. */
export function cadenceSummary(c?: Cadence) {
  switch (c?.kind) {
    case "once":
      return "Once on " + new Date(c.date + "T12:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) + " at " + clock(c.time);
    case "daily":
      return "Daily at " + clock(c.time);
    case "weekdays":
      return "Weekdays at " + clock(c.time);
    case "weekly":
      return (c.days.length === 7 ? "Every day" : "Weekly on " + c.days.map((d) => DAY_LABELS[d]).join(", ")) + " at " + clock(c.time);
    case "custom":
      return "Custom · " + c.cron;
    default:
      return "Scheduled";
  }
}

function every(ms: number) {
  const units: [number, string][] = [
    [86400000, "day"],
    [3600000, "hour"],
    [60000, "minute"],
    [1000, "second"],
  ];
  const [size, name] = units.find(([u]) => ms % u === 0 && ms >= u) ?? [1000, "second"];
  const n = Math.round(ms / size);
  return "Every " + (n === 1 ? name : n + " " + name + "s");
}

/** A summary for any chat schedule: routines by cadence, /every entries by interval or cron. */
export function scheduleSummary(s: ChatSchedule) {
  if (s.cadence) return cadenceSummary(s.cadence);
  const c = s.cron && cadenceFromCron(s.cron);
  if (c && c.kind !== "custom") return cadenceSummary(c);
  if (s.cron) return "Cron · " + s.cron;
  if (s.recurring && s.intervalMs) return every(s.intervalMs);
  return "Once";
}

/** Reads a cron string back into the picker when it is one of the simple shapes. */
export function cadenceFromCron(cron: string): Cadence {
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6](?:,[0-6])*)$/.exec(cron.trim().replace(/\s+/g, " "));
  if (!m || +m[1] > 59 || +m[2] > 23) return { kind: "custom", cron };
  const time = m[2].padStart(2, "0") + ":" + m[1].padStart(2, "0");
  if (m[3] === "*") return { kind: "daily", time };
  if (m[3] === "1-5") return { kind: "weekdays", time };
  return { kind: "weekly", time, days: [...new Set(m[3].split(",").map(Number))].sort() };
}

/** Panel routines need cron; this is the same compile the desktop uses. */
export function cronFromCadence(c: Cadence) {
  if (c.kind === "custom") return c.cron.trim();
  if (c.kind === "once" || c.kind === "geofence") throw new Error("Panel routines repeat on a schedule. Choose Daily, Weekdays, Weekly or Custom.");
  const [h, m] = c.time.split(":").map(Number);
  return m + " " + h + " * * " + (c.kind === "weekly" ? c.days.join(",") : c.kind === "daily" ? "*" : "1-5");
}

const pad = (n: number) => String(n).padStart(2, "0");
function tomorrow() {
  const d = new Date(Date.now() + 86400000);
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
}

const KINDS: [Cadence["kind"], string][] = [
  ["once", "Once"],
  ["daily", "Daily"],
  ["weekdays", "Weekdays"],
  ["weekly", "Weekly"],
  ["custom", "Custom"],
  ["geofence", "Place"],
];

/** Once, Daily, Weekdays, Weekly, Custom, or Place (owner geofence). Switching keeps the time. */
export function CadencePicker({
  value,
  onChange,
  allowOnce = true,
  allowGeofence = false,
}: {
  value: Cadence;
  onChange: (c: Cadence) => void;
  allowOnce?: boolean;
  allowGeofence?: boolean;
}) {
  const time = "time" in value ? value.time : "09:00";
  const pick = (kind: Cadence["kind"]) => {
    if (kind === value.kind) return;
    if (kind === "once") onChange({ kind, date: tomorrow(), time });
    else if (kind === "weekly") onChange({ kind, time, days: [new Date().getDay()] });
    else if (kind === "custom") onChange({ kind, cron: value.kind === "once" || value.kind === "geofence" ? "0 9 * * *" : cronFromCadence(value) });
    else if (kind === "geofence") onChange({ kind, label: "Home", event: "enter" });
    else onChange({ kind, time });
  };
  return (
    <fieldset className="cadence">
      <legend>Repeats</legend>
      <GlassSegmented
        aria-label="Repeats"
        value={value.kind}
        items={KINDS.filter(([k]) => (allowOnce || k !== "once") && (allowGeofence || value.kind === "geofence" || k !== "geofence")).map(([k, label]) => ({ value: k, label }))}
        onValueChange={(next) => pick(next as Cadence["kind"])}
      />
      {value.kind === "weekly" && (
        <div className="daypicker" role="group" aria-label="Days">
          {DAY_LABELS.map((d, i) => (
            <button
              type="button"
              key={d}
              aria-pressed={value.days.includes(i)}
              aria-label={d}
              onClick={() => {
                const days = value.days.includes(i) ? value.days.filter((x) => x !== i) : [...value.days, i].sort();
                if (days.length) onChange({ ...value, days });
              }}
            >
              {d.slice(0, 2)}
            </button>
          ))}
        </div>
      )}
      <div className="cadence-fields">
        {value.kind === "once" && (
          <label>
            Date
            <input type="date" required value={value.date} onChange={(e) => onChange({ ...value, date: e.target.value })} />
          </label>
        )}
        {value.kind === "geofence" ? (
          <>
            <label>
              Place name
              <input
                required
                value={value.label}
                placeholder="Home"
                onChange={(e) => onChange({ ...value, label: e.target.value })}
              />
            </label>
            <label>
              Transition
              <select
                value={value.event}
                onChange={(e) => onChange({ ...value, event: e.target.value as "enter" | "exit" | "both" })}
              >
                <option value="enter">When arriving</option>
                <option value="exit">When leaving</option>
                <option value="both">Arriving or leaving</option>
              </select>
            </label>
          </>
        ) : value.kind !== "custom" ? (
          <label>
            Time
            <input type="time" required value={value.time} onChange={(e) => onChange({ ...value, time: e.target.value })} />
          </label>
        ) : (
          <label className="wide">
            Cron schedule
            <input
              required
              value={value.cron}
              spellCheck={false}
              placeholder="0 9 * * 1-5"
              onChange={(e) => onChange({ kind: "custom", cron: e.target.value })}
            />
            <small>Minute · hour · day of month · month · weekday</small>
          </label>
        )}
      </div>
    </fieldset>
  );
}

const zones = (() => {
  try {
    return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return [];
  }
})();
export function ZoneInput({ value, onChange }: { value: string; onChange: (z: string) => void }) {
  return (
    <label>
      Time zone
      <input list="routine-zones" required value={value} spellCheck={false} onChange={(e) => onChange(e.target.value)} />
      <datalist id="routine-zones">
        {zones.map((z) => (
          <option key={z} value={z} />
        ))}
      </datalist>
    </label>
  );
}

/* ------------------------------------------------------------- destination */

type Destination = RoutineDelivery["to"];
const DESTINATIONS: { id: Destination; name: string; note: string }[] = [
  { id: "none", name: "No output", note: "Runs quietly. No reply, no alert." },
  { id: "routine", name: "Its own chat", note: "Results stay in this flow's chat." },
  { id: "chat", name: "Chat with the bot", note: "Also sent as an unread message from the bot." },
  { id: "feed", name: "Feed", note: "Also posted to Feed on Today." },
  { id: "idea", name: "Ideas", note: "Also posted to Ideas on Today." },
  { id: "goal", name: "Goals", note: "Also posted to Goals on Today." },
];

/** A few words for where a routine's result goes, or "" for its own chat. */
export function deliveryLabel(d?: RoutineDelivery) {
  const to = d?.to;
  if (!to || to === "routine") return "";
  if (to === "none") return "No output";
  return "Result to " + { chat: "chat", feed: "Feed", idea: "Ideas", goal: "Goals" }[to];
}

/** A bot's chats that can take a routine's result: its own ordinary chats, not routine, group or panel chats. */
function deliveryChats(state: State, botId: string) {
  return state.chats
    .filter((c) => c.botId === botId && !c.botIds && !c.panelId && !c.archived && !c.schedules?.some((s) => s.routine))
    .sort((a, b) => b.time - a.time);
}

/* ------------------------------------------------------------- model */

export type RoutineItem = { chat: Chat; entry: ChatSchedule; bot?: Bot; last?: Run; running: boolean };

export function routineItems(state: State, botId?: string): RoutineItem[] {
  const items: RoutineItem[] = [];
  for (const chat of state.chats)
    for (const entry of chat.schedules ?? [])
      if (entry.routine && (!botId || chat.botId === botId))
        items.push({
          chat,
          entry,
          bot: state.bots.find((b) => b.id === chat.botId),
          last: state.runs.find((r) => r.chatId === chat.id && r.scheduleId === entry.id),
          running: state.streams[chat.id] !== undefined,
        });
  return items;
}
/** Every enabled routine and chat schedule with a next run, soonest first. Work lists these as Upcoming. */
export function upcomingRuns(state: State) {
  const out: { chat: Chat; entry: ChatSchedule; bot?: Bot; at: number }[] = [];
  for (const chat of state.chats)
    for (const entry of chat.schedules ?? [])
      if (entry.enabled !== false && entry.nextAt != null)
        out.push({ chat, entry, bot: state.bots.find((b) => b.id === chat.botId), at: entry.nextAt });
  return out.sort((a, b) => a.at - b.at);
}

/** "Today, 9:00 AM", "Tomorrow, 9:00 AM" or "Wed, Nov 18, 9:00 AM". */
export function whenLabel(t: number) {
  const d = new Date(t),
    today = new Date();
  const dayDiff = Math.round(
    (new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() -
      new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) /
      86400000,
  );
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (dayDiff === 0) return "Today, " + time;
  if (dayDiff === 1) return "Tomorrow, " + time;
  if (dayDiff === -1) return "Yesterday, " + time;
  return (
    d.toLocaleDateString(undefined, {
      weekday: Math.abs(dayDiff) < 7 ? "short" : undefined,
      month: "short",
      day: "numeric",
      year: d.getFullYear() === today.getFullYear() ? undefined : "numeric",
    }) +
    ", " +
    time
  );
}

/* ------------------------------------------------------------- editor */

/** The manual editor for a schedule. Flows draws the page around it. */
export function RoutineEditor({
  state,
  item,
  phoneLink,
  botId,
  fail,
  done,
}: {
  state: State;
  item?: RoutineItem;
  phoneLink: PhoneLink | null;
  botId: string;
  fail: (e: unknown) => void;
  done: (id?: string) => void;
}) {
  const followUpId = useId();
  const notifyId = useId();
  const readyTasksId = useId();
  const deleteAfterRunId = useId();
  const lightContextId = useId();
  const [bot, setBot] = useState(item?.chat.botId ?? botId);
  const [name, setName] = useState(item?.entry.name ?? "");
  const [prompt, setPrompt] = useState(item?.entry.prompt ?? "");
  // What runs: the instructions as a bot's turn, or a script with no model ("routine-scripts-v1").
  // A computer this window reaches over the link may be older, and a team member never writes a script.
  const using = state.remote?.using;
  const scriptsAllowed = (!using || !!using.capabilities?.includes("routine-scripts-v1")) && !using?.member;
  const modelsAllowed = !using || !!using.capabilities?.includes("routine-models-v1");
  const selfDestructAllowed = !using || !!using.capabilities?.includes("routine-self-destruct-v1");
  const lightContextAllowed = !using || !!using.capabilities?.includes("routine-light-context-v1");
  const [runs, setRuns] = useState<"instructions" | "script">(item?.entry.script ? "script" : "instructions");
  const [script, setScript] = useState(item?.entry.script ?? "");
  const [followUp, setFollowUp] = useState(item?.entry.followUp === true);
  // The routine's own model; undefined uses the Default routines model.
  const [model, setModel] = useState<ModelChoice | undefined>(item?.chat.model);
  const [allowReadyTasks, setAllowReadyTasks] = useState(item?.entry.allowReadyTasks === true);
  const [deleteAfterRun, setDeleteAfterRun] = useState(item?.entry.deleteAfterRun === true);
  const [lightContext, setLightContext] = useState(item?.entry.lightContext === true);
  // The owner's Channel Hooks as notification destinations ("channel-notify-v1").
  const channelsAllowed = canPickChannels(state);
  const savedChannels = item?.entry.notifyChannels ?? [];
  const [channels, setChannels] = useState<ChannelNotifyTarget[]>(savedChannels);
  const channelDestinations = useChannelDestinations(channelsAllowed, bot);
  const channelsChanged = JSON.stringify(channels) !== JSON.stringify(savedChannels);
  const scripted = runs === "script";
  const needsPrompt = !scripted || followUp;
  const selectedBot = state.bots.find((b) => b.id === bot);
  const botName = selectedBot?.name ?? "the bot";
  const routinesDefault = state.settings.routineModel ?? selectedBot?.model ?? state.settings.model;
  const [cadence, setCadence] = useState<Cadence>(item?.entry.cadence ?? { kind: "weekdays", time: "09:00" });
  const [zone, setZone] = useState(item?.entry.timezone ?? localZone());
  const noOutputAllowed = !state.remote?.using || state.remote.using.capabilities?.includes("routine-no-output-v1");
  // New desktop routines are quiet by default. A saved routine without deliver is the
  // historical routine-chat default and must remain that way when it is edited.
  const [to, setTo] = useState<Destination>(item ? (item.entry.deliver?.to ?? "routine") : noOutputAllowed ? "none" : "routine");
  // Keep a saved silent choice visible even when an older remote host no longer
  // advertises the capability. New silent choices remain gated by that host.
  const destinations = noOutputAllowed || to === "none" ? DESTINATIONS : DESTINATIONS.filter((destination) => destination.id !== "none");
  // A chat chosen earlier that has since gone falls back to the latest chat.
  const [chatId, setChatId] = useState(item?.entry.deliver?.chatId ?? "");
  const [category, setCategory] = useState(item?.entry.deliver?.category ?? "other");
  // Routine notifications: Everyone, Specific people/devices ("routine-notify-targets-v1"), or Quiet.
  const targetView = useMemo(() => buildNotifyTargetView(state, bot, phoneLink), [state, bot, phoneLink]);
  const [notifyMode, setNotifyMode] = useState<NotifyMode>(() =>
    item?.entry.notify === false ? "quiet" : item?.entry.notifyTargets ? "specific" : "everyone",
  );
  const [targets, setTargets] = useState<{ people: string[]; devices: string[] }>(() => normalizeTargets(item?.entry.notifyTargets));
  const effectiveNotifyMode: NotifyMode = to === "none" ? "quiet" : notifyMode;
  const activeTargets = useMemo(() => activeTargetsOnly(targets, targetView), [targets, targetView]);
  const removedTargetCount = useMemo(() => countRemovedTargetIds(targets, targetView), [targets, targetView]);
  const specificEmpty = targetView.canTarget && effectiveNotifyMode === "specific" && activeTargets.people.length === 0 && activeTargets.devices.length === 0;
  const chats = deliveryChats(state, bot);
  const picked = chats.some((c) => c.id === chatId) ? chatId : "";
  const [preview, setPreview] = useState<{ text: string; error?: boolean }>({ text: "" });
  const [saving, setSaving] = useState(false);
  const key = useMemo(() => JSON.stringify([cadence, zone]), [cadence, zone]);
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      api
        .previewCadence(cadence, zone)
        .then((p) => live && setPreview({ text: "Next run " + whenLabel(p.nextAt) }))
        .catch((e) => live && setPreview({ text: String(e.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""), error: true }));
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [key]);
  return (
    <form
      className="routine-editor"
      onSubmit={async (e) => {
        e.preventDefault();
        if (specificEmpty) return;
        setSaving(true);
        try {
          const deliver: RoutineDelivery | null =
            to === "routine" ? null : to === "chat" ? { to, ...(picked && { chatId: picked }) } : to === "goal" ? { to, category } : { to };
          // A model is sent only when it changed, so an edit never waits on the model list for nothing.
          const modelChanged = JSON.stringify(model ?? null) !== JSON.stringify(item?.chat.model ?? null);
          const notify = effectiveNotifyMode !== "quiet";
          const data = {
            name: name.trim(),
            prompt: prompt.trim(),
            cadence,
            timezone: zone.trim(),
            deliver,
            notify,
            ...(targetView.canTarget
              ? { notifyTargets: effectiveNotifyMode === "specific" ? activeTargets : null }
              : {}),
            ...(scripted ? { script, followUp } : item?.entry.script ? { script: null } : {}),
            ...(!using?.member && { allowReadyTasks }),
            ...(selfDestructAllowed && cadence.kind === "once"
              ? { deleteAfterRun }
              : item?.entry.deleteAfterRun
                ? { deleteAfterRun: false }
                : {}),
            ...(lightContextAllowed ? { lightContext } : {}),
            ...(channelsAllowed && (item ? channelsChanged : channels.length > 0) && { notifyChannels: channels.length ? channels : null }),
            ...(modelsAllowed && modelChanged && { model: model ?? null }),
          };
          if (item) {
            await api.updateRoutine(item.chat.id, data);
            done();
          } else done(await api.createRoutine({ botId: bot, ...data }));
        } catch (err) {
          fail(err);
        } finally {
          setSaving(false);
        }
      }}
    >
      {/* The fields in the phone's groups: what it is, what it does, when, and where the result goes. */}
      <section className="page-section" aria-label="Flow">
        <h2 className="group-label">What it is</h2>
        <div className="group padded routine-form">
          <label>
            Bot
            <select value={bot} disabled={!!item} onChange={(e) => setBot(e.target.value)}>
              {state.bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
            {item && <small>To use another bot, copy the flow to it.</small>}
          </label>
          <label>
            Name
            <input required maxLength={80} value={name} placeholder="Morning inbox check" onChange={(e) => setName(e.target.value)} />
          </label>
          {(scriptsAllowed || scripted) && (
            <fieldset className="cadence routine-runs">
              <legend>What runs</legend>
              <Choices
                label="What runs"
                value={runs}
                options={[
                  { id: "instructions", name: "Instructions" },
                  { id: "script", name: "Script" },
                ]}
                onChange={setRuns}
              />
              <small className="muted">
                {scripted
                  ? 'No model by default. Add a follow-up for changes and print {"wakeAgent":false} on the last line when nothing changed.'
                  : "Each run uses a model. For status checks, use a script. To start on an event, make a flow with steps."}
              </small>
            </fieldset>
          )}
        </div>
      </section>
      <section className="page-section">
        <h2 className="group-label">What it does</h2>
        <div className="group padded routine-form">
          {scripted ? (
            <>
              <label>
                Script
                <textarea
                  className="routine-script"
                  required
                  rows={6}
                  maxLength={20000}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  value={script}
                  placeholder={"df -h /\nls ~/Downloads | wc -l"}
                  onChange={(e) => setScript(e.target.value)}
                />
                <small className="muted">Runs in {botName}'s folder (10 min limit).</small>
              </label>
              <div className="routine-followup">
                <div className="routine-notify">
                  <GlassSwitch id={followUpId} aria-label="Follow-up action" checked={followUp} onCheckedChange={setFollowUp} />
                  <label htmlFor={followUpId}>
                    Follow-up action
                    <small className="muted">Passes script output to {botName} with these instructions.</small>
                  </label>
                </div>
                {followUp && (
                  <>
                    <label>
                      Instructions
                      <textarea
                        required
                        rows={4}
                        maxLength={4000}
                        value={prompt}
                        placeholder="Explain what changed and what I should do next."
                        onChange={(e) => setPrompt(e.target.value)}
                      />
                    </label>
                    <small className="counter" aria-live="off">
                      {prompt.length.toLocaleString()} / 4,000
                    </small>
                    {modelsAllowed && <RoutineModel key={bot} bot={selectedBot} value={model} inherited={routinesDefault} change={setModel} hostId={listHost(state, selectedBot?.hostId)} />}
                  </>
                )}
              </div>
            </>
          ) : (
            <>
              <label>
                Instructions
                <textarea
                  required
                  rows={5}
                  maxLength={4000}
                  value={prompt}
                  placeholder="Summarize anything new in my inbox and remind me of today's deadlines."
                  onChange={(e) => setPrompt(e.target.value)}
                />
              </label>
              <small className="counter" aria-live="off">
                {prompt.length.toLocaleString()} / 4,000
              </small>
              {modelsAllowed && <RoutineModel key={bot} bot={selectedBot} value={model} inherited={routinesDefault} change={setModel} hostId={listHost(state, selectedBot?.hostId)} />}
            </>
          )}
        </div>
      </section>
      <section className="page-section" aria-label="Schedule">
        <h2 className="group-label">Schedule</h2>
        <div className="group padded routine-form">
          <CadencePicker
            value={cadence}
            onChange={setCadence}
            allowGeofence={state.remote?.using?.member !== true && (!state.remote?.using || !!state.remote.using.capabilities?.includes("geofences-v1"))}
          />
          <ZoneInput value={zone} onChange={setZone} />
          <p className={"routine-preview" + (preview.error ? " danger" : "")} role="status">
            <CalendarClock size={15} />
            {cadenceSummary(cadence)}
            {preview.text ? " · " + preview.text : ""}
          </p>
        </div>
      </section>
      <section className="page-section" aria-label="Result">
        <h2 className="group-label">Result</h2>
        <div className="group padded routine-form">
          <fieldset className="cadence routine-deliver">
            <legend>Send result to</legend>
            <Choices label="Send result to" value={to} options={destinations} onChange={setTo} />
            {to === "chat" && chats.length > 1 && (
              <label className="routine-deliver-field">
                Chat
                <select value={picked} onChange={(e) => setChatId(e.target.value)}>
                  <option value="">Latest chat</option>
                  {chats.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {to === "goal" && (
              <label className="routine-deliver-field">
                Category
                <select value={category} onChange={(e) => setCategory(e.target.value)}>
                  {goalCategories.map((c) => (
                    <option key={c} value={c}>
                      {c[0].toUpperCase() + c.slice(1)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <small className="muted">{destinations.find((d) => d.id === to)?.note}</small>
          </fieldset>
          {targetView.canTarget ? (
            <fieldset className="cadence routine-notify-fieldset" disabled={to === "none"}>
              <legend>Notifications</legend>
              <Choices
                label="Notifications"
                value={effectiveNotifyMode}
                options={[
                  { id: "everyone", name: "Everyone" },
                  { id: "specific", name: "Specific" },
                  { id: "quiet", name: "Quiet" },
                ]}
                onChange={(mode) => setNotifyMode(mode)}
              />
              <small className="muted">
                {to === "none"
                  ? "With no output, it never publishes or notifies."
                  : effectiveNotifyMode === "everyone"
                    ? "Alerts everyone who can see this flow."
                    : effectiveNotifyMode === "quiet"
                      ? "No alerts. The result still goes where you chose."
                      : "Choose who gets an alert when a run finishes."}
              </small>
              {to !== "none" && effectiveNotifyMode === "specific" && (
                <NotifyTargetPicker
                  people={targetView.people}
                  targets={targets}
                  removedCount={removedTargetCount}
                  empty={specificEmpty}
                  onTogglePerson={(person) => setTargets((prev) => togglePersonTarget(prev, person))}
                  onToggleDevice={(person, deviceId) => setTargets((prev) => toggleDeviceTarget(prev, person, deviceId))}
                />
              )}
            </fieldset>
          ) : (
            <div className="routine-notify">
              <GlassSwitch
                id={notifyId}
                aria-label="Notify me when a run finishes"
                checked={effectiveNotifyMode !== "quiet"}
                disabled={to === "none"}
                onCheckedChange={(on) => setNotifyMode(on ? "everyone" : "quiet")}
              />
              <label htmlFor={notifyId}>
                Notify me when a run finishes
                <small className="muted">
                  {to === "none"
                    ? "With no output, it never notifies."
                    : effectiveNotifyMode !== "quiet"
                      ? "Alerts on desktop and paired phone."
                      : "Runs quietly without alerts."}
                </small>
              </label>
            </div>
          )}
          {channelsAllowed && (
            <fieldset className="cadence routine-notify-fieldset" disabled={to === "none" || effectiveNotifyMode === "quiet"}>
              <legend>Channels</legend>
              <small className="muted">
                {to === "none" || effectiveNotifyMode === "quiet"
                  ? "A quiet flow sends nothing to a channel."
                  : "Also send the result to these conversations. Quiet hours apply."}
              </small>
              <ChannelTargetsPicker destinations={channelDestinations.list} loaded={channelDestinations.loaded} value={channels} onChange={setChannels} />
            </fieldset>
          )}
          {selfDestructAllowed && cadence.kind === "once" && (
            <div className="routine-notify">
              <GlassSwitch
                id={deleteAfterRunId}
                aria-label="Delete after running"
                checked={deleteAfterRun}
                onCheckedChange={setDeleteAfterRun}
              />
              <label htmlFor={deleteAfterRunId}>
                Delete after running
                <small className="muted">
                  Removes this one-time flow once its result is delivered.
                </small>
              </label>
            </div>
          )}
          {lightContextAllowed && (!scripted || followUp) && (
            <div className="routine-notify">
              <GlassSwitch
                id={lightContextId}
                aria-label="Run with light context"
                checked={lightContext}
                onCheckedChange={setLightContext}
              />
              <label htmlFor={lightContextId}>
                Run with light context
                <small className="muted">
                  Skips {botName}'s profile files and memory for faster, smaller turns.
                </small>
              </label>
            </div>
          )}
          {!using?.member && (
            <div className="routine-notify">
              <GlassSwitch
                id={readyTasksId}
                aria-label="Allow creating Ready tasks"
                checked={allowReadyTasks}
                onCheckedChange={setAllowReadyTasks}
              />
              <label htmlFor={readyTasksId}>
                Allow creating Ready tasks
                <small className="muted">
                  Starts follow-up tasks automatically instead of placing them in Later.
                </small>
              </label>
            </div>
          )}
        </div>
      </section>
      <p className="group-foot routine-cost">
          {scripted ? (followUp ? "Script runs locally; follow-up uses one model turn." : "Script runs locally without a model.") : "Each run uses one model turn."}
        </p>
      <div className="routine-save">
        <button type="button" className="btn" onClick={() => done()}>
          Cancel
        </button>
        <button className="btn primary" disabled={saving || specificEmpty || !name.trim() || (needsPrompt && !prompt.trim()) || (scripted && !script.trim())}>
          {saving ? "Saving…" : item ? "Save flow" : "Create flow"}
        </button>
      </div>
    </form>
  );
}

function NotifyTargetPicker({
  people,
  targets,
  removedCount,
  empty,
  onTogglePerson,
  onToggleDevice,
}: {
  people: TargetPersonOption[];
  targets: { people: string[]; devices: string[] };
  removedCount: number;
  empty: boolean;
  onTogglePerson: (person: TargetPersonOption) => void;
  onToggleDevice: (person: TargetPersonOption, deviceId: string) => void;
}) {
  return (
    <div className="routine-target-picker" role="group" aria-label="Notification recipients">
      {removedCount > 0 && (
        <p className="routine-target-note" role="status">
          {removedCount === 1
            ? "1 removed recipient is skipped. Saving cleans it up."
            : `${removedCount} removed recipients are skipped. Saving cleans them up.`}
        </p>
      )}
      {people.map((person) => {
        const allChecked = targets.people.includes(person.id);
        const someDevicesChecked = !allChecked && person.devices.some((d) => targets.devices.includes(d.id));
        return (
          <div className="routine-target-group" key={person.id}>
            <label className="routine-target-row routine-target-person">
              <input
                type="checkbox"
                checked={allChecked}
                ref={(el) => {
                  if (el) el.indeterminate = someDevicesChecked;
                }}
                onChange={() => onTogglePerson(person)}
              />
              <span className="routine-target-label">
                <strong>{person.name}</strong>
                {person.isMe && <span className="routine-target-tag">You</span>}
                {!person.isMe && person.isOwner && <span className="routine-target-tag">Owner</span>}
                {person.devices.length > 0 && <small className="muted">All devices</small>}
              </span>
            </label>
            {person.devices.length > 0 && (
              <div className="routine-target-devices">
                {person.devices.map((device) => (
                  <label className="routine-target-row routine-target-device" key={device.id}>
                    <input
                      type="checkbox"
                      checked={isDeviceChecked(targets, person, device.id)}
                      onChange={() => onToggleDevice(person, device.id)}
                    />
                    <span className="routine-target-label">
                      <span>{device.name}</span>
                      {!device.canNotify && (
                        <span className="routine-target-pill">
                          {device.kind === "host" ? "Alerts off" : "Push off"}
                        </span>
                      )}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>
        );
      })}
      {empty && (
        <p className="routine-target-error" role="alert">
          Choose at least one person or device, or switch to Quiet.
        </p>
      )}
    </div>
  );
}

/** A routine's model and thinking, with the app's own picker; the choice is saved with the routine. */
function RoutineModel({ bot, value, inherited, change, hostId }: { bot?: Bot; value?: ModelChoice; inherited?: ModelChoice; change: (choice: ModelChoice | undefined) => void; hostId?: string }) {
  return (
    <div className="routine-model">
      {/* The routine runs on its bot's computer, with that computer's models. */}
      <ModelPicker scope="routine" id={null} bot={bot} value={value} inherited={inherited} onChange={change} hostId={hostId} />
    </div>
  );
}

/* ------------------------------------------------------------- bot page */

/** The flows with a schedule on a bot page. */
export function BotRoutines({ state, bot, open }: { state: State; bot: Bot; open: (target: { id?: string; botId?: string; create?: boolean }) => void }) {
  const items = routineItems(state, bot.id).sort((a, b) => (a.entry.nextAt ?? Infinity) - (b.entry.nextAt ?? Infinity));
  return (
    <section className="profile-card bot-routines">
      <div className="sectionhead">
        <h2>Flows</h2>
        <button className="textbutton" disabled={!teamCan(state, "routines", "create") || !teamCan(state, "chats")} onClick={() => open({ botId: bot.id, create: true })}>
          <Plus size={14} />
          New flow
        </button>
      </div>
      {items.length ? (
        <>
          {items.slice(0, 4).map((i) => (
            <button key={i.chat.id} className="bot-routine" onClick={() => open({ id: i.chat.id })}>
              <CalendarClock size={15} />
              <span className="rowtext">
                <strong>{i.entry.name}</strong>
                <small>
                  {cadenceSummary(i.entry.cadence)}
                  {i.entry.enabled === false ? " · Paused" : i.entry.nextAt == null ? " · Finished" : ""}
                </small>
              </span>
            </button>
          ))}
          {items.length > 4 && (
            <button className="secondary" onClick={() => open({ botId: bot.id })}>
              See all {items.length} flows
            </button>
          )}
        </>
      ) : (
        <p className="muted">No flows yet. Ask {bot.name} to do something on a schedule, or create one.</p>
      )}
    </section>
  );
}
