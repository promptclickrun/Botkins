export const A2UI_RECIPE_FORMAT: "botkins.a2ui-recipe";
export const A2UI_RECIPE_SCHEMA_VERSION: 1;
export const A2UI_RECIPE_PROTOCOL_VERSION: "1.0";

export const A2UI_RECIPE_LIMITS: {
  readonly maxRecipeBytes: number;
  readonly maxExpandedSurfaceBytes: number;
  readonly maxDataModelBytes: number;
  readonly maxComponents: number;
  readonly maxDataDepth: number;
  readonly maxTags: number;
  readonly maxTitleLength: number;
  readonly maxDescriptionLength: number;
  readonly maxAuthorIdLength: number;
  readonly maxAuthorNameLength: number;
};

export interface A2uiRecipeValidationError {
  path: string;
  message: string;
}

export interface A2uiRecipeEnvelope {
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
  dataSchema: Record<string, any>;
  sampleData: Record<string, any>;
  components: Array<Record<string, any>>;
  studio?: A2uiRecipeStudio;
}

export interface A2uiRecipeStudio {
  states?: Array<{ id: string; label: string; patch: Record<string, Record<string, string | number>> }>;
  transitions?: Array<{ source: string; event: string; to: string }>;
  conditions?: Array<{ component: string; path: string; op: "equals" | "present" | "truthy"; value?: string | number | boolean | null }>;
}

export function recipeStudioTransition(recipe: A2uiRecipeEnvelope, source: string, event: string): string | null;
export function resolveRecipeStudio(
  recipe: string | Record<string, any>, data: Record<string, any>, stateId?: string | null, options?: { stored?: boolean },
): Array<Record<string, any>>;

export function canonicalRecipeJson(envelope: Record<string, any>): string;
export function parseRecipeId(id: unknown): { publisher: string; slug: string; id: string } | null;
export function isBuiltinRecipeId(id: unknown): boolean;
export function isLocalRecipeId(id: unknown): boolean;
export function parseRecipeJsonStrict(text: string): { ok: boolean; value: any; errors: A2uiRecipeValidationError[] };
export function isSafePublicHttpsUrl(raw: unknown): boolean;
export function validateRecipeDataSchema(schema: unknown, basePath?: string): { valid: boolean; errors: A2uiRecipeValidationError[] };
export function validateRecipeData(
  dataSchema: Record<string, any>,
  data: unknown,
  opts?: { basePath?: string },
): { valid: boolean; errors: A2uiRecipeValidationError[] };
export function validateRecipePostResolution(
  components: Array<Record<string, any>>,
  dataModel: Record<string, any>,
  opts?: { baseDataPath?: string },
): { valid: boolean; errors: A2uiRecipeValidationError[] };
export function validateRecipe(
  input: string | Record<string, any>,
  opts?: { allowedPublishers?: string[]; stored?: boolean },
): { valid: boolean; errors: A2uiRecipeValidationError[]; recipe: A2uiRecipeEnvelope | null };
export function validateRecipeLiveData(
  recipe: A2uiRecipeEnvelope,
  dataModel: unknown,
): { valid: boolean; errors: A2uiRecipeValidationError[] };
export function formatRecipeErrors(errors: readonly A2uiRecipeValidationError[]): string;
export function expandRecipeToA2uiMessages(
  recipeInput: string | Record<string, any>,
  dataModel: Record<string, any>,
  opts: { surfaceId: string; catalogVersion?: number; sendDataModel?: boolean; stateId?: string | null; stored?: boolean },
): {
  surfaceId: string;
  recipeId: string;
  version: string;
  messages: Array<Record<string, any>>;
};
