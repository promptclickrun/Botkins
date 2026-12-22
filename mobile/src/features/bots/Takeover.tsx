// "Who takes over?", before the primary bot is deleted (/bot/takeover?id=). The chosen bot is made
// primary first, so the person is never left with one they didn't pick.
import { type Href, router, useLocalSearchParams } from "expo-router";
import { Check } from "lucide-react-native";
import { useState } from "react";
import { useBots, useCan } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { BotAvatar, EmptyState, Group, Row, Sheet, T, useTheme } from "@/ui";
import { savePrimary, takeovers } from "./primary";
import { confirmDelete } from "./removeBot";

export default function Takeover() {
  const { id, page } = useLocalSearchParams<{ id: string; page?: string }>();
  const { colors } = useTheme();
  const bots = useBots();
  const host = useApp((state) => state.pairing?.serverId ?? null);
  const allowed = useCan("agents", "delete");
  const [picked, pick] = useState<string>();
  const [busy, setBusy] = useState(false);
  const bot = bots.find((one) => one.id === id);
  const choices = takeovers(bots, id, host);
  const next = choices.find((one) => one.id === picked);
  if (!bot || !allowed) return <Sheet title="Delete bot"><EmptyState title={bot ? "Your team role can't delete bots" : "This bot is gone"} /></Sheet>;
  const remove = async () => {
    if (!next || busy) return;
    setBusy(true);
    const moved = await attempt(api.makePrimary(next.id).then(() => true));
    if (moved) {
      savePrimary(next);
      if (await attempt(api.deleteBot(bot.id).then(() => true), bot.name + " deleted")) {
        if (page) router.dismissTo("/bots" as Href);
        else router.back();
      } else if (await attempt(api.makePrimary(bot.id).then(() => true))) {
        // A bot that couldn't be deleted stays, and stays primary.
        savePrimary(bot);
      }
    }
    setBusy(false);
  };
  return (
    <Sheet title={"Delete " + bot.name} action="Delete" actionDisabled={!next} actionLoading={busy} onAction={() => confirmDelete(bot, () => void remove())}>
      <T variant="callout">{bot.name + " is your primary bot. Choose who takes over."}</T>
      <Group flat>
        {choices.map((one) => (
          <Row key={one.id} leading={<BotAvatar bot={one} size={40} still />} title={one.name} subtitle={one.role || undefined}
            value={one.id === picked ? "Primary" : undefined} trailing={one.id === picked ? <Check size={20} color={colors.ink} /> : undefined} onPress={() => pick(one.id)} />
        ))}
      </Group>
    </Sheet>
  );
}
