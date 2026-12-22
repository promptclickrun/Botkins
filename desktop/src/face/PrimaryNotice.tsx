// One primary bot per person (spec page 7). When it is gone, a replacement is offered here instead of
// the next bot quietly taking its place. The rules are in shared/botSpace.ts.

import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { BotAvatar } from "../Avatar";
import { keepPrimary, primaryStatus, replacements } from "../shared/botSpace";
import { keepAs, keptText, onKept, parseKept } from "../primaryKept";
import { teamCan } from "../teamAccess";
import type { State } from "../types";
import { FaceAction } from "./FacePage";
import "./bots.css";

/** Keep one mounted for as long as the workspace is open (key: `primaryKey`); it draws only when `show`. */
export default function PrimaryNotice({ state, storageKey, show, fail }: { state: State; storageKey: string; show: boolean; fail: (e: unknown) => void }) {
  const text = useSyncExternalStore(onKept, () => keptText(storageKey));
  const kept = useMemo(() => parseKept(text), [text]);
  const [picked, setPicked] = useState("");
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState(false);
  const title = useId();
  // A computer that is away, or back but not heard from yet, has bots we can't see. They aren't gone.
  const hosts = (state.remote?.unifiedHosts ?? []).filter((h) => !h.local && h.id !== "local");
  const away = hosts.filter((h) => h.state !== "online" || !state.bots.some((b) => b.hostId === h.id));
  const status = primaryStatus(kept, state.bots, away);
  const next = keepPrimary(kept, state.bots, status);
  useEffect(() => {
    if (next && next !== kept) keepAs(storageKey, next);
  }, [next?.id, next?.name, next?.hostId]);

  if (!show || closed) return null;
  if (status.kind === "away") {
    if (hosts.find((h) => h.id === kept?.hostId)?.state !== "offline") return null;
    return (
      <section className="primary-notice" role="status">
        <p>{status.name} is on {status.computer ?? "a computer"} that is offline. It’s back when the computer is.</p>
        <FaceAction onClick={() => setClosed(true)}>OK</FaceAction>
      </section>
    );
  }
  if (status.kind !== "missing") return null;
  const choices = teamCan(state, "agents", "manage") ? replacements(state.bots, "") : state.bots.slice(0, 1);
  const choice = choices.find((b) => b.id === picked) ?? choices[0];
  if (!choice) return null;
  const choose = async () => {
    setBusy(true);
    try {
      if (state.bots[0]?.id !== choice.id) await window.botkins.makePrimary(choice.id);
      keepAs(storageKey, choice);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="primary-notice" role="region" aria-labelledby={title}>
      <h2 id={title}>{status.name} isn’t here any more</h2>
      <p>Choose who is first on Home now.</p>
      <div className="primary-choices" role="radiogroup" aria-labelledby={title}>
        {choices.map((b) => (
          <label key={b.id}>
            <input type="radio" name={title} checked={b.id === choice.id} onChange={() => setPicked(b.id)} />
            <BotAvatar bot={b} size={34} />
            <span>{b.name}</span>
          </label>
        ))}
      </div>
      <FaceAction primary disabled={busy} onClick={() => void choose()}>Make {choice.name} primary</FaceAction>
    </section>
  );
}
