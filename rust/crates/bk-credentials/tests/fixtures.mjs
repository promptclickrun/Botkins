// The files the JavaScript writes, with made-up secrets, and what they must open as. Both the
// generator (which writes them under tests/golden/files) and tests/readback.mjs (which opens what
// Rust wrote) follow this list, so the two directions check the same things.

export const NOW = 1_700_000_000_000;
export const KEY = 5; // the fixed host key is 32 bytes of this
export const VAULT = [
  { secret: "vault-secret-one-made-up", meta: { label: "One", kind: "environment", owner: "mcp:1" } },
  { secret: "ünï-secret-😀-made-up", meta: { label: "Two", kind: "secret", owner: "mcp:2" } },
];
export const SAVED = [
  { name: "Deploy key", kind: "api-key", value: "sk-made-up-0001", username: "ci-bot", website: "https://deploy.example.com", aliases: ["alt.example.org"], notes: "for CI" },
  { name: "Mail", kind: "login", value: "mail-pass-made-up", username: "me@example.com", website: "mail.example.com", totpSecret: "JBSWY3DPEHPK3PXP" },
  { name: "Card", kind: "payment-card", fields: { number: "4111 1111 1111 1111", cvv: "123", pin: "4321", cardholderName: "Pat Example", expiryMonth: "3", expiryYear: "2030", billingZip: "12345" } },
  { name: "Licence", kind: "id-card", fields: { number: "D1234567", documentNumber: "DOC-99", holderName: "Pat Example", issuer: "DMV", expiryDate: "2030-01-02" } },
  { name: "Seed", kind: "totp", value: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" },
];
/** [index in SAVED, field, expected] reads. */
export const READS = [[0, undefined], [0, "username"], [1, undefined], [1, "username"], [2, undefined], [2, "number"], [2, "cvv"], [2, "pin"], [2, "expiry"], [2, "cardholderName"], [3, undefined], [3, "documentNumber"], [3, "holderName"], [4, undefined], [0, "totp"], [1, "totp"], [4, "totp"]];
export const GRANT = { botId: "bot-1", botName: "Helper", credentialId: "cred-1", credentialName: "Deploy key", destination: "https://api.example.com", destinationLabel: "api.example.com", operation: "bearer_get" };
export const RECIPIENT = { botId: "bot-1", botName: "Helper", channel: "email", connector: "gmail", recipient: "Alice@Example.com", account: "me@x.com" };

/** What a folder of the vault's files opens as: the secrets by reference, and the list. */
export function readVault(vault, refs) {
  return { secrets: refs.map((ref) => vault.get(ref)), list: vault.list().map(({ createdAt, updatedAt, ...rest }) => rest) };
}

/** What a folder of saved credentials opens as. Every answer is a value or an error's words. */
export async function readCredentials(credentials, ids) {
  const reads = [];
  for (const [index, field] of READS) {
    const id = ids[index];
    try {
      if (field === "totp") reads.push({ value: (await credentials.readTotp(id, { now: NOW })).code });
      else reads.push({ value: field === undefined ? await credentials.read(id) : await credentials.readField(id, field) });
    } catch (error) {
      reads.push({ error: String(error?.message ?? error) });
    }
  }
  return { list: credentials.list(), reads };
}

/** The grants as a list opens them, with the ids left in (they are in the fixture). */
export function readGrants(grants) {
  return { grants: grants.listGrants({}), audit: grants.listAudit({ limit: 1000 }) };
}
export function readRecipients(grants) {
  return { grants: grants.list(), audit: grants.audit({ limit: 1000 }) };
}
