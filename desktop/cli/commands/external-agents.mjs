// External agents CLI (`botkins team external ...`): directory, setup invitations, templates/roles,
// per-bot and resource access overrides, credentials, and access history.
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { ago, EXIT, table, usage } from "../output.mjs";
import { shownText } from "../../desktop/shown-text.mjs";
import { confirm } from "./input.mjs";

const safe = shownText;
const OUT = { out: { type: "string", value: "path", about: "New private file for the one-time value (required)" } };

async function savePrivate(context, method, arg) {
  const path = context.options.out;
  if (!path) throw usage("Give --out with a new private file path.");
  const fd = openSync(path, "wx", 0o600);
  let result;
  try {
    result = await context.client.call(method, arg);
    const { code, token, ...summary } = result;
    writeFileSync(fd, code ?? token);
    return summary;
  } finally {
    closeSync(fd);
    if (!result) unlinkSync(path);
  }
}
const YES = { yes: { type: "boolean", about: "Do not ask first" } };
const GRANTS = ["view", "send", "receive", "delegate"];

function parseJsonArg(raw, filePath, label) {
  let source = raw;
  if (filePath) {
    try {
      source = readFileSync(filePath, "utf8");
    } catch (error) {
      throw usage(`Could not read ${label} file: ${error.message}`);
    }
  }
  if (!source) return undefined;
  try {
    const parsed = JSON.parse(source);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected a JSON object");
    return parsed;
  } catch (error) {
    throw usage(`Invalid ${label} JSON: ${error.message}`);
  }
}

function buildBotOverrides(options) {
  const bots = Array.isArray(options.bot) ? options.bot : options.bot ? [options.bot] : [];
  const grants = Array.isArray(options.grant) ? options.grant : options.grant ? [options.grant] : [];
  const denyBots = Array.isArray(options["deny-bot"]) ? options["deny-bot"] : options["deny-bot"] ? [options["deny-bot"]] : [];
  const mode = options.mode;
  if (!mode && !bots.length && !grants.length && !denyBots.length) return undefined;
  const chosenMode = mode ?? "selected";
  if (!["none", "selected", "all", "allExcept"].includes(chosenMode)) {
    throw usage("Choose --mode none, selected, all, or allExcept.");
  }
  const chosenGrants = grants.length ? grants : ["view", "send", "receive"];
  for (const g of chosenGrants) {
    if (!GRANTS.includes(g)) throw usage("Choose --grant from view, send, receive, delegate.");
  }
  const out = { bots: {} };
  for (const g of chosenGrants) {
    out.bots[g] = chosenMode === "selected" || chosenMode === "allExcept" ? { mode: chosenMode, ids: bots } : { mode: chosenMode };
  }
  if (denyBots.length) {
    out.deny = { bots: Object.fromEntries(denyBots.map((id) => [id, ["*"]])) };
  }
  return out;
}

