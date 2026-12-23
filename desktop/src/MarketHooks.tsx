// Market › Hooks ("hooks-market-v1"): the standalone hooks the marketplaces list
// (desktop/catalog-v2.mjs). Each opens a review with the whole command before Install; an install
// never runs the hook. The owner's alone.
import { useEffect, useState } from "react";
import { ArrowLeft, Webhook } from "lucide-react";
import type { State } from "./types";
import {
  HOOKS_MARKET_CAPABILITY,
  hookConditionsLine,
  hookEventLabel,
  isToolEvent,
  type Hook,
  type MarketHookListing,
  type MarketHookPreview,
} from "./shared/hooks";
import { Group, errorText } from "./SettingsRows";
import { InstallBotsPicker, resolveInstallTarget, type InstallBotsSelection, type InstallTarget } from "./InstallBotsPicker";
import { supportsMarketV2 } from "./MarketCatalog";
import { useMarketV2Catalog } from "./marketCache";
import { memberTeam } from "./teamAccess";
import { UpdateHost } from "./UpdateHost";
import { LoadingGrid } from "./LoadingGrid";
import { openHookNext } from "./hooksModel";
import "./plugins.css";
import "./marketapps.css";
import "./hooks.css";

const api = window.botkins;

/** The owner of a computer that lists Market hooks. */
export function hooksMarketAllowed(state: State) {
  return !memberTeam(state) && !state.remote?.using?.member && typeof api["market.hookPreview"] === "function";
}

const supportsHookMarket = (state: State) => !state.remote?.using || !!state.remote.using.capabilities?.includes(HOOKS_MARKET_CAPABILITY);

/** "Installed", "Update available" or nothing, for a listing's badge. */
export function hookListingBadge(listing: Pick<MarketHookListing, "installed" | "update">): { label: string; tone: "ok" | "warn" } | null {
  if (listing.update) return { label: "Update available", tone: "warn" };
  if (listing.installed?.length) return { label: "Installed", tone: "ok" };
  return null;
}

/** "Ada Example · v2.0.0 · Community", without repeating a marketplace that is its own author. */
export function hookByline(listing: Pick<MarketHookListing, "author" | "version" | "marketplaceName">) {
  return [listing.author && listing.author !== listing.marketplaceName ? listing.author : "", "v" + listing.version, listing.marketplaceName].filter(Boolean).join(" · ");
}

