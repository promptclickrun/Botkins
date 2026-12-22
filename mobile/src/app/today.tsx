import { OldLink } from "@/features/bots/OldLink";

export default function Today() {
  return <OldLink title="Today" link={{ kind: "today" }} />;
}
