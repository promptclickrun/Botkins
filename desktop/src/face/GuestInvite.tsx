// Channel > Invite > Guest link: lets someone without Botkins into this one channel from a browser, and ends it again.
// ChannelPage shows it beside "Add people", for the owner alone. The computer holds every limit (desktop/guests.mjs).
import { Check, ChevronLeft, Copy, Eye, Link, Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  GUEST_ACCESS, GUEST_DAY, GUEST_DAYS, GUEST_EXPIRY, GUEST_NAME_MAX, GUEST_RENEW, guestLinkDetail, guestLinkName, guestMembers, previewCounts,
  type GuestAccess, type GuestLink, type GuestLinks, type GuestPreview, type MadeGuestLink,
} from "../shared/guests";
import { useAsk } from "../Pages";
import "./guests.css";

const said = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "");

// One list per channel, shared by the members and the dialog. `null`: this computer has no guest links.
const lists = new Map<string, GuestLinks | null>();
const listeners = new Set<() => void>();
function put(id: string, list: GuestLinks | null) {
  if (JSON.stringify(lists.get(id)) === JSON.stringify(list)) return;
  lists.set(id, list);
  for (const listener of listeners) listener();
}
async function load(id: string) {
  try {
    put(id, await window.botkins.guestLinks(id));
  } catch {
    // A computer from before guests, or one that is offline: what was known stays.
    if (!lists.has(id)) put(id, null);
  }
}
const subscribe = (listener: () => void) => (listeners.add(listener), () => void listeners.delete(listener));

/** The channel's guest links, kept current while the window is in sight: a guest, or a bot that was asked, changes them too. */
export function useGuestLinks(id: string): GuestLinks | null | undefined {
  const list = useSyncExternalStore(subscribe, () => lists.get(id));
  useEffect(() => {
    const look = () => document.visibilityState === "visible" && void load(id);
    look();
    const timer = setInterval(look, 15_000);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
    };
  }, [id]);
  return list;
}
/** Guests who are in now, for the channel's list of members. */
export const useChannelGuests = (id: string) => guestMembers(useGuestLinks(id)?.links ?? []);

export function GuestInvite({ channel }: { channel: { id: string; name: string } }) {
  const list = useGuestLinks(channel.id);
  const [open, setOpen] = useState(false);
  if (!list) return null;
  const on = list.links.filter((l) => l.state === "on").length;
  return (
    <>
      <button type="button" className="face-pill" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <Link size={16} aria-hidden="true" />{on ? "Guest links (" + on + ")" : "Guest link"}
      </button>
      {open && <GuestDialog channel={channel} list={list} close={() => setOpen(false)} />}
    </>
  );
}

type Place = "list" | "new" | "preview" | { edit: GuestLink } | { renew: GuestLink } | { made: MadeGuestLink };

