import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { BotAvatar } from "./Avatar";
import type { Bot, Preferences, ProactiveSettings, State } from "./types";
import { openBotPage } from "./access";
import { proactiveOf } from "./BotProactive";
import { alertsTodayWords } from "./shared/proactiveHours";
import { verificationWarning } from "./shared/proactiveLog";
import { useAsk } from "./Pages";
import { Group, SwitchRow, errorText } from "./SettingsRows";

const minutes = (m: number) => (m < 60 ? m + " minutes" : m / 60 + (m === 60 ? " hour" : " hours"));

/** Settings › Experimental: features that are new and may change. */
export default function ExperimentalSettings({ state, bots, settings, change }: { state: State; bots: Bot[]; settings: Preferences; change: (patch: { proactive: Partial<ProactiveSettings> }) => Promise<void> }) {
  const [error, setError] = useState("");
  const dialogs = useAsk();
  const on = settings.proactive?.enabled === true;
  const set = (enabled: boolean) => {
    setError("");
    void change({ proactive: { enabled } }).catch((e) => setError(errorText(e)));
  };
  const turnOn = async () => {
    const yes = await dialogs.ask({
      title: "Turn on the Proactive agent?",
      body: "Bots you set up wake on their own, read what their tools reach (like your inbox and calendar) and message people unattended. Each wake uses the model.",
      confirm: "Turn on",
    });
    if (yes) set(true);
  };
  const proactive = bots.flatMap((bot) => {
    const entry = state.proactive?.bots[bot.id];
    if (!entry?.enabled) return [];
    const p = proactiveOf(entry);
    const people = Object.keys(p.people ?? {}).length;
    const summary = p.setUp
      ? "Checks every " + minutes(p.every) + (p.sweepHours ? ", looks around every " + minutes(p.sweepHours * 60) : "") + ". " + alertsTodayWords(p.pings, p.maxPerDay, p.alertPolicy).line + "." + (people > 1 ? " Looks out for " + people + " people." : "")
      : "Not set up yet.";
    const latest = p.log?.[0];
    return [{ bot, help: [verificationWarning(latest), summary].filter(Boolean).join(" ") }];
  });
  return (
    <>
      <Group footer={"New, and can use more of your model than you expect. Only this computer's owner can change it." + (on && !proactive.length ? " Set it up on a bot's page." : "")}>
        <SwitchRow
          label="Proactive agent"
          help="Bots you set up wake on their own and draft offers. They never send or delete without asking you."
          checked={on}
          onChange={(next) => (next ? void turnOn() : set(false))}
        />
      </Group>
      {proactive.length > 0 && (
        <Group title="Bots">
          {proactive.map(({ bot, help }) => (
            <button key={bot.id} type="button" className="set-row set-row-link" onClick={() => openBotPage(bot.id)}>
              <BotAvatar bot={bot} size={32} />
              <span className="set-label"><span>{bot.name}</span><small>{help}</small></span>
              {!on && <span className="set-value">Paused</span>}
              <ChevronRight size={16} className="set-chevron" aria-hidden="true" />
            </button>
          ))}
        </Group>
      )}
      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}
      {dialogs.node}
    </>
  );
}
