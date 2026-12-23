import { useEffect, useRef, useState } from "react";
import { LoaderCircle, RefreshCw } from "lucide-react";
import type { HarnessStatus, ProviderStatus } from "./types";
import { useAsk } from "./Pages";
import { useUnfold } from "./SettingsRows";
import { ProviderInstall } from "./ProviderSetup";
import { UpdateHost } from "./UpdateHost";
import { plainError } from "./providers";
import {
  ACCESS_LABEL,
  CLI_STATE_LABEL,
  accessConfirmation,
  accessLine,
  alternatives,
  candidateLine,
  offersInstall,
  typedCommandPath,
  type ProviderCliAccess,
  type ProviderCliRequest,
  type ProviderCliScan,
} from "./shared/providerCli";

const api = window.botkins;

/**
 * The command scan of one provider or harness on the Settings computer ("provider-cli-setup-v1").
 * `scan` is undefined until the first answer and null when the provider has no separate command
 * or the computer is older. Mount it under the Settings tree that is keyed by the computer
 * (Settings.tsx HostSettings): a new computer unmounts it, and nothing pending is sent after that.
 */
export function useProviderCli(id: string, supported: boolean, hostId: string) {
  const available = supported && typeof api.providerCliSetup === "function";
  const [scan, setScan] = useState<ProviderCliScan | null>();
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState<ProviderCliRequest["action"] | "">("");
  const alive = useRef(true);
  // Only the newest answer is shown: an older scan that lands late is dropped.
  const latest = useRef(0);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** Sends one request and shows its answer. A failed change shows why and scans again. */
  async function send(request: ProviderCliRequest): Promise<boolean> {
    if (!available || !alive.current) return false;
    const turn = ++latest.current;
    setBusy(request.action);
    setProblem("");
    try {
      const next = await api.providerCliSetup(id, request, hostId);
      if (alive.current && turn === latest.current) setScan(next);
      return alive.current && turn === latest.current;
    } catch (e) {
      if (!alive.current || turn !== latest.current) return false;
      setProblem(plainError(e) || "Couldn't check the command. Try again.");
      if (request.action !== "scan") {
        try {
          const fresh = await api.providerCliSetup(id, { action: "scan" }, hostId);
          if (alive.current && turn === latest.current) setScan(fresh);
        } catch {
          // The problem above is still shown, with Check again.
        }
      }
      return false;
    } finally {
      if (alive.current && turn === latest.current) setBusy("");
    }
  }
  const rescan = () => send({ action: "scan" });
  useEffect(() => {
    if (available) void rescan();
  }, [id, available, hostId]);
  return { available, scan: available ? scan : null, problem, busy, send, rescan, alive };
}
type ProviderCli = ReturnType<typeof useProviderCli>;

/**
 * A provider's or harness's tool: scanned first, Install offered only when the command is missing,
 * then the selected copy, the others found, a typed path and outside access. An older computer keeps
 * the provider's own install status.
 */
export function ProviderTool({
  provider,
  hostId,
  supported,
  available,
  windows,
  computer,
  olderHost,
  onChanged,
}: {
  provider: Pick<ProviderStatus | HarnessStatus, "id" | "name" | "installed" | "message" | "install"> & { starting?: boolean };
  hostId: string;
  /** The computer advertises "provider-cli-setup-v1". */
  supported: boolean;
  /** The computer can install from here ("provider-signin-v1"). */
  available: boolean;
  windows: boolean;
  /** The Settings computer's name, for confirmations. */
  computer: string;
  /** A remote computer without "provider-cli-setup-v1": Update instead of the command's choices. */
  olderHost?: { name: string; id: string };
  /** Reads the provider's or harness's status again after a change. */
  onChanged: () => Promise<unknown>;
}) {
  const cli = useProviderCli(provider.id, supported, hostId);
  const missing = !cli.busy && !cli.problem && offersInstall(cli.scan, provider.installed);
  // A copy that is gone or can't run needs a choice, even while the provider still answers another way.
  useUnfold(cli.problem || cli.scan?.state === "broken" || cli.scan?.state === "incompatible");
  useEffect(() => {
    if (cli.scan && (cli.scan.state === "ready") !== provider.installed) void onChanged();
  }, [cli.scan]);
  return (
    <>
      <ProviderInstall
        provider={{ ...provider, installed: !missing }}
        hostId={hostId}
        available={available}
        windows={windows}
        onInstalled={() => Promise.all([cli.rescan(), onChanged()])}
        onFailed={() => void cli.rescan()}
      />
      {missing && supported && provider.install?.url && (
        <button type="button" className="set-link" onClick={() => void api.openLink(provider.install!.url)}>Install guide</button>
      )}
      {olderHost ? (
        <UpdateHost name={olderHost.name} hostId={olderHost.id} what={"choose which copy of " + provider.name + " it uses from here"} />
      ) : (
        <ProviderCommand cli={cli} computer={computer} onChanged={onChanged} />
      )}
    </>
  );
}

