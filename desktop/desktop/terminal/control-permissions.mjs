// Unified Permissions screen control calls: per-routine and per-Space connector scopes,
// standing per-recipient grants (revoke + audit), and active in-memory OTP handles (metadata + revoke).
// Never logs or returns secret values or OTP digits.
import { ControlError } from "./socket.mjs";

const text = (value, max, what) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new ControlError("Give " + what + ".", "USAGE");
  }
  return value.trim();
};
const agreedBy = (options) => options?.agreed === true;
const needsYes = (what, command) =>
  new ControlError(what + " needs confirmation (`agreed: true`, or `--yes` with `" + command + "`).", "NEEDS_YES");

export function permissionsApi({ handlers }) {
  return {
    "permissions.overview"() {
      return handlers.permissionsOverview();
    },
    "permissions.routines"([id]) {
      const ref = id !== undefined && id !== null && String(id).trim() ? text(id, 160, "a routine id") : null;
      return handlers.routineToolScopes(ref);
    },
    "permissions.routine.set"([id, target, level]) {
      const routineId = text(id, 160, "a routine id");
      const conn = text(target, 100, "a connector or tool family");
      const scope = text(level, 20, "a scope level (inherit, off, read, write)").toLowerCase();
      return handlers.setRoutineToolScope(routineId, conn, scope);
    },
    "permissions.spaces"([id]) {
      const ref = id !== undefined && id !== null && String(id).trim() ? text(id, 160, "a Space id") : null;
      return handlers.spaceToolScopes(ref);
    },
    "permissions.space.set"([id, target, level]) {
      const spaceId = text(id, 160, "a Space id");
      const conn = text(target, 100, "a connector or tool family");
      const scope = text(level, 20, "a scope level (inherit, off, read, write)").toLowerCase();
      return handlers.setSpaceToolScope(spaceId, conn, scope);
    },
    "permissions.recipients.list"([filter = {}]) {
      return handlers.recipientGrants(filter && typeof filter === "object" ? filter : {});
    },
    async "permissions.recipients.revoke"([id, options]) {
      const grantId = text(id, 120, "a recipient grant id");
      if (!agreedBy(options)) throw needsYes("Revoking standing recipient approval " + grantId, "botkins permissions recipient-revoke");
      const ok = await handlers.revokeRecipientGrant(grantId);
      if (!ok) throw new ControlError("No standing recipient grant with id " + grantId + ". See `botkins permissions recipients`.", "NOT_FOUND");
      return { revoked: grantId };
    },
    "permissions.recipients.audit"([filter = {}]) {
      return handlers.recipientAudit(filter && typeof filter === "object" ? filter : {});
    },
    "permissions.codes.list"() {
      return handlers.otpHandles();
    },
    async "permissions.codes.revoke"([id, options]) {
      const handleId = text(id, 120, "a verification code handle id");
      if (!agreedBy(options)) throw needsYes("Discarding verification code handle " + handleId, "botkins permissions code-revoke");
      const ok = await handlers.revokeOtpHandle(handleId);
      if (!ok) throw new ControlError("No active verification code handle with id " + handleId + ". See `botkins permissions codes`.", "NOT_FOUND");
      return { revoked: handleId };
    },
  };
}
