// The message box's paste. The plain logic is in `paste.ts` (tested by tests/paste-attach.test.ts).
// The native package loads the first time it is needed (as in `native.ts`), so a build that does
// not have `expo-paste-input` yet still opens chats, with the field as it was.
import type { ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import type { PastePayload } from "./paste";

type PasteInputModule = typeof import("expo-paste-input");

function load<T>(get: () => T): () => T | null {
  let cached: T | null | undefined;
  return () => {
    if (cached !== undefined) return cached;
    try {
      cached = get();
    } catch {
      cached = null;
    }
    return cached;
  };
}

const pasteInputModule = load<PasteInputModule>(() => require("expo-paste-input"));

/**
 * Wraps the message box's field so a pasted picture reaches `onPaste` (T3 Code's phone app does the
 * same with this package). The wrapper only listens: the field keeps its own size, text and
 * keyboard handling. Without the package in the build, the field is drawn as it always was.
 */
export function PasteWrap({ onPaste, style, children }: { onPaste: (payload: PastePayload) => void; style?: StyleProp<ViewStyle>; children: ReactNode }) {
  const Wrapper = pasteInputModule()?.TextInputWrapper;
  if (!Wrapper) return <>{children}</>;
  return (
    <Wrapper onPaste={onPaste} style={style}>
      {children}
    </Wrapper>
  );
}
