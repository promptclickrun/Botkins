import { Activity, ChartColumn, Clock, FolderClosed, Images, Layers, LibraryBig, ListChecks, ListTodo, type LucideIcon, MessagesSquare, Store, Zap } from "lucide-react-native";
import type { PlaceId } from "./places";

export const PLACE_ICONS: Record<PlaceId, LucideIcon> = {
  chats: MessagesSquare,
  work: Zap,
  spaces: Layers,
  market: Store,
  projects: FolderClosed,
  tasks: ListChecks,
  routines: Clock,
  activity: Activity,
  files: Images,
  wiki: LibraryBig,
  usage: ChartColumn,
  todos: ListTodo,
};
