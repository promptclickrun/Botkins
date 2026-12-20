// A destination opened as a stack page keeps the same compact header and safe edges as its tab.
// It owns Back and has no bottom tab bar.
import { createContext, type ReactNode, use } from "react";

const PageRootContext = createContext(false);
export const usePageRoot = () => use(PageRootContext);

export function PageRoot({ children }: { children: ReactNode }) {
  return <PageRootContext value>{children}</PageRootContext>;
}
