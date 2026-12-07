// Models › Botkins Router ("model-router-v1", desktop/desktop/router.mjs) on the phone: the toggle, the Decision model it
// pairs with, plan-first on ties, and the pool grouped by provider with each model's role. Owner only.
import { MenuView } from "@react-native-menu/menu";
import { useCallback, useEffect, useRef, useState } from "react";
import { useCan, useCapability, useOnline, usePart } from "@/state/hooks";
import { api, attempt, callHost } from "@/state/link";
import { useApp } from "@/state/store";
import { activeSettingsHostId, shouldCommitHostList } from "@/state/unified";
import { EmptyState, Group, Label, Loading, Page, ProviderIcon, Row, space, T } from "@/ui";
import { changePool, LEVEL_TEXT, poolGroups, ROUTER_LEVELS, ROUTER_TIERS, routerSetupNote, TIER_TEXT, type RouterModel, type RouterSetting, type RouterStatus, type RouterTier } from "./modelRouter";

const billingWord = (m: RouterModel) => (m.billing === "plan" ? "Plan" : m.billing === "local" ? "Local" : m.billing === "credits" ? "Credits" : "API");

export default function Router() {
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
  // Keep status tagged with the exact host that supplied it, so a pool save never sends host A's pool to host B.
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
  const boundHostId = loaded && loaded.hostId === targetHostId ? loaded.hostId : null;
  if (!on) return <Page title="Botkins Router"><EmptyState title="Update Botkins on your computer to use Botkins Router" /></Page>;
  if (!canManage) return <Page title="Botkins Router"><EmptyState title="The computer's owner sets up Botkins Router" /></Page>;
  if (!status) return <Page title="Botkins Router"><Loading /></Page>;
  const save = async (patch: Partial<RouterSetting>) => {
    setBusy(true);
    const reqHost = boundHostId;
    const seq = ++loadSeqRef.current;
    const req = unified
      ? reqHost
        ? callHost<RouterStatus>(reqHost, "setRouter", patch)
        : Promise.reject(new Error("Computer changed while loading. Reopen this page and try again."))
      : api.setRouter(patch);
    const next = await attempt(req);
    if (next && shouldCommitHostList({ requestHostId: reqHost, currentHostId: targetHostRef.current, requestSeq: seq, latestSeq: loadSeqRef.current })) {
      setLoaded({ hostId: reqHost, status: next });
    }
    setBusy(false);
  };
  const change = (m: RouterModel, c: { inPool?: boolean; tier?: RouterTier }) => {
    const pool = changePool(status.pool, m, c);
    void save({ pool, ...(status.enabled && !pool.length && { enabled: false }) });
  };
  const note = routerSetupNote(status);
  return (
    <Page title="Botkins Router">
      <Group>
        <Row title="Use Botkins Router" subtitle="Off by default" toggled={status.enabled} disabled={busy || !online || (!status.enabled && !status.pool.length)} onToggle={(v) => void save({ enabled: v })} />
        <Row title="Decision model" value={status.decisionModel ? status.decisionModel.model.split("/").pop() : "Not set"} subtitle="Set it on Models" />
        <Row title="Prefer plan models on a tie" toggled={status.preferPlan} disabled={busy || !online} onToggle={(v) => void save({ preferPlan: v })} />
      </Group>
      <T variant="footnote" color="muted" style={{ marginTop: -space.md, paddingHorizontal: space.lg }}>
        {note ||
          "Choose “Botkins Router” as a chat's, bot's or default model, at Lite, Balanced or Ultra. A chat stays on one model to keep its cache warm; harder work goes to a stronger model in the background, and large, risky work gets two other models to check it. Subagents, teammates and tasks it starts follow the same level. You get one reply, and attachments, tools and files work as usual."}
      </T>
      <Label>Levels</Label>
      <Group>
        {ROUTER_LEVELS.map((l) => (
          <Row key={l} title={LEVEL_TEXT[l].label} subtitle={LEVEL_TEXT[l].about} subtitleLines={2} />
        ))}
      </Group>
      {poolGroups(status.models).map((g) => (
        <Group key={g.provider}>
          <Row leading={<ProviderIcon provider={g.provider} name={g.name} size={28} tile />} title={g.name} value={g.models.filter((m) => m.inPool).length + " of " + g.models.length} />
          {g.models.map((m) => (
            <MenuView
              key={m.provider + "/" + m.model}
              title={m.name}
              actions={[
                { id: "pool", title: m.inPool ? "Remove from pool" : "Add to pool", attributes: { disabled: !m.available && !m.inPool } },
                ...ROUTER_TIERS.map((t) => ({ id: "tier:" + t, title: TIER_TEXT[t].label, subtitle: TIER_TEXT[t].about + (t === m.suggestedTier ? " (suggested)" : ""), state: m.inPool && m.tier === t ? ("on" as const) : ("off" as const) })),
              ]}
              onPressAction={({ nativeEvent }) => {
                if (nativeEvent.event === "pool") change(m, { inPool: !m.inPool });
                else change(m, { inPool: true, tier: nativeEvent.event.slice(5) as RouterTier });
              }}
              shouldOpenOnLongPress={false}
            >
              <Row
                title={(m.inPool ? "✓ " : "") + m.name}
                subtitle={[billingWord(m), !m.available && "Unavailable", m.held && "On hold"].filter(Boolean).join(" · ")}
                value={m.inPool ? TIER_TEXT[m.tier].label : undefined}
                chevron
                disabled={busy || !online}
              />
            </MenuView>
          ))}
        </Group>
      ))}
      {!status.models.length && <EmptyState title="Connect a model provider first" />}
    </Page>
  );
}

/** The row on Models that opens this page. */
export function RouterEntryRow({ onPress }: { onPress: () => void }) {
  const on = useCapability("model-router-v1");
  const settings = usePart("settings");
  if (!on) return null;
  const r = settings?.router;
  const ready = !!r?.enabled && (r.pool?.length ?? 0) > 0;
  return <Row title="Botkins Router" value={ready ? "On" : "Off"} subtitle={ready ? r!.pool.length + " models in the pool" : "Picks the cheapest model for each turn"} chevron onPress={onPress} />;
}
