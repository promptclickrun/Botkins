// Decision-model routing on the phone ("decision-routing-v1", the computer's src/DecisionRouting.tsx): the Routing
// section of Project › Coordinator with Test routing, and the Decision model rows under Settings › Models. Off until a
// decision model is picked.
import { MenuView } from "@react-native-menu/menu";
import { useEffect, useState } from "react";
import { View } from "react-native";
import type { CoordinatorSetting, DecisionModel, DecisionModelEntry, DecisionSensitivity, Project, RoutingTest } from "@/link/types";
import { useCapability, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Button, Field, Group, Label, Row, space, T, useTheme } from "@/ui";
import { decisionModelName, routingReason, routingSummary, SENSITIVITY_OPTIONS, type CoordinatorRouting } from "./coordinator";

const key = (m: DecisionModel) => m.provider + "\u0000" + m.model;
const parse = (v: string): DecisionModel | null => {
  const [provider, model] = v.split("\u0000");
  return model ? ({ provider, model } as DecisionModel) : null;
};

/** The decision models the computer's switched-on keyed providers offer. */
function useDecisionModels(on: boolean) {
  const [list, setList] = useState<DecisionModelEntry[] | null>(null);
  useEffect(() => {
    if (!on) return;
    let live = true;
    api.decisionModels().then(
      (l) => live && setList(l),
      () => live && setList([]),
    );
    return () => {
      live = false;
    };
  }, [on]);
  return list;
}

const actionsOf = (list: DecisionModelEntry[] | null, current: string) => (list ?? []).map((m) => ({ id: key(m), title: m.name, subtitle: m.providerName, state: current === key(m) ? ("on" as const) : ("off" as const) }));

/** Settings › Models: the Decision model and its sensitivity. Off by default. */
export function DecisionModelRows({ canManage }: { canManage: boolean }) {
  const on = useCapability("decision-routing-v1");
  const settings = usePart("settings");
  const list = useDecisionModels(on && canManage);
  const [busy, setBusy] = useState(false);
  if (!on) return null;
  const current = settings?.decisionModel ? key(settings.decisionModel) : "";
  const run = async (work: Promise<unknown>) => {
    setBusy(true);
    await attempt(work);
    setBusy(false);
  };
  const sensitivity = settings?.decisionSensitivity ?? "conservative";
  const row = <Row title="Decision model" value={settings?.decisionModel ? decisionModelName(settings.decisionModel.model) : "Off"} chevron={canManage} disabled={busy} />;
  return (
    <>
      {canManage ? (
        <MenuView title="Decision model" actions={[{ id: "", title: "Off", state: !current ? "on" : "off" }, ...actionsOf(list, current)]} onPressAction={({ nativeEvent }) => void run(api.setModel("decision", null, parse(nativeEvent.event)))} shouldOpenOnLongPress={false}>
          {row}
        </MenuView>
      ) : (
        row
      )}
      {settings?.decisionModel && canManage && (
        <MenuView
          title="Sensitivity"
          actions={SENSITIVITY_OPTIONS.map((o) => ({ id: o.id, title: o.label, subtitle: o.detail, state: sensitivity === o.id ? ("on" as const) : ("off" as const) }))}
          onPressAction={({ nativeEvent }) => void run(api.setPreferences({ decisionSensitivity: nativeEvent.event as DecisionSensitivity }))}
          shouldOpenOnLongPress={false}
        >
          <Row title="Routing sensitivity" value={SENSITIVITY_OPTIONS.find((o) => o.id === sensitivity)?.label} chevron disabled={busy} />
        </MenuView>
      )}
    </>
  );
}

