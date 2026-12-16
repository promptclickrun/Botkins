// Real-time computer use and the Default computer-use model ("computer-use-model-v1"), under the
// Computer use switch. Neither grants access: Computer use does. The computer enforces the rules
// (desktop/workspace.mjs); this only says what runs and why real-time can't turn on yet.
import { useEffect, useId, useState } from "react";
import { Radio } from "lucide-react";
import { Switch } from "glisse";
import { ModelBadge, useDefaultProvider } from "./ModelPicker";
import { pickerHost } from "./ModelPickerHost";
import { findModel, useModelCatalog } from "./providers";
import { errorText } from "./SettingsRows";
import { UpdateHost } from "./UpdateHost";
import {
  COMPUTER_USE_MODEL_CAP, computerTransport, computerUseMode, LIVE_CAVEAT, LIVE_HELP, LIVE_TITLE, liveBlocker, MODE_HELP, MODE_LABELS,
  MODEL_INHERIT, MODEL_TITLE, MODEL_UNAVAILABLE,
} from "./shared/computerUseMode";
import type { ModelChoice, ModelInfo, Preferences, State } from "./types";

/**
 * The computer the controls change: null is this computer; a remote must say it supports them.
 * `hostId` is the remote's own id (for Update); `catalog` is the unified view's list host (listHost).
 */
export type ComputerUseHost = { name: string; capabilities?: readonly string[]; member?: boolean; hostId?: string; catalog?: string } | null;

/** A saved choice the catalog no longer offers, or one it says can't read images. Never replaced by another model. */
export function modelWarning(choice: ModelChoice | undefined, models: ModelInfo[], ready: boolean, defaultProvider?: string) {
  if (!choice || !ready) return "";
  const info = findModel(models, choice, defaultProvider);
  if (!info?.available) return MODEL_UNAVAILABLE;
  return info.vision === false ? "This model can't read images, so real-time computer use stops instead of switching models." : "";
}

/** Opens a Settings page from anywhere: the Computer pane as well as Settings itself (app.tsx). */
export const openSettingsPage = (tab: "Default models" | "Decision") => () =>
  window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: tab }));

/** The computer whose Settings are shown: this one, or the remote in use (unified: the Settings computer, settingsState). */
export function computerUseHost(state: State): ComputerUseHost {
  const using = state.remote?.using;
  if (!using) return null;
  return { name: using.name, capabilities: using.capabilities, member: using.member, hostId: using.id, catalog: pickerHost(state).hostId };
}

export function computerUseModesShown(host: ComputerUseHost) {
  if (!host) return "on";
  if (host.member) return "hidden";
  return host.capabilities?.includes(COMPUTER_USE_MODEL_CAP) ? "on" : "update";
}

export function ComputerUseModes({ settings, host, openDefaults, openDecision }: {
  settings: Pick<Preferences, "computerUse" | "realtimeComputerUse" | "decisionModel" | "computerUseModel">;
  host: ComputerUseHost;
  /** Opens Settings › All defaults, where the Default computer-use model is chosen. */
  openDefaults?: () => void;
  openDecision?: () => void;
}) {
  const id = useId();
  const [held, setHeld] = useState<boolean>();
  const [problem, setProblem] = useState("");
  const shown = computerUseModesShown(host);
  const catalog = useModelCatalog(host?.catalog, shown === "on");
  const defaultProvider = useDefaultProvider(host?.catalog);
  // A newer value from the computer replaces a held one.
  useEffect(() => setHeld(undefined), [settings.realtimeComputerUse]);
  if (shown === "hidden") return null;
  if (shown === "update") return <UpdateHost name={host!.name} what="use real-time computer use" hostId={host!.hostId} />;
  const on = held ?? settings.realtimeComputerUse === true;
  const mode = computerUseMode({ ...settings, realtimeComputerUse: on });
  const warning = modelWarning(settings.computerUseModel, catalog.models, !catalog.loading && !catalog.error, defaultProvider);
  const blocker = liveBlocker(settings) || warning;
  const transport = settings.computerUseModel && !warning && computerTransport(findModel(catalog.models, settings.computerUseModel, defaultProvider));
  const change = (next: boolean) => {
    setHeld(next);
    setProblem("");
    void window.botkins.setPreferences({ realtimeComputerUse: next }).catch((error: unknown) => {
      setHeld(undefined);
      setProblem(errorText(error));
    });
  };
  return (
    <div className="access-cua-card" aria-label="Computer use mode" role="group">
      <div className="access-cua-perm-row">
        <span>
          <strong>Mode</strong>
          <small>{MODE_HELP[mode]}</small>
        </span>
        <span className={"set-pill" + (mode === "live" ? " ok" : "")} aria-live="polite">
          {mode === "live" && <Radio size={12} aria-hidden="true" />} {MODE_LABELS[mode]}
        </span>
      </div>
      <div className="access-cua-perm-row">
        <label htmlFor={id} className="access-cua-label">
          <strong>{LIVE_TITLE}</strong>
          <small id={id + "-help"}>{LIVE_HELP}</small>
        </label>
        <Switch
          id={id}
          aria-label={LIVE_TITLE}
          aria-describedby={id + "-help " + id + "-caveat"}
          checked={on}
          disabled={held !== undefined || (!on && !!blocker)}
          onCheckedChange={change}
        />
      </div>
      {!on && blocker && (
        <p className="access-cua-note" role="status">
          {blocker}{" "}
          {blocker.includes("Decision") && openDecision && <button type="button" className="set-link" onClick={openDecision}>Choose a Decision model</button>}
        </p>
      )}
      <p className="access-cua-note" id={id + "-caveat"}>{LIVE_CAVEAT}</p>
      <div className="access-cua-perm-row">
        <span>
          <strong>{MODEL_TITLE}</strong>
          <small>{transport || "Used by standard and real-time computer use."}</small>
        </span>
        <span className="set-value">
          {settings.computerUseModel ? <ModelBadge choice={settings.computerUseModel} hostId={host?.catalog} models={catalog.models} /> : MODEL_INHERIT}
          {openDefaults && <> <button type="button" className="set-link" onClick={openDefaults}>Change</button></>}
        </span>
      </div>
      {warning && (on || blocker !== warning) && <p className="access-cua-warn" role="status">{warning}</p>}
      {problem && <p className="access-cua-warn" role="alert">{problem}</p>}
    </div>
  );
}
