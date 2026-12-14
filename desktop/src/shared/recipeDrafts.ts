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

export type RecipeButton = { source: string; event: string };
export type RecipeWorkflowRequest = { token: string; name: string; id: string };

export function recipeWorkflowPrompt({ name, id }: RecipeWorkflowRequest) {
  return `Run the workflow “${name}” now?\n\nWorkflow ID: ${id}\nThis run uses no card data.`;
}

export type MarketRecipeDraftPreview = {
  reviewToken: string;
  envelope: A2uiRecipeEnvelope;
  sha256: string;
  existingSha256?: string;
  existingPreferences?: { usage: string | null; botIds: string[] };
  workflowChoices?: { events: RecipeButton[]; workflows: { id: string; name: string }[] };
};
export type MarketRecipeDraftInstallOptions = {
  usage?: string | null; botIds?: string[]; ifMatch?: string;
  workflow?: RecipeButton & { workflowId: string };
};
export type MarketRecipeDraftInstallResult = { id: string; sha256: string };
