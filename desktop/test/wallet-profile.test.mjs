// The wallet profile (desktop/wallet-profile.mjs): contact and address book sealed in the host vault.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Vault } from "../desktop/vault.mjs";
import { walletProfile, walletProfileSummary, walletSaveProfile } from "../desktop/wallet-profile.mjs";
import { tempDir } from "./fake-copilot.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CONTACT = { name: "Avery Example", email: "avery@example.test", phone: "+1 (555) 010-0199" };
const address = (fields = {}) => ({
  id: "",
  label: "Home",
  name: "Avery Example",
  line1: "100 Fixture Lane",
  line2: "",
  city: "Testville",
  region: "TX",
  postalCode: "75001",
  country: "US",
  ...fields,
});
const setup = (t) => {
  const dir = tempDir(t);
  return { dir, ws: { vault: new Vault(dir) } };
};

test("a saved profile is sealed in the vault, gets server ids and reads back after a restart", (t) => {
  const { dir, ws } = setup(t);
  assert.deepEqual(walletProfile(ws), { revision: 0, contact: { name: "", email: "", phone: "" }, addresses: [], defaultAddressId: null });

  const saved = walletSaveProfile(ws, {
    revision: 0,
    contact: { name: "  Avery Example ", email: CONTACT.email, phone: CONTACT.phone },
    addresses: [address({ country: "us", line2: undefined })],
    defaultAddressId: null,
  });
  assert.equal(saved.revision, 1);
  assert.equal(saved.contact.name, "Avery Example");
  assert.match(saved.addresses[0].id, UUID);
  assert.equal(saved.addresses[0].country, "US");
  assert.equal(saved.addresses[0].line2, "");
  assert.equal(saved.defaultAddressId, saved.addresses[0].id, "a sole address is the default");

  const disk = readFileSync(join(dir, "vault.json"), "utf8");
  for (const plain of ["Avery", "example.test", "Fixture Lane", "Testville", "75001"]) assert.doesNotMatch(disk, new RegExp(plain));
  assert.deepEqual(walletProfile({ vault: new Vault(dir) }), saved);
});

test("a save from a stale revision is refused and changes nothing", (t) => {
  const { ws } = setup(t);
  const first = walletSaveProfile(ws, { revision: 0, contact: CONTACT, addresses: [address()], defaultAddressId: null });
  walletSaveProfile(ws, { ...first, contact: { ...CONTACT, name: "Window A" } });
  assert.throws(
    () => walletSaveProfile(ws, { ...first, contact: { ...CONTACT, name: "Window B" } }),
    (error) => error.code === "revision_conflict" && error.details.revision === 2,
  );
  assert.equal(walletProfile(ws).contact.name, "Window A");
});

