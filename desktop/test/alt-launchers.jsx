import React, { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { applyAppearance } from "../src/appearance";
import { colorOf, lookOf } from "../src/botkins";
import { attentionOf } from "../src/face/attention";
import { FaceAttention } from "../src/face/FaceAttention";
import { faceColors } from "../src/shared/face";
import { useDismissals } from "../src/useDismissals";
import { useInboxDay } from "../src/useInboxDay";
import { WorkerInspectorPanel } from "../src/ChildWork";
import { WorkerChat } from "../src/WorkerChat";
import { TaskDrawer } from "../src/TaskDrawer";
import { WorkflowInspector } from "../src/WorkflowInspector";
import { StudioReview } from "../src/desk/StudioReview";
import { ConnectCard } from "../src/ConnectCard";
import WorkflowActionCard from "../src/WorkflowActionCard";
import "glisse/styles.css";
import "../src/style.css";
import "../src/glisse.css";
import "../src/ui/liquid-glass/liquid-glass.css";
import "../src/ui.css";
import "../src/shell.css";
import "../src/face/face.css";
import "../src/desk/desktop.css";
import "../src/desk/studio.css";
import "../src/home.css";
import "../src/work.css";
import "../src/tasks.css";
import "../src/childwork.css";
import "../src/workflows.css";
import "../src/apps.css";
import "../src/workflowActionCard.css";
import "../src/frost.css";

window.theme = (theme, scale = 1) => {
  applyAppearance({ theme, colorTheme: "ink", textSize: "default", bubble: "theme" });
  document.documentElement.style.setProperty("--text-scale", String(scale));
};

const root = createRoot(document.getElementById("root"));
const noop = () => {};

/** Main's own list, above its messages as in ChatView. */
function MainNeeds({ state, openChat, openTask, fail }) {
  const dismissals = useDismissals(state, useInboxDay());
  const { attentionFor, dismissedFor } = attentionOf(state, state.bots, undefined, dismissals.hides);
  const [bot] = state.bots;
  return (
    <div className="face-chat">
      <div className="chat-main" style={{ height: "100dvh" }}>
        <div className="messages-wrap" style={{ position: "relative", display: "flex", flex: 1, flexDirection: "column", minHeight: 0 }}>
          <FaceAttention state={state} bot={bot} items={attentionFor(bot.id)} dismissed={dismissedFor(bot.id)} dismissals={dismissals}
            colors={faceColors(lookOf(bot), colorOf(bot))} openThread={openChat} openTask={openTask} openFlow={noop} fail={fail} />
          <div className="messages" />
        </div>
      </div>
    </div>
  );
}

function Scene({ initial }) {
  const [spec, setSpec] = useState(initial);
  const [selectedWorker, setSelectedWorker] = useState(initial.worker?.id);
  const [drawerOpen, setDrawerOpen] = useState(true);
  window.updateAlt = (next) => setSpec((prev) => ({ ...prev, ...next }));
  const fail = (e) => window.altEvents.push({ kind: "fail", error: e instanceof Error ? e.message : String(e) });
  const openChat = (id) => window.altEvents.push({ kind: "openChat", id });
  const openTask = (t) => window.altEvents.push({ kind: "openTask", id: typeof t === "string" ? t : t?.id });
  const state = spec.state;

  if (spec.host === "face-attention") return <MainNeeds state={state} openChat={openChat} openTask={openTask} fail={fail} />;
  if (spec.host === "childwork") {
    return (
      <div className="chat-with-list" style={{ height: "100dvh" }}>
        <WorkerChat state={state} row={spec.worker} back={() => window.altEvents.push({ kind: "back" })} open={() => {}} />
      </div>
    );
  }
  if (spec.host === "childwork-compact") {
    return (
      <div className="work-pane face-roles" style={{ width: "100%", height: "100dvh", padding: 8, boxSizing: "border-box" }}>
        <WorkerInspectorPanel state={state} rows={state.childWork ?? []} selectedId={selectedWorker} select={setSelectedWorker} />
      </div>
    );
  }
  if (spec.host === "task-drawer-pipeline" || spec.host === "task-drawer-review") {
    return (
      <div className="page work-page">
        <TaskDrawer
          state={state}
          people={[{ id: "owner", name: "You" }]}
          projects={state.projects ?? []}
          epics={[]}
          epicMap={new Map()}
          editing={drawerOpen ? spec.task : null}
          initialAskChanges={!!spec.initialAskChanges}
          onClose={() => {
            setDrawerOpen(false);
            window.altEvents.push({ kind: "closeDrawer" });
          }}
          onOpenTask={noop}
          onOpenNew={noop}
          openChat={openChat}
          fail={fail}
        />
        {!drawerOpen && <p role="status">Drawer closed</p>}
      </div>
    );
  }
  if (spec.host === "workflow-inspector") {
    return (
      <div className="wf-workspace" style={{ height: "100dvh" }}>
        <WorkflowInspector
          workflow={spec.workflow}
          node={null}
          analysis={undefined}
          bots={state.bots}
          chats={state.chats}
          models={[]}
          runs={state.workflowRuns ?? []}
          selectedRunId={state.workflowRuns?.[0]?.id ?? null}
          isOwner
          canRun
          canManage
          canApprove
          tab="runs"
          onTab={noop}
          onSelectRun={noop}
          onChangeNode={noop}
          onRetryRun={async () => {}}
          onRespondApproval={async (runId, nodeId, decision, note) => {
            await window.botkins.workflowRespondApproval(runId, nodeId, decision, note);
          }}
          onCancelRun={async () => {}}
        />
      </div>
    );
  }
  if (spec.host === "studio-review") {
    return (
      <div className="face-chat">
        <div className="chat-main" style={{ height: "100dvh" }}>
          <div className="chathead face-head">
            <div className="chathead-tools">
              <StudioReview state={state} chatId={spec.chatId} />
            </div>
          </div>
        </div>
      </div>
    );
  }
  if (spec.host === "connect-card") {
    return (
      <main className="chat-main" style={{ padding: 12 }}>
        <ConnectCard chatId={spec.chatId} card={spec.card} />
      </main>
    );
  }
  if (spec.host === "workflow-action-card") {
    return (
      <main className="chat-main" style={{ padding: 12 }}>
        <WorkflowActionCard chatId={spec.chatId} card={spec.actionCard} openChat={openChat} />
      </main>
    );
  }
  return <p>Unknown host</p>;
}

window.mountAlt = (spec) => {
  window.altEvents = [];
  // Adjacent drawer fixtures share a trigger selector. Commit the new scene before
  // Playwright can measure the launcher that is about to unmount.
  flushSync(() => root.render(<Scene key={crypto.randomUUID()} initial={spec} />));
};
