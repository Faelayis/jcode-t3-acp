import type { JcodeProviderInfo } from "../core/providers.js";

export type JsonRpcId = string | number | null;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: JsonRpcError;
}

export interface ConfigSelectOption {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  description?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: ConfigSelectOption[];
  [key: string]: unknown;
}

export interface AvailableCommand {
  name: string;
  description?: string;
  input?: { hint?: string };
  [key: string]: unknown;
}

export interface ProviderRoute {
  providerId: string;
  providerLabel: string;
  defaultRaw: string;
  jcodeTarget: string;
  variants: Map<string, string> | null;
  rawSlugs: string[];
}

export interface UnifiedModelEntry {
  id: string;
  name: string;
  primaryProvider: string;
  providers: ProviderRoute[];
  entryKey: string;
}

export interface RouteMatchHit {
  exposedId: string;
  providerId: string;
  route: ProviderRoute;
}

export interface ModelCatalog {
  exposedList: UnifiedModelEntry[];
  modelById: Map<string, UnifiedModelEntry>;
  routeByProviderAndRaw: Map<string, RouteMatchHit>;
  rawBareToExposed: Map<string, string>;
  providerPrefixes: Set<string>;
  modelsByProvider: Map<string, { displayName: string; count: number }>;
  allDiscoveredProviders: string[];
}

export interface JcodeModelRoute {
  provider?: string;
  model?: string;
  available?: boolean;
}

export interface CatalogCachePayload {
  fingerprint: string;
  cachedAt: number;
  routes: JcodeModelRoute[];
  providers: JcodeProviderInfo[];
}

export interface ReasoningOptionInfo {
  value: string;
  label: string;
}

export interface T3ReasoningSpec {
  supports: boolean;
  levels: ReasoningOptionInfo[];
  defaultValue: string;
}

export interface ModelReasoningMeta {
  supportsReasoningEffort: boolean;
  reasoningEffort?: string;
  reasoningEfforts?: ReasoningOptionInfo[];
}

export interface DiscoveredSkill {
  name: string;
  description: string;
  path: string;
}

export type PlanItemStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface PlanEntry {
  content: string;
  status: PlanItemStatus;
  priority?: string;
}

export interface TurnTokenMeta {
  sessionId: string;
  startUsed: number | undefined;
  toolIds: Set<string>;
}

export interface PendingReasoningReq {
  sessionId: string;
  requestedValue: string;
  prevEffort: string;
}

export interface InFlightPrompt {
  msg: JsonRpcMessage;
  sessionId: string;
  retriedAfterSwitch: boolean;
}
