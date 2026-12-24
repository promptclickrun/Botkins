import * as Crypto from "expo-crypto";
import { router, useLocalSearchParams } from "expo-router";
import { ChevronDown } from "lucide-react-native";
import { Fragment, useEffect, useState } from "react";
import { Alert, View } from "react-native";
import type { Role } from "@/link/types";
import { useBots, useOnline, usePart, useCapability } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { BotAvatar, Button, EmptyState, Field, Group, Label, Row, Segmented, Sheet, space, T, useTheme } from "@/ui";
import { isolationHelp, reductionHelp, isolate, isolatedActions, changeSelection, actionLabel, ownerOnly, roleScopes, roleGuidance, roleSummary, scopeHelp, toggleRoleAction } from "@/state/team";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function roleId() {
  return "r_" + [...Crypto.getRandomBytes(10)].map((byte) => CROCKFORD[byte & 31]).join("");
}

const blankRole = (): Role => ({
  id: roleId(),
  name: "",
  perms: { agents: [], today: [], skills: [], mcp: [], plugins: [], settings: [] },
  bots: [],
});

export default function RoleEditor() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const team = usePart("team");
  const owner = team && "roles" in team ? team : undefined;
  const role = owner?.roles.find((item) => item.id === id);
  const online = useOnline();
  const bots = useBots();
  if (id !== "new" && !role) return <Sheet title="Role"><EmptyState title="This role is gone" action="Close" onAction={() => router.back()} /></Sheet>;
  return <Editor ownerGroups={owner?.groups ?? []} role={role} online={online} bots={bots} />;
}

