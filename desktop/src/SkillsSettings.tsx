import { useEffect, useState, type HTMLAttributes, type SyntheticEvent } from "react";
import { ArrowLeft, ChevronRight, Ellipsis, FolderOpen, Loader2, Pencil, Plus, Search, ShieldAlert, Trash2, X } from "lucide-react";
import { Switch } from "glisse";
import type { CommandOption, InstalledPlugin, SkillFolders, SkillImportResult, SkillInfo, SkillUpload, State } from "./types";
import { badOptionLines, optionsFromLines, optionsToLines } from "../desktop/link/skill-format.mjs";
import { decisionText, readTold, skillsOff, toldKey, writeTold } from "./pluginStarts";
import { useAsk, useMenu, type MenuItem } from "./Pages";
import { EmptyRow, Group, Sheet, errorText } from "./SettingsRows";
import { InstallBotsPicker, resolveInstallTarget, validInstallBots, type InstallBotsSelection, type InstallTarget } from "./InstallBotsPicker";
import { teamCan } from "./teamAccess";
import { UpdateHost } from "./UpdateHost";
import "./integrations.css";
import "./plugins.css";

const api = window.botkins;
/** React bubbles a nested dialog's cancel (Escape) through the component tree; this stops it at a wrapper. */
export const stopCancel = { onCancel: (e: SyntheticEvent) => e.stopPropagation() } as HTMLAttributes<HTMLDivElement>;
export const folderName = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
const plural = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);

export type SkillList = { skills: SkillInfo[] } & SkillFolders;

/** Every skill Botkins can see. The list is not in the live snapshot, so it is fetched, and fetched again when `stamp` changes. */
export function useSkills(stamp: string) {
  const [list, setList] = useState<SkillList>();
  const [error, setError] = useState("");
  const load = () =>
    api
      .skills()
      .then((l) => {
        setList(l);
        setError("");
      })
      .catch((e) => setError(errorText(e)));
  useEffect(() => {
    void load();
  }, [stamp]);
  return { list, error, reload: load };
}

/** Where a skill comes from, as a short label. */
export function skillOrigin(skill: SkillInfo, list?: SkillList) {
  if (skill.origin === "built-in") return "Built in";
  if (skill.command === "script") return "Script command";
  if (skill.origin !== "folder") return "Botkins";
  const folder = list?.folders.find((f) => f.id === skill.folderId);
  return folder ? folderName(folder.path) : "Linked folder";
}

/** Settings › Skills: skills on this computer, with New skill, Add from folder…, linked folders and plugins. */
/** Where the window keeps which "skills are off" notices the person closed. */
const TOLD = "botkins.plugins.skillsOffTold";

