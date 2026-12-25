export const A2UI_VERSION: "1.0";
export const A2UI_BOTKINS_CATALOG_VERSION: number;
export const A2UI_BASIC_CATALOG_ID: string;
export const A2UI_BOTKINS_CATALOG_ID: string;
export const A2UI_SUPPORTED_CATALOG_IDS: readonly string[];

export const A2UI_LIMITS: {
  maxMessagesPerCall: number;
  maxSurfacesPerMessage: number;
  maxSurfacesPerTurn: number;
  maxComponents: number;
  maxComponentIdLength: number;
  maxSurfaceIdLength: number;
  maxPayloadBytes: number;
  maxDataModelBytes: number;
  maxDataModelDepth: number;
  maxStringLength: number;
  maxArrayLength: number;
  maxActionContextBytes: number;
  maxActedRecords: number;
  maxFunctionCallsPerSurface: number;
  maxInlineCatalogs: number;
  maxInlineCatalogBytes: number;
  defaultFunctionTimeoutMs: number;
  maxFunctionTimeoutMs: number;
};

export const A2UI_BASIC_COMPONENTS: Set<string>;
export const A2UI_BOTKINS_COMPONENTS: Set<string>;
export const A2UI_TEXT_VARIANTS: Set<string>;
export const A2UI_HERO_VARIANTS: Set<string>;
export const A2UI_HERO_TONES: Set<string>;
export const A2UI_BANNER_TONES: Set<string>;
export const A2UI_BANNER_SEGMENT_TONES: Set<string>;
export const A2UI_COLLAPSIBLE_VARIANTS: Set<string>;
export function isCardDeckStepResolved(status: unknown): boolean;
export function findNextPendingCardDeckIndex(statuses: readonly unknown[], fromIndex?: number): number;
export const A2UI_BASIC_ICONS: Set<string>;
export const A2UI_BASIC_FUNCTIONS: Set<string>;
export const A2UI_BOTKINS_FUNCTIONS: Set<string>;
export const A2UI_BASIC_FUNCTION_DEFS: Record<string, { returnType: string; allowedCallers: string; requiresUserActivation: boolean; sideEffecting?: boolean }>;
export const A2UI_BOTKINS_FUNCTION_DEFS: Record<string, { returnType: string; allowedCallers: string; requiresUserActivation: boolean; sideEffecting?: boolean }>;

export interface A2uiSurfaceState {
  surfaceId: string;
  version: "1.0";
  catalogId?: string;
  sendDataModel?: boolean;
  components: Array<Record<string, any>>;
  dataModel: Record<string, any>;
  inlineCatalogs?: Array<Record<string, any>>;
  allowMembers?: boolean;
  metadata?: Record<string, any>;
  recipe?: { recipeId: string; version: string; sha256: string };
  ownerBotId?: string;
  workflow?: { workflowId: string; workflowName?: string; runId?: string; onAction?: "bot" | "resume" | "trigger"; targetWorkflowId?: string };
  dispatch?: { prompt?: string; botId?: string; botName?: string; label?: string; chatTitle?: string };
  state?: "open" | "dispatched" | "dismissed";
  /** With "dismissed": closing the card said no to what it asked. */
  declined?: boolean;
  dispatchedChatId?: string;
  dispatchedBotId?: string;
  dispatchedBotName?: string;
  acted?: Record<string, any>;
  pendingRendererCalls?: Array<{ surfaceId?: string; functionCallId: string; callFunction: Record<string, any>; createdAt?: number }>;
  functionResults?: Record<string, { functionCallId: string; value?: any; error?: { code: string; message: string }; status?: string; updatedAt?: number }>;
  deleted?: boolean;
  createdAt?: number;
  updatedAt?: number;
}

export function getA2uiRendererCapabilities(extraCatalogIds?: string[], inlineCatalogs?: Array<Record<string, any>>): {
  "1.0": { supportedCatalogIds: string[]; catalogVersion: number; inlineCatalogs?: Array<Record<string, any>> };
};

