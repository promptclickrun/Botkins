// Settings › GitHub (owner-only).
// Install/manage Botkins Agent on GitHub, view bound installations, toggle built-in
// @botkins-agent mention answering and default bot per repo, and check delivery status.
import { Stack } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useCallback, useEffect, useState } from "react";
import { Alert, View } from "react-native";
import type { GithubAgentRepoConfig, GithubAgentStatus } from "@/link/types";
import { useBots, useOnline, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { showToast } from "@/state/store";
import { AppUpdates } from "./AppUpdates";
import { computerLacksGithub, githubNotice } from "./githubNotice";
import { Button, EmptyState, Field, Group, Label, More, Page, Row, space, T } from "@/ui";

function formatShortTime(iso?: string | null): string {
  if (!iso) return "None yet";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

/** A list as the computer keeps it, so spacing alone is not a change to save. */
const logins = (text: string) => text.split(",").map((login) => login.trim()).filter(Boolean).join(",");

export default function GithubSettings() {
  const meta = usePart("meta");
  const owner = meta?.you?.kind !== "member";
  const online = useOnline();
  const bots = (useBots() ?? []).filter((b) => !b.hidden);
  const [status, setStatus] = useState<GithubAgentStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [allowDrafts, setAllowDrafts] = useState<Record<string, string>>({});
  // The computer answered that it can't do GitHub's calls: nothing here can work until that is put right there.
  const [old, setOld] = useState(false);

  const load = useCallback(async (refreshFromRelay = false) => {
    if (!owner) {
      setLoading(false);
      return;
    }
    let next: GithubAgentStatus | undefined;
    try {
      next = await (refreshFromRelay ? api.githubAgentRefresh() : api.githubAgentStatus());
      setOld(false);
    } catch (error) {
      // An older computer is said once, on the page, in words a person can act on; anything else as before.
      if (computerLacksGithub(error)) setOld(true);
      else showToast(error instanceof Error ? error.message : "That didn't work.", "error");
    }
    if (next) {
      setStatus(next);
      setAllowDrafts((prev) => {
        const merged = { ...prev };
        for (const r of next.repos ?? []) {
          if (merged[r.fullName] === undefined) merged[r.fullName] = (r.allowlist ?? []).join(", ");
        }
        return merged;
      });
    }
    setLoading(false);
  }, [owner]);

  // Asked again when the link comes back and when the computer's version changes: after an update it restarts, and this page then works by itself.
  const version = meta?.version;
  useEffect(() => {
    if (online && owner) void load(true);
    else setLoading(false);
  }, [online, owner, load, version]);

  if (!owner) {
    return (
      <Page>
        <Stack.Screen options={{ title: "GitHub" }} />
        <Group>
          <View style={{ padding: space.md }}>
            <T variant="callout" color="muted">
              Only this computer&apos;s owner can manage the Botkins Agent GitHub App.
            </T>
          </View>
        </Group>
      </Page>
    );
  }

  if (old)
    return (
      <Page>
        <Stack.Screen options={{ title: "GitHub" }} />
        {/* Which computer answered, and what it runs: with several computers joined, it is the one Settings is for. */}
        <EmptyState {...githubNotice(meta)} action="Check again" onAction={() => void load(true)} />
        {/* The way out, here: the computer's own update, started from this phone. The page looks again when the computer is back on its new version. */}
        <AppUpdates key={meta?.serverId} name={meta?.name?.trim() || "Your computer"} />
      </Page>
    );

  const hasInstallations = (status?.installations?.length ?? 0) > 0;
  const appSlug = status?.appSlug || "botkins-agent";

  const handleInstall = async () => {
    setBusy(true);
    try {
      const res = await attempt(api.githubAgentInstallUrl());
      if (res?.url) {
        await WebBrowser.openBrowserAsync(res.url);
        await load(true);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRefresh = async () => {
    setBusy(true);
    try {
      await load(true);
    } finally {
      setBusy(false);
    }
  };

  const handleUnbind = (installationId: number, label: string) => {
    Alert.alert(
      `Disconnect ${label}?`,
      `GitHub events for ${label} stop reaching this computer. The app stays installed on GitHub.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Disconnect",
          style: "destructive",
          onPress: () => {
            void (async () => {
              setBusy(true);
              try {
                const next = await attempt(api.githubAgentUnbind(installationId), "Disconnected");
                if (next) setStatus(next);
              } finally {
                setBusy(false);
              }
            })();
          },
        },
      ],
    );
  };

  const patchRepo = async (
    repo: string,
    patch: { answerMentions?: boolean; defaultBotId?: string | null; allowlist?: string[] | string },
    toast?: string,
  ) => {
    setBusy(true);
    try {
      const next = await attempt(api.githubAgentSetRepo(repo, patch), toast);
      if (next) setStatus(next);
    } finally {
      setBusy(false);
    }
  };

  const toggleRelayTokenFallback = async (relayUserTokenFallback: boolean) => {
    setBusy(true);
    try {
      const next = await attempt(api.githubAgentSetSettings({ relayUserTokenFallback }));
      if (next) setStatus(next);
    } finally {
      setBusy(false);
    }
  };

  const pickDefaultBot = (repo: GithubAgentRepoConfig) => {
    const buttons = [
      {
        text: "Primary bot",
        onPress: () => void patchRepo(repo.fullName, { defaultBotId: null }),
      },
      ...bots.map((b) => ({
        text: b.name,
        onPress: () => void patchRepo(repo.fullName, { defaultBotId: b.id }),
      })),
      { text: "Cancel", style: "cancel" as const },
    ];
    Alert.alert("Default bot", `Choose which bot answers @${appSlug} on ${repo.fullName} when no bot name is given.`, buttons);
  };

  const botNameFor = (botId: string | null) => {
    if (!botId) return "Primary bot";
    return bots.find((b) => b.id === botId)?.name ?? "Primary bot";
  };

  const connection = loading && !status ? "Checking…" : !status?.relayConnected ? "Offline" : hasInstallations ? "Connected" : "Not installed";
  const offline = !loading && !status?.relayConnected;
  const repos = status?.repos ?? [];
  const fallbackOn = Boolean(status?.relayUserTokenFallback);
  // On, it sends a token off the computer: it stays in sight. Off, it waits under More.
  const fallback = (
    <Row
      title="Send your gh token to the relay"
      subtitle="Only for a self-hosted relay without the app. Your GitHub token goes to the relay."
      subtitleLines={3}
      toggled={fallbackOn}
      onToggle={(checked) => void toggleRelayTokenFallback(checked)}
    />
  );

  return (
    <Page onRefresh={() => load(true)}>
      <Stack.Screen options={{ title: "GitHub" }} />
      <View style={{ gap: space.md }}>
        <Group>
          <Row title="Connection" subtitle={`Mention @${appSlug} on an issue or pull request to call a bot.`} subtitleLines={3} value={connection} />
          {offline && <Row title={busy ? "Checking…" : "Check again"} disabled={busy || !online} onPress={() => void handleRefresh()} />}
          {fallbackOn && fallback}
        </Group>
        {hasInstallations ? (
          <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap" }}>
            <Button title="Add installation" variant="secondary" size="sm" disabled={busy || !online} onPress={() => void handleInstall()} />
            <Button
              title="Manage on GitHub"
              variant="secondary"
              size="sm"
              disabled={busy}
              onPress={() => {
                const url = status?.installations?.[0]?.manageUrl || status?.manageAppUrl || `https://github.com/apps/${appSlug}`;
                void WebBrowser.openBrowserAsync(url);
              }}
            />
          </View>
        ) : (
          !!status && <Button title="Install Botkins Agent" wide disabled={busy || !online} onPress={() => void handleInstall()} />
        )}
      </View>

      {(hasInstallations || repos.length > 0) && (
        <View>
          <Label>Repositories</Label>
          {!repos.length ? (
            <Group>
              <Row title="No repositories yet" />
            </Group>
          ) : (
            <View style={{ gap: space.md }}>
              {repos.map((repo) => {
                const saved = (repo.allowlist ?? []).join(", ");
                const draft = allowDrafts[repo.fullName] ?? saved;
                return (
                  <Group key={repo.fullName}>
                    <Row
                      title={repo.fullName}
                      subtitle={`Answer @${appSlug} mentions`}
                      toggled={repo.answerMentions}
                      onToggle={(answerMentions) => void patchRepo(repo.fullName, { answerMentions })}
                    />
                    <Row title="Default bot" value={botNameFor(repo.defaultBotId)} chevron onPress={() => pickDefaultBot(repo)} />
                    <View style={{ padding: space.lg, gap: space.sm }}>
                      <Field
                        label="Extra allowlist (optional)"
                        placeholder="alice, bob"
                        value={draft}
                        onChangeText={(text) => setAllowDrafts((prev) => ({ ...prev, [repo.fullName]: text }))}
                        autoCapitalize="none"
                        autoCorrect={false}
                      />
                      {logins(draft) !== logins(saved) && (
                        <Button
                          title="Save"
                          accessibilityLabel={"Save the allowlist for " + repo.fullName}
                          variant="secondary"
                          size="sm"
                          disabled={busy || !online}
                          onPress={() => void patchRepo(repo.fullName, { allowlist: draft }, "Allowlist saved")}
                        />
                      )}
                    </View>
                  </Group>
                );
              })}
              <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
                {`The installer and anyone with write access can call @${appSlug}. Add more GitHub logins per repository, separated by commas.`}
              </T>
            </View>
          )}
        </View>
      )}

      {hasInstallations && (
        <View>
          <Label>Installations</Label>
          <Group>
            {status!.installations.map((inst) => (
              <Row
                key={inst.installationId}
                title={inst.accountLogin || `Installation #${inst.installationId}`}
                subtitle={`${inst.suspended ? "Suspended · " : ""}${inst.accountType} · ${inst.repos.length} verified ${inst.repos.length === 1 ? "repository" : "repositories"}${inst.installerLogin ? ` · @${inst.installerLogin}` : ""}`}
                action={
                  <Button
                    title="Disconnect"
                    accessibilityLabel={"Disconnect " + (inst.accountLogin || `installation #${inst.installationId}`)}
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onPress={() => handleUnbind(inst.installationId, inst.accountLogin || `installation #${inst.installationId}`)}
                  />
                }
              />
            ))}
          </Group>
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, marginTop: space.sm }}>
            After you add repositories on GitHub, choose Add installation again.
          </T>
        </View>
      )}

      <More>
        <Group>
          <Row title="Events" value={status?.eventsOn ? "On" : "Off"} />
          <Row
            title="Last delivery"
            subtitle={status?.lastDelivery ? `${status.lastDelivery.event} · ${status.lastDelivery.repository}` : undefined}
            value={formatShortTime(status?.lastDelivery?.receivedAt)}
          />
          {!offline && <Row title={busy ? "Refreshing…" : "Refresh"} disabled={busy || !online} onPress={() => void handleRefresh()} />}
          {!fallbackOn && fallback}
        </Group>
      </More>
    </Page>
  );
}
