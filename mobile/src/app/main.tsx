// The row of bots over a chat, opened from the list of bots when the list is the first tab
// (Settings › Appearance › Main chat). A page to come back from: its top-left button goes back.
import BotHome from "@/features/home/BotHome";
import { PageRoot } from "@/ui";

export default function MainPage() {
  return <PageRoot headerless><BotHome page /></PageRoot>;
}
