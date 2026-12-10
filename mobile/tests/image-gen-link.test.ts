// Image generation through the link, end to end against the demo computer ("image-gen-v1";
// docs/link-contract.md, "Image generation"): `image` makes a picture slowly (the item is working
// with the provider's progress, then done in place with a picture the computer resolves), `image
// fail` fails like a provider that is down, and Try again makes it again in the same item. The
// settings calls answer with no key, and the link refuses calls of the wrong shape.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { REMOTE_METHODS, remoteArgs } from "../link-host/methods.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { OWNER_DEVICE_ONLY, TEAM_METHODS } from "../link-host/team.mjs";
import { imageGenView } from "../src/features/chat/imageGen";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import type { ChatDetail, ImageSettings, Run } from "../src/link/types";

const real = fetch as unknown as FetchLike;
const folders: string[] = [];
const links: { stop(): unknown }[] = [];
after(async () => {
  for (const link of links) await link.stop();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

/** `speed` scales the demo's waits. A test that must see a state between two steps runs slower, so a busy
 * machine (whose link may send two quick changes as one) still shows it for a few hundred milliseconds. */
async function demo({ speed = 0.01 }: { speed?: number } = {}) {
  const backend = new MockBackend({ speed });
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-images-demo-")));
  folders.push(dir);
  const link = new LinkHost({ dir, backend, port: 0, extraHosts: ["127.0.0.1"], relay: false });
  links.push(link);
  await link.setEnabled(true);
  const paired = await pair(real, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "Owner phone", platform: "ios" });
  const parts: Record<string, unknown> = {};
  const client = new LinkClient(paired, { fetch: real, onParts: (next) => void Object.assign(parts, next), onState() {} });
  client.start();
  links.push(client);
  const chat = (backend.state.chats as { id: string; botId: string }[]).find((one) => one.botId === "bot-patch") ?? backend.state.chats[0];
  client.watch([chat.id]);
  const call = <T,>(method: string, ...args: unknown[]) => client.call<T>(method, ...args);
  const until = async <T,>(read: () => T | undefined, what: string, ms = 8000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const value = read();
      if (value) return value;
      if (Date.now() > end) throw new Error("Timed out waiting for " + what);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  };
  return { backend, link, client, chat, call, parts, until };
}

/** The newest run the link sent for the chat, as the phone holds it: the turn under way, else the newest finished one in the chat's page. */
function runOf(parts: Record<string, unknown>, chatId: string): Run | undefined {
  const working = parts["run:" + chatId] as Run | null | undefined;
  if (working?.status === "Working") return working;
  const page = parts["chat:" + chatId] as ChatDetail | null | undefined;
  return page?.runs?.filter((run) => run.images?.length).at(-1) ?? working ?? undefined;
}

test("the calls are the link's, of the right people, and cut to their shape", () => {
  for (const method of ["images.settings", "images.set", "images.setKey", "images.test", "images.retry"]) assert.ok(REMOTE_METHODS.has(method), method);
  assert.equal(TEAM_METHODS["images.set"], "owner");
  assert.equal(TEAM_METHODS["images.setKey"], "owner");
  assert.deepEqual(TEAM_METHODS["images.retry"], ["agents", "chat"]);
  assert.ok(OWNER_DEVICE_ONLY.has("images.setKey"), "a gadget never sets a key");
  assert.deepEqual(remoteArgs("images.set", [{ provider: "fal", aspect: "16:9", models: { fal: "fal-ai/flux/dev" } }]), [{ provider: "fal", aspect: "16:9", models: { fal: "fal-ai/flux/dev" } }]);
  assert.throws(() => remoteArgs("images.set", [{ provider: "midjourney" }]), /image provider/);
  assert.throws(() => remoteArgs("images.set", [{ hack: 1 }]), /don't take/);
  assert.throws(() => remoteArgs("images.set", [{ servers: { openai: "https://x.test" } }]), /Unknown image provider/);
  assert.throws(() => remoteArgs("images.setKey", ["chatgpt", "k"]), /takes no key/);
  assert.deepEqual(remoteArgs("images.setKey", ["fal", null]), ["fal", null]);
  assert.throws(() => remoteArgs("images.retry", ["c1", "", "g"]), /picture/);
});

test("the demo computer: settings with no key in them, a key in and never out, and a test picture", async () => {
  const { call, backend } = await demo();
  assert.ok(backend.capabilities.includes("image-gen-v1"));
  const settings = await call<ImageSettings>("images.settings");
  assert.equal(settings.provider, "openai");
  assert.equal(settings.ready, true);
  assert.equal(settings.providers.length, 8);
  assert.match(settings.providers.find((p) => p.id === "chatgpt")!.needs!, /Model providers › Codex/);
  const after = await call<ImageSettings>("images.setKey", "fal", "fal-demo-secret-123456");
  assert.equal(after.providers.find((p) => p.id === "fal")!.hasKey, true);
  assert.ok(!JSON.stringify(after).includes("fal-demo-secret-123456"));
  const changed = await call<ImageSettings>("images.set", { provider: "fal", aspect: "3:2" });
  assert.equal(changed.provider, "fal");
  assert.equal(changed.aspect, "3:2");
  const made = await call<{ ok: boolean; image?: { base64?: string } }>("images.test");
  assert.equal(made.ok, true);
  assert.ok(made.image?.base64, "a small test picture comes back to be shown");
});

test("`image`: the item works with the provider's progress at its own shape, then the picture takes its place", async () => {
  // Each progress step lasts 180 ms here (1,800 ms at full speed), not 18: long enough to be seen.
  const { call, chat, parts, until } = await demo({ speed: 0.1 });
  await call("send", chat.id, "Make me an image of a fox");
  const working = await until(() => runOf(parts, chat.id)?.images?.find((job) => job.status === "working" && job.progress), "the item's progress");
  assert.equal(working.width, 3);
  assert.equal(working.height, 2);
  assert.match(working.progress!, /In queue|Making the image/);
  const view = imageGenView(working, { runWorking: true, reducedMotion: false });
  assert.equal(view.state, "working");
  assert.equal(view.aspect, 1.5);
  const id = working.id;
  const done = await until(() => {
    const run = runOf(parts, chat.id);
    const job = run?.images?.find((one) => one.id === id);
    return job?.status === "done" ? { run, job } : undefined;
  }, "the picture");
  assert.equal(done.job.images!.length, 1);
  assert.equal(done.job.progress, undefined);
  const path = done.job.images![0].path;
  const resolved = await call<{ items: ({ id: string; kind: string } | null)[] }>("artifacts.resolve", { chatId: chat.id, paths: [path] });
  assert.equal(resolved.items[0]?.kind, "image", "the picture is the chat's artifact, read the way any picture is");
  const held = await call<ChatDetail | null>("link.messages", chat.id, 0, 20);
  assert.ok(held, "the chat's page");
});

test("`image fail`: the failure takes the grid's place, and Try again makes it in the same item", async () => {
  const { call, chat, parts, until } = await demo();
  await call("send", chat.id, "Make me an image fail please");
  const failed = await until(() => runOf(parts, chat.id)?.images?.find((job) => job.status === "failed"), "the failure");
  assert.equal(failed.failure?.kind, "provider");
  assert.match(failed.failure?.detail ?? "", /HTTP 503/);
  const run = await until(() => (runOf(parts, chat.id)?.status !== "Working" ? runOf(parts, chat.id) : undefined), "the turn's end");
  const view = imageGenView(run!.images![0], { runWorking: false, reducedMotion: true });
  assert.equal(view.state, "failed");
  assert.equal(view.title, "The image service failed");
  assert.equal(view.retry, true);
  assert.equal(view.animate, false);
  assert.deepEqual(await call("images.retry", chat.id, run!.id, failed.id), { ok: true });
  const again = await until(() => runOf(parts, chat.id)?.images?.find((job) => job.id === failed.id && job.status === "done"), "the picture made again");
  assert.equal(again.again, undefined);
  assert.equal(runOf(parts, chat.id)!.images!.length, 1, "the same item, not a new one");
  await assert.rejects(call("images.retry", chat.id, run!.id, failed.id), /was made/);
});
