// Settings › Experimental, as on the computer (desktop/src/ExperimentalSettings.tsx): the Proactive agent's
// switch for the computer (the owner's alone), and the bots that have one. Each bot's own switch and settings
// are on its page.
import { type Href, router } from "expo-router";
import { Alert, View } from "react-native";
import { isBudgetHold, proactiveBots, proactiveSummary, verificationWarning } from "@/features/bots/proactive";
import { botUpkeepLimitValue, learningHost, SELF_IMPROVEMENT, UPKEEP, upkeepLimitHref } from "@/features/bots/upkeepLimit";
import { useBots, usePart, useSettings } from "@/state/hooks";
import { api, attempt, hostView } from "@/state/link";
import { useApp } from "@/state/store";
import { Group, Label, Loading, Page, Row, T } from "@/ui";

export default function Experimental() {
  const settings = useSettings();
  const bots = useBots();
  const part = usePart("proactive");
  const meta = usePart("meta");
  const unified = useApp((state) => state.unified);
  const primaryHostId = useApp((state) => state.pairing?.serverId ?? null);
  useApp((state) => state.unifiedHosts);
  if (!settings)
    return (
      <Page title="Experimental">
        <Loading />
      </Page>
    );
  const on = settings.proactive?.enabled === true;
  const set = (enabled: boolean) => void attempt(api.setPreferences({ proactive: { enabled } }));
  const turnOn = (enabled: boolean) =>
    enabled
      ? Alert.alert("Turn on the Proactive agent?", "Bots you set up wake on their own, read what their tools reach (like your inbox and calendar) and message people unattended. Each wake uses the model.", [
          { text: "Cancel", style: "cancel" },
          { text: "Turn on", onPress: () => set(true) },
        ])
      : set(false);
  const listed = proactiveBots(part, bots);
  return (
    <Page title="Experimental">
      <T variant="footnote" color="muted">
        New and may change. They can use more of your model than you expect.
      </T>
      <View>
        <Label>Proactive agent</Label>
        <Group>
          <Row title="Proactive agent" subtitle="Applies to this computer. Team members can't change it" toggled={on} onToggle={turnOn} />
        </Group>
        <T variant="footnote" color="muted">
          A bot that looks around, tells you what matters and offers to take care of it. It is on from the start, and a bot does nothing until you set it up on its page. Off pauses every bot's agent and keeps what each was set to. A check reads and drafts only: it never sends, posts, buys or deletes until you take its offer.
        </T>
      </View>
      <View>
        <Label>Bots with a Proactive agent</Label>
        <Group>
          {listed.length ? (
            listed.flatMap(({ bot, p }) => {
              const latest = p.log?.[0];
              const warning = verificationWarning(latest);
              const people = Object.keys(p.people ?? {}).length;
              const summary = p.setUp ? proactiveSummary(p) + (people > 1 ? " · " + people + " people" : "") : "Not set up yet";
              const hostId = learningHost(bot, primaryHostId);
              const host = unified && hostId ? hostView(hostId).parts.meta : meta;
              const showLimitLink = isBudgetHold(latest) && host?.you?.kind !== "member" &&
                host?.capabilities.includes(SELF_IMPROVEMENT) && host.capabilities.includes(UPKEEP);
              const rows = [
                <Row
                  key={bot.id}
                  title={bot.name}
                  subtitle={warning ? warning + "\n" + summary : summary}
                  subtitleLines={warning ? 0 : 1}
                  value={on ? undefined : "Paused"}
                  chevron
                  onPress={() => router.push(("/bot/" + encodeURIComponent(bot.id) + "/proactive") as Href)}
                />,
              ];
              if (showLimitLink) {
                rows.push(
                  <Row
                    key={bot.id + ":upkeep-limit"}
                    title="Daily upkeep limit"
                    subtitle={listed.length > 1 ? bot.name : undefined}
                    value={botUpkeepLimitValue(bot.learning?.upkeepLimit)}
                    tone="accent"
                    chevron
                    onPress={() => router.push(upkeepLimitHref(bot.id))}
                  />,
                );
              }
              return rows;
            })
          ) : (
            <Row title="No bot yet" subtitle="Set up Proactive on a bot's page" />
          )}
        </Group>
      </View>
    </Page>
  );
}
