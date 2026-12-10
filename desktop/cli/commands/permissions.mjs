// Permissions CLI: routine/Space connector scopes, per-recipient standing approvals,
// and active in-memory OTP handles (metadata only — never prints digits or secrets).
import { ago, table, usage } from "../output.mjs";
import { shownText } from "../../desktop/shown-text.mjs";
import { confirm } from "./input.mjs";

const safe = shownText;
const YES = { yes: { type: "boolean", about: "Do not ask first" } };

export const permissionsCommands = {
  permissions: {
    summary: "Manage routine/Space connector scopes, standing recipient approvals, and active verification codes",
    details: "Inspect grouped permissions counts, narrow per-routine and per-Space connector scopes (inherit, off, read, write), revoke per-recipient standing approvals, and discard active in-memory verification code handles. Never prints secrets or code digits.",
    commands: {
      show: {
        summary: "Show grouped permissions summary counts (Bots, Routines, Spaces, Recipients, Codes)",
        usage: "botkins permissions show",
        async run(context) {
          context.print(await context.client.call("permissions.overview"), (o) =>
            table(
              ["SECTION", "COUNT", "DETAIL"],
              [
                ["Bots", String(o.bots?.count ?? 0), o.bots?.allProjects ? "All bots can use every project" : "Per-bot project access"],
                ["Routines", String(o.routines?.count ?? 0), `${o.routines?.scopedCount ?? 0} with connector overrides`],
                ["Spaces", String(o.spaces?.count ?? 0), `${o.spaces?.scopedCount ?? 0} with connector overrides`],
                ["Recipients", String(o.recipients?.count ?? 0), "Standing outbound approvals"],
                ["Codes", String(o.codes?.count ?? 0), "Active in-memory OTP handles"],
              ],
            ),
          );
        },
      },
      routines: {
        summary: "List routine connector scopes, or inspect one routine",
        usage: "botkins permissions routines [routine-id]",
        async run(context) {
          const id = context.args[0] ?? null;
          context.print(await context.client.call("permissions.routines", id ? [id] : []), (data) => {
            if (id) {
              return table(
                ["CONNECTOR", "SCOPE", "BOT MAX"],
                (data.connectors ?? []).map((c) => [c.id, c.scope, c.maxLevel ?? "write"]),
              );
            }
            const rows = data.routines ?? [];
            return rows.length
              ? table(["ROUTINE", "BOT", "OVERRIDES", "ID"], rows.map((r) => [safe(r.name), safe(r.botName), String(r.overrideCount), r.id]))
              : "No routines configured.";
          });
        },
      },
      "routine-set": {
        summary: "Set a routine's connector scope (inherit, off, read, write; narrowing-only at dispatch)",
        usage: "botkins permissions routine-set <routine-id> <connector> <inherit|off|read|write>",
        async run(context) {
          if (context.args.length !== 3) throw usage("Give <routine-id> <connector> <inherit|off|read|write>.");
          const [id, target, level] = context.args;
          context.print(await context.client.call("permissions.routine.set", [id, target, level]), (r) =>
            `Updated ${safe(r.name)} (${r.id}): ${target} -> ${level}.`,
          );
        },
      },
      spaces: {
        summary: "List Space connector scopes, or inspect one Space",
        usage: "botkins permissions spaces [space-id]",
        async run(context) {
          const id = context.args[0] ?? null;
          context.print(await context.client.call("permissions.spaces", id ? [id] : []), (data) => {
            if (id) {
              return table(
                ["CONNECTOR", "SCOPE"],
                (data.connectors ?? []).map((c) => [c.id, c.scope]),
              );
            }
            const rows = data.spaces ?? [];
            return rows.length
              ? table(["SPACE", "OVERRIDES", "ID"], rows.map((s) => [safe(s.name), String(s.overrideCount), s.id]))
              : "No Spaces found.";
          });
        },
      },
      "space-set": {
        summary: "Set a Space's connector scope (inherit, off, read, write; narrowing-only at dispatch)",
        usage: "botkins permissions space-set <space-id> <connector> <inherit|off|read|write>",
        async run(context) {
          if (context.args.length !== 3) throw usage("Give <space-id> <connector> <inherit|off|read|write>.");
          const [id, target, level] = context.args;
          context.print(await context.client.call("permissions.space.set", [id, target, level]), (s) =>
            `Updated ${safe(s.name)} (${s.id}): ${target} -> ${level}.`,
          );
        },
      },
      recipients: {
        summary: "List standing per-recipient approvals",
        usage: "botkins permissions recipients [--bot <id>] [--channel <email|imessage>]",
        options: {
          bot: { type: "string", value: "id", about: "Filter by bot id" },
          channel: { type: "string", value: "channel", about: "Filter by channel (email or imessage)" },
        },
        async run(context) {
          const filter = {
            ...(context.options.bot && { botId: context.options.bot }),
            ...(context.options.channel && { channel: context.options.channel }),
          };
          context.print(await context.client.call("permissions.recipients.list", [filter]), (rows) =>
            rows.length
              ? table(
                  ["BOT", "CHANNEL", "CONNECTOR", "RECIPIENT", "LAST USED", "ID"],
                  rows.map((g) => [safe(g.botName || g.botId), g.channel, g.connector, safe(g.recipient), g.lastUsedAt ? ago(g.lastUsedAt) : "never", g.id]),
                )
              : "No standing recipient approvals.",
          );
        },
      },
      "recipient-revoke": {
        summary: "Revoke one standing per-recipient approval immediately",
        usage: "botkins permissions recipient-revoke <grant-id> [--yes]",
        options: YES,
        async run(context) {
          if (context.args.length !== 1) throw usage("Give the recipient grant id (see `botkins permissions recipients`).");
          const id = context.args[0];
          const agreed = context.options.yes === true || (await confirm(context, `Revoke standing recipient approval ${id}?`));
          if (!agreed) throw usage("Pass --yes to revoke without a prompt.");
          context.print(await context.client.call("permissions.recipients.revoke", [id, { agreed: true }]), () => `Revoked recipient grant ${id}.`);
        },
      },
      "recipient-audit": {
        summary: "Show recent outbound recipient approval audit entries (no message content)",
        usage: "botkins permissions recipient-audit [--bot <id>] [--limit <n>]",
        options: {
          bot: { type: "string", value: "id", about: "Filter by bot id" },
          limit: { type: "string", value: "n", about: "Maximum rows to show" },
        },
        async run(context) {
          const filter = {
            ...(context.options.bot && { botId: context.options.bot }),
            ...(context.options.limit && { limit: Number(context.options.limit) }),
          };
          context.print(await context.client.call("permissions.recipients.audit", [filter]), (rows) =>
            rows.length
              ? table(
                  ["WHEN", "BOT", "CONNECTOR", "RECIPIENT", "OUTCOME"],
                  rows.map((r) => [ago(r.at), safe(r.botName || r.botId), r.connector, safe(r.recipient), r.outcome]),
                )
              : "No recipient approval audit entries yet.",
          );
        },
      },
      codes: {
        summary: "List active in-memory verification code handles (metadata only, never digits)",
        usage: "botkins permissions codes",
        async run(context) {
          context.print(await context.client.call("permissions.codes.list"), (rows) =>
            rows.length
              ? table(
                  ["ORIGIN", "SOURCE", "SENDER", "BOT", "EXPIRES", "ID"],
                  rows.map((h) => [safe(h.origin), h.source, safe(h.sender || ""), safe(h.botName || h.botId), new Date(h.expiresAt).toISOString(), h.id]),
                )
              : "No active verification code handles.",
          );
        },
      },
      "code-revoke": {
        summary: "Immediately discard an active in-memory verification code handle",
        usage: "botkins permissions code-revoke <handle-id> [--yes]",
        options: YES,
        async run(context) {
          if (context.args.length !== 1) throw usage("Give the verification code handle id (see `botkins permissions codes`).");
          const id = context.args[0];
          const agreed = context.options.yes === true || (await confirm(context, `Discard verification code handle ${id}?`));
          if (!agreed) throw usage("Pass --yes to discard without a prompt.");
          context.print(await context.client.call("permissions.codes.revoke", [id, { agreed: true }]), () => `Discarded verification code handle ${id}.`);
        },
      },
    },
  },
};
