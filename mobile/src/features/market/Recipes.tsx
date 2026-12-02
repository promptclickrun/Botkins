import { router, useLocalSearchParams } from "expo-router";
import { LayoutGrid, RotateCcw } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { A2uiSurface } from "@/features/chat/A2uiSurface";
import type { MarketRecipePreview, MarketRecipeSummary } from "@/link/types";
import { useMember } from "@/state/hooks";
import { api } from "@/state/link";
import { useApp } from "@/state/store";
import { Button, Group, IconTile, Loading, Page, radius, Row, space, T, Tap, useTheme } from "@/ui";
import { loadRecipes, MOBILE_A2UI_CATALOG_VERSION, useRecipes } from "./data";
import { SearchField } from "./parts";

export const recipesHref = () => "/market/recipes" as never;
export const recipeHref = (id: string, version?: string) =>
  ("/market/recipe?id=" + encodeURIComponent(id) + (version ? "&version=" + encodeURIComponent(version) : "")) as never;

function recipeStatusLabel(recipe: MarketRecipeSummary): string | undefined {
  if (recipe.updateRequired) return "Update required";
  if (recipe.delisted) return "Delisted";
  if (recipe.installed && recipe.updateAvailable) return "Update";
  if (recipe.installed) return "Installed";
  return undefined;
}

