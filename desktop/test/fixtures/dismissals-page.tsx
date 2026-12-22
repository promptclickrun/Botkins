// The page test/dismissals.test.mjs drives: every bot's list, and the window's own bar for what no bot carries.
import { createRoot } from "react-dom/client";
import "../../src/style.css";
import "../../src/face/faceTokens.css";
import { colorOf, lookOf } from "../../src/botkins";
import { attentionOf } from "../../src/face/attention";
import { Dismissed, DismissButton } from "../../src/face/Dismissed";
import { FaceAttention } from "../../src/face/FaceAttention";
import { faceColors } from "../../src/shared/face";
import type { Bot, State } from "../../src/types";
import { useDismissals } from "../../src/useDismissals";
import { useInboxDay } from "../../src/useInboxDay";

const none = () => {};
function App({ state, bots }: { state: State; bots: Bot[] }) {
  const by = useDismissals(state, useInboxDay());
  const { all, attentionFor, dismissedFor } = attentionOf(state, bots, undefined, by.hides);
  return (
    <>
      <output>{all.length}</output>
      {bots.map((bot) => (
        <FaceAttention key={bot.id} state={state} bot={bot} items={attentionFor(bot.id)} dismissed={dismissedFor(bot.id)} dismissals={by}
          colors={faceColors(lookOf(bot), colorOf(bot))} openThread={none} openTask={none} fail={none} />
      ))}
      {all.filter((item) => !item.botId).map((item) => <DismissButton key={item.key} item={item} title="this request" by={by} />)}
      <Dismissed items={dismissedFor("")} by={by} />
    </>
  );
}
const root = createRoot(document.getElementById("app")!);
Object.assign(window, { show: (state: State, bots = state.bots) => root.render(<App state={state} bots={bots} />) });
