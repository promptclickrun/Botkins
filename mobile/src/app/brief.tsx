import { type Href, Redirect } from "expo-router";
import { FACE_HOME } from "@/features/face/navigation";

// Before Face, the Inbox. What needs the person is on the bot that asked, and Home shows which.
export default function Brief() {
  return <Redirect href={FACE_HOME as Href} />;
}
