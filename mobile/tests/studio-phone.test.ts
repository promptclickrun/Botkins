import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { act, createElement } from "react";
import { redirectSystemPath } from "../src/app/+native-intent";
import { clearDraft, fileIntent, pendingDraft, samplePreview, studioLink } from "../src/features/market/recipeIntent";
import { scopeId } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";

const recipe = {
  ...JSON.parse(readFileSync(new URL("../../desktop/desktop/a2ui-recipes/flight-status.recipe.json", import.meta.url), "utf8")),
  id: "local/flight-status", author: { id: "local", name: "You" }, title: "Flight to Montréal ✈",
};
const raw = JSON.stringify(recipe);
const encode = (text: string) => Buffer.from(text).toString("base64url");
function request(path: string) {
  const route = redirectSystemPath({ path, initial: true });
  assert.match(route, /^\/market\/recipe-review\?request=\d+$/);
  return route.split("=")[1];
}

test("Studio links round-trip UTF-8 without putting JSON in navigation, and a stale back stack cannot recover another request", () => {
  const id = request(`botkins://recipe/import#${encode(raw)}`);
  assert.deepEqual(pendingDraft(id), { raw });
  assert.equal(studioLink(recipe), `https://botkins.app/studio#recipe=${encode(raw)}`);
  const next = fileIntent("flight.recipe.json", raw).split("=")[1];
  assert.equal(pendingDraft(id), undefined);
  clearDraft(id);
  assert.deepEqual(pendingDraft(next), { raw });
  clearDraft(next);
  assert.equal(pendingDraft(next), undefined);
  assert.throws(() => fileIntent("flight.json", raw));
  assert.throws(() => fileIntent("flight.recipe.json", " ".repeat(98305)));
  assert.throws(() => samplePreview(JSON.stringify({ ...recipe, workflow: { onAction: "resume" } })));
});

test("reject malformed, ambiguous or privileged handoffs", () => {
  for (const suffix of ["import", "import?raw=abc", "import#%%%", "import#e30=", "import#e31", "import#_w", "import#" + "a".repeat(140000),
    "design#" + encode('{"prompt":"a","prompt":"b","recipe":{}}'),
    "design#" + encode(JSON.stringify({ prompt: "test", recipe, botIds: ["target"] })),
    "design#" + encode(JSON.stringify({ prompt: " ", recipe }))]) {
    assert.ok("error" in pendingDraft(request("botkins://recipe/" + suffix))!);
  }
});

async function screen({ prompt, member = false, supported = true, prior = false }: { prompt?: string; member?: boolean; supported?: boolean; prior?: boolean } = {}) {
  const id = request(prompt ? `botkins://recipe/design#${encode(JSON.stringify({ prompt, recipe }))}` : `botkins://recipe/import#${encode(raw)}`);
  const calls: unknown[][] = [];
  const copies: string[] = [];
  let confirm: Function | undefined;
  let version = 0;
  const { RecipeReviewPage } = phoneModule("../src/features/market/RecipeReview", {
    "expo-clipboard": { setStringAsync: async (message: string) => { copies.push(message); return true; } },
    "expo-router": { useLocalSearchParams: () => ({ request: id }), router: { canGoBack: () => true } },
    "react-native": { View: "View", Alert: { alert: (_title, _text, buttons) => { confirm = buttons[1].onPress; } } },
    "@/features/chat/A2uiSurface": { A2uiSurface: "Surface" },
    "@/state/hooks": {
      useBots: () => [{ id: scopeId("other", "a"), name: "Wrong" }, { id: scopeId("studio", "b"), name: "Right" }],
      useHostCapability: (cap: string) => supported && ["a2ui-recipe-drafts-v1", "a2ui-recipe-workflows-v1"].includes(cap), useHostMember: () => member,
      useListHostMeta: () => ({ name: "Studio" }),
    },
    "@/state/store": { useApp: (select: Function) => select({ unified: true, pairing: { serverId: "other" }, settingsHostId: "studio", synced: true }) },
    "@/state/link": { callHost: async (...args: unknown[]) => {
      calls.push(args);
      if (args[1] === "market.recipeDraftPreview") return { envelope: recipe, reviewToken: `token${++version}`, sha256: "new", existingSha256: `old${version}`,
        ...(prior && { existingPreferences: { botIds: ["b"], usage: "Use for flights" } }),
        workflowChoices: { events: [{ source: "check", event: "request_flow" }], workflows: [{ id: "wf", name: "Check flights" }] } };
      if (version === 1) throw new Error("Changed on computer");
      return { id: recipe.id, sha256: "new" };
    } },
    "@/ui": { Button: "Button", Field: "Field", Group: "Group", Page: "Page", Row: "Row", T: "Text", Loading: "Loading", space: {} },
    "./data": { loadRecipes: async () => {}, recipeHost: (state) => state.settingsHostId },
  });
  const view = await mount(createElement(RecipeReviewPage));
  const root = view.root.root;
  return { ...view, calls, copies, root, confirm: () => act(async () => { await confirm!(); }),
    press: (title: string) => act(async () => { await root.findByProps({ title }).props.onPress(); }) };
}

