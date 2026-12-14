/** Portable recipe data only. The host keeps the owner's scope and usage guidance separately. */
export type A2uiRecipeEnvelope = {
  format: "botkins.a2ui-recipe";
  schemaVersion: 1;
  protocolVersion: "1.0";
  id: string;
  version: string;
  author: { id: string; name: string };
  title: string;
  description: string;
  tags: string[];
  minCatalogVersion: number;
  dataSchema: Record<string, unknown>;
  sampleData: Record<string, unknown>;
  components: Record<string, unknown>[];
  studio?: {
    states: { id: string; label: string; patch: Record<string, Record<string, unknown>> }[];
    transitions: { source: string; event: string; to: string }[];
    conditions: { component: string; path: string; op: "equals" | "present" | "truthy"; value?: string | boolean | number | null }[];
  };
};

export type MarketRecipeDraftPreview = {
  reviewToken: string;
  envelope: A2uiRecipeEnvelope;
  sha256: string;
  existingSha256?: string;
};
export type MarketRecipeDraftInstallOptions = { usage?: string | null; botIds?: string[]; ifMatch?: string };
export type MarketRecipeDraftInstallResult = { id: string; sha256: string };
