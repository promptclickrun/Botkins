// "Go to request" from the island's card (Island.tsx): the request a person asked to see. The docked
// card for it (RequestPanel.tsx) unfolds and takes the screen reader's focus, then clears the ask.
import { create } from "zustand";

export const useRequestFocus = create<{ id?: string; seq: number }>(() => ({ seq: 0 }));
export const focusRequest = (id: string) => useRequestFocus.setState((state) => ({ id, seq: state.seq + 1 }));
