// The Marketplace opens on a featured bot. Search and all available categories stay within reach.
import { MenuView } from "@react-native-menu/menu";
import { LinearGradient } from "expo-linear-gradient";
import { router } from "expo-router";
import { LayoutGrid, Package, Puzzle, Search, SlidersHorizontal, Store, UserRound, Webhook, Workflow as WorkflowIcon } from "lucide-react-native";
import { useDeferredValue, useMemo, useState } from "react";
import { View } from "react-native";
import type { MarketAgent } from "@/link/types";
import { useCan, useCapability, useHostCapability, useHostMember } from "@/state/hooks";
import { useApp } from "@/state/store";
import { useAppActive } from "@/state/useAppActive";
import { BotAvatar, Button, Dot, EmptyState, Glass, Group, IconTile, Loading, Page, radius, Row, Skeleton, space, T, Tap, useOnShow, useShape, useTabReady, useTheme } from "@/ui";
import { SearchDock } from "@/ui/SearchDock";
import { agentHref } from "./agents/logic";
import { BotArt, useBotCover } from "./art";
import { cardLine, landingResults, landingShelves, marketCategories, matches, type MarketCategories, type MarketCategoryId } from "./catalog";
import { needsPerson } from "../../../../desktop/src/shared/addons";
import { itemHref, useAdded } from "./addons";
import { addTemplate, BotCard, CatalogRow, SectionHead, Shelf, SkillCard, SkillRow, skillsHref, TileGrid } from "./catalogParts";
import { loadMcpCatalog, useFeaturedSkills, useMcpCatalog, useRecipes, useTemplates } from "./data";
import { TileSkeleton } from "./parts";
import { RecipeCard, recipeHref, recipesHref } from "./Recipes";

const openSkill = (id: string) => router.push(("/market/skills?open=" + encodeURIComponent(id)) as never);

function Categories({ categories }: { categories: MarketCategories }) {
  const { colors, control } = useTheme();
  const size = control.field;
  const items = [...categories.primary, ...categories.more];
  return (
    <MenuView
      title="Browse categories"
      isAnchoredToRight
      actions={items.map(({ id, label, subtitle }) => ({ id, title: label, subtitle }))}
      onPressAction={({ nativeEvent }) => {
        const choice = items.find(item => item.id === nativeEvent.event);
        if (choice) router.push(choice.route as never);
      }}
    >
      <View accessible accessibilityRole="button" accessibilityLabel="Browse categories">
        <Glass interactive style={{ width: size, height: size, borderRadius: size / 2, alignItems: "center", justifyContent: "center" }}>
          <SlidersHorizontal size={21} color={colors.ink} strokeWidth={2.2} />
        </Glass>
      </View>
    </MenuView>
  );
}

/** Tapping the portrait opens details. Add bot opens the editable setup, as on the Bots page. */
function Hero({ agent }: { agent: MarketAgent }) {
  const { panel } = useBotCover(agent.id, agent.look);
  const source = agent.author || agent.marketplaceName;
  return (
    <LinearGradient colors={panel} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={{ borderRadius: radius.lg, overflow: "hidden" }}>
      <Tap onPress={() => router.push(agentHref(agent.id))} sink={0.98} hitSlop={0} accessibilityLabel={["Featured", agent.name, agent.categoryName, agent.summary].filter(Boolean).join(", ")}>
        <BotArt id={agent.id} look={agent.look} height={166} avatar={104} featured />
        <View style={{ padding: space.lg, paddingBottom: space.sm, gap: space.xs }}>
          <T variant="title2" numberOfLines={2}>{agent.name}</T>
          {!!agent.summary && <T variant="subhead" color="ink2" numberOfLines={3}>{agent.summary}</T>}
        </View>
      </Tap>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingBottom: space.lg }}>
        <T variant="footnote" color="ink2" numberOfLines={2} style={{ flexGrow: 1, flexShrink: 1, flexBasis: 108 }}>
          {[source && "By " + source, agent.categoryName].filter(Boolean).join(" · ")}
        </T>
        <Button title="Add bot" size="sm" style={{ borderRadius: radius.pill, minHeight: 44 }} accessibilityLabel={"Add " + agent.name} onPress={() => addTemplate(agent.id)} />
      </View>
    </LinearGradient>
  );
}

/** A grey stand-in for the featured bot while the templates load. */
function HeroSkeleton() {
  const { colors } = useTheme();
  return <View style={{ height: 320, borderRadius: radius.lg, backgroundColor: colors.surface }} accessibilityLabel="Loading bots" />;
}

