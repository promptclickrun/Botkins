// A turn's route on the phone, the same as the computer's (desktop/src/TurnRoute.tsx):
// - ChatDivider: one thin centred line in the chat; HandoffDivider and the model-switch divider both use it.
// - TurnTag: the pressable tag under a turn's reply: its model, mode and route. It opens TurnRoute.
// - TurnRoute (route /chat/route): every handoff of the turn in order, then the reply, then why.
// Words come from desktop/src/shared/modelRouter.ts, which both apps use.
import { router, useLocalSearchParams } from "expo-router";
import { CircleDashed } from "lucide-react-native";
import { StyleSheet, View } from "react-native";
import type { Run } from "@/link/types";
import { useChat, useModels, useWatchedChat } from "@/state/hooks";
import { modelName } from "@/state/models";
import { useApp } from "@/state/store";
import { duration } from "@/state/time";
import { EmptyState, Group, Label, Row, Sheet, space, T, Tap, useTheme } from "@/ui";
import { handoffLine, LEVEL_TEXT, reasonWords, routeRows, turnTag, type RouteStep } from "@/features/models/modelRouter";
import { helperSheet } from "./HelperRail";

/** A model id as its name, from the catalog when it has it. */
function useRouteName() {
  const models = useModels();
  return (id: string) => modelName({ model: id }, models);
}

/**
 * A thin centred line between two rules: a handoff between models, a model switch, an agent call. One component
 * for every divider, the same as the computer's ChatDivider. It is not a message: nothing copies or sends it.
 */
export function ChatDivider({ text, note, live = false, spoken }: { text: string; /** A quieter second line. */ note?: string; live?: boolean; spoken?: string }) {
  const { colors } = useTheme();
  const rule = { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: colors.line };
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 24 }} accessible accessibilityLabel={spoken ?? text}>
      <View style={rule} />
      <T variant="caption" color={live ? "ink2" : "muted"} numberOfLines={note ? 4 : 2} style={{ flexShrink: 1, textAlign: "center", fontWeight: live ? "600" : "400" }}>
        {text}
        {!!note && <T variant="caption" color="faint">{"\n" + note}</T>}
      </T>
      <View style={rule} />
    </View>
  );
}

/** One handoff as a divider in the chat. */
export function HandoffDivider({ step }: { step: RouteStep }) {
  const name = useRouteName();
  return <ChatDivider text={handoffLine(step, name)} live={step.status === "running"} />;
}

/** The route's page for a turn. */
const routeHref = (chatId: string, runId: string) => ({ pathname: "/chat/route", params: { chatId, runId } }) as never;

/** The tag under a turn's last reply. Nothing while the turn runs or when its model isn't known. */
export function TurnTag({ chatId, run }: { chatId: string; run: Run }) {
  const { colors } = useTheme();
  const name = useRouteName();
  if (run.status === "Working") return null;
  const label = turnTag(run, name);
  if (!label) return null;
  const count = run.route?.length ?? 0;
  return (
    <Tap
      onPress={() => router.push(routeHref(chatId, run.id))}
      accessibilityRole="button"
      accessibilityLabel={"How this turn ran: " + label}
      accessibilityHint="Opens every handoff of this turn"
      hitSlop={8}
      style={{ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%", paddingHorizontal: 10, paddingVertical: 3, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, backgroundColor: colors.surface }}
    >
      <T variant="caption" color="ink2" numberOfLines={1} style={{ flexShrink: 1 }}>
        {label}
      </T>
      {count > 0 && (
        <T variant="caption" color="muted">
          {count === 1 ? "1 handoff" : count + " handoffs"}
        </T>
      )}
    </Tap>
  );
}

/** The route page: the turn's handoffs, then the reply, then why the router chose what it did. */
export default function TurnRoute() {
  const { chatId, runId } = useLocalSearchParams<{ chatId: string; runId: string }>();
  const chat = useWatchedChat(chatId);
  const found = useApp((state) => state.chats[chatId]?.runs[runId]) ?? chat?.runs[runId];
  // A group's run model may be another member's: a reply doesn't record its own, so it's left out there.
  const botIds = useChat(chatId)?.botIds;
  const group = !!botIds && botIds.length > 1;
  const run = found && group ? { ...found, model: undefined } : found;
  const name = useRouteName();
  if (!run)
    return (
      <Sheet title="Route">
        <EmptyState icon={CircleDashed} title="This turn isn't loaded" action="Back" onAction={() => router.back()} />
      </Sheet>
    );
  const rows = routeRows(run, name);
  const r = run.router;
  const sub = [r ? "Router " + (LEVEL_TEXT[r.level]?.label ?? r.level) : "", run.mode === "plan" ? "Plan mode" : run.mode === "yolo" ? "YOLO mode" : "", run.finished !== undefined ? duration(run.finished - run.time) : "Running"].filter(Boolean).join(" · ");
  const why: [string, string][] = [];
  if (r?.reason) why.push(["Why", reasonWords(r.reason)]);
  if (r?.fallback) why.push(["Fell back", reasonWords(r.fallback)]);
  if (r?.boundary && r.boundary !== "new") why.push(["Chat model picked again", r.boundary]);
  if (r?.judge) why.push(["Judge", (r.judge.error ? "couldn't say" : r.judge.accepted ? "accepted" : "not enough") + (typeof r.judge.p === "number" ? " (" + r.judge.p.toFixed(2) + ")" : "")]);
  if (typeof r?.savedUsd === "number" && r.savedUsd > 0) why.push(["Saved", "~$" + (r.savedUsd < 0.01 ? r.savedUsd.toFixed(4) : r.savedUsd.toFixed(2))]);
  else if (r && r.savedUsd === null) why.push(["Saved", "Not known: a model has no price"]);
  return (
    <Sheet title="Route">
      <View style={{ gap: 2, paddingTop: space.xs }}>
        <T variant="headline">{turnTag(run, name) || "Route of this turn"}</T>
        {!!sub && (
          <T variant="subhead" color="muted">
            {sub}
          </T>
        )}
      </View>
      <Label>Handoffs</Label>
      <Group>
        {rows.length ? (
          rows.map((row) => (
            <Row
              key={row.key}
              title={row.role + (row.model ? " · " + name(row.model) + (row.effort ? " " + row.effort : "") : "")}
              titleLines={2}
              subtitle={row.line + (row.tokens ? " · " + row.tokens.toLocaleString("en-US") + " tokens" : "")}
              subtitleLines={2}
              value={row.ms !== undefined ? duration(row.ms) : row.status === "running" ? "Running" : undefined}
              onPress={row.agentId && run.agents?.some((a) => a.id === row.agentId) ? () => router.push(helperSheet(chatId, run.id, row.agentId!)) : undefined}
            />
          ))
        ) : (
          <Row title="No handoffs in this turn" />
        )}
      </Group>
          {why.length > 0 && (
            <>
              <Label>Why</Label>
              <Group>
                {why.map(([k, v]) => (
                  <Row key={k} title={k} subtitle={v} subtitleLines={2} />
                ))}
              </Group>
            </>
          )}
    </Sheet>
  );
}
