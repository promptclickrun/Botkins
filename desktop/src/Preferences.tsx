import { saveChatDisplay } from "./chatDisplay";
import { projectRef, threadProjects } from "./threadProject";
import { isKnownHarness, visibleHarnessPrograms } from "./shared/harness";
import { pairOfWork, type WorkInChat } from "./shared/workStory";
import { CACHE_WARMING_HELP, CODE_MODE_HELP, HARNESS_ENGINE_CHOICES, HARNESS_ENGINE_HELP, harnessEngineForHost, harnessEngineOf } from "./shared/harnessEngine";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { Check, Monitor, Moon, Sun } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { SettingsLink } from "./SettingsNavigation";
import type { SectionId } from "./settingsLayout";
import { Slider } from "glisse";
import type { Preferences as Values, Appearance, Bot, HarnessStatus, QuickChatStatus, ReplyLimits, State, TaskLimits } from "./types";
import { BackdropPreview } from "./Backdrop";
import { ThinkingSlider } from "./ThinkingSlider";
import { thinkingStyles, thinkingStyleOf } from "./shared/thinkingScene";
import { GlassSegmented, tabWidthCss } from "./GlisseUI";
import { ProviderTool } from "./ProviderCommand";
import { formatShortcutForDisplay, keyEventToAccelerator } from "./quickChatShortcut";
import { useAsk } from "./Pages";
import { Group, More, Row, SwitchRow, ValueRow, errorText } from "./SettingsRows";
import { modeOf, previewContrast } from "./appearance";
import { AGENT_BUBBLE_SWATCHES, BACKDROPS, backdropOf, inkOn, type Mode, TEXT_SIZES, THEMES, fontShown, fontsHere, themeFor, themeOf } from "./themes";

type Patch = Parameters<typeof window.botkins.setPreferences>[0];
type Props = {
  settings: Values;
  change: (patch: Patch) => Promise<void>;
  fail: (e: unknown) => void;
};

type HarnessId = NonNullable<Values["harness"]>;
// Settings shows Botkins on its own, then the rest under "Other harnesses" in this order.
const BOTKINS_HARNESS: { id: HarnessId; name: string } = { id: "botkins", name: "Botkins" };
const OTHER_HARNESSES: { id: HarnessId; name: string }[] = [
  { id: "provider", name: "Provider default" },
  { id: "copilot", name: "Copilot" },
  { id: "pi", name: "Pi" },
];
const HARNESS_HELP: Record<HarnessId, string> = {
  copilot: "Every model on the Copilot SDK, with shared tools and skills.",
  provider: "Each model uses its provider's own command-line tools.",
  pi: "Every model on its own plan. Copilot Auto uses the Copilot SDK.",
  botkins: "The default, for every model and plan. Copilot Auto uses the Copilot SDK.",
};

const TOOL_TIMEOUT_CHOICES = [0, 5, 10, 15, 30, 60, 120];
const toolTimeoutLabel = (minutes: number) => (minutes ? minutes + (minutes === 1 ? " minute" : " minutes") : "Off");

const COMPACT_RESUME_CHOICES = [0, 30, 60, 120, 240];
const compactResumeLabel = (minutes: number) => {
  if (!minutes) return "Off";
  if (minutes === 60) return "60 minutes (default)";
  if (minutes % 60 === 0) return minutes / 60 + (minutes === 60 ? " hour" : " hours");
  return minutes + " minutes";
};

const AUTO_COMPACT_CHOICES = [30, 40, 50, 60, 70, 80, 90];
const autoCompactLabel = (pct: number) => (pct === 50 ? "50% (default)" : pct + "%");

const COMPACT_KEEP_CHOICES = [10, 15, 20, 25, 30, 40];
const compactKeepLabel = (pct: number) => (pct === 20 ? "20% (default)" : pct + "%");

/** Settings › General: Compact on resume + auto-compaction trigger & retention floor, shown under Compaction model in Model defaults. */
export function CompactOnResumeSettings({ settings, change, fail }: Props) {
  const value = settings.compactOnResumeMinutes ?? 60;
  const choices = COMPACT_RESUME_CHOICES.includes(value)
    ? COMPACT_RESUME_CHOICES
    : [...COMPACT_RESUME_CHOICES, value].sort((a, b) => a - b);
  const triggerPct = settings.autoCompactPercent ?? 50;
  const triggerChoices = AUTO_COMPACT_CHOICES.includes(triggerPct)
    ? AUTO_COMPACT_CHOICES
    : [...AUTO_COMPACT_CHOICES, triggerPct].sort((a, b) => a - b);
  const keepPct = settings.compactKeepPercent ?? 20;
  const maxKeep = Math.min(50, triggerPct - 10);
  const keepChoicesBase = COMPACT_KEEP_CHOICES.filter((p) => p <= maxKeep);
  const keepChoices = keepChoicesBase.includes(keepPct)
    ? keepChoicesBase
    : [...keepChoicesBase, keepPct].sort((a, b) => a - b);
  return (
    <>
      <Row
        label="Auto-compact at"
        help="When a chat fills this share of the model's context."
      >
        {(id, d) => (
          <select
            id={id}
            aria-describedby={d}
            value={triggerPct}
            onChange={(e) => void change({ autoCompactPercent: Number(e.target.value) }).catch(fail)}
          >
            {triggerChoices.map((pct) => (
              <option key={pct} value={pct}>
                {autoCompactLabel(pct)}
              </option>
            ))}
          </select>
        )}
      </Row>
      <Row
        label="Keep newest"
        help="Share of the context left word for word."
      >
        {(id, d) => (
          <select
            id={id}
            aria-describedby={d}
            value={keepPct}
            onChange={(e) => void change({ compactKeepPercent: Number(e.target.value) }).catch(fail)}
          >
            {keepChoices.map((pct) => (
              <option key={pct} value={pct}>
                {compactKeepLabel(pct)}
              </option>
            ))}
          </select>
        )}
      </Row>
      <Row
        label="Compact on resume"
        help="Shortens a large chat left idle this long, before your next message."
      >
        {(id, d) => (
          <select
            id={id}
            aria-describedby={d}
            value={value}
            onChange={(e) => void change({ compactOnResumeMinutes: Number(e.target.value) }).catch(fail)}
          >
            {choices.map((minutes) => (
              <option key={minutes} value={minutes}>
                {compactResumeLabel(minutes)}
              </option>
            ))}
          </select>
        )}
      </Row>
    </>
  );
}

