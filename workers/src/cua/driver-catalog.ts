import { copyJson } from "@earendil-works/chord/json";
import type { JsonObject } from "@earendil-works/pi-durable";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { digest, jsonBytes, type CatalogTool, type McpLimits } from "../mcp/config";
import { validateTool } from "../mcp/schema";
import { isRecord } from "../shared/guards";
import { androidCapability } from "./android";

export const CUA_ANDROID_CATALOG_SERVER_ID = "cua-android";
export const CUA_DESKTOP_CATALOG_SERVER_ID = "cua-desktop";
export const CUA_ANDROID_EXT_NAME = "cs.cua.android";
export const CUA_DESKTOP_EXT_NAME = "cs.cua.desktop";
export const SUBAGENT_CUA_ANDROID_EXT_NAME = "cs.subagent.cua.android";
export const SUBAGENT_CUA_DESKTOP_EXT_NAME = "cs.subagent.cua.desktop";
export const ANDROID_SPACE_PATTERN = "^android:[a-z0-9][a-z0-9-]{0,47}$";
export const DESKTOP_SPACE_PATTERN = "^(?:relay:[a-z0-9][a-z0-9-]{6,62}[a-z0-9]|direct:(?:[a-zA-Z0-9._-]+|\\[[0-9a-fA-F:]+\\]):[0-9]{1,5})$";

export type CuaDriverKind = "android" | "desktop";

export type MergedCuaDriverCatalog = {
  tools: CatalogTool[];
  digest: string;
  updatedAt: number;
  spaceUpdatedAt: Record<string, number>;
};

export type CuaDriverCatalogBundle = {
  android: MergedCuaDriverCatalog;
  desktop: MergedCuaDriverCatalog;
};

const DESKTOP_DRIVER_REMOTE_NAME = /^[a-zA-Z0-9_.-]{1,128}$/;

export const isDesktopDriverRemoteName = (name: string): boolean => DESKTOP_DRIVER_REMOTE_NAME.test(name);

export const desktopDriverToolName = (remoteName: string): string =>
  "desktop_" + remoteName.replace(/[^a-zA-Z0-9_]/g, "_");

export const driverToolDisplayName = (kind: CuaDriverKind, remoteName: string): string =>
  kind === "desktop" ? desktopDriverToolName(remoteName) : remoteName;

export function withDriverSpaceSchema(kind: CuaDriverKind, inputSchema: JsonObject): JsonObject | undefined {
  const cloned = copyJson(inputSchema);
  if (!isRecord(cloned)) return undefined;
  const props = isRecord(cloned.properties) ? { ...cloned.properties } : {};
  if (Object.hasOwn(props, "space")) return undefined;
  props.space = {
    type: "string",
    pattern: kind === "android" ? ANDROID_SPACE_PATTERN : DESKTOP_SPACE_PATTERN,
    maxLength: 256,
    description: kind === "android"
      ? "Target Android device space ID from list_spaces (e.g. android:phone-1)."
      : "Target desktop device space ID from list_spaces.",
  };
  const baseRequired = Array.isArray(cloned.required)
    ? cloned.required.filter((v): v is string => typeof v === "string")
    : [];
  const required = [...new Set([...baseRequired, "space"])];
  return { ...cloned, type: "object", properties: props, required };
}

type CatalogRow = {
  space_id: string;
  tools_json: string;
  digest: string;
  updated_at: number;
};

export function emptyMergedCuaDriverCatalog(): MergedCuaDriverCatalog {
  return { tools: [], digest: "", updatedAt: 0, spaceUpdatedAt: {} };
}

export class CuaDriverCatalogStore {
  constructor(private readonly storage: DurableObjectStorage) {}
  private get sql() { return this.storage.sql; }