export default function MarketHooks({ state, refreshed, openHooks }: { state: State; refreshed: number; openHooks: () => void }) {
  const base = resolveInstallTarget(state);
  // Any owner's computer takes "all" or a list of bots for a hook.
  const target: InstallTarget = {
    ...base,
    needsUpdate: false,
    supported: !base.offline,
  };
  const supported = supportsHookMarket(state) && supportsMarketV2(state.remote);
  const [revision, setRevision] = useState(0);
  const { data: catalog, error: loadError } = useMarketV2Catalog(target.targetState.remote, supported, refreshed + revision);
  const [review, setReview] = useState<MarketHookPreview>();
  const [bots, setBots] = useState<InstallBotsSelection>("all");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [installed, setInstalled] = useState<Hook>();
  useEffect(() => {
    setReview(undefined);
    setInstalled(undefined);
    setError("");
  }, [target.hostId]);

  if (!supported) {
    return target.remoteHost ? (
      <Group>
        <UpdateHost name={target.remoteHost.name} hostId={target.remoteHost.id} what="install hooks from the Marketplace here" />
      </Group>
    ) : (
      <p className="set-status">Update Botkins to install hooks from the Marketplace.</p>
    );
  }

  async function open(listing: MarketHookListing) {
    setBusy(listing.id);
    setError("");
    setInstalled(undefined);
    try {
      const next = await api["market.hookPreview"](listing.id);
      // An update starts from the bots the installed hook runs for, not all bots.
      setBots(next.installed?.[0]?.bots ?? "all");
      setReview(next);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  }
  async function install() {
    if (!review || !bots) return;
    const current = review.installed?.[0];
    // A computer that doesn't say which bots the installed hook runs for can't keep them on an update.
    if (current && current.bots === undefined) {
      setError("Update " + (target.remoteHost?.name ?? "this computer") + " to update this hook from here.");
      return;
    }
    setBusy("install");
    setError("");
    try {
      // An update keeps the installed hook's bots and on/off state unless they were changed here.
      const hook = await api["market.hookInstall"](review.token, current ? (JSON.stringify(bots) === JSON.stringify(current.bots ?? "all") ? {} : { bots }) : { bots, enabled: true });
      setInstalled(hook);
      setRevision((n) => n + 1);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  }

  if (review) {
    const where = target.remoteHost?.name ?? "this computer";
    const conditions = hookConditionsLine(review.hook.conditions);
    return (
      <div className="plugin-detail hook-review">
        <button
          type="button"
          className="set-link plugin-back"
          onClick={() => {
            setReview(undefined);
            setInstalled(undefined);
            setError("");
          }}
        >
          <ArrowLeft size={14} aria-hidden="true" /> Back to hooks
        </button>
        <div className="plugin-detail-head">
          <div>
            <h3>{review.name}</h3>
            <p>{review.hook.description || review.summary}</p>
            <small>
              {hookByline(review)}
              {review.license ? " · " + review.license : ""}
            </small>
          </div>
        </div>
        <Group title="What it does">
          <div className="set-row stacked">
            <dl className="plugin-facts">
              <dt>Runs</dt>
              <dd>
                <span className="plugin-plain">{hookEventLabel(review.hook.event)}</span>
              </dd>
              <dt>Only when</dt>
              <dd>
                <span className="plugin-plain">{conditions || (isToolEvent(review.hook.event) ? "Every tool call" : "Every time")}</span>
              </dd>
              <dt>Time limit</dt>
              <dd>
                <span className="plugin-plain">{review.hook.timeoutSec} s</span>
              </dd>
              <dt>From</dt>
              <dd>
                <span className="plugin-plain">
                  {review.marketplaceName} @ {review.commit.slice(0, 7)}
                </span>
              </dd>
            </dl>
          </div>
        </Group>
        <Group title="Command" footer={"Someone else wrote this command. It runs on " + where + " with your account's access. Read all of it first."}>
          <div className="set-row stacked">
            <pre className="plugin-command hook-review-command" aria-label="Command">
              {review.hook.command}
            </pre>
          </div>
        </Group>
        {installed ? (
          <div className="plugin-notice hook-review-done" role="status">
            <div>
              <strong>{review?.installed?.length ? "Updated" : "Installed"} {installed.name}</strong>
              <p>{installed.enabled ? "It's on, and runs at the next matching event." : "It's off, as before. Switch it on in Hooks to run it."}</p>
            </div>
            <button
              type="button"
              className="set-button primary"
              onClick={() => {
                openHookNext(installed.id);
                openHooks();
              }}
            >
              Open in Hooks
            </button>
          </div>
        ) : (
          <>
            <InstallBotsPicker target={target} value={bots} onChange={setBots} disabled={busy !== ""} what="install hooks from here" grouped />
            <div className="plugin-detail-actions">
              {error && (
                <span className="set-status error-text" role="alert">
                  {error}
                </span>
              )}
              <button type="button" className="set-button primary" disabled={busy !== "" || !bots} onClick={() => void install()}>
                {busy === "install" ? "Installing…" : review.update ? "Install update" : "Install"}
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  const hooks = catalog?.hooks ?? [];
  return (
    <div className="market-hooks">
      <p className="set-foot hooks-market-intro">
        A hook runs a command on your computer when something happens in a chat. Review the whole command before you install one.
      </p>
      {(error || loadError) && (
        <p className="set-status error-text" role="alert">
          {error || loadError}
        </p>
      )}
      {!catalog && !loadError ? (
        <LoadingGrid label="Loading hooks" compact />
      ) : !hooks.length ? (
        <Group>
          <div className="int-empty">
            <span className="int-empty-icon" aria-hidden="true">
              <Webhook size={20} />
            </span>
            <strong>No hooks listed</strong>
            <p>Your marketplaces don't list any hooks yet. You can write your own in Settings › Hooks.</p>
            <button type="button" className="set-button" onClick={openHooks}>
              Open Hooks
            </button>
          </div>
        </Group>
      ) : (
        <ul className="market-hook-grid" aria-label="Hooks">
          {hooks.map((listing) => {
            const badge = hookListingBadge(listing);
            return (
              <li key={listing.id}>
                <button
                  type="button"
                  className="market-hook"
                  disabled={busy !== ""}
                  aria-label={"Review " + listing.name + (badge ? ", " + badge.label.toLowerCase() : "")}
                  onClick={() => void open(listing)}
                >
                  <span className="icon-tile clay" aria-hidden="true">
                    <Webhook size={15} />
                  </span>
                  <strong>{listing.name}</strong>
                  <small className="hook-card-summary">{listing.summary}</small>
                  <small>{hookByline(listing)}</small>
                  {badge && (
                    <span className="hook-badges">
                      <span className={"app-badge " + badge.tone}>{badge.label}</span>
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
