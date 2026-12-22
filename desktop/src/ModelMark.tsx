// The mark of a model's maker: Claude's for Claude, whoever's plan pays for it. A maker without a mark of its
// own gets one generic mark that says its name, so Gemini through Copilot never wears GitHub's.
import { Sparkle } from "lucide-react";
import ProviderIcon from "./ProviderIcon";
import { modelMaker } from "./shared/face";

export function ModelMark({ model, name, provider, size = 16, label = false }: {
  /** The model's id, and its catalog name when known: either can name the maker. */
  model?: string;
  name?: string;
  provider?: string;
  size?: number;
  /** Say the maker. Leave off when the model's name is written beside the mark. */
  label?: boolean;
}) {
  const maker = modelMaker(model, provider) ?? modelMaker(name);
  if (maker?.mark) return <ProviderIcon provider={maker.mark} name={maker.name} size={size} label={label} />;
  return (
    <span className="model-mark-generic" data-maker={maker?.name ?? ""} {...(label ? { role: "img", "aria-label": maker?.name ?? "Other model maker" } : { "aria-hidden": true })}>
      <Sparkle size={size} fill="currentColor" strokeWidth={1.5} aria-hidden="true" />
    </span>
  );
}