test("reviewing a replacement keeps the existing bot selection and private guidance", async () => {
  const s = await screen({ prior: true });
  await s.press("Check recipe");
  assert.equal(s.root.findByProps({title:"Limit to selected bots"}).props.toggled, true);
  assert.equal(s.root.findByProps({title:"Right"}).props.toggled, true);
  assert.equal(s.root.findByType("Field").props.value, "Use for flights");
  await s.unmount();
});

test("rich preview stays local, replacement needs confirmation and a new token after a conflict", async () => {
  const s = await screen();
  const props = s.root.findByType("Surface").props;
  assert.ok(props.preview && props.rich);
  assert.deepEqual(props.surface.dataModel, recipe.sampleData);
  assert.deepEqual(s.calls, []);
  await s.press("Check recipe");
  assert.deepEqual(s.calls[0], ["studio", "market.recipeDraftPreview", raw]);
  await act(async () => s.root.findByProps({ title: "Limit to selected bots" }).props.onToggle(true));
  assert.equal(s.root.findByProps({ title: "Replace recipe" }).props.disabled, true);
  assert.equal(s.root.findAllByProps({ title: "Wrong" }).length, 0);
  await act(async () => s.root.findByProps({ title: "Right" }).props.onToggle(true));
  await act(async () => s.root.findByType("Field").props.onChangeText(" Flights "));
  await s.press("Replace recipe");
  assert.equal(s.calls.length, 1);
  await s.confirm();
  assert.equal(s.root.findAllByProps({ title: "Replace recipe" }).length, 0);
  await s.press("Review again");
  await s.press("Replace recipe");
  await s.confirm();
  assert.deepEqual(s.calls[3], ["studio", "market.recipeDraftInstall", "token2", { ifMatch: "old2", usage: "Flights", botIds: ["b"] }]);
  assert.ok(s.root.findByProps({ title: "Done" }));
  await s.unmount();
});

test("a phone owner chooses a button and workflow only after review and stale choices do not carry over", async () => {
  const s = await screen();
  assert.equal(s.root.findAllByProps({ title: "request_flow" }).length, 0);
  await s.press("Check recipe");
  assert.equal(s.root.findByProps({ title: "No workflow" }).props.value, "Selected");
  await s.press("request_flow");
  assert.equal(s.root.findByProps({ title: "Replace recipe" }).props.disabled, true);
  await s.press("Check flights");
  await s.press("Replace recipe");
  assert.equal(s.calls.length, 1);
  await s.confirm();
  assert.deepEqual(s.calls[1], ["studio", "market.recipeDraftInstall", "token1", {
    ifMatch: "old1", workflow: { source: "check", event: "request_flow", workflowId: "wf" },
  }]);
  await s.press("Review again");
  assert.equal(s.root.findByProps({ title: "No workflow" }).props.value, "Selected");
  assert.equal(s.root.findAllByProps({ title: "Check flights" }).length, 0);
  await s.unmount();
});

test("design copy is explicit, never installs or sends, and nonowners and old hosts cannot import", async () => {
  const s = await screen({ prompt: "Change title" });
  assert.deepEqual(s.copies, []);
  await s.press("Copy prompt and recipe");
  assert.match(s.copies[0], /Change title/);
  assert.ok(s.copies[0].endsWith(raw));
  assert.deepEqual(s.calls, []);
  await s.unmount();
  for (const options of [{ member: true }, { supported: false }]) {
    const blocked = await screen(options);
    assert.equal(blocked.root.findAllByType("Button").length, 0);
    assert.deepEqual(blocked.calls, []);
    await blocked.unmount();
  }
});

