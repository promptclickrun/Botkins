// Scenarios for CredentialGrants (desktop/desktop/credential-grants.mjs) and RecipientGrants
// (desktop/desktop/recipient-grants.mjs): steps run against the real JavaScript, with what each
// answered and the file it wrote. Ids (`cg-…`, `ca-…`, uuids) become `@id:N` as in
// scenario-credentials.mjs, and time is a fixed clock the steps move.
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ids } from "./scenario-credentials.mjs";

export const START = 1_700_000_000_000;
const GRANT_ID = /(?:cg|ca)-[0-9a-f]{12}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

/** One scenario of CredentialGrants. `options` are the rate limits. */
export async function runGrants(CredentialGrants, scenario) {
  const root = mkdtempSync(join(tmpdir(), "botkins-grants-gen-"));
  const ids = new Ids(GRANT_ID);
  const clock = { now: START };
  const make = () => new CredentialGrants({ dir: root, now: () => clock.now, ...scenario.options });
  let grants = make();
  const file = join(root, "credential-grants.json");
  const results = [];
  for (const raw of scenario.steps) {
    const step = ids.into(raw);
    let result;
    try {
      const value = (() => {
        switch (step.op) {
          case "set": return grants.setGrant(step.input);
          case "check": return grants.check(step.input);
          case "lookup": return grants.lookup(step.input);
          case "hasPrior": return grants.hasPriorExecGrantWithDifferentHash(step.input);
          case "touch": return grants.touchGrant(step.id);
          case "revoke": return grants.revoke(step.id);
          case "revokeFor": return grants.revokeForCredential(step.id);
          case "list": return grants.listGrants(step.filter);
          case "recordAudit": return grants.recordAudit(step.input);
          case "audit": return grants.listAudit(step.options);
          case "rate": return grants.checkRateLimit(step.botId);
          case "rateFail": return grants.recordRateFailure(step.botId);
          case "prune": return grants.pruneExpired();
          case "setMany": for (let i = 0; i < step.count; i++) grants.setGrant({ ...step.input, credentialId: `cred-${i}` }); return grants.listGrants({}).length;
          case "auditMany": for (let i = 0; i < step.count; i++) grants.recordAudit({ botId: "bot-1", outcome: "o" + i }); return grants.listAudit({ limit: 100000 }).length;
          case "clock": clock.now = step.now; return null;
          case "reopen": grants = make(); return null;
          case "file": writeFileSync(file, step.text); return null;
          case "dump": return existsSync(file) ? readFileSync(file, "utf8") : null;
          default: throw new Error("unknown step " + step.op);
        }
      })();
      result = { value: ids.out(value) };
    } catch (error) {
      result = { error: ids.out(String(error?.message ?? error)) };
    }
    results.push(result);
  }
  rmSync(root, { recursive: true, force: true });
  return { ...scenario, results };
}

/** One scenario of RecipientGrants; `Date.now` is the scenario's clock while it runs. */
export async function runRecipients(RecipientGrants, scenario) {
  const root = mkdtempSync(join(tmpdir(), "botkins-recipients-gen-"));
  const ids = new Ids(GRANT_ID);
  const realNow = Date.now;
  const clock = { now: START };
  Date.now = () => clock.now;
  const file = join(root, "recipient-grants.json");
  let grants = new RecipientGrants({ dir: root });
  const results = [];
  try {
    for (const raw of scenario.steps) {
      const step = ids.into(raw);
      let result;
      try {
        const value = (() => {
          switch (step.op) {
            case "set": return grants.set(step.input);
            case "find": return grants.find(step.input);
            case "checkAll": return grants.checkAll(step.input);
            case "markUsed": return grants.markUsed(step.id, step.info);
            case "recordAudit": return grants.recordAudit(step.input);
            case "revoke": return grants.revoke(step.id);
            case "revokeForBot": return grants.revokeForBot(step.botId);
            case "list": return grants.list(step.filter);
            case "audit": return grants.audit(step.filter);
            case "isCorrupt": return grants.isCorrupt();
            case "setMany": for (let i = 0; i < step.count; i++) grants.set({ botId: "b", channel: "email", connector: "gmail", recipient: `u${i}@example.com` }); return grants.list().length;
            case "clock": clock.now = step.now; return null;
            case "reopen": grants = new RecipientGrants({ dir: root }); return null;
            case "file": writeFileSync(file, step.text); return null;
            case "dump": return existsSync(file) ? readFileSync(file, "utf8") : null;
            default: throw new Error("unknown step " + step.op);
          }
        })();
        result = { value: ids.out(value) };
      } catch (error) {
        result = { error: ids.out(String(error?.message ?? error)) };
      }
      results.push(result);
    }
  } finally {
    Date.now = realNow;
    rmSync(root, { recursive: true, force: true });
  }
  return { ...scenario, results };
}
