// Settings › Advanced › Image generation: which provider makes pictures when a bot calls
// generate_image, its model, a key or a server's address, the default shape, and "Make a test image"
// with the result or the failure shown in place. The phone has the same page
// (mobile/src/features/settings/ImageGen.tsx) with the same words (src/shared/imageGen.ts).
import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { Button } from "glisse";
import { LoadingGrid } from "./LoadingGrid";
import { Group, Row, ValueRow, errorText } from "./SettingsRows";
import { IMAGE_ASPECT_NAMES, imageProviderLine, imageTestLine, type ImageAspect, type ImageProviderId, type ImageProviderStatus, type ImageSettings, type ImageSettingsPatch, type ImageTestResult } from "./shared/imageGen";
import "./image-gen.css";

const openSettings = (tab: string) => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: tab }));

export function ImageGenSettings({ providerRevision, fail }: { providerRevision?: number; fail: (e: unknown) => void }) {
  const [status, setStatus] = useState<ImageSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<{ running: boolean; result?: ImageTestResult }>({ running: false });

  const load = (refresh = false) => {
    void window.botkins["images.settings"](refresh)
      .then(setStatus)
      .catch((e) => fail(errorText(e)));
  };
  useEffect(() => load(false), [providerRevision]);

  const change = (patch: ImageSettingsPatch) => {
    setBusy(true);
    setTest({ running: false });
    void window.botkins["images.set"](patch)
      .then(setStatus)
      .catch((e) => fail(errorText(e)))
      .finally(() => setBusy(false));
  };
  const saveKey = async (id: ImageProviderId, key: string | null) => {
    setBusy(true);
    try {
      setStatus(await window.botkins["images.setKey"](id as "openai", key));
      return true;
    } catch (e) {
      fail(errorText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const runTest = () => {
    setTest({ running: true });
    void window.botkins["images.test"]()
      .then((result) => setTest({ running: false, result }))
      .catch((e) => setTest({ running: false, result: { ok: false, failure: { kind: "provider", message: errorText(e) } } }));
  };

  if (!status) return <LoadingGrid label="Loading image settings" compact />;
  const chosen = status.providers.find((p) => p.id === status.provider);
  return (
    <>
      <Group
        title="Image generation"
        footer="Bots make pictures with this when you ask for one. Each picture shows in the chat where it was made."
        actions={
          <Button variant="glass" className="lg-compact" disabled={busy || test.running || !status.ready} onClick={runTest}>
            {test.running ? "Making…" : "Make a test image"}
          </Button>
        }
      >
        <Row label="Makes pictures" help={chosen ? imageProviderLine(chosen) : "Choose a provider to let bots make pictures."}>
          {(id, describedBy) => (
            <select id={id} aria-describedby={describedBy} value={status.provider ?? ""} disabled={busy} onChange={(e) => change({ provider: (e.target.value || null) as ImageProviderId | null })}>
              <option value="">None</option>
              {status.providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name + (p.ready ? "" : " (set up first)")}
                </option>
              ))}
            </select>
          )}
        </Row>
        <Row label="Default shape" help="A bot can ask for another.">
          {(id, describedBy) => (
            <select id={id} aria-describedby={describedBy} value={status.aspect} disabled={busy} onChange={(e) => change({ aspect: e.target.value as ImageAspect })}>
              {status.aspects.map((aspect) => (
                <option key={aspect} value={aspect}>
                  {IMAGE_ASPECT_NAMES[aspect] + " · " + aspect}
                </option>
              ))}
            </select>
          )}
        </Row>
        {chosen && <ProviderRows key={chosen.id} p={chosen} status={status} busy={busy} change={change} saveKey={saveKey} />}
        {(test.running || test.result) && <TestResult running={test.running} result={test.result} />}
      </Group>
      {!status.ready && status.needs && <p className="set-foot image-gen-needs">{status.needs}</p>}
    </>
  );
}

/** What the chosen provider needs: its key or the sign-in it reuses, its address, its model. */
function ProviderRows({ p, status, busy, change, saveKey }: { p: ImageProviderStatus; status: ImageSettings; busy: boolean; change: (patch: ImageSettingsPatch) => void; saveKey: (id: ImageProviderId, key: string | null) => Promise<boolean> }) {
  return (
    <>
      {p.reuses === "codex" && (
        <ValueRow
          label="ChatGPT sign-in"
          value={p.ready ? <span className="image-gen-ok"><Check size={14} aria-hidden="true" /> Signed in</span> : <button type="button" className="set-button" onClick={() => openSettings("Model providers")}>Sign in to Codex</button>}
          help="Pictures use your ChatGPT plan's limits, with no API key."
        />
      )}
      {p.reuses === "foundry" && (
        <ValueRow
          label="Azure resource"
          value={<button type="button" className="set-button" onClick={() => openSettings("Model providers")}>Model providers</button>}
          help="Uses the endpoint and key of your Azure Foundry provider."
        />
      )}
      {(p.key === "own" || p.key === "optional") && <KeyRow p={p} busy={busy} save={(key) => saveKey(p.id, key)} />}
      {p.server !== undefined && <ServerRow p={p} busy={busy} change={change} />}
      {!p.fixedModel && <ModelRow p={p} busy={busy} change={change} />}
      {p.id === "foundry" && (
        <Row label="Kind of deployment" help="Auto tells MAI image models by their name.">
          {(id, describedBy) => (
            <select id={id} aria-describedby={describedBy} value={status.foundryRoute} disabled={busy} onChange={(e) => change({ foundryRoute: e.target.value as ImageSettings["foundryRoute"] })}>
              <option value="auto">Auto</option>
              <option value="images">GPT Image or FLUX</option>
              <option value="mai">MAI image model</option>
            </select>
          )}
        </Row>
      )}
    </>
  );
}

