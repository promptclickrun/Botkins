// The mark of each model provider, for pickers, Settings and anywhere a model is named.
// A provider without a mark of its own gets its initial in a tile, so a provider added to
// desktop/providers shows up before anyone draws it an icon.
//
// The OpenAI, Claude and OpenCode marks are drawn as in T3 Code (MIT licence); each is its owner's
// trademark and is used here only to say whose models these are.
import type { CSSProperties } from "react";
import { MARKS } from "./shared/providerMarks";

// Other names a provider goes by, as the phone app maps them.
const ALIASES: Record<string, string> = { claudeAgent: "claude", anthropic: "claude", openai: "codex", chatgpt: "codex", github: "copilot" };
/** The id a provider's mark is kept under, or "" for none. */
const markId = (provider?: string) => (provider ? (ALIASES[provider] ?? provider) : "");
// Antigravity's mark is a picture (the phone app's own file).
const PICTURES: Record<string, string> = { antigravity: "./providers/antigravity.png" };

/** True when the provider has a mark of its own (not the initial tile). */
export const hasProviderMark = (provider?: string) => markId(provider) in MARKS || markId(provider) in PICTURES;

/**
 * A provider's mark at `size` pixels. `provider` is the registry id ("copilot", "codex", "claude",
 * "opencode"); `name` is what people call it, for the initial tile and for screen readers when
 * `label` is set.
 */
export default function ProviderIcon({
  provider,
  name,
  size = 16,
  label = false,
  className,
  style,
}: {
  provider?: string;
  name?: string;
  size?: number;
  /** Announce the provider's name. Leave off when the name is written beside the icon. */
  label?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  const id = markId(provider);
  const mark = MARKS[id];
  const a11y = label && name ? ({ role: "img", "aria-label": name } as const) : ({ "aria-hidden": true } as const);
  if (PICTURES[id])
    return (
      <img
        {...(label && name ? { alt: name } : { alt: "", "aria-hidden": true })}
        className={"provider-icon" + (className ? " " + className : "")}
        data-provider={id}
        src={PICTURES[id]}
        width={size}
        height={size}
        style={{ objectFit: "contain", ...style }}
      />
    );
  if (!mark) {
    const initial = (name ?? provider ?? "?").trim().charAt(0).toUpperCase() || "?";
    return (
      <span
        {...a11y}
        className={"provider-icon initial" + (className ? " " + className : "")}
        style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.6)), ...style }}
      >
        {initial}
      </span>
    );
  }
  return (
    <svg
      {...a11y}
      className={"provider-icon" + (className ? " " + className : "")}
      data-provider={id}
      width={size}
      height={size}
      viewBox={mark.viewBox}
      preserveAspectRatio="xMidYMid meet"
      fill={mark.fill ?? "currentColor"}
      style={style}
    >
      {mark.paths.map((p, i) => (
        <path key={i} d={p.d} {...(p.fill && { fill: p.fill })} {...(p.evenOdd && { fillRule: "evenodd", clipRule: "evenodd" })} />
      ))}
    </svg>
  );
}
