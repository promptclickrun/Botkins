// The iPhone's own Messages sheet, for the person to edit and send. Botkins never sends a text, reads
// messages, opens Messages by a URL or draws a sheet of its own. The native half is
// ios/BotkinsMessagesModule.swift; Android and a build without it get `null` capabilities and an
// "unavailable" outcome, and nothing else changes.
//
//   const request = messageSheet.personRequest();          // in the person's own tap handler
//   const staged = await messageSheet.stage({ data, name: "photo.jpg", type: "image/jpeg" });
//   const outcome = await messageSheet.compose(request, { recipients, body, attachments: [staged.attachment] });
//
// `outcome.status` is "submitted" (the person tapped Send; delivery is not known), "cancelled",
// "failed", "busy", "unavailable" or "invalid". See rules.ts for every reason.
import { requireOptionalNativeModule } from "expo-modules-core";
import { AppState, Platform } from "react-native";
import { createMessageSheet, type NativeMessages } from "./sheet";

export * from "./rules";
export { createMessageSheet, MESSAGE_REQUEST_MS, MESSAGE_STAGED_MS } from "./sheet";
export type { MessageRequest, MessageSheet, MessageSheetEnv, NativeMessages, StageResult } from "./sheet";

const native = Platform.OS === "ios" ? requireOptionalNativeModule<NativeMessages>("BotkinsMessages") : null;

/** True when this build has the native Messages sheet. */
export const hasMessageSheet = native != null;

export const messageSheet = createMessageSheet({
  native,
  platform: Platform.OS,
  isActive: () => AppState.currentState === "active",
});
