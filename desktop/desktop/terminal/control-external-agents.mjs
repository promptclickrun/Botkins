// Control-socket calls for Settings › Team › External agents (`botkins team external ...`).
// Never logs invitation codes, credential tokens or policy values; mutating revocations/deletes require `agreed: true`.
import { ControlError } from "./socket.mjs";

const text = (value, max, what) => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max || /[\r\n\0]/.test(value)) {
    throw new ControlError("Give " + what + ".", "USAGE");
  }
  return value.trim();
};
const agreedBy = (options) => options?.agreed === true;
const needsYes = (what, command) =>
  new ControlError(what + " needs confirmation (`agreed: true`, or `--yes` with `" + command + "`).", "NEEDS_YES");

function resolvePrincipalId(handlers, query) {
  const ref = text(query, 160, "an external agent name or id");
  const overview = handlers.externalAgentsOverview();
  const byId = overview.principals.find((p) => p.id === ref);
  if (byId) return byId.id;
  const lower = ref.toLowerCase();
  const exact = overview.principals.filter((p) => (p.profile?.name ?? "").toLowerCase() === lower);
  if (exact.length === 1) return exact[0].id;
  if (exact.length > 1) throw new ControlError("More than one external agent is named " + ref + ". Give its id.", "AMBIGUOUS");
  throw new ControlError("No external agent matches " + ref + ". See `botkins team external show`.", "NOT_FOUND");
}

function resolveRoleId(handlers, query) {
  const ref = text(query, 120, "a template or role name or id");
  const overview = handlers.externalAgentsOverview();
  const byId = overview.roles.find((r) => r.id === ref);
  if (byId) return byId.id;
  const lower = ref.toLowerCase();
  const exact = overview.roles.filter((r) => r.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0].id;
  throw new ControlError("No external agent template matches " + ref + ".", "NOT_FOUND");
}

export function externalAgentsApi({ handlers }) {
  return {
    "team.external.overview"() {
      return handlers.externalAgentsOverview();
    },
    "team.external.detail"([who]) {
      return handlers.externalAgentDetail(resolvePrincipalId(handlers, who));
    },
    "team.external.invite"([input = {}]) {
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new ControlError("Give invitation options as an object.", "USAGE");
      }
      const out = { ...input };
      if (out.roleId !== undefined) out.roleId = resolveRoleId(handlers, out.roleId);
      return handlers.externalAgentCreateInvitation(out);
    },
    "team.external.inviteRevoke"([id, options]) {
      const invId = text(id, 160, "an invitation id");
      if (!agreedBy(options)) throw needsYes("Revoking invitation " + invId, "botkins team external invite-revoke");
      handlers.externalAgentRevokeInvitation(invId);
      return { id: invId, revoked: true };
    },
    "team.external.setRole"([who, role]) {
      const id = resolvePrincipalId(handlers, who);
      const roleId = resolveRoleId(handlers, role);
      return handlers.externalAgentSetRole(id, roleId);
    },
    "team.external.setOverrides"([who, overrides]) {
      const id = resolvePrincipalId(handlers, who);
      if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
        throw new ControlError("Give access overrides as an object.", "USAGE");
      }
      return handlers.externalAgentSetOverrides(id, overrides);
    },
    "team.external.setSetup"([who, setup]) {
      const id = resolvePrincipalId(handlers, who);
      if (!setup || typeof setup !== "object" || Array.isArray(setup)) {
        throw new ControlError("Give setup preferences as an object.", "USAGE");
      }
      return handlers.externalAgentSetSetup(id, setup);
    },
    "team.external.revoke"([who, options]) {
      const id = resolvePrincipalId(handlers, who);
      if (!agreedBy(options)) throw needsYes("Revoking external agent " + id, "botkins team external revoke");
      handlers.externalAgentRevoke(id);
      return { id, revoked: true };
    },
    "team.external.rolesSave"([input]) {
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new ControlError("Give a template name and policy.", "USAGE");
      }
      return handlers.externalAgentSaveRole(input);
    },
    "team.external.rolesDelete"([role, options]) {
      const roleId = resolveRoleId(handlers, role);
      if (!agreedBy(options)) throw needsYes("Deleting external template " + roleId, "botkins team external roles-delete");
      handlers.externalAgentDeleteRole(roleId);
      return { id: roleId, deleted: true };
    },
    "team.external.credentialIssue"([who]) {
      const id = resolvePrincipalId(handlers, who);
      return handlers.externalAgentIssueCredential(id);
    },
    "team.external.credentialRotate"([credentialId]) {
      const id = text(credentialId, 160, "a credential id");
      return handlers.externalAgentRotateCredential(id);
    },
    "team.external.credentialRevoke"([credentialId, options]) {
      const id = text(credentialId, 160, "a credential id");
      if (!agreedBy(options)) throw needsYes("Revoking credential " + id, "botkins team external credential-revoke");
      const detail = handlers.externalAgentRevokeCredential(id);
      return { id, principalId: detail.principal.id, revoked: true };
    },
    "team.external.audit"([options = {}]) {
      const opts = options && typeof options === "object" && !Array.isArray(options) ? { ...options } : {};
      if (opts.principalId) opts.principalId = resolvePrincipalId(handlers, opts.principalId);
      return handlers.externalAgentAudit(opts);
    },
  };
}
