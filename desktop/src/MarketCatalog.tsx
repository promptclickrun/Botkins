import { useEffect, useState } from "react";
import type { MarketPackReview, MarketPluginReview, MarketSkillReview, MarketTemplateReview, State } from "./types";
import { useAsk } from "./Pages";
import { Group, Sheet, errorText } from "./SettingsRows";
import { cadenceSummary } from "./Routines";
import { InstallBotsPicker, resolveInstallTarget, validInstallBots, type InstallBotsSelection } from "./InstallBotsPicker";
import { useMarketV2Catalog } from "./marketCache";
import "./plugins.css";

// The "Botkins" shelf of Marketplace › Skills (marketplace format version 2, desktop/catalog-v2.mjs):
// the skills, packs and bot templates the marketplaces list, each read at its catalog's commit. Every
// install opens one review first, with everything it installs.

const api = window.botkins;
export const MARKETPLACE_V2 = "marketplace-v2-v1";

export function supportsMarketV2(remote: State["remote"]) {
  const using = remote?.unified
    ? remote.settingsHost && remote.settingsHost !== "local"
      ? (remote.using ??
        (remote.settingsView?.host.id === remote.settingsHost ? remote.settingsView.host : undefined) ??
        remote.unifiedHosts?.find((host) => host.id === remote.settingsHost && !host.local))
      : null
    : remote?.using;
  return (!using || !!using.capabilities?.includes(MARKETPLACE_V2)) && typeof api["market.catalog"] === "function";
}

type Review =
  | { kind: "skill"; review: MarketSkillReview; image?: string }
  | { kind: "pack"; review: MarketPackReview }
  | { kind: "template"; review: MarketTemplateReview };

const TOOL_WORDS: Record<string, string> = { shell: "shell", node: "Node", python: "Python", browser: "browser", network: "network" };
const words = (tools: string[]) => tools.map((tool) => TOOL_WORDS[tool] ?? tool).join(", ");