const TOOL_LOADING_CHOICES: { id: NonNullable<Values["toolLoading"]>; name: string }[] = [
  { id: "auto", name: "Auto" },
  { id: "always", name: "Always" },
  { id: "deferred", name: "Deferred" },
];
const TOOL_LOADING_HELP: Record<NonNullable<Values["toolLoading"]>, string> = {
  auto: "Loads extra tools when a bot searches for them.",
  always: "Loads every allowed tool up front.",
  deferred: "Loads extra tools when a bot searches for them.",
};

export { HARNESS_ENGINE_CHOICES, HARNESS_ENGINE_HELP };

const MODEL_METER_CHOICES: { id: NonNullable<Values["modelMeter"]>; name: string }[] = [
  { id: "auto", name: "Auto" },
  { id: "on", name: "On" },
  { id: "off", name: "Off" },
];
const MODEL_METER_HELP: Record<NonNullable<Values["modelMeter"]>, string | undefined> = {
  auto: "Frontier models see their own context, tokens and price.",
  on: "Every model sees its own context, tokens and price.",
  off: undefined,
};

/**
 * Settings › Runtime: what runs the bots, then `children` (the browser and Claude artifacts), then the
 * harness's own controls under More with `more` after them. The harness in use asks for help outside More.
 */
export function HarnessSettings({
  settings,
  change,
  fail,
  setup = true,
  windows = false,
  cliSetup = false,
  computer = "This computer",
  hostId = "local",
  olderHost,
  children,
  more,
}: Props & { setup?: boolean; windows?: boolean; cliSetup?: boolean; computer?: string; hostId?: string; olderHost?: { name: string; id: string }; children?: ReactNode; more?: ReactNode }) {
  const harness: HarnessId = isKnownHarness(settings.harness) ? settings.harness : "botkins";
  // An older computer reports and accepts "next" and "standard"; show the new names and answer in its own.
  const engine = harnessEngineOf(settings.harnessEngine);
  const toolLoading = settings.toolLoading ?? "auto";
  const toolTimeout = settings.toolCallTimeoutMinutes ?? 15;
  const timeoutChoices = TOOL_TIMEOUT_CHOICES.includes(toolTimeout)
    ? TOOL_TIMEOUT_CHOICES
    : [...TOOL_TIMEOUT_CHOICES, toolTimeout].sort((a, b) => a - b);
  const [programs, setPrograms] = useState<HarnessStatus[]>([]);
  const load = () =>
    (window.botkins.harnesses?.() ?? Promise.resolve([]))
      .then((list) => setPrograms(visibleHarnessPrograms(list)))
      .catch(() => setPrograms([]));
  useEffect(() => void load(), []);
  // An older computer only offers program harnesses it reports, plus the one already selected.
  const shownPrograms = visibleHarnessPrograms(programs);
  const knownPrograms = new Set(shownPrograms.map((item) => item.id));
  const others = OTHER_HARNESSES.filter((option) => option.id === "copilot" || option.id === "provider" || knownPrograms.has(option.id) || harness === option.id);
  const otherSelected = others.find((option) => option.id === harness);
  // Folded unless the harness in use is one of them, so a person never has to hunt for their own choice.
  const [othersOpen, setOthersOpen] = useState(!!otherSelected);
  const option = ({ id, name }: { id: HarnessId; name: string }) => (
    <label key={id} className={"harness-option" + (harness === id ? " on" : "")}>
      <input type="radio" name="harness" value={id} checked={harness === id} onChange={() => void change({ harness: id }).catch(fail)} />
      <span>
        <strong>{name}</strong>
        <small>{HARNESS_HELP[id]}</small>
      </span>
    </label>
  );
  // The program behind the harness in use is dealt with beside the choice when it is missing or failing. It stays
  // there after an install, and one being used under More stays where it is: moving it would stop its install.
  const failing = shownPrograms.find((program) => program.id === harness && (!program.installed || program.message));
  const [beside, setBeside] = useState<string[]>([]);
  const using = useRef(false);
  useLayoutEffect(() => {
    if (failing && !using.current) setBeside((ids) => (ids.includes(failing.id) ? ids : [...ids, failing.id]));
  }, [failing?.id]);
  // Kept mounted after an install, so each result stays. With "provider-cli-setup-v1" it also shows the command's selected copy.
  const tool = (program: HarnessStatus) => (
    <ProviderTool
      key={program.id}
      hostId={hostId}
      provider={{ ...program, message: program.message || program.name + " isn't on this computer. Install it to use it as the harness." }}
      supported={cliSetup}
      available={setup}
      windows={windows}
      computer={computer}
      olderHost={olderHost}
      onChanged={load}
    />
  );
  return (
    <>
    <Group title="What runs your bots">
      <div className="set-row stacked">
        <div className="harness-list" role="radiogroup" aria-label="What runs your bots">
          {option(BOTKINS_HARNESS)}
          <details className="harness-others" open={othersOpen} onToggle={(e) => setOthersOpen(e.currentTarget.open)}>
            <summary>
              Other harnesses
              {otherSelected && !othersOpen && <span className="harness-in-use">{otherSelected.name} in use</span>}
            </summary>
            {others.map(option)}
          </details>
        </div>
      </div>
      {failing && !beside.includes(failing.id) && <p className="set-row" role="status">{failing.message || failing.name + " isn't on this computer. Install it under More."}</p>}
      {shownPrograms.filter((program) => beside.includes(program.id)).map(tool)}
    </Group>
    {children}
    {/* It can cost money, so it stays in sight. */}
    {harness === "botkins" && engine === "botkins" && settings.cacheWarming !== undefined && (
      <Group>
        <SwitchRow
          label="Keep chats warm"
          help={CACHE_WARMING_HELP}
          checked={settings.cacheWarming}
          onChange={(cacheWarming) => void change({ cacheWarming }).catch(fail)}
        />
      </Group>
    )}
    <div onClickCapture={() => { using.current = true; }}>
    <More>
    <Group>
      {harness === "botkins" && engine !== undefined && (
        <div className="set-row">
          <div className="set-label">
            <span className="set-name">Harness engine</span>
            <small>{HARNESS_ENGINE_HELP[engine]}</small>
          </div>
          <div className="set-control">
            <Choices label="Harness engine" value={engine} options={HARNESS_ENGINE_CHOICES} onChange={(next) => void change({ harnessEngine: harnessEngineForHost(next, settings.harnessEngine) }).catch(fail)} />
          </div>
        </div>
      )}
      {harness === "botkins" && engine === "botkins" && settings.codeMode !== undefined && (
        <SwitchRow
          label="Code Mode"
          help={CODE_MODE_HELP}
          checked={settings.codeMode === true}
          onChange={(codeMode) => void change({ codeMode }).catch(fail)}
        />
      )}
      <div className="set-row">
        <div className="set-label">
          <span className="set-name">Tool loading</span>
          <small>{TOOL_LOADING_HELP[toolLoading === "auto" && harness !== "botkins" ? "always" : toolLoading]}</small>
        </div>
        <div className="set-control">
          <Choices
            label="Tool loading"
            value={toolLoading}
            options={TOOL_LOADING_CHOICES}
            onChange={(id) => void change({ toolLoading: id }).catch(fail)}
          />
        </div>
      </div>
      {settings.modelMeter !== undefined && (
        <div className="set-row">
          <div className="set-label">
            <span className="set-name">Model meter</span>
            {MODEL_METER_HELP[settings.modelMeter] && <small>{harness === "botkins" ? MODEL_METER_HELP[settings.modelMeter] : "Only with the Botkins harness."}</small>}
          </div>
          <div className="set-control">
            <Choices label="Model meter" value={settings.modelMeter} options={MODEL_METER_CHOICES} onChange={(modelMeter) => void change({ modelMeter }).catch(fail)} />
          </div>
        </div>
      )}
      <SwitchRow
        label="Keep prompt cache longer"
        help={harness === "botkins" || harness === "pi" ? "An hour, where the provider allows it. Free on a plan." : "Only with Botkins or Pi."}
        checked={settings.longPromptCache ?? true}
        onChange={(on) => void change({ longPromptCache: on }).catch(fail)}
      />
      <Row
        label="Stop a tool that runs longer than"
        help="Only when it makes no progress. Busy tools keep going."
      >
        {(id, d) => (
          <select
            id={id}
            aria-describedby={d}
            value={toolTimeout}
            onChange={(e) => void change({ toolCallTimeoutMinutes: Number(e.target.value) }).catch(fail)}
          >
            {timeoutChoices.map((minutes) => (
              <option key={minutes} value={minutes}>
                {toolTimeoutLabel(minutes)}
              </option>
            ))}
          </select>
        )}
      </Row>
      {shownPrograms.filter((program) => program.installed).map((program) => (
        <ValueRow key={program.id} label={program.name} value={program.version ? "Version " + program.version : "Installed"} />
      ))}
      {shownPrograms.filter((program) => !beside.includes(program.id)).map(tool)}
    </Group>
    {more}
    </More>
    </div>
    </>
  );
}