export default function SkillsSettings({
  state,
  stamp,
  plugins = [],
  hostId = "",
  openPlugin,
  initialSkill,
  scriptsAllowed = true,
}: {
  state: State;
  stamp: string;
  /** Whether this computer takes script commands from this person ("script-commands-v1"; the owner's alone). */
  scriptsAllowed?: boolean;
  initialSkill?: string;
  /** The installed plugins, for the skills that are off with their plugin. */
  plugins?: InstalledPlugin[];
  /** The computer in use, when it is another one: what was told is kept for each computer. */
  hostId?: string;
  /** Opens an installed plugin's page in Settings › Marketplace. */
  openPlugin?: (id: string) => void;
}) {
  const target = resolveInstallTarget(state);
  const effectiveHostId = hostId || (target.hostId === "local" ? "" : target.hostId);
  const canCreate = teamCan(target.targetState, "skills", "create");
  const canReplace = teamCan(target.targetState, "skills", "manage");
  const canAddFolder = !target.isMember;
  const installBlocked = target.needsUpdate || target.offline;
  const { list, error: loadError, reload } = useSkills(stamp);
  const [query, setQuery] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<{ name?: string; script?: boolean } | null>(initialSkill ? {name: initialSkill} : null);
  const [uploading, setUploading] = useState<SkillUpload | null>(null);
  const [addingFolder, setAddingFolder] = useState(false);
  const [told, setTold] = useState(() => readTold(TOLD));
  /** A plugin folder that "Add from folder…" installed as a plugin just now. */
  const [installed, setInstalled] = useState<{ id: string; name: string; enabled: boolean }>();
  // The folder browser, for a folder on another computer in use.
  // Skills that are off because Botkins switched their plugin off: said here, where they are missed, one time.
  const missed = skillsOff(plugins, told, effectiveHostId);
  function close(plugin: InstalledPlugin) {
    const next = [...told, toldKey(plugin, effectiveHostId)];
    setTold(next);
    writeTold(TOLD, next);
  }
  const [platform, setPlatform] = useState("darwin");
  const dialogs = useAsk();
  const menu = useMenu();
  async function startUpload() {
    if (!canCreate || installBlocked) return;
    setError("");
    setNote("");
    try {
      // On another computer the file is read here and sent there; `file.hostId` holds that computer, so the
      // upload and its replace step go to it or nowhere (desktop/main.mjs).
      const file = await api.pickSkillUpload();
      if (!file) return;
      setUploading(file);
    } catch (e) {
      setError(errorText(e));
    }
  }
  useEffect(() => {
    api
      .appInfo()
      .then((i) => setPlatform(i.platform))
      .catch(() => {});
  }, []);
  const reveal = platform === "win32" ? "Show in Explorer" : platform === "darwin" ? "Show in Finder" : "Show in folder";
  async function run(fn: () => Promise<unknown>, done?: string) {
    setError("");
    setNote("");
    try {
      await fn();
      if (done) setNote(done);
    } catch (e) {
      setError(errorText(e));
    }
    await reload();
  }
  function addFolder() {
    if (!canAddFolder || installBlocked) return;
    setError("");
    setNote("");
    setAddingFolder(true);
  }
  async function finishAdded(r: NonNullable<Awaited<ReturnType<typeof api.addSkillFolder>>>) {
    setError("");
    setNote("");
    // A plugin folder is never linked for its skills: the computer installs it as a plugin.
    if (r.kind === "plugin" && r.id) {
      setInstalled({ id: r.id, name: r.name, enabled: r.enabled === true });
      await reload();
      return;
    }
    setNote(
      r.kind === "skill"
        ? "Added the skill " + r.name + "."
        : r.kind === "plugin"
          ? "Added the plugin " + r.name + "."
          : "Linked " + r.name + " (" + plural(r.count ?? 0, "skill") + ").",
    );
    await reload();
  }
  async function remove(skill: SkillInfo) {
    const ok = await dialogs.ask({
      title: "Remove " + skill.name + "?",
      body: "Botkins deletes this skill's folder and no bot can use it any more.",
      confirm: "Remove",
      danger: true,
    });
    if (ok) await run(() => api.removeSkill(skill.name), "Removed " + skill.name + ".");
  }
  async function removeFolder(id: string, name: string, plugin = false) {
    const ok = await dialogs.ask({
      title: "Remove the " + (plugin ? "plugin " : "folder ") + name + "?",
      body: (plugin ? "Its skills, commands and MCP servers" : "Its skills") + " stop working for every bot. The folder itself stays on your computer.",
      confirm: "Remove",
      danger: true,
    });
    if (ok) await run(() => api.removeSkillFolder(id), plugin ? "Removed the plugin " + name + "." : "Unlinked " + name + ".");
  }
  const skills = list?.skills ?? [];
  const q = query.trim().toLowerCase();
  const shown = q ? skills.filter((s) => (s.name + " " + s.description + " " + skillOrigin(s, list)).toLowerCase().includes(q)) : skills;
  const off = skills.filter((s) => !s.enabled).length;
  const addMenuItems: MenuItem[] = [
    ...(canCreate ? [{ label: "Create skill", disabled: installBlocked, run: () => setEditing({}) }] : []),
    ...(canCreate ? [{ label: "Upload skill", disabled: installBlocked, run: () => void startUpload() }] : []),
    ...(canAddFolder ? [{ label: "Add from folder…", disabled: installBlocked, run: addFolder }] : []),
    ...(scriptsAllowed ? [...(canCreate || canAddFolder ? ["separator" as const] : []), { label: "Create script command", run: () => setEditing({ script: true }) }] : []),
  ];
  const actions = addMenuItems.length > 0 ? (
    <span className="int-actions">
      <button type="button" className="set-button primary" aria-haspopup="menu" onClick={(e) => menu.show(e, "Add skill", addMenuItems)}>
        <Plus size={14} />
        Add skill
      </button>
    </span>
  ) : null;
  const skillMenu = (s: SkillInfo): MenuItem[] => [
    ...(s.editable && (s.command !== "script" || scriptsAllowed)
      ? [{ label: "Edit", icon: Pencil, run: () => setEditing({ name: s.name, ...(s.command === "script" && { script: true }) }) }]
      : []),
    { label: reveal, icon: FolderOpen, run: () => void api.revealSkill(s.name).catch((e) => setError(errorText(e))) },
    ...(s.editable ? ["separator" as const, { label: "Remove…", icon: Trash2, danger: true, run: () => void remove(s) }] : []),
  ];
  // The person's own first; the ones that ship with the app say where they come from in the heading.
  const groups = [
    { title: "Yours", rows: shown.filter((s) => s.origin !== "built-in") },
    { title: "Built in", rows: shown.filter((s) => s.origin === "built-in") },
  ].filter(({ title, rows }) => rows.length || (title === "Yours" && !q));
  return (
    // Escape in a sheet or question closes only that, not Settings.
    <div className="int-section" {...stopCancel}>
      {target.needsUpdate && target.remoteHost && (canCreate || canAddFolder) && (
        <Group>
          <UpdateHost name={target.remoteHost.name} hostId={target.remoteHost.id} what="add skills from here" />
        </Group>
      )}
      {list && skills.length > 0 && (
        <div className="set-toolbar int-toolbar">
          {skills.length > 8 ? (
            <label className="int-filter">
              <Search size={14} aria-hidden="true" />
              <input type="search" aria-label="Filter skills" placeholder="Filter skills" value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
          ) : (
            <span className="int-count">
              {plural(skills.length, "skill")}
              {off ? " · " + off + " off" : ""}
            </span>
          )}
          {actions}
        </div>
      )}
      {installed && (
        <div className="plugin-notice" role="status" aria-label={decisionText(installed.name) + " was installed as a plugin"}>
          <ShieldAlert size={16} aria-hidden="true" />
          <div>
            <strong>{decisionText(installed.name)} was installed as a plugin</strong>
            <p>{installed.enabled ? "Its skills are on. Open the plugin to see what it runs." : "It is switched off, so its skills are off. Review what it runs, then turn it on."}</p>
          </div>
          {openPlugin && (
            <button type="button" className="set-button" onClick={() => openPlugin(installed.id)}>
              Open plugin
            </button>
          )}
          <button type="button" className="plugin-notice-close" aria-label="Close" onClick={() => setInstalled(undefined)}>
            <X size={15} />
          </button>
        </div>
      )}
      {missed.map((plugin) => (
        <div className="plugin-notice" role="status" aria-label={"Skills from " + decisionText(plugin.name) + " are off"} key={plugin.id}>
          <ShieldAlert size={16} aria-hidden="true" />
          <div>
            <strong>Skills from {decisionText(plugin.name)} are off</strong>
            <p>They are part of a plugin that is switched off. Review it, then turn it on.</p>
          </div>
          {openPlugin && (
            <button
              type="button"
              className="set-button"
              onClick={() => {
                close(plugin);
                openPlugin(plugin.id);
              }}
            >
              Open plugin
            </button>
          )}
          <button type="button" className="plugin-notice-close" aria-label={"Close the notice about " + decisionText(plugin.name)} onClick={() => close(plugin)}>
            <X size={15} />
          </button>
        </div>
      ))}
      {note && (
        <p className="set-status" role="status">
          {note}
        </p>
      )}
      {(error || loadError) && (
        <p className="set-status error-text" role="alert">
          {error || loadError}
        </p>
      )}
      {!list ? (
        <p className="set-status">Loading skills…</p>
      ) : skills.length === 0 ? (
        <Group>
          <EmptyRow action={actions}>No skills yet</EmptyRow>
        </Group>
      ) : shown.length === 0 ? (
        <Group>
          <EmptyRow>No skills match “{query.trim()}”.</EmptyRow>
        </Group>
      ) : (
        groups.map(({ title, rows }, at) => (
          <Group key={title} title={title} footer={at === groups.length - 1 ? "Choose which bots use a skill on the bot's page." : undefined}>
            {rows.length === 0 && <EmptyRow>No skills of your own yet</EmptyRow>}
            {rows.map((s) => (
              <div className="set-row int-item" key={s.name}>
                <div className="set-label">
                  <span className="int-title">
                    <span className="set-name">{s.name}</span>
                    {s.origin !== "built-in" && <span className="int-origin">{skillOrigin(s, list)}</span>}
                  </span>
                  {s.description && (
                    <small className="int-line" id={"skill-desc-" + s.name} title={s.description}>
                      {s.description}
                    </small>
                  )}
                  {s.unavailable && <small className="int-note">{s.unavailable}</small>}
                </div>
                <div className="set-control int-trailing">
                  <button type="button" className="int-icon" aria-label={"More for " + s.name} title="More" aria-haspopup="menu" onClick={(e) => menu.show(e, s.name, skillMenu(s))}>
                    <Ellipsis size={16} />
                  </button>
                  <Switch
                    aria-label={s.name}
                    aria-describedby={s.description ? "skill-desc-" + s.name : undefined}
                    checked={s.enabled}
                    onCheckedChange={(on) => void run(() => api.setSkillEnabled(s.name, on))}
                  />
                </div>
              </div>
            ))}
          </Group>
        ))
      )}
      {list && list.folders.length > 0 && (
        <Group title="Linked folders" footer="Edit them in their folder. Botkins reads them when a chat starts.">
          {list.folders.map((f) => (
            <div className="set-row int-item" key={f.id}>
              <div className="set-label">
                <span className="int-title">
                  <span className="set-name">{folderName(f.path)}</span>
                  {f.missing ? <span className="int-origin warn">Missing</span> : <span className="int-origin">{plural(f.skills, "skill")}</span>}
                </span>
                <small className="int-mono int-line" title={f.path}>
                  {f.path}
                </small>
              </div>
              <div className="set-control">
                <button type="button" className="set-button" aria-label={"Remove the folder " + folderName(f.path)} onClick={() => void removeFolder(f.id, folderName(f.path))}>
                  Remove
                </button>
              </div>
            </div>
          ))}
        </Group>
      )}
      {list && list.plugins.length > 0 && (
        <Group title="Plugins" footer="A plugin brings its own skills, commands and MCP servers.">
          {list.plugins.map((f) => (
            <div className="set-row int-item" key={f.id}>
              <div className="set-label">
                <span className="int-title">
                  <span className="set-name">{folderName(f.path)}</span>
                  {f.missing && <span className="int-origin warn">Missing</span>}
                </span>
                <small className="int-mono int-line" title={f.path}>
                  {f.path}
                </small>
              </div>
              <div className="set-control">
                <button type="button" className="set-button" aria-label={"Remove the plugin " + folderName(f.path)} onClick={() => void removeFolder(f.id, folderName(f.path), true)}>
                  Remove
                </button>
              </div>
            </div>
          ))}
        </Group>
      )}
      {editing?.script && (
        <ScriptSheet
          name={editing.name}
          close={() => setEditing(null)}
          saved={(name, created) => {
            setEditing(null);
            setError("");
            setNote(created ? "Created the script command /" + name + "." : "Saved /" + name + ".");
            void reload();
          }}
        />
      )}
      {editing && !editing.script && (
        <SkillSheet
          name={editing.name}
          target={target}
          canCreate={canCreate}
          close={() => setEditing(null)}
          saved={(name, created) => {
            setEditing(null);
            setError("");
            setNote(created ? "Created the skill " + name + "." : "Saved " + name + ".");
            void reload();
          }}
        />
      )}
      {uploading && (
        <UploadSkillSheet
          file={uploading}
          target={target}
          canReplace={canReplace}
          dialogs={dialogs}
          close={() => setUploading(null)}
          uploaded={(result) => {
            setUploading(null);
            setError("");
            setNote("Added " + plural(result.added.length, "skill") + ".");
            void reload();
          }}
        />
      )}
      {addingFolder && (
        <AddSkillFolderSheet
          target={target}
          close={() => setAddingFolder(false)}
          added={(result) => {
            setAddingFolder(false);
            void finishAdded(result);
          }}
        />
      )}
      {menu.node}
      {dialogs.node}
    </div>
  );
}

