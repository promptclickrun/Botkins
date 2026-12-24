// A bot's Proactive agent (experimental), on the bot's page. One bot looks out for several people
// ("proactive-team-v1"): each has their own alerts, and nobody sees another person's. Nothing runs until the setup
// steps are finished ("Set up"). The owner changes everything; a member whose role manages the bot changes what its
// people share; any other member the bot looks out for changes only their own alerts. The computer checks the same
// (desktop/link/proactive-rules.mjs), and its switch (Settings › Experimental) pauses every bot.
// The phone has the same card (mobile/src/features/bots/BotProactive.tsx), in the same words.
import { useEffect, useId, useState } from "react";
import { Switch } from "glisse";
import { personLine, PREFERENCES_HELP, PREFERENCES_TITLE, proactiveStanding, WIZARD, type ProactiveViewer } from "../desktop/link/proactive-words.mjs";
import { ProfileFileEditor } from "./BotProfileFiles";
import { hasProactiveTeam } from "./AlertActions";
import { remoteHostFor } from "./BotLearning";
import { useAsk } from "./Pages";
import ProactiveSetup from "./ProactiveSetup";
import { More, errorText } from "./SettingsRows";
import { memberTeam, teamCan } from "./teamAccess";
import { logWords } from "./shared/proactiveLog";
import { ACTIVE_HOURS_CAPABILITY, ACTIVE_HOURS_HELP, activeHoursOf, activeHoursPatch, activeHoursWords, alertsTodayWords, checkNowState, checkStatusOf, checkStatusWords, DAY_LABELS, toggleDay, type ProactiveActiveHours } from "./shared/proactiveHours";
import { detectClientTimeZone } from "./shared/timezones";
import type { Bot, ProactiveBot, ProactiveBotSettings, ProactiveLog, ProactivePatch, ProactivePerson, ProactiveWatch, State } from "./types";
import "./records.css";
import "./access.css";
import "./routines.css";

const api = window.botkins;

export const PROACTIVE_DEFAULTS: ProactiveBotSettings = { enabled: false, setUp: false, every: 30, sweepHours: 3, maxPerDay: 6, deliver: "chat", watch: ["runs", "tasks", "requests", "context"], instructions: "", people: {} };
const EVERY = [15, 30, 60, 120];
const SWEEP = [0, 1, 2, 3, 6, 12];
const CAP = [3, 6, 10, 20];
const WATCH: { id: ProactiveWatch; label: string; help: string }[] = [
  { id: "context", label: "Personal context", help: "Wake when goals, memories or your conversations with this bot change." },
  { id: "runs", label: "Failed flows and stopped replies", help: "A run that ended needing you, or stopped with steps left." },
  { id: "tasks", label: "Tasks waiting on you", help: "In Review or Blocked for more than four hours." },
  { id: "requests", label: "Unanswered requests", help: "An approval or question open for more than 15 minutes." },
];
const minutes = (m: number) => (m < 60 ? m + " minutes" : m / 60 + (m === 60 ? " hour" : " hours"));

/** Whether the computer this window uses has per-bot Proactive agents ("proactive-agent-v2"). */
export const hasProactive = (state: State) => !state.remote?.using || !!state.remote.using.capabilities?.includes("proactive-agent-v2");
/** Unified profiles can belong to a different version of the app than the window. */
export function hasActiveHours(state: State, bot: Pick<Bot, "hostId">) {
  const host = remoteHostFor(state, bot);
  return host === undefined || !!host?.capabilities?.includes(ACTIVE_HOURS_CAPABILITY);
}

/** A bot's agent as set, with the usual settings for what it leaves out. */
export const proactiveOf = (entry?: ProactiveBot): ProactiveBotSettings & ProactiveBot => ({ ...PROACTIVE_DEFAULTS, ...entry, people: { ...entry?.people } });

