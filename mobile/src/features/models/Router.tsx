// Models › Botkins Router ("model-router-v1", desktop/desktop/router.mjs) on the phone: the toggle, the Decision model,
// plan-first on ties, the levels, and the pool as one row per provider. A provider's models are one tap deeper. Owner only.
import { MenuView } from "@react-native-menu/menu";
import { type Href, router, useLocalSearchParams } from "expo-router";
import { Check } from "lucide-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import { DecisionModelRow } from "@/features/projects/DecisionRouting";
import { useCan, useCapability, useOnline, usePart } from "@/state/hooks";
import { api, attempt, callHost } from "@/state/link";
import { useApp } from "@/state/store";
import { activeSettingsHostId, shouldCommitHostList } from "@/state/unified";
import { EmptyState, Group, Label, Loading, Page, ProviderIcon, Row, space, T, useTheme } from "@/ui";
import { applyPoolEdit, entryRoles, LEVEL_TEXT, poolGroups, removeQuestion, ROUTER_LEVELS, ROUTER_TIERS, routerSetupNote, TIER_TEXT, toggleRole, type PoolChange, type RouterModel, type RouterModelEdit, type RouterSetting, type RouterStatus, type RouterTier } from "./modelRouter";

/** A pool model's roles, in words. */
const rolesText = (m: RouterModel) => entryRoles(m).map((t) => TIER_TEXT[t].label).join(" + ");
const billingWord = (m: RouterModel) => (m.billing === "plan" ? "Plan" : m.billing === "local" ? "Local" : m.billing === "credits" ? "Credits" : "API");