/** New skill / Edit skill: name, a one-line description of when to use it, and the instructions. */
function SkillSheet({
  name,
  target,
  canCreate,
  close,
  saved,
}: {
  name?: string;
  target: InstallTarget;
  canCreate: boolean;
  close: () => void;
  saved: (name: string, created: boolean) => void;
}) {
  const [draft, setDraft] = useState({ name: name ?? "", description: "", instructions: "" });
  const [bots, setBots] = useState<InstallBotsSelection>(null);
  const [loading, setLoading] = useState(!!name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!name) return;
    api
      .readSkill(name)
      .then((s) => setDraft({ name: s.name, description: s.description, instructions: s.instructions }))
      .catch((e) => setError(errorText(e)))
      .finally(() => setLoading(false));
  }, [name]);
  const field = (k: keyof typeof draft) => ({
    value: draft[k],
    disabled: loading,
    onChange: (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [k]: e.target.value })),
  });
  const selectedBots = !name ? validInstallBots(bots, target) : null;
  async function submit() {
    if (!draft.name.trim() || !draft.description.trim() || !draft.instructions.trim()) {
      setError("Fill in the name, when to use it and the instructions.");
      return;
    }
    if (!name && !selectedBots) {
      setError("Choose which bots can use this skill.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const id = await api.saveSkill({
        ...draft,
        ...(name ? { original: name } : selectedBots && { bots: selectedBots }),
      });
      saved(id, !name);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  return (
    <Sheet
      title={name ? "Edit skill" : "New skill"}
      wide
      close={close}
      submit={() => void submit()}
      footer={
        <>
          {error && (
            <span className="int-sheet-error" role="alert">
              {error}
            </span>
          )}
          <button type="button" className="set-button" onClick={close}>
            Cancel
          </button>
          <button className="set-button primary" disabled={busy || loading || (!name && (!canCreate || !selectedBots))}>
            {busy ? "Saving…" : name ? "Save skill" : "Create skill"}
          </button>
        </>
      }
    >
      <label>
        Name
        <input required maxLength={64} autoFocus={!name} spellCheck={false} placeholder="release-notes" {...field("name")} />
        <small className="int-hint">Lowercase letters, numbers and dashes. Bots see this name.</small>
      </label>
      <label>
        When to use it
        <input required maxLength={600} placeholder="Use when writing release notes from a list of changes." {...field("description")} />
      </label>
      <label>
        Instructions
        <textarea
          required
          className="int-mono-area"
          rows={12}
          maxLength={60000}
          spellCheck={false}
          placeholder={"# Release notes\n\n1. Group the changes by area.\n2. Write one plain sentence for each."}
          {...field("instructions")}
        />
        <small className="int-hint">Markdown. Saved as SKILL.md in the skill's folder.</small>
      </label>
      {!name && (
        <InstallBotsPicker
          target={target}
          value={bots}
          onChange={setBots}
          disabled={busy || loading}
          what="add skills from here"
        />
      )}
    </Sheet>
  );
}

