// Guest links on the phone: who from outside can open this channel, a new link, what a guest would see, and Turn off.
// The computer holds every limit (desktop/desktop/guests.mjs); this page only asks.
import * as Clipboard from "expo-clipboard";
import { useLocalSearchParams } from "expo-router";
import { Copy, Eye, Plus, Share2 } from "lucide-react-native";
import { useState } from "react";
import { AccessibilityInfo, Alert, Share, View } from "react-native";
import { api } from "@/state/link";
import { Badge, Button, Chip, Field, Loading, radius, space, T, Tap, useTheme } from "@/ui";
import {
  GUEST_ACCESS, GUEST_DAY, GUEST_DAYS, GUEST_EXPIRY, GUEST_NAME_MAX, GUEST_RENEW, guestLinkDetail, guestLinkName, previewCounts,
  type GuestAccess, type GuestLink, type GuestPreview, type MadeGuestLink,
} from "../../../../../desktop/src/shared/guests";
import { FacePage, leaveFacePage } from "../FacePage";
import { FACE_TOUCH, useFaceType } from "../tokens";
import { loadGuestLinks, useGuestLinks } from "./useGuestLinks";

type Place = { at: "list" | "new" } | { at: "edit" | "renew"; link: GuestLink } | { at: "made"; made: MadeGuestLink } | { at: "preview"; view: GuestPreview; from: Place };
const said = (error: unknown) => (error instanceof Error && error.message) || "That didn't work. Try again.";

