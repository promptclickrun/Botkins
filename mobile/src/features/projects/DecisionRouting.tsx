// Decision-model routing on the phone ("decision-routing-v1", the computer's src/DecisionRouting.tsx): the Routing
// section of Project › Coordinator with Test routing, and the Decision model rows under Settings › Models. Off until a
// decision model is picked.
import { MenuView } from "@react-native-menu/menu";
import { useEffect, useState } from "react";
import { View } from "react-native";
import type { CoordinatorSetting, DecisionModel, DecisionModelEntry, DecisionSensitivity, Project, RoutingTest } from "@/link/types";
import { useCapability, useOnline, usePart } from "@/state/hooks";
import { api, attempt, callHost } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { parseScopedId } from "@/state/unified";
import { Button, Field, Group, Label, Row, space, T, useTheme } from "@/ui";
import { decisionModelName, routingReason, routingSummary, SENSITIVITY_OPTIONS, type CoordinatorRouting } from "./coordinator";

// Never use NUL characters inside @react-native-menu/menu action IDs: iOS NewArch converts std::string via
// `stringWithUTF8String:id.c_str()`, which truncates at the first NUL byte — making every model in a provider
// collide in UIMenu (only the last item appears) and returning just "openrouter" on tap so parse() returns null.
const SEP = "::";
export const decisionMenuKey = (m: DecisionModel) => m.provider + SEP + m.model;
export const parseDecisionMenuKey = (v: string): DecisionModel | null => {
  const i = v.indexOf(SEP);
  if (i <= 0) return null;
  const provider = v.slice(0, i);
  const model = v.slice(i + SEP.length);
  return model ? ({ provider, model } as DecisionModel) : null;
};

/**
 * The decision models offered by either a specific host (e.g. the host owning a project) or the active settings host.
 * Never falls back to another computer when an explicit host is offline.
 */
function useDecisionModels(on: boolean, explicitHostId?: string | null) {
  const unified = useApp((s) => s.unified);
  const settingsHost = usePrefs((s) => s.settingsHost);
  const primaryHost = useApp((s) => s.pairing?.serverId ?? null);
  const targetHost = explicitHostId !== undefined ? explicitHostId : settingsHost;
  const [list, setList] = useState<DecisionModelEntry[] | null>(null);
  useEffect(() => {
    if (!on) return;
    let live = true;
    const req =
      unified && explicitHostId
        ? callHost<DecisionModelEntry[]>(explicitHostId, "decisionModels")
        : api.decisionModels();
    req.then(
      (l) => live && setList(l),
      () => live && setList([]),
    );
    return () => {
      live = false;
    };
  }, [on, unified, targetHost, primaryHost, explicitHostId]);
  return list;
}

export const decisionMenuActions = (list: DecisionModelEntry[] | null, current: string) => {
  const items = list ?? [];
  const byProvider = new Map<string, { name: string; items: DecisionModelEntry[] }>();
  for (const m of items) {
    const group = byProvider.get(m.provider) ?? { name: m.providerName || m.provider, items: [] };
    group.items.push(m);
    byProvider.set(m.provider, group);
  }
  const toAction = (m: DecisionModelEntry) => {
    const id = decisionMenuKey(m);
    return {
      id,
      title: m.name,
      subtitle: m.price !== undefined ? m.providerName + " · $" + m.price.toFixed(3) + "/M" : m.providerName,
      state: current === id ? ("on" as const) : ("off" as const),
    };
  };
  if (byProvider.size <= 1) return items.map(toAction);
  return [...byProvider.entries()].map(([provider, g]) => ({
    id: "group:" + provider,
    title: g.name,
    displayInline: true,
    subactions: g.items.map(toAction),
  }));
};

const nameIn = (list: DecisionModelEntry[] | null, m: DecisionModel) =>
  list?.find((e) => e.provider === m.provider && e.model === m.model)?.name ?? decisionModelName(m.model);

/** The Decision model row on its own: Settings › Models and Models › Botkins Router. */
export function DecisionModelRow({ canManage }: { canManage: boolean }) {
  const on = useCapability("decision-routing-v1");
  const online = useOnline();
  const settings = usePart("settings");
  const list = useDecisionModels(on && canManage);
  const [busy, setBusy] = useState(false);
  if (!on) return null;
  const dm = settings?.decisionModel;
  const current = dm ? decisionMenuKey(dm) : "";
  const live = canManage && online && !busy;
  const row = (
    <Row
      title="Decision model"
      subtitle={dm ? nameIn(list, dm) : "Off"}
      subtitleLines={2}
      chevron={canManage}
      disabled={canManage && !live}
    />
  );
  if (!live) return row;
  return (
    <MenuView
      title="Decision model"
      actions={[{ id: "", title: "Off", state: !current ? "on" : "off" }, ...decisionMenuActions(list, current)]}
      onPressAction={async ({ nativeEvent }) => {
        setBusy(true);
        await attempt(api.setModel("decision", null, parseDecisionMenuKey(nativeEvent.event)));
        setBusy(false);
      }}
      shouldOpenOnLongPress={false}
    >
      {row}
    </MenuView>
  );
}

