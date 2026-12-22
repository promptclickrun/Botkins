// The mark of a model's maker: Claude's for Claude, whoever's plan pays for it. A maker without a mark of its
// own gets one generic mark that says its name, so Gemini through Copilot never wears GitHub's.
import { Sparkle } from "lucide-react-native";
import { View } from "react-native";
import { ProviderIcon, useTheme } from "@/ui";
import { modelMaker } from "../../../../desktop/src/shared/face";

export function ModelMark({ model, name, provider, size = 18, color, label = false }: {
  /** The model's id, and its catalog name when known: either can name the maker. */
  model?: string;
  name?: string;
  provider?: string;
  size?: number;
  color?: string;
  /** Say the maker. Leave off when the model's name is written beside the mark. */
  label?: boolean;
}) {
  const { colors } = useTheme();
  const maker = modelMaker(model, provider) ?? modelMaker(name);
  if (maker?.mark) return <ProviderIcon provider={maker.mark} name={maker.name} size={size} />;
  const ink = color ?? colors.ink;
  return (
    <View accessible={label} accessibilityRole={label ? "image" : undefined} accessibilityLabel={label ? maker?.name ?? "Other model maker" : undefined}>
      <Sparkle size={size} color={ink} fill={ink} strokeWidth={1.5} />
    </View>
  );
}
