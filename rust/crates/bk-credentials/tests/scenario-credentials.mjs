// Scenarios for Credentials (mobile/link-host/credentials.mjs): a list of steps run against the
// real JavaScript, with what each step answered. The Rust test runs the same steps and compares.
// Random ids (`cred-…`) become `@id:N` in order of appearance, both in answers and when a step
// names one, so the two sides can follow each other. Time is fixed, and the password managers'
// tools are small scripts in a temporary folder, as desktop/test/credentials-smoke.mjs has them.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TIME = 1_700_000_000_000;
const ID = /cred-[A-Za-z0-9_-]{12}/g;

/** Replaces ids by their numbers, and numbers by their ids, the same way in Rust. */
export class Ids {
  constructor(pattern = ID) {
    this.real = [];
    this.pattern = new RegExp(pattern.source, "g");
  }
  /** Answer side: real → `@id:N`. */
  out(value) {
    const text = JSON.stringify(value === undefined ? null : value);
    return JSON.parse(text.replace(this.pattern, (id) => {
      let at = this.real.indexOf(id);
      if (at < 0) at = this.real.push(id) - 1;
      return `@id:${at}`;
    }));
  }
  /** Step side: `@id:N` → real. */
  into(value) {
    if (value === undefined) return undefined;
    return JSON.parse(JSON.stringify(value).replace(/@id:(\d+)/g, (_, n) => this.real[Number(n)] ?? "cred-missing0000").replace(/⟦(.)×(\d+)⟧/gu, (_, ch, n) => ch.repeat(Number(n))));
  }
}

const OP_VALUE = "ghp_MADEUP_stand_in_88e1";
export const OP = `#!/bin/sh
case "$*" in
  "--version") echo 2.30.0 ;;
  "whoami --format json") echo '{"url":"team.example.com","email":"someone@example.com"}' ;;
  "vault list --format json") echo '[{"id":"vault-1","name":"Work"},{"id":"vault-2","name":"Home"},{"id":"","name":"No id"},{"id":"v3"}]' ;;
  "item list --vault vault-1 --format json") echo '[{"id":"item-1","title":"GitHub","additional_information":"octo","urls":[{"href":"https://github.com/login"},{"href":"javascript:x"}]},{"id":"item-2","title":"Cloud","additional_information":"root"},{"title":"No id"},{"id":"item-3"}]' ;;
  "item list --vault vault-2 --format json") echo '[]' ;;
  "item get item-1 --vault vault-1 --format json") echo '{"id":"item-1","title":"GitHub","urls":[{"href":"https://github.com/login"}],"fields":[{"id":"username","label":"username","type":"STRING","value":"octo"},{"id":"tok1","label":"token","type":"CONCEALED","value":"x"},{"id":"empty","label":"empty","type":"STRING","value":""},{"id":"otp1","label":"one-time password","type":"OTP","value":"otpauth://totp/x?secret=JBSWY3DPEHPK3PXP"}]}' ;;
  "item get item-2 --vault vault-1 --format json") echo '{"id":"item-2","title":"Cloud","fields":[{"id":"password","label":"password","type":"CONCEALED","value":"x"},{"id":"username","label":"username","type":"STRING","value":"root"}]}' ;;
  "item get item-1 --vault vault-1 --otp") echo 123456 ;;
  "read --no-newline op://vault-1/item-1/tok1") printf %s ${OP_VALUE} ;;
  "read --no-newline op://vault-1/item-1/username") printf %s octo ;;
  "read --no-newline op://vault-1/item-2/password") printf %s cloud-pass-made-up ;;
  "read --no-newline op://vault-1/item-2/username") printf %s root ;;
  "read --no-newline op://vault-1/item-1/otp1?attribute=otp") echo 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP' ;;
  *) echo "unexpected" >&2; exit 2 ;;
esac
`;
export const BW = `#!/bin/sh
case "$*" in
  "--version --nointeraction") echo 2024.1.0 ;;
  "status --nointeraction") echo '{"status":"locked","userEmail":"me@example.com"}' ;;
  "unlock --passwordenv BW_PASSWORD --raw --nointeraction") if [ "$BW_PASSWORD" = "right-pass-made-up" ]; then printf %s SESSION-MADE-UP; else echo bad >&2; exit 1; fi ;;
  "lock --nointeraction") echo '{"success":true}' ;;
  "list folders --nointeraction") echo '[{"id":"f1","name":"Banking"},{"id":null,"name":"x"}]' ;;
  "list items --folderid f1 --nointeraction") echo '[{"id":"b1","name":"Bank","login":{"username":"me","uris":[{"uri":"https://bank.example.com/login"}]}},{"name":"no id"}]' ;;
  "list items --folderid null --nointeraction") echo '[]' ;;
  "get item b1 --nointeraction") echo '{"id":"b1","name":"Bank","login":{"username":"me","password":"bank-pass-made-up","totp":"JBSWY3DPEHPK3PXP","uris":[{"uri":"https://bank.example.com/login"}]},"fields":[{"name":"pin","value":"4321","type":1},{"name":"hint","value":"first pet","type":0},{"name":"hidden","value":"x","type":3}]}' ;;
  "get totp b1 --nointeraction") echo 654321 ;;
  *) echo "unexpected" >&2; exit 2 ;;
esac
`;

