import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type {
  Bot,
  ChannelAuditEntry,
  ChannelConnection,
  ChannelDmPolicy,
  ChannelGroupMode,
  ChannelKind,
  ChannelPairing,
  ChannelRemoteBotHost,
  ChannelToolProfile,
  State,
} from "./types";
import { EmptyRow, Group, More, Row, SwitchRow, ValueRow, errorText } from "./SettingsRows";
import { useAsk } from "./Pages";
import { NavList, NavPage } from "./NavRows";
import { ChannelIcon } from "./BrandIcon";
import ChannelOwnAccount, { allowlistPeople } from "./ChannelOwnAccount";
import ChannelWebhookSecret from "./ChannelWebhookSecret";
import "./marketapps.css";

const api = window.botkins;

function encodeBotChoice(botId: string, botHostId?: string | null): string {
  return botHostId ? `remote::${botHostId}::${botId}` : `local::${botId}`;
}

function decodeBotChoice(value: string): { botId: string; botHostId: string } {
  if (value.startsWith("remote::")) {
    const rest = value.slice("remote::".length);
    const sep = rest.indexOf("::");
    if (sep > 0) {
      return { botHostId: rest.slice(0, sep), botId: rest.slice(sep + 2) };
    }
  }
  return { botHostId: "", botId: value.startsWith("local::") ? value.slice("local::".length) : value };
}

function botsForHost(allBots: Bot[], hostId?: string): Bot[] {
  if (hostId) {
    const matched = allBots.filter((b) => b.hostId === hostId);
    if (matched.length) return matched;
  } else {
    const local = allBots.filter((b) => !b.hostId);
    if (local.length) return local;
  }
  return allBots;
}

function findRemoteBotMeta(hosts: ChannelRemoteBotHost[], hostId: string, botId: string): { botName?: string; botHostName?: string } {
  const host = hosts.find((h) => h.hostId === hostId);
  if (!host) return {};
  const bot = host.bots.find((b) => b.id === botId);
  return { botName: bot?.name, botHostName: host.hostName };
}

/** Said beside the one optional credential a kind has, the one its webhook checks a post with. */
const WEBHOOK_CHECK = "Optional. Adding it makes the webhook check who posts.";

const CHANNEL_GUIDES: Record<
  ChannelKind,
  {
    name: string;
    transportLabel: string;
    summary: string;
    steps: string[];
    secrets: Array<{ key: string; label: string; placeholder: string; required?: boolean; help?: string }>;
  }
> = {
  slack: {
    name: "Slack",
    transportLabel: "Socket Mode, no public URL needed",
    summary: "Needs an app-level token and a bot token from your Slack app.",
    steps: [
      "Create an app at api.slack.com/apps (From scratch).",
      "Enable Socket Mode and generate an App-level token with the connections:write scope (xapp-...).",
      "Under OAuth & Permissions, add Bot Token Scopes: app_mentions:read, chat:write, im:history, im:read, im:write, channels:history, groups:history.",
      "Under Event Subscriptions, enable events and subscribe to app_mention, message.im, message.channels, and message.groups.",
      "Install the app to your workspace and copy the Bot User OAuth Token (xoxb-...).",
    ],
    secrets: [
      { key: "appToken", label: "App-level token", placeholder: "xapp-1-...", required: true },
      { key: "botToken", label: "Bot token", placeholder: "xoxb-...", required: true },
      { key: "signingSecret", label: "Signing secret", placeholder: "Under Basic Information", help: WEBHOOK_CHECK },
    ],
  },
  telegram: {
    name: "Telegram",
    transportLabel: "Long polling, no public URL needed",
    summary: "Needs a bot token from @BotFather.",
    steps: [
      "Message @BotFather on Telegram and run /newbot.",
      "Choose a display name and username ending in bot.",
      "For group channels, set /setprivacy in @BotFather.",
      "Paste the bot token below.",
    ],
    secrets: [
      { key: "botToken", label: "Bot token", placeholder: "123456:ABC-...", required: true },
      { key: "webhookSecret", label: "Webhook secret token", placeholder: "The secret_token given to setWebhook", help: WEBHOOK_CHECK },
    ],
  },
  discord: {
    name: "Discord",
    transportLabel: "Gateway, no public URL needed",
    summary: "Needs a bot token with the Message Content intent on.",
    steps: [
      "Open the Discord Developer Portal and create a New Application.",
      "Go to the Bot tab, reset/copy the Bot Token, and turn ON the Message Content Intent under Privileged Gateway Intents.",
      "Under OAuth2 › URL Generator, select the bot scope with View Channels, Send Messages, Send Messages in Threads, and Read Message History.",
      "Invite the bot to your server and paste the Bot Token below.",
    ],
    secrets: [{ key: "botToken", label: "Bot token", placeholder: "Discord bot token", required: true }],
  },
  imessage: {
    name: "iMessage",
    transportLabel: "imsg CLI on this Mac or a paired Mac",
    summary: "Uses the imsg CLI on a Mac signed in to Messages.",
    steps: [
      "On the Mac running Messages, install imsg: brew install steipete/tap/imsg",
      "Give Botkins (or your terminal or node host) Full Disk Access so imsg can read chats.",
      "On the first reply, click Allow when macOS asks to let Botkins control Messages.",
      "If this computer isn't a Mac, pick a paired Mac below.",
    ],
    secrets: [],
  },
};