export default function GuestLinks() {
  const params = useLocalSearchParams<{ id: string; name?: string }>();
  const id = String(params.id ?? "");
  const channel = String(params.name || "this channel");
  const { colors } = useTheme();
  const faceType = useFaceType();
  const list = useGuestLinks(id);
  const [chosen, setPlace] = useState<Place>();
  const [name, setName] = useState("");
  const [access, setAccess] = useState<GuestAccess>("write");
  const [days, setDays] = useState(GUEST_DAYS);
  const [busy, setBusy] = useState("");
  const [refused, setRefused] = useState("");
  const place: Place = chosen ?? { at: list?.links.length ? "list" : "new" };
  const now = Date.now();

  const go = (next: Place) => {
    setRefused("");
    setPlace(next);
  };
  /** One change at a time. A refusal is said on the page, with everything that was typed still in place. */
  const run = async (what: string, change: () => Promise<Place | void>) => {
    if (busy) return;
    setBusy(what);
    setRefused("");
    try {
      const next = await change();
      await loadGuestLinks(id);
      if (next) go(next);
    } catch (error) {
      setRefused(said(error));
      AccessibilityInfo.announceForAccessibility(said(error));
    } finally {
      setBusy("");
    }
  };
  const fill = (link?: GuestLink) => {
    setName(link?.name ?? "");
    setAccess(link?.access ?? "write");
    setDays(link ? 0 : GUEST_DAYS);
    go(link ? { at: "edit", link } : { at: "new" });
  };
  const save = () => run("save", async () => {
    const patch = { name: name.trim(), access, ...(days > 0 && { expiresAt: Date.now() + days * GUEST_DAY }) };
    if (place.at === "edit") {
      await api.updateGuestLink(id, place.link.id, patch);
      return { at: "list" };
    }
    return { at: "made", made: await api.createGuestLink(id, patch) };
  });
  const renew = (link: GuestLink) => run(link.id, async () => ({ at: "made", made: await api.renewGuestLink(id, link.id) }));
  const turnOff = (link: GuestLink) => Alert.alert("Turn off this link?", "Everyone who uses it loses access to this channel right away.", [
    { text: "Cancel", style: "cancel" },
    { text: "Turn off", style: "destructive", onPress: () => void run(link.id, async () => void (await api.turnOffGuestLink(id, link.id))) },
  ]);
  const preview = () => run("preview", async () => ({ at: "preview", view: await api.previewGuests(id), from: place }));
  const back = place.at === "preview" ? () => go(place.from) : chosen && place.at !== "list" && list?.links.length ? () => go({ at: "list" }) : leaveFacePage;
  const title = { list: "Guest links", new: "New guest link", edit: "Edit guest link", renew: "Make a new address?", made: "Your guest link", preview: "What a guest sees" }[place.at];
  const heading = (text: string) => <T accessibilityRole="header" style={[faceType.title, { fontSize: 20, lineHeight: 24 }]}>{text}</T>;
  const card = { backgroundColor: colors.raised, borderRadius: radius.lg, padding: space.lg, gap: space.sm } as const;

  if (list === undefined) return <FacePage title={title} back={back}><Loading /></FacePage>;
  if (list === null) return <FacePage title="Guest links" back={back}><T color="muted">Only the owner can invite guests, from a computer with the latest Botkins that is online.</T></FacePage>;
  return (
    <FacePage title={title} back={back}>
      {!list.ready && place.at !== "preview" && (
        <T color="muted">Guests reach your computer through the relay, and it is off. Turn on the relay in Settings on that computer to share a link. Links you already sent work again when it is on.</T>
      )}
      {!!refused && <T color="danger" accessibilityRole="alert">{refused}</T>}

      {place.at === "list" && (
        <>
          <View style={{ gap: space.md }}>
            {list.links.map((link) => (
              <View key={link.id} style={card}>
                <T style={faceType.title && { fontFamily: faceType.title.fontFamily, fontSize: 18, lineHeight: 23 }} color={link.state === "on" ? undefined : "muted"}>{guestLinkName(link)}</T>
                <T variant="footnote" color="muted">{guestLinkDetail(link, now) + (link.moved ? " · needs a new address" : "")}</T>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                  {link.state === "on" ? (
                    <>
                      {link.waiting ? (
                        <Button size="sm" title="Get link" accessibilityLabel={"Get the link for " + guestLinkName(link)} disabled={!!busy || !list.ready} onPress={() => void renew(link)} />
                      ) : (
                        // Only a working address has something to lose, so only that one is asked about first.
                        <Button size="sm" variant="secondary" title="New link" accessibilityLabel={"Make a new link for " + guestLinkName(link)} disabled={!!busy || !list.ready}
                          onPress={() => (link.moved ? void renew(link) : go({ at: "renew", link }))} />
                      )}
                      <Button size="sm" variant="secondary" title="Edit" accessibilityLabel={"Edit " + guestLinkName(link)} disabled={!!busy} onPress={() => fill(link)} />
                      <Button size="sm" variant="danger" title="Turn off" accessibilityLabel={"Turn off " + guestLinkName(link)} loading={busy === link.id} disabled={!!busy}
                        onPress={() => turnOff(link)} />
                    </>
                  ) : (
                    <Button size="sm" variant="secondary" title="New link" accessibilityLabel={"Make a new link for " + guestLinkName(link)} loading={busy === link.id} disabled={!!busy || !list.ready}
                      onPress={() => void renew(link)} />
                  )}
                </View>
              </View>
            ))}
          </View>
          <Button wide wrapLabel icon={Plus} title="New guest link" disabled={!!busy || !list.ready} onPress={() => fill()} />
        </>
      )}

      {(place.at === "new" || place.at === "edit") && (
        <>
          {place.at === "new" && <T>Anyone with the link can open #{channel} in a browser, without Botkins. They see this channel and nothing else.</T>}
          <Field label="Who is it for? (optional)" value={name} onChangeText={setName} maxLength={GUEST_NAME_MAX} placeholder="Maya" autoCapitalize="words" returnKeyType="done" />
          <View style={{ gap: space.sm }} accessibilityRole="radiogroup">
            {heading("What they can do")}
            {GUEST_ACCESS.map((option) => {
              const on = access === option.value;
              return (
                <Tap key={option.value} accessibilityRole="radio" accessibilityState={{ checked: on }} accessibilityLabel={option.label + ". " + option.detail} onPress={() => setAccess(option.value)}
                  style={{ ...card, gap: 2, minHeight: FACE_TOUCH, borderWidth: 2, borderColor: on ? colors.accent : "transparent" }}>
                  <T weight="700">{option.label}</T>
                  <T variant="footnote" color="muted">{option.detail}</T>
                </Tap>
              );
            })}
          </View>
          <View style={{ gap: space.sm }} accessibilityRole="radiogroup">
            {heading(place.at === "edit" ? "Works for, from now" : "Works for")}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              {[...(place.at === "edit" ? [{ days: 0, label: "No change" }] : []), ...GUEST_EXPIRY].map((option) => (
                <Chip key={option.days} label={option.label} selected={days === option.days} onPress={() => setDays(option.days)} />
              ))}
            </View>
          </View>
          <View style={{ gap: space.sm }}>
            <Button wide wrapLabel title={place.at === "edit" ? "Save" : "Make link"} loading={busy === "save"} disabled={!!busy || (place.at === "new" && !list.ready)} onPress={() => void save()} />
            <Button wide wrapLabel variant="secondary" icon={Eye} title="Preview what they see" loading={busy === "preview"} disabled={!!busy} onPress={() => void preview()} />
          </View>
        </>
      )}

      {place.at === "renew" && (
        <>
          <T>{guestLinkName(place.link)}: {GUEST_RENEW}</T>
          <Button wide wrapLabel title="New address" loading={busy === place.link.id} disabled={!!busy || !list.ready} onPress={() => void renew(place.link)} />
        </>
      )}

      {place.at === "made" && <Made made={place.made} channel={channel} />}

      {place.at === "preview" && (
        <View style={{ gap: space.md }}>
          <T variant="footnote" color="muted">{previewCounts(place.view)}. New messages and files show up for guests too.</T>
          {heading("#" + place.view.channel.title)}
          {!!place.view.channel.purpose && <T>{place.view.channel.purpose}</T>}
          {place.view.messages.slice(-20).map((m) => (
            <View key={m.id} style={{ ...card, gap: 2 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <T weight="700">{m.by.name}</T>
                {m.by.kind === "guest" && <Badge label="Guest" />}
              </View>
              <T>{m.text}</T>
              {m.files?.map((f) => <T key={f.id} variant="footnote" color="muted">{f.name}</T>)}
            </View>
          ))}
          {([["Wiki", place.view.wiki.map((p) => [p.id, p.title])], ["Notes", place.view.notes.map((n) => [n.id, n.text])], ["Files", place.view.files.map((f) => [f.id, f.name])]] as [string, [string, string][]][])
            .filter(([, rows]) => rows.length)
            .map(([label, rows]) => (
              <View key={label} style={{ gap: space.xs }}>
                {heading(label)}
                {rows.map(([key, text]) => <T key={key}>{text}</T>)}
              </View>
            ))}
        </View>
      )}
    </FacePage>
  );
}

function Made({ made, channel }: { made: MadeGuestLink; channel: string }) {
  const { colors } = useTheme();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await Clipboard.setStringAsync(made.url);
    setCopied(true);
    AccessibilityInfo.announceForAccessibility("Copied");
  };
  return (
    <>
      <T>Send this to {made.link.name || "your guest"} yourself. It opens #{channel} and {guestLinkDetail(made.link, Date.now()).split(" · ")[1]}.</T>
      <View style={{ backgroundColor: colors.raised, borderRadius: radius.lg, padding: space.lg }}>
        <T variant="footnote" numberOfLines={3} accessibilityLabel="Guest link">{made.url}</T>
      </View>
      <View style={{ gap: space.sm }}>
        <Button wide icon={Share2} title="Share" onPress={() => void Share.share({ message: made.url }).catch(() => {})} />
        <Button wide variant="secondary" icon={Copy} title={copied ? "Copied" : "Copy link"} onPress={() => void copy()} />
      </View>
      <T variant="footnote" color="muted">It is shown only now. If you lose it, make a new link and this one stops working.</T>
    </>
  );
}