test("the default address must name one in the book, and a new one is picked by its empty id", (t) => {
  const { ws } = setup(t);
  const one = walletSaveProfile(ws, { revision: 0, contact: CONTACT, addresses: [address()], defaultAddressId: null });
  const homeId = one.addresses[0].id;
  const reject = (profile, pattern) => assert.throws(() => walletSaveProfile(ws, profile), (e) => e.code === "invalid_profile" && pattern.test(e.message));

  const two = { ...one, addresses: [...one.addresses, address({ label: "Office" })] };
  reject({ ...two, defaultAddressId: "not-an-id" }, /isn't in the address book/);
  reject({ ...one, defaultAddressId: "not-an-id" }, /isn't in the address book/);
  reject({ ...one, addresses: [...one.addresses, address({ id: "made-up-id" })] }, /isn't in the saved address book/);
  reject({ ...one, addresses: [one.addresses[0], one.addresses[0]] }, /appears twice/);
  assert.equal(walletProfile(ws).revision, 1, "refused saves leave the profile alone");

  const kept = walletSaveProfile(ws, { ...two, defaultAddressId: homeId });
  assert.equal(kept.defaultAddressId, homeId);
  const officeId = kept.addresses[1].id;
  assert.notEqual(officeId, homeId);

  const moved = walletSaveProfile(ws, { ...kept, addresses: [...kept.addresses, address({ label: "Cabin" })], defaultAddressId: "" });
  assert.equal(moved.defaultAddressId, moved.addresses[2].id);

  // Removing the default leaves a choice to make, unless one address is left.
  reject({ ...moved, addresses: moved.addresses.slice(0, 2), defaultAddressId: moved.defaultAddressId }, /isn't in the address book/);
  const sole = walletSaveProfile(ws, { ...moved, addresses: [moved.addresses[1]], defaultAddressId: null });
  assert.equal(sole.defaultAddressId, officeId);
});

test("with no default named, the first address is the default, and an address may go unlabeled", (t) => {
  const { ws } = setup(t);
  const saved = walletSaveProfile(ws, { revision: 0, contact: CONTACT, addresses: [address({ label: "" }), address({ label: "Office" })], defaultAddressId: null });
  assert.equal(saved.defaultAddressId, saved.addresses[0].id);
  assert.equal(saved.addresses[0].label, "");
  assert.notEqual(saved.addresses[0].id, saved.addresses[1].id);
});

test("saving an empty contact and address book clears the profile", (t) => {
  const { ws } = setup(t);
  const saved = walletSaveProfile(ws, { revision: 0, contact: CONTACT, addresses: [address()], defaultAddressId: null });
  const cleared = walletSaveProfile(ws, { revision: saved.revision, contact: { name: "", email: "", phone: "" }, addresses: [], defaultAddressId: null });
  assert.deepEqual(cleared, { revision: 2, contact: { name: "", email: "", phone: "" }, addresses: [], defaultAddressId: null });
  assert.deepEqual(walletProfile(ws), cleared);
  assert.throws(
    () => walletSaveProfile(ws, { ...cleared, defaultAddressId: saved.defaultAddressId }),
    (e) => e.code === "invalid_profile",
  );
});

test("malformed profiles are refused without echoing what was entered", (t) => {
  const { ws } = setup(t);
  const base = { revision: 0, contact: CONTACT, addresses: [address()], defaultAddressId: null };
  const bad = {
    "no profile": null,
    "array profile": [],
    "string revision": { ...base, revision: "0" },
    "negative revision": { ...base, revision: -1 },
    "unknown top field": { ...base, cardNumber: "4242" },
    "unknown contact field": { ...base, contact: { ...CONTACT, ssn: "x" } },
    "contact not object": { ...base, contact: "Avery" },
    "bad email": { ...base, contact: { ...CONTACT, email: "leaky-value@nowhere" } },
    "bad phone": { ...base, contact: { ...CONTACT, phone: "call me 555" } },
    "control char": { ...base, contact: { ...CONTACT, name: "Avery\u202eExample" } },
    "too long": { ...base, contact: { ...CONTACT, name: "x".repeat(101) } },
    "addresses not array": { ...base, addresses: {} },
    "address not object": { ...base, addresses: ["100 Fixture Lane"] },
    "missing id": { ...base, addresses: [{ ...address(), id: undefined }] },
    "unknown address field": { ...base, addresses: [address({ lat: 1 })] },
    "missing line1": { ...base, addresses: [address({ line1: "  " })] },
    "missing city": { ...base, addresses: [address({ city: undefined })] },
    "three letter country": { ...base, addresses: [address({ country: "USA" })] },
    "unassigned country": { ...base, addresses: [address({ country: "ZZ" })] },
    "numeric field": { ...base, addresses: [address({ postalCode: 75001 })] },
    "bad postal code": { ...base, addresses: [address({ postalCode: "750/01" })] },
    "too many addresses": { ...base, addresses: Array.from({ length: 26 }, () => address()) },
    "default not text": { ...base, defaultAddressId: 7 },
    "default without addresses": { ...base, addresses: [], defaultAddressId: "x" },
  };
  for (const [name, profile] of Object.entries(bad))
    assert.throws(
      () => walletSaveProfile(ws, profile),
      (e) => e.code === "invalid_profile" && !/leaky-value|Fixture Lane/.test(e.message),
      name,
    );
  assert.equal(walletProfile(ws).revision, 0);
  assert.equal(ws.vault.list().length, 0);
});

test("the checkout summary says what is on file and never a contact or location value", (t) => {
  const { ws } = setup(t);
  assert.deepEqual(walletProfileSummary(ws), {
    contact: { hasName: false, hasEmail: false, hasPhone: false },
    addressCount: 0,
    addresses: [],
    defaultAddressId: null,
  });
  const one = walletSaveProfile(ws, { revision: 0, contact: { ...CONTACT, phone: "" }, addresses: [address()], defaultAddressId: null });
  const two = walletSaveProfile(ws, { ...one, addresses: [...one.addresses, address({ label: "Office", city: "Elsewhere" })] });
  const summary = walletProfileSummary(ws);
  assert.deepEqual(summary, {
    contact: { hasName: true, hasEmail: true, hasPhone: false },
    addressCount: 2,
    addresses: two.addresses.map(({ id, label }) => ({ id, label })),
    defaultAddressId: two.defaultAddressId,
  });
  const withoutIds = JSON.stringify(summary, (key, value) => (key === "id" || key === "defaultAddressId" ? undefined : value));
  assert.doesNotMatch(withoutIds, /Avery|example\.test|555|Fixture|Testville|Elsewhere|75001|"US"|"TX"/);
});

test("a locked vault or an unreadable entry is refused, and the entry is left as it is", (t) => {
  const { ws } = setup(t);
  ws.vault.put("not json", { label: "Wallet profile", kind: "wallet-profile", owner: "wallet-profile" }, "wallet-profile");
  for (const call of [() => walletProfile(ws), () => walletProfileSummary(ws), () => walletSaveProfile(ws, { revision: 0, contact: CONTACT, addresses: [], defaultAddressId: null })])
    assert.throws(call, (e) => e.code === "profile_unreadable");
  assert.equal(ws.vault.get("vault:wallet-profile"), "not json");

  ws.vault.locked = true;
  assert.throws(() => walletProfileSummary(ws), (e) => e.code === "vault_locked");
  assert.throws(() => walletProfile({}), (e) => e.code === "vault_unavailable");
});