/** Settings › Running › Background: keep running when the window is closed, and start with the computer. */
export function BackgroundSettings({ settings, change, fail }: Props) {
  const background = settings.background ?? { keepRunning: true, runAtStartup: false };
  const mac = /Mac/.test(navigator.platform);
  const set = (patch: Partial<typeof background>) => void change({ background: { ...background, ...patch } }).catch(fail);
  return (
    <Group title="Background">
      <SwitchRow
        label="Keep running when the window is closed"
        help={"Stays in the " + (mac ? "menu bar" : "system tray") + " for flows and phone links."}
        checked={background.keepRunning}
        onChange={(on) => set({ keepRunning: on })}
      />
      <SwitchRow label="Run at startup" checked={background.runAtStartup} onChange={(on) => set({ runAtStartup: on })} />
    </Group>
  );
}

const QUICK_CHAT_PRESETS = [
  "Alt+Space",
  "Alt+Shift+Space",
  "CommandOrControl+Shift+Space",
  "Control+Alt+Space",
  "CommandOrControl+Shift+B",
];

/** Settings › Running: Quick Chat global shortcut (computer-local). */
export function QuickChatSettings({ settings, change }: Props) {
  const mac = /Mac/.test(navigator.platform);
  const win = /Win/.test(navigator.platform);
  const current = settings.quickChat ?? { enabled: true, shortcut: "Alt+Space" };
  const [status, setStatus] = useState<QuickChatStatus | null>(null);
  const [recording, setRecording] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState("");

  useEffect(() => {
    let alive = true;
    void window.botkins.quickChatStatus?.().then((s) => alive && setStatus(s)).catch(() => {});
    const stop = window.botkins.onQuickChatStatus?.((s) => alive && setStatus(s));
    return () => {
      alive = false;
      stop?.();
    };
  }, []);

  const saveQuickChat = async (next: { enabled: boolean; shortcut: string }) => {
    setSaving(true);
    setConflict("");
    try {
      await change({ quickChat: next });
      const fresh = await window.botkins.quickChatStatus?.().catch(() => null);
      if (fresh) setStatus(fresh);
    } catch (e) {
      setConflict(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecording(false);
        return;
      }
      const accel = keyEventToAccelerator(event, mac);
      if (!accel) return;
      setRecording(false);
      void saveQuickChat({ enabled: true, shortcut: accel });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recording, mac, current.enabled, current.shortcut]);

  const presets = QUICK_CHAT_PRESETS.includes(current.shortcut)
    ? QUICK_CHAT_PRESETS
    : [current.shortcut, ...QUICK_CHAT_PRESETS];
  const activeError = conflict || (status?.error ?? "");

  return (
    <Group title="Quick Chat">
      <SwitchRow
        label="Global Quick Chat shortcut"
        help="Message your last bot from any app. This computer only."
        checked={current.enabled}
        onChange={(enabled) => void saveQuickChat({ enabled, shortcut: current.shortcut })}
      />
      {current.enabled && (
        <Row
          label="Shortcut"
          help={recording ? "Press a modifier and a key, or Esc to cancel." : undefined}
        >
          {(id, describedBy) => (
            <div className="quick-chat-shortcut-controls">
              <select
                id={id}
                aria-describedby={describedBy}
                disabled={saving || recording}
                value={current.shortcut}
                onChange={(e) => void saveQuickChat({ enabled: true, shortcut: e.target.value })}
              >
                {presets.map((accel) => (
                  <option key={accel} value={accel}>
                    {formatShortcutForDisplay(accel, mac, win)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className={"set-button" + (recording ? " primary" : "")}
                disabled={saving}
                onClick={() => {
                  setConflict("");
                  setRecording((v) => !v);
                }}
              >
                {recording ? "Press keys…" : "Record"}
              </button>
              {current.shortcut !== "Alt+Space" && (
                <button
                  type="button"
                  className="set-button"
                  disabled={saving || recording}
                  onClick={() => void saveQuickChat({ enabled: true, shortcut: "Alt+Space" })}
                >
                  Reset
                </button>
              )}
            </div>
          )}
        </Row>
      )}
      {activeError && (
        <p className="set-status error-text voice-inline" role="alert">
          {activeError}
        </p>
      )}
    </Group>
  );
}

/** Arrow keys move through a row of radio buttons and choose as they go, as a radio group does. */
function rove(e: KeyboardEvent<HTMLElement>) {
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=radio]")];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
  if (at < 0 || !step) return;
  e.preventDefault();
  const next = items[(at + step + items.length) % items.length];
  next.focus();
  next.click();
}

/** A few choices side by side, one of them on. */
export function Choices<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly { id: T; name: string }[]; onChange: (id: T) => void }) {
  return (
    <GlassSegmented
      aria-label={label}
      value={value}
      // A little tighter than the default, so three choices fit at the right of a Settings row.
      style={{ "--lg-tab-width": tabWidthCss(options.map((option) => option.name), 68, 144) } as CSSProperties}
      items={options.map((option) => ({ value: option.id, label: option.name }))}
      onValueChange={(next) => onChange(next as T)}
    />
  );
}

const MODES: { id: Appearance["theme"]; name: string }[] = [
  { id: "system", name: "System" },
  { id: "light", name: "Light" },
  { id: "dark", name: "Dark" },
];
const HALVES: { id: Mode; name: string }[] = [
  { id: "light", name: "Light mode" },
  { id: "dark", name: "Dark mode" },
];

export function ThinkingStyleSettings({ settings, change, fail }: Props) {
  const [effort, setEffort] = useState("medium");
  const style = thinkingStyleOf(settings.appearance?.thinkingStyle);
  return <Group footer="The slider is only a preview. It doesn't change how much your model thinks.">
    <div className="set-row stacked ts-preview">
      <Choices label="Thinking style" options={thinkingStyles} value={style} onChange={(thinkingStyle) => void change({ appearance: { thinkingStyle } }).catch(fail)} />
      <ThinkingSlider preview={style} note="" label="Thinking preview" levels={["none", "low", "medium", "high", "xhigh"]} value={effort} onChange={setEffort} />
    </div>
  </Group>;
}

/**
 * The top of Settings › Appearance: a short chat drawn in the chosen theme, backdrop, bubbles, font
 * and text size, so every choice below shows here as it is made. It draws from the page's own
 * styles, so it changes with them. Nothing in it moves.
 */
function AppearanceStudio({ appearance, bot }: { appearance: Appearance; bot?: Bot }) {
  const { agentBubble = "theme", agentMessages } = appearance;
  const backdrop = backdropOf(appearance.backdrop);
  const custom = agentMessages === "bubbles" && agentBubble !== "theme";
  return (
    <section className="appearance-studio" aria-label="Preview">
      <div className="studio-stage" aria-hidden="true">
        <BackdropPreview id={backdrop} />
        <div className="studio-chat">
          <article className="user">How far is the beach?</article>
          <div className={"agent-msg-preview" + (agentMessages === "bubbles" ? " is-bubble" : "") + (custom ? " is-custom" : "")} style={custom ? { background: agentBubble, color: inkOn(agentBubble) } : undefined}>
            {bot && <BotAvatar bot={bot} size={36} />}
            <span>{bot && <small>{bot.name}</small>}Five minutes on foot.</span>
          </div>
        </div>
      </div>
    </section>
  );
}

/** Settings › Appearance: the theme for light and dark, backdrop, text, how messages look and what moves. */
export function AppearanceSettings({ settings, change, fail, bot, open }: Props & { bot?: Bot; open: (id: SectionId) => void }) {
  const a = settings.appearance;
  const update = (p: Partial<Appearance>) => change({ appearance: p }).catch(fail);
  const mode = modeOf(a.theme);
  const darkTheme = a.darkColorTheme ?? null;
  const separate = darkTheme !== null;
  // With a theme of its own for dark mode, the cards pick for one mode at a time: the one showing, to start.
  const [target, setTarget] = useState<Mode>(mode);
  const picking: Mode = separate ? target : mode;
  const pickedFor = (m: Mode) => (m === "dark" && darkTheme) || a.colorTheme;
  const [hex, setHex] = useState(a.bubble === "theme" ? themeFor(a, mode)[mode].bubble : a.bubble);
  const agentMessages: "canvas" | "bubbles" = a.agentMessages === "bubbles" ? "bubbles" : "canvas";
  const agentBubble = a.agentBubble && a.agentBubble !== "theme" ? a.agentBubble : "theme";
  const [agentHex, setAgentHex] = useState(agentBubble === "theme" ? AGENT_BUBBLE_SWATCHES[1].hex : agentBubble);
  const [contrast, setContrast] = useState(a.contrast ?? 0);
  const thinkingStyle = thinkingStyleOf(a.thinkingStyle);
  // The slider draws as it moves and saves once it rests. While a save waits, an older saved value
  // coming back never moves the slider under the person's hand.
  const pending = useRef<{ timer: number; value: number } | null>(null);
  const saveContrast = (value: number) => {
    pending.current = null;
    void change({ appearance: { contrast: value } }).catch((e) => {
      setContrast(a.contrast ?? 0);
      previewContrast(a.contrast ?? 0);
      fail(e);
    });
  };
  const moveContrast = (value: number) => {
    setContrast(value);
    previewContrast(value);
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = { value, timer: window.setTimeout(() => saveContrast(value), 400) };
  };
  useEffect(() => {
    if (a.bubble !== "theme") setHex(a.bubble);
  }, [a.bubble]);
  useEffect(() => {
    if (a.agentBubble && a.agentBubble !== "theme") setAgentHex(a.agentBubble);
  }, [a.agentBubble]);
  useEffect(() => {
    if (!pending.current) setContrast(a.contrast ?? 0);
  }, [a.contrast]);
  // Leaving the page saves a move that hasn't rested yet.
  useEffect(
    () => () => {
      if (!pending.current) return;
      clearTimeout(pending.current.timer);
      void change({ appearance: { contrast: pending.current.value } }).catch(fail);
    },
    [],
  );
  const pick = (id: string) => void update(separate && picking === "dark" ? { darkColorTheme: id } : { colorTheme: id });
  return (
    <>
      <AppearanceStudio appearance={a} bot={bot} />
      <section className="set-group">
        <h3>Mode</h3>
        <div role="radiogroup" className="set-mode" aria-label="Light or dark" onKeyDown={rove}>
          {MODES.map(({ id, name }) => {
            const Icon = { system: Monitor, light: Sun, dark: Moon }[id];
            return <button key={id} role="radio" type="button" tabIndex={a.theme === id ? 0 : -1} aria-checked={a.theme === id}
              onClick={() => { if (separate) setTarget(modeOf(id)); void update({ theme: id }); }}><Icon size={15} />{name}</button>;
          })}
        </div>
      </section>
      <section className="set-group">
        <h3>Theme</h3>
        {separate && (
          <div className="set-row">
            <div className="set-label">
              <span>Choose the theme for</span>
            </div>
            <div className="set-control">
              <Choices label="Choose the theme for" value={target} options={HALVES} onChange={setTarget} />
            </div>
          </div>
        )}
        <div className="set-accents" role="radiogroup" aria-label={separate ? "Theme for " + picking + " mode" : "Theme"} onKeyDown={rove}>
          {THEMES.map((theme) => {
            const on = theme.id === pickedFor(picking);
            return (
              <button
                key={theme.id}
                type="button"
                role="radio"
                aria-checked={on}
                aria-label={theme.name}
                tabIndex={on ? 0 : -1}
                onClick={() => pick(theme.id)}
              >
                <span style={{ background: theme[picking].primary, color: inkOn(theme[picking].primary) }}>
                  {on && <Check size={17} strokeWidth={2.5} aria-hidden="true" />}
                </span>
                {theme.name}
              </button>
            );
          })}
        </div>
        <div className="set-card">
          <SwitchRow
            label="Use a different theme in dark mode"
            help={separate ? "Light: " + themeOf(a.colorTheme).name + " · Dark: " + themeOf(darkTheme).name : undefined}
            checked={separate}
            onChange={(on) => {
              setTarget(on ? "dark" : mode);
              void update({ darkColorTheme: on ? a.colorTheme : null });
            }}
          />
        </div>
      </section>
      <section className="set-group">
        <h3>Backdrop</h3>
        <div className="backdrop-cards" role="radiogroup" aria-label="Backdrop" onKeyDown={rove}>
          {BACKDROPS.map((item) => {
            const on = backdropOf(a.backdrop) === item.id;
            return <button key={item.id} type="button" role="radio" aria-checked={on} aria-label={item.name} title={item.description}
              tabIndex={on ? 0 : -1} className={"backdrop-card" + (on ? " on" : "")} onClick={() => void update({ backdrop: item.id })}>
              <BackdropPreview id={item.id} /><span className="backdrop-name">{item.name}</span>
            </button>;
          })}
        </div>
      </section>
      <Group title="Text">
        <Row label="Text size">{(id) => <select id={id} value={a.textSize} onChange={(e) => {
          const size = TEXT_SIZES.find((item) => item.id === e.target.value);
          if (size) void update({ textSize: size.id });
        }}>{TEXT_SIZES.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select>}</Row>
        <Row label="Font">
          {(id) => (
            // A face this computer lacks isn't listed, and a saved one shows as the system's face, which is what is drawn.
            <select id={id} value={fontShown(a.font)} onChange={(e) => void update({ font: e.target.value })}>
              {fontsHere().map((font) => (
                <option key={font.id} value={font.id}>
                  {font.name}
                </option>
              ))}
            </select>
          )}
        </Row>
        <Row label="Contrast" help="Stronger lines and clearer quiet text." stacked>
          {(id, describedBy) => (
            <Slider
              id={id}
              aria-describedby={describedBy}
              min={0}
              max={100}
              step={5}
              value={contrast}
              onValueChange={moveContrast}
            />
          )}
        </Row>
      </Group>
      <Group title="Messages">
        <div className="set-row">
          <div className="set-label">
            <span className="set-name">Bot replies</span>
          </div>
          <div className="set-control">
            <Choices
              label="Bot replies"
              value={agentMessages}
              options={[
                { id: "canvas", name: "Plain" },
                { id: "bubbles", name: "Bubbles" },
              ]}
              onChange={(next) => void update({ agentMessages: next })}
            />
          </div>
        </div>
        {/* A plain reply has no bubble to color. The saved color waits for the next time bubbles are on. */}
        {agentMessages === "bubbles" && (
          <SwitchRow
            label="Use theme color for bot replies"
            help="A bot with its own color keeps it."
            checked={agentBubble === "theme"}
            onChange={(on) => void update({ agentBubble: on ? "theme" : agentHex })}
          />
        )}
        {agentMessages === "bubbles" && agentBubble !== "theme" && (
          <div className="set-row stacked">
            <div className="set-label">
              <span>Default bubble color</span>
            </div>
            <div className="bubble-swatches">
              {AGENT_BUBBLE_SWATCHES.map((swatch) => {
                const on = agentBubble.toLowerCase() === swatch.hex.toLowerCase();
                return (
                  <button
                    key={swatch.hex}
                    type="button"
                    className={"bubble-swatch" + (on ? " on" : "")}
                    title={swatch.name}
                    aria-label={swatch.name}
                    aria-pressed={on}
                    style={{ background: swatch.hex }}
                    onClick={() => {
                      setAgentHex(swatch.hex);
                      void update({ agentBubble: swatch.hex });
                    }}
                  />
                );
              })}
              <input
                type="color"
                aria-label="Custom default bubble color"
                className="set-color"
                value={agentHex}
                onChange={(e) => {
                  setAgentHex(e.target.value);
                  void update({ agentBubble: e.target.value });
                }}
              />
            </div>
          </div>
        )}
        <SwitchRow
          label="Use theme color for your messages"
          checked={a.bubble === "theme"}
          onChange={(on) => void update({ bubble: on ? "theme" : hex })}
        />
        {a.bubble !== "theme" && (
          <Row label="Bubble color">
            {(id) => (
              <input
                id={id}
                type="color"
                className="set-color"
                value={hex}
                onChange={(e) => {
                  setHex(e.target.value);
                  void update({ bubble: e.target.value });
                }}
              />
            )}
          </Row>
        )}
      </Group>
      <Group title="Motion" footer="Botkins also follows your computer's motion, contrast and transparency settings.">
        <SwitchRow label="Avatar animations" help="Off keeps faces and thinking scenes still." checked={a.avatarAnimations !== false} onChange={(avatarAnimations) => void update({ avatarAnimations })} />
        <SettingsLink page="sliders" plain open={open} value={thinkingStyles.find((item) => item.id === thinkingStyle)?.name} />
      </Group>
    </>
  );
}

const scenarios: Record<string, string> = {
  missing: "Something is missing",
  choices: "There are choices to make",
  changes: "It would be hard to undo",
};
const approvalHelp: Record<Values["approval"], string> = {
  ask: "You review each request in the chat.",
  read: "File reads and read-only tools run. Everything else asks.",
  assisted: "Your model provider asks you only when it needs a decision.",
  all: "Bots act without asking: commands, files, email and messages, scripts, flows and plugins. Payments, saved credentials and managed policies keep their own rules.",
};

/** What each Work in chat choice does (the phone's words too: mobile/src/features/settings/Chat.tsx). */
const WORK_HELP: Record<WorkInChat, string> = {
  off: "Show only typing dots while the bot works.",
  lines: "Show what the bot says. Click the typing bubble to see its work.",
  full: "Show the work as it happens. Fold it when the turn ends.",
};

export function ChatDisplaySettings({
  windowState,
  settings,
  change,
  linkPreviews = false,
  readAloud = false,
  workSync = true,
  switchSync = true,
  owner = true,
  fail,
}: Pick<Props, "settings" | "change" | "fail"> & {
  windowState: State;
  /** Whether this person may change the computer's own settings, so link previews show here. */
  linkPreviews?: boolean;
  /** Read replies aloud belongs to Voice. It shows here only for someone who can change it but can't open Voice. */
  readAloud?: boolean;
  workSync?: boolean;
  switchSync?: boolean;
  owner?: boolean;
}) {
  const projects = threadProjects(windowState).sort((a, b) => a.name.localeCompare(b.name));
  const savedProject = windowState.settings.defaultProjectRef;
  const syncDisplay = (localPatch: Parameters<typeof saveChatDisplay>[0], hostPatch: NonNullable<Patch["chatDisplay"]>) => {
    saveChatDisplay(localPatch);
    void change({ chatDisplay: hostPatch }).catch(fail);
  };
  const work = settings.work ?? "lines";
  const updatesOn = settings.showUpdates !== false;
  const thinkingOn = settings.showThinking !== false;
  const toolsOn = settings.tools !== false;
  // Work in chat controls the live presentation. Updates, Thinking, and Tool
  // calls independently control whether each kind shows at all. Gate newer keys by host capability.
  const syncWork = (nextWork: WorkInChat) => {
    saveChatDisplay({ work: nextWork, showThinking: thinkingOn, tools: toolsOn, ...pairOfWork(nextWork), stepsPicked: true, thinkingPicked: true });
    if (switchSync) {
      void change({ chatDisplay: { work: nextWork, showThinking: thinkingOn, tools: toolsOn } }).catch(fail);
    } else if (workSync) {
      void change({ chatDisplay: { work: nextWork } }).catch(fail);
    } else {
      void change({ chatDisplay: pairOfWork(nextWork) }).catch(fail);
    }
  };
  const syncThinking = (on: boolean) => {
    const legacyThinking = on ? (work === "full" ? "open" : "folded") : "hidden";
    saveChatDisplay({ showThinking: on, thinking: legacyThinking, thinkingPicked: true });
    if (switchSync) {
      void change({ ...(owner ? { showThinking: on } : {}), chatDisplay: { showThinking: on } }).catch(fail);
    } else if (workSync) {
      if (owner) void change({ showThinking: on }).catch(fail);
    } else {
      void change({ ...(owner ? { showThinking: on } : {}), chatDisplay: { thinking: legacyThinking } }).catch(fail);
    }
  };
  const syncTools = (on: boolean) => {
    saveChatDisplay({ tools: on });
    if (switchSync) {
      void change({ chatDisplay: { tools: on } }).catch(fail);
    }
  };
  return (
    <>
    <Group>
      <Row label="Work in chat" help={WORK_HELP[work]}>
        {(id, desc) => <select id={id} aria-describedby={desc} value={work} onChange={e => syncWork(e.target.value as WorkInChat)}>
          <option value="off">Off</option><option value="lines">Lines</option><option value="full">Full</option>
        </select>}
      </Row>
      <Row
        label="When sending during a reply"
        help={({
          steer: "Guides the active reply when supported; queues otherwise.",
          queue: "Waits and sends after the current reply finishes.",
          interrupt: "Stops the current reply and sends your message right away.",
        })[settings.busyDelivery ?? "steer"]}
      >
        {(id, desc) => (
          <select
            id={id}
            aria-describedby={desc}
            value={settings.busyDelivery ?? "steer"}
            onChange={(e) => {
              const busyDelivery = (e.target.value === "queue" || e.target.value === "interrupt" ? e.target.value : "steer") as NonNullable<Values["busyDelivery"]>;
              syncDisplay({ busyDelivery }, { busyDelivery });
            }}
          >
            <option value="steer">Steer (default)</option>
            <option value="queue">Queue</option>
            <option value="interrupt">Interrupt &amp; send</option>
          </select>
        )}
      </Row>
      <Row label="When a reply finishes">
        {(id) => <select className="completion-position" id={id} value={settings.completionPosition ?? "beginning"} onChange={e => {
          const completionPosition = e.target.value === "beginning" ? "beginning" : "latest";
          syncDisplay({ completionPosition, completionPicked: true }, { completionPosition });
        }}>
          <option value="beginning">Go to its start</option>
          <option value="latest">Stay at the end</option>
        </select>}
      </Row>
      <Row label="Default project">
        {id => <select id={id} value={savedProject ?? ""} onChange={e => saveChatDisplay({ defaultProjectRef: e.target.value || undefined })}>
          <option value="">No project</option>
          {savedProject && !projects.some(p => projectRef(windowState, p) === savedProject) && <option disabled value={savedProject}>Unavailable</option>}
          {projects.map(p => <option key={p.id} value={projectRef(windowState, p)}>{p.name}{p.hostName && ` · ${p.hostName}`}</option>)}
        </select>}
      </Row>
    </Group>
    <Group title="What shows">
      <SwitchRow
        label="Updates"
        help="What a bot says while it works."
        checked={updatesOn}
        onChange={(on) => void change({ ...(owner ? { showUpdates: on } : {}), chatDisplay: { updates: on } }).catch(fail)}
      />
      <SwitchRow label="Thinking" checked={thinkingOn} onChange={syncThinking} />
      <SwitchRow label="Tool calls" checked={toolsOn} onChange={syncTools} />
      <SwitchRow
        label="Show usage under replies"
        help="Tokens and cost. Never sent to the model or kept in exports."
        checked={settings.chatDisplay?.usageLine === true}
        onChange={(on) => void change({ chatDisplay: { usageLine: on } }).catch(fail)}
      />
      {settings.chatDisplay?.usageLine === true && (
        <div className="set-row">
          <div className="set-label">
            <span className="set-name">Usage shows</span>
          </div>
          <div className="set-control">
            <Choices
              label="Usage shows"
              value={settings.chatDisplay.usageLineShows ?? "cost"}
              options={[{ id: "tokens", name: "Tokens" }, { id: "cost", name: "Tokens + cost" }]}
              onChange={(usageLineShows) => void change({ chatDisplay: { usageLineShows } }).catch(fail)}
            />
          </div>
        </div>
      )}
      {linkPreviews && (
        <SwitchRow
          label="Show link previews"
          help="Your computer loads public links and photos in replies."
          checked={!!settings.linkPreviews}
          onChange={(on) => void change({ linkPreviews: on }).catch(fail)}
        />
      )}
      {readAloud && <ReadAloudRow settings={settings} change={change} fail={fail} />}
      <SwitchRow
        label="Show routine chats"
        checked={!!settings.showRoutineChats}
        onChange={(on) => void change({ showRoutineChats: on }).catch(fail)}
      />
    </Group>
    </>
  );
}

/** The caps a person can pick for Tasks at once; any other whole number works from the command line. */
const TASK_CAPS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 48, 64];
const limitWord = (n: number) => (n === 0 ? "Unlimited" : String(n));

/** The numbers a person can pick for Replies at once; any other from 2 works from the command line. */
const REPLY_CAPS = [2, 3, 4, 6, 8, 10, 12, 16, 20, 24, 32, 48, 64];

/**
 * Settings › Running › Limits: how many replies (desktop/host-capacity.mjs) and Task Board tasks (desktop/task-limits.mjs)
 * run at once on this computer. Unlimited unless the person picks a cap. "Default" clears the setting, so the computer's
 * environment (BOTKINS_REPLIES_MAX, BOTKINS_TASKS_MAX, BOTKINS_TASKS_PER_BOT) or unlimited decides.
 * An older computer reports neither limit, or only one, and shows what it has.
 */
export function LimitSettings({ settings, replies, tasks, change, fail }: Props & { replies?: ReplyLimits; tasks?: TaskLimits }) {
  if (!replies && !tasks) return null;
  const pick = (key: "repliesMax" | "tasksMax" | "tasksPerBot", fallback: number, choices: number[]) => (id: string, d?: string) => {
    const saved = settings[key];
    const caps = typeof saved === "number" && saved > 0 && !choices.includes(saved) ? [...choices, saved].sort((a, b) => a - b) : choices;
    return (
      <select id={id} aria-describedby={d} value={saved ?? ""} onChange={(e) => void change({ [key]: e.target.value === "" ? null : Number(e.target.value) }).catch(fail)}>
        {fallback === 0 ? <option value="">Unlimited</option> : <option value="">Default ({limitWord(fallback)})</option>}
        {fallback !== 0 && <option value={0}>Unlimited</option>}
        {caps.map((n) => (
          <option key={n} value={n}>{n}</option>
        ))}
      </select>
    );
  };
  return (
    <Group title="Limits">
      {replies && <Row label="Replies at once" help="Across all chats.">{pick("repliesMax", replies.defaults.repliesMax, REPLY_CAPS)}</Row>}
      {tasks && <Row label="Tasks at once">{pick("tasksMax", tasks.defaults.tasksMax, TASK_CAPS)}</Row>}
      {tasks && <Row label="Tasks at once per bot">{pick("tasksPerBot", tasks.defaults.tasksPerBot, TASK_CAPS)}</Row>}
    </Group>
  );
}

/** Settings › Running › More: turning it on hands the tasks waiting in Review to the bots that made them (desktop/tasks.mjs). */
export function ReviewSettings({ settings, limits, change, fail }: Props & { limits?: TaskLimits }) {
  if (!limits) return null;
  return (
    <More>
      <Group>
        <SwitchRow
          label="Bots review older tasks they made"
          help="Sends tasks already in Review to the bot that made them."
          checked={settings.tasksCreatorReviewExisting === true}
          onChange={(on) => void change({ tasksCreatorReviewExisting: on }).catch(fail)}
        />
      </Group>
    </More>
  );
}

/** Off, or every 5 to 30 turns (desktop/summaries.mjs). */
const SUMMARY_TURNS = [0, ...Array.from({ length: 26 }, (_, i) => i + 5)];

/** Settings › Voice › In chat, the one home of this switch (and Settings › Chat for a member who can't open Voice). */
export function ReadAloudRow({ settings, change, fail }: Props) {
  return (
    <SwitchRow
      label="Read replies aloud"
      help="Reads each new reply in the open chat when it finishes."
      checked={!!settings.readAloud}
      onChange={(on) => void change({ readAloud: on }).catch(fail)}
    />
  );
}

/** What bots share with each other. People holds it; Settings › Chat does for a computer too old to have People. */
export function SharingRow({ settings, change, fail }: Props) {
  return (
    <Row label="Share across your bots" help="Sensitive facts and children's details are never shared, and team members never see any of it.">
      {(id, d) => (
        <select
          id={id}
          aria-describedby={d}
          value={settings.continuityShare ?? "off"}
          onChange={(e) => void change({ continuityShare: e.target.value as "off" | "people" | "all" }).catch(fail)}
        >
          <option value="off">Off</option>
          <option value="people">People and groups</option>
          <option value="all">People, groups and other memories</option>
        </select>
      )}
    </Row>
  );
}

/** The computer's learning switch, for one without the learning policy (its own is Learn as you go, src/LearningSettings.tsx). */
export function EarlierLearningSettings({ settings, change, fail }: Props) {
  if (settings.selfImprovement === undefined) return null;
  return (
    <Group title="Learning">
      <SwitchRow
        label="Bots learn from chats"
        help="From your corrections and their own failures. Each bot has its own switch too."
        checked={settings.selfImprovement !== false}
        onChange={(selfImprovement) => void change({ selfImprovement }).catch(fail)}
      />
    </Group>
  );
}

/**
 * The end of Settings › Chat: what few people change. `learning` says whether bots learn on this computer, or null while
 * that isn't known, which leaves out what depends on it. An older computer leaves out what it doesn't have.
 */
export function ChatMoreSettings({ settings, change, fail, chatMode, learning, owner, sharing }: Props & {
  chatMode?: "main" | "new";
  learning: boolean | null;
  owner: boolean;
  /** The computer has no People page to hold sharing. */
  sharing: boolean;
}) {
  const learns = owner && learning !== null && settings.selfImprovement !== undefined;
  return (
    <>
    {/* It uses the person's plan, so it stays in sight. */}
    {learns && settings.upkeep !== undefined && (
      <Group>
        <SwitchRow
          label="Background upkeep"
          help="Tidies memory and skills in quiet moments. Uses your AI plan."
          checked={settings.upkeep !== false}
          disabled={!learning}
          onChange={(upkeep) => void change({ upkeep }).catch(fail)}
        />
      </Group>
    )}
    <More>
      <Group>
        <SwitchRow
          label="Real-time emoji reactions"
          help="When off, your bot sees reactions with your next message."
          checked={settings.chatDisplay?.realtimeReactions !== false}
          onChange={(realtimeReactions) => void change({ chatDisplay: { realtimeReactions } }).catch(fail)}
        />
        <SwitchRow
          label="Animate replies"
          help="Words fade in as a reply is written."
          checked={settings.animateReplies !== false}
          onChange={(animateReplies) => saveChatDisplay({ animateReplies })}
        />
        {chatMode && <Row label="Send bot alerts to">
          {id => <select id={id} value={chatMode} onChange={e => void window.botkins.setProactiveChatMode(e.target.value === "new" ? "new" : "main").catch(fail)}>
            <option value="main">Main chat</option>
            <option value="new">A new chat</option>
          </select>}
        </Row>}
        {owner && settings.autoSummarize !== undefined && (
          <Row label="Name chats automatically" help="Uses the routines model. Chats you rename keep your title.">
            {(id, d) => (
              <select id={id} aria-describedby={d} value={settings.autoSummarize} onChange={(e) => void change({ autoSummarize: Number(e.target.value) }).catch(fail)}>
                {SUMMARY_TURNS.map((turns) => (
                  <option key={turns} value={turns}>
                    {turns ? "Every " + turns + " turns" : "Off"}
                  </option>
                ))}
              </select>
            )}
          </Row>
        )}
        {learns && (
          <Row label="Changes per review" help="The most a bot changes after it looks back at a chat.">
            {(id, d) => (
              <select id={id} aria-describedby={d} value={settings.selfImprovementMaxChanges ?? 3} disabled={!learning} onChange={(e) => void change({ selfImprovementMaxChanges: Number(e.target.value) }).catch(fail)}>
                {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n === 3 ? "3 (default)" : n}
                  </option>
                ))}
              </select>
            )}
          </Row>
        )}
        {owner && settings.continuityParts !== undefined && (
          <SwitchRow
            label="Use what bots know about you"
            help="Your preferences, people and memory, in your own chats only."
            checked={settings.continuityParts !== "off"}
            onChange={(on) => void change({ continuityParts: on ? "on" : "off" }).catch(fail)}
          />
        )}
        {owner && sharing && settings.continuityShare !== undefined && <SharingRow settings={settings} change={change} fail={fail} />}
      </Group>
    </More>
    </>
  );
}