function Editor({ ownerGroups, role, online, bots }: { ownerGroups: { id: string; name: string; roleId: string }[]; role?: Role; online: boolean; bots: ReturnType<typeof useBots> }) {
  const [original] = useState(() => role ?? blankRole());
  const [name, setName] = useState(original.name);
  const spacesOn = useCapability("spaces-v1");
  const extended = useCapability("team-permissions-v2");
  const fine = useCapability("team-controls-v1");
  const workflows = usePart("workflows") ?? [];
  const scopes = roleScopes(extended, spacesOn);
  const available = usePart("projects") ?? [];
  const team = usePart("team");
  const groups = ownerGroups.filter((g) => g.roleId === role?.id);
  const affected = team && "members" in team ? team.members.filter((m) => groups.some((g) => g.id === m.groupId)).length : 0;
  const [perms, setPerms] = useState<Role["perms"]>(() => Object.fromEntries(scopes.map(({ id }) => [id, [...(original.perms[id] ?? [])]])));
  const [limits, setLimits] = useState<Pick<Role, "pages" | "workflows" | "isolated">>(role ? { pages: original.pages, workflows: original.workflows, isolated: original.isolated } : { pages: [], workflows: [] });
  const [pages, setPages] = useState<{path: string; title: string}[]>();
  const limited = fine && Array.isArray(limits.pages) && !!perms.wiki?.includes("view");
  useEffect(() => {
    if (!limited) return;
    let live = true;
    void attempt(api.wikiTree()).then(t => { if (live) setPages(t?.pages ?? []); });
    return () => { live = false; };
  }, [limited]);
  const [projects, setProjects] = useState(original.projects ?? []);
  const [visible, setVisible] = useState<Role["bots"]>(original.bots === "all" ? "all" : [...original.bots]);
  const [busy, setBusy] = useState(false);
  const { colors } = useTheme();
  /** The permission whose actions are shown, under its row. */
  const [open, setOpen] = useState<string>();
  // What a role gives changes only through these, so a new object means a change to save.
  const [first] = useState({ perms, limits, projects, visible });
  const edited = perms !== first.perms || limits !== first.limits || projects !== first.projects || visible !== first.visible;
  const used = !!role && ownerGroups.some((group) => group.roleId === role.id);

  const save = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    const saved = await attempt(api["link.team.saveRole"]({ ...original, ...(fine && limits), name: name.trim(), perms, bots: visible, ...(extended && { projects }) }), "Role saved");
    setBusy(false);
    if (saved) router.back();
  };
  const remove = () => {
    if (!role) return;
    Alert.alert("Delete " + role.name + "?", "Groups using this role keep using it until it is deleted, so move them first.", [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: () => void attempt(api["link.team.deleteRole"](role.id), "Role deleted").then((result) => result && router.back()) },
    ]);
  };
  const selectMode = (mode: string) => setVisible(mode === "all" ? "all" : (Array.isArray(visible) ? visible : []));

  return (
    <Sheet title={role ? "Edit role" : "New role"} action="Save" onAction={() => void save()} actionDisabled={!name.trim() || !online} actionLoading={busy}>
      <Field label="Name" value={name} onChangeText={setName} maxLength={40} autoCapitalize="words" autoFocus={!role} />
      <View style={{ gap: space.xs }}>
        <T variant="subhead">{roleSummary({ name, perms, bots: visible, projects, ...limits })}</T>
        <T variant="footnote" color="muted">{affected} {affected === 1 ? "member" : "members"} · {groups.map((g) => g.name).join(", ") || "No groups"}</T>
        {extended && roleGuidance({ name, perms, bots: visible, projects, ...limits }).map((note) => <T key={note} variant="footnote" color="warning">{note}</T>)}
        {/* Someone uses this role now, so what a smaller role stops is said before it is saved. */}
        {fine && !!affected && edited && <T variant="footnote" color="muted">{reductionHelp}</T>}
      </View>

      <View>
        <Label>Visible bots</Label>
        <Group>
          <View style={{ padding: space.lg }}>
            <Segmented options={[{ value: "all", label: "All bots" }, { value: "picked", label: "Choose bots" }]} value={visible === "all" ? "all" : "picked"} onChange={selectMode} />
          </View>
          {visible !== "all" &&
            bots.map((bot) => (
              <Row
                key={bot.id}
                leading={<BotAvatar bot={bot} size={32} />}
                title={bot.name}
                toggled={visible.includes(bot.id)}
                onToggle={(on) => setVisible((current) => on ? [...(Array.isArray(current) ? current : []), bot.id] : (Array.isArray(current) ? current.filter((id) => id !== bot.id) : []))}
              />
            ))}
        </Group>
      </View>

      <View>
        <Label>Permissions</Label>
        <Group>
          {scopes.map((scope) => {
            // The scope is still "today" on the wire. On a computer with spaces it governs every space, and is shown as Spaces.
            const label = scope.id === "today" && spacesOn ? "Spaces" : scope.label;
            const granted = scope.actions.filter((action) => perms[scope.id]?.includes(action));
            const expanded = open === scope.id;
            return (
              <Fragment key={scope.id}>
                <Row
                  title={label}
                  subtitle={expanded ? (extended ? scopeHelp[scope.id] : undefined) : granted.map((action) => actionLabel(scope.id, action)).join(", ") || "None"}
                  subtitleLines={expanded ? 4 : 2}
                  expanded={expanded}
                  trailing={<ChevronDown size={18} color={colors.faint} strokeWidth={2.2} style={expanded ? { transform: [{ rotate: "180deg" }] } : undefined} />}
                  onPress={() => setOpen(expanded ? undefined : scope.id)}
                />
                {expanded && scope.actions.map((action) => (
                  <Row
                    key={action}
                    leading={<View style={{ width: space.sm }} />}
                    title={actionLabel(scope.id, action)}
                    toggled={!!perms[scope.id]?.includes(action)}
                    disabled={!online || (!!limits.isolated && !isolatedActions[scope.id]?.includes(action))}
                    onToggle={(enabled) => setPerms((current) => toggleRoleAction(current, scope.id, action, enabled))}
                  />
                ))}
              </Fragment>
            );
          })}
        </Group>
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, marginTop: space.sm }}>{ownerOnly}{extended ? "" : " Update the app on your computer for more permissions."}</T>
      </View>

      {extended && perms.projects?.includes("view") && (
        <View>
          <Label>Shared projects</Label>
          <Group>
            {!available.length && <Row title="No projects yet" />}
            {available.map((project) => (
              <Row key={project.id} title={project.name} toggled={projects.includes(project.id)}
                onToggle={(on) => setProjects((ids) => on ? [...ids, project.id] : ids.filter((id) => id !== project.id))} />
            ))}
          </Group>
        </View>
      )}
      {fine && (["pages", "workflows"] as const).map(key => {
        const wiki = key === "pages";
        if (!perms[wiki ? "wiki" : "workflows"]?.includes("view")) return null;
        const selected = limits[key];
        const list = wiki ? pages?.map(p => ({ id: p.path, name: p.title + " · " + p.path })) : workflows;
        return <View key={key}>
          <Label>{wiki ? "Shared wiki pages" : "Shared flows"}</Label>
          <Group>
            <Row title={wiki ? "All pages" : "All flows that can be shared"} toggled={!Array.isArray(selected)}
              onToggle={on => setLimits(d => ({ ...d, [key]: on ? "all" : [] }))} />
            {Array.isArray(selected) && <>
              {!list?.length && <Row title={list ? "Nothing to share yet" : "Loading pages…"} />}
              {list?.map(item => <Row key={item.id} title={item.name} toggled={selected.includes(item.id)}
                onToggle={on => setLimits(d => ({ ...d, [key]: changeSelection(d[key], item.id, on) }))} />)}
            </>}
          </Group>
        </View>;
      })}

      {fine && <View style={{ gap: space.sm }}>
        <Group><Row title="Isolated chats" toggled={!!limits.isolated} onToggle={on => { if (on) setPerms(isolate); setLimits(current => ({ ...current, isolated: on })); }} /></Group>
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>{isolationHelp}</T>
      </View>}

      {!!role && (
        <View style={{ gap: space.sm }}>
          <Button title="Delete role…" variant="danger" wide disabled={used || !online} onPress={remove} />
          {used && <T variant="footnote" color="muted" center>Move the groups that use this role first.</T>}
        </View>
      )}
    </Sheet>
  );
}
