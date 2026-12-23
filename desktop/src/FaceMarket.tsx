import { useEffect, useState } from "react";
import type { MarketFace } from "../desktop/link/face-market.mjs";
import { setFaces, useFaces } from "./downloadedFaces";
import { useAsk } from "./Pages";

export function FaceMarket({ select, supported }: { select: (id: string) => void; supported: boolean }) {
  const installed = useFaces();
  const downloads = [...installed.values()].filter(face => !face.generated);
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<MarketFace[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setError("");
    setRows(undefined);
    window.botkins.faceCatalog().then(
      (list) => {
        if (active) setRows(list);
      },
      (e) => {
        if (active) setError(String(e.message));
      },
    );
    return () => {
      active = false;
    };
  }, [open, retry]);
  const dialogs = useAsk();
  async function change(id: string, remove: boolean, name = "") {
    if (remove && (await dialogs.ask({ title: `Remove “${name}”?`, body: "Bots using it show a built-in face until you download it again.", confirm: "Remove", danger: true })) === null) return;
    setBusy(id);
    setError("");
    try {
      setFaces(await (remove ? window.botkins.removeFace(id) : window.botkins.installFace(id)));
      if (!remove && supported) select(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Download failed.");
    } finally {
      setBusy("");
    }
  }
  return (
    <section className="face-market">
      {dialogs.node}
      <button type="button" className="set-button" aria-expanded={open} onClick={() => setOpen(!open)}>
        More faces
      </button>
      {open && (
        <div>
          {!supported && <p>Update the connected computer to use downloaded faces.</p>}
          {downloads.length > 0 && (
            <>
              <h4>Downloaded on this computer</h4>
              {downloads.map((face) => (
                <div className="face-market-row" key={face.id}>
                  <span>{face.name}</span>
                  <button type="button" className="set-button" disabled={!!busy} aria-label={"Remove " + face.name} onClick={() => void change(face.id, true, face.name)}>
                    Remove
                  </button>
                </div>
              ))}
            </>
          )}
          {error && (
            <p role="alert">
              {error}{" "}
              <button type="button" onClick={() => setRetry(retry + 1)}>
                Retry
              </button>
            </p>
          )}
          {!rows && !error && <p role="status">Loading faces…</p>}
          {rows?.map((face) => (
            <div className="face-market-row" key={face.key}>
              <img src={face.preview} loading="lazy" width="48" height="48" alt="" />
              <span>
                {face.name}
                <small>{face.collection}</small>
              </span>
              <button
                type="button"
                className="set-button"
                disabled={!!busy || (installed.has(face.key) && !supported)}
                onClick={() => (installed.has(face.key) ? select(face.key) : void change(face.key, false))}
              >
                {busy === face.key ? "Downloading…" : installed.has(face.key) ? "Use face" : "Download"}
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function PurgeFaces() {
  const faces = [...useFaces().values()].filter(face => !face.generated);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function purge() {
    setBusy(true);
    try {
      setFaces(await window.botkins.purgeFaces());
      setConfirm(false);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not remove downloaded faces.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="face-market">
      <h3>Downloaded faces</h3>
      <p>{faces.length} on this computer</p>
      {confirm ? (
        <>
          <p>Remove all downloaded faces from this computer? Bots using one show a built-in face until it is downloaded again.</p>
          <button type="button" className="set-button" disabled={busy} onClick={() => setConfirm(false)}>
            Cancel
          </button>{" "}
          <button type="button" className="set-button danger" disabled={busy} onClick={() => void purge()}>
            Remove all faces
          </button>
        </>
      ) : (
        <button type="button" className="set-button" disabled={!faces.length} onClick={() => setConfirm(true)}>
          Purge downloadable content
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
