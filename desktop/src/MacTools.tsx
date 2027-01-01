import { Fragment, useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import type { MacToolLevel, MacToolsStatus, State } from "./types";
import { Group, More, SwitchRow, errorText } from "./SettingsRows";
import { Choices } from "./Preferences";
import { useAsk } from "./Pages";
import { connectionTrust, sourceTrust, TRUST_OPTIONS, trustSummary } from "./shared/sourceTrust";

const api = window.botkins;

const LEVELS: { id: MacToolLevel; name: string }[] = [
  { id: "off", name: "Off" },
  { id: "read", name: "Read only" },
  { id: "interact", name: "Read and interact" },
];

const TOOLS = [
  { id: "mail", name: "Mail", reads: "search and read email", actions: "send email or mark it read or unread", updates: "Updates for new or changed mail are unavailable." },
  { id: "imessage", name: "Messages", reads: "search and read conversations", actions: "send messages and make supported changes", updates: "New-message alerts are unavailable." },
] as const;
type App = (typeof TOOLS)[number];

function help(tool: App, level: MacToolLevel) {
  if (level === "off") return "This app is off for local bots. " + tool.updates;
  const action = level === "interact" ? " They can also " + tool.actions + " with your approval." : "";
  return "In chat, permitted bots can " + tool.reads + "." + action + " What they read goes to the chat’s model.";
}

/** One permission macOS gives: allowed, or a Grant button that asks for it. Drawn like the rows of Settings › Phone. */
function Permission({ name, help, granted, busy, grant }: { name: string; help: string; granted: boolean; busy: boolean; grant: () => void }) {
  return (
    <div className="set-row int-item compact phone-permission">
      <div className="set-label">
        <span className="set-name">{name}</span>
        <small>{help}</small>
      </div>
      <div className="set-control">
        {granted ? (
          <span className="phone-allowed" role="status" aria-label={name + " is allowed"}>
            <Check size={14} aria-hidden="true" />
            Allowed
          </span>
        ) : (
          <button type="button" className="set-button" aria-label={"Grant " + name} disabled={busy} onClick={grant}>
            Grant
          </button>
        )}
      </div>
    </div>
  );
}

/** These switches control apps on the Mac running the workspace. Enrollment has separate grants. */
export default function MacTools({ state, background = false }: { state: State; background?: boolean }) {
  if (!state.macTools?.available || state.remote?.using || (state.team && "me" in state.team)) return null;
  return <LocalApps state={state} background={background} />;
}

function LocalApps({ state, background }: { state: State; background: boolean }) {
  const levels = state.settings.macTools ?? { imessage: "off", mail: "off" };
  const [status, setStatus] = useState<MacToolsStatus>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const dialogs = useAsk();
  const sequence = useRef(0);
  const checking = useRef(false);
  const readable = TOOLS.filter(tool => levels[tool.id] !== "off");
  // A permission check can contact a running native app. Only check after a local
  // choice, and refresh on return from System Settings without a background timer.
  async function run(fn: () => Promise<MacToolsStatus>) {
    const id = ++sequence.current;
    checking.current = true;
    setError("");
    setBusy(true);
    try {
      const next = await fn();
      if (id === sequence.current) setStatus(next);
    } catch (e) {
      if (id === sequence.current) { setStatus(undefined); setError(errorText(e)); }
    } finally {
      if (id === sequence.current) { checking.current = false; setBusy(false); }
    }
  }
  useEffect(() => {
    if (!status || !readable.length) return;
    const refresh = () => {
      if (!checking.current && document.visibilityState === "visible") void run(() => api.macToolsStatus());
    };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [status, readable.length]);

  async function change(tool: App, level: MacToolLevel) {
    const before = levels[tool.id];
    if (busy || before === level) return;
    const removing = level === "off" || before === "interact";
    const body = level === "off"
      ? "This stops access through this Mac tool, including background reads. Other connections and system permissions stay unchanged."
      : help(tool, level) + (before === "off" ? " macOS may ask for permission." : "");
    if (!await dialogs.ask({
      title: level === "off" ? "Turn off " + tool.name + "?" : "Change " + tool.name + " access on this Mac?",
      body, confirm: level === "off" ? "Turn off" : level === "read" ? "Allow read only" : "Allow interaction", danger: removing,
    })) return;
    await run(() => api.setMacTool(tool.id, level));
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Couldn't copy. Select the command and copy it.");
    }
  }
  const perms = status?.permissions ?? {};
  const trust = state.settings.sourceRecordTypes?.mac;
  async function setBgSync(tool: App, allow: boolean) {
    const label = tool.name + " background reads";
    const work = tool.id === "mail" ? "flows, upkeep and enabled Mail imports" : "flows and upkeep";
    if (busy || !await dialogs.ask({
      title: (allow ? "Allow " : "Stop ") + label + "?",
      body: allow ? "Permitted bots can " + tool.reads + " outside chats, including during " + work + ". Results may go to the model. This does not subscribe to new items."
        : "Stop unattended reads through this Mac tool. Access in chats stays unchanged.",
      confirm: allow ? "Allow background reads" : "Stop background reads", danger: !allow,
    })) return;
    checking.current = true;
    setError("");
    setBusy(true);
    try {
      await api.setBackgroundSync("mac", tool.id, allow ? "allow" : "deny");
    } catch (e) {
      setError(errorText(e));
    } finally {
      checking.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      <Group title="On this Mac" footer="These permissions apply to local tools. Enrolling this Mac with another host shares neither app.">
        {TOOLS.map((tool) => (
          <Fragment key={tool.id}>
            <div className="set-row">
              <div className="set-label">
                <span className="set-name">{tool.name}</span>
                <small>{help(tool, levels[tool.id])}</small>
              </div>
              <div className="set-control" inert={busy}>
                <Choices label={tool.name} value={levels[tool.id]} options={LEVELS} onChange={(level) => void change(tool, level)} />
              </div>
            </div>
            {levels[tool.id] !== "off" && (
              <SwitchRow label={tool.name + " background reads"} disabled={busy}
                help={"Allow reads during flows and upkeep. " + tool.updates}
                checked={state.settings.backgroundSync?.mac?.[tool.id] === "allow"}
                onChange={on => void setBgSync(tool, on)} />
            )}
          </Fragment>
        ))}
        {readable.length > 0 && <div className="set-row">
          <div className="set-label"><span className="set-name">macOS permissions</span><small>Checking can prompt for Automation access to an open app.</small></div>
          <button type="button" className="set-button" disabled={busy} onClick={() => void run(() => api.macToolsStatus())}>Check permissions</button>
        </div>}
        {levels.imessage !== "off" && status && !status.imsg.found && (
          <div className="set-row stacked" role="status">
            <div className="set-label">
              <span className="set-name">iMessage needs imsg</span>
              <small>Not installed. Install it in Terminal, then come back.</small>
            </div>
            <div className="set-control">
              <code className="int-mono">{status.imsg.install.command}</code>
              <button type="button" className="set-button" aria-label="Copy the install command" onClick={() => void copy(status.imsg.install.command)}>
                <Copy size={14} aria-hidden="true" />
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          </div>
        )}
        {levels.imessage !== "off" && perms.fullDisk !== undefined && (
          <Permission
            name="Full Disk Access"
            help={perms.fullDisk ? "macOS allows access. Messages also needs the imsg helper." : "Lets bots read your messages. Switch Botkins on in System Settings. macOS may ask to reopen Botkins."}
            granted={perms.fullDisk}
            busy={busy}
            grant={() => void run(() => api.grantMacTool("fullDisk"))}
          />
        )}
        {levels.imessage === "interact" && perms.messagesAutomation !== undefined && (
          <Permission
            name="Messages automation"
            help={perms.messagesAutomation ? "macOS allows Automation. Your approval settings still apply." : "Lets bots send messages. Allow Botkins to control Messages in System Settings."}
            granted={perms.messagesAutomation}
            busy={busy}
            grant={() => void run(() => api.grantMacTool("messagesAutomation"))}
          />
        )}
        {levels.mail !== "off" && perms.mailAutomation !== undefined && (
          <Permission
            name="Mail automation"
            help={perms.mailAutomation ? "macOS allows Automation. Your selected access level still applies." : "Allow Botkins to control Mail in System Settings. The tool stays within your selected level."}
            granted={perms.mailAutomation}
            busy={busy}
            grant={() => void run(() => api.grantMacTool("mailAutomation"))}
          />
        )}
        {error && (
          <p className="set-status error-text" role="alert">
            {error}
          </p>
        )}
      </Group>
      {dialogs.node}
      {background && trust && readable.length > 0 && (
        <More>
          <Group>
            {readable.map((tool) => (
              <div className="set-row" key={tool.id}>
                <div className="set-label">
                  <span className="set-name">How bots treat {tool.name}</span>
                  <small>{trustSummary(trust[tool.id])}</small>
                </div>
                <div className="set-control">
                  <Choices label={"How bots treat " + tool.name} value={sourceTrust(trust[tool.id]).mode}
                    options={TRUST_OPTIONS.filter(o => o.value !== "guide").map(({ value, label }) => ({ id: value, name: label }))}
                    onChange={(mode) => void api.setSourceRecordTypes("mac", tool.id, connectionTrust(mode)).catch((e) => setError(errorText(e)))} />
                </div>
              </div>
            ))}
          </Group>
        </More>
      )}
    </>
  );
}
