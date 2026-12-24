// Settings › Tools and context › Claude artifacts: availability, the model that builds them, and the bots that publish without asking.
import { useEffect, useState } from "react";
import { Alert, View } from "react-native";
import { useBots, useCapability, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { EmptyState, Group, Label, Loading, Page, Row, space, T, useOnShow } from "@/ui";
import { ChoiceMenu } from "./Chat";
type Status = Awaited<ReturnType<(typeof api)["claudeArtifacts.status"]>>;

const MODELS: { value: "haiku" | "sonnet" | "opus"; label: string; subtitle: string }[] = [
  { value: "haiku", label: "Haiku", subtitle: "Fastest, lightest on your plan" },
  { value: "sonnet", label: "Sonnet", subtitle: "Balanced speed and capability" },
  { value: "opus", label: "Opus", subtitle: "Highest reasoning, highest plan usage" },
];

export default function ClaudeArtifactsScreen() {
  const capable = useCapability("claude-artifacts-v1");
  const shown = useOnShow();
  const bots = useBots();
  const revision = useApp((state) => state.parts.revs?.providers);
  const meta = usePart("meta");
  const owner = meta?.you?.kind !== "member";
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (refresh = false) => {
    if (!capable) return;
    setBusy(true);
    void api["claudeArtifacts.status"](refresh)
      .then((next) => setStatus(next))
      .catch(() => {})
      .finally(() => setBusy(false));
  };

  useEffect(() => {
    if (shown && capable) load(false);
  }, [shown, capable, revision]);

  if (!owner || !capable) {
    return (
      <Page title="Claude artifacts">
        <EmptyState title="Not available on this computer" text="Update the app on your computer to manage Claude artifacts." />
      </Page>
    );
  }

  if (!status) {
    return (
      <Page title="Claude artifacts">
        <Loading />
      </Page>
    );
  }

  const granted = new Set(status.grants.map((g) => g.botId));
  // A hidden bot is listed only while it can publish by itself, so it can be stopped.
  const listed = (bots ?? []).filter((b) => !b.hidden || granted.has(b.id));
  const change = (call: Promise<Status>) => {
    setBusy(true);
    void attempt(call)
      .then((next) => next && setStatus(next))
      .finally(() => setBusy(false));
  };
  const allow = (id: string, on: boolean) => change(api["claudeArtifacts.setBotApproval"](id, on));
  const stop = (id: string, name: string) =>
    Alert.alert("Stop " + name + " publishing without asking?", "It asks the first time it publishes in a chat.", [
      { text: "Cancel", style: "cancel" },
      { text: "Stop", style: "destructive", onPress: () => allow(id, false) },
    ]);
  const availability = status.available
    ? ["Available", status.plan, status.account].filter(Boolean).join(" · ")
    : status.installed
      ? status.signedIn
        ? "Needs claude.ai subscription"
        : "Not signed in"
      : "Claude Code not found";

  return (
    <Page title="Claude artifacts">
      <View>
        <Group>
          <Row title="Availability" subtitle={[availability, !status.available && (status.reason || "Install Claude Code and sign in with a claude.ai subscription.")].filter(Boolean).join(". ")} subtitleLines={0} />
          {!status.available && <Row title={busy ? "Checking…" : "Check again"} disabled={busy} onPress={() => load(true)} />}
          {status.available && (
            <ChoiceMenu title="Artifact model" subtitle="Haiku uses the least of your plan" value={status.model} options={MODELS} onChange={(model) => !busy && model !== status.model && change(api["claudeArtifacts.setModel"](model))} />
          )}
        </Group>
        <T variant="footnote" color="muted" style={{ marginTop: space.sm, paddingHorizontal: space.xs }}>
          Publishes private HTML pages to your claude.ai account.
        </T>
      </View>

      {listed.length > 0 && (status.available || granted.size > 0) && (
        <View>
          <Label>Publish without asking</Label>
          <Group>
            {listed.map((bot) => (
              <Row key={bot.id} title={bot.name} toggled={granted.has(bot.id)} disabled={busy} onToggle={(on) => (on ? allow(bot.id, true) : stop(bot.id, bot.name))} />
            ))}
          </Group>
          <T variant="footnote" color="muted" style={{ marginTop: space.sm, paddingHorizontal: space.xs }}>
            Off asks the first time a bot publishes in a chat. On includes flows.
          </T>
        </View>
      )}
    </Page>
  );
}
