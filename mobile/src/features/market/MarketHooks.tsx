// Market › Hooks ("hooks-market-v1"): hooks the computer's marketplaces list, and the review of one
// before it is installed. The same as the desktop app's Market › Hooks (desktop/src/MarketHooks.tsx):
// the review shows when it runs, its conditions, its time limit and the WHOLE command, and asks which
// bots it is for. Install sends the review's token, so what was read is what is installed. The
// owner's alone: a hook runs a command on the computer.
import { router, useLocalSearchParams } from "expo-router";
import { ShieldAlert, Webhook } from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { View } from "react-native";
import { useHookBots, useHostName } from "@/features/hooks/data";
import { HooksUnavailable } from "@/features/hooks/Hooks";
import { conditionsOrEvery, hookDuration, hookEventLabel, hookListingBadge, HOOKS_MARKET_CAPABILITY, hooksGate, type MarketHookListing, type MarketHookPreview } from "@/features/hooks/model";
import { CommandBlock } from "@/features/hooks/parts";
import { InstallBotsPicker } from "@/features/settings/InstallBotsPicker";
import { useHostCapability, useHostMember, useOnline } from "@/state/hooks";
import { api } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { installHost } from "@/state/unified";
import { brand, Button, EmptyState, Glass, Group, IconTile, Label, Page, radius, Row, Sheet, Skeleton, space, T, useTheme } from "@/ui";
import { SearchField } from "./parts";

export const hookListingHref = (id: string) => ({ pathname: "/market/hook", params: { id } }) as const;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : "That didn't work. Try again.");

function useMarketHooksGate() {
  const member = useHostMember();
  const capable = useHostCapability(HOOKS_MARKET_CAPABILITY);
  return hooksGate(capable ? [HOOKS_MARKET_CAPABILITY] : [], member, HOOKS_MARKET_CAPABILITY);
}

export function MarketHooksPage() {
  const gate = useMarketHooksGate();
  const online = useOnline();
  const where = useHostName();
  const host = useApp(installHost);
  const [listings, setListings] = useState<MarketHookListing[]>();
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const load = useCallback(async () => {
    try {
      const catalog = await api["market.catalog"]();
      setListings(catalog.hooks ?? []);
      setError("");
    } catch (e) {
      setError(messageOf(e));
    }
  }, []);
  useEffect(() => {
    if (gate === "open" && online && host) void load();
  }, [gate, online, host, load]);

  const q = query.trim().toLowerCase();
  const shown = (listings ?? []).filter((item) => !q || (item.name + " " + item.summary + " " + (item.author ?? "") + " " + item.marketplaceName).toLowerCase().includes(q));
  return (
    <Page title="Hooks" caption={"Commands that run on " + where + " at chat events"} keyboard onRefresh={gate === "open" ? load : undefined}>
      {gate !== "open" ? (
        <HooksUnavailable gate={gate} where={where} what="install hooks from the Marketplace" />
      ) : (
        <>
          <SearchField value={query} onChange={(text) => setQuery(text.slice(0, 200))} label="Search hooks" />
          {!!error && (
            <Group>
              <Row title={error} subtitleLines={2} tone="accent" value="Retry" onPress={() => void load()} />
            </Group>
          )}
          {!listings ? (
            !error && <Group><Skeleton rows={3} avatar={36} shape="tile" /></Group>
          ) : listings.length === 0 ? (
            <EmptyState icon={Webhook} title="No hooks listed" text="Add a marketplace that lists hooks on your computer, under Settings › Plugins." />
          ) : (
            <View>
              <Label>{shown.length + (shown.length === 1 ? " hook" : " hooks")}</Label>
              <Group>
                {shown.map((item) => {
                  // Update available or Installed, in words after the source so the name keeps the row's width.
                  const badge = hookListingBadge(item);
                  return (
                    <Row
                      key={item.id}
                      leading={<IconTile icon={Webhook} color={brand.clay} size={36} />}
                      title={item.name}
                      titleLines={2}
                      subtitle={[item.summary, [item.marketplaceName + (item.version ? " · v" + item.version : ""), badge?.label].filter(Boolean).join(" · ")].filter(Boolean).join("\n")}
                      subtitleLines={4}
                      chevron
                      onPress={() => router.push(hookListingHref(item.id))}
                    />
                  );
                })}
              </Group>
            </View>
          )}
        </>
      )}
    </Page>
  );
}

