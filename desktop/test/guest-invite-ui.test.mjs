// Channel > Invite > Guest link on the computer (src/face/GuestInvite.tsx): make, preview, change and turn off a link,
// at a wide and a narrow window. GUEST_SHOTS=<folder> also saves a picture of each screen, light and dark.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

const SHOTS = process.env.GUEST_SHOTS;
const DAY = 24 * 60 * 60_000;

test("Invite > Guest link: make, copy once, preview, edit and turn off", { timeout: 120_000 }, async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import './style.css';
        import './face/face.css';
        import './face/faceTokens.css';
        import { faceColors } from './shared/face';
        import { FacePage } from './face/FacePage';
        import { GuestInvite, useChannelGuests } from './face/GuestInvite';
        const Guests = () => <output>{useChannelGuests('shop').map((g) => g.name).join()}</output>;
        createRoot(document.getElementById('app')).render(<div style={{ height: '100vh' }}><FacePage title="Bike shop" back={{ label: 'Channels', go: () => { window.left = true; } }} accent={faceColors({ head: 'pip', palette: 'original' }, '#8a9df0')}><GuestInvite channel={{ id: 'shop', name: 'Bike shop' }} /> <Guests /></FacePage></div>);`,
      loader: "tsx", resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    },
    // Avatars come from Vite's kit (virtual:botkins-kit); this dialog draws none.
    plugins: [{
      name: "no-avatar-kit",
      setup(b) {
        b.onResolve({ filter: /^\.\.?\/(Avatar|botkins)$/ }, (args) => ({ path: args.path, namespace: "no-avatar" }));
        b.onLoad({ filter: /.*/, namespace: "no-avatar" }, () => ({
          contents: "export const lookOf = () => ({ head: 'mallow', palette: 'original' }); export const colorOf = () => '#ffc4d7'; export const BotAvatar = () => null, hasHead = () => false, activityLabel = () => '', botActivity = () => 'idle', chatActivity = () => 'idle';",
          loader: "js",
        }));
      },
    }],
    bundle: true, write: false, jsx: "automatic", outdir: "out", loader: { ".ttf": "dataurl", ".png": "empty", ".svg": "empty", ".webp": "empty", ".woff2": "dataurl" },
  });
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 820 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => route.abort());
  await page.route("https://localhost/", (route) => route.fulfill({ contentType: "text/html", body: '<html lang="en"><body><main id="app"></main></body></html>' }));
  await page.goto("https://localhost/");

  // The computer, as desktop/guests.mjs answers.
  let links = [];
  let ready = true;
  let refuse = "";
  const calls = [];
  const host = {
    guestLinks: () => ({ links, ready }),
    createGuestLink: (_channel, input) => {
      const link = { id: "l" + links.length, name: input.name, access: input.access, state: "on", createdAt: Date.now(), expiresAt: input.expiresAt, guests: [] };
      links = [link, ...links];
      return { link, url: "https://relay.example/g#aaaa.bbbb.cccc.dddd" };
    },
    updateGuestLink: (_channel, id, patch) => ((links = links.map((l) => (l.id === id ? { ...l, ...patch } : l))), links.find((l) => l.id === id)),
    turnOffGuestLink: (_channel, id) => host.updateGuestLink("", id, { state: "off", offAt: Date.now() }),
    renewGuestLink: (_channel, id) => ({ link: host.updateGuestLink("", id, { state: "on", expiresAt: Date.now() + 7 * DAY }), url: "https://relay.example/g#new" }),
    previewGuests: () => ({
      channel: { title: "Bike shop", purpose: "Everything for opening day." }, bots: [{ name: "Pip" }],
      messages: [{ id: "1", by: { kind: "person", name: "Owner" }, text: "We open Monday at 9.", at: 1 }, { id: "2", by: { kind: "guest", name: "Sam" }, text: "I'll bring coffee", at: 2 }],
      files: [{ id: "f", name: "floor-plan.txt", size: 19 }], wiki: [{ id: "w", title: "Opening plan", summary: "" }], notes: [{ id: "n", kind: "decision", text: "Open on Monday at 9", by: "Pip" }],
    }),
  };
  await page.exposeFunction("hostCall", (name, args) => {
    if (name !== "guestLinks") calls.push([name, ...args]);
    if (refuse && name !== "guestLinks") return { refused: refuse };
    return { ok: host[name](...args) };
  });
  await page.evaluate(() => {
    window.botkins = new Proxy({}, { get: (_t, name) => async (...args) => {
      const { ok, refused } = await window.hostCall(String(name), args);
      if (refused) throw new Error(refused);
      return ok;
    } });
  });
  await page.addStyleTag({ content: outputFiles.find((file) => file.path.endsWith(".css")).text });
  await page.addScriptTag({ content: outputFiles.find((file) => file.path.endsWith(".js")).text });
  const shot = async (name) => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.screenshot({ path: join(SHOTS, name + "-" + theme + ".png") });
    }
  };
  const dialog = page.getByRole("dialog");
  const button = (name) => dialog.getByRole("button", { name, exact: true });

  // A new link: 7 days and read and write unless changed. Preview keeps what was typed.
  await page.getByRole("button", { name: "Guest link" }).click();
  await dialog.getByRole("heading", { name: "New guest link" }).waitFor();
  assert.equal(await dialog.getByRole("radio", { name: /Read and write/ }).isChecked(), true);
  assert.equal(await dialog.getByRole("radio", { name: "7 days" }).isChecked(), true);
  await dialog.getByLabel(/Who is it for/).fill("Maya");
  await shot("owner-new");
  await button("Preview").click();
  await dialog.getByText("I'll bring coffee").waitFor();
  assert.match(await dialog.textContent(), /2 messages, 1 wiki page, 1 note, 1 file/);
  await shot("owner-preview");
  await button("Back").click();
  assert.equal(await dialog.getByLabel(/Who is it for/).inputValue(), "Maya");

  // A refusal is said, and nothing typed is lost.
  refuse = "This channel has 20 guest links. Turn one off first.";
  await button("Make link").click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.getByLabel(/Who is it for/).inputValue(), "Maya");
  refuse = "";
  await button("Make link").click();
  await dialog.getByRole("heading", { name: "Your guest link" }).waitFor();
  assert.equal(await dialog.getByLabel("Guest link").inputValue(), "https://relay.example/g#aaaa.bbbb.cccc.dddd");
  const [name, channel, input] = calls.at(-1);
  assert.deepEqual([name, channel, input.name, input.access], ["createGuestLink", "shop", "Maya", "write"]);
  assert.ok(Math.abs(input.expiresAt - Date.now() - 7 * DAY) < 60_000);
  await shot("owner-made");

  // The list, with who came. The address is not in it any more.
  links = links.map((l) => ({ ...l, lastVisitAt: Date.now() - 5 * 60_000, guests: [{ id: "g", name: "Maya", lastVisitAt: Date.now() }] }));
  await button("Back").click();
  assert.doesNotMatch(await dialog.textContent(), /relay\.example/);
  await dialog.getByText(/Reads and writes · ends on/).waitFor();
  await button("Edit Maya").click();
  await dialog.getByRole("radio", { name: /Read only/ }).check();
  await button("Save").click();
  await dialog.getByText(/Reads only/).waitFor();
  assert.deepEqual(calls.at(-1), ["updateGuestLink", "shop", "l0", { name: "Maya", access: "read" }], "the expiry stays unless it was changed");
  assert.equal(await page.locator("output").textContent(), "Maya");
  await page.setViewportSize({ width: 420, height: 720 });
  assert.ok(await page.evaluate(() => document.querySelector("dialog").scrollWidth <= document.querySelector("dialog").clientWidth));
  await shot("owner-list");
  // A working link gets a new address only after the owner has read what that ends.
  await button("Make a new link for Maya").click();
  await dialog.getByText(/The old address stops working at once/).waitFor();
  await shot("owner-new-address");
  await button("Back").click();
  assert.equal(calls.at(-1)[0], "updateGuestLink");
  await button("Make a new link for Maya").click();
  await button("New address").click();
  await dialog.getByRole("heading", { name: "Your guest link" }).waitFor();
  assert.deepEqual(calls.at(-1), ["renewGuestLink", "shop", "l0"]);
  await button("Back").click();
  // Turning off asks first: Cancel and Escape leave the link, and the list, as they were.
  const sure = page.getByRole("dialog", { name: "Turn off this link?" });
  await button("Turn off Maya").click();
  await sure.getByText(/loses access to this channel/).waitFor();
  await shot("owner-turn-off");
  await sure.getByRole("button", { name: "Cancel" }).click();
  await sure.waitFor({ state: "detached" });
  await button("Turn off Maya").click();
  await sure.waitFor();
  await page.keyboard.press("Escape");
  await sure.waitFor({ state: "detached" });
  assert.equal(await dialog.count(), 1, "Escape closes the question, not the list under it");
  assert.equal(calls.at(-1)[0], "renewGuestLink");
  await button("Turn off Maya").click();
  await sure.getByRole("button", { name: "Turn off", exact: true }).click();
  await dialog.getByText(/turned off/).waitFor();
  assert.deepEqual(calls.at(-1), ["turnOffGuestLink", "shop", "l0"]);
  assert.equal(await page.locator("output").textContent(), "", "a guest whose link is off is no member");

  // A link a bot made waits for the owner to take its address.
  links = [{ ...links[0], state: "on", waiting: true, guests: [], name: "Sam", lastVisitAt: undefined }];
  await button("Done").click();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByRole("button", { name: "Guest links (1)" }).click();
  await dialog.getByText(/ready to send/).waitFor();
  await button("Get the link for Sam").click();
  await dialog.getByRole("heading", { name: "Your guest link" }).waitFor();
  assert.equal(calls.at(-1)[0], "renewGuestLink");
  links = links.map((l) => ({ ...l, state: "off" }));

  // Without the relay nothing can be made, and the page says why.
  ready = false;
  await button("Done").click();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByRole("button", { name: "Guest link" }).click();
  await dialog.getByText(/the relay, and it is off/).waitFor();
  assert.equal(await button("New link").isDisabled(), true);
  await page.keyboard.press("Escape");
  assert.equal(await dialog.count(), 0);
  assert.equal(await page.evaluate(() => window.left), undefined, "Escape closes the dialog, not the page");
  assert.deepEqual(errors, []);
});
