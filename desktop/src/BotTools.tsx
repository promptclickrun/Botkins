import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { Bot, BotToolFamilySummary, BotToolSetting, BotToolsSummary } from "./types";
import { Group, errorText } from "./SettingsRows";
import { LoadingGrid } from "./LoadingGrid";
import "./bot-tools.css";

const api = window.botkins;

const CHOICES: { value: BotToolSetting; label: string }[] = [
  { value: "always", label: "Always" },
  { value: "deferred", label: "On demand" },
  { value: "off", label: "Off" },
];

function familySubtitle(family: BotToolFamilySummary): string {
  const { total, always, deferred, off } = family.counts;
  if (total === 0) {
    if (family.setting === "always") return "Always";
    if (family.setting === "deferred") {
      return family.autoEnabledByLink ? "On demand · Turned on by connecting Link" : "On demand";
    }
    if (family.setting === "off") return "Off";
    return "No tools";
  }
  if (always === total) return "Always";
  if (deferred === total) {
    return family.autoEnabledByLink ? "On demand · Turned on by connecting Link" : "On demand";
  }
  if (off === total) return "Off";
  const parts: string[] = [];
  if (always) parts.push(`${always} always`);
  if (deferred) parts.push(`${deferred} on demand`);
  if (off) parts.push(`${off} off`);
  return parts.join(" · ");
}

function applyOptimistic(
  summary: BotToolsSummary,
  scope: "family" | "tool",
  target: string,
  setting: BotToolSetting,
): BotToolsSummary {
  const families = summary.families.map((fam) => {
    if (scope === "family" && fam.id !== target) return fam;
    const tools = fam.tools.map((tool) => {
      if (scope === "tool") {
        if (tool.name !== target) return tool;
        return { ...tool, setting, source: "tool" as const };
      }
      if (tool.name === "active_work" || tool.name === "work_interject") return setting === "off" ? { ...tool, setting } : tool;
      if (tool.source === "tool") return tool;
      return { ...tool, setting, source: "family" as const };
    });
    const counts = tools.reduce(
      (acc, t) => ({
        total: acc.total + 1,
        always: acc.always + (t.setting === "always" ? 1 : 0),
        deferred: acc.deferred + (t.setting === "deferred" ? 1 : 0),
        off: acc.off + (t.setting === "off" ? 1 : 0),
      }),
      { total: 0, always: 0, deferred: 0, off: 0 },
    );
    return {
      ...fam,
      setting: scope === "family" ? setting : fam.setting,
      autoEnabledByLink: scope === "family" ? false : fam.autoEnabledByLink,
      counts,
      tools,
    };
  });
  const counts = families.reduce(
    (acc, f) => ({
      total: acc.total + f.counts.total,
      always: acc.always + f.counts.always,
      deferred: acc.deferred + f.counts.deferred,
      off: acc.off + f.counts.off,
    }),
    { total: 0, always: 0, deferred: 0, off: 0 },
  );
  return { ...summary, families, counts };
}

function SettingControl({
  value,
  label,
  onChange,
}: {
  value: BotToolSetting | null;
  label: string;
  onChange: (next: BotToolSetting) => void;
}) {
  return (
    <div className="bot-tools-segment" role="radiogroup" aria-label={label}>
      {CHOICES.map((choice) => {
        const active = value === choice.value;
        return (
          <button
            key={choice.value}
            type="button"
            role="radio"
            aria-checked={active}
            className={(active ? "active" : "") + (choice.value === "off" ? " off" : "")}
            onClick={() => {
              if (!active) onChange(choice.value);
            }}
          >
            {choice.label}
          </button>
        );
      })}
    </div>
  );
}

