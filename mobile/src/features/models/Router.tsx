// Models › Botkins Router ("model-router-v1", desktop/desktop/router.mjs) on the phone: the toggle, the Decision model,
// plan-first on ties, the levels, and the pool as one row per provider. A provider's models are one tap deeper. Owner only.
import { MenuView } from "@react-native-menu/menu";
import { router, useLocalSearchParams } from "expo-router";
import { Check } from "lucide-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";
import { useCan, useHostCapability, useHostMember, useListHostMeta, useOnline, usePart } from "@/state/hooks";
import { api, attempt, callHost } from "@/state/link";
import { useApp } from "@/state/store";
import { activeSettingsHostId, shouldCommitHostList } from "@/state/unified";
import { EmptyState, Group, Label, Loading, Page, ProviderIcon, Row, space, T, useTheme } from "@/ui";
import {
  applyPoolEdit,
  entryRoles,
  LEVEL_TEXT,
  poolGroups,
  removeQuestion,
  routerDefault,
  ROUTER_OFF_NOTE,
  ROUTER_TIERS,
  routerSetupNote,
  TIER_TEXT,
  toggleRole,
  type PoolChange,
  type RouterModel,
  type RouterModelEdit,
  type RouterSetting,
  type RouterStatus,
} from "./modelRouter";
import { ThinkingSlider, useThinkingViewport } from "./ThinkingSlider";
import { modelCountLabel } from "./providerSummary";

/** A pool model's roles, in words. */
const rolesText = (m: RouterModel) =>
  entryRoles(m)
    .map((t) => TIER_TEXT[t].label)
    .join(" + ");
const billingWord = (m: RouterModel) => (m.billing === "plan" ? "Plan" : m.billing === "local" ? "Local" : m.billing === "credits" ? "Credits" : "API");

