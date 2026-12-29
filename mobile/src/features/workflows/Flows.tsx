// Flows on the phone: the one list of everything a bot does on its own (the route `/work/routines`,
// Face spec pages 6 and 34). A row opens the flow's page; its switch pauses it in place.
import { router, useLocalSearchParams } from "expo-router";
import { ChevronRight, Plus, Workflow as WorkflowIcon } from "lucide-react-native";
import { memo, useMemo, useState } from "react";
import { Switch, View } from "react-native";
import { FacePage } from "@/features/face/FacePage";
import { useFaceType } from "@/features/face/tokens";
import type { Bot } from "@/link/types";
import { useBots, useCan, useReady } from "@/state/hooks";
import { attempt } from "@/state/link";
import { past, upcoming } from "@/state/time";
import { BotAvatar, haptic, IconButton, Loading, space, switchColors, T, Tap, useTheme } from "@/ui";
import { type Flow, flowGroups, nextWords, triggerLine } from "../../../../desktop/src/shared/flows";
import { BotPicker, flowCan, flowRoute, Heading, Pill, ResultDot, toggleFlow, useFlowHost, useFlows, useHairline } from "./flowKit";

/** `?bot=` shows one bot's flows first: Edit bot opens it that way, and a new flow is then that bot's. */
export function FlowsPage() {
  const { bot } = useLocalSearchParams<{ bot?: string }>();
  return <FlowList key={bot} first={bot ?? ""} />;
}

function FlowList({ first }: { first: string }) {
  const flows = useFlows();
  const bots = useBots();
  const ready = useReady();
  const type = useFaceType();
  const canRoutine = useCan("routines", "create");
  const canWorkflow = useCan("workflows", "create");
  const [bot, setBot] = useState(first);
  const byId = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const owners = bots.filter((b) => b.id === bot || flows.some((f) => f.botIds.includes(b.id)));
  const groups = flowGroups(bot ? flows.filter((f) => f.botIds.includes(bot)) : flows);
  const create = canRoutine || canWorkflow ? () => router.push({ pathname: "/routine/[id]", params: { id: "new", ...(bot && { botId: bot }) } }) : undefined;
  return (
    <FacePage title="Flows" back={false}
      toolbar={create && [{ key: "create", label: "New flow", symbol: "plus", run: create }]}
      actions={create && <IconButton icon={Plus} label="New flow" variant="primary" size={48} onPress={create} />}>
      {!ready ? <Loading /> : (
        <>
          {owners.length > 1 && <BotPicker bots={owners} value={bot} onChange={setBot} all label="Show flows of" />}
          {groups.map((group) => (
            <View key={group.title} style={{ gap: space.sm }}>
              <Heading>{group.title}</Heading>
              <View>{group.flows.map((flow) => <FlowRow key={flow.key} flow={flow} bot={byId.get(flow.botIds[0] ?? "")} />)}</View>
            </View>
          ))}
          {!groups.length && (flows.length ? <T color="muted">{"No flows for " + (byId.get(bot ?? "")?.name ?? "this bot") + " yet."}</T> : (
            <View style={{ alignItems: "flex-start", gap: space.md }}>
              <T style={type.title.at(24, 29)}>Nothing runs on its own yet</T>
              <T color="muted">A flow is something a bot does on a schedule, or when something happens.</T>
              {create && <Pill title="New flow" icon={Plus} onPress={create} />}
            </View>
          ))}
        </>
      )}
    </FacePage>
  );
}

const FlowRow = memo(function FlowRow({ flow, bot }: { flow: Flow; bot?: Bot }) {
  const { colors } = useTheme();
  const type = useFaceType();
  const line = useHairline();
  const host = useFlowHost(flow);
  const canManage = host.online && flowCan(host, flow, "manage");
  const next = nextWords(flow, upcoming);
  const last = flow.status === "needs-you" && flow.last ? "Asked · " + past(flow.last.at) : flow.last ? flow.last.label + " · " + past(flow.last.at) : "No runs yet";
  const loud = flow.status === "needs-you" || flow.status === "attention";
  const who = bot && bot.name + (flow.botIds.length > 1 ? " and " + (flow.botIds.length - 1) + " more" : "");
  return (
    <View style={[line, { flexDirection: "row", alignItems: "center", gap: space.sm }]}>
      <Tap onPress={() => router.push(flowRoute(flow))} sink={1} accessibilityRole="button" accessibilityLabel={[flow.name, triggerLine(flow), who, next, last].filter(Boolean).join(". ")}
        style={{ flex: 1, minWidth: 0, flexDirection: "row", gap: space.md, paddingVertical: space.md }}>
        <View style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: flow.enabled ? 1 : 0.5 }}>
          {bot ? <BotAvatar bot={bot} size={44} still badge={false} /> : <WorkflowIcon size={24} color={colors.ink} />}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <T style={type.title.at(18, 23)} numberOfLines={flow.kind === "schedule" ? 3 : undefined}>{flow.name}</T>
          <T variant="subhead">{triggerLine(flow)}</T>
          {!!who && <T variant="footnote" color="muted">{who}</T>}
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.sm, rowGap: 2, marginTop: 4 }}>
            <View style={loud && { paddingHorizontal: 10, paddingVertical: 2, borderRadius: 99, backgroundColor: colors.ink }}>
              <T variant="footnote" weight="700" color={loud ? colors.canvas : flow.status === "paused" || flow.status === "finished" ? "muted" : "ink"}>{next}</T>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1 }}>
              {flow.last && !loud && <ResultDot tone={flow.last.tone} />}
              <T variant="footnote" color="muted" style={{ flexShrink: 1 }}>{last}</T>
            </View>
          </View>
        </View>
      </Tap>
      {flow.status !== "finished" && canManage ? (
        <Switch style={{ alignSelf: "center" }} value={flow.enabled} accessibilityLabel={flow.name + (flow.enabled ? ", on" : ", paused")} {...switchColors(colors, flow.enabled)}
          onValueChange={() => {
            haptic.select();
            void attempt(toggleFlow(flow));
          }} />
      ) : <ChevronRight size={18} color={colors.faint} />}
    </View>
  );
});
