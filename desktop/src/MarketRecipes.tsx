import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { studioApi } from "./StudioReview";
import { studioEditUrl, studioUrl } from "./recipeStudio";
import { ArrowLeft, Check, Download, LayoutTemplate, Loader2, RotateCcw, ShieldAlert, Trash2 } from "lucide-react";
import { Button, SearchField } from "glisse";
import { GlassTabBar } from "./GlisseUI";
import A2uiSurfaceView from "./A2uiSurface";
import { useAsk } from "./Pages";
import { Group, More, ValueRow } from "./SettingsRows";
import { memberTeam, teamCan } from "./teamAccess";
import { UpdateHost } from "./UpdateHost";
import type { MarketRecipeListResult, MarketRecipePreview, MarketRecipeSummary, State } from "./types";
import "./marketrecipes.css";

const api = window.botkins;

export const RECIPE_MARKET_CAPABILITY = "a2ui-recipes-market-v1";
export const DESKTOP_A2UI_CATALOG_VERSION = 3;

export function supportsRecipeMarket(remote: State["remote"]): boolean {
  if (typeof api["market.recipeList"] !== "function") return false;
  if (!remote?.using) return true;
  return Array.isArray(remote.using.capabilities) && remote.using.capabilities.includes(RECIPE_MARKET_CAPABILITY);
}

type FilterMode = "all" | "installed";

export default function MarketRecipes({
  state,
  refreshed = 0,
  initialRecipeId,
  onClearInitial,
}: {
  state: State;
  refreshed?: number;
  initialRecipeId?: string;
  onClearInitial?: () => void;
}) {
  const supported = supportsRecipeMarket(state.remote);
  const canRead = teamCan(state, "skills", "read");
  const isOwner = !state.remote?.using?.member && !memberTeam(state);
  const chooser = useRef<HTMLInputElement>(null);

  const [mode, setMode] = useState<FilterMode>("all");
  const [query, setQuery] = useState("");
  const [catalog, setCatalog] = useState<MarketRecipeListResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState<string | undefined>(initialRecipeId);

  useEffect(() => {
    if (initialRecipeId) {
      setSelectedId(initialRecipeId);
      onClearInitial?.();
    }
  }, [initialRecipeId, onClearInitial]);

  const loadList = useCallback(
    async (refresh = false) => {
      if (!supported || !canRead || typeof api["market.recipeList"] !== "function") return;
      setLoading(true);
      setError("");
      try {
        const res = await api["market.recipeList"]({
          refresh,
          clientCatalogVersion: DESKTOP_A2UI_CATALOG_VERSION,
        });
        setCatalog(res);
        if (res.error) setError(res.error);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not load Marketplace recipes.");
      } finally {
        setLoading(false);
      }
    },
    [supported, canRead],
  );

  useEffect(() => {
    void loadList(refreshed > 0);
    const reload = () => void loadList(false);
    window.addEventListener("studio-installed", reload);
    return () => window.removeEventListener("studio-installed", reload);
  }, [loadList, refreshed, state.remote?.using?.id]);

  const recipes = useMemo(() => {
    const all = catalog?.recipes ?? [];
    const byMode = mode === "installed" ? all.filter((r) => r.installed) : all;
    const q = query.trim().toLowerCase();
    if (!q) return byMode;
    return byMode.filter(
      (r) =>
        r.title.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q) ||
        r.id.toLowerCase().includes(q) ||
        r.author.name.toLowerCase().includes(q) ||
        r.author.id.toLowerCase().includes(q) ||
        r.tags.some((t) => t.toLowerCase().includes(q)),
    );
  }, [catalog, mode, query]);

  const installedCount = useMemo(() => (catalog?.recipes ?? []).filter((r) => r.installed).length, [catalog]);

  if (!supported) {
    return (
      <Group>
        <div className="int-empty plugin-unavailable">
          <span className="int-empty-icon" aria-hidden="true">
            <ShieldAlert size={20} />
          </span>
          <strong>Recipes need an update</strong>
          <p>Update Botkins on your computer to get recipes.</p>
        </div>
      </Group>
    );
  }

  if (selectedId) {
    return (
      <RecipeDetailView
        key={`${state.remote?.using?.id}:${selectedId}`}
        id={selectedId}
        isOwner={isOwner}
        remote={state.remote?.using}
        hostLabel={state.remote?.using?.name || "this computer"}
        back={() => setSelectedId(undefined)}
        onChanged={() => void loadList(false)}
      />
    );
  }

  return (
    <div className="market-recipes">
      <GlassTabBar
        className="plugin-mode-tabs-glass"
        aria-label="Recipes filter"
        value={mode}
        items={[
          { value: "all", label: "Browse" },
          { value: "installed", label: `Installed (${installedCount})` },
        ]}
        onValueChange={(next) => setMode(next as FilterMode)}
      />
      <div className="market-recipes-toolbar">
        <SearchField aria-label="Search recipes" placeholder="Search recipes, authors, tags" value={query} onValueChange={setQuery} />
      </div>
      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}
      {loading && !catalog ? (
        <p className="set-status">Loading recipes…</p>
      ) : recipes.length === 0 ? (
        <Group>
          <div className="set-row">
            <small>{mode === "installed" ? "No recipes installed yet." : "No recipes match your search."}</small>
          </div>
        </Group>
      ) : (
        <div className="market-recipes-grid" role="list" aria-label="Marketplace recipes">
          {recipes.map((recipe) => (
            <RecipeCard key={recipe.id} recipe={recipe} onOpen={() => setSelectedId(recipe.id)} />
          ))}
        </div>
      )}
      {isOwner && (
        <div className="market-recipes-make">
          <input hidden ref={chooser} type="file" accept=".recipe.json,.json" onChange={e => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (files.length) window.dispatchEvent(new CustomEvent("studio-files", { detail: files }));
          }} />
          <Button onClick={() => chooser.current?.click()}>Import recipe</Button>
          <Button onClick={() => void api.openLink(studioUrl).catch(err => setError(String(err)))}>Open Card Studio</Button>
        </div>
      )}
    </div>
  );
}

