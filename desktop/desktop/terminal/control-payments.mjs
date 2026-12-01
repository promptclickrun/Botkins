// Link Agent Wallet / payments control-socket API (desktop/terminal/control.mjs adds them).
// Tokens stay sealed inside Vault on the host and never cross the control socket.
import { ControlError } from "./socket.mjs";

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

export function paymentsApi({ handlers }) {
  return {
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
