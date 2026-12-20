// Market: one search over bots, apps and skills; a featured bot; shelves of bots, apps and skills,
// each with "See all"; and quiet rows to Plugins and Pi. Everything browses without a sign-in: the
// apps are the computer's own catalog, and Composio is one way in on the Apps page.
import { router } from "expo-router";
import { ChevronDown, ChevronUp, LayoutGrid, Package, Puzzle, Search, Webhook } from "lucide-react-native";
import { useDeferredValue, useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import type { MarketAgent } from "@/link/types";
import { useCan, useCapability, useHostCapability, useHostMember } from "@/state/hooks";
import { BotAvatar, Button, Chip, Group, IconTile, Loading, LoadingGrid, Page, radius, Row, space, T, Tap, useTabReady, useTheme } from "@/ui";
import { agentHref } from "./agents/logic";
import { BotArt } from "./art";
import { cardLine, landingResults, landingShelves, marketCategories, type MarketCategoryId } from "./catalog";
import { addTemplate, BotCard, CatalogRow, SectionHead, Shelf, SkillCard, SkillRow, skillsHref, TileGrid } from "./catalogParts";
import { loadMcpCatalog, useFeaturedSkills, useMcpCatalog, useRecipes, useTemplates } from "./data";
import { SearchField, TileSkeleton } from "./parts";
import { RecipeCard, recipeHref, recipesHref } from "./Recipes";

/** The featured bot's art band and its Botkin. */
const HERO = { art: 148, avatar: 104 } as const;

/** A bot card on the landing's shelf. */
const BOT_SHELF_WIDTH = 176;

const openSkill = (id: string) => router.push(("/market/skills?open=" + encodeURIComponent(id)) as never);

/** The featured bot: its art band with its Botkin (bare), then name, category and summary, and Add. */
function Hero({ agent }: { agent: MarketAgent }) {
  const { colors } = useTheme();
  return (
    <View style={{ backgroundColor: colors.surface, borderRadius: radius.xl, overflow: "hidden" }}>
      <Tap onPress={() => router.push(agentHref(agent.id))} sink={0.98} hitSlop={0} accessibilityLabel={[agent.name, agent.categoryName, agent.summary].filter(Boolean).join(", ")}>
        <BotArt id={agent.id} look={agent.look} height={HERO.art} avatar={HERO.avatar} />
        <View style={{ padding: space.lg, paddingBottom: space.md, gap: 2 }}>
          {!!agent.categoryName && (
            <T variant="caption" color="muted" numberOfLines={1}>
              {agent.categoryName}
            </T>
          )}
          <T variant="title2" numberOfLines={2}>
            {agent.name}
          </T>
          {!!agent.summary && (
            <T variant="subhead" color="ink2" numberOfLines={3}>
              {agent.summary}
            </T>
          )}
        </View>
      </Tap>
      <View style={{ paddingHorizontal: space.lg, paddingBottom: space.lg }}>
        <Button title="Add" wide accessibilityLabel={"Add " + agent.name} onPress={() => addTemplate(agent.id)} />
      </View>
    </View>
  );
}

/** A grey stand-in for the featured bot while the templates load. */
function HeroSkeleton() {
  const { colors } = useTheme();
  return <View style={{ height: 300, borderRadius: radius.xl, backgroundColor: colors.surface }} accessibilityLabel="Loading bots" />;
}

export default function Market() {
  const ready = useTabReady();
  const [query, setQuery] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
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
  const canSkillsSh = canSkills && hasSkillsSh;

  const agents = useMemo(() => templates.value ?? [], [templates.value]);
  const entries = useMemo(() => apps.catalog?.entries ?? [], [apps.catalog]);
  const skills = useMemo(() => featured.value ?? [], [featured.value]);
  const recipes = useMemo(() => recipesFeed.recipes ?? [], [recipesFeed.recipes]);
  const searching = deferredQuery.trim().length > 0;
  const searchPending = deferredQuery !== query;
  const shelves = useMemo(() => landingShelves({ agents, entries, skills }), [agents, entries, skills]);
  const results = useMemo(() => (searching ? landingResults(deferredQuery, { agents, entries, skills }) : undefined), [searching, deferredQuery, agents, entries, skills]);
  const matchingRecipes = useMemo(() => {
    if (!searching) return [];
    const q = deferredQuery.trim().toLowerCase();
    return recipes.filter((r) => `${r.title} ${r.description} ${r.author.name} ${r.author.id} ${r.tags.join(" ")}`.toLowerCase().includes(q));
  }, [searching, deferredQuery, recipes]);

  const reload = async () => {
    setRefreshing(true);
    await Promise.all([
      templates.supported && templates.allowed ? templates.reload() : Promise.resolve(),
      featured.supported && featured.allowed ? featured.retry() : Promise.resolve(),
      apps.supported && apps.allowed ? loadMcpCatalog() : Promise.resolve(),
      recipesFeed.supported && recipesFeed.allowed ? recipesFeed.reload() : Promise.resolve(),
    ]);
    setRefreshing(false);
  };

  const showBots = templates.supported && templates.allowed;
  const showSkills = featured.supported && featured.allowed;
  const showSkillsEntry = showSkills || canSkillsSh;
  const showRecipes = recipesFeed.supported && recipesFeed.allowed;
  const categories = useMemo(
    () => marketCategories({ showBots, showSkills: showSkillsEntry, canPlugins, showRecipes, showPersonalities, showHooks }),
    [showBots, showSkillsEntry, canPlugins, showRecipes, showPersonalities, showHooks],
  );
  const moreIcon = (id: MarketCategoryId) => (id === "recipes" ? LayoutGrid : id === "pi" ? Package : id === "hooks" ? Webhook : Puzzle);

  return (
    <Page tab title="Market" keyboard onRefresh={reload} refreshing={refreshing}>
      {!ready ? (
        <Loading />
      ) : (
        <>
      <SearchField value={query} onChange={(text) => setQuery(text.slice(0, 200))} label="Search bots, apps and skills" />

      {!searching && (
        <View style={{ gap: space.sm }}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ marginHorizontal: -space.xl }}
            contentContainerStyle={{ paddingHorizontal: space.xl, paddingVertical: 2, gap: space.sm }}
          >
            {categories.primary.map((item) => (
              <Chip key={item.id} label={item.label} onPress={() => router.push(item.route as never)} />
            ))}
            {categories.more.length > 0 && (
              <Chip
                label="More"
                selected={moreOpen}
                icon={moreOpen ? ChevronUp : ChevronDown}
                accessibilityLabel={moreOpen ? "Hide more categories" : "Show more categories"}
                onPress={() => setMoreOpen((was) => !was)}
              />
            )}
          </ScrollView>
          {moreOpen && categories.more.length > 0 && (
            <Group>
              {categories.more.map((item) => (
                <Row
                  key={item.id}
                  leading={<IconTile icon={moreIcon(item.id)} size={32} />}
                  title={item.label}
                  subtitle={item.subtitle}
                  value={item.id === "recipes" && recipes.length > 0 ? String(recipes.length) : undefined}
                  chevron
                  onPress={() => {
                    setMoreOpen(false);
                    router.push(item.route as never);
                  }}
                />
              ))}
            </Group>
          )}
        </View>
      )}

      {searchPending ? (
        <View style={{ paddingVertical: 48, alignItems: "center" }}>
          <LoadingGrid label="Loading" />
        </View>
      ) : results ? (
        <>
          {results.bots.length > 0 && (
            <View>
              <SectionHead title="Bots" />
              <Group>
                {results.bots.map((agent) => (
                  <Row
                    key={agent.id}
                    leading={<BotAvatar bot={{ id: agent.id, look: agent.look }} size={40} />}
                    title={agent.name}
                    subtitle={cardLine(agent)}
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
          {!results.bots.length && !results.apps.length && !results.skills.length && !matchingRecipes.length && !(canSkillsSh && results.skillsSh) && (
            <T variant="subhead" color="muted" center style={{ paddingVertical: space.huge }}>
              Nothing matches
            </T>
          )}
        </>
      ) : (
        <>
          {showBots && (templates.loading && !templates.value ? <HeroSkeleton /> : shelves.hero && <Hero agent={shelves.hero} />)}

          {showBots && shelves.bots.length > 0 && (
            <View>
              <SectionHead title="Popular bots" link="See all" onLink={() => router.push("/market/agents" as never)} />
              <Shelf>
                {shelves.bots.map((agent) => (
                  <BotCard key={agent.id} agent={agent} width={BOT_SHELF_WIDTH} />
                ))}
              </Shelf>
            </View>
          )}

          <View>
            <SectionHead title="Apps" link="See all" onLink={() => router.push("/market/apps" as never)} />
            {apps.supported && apps.allowed ? (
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

          {categories.more.length > 0 && (
            <View>
              <SectionHead title="More" />
              <Group>
                {categories.more.map((item) => (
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
        </>
      )}
    </Page>
  );
}
