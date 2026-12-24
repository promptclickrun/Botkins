import { Activity, ChartColumn, Hash, Images, Layers, LibraryBig, ListChecks, ListTodo, type LucideIcon, MessagesSquare, Store, Workflow } from "lucide-react-native";
import type { PlaceId } from "./places";

export const PLACE_ICONS: Record<PlaceId, LucideIcon> = {
  chats: MessagesSquare,
  spaces: Layers,
  market: Store,
  projects: Hash,
  tasks: ListChecks,
  routines: Workflow,
  activity: Activity,
  files: Images,
  wiki: LibraryBig,
  usage: ChartColumn,
  todos: ListTodo,
};