  initialize(): void {
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS cua_driver_catalog (kind TEXT NOT NULL, space_id TEXT NOT NULL, tools_json TEXT NOT NULL, digest TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (kind, space_id))",
    );
  }

  save(
    kind: CuaDriverKind,
    spaceId: string,
    rawTools: readonly Tool[],
    limits: McpLimits,
    now = Date.now(),
  ): { changed: boolean; digest: string; count: number } {
    const byName = new Map<string, CatalogTool>();
    for (const tool of rawTools) {
      if (!tool || typeof tool.name !== "string") continue;
      if (kind === "android" && !androidCapability(tool.name)) continue;
      if (kind === "desktop" && !isDesktopDriverRemoteName(tool.name)) continue;
      if (byName.has(tool.name)) continue;
      try {
        const validated = validateTool(
          {
            name: tool.name,
            description: tool.description ?? tool.name,
            inputSchema: tool.inputSchema ?? { type: "object" },
            ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
          },
          limits,
        );
        const wrapped = withDriverSpaceSchema(kind, validated.inputSchema);
        if (!wrapped) continue;
        validateTool({ ...validated, inputSchema: wrapped }, limits);
        byName.set(validated.name, validated);
      } catch {}
    }
    const sorted = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const accepted: CatalogTool[] = [];
    for (const tool of sorted) {
      if (accepted.length >= limits.visibleTools) break;
      const candidate = [...accepted, tool];
      if (jsonBytes(candidate) > limits.catalogBytes) continue;
      accepted.push(tool);
    }
    const nextDigest = digest([kind, accepted]);
    const serialized = JSON.stringify(accepted);
    const prev = this.sql
      .exec<{ digest: string }>("SELECT digest FROM cua_driver_catalog WHERE kind=? AND space_id=?", kind, spaceId)
      .toArray()[0];
    this.sql.exec(
      "INSERT INTO cua_driver_catalog(kind, space_id, tools_json, digest, updated_at) VALUES (?,?,?,?,?) ON CONFLICT(kind, space_id) DO UPDATE SET tools_json=excluded.tools_json, digest=excluded.digest, updated_at=excluded.updated_at",
      kind,
      spaceId,
      serialized,
      nextDigest,
      Math.trunc(now),
    );
    return { changed: prev?.digest !== nextDigest, digest: nextDigest, count: accepted.length };
  }

  removeSpace(kind: CuaDriverKind, spaceId: string): void {
    this.sql.exec("DELETE FROM cua_driver_catalog WHERE kind=? AND space_id=?", kind, spaceId);
  }

  purgeKind(kind: CuaDriverKind): void {
    this.sql.exec("DELETE FROM cua_driver_catalog WHERE kind=?", kind);
  }

  merged(kind: CuaDriverKind, allowedSpaces?: readonly string[]): MergedCuaDriverCatalog {
    const allowed = allowedSpaces ? new Set(allowedSpaces) : undefined;
    if (allowed && allowed.size === 0) return emptyMergedCuaDriverCatalog();
    const rows = this.sql
      .exec<CatalogRow>(
        "SELECT space_id, tools_json, digest, updated_at FROM cua_driver_catalog WHERE kind=? ORDER BY updated_at DESC, space_id ASC",
        kind,
      )
      .toArray();
    const byName = new Map<string, CatalogTool>();
    const spaceUpdatedAt: Record<string, number> = {};
    let updatedAt = 0;
    for (const row of rows) {
      if (allowed && !allowed.has(row.space_id)) continue;
      spaceUpdatedAt[row.space_id] = row.updated_at;
      if (row.updated_at > updatedAt) updatedAt = row.updated_at;
      let parsed: unknown;
      try { parsed = JSON.parse(row.tools_json); } catch { continue; }
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        if (!isRecord(item) || typeof item.name !== "string") continue;
        if (kind === "android" && !androidCapability(item.name)) continue;
        if (kind === "desktop" && !isDesktopDriverRemoteName(item.name)) continue;
        if (!byName.has(item.name)) byName.set(item.name, item as CatalogTool);
      }
    }
    const tools = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return {
      tools,
      digest: tools.length ? digest([kind, tools]) : "",
      updatedAt,
      spaceUpdatedAt,
    };
  }
}

export function buildExposedDriverTools(
  kind: CuaDriverKind,
  tools: readonly CatalogTool[],
  limits: McpLimits,
): Array<{ exposed: CatalogTool; remoteName: string }> {
  const sorted = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const seen = new Set<string>();
  const out: Array<{ exposed: CatalogTool; remoteName: string }> = [];
  for (const tool of sorted) {
    if (out.length >= limits.visibleTools) break;
    if (kind === "android" && !androidCapability(tool.name)) continue;
    if (kind === "desktop" && !isDesktopDriverRemoteName(tool.name)) continue;
    const exposedName = driverToolDisplayName(kind, tool.name);
    if (seen.has(exposedName)) continue;
    const wrappedSchema = withDriverSpaceSchema(kind, tool.inputSchema);
    if (!wrappedSchema) continue;
    seen.add(exposedName);
    out.push({
      remoteName: tool.name,
      exposed: {
        name: exposedName,
        description: tool.description,
        inputSchema: wrappedSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      },
    });
  }
  return out;
}
