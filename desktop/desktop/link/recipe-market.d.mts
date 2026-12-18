import type { A2uiSurface } from "./a2ui.d.mts";

export const RECIPE_MARKET: string;
export const RECIPE_MARKET_CAP: "a2ui-recipes-market-v1";
export const RECIPE_MARKET_CATALOG_PATH: "/v1/recipes/catalog.json";
export const RECIPE_MARKET_KEY_ID: string;
export const RECIPE_MARKET_PUBLIC_KEY: string;
export const RECIPE_MARKET_METHODS: readonly [
  "market.recipeList",
  "market.recipePreview",
  "market.recipeInstall",
  "market.recipeUninstall",
];

export const A2UI_RECIPE_FORMAT: "botkins.a2ui-recipe";
export const A2UI_RECIPE_SCHEMA_VERSION: 1;
export const A2UI_RECIPE_PROTOCOL_VERSION: "1.0";
export const CURRENT_A2UI_CATALOG_VERSION: number;

export const A2UI_RECIPE_LIMITS: Readonly<{
  maxRecipeBytes: number;
  maxExpandedSurfaceBytes: number;
  maxDataModelBytes: number;
  maxComponents: number;
  maxDataDepth: number;
  maxTags: number;
  maxTitleLength: number;
  maxDescriptionLength: number;
  maxCatalogBytes: number;
}>;

export interface RecipeAssetDescriptor {
  url: string;
  sha256: string;
  bytes: number;
  contentType: string;
}

export interface RecipeCatalogEntry {
  id: string;
  publisher: string;
  slug: string;
  version: string;
  title: string;
  description: string;
  author: { id: string; name: string };
  license: string;
  tags: string[];
  minCatalogVersion: number;
  publishedAt: string;
  revoked: boolean;
  asset: RecipeAssetDescriptor;
}

export interface MarketplaceRecipeEnvelope {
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
  components: Array<Record<string, unknown>>;
}

export interface RecipeCompatibility {
  compatible: boolean;
  requiredVersion: number;
  hostCatalogVersion: number;
  clientCatalogVersion: number;
  hostSupported: boolean;
  clientSupported: boolean;
  reason: string;
}

export interface RecipeValidationError {
  path: string;
  message: string;
}

export interface RecipePublishReviewBundle {
  id: string;
  version: string;
  title: string;
  description: string;
  author: { id: string; name: string };
  tags: string[];
  minCatalogVersion: number;
  license: string;
  destination: string;
  targetPath: string;
  sha256: string;
  bytes: number;
  publicJson: string;
  componentText: string[];
  sampleData: Record<string, unknown>;
}

export function canonicalRecipeJson(value: unknown): string;
export function canonicalCatalogPayload(catalog: Record<string, unknown>): string;
export function parseRecipeId(id: unknown): { publisher: string; slug: string } | null;
export function isSafePublicHttpsUrl(value: unknown): boolean;
export function parseRecipeJsonStrict(rawText: string): { ok: boolean; value?: unknown; errors: RecipeValidationError[] };
export function validateRecipeDataSchema(schema: unknown, basePath?: string): { valid: boolean; errors: RecipeValidationError[] };
export function validateRecipeData(dataSchema: unknown, data: unknown, opts?: { basePath?: string }): { valid: boolean; errors: RecipeValidationError[] };
export function checkRecipeCompatibility(
  minCatalogVersion: number,
  opts?: { hostCatalogVersion?: number; clientCatalogVersion?: number },
): RecipeCompatibility;
export function validateMarketplaceRecipe(
  rawInput: unknown,
  opts?: { currentCatalogVersion?: number; stored?: boolean },
): { valid: boolean; errors: RecipeValidationError[]; recipe?: MarketplaceRecipeEnvelope; compatible?: boolean };
export function expandRecipeToPreviewSurface(
  recipe: MarketplaceRecipeEnvelope,
  opts?: { surfaceId?: string; hostCatalogVersion?: number; clientCatalogVersion?: number; stored?: boolean },
): {
  surface: A2uiSurface | null;
  updateRequired: boolean;
  compatibility: RecipeCompatibility;
  fallbackText: string;
};
export function validateRecipeAssetDescriptor(asset: unknown, slug: string): RecipeAssetDescriptor;
export function validateCatalogRecipeEntry(raw: unknown): RecipeCatalogEntry;
export function fetchSignedRecipeCatalog(opts: {
  fetchImpl?: typeof fetch;
  verifySignature: (payloadBytes: Uint8Array, signature: string, publicKey: string) => boolean | Promise<boolean>;
  origin?: string;
  publicKey?: string;
  maxCatalogBytes?: number;
}): Promise<{
  schemaVersion: 1;
  origin: string;
  keyId: string;
  revision: string;
  publishedAt: string;
  recipes: RecipeCatalogEntry[];
}>;
export function fetchVerifiedRecipeAsset(
  entry: RecipeCatalogEntry,
  opts: {
    fetchImpl?: typeof fetch;
    sha256: (data: Uint8Array) => string | Promise<string>;
    origin?: string;
    validateRecipeFn?: typeof validateMarketplaceRecipe;
    currentCatalogVersion?: number;
  },
): Promise<{
  entry: RecipeCatalogEntry;
  recipe: MarketplaceRecipeEnvelope;
  rawBytes: Uint8Array;
  rawText: string;
  sha256: string;
  bytes: number;
  compatible: boolean;
}>;
export function buildRecipePublishReviewBundle(
  recipeInput: unknown,
  opts: {
    sha256: (data: Uint8Array) => string | Promise<string>;
    license?: string;
    destination?: string;
    currentCatalogVersion?: number;
  },
): Promise<RecipePublishReviewBundle>;