/** Per-bot Tools settings: grouped family list with counts/chevrons, drilling into per-tool Always / On demand / Off controls. */
export default function BotTools({ bot, supported = true }: { bot: Bot; supported?: boolean }) {
  const [summary, setSummary] = useState<BotToolsSummary | null>(null);
  const [selectedFamily, setSelectedFamily] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setSelectedFamily(null);
    if (!supported) {
      setLoading(false);
      setSummary(null);
      return;
    }
    let live = true;
    setLoading(true);
    setError("");
    void api
      .botTools(bot.id)
      .then((data) => {
        if (!live) return;
        setSummary(data);
        setLoading(false);
      })
      .catch((e) => {
        if (!live) return;
        setError(errorText(e));
        setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [bot.id, supported]);

  const update = (scope: "family" | "tool", target: string, setting: BotToolSetting) => {
    if (!summary) return;
    const previous = summary;
    setError("");
    setSummary(applyOptimistic(summary, scope, target, setting));
    void api
      .setBotToolPolicy(bot.id, target, setting, { scope })
      .then((fresh) => {
        setSummary(fresh);
      })
      .catch((e) => {
        setSummary(previous);
        setError(errorText(e));
      });
  };

  if (!supported) {
    return (
      <p className="set-status" role="status">
        Update the app on this computer to manage per-bot tool policy.
      </p>
    );
  }

  if (loading && !summary) {
    return <LoadingGrid label="Loading tools" caption="Loading tools…" />;
  }

  const activeFamily = selectedFamily
    ? summary?.families.find((f) => f.id === selectedFamily) ?? null
    : null;

  if (activeFamily) {
    const familyUniform: BotToolSetting | null =
      activeFamily.counts.total === 0
        ? activeFamily.setting
        : activeFamily.counts.always === activeFamily.counts.total
          ? "always"
          : activeFamily.counts.deferred === activeFamily.counts.total
            ? "deferred"
            : activeFamily.counts.off === activeFamily.counts.total
              ? "off"
              : activeFamily.setting;

    return (
      <>
        {error && (
          <div className="bot-tools-error" role="alert">
            {error}
          </div>
        )}
        <div className="bot-tools-back-bar">
          <button
            type="button"
            className="bot-tools-back"
            onClick={() => setSelectedFamily(null)}
          >
            <ChevronLeft size={15} aria-hidden="true" />
            Tools
          </button>
          <span className="bot-tools-header-count">
            {activeFamily.counts.total === 0
              ? "Family policy"
              : `${activeFamily.counts.total} ${activeFamily.counts.total === 1 ? "tool" : "tools"}`}
          </span>
        </div>

        <Group
          title={activeFamily.label}
          footer="Always loads it every turn. On demand loads it when needed. Off hides it from this bot."
        >
          {activeFamily.tools.length !== 1 && (
            <div className="set-row">
              <div className="set-label">
                <span className="set-name">Family default</span>
                <small>
                  {activeFamily.id === "teamwork" && activeFamily.tools.some(tool => tool.name === "active_work")
                    ? "Turn on active_work and work_interject individually. Off blocks both."
                    : activeFamily.autoEnabledByLink
                    ? "Set to On demand when you connected Link. Changing it here applies to this bot only."
                    : `Applies to every tool in ${activeFamily.label} without a custom override.`}
                </small>
              </div>
              <div className="set-control">
                <SettingControl
                  value={familyUniform}
                  label={`${activeFamily.label} family setting`}
                  onChange={(setting) => update("family", activeFamily.id, setting)}
                />
              </div>
            </div>
          )}
          {activeFamily.tools.map((tool) => (
            <div className="set-row" key={tool.name}>
              <div className="set-label">
                <span className="bot-tools-name">{tool.name}</span>
                {tool.shortDescription && <small>{tool.shortDescription}</small>}
              </div>
              <div className="set-control">
                <SettingControl
                  value={tool.setting}
                  label={`Policy for ${tool.name}`}
                  onChange={(setting) => update("tool", tool.name, setting)}
                />
              </div>
            </div>
          ))}
        </Group>
      </>
    );
  }

  const families = summary?.families ?? [];
  return (
    <>
      {error && (
        <div className="bot-tools-error" role="alert">
          {error}
        </div>
      )}
      <Group
        title="Tools"
        footer={`Choose which tool families ${bot.name} loads on every turn, loads on demand, or leaves off.`}
      >
        {!families.length ? (
          <div className="set-row">
            <small>No tools found in the catalog.</small>
          </div>
        ) : (
          families.map((family) => (
            <button
              key={family.id}
              type="button"
              className="set-row bot-tools-family-row"
              onClick={() => setSelectedFamily(family.id)}
            >
              <div className="set-label">
                <span className="set-name">{family.label}</span>
                <small>{familySubtitle(family)}</small>
              </div>
              <div className="bot-tools-family-meta">
                <span>{family.counts.total}</span>
                <ChevronRight size={16} aria-hidden="true" />
              </div>
            </button>
          ))
        )}
      </Group>
    </>
  );
}