test("Marketplace imports the picked file and shares or edits only the reviewed host copy", async () => {
  const routes: string[] = [];
  const links: string[] = [];
  const shares: object[] = [];
  const notices: string[] = [];
  const preview = { ...recipe, installed: true, identicalInstalled: true, recipe, surface: samplePreview(raw).surface };
  let exported = recipe;
  let confirm: Function | undefined;
  const { RecipesPage, RecipeDetailPage } = phoneModule("../src/features/market/Recipes", {
    "expo-router": { useLocalSearchParams: () => ({ id: recipe.id }), router: { push: (href: string) => routes.push(href) } },
    "expo-file-system": {}, "lucide-react-native": {},
    "react-native": { View: "View", Platform: { OS: "ios" }, Linking: { openURL: async (url: string) => links.push(url) },
      Alert: { alert: (_title, _body, buttons) => { confirm = buttons[1].onPress; } } },
    "@/features/chat/A2uiSurface": { A2uiSurface: "Surface" },
    "@/state/files": { pickTextFile: async () => ({ name: "example.recipe.json", text: raw }), shareFile: async (file) => shares.push(file) },
    "@/state/link": { api: { "market.recipePreview": async () => preview }, callHost: async (...args) => {
      assert.deepEqual(args, ["studio", "market.recipeDraftExport", recipe.id]);
      return exported;
    } },
    "@/state/store": { showToast: (message: string) => notices.push(message) },
    "@/ui": { Button: "Button", Group: "Group", Loading: "Loading", Page: "Page", Row: "Row", T: "Text", radius: {}, space: {}, useTheme: () => ({ colors: {} }) },
    "./parts": { SearchField: "Search" }, "./RecipeReview": { useStudioHost: () => ({ host: "studio", member: false }) },
    "./data": { useRecipes: () => ({ supported: true, allowed: true, recipes: [] }) },
  });
  const list = await mount(createElement(RecipesPage));
  await act(async () => list.root.root.findByProps({ title: "Import recipe" }).props.onPress());
  assert.deepEqual(pendingDraft(routes[0].split("=")[1]), { raw });
  await list.unmount();
  const detail = await mount(createElement(RecipeDetailPage));
  const press = (title: string) => act(async () => { detail.root.root.findByProps({ title }).props.onPress(); });
  await press("Export recipe");
  assert.deepEqual(shares, [{ name: "flight-status.recipe.json", text: raw }]);
  await press("Edit in Card Studio");
  assert.deepEqual(links, []);
  await act(async () => { confirm!(); });
  assert.deepEqual(links, [studioLink(recipe)]);
  exported = { ...recipe, title: "Changed" };
  await press("Export recipe");
  assert.equal(shares.length, 1);
  assert.match(notices[0], /changed/);
  await detail.unmount();
});

test("chat keeps the original file action and offers explicit review only for recipe attachments", async () => {
  const reviewed: string[] = [];
  const { Attachment } = phoneModule("../src/features/artifacts/ArtifactBits", {
    "../chat/GifMedia": {},
    "expo-image": {}, "lucide-react-native": { FileText: "FileText", FileCode: "FileCode" }, "react-native": { View: "View" },
    "@/state/files": {}, "@/state/hooks": { useMember: () => false },
    "@/ui": { Button: "Button", T: "Text", Tap: "Tap", radius: {}, space: {}, useTheme: () => ({ colors: {} }) },
    "./NativeVideo": {}, "./data": { reviewRecipeAttachment: async ({ id }) => reviewed.push(id) },
  });
  for (const name of ["example.json", "example.recipe.json"]) {
    const view = await mount(createElement(Attachment, { artifact: { name, id: name, kind: "text" } }));
    assert.equal(view.root.root.findByType("Tap").props.accessibilityLabel, `Open ${name}`);
    if (name === "example.json") assert.equal(view.root.root.findAllByType("Button").length, 0);
    else await act(async () => view.root.root.findByProps({ title: "Review recipe" }).props.onPress());
    await view.unmount();
  }
  assert.deepEqual(reviewed, ["example.recipe.json"]);
});

test("a link to a removed Marketplace page opens the Marketplace", () => {
  for (const path of ["botkins:///market/skills", "botkins://market/skills?open=a%2Fb%2Fc", "/market/skills", "botkins:///market/pi", "/market/pi?name=x"])
    assert.equal(redirectSystemPath({ path, initial: true }), "/market", path);
  assert.equal(redirectSystemPath({ path: "/market/skillset", initial: true }), "/market/skillset");
});
