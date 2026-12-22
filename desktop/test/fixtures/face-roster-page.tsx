// The page for test/face-roster-ui.test.mjs: Face Home with as many bots as it is asked for.
import { createRoot } from "react-dom/client";
import type { AvatarState } from "../../src/botkins";
import FaceHome, { type FaceEntry } from "../../src/face/FaceHome";
import "../../src/tokens.css";
import "../../src/agents.css";
import "../../src/style.css";
import "../../src/face/face.css";
import { faceColors, faceStatus, homePose, type FaceActivity } from "../../src/shared/face";

const HEADS = ["mallow", "orbit", "clover", "wisp", "ripple", "dune"];
const DOING: FaceActivity[] = ["working", "thinking", "idle", "waiting", "talking", "idle"];
const root = createRoot(document.getElementById("root")!);

Object.assign(window, {
  opened: [],
  show(count: number, patch: Record<string, FaceActivity> = {}, focusBot?: string, names: string[] = []) {
    const now = Date.now();
    const entries: FaceEntry[] = Array.from({ length: count }, (_, i) => {
      const id = "bot" + i, head = HEADS[i % 6];
      const activity = patch[id] ?? DOING[i % 6];
      // The sixth has been quiet for a long time: asleep.
      const status = faceStatus(activity, 0, i % 6 === 5 ? now - 90 * 86_400_000 : now, now);
      const bot = { id, name: names[i] ?? "Bot " + i, role: "Role " + i, look: { head, palette: "original" } } as FaceEntry["bot"];
      return { bot, colors: faceColors(bot.look!, "#888888"), status, pose: homePose(activity, status) as AvatarState };
    });
    root.render(<FaceHome entries={entries} open={(bot) => (window as any).opened.push(bot.id)} profile={() => {}} menu={() => {}} focusBot={focusBot} />);
  },
  clear: () => root.render(null),
});