/** The selected copy of the command, the alternatives, a typed path, Check again, and outside access. */
export function ProviderCommand({ cli, computer, onChanged }: { cli: ProviderCli; computer: string; onChanged: () => Promise<unknown> }) {
  const dialogs = useAsk();
  const [typed, setTyped] = useState("");
  const [typedProblem, setTypedProblem] = useState("");
  const { scan, busy, problem } = cli;
  if (!cli.available || scan === null) return null;
  const working = !!busy;
  const checkAgain = (
    <button type="button" className="set-button provider-refresh-btn" disabled={working} onClick={() => void cli.rescan()}>
      {busy === "scan" ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
      {busy === "scan" ? "Checking…" : "Check again"}
    </button>
  );
  if (!scan)
    return (
      <div className="set-row stacked provider-cli">
        {problem ? (
          <small role="alert" className="error-text">
            {problem}
          </small>
        ) : (
          <small className="provider-quiet" role="status">
            <LoaderCircle size={13} className="spin" aria-hidden="true" /> Looking for the command on {computer === "This computer" ? "this computer" : computer}…
          </small>
        )}
        {problem && <div className="provider-cli-actions">{checkAgain}</div>}
      </div>
    );

  async function select(path: string | null) {
    if (await cli.send({ action: "select", path })) {
      setTyped("");
      await onChanged();
    }
  }
  async function toggle(access: ProviderCliAccess) {
    if (!scan) return;
    const words = accessConfirmation(scan, access, computer);
    const ok = await dialogs.ask({ ...words, danger: access.enabled });
    // A new Settings computer unmounts this view; its choice is never sent to another one.
    if (!ok || !cli.alive.current) return;
    if (await cli.send({ action: access.enabled ? "disable" : "enable", scope: access.scope, revision: access.revision, confirmed: true })) await onChanged();
  }
  const others = alternatives(scan);
  const { selected } = scan;
  return (
    <div className="set-row stacked provider-cli" data-provider-cli={scan.command}>
      <div className="set-label">
        <span className="set-name">
          Command <code className="provider-cli-path">{scan.command}</code>
        </span>
        <small>
          {[CLI_STATE_LABEL[scan.state] ?? scan.state, selected && (scan.explicit ? "Path you chose" : "Found automatically")].filter(Boolean).join(" · ")}
        </small>
      </div>
      {selected && (
        <div className="provider-cli-copy">
          <code className="provider-cli-path" aria-label="Selected path">
            {selected.path}
          </code>
          {candidateLine(selected) && <small>{candidateLine(selected)}</small>}
        </div>
      )}
      {others.length > 0 && (
        <ul className="provider-cli-list" aria-label="Other copies found">
          {others.map((candidate) => (
            <li key={candidate.path} className="provider-cli-copy">
              <code className="provider-cli-path">{candidate.path}</code>
              {candidateLine(candidate) && <small>{candidateLine(candidate)}</small>}
              <button
                type="button"
                className="set-button"
                aria-label={"Use " + candidate.path}
                disabled={working || candidate.state !== "ready"}
                onClick={() => void select(candidate.path)}
              >
                Use this copy
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="provider-cli-path-form"
        onSubmit={(event) => {
          event.preventDefault();
          const checked = typedCommandPath(typed);
          if ("problem" in checked) return setTypedProblem(checked.problem);
          setTypedProblem("");
          void select(checked.path);
        }}
      >
        <label>
          Use another path
          <input
            type="text"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            placeholder={"/usr/local/bin/" + scan.command}
            autoComplete="off"
            spellCheck={false}
            disabled={working}
            aria-invalid={!!typedProblem}
          />
        </label>
        <button type="submit" className="set-button" disabled={working || !typed.trim()}>
          Use path
        </button>
      </form>
      {typedProblem && (
        <small role="alert" className="error-text">
          {typedProblem}
        </small>
      )}
      <div className="provider-cli-actions">
        {scan.explicit && (
          <button type="button" className="set-button" disabled={working} onClick={() => void select(null)}>
            Find automatically
          </button>
        )}
        {checkAgain}
      </div>
      {scan.access.length > 0 && (
        <div className="provider-cli-access" role="group" aria-label="Use outside Botkins">
          <span className="set-name">Use outside Botkins</span>
          {scan.access.map((access) => (
            <div key={access.scope} className="provider-cli-scope">
              <div className="set-label">
                <span>{ACCESS_LABEL[access.scope]}</span>
                <small>{accessLine(access)}</small>
              </div>
              <button
                type="button"
                className="set-button"
                aria-label={(access.enabled ? "Turn off " : "Turn on ") + scan.command + " for " + ACCESS_LABEL[access.scope].toLowerCase()}
                disabled={working || !access.available}
                onClick={() => void toggle(access)}
              >
                {access.enabled ? "Turn off" : "Turn on"}
              </button>
            </div>
          ))}
        </div>
      )}
      {problem && (
        <small role="alert" className="error-text">
          {problem}
        </small>
      )}
      {dialogs.node}
    </div>
  );
}