/** Runs `scenario` ({ wrap?, tools?, steps }) against the JavaScript and returns the scenario with `results`. */
export async function runCredentials(Credentials, sealer, scenario) {
  const root = mkdtempSync(join(tmpdir(), "botkins-cred-gen-"));
  const dir = join(root, "data");
  const tools = join(root, "tools");
  mkdirSync(tools);
  const ids = new Ids();
  const clock = { now: TIME };
  const make = () => new Credentials({ dir, searchPath: [tools], now: () => clock.now, platform: scenario.platform ?? "darwin", ...(scenario.wrap && { protect: (text) => sealer.wrap(text), reveal: (text) => sealer.unwrap(text) }) });
  let credentials = make();
  for (const [name, script] of Object.entries(scenario.tools ?? {})) writeFileSync(join(tools, name), script, { mode: 0o755 });
  const results = [];
  for (const raw of scenario.steps) {
    const step = ids.into(raw);
    let result;
    try {
      const value = await (async () => {
        switch (step.op) {
          case "save": return credentials.save(step.input);
          case "list": return credentials.list();
          case "find": return credentials.find(step.id);
          case "remove": return credentials.remove(step.id);
          case "read": return credentials.read(step.id);
          case "readField": return credentials.readField(step.id, step.field);
          case "readTotp": return credentials.readTotp(step.id, step.now === undefined ? undefined : { now: step.now });
          case "check": return credentials.check(step.id);
          case "findForSite": return credentials.findForSite(step.input);
          case "workflowChoices": return credentials.workflowChoices(step.input);
          case "resolve": { const { args, secrets } = await credentials.resolve(step.method, step.args); return { args, secrets }; }
          case "managers": return credentials.managers(step.refresh);
          case "unlock": return credentials.unlock(step.manager, step.secret);
          case "lock": return credentials.lock(step.manager);
          case "vaults": return credentials.vaults(step.manager);
          case "items": return credentials.items(step.manager, step.vaultId, step.query);
          case "item": return credentials.item(step.manager, step.vaultId, step.itemId);
          case "link": return credentials.link(step.input);
          case "copyFromManager": return credentials.copyFromManager(step.input);
          case "locked": return credentials.locked;
          case "writable": return credentials.writable();
          case "tool": writeFileSync(join(tools, step.name), step.script, { mode: 0o755 }); return null;
          case "removeTool": rmSync(join(tools, step.name), { force: true }); return null;
          case "clock": clock.now = step.now; return null;
          case "reopen": credentials = make(); return null;
          case "file": writeFileSync(join(dir, step.name), step.text); return null;
          case "fileHas": return readFileSync(join(dir, step.name), "utf8").includes(step.text);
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
