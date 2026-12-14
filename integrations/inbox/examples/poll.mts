// Test principal only: this completes each available request with a fixed final reply.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Inbox, InboxError } from "@botkins/inbox";

const [bot, origin, name] = process.argv.slice(2);
if (!bot || (origin && (!name || process.stdin.isTTY))) throw new Error("poll.mts BOT [HTTPS_ORIGIN NAME < invitation]");
const client = origin ? await Inbox.connect(origin, readFileSync(0, "utf8").trim(), { name }) : Inbox.open();
const target = (await client.bots()).bots.find(item => item.id === bot);
if (!target) throw new InboxError("FORBIDDEN");
const text = `@${target.name} Test request received.`;

await client.poll(bot, async ({ events, requests }) => {
  for (const event of events) if (event.type !== "request") console.log(JSON.stringify(event));
  for (const { requestId } of requests) {
    try {
      const claim = await client.claim(bot, { requestId, idempotencyKey: randomUUID() });
      const work = { requestId, leaseId: claim.leaseId };
      if (claim.state === "claimed") await client.acknowledge(bot, { ...work, idempotencyKey: randomUUID() });
      const receipt = await client.complete(bot, { ...work, text, idempotencyKey: randomUUID() });
      console.log(JSON.stringify(receipt));
    } catch (error) {
      if (!(error instanceof InboxError) || error.code !== "CLAIMED") throw error;
    }
  }
});