/** Settings › Approvals: what a bot may do without asking, and when it asks a question first. */
export function BehaviorSettings({ settings, change, fail }: Props) {
  const [instructions, setInstructions] = useState(settings.clarificationInstructions),
    [message, setMessage] = useState("");
  const dialogs = useAsk();
  const update = (p: Patch) => change(p).catch(fail);
  const forget = async () => {
    if (!(await dialogs.ask({ title: "Forget remembered approvals?", body: "Bots will ask again before using tools.", confirm: "Forget", danger: true }))) return;
    await window.botkins.clearApprovals().then(() => setMessage("Forgotten."), fail);
  };
  return (
    <>
      {dialogs.node}
      <Group>
        <Row label="Approval level" help={approvalHelp[settings.approval]}>
          {(id, d) => (
            <select
              id={id}
              aria-describedby={d}
              value={settings.approval}
              onChange={(e) => void update({ approval: e.target.value as Values["approval"] })}
            >
              <option value="ask">Ask every time</option>
              <option value="read">Allow reading</option>
              <option value="assisted">Let the model decide</option>
              <option value="all">Approve all</option>
            </select>
          )}
        </Row>
        <ValueRow
          label="Remembered approvals"
          help="Tools and teammates you chose to always allow."
          value={<button type="button" className="set-button" onClick={() => void forget()}>Forget…</button>}
        />
      </Group>
      <Group title="Ask me first when">
        {Object.entries(scenarios).map(([key, title]) => (
          <SwitchRow
            key={key}
            label={title}
            checked={settings.clarify.includes(key)}
            onChange={(on) =>
              void update({
                clarify: on ? [...settings.clarify, key] : settings.clarify.filter((k) => k !== key),
              })
            }
          />
        ))}
      </Group>
      <form
        className="set-group"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await change({ clarificationInstructions: instructions });
            setMessage("Question instructions saved.");
          } catch (error) {
            fail(error);
          }
        }}
      >
        <div className="set-card">
          <Row label="Custom question instructions" help="Added for every bot. Each bot can add its own." stacked>
            {(id, d) => (
              <textarea
                id={id}
                aria-describedby={d}
                rows={2}
                maxLength={4000}
                value={instructions}
                placeholder="Ask about the audience before drafting a report."
                onChange={(e) => {
                  setInstructions(e.target.value);
                  setMessage("");
                }}
              />
            )}
          </Row>
          {instructions.trim() !== settings.clarificationInstructions && <div className="set-actions">
            <button type="submit" className="set-button">Save instructions</button>
          </div>}
        </div>
      </form>
      {message && (
        <p className="set-status" role="status">
          {message}
        </p>
      )}
    </>
  );
}