/** The router's status for the settings computer, and its saves. Status is tagged with its host so a save never crosses computers. */
function useRouterStatus() {
  const on = useHostCapability("model-router-v1");
  const canManage = useCan("settings", "manage");
  const connected = useOnline();
  const synced = useApp((s) => s.synced);
  const member = useHostMember();
  const meta = useListHostMeta(null);
  const online = connected && !meta.disconnected;
  const settings = usePart("settings");
  const unified = useApp((s) => s.unified);
  const primaryHostId = useApp((s) => s.pairing?.serverId ?? null);
  const settingsHost = useApp((s) => s.settingsHostId);
  const targetHostId = activeSettingsHostId({ unified, settingsHost, primaryHostId });
  const targetHostRef = useRef<string | null>(targetHostId);
  targetHostRef.current = targetHostId;
  const loadSeqRef = useRef(0);
  const [loaded, setLoaded] = useState<{ hostId: string | null; status: RouterStatus }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    if (!on || !canManage || !online || !synced || member || !targetHostId) return;
    setFailed(false);
    const reqHost = targetHostId;
    const seq = ++loadSeqRef.current;
    const req = unified && reqHost ? callHost<RouterStatus>(reqHost, "routerStatus") : api.routerStatus();
    void req.then(
      (s) => {
        if (!shouldCommitHostList({ requestHostId: reqHost, currentHostId: targetHostRef.current, requestSeq: seq, latestSeq: loadSeqRef.current })) return;
        setLoaded({ hostId: reqHost, status: s });
      },
      () => {
        if (seq === loadSeqRef.current && reqHost === targetHostRef.current) setFailed(true);
      },
    );
  }, [on, canManage, online, synced, member, unified, targetHostId]);
  useEffect(() => {
    setLoaded((cur) => (cur && cur.hostId === targetHostId ? cur : undefined));
    load();
    return () => {
      loadSeqRef.current++;
    };
  }, [load, targetHostId, settings?.router, settings?.decisionModel]);
  const status = loaded && loaded.hostId === targetHostId ? loaded.status : undefined;
  const boundHostId = status ? targetHostId : null;
  /** Sends one patch to the computer this page shows. Undefined when it refused or the page moved on. */
  const send = (reqHost: string | null, patch: Partial<RouterSetting> | { edit: RouterModelEdit }) =>
    attempt(
      unified
        ? reqHost
          ? callHost<RouterStatus>(reqHost, "setRouter", patch)
          : Promise.reject(new Error("Computer changed while loading. Reopen this page and try again."))
        : api.setRouter(patch),
    );
  /** Whether a request begun for `reqHost` as number `seq` may still change the screen. */
  const current = (reqHost: string | null, seq: number) =>
    shouldCommitHostList({ requestHostId: reqHost, currentHostId: targetHostRef.current, requestSeq: seq, latestSeq: loadSeqRef.current });
  const save = async (patch: Partial<RouterSetting>) => {
    if (!boundHostId || !online || busy || !synced || targetHostRef.current !== boundHostId) return;
    setBusy(true);
    const reqHost = boundHostId;
    const seq = ++loadSeqRef.current;
    const next = await send(reqHost, patch);
    if (next && current(reqHost, seq)) setLoaded({ hostId: reqHost, status: next });
    setBusy(false);
  };
  /** Taking a model out (its menu item, or its last role) asks first: one path for both. */
  const confirmRemove = (m: RouterModel, base: RouterStatus) =>
    new Promise<boolean>((resolve) =>
      Alert.alert(
        "Remove from pool?",
        removeQuestion(m, base),
        [
          { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
          { text: "Remove from pool", style: "destructive", onPress: () => resolve(true) },
        ],
        { cancelable: true, onDismiss: () => resolve(false) },
      ),
    );
  const change = async (m: RouterModel, c: PoolChange) => {
    if (!status || busy || !online || !synced || !boundHostId || boundHostId !== targetHostRef.current) return;
    const reqHost = boundHostId;
    const shown = status;
    setBusy(true);
    let seq = ++loadSeqRef.current;
    // Anything this edit shows, sends or reloads happens only while the page still shows the same computer and no
    // newer request has started: after a switch, nothing is sent.
    const stillHere = () => current(reqHost, seq);
    const show = (s: RouterStatus) => {
      if (stillHere()) setLoaded({ hostId: reqHost, status: s });
    };
    const read = (): Promise<RouterStatus | undefined> =>
      unified ? (reqHost ? callHost<RouterStatus>(reqHost, "routerStatus") : Promise.resolve(undefined)) : api.routerStatus();
    await applyPoolEdit({
      shown,
      model: m,
      change: c,
      confirmRemove: (x) => confirmRemove(x, shown),
      show,
      // A refused edit loads the same computer's status again, never an older copy.
      refresh: () => {
        if (stillHere()) void attempt(read()).then((s) => s && show(s));
      },
      latest: async () => (stillHere() ? read() : undefined),
      send: async (patch) => {
        if (!stillHere()) return undefined;
        seq = ++loadSeqRef.current;
        return send(reqHost, patch);
      },
    });
    setBusy(false);
  };
  const saveDefault = async (value: string) => {
    if (!boundHostId || !status || !online || busy || !synced || targetHostRef.current !== boundHostId) return;
    const choice = routerDefault(status).choice(value);
    if (!choice) return;
    setBusy(true);
    await attempt(unified ? callHost(boundHostId, "setModel", "global", null, choice) : api.setModel("global", null, choice));
    setBusy(false);
  };
  const gate = !online
    ? "Your computer is offline"
    : !synced
      ? null
      : !canManage || member
        ? "The computer's owner sets up Botkins Router"
        : !on
          ? "Update Botkins on your computer to use Botkins Router"
          : null;
  return { gate, status: synced && !failed ? status : undefined, failed, retry: load, settings, targetHostId, busy, online, save, change, saveDefault };
}

