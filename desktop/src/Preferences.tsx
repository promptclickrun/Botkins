import { saveChatDisplay } from "./chatDisplay";
import { projectRef, threadProjects } from "./threadProject";
import { isKnownHarness, visibleHarnessPrograms } from "./shared/harness";
import { pairOfWork, type WorkInChat } from "./shared/workStory";
import { CACHE_WARMING_HELP, CODE_MODE_HELP, HARNESS_ENGINE_CHOICES, HARNESS_ENGINE_HELP, harnessEngineForHost, harnessEngineOf } from "./shared/harnessEngine";
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Check, Monitor, Moon, Sun } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { SettingsLink } from "./SettingsNavigation";
import type { SectionId } from "./settingsLayout";
import { Button, Slider } from "glisse";
import type { Preferences as Values, Appearance, Bot, HarnessStatus, QuickChatStatus, ReplyLimits, State, TaskLimits } from "./types";
import { readStartScreen, saveStartScreen, START_SCREENS } from "./startScreen";
import { BackdropPreview } from "./Backdrop";
import { ThinkingSlider } from "./ThinkingSlider";
import { thinkingStyles, thinkingStyleOf } from "./shared/thinkingScene";
import { GlassSegmented, tabWidthCss } from "./GlisseUI";
import { ProviderTool } from "./ProviderCommand";
import { formatShortcutForDisplay, keyEventToAccelerator } from "./quickChatShortcut";
import { Group, Row, SwitchRow, ValueRow, errorText } from "./SettingsRows";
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
  copilot: "Runs every model on the Copilot SDK with shared tools and skills.",
  provider: "Each model uses its provider's own command-line tools.",
  pi: "Pi runs every model on its own plan (Copilot Auto uses Copilot SDK).",
  botkins: "Botkins' default harness for every model and plan (Copilot Auto uses Copilot SDK).",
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

/** Settings › General: Compact on resume + auto-compaction trigger & retention floor, shown under Models alongside Default compaction model. */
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
        help="Starts auto-compaction once a chat reaches this share of the model's context window."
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
        label="Compaction retention floor"
        help="Minimum share of the context window kept verbatim from the newest turns when compacting."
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
        help="Compacts a large chat before your next message after sitting idle this long. Small chats are skipped."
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
  auto: "The Botkins harness loads extra tools only when a bot searches for them. Other harnesses load every allowed tool up front.",
  always: "Loads every allowed tool up front. Tools you turned off stay off.",
  deferred: "Loads extra tools only when a bot searches for them.",
};

export { HARNESS_ENGINE_CHOICES, HARNESS_ENGINE_HELP };

const MODEL_METER_CHOICES: { id: NonNullable<Values["modelMeter"]>; name: string }[] = [
  { id: "auto", name: "Auto" },
  { id: "on", name: "On" },
  { id: "off", name: "Off" },
];
const MODEL_METER_HELP: Record<NonNullable<Values["modelMeter"]>, string> = {
  auto: "With the Botkins harness, frontier models see their context, tokens and API price after each tool round. You never see it.",
  on: "With the Botkins harness, every model sees its context, tokens and API price after each tool round. You never see it.",
  off: "Models don't see their own usage.",
};

/** Settings › General › Harness: one harness for every plan (the Copilot SDK), or each provider's own. */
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
}: Props & { setup?: boolean; windows?: boolean; cliSetup?: boolean; computer?: string; hostId?: string; olderHost?: { name: string; id: string } }) {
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
  return (
    <Group title="Harness">
      <div className="set-row stacked">
        <div className="set-label">
          <span className="set-name" id="harness-label">What runs your bots</span>
        </div>
        <div className="harness-list" role="radiogroup" aria-labelledby="harness-label">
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
      {harness === "botkins" && engine === "botkins" && settings.cacheWarming !== undefined && (
        <SwitchRow
          label="Keep chats warm"
          help={CACHE_WARMING_HELP}
          checked={settings.cacheWarming}
          onChange={(cacheWarming) => void change({ cacheWarming }).catch(fail)}
        />
      )}
      <div className="set-row">
        <div className="set-label">
          <span className="set-name">Tool loading</span>
          <small>{TOOL_LOADING_HELP[toolLoading]}</small>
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
            <small>{MODEL_METER_HELP[settings.modelMeter]}</small>
          </div>
          <div className="set-control">
            <Choices label="Model meter" value={settings.modelMeter} options={MODEL_METER_CHOICES} onChange={(modelMeter) => void change({ modelMeter }).catch(fail)} />
          </div>
        </div>
      )}
      <SwitchRow
        label="Keep prompt cache longer"
        help="With Botkins or Pi, keeps a chat's cache for an hour instead of five minutes where the provider allows it."
        checked={settings.longPromptCache ?? true}
        onChange={(on) => void change({ longPromptCache: on }).catch(fail)}
      />
      <Row
        label="Stop a tool that runs longer than"
        help="Stops a tool that sits idle this long. Busy ones keep going."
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
      {/* Kept mounted after an install, so each result stays. With "provider-cli-setup-v1" it also shows the command's selected copy. */}
      {shownPrograms.map((program) => (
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
      ))}
    </Group>
  );
}