/** Settings › Models: the Decision model and, once one is set, its sensitivity. */
export function DecisionModelRows({ canManage }: { canManage: boolean }) {
  const on = useCapability("decision-routing-v1");
  const online = useOnline();
  const settings = usePart("settings");
  const [busy, setBusy] = useState(false);
  if (!on) return null;
  const sensitivity = settings?.decisionSensitivity ?? "conservative";
  const live = canManage && online && !busy;
  const row = (
    <Row
      title="Sensitivity"
      value={SENSITIVITY_OPTIONS.find((o) => o.id === sensitivity)?.label}
      chevron
      disabled={!live}
    />
  );
  return (
    <>
      <DecisionModelRow canManage={canManage} />
      {settings?.decisionModel &&
        canManage &&
        (live ? (
          <MenuView
            title="Sensitivity"
            actions={SENSITIVITY_OPTIONS.map((o) => ({
              id: o.id,
              title: o.label,
              subtitle: o.detail,
              state: sensitivity === o.id ? ("on" as const) : ("off" as const),
            }))}
            onPressAction={async ({ nativeEvent }) => {
              setBusy(true);
              await attempt(api.setPreferences({ decisionSensitivity: nativeEvent.event as DecisionSensitivity }));
              setBusy(false);
            }}
            shouldOpenOnLongPress={false}
          >
            {row}
          </MenuView>
        ) : (
          row
        ))}
    </>
  );
}

/** Project › Coordinator › Routing: inherit, a model of its own or off; sensitivity; wake gating; Test routing. */
export function CoordinatorRoutingSection({ project, current, save, busy }: { project: Project; current: CoordinatorSetting; save: (next: CoordinatorSetting) => Promise<void>; busy: boolean }) {
  const on = useCapability("decision-routing-v1");
  const online = useOnline();
  const settings = usePart("settings");
  const primaryHost = useApp((s) => s.pairing?.serverId ?? null);
  const projectHost = parseScopedId(project.id)?.hostId ?? primaryHost;
  const list = useDecisionModels(on, projectHost);
  if (!on) return null;
  const routing = current.routing ?? {};
  const global = settings?.decisionModel;
  const update = (patch: Partial<CoordinatorRouting>) => {
    const next: CoordinatorRouting = { ...routing, ...patch };
    for (const k of Object.keys(next) as (keyof CoordinatorRouting)[]) if (next[k] === undefined || next[k] === false) delete next[k];
    const { routing: _old, ...rest } = current;
    return save({ ...rest, ...(Object.keys(next).length && { routing: next }) });
  };
  const value = routing.model === "off" ? "off" : routing.model ? decisionMenuKey(routing.model) : "";
  const active = routing.model !== "off" && !!(routing.model ?? global);
  const sensitivity = routing.sensitivity ?? settings?.decisionSensitivity ?? "conservative";
  const live = online && !busy;
  const modelSubtitle =
    routing.model === "off"
      ? "Off for this project"
      : routing.model
        ? nameIn(list, routing.model)
        : global
          ? nameIn(list, global) + " (from Settings)"
          : "From Settings (off)";
  const modelRow = <Row title="Decision model" subtitle={modelSubtitle} subtitleLines={2} chevron disabled={!live} />;
  const sensitivityRow = <Row title="Sensitivity" value={SENSITIVITY_OPTIONS.find((o) => o.id === sensitivity)?.label} chevron disabled={!live} />;
  return (
    <View style={{ gap: space.sm }}>
      <Label>Routing</Label>
      <Group>
        {live ? (
          <MenuView
            title="Decision model"
            actions={[
              { id: "", title: global ? "From Settings (" + nameIn(list, global) + ")" : "From Settings (off)", state: !value ? "on" : "off" },
              { id: "off", title: "Off for this project", state: value === "off" ? "on" : "off" },
              ...decisionMenuActions(list, value),
            ]}
            onPressAction={({ nativeEvent }) => void update({ model: nativeEvent.event === "off" ? "off" : parseDecisionMenuKey(nativeEvent.event) ?? undefined })}
            shouldOpenOnLongPress={false}
          >
            {modelRow}
          </MenuView>
        ) : (
          modelRow
        )}
        {active &&
          (live ? (
            <MenuView
              title="Sensitivity"
              actions={SENSITIVITY_OPTIONS.map((o) => ({ id: o.id, title: o.label, subtitle: o.detail, state: sensitivity === o.id ? ("on" as const) : ("off" as const) }))}
              onPressAction={({ nativeEvent }) => void update({ sensitivity: nativeEvent.event as DecisionSensitivity })}
              shouldOpenOnLongPress={false}
            >
              {sensitivityRow}
            </MenuView>
          ) : (
            sensitivityRow
          ))}
        {active && <Row title="Skip idle wakes" subtitle="For result cards that need nothing" subtitleLines={2} toggled={!!routing.gateWakes} disabled={!live} onToggle={(v) => void update({ gateWakes: v })} />}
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
          <Row title={(result.specialist ? "Routed to " : "Kept with ") + result.bot} titleLines={2} subtitle={(result.specialist ? "" : routingReason(result.reason) + " · ") + decisionModelName(result.model) + " · " + result.latencyMs + " ms"} subtitleLines={2} />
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