export default function Router() {
  const { gate, status, busy, settings, failed, retry, targetHostId, save, saveDefault } = useRouterStatus();
  const [draft, setDraft] = useState<{ host: string | null; level: string }>();
  const viewport = useThinkingViewport();
  if (gate)
    return (
      <Page title="Botkins Router">
        <EmptyState title={gate} />
      </Page>
    );
  if (!status || !settings)
    return <Page title="Botkins Router">{failed ? <EmptyState title="Couldn't load Botkins Router" action="Retry" onAction={retry} /> : <Loading />}</Page>;
  const note = routerSetupNote(status);
  const { selected, levels, level } = routerDefault(status, settings.model, draft?.host === targetHostId ? draft.level : undefined);
  const toggle = (enabled: boolean) => {
    if (enabled) return void save({ enabled });
    Alert.alert("Turn off Botkins Router?", ROUTER_OFF_NOTE, [
      { text: "Cancel", style: "cancel" },
      { text: "Turn off", style: "destructive", onPress: () => void save({ enabled: false }) },
    ]);
  };
  return (
    <Page title="Botkins Router" onViewportChange={viewport.measure}>
      <Group>
        <Row title="Use Router" titleLines={0} toggled={status.enabled} disabled={busy || (!status.enabled && !status.pool.length)} onToggle={toggle} />
        <DecisionEntryRow />
        <Row title="Model pool" subtitle={modelCountLabel(status.pool.length)} titleLines={0} chevron onPress={() => router.push("/models/router-pool")} />
        <Row
          title="Prefer plans"
          titleLines={0}
          subtitleLines={0}
          subtitle="When two models tie"
          toggled={status.preferPlan}
          disabled={busy}
          onToggle={(v) => void save({ preferPlan: v })}
        />
      </Group>
      {!!note && (
        <T variant="footnote" color="warning" style={{ marginTop: -space.md, paddingHorizontal: space.lg }}>
          {note}
        </T>
      )}
      <Label>New chats</Label>
      <Group>
        {level ? (
          <View style={{ padding: space.lg, gap: space.sm }}>
            <ThinkingSlider
              label="Router effort"
              viewport={viewport}
              levels={levels}
              value={level}
              usual="balanced"
              onChange={(next) => (selected ? void saveDefault(next) : setDraft({ host: targetHostId, level: next }))}
            />
            <T variant="footnote" color="muted">
              {LEVEL_TEXT[level].label} · {LEVEL_TEXT[level].about}
            </T>
          </View>
        ) : (
          <Row title="Effort levels unavailable" titleLines={0} />
        )}
        <Row
          title="Use for new chats"
          titleLines={0}
          subtitleLines={0}
          chevron={selected}
          subtitle={selected ? "On · Choose another default model" : status.ready ? "Make Router the default" : "Turn on Router first"}
          disabled={busy || (!selected && (!level || !status.ready))}
          onPress={() => (selected ? router.push({ pathname: "/chat/model", params: { scope: "global" } }) : void saveDefault(level))}
        />
      </Group>
      <T variant="footnote" color="muted" style={{ marginTop: -space.md, paddingHorizontal: space.lg }}>
        Bot and chat overrides stay as they are.
      </T>
    </Page>
  );
}

export function DecisionEntryRow() {
  const on = useHostCapability("decision-routing-v1");
  const settings = usePart("settings");
  return (
    <Row
      title="Decision model"
      titleLines={0}
      subtitleLines={0}
      chevron={on}
      subtitle={on ? (settings?.decisionModel?.model ?? "Off") : "Update Botkins on your computer to choose a decision model"}
      onPress={on ? () => router.push("/models/decision") : undefined}
    />
  );
}

function PoolProviders({ status }: { status: RouterStatus }) {
  const groups = poolGroups(status.models);
  return (
    <Page title="Model pool">
      {groups.length ? (
        <Group>
          {groups.map((g) => (
            <Row
              key={g.provider}
              leading={<ProviderIcon provider={g.provider} name={g.name} size={28} tile />}
              title={g.name}
              titleLines={0}
              subtitleLines={0}
              subtitle={g.models.filter((m) => m.inPool).length + " of " + g.models.length + " in pool"}
              chevron
              onPress={() => router.push({ pathname: "/models/router-pool", params: { provider: g.provider } })}
            />
          ))}
        </Group>
      ) : (
        <EmptyState title="Connect a model provider first" />
      )}
    </Page>
  );
}