/** The router's status for the settings computer, and its saves. Status is tagged with its host so a save never crosses computers. */
function useRouterStatus() {
  const on = useCapability("model-router-v1");
  const canManage = useCan("settings", "manage");
  const online = useOnline();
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
  const load = useCallback(() => {
    if (!on || !canManage || !online) return;
    const reqHost = targetHostId;
    const seq = ++loadSeqRef.current;
    const req = unified && reqHost ? callHost<RouterStatus>(reqHost, "routerStatus") : api.routerStatus();
    void attempt(req).then((s) => {
      if (!s) return;
      if (!shouldCommitHostList({ requestHostId: reqHost, currentHostId: targetHostRef.current, requestSeq: seq, latestSeq: loadSeqRef.current })) return;
      setLoaded({ hostId: reqHost, status: s });
    });
  }, [on, canManage, online, unified, targetHostId]);
  useEffect(() => {
    setLoaded((cur) => (cur && cur.hostId === targetHostId ? cur : undefined));
    load();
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
  const current = (reqHost: string | null, seq: number) => shouldCommitHostList({ requestHostId: reqHost, currentHostId: targetHostRef.current, requestSeq: seq, latestSeq: loadSeqRef.current });
  const save = async (patch: Partial<RouterSetting>) => {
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
      Alert.alert("Remove from pool?", removeQuestion(m, base), [
        { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
        { text: "Remove from pool", style: "destructive", onPress: () => resolve(true) },
      ], { cancelable: true, onDismiss: () => resolve(false) }),
    );
  const change = async (m: RouterModel, c: PoolChange) => {
    if (!status) return;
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
    const read = (): Promise<RouterStatus | undefined> => (unified ? (reqHost ? callHost<RouterStatus>(reqHost, "routerStatus") : Promise.resolve(undefined)) : api.routerStatus());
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
  const gate = !on ? "Update Botkins on your computer to use Botkins Router" : !canManage ? "The computer's owner sets up Botkins Router" : null;
  return { gate, status, busy, online, save, change };
}

export default function Router() {
  const { gate, status, busy, online, save } = useRouterStatus();
  if (gate) return <Page title="Botkins Router"><EmptyState title={gate} /></Page>;
  if (!status) return <Page title="Botkins Router"><Loading /></Page>;
  const note = routerSetupNote(status);
  const groups = poolGroups(status.models);
  return (
    <Page title="Botkins Router">
      <Group>
        <Row
          title="Use Botkins Router"
          subtitle={status.pool.length + (status.pool.length === 1 ? " model" : " models") + " in pool"}
          toggled={status.enabled}
          disabled={busy || !online || (!status.enabled && !status.pool.length)}
          onToggle={(v) => void save({ enabled: v })}
        />
        <DecisionModelRow canManage />
        <Row
          title="Prefer plan models"
          subtitle="When two models tie"
          toggled={status.preferPlan}
          disabled={busy || !online}
          onToggle={(v) => void save({ preferPlan: v })}
        />
      </Group>
      {!!note && (
        <T variant="footnote" color="warning" style={{ marginTop: -space.md, paddingHorizontal: space.lg }}>
          {note}
        </T>
      )}
      <Label>Levels</Label>
      <Group>
        {ROUTER_LEVELS.map((l) => (
          <Row key={l} title={LEVEL_TEXT[l].label} subtitle={LEVEL_TEXT[l].about} subtitleLines={2} />
        ))}
      </Group>
      <T variant="footnote" color="muted" style={{ marginTop: -space.md, paddingHorizontal: space.lg }}>
        Pick Botkins Router as a chat, bot or default model.
      </T>
      <Label>Pool</Label>
      {groups.length ? (
        <Group>
          {groups.map((g) => (
            <Row
              key={g.provider}
              leading={<ProviderIcon provider={g.provider} name={g.name} size={28} tile />}
              title={g.name}
              value={g.models.filter((m) => m.inPool).length + " of " + g.models.length}
              chevron
              onPress={() => router.push({ pathname: "/models/router-pool", params: { provider: g.provider } } as Href)}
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
  const { gate, status, busy, online, change } = useRouterStatus();
  const group = status ? poolGroups(status.models).find((g) => g.provider === provider) : undefined;
  const title = group?.name ?? "Pool";
  if (gate) return <Page title={title}><EmptyState title={gate} /></Page>;
  if (!status) return <Page title={title}><Loading /></Page>;
  if (!group) return <Page title={title}><EmptyState title="This provider has no models now" /></Page>;
  const live = online && !busy;
  return (
    <Page title={title}>
      <Group>
        {group.models.map((m) => {
          const canAdd = m.available || m.inPool;
          const row = (
            <Row
              title={m.name}
              titleLines={2}
              subtitle={[m.inPool ? rolesText(m) : "Not in pool", billingWord(m), !m.available && "Unavailable", m.held && "On hold"].filter(Boolean).join(" · ")}
              subtitleLines={2}
              trailing={m.inPool ? <Check size={18} color={colors.accent} strokeWidth={2.6} /> : undefined}
              chevron
              disabled={!live || !canAdd}
            />
          );
          if (!live || !canAdd) return <Row key={m.provider + "/" + m.model} title={m.name} titleLines={2} subtitle={[m.inPool ? rolesText(m) : "Not in pool", billingWord(m), !m.available && "Unavailable", m.held && "On hold"].filter(Boolean).join(" · ")} subtitleLines={2} trailing={m.inPool ? <Check size={18} color={colors.accent} strokeWidth={2.6} /> : undefined} disabled />;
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
                  const role = nativeEvent.event.slice(5) as RouterTier;
                  void change(m, m.inPool ? { roles: toggleRole(entryRoles(m), role) } : { inPool: true, roles: [role] });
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
  const on = useCapability("model-router-v1");
  const settings = usePart("settings");
  if (!on) return null;
  const r = settings?.router;
  const count = r?.pool?.length ?? 0;
  const ready = !!r?.enabled && count > 0;
  return (
    <Row
      title="Botkins Router"
      value={ready ? "On" : "Off"}
      subtitle={ready ? count + (count === 1 ? " model" : " models") + " in pool" : "Picks a model for each turn"}
      subtitleLines={2}
      chevron
      onPress={onPress}
    />
  );
}