export default function Market() {
  const ready = useTabReady();
  const [query, setQuery] = useState("");
  const shown = useOnShow();
  const active = useAppActive(shown);
  const shape = useShape();
  const available = shape.viewport.width - shape.left - shape.right - (shape.margins.marginRight ?? 0) - space.xl * 2;
  const cardWidth = Math.min(228, Math.max(156, Math.floor((available - space.md) / 2)));
  const synced = useApp(state => state.synced);
  const deferredQuery = useDeferredValue(query);
  const [refreshing, setRefreshing] = useState(false);
  const templates = useTemplates();
  const apps = useMcpCatalog();
  const featured = useFeaturedSkills();
  const recipesFeed = useRecipes();
  const canPlugins = useCan("plugins", "view");
  const canSkills = useCan("skills", "read");
  const hasSkillsSh = useCapability("skills-catalog-v1");
  const member = useHostMember();
  const showPersonalities = useHostCapability("personalities-v1") && !member;
  // Market hooks run a command on the computer: the owner's, on a computer that lists them, as on the computer.
  const showHooks = useHostCapability("hooks-market-v1") && !member;
  const canCreateFlows = useCan("workflows", "create");
  const showFlows = useHostCapability("workflows-v1") && canCreateFlows;
  const added = useAdded();
  const stuck = added.filter(needsPerson);
  const canSkillsSh = canSkills && hasSkillsSh;

  const showApps = apps.supported && apps.allowed;
  const showBots = templates.supported && templates.allowed;
  const showSkills = featured.supported && featured.allowed;
  const showSkillsEntry = showSkills || canSkillsSh;
  const showRecipes = recipesFeed.supported && recipesFeed.allowed;

  // A cached list can outlive a role or capability change. Search only the visible shelves.
  const agents = useMemo(() => showBots ? templates.value ?? [] : [], [showBots, templates.value]);
  const entries = useMemo(() => showApps ? apps.catalog?.entries ?? [] : [], [showApps, apps.catalog]);
  const skills = useMemo(() => showSkills ? featured.value ?? [] : [], [showSkills, featured.value]);
  const recipes = useMemo(() => showRecipes ? recipesFeed.recipes : [], [showRecipes, recipesFeed.recipes]);
  const searching = deferredQuery.trim().length > 0;
  const searchPending = deferredQuery !== query;
  const shelves = useMemo(() => landingShelves({ agents, entries, skills }), [agents, entries, skills]);
  const results = useMemo(() => (searching ? landingResults(deferredQuery, { agents, entries, skills }) : undefined), [searching, deferredQuery, agents, entries, skills]);
  const matchingRecipes = useMemo(() => {
    if (!searching) return [];
    return recipes.filter((r) => matches(deferredQuery, [r.title, r.description, r.author.name, r.author.id, ...r.tags]));
  }, [searching, deferredQuery, recipes]);

  const reload = async () => {
    setRefreshing(true);
    await Promise.all([
      showBots ? templates.reload() : Promise.resolve(),
      showSkills ? featured.retry() : Promise.resolve(),
      showApps ? loadMcpCatalog() : Promise.resolve(),
      showRecipes ? recipesFeed.reload() : Promise.resolve(),
    ]);
    setRefreshing(false);
  };

  const categories = useMemo(
    () => marketCategories({ showBots, showSkills: showSkillsEntry, canPlugins, showRecipes, showPersonalities, showHooks, showFlows }),
    [showFlows, showBots, showSkillsEntry, canPlugins, showRecipes, showPersonalities, showHooks],
  );
  const moreIcon = (id: MarketCategoryId) => (id === "recipes" ? LayoutGrid : id === "pi" ? Package : id === "hooks" ? Webhook : id === "flows" ? WorkflowIcon : id === "personalities" ? UserRound : Puzzle);

  const more = [...categories.primary.filter((item) => item.id === "plugins" || item.id === "flows"), ...categories.more];
  const loading = templates.loading || featured.loading || recipesFeed.loading || (showApps && !apps.catalog && !apps.error);
  const noMatches = results && !results.bots.length && !results.apps.length && !results.skills.length && !matchingRecipes.length;
  const footer = ready && (
    <SearchDock
      enabled={active}
      value={query}
      onChangeText={text => setQuery(text.slice(0, 200))}
      placeholder="Search Marketplace"
      trailing={<Categories categories={categories} />}
    />
  );
  return (
    <Page tab title="Marketplace" viewKey={deferredQuery.trim()} onRefresh={reload} refreshing={refreshing} footer={footer} contentStyle={{ paddingBottom: space.sm }}>
      {!ready ? (
        <Loading />
      ) : noMatches && !synced ? (
        <EmptyState icon={Search} title="Reconnect to finish searching" action="Clear search" onAction={() => setQuery("")} />
      ) : searchPending || (noMatches && loading) ? (
        <Skeleton rows={3} label="Searching Marketplace" />
      ) : results ? (
        <>
          {results.bots.length > 0 && (
            <View>
              <SectionHead title="Bots" />
              <Group flat inset={space.lg + 40 + space.md}>
                {results.bots.map((agent) => (
                  <Row
                    key={agent.id}
                    leading={<BotAvatar bot={{ id: agent.id, look: agent.look }} size={40} still />}
                    title={agent.name}
                    subtitle={agent.summary || cardLine(agent)}
                    onPress={() => router.push(agentHref(agent.id))}
                    trailing={<Button title="Add" size="sm" variant="secondary" accessibilityLabel={"Add " + agent.name} onPress={() => addTemplate(agent.id)} />}
                  />
                ))}
              </Group>
            </View>
          )}
          {results.apps.length > 0 && (
            <View>
              <SectionHead title="Apps" />
              <Group>
                {results.apps.map((entry) => (
                  <CatalogRow key={entry.id} entry={entry} />
                ))}
              </Group>
            </View>
          )}
          {(results.skills.length > 0 || (canSkillsSh && results.skillsSh)) && (
            <View>
              <SectionHead title="Skills" />
              <Group>
                {results.skills.map((skill) => (
                  <SkillRow key={skill.id} skill={skill} onPress={() => openSkill(skill.id)} />
                ))}
                {canSkillsSh && results.skillsSh && <Row leading={<IconTile icon={Search} size={32} />} title={"Search skills.sh for “" + query.trim() + "”"} tone="accent" chevron onPress={() => router.push(skillsHref(query.trim()))} />}
              </Group>
            </View>
          )}
          {matchingRecipes.length > 0 && (
            <View>
              <SectionHead title="Recipes" />
              <Group>
                {matchingRecipes.map((recipe) => (
                  <Row
                    key={`${recipe.id}@${recipe.version}`}
                    leading={<IconTile icon={LayoutGrid} size={32} />}
                    title={recipe.title}
                    subtitle={`${recipe.author.name} · v${recipe.version}`}
                    value={recipe.updateRequired ? "Update required" : recipe.installed ? "Installed" : undefined}
                    chevron
                    onPress={() => router.push(recipeHref(recipe.id, recipe.version))}
                  />
                ))}
              </Group>
            </View>
          )}
          {noMatches && !(canSkillsSh && results.skillsSh) && (
            <EmptyState icon={Search} title="No matches" action="Clear search" onAction={() => setQuery("")} />
          )}
        </>
      ) : (
        <>
          <Group>
            {stuck.slice(0, 3).map((item) => (
              <Row key={item.key} title={item.name} subtitle={item.state} subtitleLines={3} leading={<Dot tone={item.tone === "bad" ? "danger" : "warning"} />} value="Needs you" chevron onPress={() => router.push(itemHref(item) as never)} />
            ))}
            <Row leading={<IconTile icon={Store} size={32} />} title="Added" value={String(added.length)} chevron onPress={() => router.push("/market/added" as never)} />
          </Group>
          {showBots && (templates.loading ? <HeroSkeleton /> : shelves.hero ? (
            <Hero agent={shelves.hero} />
          ) : templates.error && !templates.value ? (
            <Group>
              <Row title="The bots didn't load" tone="accent" value="Try again" onPress={templates.reload} />
            </Group>
          ) : null)}

          {showBots && shelves.bots.length > 0 && (
            <View>
              <SectionHead title={shelves.hero ? "More bots" : "Bots"} link="See all" onLink={() => router.push("/market/agents" as never)} />
              <Shelf gap={space.md}>
                {shelves.bots.map((agent) => (
                  <BotCard key={agent.id} agent={agent} width={cardWidth} />
                ))}
              </Shelf>
            </View>
          )}

          <View>
            <SectionHead title="Apps" link="See all" onLink={() => router.push("/market/apps" as never)} />
            {showApps ? (
              apps.catalog ? (
                <TileGrid entries={shelves.apps} />
              ) : apps.error ? (
                <Group>
                  <Row title="The apps didn't load" tone="accent" value="Try again" onPress={() => void loadMcpCatalog()} />
                </Group>
              ) : (
                <TileSkeleton rows={2} />
              )
            ) : (
              <Group>
                <Row title="More apps through Composio" subtitle="Gmail, Google Workspace, Slack and more" chevron onPress={() => router.push("/market/composio" as never)} />
              </Group>
            )}
          </View>

          {showSkills && (featured.value?.length ?? 0) > 0 && (
            <View>
              <SectionHead title="Skills" link="See all" onLink={() => router.push(skillsHref())} />
              <Shelf>
                {shelves.skills.map((skill) => (
                  <SkillCard key={skill.id} skill={skill} onPress={() => openSkill(skill.id)} />
                ))}
              </Shelf>
            </View>
          )}

          {showRecipes && recipes.length > 0 && (
            <View>
              <SectionHead title="Recipes" link="See all" onLink={() => router.push(recipesHref())} />
              <Shelf>
                {recipes.slice(0, 6).map((recipe) => (
                  <RecipeCard key={`${recipe.id}@${recipe.version}`} recipe={recipe} />
                ))}
              </Shelf>
            </View>
          )}

          {more.length > 0 && (
            <View>
              <SectionHead title="More" />
              <Group>
                {more.map((item) => (
                  <Row
                    key={item.id}
                    leading={<IconTile icon={moreIcon(item.id)} size={32} />}
                    title={item.label}
                    subtitle={item.subtitle}
                    value={item.id === "recipes" && recipes.length > 0 ? String(recipes.length) : undefined}
                    chevron
                    onPress={() => router.push(item.route as never)}
                  />
                ))}
              </Group>
            </View>
          )}
        </>
      )}
    </Page>
  );
}
