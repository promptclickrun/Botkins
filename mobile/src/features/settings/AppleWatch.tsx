// Settings › Apple Watch: the primary Botkin for the Watch app and its complications.
// The Watch's Chats page still lists recent chats of every visible Botkin. The choice is this
// phone's (`prefs.watchPrimary`); a Botkin that is gone or hidden falls back to the first visible one.
import { Check } from "lucide-react-native";
import { View } from "react-native";
import { watchPrimaryBot } from "@/features/watch/model";
import { useBots } from "@/state/hooks";
import { setPrefs, usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { BotAvatar, EmptyState, Group, Label, Page, Row, space, T, useTheme } from "@/ui";

export default function AppleWatch() {
  const { colors } = useTheme();
  const host = useApp((state) => state.pairing?.serverId);
  const bots = useBots().filter((bot) => !bot.hidden);
  const picked = usePrefs((prefs) => (host ? prefs.watchPrimary[host] : undefined));
  const primary = watchPrimaryBot(bots, picked);
  const choose = (id: string) => {
    if (!host) return;
    setPrefs({ watchPrimary: { ...usePrefs.getState().watchPrimary, [host]: id } });
  };
  return (
    <Page title="Apple Watch" caption="Choose the Botkin you see on your Watch and watch face.">
      {!host || !bots.length ? (
        <EmptyState title="No Botkins yet" text="Pair with a computer that has a Botkin first." />
      ) : (
        <View style={{ gap: space.sm }}>
          <Label>Primary agent</Label>
          <Group>
            {bots.map((bot) => (
              <Row
                key={bot.id}
                leading={<BotAvatar bot={bot} size={32} />}
                title={bot.name}
                subtitle={bot.role}
                trailing={bot.id === primary?.id ? <Check size={20} color={colors.accent} /> : undefined}
                onPress={() => choose(bot.id)}
              />
            ))}
          </Group>
          <T variant="caption" color={colors.ink2} style={{ paddingHorizontal: space.sm }}>
            Swipe up on your Watch for recent chats. Add My Botkin or Botkins Chat to your watch face or Smart Stack.
          </T>
        </View>
      )}
    </Page>
  );
}
