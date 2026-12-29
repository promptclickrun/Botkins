// Mount the chat's real message rows with native services supplied by each test.
import { createContext } from "react";
import { replyTagRun } from "../src/features/chat/turn";
import { phoneModule } from "./render-phone";

export function messageViews(imports: Record<string, unknown>, platform: "ios" | "android" = "ios") {
  return phoneModule("../src/features/chat/Messages", {
    "./AnswerText": { AnswerText: "Markdown" },
    "./feedLook": { useFeedLook: () => ({ rich: true, chatBotId: "agent" }), useFeedWidth: () => 300 }, "./ChatPeopleLook": { useChatPeople: () => ({}) },
    "@/features/artifacts/data": { useMessageLinks: () => ({}) }, "./readAloudText": { readAloudText: () => "" },
    "./agentRailModel": { isAgentMessage: () => false, isAnswerReceipt: () => false },
    "./chatSides": { sideOf: () => "bot" }, "./modelSwitch": { isModelSwitch: () => false },
    "@/features/projects/coordinator": {}, "@/features/models/modelRouter": { turnTag: () => null }, "./TurnRoute": {}, "expo-clipboard": {}, "../../../modules/botkins-export": {},
    "@/state/chatPrefs": {}, "@/features/projects/projectChat": {}, "./contextMath": {}, "./costMeter": {}, "./MessageDates": { MessageTimestamp: createContext(null) },
    "@/features/voice/tts": {}, "./FeedTouch": { TwiceTarget: "TwiceTarget" }, "@/features/artifacts/ArtifactBits": {}, "@/features/market/recipeIntent": {}, "@/features/artifacts/logic": {},
    "./bits": {}, "./keep": {}, "./compose": {}, "./ConnectCard": {}, "./McpAppCard": {}, "./WidgetPreview": {}, "./WorkflowActionCard": {},
    "./IncomingAgentMessage": {}, "./TaskMessageCard": {}, "@/features/projects/ProjectResultCard": {}, "./PersonBadge": {}, "./personLook": {}, "./selecting": { useSelecting: () => false },
    "./fold": { runActivityMenuSummary: () => null }, "./FoldRow": {}, "./turn": { replyTagRun }, "./WorkRows": {}, "@/ui/LinkHold": {}, "@/ui/HtmlFrame": {}, "./messageReminder": {}, "./messageExport": {}, "./messageMenuOpen": {},
    ...imports,
  }, platform);
}