/** Upload skill: asks which bots receive the uploaded Markdown or zip skills, keeping selection on replace/retry. */
function UploadSkillSheet({
  file,
  target,
  canReplace,
  dialogs,
  close,
  uploaded,
}: {
  file: SkillUpload;
  target: InstallTarget;
  canReplace: boolean;
  dialogs: ReturnType<typeof useAsk>;
  close: () => void;
  uploaded: (result: SkillImportResult) => void;
}) {
  const [bots, setBots] = useState<InstallBotsSelection>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selectedBots = validInstallBots(bots, target);
  async function submit() {
    const chosen = validInstallBots(bots, target);
    if (!chosen) {
      setError("Choose which bots can use these skills.");
      return;
    }
    if (file.hostId && file.hostId !== target.hostId) {
      setError("You switched computers, so nothing was sent. Try again.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      let result = await api["skills.upload"]({ ...file, bots: chosen });
      if (result.conflicts.length) {
        if (!canReplace) {
          setError("Your team role cannot replace existing skills: " + result.conflicts.join(", ") + ".");
          setBusy(false);
          return;
        }
        if (
          !(await dialogs.ask({
            title: "Replace existing skills?",
            body: result.conflicts.join(", "),
            confirm: "Replace",
            danger: true,
          }))
        ) {
          setBusy(false);
          return;
        }
        result = await api["skills.upload"]({ ...file, replace: result.conflicts, bots: chosen });
      }
      if (result.conflicts.length) throw new Error("The skills changed. Upload again to review the names.");
      uploaded(result);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  return (
    <Sheet
      title="Upload skill"
      close={close}
      submit={() => void submit()}
      footer={
        <>
          {error && (
            <span className="int-sheet-error" role="alert">
              {error}
            </span>
          )}
          <button type="button" className="set-button" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button className="set-button primary" disabled={busy || !selectedBots}>
            {busy ? "Uploading…" : "Upload skill"}
          </button>
        </>
      }
    >
      <div className="int-field">
        <span className="int-field-label">File</span>
        <span className="int-mono">{file.filename}</span>
      </div>
      <InstallBotsPicker target={target} value={bots} onChange={setBots} disabled={busy} what="upload skills from here" />
    </Sheet>
  );
}

function AddSkillFolderSheet({
  target,
  close,
  added,
}: {
  target: InstallTarget;
  close: () => void;
  added: (result: NonNullable<Awaited<ReturnType<typeof api.addSkillFolder>>>) => void;
}) {
  const remote = target.hostId !== "local";
  const [path, setPath] = useState<string>();
  const [data, setData] = useState<Awaited<ReturnType<NonNullable<typeof api.listFolders>>>>();
  const [bots, setBots] = useState<InstallBotsSelection>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selectedBots = validInstallBots(bots, target);
  useEffect(() => {
    if (!remote) return;
    if (!api.listFolders) {
      setError("Choose a skill folder on the computer running Botkins.");
      return;
    }
    let live = true;
    setData(undefined);
    setError("");
    api.listFolders(path)
      .then((value) => {
        if (live) setData(value);
      })
      .catch((e) => {
        if (live) setError(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [path, remote]);
  async function submit() {
    if (busy || !selectedBots || (remote && !data)) return;
    setBusy(true);
    setError("");
    try {
      const result = remote && data ? await api.addSkillFolderAt(data.path, { bots: selectedBots }) : await api.addSkillFolder({ bots: selectedBots });
      if (result) added(result);
      else setBusy(false);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  return (
    <Sheet
      title="Add skills from folder"
      wide
      close={close}
      submit={() => void submit()}
      footer={
        <>
          {error && (
            <span className="int-sheet-error" role="alert">
              {error}
            </span>
          )}
          <button type="button" className="set-button" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button className="set-button primary" disabled={busy || (remote && !data) || !selectedBots}>
            {busy ? "Adding…" : remote ? "Add this folder" : "Choose folder…"}
          </button>
        </>
      }
    >
      <p className="plugin-form-intro">Choose a skill folder to copy in, or a folder of skills to link.</p>
      {data && (
        <div className="plugin-folder-path">
          <button type="button" className="set-link" disabled={!data.parent || busy} onClick={() => setPath(data.parent ?? undefined)}>
            <ArrowLeft size={13} /> Up
          </button>
          <code>{data.path}</code>
        </div>
      )}
      {data?.roots && data.roots.length > 1 && (
        <div className="plugin-folder-roots">
          {data.roots.map((root) => (
            <button type="button" className="set-button" key={root.path} disabled={busy} onClick={() => setPath(root.path)}>
              {root.name}
            </button>
          ))}
        </div>
      )}
      {remote && <div className="plugin-folder-list">
        {data?.folders.map((folder) => (
          <button type="button" key={folder.path} disabled={busy} onClick={() => setPath(folder.path)}>
            <span>{folder.name}</span>
            <ChevronRight size={15} />
          </button>
        ))}
        {data && !data.folders.length && <small>No folders here.</small>}
        {!data && !error && (
          <span className="set-status">
            <Loader2 size={14} className="spin" /> Reading folders…
          </span>
        )}
      </div>}
      <InstallBotsPicker target={target} value={bots} onChange={setBots} disabled={busy} what="add skill folders from here" />
    </Sheet>
  );
}

/**
 * New script command / Edit script command: a slash command that runs a script on this computer with no model
 * ("script-commands-v1"). The whole script is in the sheet, and Save is the person's yes to it.
 */
function ScriptSheet({ name, close, saved }: { name?: string; close: () => void; saved: (name: string, created: boolean) => void }) {
  const [draft, setDraft] = useState({ name: name ?? "", description: "", script: "", hint: "", options: "" });
  // The subcommands as they were read: deeper levels are kept from here by name (optionsFromLines).
  const [readOptions, setReadOptions] = useState<CommandOption[]>([]);
  const [loading, setLoading] = useState(!!name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!name) return;
    api["skills.readScript"](name)
      .then((c) => {
        setReadOptions(c.options ?? []);
        setDraft({ name: c.name, description: c.description, script: c.script, hint: c.hint ?? "", options: optionsToLines(c.options) });
      })
      .catch((e) => setError(errorText(e)))
      .finally(() => setLoading(false));
  }, [name]);
  const field = (k: keyof typeof draft) => ({
    value: draft[k],
    disabled: loading,
    onChange: (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [k]: e.target.value })),
  });
  async function submit() {
    if (!draft.name.trim() || !draft.description.trim() || !draft.script.trim()) {
      setError("Fill in the name, what it does and the script.");
      return;
    }
    const bad = badOptionLines(draft.options);
    if (bad.length) {
      setError("A subcommand's name is one word of letters, numbers and dashes: " + bad.slice(0, 3).join(", ") + ".");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const { hint, options, ...fields } = draft;
      const id = await api["skills.saveScript"]({ ...fields, hint: hint.trim(), options: optionsFromLines(options, readOptions), ...(name && { original: name }) });
      saved(id, !name);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  return (
    <Sheet
      title={name ? "Edit script command" : "New script command"}
      wide
      close={close}
      submit={() => void submit()}
      footer={
        <>
          {error && (
            <span className="int-sheet-error" role="alert">
              {error}
            </span>
          )}
          <button type="button" className="set-button" onClick={close}>
            Cancel
          </button>
          <button className="set-button primary" disabled={busy || loading}>
            {busy ? "Saving…" : name ? "Save command" : "Create command"}
          </button>
        </>
      }
    >
      <label>
        Name
        <input required maxLength={64} autoFocus={!name} spellCheck={false} placeholder="deploy-preview" {...field("name")} />
        <small className="int-hint">Lowercase letters, numbers and dashes. You type it as /name in a chat.</small>
      </label>
      <label>
        What it does
        <input required maxLength={600} placeholder="Builds the site and opens a preview." {...field("description")} />
      </label>
      <label>
        What to type after it
        <input maxLength={120} spellCheck={false} placeholder="<staging|prod> [branch]" {...field("hint")} />
        <small className="int-hint">Optional. Shown in the message box once the command is picked.</small>
      </label>
      <label>
        Subcommands
        <textarea className="int-mono-area" rows={4} spellCheck={false} placeholder={"staging | Deploy to staging | [branch]\nprod | Deploy to production"} {...field("options")} />
        <small className="int-hint">Optional. One per line: name | what it does | what to type after it. The / menu suggests them after the command's name.</small>
      </label>
      <label>
        Script
        <textarea
          required
          className="int-mono-area"
          rows={12}
          maxLength={20000}
          spellCheck={false}
          placeholder={"echo \"You typed: $BOTKINS_ARGS\""}
          {...field("script")}
        />
        <small className="int-hint">
          Runs on your computer with your access. No model reads it. It runs in the chat's project folder or the bot's own folder. Arguments are in $BOTKINS_ARGS and on standard input.
        </small>
      </label>
    </Sheet>
  );
}