/** The review of one Market hook, then Install. */
export function MarketHookReview() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const gate = useMarketHooksGate();
  const where = useHostName();
  const online = useOnline();
  const [preview, setPreview] = useState<MarketHookPreview>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (gate !== "open" || !online || !id) return;
    let live = true;
    api["market.hookPreview"](id).then(
      (value) => live && setPreview(value),
      (e: unknown) => live && setError(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [gate, online, id]);
  if (gate !== "open") return <Sheet title="Hook"><HooksUnavailable gate={gate} where={where} what="install hooks from the Marketplace" /></Sheet>;
  if (!preview)
    return (
      <Sheet title="Hook">
        {error ? <EmptyState icon={Webhook} title="This hook didn't load" text={error} action="Close" onAction={() => router.back()} /> : <Group><Skeleton rows={4} avatar={0} /></Group>}
      </Sheet>
    );
  return <Review preview={preview} where={where} />;
}

function Review({ preview, where }: { preview: MarketHookPreview; where: string }) {
  const { colors } = useTheme();
  const current = preview.installed?.[0];
  // An update starts from the bots the installed hook runs for, not all bots.
  const [bots, setBots] = useState<"all" | string[]>(current?.bots ?? "all");
  const selection = useHookBots(bots, setBots, HOOKS_MARKET_CAPABILITY);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const { hook } = preview;
  // Installed and newer: Install replaces it in place. Installed and current: install again, the same way.
  const update = !!preview.update;
  const install = async () => {
    if (!selection.bots || !selection.current()) {
      setProblem(selection.bots ? "Reconnect to the same computer and try again." : "Choose at least one bot, or all bots.");
      return;
    }
    // A computer that doesn't say which bots the installed hook runs for can't keep them on an update.
    if (current && current.bots === undefined) {
      setProblem("Update " + where + " to update this hook from here.");
      return;
    }
    setBusy(true);
    setProblem("");
    try {
      // An update keeps the installed hook's bots and on/off state unless they were changed here.
      const same = current && JSON.stringify(selection.bots) === JSON.stringify(current.bots ?? "all");
      const saved = await api["market.hookInstall"](preview.token, same ? {} : { bots: selection.bots });
      showToast((current ? "Updated " : "Installed ") + saved.name + (saved.enabled ? ". It runs at the next matching event." : ". It stays off until you switch it on."), "success");
      router.back();
    } catch (e) {
      setProblem(messageOf(e));
      setBusy(false);
    }
  };
  const footer = (
    <View style={{ paddingHorizontal: space.xl, paddingTop: space.sm, paddingBottom: space.xl }}>
      <Glass interactive style={{ borderRadius: radius.pill, padding: 6 }}>
        <Button title={busy ? "Installing…" : update ? "Install update" : "Install"} size="lg" wide loading={busy} disabled={busy || !selection.bots} onPress={() => void install()} />
      </Glass>
    </View>
  );
  return (
    <Sheet title={"Review " + preview.name} footer={footer}>
      <View style={{ gap: space.xs }}>
        <T variant="title2">{preview.name}</T>
        <T variant="subhead" color="muted">{[preview.marketplaceName, preview.version && "v" + preview.version, preview.author, preview.license].filter(Boolean).join(" · ")}</T>
      </View>
      {!!preview.summary && <T>{preview.summary}</T>}

      <Group>
        <Row title="Runs" value={hookEventLabel(hook.event)} />
        <Row title="Only when" value={conditionsOrEvery(hook.event, hook.conditions)} />
        <Row title="Time limit" value={hookDuration(hook.timeoutSec * 1000)} />
        {!!preview.commit && <Row title="From" value={preview.commit.slice(0, 7)} />}
      </Group>

      <View style={{ flexDirection: "row", gap: space.md, padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.warningSoft }} accessibilityRole="alert">
        <ShieldAlert size={20} color={colors.warning} />
        <T variant="footnote" color="ink2" style={{ flex: 1 }}>
          {"Someone else wrote this command. It runs on " + where + " with your account's access at each matching event. Read all of it before you install."}
        </T>
      </View>

      <View style={{ gap: space.sm }}>
        <Label style={{ marginBottom: 0 }}>Command</Label>
        <CommandBlock command={hook.command} />
      </View>

      <InstallBotsPicker selection={selection} busy={busy} />
      {!!problem && <T variant="footnote" color="danger" accessibilityRole="alert">{problem}</T>}
    </Sheet>
  );
}
