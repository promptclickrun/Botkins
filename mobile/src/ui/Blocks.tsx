import { lazy, Suspense } from "react";
import { View } from "react-native";
import type { PanelBlock } from "@/link/types";
import { panelSurface } from "../../../desktop/src/shared/legacyCard";
import { type FrameState, HtmlFrame } from "./HtmlFrame";
import { Markdown } from "./Markdown";
import { space } from "./theme";

// The catalog uses the UI barrel. Load it after the barrel has initialized.
const Surface = lazy(async () => ({ default: (await import("../features/chat/A2uiSurface")).A2uiSurface }));

export function Blocks({ blocks, title, onAnswer, state, fill, top, bottom }: {
  blocks: PanelBlock[];
  title?: string;
  onAnswer?: (text: string) => void;
  state?: FrameState;
  fill?: boolean;
  top?: number;
  bottom?: number;
}) {
  return (
    <View style={[{ gap: space.lg }, fill && { flex: 1 }]}>
      {blocks.map((block, index) => {
        if (block.type === "html") return <HtmlFrame key={block.frame} frame={block.frame} height={block.height} title={title} onAnswer={onAnswer} state={state} fill={fill} inset={!fill} top={top} bottom={bottom} />;
        if (block.type === "markdown") return <Markdown key={index} text={block.text} size="small" />;
        return <Suspense key={index} fallback={null}><Surface rich chatId="" surface={panelSurface(block)} /></Suspense>;
      })}
    </View>
  );
}
