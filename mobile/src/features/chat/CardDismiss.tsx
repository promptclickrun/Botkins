// The way out of a card that waits for an answer: one control for every kind, put there by the app and
// not by the bot. `a2uiWayOut` says when a card needs it; the host ends what waited on the card.
import { useState, type ReactNode } from "react";
import { View } from "react-native";
import type { A2uiActionPayload, A2uiSurface } from "@/link/types";
import { useHostCapability, useHostMember, useOnline } from "@/state/hooks";
import { attempt, chatA2uiAction } from "@/state/link";
import { parseScopedId } from "@/state/unified";
import { Button, space, T, Tap } from "@/ui";
import { a2uiWayOut, a2uiWayOutAction } from "../../../link-host/a2ui.mjs";

/** The words of the control, or null when the card needs none or its computer can't close a card yet. */
export function useWayOut(chatId: string, surface: A2uiSurface, data?: Record<string, unknown>) {
  const hostId = parseScopedId(chatId)?.hostId;
  const can = useHostCapability("card-dismiss-v1", hostId);
  const member = useHostMember(hostId);
  return can ? a2uiWayOut(surface, data, member) : null;
}

export function CardDismiss({ label, chatId, surface, disabled, send = chatA2uiAction }: {
  label: string; chatId: string; surface: A2uiSurface; disabled?: boolean; send?: (chatId: string, action: A2uiActionPayload) => Promise<unknown>;
}) {
  const online = useOnline();
  const [busy, setBusy] = useState(false);
  const dismiss = async () => {
    setBusy(true);
    try {
      await attempt(send(chatId, a2uiWayOutAction(surface)));
    } finally {
      setBusy(false);
    }
  };
  return <Button wide title={label} variant="secondary" loading={busy} disabled={disabled || busy || !online} onPress={() => void dismiss()} accessibilityLabel={label} />;
}

/** What is left of a closed card, on every device. Show reads it again; nothing in it can be answered. */
export function ClosedCard({ title, declined, children }: { title: string; declined?: boolean; children: ReactNode }) {
  const [shown, setShown] = useState(false);
  const action = shown ? "Hide" : "Show";
  return <View>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.md, minHeight: 44 }}>
      <T variant="footnote" color="ink2" accessibilityLiveRegion="polite" style={{ flexShrink: 1 }}><T variant="footnote" weight="600" color="ink2">{title}</T> {declined ? "Declined." : "Dismissed."}</T>
      <Tap accessibilityRole="button" accessibilityLabel={`${action}, ${title}`} accessibilityState={{ expanded: shown }} onPress={() => setShown(value => !value)}
        style={{ minHeight: 44, justifyContent: "center" }}>
        <T variant="footnote" weight="600" color="accentText">{action}</T>
      </Tap>
    </View>
    {shown && children}
  </View>;
}
