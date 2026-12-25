import { type Href, router, useLocalSearchParams, usePreventRemove } from "expo-router";
import { Bot as BotIcon, Check, Expand, FileUp, Info, Laptop, Layers, LayoutTemplate, Package, Pencil, Plus, Sparkles } from "lucide-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, View, useWindowDimensions } from "react-native";
import { KeyboardAwareScrollView, KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { type BotkinLook, cleanLook, keptLook, lookForHost, lookOf, randomLook, sameLook } from "@/data/botLook";
import { getFaces } from "@/data/downloadedFaces";
import { MarketTemplates } from "./MarketTemplates";
import { TemplateBundle } from "./TemplateBundle";
import { useWorkViewers } from "@/features/home/useWorkAccess";
import { AGENTS_CAPABILITY, AGENT_TEMPLATE_BUNDLES, fromLine, templateAvailability } from "@/features/market/agents/logic";
import type { BotInput, BotTemplate, ImportableAgent, MarketAgentTemplate } from "@/link/types";
import { pickTextFile, shareFrom } from "@/state/files";
import { usePart } from "@/state/hooks";
import { botTemplateSource } from "@/features/market/agents/calls";
import { api, attempt, callHost, hostView } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { idForHost } from "@/state/unified";
import { BotAvatar, Button, EmptyState, Field, Group, HoldMenu, IconButton, Label, Loading, Row, Sheet, space, T, Tap, type TextPromptOptions, useTextPrompt, useTheme } from "@/ui";
import { Studio } from "./BotStudio";
import { confirmDiscard } from "@/ui/useDraftExit";
import { addable } from "./agents";
import { counter, LIMITS } from "./limits";
import { type Starter, starterById, STARTERS } from "../../../link-host/starters.mjs";
import { suggestedNamesForStarter, templateContentsLabel } from "@/features/chat/starterPrompts";
import { PROACTIVE_TEAM } from "./proactive";
import type { Draft } from "../../../../desktop/src/shared/botStudio";

type Start = { key: string; name: string; role: string; instructions: string; summary?: string; look?: BotkinLook; avatar?: BotInput["avatar"]; bundle?: BotInput["bundle"]; note?: string; agent?: ImportableAgent; starter?: string };
type Detail = "start" | "templates" | "import" | "computer" | "importComputer" | "look" | "names" | "instructions" | "about" | "included";

/** The same built-in starters as the computer. */
const starterStart = (starter: Starter): Start => ({
  key: "starter:" + starter.id,
  name: starter.name,
  role: starter.role,
  instructions: starter.instructions,
  summary: starter.summary,
  look: { ...starter.look },
  starter: starter.id,
});

const savedStart = (template: BotTemplate): Start => ({
  key: "saved:" + template.id,
  name: template.name,
  role: template.role,
  instructions: template.instructions,
  summary: template.summary || undefined,
  look: lookOf(template),
  avatar: template.avatar,
  bundle: template.bundle,
  note: template.source === "imported" ? "Imported from a file. Someone else wrote these instructions: read them first." : undefined,
});
/** A template from Marketplace › Agents (docs/agent-templates.md). */
const marketStart = (template: MarketAgentTemplate): Start => ({
  key: "market:" + template.id,
  bundle: template.bundle,
  note: fromLine(template),
  name: template.name,
  role: template.role,
  instructions: template.instructions,
  summary: template.summary || undefined,
  look: template.look ? cleanLook(lookOf({ id: template.id, look: template.look })) : undefined,
});
const agentStart = (agent: ImportableAgent): Start => ({ key: "agent:" + agent.key, name: agent.name, role: agent.role, instructions: agent.instructions, summary: agent.summary || undefined, agent });

function renameTemplate(host: string, template: BotTemplate, ask: (options: TextPromptOptions) => void) {
  ask({
    title: "Rename template",
    value: template.name,
    confirm: "Rename",
    onSubmit: (value) => {
      const name = value.slice(0, LIMITS.name);
      if (name !== template.name) void attempt(callHost(host, "renameTemplate", template.id, name));
    },
  });
}

/** Makes a bot: a look, a name, a role, a line about it and what it should do. */
export default function NewBot() {
  const { colors, control } = useTheme();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { botHosts: hosts } = useWorkViewers();
  const unified = useApp((s) => s.unified);
  const primaryId = useApp((s) => s.pairing?.serverId ?? null);
  const settingsId = useApp(s => s.settingsHostId) ?? primaryId;
  // Never move a draft to another computer or person when a role or connection changes.
  const [choice, choose] = useState(() => hosts.find(host => host.id === primaryId) ?? hosts[0]);
  const target = hosts.find(host => host.id === choice?.id && host.personId === choice.personId);
  const hostId = target?.id;
  const templates = usePart("templates");
  const saved = target?.personId === "owner" ? (unified ? hostView(target.id).parts.templates : templates) : undefined;
  const canManage = target?.manage;
  const capabilities = target?.capabilities;
  const teams = capabilities?.includes(PROACTIVE_TEAM);
  const bundlesSupported = !!capabilities?.includes(AGENT_TEMPLATE_BUNDLES);
  const unavailable = templateAvailability(!!capabilities?.includes(AGENTS_CAPABILITY), !!target);
  // The live creation target disappears on disconnect or loss of permission. A reconnect
  // starts with a new source even when the computer and template ids are unchanged.
  const source = useMemo(() => hostId && !unavailable ? botTemplateSource(hostId, bundlesSupported) : undefined,
    [hostId, target?.personId, unavailable, bundlesSupported]);
  const creating = useRef(false);
  const [picker, showPicker] = useState<Detail>();
  const setPicker = (next?: Detail) => {
    if (!creating.current) showPicker(next);
  };
  const close = () => setPicker(undefined);
  const back = () => {
    if (picker === "importComputer") setPicker("import");
    else if (picker === "templates" || picker === "import") setPicker("start");
    else close();
  };
  const options = { advanced: capabilities?.includes("looks-v2"), capabilities };
  const prompt = useTextPrompt();
  const [look, setLook] = useState<BotkinLook>(() => randomLook({ capabilities: options.capabilities }));
  const [initialLook, setInitialLook] = useState(look);
  // A look left in Bot Studio without Save, until Undo takes it back.
  const [restored, restore] = useState<Draft<BotkinLook>>();
  // The Studio reads `restored` only as it mounts, so taking a look back mounts it anew.
  const [studioRun, setStudioRun] = useState(0);
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [summary, setSummary] = useState("");
  const [instructions, setInstructions] = useState("");
  const [start, setStart] = useState<Start | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const editedText = role !== (start?.role ?? "") || summary !== (start?.summary ?? "") || instructions !== (start?.instructions ?? "");
  const editedName = name !== (start?.name ?? "");
  const editedLook = !sameLook(look, initialLook);
  const dirty = editedText || editedName || editedLook;
  const inDetail = !!picker && hosts.length > 0;
  const allowRemove = usePreventRemove(inDetail || dirty || busy, ({ repeat }) => {
    if (creating.current) return;
    if (inDetail) return back();
    confirmDiscard(repeat);
  });
  // A failed provider lookup still leaves file import available.
  const [agents, setAgents] = useState<ImportableAgent[]>();
  const [reading, setReading] = useState(false);
  const importRequest = useRef(0);
  useEffect(() => {
    setAgents(undefined);
    setReading(false);
    if (!hostId || picker !== "import") return;
    let live = true;
    callHost<ImportableAgent[]>(hostId, "importableAgents").then(list => live && setAgents(list), (error: unknown) => {
      if (!live) return;
      setAgents([]);
      showToast(error instanceof Error ? error.message : "Couldn't read agents.", "error");
    });
    return () => { live = false; importRequest.current++; };
  }, [hostId, target?.personId, picker]);
  // Install on a template in Marketplace › Agents opens this sheet with its id. Until it arrives, the fields stay as they are.
  const { template, starter, firstRun } = useLocalSearchParams<{ template?: string; /** A starter's id, from Home's first-run list. */ starter?: string; /** Opened by guided setup: Create opens the bot's first chat. */ firstRun?: string }>();
  const selection = useRef(0);
  useEffect(() => {
    if (!template || !source || selection.current) return;
    let live = true;
    const initial = selection.current;
    void source.read(template).then((found) => {
      if (!live || !found || selection.current !== initial) return;
      apply(marketStart(found), false);
    }, (error: unknown) => {
      if (live && selection.current === initial) showToast(error instanceof Error ? error.message : "Couldn't read the marketplace.", "error");
    });
    return () => {
      live = false;
    };
  }, [template, source]);
  useEffect(() => {
    const chosen = starterById(starter);
    if (chosen) apply(starterStart(chosen));
  }, [starter]);

  const replacementLook = (next?: Start) => {
    if (!next?.look) return;
    // The editor shows kept characters; an older computer is sent its own id at save.
    const candidate = keptLook(lookForHost(next.look, next.key, options));
    return sameLook(look, candidate) ? undefined : candidate;
  };
  const apply = (next?: Start, dismiss = true, nextLook = replacementLook(next)) => {
    selection.current++;
    if (next?.agent || !name.trim() || name === start?.name) setName(next?.name ?? "");
    setRole(next?.role ?? "");
    setSummary(next?.summary ?? "");
    setInstructions(next?.instructions ?? "");
    if (nextLook) {
      setInitialLook(nextLook);
      setLook(nextLook);
    }
    setStart(next);
    if (dismiss) close();
  };

  const pick = (next?: Start, done?: () => void) => {
    if (next?.agent?.problem) return showToast(next.agent.problem, "error");
    const nextLook = replacementLook(next);
    const edited = editedText || (next?.agent && editedName) || (nextLook && editedLook);
    const replace = () => { apply(next, true, nextLook); done?.(); };
    if (!edited) return replace();
    Alert.alert("Replace your edits?", next ? `Use ${next.name} as the starting point for this bot.` : "Clear the role, about and instructions.", [
      { text: "Cancel", style: "cancel" }, { text: "Replace", style: "destructive", onPress: replace },
    ]);
  };

  // A late Marketplace preload must never overwrite a field the person has begun editing.
  function edit<T,>(update: (value: T) => void) {
    return (value: T) => { selection.current++; update(value); };
  }

  // "Import…": a template file someone shared. The computer makes the template; when it arrives it is chosen, as on the computer.
  const canFiles = target?.personId === "owner" && capabilities?.includes("files-v1");
  const importOne = async () => {
    if (!hostId || reading) return;
    const request = ++importRequest.current;
    setReading(true);
    try {
      const file = await pickTextFile();
      if (!file || request !== importRequest.current) return;
      const id = await attempt(callHost<string>(hostId, "importTemplateText", file));
      if (!id) return;
      // The template comes back through the link a moment after the call answers.
      for (let tries = 0; tries < 30 && request === importRequest.current; tries++) {
        const template = hostView(hostId).parts.templates?.find((item) => item.id === id);
        if (template) return pick(savedStart(template));
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (request === importRequest.current) showToast("The template hasn't arrived. Check your saved templates.", "error");
    } catch (error) {
      if (request === importRequest.current) showToast(error instanceof Error ? error.message : "Couldn't open that.", "error");
    } finally {
      if (request === importRequest.current) setReading(false);
    }
  };

  const ready = !!target && !!name.trim() && !busy && (!start?.bundle || bundlesSupported);
  const create = async () => {
    if (!ready || creating.current) return;
    // A second tap can arrive before React commits the disabled button.
    creating.current = true;
    setBusy(true);
    const fields = { name: name.trim(), role: role.trim(), summary: summary.trim(), instructions: instructions.trim() };
    let id: string | undefined;
    const agent = start?.agent;
    if (agent) {
      // The bot is made from the agent, then gets what the person changed here. The agent itself stays as it is.
      const raw = (await attempt(callHost<string[]>(target.id, "importAgents", [agent.key])))?.[0];
      if (raw) id = unified ? idForHost(target.id, raw, primaryId) : raw;
      const patch: Partial<typeof fields> = {};
      if (fields.name !== agent.name) patch.name = fields.name;
      if (fields.role !== agent.role) patch.role = fields.role;
      if (fields.summary !== agent.summary.trim()) patch.summary = fields.summary;
      if (fields.instructions !== agent.instructions.trim()) patch.instructions = fields.instructions;
      if (id && canManage && Object.keys(patch).length) await attempt(api.updateBot(id, patch));
    } else {
      const bot: BotInput = {
        name: fields.name,
        role: fields.role,
        instructions: fields.instructions,
        face: "idle",
        ...(fields.summary && { summary: fields.summary }),
        ...(start?.avatar && { avatar: start.avatar }),
        ...(start?.starter && { starter: start.starter }),
        ...(start?.bundle && { bundle: start.bundle }),
        ...(unified && { hostId: target.id }),
      };
      id = await attempt(api.addBot(bot));
    }
    if (id) {
      const keep = lookForHost(look, id, options);
      if (canManage) await attempt(api["link.setLook"](id, cleanLook(keep)));
      allowRemove();
      if (firstRun === "1") {
        // Guided setup ends in the new bot's first chat; optional prompts wait for another launch.
        void import("@/features/firstRun/finish").then(({ openFirstChat }) => openFirstChat(id));
        return;
      }
      router.replace({ pathname: "/bot/[id]", params: { id } });
      // Chief of Staff and Money manager suggest Proactive: its setup steps open over the new bot's page.
      if (start?.starter && starterById(start.starter)?.suggestProactive && teams && canManage) router.push(("/bot/" + encodeURIComponent(id) + "/proactive-setup") as Href);
    } else {
      creating.current = false;
      setBusy(false);
    }
  };

  // Keep the editor mounted across reconnects so the person's draft survives.
  if (!hosts.length) return <Sheet title="New bot"><EmptyState title="No connected computer allows you to create bots" /></Sheet>;
  const computer = (unified || !target) && (
    <Row title="Computer" titleLines={0} leading={<Laptop size={19} color={colors.ink} />} chevron disabled={reading}
      onPress={() => setPicker(picker === "import" ? "importComputer" : "computer")}
      trailing={<T variant="subhead" color="muted" style={{ maxWidth: "54%", textAlign: "right" }}>{target?.name ?? "Computer unavailable"}</T>} />
  );
  const starters = (
    <View>
      <Label>Starters</Label>
      <Group>
        {STARTERS.map(starterStart).map(item => (
          <Row key={item.key} title={item.name} titleLines={0} subtitle={item.summary} subtitleLines={0} onPress={() => pick(item)} leading={<BotAvatar look={item.look} size={40} />}
            trailing={start?.key === item.key ? <Check size={18} color={colors.ink} /> : undefined} />
        ))}
      </Group>
    </View>
  );
  if (picker === "start") return (
    <Sheet key="start" title="Start from" onClose={close}>
      <Group>
        <Row title="Start from scratch" leading={<Plus size={19} color={colors.ink} />} onPress={() => pick()} />
        <Row title="Templates" subtitle="Marketplace and saved templates" subtitleLines={0} leading={<LayoutTemplate size={19} color={colors.ink} />} chevron onPress={() => setPicker("templates")} />
        <Row title="Import" subtitle={canFiles ? "From a file or an existing agent" : "From an existing agent"} subtitleLines={0} leading={<FileUp size={19} color={colors.ink} />} chevron onPress={() => setPicker("import")} />
      </Group>
      {starters}
    </Sheet>
  );
  if (picker === "templates") return (
    <Sheet key="templates" title="Templates" onClose={back}>
      {prompt.node}
      <View>
        <Label>Your templates</Label>
        {hostId && saved?.length ? <Group>
          {saved.map((template) => {
            const item = savedStart(template);
            return (
              <HoldMenu
                key={item.key}
                title={template.name}
                actions={[
                  { id: "rename", title: "Rename…", image: "pencil" },
                  ...(canFiles ? [{ id: "export", title: "Export…", image: "square.and.arrow.up" }] : []),
                  { id: "delete", title: "Delete", image: "trash", attributes: { destructive: true } },
                ]}
                onPressAction={({ nativeEvent }) => {
                  if (nativeEvent.event === "rename") renameTemplate(hostId, template, prompt.ask);
                  else if (nativeEvent.event === "export") void shareFrom(callHost(hostId, "exportTemplateText", { templateId: template.id }), "Template exported. Anyone with Botkins can import it.");
                  else if (nativeEvent.event === "delete") {
                    Alert.alert(`Delete the template “${item.name}”?`, "This won't delete any bots.", [
                      { text: "Cancel", style: "cancel" },
                      { text: "Delete", style: "destructive", onPress: async () => {
                        const deleted = await attempt(callHost(hostId, "deleteTemplate", template.id).then(() => true), "Template deleted");
                        if (deleted) setStart(current => current?.key === item.key ? undefined : current);
                      } },
                    ]);
                  }
                }}
              >
                <Row title={item.name} subtitle={[item.role, item.summary].filter(Boolean).join("\n")} subtitleLines={3} onPress={() => pick(item)} leading={<BotAvatar look={item.look} size={40} />} />
              </HoldMenu>
            );
          })}
        </Group> : <T variant="footnote" color="muted">No saved templates yet.</T>}
      </View>
      <View>
        <Label>Marketplace</Label>
        {source ? <MarketTemplates key={`${hostId}:${target?.personId}:${bundlesSupported}`} source={source} pick={(template) => pick(marketStart(template))} />
          : <EmptyState title={unavailable ?? "Choose a computer"} />}
      </View>
    </Sheet>
  );
  if (picker === "import") return (
    <Sheet key="import" title="Import" onClose={back}>
      {computer && <Group>{computer}</Group>}
      {canFiles && <Button title="Import from file…" icon={FileUp} variant="secondary" loading={reading} onPress={() => void importOne()} />}
      {!hostId ? <EmptyState title="Choose a computer" /> : !agents ? <Loading label="Looking for agents" /> :
        [...new Set(agents.map(a => a.providerName))].map(provider => {
          const list = agents.filter(a => a.providerName === provider);
          return <View key={provider}>
            <Label>{`Your ${provider} agents`}</Label>
            <Group>
              {list.map(a => <Row key={a.key} title={a.name} titleLines={0} subtitle={a.problem ?? (a.added ? "Already a bot · " + a.role : a.role)} subtitleLines={0}
                disabled={!!a.problem || reading} onPress={() => pick(agentStart(a))} leading={<BotIcon size={20} color={colors.ink} />} />)}
              {(!unified || hostId === settingsId) && addable(list).length > 1 && <Row title="Add several…" chevron disabled={reading} onPress={() => {
                const leave = () => {
                  allowRemove();
                  router.replace("/bot/agents" as Href);
                };
                if (dirty) confirmDiscard(leave);
                else leave();
              }} />}
            </Group>
          </View>;
        })}
      {!canFiles && agents?.length === 0 && <EmptyState title="No agents found" />}
    </Sheet>
  );

  const agent = start?.agent;
  if (picker === "computer" || picker === "importComputer") return (
    <Sheet key="computer" title="Computer" onClose={back}>
      <Group>
        {hosts.map(host => <Row key={host.id} title={host.name} titleLines={0} leading={<Laptop size={20} color={colors.ink} />}
          trailing={host.id === hostId ? <Check size={20} color={colors.ink} /> : undefined}
          onPress={() => {
            const replace = host.id !== choice?.id && getFaces().get(look.head)?.generated;
            const select = () => {
              if (replace) setLook(randomLook({ capabilities: host.capabilities }));
              choose(host);
              back();
            };
            const change = () => agent && host.id !== hostId ? pick(undefined, select) : select();
            if (!replace) return change();
            Alert.alert("Switch computers?", "This avatar stays in Yours on the original computer. The draft will use a built-in character.", [
              { text: "Cancel", style: "cancel" }, { text: "Switch", onPress: change },
            ]);
          }} />)}
      </Group>
    </Sheet>
  );
  if (picker === "names") return (
    <Sheet key="names" title="Suggested names" onClose={close}>
      <Group>
        {suggestedNamesForStarter(start?.starter).map(suggestion => <Row key={suggestion} title={suggestion}
          trailing={name === suggestion ? <Check size={18} color={colors.ink} /> : undefined}
          onPress={() => { selection.current++; setName(suggestion); close(); }} />)}
      </Group>
    </Sheet>
  );
  if (picker === "about") return (
    <Sheet key="about" title="About" action="Done" onAction={close} onClose={close}>
      <Field accessibilityLabel="About" placeholder="A line about what this bot is for" value={summary} onChangeText={edit(setSummary)} maxLength={LIMITS.summary} area autoFocus hint="Optional" />
    </Sheet>
  );
  if (picker === "instructions") return (
    <Sheet key="instructions" title="Instructions" action="Done" onAction={close} onClose={close}>
      <Field accessibilityLabel="Instructions" placeholder="What should it do, and how?" value={instructions} onChangeText={edit(setInstructions)} maxLength={LIMITS.instructions} area autoFocus
        hint={`${instructions.length.toLocaleString()} / ${LIMITS.instructions.toLocaleString()}`} style={{ height: Math.max(200, height * 0.54) }} />
    </Sheet>
  );
  if (picker === "included") return (
    <Sheet key="included" title="Included" onClose={close}>
      <TemplateBundle bundle={start?.bundle} supported={bundlesSupported} />
    </Sheet>
  );

  const included = templateContentsLabel(start?.bundle);
  const footerHeight = control.button.lg + space.sm * 2;
  return (
    <Sheet title="New bot" scroll={false} contentStyle={{ paddingHorizontal: 0, paddingBottom: 0 }} footer={
      <KeyboardAvoidingView behavior="padding" automaticOffset keyboardVerticalOffset={-insets.bottom}>
        <View style={{ paddingHorizontal: space.xl, paddingTop: space.sm, paddingBottom: insets.bottom + space.sm }}>
          <Button title="Create bot" wide size="lg" style={{ borderRadius: control.button.lg / 2 }} onPress={() => void create()} disabled={!ready} loading={busy} />
        </View>
      </KeyboardAvoidingView>
    }>
      <KeyboardAwareScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.lg, paddingBottom: space.lg }}
        bottomOffset={footerHeight + space.sm} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" showsVerticalScrollIndicator={false}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
          <Tap accessibilityLabel="Open Bot Studio" onPress={() => { restore(undefined); setPicker("look"); }}>
            <BotAvatar look={look} size={Math.min(100, Math.round(width * 0.24))} />
            <View style={{ position: "absolute", bottom: 0, right: 0, width: 32, height: 32, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, alignItems: "center", justifyContent: "center" }}>
              <Pencil size={16} color={colors.ink} />
            </View>
          </Tap>
          <View style={{ flex: 1, gap: space.sm }}>
            <View>
              <Field label="Name" placeholder="Mira" value={name} onChangeText={edit(setName)} maxLength={LIMITS.name} autoCapitalize="words" style={{ paddingRight: 46 }} />
              <IconButton icon={Sparkles} label="Suggested names" size={40} style={{ position: "absolute", right: 2, bottom: (control.field - 40) / 2 }} onPress={() => setPicker("names")} />
            </View>
            <Field label="Role" placeholder="Writing partner" value={role} onChangeText={edit(setRole)} maxLength={LIMITS.role} />
          </View>
        </View>
        <Group>
          <Row title="Start from" leading={<Layers size={19} color={colors.ink} />} chevron onPress={() => setPicker("start")}
            trailing={<T variant="subhead" color="muted" style={{ maxWidth: "54%", textAlign: "right" }}>{start?.name ?? "From scratch"}</T>} titleLines={0} />
        </Group>

        {!!start?.note && <T variant="footnote" color="muted">{start.note}</T>}
        {agent && (
          <T variant="footnote" color="muted">
            {"Copied from your " + agent.providerName + " agent " + agent.agent + ". Changes here don't change that agent." + (agent.missingModel ? " Its model, " + agent.missingModel + ", isn't on your account, so the bot uses your default model." : "")}
          </T>
        )}
        <View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <T variant="subhead" weight="600" color="ink2" style={{ flex: 1 }}>Instructions</T>
            <IconButton label="Expand instructions" icon={Expand} size={44} onPress={() => setPicker("instructions")} />
          </View>
          <Field accessibilityLabel="Instructions" placeholder="What should it do, and how?" value={instructions} onChangeText={edit(setInstructions)} maxLength={LIMITS.instructions} area
            hint={counter(instructions, LIMITS.instructions)} style={{ height: Math.max(140, Math.min(220, height * 0.22)) }} />
        </View>
        <Group>
          <Row title="About" value={summary.trim() ? "View" : "Optional"} leading={<Info size={19} color={colors.ink} />} chevron onPress={() => setPicker("about")} />
          {computer}
          {!!included && <Row title="Included" titleLines={0} subtitle={included} subtitleLines={0} leading={<Package size={19} color={colors.ink} />} chevron onPress={() => setPicker("included")} />}
        </Group>
        {!!included && !bundlesSupported && <T variant="footnote" color="muted">Update the app on your computer to include these items when creating this bot.</T>}
      </KeyboardAwareScrollView>
      {picker === "look" && <Studio key={hostId + ":" + studioRun} modal hostId={hostId ?? null} saved={look} restored={restored} options={options} close={close} save={value => {
        selection.current++;
        setLook(value);
        close();
      }} discard={draft => {
        // Kept at once: a dropped connection closes the Studio, and it comes back with this look.
        restore(draft);
        showToast("Changes discarded", "info", { label: "Undo", run: () => { restore(draft); setStudioRun(run => run + 1); setPicker("look"); } });
      }} />}
    </Sheet>
  );
}
