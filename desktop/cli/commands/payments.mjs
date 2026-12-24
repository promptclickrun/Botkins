// Link Agent Wallet / payments CLI commands (`botkins payments connect|status|disconnect|list|cancel`).
// Never prints OAuth tokens, Link Pay Tokens, PANs, or CVCs.
import { CliError, ago, table, usage } from "../output.mjs";
import { shownText } from "../../desktop/shown-text.mjs";
import { formatMinorUnits } from "../../desktop/link-wallet.mjs";
import { confirm, secret } from "./input.mjs";
import { acpKey } from "../../desktop/merchant-acp.mjs";

const safe = shownText;
const YES = { yes: { type: "boolean", about: "Do not ask first" } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function formatLimitLine(label, entry, currency) {
  if (!entry) return null;
  if (entry.limit === null || entry.limit === undefined) return `${label}: unlimited`;
  if (entry.remaining !== undefined) {
    return `${label}: ${formatMinorUnits(entry.remaining, currency)} remaining of ${formatMinorUnits(entry.limit, currency)}`;
  }
  return `${label}: ${formatMinorUnits(entry.limit, currency)} max`;
}

function formatSettingLabel(setting) {
  if (setting === "deferred") return "On demand";
  if (setting === "always") return "Always";
  return "Off";
}

function formatPolicyLine(policy) {
  if (!policy) return null;
  const label = formatSettingLabel(policy.setting);
  if (policy.auto && policy.reason === "link-wallet") {
    return `Payment tools: ${label} (turned on automatically when Link connected)`;
  }
  if (policy.source === "host") {
    return `Payment tools: ${label} (host override)`;
  }
  return `Payment tools: ${label} (shipped default)`;
}

export const paymentsCommands = {
  payments: {
    summary: "Connect your Stripe Link wallet and manage agent spend requests",
    details:
      "Connects your Link wallet via OAuth device flow (no client secret). Tokens stay sealed in the Botkins vault and are never printed or exposed to models.",
    commands: {
      "acp-connect": {
        summary: "Connect an ACP checkout API with a merchant-issued key from hidden input or stdin",
        usage: "botkins payments acp-connect <hostname>",
        async run(context) {
          const host = context.args[0]?.toLowerCase();
          if (context.args.length !== 1 || !acpKey(host)) throw usage("Give only the merchant API hostname.");
          const token = await secret(context, `ACP key for ${host}: `);
          context.print(await context.client.call("payments.acpConnect", host, token), () => `Connected ${host} for ACP checkout.`);
        },
      },
      "acp-disconnect": {
        summary: "Remove the saved ACP key for one merchant",
        usage: "botkins payments acp-disconnect <hostname> [--yes]", options: YES,
        async run(context) {
          const host = context.args[0]?.toLowerCase();
          if (context.args.length !== 1 || !acpKey(host)) throw usage("Give only the merchant API hostname.");
          if (await confirm(context, `Disconnect ${host} and remove its ACP key?`)) {
            context.print(await context.client.call("payments.acpDisconnect", host), () => `Disconnected ${host}.`);
          }
        },
      },
      connect: {
        summary: "Connect a Link wallet via OAuth device flow",
        usage: "botkins payments connect [--no-wait]",
        options: {
          "no-wait": { type: "boolean", about: "Print the sign-in URL and code without waiting for approval" },
        },
        async run(context) {
          const started = await context.client.call("payments.connectStart");
          // Under --json, imply --no-wait so non-interactive callers receive the verification URL
          // and user code immediately instead of hanging without output.
          if (context.options["no-wait"] || context.json) {
            context.print(started, (s) => [
              "Open this link to connect your Link wallet:",
              `  ${s.verificationUrlComplete || s.verificationUrl}`,
              ...(s.userCode ? [`  Code: ${s.userCode}`] : []),
              "Run `botkins payments status --refresh` once approved.",
            ].join("\n"));
            return;
          }

          context.stderr.write(
            `Open this link to connect your Link wallet:\n  ${started.verificationUrlComplete || started.verificationUrl}\n` +
            (started.userCode ? `  Code: ${started.userCode}\n` : "") +
            "Waiting for Link approval (Ctrl-C to cancel)...\n",
          );

          const onSigInt = async () => {
            try {
              await context.client.call("payments.connectCancel");
            } catch {}
            process.exit(130);
          };
          process.once("SIGINT", onSigInt);

          try {
            let intervalMs = Math.max(1000, (Number(started.intervalSec) || 5) * 1000);
            while (true) {
              await sleep(intervalMs);
              const polled = await context.client.call("payments.connectPoll", started.id);
              if (polled.status === "connected") {
                context.print(polled.wallet, (w) => {
                  const lines = [`Connected Link wallet${w.email ? ` (${safe(w.email)})` : ""}.`];
                  const policyLine = formatPolicyLine(w.toolPolicy);
                  if (policyLine) lines.push(policyLine);
                  return lines.join("\n");
                });
                return;
              }
              if (polled.status === "pending") {
                if (polled.intervalSec) intervalMs = Math.max(1000, Number(polled.intervalSec) * 1000);
                continue;
              }
              throw new CliError(polled.error || `Link sign-in ended with status: ${polled.status}.`);
            }
          } finally {
            process.removeListener("SIGINT", onSigInt);
          }
        },
      },

      status: {
        summary: "Show Link wallet connection, spend limits, and verification status",
        usage: "botkins payments status [--refresh]",
        options: {
          refresh: { type: "boolean", about: "Fetch fresh user info and spend limits from Link" },
        },
        async run(context) {
          const res = await context.client.call("payments.status", { refresh: context.options.refresh === true });
          context.print(res, (w) => {
            if (w.vaultLocked) return "Vault is locked. Unlock or reset the vault in Settings › Credential Vault.";
            if (!w.connected) {
              const policyLine = formatPolicyLine(w.toolPolicy);
              if (w.pending) {
                return [
                  `Not connected (sign-in pending: ${w.pending.verificationUrlComplete || w.pending.verificationUrl}, code ${w.pending.userCode}).`,
                  ...(policyLine ? [policyLine] : []),
                ].join("\n");
              }
              return [
                "Link wallet is not connected. Run `botkins payments connect` to connect.",
                ...(policyLine ? [policyLine] : []),
              ].join("\n");
            }
            const cur = w.defaultCurrency || "usd";
            const lines = [
              `Connected: ${w.email ? safe(w.email) : "Link account"}${w.name ? ` (${safe(w.name)})` : ""}`,
            ];
            const policyLine = formatPolicyLine(w.toolPolicy);
            if (policyLine) lines.push(policyLine);
            if (w.verificationRequirement?.status) {
              lines.push(
                `Verification: ${w.verificationRequirement.status}` +
                (w.verificationRequirement.actionUrl ? ` (${w.verificationRequirement.actionUrl})` : ""),
              );
            }
            if (w.spendLimits) {
              const parts = [
                formatLimitLine("Per transaction", w.spendLimits.per_transaction, cur),
                formatLimitLine("Daily", w.spendLimits.daily, cur),
                formatLimitLine("30-day", w.spendLimits.thirty_day, cur),
              ].filter(Boolean);
              if (parts.length) lines.push(...parts);
            }
            if (w.error) lines.push(`Refresh warning: ${safe(w.error)}`);
            return lines.join("\n");
          });
        },
      },

      disconnect: {
        summary: "Revoke and wipe the connected Link wallet tokens from the vault",
        usage: "botkins payments disconnect [--yes]",
        options: YES,
        async run(context) {
          await confirm(context, "Disconnect your Link wallet and wipe its sealed tokens from the vault?", "botkins payments disconnect");
          const res = await context.client.call("payments.disconnect");
          context.print(res, (r) => {
            const lines = [
              r.revoked
                ? "Disconnected Link wallet (token revoked and wiped from vault)."
                : "Disconnected Link wallet (tokens wiped from vault).",
            ];
            const policyLine = formatPolicyLine(r.toolPolicy);
            if (policyLine) lines.push(policyLine);
            return lines.join("\n");
          });
        },
      },

      list: {
        summary: "List Link spend requests or local payment audit log",
        usage: "botkins payments list [--audit] [--limit <n>]",
        options: {
          audit: { type: "boolean", about: "Show local payment audit log instead of live Link spend requests" },
          limit: { type: "string", value: "n", about: "Maximum audit entries to show (default 50)" },
        },
        async run(context) {
          if (context.options.audit) {
            const limit = context.options.limit ? Number(context.options.limit) : 50;
            const entries = await context.client.call("payments.audit", { limit });
            context.print({ entries }, ({ entries: rows }) =>
              rows.length
                ? table(
                    ["TIME", "MERCHANT", "AMOUNT", "STATUS", "ACTION", "BOT", "REQUEST ID"],
                    rows.map((e) => [
                      ago(e.at),
                      safe(e.merchant),
                      formatMinorUnits(e.amount, e.currency),
                      safe(e.status),
                      safe(e.action || ""),
                      safe(e.botName || e.botId || ""),
                      safe(e.spendRequestId || e.id),
                    ]),
                  )
                : "No agent payment activity recorded yet.",
            );
            return;
          }

          const requests = await context.client.call("payments.list", { includeHistory: true });
          context.print({ requests }, ({ requests: rows }) =>
            rows.length
              ? table(
                  ["ID", "MERCHANT", "AMOUNT", "TYPE", "STATUS", "UPDATED"],
                  rows.map((r) => [
                    safe(r.id),
                    safe(r.merchantName || r.merchantAccountId || ""),
                    r.formattedAmount || formatMinorUnits(r.amount, r.currency),
                    safe(r.credentialType || ""),
                    safe(r.status || ""),
                    r.updatedAt ? safe(r.updatedAt) : "",
                  ]),
                )
              : "No spend requests found.",
          );
        },
      },

      cancel: {
        summary: "Cancel an open Link spend request by ID",
        usage: "botkins payments cancel <id> [--yes]",
        options: YES,
        async run(context) {
          if (context.args.length !== 1) throw usage("Give the spend request ID to cancel (see `botkins payments list`).");
          const id = context.args[0];
          await confirm(context, `Cancel Link spend request ${safe(id)}?`, `botkins payments cancel ${id}`);
          const res = await context.client.call("payments.cancel", id);
          context.print(res, (r) => `Spend request ${safe(r.id || id)}: ${safe(r.status || "canceled")}.`);
        },
      },

      policy: {
        summary: "Show or set the host default for agent payment tools",
        usage: "botkins payments policy [always|deferred|off|default]",
        async run(context) {
          if (context.args.length > 1) throw usage("Give at most one setting: always, deferred, off, or default.");
          if (context.args.length === 0) {
            const current = await context.client.call("payments.policy");
            context.print(current, (p) => formatPolicyLine(p));
            return;
          }
          const raw = context.args[0].trim().toLowerCase();
          if (!["always", "deferred", "off", "default"].includes(raw)) {
            throw usage("Setting must be always, deferred, off, or default.");
          }
          const updated = await context.client.call("payments.setPolicy", raw === "default" ? null : raw);
          context.print(updated, (p) => formatPolicyLine(p));
        },
      },
    },
  },
};
