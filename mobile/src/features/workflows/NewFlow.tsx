// New flow (`/routine/new`, and `/workflow/new` from older links): ask a bot in plain words, or set
// one up by hand. Nothing is saved until the person sends the words or picks a start.
import { router } from "expo-router";
import { CalendarClock, SlidersHorizontal } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { FacePage } from "@/features/face/FacePage";
import { useFaceType } from "@/features/face/tokens";
import { useBots, useCan, useChats } from "@/state/hooks";
import { api, attempt, hostView } from "@/state/link";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { Loading, space, T, Tap, useTheme } from "@/ui";
import { checkStarter, scriptSources } from "../../../../desktop/src/shared/checkStarter";
import { FLOW_IDEAS, newFlowMessage } from "../../../../desktop/src/shared/flows";
import { AskBot } from "./AskBot";
import { BotPicker, Heading, useFlowColors, useHairline } from "./flowKit";
import { starter } from "./graph";

export function NewFlow({ botId }: { botId?: string }) {
  const bots = useBots().filter((b) => !b.hidden || b.id === botId);
  const chats = useChats();
  const canRoutine = useCan("routines", "create");
  const canWorkflow = useCan("workflows", "create");
  const canChat = useCan("agents", "chat");
  const primary = useApp((state) => state.pairing?.serverId ?? null);
  const host = useApp((state) => state.unified ? state.settingsHostId ?? state.pairing?.serverId : null);
  const owner = useApp((state) => (host ? hostView(host).parts.meta : state.parts.meta)?.you?.kind === "owner");
  const [picked, setPicked] = useState(botId ?? "");
  const bot = bots.find((b) => b.id === picked) ?? bots[0];
  const { accent } = useFlowColors(bot);
  const [saving, setSaving] = useState(false);
  const started = useRef(false);
  useEffect(() => () => { started.current = false; }, []);
  // A workflow is made on the computer whose settings are open, so it can only use that one's bots and scripts.
  const local = (id: string) => !host || hostOfId(id, primary) === host;
  const localBot = bot && local(bot.id) ? bot : bots.find((b) => local(b.id));
  const sources = owner && canWorkflow ? scriptSources(chats.filter((c) => local(c.id))) : [];

  const create = async (data: Parameters<typeof api.workflowCreate>[0]) => {
    if (started.current) return;
    started.current = true;
    setSaving(true);
    const made = await attempt(api.workflowCreate(data));
    if (!started.current) return;
    started.current = false;
    setSaving(false);
    if (!made) return;
    router.replace({ pathname: "/workflow/[id]", params: { id: made.id } });
    router.push({ pathname: "/workflow/edit", params: { id: made.id } });
  };

  if (!canRoutine && !canWorkflow) return <FacePage title="New flow"><T color="muted">Your role can’t make flows.</T></FacePage>;
  if (saving) return <FacePage title="New flow" accent={accent}><Loading /></FacePage>;
  return (
    <FacePage title="New flow" accent={accent}>
      {bot && canChat && (
        <View style={{ gap: space.md }}>
          <Heading>What should happen, and when?</Heading>
          {bots.length > 1 && <BotPicker bots={bots} value={bot.id} onChange={setPicked} label="Ask" />}
          <AskBot bot={bot} placeholder={"Tell " + bot.name + " in your own words"} ideas={FLOW_IDEAS} message={newFlowMessage} />
        </View>
      )}
      <View style={{ gap: space.sm }}>
        <Heading>Or set it up yourself</Heading>
        <View>
          {canRoutine && bot && <Way icon={CalendarClock} title="On a schedule" text={"Pick the days and the time, and write what " + bot.name + " does."} onPress={() => router.push({ pathname: "/routine/edit", params: { id: "new", botId: bot.id } })} />}
          {canWorkflow && <Way icon={SlidersHorizontal} title="When something happens" text="Pick what starts it and lay out the steps. It stays paused until you turn it on." onPress={() => void create({ name: "Untitled flow", enabled: false, ...starter() })} />}
        </View>
      </View>
      {canWorkflow && localBot && (
        <View style={{ gap: space.sm }}>
          <Heading>Start from an example</Heading>
          <View>
            <Way title="Scheduled check" text="Checks the date each morning and asks for a brief only on the first of the month. Starts paused so you can edit the rule." onPress={() => void create(checkStarter(localBot.id))} />
            {sources.map((s) => (
              <Way key={s.id} title={"After " + s.name} text={"Asks " + (bots.find((b) => b.id === s.botId)?.name ?? "its bot") + " only when the script finds something. Starts paused."} onPress={() => void create(checkStarter(s.botId, s))} />
            ))}
          </View>
        </View>
      )}
    </FacePage>
  );
}

function Way({ icon: Icon, title, text, onPress }: { icon?: typeof CalendarClock; title: string; text: string; onPress: () => void }) {
  const { colors } = useTheme();
  const type = useFaceType();
  const line = useHairline();
  return (
    <Tap onPress={onPress} accessibilityRole="button" accessibilityLabel={title + ". " + text} style={[line, { flexDirection: "row", gap: space.md, paddingVertical: space.lg }]}>
      {Icon && <Icon size={22} color={colors.ink} />}
      <View style={{ flex: 1, gap: 2 }}>
        <T style={[type.title, { fontSize: 17, lineHeight: 22, letterSpacing: -0.2 }]}>{title}</T>
        <T variant="subhead" color="muted">{text}</T>
      </View>
    </Tap>
  );
}