export function RecipeCard({ recipe, onOpen }: { recipe: MarketRecipeSummary; onOpen: () => void }) {
  return (
    <button
      type="button"
      role="listitem"
      className="market-recipe-card"
      onClick={onOpen}
      aria-label={`${recipe.title} by ${recipe.author.name}, version ${recipe.version}`}
    >
      <div className="market-recipe-card-head">
        <h3 className="market-recipe-card-title">{recipe.title}</h3>
        {recipe.updateRequired ? (
          <span className="market-recipe-badge warn">Update required</span>
        ) : recipe.updateAvailable ? (
          <span className="market-recipe-badge update">Update</span>
        ) : recipe.installed ? (
          <span className="market-recipe-badge installed">Installed</span>
        ) : null}
      </div>
      <p className="market-recipe-card-desc">{recipe.description}</p>
      <div className="market-recipe-meta">
        <span>{recipe.author.name}</span>
        <span>·</span>
        <span>v{recipe.version}</span>
        {recipe.delisted && <span>· Delisted</span>}
      </div>
    </button>
  );
}

export function RecipeDetailView({
  id,
  isOwner,
  hostLabel,
  remote,
  back,
  onChanged,
}: {
  id: string;
  isOwner: boolean;
  hostLabel: string;
  remote?: NonNullable<State["remote"]>["using"];
  back: () => void;
  onChanged: () => void;
}) {
  const [preview, setPreview] = useState<MarketRecipePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [statusNote, setStatusNote] = useState("");
  const [resetKey, setResetKey] = useState(0);
  const dialogs = useAsk();

  const loadPreview = useCallback(async () => {
    if (typeof api["market.recipePreview"] !== "function") return;
    setLoading(true);
    setError("");
    try {
      const res = await api["market.recipePreview"](id, {
        clientCatalogVersion: DESKTOP_A2UI_CATALOG_VERSION,
      });
      setPreview(res);
      setResetKey((k) => k + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load recipe preview.");
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  const edit = async () => {
    if (!isOwner || !preview || busy) return;
    setBusy(true);
    setError("");
    try {
      const get = studioApi["market.recipeDraftExport"];
      if (!get) throw new Error("Update Botkins to edit recipes in Card Studio.");
      const envelope = await get(preview.id);
      await api.openLink(studioEditUrl(envelope));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open this recipe in Card Studio.");
    } finally { setBusy(false); }
  };

  const handleInstall = async () => {
    if (!preview?.reviewToken || typeof api["market.recipeInstall"] !== "function") return;
    setBusy(true);
    setError("");
    setStatusNote("");
    try {
      const res = await api["market.recipeInstall"](preview.reviewToken, {
        expectedHostId: preview.hostId,
      });
      setStatusNote(
        res.unchanged
          ? `Already up to date on ${hostLabel}.`
          : res.status === "updated"
            ? `Updated to v${res.version} on ${hostLabel}.`
            : `Installed v${res.version} on ${hostLabel}.`,
      );
      onChanged();
      await loadPreview();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Install failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleUninstall = async () => {
    if (!preview || typeof api["market.recipeUninstall"] !== "function") return;
    if ((await dialogs.ask({ title: `Remove “${preview.title}”${remote ? ` from ${hostLabel}` : ""}?`, body: "Cards already sent can no longer start its linked flow.", confirm: "Remove recipe", danger: true })) === null) return;
    setBusy(true);
    setError("");
    setStatusNote("");
    try {
      await api["market.recipeUninstall"](preview.id);
      setStatusNote(`Removed from ${hostLabel}. Cards already sent can no longer start its linked flow.`);
      onChanged();
      await loadPreview();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove the recipe.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="market-recipe-detail">
      <div>
        <button type="button" className="btn ghost" onClick={back}>
          <ArrowLeft size={14} aria-hidden="true" />
          Back to Recipes
        </button>
      </div>

      {loading && !preview ? (
        <p className="set-status">
          <Loader2 size={14} className="spin" aria-hidden="true" /> Loading recipe…
        </p>
      ) : null}

      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}

      {statusNote && (
        <p className="set-status" role="status">
          {statusNote}
        </p>
      )}

      {preview && (
        <>
          <div className="market-recipe-detail-head">
            <div>
              <h2 style={{ margin: "0 0 4px" }}>{preview.title}</h2>
              <p style={{ margin: "0 0 8px", color: "var(--muted)", fontSize: 13 }}>{preview.description}</p>
              <div className="market-recipe-meta">
                <span>By {preview.author.name}</span>
                <span>·</span>
                <span>v{preview.version}</span>
              </div>
            </div>
            <div className="market-recipe-detail-actions">
              {isOwner && !preview.updateRequired && (remote && !remote.capabilities?.includes("a2ui-recipe-drafts-v1")
                ? <UpdateHost name={hostLabel} hostId={remote.id} what="edit recipes in Card Studio" />
                : <Button disabled={busy} onClick={() => void edit()}>Edit in Card Studio</Button>)}
              {isOwner && !preview.delisted && (
                <Button
                  variant="filled"
                  disabled={busy || preview.updateRequired || preview.identicalInstalled || !preview.reviewToken}
                  icon={preview.identicalInstalled ? <Check size={14} /> : <Download size={14} />}
                  onClick={() => void handleInstall()}
                >
                  {preview.updateRequired
                    ? "Update required"
                    : preview.identicalInstalled
                      ? "Installed"
                      : preview.updateAvailable
                        ? `Update on ${hostLabel}`
                        : `Install on ${hostLabel}`}
                </Button>
              )}
              {isOwner && preview.installed && (
                <Button variant="glass" disabled={busy} icon={<Trash2 size={14} />} onClick={() => void handleUninstall()}>
                  Remove
                </Button>
              )}
            </div>
          </div>

          <section className="market-recipe-preview-stage" aria-label="Interactive recipe preview">
            <div className="market-recipe-preview-bar">
              <span className="market-recipe-preview-label">
                <LayoutTemplate size={14} aria-hidden="true" />
                Preview with sample data
              </span>
              {!preview.updateRequired && preview.surface && (
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => setResetKey((k) => k + 1)}
                  aria-label="Reset example state"
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  Reset
                </button>
              )}
            </div>

            {preview.updateRequired || !preview.surface ? (
              <div className="market-recipe-fallback" role="status">
                <strong>Update required</strong>
                <span style={{ fontSize: 12.5, color: "var(--muted)" }}>{preview.compatibility.reason}</span>
                <pre>{preview.fallbackText}</pre>
              </div>
            ) : (
              <A2uiSurfaceView chatId="preview" surface={preview.surface} preview previewResetKey={resetKey} />
            )}
          </section>
          <More label="Details">
            <Group>
              <ValueRow label="License" value={preview.license} />
              {preview.tags.length > 0 && <ValueRow label="Tags" value={preview.tags.join(", ")} />}
              <ValueRow label="Checksum" value={<span className="market-recipe-digest">sha256:{preview.sha256.slice(0, 12)}</span>} />
            </Group>
          </More>
          {dialogs.node}
        </>
      )}
    </div>
  );
}
