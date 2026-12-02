import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Check, Download, LayoutTemplate, Loader2, RotateCcw, ShieldAlert, Trash2 } from "lucide-react";
import { Button, SearchField } from "glisse";
import { GlassTabBar } from "./GlisseUI";
import A2uiSurfaceView from "./A2uiSurface";
import { Group } from "./SettingsRows";
import { teamCan } from "./teamAccess";
import type { MarketRecipeListResult, MarketRecipePreview, MarketRecipeSummary, State } from "./types";
import "./marketrecipes.css";

const api = window.botkins;

export const RECIPE_MARKET_CAPABILITY = "a2ui-recipes-market-v1";
export const DESKTOP_A2UI_CATALOG_VERSION = 1;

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
  const isOwner = !state.remote?.using?.member;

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
          <p>Update Botkins on this host to browse and install Marketplace recipes.</p>
        </div>
      </Group>
    );
  }

  if (selectedId) {
    return (
      <RecipeDetailView
        id={selectedId}
        isOwner={isOwner}
        hostLabel={state.remote?.using?.name || "this host"}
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
            <small>{mode === "installed" ? "No recipes installed on this host yet." : "No recipes match your search."}</small>
          </div>
        </Group>
      ) : (
        <div className="market-recipes-grid" role="list" aria-label="Marketplace recipes">
          {recipes.map((recipe) => (
            <RecipeCard key={recipe.id} recipe={recipe} onOpen={() => setSelectedId(recipe.id)} />
          ))}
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
      {recipe.tags.length > 0 && (
        <div className="market-recipe-tags">
          {recipe.tags.slice(0, 4).map((tag) => (
            <span key={tag} className="market-recipe-tag">
              {tag}
            </span>
          ))}
        </div>
      )}
    </button>
  );
}

export function RecipeDetailView({
  id,
  isOwner,
  hostLabel,
  back,
  onChanged,
}: {
  id: string;
  isOwner: boolean;
  hostLabel: string;
  back: () => void;
  onChanged: () => void;
}) {
  const [preview, setPreview] = useState<MarketRecipePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [statusNote, setStatusNote] = useState("");
  const [resetKey, setResetKey] = useState(0);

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
    setBusy(true);
    setError("");
    setStatusNote("");
    try {
      await api["market.recipeUninstall"](preview.id);
      setStatusNote(`Removed from ${hostLabel}. Existing chat cards stay intact.`);
      onChanged();
      await loadPreview();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Uninstall failed.");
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
          <Loader2 size={14} className="spin" aria-hidden="true" /> Verifying signed recipe…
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
                <span>·</span>
                <span>{preview.license}</span>
                <span>·</span>
                <span className="market-recipe-digest">sha256:{preview.sha256.slice(0, 12)}</span>
              </div>
            </div>
            <div className="market-recipe-detail-actions">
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
                  Uninstall
                </Button>
              )}
            </div>
          </div>

          <section className="market-recipe-preview-stage" aria-label="Interactive recipe preview">
            <div className="market-recipe-preview-bar">
              <span className="market-recipe-preview-label">
                <LayoutTemplate size={14} aria-hidden="true" />
                Live isolated preview (in-memory sample data)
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
        </>
      )}
    </div>
  );
}
