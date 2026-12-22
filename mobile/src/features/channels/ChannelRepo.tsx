// A channel's GitHub repository, for its owner: attaching one, how it stands, and what to do when a sync paused.
// Synced is only ever the computer's word (desktop/desktop/channel-repo.mjs).
import { AlertTriangle, Check, FolderGit2, GitBranch, RefreshCw } from "lucide-react-native";
import { type ReactNode, useEffect, useState } from "react";
import { Alert, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import { api } from "@/state/link";
import { past } from "@/state/time";
import { Badge, Button, Field, Group, Row, space, T, useTheme } from "@/ui";
import { REPO_POLICY, repoStatus, type ChannelRepo as Repo, type RepoBranch, type RepoPause } from "../../../../desktop/src/shared/channel";
import { Quiet, Section, useRun, Wrong } from "./bits";

/** Attaches a repository. Answers with its branches when it has no main and the owner has to choose one. */
export async function attachRepo(channelId: string, repository: string, base?: string): Promise<string[] | undefined> {
  const answer = await api["channelWork.attachRepo"](channelId, { repository, ...(base && { base }) });
  return "needsBase" in answer ? answer.branches : undefined;
}

const OFFERED = 6;

/** The repository field: a name or a GitHub link, with this computer's repositories offered as it is typed. */
export function RepoField({ channelId, value, change, branches, follow, busy }: {
  /** Any id of the computer that has the channel, or will have it. */
  channelId: string; value: string; change: (value: string) => void; busy: boolean;
  /** Set when the repository has no main: the branches it has. */
  branches?: string[]; follow?: (branch: string) => void;
}) {
  const { colors } = useTheme();
  const [offered, setOffered] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    // Without a sign-in there is nothing to offer, and a typed name still works.
    if (channelId) api["channelWork.repositories"](channelId).then((names) => live && setOffered(names), () => {});
    return () => { live = false; };
  }, [channelId]);
  const words = value.trim().toLowerCase();
  const shown = offered.includes(value) ? [] : offered.filter((name) => name.toLowerCase().includes(words)).slice(0, OFFERED);
  return (
    <View style={{ gap: space.md }}>
      <Field label="GitHub repository" placeholder="owner/repo or a GitHub link" value={value} onChangeText={change} editable={!busy}
        maxLength={512} autoCapitalize="none" autoCorrect={false} spellCheck={false} keyboardType="url" />
      {!branches && shown.length > 0 && (
        <Group>
          {shown.map((name) => <Row key={name} title={name} titleLines={2} leading={<FolderGit2 size={18} color={colors.muted} />} disabled={busy} onPress={() => change(name)} />)}
        </Group>
      )}
      {branches ? <BranchChoice branches={branches} busy={busy} follow={(branch) => follow?.(branch)} /> : <T variant="footnote" color="muted">{REPO_POLICY}</T>}
    </View>
  );
}

/** A repository without the branch to follow: the owner names another one, which nothing here picks for them. */
function BranchChoice({ branches, busy, follow, missing = "main" }: { branches: string[]; busy: boolean; follow: (branch: string) => void; missing?: string }) {
  const { colors } = useTheme();
  const [base, setBase] = useState("");
  // The branch chosen for one repository says nothing about the next.
  const chosen = branches.includes(base) ? base : "";
  return (
    <View style={{ gap: space.md }}>
      <T variant="subhead" accessibilityRole="alert">{branches.length
        ? "This repository has no " + missing + " branch, so the channel can’t follow it the usual way. Choose the branch it should stay current with."
        : "This repository has no branches yet. Push a first commit, then connect it."}</T>
      {branches.length > 0 && (
        <>
          <Group>
            {branches.map((name) => <Row key={name} title={name} titleLines={2} leading={<GitBranch size={18} color={colors.muted} />} disabled={busy}
              trailing={name === chosen ? <Check size={20} color={colors.accentText} strokeWidth={2.5} accessibilityLabel="Chosen" /> : undefined} onPress={() => setBase(name)} />)}
          </Group>
          <Button title={"Follow " + (chosen || "branch")} wide wrapLabel loading={busy} disabled={!chosen} onPress={() => follow(chosen)} />
        </>
      )}
    </View>
  );
}

function Pause({ pause, children }: { pause: RepoPause; children?: ReactNode }) {
  const { colors } = useTheme();
  return (
    <View style={{ gap: space.sm, paddingHorizontal: space.lg, paddingBottom: space.lg }}>
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <AlertTriangle size={18} color={colors.warning} style={{ marginTop: 2 }} />
        <T variant="callout" weight="600" style={{ flex: 1 }}>{pause.message}</T>
      </View>
      <T variant="subhead" color="ink2">{pause.fix}</T>
      {!!pause.files?.length && <View accessible accessibilityLabel={"Files: " + pause.files.join(", ")}>
        {pause.files.map((file) => <T key={file} variant="mono" color="ink2">{file}</T>)}
      </View>}
      {children}
    </View>
  );
}

