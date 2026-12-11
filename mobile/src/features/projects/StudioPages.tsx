import { ChevronLeft, ChevronRight } from "lucide-react-native";
import { type ReactNode, useState } from "react";
import { View } from "react-native";
import { IconButton, space, T } from "@/ui";

/** Replace the current page instead of mounting another batch of rows inside Page's ScrollView. */
export function StudioPages<Item>({ items, size, children }: { items: Item[]; size: number; children: (page: Item[]) => ReactNode }) {
  const [page, setPage] = useState(0);
  const count = Math.ceil(items.length / size);
  const current = Math.max(0, Math.min(page, count - 1));
  const start = current * size;
  return (
    <View style={{ gap: space.xs }}>
      {count > 1 && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <T variant="footnote" color="muted" style={{ flex: 1, fontVariant: ["tabular-nums"] }} accessibilityLiveRegion="polite">
            {`${start + 1}–${Math.min(start + size, items.length)} of ${items.length}`}
          </T>
          <IconButton icon={ChevronLeft} label="Previous page" size={44} disabled={!current} onPress={() => setPage(current - 1)} />
          <IconButton icon={ChevronRight} label="Next page" size={44} disabled={current + 1 >= count} onPress={() => setPage(current + 1)} />
        </View>
      )}
      {children(items.slice(start, start + size))}
    </View>
  );
}
