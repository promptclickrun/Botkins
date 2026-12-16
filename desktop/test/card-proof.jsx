import React, { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { applyAppearance } from "../src/appearance";
import RequestPanel from "../src/RequestPanel";
import Surface from "../src/A2uiSurface";
import { useLiveResponses } from "../src/FrostSheet";
import "glisse/styles.css";
import "../src/style.css";
import "../src/glisse.css";
import "../src/ui/liquid-glass/liquid-glass.css";
import "../src/ui.css";
import "../src/sidebar.css";
import "../src/redo.css";
import "../src/desk/desktop.css";
import "../src/board.css";
import GoalWorkspace from "../src/GoalWorkspace";
import BoardPanel from "../src/Board";
window.theme = (theme) => applyAppearance({ theme, colorTheme: "ink", textSize: "default", bubble: "theme" });
const root = createRoot(document.getElementById("root"));
function Scene({ spec }) {
  const main = useRef(null),
    [req, set] = useState(null);
  window.arrive = () => set(spec);
  window.botkins["chat.a2uiAction"] = async (_, a) => {
    window.events.push(a);
    window.accepted.push(a);
  };
  window.botkins.respond = async (id, a) => {
    window.events.push(a);
    if (a.action === "draftGroup") {
      set(await window.reply(id, a));
      return;
    }
    if (window.fail) {
      window.fail = false;
      throw Error("Fixture offline");
    }
    await window.reply(id, a);
    window.accepted.push(a);
  };
  useLiveResponses(
    main,
    "sample",
    true,
    req ? [req.surface ? "surface:" + req.surface.surfaceId : "request:" + req.id] : [],
  );
  if (req?.recommendation) {
    const bot = { id: "demo", name: "Demo" };
    window.botkins.proactiveAct = async (...args) => {
      window.accepted.push(args);
      return args[2] === "later" ? { until: Date.now() + 86400000 } : { chatId: "reply" };
    };
    window.botkins.proactiveTrace = async () => null;
    const state = { bots: [bot], settings: {}, board: [req.recommendation] };
    return <div style={{width: 318}}><BoardPanel state={state} only="feed" fail={e => { throw e; }}
      startChat={async (id, text, send, item) => window.events.push([id, send, item.id])}
      openNew={id => window.events.push(id)} /></div>;
  }
  if (req?.goal) {
    window.botkins.goalRead = async () => ({notes:{files:[]},files:{files:[]}});
    window.botkins.goalCreate = async () => {};
    return (
      <div className="board-panel" style={{ width: 318 }}>
        <GoalWorkspace
          state={{ bots: [], settings: {} }}
          goal={{ id: "sample", title: "Start running", body: "Practice regularly" }}
          boardSubgoals={[{ id: "one", title: "Stretch calves after runs" }]}
        />
      </div>
    );
  }
  if (req?.studio)
    return (
      <dialog
        ref={(el) => {
          if (el && !el.open) el.showModal();
        }}
      >
        <Surface chatId="preview" preview surface={req.surface} />
      </dialog>
    );
  return (
    <main ref={main} className="chat-main">
      <input aria-label="Composer" />
      {req &&
        (req.surface ? (
          <Surface
            chatId="sample"
            {...req}
            openChat={(id) => window.jumps.push(id)}
            onPatchData={async (_, a) => window.patches.push(a)}
          />
        ) : (
          <RequestPanel req={req} count={1} bot="Demo" />
        ))}
    </main>
  );
}
window.start = (spec) => {
  window.events = [];
  window.accepted = [];
  window.patches = [];
  window.fail = false;
  window.arrive = null;
  root.render(<Scene key={crypto.randomUUID()} spec={spec} />);
};