export function GuestDialog({ channel, list, close }: { channel: { id: string; name: string }; list: GuestLinks; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [place, setPlace] = useState<Place>(list.links.length ? "list" : "new");
  const [from, setFrom] = useState<Place>("list");
  const [name, setName] = useState("");
  const [access, setAccess] = useState<GuestAccess>("write");
  const [days, setDays] = useState(GUEST_DAYS);
  const [busy, setBusy] = useState("");
  const [refused, setRefused] = useState("");
  const now = Date.now();

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => before?.focus?.();
  }, []);
  const go = (next: Place) => {
    setRefused("");
    setPlace(next);
    requestAnimationFrame(() => heading.current?.focus());
  };
  /** One change at a time. A refusal is said here, with everything that was typed still in place. */
  const run = async (what: string, change: () => Promise<Place | void>) => {
    if (busy) return;
    setBusy(what);
    setRefused("");
    try {
      const next = await change();
      await load(channel.id);
      if (next) go(next);
    } catch (error) {
      setRefused(said(error));
    } finally {
      setBusy("");
    }
  };
  const api = window.botkins;
  const make = () => run("make", async () => {
    const made = await api.createGuestLink(channel.id, { name: name.trim(), access, expiresAt: Date.now() + days * GUEST_DAY });
    setName("");
    return { made };
  });
  const dialogs = useAsk();
  const turnOff = async (link: GuestLink) => {
    if (await dialogs.ask({ title: "Turn off this link?", body: "Everyone who uses it loses access to this channel right away.", confirm: "Turn off", danger: true }))
      await run(link.id, async () => void (await api.turnOffGuestLink(channel.id, link.id)));
  };
  const edit = (link: GuestLink) => {
    setName(link.name);
    setAccess(link.access);
    setDays(0);
    go({ edit: link });
  };
  const save = (link: GuestLink) => run("save", async () => {
    await api.updateGuestLink(channel.id, link.id, { name: name.trim(), access, ...(days && { expiresAt: Date.now() + days * GUEST_DAY }) });
    setName("");
    return "list";
  });
  const fresh = () => {
    setName("");
    setAccess("write");
    setDays(GUEST_DAYS);
    go("new");
  };
  const editing = typeof place === "object" && "edit" in place ? place.edit : undefined;
  const made = typeof place === "object" && "made" in place ? place.made : undefined;
  const renewing = typeof place === "object" && "renew" in place ? place.renew : undefined;
  const renew = (link: GuestLink) => run(link.id, async () => ({ made: await api.renewGuestLink(channel.id, link.id) }));
  /** Only a working address has something to lose, so only that one is asked about first. */
  const fromRow = (link: GuestLink) => link.state === "on" && !link.waiting && !link.moved ? go({ renew: link }) : void renew(link);
  const title = made ? "Your guest link" : renewing ? "Make a new address?" : editing ? "Edit guest link" : place === "preview" ? "What a guest sees" : place === "new" ? "New guest link" : "Guest links";
  const back = place === "preview" ? () => go(from) : (place === "new" || editing || renewing || made) && list.links.length ? () => go("list") : undefined;

  // Shown over everything by showModal, and still inside the page, whose type and color it wears.
  return (<>
    <dialog ref={dialog} className="guest-dialog" aria-labelledby="guest-title" onCancel={(e) => { e.preventDefault(); if (!busy) close(); }}>
      <div className="guest-top">
        {back && <button type="button" className="guest-back" aria-label="Back" disabled={!!busy} onClick={back}><ChevronLeft size={18} aria-hidden="true" /></button>}
        <h2 id="guest-title" ref={heading} tabIndex={-1}>{title}</h2>
      </div>
      {!list.ready && place !== "preview" && (
        <p className="guest-note" role="status">Guests reach this computer through the relay, and it is off. Turn on the relay in Settings to share a link. Links you already sent work again when it is on.</p>
      )}
      {made ? <Made made={made} channel={channel.name} />
        : renewing ? <p>{guestLinkName(renewing)}: {GUEST_RENEW}</p>
        : place === "preview" ? <Preview channel={channel.id} />
        : place === "list" ? (
          <ul className="guest-links">
            {list.links.map((link) => (
              <li key={link.id} data-state={link.state}>
                <div>
                  <strong>{guestLinkName(link)}</strong>
                  <small>{guestLinkDetail(link, now)}{link.moved ? " · needs a new address" : ""}</small>
                </div>
                <button type="button" className="guest-quiet" disabled={!!busy || !list.ready} aria-label={(link.state === "on" && link.waiting ? "Get the link for " : "Make a new link for ") + guestLinkName(link)} onClick={() => fromRow(link)}>{link.state === "on" && link.waiting ? "Get link" : "New link"}</button>
                {link.state === "on" && <button type="button" className="guest-quiet" disabled={!!busy} aria-label={"Edit " + guestLinkName(link)} onClick={() => edit(link)}>Edit</button>}
                {link.state === "on" && <button type="button" className="guest-off" disabled={!!busy} aria-label={"Turn off " + guestLinkName(link)} onClick={() => void turnOff(link)}>{busy === link.id ? "Turning off…" : "Turn off"}</button>}
              </li>
            ))}
          </ul>
        ) : (
          <form id="guest-form" onSubmit={(e) => { e.preventDefault(); void (editing ? save(editing) : make()); }}>
            {!editing && <p>Anyone with the link can open #{channel.name} in a browser, without Botkins. They see this channel and nothing else.</p>}
            <label className="guest-field">Who is it for? <span>Optional</span>
              <input autoFocus value={name} maxLength={GUEST_NAME_MAX} placeholder="Maya" onChange={(e) => setName(e.target.value)} />
            </label>
            <fieldset>
              <legend>What they can do</legend>
              {GUEST_ACCESS.map((option) => (
                <label key={option.value} className="guest-choice">
                  <input type="radio" name="guest-access" checked={access === option.value} onChange={() => setAccess(option.value)} />
                  <span><b>{option.label}</b><small>{option.detail}</small></span>
                </label>
              ))}
            </fieldset>
            <fieldset className="guest-days">
              <legend>{editing ? "Works for, from now" : "Works for"}</legend>
              {[...(editing ? [{ days: 0, label: "No change" }] : []), ...GUEST_EXPIRY].map((option) => (
                <label key={option.days}><input type="radio" name="guest-days" checked={days === option.days} onChange={() => setDays(option.days)} /><span>{option.label}</span></label>
              ))}
            </fieldset>
          </form>
        )}
      {refused && <p className="guest-refused" role="alert">{refused}</p>}
      <div className="guest-actions">
        {place !== "preview" && !made && !renewing && <button type="button" className="face-pill" disabled={!!busy} onClick={() => { setFrom(place); go("preview"); }}><Eye size={16} aria-hidden="true" />Preview</button>}
        <span />
        <button type="button" className="face-pill" disabled={!!busy} onClick={close}>{made || place === "list" || place === "preview" ? "Done" : "Cancel"}</button>
        {renewing && <button type="button" className="face-pill" data-primary="" disabled={!!busy || !list.ready} onClick={() => void renew(renewing)}>{busy ? "Making…" : "New address"}</button>}
        {place === "list" && <button type="button" className="face-pill" data-primary="" disabled={!!busy || !list.ready} onClick={fresh}><Plus size={16} aria-hidden="true" />New link</button>}
        {(place === "new" || editing) && <button type="submit" form="guest-form" className="face-pill" data-primary="" disabled={!!busy || (!editing && !list.ready)}>{busy ? "Saving…" : editing ? "Save" : "Make link"}</button>}
      </div>
    </dialog>
    {dialogs.node}
  </>);
}

