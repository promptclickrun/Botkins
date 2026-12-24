// Settings › Node host: turn this computer on as a node host, convert an existing full host
// safely with the conversion wizard, manage exec policy, allowlist, whole-computer scope,
// shared project folders, pause/kill switch, saved grants, audit log, or undo a conversion.
import { useEffect, useState } from "react";
import type { NodeHostExecPolicy, NodeHostState, State } from "./types";
import { EmptyRow, Group, More, Row, SwitchRow, ValueRow, errorText } from "./SettingsRows";
import { useAsk } from "./Pages";
import { plural } from "./wikiModel";
import ConvertToNodeWizard from "./ConvertToNodeWizard";

const api = window.botkins;

const EXEC_MODES: Array<{ value: NodeHostExecPolicy["mode"]; label: string; help: string }> = [
  { value: "deny", label: "Deny", help: "Refuse every command from another computer." },
  { value: "allowlist", label: "Allowlist", help: "Run allowlisted commands. Refuse everything else." },
  { value: "ask", label: "Ask (default)", help: "Ask before any command that isn't allowlisted or granted." },
  { value: "full", label: "Full", help: "Run any remote shell command without asking." },
];

function formatTime(ms?: number) {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

export default function NodeHostSettings({ state, fail }: { state: State; fail: (e: unknown) => void }) {
  // Another computer in use sends no node host in its state: its owner's window reads it, and each change answers it ("node-remote-v1").
  const remote = !!state.remote?.using;
  const [remoteNode, setRemoteNode] = useState<NodeHostState>();
  useEffect(() => {
    if (!remote) return;
    let live = true;
    void api.nodeStatus().then((next) => live && setRemoteNode(next), (e) => live && fail(errorText(e)));
    return () => {
      live = false;
    };
  }, [remote, state.remote?.using?.id]);
  const node = remote ? remoteNode : state.nodeHost;
  const [name, setName] = useState(node?.name ?? "");
  const [pattern, setPattern] = useState("");
  const [botScope, setBotScope] = useState("*");
  const [busy, setBusy] = useState(false);
  const dialogs = useAsk();
  const [wizardOpen, setWizardOpen] = useState(false);
  const hasLocalData = node?.hasLocalData ?? (state.bots.length > 0 || state.chats.length > 0);
  const activeSnapshot = node?.conversion?.snapshot ?? null;
  const interruptedJob =
    node?.conversion?.activeJob &&
    (node.conversion.activeJob.status === "paused" || node.conversion.activeJob.status === "failed")
      ? node.conversion.activeJob
      : null;

  useEffect(() => {
    setName(node?.name ?? "");
  }, [node?.name]);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      const next = await fn();
      if (remote) setRemoteNode(next && typeof next === "object" && "enabled" in next ? (next as NodeHostState) : await api.nodeStatus());
    } catch (e) {
      fail(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  /** Asks first, in the app's own dialog, then does it. */
  const confirmed = async (question: { title: string; body: string; confirm: string }, fn: () => Promise<unknown>) => {
    if (await dialogs.ask({ ...question, danger: true })) await run(fn);
  };

  if (wizardOpen) {
    return <ConvertToNodeWizard onClose={() => setWizardOpen(false)} fail={fail} />;
  }

  if (!node?.enabled) {
    return (
      <>
        {interruptedJob && (
          <Group>
            <ValueRow
              label="Interrupted conversion"
              value={
                <>
                  {interruptedJob.status === "paused" ? "Paused safely" : "Stopped"}
                  <button type="button" className="set-button primary" disabled={busy} onClick={() => setWizardOpen(true)}>
                    Resume conversion
                  </button>
                </>
              }
              help={interruptedJob.error ?? "Resume to continue without duplicating moved bots."}
            />
          </Group>
        )}
        <Group
          footer="Lets your other computers run files, commands and screen actions here, with your approval."
          actions={
            <button
              type="button"
              className={interruptedJob ? "set-button" : "set-button primary"}
              disabled={busy}
              onClick={() => void run(() => api.nodeSetup({ name: name.trim() || undefined }))}
            >
              {busy ? "Setting up…" : "Set up"}
            </button>
          }
        >
          <Row label="Node name" help="Shown on your other computers.">
            {(id, describedBy) => (
              <input
                id={id}
                aria-describedby={describedBy}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Build Mac or Home Server"
                disabled={busy}
              />
            )}
          </Row>
        </Group>
        {hasLocalData && !interruptedJob && (
          <Group>
            <ValueRow
              label="Local workspace"
              value={
                <>
                  {plural(state.bots.length, "bot")} · {plural(state.chats.length, "chat")}
                  <button type="button" className="set-button" disabled={busy} onClick={() => setWizardOpen(true)}>
                    Convert…
                  </button>
                </>
              }
              help="Move, keep or delete each bot first. A backup is saved."
            />
          </Group>
        )}
      </>
    );
  }

  const last = node.lastCompleted;
  const lastAt = last?.finishedAt ?? last?.at;
  const lastText = last
    ? `${last.sourceBotName} on ${last.sourceHostName} · ${last.operation} (${last.resourceName}) · ${last.status}`
    : "None yet";
  const execMode = node.execPolicy?.mode ?? "ask";
  const allowlist = node.execPolicy?.allowlist ?? [];
  const auditLog = node.auditLog ?? [];
  const execHelp = EXEC_MODES.find((m) => m.value === execMode)?.help;
  // Failures are never folded away: a failed request opens More.
  const failed = last?.status === "failed" || auditLog.slice(0, 25).some((entry) => entry.status === "failed");
  // Ask and Allowlist read the rules. Deny and Full don't, so there rules are only listed.
  const usesRules = execMode === "ask" || execMode === "allowlist";

  return (
    <>
      <Group>
        <ValueRow
          label="Status"
          value={
            <>
              {node.paused ? "Paused" : "Ready"}
              <button type="button" className={"set-button" + (node.paused ? " primary" : "")} disabled={busy} onClick={() => void run(() => api.nodePause(!node.paused))}>
                {node.paused ? "Resume" : "Pause"}
              </button>
            </>
          }
          help={node.paused ? "Requests are refused and running jobs stopped." : "Pause stops new requests and running jobs at once."}
        />
        <Row label="Node name" help="Shown on your other computers.">
          {(id, describedBy) => (
            <span className="set-buttons">
              <input
                id={id}
                aria-describedby={describedBy}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={busy}
              />
              {name.trim() !== node.name && (
                <button type="button" className="set-button" disabled={busy || !name.trim()} onClick={() => void run(() => api.nodeRename(name.trim()))}>
                  Save
                </button>
              )}
            </span>
          )}
        </Row>
      </Group>

      <Group title="What your other computers may do">
        <Row label="Commands" help={execHelp}>
          {(id, describedBy) => (
            <select
              id={id}
              aria-describedby={describedBy}
              value={execMode}
              disabled={busy}
              onChange={(e) =>
                void run(() => api.nodeSetExecMode(e.target.value as NodeHostExecPolicy["mode"]))
              }
            >
              {EXEC_MODES.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          )}
        </Row>
        {allowlist.map((rule) => (
          <div className="set-row" key={rule.id}>
            <div className="set-label">
              <span>{rule.pattern}</span>
              <small>{!rule.botId || rule.botId === "*" ? "Any bot" : "Bot " + rule.botId}</small>
            </div>
            <div className="set-control">
              <button
                type="button"
                className="set-button"
                aria-label={"Remove " + rule.pattern}
                disabled={busy}
                onClick={() => void confirmed({ title: "Remove " + rule.pattern + "?", body: execMode === "allowlist" ? "Matching commands will be refused." : execMode === "ask" ? "Matching commands will ask again." : "Matching commands will no longer be on the allowlist.", confirm: "Remove" }, () => api.nodeRemoveAllowlistRule(rule.id))}
              >
                Remove
              </button>
            </div>
          </div>
        ))}
        {usesRules && (
          <Row label="Add allowlist rule" help="A command or path, such as git or /usr/bin/git, for one bot ID or * for any." stacked>
            {(id, describedBy) => (
              <span className="set-buttons" style={{ justifyContent: "flex-start" }}>
                <input
                  id={id}
                  aria-describedby={describedBy}
                  type="text"
                  value={pattern}
                  onChange={(e) => setPattern(e.target.value)}
                  placeholder="Command"
                  disabled={busy}
                />
                <input
                  type="text"
                  aria-label="Bot ID or * for any bot"
                  value={botScope}
                  onChange={(e) => setBotScope(e.target.value)}
                  placeholder="Bot ID or *"
                  disabled={busy}
                />
                <button
                  type="button"
                  className="set-button"
                  disabled={busy || !pattern.trim()}
                  onClick={() =>
                    void run(async () => {
                      await api.nodeAddAllowlistRule({
                        pattern: pattern.trim(),
                        botId: botScope.trim() || "*",
                      });
                      setPattern("");
                      setBotScope("*");
                    })
                  }
                >
                  Add
                </button>
              </span>
            )}
          </Row>
        )}
        <SwitchRow
          label="Whole computer file access"
          help="Approved bots may go outside shared folders. Each operation still asks."
          checked={!!node.wholeComputer}
          disabled={busy}
          onChange={(checked) => void run(() => api.nodeSetWholeComputer(checked))}
        />
        {node.availableProjects.length === 0 ? (
          <EmptyRow>No project folders to share. Add one in Work › Projects.</EmptyRow>
        ) : (
          node.availableProjects.map((project) => (
            <SwitchRow
              key={project.id}
              label={project.name}
              help={project.folder ?? project.path}
              checked={!!project.shared}
              disabled={busy}
              onChange={(checked) => void run(() => api.nodeShareProject(project.id, checked))}
            />
          ))
        )}
      </Group>

      {node.grants.length > 0 && (
        <Group
          title="Saved grants"
          actions={
            node.grants.length > 1 ? (
              <button
                type="button"
                className="set-button danger"
                disabled={busy}
                onClick={() => void confirmed({ title: "Revoke all grants?", body: "Every next request will ask again.", confirm: "Revoke all" }, () => api.nodeRevokeGrant(null))}
              >
                Revoke all
              </button>
            ) : undefined
          }
        >
          {node.grants.map((grant) => (
            <div className="set-row" key={grant.id}>
              <div className="set-label">
                <span>
                  {grant.sourceBotName} on {grant.sourceHostName} → {grant.resourceName}
                </span>
                <small>
                  {grant.operation} · {grant.until ? `Until ${formatTime(grant.until)}` : "Always allow"}
                </small>
              </div>
              <div className="set-control">
                <button
                  type="button"
                  className="set-button"
                  disabled={busy}
                  onClick={() => void confirmed({ title: "Revoke this grant?", body: "The next request will ask again.", confirm: "Revoke" }, () => api.nodeRevokeGrant(grant.id))}
                >
                  Revoke
                </button>
              </div>
            </div>
          ))}
        </Group>
      )}

      <More key={String(failed)} open={failed}>
        <Group title="Activity">
          <ValueRow
            label="Last completed request"
            value={lastText}
            help={last ? `${formatTime(lastAt)}${last.summary ? " · " + last.summary : ""}` : undefined}
          />
          {auditLog.slice(0, 25).map((entry) => (
            <div className="set-row" key={entry.id}>
              <div className="set-label">
                <span>
                  {entry.operation} · {entry.status}
                  {entry.exitCode !== undefined && entry.exitCode !== null ? ` (exit ${entry.exitCode})` : ""}
                </span>
                <small>
                  {entry.sourceBotName} on {entry.sourceHostName} · {entry.argsSummary || entry.resourceName} · {formatTime(entry.time)}
                  {entry.error ? ` · ${entry.error}` : ""}
                </small>
              </div>
            </div>
          ))}
        </Group>
        {activeSnapshot && (
          <Group
            title="Conversion backup"
            actions={
              <button
                type="button"
                className="set-button danger"
                disabled={busy}
                onClick={() => void confirmed({ title: "Undo the conversion?", body: "Bots, chats, flows, memory and panels return to this computer from the backup.", confirm: "Undo" }, () => api.nodeConvertUndo({ snapshotId: activeSnapshot.id }))}
              >
                Undo conversion
              </button>
            }
          >
            <ValueRow
              label="Backup location"
              value={activeSnapshot.path}
              help={`Taken ${formatTime(activeSnapshot.createdAt)} · ${plural(activeSnapshot.botCount, "bot")}, ${plural(activeSnapshot.chatCount, "chat")}`}
            />
          </Group>
        )}
        <Group>
          <ValueRow
            label="Stop being a node host"
            help="Clears saved grants too."
            value={
              <button
                type="button"
                className="set-button danger"
                disabled={busy}
                onClick={() => void confirmed({ title: "Disconnect this node host?", body: "Your other computers can no longer work here, and saved grants are cleared.", confirm: "Disconnect" }, () => api.nodeDisconnect())}
              >
                Disconnect
              </button>
            }
          />
        </Group>
      </More>
      {dialogs.node}
    </>
  );
}