/** A provider's own key: once saved it shows only as Saved, with Replace and Remove (which asks first). */
function KeyRow({ p, busy, save }: { p: ImageProviderStatus; busy: boolean; save: (key: string | null) => Promise<boolean> }) {
  const name = p.id === "compatible" ? "Server key" : p.name + " key";
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  if (p.hasKey && !editing)
    return (
      <div className="set-row">
        <div className="set-label">
          <span className="set-name">{name}</span>
          <small>Kept on this computer. Botkins never shows it again.</small>
        </div>
        <div className="set-control">
          <span className="image-gen-ok" role="status" aria-label={name + " is saved"}>
            <Check size={14} aria-hidden="true" /> Saved
          </span>
          <button type="button" className="set-button" disabled={busy} aria-label={"Replace " + name} onClick={() => setEditing(true)}>
            Replace
          </button>
          <button type="button" className="set-button danger" disabled={busy} aria-label={"Remove " + name} onClick={() => { if (window.confirm("Remove the " + name + "? Bots can't make pictures with " + p.name + " until you add one again.")) void save(null); }}>
            Remove
          </button>
        </div>
      </div>
    );
  return (
    <Row label={name} help={p.key === "optional" ? "Only if your server asks for one." : p.keyUrl ? "Make one at " + p.keyUrl.replace(/^https:\/\//, "") + "." : undefined}>
      {(id, describedBy) => (
        <form
          className="image-gen-inline"
          onSubmit={(e) => {
            e.preventDefault();
            if (!text.trim()) return;
            void save(text).then((ok) => {
              if (ok) {
                setText("");
                setEditing(false);
              }
            });
          }}
        >
          <input id={id} type="password" aria-describedby={describedBy} value={text} autoComplete="off" spellCheck={false} placeholder="Paste the key" onChange={(e) => setText(e.target.value)} />
          <button type="submit" className="set-button" disabled={busy || !text.trim()} aria-label={"Save " + name}>
            Save
          </button>
          {editing && (
            <button type="button" className="set-button" onClick={() => { setText(""); setEditing(false); }}>
              Cancel
            </button>
          )}
        </form>
      )}
    </Row>
  );
}

/** A server's address. A key is for the address it was given for, so a new address drops the saved key. */
function ServerRow({ p, busy, change }: { p: ImageProviderStatus; busy: boolean; change: (patch: ImageSettingsPatch) => void }) {
  const [text, setText] = useState(p.server ?? "");
  const dirty = text.trim() !== (p.server ?? "");
  return (
    <Row label="Server address" help={p.hasKey ? "Changing it removes the saved key." : p.serverDefault ? "Empty uses " + p.serverDefault + "." : "Its API's root, like http://localhost:8080/v1."}>
      {(id, describedBy) => (
        <form
          className="image-gen-inline"
          onSubmit={(e) => {
            e.preventDefault();
            if (!dirty) return;
            if (p.hasKey && !window.confirm("Change the address? The key saved for the old address is removed.")) return;
            change({ servers: { [p.id]: text.trim() || null } as ImageSettingsPatch["servers"] });
          }}
        >
          <input id={id} aria-describedby={describedBy} value={text} spellCheck={false} placeholder={p.serverDefault || "https://"} onChange={(e) => setText(e.target.value)} />
          <button type="submit" className="set-button" disabled={busy || !dirty}>
            Save
          </button>
        </form>
      )}
    </Row>
  );
}

function ModelRow({ p, busy, change }: { p: ImageProviderStatus; busy: boolean; change: (patch: ImageSettingsPatch) => void }) {
  const [text, setText] = useState(p.model);
  const dirty = text.trim() !== p.model;
  const listId = "image-models-" + p.id;
  const label = p.id === "foundry" ? "Deployment" : p.id === "comfyui" ? "Checkpoint" : "Model";
  return (
    <Row label={label} help={p.id === "foundry" ? "The name you gave the image model in your Azure resource." : p.id === "comfyui" ? "A file in ComfyUI's models/checkpoints folder." : p.modelRequired ? undefined : "Empty uses the provider's default."}>
      {(id, describedBy) => (
        <form className="image-gen-inline" onSubmit={(e) => { e.preventDefault(); if (dirty) change({ models: { [p.id]: text.trim() || null } }); }}>
          <input id={id} aria-describedby={describedBy} value={text} list={p.models.length ? listId : undefined} spellCheck={false} onChange={(e) => setText(e.target.value)} />
          {p.models.length > 0 && (
            <datalist id={listId}>
              {p.models.map((m) => <option key={m} value={m} />)}
            </datalist>
          )}
          <button type="submit" className="set-button" disabled={busy || !dirty}>
            Save
          </button>
        </form>
      )}
    </Row>
  );
}

/** The test picture, or the failure, in place: the loading grid while it is made. */
function TestResult({ running, result }: { running: boolean; result?: ImageTestResult }) {
  return (
    <div className="set-row stacked image-gen-test" aria-live="polite">
      {running ? (
        <div className="image-gen-test-box">
          <LoadingGrid delay={0} compact label="Making a test image" />
        </div>
      ) : result?.ok ? (
        <>
          {result.image.base64 ? (
            <img className="image-gen-test-picture" src={"data:" + result.image.mime + ";base64," + result.image.base64} alt="The test picture" />
          ) : null}
          <small>{imageTestLine(result)}</small>
        </>
      ) : result ? (
        <div className="image-gen-test-failed" role="alert">
          <strong>It didn't work.</strong> <span>{imageTestLine(result)}</span>
        </div>
      ) : null}
    </div>
  );
}
