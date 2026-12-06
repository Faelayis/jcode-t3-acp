import fs from "node:fs";

export interface HeaderEntry {
  name: string;
  value: string;
}

export interface ExtraHttpMcpServer {
  type: "http" | "sse";
  name: string;
  url: string;
  headers?: Record<string, string>;
}

export interface ExtraStdioMcpServer {
  type: "stdio";
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export type ExtraMcpServer = ExtraHttpMcpServer | ExtraStdioMcpServer;

export interface BridgeState {
  endpoint: string;
  authorization?: string;
  toolExposure?: string;
  headers?: Record<string, string>;
  cwd?: string;
  sessionMcpServers?: ExtraMcpServer[];
  jcodeExtraMcpServers?: ExtraMcpServer[];
  updatedAt?: string;
}

export interface ParsedAcpMcpServers {
  t3Endpoint: string;
  t3Authorization: string;
  t3ToolExposure: string;
  t3Headers: Record<string, string>;
  otherServers: ExtraMcpServer[];
}

export function normalizeKeyValueList(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return result;

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const name = typeof entry.name === "string" ? entry.name.trim() : "";
      const value = typeof entry.value === "string" ? entry.value : "";
      if (!name || !value) continue;
      result[name] = value;
    }
    return result;
  }

  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    const name = rawKey.trim();
    const value = typeof rawVal === "string" ? rawVal : "";
    if (!name || !value) continue;
    result[name] = value;
  }
  return result;
}

export function mergeHeadersCaseInsensitive(
  ...maps: Array<Record<string, string> | undefined>
): Record<string, string> {
  const byLower = new Map<string, HeaderEntry>();
  for (const map of maps) {
    if (!map || typeof map !== "object") continue;
    for (const [rawKey, rawValue] of Object.entries(map)) {
      const name = rawKey.trim();
      if (!name || typeof rawValue !== "string" || !rawValue) continue;
      const lower = name.toLowerCase();
      if (byLower.has(lower)) {
        byLower.delete(lower);
      }
      byLower.set(lower, { name, value: rawValue });
    }
  }
  const merged: Record<string, string> = {};
  for (const entry of byLower.values()) {
    merged[entry.name] = entry.value;
  }
  return merged;
}

export function toHeaderEntries(headers: Record<string, string>): HeaderEntry[] {
  const entries: HeaderEntry[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (name && value) entries.push({ name, value });
  }
  return entries;
}

export function findHeaderIgnoreCase(headers: Record<string, string>, targetName: string): string {
  const target = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return "";
}

export function parseAcpMcpServers(rawServers: unknown): ParsedAcpMcpServers {
  let t3Endpoint = "";
  let t3Headers: Record<string, string> = {};
  let envAuthorization = "";
  let envToolExposure = "";
  const otherByLowerName = new Map<string, ExtraMcpServer>();

  if (!Array.isArray(rawServers)) {
    return {
      t3Endpoint: "",
      t3Authorization: "",
      t3ToolExposure: "",
      t3Headers: {},
      otherServers: [],
    };
  }

  for (const rawItem of rawServers) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const srv = rawItem as Record<string, unknown>;
    const name = typeof srv.name === "string" ? srv.name.trim() : "";
    const envMap = normalizeKeyValueList(srv.env);
    const hdrMap = normalizeKeyValueList(srv.headers);

    const isT3Bridge =
      name.toLowerCase() === "t3-code" ||
      Boolean(envMap.T3_ACP_MCP_ENDPOINT) ||
      Boolean(findHeaderIgnoreCase(hdrMap, "t3-tool-exposure"));

    if (isT3Bridge) {
      const candidateUrl =
        (typeof srv.url === "string" && srv.url.trim()) || envMap.T3_ACP_MCP_ENDPOINT || "";
      if (candidateUrl) t3Endpoint = candidateUrl;

      const envFallbackHeaders: Record<string, string> = {};
      if (envMap.T3_ACP_MCP_AUTHORIZATION) {
        envFallbackHeaders.Authorization = envMap.T3_ACP_MCP_AUTHORIZATION;
        envAuthorization = envMap.T3_ACP_MCP_AUTHORIZATION;
      }
      if (envMap.T3_ACP_MCP_TOOL_EXPOSURE) {
        envFallbackHeaders["t3-tool-exposure"] = envMap.T3_ACP_MCP_TOOL_EXPOSURE;
        envToolExposure = envMap.T3_ACP_MCP_TOOL_EXPOSURE;
      }

      t3Headers = mergeHeadersCaseInsensitive(t3Headers, envFallbackHeaders, hdrMap);
      continue;
    }

    if (!name) continue;
    const lowerName = name.toLowerCase();
    const rawType = typeof srv.type === "string" ? srv.type.trim().toLowerCase() : "";
    const url = typeof srv.url === "string" ? srv.url.trim() : "";

    if (rawType === "http" || rawType === "sse" || url) {
      if (!url) continue;
      const serverType: "http" | "sse" = rawType === "sse" ? "sse" : "http";
      const parsed: ExtraHttpMcpServer = {
        type: serverType,
        name,
        url,
        ...(Object.keys(hdrMap).length > 0 ? { headers: hdrMap } : {}),
      };
      otherByLowerName.set(lowerName, parsed);
      continue;
    }

    const command = typeof srv.command === "string" ? srv.command.trim() : "";
    if (!command) continue;
    const args = Array.isArray(srv.args)
      ? srv.args.filter((arg): arg is string => typeof arg === "string")
      : [];
    const parsed: ExtraStdioMcpServer = {
      type: "stdio",
      name,
      command,
      ...(args.length > 0 ? { args } : {}),
      ...(Object.keys(envMap).length > 0 ? { env: envMap } : {}),
    };
    otherByLowerName.set(lowerName, parsed);
  }

  const t3Authorization = findHeaderIgnoreCase(t3Headers, "authorization") || envAuthorization;
  const t3ToolExposure = findHeaderIgnoreCase(t3Headers, "t3-tool-exposure") || envToolExposure;

  return {
    t3Endpoint,
    t3Authorization,
    t3ToolExposure,
    t3Headers,
    otherServers: Array.from(otherByLowerName.values()),
  };
}

