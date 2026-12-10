// A hold on a message opens its drawer (src/features/chat/MessageSheet.tsx); a hold that began on a
// link in it opens the same drawer with that link's choices first (Open link, Copy link, Share link).
//
// The hold is a native long-press gesture. In a chat's list it is the list's one hold, and the
// message only says, as a touch begins on it, what a hold would do there (`TouchTargets`,
// src/features/chat/FeedTouch.tsx): mounting a message makes no gesture. Anywhere else the message
// brings its own. A link inside only says which link the finger is on (`begin`), and the drawer
// reads it when the hold is recognized. A press held as long as a hold is not a tap (`isTap`): a finger lifted after the
// drawer opened must not also open the link.
import * as Clipboard from "expo-clipboard";
import { type Href, router } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef } from "react";
import { Share, View } from "react-native";
import { GestureDetector, useLongPressGesture } from "react-native-gesture-handler";
import { spaceRoute } from "@/features/spaces/logic";
import { showToast, useApp } from "@/state/store";
import { parseSpaceDeepLink, resolveAccessibleSpace } from "../../link-host/a2ui.mjs";
import { haptic } from "./haptics";
import { isWebLink, linkText, linkTitle } from "./linkMenu";
import { HOLD_MS, InHoldMenu } from "./Tap";
import { TouchTargets, type TouchTargetsApi } from "./touchTargets";

/** What a link in a message calls. `null` outside a MessageHold: a link then only opens on a tap. */
export type LinkHoldApi = { begin: (url: string) => void; end: () => void; isTap: () => boolean };
export const LinkHold = createContext<LinkHoldApi | null>(null);

/** How long a link stays chosen after the finger leaves it; the menu has opened long before. */
const RELEASE_MS = 250;
const nothing = () => {};

export function openLink(url: string) {
  const spaceLink = parseSpaceDeepLink(url);
  if (spaceLink) {
    const spaces = useApp.getState().parts.spaces ?? [];
    const resolved = resolveAccessibleSpace(spaces, spaceLink.space);
    if (!resolved) {
      showToast(`Space "${spaceLink.space}" isn't available or you don't have access to it.`, "error");
      return;
    }
    router.push(spaceRoute(resolved.id, undefined, spaceLink.panel) as unknown as Href);
    return;
  }
  if (!isWebLink(url)) return;
  void WebBrowser.openBrowserAsync(url).catch(() => {});
}

/** Press handlers for a link's `Text`: a tap opens it; inside a MessageHold, a hold offers its choices instead. */
export function linkPress(hold: LinkHoldApi | null, url: string, open: () => void) {
  if (!hold) return { onPress: open };
  // A long-press handler is what stops Text from calling onPress when a held press ends.
  return { onPress: () => hold.isTap() && open(), onPressIn: () => hold.begin(url), onPressOut: hold.end, onLongPress: nothing };
}

export const MessageLink = createContext(openLink);

/** A link's choices in a held message's drawer: its title, and Open, Copy and Share. */
export function linkChoices(url: string, open: (url: string) => void) {
  return {
    title: linkTitle(url),
    // An email address or another kind of link has nothing to open here.
    open: isWebLink(url) ? () => open(url) : undefined,
    copy: () => void Clipboard.setStringAsync(linkText(url)).then(() => showToast("Copied", "success")),
    share: () => void Share.share({ message: linkText(url) }).catch(() => {}),
  };
}

/** The link-opening function of the chat around a message. */
export const useMessageLink = () => useContext(MessageLink);

/**
 * A message that opens its drawer when held. `onHold` is told the link the hold began on, if any.
 * The view is never flattened away, so the gesture keeps its place.
 */
export function MessageHold({ onHold, children }: { onHold: (link?: string) => void; children: ReactNode }) {
  // A list's own hold, or none around: which it is never changes for a mounted message.
  const targets = useContext(TouchTargets);
  return targets ? <HoldTarget targets={targets} onHold={onHold}>{children}</HoldTarget> : <HoldGesture onHold={onHold}>{children}</HoldGesture>;
}

/** The link the finger is on, for the drawer; and whether a press was short enough to be a tap. */
function useLinkHold() {
  const url = useRef<string | undefined>(undefined);
  const startedAt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const api = useMemo<LinkHoldApi>(
    () => ({
      begin: (next) => {
        clearTimeout(timer.current);
        startedAt.current = Date.now();
        url.current = next;
      },
      end: () => {
        clearTimeout(timer.current);
        timer.current = setTimeout(() => (url.current = undefined), RELEASE_MS);
      },
      isTap: () => Date.now() - startedAt.current < HOLD_MS,
    }),
    [],
  );
  return { api, url };
}

/** In a chat's list: a plain view that tells the list what a hold on it does. */
function HoldTarget({ targets, onHold, children }: { targets: TouchTargetsApi; onHold: (link?: string) => void; children: ReactNode }) {
  const { api, url } = useLinkHold();
  return (
    <View collapsable={false} onTouchStart={(event) => targets.claim(event, { hold: () => onHold(url.current) })}>
      <InHoldMenu.Provider value>
        <LinkHold.Provider value={api}>{children}</LinkHold.Provider>
      </InHoldMenu.Provider>
    </View>
  );
}

function HoldGesture({ onHold, children }: { onHold: (link?: string) => void; children: ReactNode }) {
  const { api, url } = useLinkHold();
  const hold = useLongPressGesture({
    runOnJS: true,
    minDuration: HOLD_MS,
    onActivate: () => {
      haptic.tap();
      onHold(url.current);
    },
  });
  return (
    <GestureDetector gesture={hold}>
      <View collapsable={false}>
        <InHoldMenu.Provider value>
          <LinkHold.Provider value={api}>{children}</LinkHold.Provider>
        </InHoldMenu.Provider>
      </View>
    </GestureDetector>
  );
}
