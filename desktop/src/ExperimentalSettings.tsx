import { useState } from "react";
import type { Bot, Preferences, ProactiveSettings, State } from "./types";
import { openBotPage } from "./access";
import { canManageUpkeepLimit } from "./BotLearning";
import { proactiveOf } from "./BotProactive";
import { isBudgetHold, verificationWarning } from "./shared/proactiveLog";
import { useAsk } from "./Pages";
import { Group, Row, SwitchRow, ValueRow, errorText } from "./SettingsRows";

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
      ? "Checks every " + minutes(p.every) + (p.sweepHours ? ", looks around every " + minutes(p.sweepHours * 60) : "") + ". Alerts today: " + (p.pings ?? 0) + " of " + p.maxPerDay + "." + (people > 1 ? " Looks out for " + people + " people." : "")
      : "Not set up yet.";
    const latest = p.log?.[0];
    return [{
      bot,
      help: [verificationWarning(latest), summary].filter(Boolean).join(" "),
      canChangeLimit: isBudgetHold(latest) && canManageUpkeepLimit(state, bot),
    }];
  });
  return (
    <>
      <Group
        title="Proactive agent"
        footer="Bots wake on a schedule and draft offers. They never send or delete without asking you."
      >
        <SwitchRow label="Proactive agent" help="Applies to this computer. Team members can't change it." checked={on} onChange={(next) => (next ? void turnOn() : set(false))} />
      </Group>
      <Group title="Bots with a Proactive agent" footer={on ? undefined : "Paused while turned off above."}>
        {proactive.length ? (
          proactive.map(({ bot, help, canChangeLimit }) => (
            <Row key={bot.id} label={bot.name} help={help}>
              {() =>
                canChangeLimit ? (
                  <div className="set-buttons">
                    <button
                      type="button"
                      className="set-button"
                      onClick={() => openBotPage(bot.id, { detail: "learning", focus: "upkeepLimit" })}
                    >
                      Change upkeep limit
                    </button>
                    <button type="button" className="set-button" onClick={() => openBotPage(bot.id)}>
                      Open {bot.name}
                    </button>
                  </div>
                ) : (
                  <button type="button" onClick={() => openBotPage(bot.id)}>
                    Open {bot.name}
                  </button>
                )
              }
            </Row>
          ))
        ) : (
          <ValueRow label="No bot yet" value="—" help="Set up Proactive on a bot's page." />
        )}
      </Group>
      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}
      {dialogs.node}
    </>
  );
}