/** Settings › Advanced › Background: keep running when the window is closed, and start with the computer. */
export function BackgroundSettings({ settings, change, fail }: Props) {
  const background = settings.background ?? { keepRunning: true, runAtStartup: false };
  const mac = /Mac/.test(navigator.platform);
  const set = (patch: Partial<typeof background>) => void change({ background: { ...background, ...patch } }).catch(fail);
  return (
    <Group title="Background">
      <SwitchRow
        label="Keep running when the window is closed"
        help={"Stays in the " + (mac ? "menu bar" : "taskbar") + " for routines and phone links."}
        checked={background.keepRunning}
        onChange={(on) => set({ keepRunning: on })}
      />
      <SwitchRow label="Run at startup" help="Launch in the background at sign-in." checked={background.runAtStartup} onChange={(on) => set({ runAtStartup: on })} />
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

/** Settings › This computer › Running: Quick Chat global shortcut (computer-local). */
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
    <Group
      title="Quick Chat"
      footer={
        mac
          ? "Saved on this Mac only. Press the shortcut from any app to open a small composer to your last-used bot."
          : "Saved on this computer only. Press the shortcut from any app to open a small composer to your last-used bot."
      }
    >
      <SwitchRow
        label="Global Quick Chat shortcut"
        help={"Opens Quick Chat even when Botkins is hidden in the " + (mac ? "menu bar." : "tray.")}
        checked={current.enabled}
        onChange={(enabled) => void saveQuickChat({ enabled, shortcut: current.shortcut })}
      />
      {current.enabled && (
        <Row
          label="Shortcut"
          help={
            recording
              ? "Press a modifier plus a key now, or press Esc to cancel."
              : "Pick a preset or record your own key combination."
          }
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

export function ThinkingStyleSettings({ settings, change, fail, bot }: Props & { bot?: Bot }) {
  const [effort, setEffort] = useState("medium");
  const style = thinkingStyleOf(settings.appearance?.thinkingStyle);
  return <Group title="Scene" footer="Move the slider to preview it. This doesn't change how much your model thinks.">
    <div className="set-row stacked ts-preview">
      <Choices label="Thinking style" options={thinkingStyles} value={style} onChange={(thinkingStyle) => void change({ appearance: { thinkingStyle } }).catch(fail)} />
      <ThinkingSlider preview={style} label="Thinking preview" levels={["none", "low", "medium", "high", "xhigh"]} value={effort} onChange={setEffort} bot={bot} />
    </div>
  </Group>;
}

/**
 * The top of Settings › Appearance: a short chat drawn in the chosen theme, backdrop, bubbles, font
 * and text size, so every choice below shows here as it is made. It draws from the page's own
 * styles, so it changes with them. Nothing in it moves.
 */
export function AppearanceStudio({ appearance, bot }: { appearance: Appearance; bot?: Bot }) {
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

/** Settings › Appearance: the theme for light and dark, contrast, font, text size, chat bubbles and what a conversation shows. */
export function AppearanceSettings({ settings, change, fail, bot, open, manageConversations }: Props & { bot?: Bot; open: (id: SectionId) => void; manageConversations: boolean }) {
  const [startScreen, setStartScreen] = useState(readStartScreen);
  const a = settings.appearance;
  const update = (p: Partial<Appearance>) => change({ appearance: p }).catch(fail);
  const toggle = (p: Patch) => void change(p).catch(fail);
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
        <h3>Start screen</h3>
        <Choices label="Start screen" value={startScreen} options={START_SCREENS} onChange={next => {
          try { saveStartScreen(next); setStartScreen(next); }
          catch { fail(new Error("Couldn’t save the start screen on this device.")); }
        }} />
      </section>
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
        <h3>Accent</h3>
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
      <Group title="Display">
        <Row label="Text size">{(id) => <select id={id} value={a.textSize} onChange={(e) => {
          const size = TEXT_SIZES.find((item) => item.id === e.target.value);
          if (size) void update({ textSize: size.id });
        }}>{TEXT_SIZES.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select>}</Row>
        <SettingsLink page="sliders" open={open} value={thinkingStyles.find((item) => item.id === thinkingStyle)?.name} />
        <SwitchRow label="Avatar animations" help="Motion in avatars and thinking scenes." checked={a.avatarAnimations !== false} onChange={(avatarAnimations) => void update({ avatarAnimations })} />
        <SettingsLink page="sidebar" open={open} />
        <SwitchRow
          label="Use a different theme in dark mode"
          help={separate ? "Light: " + themeOf(a.colorTheme).name + " · Dark: " + themeOf(darkTheme).name : undefined}
          checked={separate}
          onChange={(on) => {
            setTarget(on ? "dark" : mode);
            void update({ darkColorTheme: on ? a.colorTheme : null });
          }}
        />
        <Row label="Contrast" help="Stronger lines and clearer quiet text across the app." stacked>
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
      </Group>
      <Group title="Your messages">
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
        <div className="set-row set-preview" aria-hidden="true">
          <span className="set-name">Preview</span>
          <div className="bubble-preview">
            <article className="user">Message preview</article>
          </div>
        </div>
      </Group>
      <Group title="Agent messages">
        <div className="set-row">
          <div className="set-label">
            <span>Display style</span>
            <small>Replies on the canvas or in bubbles.</small>
          </div>
          <div className="set-control">
            <Choices
              label="Agent message style"
              value={agentMessages}
              options={[
                { id: "canvas", name: "Canvas" },
                { id: "bubbles", name: "Bubbles" },
              ]}
              onChange={(next) => void update({ agentMessages: next })}
            />
          </div>
        </div>
        <SwitchRow
          label="Use theme color for agent replies"
          help="Default color for agent bubbles unless an agent sets its own."
          checked={agentBubble === "theme"}
          onChange={(on) => void update({ agentBubble: on ? "theme" : agentHex })}
        />
        {agentBubble !== "theme" && (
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
                aria-label="Custom default agent bubble color"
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
        <div className="set-row set-preview" aria-hidden="true">
          <span className="set-name">Preview</span>
          <div className="bubble-preview">
            <div
              className={"agent-msg-preview" + (agentMessages === "bubbles" ? " is-bubble" : "") + (agentBubble !== "theme" ? " is-custom" : "")}
              style={
                agentMessages === "bubbles" && agentBubble !== "theme"
                  ? { background: agentBubble, color: inkOn(agentBubble) }
                  : undefined
              }
            >
              Your plan for today is ready.
            </div>
          </div>
        </div>
      </Group>
      {/* Steps, Thinking and Updates are in Settings › Chat (ChatDisplaySettings). */}
      {manageConversations && <Group title="Conversations">
        <SwitchRow
          label="Show link previews"
          help="Fetches the first link in a reply, never a private or local one."
          checked={!!settings.linkPreviews}
          onChange={(on) => toggle({ linkPreviews: on })}
        />
        <SwitchRow
          label="Read replies aloud"
          help="Speaks each new reply in the open chat."
          checked={!!settings.readAloud}
          onChange={(on) => toggle({ readAloud: on })}
        />
      </Group>}
    </>
  );
}

const scenarios: Record<string, string> = {
  missing: "Details are missing or ambiguous",
  choices: "A tradeoff depends on my preference",
  changes: "A change is difficult to reverse",
};
const approvalHelp: Record<Values["approval"], string> = {
  ask: "You review each request in the chat.",
  read: "Approves file reads and read-only MCP tools. Asks for the rest.",
  assisted: "Your model provider asks you only when it needs a decision.",
  all: "Approves every request, commands and file changes too. Managed policies still apply.",
};

/** What each Work in chat choice does (the phone's words too: mobile/src/features/settings/Chat.tsx). */
const WORK_HELP: Record<WorkInChat, string> = {
  off: "Off: right-click a reply to see the work.",
  lines: "Lines: click the summary above a reply to see the work.",
  full: "Full: show the work expanded above the reply.",
};

export function ChatDisplaySettings({
  windowState,
  settings,
  change,
  chatMode,
  mainChats = true,
  workSync = true,
  switchSync = true,
  owner = true,
  fail,
}: Pick<Props, "settings" | "change" | "fail"> & {
  windowState: State;
  chatMode?: "main" | "new";
  mainChats?: boolean;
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
  // Work in chat controls how finished work folds after a turn ends; Updates, Thinking, and Tool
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
    <Group title="Chat">
      <Row label="Work in chat" help={WORK_HELP[work]}>
        {(id, desc) => <select id={id} aria-describedby={desc} value={work} onChange={e => syncWork(e.target.value as WorkInChat)}>
          <option value="off">Off</option><option value="lines">Lines</option><option value="full">Full</option>
        </select>}
      </Row>
      <SwitchRow
        label="Updates"
        help="Interim assistant messages in the chat."
        checked={updatesOn}
        onChange={(on) => void change({ ...(owner ? { showUpdates: on } : {}), chatDisplay: { updates: on } }).catch(fail)}
      />
      <SwitchRow
        label="Thinking"
        help="Chain of thought and reasoning in the chat."
        checked={thinkingOn}
        onChange={syncThinking}
      />
      <SwitchRow
        label="Tool calls"
        help="Tool calls and code steps in the chat."
        checked={toolsOn}
        onChange={syncTools}
      />
      <SwitchRow
        label="Real-time emoji reactions"
        help="When off, your bot sees reactions with your next message."
        checked={settings.chatDisplay?.realtimeReactions !== false}
        onChange={(realtimeReactions) => void change({ chatDisplay: { realtimeReactions } }).catch(fail)}
      />
      <SwitchRow
        label="Show routine chats"
        help="List chats that routines start."
        checked={!!settings.showRoutineChats}
        onChange={(on) => void change({ showRoutineChats: on }).catch(fail)}
      />
      <SwitchRow
        label="Show usage under replies"
        help="Tokens and cost of each turn, in small text below the reply. Never sent to the model or kept in exports."
        checked={settings.chatDisplay?.usageLine === true}
        onChange={(on) => void change({ chatDisplay: { usageLine: on } }).catch(fail)}
      />
      {settings.chatDisplay?.usageLine === true && (
        <div className="set-row">
          <div className="set-label">
            <span className="set-name">Show</span>
            <small>What the line includes</small>
          </div>
          <div className="set-control">
            <Choices
              label="Show"
              value={settings.chatDisplay.usageLineShows ?? "cost"}
              options={[{ id: "tokens", name: "Tokens" }, { id: "cost", name: "Tokens + cost" }]}
              onChange={(usageLineShows) => void change({ chatDisplay: { usageLineShows } }).catch(fail)}
            />
          </div>
        </div>
      )}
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
      <Row label="Position after response completes">
        {(id) => <select className="completion-position" id={id} value={settings.completionPosition ?? "latest"} onChange={e => {
          const completionPosition = e.target.value === "beginning" ? "beginning" : "latest";
          syncDisplay({ completionPosition }, { completionPosition });
        }}>
          <option value="latest">Keep at latest content</option>
          <option value="beginning">Show beginning of completed response</option>
        </select>}
      </Row>
      <Row label="When you select a bot">
        {(id) => <select className="bot-tap" id={id} value={settings.botTap === "main" && !mainChats ? "latest" : settings.botTap ?? (mainChats ? "main" : "latest")} onChange={e => {
          const botTap = e.target.value as NonNullable<Values["botTap"]>;
          syncDisplay({ botTap }, { botTap });
        }}>
          {mainChats && <option value="main">Open Main chat</option>}
          <option value="latest">Open the latest chat</option>
          <option value="new">Start a new chat</option>
        </select>}
      </Row>
      <Row label="Default project">
        {id => <select id={id} value={savedProject ?? ""} onChange={e => saveChatDisplay({ defaultProjectRef: e.target.value || undefined })}>
          <option value="">No project</option>
          {savedProject && !projects.some(p => projectRef(windowState, p) === savedProject) && <option disabled value={savedProject}>Unavailable</option>}
          {projects.map(p => <option key={p.id} value={projectRef(windowState, p)}>{p.name}{p.hostName && ` · ${p.hostName}`}</option>)}
        </select>}
      </Row>
      <Row label="Chats in Inbox">
        {id => <select id={id} value={settings.inboxPinView ?? "half"} onChange={e => {
          saveChatDisplay({ inboxPinView: e.target.value === "full" ? "full" : "half" });
        }}>
          <option value="half">Half chat</option>
          <option value="full">Full chat</option>
        </select>}
      </Row>
      {chatMode && <Row label="Proactive signals" help="Where your bots send alerts delivered to chat.">
        {id => <select id={id} value={chatMode} onChange={e => void window.botkins.setProactiveChatMode(e.target.value === "new" ? "new" : "main").catch(fail)}>
          <option value="main">Main chat</option>
          <option value="new">New chat every time</option>
        </select>}
      </Row>}
    </Group>
  );
}

/** The caps a person can pick for Tasks at once; any other whole number works from the command line. */
const TASK_CAPS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 48, 64];
const limitWord = (n: number) => (n === 0 ? "Unlimited" : String(n));

/**
 * Settings › General › Tasks: how many Task Board tasks run at once, on the computer and for each bot (desktop/task-limits.mjs).
 * Unlimited unless the person picks a cap. "Default" clears the setting, so the computer's environment
 * (BOTKINS_TASKS_MAX, BOTKINS_TASKS_PER_BOT) or unlimited decides. Hidden for an older computer.
 */
export function TaskSettings({ settings, limits, change, fail }: Props & { limits?: TaskLimits }) {
  if (!limits) return null;
  const pick = (key: "tasksMax" | "tasksPerBot", label: string) => {
    const saved = settings[key];
    const caps = typeof saved === "number" && saved > 0 && !TASK_CAPS.includes(saved) ? [...TASK_CAPS, saved].sort((a, b) => a - b) : TASK_CAPS;
    return (
      <Row label={label}>
        {(id) => (
          <select id={id} value={saved ?? ""} onChange={(e) => void change({ [key]: e.target.value === "" ? null : Number(e.target.value) }).catch(fail)}>
            {limits.defaults[key] === 0 ? <option value="">Unlimited</option> : <option value="">Default ({limitWord(limits.defaults[key])})</option>}
            {limits.defaults[key] !== 0 && <option value={0}>Unlimited</option>}
            {caps.map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        )}
      </Row>
    );
  };
  return (
    <Group title="Tasks">
      {pick("tasksMax", "Tasks at once")}
      {pick("tasksPerBot", "Tasks at once per bot")}
      <SwitchRow
        label="Route existing bot-created Review tasks to creator"
        checked={settings.tasksCreatorReviewExisting === true}
        onChange={(on) => void change({ tasksCreatorReviewExisting: on }).catch(fail)}
      />
    </Group>
  );
}

/** The numbers a person can pick for Replies at once; any other from 2 works from the command line. */
const REPLY_CAPS = [2, 3, 4, 6, 8, 10, 12, 16, 20, 24, 32, 48, 64];

/**
 * Settings › Running › Replies: how many replies run at once on this computer, all chats together (desktop/host-capacity.mjs).
 * Unlimited unless the person picks a cap. Default clears the
 * setting, so BOTKINS_REPLIES_MAX or unlimited decides. Hidden for an older computer.
 */
export function ReplySettings({ settings, limits, change, fail }: Props & { limits?: ReplyLimits }) {
  if (!limits) return null;
  const saved = settings.repliesMax;
  const caps = typeof saved === "number" && saved > 0 && !REPLY_CAPS.includes(saved) ? [...REPLY_CAPS, saved].sort((a, b) => a - b) : REPLY_CAPS;
  const fallback = limits.defaults.repliesMax;
  return (
    <Group title="Replies">
      <Row label="Replies at once" help="Applies across all chats. Choose Unlimited to let each chat start right away.">
        {(id) => (
          <select id={id} value={saved ?? ""} onChange={(e) => void change({ repliesMax: e.target.value === "" ? null : Number(e.target.value) }).catch(fail)}>
            {fallback === 0 ? <option value="">Unlimited</option> : <option value="">Default ({limitWord(fallback)})</option>}
            {fallback !== 0 && <option value={0}>Unlimited</option>}
            {caps.map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        )}
      </Row>
    </Group>
  );
}

/** Off, or every 5 to 30 turns (desktop/summaries.mjs). */
const SUMMARY_TURNS = [0, ...Array.from({ length: 26 }, (_, i) => i + 5)];

/** Settings › Chat › Chat titles: whether a chat is named from its first message, and how often it is renamed after. Hidden for an older computer. */
export function SummarySettings({ settings, change, fail }: Props) {
  if (settings.autoSummarize === undefined) return null;
  return (
    <Group title="Chat titles" footer="Uses the routines model. Chats you rename keep your title.">
      <Row label="Auto-summarize">
        {(id) => (
          <select id={id} value={settings.autoSummarize} onChange={(e) => void change({ autoSummarize: Number(e.target.value) }).catch(fail)}>
            {SUMMARY_TURNS.map((turns) => (
              <option key={turns} value={turns}>
                {turns ? "Every " + turns + " turns" : "Off"}
              </option>
            ))}
          </select>
        )}
      </Row>
    </Group>
  );
}

/**
 * Settings › Chat › Self-improvement: the computer's switch (desktop/hill-climber.mjs). Each bot's own is on its page. Hidden for an older computer.
 * With the learning policy (`learning`, src/LearningSettings.tsx) its switch is Learn as you go there, and this group keeps the rest.
 */
export function SelfImprovementSettings({ settings, change, fail, learning }: Props & { learning?: { on: boolean } }) {
  if (settings.selfImprovement === undefined) return null;
  const off = learning ? !learning.on : settings.selfImprovement === false;
  return (
    <Group title={learning ? "Reviews and upkeep" : "Self-improvement"} footer={learning ? "How often agents review their chats, and quiet background upkeep. Each bot's page has its own switches." : "Bots learn from your corrections and their own failures, and run quiet background upkeep passes. Each bot's page has its own switches and change log."}>
      {!learning && <SwitchRow label="Bots learn from chats" checked={settings.selfImprovement !== false} onChange={(selfImprovement) => void change({ selfImprovement }).catch(fail)} />}
      {settings.upkeep !== undefined && (
        <SwitchRow
          label="Background upkeep"
          help="Quiet-moment and scheduled upkeep passes for bots on this computer."
          checked={settings.upkeep !== false}
          disabled={off}
          onChange={(upkeep) => void change({ upkeep }).catch(fail)}
        />
      )}
      <Row label="Changes per review">
        {(id) => (
          <select id={id} value={settings.selfImprovementMaxChanges ?? 3} disabled={off} onChange={(e) => void change({ selfImprovementMaxChanges: Number(e.target.value) }).catch(fail)}>
            {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n === 3 ? "3 (default)" : n}
              </option>
            ))}
          </select>
        )}
      </Row>
      {settings.continuityShare !== undefined && (
        <Row label="Share memory bank across bots" help="Off keeps each bot separate; People shares people and group pages; All shares non-sensitive bank entries too. Sensitive memories are never shared.">
          {(id, d) => (
            <select
              id={id}
              aria-describedby={d}
              value={settings.continuityShare ?? "off"}
              onChange={(e) => void change({ continuityShare: e.target.value as "off" | "people" | "all" }).catch(fail)}
            >
              <option value="off">Off (each bot separate)</option>
              <option value="people">People and groups</option>
              <option value="all">All bots (non-sensitive)</option>
            </select>
          )}
        </Row>
      )}
      {settings.continuityParts !== undefined && (
        <SwitchRow
          label="Personal continuity context"
          help="Include personal tools, preferences, people, domains, synthesis, and memory in owner-only chats."
          checked={settings.continuityParts !== "off"}
          onChange={(on) => void change({ continuityParts: on ? "on" : "off" }).catch(fail)}
        />
      )}
    </Group>
  );
}

/** Settings › Chats & approvals: the global tool approval level and when bots ask clarifying questions. */
export function BehaviorSettings({ settings, change, fail }: Props) {
  const [instructions, setInstructions] = useState(settings.clarificationInstructions),
    [message, setMessage] = useState("");
  const update = (p: Patch) => change(p).catch(fail);
  return (
    <>
      <Group title="Tool approvals">
        <Row label="Approval level" help={approvalHelp[settings.approval]}>
          {(id, d) => (
            <select
              id={id}
              aria-describedby={d}
              value={settings.approval}
              onChange={(e) => void update({ approval: e.target.value as Values["approval"] })}
            >
              <option value="ask">Ask for each request</option>
              <option value="read">Auto-approve read-only tools</option>
              <option value="assisted">Assisted approvals</option>
              <option value="all">Approve all tools (YOLO)</option>
            </select>
          )}
        </Row>
        <ValueRow
          label="Remembered approvals"
          help="Saved tool and Teamwork approvals."
          value={
            <Button
              variant="glass"
              className="lg-compact"
              onClick={() =>
                window.botkins
                  .clearApprovals()
                  .then(() => setMessage("Remembered approvals cleared."))
                  .catch(fail)
              }
            >
              Clear remembered approvals
            </Button>
          }
        />
      </Group>
      <Group title="Ask me a question when">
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
          <div className="set-actions">
            <Button type="submit" variant="filled" className="lg-compact">Save instructions</Button>
          </div>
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