export const externalAgentsTeamCommand = {
  summary: "Manage external agents, invitations, templates and scoped bot or resource access",
  details: "Each external agent has a separate Inbox on this computer. Save one-time codes and tokens to a new private file with --out. Keep that file outside your project.",
  commands: {
    show: {
      summary: "Show external agents, delivery status, open invitations and templates",
      usage: "botkins team external show",
      async run(context) {
        context.print(await context.client.call("team.external.overview"), (o) => {
          const active = o.principals.filter((p) => p.status === "active");
          const revoked = o.principals.filter((p) => p.status === "revoked");
          const openInv = o.invitations.filter((inv) => inv.state === "open");
          const sections = [];
          sections.push(
            o.listener?.active
              ? `Listener: active on 127.0.0.1:${o.listener.port} (${o.listener.discoveryPath})`
              : "Listener: off (set BOTKINS_EXTERNAL_PORT to enable the local Inbox listener)",
          );
          sections.push(
            active.length
              ? "\nActive external agents:\n" + table(
                  ["AGENT", "BOTS", "TEMPLATE", "STATUS", "LAST ACTIVITY", "ID"],
                  active.map((p) => [
                    safe(p.profile?.name || p.id),
                    String(p.botCount),
                    safe(p.roleName),
                    p.delivery?.observed || "unverified",
                    p.lastActivityAt ? ago(p.lastActivityAt) : "never",
                    p.id,
                  ]),
                )
              : "\nNo active external agents.",
          );
          if (openInv.length) {
            sections.push(
              "\nOpen invitations:\n" + table(
                ["ID", "TEMPLATE", "NOTE", "EXPIRES"],
                openInv.map((inv) => [inv.id, safe(inv.roleName), safe(inv.note || ""), new Date(inv.expiresAt).toISOString()]),
              ),
            );
          }
          sections.push(
            "\nTemplates:\n" + table(
              ["NAME", "KIND", "ID"],
              o.roles.map((r) => [safe(r.name), r.template ? "built-in" : "custom", r.id]),
            ),
          );
          if (revoked.length) sections.push(`\nRevoked agents: ${revoked.length}`);
          return sections.join("\n");
        });
      },
    },
    detail: {
      summary: "Inspect one external agent's policy, credentials, delivery status and history",
      usage: "botkins team external detail <agent>",
      async run(context) {
        if (context.args.length !== 1) throw usage("Give an external agent name or id.");
        context.print(await context.client.call("team.external.detail", context.args[0]), (d) => {
          const p = d.principal;
          const lines = [
            `${safe(p.profile?.name || p.id)} (${p.id})`,
            `Status: ${p.status} · Template: ${safe(p.roleName)} (${p.roleId})`,
            `Delivery: ${p.delivery.observed} (${p.delivery.client}, preference: ${p.delivery.pickup}, ${p.delivery.webhooks} registered webhook(s), ${p.delivery.queued} pending)`,
            `Active credentials: ${p.activeCredentials}`,
          ];
          if (d.credentials.length) {
            lines.push("\nCredentials:\n" + table(
              ["ID", "STATUS", "CREATED"],
              d.credentials.map((c) => [c.id, c.status, ago(c.createdAt)]),
            ));
          }
          if (d.audit.length) {
            lines.push("\nRecent access history:\n" + table(
              ["WHEN", "ACTION", "TARGET"],
              d.audit.slice(0, 10).map((e) => [ago(e.at), e.action, e.target || ""]),
            ));
          }
          return lines.join("\n");
        });
      },
    },
    invite: {
      summary: "Create a single-use invitation for an external agent",
      usage: "botkins team external invite --out <path> [--role <role>] [--note <text>] [--days <n>] [--minutes <n>] [--client <kind>] [--pickup <mode>] [--interval <n>] [--mode <mode>] [--bot <id>…] [--grant <grant>…] [--deny-bot <id>…] [--overrides <json>] [--file <path>]",
      options: {
        ...OUT,
        role: { type: "string", value: "role", about: "Template or role name or id (default: Messenger)" },
        note: { type: "string", value: "text", about: "Optional label or display note for the invitation" },
        days: { type: "string", value: "n", about: "Expiry in days (1 to 30)" },
        minutes: { type: "string", value: "n", about: "Expiry in minutes (10 to 43200)" },
        client: { type: "string", value: "kind", about: "Client interface (cli, mcp, sdk, a2a, json)" },
        pickup: { type: "string", value: "mode", about: "Pickup mode (manual, scheduled, live)" },
        interval: { type: "string", value: "n", about: "Scheduled check interval in minutes (5 to 60)" },
        mode: { type: "string", value: "mode", about: "Bot selector mode (none, selected, all, allExcept)" },
        bot: { type: "string", value: "id", multiple: true, about: "Bot id for initial overrides (repeatable)" },
        grant: { type: "string", value: "grant", multiple: true, about: "Bot grant (view, send, receive, delegate; repeatable)" },
        "deny-bot": { type: "string", value: "id", multiple: true, about: "Explicitly deny a bot (repeatable)" },
        overrides: { type: "string", value: "json", about: "Initial PolicyOverrides as JSON" },
        file: { type: "string", value: "path", about: "Read initial PolicyOverrides JSON from a file" },
      },
      async run(context) {
        const o = context.options;
        const input = {};
        if (o.role) input.roleId = o.role;
        if (o.note) input.note = o.note;
        if (o.days && o.minutes) throw usage("Give either --days or --minutes, not both.");
        if (o.days) {
          const days = Number(o.days);
          if (!Number.isInteger(days) || days < 1 || days > 30) throw usage("--days must be 1 to 30.");
          input.ttlMs = days * 24 * 60 * 60_000;
        } else if (o.minutes) {
          const mins = Number(o.minutes);
          if (!Number.isInteger(mins) || mins < 10 || mins > 43200) throw usage("--minutes must be 10 to 43200.");
          input.ttlMs = mins * 60_000;
        }
        const jsonOverrides = parseJsonArg(o.overrides, o.file, "overrides");
        const flagOverrides = buildBotOverrides(o);
        if (jsonOverrides && flagOverrides) throw usage("Use either --overrides/--file or --bot/--mode flags, not both.");
        if (jsonOverrides) input.overrides = jsonOverrides;
        else if (flagOverrides) input.overrides = flagOverrides;
        if (o.client || o.pickup || o.interval) {
          input.setup = {
            ...(o.client && { client: o.client }),
            ...(o.pickup && { pickup: o.pickup }),
            ...(o.interval && { intervalMinutes: Number(o.interval) }),
          };
        }
        context.print(await savePrivate(context, "team.external.invite", input), (created) => [
          `Invitation ${created.invitation.id} created (template: ${safe(created.invitation.roleName)}).`,
          `Expires: ${new Date(created.invitation.expiresAt).toISOString()}`,
          "Pass the private file to botkins-inbox connect on standard input.",
        ].join("\n"));
      },
    },
    "invite-revoke": {
      summary: "Revoke an open external agent invitation",
      usage: "botkins team external invite-revoke <invitation-id> [--yes]",
      options: YES,
      async run(context) {
        if (context.args.length !== 1) throw usage("Give the invitation id.");
        const id = context.args[0];
        if (!(await confirm(context, `Revoke invitation ${id}?`))) return EXIT.failed;
        context.print(await context.client.call("team.external.inviteRevoke", id, { agreed: true }), () => `Revoked invitation ${id}.`);
      },
    },
    role: {
      summary: "Change an external agent's template or role",
      usage: "botkins team external role <agent> <role>",
      async run(context) {
        if (context.args.length !== 2) throw usage("Give <agent> <role>.");
        const [who, role] = context.args;
        context.print(await context.client.call("team.external.setRole", who, role), (d) =>
          `${safe(d.principal.profile?.name || d.principal.id)} now uses template ${safe(d.principal.roleName)} (${d.principal.roleId}).`,
        );
      },
    },
    access: {
      summary: "Set an external agent's bot and resource access overrides",
      usage: "botkins team external access <agent> [--overrides <json>] [--file <path>] [--mode <mode>] [--bot <id>…] [--grant <grant>…] [--deny-bot <id>…]",
      options: {
        overrides: { type: "string", value: "json", about: "PolicyOverrides as JSON" },
        file: { type: "string", value: "path", about: "Read PolicyOverrides JSON from a file" },
        mode: { type: "string", value: "mode", about: "Bot selector mode (none, selected, all, allExcept)" },
        bot: { type: "string", value: "id", multiple: true, about: "Bot id (repeatable)" },
        grant: { type: "string", value: "grant", multiple: true, about: "Bot grant (view, send, receive, delegate; repeatable)" },
        "deny-bot": { type: "string", value: "id", multiple: true, about: "Explicitly deny a bot (repeatable)" },
      },
      async run(context) {
        if (context.args.length !== 1) throw usage("Give an external agent name or id.");
        const o = context.options;
        const jsonOverrides = parseJsonArg(o.overrides, o.file, "overrides");
        const flagOverrides = buildBotOverrides(o);
        const overrides = jsonOverrides ?? flagOverrides;
        if (!overrides) throw usage("Give --overrides <json>, --file <path>, or --mode/--bot/--grant/--deny-bot flags.");
        context.print(await context.client.call("team.external.setOverrides", context.args[0], overrides), (d) =>
          `Updated access for ${safe(d.principal.profile?.name || d.principal.id)}: ${d.principal.botCount} bot(s) accessible.`,
        );
      },
    },
    setup: {
      summary: "Update an external agent's client interface and expected pickup mode",
      usage: "botkins team external setup <agent> [--client <kind>] [--pickup <mode>] [--interval <n>]",
      options: {
        client: { type: "string", value: "kind", about: "Client interface (cli, mcp, sdk, a2a, json)" },
        pickup: { type: "string", value: "mode", about: "Pickup mode (manual, scheduled, live)" },
        interval: { type: "string", value: "n", about: "Scheduled check interval in minutes (5 to 60)" },
      },
      async run(context) {
        if (context.args.length !== 1) throw usage("Give an external agent name or id.");
        const o = context.options;
        if (!o.client && !o.pickup && !o.interval) throw usage("Give --client, --pickup, or --interval.");
        const setup = {
          ...(o.client && { client: o.client }),
          ...(o.pickup && { pickup: o.pickup }),
          ...(o.interval && { intervalMinutes: Number(o.interval) }),
        };
        context.print(await context.client.call("team.external.setSetup", context.args[0], setup), (d) =>
          `Updated setup for ${safe(d.principal.profile?.name || d.principal.id)}: ${d.principal.delivery.client} · ${d.principal.delivery.pickup}.`,
        );
      },
    },
    revoke: {
      summary: "Revoke an external agent's access across all connections",
      usage: "botkins team external revoke <agent> [--yes]",
      options: YES,
      async run(context) {
        if (context.args.length !== 1) throw usage("Give an external agent name or id.");
        const who = context.args[0];
        const detail = await context.client.call("team.external.detail", who);
        const name = safe(detail.principal.profile?.name || detail.principal.id);
        if (!(await confirm(context, `Revoke ${name}’s access? Past messages and audit history stay; reconnecting requires a new invitation.`))) {
          return EXIT.failed;
        }
        context.print(await context.client.call("team.external.revoke", detail.principal.id, { agreed: true }), () =>
          `Revoked ${name} (${detail.principal.id}).`,
        );
      },
    },
    "roles-save": {
      summary: "Create or update a custom external agent template/role",
      usage: "botkins team external roles-save --name <name> [--id <id>] [--policy <json>] [--file <path>]",
      options: {
        name: { type: "string", value: "name", about: "Template name (up to 60 characters)" },
        id: { type: "string", value: "id", about: "Existing custom template id to update" },
        policy: { type: "string", value: "json", about: "Policy as JSON" },
        file: { type: "string", value: "path", about: "Read Policy JSON from a file" },
      },
      async run(context) {
        const o = context.options;
        if (!o.name) throw usage("Give --name <name>.");
        const policy = parseJsonArg(o.policy, o.file, "policy") ?? {};
        const payload = { ...(o.id && { id: o.id }), name: o.name, policy };
        context.print(await context.client.call("team.external.rolesSave", payload), (res) =>
          `Saved external template ${safe(res.role.name)} (${res.role.id}).`,
        );
      },
    },
    "roles-delete": {
      summary: "Delete an unused custom external agent template/role",
      usage: "botkins team external roles-delete <role> [--yes]",
      options: YES,
      async run(context) {
        if (context.args.length !== 1) throw usage("Give a custom template name or id.");
        const role = context.args[0];
        if (!(await confirm(context, `Delete external template ${role}?`))) return EXIT.failed;
        context.print(await context.client.call("team.external.rolesDelete", role, { agreed: true }), (res) =>
          `Deleted external template ${res.id}.`,
        );
      },
    },
    "credential-issue": {
      summary: "Issue an additional credential for an external agent",
      usage: "botkins team external credential-issue <agent> --out <path>",
      options: OUT,
      async run(context) {
        if (context.args.length !== 1) throw usage("Give an external agent name or id.");
        context.print(await savePrivate(context, "team.external.credentialIssue", context.args[0]), (issued) => [
          `Issued credential ${issued.credentialId} for ${issued.principalId}.`,
        ].join("\n"));
      },
    },
    "credential-rotate": {
      summary: "Rotate an active external agent credential",
      usage: "botkins team external credential-rotate <credential-id> --out <path>",
      options: OUT,
      async run(context) {
        if (context.args.length !== 1) throw usage("Give a credential id.");
        context.print(await savePrivate(context, "team.external.credentialRotate", context.args[0]), (issued) => [
          `Rotated to credential ${issued.credentialId} for ${issued.principalId}.`,
        ].join("\n"));
      },
    },
    "credential-revoke": {
      summary: "Revoke one external agent credential",
      usage: "botkins team external credential-revoke <credential-id> [--yes]",
      options: YES,
      async run(context) {
        if (context.args.length !== 1) throw usage("Give a credential id.");
        const id = context.args[0];
        if (!(await confirm(context, `Revoke credential ${id}?`))) return EXIT.failed;
        context.print(await context.client.call("team.external.credentialRevoke", id, { agreed: true }), () =>
          `Revoked credential ${id}.`,
        );
      },
    },
    audit: {
      summary: "Show external agent access history",
      usage: "botkins team external audit [<agent>] [--limit <n>]",
      options: {
        limit: { type: "string", value: "n", about: "Maximum entries (1 to 500)" },
      },
      async run(context) {
        if (context.args.length > 1) throw usage("Give at most one external agent name or id.");
        const opts = {};
        if (context.args[0]) opts.principalId = context.args[0];
        if (context.options.limit) {
          const n = Number(context.options.limit);
          if (!Number.isInteger(n) || n < 1 || n > 500) throw usage("--limit must be 1 to 500.");
          opts.limit = n;
        }
        context.print(await context.client.call("team.external.audit", opts), (rows) =>
          rows.length
            ? table(["SEQ", "WHEN", "ACTION", "AGENT", "TARGET"], rows.map((e) => [String(e.seq), ago(e.at), e.action, e.principalId || "", e.target || ""]))
            : "No external agent access history yet.",
        );
      },
    },
  },
};
