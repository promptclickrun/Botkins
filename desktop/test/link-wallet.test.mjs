import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LinkWallet } from "../desktop/link-wallet.mjs";

test("sparse acknowledgements require an independent matching Link read without credentials", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-wallet-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = { credentialType: "card", test: true, amount: 2500, currency: "usd", merchantName: "Shop",
    merchantUrl: "https://shop.example", context: "Test checkout for an order of one printed book, picked up in store, with a total of twenty-five dollars." };
  const full = { id: "lsrq_one", status: "pending_approval", amount: input.amount, currency: "usd",
    credential_type: "card", merchant_url: input.merchantUrl };
  let ack = { id: full.id };
  let response = full;
  let duplicate = false;
  const reads = [];
  const wallet = new LinkWallet({ dir, vault: {}, log() {}, fetch: async (url, { method }) => {
    if (method === "POST") return duplicate
      ? Response.json({ error: { duplicate_spend_request: ack } }, { status: 409 }) : Response.json(ack);
    reads.push(new URL(url));
    return Response.json(response);
  } });
  wallet.getAccessToken = async () => "fixture";
  wallet.getUserInfo = async () => ({ agent_wallet_step_up: { status: "complete" } });
  const create = () => wallet.createSpendRequest(input);
  assert.deepEqual((await create()).request, full);
  for (const override of [{ id: "lsrq_other" }, { amount: 3000 }, { currency: undefined }, { livemode: true }]) {
    response = { ...full, ...override };
    await assert.rejects(create, { code: "spend_request_terms_mismatch" });
  }
  response = full;
  ack = { id: full.id, amount: 100 };
  await assert.rejects(create, { code: "spend_request_terms_mismatch" });
  duplicate = true;
  ack = { id: full.id, test: true };
  await assert.rejects(create, { code: "duplicate_spend_request_conflict" });
  response = { ...full, test: true };
  assert.equal((await create()).duplicate, true);
  assert.equal(reads.length, 8);
  for (const url of reads) assert.equal(url.pathname + url.search, "/spend_requests/lsrq_one");
});