export function parseSpaceDeepLink(raw: unknown): { space: string; panel?: string } | null;
export function resolveAccessibleSpace<T extends { id: string; name?: string; builtin?: string; mine?: boolean; can?: string | null }>(
  spaces: readonly T[] | null | undefined,
  reference: unknown,
): T | null;
export function isSafeA2uiUrl(raw: unknown, opts?: { allowDataImage?: boolean; allowDeepLink?: boolean }): boolean;
export function isSafeA2uiMediaUrl(raw: unknown): boolean;
export type A2uiUrlContext = "media" | "navigation" | "embed";
export type A2uiUrlPolicy = { sanitize: (url: string, context: A2uiUrlContext) => string | null | undefined };
export type A2uiUrlIssue = { surfaceId?: string; code: "URL_BLOCKED"; severity: "warning" | "error"; context: A2uiUrlContext; message: string };
export type A2uiUrlOptions = { urlPolicy?: A2uiUrlPolicy; onUrlBlocked?: (issue: A2uiUrlIssue) => void };
export function createA2uiUrlPolicy(options?: Partial<Record<A2uiUrlContext, readonly string[]>> & {
  rewrite?: Partial<Record<A2uiUrlContext, (url: string) => string | null | undefined>>;
}): A2uiUrlPolicy;
export function applyA2uiUrlPolicy(raw: unknown, context: A2uiUrlContext, options?: {
  policy?: A2uiUrlPolicy; allowDataImage?: boolean; allowDeepLink?: boolean;
}): string | undefined;
export function redactA2uiUrl(raw: unknown): string;
export function recipeUrlPolicy(policy?: A2uiUrlPolicy): A2uiUrlPolicy;
export function checkA2uiOpenUrl(raw: unknown, options?: A2uiUrlOptions & { surfaceId?: string; allowDeepLink?: boolean }):
  { url: string; error?: never } | { error: { code: "INVALID_ARGS" | "EXECUTION_ERROR"; message: string }; url?: never };