/** Project › Coordinator › Routing: inherit, a model of its own or off; sensitivity; wake gating; Test routing. */
export function CoordinatorRoutingSection({ project, current, save, busy }: { project: Project; current: CoordinatorSetting; save: (next: CoordinatorSetting) => Promise<void>; busy: boolean }) {
  const on = useCapability("decision-routing-v1");
  const settings = usePart("settings");
  const list = useDecisionModels(on);
  if (!on) return null;
  const routing = current.routing ?? {};
  const global = settings?.decisionModel;
  const update = (patch: Partial<CoordinatorRouting>) => {
    const next: CoordinatorRouting = { ...routing, ...patch };
    for (const k of Object.keys(next) as (keyof CoordinatorRouting)[]) if (next[k] === undefined || next[k] === false) delete next[k];
    const { routing: _old, ...rest } = current;
    return save({ ...rest, ...(Object.keys(next).length && { routing: next }) });
  };
  const value = routing.model === "off" ? "off" : routing.model ? key(routing.model) : "";
  const active = routing.model !== "off" && !!(routing.model ?? global);
  const sensitivity = routing.sensitivity ?? settings?.decisionSensitivity ?? "conservative";
  return (
    <View style={{ gap: space.sm }}>
      <Label>Routing</Label>
      <Group>
        <MenuView
          title="Decision model"
          actions={[
            { id: "", title: global ? "From Settings (" + decisionModelName(global.model) + ")" : "From Settings (off)", state: !value ? "on" : "off" },
            { id: "off", title: "Off for this project", state: value === "off" ? "on" : "off" },
            ...actionsOf(list, value),
          ]}
          onPressAction={({ nativeEvent }) => void update({ model: nativeEvent.event === "off" ? "off" : parse(nativeEvent.event) ?? undefined })}
          shouldOpenOnLongPress={false}
        >
          <Row title="Decision model" value={routing.model === "off" ? "Off" : routing.model ? decisionModelName(routing.model.model) : "From Settings"} chevron disabled={busy} />
        </MenuView>
        {active && (
          <MenuView
            title="Sensitivity"
            actions={SENSITIVITY_OPTIONS.map((o) => ({ id: o.id, title: o.label, subtitle: o.detail, state: sensitivity === o.id ? ("on" as const) : ("off" as const) }))}
            onPressAction={({ nativeEvent }) => void update({ sensitivity: nativeEvent.event as DecisionSensitivity })}
            shouldOpenOnLongPress={false}
          >
            <Row title="Sensitivity" value={SENSITIVITY_OPTIONS.find((o) => o.id === sensitivity)?.label} chevron disabled={busy} />
          </MenuView>
        )}
        {active && <Row title="Gate result-card wakes" subtitle="Skip waking the coordinator for cards that need nothing" subtitleLines={2} toggled={!!routing.gateWakes} disabled={busy} onToggle={(v) => void update({ gateWakes: v })} />}
      </Group>
      <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
        {routingSummary(routing, global)}
      </T>
      {active && <TestRouting project={project} />}
    </View>
  );
}

/** Test routing: a sample message, and each bot's probability. Sends nothing. */
function TestRouting({ project }: { project: Project }) {
  const { colors } = useTheme();
  const [text, setText] = useState("");
  const [result, setResult] = useState<RoutingTest | null>(null);
  const [busy, setBusy] = useState(false);
  const test = async () => {
    setBusy(true);
    const r = await attempt(api.testProjectRouting(project.id, text));
    setResult(r ?? null);
    setBusy(false);
  };
  return (
    <View style={{ gap: space.sm }}>
      <Field accessibilityLabel="Sample message" placeholder="Try a message, like: review PR 412 for security" value={text} onChangeText={setText} maxLength={4000} returnKeyType="go" onSubmitEditing={() => text.trim() && !busy && void test()} />
      <Button title={busy ? "Testing…" : "Test routing"} variant="secondary" disabled={busy || !text.trim()} onPress={() => void test()} />
      {result && (
        <Group>
          <Row title={(result.specialist ? "Routed to " : "Kept with ") + result.bot} subtitle={(result.specialist ? "" : routingReason(result.reason) + " · ") + decisionModelName(result.model) + " · " + result.latencyMs + " ms"} />
          {result.options.map((o) => (
            <View key={o.botId} style={{ paddingHorizontal: space.lg, paddingVertical: space.xs, gap: 4 }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                <T variant="subhead" color={o.botId === result.botId ? undefined : "muted"}>
                  {o.name + (o.coordinator ? " (coordinator)" : "")}
                </T>
                <T variant="subhead" color={o.botId === result.botId ? undefined : "muted"}>
                  {o.percent + "%"}
                </T>
              </View>
              <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.line, overflow: "hidden" }}>
                <View style={{ width: `${o.percent}%`, height: "100%", backgroundColor: o.botId === result.botId ? colors.accent : colors.muted }} />
              </View>
            </View>
          ))}
          <View style={{ padding: space.lg, paddingTop: space.xs }}>
            <T variant="footnote" color="muted">
              {"Needs planning: " + Math.round(result.planning * 100) + "% · threshold " + Math.round(result.threshold * 100) + "%"}
            </T>
          </View>
        </Group>
      )}
    </View>
  );
}