function statusLabel(state?: string): string {
  switch (state) {
    case "connected":
      return "Connected";
    case "reconnecting":
      return "Reconnecting";
    case "auth_error":
      return "Auth error";
    case "waiting_permission":
      return "Waiting for macOS permission";
    case "paused":
      return "Paused";
    case "disabled":
      return "Disabled";
    default:
      return "Disconnected";
  }
}

function statusClass(state?: string): string {
  if (state === "connected") return "set-pill ok";
  if (state === "auth_error" || state === "waiting_permission") return "set-pill warn";
  return "set-pill";
}

function todayKey(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** Turns answered on this channel today. */
export function turnsToday(conn: Pick<ChannelConnection, "dailyUsage">, now = new Date()): number {
  return conn.dailyUsage?.date === todayKey(now) && Number.isFinite(conn.dailyUsage.turns) ? conn.dailyUsage.turns : 0;
}

/** What each choice does, in the phone's words (mobile: channels/logic.ts). */
const DIRECT: Record<ChannelDmPolicy, { name: string; about: string }> = {
  pairing: { name: "Pairing", about: "Strangers get a code. You approve before any bot runs." },
  allowlist: { name: "Allowlist", about: "Only people on your allowlist can message this bot." },
  open: { name: "Open", about: "Anyone who can reach this channel can start a turn." },
  off: { name: "Off", about: "Direct messages are ignored." },
};

const ADD = "add";
const PAIRINGS = "pairings";
const AUDIT = "audit";

export default function ChannelsSettings({ state }: { state: State }) {
  const bots = state.bots.filter((b) => !b.hidden);
  const defaultLocalBots = botsForHost(bots);
  // Another computer keeps the setting only from the version that has it; an older one would drop it unsaid.
  const ownAccounts = !state.remote?.using || Boolean(state.remote.using.capabilities?.includes("channel-own-account-v1"));
  const webhookSecrets = !state.remote?.using || Boolean(state.remote.using.capabilities?.includes("channel-webhook-check-v1"));
  const remoteHosts = (state.remote?.hosts ?? []).filter((h) => !h.member);
  const dialogs = useAsk();
  const [connections, setConnections] = useState<ChannelConnection[]>(state.channels ?? []);
  const [remoteBotsByHost, setRemoteBotsByHost] = useState<Record<string, ChannelRemoteBotHost[]>>({});
  const [pairings, setPairings] = useState<ChannelPairing[]>([]);
  const [audit, setAudit] = useState<ChannelAuditEntry[]>([]);
  const [auditConn, setAuditConn] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; detail: string }>>({});
  // The page one level under the index (a connection's id, or ADD, PAIRINGS, AUDIT), and the row it was opened from.
  const [page, setPage] = useState<string | null>(null);
  const [openedFrom, setOpenedFrom] = useState<string | null>(null);
  const openPage = (key: string) => {
    setOpenedFrom(key);
    setPage(key);
  };
  const backToIndex = () => setPage(null);

  // Add-channel form state
  const [kind, setKind] = useState<ChannelKind>("slack");
  const [label, setLabel] = useState("");
  const [botChoice, setBotChoice] = useState(defaultLocalBots[0]?.id ? encodeBotChoice(defaultLocalBots[0].id) : "");
  const [nodeHostId, setNodeHostId] = useState("");
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const [showGuide, setShowGuide] = useState(false);

  // Per-connection draft editors (for group channel lists & daily caps)
  const [groupDrafts, setGroupDrafts] = useState<Record<string, string>>({});
  const [capDrafts, setCapDrafts] = useState<Record<string, string>>({});
  const [groupsSeen, setGroupsSeen] = useState<string[]>([]);

  useEffect(() => {
    if (Array.isArray(state.channels)) {
      setConnections(state.channels);
      const nextPairings: ChannelPairing[] = [];
      for (const conn of state.channels) {
        for (const p of conn.pendingPairings ?? []) {
          nextPairings.push({
            ...p,
            connectionId: conn.id,
            label: conn.label,
            kind: conn.kind,
            channel: conn.kind,
          });
        }
      }
      setPairings(nextPairings);
    }
  }, [state.channels]);

  useEffect(() => {
    if (!botChoice && defaultLocalBots[0]?.id) {
      setBotChoice(encodeBotChoice(defaultLocalBots[0].id));
    }
  }, [botChoice, defaultLocalBots]);

  async function loadRemoteBots(list: ChannelConnection[]) {
    if (typeof api.channelRemoteBots !== "function") return;
    const hostKeys = new Set<string>(["default"]);
    for (const conn of list) {
      if (conn.kind === "imessage" && conn.hostId) hostKeys.add(conn.hostId);
    }
    const entries = await Promise.all(
      [...hostKeys].map(async (key) => {
        try {
          const result = key === "default"
            ? await api.channelRemoteBots()
            : await api.channelRemoteBots({ hostId: key });
          return [key, Array.isArray(result) ? result : []] as const;
        } catch {
          return [key, [] as ChannelRemoteBotHost[]] as const;
        }
      }),
    );
    setRemoteBotsByHost((prev) => {
      const next = { ...prev };
      for (const [key, hosts] of entries) next[key] = hosts;
      return next;
    });
  }

  async function refresh() {
    try {
      const [list, pairList, logs] = await Promise.all([
        api.channelsList(),
        api.channelPairList(null),
        api.channelLogs(auditConn || null, { limit: 40 }),
      ]);
      const nextConns = Array.isArray(list) ? list : [];
      setConnections(nextConns);
      setPairings(Array.isArray(pairList) ? pairList : []);
      // A computer with 0.18.8 or older still records the bot's own messages. No one was blocked, so they aren't shown.
      setAudit(Array.isArray(logs) ? logs.filter((entry) => entry.reason !== "self_message") : []);
      void loadRemoteBots(nextConns);
    } catch (err) {
      setError(errorText(err));
    }
  }

  useEffect(() => {
    void refresh();
  }, [auditConn]);

  const guide = CHANNEL_GUIDES[kind];
  const defaultRemoteHosts = remoteBotsByHost.default ?? [];

  async function handleAdd() {
    setError("");
    setNote("");
    for (const field of guide.secrets) {
      if (field.required && !(secretValues[field.key] ?? "").trim()) {
        setError(`Enter ${field.label} before adding the channel.`);
        return;
      }
    }
    setBusy(true);
    try {
      const secrets: Record<string, string> = {};
      for (const field of guide.secrets) {
        const val = (secretValues[field.key] ?? "").trim();
        if (val) secrets[field.key] = val;
      }
      const chosen = decodeBotChoice(botChoice);
      const isRemote = kind === "imessage" && Boolean(chosen.botHostId);
      const remoteMeta = isRemote ? findRemoteBotMeta(defaultRemoteHosts, chosen.botHostId, chosen.botId) : {};
      await api.channelAdd({
        kind,
        label: label.trim() || `${guide.name} channel`,
        botId: chosen.botId || defaultLocalBots[0]?.id,
        ...(isRemote
          ? {
              botHostId: chosen.botHostId,
              ...(remoteMeta.botName ? { botName: remoteMeta.botName } : {}),
              ...(remoteMeta.botHostName ? { botHostName: remoteMeta.botHostName } : {}),
            }
          : {}),
        nodeHostId: kind === "imessage" && nodeHostId ? nodeHostId : undefined,
        secrets: Object.keys(secrets).length ? secrets : undefined,
      });
      setLabel("");
      setSecretValues({});
      setNodeHostId("");
      setNote(`${guide.name} channel saved.`);
      await refresh();
      backToIndex();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function runAction(fn: () => Promise<unknown>, successNote?: string) {
    setError("");
    setNote("");
    setBusy(true);
    try {
      await fn();
      if (successNote) setNote(successNote);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleTest(conn: ChannelConnection) {
    setError("");
    setBusy(true);
    try {
      const res = await api.channelTest(conn.id);
      setTestResults((prev) => ({
        ...prev,
        [conn.id]: {
          ok: res.ok,
          detail: res.identity ? `${res.detail} (${res.identity})` : res.detail,
        },
      }));
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const activeConn = connections.find((c) => c.id === page);
  // A connection that was removed while its page was open falls back to the index.
  const view = page === ADD || page === PAIRINGS || page === AUDIT || activeConn ? page : null;

  return (
    <div className="set-stack">
      {error && <p className="set-status error-text" role="alert">{error}</p>}
      {note && <p className="set-status" role="status">{note}</p>}

      {view === null && (
        <>
          {pairings.length > 0 && (
            <Group>
              <NavList
                label="Waiting for you"
                focusKey={openedFrom}
                onOpen={openPage}
                items={[{ key: PAIRINGS, title: pairings.length === 1 ? "1 person wants to talk" : `${pairings.length} people want to talk`, subtitle: "Approve or deny them before a bot answers" }]}
              />
            </Group>
          )}
          <Group footer={connections.length ? "Counts are turns answered today." : undefined}>
            {connections.length === 0 ? (
              <EmptyRow action={<button type="button" className="set-button" onClick={() => openPage(ADD)}>Add a channel</button>}>No channels connected</EmptyRow>
            ) : (
              <NavList
                label="Connected channels"
                focusKey={openedFrom}
                onOpen={openPage}
                items={connections.map((conn) => {
                  const turns = turnsToday(conn);
                  return {
                    key: conn.id,
                    title: conn.label,
                    subtitle: `${conn.botName || bots.find((b) => b.id === conn.botId)?.name || conn.botId} · ${statusLabel(conn.status?.state)}`,
                    leading: <ChannelIcon kind={conn.kind} name={CHANNEL_GUIDES[conn.kind]?.name ?? conn.kind} />,
                    count: turns,
                    countLabel: turns === 1 ? "turn today" : "turns today",
                  };
                })}
              />
            )}
          </Group>
          {(connections.length > 0 || audit.length > 0) && (
            <Group>
              <NavList
                label="Manage channels"
                focusKey={openedFrom}
                onOpen={openPage}
                items={[
                  ...(connections.length ? [{ key: ADD, title: "Add a channel" }] : []),
                  ...(connections.length && !pairings.length ? [{ key: PAIRINGS, title: "Pairing approvals" }] : []),
                  { key: AUDIT, title: "Activity" },
                ]}
              />
            </Group>
          )}
        </>
      )}

      {view === ADD && (
      <NavPage back="Channels" title="Add a channel" onBack={backToIndex}>
      <Group
        footer={guide.secrets.length ? "Tokens are kept in this computer's encrypted vault, never in settings files or logs." : undefined}
        actions={
          <button type="button" className="set-button primary" disabled={busy || (!defaultLocalBots.length && !(kind === "imessage" && defaultRemoteHosts.some((h) => h.bots.length > 0)))} onClick={() => void handleAdd()}>
            Add {guide.name} channel
          </button>
        }
      >
        <Row label="Channel type">
          {(id, describedBy) => (
            <select
              id={id}
              aria-describedby={describedBy}
              className="set-select"
              value={kind}
              disabled={busy}
              onChange={(e) => {
                const nextKind = e.target.value as ChannelKind;
                setKind(nextKind);
                setSecretValues({});
                setError("");
                if (nextKind !== "imessage" && botChoice.startsWith("remote::") && defaultLocalBots[0]?.id) {
                  setBotChoice(encodeBotChoice(defaultLocalBots[0].id));
                }
              }}
            >
              <option value="slack">Slack</option>
              <option value="telegram">Telegram</option>
              <option value="discord">Discord</option>
              <option value="imessage">iMessage</option>
            </select>
          )}
        </Row>

        <Row label="Setup guide" help={showGuide ? `${guide.summary} ${guide.transportLabel}.` : guide.summary} stacked={showGuide}>
          {(id) => (
            <div>
              <button id={id} type="button" className="set-button" onClick={() => setShowGuide((v) => !v)}>
                {showGuide ? "Hide steps" : "Show steps"}
              </button>
              {showGuide && (
                <ol className="set-list" style={{ margin: "8px 0 0", paddingLeft: 18 }}>
                  {guide.steps.map((step, idx) => (
                    <li key={idx} style={{ marginBottom: 4 }}>
                      {step}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}
        </Row>

        <Row label="Name">
          {(id, describedBy) => (
            <input
              id={id}
              aria-describedby={describedBy}
              type="text"
              className="set-input"
              value={label}
              disabled={busy}
              placeholder={`My ${guide.name} bot`}
              onChange={(e) => setLabel(e.target.value)}
            />
          )}
        </Row>

        <Row
          label="Answers as"
          help={kind === "imessage" ? "The bot can be on this computer or a paired one." : undefined}
        >
          {(id, describedBy) => (
            <select
              id={id}
              aria-describedby={describedBy}
              className="set-select"
              value={botChoice}
              disabled={busy}
              onChange={(e) => setBotChoice(e.target.value)}
            >
              {kind === "imessage" && defaultRemoteHosts.length > 0 ? (
                <>
                  <optgroup label="This computer">
                    {defaultLocalBots.map((b) => (
                      <option key={b.id} value={encodeBotChoice(b.id)}>
                        {b.name}
                      </option>
                    ))}
                  </optgroup>
                  {defaultRemoteHosts.map((host) => (
                    <optgroup
                      key={host.hostId}
                      label={`${host.hostName}${host.online ? "" : " (offline)"}`}
                    >
                      {host.bots.length > 0 ? (
                        host.bots.map((b) => (
                          <option key={`${host.hostId}:${b.id}`} value={encodeBotChoice(b.id, host.hostId)}>
                            {b.name}
                          </option>
                        ))
                      ) : (
                        <option value="" disabled>
                          {host.online ? "No bots on this computer" : "Offline"}
                        </option>
                      )}
                    </optgroup>
                  ))}
                </>
              ) : (
                defaultLocalBots.map((b) => (
                  <option key={b.id} value={encodeBotChoice(b.id)}>
                    {b.name}
                  </option>
                ))
              )}
            </select>
          )}
        </Row>

        {kind === "imessage" && (
          <Row label="Mac host" help="This Mac, or a paired Mac that runs Messages.">
            {(id, describedBy) => (
              <select
                id={id}
                aria-describedby={describedBy}
                className="set-select"
                value={nodeHostId}
                disabled={busy}
                onChange={(e) => setNodeHostId(e.target.value)}
              >
                <option value="">This computer (local Mac)</option>
                {remoteHosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name} ({h.state})
                  </option>
                ))}
              </select>
            )}
          </Row>
        )}

        {guide.secrets.filter((field) => field.required || webhookSecrets).map((field) => (
          <Row key={field.key} label={field.label} help={field.help}>
            {(id, describedBy) => (
              <input
                id={id}
                aria-describedby={describedBy}
                type="password"
                autoComplete="off"
                className="set-input"
                value={secretValues[field.key] ?? ""}
                disabled={busy}
                placeholder={field.placeholder}
                onChange={(e) => setSecretValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
              />
            )}
          </Row>
        ))}
      </Group>
      </NavPage>
      )}

      {view === PAIRINGS && (
      <NavPage back="Channels" title="Pairing approvals" onBack={backToIndex}>
      <Group footer={pairings.length ? "You can also approve on your phone." : undefined}>
        {pairings.length === 0 ? (
          <EmptyRow>No one is waiting</EmptyRow>
        ) : (
          pairings.map((p) => {
            const who = p.display || p.senderDisplay || p.senderId;
            const kindName = p.kind || p.channel || "channel";
            return (
              <Row
                key={`${p.connectionId}-${p.code}`}
                label={`${who} · ${kindName}`}
                help={`Code ${p.code} · Sender ${p.senderId} · Expires ${new Date(p.expiresAt).toLocaleTimeString()}`}
              >
                {() => (
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className={"set-button" + (pairings.length === 1 ? " primary" : "")}
                      disabled={busy}
                      onClick={() => void runAction(() => api.channelPairApprove(p.code, p.connectionId), `Approved ${who}.`)}
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      className="set-button"
                      disabled={busy}
                      onClick={() => void runAction(() => api.channelPairDeny(p.code, p.connectionId), `Denied ${who}.`)}
                    >
                      Deny
                    </button>
                  </div>
                )}
              </Row>
            );
          })
        )}
      </Group>
      </NavPage>
      )}

      {activeConn &&
        [activeConn].map((conn) => {
          const test = testResults[conn.id];
          const groupText = groupDrafts[conn.id] ?? (conn.policy.groups?.channels ?? []).join(", ");
          const capText = capDrafts[conn.id] ?? String(conn.policy.limits?.dailyTurnCap ?? 100);
          // Who can reach the bot stays in sight while groups are on, and doesn't jump back into the fold when turned off.
          const groupsOut = Boolean(conn.policy.groups?.enabled) || groupsSeen.includes(conn.id);
          if (groupsOut && !groupsSeen.includes(conn.id)) setGroupsSeen([...groupsSeen, conn.id]);
          // A connection on a webhook shows its check in sight; the others have it under More.
          const webhookField = webhookSecrets ? CHANNEL_GUIDES[conn.kind]?.secrets.find((field) => !field.required) : undefined;
          const webhookOut = conn.transport === "webhook" || Boolean(conn.webhookRouteId);
          const webhookRow = webhookField && (
            <ChannelWebhookSecret
              key={conn.id}
              field={webhookField}
              kept={Boolean(conn.configuredSecrets?.includes(webhookField.key))}
              busy={busy}
              save={(value) =>
                void runAction(
                  () => api.channelUpdate(conn.id, { secrets: { [webhookField.key]: value } }),
                  `The webhook of ${conn.label} now checks who posts.`,
                )
              }
            />
          );
          const groupRows = (
            <>
              <SwitchRow
                label="Groups"
                help="Answer in the groups you list."
                checked={Boolean(conn.policy.groups?.enabled)}
                disabled={busy}
                onChange={(checked) =>
                  void runAction(() =>
                    api.channelSetPolicy(conn.id, {
                      groups: { ...conn.policy.groups, enabled: checked },
                    }),
                  )
                }
              />

              {conn.policy.groups?.enabled && (
                <>
                  <Row label="Group replies" help={conn.policy.groups.mode === "all" ? "Answers every message in listed groups." : "Answers when @mentioned or replied to."}>
                    {(id, describedBy) => (
                      <select
                        id={id}
                        aria-describedby={describedBy}
                        className="set-select"
                        value={conn.policy.groups.mode}
                        disabled={busy}
                        onChange={(e) =>
                          void runAction(() =>
                            api.channelSetPolicy(conn.id, {
                              groups: { ...conn.policy.groups, mode: e.target.value as ChannelGroupMode },
                            }),
                          )
                        }
                      >
                        <option value="mention">Mention only</option>
                        <option value="all">All messages</option>
                      </select>
                    )}
                  </Row>

                  <Row label="Allowed group IDs" help="Separate them with commas.">
                    {(id, describedBy) => (
                      <div style={{ display: "flex", gap: 6 }}>
                        <input
                          id={id}
                          aria-describedby={describedBy}
                          type="text"
                          className="set-input"
                          value={groupText}
                          placeholder="C12345, C67890"
                          onChange={(e) => setGroupDrafts((prev) => ({ ...prev, [conn.id]: e.target.value }))}
                        />
                        <button
                          type="button"
                          className="set-button"
                          disabled={busy}
                          onClick={() => {
                            const channels = groupText
                              .split(",")
                              .map((s) => s.trim())
                              .filter(Boolean);
                            void runAction(
                              () =>
                                api.channelSetPolicy(conn.id, {
                                  groups: { ...conn.policy.groups, channels },
                                }),
                              "Saved allowed groups.",
                            );
                          }}
                        >
                          Save
                        </button>
                      </div>
                    )}
                  </Row>
                </>
              )}
            </>
          );
          return (
            <NavPage key={conn.id} back="Channels" title={conn.label} onBack={backToIndex}>
            <Group>
              <div className="set-row">
                <div className="set-label">
                  <span className="int-title">
                    <span className="set-name">{CHANNEL_GUIDES[conn.kind]?.name ?? conn.kind}</span>
                    <span className={statusClass(conn.status?.state)}>{statusLabel(conn.status?.state)}</span>
                  </span>
                  {conn.status?.detail && <small>{conn.status.detail}</small>}
                  {conn.kind === "imessage" && conn.nodeHostId && (
                    <small>Messages on {remoteHosts.find((h) => h.id === conn.nodeHostId)?.name ?? conn.nodeHostId}</small>
                  )}
                </div>
                <div className="set-control">
                  <button type="button" className="set-button" disabled={busy} onClick={() => void handleTest(conn)}>
                    Test
                  </button>
                  {conn.paused ? (
                    <button type="button" className="set-button primary" disabled={busy} onClick={() => void runAction(() => api.channelResume(conn.id), `Resumed ${conn.label}.`)}>
                      Resume
                    </button>
                  ) : (
                    <button type="button" className="set-button" disabled={busy} onClick={() => void runAction(() => api.channelPause(conn.id), `Paused ${conn.label}.`)}>
                      Pause
                    </button>
                  )}
                </div>
              </div>
              {test && (
                <ValueRow
                  label="Last connection test"
                  help={test.detail}
                  value={<span className={test.ok ? "set-pill ok" : "set-pill warn"}>{test.ok ? "OK" : "Failed"}</span>}
                />
              )}
            </Group>
            <Group>
              <Row
                label="Answers as"
                help={
                  conn.botHostId
                    ? `Answers from ${conn.botHostName || conn.botHostId}`
                    : conn.kind === "imessage"
                      ? "The bot can be on this computer or a paired one."
                      : undefined
                }
              >
                {(id, describedBy) => {
                  const localBots = botsForHost(bots, conn.hostId);
                  const connRemoteHosts = conn.kind === "imessage" ? (remoteBotsByHost[conn.hostId || "default"] ?? []) : [];
                  const currentVal = encodeBotChoice(conn.botId, conn.botHostId);
                  const hasRemoteSelected =
                    Boolean(conn.botHostId) &&
                    connRemoteHosts.some((h) => h.hostId === conn.botHostId && h.bots.some((b) => b.id === conn.botId));
                  return (
                    <select
                      id={id}
                      aria-describedby={describedBy}
                      className="set-select"
                      value={currentVal}
                      disabled={busy}
                      onChange={(e) => {
                        const chosen = decodeBotChoice(e.target.value);
                        if (chosen.botHostId) {
                          const meta = findRemoteBotMeta(connRemoteHosts, chosen.botHostId, chosen.botId);
                          void runAction(
                            () =>
                              api.channelBind(conn.id, chosen.botId, {
                                botHostId: chosen.botHostId,
                                ...(meta.botName ? { botName: meta.botName } : {}),
                                ...(meta.botHostName ? { botHostName: meta.botHostName } : {}),
                              }),
                            `${conn.label} answers as ${meta.botName || "that bot"}.`,
                          );
                        } else {
                          void runAction(() => api.channelBind(conn.id, chosen.botId), `${conn.label} answers as ${localBots.find((b) => b.id === chosen.botId)?.name ?? "that bot"}.`);
                        }
                      }}
                    >
                      {conn.kind === "imessage" && (connRemoteHosts.length > 0 || Boolean(conn.botHostId)) ? (
                        <>
                          <optgroup label={conn.hostName || "This computer"}>
                            {localBots.map((b) => (
                              <option key={b.id} value={encodeBotChoice(b.id)}>
                                {b.name}
                              </option>
                            ))}
                          </optgroup>
                          {conn.botHostId && !hasRemoteSelected && (
                            <optgroup label={`${conn.botHostName || conn.botHostId} (assigned)`}>
                              <option value={currentVal}>{conn.botName || conn.botId}</option>
                            </optgroup>
                          )}
                          {connRemoteHosts.map((host) => (
                            <optgroup
                              key={host.hostId}
                              label={`${host.hostName}${host.online ? "" : " (offline)"}`}
                            >
                              {host.bots.length > 0 ? (
                                host.bots.map((b) => (
                                  <option key={`${host.hostId}:${b.id}`} value={encodeBotChoice(b.id, host.hostId)}>
                                    {b.name}
                                  </option>
                                ))
                              ) : (
                                <option value="" disabled>
                                  {host.online ? "No bots on this computer" : "Offline"}
                                </option>
                              )}
                            </optgroup>
                          ))}
                        </>
                      ) : (
                        localBots.map((b) => (
                          <option key={b.id} value={encodeBotChoice(b.id)}>
                            {b.name}
                          </option>
                        ))
                      )}
                    </select>
                  );
                }}
              </Row>

              <Row label="Direct messages" help={DIRECT[conn.policy.dm]?.about}>
                {(id, describedBy) => (
                  <select
                    id={id}
                    aria-describedby={describedBy}
                    className="set-select"
                    value={conn.policy.dm}
                    disabled={busy}
                    onChange={(e) =>
                      void runAction(
                        () => api.channelSetPolicy(conn.id, { dm: e.target.value as ChannelDmPolicy }),
                        "Updated who can write directly.",
                      )
                    }
                  >
                    {Object.entries(DIRECT).map(([value, choice]) => (
                      <option key={value} value={value}>{choice.name}</option>
                    ))}
                  </select>
                )}
              </Row>

              <ValueRow
                label="Who can DM"
                value={
                  conn.policy.dm === "off" ? "No one"
                  : conn.policy.dm === "open" ? "Anyone"
                  : conn.policy.allowlist.length ? allowlistPeople(conn.policy.allowlist).map((person) => person.name).join(", ") : "No one yet"
                }
              />

              {ownAccounts && <ChannelOwnAccount
                key={conn.id}
                conn={conn}
                busy={busy}
                save={(ownerAccounts, done) => void runAction(() => api.channelSetPolicy(conn.id, { ownerAccounts }), done)}
                confirmRemove={async (account) =>
                  Boolean(
                    await dialogs.ask({
                      title: `Remove ${account}?`,
                      body: "Messages from this account are treated like anyone's again.",
                      confirm: "Remove",
                      danger: true,
                    }),
                  )
                }
              />}

              <Row
                label="Tool profile"
                help={
                  conn.policy.toolProfile === "standard"
                    ? "People on this channel can reach more tools. Approvals still go to your desktop or phone."
                    : "No shell, file writes, browser, outgoing mail or messages, purchases, vault, or edits to flows, tasks and plugins."
                }
              >
                {(id, describedBy) => (
                  <select
                    id={id}
                    aria-describedby={describedBy}
                    className="set-select"
                    value={conn.policy.toolProfile}
                    disabled={busy}
                    onChange={(e) => {
                      const next = e.target.value as ChannelToolProfile;
                      void runAction(
                        () => api.channelSetPolicy(conn.id, { toolProfile: next }),
                        next === "standard"
                          ? "This channel now uses Standard tools."
                          : "This channel is back to Restricted tools.",
                      );
                    }}
                  >
                    <option value="restricted">Restricted</option>
                    <option value="standard">Standard</option>
                  </select>
                )}
              </Row>
              {webhookOut && webhookRow}
              {groupsOut && groupRows}
            </Group>
            <More>
              <Group>
                {!groupsOut && groupRows}
                {!webhookOut && webhookRow}

                <SwitchRow
                  label="Phone alerts"
                  help="Notify your phone when a reply on this channel finishes."
                  checked={Boolean(conn.policy.notifyPhone)}
                  disabled={busy}
                  onChange={(checked) =>
                    void runAction(
                      () => api.channelSetPolicy(conn.id, { notifyPhone: checked }),
                      checked
                        ? `Phone alerts are on for ${conn.label}.`
                        : `Phone alerts are off for ${conn.label}.`,
                    )
                  }
                />

                <SwitchRow
                  label="Interim messages"
                  help="Short progress lines while the bot works. Off: only the final reply."
                  checked={conn.policy.interimMessages === true}
                  disabled={busy}
                  onChange={(checked) =>
                    void runAction(
                      () => api.channelSetPolicy(conn.id, { interimMessages: checked }),
                      checked
                        ? `${conn.label} sends interim messages as they happen.`
                        : `${conn.label} sends only the final reply.`,
                    )
                  }
                />

                <Row label="Daily limit" help="Turns a day. At the limit, replies pause until tomorrow and you get a notice.">
                  {(id, describedBy) => (
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        id={id}
                        aria-describedby={describedBy}
                        type="number"
                        min={1}
                        max={10000}
                        className="set-input"
                        value={capText}
                        onChange={(e) => setCapDrafts((prev) => ({ ...prev, [conn.id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="set-button"
                        disabled={busy}
                        onClick={() => {
                          const dailyTurnCap = Math.max(1, Number(capText) || 100);
                          void runAction(
                            () =>
                              api.channelSetPolicy(conn.id, {
                                limits: { ...conn.policy.limits, dailyTurnCap },
                              }),
                            `Daily limit set to ${dailyTurnCap}.`,
                          );
                        }}
                      >
                        Save
                      </button>
                    </div>
                  )}
                </Row>
              </Group>
            </More>
            <Group>
              <div className="set-row">
                <button
                  type="button"
                  className="set-button danger"
                  disabled={busy}
                  onClick={async () => {
                    const ok = await dialogs.ask({
                      title: `Remove ${conn.label}?`,
                      body: "This disconnects the channel and deletes its tokens from the vault.",
                      confirm: "Remove channel",
                      danger: true,
                    });
                    if (ok) void runAction(() => api.channelRemove(conn.id), `Removed ${conn.label}.`).then(backToIndex);
                  }}
                >
                  Remove channel…
                </button>
              </div>
            </Group>
            </NavPage>
          );
        })}

      {view === AUDIT && (
      <NavPage back="Channels" title="Activity" onBack={backToIndex}>
      <Group
        footer="Who wrote, where, and what the bot decided. Message text is never stored."
        actions={
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            {connections.length > 1 && (
              <select className="set-select" aria-label="Show activity for" value={auditConn} onChange={(e) => setAuditConn(e.target.value)}>
                <option value="">All channels</option>
                {connections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            )}
            <button type="button" className="int-icon" aria-label="Refresh" title="Refresh" disabled={busy} onClick={() => void refresh()}>
              <RefreshCw size={14} aria-hidden="true" />
            </button>
          </div>
        }
      >
        {audit.length === 0 ? (
          <EmptyRow>Nothing yet</EmptyRow>
        ) : (
          audit.slice(0, 25).map((entry, idx) => (
            <ValueRow
              key={`${entry.time}-${idx}`}
              label={`${entry.decision}${entry.reason ? ` (${entry.reason})` : ""} · ${CHANNEL_GUIDES[entry.kind as keyof typeof CHANNEL_GUIDES]?.name ?? entry.kind}`}
              help={[entry.senderId, entry.conversationId, new Date(entry.time).toLocaleString()].filter(Boolean).join(" · ")}
              value={connections.find((c) => c.id === entry.connectionId)?.label ?? entry.connectionId.slice(0, 12)}
            />
          ))
        )}
      </Group>
      </NavPage>
      )}
      {dialogs.node}
    </div>
  );
}
