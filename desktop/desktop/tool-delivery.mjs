import { AsyncLocalStorage } from "node:async_hooks";

// A handler returning does not mean its caller received the response. A closed bridge socket
// leaves the result in the workspace so the chat can pick it up after the parent ends.
const replies = new AsyncLocalStorage();
export const withToolResponse = (response, run) => replies.run(response, run);
export function onToolResponse(delivered) {
  const response = replies.getStore();
  if (!response) return delivered();
  if (!response.destroyed) response.once("finish", delivered);
}
