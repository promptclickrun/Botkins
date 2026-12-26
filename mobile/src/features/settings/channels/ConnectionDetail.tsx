// Settings › Channels › Connection detail (Screen 2).
// Hero glass card (tile, label, identity/transport, status badge, last test result) with
// Test now + Pause/Resume, DM policy Segmented control, and grouped settings rows.
import { router, useLocalSearchParams } from "expo-router";
import { Check, Plus, X } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Alert, Platform, View } from "react-native";
import type {
  ChannelBindOptions,
  ChannelDmPolicy,
  ChannelGroupMode,
  ChannelOwnerAccount,
  ChannelRemoteBotHost,
  ChannelToolProfile,
} from "@/link/types";
import { useHostCapability, useOnline, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import {
  Button,
  EmptyState,
  Field,
  Group,
  IconButton,
  Label,
  Loading,
  More,
  Page,
  radius,
  Row,
  Segmented,
  Sheet,
  space,
  T,
  useTheme,
} from "@/ui";
import { Modal } from "@/ui/Modal";
import {
  addOwnerAccount,
  CHANNEL_KIND_SPECS,
  channelStatusMeta,
  DM_POLICY_OPTIONS,
  effectivePolicy,
  formatClock,
  GROUP_MODE_OPTIONS,
  groupSummary,
  interimSendsLive,
  limitsSummary,
  localBotsForConnection,
  OWNER_ACCOUNT_CAP,
  ownerAccountChoices,
  ownerAccountHelp,
  ownerAccountSummary,
  removeOwnerAccount,
  resolveChannelBotName,
  TOOL_PROFILE_OPTIONS,
  transportDisplay,
  WEBHOOK_CHECK_CAP,
  webhookSecretSpec,
} from "./logic";
import { ChannelKindTile, OwnerOnlyPage, PillBadge, StatusPill, SurfaceCard, useIsChannelsOwner } from "./ui";

type SubSheet = null | "bot" | "own" | "groups" | "tools" | "limits";

type TestInfo = {
  ok: boolean;
  detail: string;
  identity?: string;
  at: number;
  ms: number;
};

export default function ChannelDetail() {
  const owner = useIsChannelsOwner();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { colors } = useTheme();
  const online = useOnline();
  const channels = usePart("channels") ?? [];
  const bots = (usePart("bots") ?? []).filter((b) => !b.hidden);
  const conn = channels.find((c) => c.id === id);
  const primary = useApp((state) => state.pairing?.serverId ?? null);
  const ownAccounts = useHostCapability(OWNER_ACCOUNT_CAP, hostOfId(id, primary));
  const webhookSecrets = useHostCapability(WEBHOOK_CHECK_CAP, hostOfId(id, primary));

  const [busy, setBusy] = useState<string | null>(null);
  const [testInfo, setTestInfo] = useState<TestInfo | null>(null);
  const [sheet, setSheet] = useState<SubSheet>(null);
  const [remoteHosts, setRemoteHosts] = useState<ChannelRemoteBotHost[]>([]);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [groupsSeen, setGroupsSeen] = useState(false);

  // Groups editor draft
  const [groupsEnabled, setGroupsEnabled] = useState(false);
  const [groupsMode, setGroupsMode] = useState<ChannelGroupMode>("mention");
  const [groupsChannelsText, setGroupsChannelsText] = useState("");

  const [ownDraft, setOwnDraft] = useState("");

  // Limits editor draft
  const [dailyCapDraft, setDailyCapDraft] = useState("200");
  const [senderRateDraft, setSenderRateDraft] = useState("10");
  const [connRateDraft, setConnRateDraft] = useState("60");
  const [maxLenDraft, setMaxLenDraft] = useState("4000");

  useEffect(() => {
    if (!conn || conn.kind !== "imessage" || !online || sheet !== "bot") return;
    let cancelled = false;
    setRemoteLoading(true);
    void api
      .channelRemoteBots(conn.id)
      .then((list) => {
        if (!cancelled) setRemoteHosts(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (!cancelled) setRemoteHosts([]);
      })
      .finally(() => {
        if (!cancelled) setRemoteLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [conn?.id, conn?.kind, online, sheet]);

  if (!owner) return <OwnerOnlyPage title="Channel" />;

  if (!conn) {
    return (
      <Page title="Channel">
        <EmptyState
          title="Connection not found"
          text="This channel connection may have been removed."
          action="Go back"
          onAction={() => router.back()}
        />
      </Page>
    );
  }

  const policy = effectivePolicy(conn);
  const status = channelStatusMeta(conn);
  const spec = CHANNEL_KIND_SPECS[conn.kind];
  const localBots = localBotsForConnection(bots, conn.hostId);
  const boundBotDisplay = resolveChannelBotName(conn, bots);
  const waitingCount = conn.pendingPairings?.length ?? 0;
  const choices = ownerAccountChoices(conn.kind, policy.allowlist, policy.ownerAccounts ?? []);
  const dmDesc = DM_POLICY_OPTIONS.find((o) => o.value === policy.dm)?.description ?? "";
  const identityLine = testInfo?.identity
    ? `${testInfo.identity} · ${transportDisplay(conn)}`
    : `${spec?.name ?? conn.kind} · ${transportDisplay(conn)}`;
  const hasSecrets = (spec?.secrets.length ?? 0) > 0;
  const secretsInVault = (conn.configuredSecrets?.length ?? 0) > 0;
  // Who can reach the bot stays in sight while groups are on, and doesn't jump back into the fold when turned off.
  const groupsOut = policy.groups.enabled || groupsSeen;
  if (groupsOut && !groupsSeen) setGroupsSeen(true);
  // A connection on a webhook shows its check in sight; the others have it under More.
  const webhookSpec = webhookSecrets ? webhookSecretSpec(conn.kind) : undefined;
  const webhookOut = conn.transport === "webhook" || Boolean(conn.webhookRouteId);
  const webhookKept = Boolean(webhookSpec && conn.configuredSecrets?.includes(webhookSpec.key));
  const webhookRow = webhookSpec && (
    <Row
      title={webhookSpec.label}
      subtitle={webhookKept ? "The webhook checks who posts." : "Adding it makes the webhook check who posts."}
      subtitleLines={2}
      trailing={webhookKept ? <PillBadge label="In vault" tone="success" /> : undefined}
      chevron
      disabled={!online || busy !== null}
      onPress={() => openReplaceToken(webhookSpec.key)}
    />
  );
  const groupsRow = (
    <Row
      title="Groups"
      value={groupSummary(policy)}
      chevron
      disabled={!online || busy !== null}
      onPress={openGroups}
    />
  );

  async function runTest() {
    if (!conn) return;
    setBusy("test");
    const started = Date.now();
    try {
      const res = await attempt(api.channelTest(conn.id));
      const ms = Math.max(1, Date.now() - started);
      if (res) {
        setTestInfo({
          ok: res.ok,
          detail: res.detail,
          identity: res.identity,
          at: Date.now(),
          ms,
        });
        showToast(res.ok ? "Connection OK" : res.detail || "Connection test failed", res.ok ? "success" : "error");
      }
    } finally {
      setBusy(null);
    }
  }

  async function togglePause() {
    if (!conn) return;
    setBusy("pause");
    try {
      if (conn.paused) {
        await attempt(api.channelResume(conn.id), `${conn.label} resumed`);
      } else {
        await attempt(api.channelPause(conn.id), `${conn.label} paused`);
      }
    } finally {
      setBusy(null);
    }
  }

  async function setDmPolicy(dm: ChannelDmPolicy) {
    if (!conn || dm === policy.dm) return;
    setBusy("dm");
    try {
      await attempt(api.channelSetPolicy(conn.id, { dm }));
    } finally {
      setBusy(null);
    }
  }

  async function saveOwnAccounts(ownerAccounts: ChannelOwnerAccount[], done: string) {
    if (!conn) return false;
    setBusy("own");
    try {
      return Boolean(await attempt(api.channelSetPolicy(conn.id, { ownerAccounts }), done));
    } finally {
      setBusy(null);
    }
  }

  async function addOwn(account: string) {
    if (await saveOwnAccounts(addOwnerAccount(conn!.kind, policy.ownerAccounts ?? [], account), "Added your account")) setOwnDraft("");
  }

  function confirmRemoveOwn(account: string) {
    const removeNow = () => void saveOwnAccounts(removeOwnerAccount(policy.ownerAccounts ?? [], account), "Removed your account");
    if (Platform.OS === "web") {
      removeNow();
      return;
    }
    Alert.alert(`Remove ${account}?`, "Messages from this account are treated like anyone's again.", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: removeNow },
    ]);
  }

  async function setNotifyPhone(notifyPhone: boolean) {
    if (!conn) return;
    setBusy("notify");
    try {
      await attempt(api.channelSetPolicy(conn.id, { notifyPhone }));
    } finally {
      setBusy(null);
    }
  }

  async function setInterim(interimMessages: boolean) {
    if (!conn) return;
    setBusy("interim");
    try {
      await attempt(api.channelSetPolicy(conn.id, { interimMessages }));
    } finally {
      setBusy(null);
    }
  }

  async function bindBot(botId: string, options?: ChannelBindOptions) {
    if (!conn) return;
    setBusy("bot");
    try {
      const ok = await attempt(
        options?.botHostId
          ? api.channelBind(conn.id, botId, options)
          : api.channelBind(conn.id, botId),
        options?.botHostId ? `${options.botName ?? "That bot"} answers now` : "Changed who answers",
      );
      if (ok) setSheet(null);
    } finally {
      setBusy(null);
    }
  }

  function openGroups() {
    setGroupsEnabled(policy.groups.enabled);
    setGroupsMode(policy.groups.mode);
    setGroupsChannelsText(policy.groups.channels.join(", "));
    setSheet("groups");
  }

  async function saveGroups() {
    if (!conn) return;
    const list = groupsChannelsText
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    setBusy("groups");
    try {
      const ok = await attempt(
        api.channelSetPolicy(conn.id, {
          groups: { enabled: groupsEnabled, mode: groupsMode, channels: list },
        }),
        "Group settings saved",
      );
      if (ok) setSheet(null);
    } finally {
      setBusy(null);
    }
  }

  async function setToolProfile(toolProfile: ChannelToolProfile) {
    if (!conn) return;
    setBusy("tools");
    try {
      const ok = await attempt(
        api.channelSetPolicy(conn.id, { toolProfile }),
        toolProfile === "standard" ? "Switched to Standard tools" : "Switched to Restricted tools",
      );
      if (ok) setSheet(null);
    } finally {
      setBusy(null);
    }
  }

  function openLimits() {
    setDailyCapDraft(String(policy.limits.dailyTurnCap));
    setSenderRateDraft(String(policy.limits.senderPerMinute));
    setConnRateDraft(String(policy.limits.connectionPerMinute));
    setMaxLenDraft(String(policy.limits.maxInboundLength));
    setSheet("limits");
  }

  async function saveLimits() {
    if (!conn) return;
    const parse = (raw: string, fallback: number, min: number, max: number) => {
      const n = Number(raw);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback;
    };
    setBusy("limits");
    try {
      const ok = await attempt(
        api.channelSetPolicy(conn.id, {
          limits: {
            dailyTurnCap: parse(dailyCapDraft, policy.limits.dailyTurnCap, 1, 100_000),
            senderPerMinute: parse(senderRateDraft, policy.limits.senderPerMinute, 1, 1000),
            connectionPerMinute: parse(connRateDraft, policy.limits.connectionPerMinute, 1, 10_000),
            maxInboundLength: parse(maxLenDraft, policy.limits.maxInboundLength, 64, 32_000),
          },
        }),
        "Limits saved",
      );
      if (ok) setSheet(null);
    } finally {
      setBusy(null);
    }
  }

  function openReplaceToken(field?: string) {
    if (!conn) return;
    router.push({
      pathname: "/settings/channels/add" as any,
      params: { mode: "replace", id: conn.id, ...(field && { field }) },
    });
  }

  function confirmRemove() {
    if (!conn) return;
    const removeNow = async () => {
      setBusy("remove");
      try {
        const res = await attempt(api.channelRemove(conn.id), `${conn.label} removed`);
        if (res) router.back();
      } finally {
        setBusy(null);
      }
    };
    if (Platform.OS === "web") {
      void removeNow();
      return;
    }
    Alert.alert(
      `Remove ${conn.label}?`,
      "This disconnects the channel and deletes its tokens from your computer's vault.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Remove channel", style: "destructive", onPress: () => void removeNow() },
      ],
    );
  }

  const openActivity = () =>
    router.push({
      pathname: "/settings/channels/activity" as any,
      params: { id: conn.id },
    });

  return (
    <Page>
      {/* How it is doing: a failure and its reason stay here, in sight */}
      <SurfaceCard style={{ padding: space.lg, gap: space.md }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
          <ChannelKindTile kind={conn.kind} size={54} />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <T variant="title2" weight="700" numberOfLines={2}>
              {conn.label}
            </T>
            <T variant="footnote" color="muted" numberOfLines={1}>
              {identityLine}
            </T>
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
          <StatusPill status={status} detail />
          {testInfo ? (
            <T variant="footnote" color={testInfo.ok ? "muted" : "danger"} numberOfLines={3} style={{ flexShrink: 1 }}>
              {testInfo.ok
                ? `Tested ${formatClock(testInfo.at)} · ${testInfo.ms} ms`
                : testInfo.detail || "Test failed"}
            </T>
          ) : conn.status?.detail ? (
            <T variant="footnote" color={status.tone === "danger" ? "danger" : "muted"} numberOfLines={3} style={{ flexShrink: 1 }}>
              {conn.status.detail}
            </T>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button
            title="Test"
            variant="secondary"
            size="sm"
            wide
            style={{ flex: 1, borderRadius: radius.pill }}
            loading={busy === "test"}
            disabled={!online || busy !== null}
            onPress={() => void runTest()}
          />
          <Button
            title={conn.paused ? "Resume" : "Pause"}
            variant={conn.paused ? "primary" : "secondary"}
            size="sm"
            wide
            style={{ flex: 1, borderRadius: radius.pill }}
            loading={busy === "pause"}
            disabled={!online || busy !== null}
            onPress={() => void togglePause()}
          />
        </View>
      </SurfaceCard>

      {/* DM policy segmented control */}
      <View>
        <Label>Direct messages</Label>
        <Segmented
          options={DM_POLICY_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
          value={policy.dm}
          onChange={(next) => void setDmPolicy(next)}
        />
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, marginTop: space.sm }}>
          {dmDesc}
        </T>
      </View>

      {/* Who answers, who may write, and what outside senders can reach */}
      <Group>
        <Row
          title="Answers as"
          value={boundBotDisplay}
          chevron
          disabled={!online || busy !== null}
          onPress={() => setSheet("bot")}
        />
        <Row
          title="Who can DM"
          trailing={
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              {waitingCount > 0 && <PillBadge label={`${waitingCount} waiting`} tone="info" />}
              <T variant="subhead" color="muted" numberOfLines={1}>
                {policy.dm === "off" ? "No one" : policy.dm === "open" ? "Anyone" : String(policy.allowlist.length)}
              </T>
            </View>
          }
          chevron
          onPress={() =>
            router.push({
              pathname: "/settings/channels/who" as any,
              params: { id: conn.id },
            })
          }
        />
        {ownAccounts && (
          <Row
            title="Your account"
            value={ownerAccountSummary(policy.ownerAccounts ?? [])}
            chevron
            disabled={!online || busy !== null}
            onPress={() => setSheet("own")}
          />
        )}
        <Row
          title="Tool profile"
          value={policy.toolProfile === "standard" ? "Standard" : "Restricted"}
          chevron
          disabled={!online || busy !== null}
          onPress={() => setSheet("tools")}
        />
        {webhookOut && webhookRow}
        {groupsOut && groupsRow}
      </Group>

      <Group>
        <Row title="Activity" chevron onPress={openActivity} />
        {hasSecrets && (
          <Row
            title="Replace token"
            trailing={secretsInVault ? <PillBadge label="In vault" tone="success" /> : <PillBadge label="Missing" tone="warning" />}
            chevron
            disabled={!online || busy !== null}
            onPress={() => openReplaceToken()}
          />
        )}
      </Group>

      <More>
        <Group>
          {!groupsOut && groupsRow}
          {!webhookOut && webhookRow}
          <Row
            title="Phone alerts"
            subtitle="When a reply on this channel finishes."
            toggled={Boolean(policy.notifyPhone)}
            disabled={!online || busy === "notify"}
            onToggle={(next) => void setNotifyPhone(next)}
          />
          <Row
            title="Interim messages"
            subtitle="Short progress lines while the bot works. Off: only the final reply."
            subtitleLines={3}
            toggled={interimSendsLive(conn)}
            disabled={!online || busy === "interim"}
            onToggle={(next) => void setInterim(next)}
          />
          <Row
            title="Limits"
            value={limitsSummary(policy.limits)}
            chevron
            disabled={!online || busy !== null}
            onPress={openLimits}
          />
        </Group>
      </More>

      <Group>
        <Row title="Remove channel" tone="danger" disabled={!online || busy !== null} onPress={confirmRemove} />
      </Group>

      {/* Bot picker modal */}
      <Modal
        visible={sheet === "bot"}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setSheet(null)}
      >
        <Sheet title="Answers as" onClose={() => setSheet(null)}>
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
            {conn.kind === "imessage"
              ? `Choose a bot on ${conn.hostName || "this computer"} or on a paired remote computer to reply on ${conn.label}.`
              : `Choose which bot replies to messages arriving on ${conn.label}.`}
          </T>
          <View>
            {conn.kind === "imessage" && <Label>{conn.hostName || "This computer"}</Label>}
            <Group>
              {localBots.map((bot) => (
                <Row
                  key={bot.id}
                  title={bot.name}
                  subtitle={bot.role || undefined}
                  trailing={
                    !conn.botHostId && bot.id === conn.botId ? (
                      <Check size={18} color={colors.accentText} strokeWidth={2.5} />
                    ) : undefined
                  }
                  disabled={busy === "bot"}
                  onPress={() => void bindBot(bot.id)}
                />
              ))}
            </Group>
          </View>
          {conn.kind === "imessage" && remoteLoading && remoteHosts.length === 0 && (
            <View>
              <Label>Other computers</Label>
              <Loading label="Loading remote computers" />
            </View>
          )}
          {conn.kind === "imessage" &&
            conn.botHostId &&
            !remoteHosts.some((h) => h.hostId === conn.botHostId) && (
              <View>
                <Label>{`${conn.botHostName || conn.botHostId} · Assigned`}</Label>
                <Group>
                  <Row
                    title={conn.botName || conn.botId}
                    subtitle={remoteLoading ? "Checking computer…" : "Currently assigned"}
                    trailing={<Check size={18} color={colors.accentText} strokeWidth={2.5} />}
                    disabled
                  />
                </Group>
              </View>
            )}
          {conn.kind === "imessage" &&
            remoteHosts.map((host) => (
              <View key={host.hostId}>
                <Label>{`${host.hostName}${host.online ? "" : " · Offline"}`}</Label>
                <Group>
                  {host.bots.length > 0 ? (
                    host.bots.map((bot) => (
                      <Row
                        key={`${host.hostId}:${bot.id}`}
                        title={bot.name}
                        subtitle={bot.role || undefined}
                        trailing={
                          conn.botHostId === host.hostId && conn.botId === bot.id ? (
                            <Check size={18} color={colors.accentText} strokeWidth={2.5} />
                          ) : undefined
                        }
                        disabled={busy === "bot"}
                        onPress={() =>
                          void bindBot(bot.id, {
                            botHostId: host.hostId,
                            botName: bot.name,
                            botHostName: host.hostName,
                          })
                        }
                      />
                    ))
                  ) : conn.botHostId === host.hostId ? (
                    <Row
                      title={conn.botName || conn.botId}
                      subtitle={host.online ? "Assigned" : "Assigned · computer is offline"}
                      trailing={<Check size={18} color={colors.accentText} strokeWidth={2.5} />}
                      disabled
                    />
                  ) : (
                    <Row
                      title={host.online ? "No bots on this computer" : "Computer is offline"}
                      disabled
                    />
                  )}
                </Group>
              </View>
            ))}
        </Sheet>
      </Modal>

      {/* The accounts the owner writes from */}
      <Modal
        visible={sheet === "own"}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setSheet(null)}
      >
        <Sheet title="Your account" onClose={() => setSheet(null)}>
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
            {ownerAccountHelp(conn.kind, policy.toolProfile)}
          </T>
          {!!policy.ownerAccounts?.length && (
            <Group>
              {policy.ownerAccounts.map((entry) => (
                <Row
                  key={entry.account}
                  title={entry.account}
                  action={
                    <IconButton
                      icon={X}
                      label={`Remove ${entry.account}`}
                      disabled={!online || busy !== null}
                      onPress={() => confirmRemoveOwn(entry.account)}
                    />
                  }
                />
              ))}
            </Group>
          )}
          <Field
            label={policy.ownerAccounts?.length ? "Another account" : "Account"}
            placeholder={spec?.ownAccount}
            value={ownDraft}
            onChangeText={setOwnDraft}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="done"
            onSubmitEditing={() => void addOwn(ownDraft)}
          />
          <Button
            title="Add"
            wide
            loading={busy === "own"}
            disabled={!online || busy !== null || !ownDraft.trim()}
            onPress={() => void addOwn(ownDraft)}
          />
          {choices.length > 0 && (
            <View>
              <Label>From your allowlist</Label>
              <Group>
                {choices.map((person) => (
                  <Row
                    key={person.senderId}
                    title={person.display || person.senderId}
                    subtitle={person.display && person.display !== person.senderId ? person.senderId : undefined}
                    trailing={<Plus size={18} color={colors.accentText} strokeWidth={2.5} />}
                    disabled={!online || busy !== null}
                    onPress={() => void addOwn(person.senderId)}
                  />
                ))}
              </Group>
            </View>
          )}
        </Sheet>
      </Modal>

      {/* Groups modal */}
      <Modal
        visible={sheet === "groups"}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setSheet(null)}
      >
        <Sheet
          title="Groups"
          action="Save"
          actionLoading={busy === "groups"}
          onAction={() => void saveGroups()}
          onClose={() => setSheet(null)}
        >
          <Group>
            <Row
              title="Allow groups"
              subtitle="Answer in the groups you list."
              toggled={groupsEnabled}
              onToggle={setGroupsEnabled}
            />
          </Group>

          {groupsEnabled && (
            <>
              <View>
                <Label>Group replies</Label>
                <Segmented
                  options={GROUP_MODE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                  value={groupsMode}
                  onChange={setGroupsMode}
                />
                <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, marginTop: space.sm }}>
                  {GROUP_MODE_OPTIONS.find((o) => o.value === groupsMode)?.description}
                </T>
              </View>

              <Field
                label="Allowed group IDs"
                placeholder="C12345, C67890"
                hint="Separate them with commas."
                value={groupsChannelsText}
                onChangeText={setGroupsChannelsText}
                autoCapitalize="none"
                autoCorrect={false}
                mono
                area
              />
            </>
          )}
        </Sheet>
      </Modal>

      {/* Tool profile modal */}
      <Modal
        visible={sheet === "tools"}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setSheet(null)}
      >
        <Sheet title="Tool profile" onClose={() => setSheet(null)}>
          <Group>
            {TOOL_PROFILE_OPTIONS.map((opt) => (
              <Row
                key={opt.value}
                title={opt.label}
                subtitle={opt.description}
                subtitleLines={3}
                trailing={
                  policy.toolProfile === opt.value ? (
                    <Check size={18} color={colors.accentText} strokeWidth={2.5} />
                  ) : undefined
                }
                disabled={busy === "tools"}
                onPress={() => void setToolProfile(opt.value)}
              />
            ))}
          </Group>
        </Sheet>
      </Modal>

      {/* Limits modal */}
      <Modal
        visible={sheet === "limits"}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setSheet(null)}
      >
        <Sheet
          title="Limits"
          action="Save"
          actionLoading={busy === "limits"}
          onAction={() => void saveLimits()}
          onClose={() => setSheet(null)}
        >
          <Field
            label="Daily limit"
            hint="Turns a day. At the limit, replies pause until tomorrow and you get a notice."
            value={dailyCapDraft}
            onChangeText={setDailyCapDraft}
            keyboardType="number-pad"
          />
          <Field
            label="Messages a minute from one sender"
            value={senderRateDraft}
            onChangeText={setSenderRateDraft}
            keyboardType="number-pad"
          />
          <Field
            label="Messages a minute on this channel"
            value={connRateDraft}
            onChangeText={setConnRateDraft}
            keyboardType="number-pad"
          />
          <Field
            label="Longest message, in characters"
            value={maxLenDraft}
            onChangeText={setMaxLenDraft}
            keyboardType="number-pad"
          />
        </Sheet>
      </Modal>
    </Page>
  );
}