/** Models › Botkins Router › a provider: its models, each in or out of the pool with one or more roles. */
export function RouterPool() {
  const { provider } = useLocalSearchParams<{ provider?: string }>();
  const { colors } = useTheme();
  const { gate, status, busy, online, change, failed, retry } = useRouterStatus();
  const group = status ? poolGroups(status.models).find((g) => g.provider === provider) : undefined;
  const title = group?.name ?? "Model pool";
  if (gate)
    return (
      <Page title={title}>
        <EmptyState title={gate} />
      </Page>
    );
  if (!status) return <Page title={title}>{failed ? <EmptyState title="Couldn't load the pool" action="Retry" onAction={retry} /> : <Loading />}</Page>;
  if (!provider) return <PoolProviders status={status} />;
  if (!group)
    return (
      <Page title={title}>
        <EmptyState title="This provider has no models now" />
      </Page>
    );
  const live = online && !busy;
  return (
    <Page title={title}>
      <Group>
        {group.models.map((m) => {
          const canAdd = m.available || m.inPool;
          const row = (
            <Row
              title={m.name}
              titleLines={0}
              subtitle={[m.inPool ? rolesText(m) : "Not in pool", billingWord(m), !m.available && "Unavailable", m.held && "On hold"].filter(Boolean).join(" · ")}
              subtitleLines={0}
              trailing={m.inPool ? <Check size={18} color={colors.accent} strokeWidth={2.6} /> : undefined}
              chevron={live && canAdd}
              disabled={!live || !canAdd}
            />
          );
          if (!live || !canAdd) return <View key={m.provider + "/" + m.model}>{row}</View>;
          return (
            <MenuView
              key={m.provider + "/" + m.model}
              title={m.name}
              actions={[
                {
                  id: "pool",
                  title: m.inPool ? "Remove from pool" : "Add to pool",
                  attributes: { destructive: m.inPool, disabled: !canAdd },
                },
                ...ROUTER_TIERS.map((t) => ({
                  id: "tier:" + t,
                  title: TIER_TEXT[t].label,
                  subtitle: TIER_TEXT[t].about + (t === m.suggestedTier ? " · Suggested" : ""),
                  attributes: { disabled: !canAdd },
                  state: m.inPool && entryRoles(m).includes(t) ? ("on" as const) : ("off" as const),
                })),
              ]}
              onPressAction={({ nativeEvent }) => {
                if (nativeEvent.event === "pool") {
                  void change(m, { inPool: !m.inPool });
                } else {
                  // Roles toggle: a model can be Balanced and Frontier at once. Its last role off takes it out, which asks first.
                  const role = ROUTER_TIERS.find((tier) => "tier:" + tier === nativeEvent.event);
                  if (role) void change(m, m.inPool ? { roles: toggleRole(entryRoles(m), role) } : { inPool: true, roles: [role] });
                }
              }}
              shouldOpenOnLongPress={false}
            >
              {row}
            </MenuView>
          );
        })}
      </Group>
    </Page>
  );
}

/** The row on Models that opens this page. */
export function RouterEntryRow({ onPress }: { onPress: () => void }) {
  const on = useHostCapability("model-router-v1");
  const settings = usePart("settings");
  const r = settings?.router;
  const count = r?.pool?.length ?? 0;
  const ready = !!r?.enabled && count > 0;
  return (
    <Row
      title="Botkins Router"
      subtitle={!on ? "Update Botkins on your computer" : ready ? "On · " + modelCountLabel(count) + " in pool" : "Off"}
      titleLines={0}
      subtitleLines={0}
      chevron
      onPress={onPress}
    />
  );
}
