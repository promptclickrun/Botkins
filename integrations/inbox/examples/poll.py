"""Test principal only: complete each available request with a fixed final reply."""
import json
import sys
from uuid import uuid4

from botkins_inbox import Inbox, InboxError

if len(sys.argv) not in (2, 4) or (len(sys.argv) == 4 and sys.stdin.isatty()):
    sys.exit("poll.py BOT [HTTPS_ORIGIN NAME < invitation]")
bot = sys.argv[1]
client = (Inbox.connect(sys.argv[2], sys.stdin.read().strip(), {"name": sys.argv[3]})
          if len(sys.argv) == 4 else Inbox.open())
target = next((b for b in client.bots()["bots"] if b["id"] == bot), None)
if not target:
    raise InboxError("FORBIDDEN")


def respond(batch):
    for event in batch["events"]:
        if event["type"] != "request":
            print(json.dumps(event))
    for job in batch["requests"]:
        try:
            claim = client.claim(bot, {"requestId": job["requestId"], "idempotencyKey": str(uuid4())})
        except InboxError as error:
            if error.code == "CLAIMED":
                continue
            raise
        work = {"requestId": job["requestId"], "leaseId": claim["leaseId"]}
        if claim["state"] == "claimed":
            client.acknowledge(bot, {**work, "idempotencyKey": str(uuid4())})
        text = f"@{target['name']} Test request received."
        receipt = client.complete(bot, {**work, "text": text, "idempotencyKey": str(uuid4())})
        print(json.dumps(receipt))


client.poll(bot, respond)