const TONE = { good: "success", busy: "info", warn: "warning" } as const;
const ICON = { good: Check, busy: RefreshCw, warn: AlertTriangle } as const;
const BRANCH = { synced: "Synced", waiting: "Waiting", paused: "Paused" } as const;

export function ChannelRepo({ channelId, repo, lead }: { channelId: string; repo?: Repo; /** The Lead's name. */ lead?: string }) {
  const { colors } = useTheme();
  const [name, setName] = useState("");
  const [branches, setBranches] = useState<string[]>();
  const { busy, error, run } = useRun();
  const connect = (base?: string) => run(async () => setBranches(await attachRepo(channelId, name.trim(), base)));
  if (!repo) return (
    <Section title="Repository">
      <RepoField channelId={channelId} value={name} change={(value) => { setName(value); setBranches(undefined); }} branches={branches} busy={busy} follow={(base) => void connect(base)} />
      {!branches && <Button title="Connect" wide loading={busy} disabled={!name.trim()} onPress={() => void connect()} />}
      <Wrong>{error}</Wrong>
    </Section>
  );

  const status = repoStatus(repo);
  const still = busy || repo.state === "syncing";
  const accept = () => Alert.alert("Accept the new history?", "The commits made in this channel move onto the new origin/" + repo.base + ". Each branch as it was is kept.", [
    { text: "Cancel", style: "cancel" },
    { text: "Accept new history", onPress: () => void run(async () => void await api["channelWork.syncRepo"](channelId, true)) },
  ]);
  const detach = () => Alert.alert("Disconnect " + repo.repository + "?", "Botkins stops keeping this channel current. The folder, the branches and all work stay.", [
    { text: "Cancel", style: "cancel" },
    { text: "Disconnect", style: "destructive", onPress: () => void run(async () => {
      await api["channelWork.detachRepo"](channelId);
      setBranches(undefined);
    }) },
  ]);
  // The base is gone, or the checkout is: connecting again names the branches there are, or makes the checkout anew.
  const again = (base: string) => run(async () => setBranches(await attachRepo(channelId, repo.repository, base)));
  const resolve = (branch: RepoBranch) => run(async () => openChat(await api["channelWork.resolveConflict"](channelId, branch.chatId)));
  return (
    <Section title="Repository" action={<View accessibilityLiveRegion="polite"><Badge label={status.label} tone={TONE[status.tone]} icon={ICON[status.tone]} /></View>}>
      <Group inset={space.lg + 18 + space.md}>
        <Row title={repo.repository} titleLines={3} subtitleLines={3} leading={<FolderGit2 size={18} color={colors.ink2} />}
          subtitle={"Follows " + repo.base + (repo.syncedAt ? " · last synced " + past(repo.syncedAt) : "")} />
        {repo.pause && <Pause pause={repo.pause}>
          {repo.pause.reason === "rewritten" && <Button title="Accept new history" variant="secondary" wrapLabel disabled={still} onPress={accept} />}
          {repo.pause.reason === "base" && (branches ? <BranchChoice branches={branches} busy={still} missing={repo.base} follow={(branch) => void again(branch)} />
            : <Button title="Choose a branch" variant="secondary" wrapLabel disabled={still} onPress={() => void again(repo.base)} />)}
          {repo.pause.reason === "missing" && <Button title="Connect again" variant="secondary" wrapLabel disabled={still} onPress={() => void again(repo.base)} />}
        </Pause>}
        {repo.branches?.map((branch) => (
          <View key={branch.chatId}>
            <Row title={branch.title || branch.branch} titleLines={2} subtitleLines={6} chevron leading={<GitBranch size={18} color={colors.ink2} />} onPress={() => openChat(branch.chatId)}
              subtitle={[branch.branch + " · " + BRANCH[branch.state] + (branch.recheck ? " · its checks have to run again" : ""), branch.note].filter(Boolean).join("\n")} />
            {branch.pause && <Pause pause={branch.pause}>
              {branch.pause.reason === "conflict" && lead && <Button title={"Ask " + lead + " to resolve it"} wrapLabel disabled={busy} onPress={() => void resolve(branch)} />}
            </Pause>}
          </View>
        ))}
      </Group>
      <Quiet>{REPO_POLICY}</Quiet>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button title="Sync now" icon={RefreshCw} variant="secondary" disabled={still} onPress={() => void run(async () => void await api["channelWork.syncRepo"](channelId))} />
        <Button title="Disconnect" variant="ghost" disabled={still} onPress={detach} />
      </View>
      <Wrong>{error}</Wrong>
    </Section>
  );
}