export function createA2uiSurfaceUrls(options: A2uiUrlOptions & { surfaceId: string }): {
  media(comp: Record<string, unknown>, field: "url" | "posterUrl", model: unknown, ctx: Record<string, unknown>): string | undefined;
  properties(comp: Record<string, unknown>, catalog: Record<string, unknown>, model: unknown, ctx: Record<string, unknown>): Record<string, unknown>;
  navigation(raw: unknown, allowDeepLink?: boolean): ReturnType<typeof checkA2uiOpenUrl>;
  flush(previous?: Map<string, A2uiUrlIssue>): Map<string, A2uiUrlIssue>;
};
export function sanitizeJsonValue(value: unknown, depth?: number): any;
export function validateCatalogDefinition(raw: unknown): Record<string, any>;
export function buildCatalogRegistry(extraCatalogs?: Array<Record<string, any>>): Map<string, any>;
export function lookupCatalogFunction(
  functionName: string,
  catalogId?: string,
  opts?: { surfaceCatalogId?: string; inlineCatalogs?: Array<Record<string, any>>; extraCatalogs?: Array<Record<string, any>> },
): { catalogId: string; name: string; def: { returnType: string; allowedCallers: string; requiresUserActivation: boolean; sideEffecting?: boolean } } | null;
export function validateFunctionReturnValue(value: unknown, fnDef: any): { valid: boolean; message?: string };
export function validateComponentIds(comp: Record<string, any>, index: number, options?: Record<string, any>): void;
export function validateA2uiComponent(raw: unknown, index: number, options?: Record<string, any>): Record<string, any>;
export function validateA2uiMessage(raw: unknown, options?: Record<string, any>): Record<string, any>;
export function validateA2uiMessages(messages: unknown, options?: Record<string, any>): Array<Record<string, any>>;
export function buildRendererActionEnvelope(args: {
  name: string;
  surfaceId: string;
  sourceComponentId: string;
  timestamp?: string;
  context?: Record<string, any>;
  userMessage?: string;
  metadata?: Record<string, any>;
}): { version: "1.0"; action: Record<string, any> };
export function buildCallAgentFunctionEnvelope(args: {
  surfaceId: string;
  functionCallId: string;
  callFunction: Record<string, any>;
}): { version: "1.0"; callAgentFunction: Record<string, any> };
export function buildRendererFunctionResponseEnvelope(args: {
  functionCallId: string;
  value?: any;
  error?: { code: string; message: string };
}): { version: "1.0"; rendererFunctionResponse: Record<string, any> };
export function validateRendererToAgentMessage(raw: unknown): Record<string, any>;
export function decodePointerToken(token: string): string;
export function splitPointer(path: string): string[];
export function getDataAtPointer(dataModel: unknown, pointer: string, scopePath?: string): any;
export function setDataAtPointer(dataModel: unknown, path: string, value: unknown): Record<string, any>;
type AnswerContext = { scopePath?: string; itemIndex?: number };
type AnswerSurface = Pick<A2uiSurfaceState, "surfaceId" | "acted">;
export function a2uiAnswerField(comp: Record<string, unknown>, field: "selected" | "value" | "status" | "answers" | "activeIndex", data: unknown, ctx: AnswerContext): { path: string; value: unknown };
export function a2uiActionReceipt(surface: AnswerSurface, source: string, action: unknown, ctx: AnswerContext): Record<string, unknown> | undefined;
export function resolveDecisionStatus(surface: AnswerSurface, comp: Record<string, unknown>, data: unknown, ctx: AnswerContext): string;
export function isA2uiAcknowledgement(surface: A2uiSurfaceState, card: Record<string, unknown>, data: unknown, ctx: AnswerContext): boolean;
export function pendingA2uiDecisions(surface: A2uiSurfaceState, data?: Record<string, unknown>): Array<{
  kind: "approval" | "question" | "form" | "action";
  id: string;
  scopePath: string;
  shared: boolean;
  dispatch: boolean;
}>;
/** The words of the app's own way out of a card that waits ("Decline" or "Not now"), or null when it needs none. */
export function a2uiWayOut(surface: A2uiSurfaceState, data?: Record<string, unknown>, member?: boolean): "Decline" | "Not now" | null;
/** What a card is called on the one line that is left of it when it is closed. */
export function a2uiCardTitle(surface: A2uiSurfaceState, data?: Record<string, unknown>): string;
/** The action that the way out sends with `chat.a2uiAction` ("card-dismiss-v1"). */
export function a2uiWayOutAction(surface: Pick<A2uiSurfaceState, "surfaceId">): { version: "1.0"; surfaceId: string; sourceComponentId: string; name: "dismiss" };
export function resolveQuestionCardState(surface: AnswerSurface, comp: Record<string, unknown>, data: unknown, ctx: AnswerContext): {
  stepPath: string; answersPath: string; statusPath: string;
  activeIndex: number; status: string; hasAnswers: boolean;
  answers: Record<string, { optionId?: string; customText?: string }>;
};
export function resolveDynamicValue(value: unknown, dataModel: unknown, ctx?: Record<string, any>, depth?: number): any;
export function resolveDynamicString(value: unknown, dataModel: unknown, ctx?: Record<string, any>): string;
export function resolveDynamicNumber(value: unknown, dataModel: unknown, ctx?: Record<string, any>): number;
export function resolveDynamicBoolean(value: unknown, dataModel: unknown, ctx?: Record<string, any>): boolean;
export interface A2uiNutritionRow {
  name: string;
  amount: string;
  dailyValue: string;
  indent: number;
  bold: boolean;
}
export function resolveNutritionFacts(
  comp: unknown,
  dataModel: unknown,
  ctx?: Record<string, any>,
): {
  title: string;
  subtitle: string;
  servings: string;
  servingSize: string;
  calories: string;
  nutrients: A2uiNutritionRow[];
  vitamins: A2uiNutritionRow[];
  footnote: string;
};
export function resolveDynamicStringList(value: unknown, dataModel: unknown, ctx?: Record<string, any>): string[];
export function interpolateA2uiTemplate(template: unknown, dataModel: unknown, ctx?: Record<string, any>): string;
export function isDestructiveA2uiAction(info?: {
  action?: any;
  label?: string;
  title?: string;
  id?: string;
  tone?: string;
  confirm?: any;
}): boolean;
export function resolveActionConfirmConfig(
  info?: {
    action?: any;
    label?: string;
    title?: string;
    id?: string;
    tone?: string;
    confirm?: any;
  },
  dataModel?: unknown,
  ctx?: Record<string, any>,
): { prompt: string; confirmLabel: string; cancelLabel: string; tone: string } | null;
export function executeRendererFunctionCall(
  callMessage: unknown,
  opts?: A2uiUrlOptions & {
    surfaceId?: string;
    dataModel?: Record<string, any>;
    surfaceCatalogId?: string;
    inlineCatalogs?: Array<Record<string, any>>;
    themeMode?: "light" | "dark";
    userActivated?: boolean;
    handlers?: {
      confirmSideEffect?: (info: { name: string; catalogId: string; args: Record<string, any> }) => boolean | Promise<boolean>;
      openUrl?: (url: string) => void | Promise<void>;
      openSpace?: (target: { space: string; panel?: string }) => void | Promise<void>;
      copyToClipboard?: (text: string) => boolean | Promise<boolean>;
      custom?: (info: { name: string; catalogId: string; args: Record<string, any> }) => any | Promise<any>;
    };
  },
): Promise<{ version: "1.0"; rendererFunctionResponse: Record<string, any> }>;
export function normalizeA2uiTable(
  columnsRaw: unknown,
  rowsRaw: unknown,
): {
  columns: string[];
  rows: string[][];
  maxLens: number[];
  compactFirst: boolean;
  weights: number[];
};
export function stackA2uiTable(
  columns: string[],
  rows: string[][],
): { title: string; items: { label: string; value: string }[] }[] | null;
export function evaluateChecks(component: any, dataModel: unknown, ctx?: Record<string, any>): string[];
export function resolveActionEvent(action: any, dataModel: unknown, ctx?: Record<string, any>): {
  name: string;
  userMessage?: string;
  context: Record<string, any>;
} | null;
export function validateSurfaceTree(surface: A2uiSurfaceState, registry?: Map<string, any> | null, legacyComponentIds?: ReadonlySet<string>): { valid: boolean; errors: string[] };
export function applyA2uiMessages(
  existingSurfaces: A2uiSurfaceState[] | undefined,
  rawMessages: unknown,
  meta?: Record<string, any>,
  options?: Record<string, any>,
): {
  surfaces: Map<string, A2uiSurfaceState>;
  createdIds: string[];
  updatedIds: string[];
  deletedIds: string[];
  touchedIds: string[];
  rendererFunctionCalls: Array<Record<string, any>>;
  agentFunctionResponses: Array<Record<string, any>>;
};
export function hasUnsupportedA2uiComponent(surface: A2uiSurfaceState | null | undefined): boolean;
export function summarizeA2uiSurface(surface: A2uiSurfaceState | null | undefined, urls?: ReturnType<typeof createA2uiSurfaceUrls>): {
  lines: string[];
  actions: Array<{
    componentId: string;
    label: string;
    title?: string;
    variant: string;
    tone?: string;
    confirm?: unknown;
    action: any;
    scopePath: string;
    itemIndex?: number;
  }>;
  text: string;
};
export function validateA2uiActionPayload(payload: unknown): {
  version: "1.0";
  surfaceId: string;
  sourceComponentId: string;
  name: string;
  actionId: string;
  userMessage?: string;
  timestamp: string;
  context: Record<string, any>;
  dataModel?: Record<string, any>;
  isBuiltin: boolean;
};
export function validateA2uiFunctionRpcPayload(payload: unknown): any;
export function validateA2uiPatchDataPayload(payload: unknown): {
  version: "1.0";
  surfaceId: string;
  patches: Array<{ path: string; value: any }>;
  path?: string;
  value?: any;
};

/** Exact fields of each built-in component, shared by the render_ui description and validation errors. */
export const A2UI_COMPONENT_FIELDS: Readonly<Record<string, string>>;
/** Every property each built-in component accepts. */
export const A2UI_COMPONENT_PROPS: Readonly<Record<string, Set<string>>>;
/** A validation failure holding every problem found in one call. */
export class A2uiValidationError extends Error {
  constructor(problems: Array<string | Error>);
  problems: string[];
}
