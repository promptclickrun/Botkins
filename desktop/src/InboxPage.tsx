import { type ComponentProps, useRef, useState } from "react";
import Inbox from "./Inbox";
import { InboxDaybreak } from "./InboxDaybreak";
import { InboxTodos } from "./InboxTodos";

export { inboxCount } from "./inboxQueue";

export default function InboxPage(props: ComponentProps<typeof Inbox>) {
  const [newItem, create] = useState(0);
  // Filtering temporarily removes the list, not the user's last action.
  const consumed = useRef(0);
  return <Inbox {...props}
    renderHeader={(actions, summary) => <InboxDaybreak state={props.state} navigation={props.navigation}
      summary={summary} composer={props.composer}>{actions}</InboxDaybreak>}
    todos={<InboxTodos state={props.state} newItem={newItem} consumed={consumed} />}
    newTodo={() => create(n => n + 1)}
  />;
}
