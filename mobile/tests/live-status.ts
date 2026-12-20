// Use the real status control in parent, worker and motion tests.
import { phoneModule } from "./render-phone";

export const liveStatus = phoneModule("../src/features/chat/LiveStatus", {
  "react-native": { View: "View" },
  "lucide-react-native": { Globe: "Globe", Images: "Images", MapPin: "MapPin" },
  "@/features/market/art": { BrandIcon: "BrandIcon" },
  "@/ui/Shimmer": { Shimmer: "Shimmer" },
  "@/ui": { T: "T", Tap: "Tap", useTheme: () => ({ colors: {} }) },
  "./bits": { workWidth: {} },
});