/** Who is looking at this window: "owner", or the member's id, and whether their role manages bots. */
export function proactiveViewer(state: State): ProactiveViewer {
  const member = memberTeam(state);
  return { id: member ? member.me.memberId : "owner", name: member?.me.name, manages: teamCan(state, "agents", "manage") };
}
/** Whether the bot's Proactive card has anything for this person: a role that manages bots, or someone the bot looks out for. */
export const showsProactive = (state: State, bot: Bot) => {
  const viewer = proactiveViewer(state);
  return hasProactive(state) && (viewer.manages || !!state.proactive?.bots[bot.id]?.people?.[viewer.id]);
};

/** Where the bot's agent stands for the person looking, as Edit bot's row says it. */
export function proactiveWord(state: State, bot: Bot) {
  const standing = proactiveStanding(state.proactive, state.proactive?.bots[bot.id], proactiveViewer(state).id);
  return { setup: "Not set up", on: "On", paused: "Paused", off: "Off", "mine-off": "Off", out: undefined }[standing as string];
}

/** The bot page's Proactive card. `setUpNow` opens the setup steps as the card appears (the shell's `proactiveSetup`). */
export default function BotProactive({
  state,
  bot,
  setUpNow,
}: {
  state: State;
  bot: Bot;
  setUpNow?: boolean;
}) {
  const learning = !state.remote?.using || state.remote.using.capabilities?.includes("proactive-learning-v1");
  // The rules are the bot's PROACTIVE_PREFERENCES.md, which only the owner edits whole. A computer from before it keeps the rules box.
  const preferences = !state.remote?.using || state.remote.using.capabilities?.includes("bot-profile-files-v1");
  const teams = hasProactiveTeam(state);
  const entry = state.proactive?.bots[bot.id];
  const p = proactiveOf(entry);
  const viewer = proactiveViewer(state);
  const me = viewer.id;
  const owner = me === "owner";
  const shared = owner || viewer.manages;
  const mine: ProactivePerson | undefined = p.people?.[me];
  const [error, setError] = useState("");
  const baseId = useId();
  const dialogs = useAsk();
  const [instructions, setInstructions] = useState(p.instructions);
  useEffect(() => setInstructions(p.instructions), [p.instructions]);
  const [settingUp, setSettingUp] = useState(setUpNow === true && shared && teams);
  const set = (patch: ProactivePatch | null) => {
    setError("");
    void api.setBotProactive(bot.id, patch).catch((e) => setError(errorText(e)));
  };
  const forget = async () => {
    const yes = await dialogs.ask({ title: "Forget " + bot.name + "'s Proactive settings?", body: "This removes everyone's alerts, planned follow-ups and everything it learned from ratings.", confirm: "Forget", danger: true });
    if (yes) set(null);
  };
  const routine = p.chatId ? state.chats.find((c) => c.id === p.chatId) : undefined;
  const description = learning
    ? bot.name + " uses your goals" + (owner ? ", past conversations and saved memory" : " and past conversations") + " to find what you could do next, and offers to do it."
    : bot.name + " checks for changes and tells you what needs your attention.";
  const running = !!p.chatId && state.streams[p.chatId] !== undefined;
  const standing = proactiveStanding(state.proactive, entry, me);
  const paused = standing === "paused";
  const log: ProactiveLog[] = p.log ?? [];
  // Active hours and the next check ("proactive-active-hours-v1"). An older computer neither saves nor sends them.
  const hoursSupported = hasActiveHours(state, bot);
  const hours = activeHoursOf(p.activeHours);
  const status = hoursSupported ? checkStatusOf(p.checkStatus) : undefined;
  const now = Date.now();
  const next = checkStatusWords(status, now, detectClientTimeZone());
  const alerts = alertsTodayWords(p.pings, p.maxPerDay, p.alertPolicy);
  const checkNow = checkNowState(standing, hoursSupported ? hours : undefined, status, now);
  const setHours = (change: Partial<ProactiveActiveHours>) => {
    const patch = activeHoursPatch(hours, change);
    if ("error" in patch) return setError(patch.error);
    set(patch);
  };
  const watched = p.watch.filter((w) => learning || w !== "context");
  const watches = WATCH.filter((w) => (learning || w.id !== "context") && (owner || w.id !== "tasks"));
  const names = new Map((state.team?.people ?? []).map((person) => [person.id, person.name]));
  const nameOf = (person: string) => (person === me ? "You" : (names.get(person) ?? (person === "owner" ? "Owner" : "A member")));
  const others = Object.entries(p.people ?? {}).filter(([person]) => person !== me);
  const choose = (person: string, value: string) => set({ people: { [person]: value === "remove" ? null : { on: value !== "off", ...(value !== "off" && { notify: value === "notified" }) } } });
  const setup = settingUp && <ProactiveSetup state={state} bot={bot} entry={entry} viewer={viewer} watches={watches} close={() => setSettingUp(false)} />;
  const head = <p className="muted">{description}</p>;
  /** Removing someone, or yourself, also drops what it learned, so each asks first. */
  const remove = async (person: string) => {
    const yes = await dialogs.ask({ title: "Stop looking out for " + nameOf(person) + "?", body: "Their alerts stop, and what " + bot.name + " learned for them is removed.", confirm: "Remove", danger: true });
    if (yes) choose(person, "remove");
  };
  const leave = async () => {
    const yes = await dialogs.ask({ title: "Stop " + bot.name + " looking out for you?", body: "Your alerts stop, and what it learned for you is removed.", confirm: "Stop", danger: true });
    if (yes) set(null);
  };
  if (!teams)
    return (
      <section className="profile-card bot-proactive" aria-label="Proactive">
        {head}
        <p className="muted">Update the app on your computer.</p>
      </section>
    );
  if (standing === "setup")
    return (
      <section className="profile-card bot-proactive" aria-label="Proactive">
        {head}
        <p className="muted">{shared ? WIZARD.waiting : "The owner hasn't set this up yet."}</p>
        <div className="profile-save">
          {shared && (
            <button type="button" className="primary" onClick={() => setSettingUp(true)}>
              {WIZARD.setUp}
            </button>
          )}
          {owner && entry && (
            <button type="button" className="textbutton" onClick={() => void forget()}>
              Forget settings…
            </button>
          )}
        </div>
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
        {setup}
        {dialogs.node}
      </section>
    );
  return (
    <section className="profile-card bot-proactive" aria-label="Proactive">
      {head}
      {(routine || (mine && status)) && (
        <div className="proactive-status">
          <strong>{alerts.line}</strong>
          {next && <span>{next.line}</span>}
          {hoursSupported && standing === "on" && !status?.paused && alerts.note && <small>{alerts.note}</small>}
          {routine && (
            <div className="profile-save">
              <button type="button" className="secondary" disabled={running || !checkNow.enabled} onClick={() => void api.runRoutine(routine.id).catch((e) => setError(errorText(e)))}>
                {running ? "Checking…" : "Check now"}
              </button>
              {!running && checkNow.note && <small>{checkNow.note}</small>}
            </div>
          )}
        </div>
      )}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
      {owner && (
        <div className="switch-row compact">
          <label htmlFor={baseId + "-out"}>
            <strong>{bot.name + " looks out"}</strong>
            {(paused || others.length > 0) && <small>{paused ? "Paused: Proactive is off on this computer." : "For everyone below."}</small>}
          </label>
          <Switch id={baseId + "-out"} aria-label={bot.name + " looks out"} checked={p.enabled} onCheckedChange={(on) => set({ enabled: on })} />
        </div>
      )}
      {!owner && (paused || standing === "off") && <p className="muted">Paused by the owner.</p>}
      {mine ? (
        <>
          <div className="switch-row compact">
            <label htmlFor={baseId + "-alerts"}>
              <strong>My alerts</strong>
              <small>What {bot.name} finds for you.</small>
            </label>
            <Switch id={baseId + "-alerts"} aria-label="My alerts" checked={mine.on} onCheckedChange={(on) => set({ people: { [me]: { on } } })} />
          </div>
          <div className="switch-row compact">
            <label htmlFor={baseId + "-notify"}>
              <strong>Notify me</strong>
              <small>Off still delivers alerts, quietly.</small>
            </label>
            <Switch id={baseId + "-notify"} aria-label="Notify me" checked={mine.notify} disabled={!mine.on} onCheckedChange={(notify) => set({ people: { [me]: { notify } } })} />
          </div>
        </>
      ) : (
        shared && (
          <div className="switch-row compact">
            <label htmlFor={baseId + "-join"}>
              <strong>Look out for me</strong>
              <small>Your own alerts. Nobody else sees them.</small>
            </label>
            <Switch id={baseId + "-join"} aria-label="Look out for me" checked={false} onCheckedChange={() => set({ people: { [me]: { on: true } } })} />
          </div>
        )
      )}
      {shared ? (
        <>
          {owner && preferences ? (
            <>
              <h3>{PREFERENCES_TITLE}</h3>
              <ProfileFileEditor bot={bot} file="PROACTIVE_PREFERENCES.md" rows={8} help={PREFERENCES_HELP} />
            </>
          ) : (
            <>
              <label>
                Rules
                <textarea rows={3} maxLength={2000} value={instructions} placeholder={WIZARD.rulesPlaceholder} onChange={(e) => setInstructions(e.target.value)} />
                <small>{preferences ? "Your words under Tell me about in " + bot.name + "'s proactive preferences." : "What is worth telling people, and what isn't. Up to 2,000 characters."}</small>
              </label>
              <div className="profile-save">
                <button type="button" className="secondary" disabled={instructions.trim() === p.instructions} onClick={() => set({ instructions })}>
                  Save rules
                </button>
              </div>
            </>
          )}
          <label>
            Check for changes
            <select value={p.every} onChange={(e) => set({ every: Number(e.target.value) })}>
              {EVERY.map((m) => (
                <option key={m} value={m}>
                  Every {minutes(m)}
                </option>
              ))}
            </select>
          </label>
          {owner && (
            <label>
              Look around
              <select value={p.sweepHours} onChange={(e) => set({ sweepHours: Number(e.target.value) })}>
                {SWEEP.map((h) => (
                  <option key={h} value={h}>
                    {h ? "Every " + minutes(h * 60) : "Never"}
                  </option>
                ))}
              </select>
              <small>{WIZARD.lookAroundNote}</small>
            </label>
          )}
          <label>
            {p.alertPolicy === "agent" ? WIZARD.cap : "Most alerts a day"}
            <select value={p.maxPerDay} onChange={(e) => set({ maxPerDay: Number(e.target.value) })}>
              {CAP.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            <small>{p.alertPolicy === "agent" ? "Guidance for the bot. It can send more when needed." : "For each person."}</small>
          </label>
          {hoursSupported && (
            <fieldset className="checklist proactive-hours">
              <legend>Active hours</legend>
              <div className="switch-row compact">
                <label htmlFor={baseId + "-hours"}>
                  <strong>Only check in active hours</strong>
                  <small>{hours.enabled ? activeHoursWords(hours) : ACTIVE_HOURS_HELP}</small>
                </label>
                <Switch id={baseId + "-hours"} aria-label="Only check in active hours" checked={hours.enabled} onCheckedChange={(enabled) => setHours({ enabled })} />
              </div>
              {hours.enabled && (
                <>
                  <div className="cadence-fields">
                    <label>
                      From
                      <input type="time" required value={hours.from} onChange={(e) => e.target.value && setHours({ from: e.target.value })} />
                    </label>
                    <label>
                      To
                      <input type="time" required value={hours.to} aria-describedby={hours.to < hours.from ? baseId + "-nextday" : undefined} onChange={(e) => e.target.value && setHours({ to: e.target.value })} />
                      {hours.to < hours.from && <small id={baseId + "-nextday"}>Next day</small>}
                    </label>
                  </div>
                  <div className="daypicker" role="group" aria-label="Active days">
                    {DAY_LABELS.map((day, i) => (
                      <button key={day} type="button" aria-label={day} aria-pressed={!hours.days || hours.days.includes(i)} onClick={() => setHours({ days: toggleDay(hours.days, i) })}>
                        {day.slice(0, 2)}
                      </button>
                    ))}
                  </div>
                  <small>{ACTIVE_HOURS_HELP}</small>
                </>
              )}
            </fieldset>
          )}
          <label>
            Alerts go to
            <select value={p.deliver} onChange={(e) => set({ deliver: e.target.value as ProactiveBotSettings["deliver"] })}>
              <option value="chat">{"Chat with " + bot.name}</option>
              <option value="feed">Each person's Feed</option>
            </select>
            <small>{learning && p.deliver === "feed" ? "If your Feed is shared, alerts go to private chat." : "Quiet hours pause automatic checks."}</small>
          </label>
        </>
      ) : (
        <p className="muted">
          Set by the owner: checks every {minutes(p.every)}, {p.alertPolicy === "agent" ? "about" : "at most"} {p.maxPerDay} alerts a day, to {p.deliver === "feed" ? "your Feed" : "your chat"}.
          {hoursSupported && hours.enabled ? " Active hours: " + activeHoursWords(hours) + "." : ""}
        </p>
      )}
      {owner && (
        <>
          {others.length > 0 && <h3>Who it looks out for</h3>}
          {others.map(([person, own]) => (
            <label key={person}>
              {nameOf(person)}
              <select aria-label={nameOf(person)} value={!own.on ? "off" : own.notify ? "notified" : "quiet"} onChange={(e) => (e.target.value === "remove" ? void remove(person) : choose(person, e.target.value))}>
                <option value="notified">{personLine({ on: true, notify: true })}</option>
                <option value="quiet">{personLine({ on: true, notify: false })}</option>
                <option value="off">{personLine({ on: false, notify: true })}</option>
                <option value="remove">Remove…</option>
              </select>
            </label>
          ))}
          {others.length > 0 && <p className="muted">Each person gets their own alerts. Nobody sees another person's.</p>}
          <div className="profile-save">
            <button type="button" className="secondary" onClick={() => setSettingUp(true)}>
              {others.length > 0 ? "Add or remove people" : "Add people"}
            </button>
          </div>
        </>
      )}
      {p.nextReviewAt && <p className="muted">Planned follow-up · {new Date(p.nextReviewAt).toLocaleString()}</p>}
      {routine && (
        <>
          <h3>Recent</h3>
          {log.length ? (
            <ul className="muted">
              {log.slice(0, 5).map((line) => {
                const { title, detail } = logWords(line);
                return (
                  <li key={line.runId}>
                    {new Date(line.at).toLocaleString([], { dateStyle: "short", timeStyle: "short" })} · {title} · {detail}
                    {line.said ? " · " + line.said : ""}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="muted">Nothing yet.</p>
          )}
          <p className="muted">
            Runs are in Flows as “{routine.title.replace(/^Routine · /, "")}”.
          </p>
        </>
      )}
      {!owner && mine && (
        <button type="button" className="textbutton" onClick={() => void leave()}>
          Stop looking out for me…
        </button>
      )}
      {(shared || (p.learning && p.learning.rated > 0)) && (
        <More>
          <div>
            {shared && (
              <fieldset className="checklist proactive-hours">
                <legend>What Botkins watches</legend>
                {watches.map((w) => (
                  <label key={w.id}>
                    <input type="checkbox" aria-label={w.label} checked={watched.includes(w.id)} onChange={(e) => set({ watch: e.target.checked ? [...watched, w.id] : watched.filter((x) => x !== w.id) })} />
                    <span>
                      {w.label} <small>{w.help}</small>
                    </span>
                  </label>
                ))}
              </fieldset>
            )}
            {p.learning && p.learning.rated > 0 && (
              <>
                <h3>What helped</h3>
                <p>{p.learning.rated} {p.learning.rated === 1 ? "rated suggestion" : "rated suggestions"}</p>
                {p.learning.preferred.length > 0 && <p>Preferred approaches · {p.learning.preferred.join(", ")}</p>}
                {p.learning.retired.length > 0 && <p>Less helpful · {p.learning.retired.join(", ")}</p>}
              </>
            )}
            {learning && shared && <p className="muted">Rate an alert in your Feed, or react with 👍 or 👎 in chat, to teach it what helps.</p>}
            {owner && (
              <div className="profile-save">
                <button type="button" className="textbutton danger" onClick={() => void forget()}>
                  Forget settings…
                </button>
              </div>
            )}
          </div>
        </More>
      )}
      {setup}
      {dialogs.node}
    </section>
  );
}