export function RecipeCard({ recipe, width = 200 }: { recipe: MarketRecipeSummary; width?: number }) {
  const { colors } = useTheme();
  const status = recipeStatusLabel(recipe);
  return (
    <Tap
      onPress={() => router.push(recipeHref(recipe.id, recipe.version))}
      sink={0.98}
      hitSlop={0}
      accessibilityLabel={`${recipe.title}, by ${recipe.author.name}`}
    >
      <View
        style={{
          width,
          backgroundColor: colors.surface,
          borderRadius: radius.lg,
          padding: space.md,
          gap: 6,
          borderWidth: 1,
          borderColor: colors.line,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <T variant="caption" color="muted" numberOfLines={1} style={{ flex: 1 }}>
            {recipe.author.name}
          </T>
          <T variant="caption" color={recipe.updateRequired ? "accent" : "muted"}>
            {status || `v${recipe.version}`}
          </T>
        </View>
        <T variant="headline" numberOfLines={1}>
          {recipe.title}
        </T>
        <T variant="footnote" color="ink2" numberOfLines={2}>
          {recipe.description || recipe.id}
        </T>
        {recipe.tags.length > 0 && (
          <T variant="caption" color="muted" numberOfLines={1}>
            {recipe.tags.slice(0, 3).join(" · ")}
          </T>
        )}
      </View>
    </Tap>
  );
}

export function RecipesPage() {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "installed">("all");
  const [refreshing, setRefreshing] = useState(false);
  const { supported, allowed, recipes, error, loading, reload } = useRecipes();

  const onRefresh = async () => {
    setRefreshing(true);
    await reload();
    setRefreshing(false);
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return recipes.filter((r) => {
      if (filter === "installed" && !r.installed) return false;
      if (!q) return true;
      const hay = `${r.title} ${r.description} ${r.author.name} ${r.author.id} ${r.id} ${r.tags.join(" ")}`.toLowerCase();
      return hay.includes(q);
    });
  }, [recipes, query, filter]);

  const installedCount = recipes.filter((r) => r.installed).length;

  return (
    <Page title="Recipes" keyboard onRefresh={onRefresh} refreshing={refreshing}>
      {!supported ? (
        <T variant="subhead" color="muted" center style={{ paddingVertical: space.huge }}>
          This host does not advertise Marketplace recipes yet.
        </T>
      ) : !allowed ? (
        <T variant="subhead" color="muted" center style={{ paddingVertical: space.huge }}>
          You do not have permission to browse recipes on this host.
        </T>
      ) : (
        <>
          <SearchField value={query} onChange={(text) => setQuery(text.slice(0, 200))} label="Search recipes, authors, tags" />
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Button
              title={`Browse (${recipes.length})`}
              size="sm"
              variant={filter === "all" ? "primary" : "secondary"}
              onPress={() => setFilter("all")}
            />
            <Button
              title={`Installed (${installedCount})`}
              size="sm"
              variant={filter === "installed" ? "primary" : "secondary"}
              onPress={() => setFilter("installed")}
            />
          </View>
          {error ? (
            <Group>
              <Row title={error} tone="accent" value="Retry" onPress={() => void reload()} />
            </Group>
          ) : null}
          {loading ? (
            <Loading />
          ) : filtered.length === 0 ? (
            <T variant="subhead" color="muted" center style={{ paddingVertical: space.huge }}>
              {filter === "installed" ? "No recipes installed on this host yet." : "No matching recipes found."}
            </T>
          ) : (
            <Group>
              {filtered.map((recipe) => (
                <Row
                  key={`${recipe.id}@${recipe.version}`}
                  leading={<IconTile icon={LayoutGrid} size={32} />}
                  title={recipe.title}
                  subtitle={`${recipe.author.name} · v${recipe.version}${recipe.tags.length ? " · " + recipe.tags.slice(0, 2).join(", ") : ""}`}
                  value={recipeStatusLabel(recipe)}
                  chevron
                  onPress={() => router.push(recipeHref(recipe.id, recipe.version))}
                />
              ))}
            </Group>
          )}
        </>
      )}
    </Page>
  );
}

export function RecipeDetailPage() {
  const { colors } = useTheme();
  const params = useLocalSearchParams<{ id?: string; version?: string }>();
  const id = typeof params.id === "string" ? params.id : "";
  const version = typeof params.version === "string" ? params.version : undefined;
  const hostId = useApp((s) => s.pairing?.serverId);
  const isOwner = !useMember();

  const [preview, setPreview] = useState<MarketRecipePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [resetKey, setResetKey] = useState(0);

  const fetchPreview = useCallback(async () => {
    if (!id) {
      setError("Missing recipe ID.");
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api["market.recipePreview"](id, {
        ...(version ? { version } : {}),
        clientCatalogVersion: MOBILE_A2UI_CATALOG_VERSION,
      });
      setPreview(res);
      setResetKey((k) => k + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load recipe preview.");
      setPreview(null);
    } finally {
      setLoading(false);
    }
  }, [id, version]);

  useEffect(() => {
    void fetchPreview();
  }, [fetchPreview]);

  const handleInstall = async () => {
    if (!preview?.reviewToken || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api["market.recipeInstall"](preview.reviewToken, {
        ...(hostId ? { expectedHostId: hostId } : {}),
      });
      await loadRecipes(true);
      setNotice(
        res.unchanged
          ? `Already up to date (v${res.version}).`
          : res.status === "updated"
            ? `Updated to v${res.version} on this host.`
            : `Installed v${res.version} on this host.`,
      );
      await fetchPreview();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Install failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleUninstall = async () => {
    if (!preview || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api["market.recipeUninstall"](preview.id);
      await loadRecipes(true);
      setNotice("Removed from this host. Existing chat cards keep working.");
      await fetchPreview();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Uninstall failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page title={preview?.title || "Recipe"} onRefresh={fetchPreview} refreshing={loading}>
      {loading && !preview ? (
        <Loading />
      ) : !preview ? (
        <Group>
          <Row title={error || "Recipe preview unavailable."} tone="accent" value="Retry" onPress={() => void fetchPreview()} />
        </Group>
      ) : (
        <>
          <View style={{ gap: 6 }}>
            <T variant="caption" color="muted">
              {preview.author.name} · v{preview.version} · {preview.license} · Catalog v{preview.minCatalogVersion}+
            </T>
            <T variant="subhead" color="ink2">
              {preview.description}
            </T>
            {preview.tags.length > 0 && (
              <T variant="caption" color="muted">
                {preview.tags.join(" · ")}
              </T>
            )}
          </View>

          {error ? (
            <View style={{ backgroundColor: colors.surface, borderRadius: radius.md, padding: space.md, borderWidth: 1, borderColor: colors.line }}>
              <T variant="footnote" color="accent">{error}</T>
            </View>
          ) : null}
          {notice ? (
            <View style={{ backgroundColor: colors.surface, borderRadius: radius.md, padding: space.md, borderWidth: 1, borderColor: colors.line }}>
              <T variant="footnote" color="ink">{notice}</T>
            </View>
          ) : null}

          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <T variant="headline">Interactive preview</T>
            {!preview.updateRequired && preview.surface ? (
              <Button
                title="Reset"
                size="sm"
                variant="secondary"
                icon={RotateCcw}
                onPress={() => setResetKey((k) => k + 1)}
              />
            ) : null}
          </View>

          {preview.updateRequired || !preview.surface ? (
            <View style={{ backgroundColor: colors.surface, borderRadius: radius.lg, padding: space.md, gap: 8, borderWidth: 1, borderColor: colors.line }}>
              <T variant="headline" color="accent">Update required</T>
              <T variant="footnote" color="ink2">{preview.compatibility.reason}</T>
              <View style={{ backgroundColor: colors.sunken, borderRadius: radius.md, padding: space.sm }}>
                <T variant="caption" color="ink2">{preview.fallbackText}</T>
              </View>
            </View>
          ) : (
            <View style={{ gap: 6 }}>
              <A2uiSurface
                chatId="preview"
                surface={preview.surface}
                rich={false}
                preview
                previewResetKey={resetKey}
              />
              <T variant="caption" color="muted">
                Isolated preview. Taps update example state in memory only and never message bots or change host data.
              </T>
            </View>
          )}

          <View style={{ gap: space.sm }}>
            {preview.updateRequired ? (
              <Button title="Update required" disabled wide onPress={() => {}} />
            ) : !isOwner ? (
              <T variant="footnote" color="muted" center>
                Only the host owner can install or remove recipes.
              </T>
            ) : preview.identicalInstalled ? (
              <Button title={`Installed on this host (v${preview.version})`} disabled wide onPress={() => {}} />
            ) : preview.reviewToken ? (
              <Button
                title={
                  busy
                    ? "Installing..."
                    : preview.installed
                      ? `Update to v${preview.version} on this host`
                      : "Install on this host"
                }
                disabled={busy}
                wide
                onPress={() => void handleInstall()}
              />
            ) : null}

            {preview.installed && isOwner ? (
              <Button
                title={busy ? "Working..." : "Uninstall"}
                variant="secondary"
                disabled={busy}
                wide
                onPress={() => void handleUninstall()}
              />
            ) : null}
          </View>

          <Group>
            <Row title="Recipe ID" value={preview.id} />
            <Row title="Verified digest" value={preview.sha256 ? `${preview.sha256.slice(0, 12)}...` : "Local"} />
            <Row title="Size" value={`${preview.bytes} B`} />
          </Group>
        </>
      )}
    </Page>
  );
}
