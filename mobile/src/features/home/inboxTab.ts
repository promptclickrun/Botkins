import { createContext } from "react";

// The navigator receives presses even while React has suspended the hidden Inbox.
// A pushed Inbox outside the tab navigator never receives a reset.
export const InboxTabPress = createContext(0);
