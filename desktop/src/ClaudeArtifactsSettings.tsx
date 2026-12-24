// Settings › Tools and context › Claude artifacts: availability (Claude Code + claude.ai subscription),
// the model that builds them, and the bots that publish without asking.
import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useAsk } from "./Pages";
import { Choices } from "./Preferences";
import { Group, Sheet, SwitchRow, ValueRow, errorText } from "./SettingsRows";
import type { Bot, ClaudeArtifactsStatus } from "./types";

const MODEL_OPTIONS: { id: "haiku" | "sonnet" | "opus"; name: string }[] = [
  { id: "haiku", name: "Haiku" },
  { id: "sonnet", name: "Sonnet" },
  { id: "opus", name: "Opus" },
];

export function ClaudeArtifactsSettings({
  bots,
  providerRevision,
  fail,
}: {
  bots: Bot[];
  providerRevision?: number;
  fail: (e: unknown) => void;
}) {
  const [status, setStatus] = useState<ClaudeArtifactsStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const dialogs = useAsk();

  const load = (refresh = false) => {
    const fn = window.botkins["claudeArtifacts.status"];
    if (!fn) return;
    setBusy(true);
    void fn(refresh)
      .then((next) => setStatus(next))
      .catch((e) => fail(errorText(e)))
      .finally(() => setBusy(false));
  };

  useEffect(() => {
    load(false);
  }, [providerRevision]);

  const setModel = (model: "haiku" | "sonnet" | "opus") => {
    const fn = window.botkins["claudeArtifacts.setModel"];
    if (!fn) return;
    setBusy(true);
    void fn(model)
      .then((next) => setStatus(next))
      .catch((e) => fail(errorText(e)))
      .finally(() => setBusy(false));
  };

  const setGrant = (botId: string, allowed: boolean) => {
    const fn = window.botkins["claudeArtifacts.setBotApproval"];
    if (!fn) return;
    setBusy(true);
    void fn(botId, allowed)
      .then((next) => setStatus(next))
      .catch((e) => fail(errorText(e)))
      .finally(() => setBusy(false));
  };

  const availabilityText = !status
    ? "Checking…"
    : status.available
      ? ["Available", status.plan, status.account].filter(Boolean).join(" · ")
      : status.installed
        ? status.signedIn
          ? "Needs claude.ai subscription"
          : "Not signed in"
        : "Claude Code not found";

  const granted = new Set((status?.grants ?? []).map((g) => g.botId));
  // A hidden bot is listed only while it can publish by itself, so it can be stopped.
  const listed = bots.filter((b) => !b.hidden || granted.has(b.id));
  const free = listed.filter((b) => granted.has(b.id)).length;
  const available = !!status?.available;
  const stop = async (bot: Bot) => {
    const yes = await dialogs.ask({ title: "Stop " + bot.name + " publishing without asking?", body: "It asks the first time it publishes in a chat.", confirm: "Stop", danger: true });
    if (yes) setGrant(bot.id, false);
  };

  return (
    <>
      <Group title="Claude artifacts" footer="Publishes private HTML pages to your claude.ai account.">
        <ValueRow
          label="Availability"
          value={availabilityText}
          help={status && !available && <>
            {status.reason || "Install and sign in to Claude Code to enable."}{" "}
            <button type="button" className="set-link" disabled={busy} onClick={() => load(true)}>{busy ? "Checking…" : "Check again"}</button>
          </>}
        />
        {available && (
          <div className="set-row">
            <div className="set-label">
              <span className="set-name">Artifact model</span>
              <small>Haiku uses the least of your plan.</small>
            </div>
            <div className="set-control">
              <Choices
                label="Claude artifact model"
                value={status?.model ?? "haiku"}
                options={MODEL_OPTIONS}
                onChange={(id) => setModel(id)}
              />
            </div>
          </div>
        )}
        {(available || free > 0) && (
          <button type="button" className="set-row set-row-link" onClick={() => setPicking(true)}>
            <span className="set-label"><span>Publish without asking</span></span>
            <span className="set-value">{free ? free + (free === 1 ? " bot" : " bots") : "None"}</span>
            <ChevronRight size={16} className="set-chevron" aria-hidden="true" />
          </button>
        )}
      </Group>
      {picking && (
        <Sheet title="Publish without asking" close={() => setPicking(false)} submit={() => setPicking(false)} footer={<button type="submit" className="set-button primary">Done</button>}>
          <Group footer="Off asks the first time a bot publishes in a chat. On includes flows.">
            {listed.map((bot) => (
              <SwitchRow key={bot.id} label={bot.name} checked={granted.has(bot.id)} disabled={busy} onChange={(on) => (on ? setGrant(bot.id, true) : void stop(bot))} />
            ))}
          </Group>
        </Sheet>
      )}
      {dialogs.node}
    </>
  );
}
