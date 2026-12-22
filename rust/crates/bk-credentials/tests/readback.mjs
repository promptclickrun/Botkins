// Opens what Rust wrote with the JavaScript this crate follows, and prints what it found as JSON.
//   node tests/readback.mjs <folder holding vault/, credentials/, grants/, recipients/, host/>
// The Rust test compares that with what Rust expects. Needs nothing installed.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NOW, KEY, readCredentials, readGrants, readRecipients, readVault } from "./fixtures.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../../..");
const folder = process.argv[2];
const read = (name) => JSON.parse(readFileSync(join(folder, name), "utf8"));
const { Vault } = await import(join(root, "desktop/desktop/vault.mjs"));
const { Credentials } = await import(join(root, "mobile/link-host/credentials.mjs"));
const { CredentialGrants } = await import(join(root, "desktop/desktop/credential-grants.mjs"));
const { RecipientGrants } = await import(join(root, "desktop/desktop/recipient-grants.mjs"));
const { sealer, keyFrom } = await import(join(root, "desktop/desktop/host/keystore.mjs"));

const seal = sealer(Buffer.alloc(32, KEY));
const out = {};
const expect = read("expect.json");
out.vaultPlain = readVault(new Vault(join(folder, "vault-plain")), expect.vaultPlain);
out.vaultWrapped = readVault(new Vault(join(folder, "vault-wrapped"), { wrap: seal.wrap, unwrap: seal.unwrap }), expect.vaultWrapped);
out.credentialsPlain = await readCredentials(new Credentials({ dir: join(folder, "credentials-plain"), now: () => NOW }), expect.credentialsPlain);
out.credentialsWrapped = await readCredentials(new Credentials({ dir: join(folder, "credentials-wrapped"), now: () => NOW, protect: seal.wrap, reveal: seal.unwrap }), expect.credentialsWrapped);
out.grants = readGrants(new CredentialGrants({ dir: join(folder, "grants"), now: () => NOW }));
out.recipients = readRecipients(new RecipientGrants({ dir: join(folder, "recipients") }));
out.hostKey = { key: keyFrom(readFileSync(join(folder, "host", "host.key")))?.toString("hex") ?? null, opens: expect.hostWrapped.map((text) => seal.unwrap(text)) };
console.log(JSON.stringify(out));