function Made({ made, channel }: { made: MadeGuestLink; channel: string }) {
  const [copied, setCopied] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(made.url);
      setCopied(true);
    } catch {
      field.current?.select();
    }
  };
  return (
    <div className="guest-made">
      <p>Send this to {made.link.name || "your guest"} yourself. It opens #{channel} and {guestLinkDetail(made.link, Date.now()).split(" · ")[1]}.</p>
      <div className="guest-url">
        <input ref={field} readOnly value={made.url} aria-label="Guest link" onFocus={(e) => e.target.select()} />
        <button type="button" className="face-pill" data-primary="" onClick={() => void copy()}>{copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}{copied ? "Copied" : "Copy"}</button>
      </div>
      <p className="guest-note" role="status">{copied ? "Copied. " : ""}It is shown only now. If you lose it, make a new link and this one stops working.</p>
    </div>
  );
}

function Preview({ channel }: { channel: string }) {
  const [view, setView] = useState<GuestPreview>();
  const [refused, setRefused] = useState("");
  const look = useCallback(() => {
    setRefused("");
    window.botkins.previewGuests(channel).then(setView, (error) => setRefused(said(error)));
  }, [channel]);
  useEffect(look, [look]);
  if (refused) return <p className="guest-refused" role="alert">{refused} <button type="button" className="guest-quiet" onClick={look}>Try again</button></p>;
  if (!view) return <p role="status">Looking…</p>;
  return (
    <div className="guest-preview" tabIndex={0} role="group" aria-label="Preview">
      <p className="guest-note">{previewCounts(view)}. New messages and files show up for guests too.</p>
      <h3>#{view.channel.title}</h3>
      {view.channel.purpose && <p>{view.channel.purpose}</p>}
      {view.messages.slice(-20).map((m) => (
        <p key={m.id} className="guest-said"><b>{m.by.name}{m.by.kind === "guest" && <em>Guest</em>}</b>{m.text}{m.files?.map((f) => <small key={f.id}>{f.name}</small>)}</p>
      ))}
      {view.wiki.length > 0 && <><h4>Wiki</h4><ul>{view.wiki.map((p) => <li key={p.id}>{p.title}</li>)}</ul></>}
      {view.notes.length > 0 && <><h4>Notes</h4><ul>{view.notes.map((n) => <li key={n.id}>{n.text}</li>)}</ul></>}
      {view.files.length > 0 && <><h4>Files</h4><ul>{view.files.map((f) => <li key={f.id}>{f.name}</li>)}</ul></>}
    </div>
  );
}