export function buildT3HeadersMap(
  state: Pick<BridgeState, "headers" | "authorization" | "toolExposure">
): Record<string, string> {
  const fallback: Record<string, string> = {};
  if (state.authorization) fallback.Authorization = state.authorization;
  if (state.toolExposure) fallback["t3-tool-exposure"] = state.toolExposure;
  return mergeHeadersCaseInsensitive(fallback, state.headers);
}

export function readBridgeStateFromPath(statePath: string): BridgeState | null {
  try {
    if (statePath && fs.existsSync(statePath)) {
      const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as Partial<BridgeState>;
      const hasEndpoint = typeof raw?.endpoint === "string" && raw.endpoint.trim().length > 0;
      const hasExtraServers =
        (Array.isArray(raw?.jcodeExtraMcpServers) && raw.jcodeExtraMcpServers.length > 0) ||
        (Array.isArray(raw?.sessionMcpServers) && raw.sessionMcpServers.length > 0);
      if (raw && (hasEndpoint || hasExtraServers)) {
        return {
          endpoint: typeof raw.endpoint === "string" ? raw.endpoint.trim() : "",
          ...(typeof raw.authorization === "string" ? { authorization: raw.authorization } : {}),
          ...(typeof raw.toolExposure === "string" ? { toolExposure: raw.toolExposure } : {}),
          ...(raw.headers && typeof raw.headers === "object" ? { headers: raw.headers } : {}),
          ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
          ...(Array.isArray(raw.sessionMcpServers)
            ? { sessionMcpServers: raw.sessionMcpServers }
            : {}),
          ...(Array.isArray(raw.jcodeExtraMcpServers)
            ? { jcodeExtraMcpServers: raw.jcodeExtraMcpServers }
            : {}),
          ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
        };
      }
    }
  } catch {}

  if (process.env.T3_ACP_MCP_ENDPOINT) {
    return {
      endpoint: process.env.T3_ACP_MCP_ENDPOINT,
      authorization: process.env.T3_ACP_MCP_AUTHORIZATION || "",
      toolExposure: process.env.T3_ACP_MCP_TOOL_EXPOSURE || "",
    };
  }

  if (process.env.MCP_BRIDGE_ENDPOINT) {
    let headers: Record<string, string> = {};
    if (process.env.MCP_BRIDGE_HEADERS) {
      try {
        headers = normalizeKeyValueList(JSON.parse(process.env.MCP_BRIDGE_HEADERS));
      } catch {}
    }
    const authorization = findHeaderIgnoreCase(headers, "authorization");
    const toolExposure = findHeaderIgnoreCase(headers, "t3-tool-exposure");
    return {
      endpoint: process.env.MCP_BRIDGE_ENDPOINT,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(authorization ? { authorization } : {}),
      ...(toolExposure ? { toolExposure } : {}),
    };
  }

  return null;
}
