// The message box's paste: what the system hands over, and the "Paste" row of the attach menu.
// The plain logic is in `paste.ts` (tested by tests/paste-attach.test.ts). Native packages load the
// first time they are needed (as in `native.ts`), so a build that does not have `expo-paste-input`
// yet still opens chats, with the field as it was and the menu's Paste row as the way in.
import { File, Paths } from "expo-file-system";
import { useEffect, useState, type ReactNode } from "react";
import { AppState, type StyleProp, type ViewStyle } from "react-native";
import { clipboardPicture, type PastePayload, type PickedFile } from "./paste";

type PasteInputModule = typeof import("expo-paste-input");
type ClipboardModule = typeof import("expo-clipboard");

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
const clipboardModule = load<ClipboardModule>(() => require("expo-clipboard"));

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

/**
 * Whether the clipboard holds a picture right now, for the attach menu's Paste row. Read when the
 * box appears, when the app comes back to the front and whenever the clipboard changes. Asking
 * does not read the picture, so the system shows no paste banner for it.
 */
export function useClipboardImage(enabled: boolean): boolean {
  const [has, setHas] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const Clipboard = clipboardModule();
    if (!Clipboard) return;
    let alive = true;
    const look = () => {
      Clipboard.hasImageAsync().then(
        (yes) => alive && setHas(!!yes),
        () => alive && setHas(false),
      );
    };
    look();
    const app = AppState.addEventListener("change", (state) => state === "active" && look());
    let clipboard: { remove(): void } | undefined;
    try {
      clipboard = Clipboard.addClipboardListener(look);
    } catch {}
    return () => {
      alive = false;
      app.remove();
      clipboard?.remove();
    };
  }, [enabled]);
  return enabled && has;
}

/**
 * The picture on the clipboard, saved as a file in the cache like a photo from the library, ready
 * for `addFiles`; or the words for why not. Never throws.
 */
export async function clipboardAttachment(): Promise<{ file: PickedFile } | { error: string }> {
  try {
    const Clipboard = clipboardModule();
    if (!Clipboard) return { error: "This needs the newest Botkins app." };
    const made = clipboardPicture(await Clipboard.getImageAsync({ format: "png" }));
    if ("error" in made) return made;
    const file = new File(Paths.cache, "botkins-paste-" + Date.now().toString(36) + ".png");
    file.create({ overwrite: true });
    await file.write(made.base64, { encoding: "base64" });
    return { file: { name: made.name, uri: file.uri, size: file.size, kind: "image" } };
  } catch (error) {
    return { error: error instanceof Error && error.message ? error.message : "Couldn't paste the picture." };
  }
}
