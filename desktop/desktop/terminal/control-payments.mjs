// Link Agent Wallet / payments control-socket API (desktop/terminal/control.mjs adds them).
// Link tokens stay in the vault. ACP setup accepts a new key on the local
// control socket; no call returns a saved key.
import { ControlError } from "./socket.mjs";
import { acpKey } from "../merchant-acp.mjs";

const idText = (value) => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 120) {
    throw new ControlError("Give a spend request ID.", "BAD_ARGUMENT");
  }
  return value.trim();
};

const policySetting = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new ControlError("Setting must be always, deferred, off, or default.", "BAD_ARGUMENT");
  }
  const clean = value.trim().toLowerCase();
  if (!["always", "deferred", "off", "default"].includes(clean)) {
    throw new ControlError("Setting must be always, deferred, off, or default.", "BAD_ARGUMENT");
  }
  return clean === "default" ? null : clean;
};

export function paymentsApi({ handlers, workspace }) {
  return {
    "payments.acpConnect": ([host, token]) => {
      const key = acpKey(host);
      if (!key || typeof token !== "string" || !/^[A-Za-z0-9._~+\/-]{1,4096}={0,2}$/.test(token)) throw new ControlError("Invalid ACP host or key.", "BAD_ARGUMENT");
      if (workspace.vault.has(key)) throw new ControlError("Disconnect this ACP store before replacing its key.", "BAD_ARGUMENT");
      workspace.vault.put(token, { label: `ACP ${host}`, owner: `acp:${host}`, kind: "acp" }, key);
      return { host, connected: true };
    },
    "payments.acpDisconnect": ([host]) => {
      const key = acpKey(host);
      if (!key || !workspace.vault.remove(key)) throw new ControlError("Could not disconnect this ACP store.", "BAD_ARGUMENT");
      workspace.merchant?.disconnectAcp(host);
      return { host, connected: false };
    },
    "payments.status": ([opts] = []) => handlers.linkWalletStatus({ refresh: opts?.refresh === true }),
    "payments.connectStart": () => handlers.linkWalletConnectStart(),
    "payments.connectPoll": ([id] = []) => handlers.linkWalletConnectPoll(typeof id === "string" ? id : undefined),
    "payments.connectCancel": () => handlers.linkWalletConnectCancel(),
    "payments.disconnect": () => handlers.linkWalletDisconnect(),
    "payments.list": ([opts] = []) => handlers.linkWalletList({ includeHistory: opts?.includeHistory !== false }),
    "payments.cancel": ([id] = []) => handlers.linkWalletCancel(idText(id)),
    "payments.audit": ([opts] = []) => handlers.linkWalletAudit({ limit: opts?.limit }),
    "payments.policy": () => handlers.hostToolPolicy("payments"),
    "payments.setPolicy": ([setting] = []) => handlers.setHostToolPolicy("payments", policySetting(setting)),
  };
}