export default function MarketCatalog({ state, refreshed }: { state: State; refreshed: number }) {
  const [open, setOpen] = useState<Review>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState("");
  const [revision, setRevision] = useState(0);
  const [bots, setBots] = useState<InstallBotsSelection>(null);
  const [routinesOn, setRoutinesOn] = useState<string[]>([]);
  const dialogs = useAsk();
  const target = resolveInstallTarget(state);
  const canInstall = !target.isMember;
  const selectedBots = validInstallBots(bots, target);
  const { data: catalog } = useMarketV2Catalog(target.targetState.remote, true, refreshed + revision);
  useEffect(() => {
    setOpen(undefined);
    setBots(null);
    setDone("");
    setError("");
  }, [target.hostId]);
  if (!catalog || (!catalog.skills.length && !catalog.packs.length && !catalog.templates.length)) return null;

  async function act(work: () => Promise<void>) {
    setError("");
    setBusy(true);
    try {
      await work();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const openSkill = (id: string, hasPreview: boolean) =>
    void act(async () => {
      const review = await api["market.skillPreview"](id);
      setBots(null);
      setDone("");
      setOpen({ kind: "skill", review });
      if (hasPreview) api["market.skillImage"](id).then((image) => setOpen((was) => (was?.kind === "skill" && was.review.listing.id === id ? { ...was, image } : was)), () => {});
    });
  const openPack = (id: string) =>
    void act(async () => {
      setBots(null);
      setDone("");
      setOpen({ kind: "pack", review: await api["market.packPreview"](id) });
    });
  const openTemplate = (id: string) =>
    void act(async () => {
      const review = await api["market.templatePreview"](id);
      setDone("");
      setRoutinesOn(review.routines.map((r) => r.name));
      setOpen({ kind: "template", review });
    });
  async function install() {
    if (!open) return;
    if (open.kind === "skill") {
      const chosen = validInstallBots(bots, target);
      if (!chosen) {
        setError("Choose which bots can use this skill.");
        return;
      }
      let result = await api["market.skillInstall"](open.review.token, { bots: chosen });
      if (result.conflicts.length) {
        if (!(await dialogs.ask({ title: "Replace existing skills?", body: result.conflicts.join(", "), confirm: "Replace", danger: true }))) return;
        result = await api["market.skillInstall"](open.review.token, { bots: chosen, replace: result.conflicts });
      }
      if (result.conflicts.length) throw new Error("The skills changed. Open the preview again.");
      setDone("Installed " + result.added.join(", ") + ".");
    } else if (open.kind === "pack") {
      const chosen = validInstallBots(bots, target);
      if (!chosen) {
        setError("Choose which bots can use this pack.");
        return;
      }
      let result = await api["market.packInstall"](open.review.token, { bots: chosen, commit: open.review.commit });
      if (result.conflicts.length) {
        if (!(await dialogs.ask({ title: "Replace existing skills?", body: result.conflicts.join(", "), confirm: "Replace", danger: true }))) return;
        result = await api["market.packInstall"](open.review.token, { bots: chosen, replace: result.conflicts, commit: open.review.commit });
      }
      if (result.conflicts.length) throw new Error("The skills changed. Open the preview again.");
      setDone("Installed " + [...result.added, ...result.plugins].join(", ") + ".");
    } else {
      await api["market.templateInstall"](open.review.token, { commit: open.review.commit, routines: routinesOn });
      setDone("Made the bot " + open.review.name + ".");
    }
    setRevision((n) => n + 1);
  }
  const botPicker = canInstall ? (
    <InstallBotsPicker
      target={target}
      value={bots}
      onChange={setBots}
      disabled={busy}
      what={open?.kind === "pack" ? "install packs from here" : "install skills from here"}
      grouped
    />
  ) : null;
  const needsBots = open?.kind === "skill" || open?.kind === "pack";
  return (
    <>
      <Group title="Botkins">
        {catalog.skills.map((skill) => (
          <div className="set-row" key={skill.id}>
            <div className="set-label">
              <strong>{skill.name}</strong>
              <small>{skill.summary}</small>
              <small>
                v{skill.version} · {skill.license}
                {skill.requires.tools.length ? " · needs " + words(skill.requires.tools) : ""}
                {skill.update ? " · update available" : skill.installed ? " · installed" : ""}
              </small>
              {skill.warnings.map((warning) => (
                <small key={warning} className="error-text">{warning}</small>
              ))}
            </div>
            <button className="set-button" disabled={busy} onClick={() => openSkill(skill.id, skill.hasPreview)}>
              {skill.update ? "Update" : "Preview"}
            </button>
          </div>
        ))}
        {catalog.packs.map((pack) => (
          <div className="set-row" key={pack.id}>
            <div className="set-label">
              <strong>{pack.name}</strong>
              <small>{pack.summary}</small>
              <small>Pack · v{pack.version} · {pack.skills.length + pack.plugins.length} items</small>
            </div>
            <button className="set-button" disabled={busy} onClick={() => openPack(pack.id)}>Preview</button>
          </div>
        ))}
        {catalog.templates.map((template) => (
          <div className="set-row" key={template.id}>
            <div className="set-label">
              <strong>{template.name}</strong>
              <small>{template.summary || template.role}</small>
              <small>Bot template{template.version ? " · v" + template.version : ""}</small>
            </div>
            <button className="set-button" disabled={busy} onClick={() => openTemplate(template.id)}>Preview</button>
          </div>
        ))}
      </Group>
      {!open && error && <p role="alert" className="set-status error-text">{error}</p>}
      {open && (
        <Sheet
          wide
          title={open.kind === "skill" ? open.review.name : open.review.name}
          close={() => {
            setOpen(undefined);
            setBots(null);
            setError("");
          }}
          submit={() => {}}
          footer={
            <>
              {error && <p role="alert" className="set-status error-text">{error}</p>}
              {done ? (
                <p className="set-status">{done}</p>
              ) : (
                <button type="button" className="set-button primary" disabled={busy || !canInstall || (needsBots && !selectedBots)} onClick={() => void act(install)}>
                  {open.kind === "template" ? "Create bot" : open.kind === "skill" && open.review.update ? "Update" : "Install"}
                </button>
              )}
            </>
          }
        >
          {open.kind === "skill" && (
            <>
              {open.image && <img src={open.image} alt="" style={{ maxWidth: "100%", borderRadius: 8 }} />}
              <SkillFacts review={open.review} />
              {open.review.update && <UpdateDiff update={open.review.update} />}
              {botPicker}
              <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{open.review.text}</pre>
            </>
          )}
          {open.kind === "pack" && (
            <>
              <p>{open.review.summary}</p>
              {open.review.skills.map((skill) => <SkillFacts key={skill.token} review={skill} />)}
              <Plugins plugins={open.review.plugins} />
              {botPicker}
            </>
          )}
          {open.kind === "template" && (
            <>
              <p><strong>{open.review.role}</strong></p>
              {open.review.summary && <p>{open.review.summary}</p>}
              <Group title="Instructions" footer="Someone else wrote these instructions: read them first.">
                <pre className="set-row" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{open.review.instructions}</pre>
              </Group>
              {open.review.skills.map((skill) => <SkillFacts key={skill.token} review={skill} />)}
              {!!open.review.privateSkills.length && (
                <Group title="Skills for this bot only">
                  {open.review.privateSkills.map((skill) => (
                    <details className="set-row bundle-item" key={skill.name} open>
                      <summary><strong>{skill.name}</strong> · {skill.description}</summary>
                      <p style={{ whiteSpace: "pre-wrap" }}>{skill.instructions}</p>
                    </details>
                  ))}
                </Group>
              )}
              <Plugins plugins={open.review.plugins} />
              {!!open.review.routines.length && (
                <Group title="Routines" footer="A routine starts paused unless the template marks it active. Turn one off to leave it out.">
                  {open.review.routines.map((routine) => (
                    <div className="set-row stacked" key={routine.name}>
                      <label className="set-label">
                        <span>
                          <input type="checkbox" checked={routinesOn.includes(routine.name)} onChange={(e) => setRoutinesOn(e.target.checked ? [...routinesOn, routine.name] : routinesOn.filter((n) => n !== routine.name))} />{" "}
                          <strong>{routine.name}</strong> · {cadenceSummary(routine.cadence)} · {routine.active ? "starts active" : "starts paused"}
                        </span>
                      </label>
                      <p style={{ whiteSpace: "pre-wrap" }}>{routine.instructions}</p>
                    </div>
                  ))}
                </Group>
              )}
            </>
          )}
        </Sheet>
      )}
      {dialogs.node}
    </>
  );
}

function SkillFacts({ review }: { review: MarketSkillReview }) {
  const { listing } = review;
  return (
    <Group title={review.name + " " + listing.version}>
      <div className="set-row stacked">
        <dl className="plugin-facts">
          <dt>License</dt>
          <dd><span className="plugin-plain">{listing.license}</span></dd>
          <dt>From</dt>
          <dd><span className="plugin-plain">{listing.marketplaceName} @ {listing.commit.slice(0, 7)}</span></dd>
          <dt>Files</dt>
          <dd><span className="plugin-plain">{review.files.length} files, {Math.ceil(review.size / 1024)} KiB</span></dd>
          {!!review.executable.length && (
            <>
              <dt>Executable</dt>
              <dd><span className="plugin-words">{review.executable.map((file) => <span key={file}>{file}</span>)}</span></dd>
            </>
          )}
          {!!listing.requires.tools.length && (
            <>
              <dt>Needs</dt>
              <dd><span className="plugin-plain">{words(listing.requires.tools)}</span></dd>
            </>
          )}
          {!!listing.requires.optional.length && (
            <>
              <dt>Uses if there</dt>
              <dd><span className="plugin-plain">{words(listing.requires.optional)}</span></dd>
            </>
          )}
        </dl>
        {listing.warnings.map((warning) => <p key={warning} className="error-text">{warning}</p>)}
        <p className="set-foot">Installing a skill never runs anything.</p>
      </div>
    </Group>
  );
}

function UpdateDiff({ update }: { update: NonNullable<MarketSkillReview["update"]> }) {
  const rows: [string, string[]][] = [["Added", update.added], ["Changed", update.changed], ["Removed", update.removed]];
  return (
    <Group title={"Update " + update.from + " → " + update.to}>
      {rows.map(([label, files]) =>
        files.length ? (
          <div className="set-row stacked" key={label}>
            <span className="set-name">{label}</span>
            <span className="plugin-words">{files.map((file) => <span key={file}>{file}</span>)}</span>
          </div>
        ) : null,
      )}
    </Group>
  );
}

function Plugins({ plugins }: { plugins: MarketPluginReview[] }) {
  if (!plugins.length) return null;
  return (
    <Group title="Plugins">
      {plugins.map((plugin) => (
        <div className="set-row stacked" key={plugin.id}>
          <strong>{plugin.name}{plugin.version ? " " + plugin.version : ""}{plugin.installed ? (plugin.installed.matchesRevision === false ? " · installed (different revision)" : " · installed") : ""}</strong>
          {plugin.description && <small>{plugin.description}</small>}
          {(plugin.contents?.mcpServers ?? []).map((server) => (
            <small key={server.name}>Tool {server.name}: {server.kind === "remote" ? server.url : [server.command, ...(server.args ?? [])].join(" ")}</small>
          ))}
          {(plugin.contents?.hooks ?? []).map((hook, i) => (
            <small key={i}>Hook at {hook.event}: {hook.command}</small>
          ))}
          {plugin.installed?.matchesRevision === false && (
            <small className="error-text">Installed at a different revision. Update it in Marketplace › Plugins first.</small>
          )}
          {(plugin.warnings ?? []).map((warning) => <small key={warning} className="error-text">{warning}</small>)}
        </div>
      ))}
    </Group>
  );
}
