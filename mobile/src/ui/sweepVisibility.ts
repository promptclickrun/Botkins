import { createContext } from "react";
import { createStore, type StoreApi } from "zustand/vanilla";

// Live text shares Ripple's viewport signal. Only the moving rows subscribe on scroll.
export const still = createStore<boolean>(() => false);
export const SweepVisibility = createContext<StoreApi<boolean>>(still);
