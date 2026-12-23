// Which calls carry what a person says, shows or shares toward an AI provider. Both apps check these
// against the AI sharing choice of the device the call starts on (mobile/src/state/aiChoice.ts,
// desktop/desktop/main.mjs), so nothing is sent before it is allowed. Reading, stopping, approving
// and refusing are never held. No wire change: this is a list, and a computer never sees it.

/** What a held call answers. */
export const AI_OFF_ERROR = "AI sharing is off. Turn it on in Settings › Device access.";
/** What a computer answers whoever asks it while its own person said Don't allow there. */
export const AI_OFF_HERE = "AI sharing is off on this computer. Turn it on there in Settings › Device access.";

const CARRIES = new Set([
  // Messages, and what asks a bot to work
  "send", "sideQuestion", "retry", "sendNow", "compact", "messageWorker", "changeChatGoal", "reactToMessage",
  "startProjectThread", "startProjectJob", "startJobTurn", "testProjectRouting", "regenerateChatTitle",
  "startTask", "interjectTask", "runRoutine", "refreshPanel", "spaces.ask", "spaces.newPanel",
  "workflowRun", "workflowRetryRun", "chat.confirmRecipeWorkflow", "chat.a2uiAction", "chat.a2uiFunction",
  "botMemoryImportParse", "rebuildBotVoiceContext", "avatars.generate", "images.test", "images.retry",
  // Voice and the shared screen
  "transcribe", "beginDictation", "speak", "beginLiveVoice", "startLiveVoice", "previewLiveVoice",
  "link.voice.transcribe", "link.voice.speak", "link.voice.live", "link.voice.previewLive", "link.screenAssist",
  // A phone's place event, which can start a workflow
  "link.device.geofence",
]);

/** Calls of the list that also stop or clean up: those are never held. */
function ends(method, args) {
  const input = args[0];
  if (method === "link.screenAssist") return input?.action === "cancel";
  if (method === "link.voice.previewLive" || method === "previewLiveVoice") return input?.stop === true;
  if (method === "changeChatGoal") return ["pause", "stop"].includes(args[1]?.action);
  return false;
}

/**
 * A task that goes to Ready, or back with a note, starts a bot on the person's words, and new words in a
 * task reach the bot that is on it. Filing one for later, or a plain yes, doesn't.
 */
function startsTask(method, args) {
  const words = (note) => typeof note === "string" && !!note.trim();
  if (method === "saveTask") {
    const task = args[0];
    if (task?.id && (task.title !== undefined || task.body !== undefined)) return true;
    return task?.status === "ready" && task.assignee?.kind !== "person";
  }
  if (method === "moveTask") return args[1] === "ready";
  if (method === "reviewTask") return args[1] === "changes_requested" || words(args[2]);
  if (method === "taskStageGate") return args[1] === "send_back" || words(args[2]);
  return method === "moveTaskStage" && args[1] !== "done";
}

/** Whether this call would send something to an AI provider. */
export function carriesToAI(method, args = []) {
  if (method === "respond") {
    // A yes or a no is only a decision. Words, a form or picked answers are the person's own content.
    const answer = args[1];
    return !!answer && typeof answer === "object" && answer.action !== "deny" && answer.action !== "cancel" &&
      (answer.value !== undefined || answer.content !== undefined || answer.answers !== undefined);
  }
  return (CARRIES.has(method) && !ends(method, args)) || startsTask(method, args);
}
