import { useRef, useState } from "react";
import Brief from "./Brief";
import { InboxDaybreak, useCoastViewport } from "./InboxDaybreak";
import { InboxTodos } from "./InboxTodos";

// Both the optional start tab and the standalone Inbox route use the same page.
export default function InboxPage() {
  const viewport = useCoastViewport();
  const [newItem, create] = useState(0);
  const consumed = useRef(0);
  return <Brief
    renderHeader={actions => <InboxDaybreak viewport={viewport}>{actions}</InboxDaybreak>}
    onViewportChange={viewport.measure}
    todos={<InboxTodos newItem={newItem} consumed={consumed} />}
    onNewTodo={() => create(n => n + 1)}
  />;
}
