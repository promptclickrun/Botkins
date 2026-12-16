// Phone-specific pull request links, patches and state presentation.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import { patchRows } from "../link-host/pr-review.mjs";
import { pullRequestUrl } from "../link-host/pr-url.mjs";
import { diffLines, pullRequestLinksIn, pullRequestUrlOf, stateOf } from "../src/features/pane/pullRequest";

for (const platform of ["ios", "android"] as const) test(`${platform}: the PR pill opens one PR directly, lists several and clears on the next turn`, async t => {
  const pushed: unknown[] = [];
  const { usePullRequestPill } = phoneModule("../src/features/chat/PullRequestCard", {
    "expo-router": { router: { push: (target: unknown) => pushed.push(target) } },
    "lucide-react-native": { GitPullRequestArrow: "GitPullRequestArrow" },
    "react-native": { View: "View" }, "@/ui": { Chip: "Chip" },
    "@/state/link": {}, "@/state/store": {}, "@/state/hooks": {}, "../pane/pullRequestLook": {},
  }, platform);
  const one = "https://github.com/example/app/pull/1";
  const two = "https://github.com/example/app/pull/2";
  const Chat = ({ texts }: { texts: string[] }) => usePullRequestPill("chat", texts.map(text => ({ role: "user", text })));
  const chat = (texts: string[]) => el(Chat, { texts });
  const screen = await mount(chat([one]));
  t.after(screen.unmount);
  const pill = () => screen.root.root.findByType("Chip").props;
  assert.equal(pill().label, "PR");
  assert.equal(pill().accessibilityLabel, "Pull request");
  assert.equal(pill().accessibilityHint, "Opens this chat's pull request");
  pill().onPress();
  await act(() => screen.root.update(chat([`${one} ${two}`])));
  assert.equal(pill().label, "2 PRs");
  assert.equal(pill().accessibilityHint, "Shows this chat's pull requests");
  pill().onPress();
  assert.deepEqual(pushed, [
    { pathname: "/chat/pane", params: { chatId: "chat", pull: one } },
    { pathname: "/chat/pane", params: { chatId: "chat", pulls: "1" } },
  ]);
  await act(() => screen.root.update(chat([one, "Next turn"])));
  assert.equal(screen.root.toJSON(), null);
});

test("the phone's re-export is the shared logic", () => {
  assert.equal(stateOf({ state: "open", draft: true }), "draft");
});

test("the card's link rule matches the computer's own pull request URL rule", () => {
  for (const value of ["https://github.com/a/b/pull/1", "https://github.com/a/b/pull/1/files", "https://github.com/a/../pull/1", "https://github.com/a/b/pull/0", "http://github.com/a/b/pull/2", "https://github.com/a/b/pull/3#x"])
    assert.deepEqual(pullRequestUrlOf(value), pullRequestUrl(value), value);
  assert.deepEqual(pullRequestLinksIn(["https://github.com/a/b/pull/1 https://github.com/a/b/pull/2"], 1), ["https://github.com/a/b/pull/2"]);
});

test("diff lines carry numbers, a bar, colored code and word marks, ready for a recycling list", () => {
  const patch = "@@ -1,3 +1,3 @@\n const a = 1;\n-return total + tax;\n+return total - tax;\n\\ No newline at end of file";
  const lines = diffLines(patchRows(patch), (code) => [{ text: code.slice(0, 5), scope: "keyword" }, { text: code.slice(5) }]);
  assert.deepEqual(lines.map((line) => [line.kind, line.old, line.next]), [["hunk", null, null], ["context", 1, 1], ["del", 2, null], ["add", null, 2], ["meta", null, null]]);
  assert.deepEqual(lines[2].parts.map((part) => [part.text, !!part.changed]), [["return total ", false], ["+", true], [" tax;", false]]);
  assert.deepEqual(lines[3].parts.map((part) => [part.text, !!part.changed]), [["return total ", false], ["-", true], [" tax;", false]]);
  assert.equal(lines[1].parts.map((part) => part.text).join(""), "const a = 1;", "the sign is not part of the code");
  assert.equal(lines[0].parts[0].text, "@@ -1,3 +1,3 @@");
  assert.ok(lines.every((line, index) => line.key === String(index)));
});

test("a 3,000-line patch is turned into rows quickly and without coloring when told not to", () => {
  const patch = "@@ -1,1500 +1,1500 @@\n" + Array.from({ length: 1500 }, (_, i) => "-let v" + i + " = " + i + ";").join("\n") + "\n" + Array.from({ length: 1500 }, (_, i) => "+let v" + i + " = " + (i * 2) + ";").join("\n");
  const started = performance.now();
  const lines = diffLines(patchRows(patch), () => null);
  assert.equal(lines.length, 3001);
  assert.ok(performance.now() - started < 1500, "fast enough to build on open");
});
