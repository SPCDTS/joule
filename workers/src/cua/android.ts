import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { publicOrigin, setupUrl, type McpServerConfig, type OAuthServer } from "../mcp/config";

/** Explicit online capabilities reviewed for original ARC (`android-remote-control-mcp`). Unlisted/restricted methods stay denied. */
export const ANDROID_CAPABILITIES = Object.freeze(["screen", "interaction", "sensitive"] as const);
export type AndroidCapability = (typeof ANDROID_CAPABILITIES)[number];

const CAPABILITY_METHODS = new Map<string, AndroidCapability>();
for (const [cap, names] of [
  ["screen", "get_screen_state find_nodes wait_for_node get_node_details wait_for_idle"],
  ["interaction", "press_back press_home press_recents dismiss_keyboard tap long_press double_tap swipe scroll pinch click_node long_click_node tap_node scroll_to_node scroll_node"],
  ["sensitive", "get_clipboard set_clipboard open_notifications open_quick_settings perform_node_action custom_gesture type_append_text type_insert_text type_replace_text type_clear_text press_key list_storage_locations list_files read_file write_file append_file file_replace delete_file open_app list_apps close_app"],
] as const) {
  for (const name of names.split(" ")) CAPABILITY_METHODS.set("android_" + name, cap);
}

export function androidCapability(name: string): AndroidCapability | undefined {
  return CAPABILITY_METHODS.get(name);
}

export const AndroidSpaceId = Type.String({ pattern: "^android:[a-z0-9][a-z0-9-]{0,47}$" });
export const AndroidSlug = Type.String({ minLength: 1, maxLength: 56, pattern: "^(?:android:)?[a-z0-9][a-z0-9-]{0,47}$" });
export const AndroidDisplayName = Type.String({
  maxLength: 64,
  pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f\\u2028-\\u202e\\u2066-\\u2069]*$",
});

export function normalizeAndroidSpace(raw: string): string | undefined {
  const normalized = raw.trim().toLowerCase();
  const space = normalized.startsWith("android:") ? normalized : "android:" + normalized;
  return Check(AndroidSpaceId, space) ? space : undefined;
}

export const AndroidDevicePutInput = Type.Object({
  id: AndroidSlug,
  name: Type.Optional(AndroidDisplayName),
  url: Type.String({ minLength: 1, maxLength: 4096 }),
  auth: Type.Union([Type.Literal("token"), Type.Literal("oauth")]),
  token: Type.Optional(Type.String({ maxLength: 4096, pattern: "^[^\\r\\n]*$" })),
  scope: Type.Optional(Type.String({ maxLength: 256, pattern: "^[^\\u0000-\\u001f\\u007f]*$" })),
  enabled: Type.Optional(Type.Boolean()),
  expectedRevision: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
}, { additionalProperties: false });
export type AndroidDevicePutInput = Static<typeof AndroidDevicePutInput>;

export const AndroidDeviceDeleteInput = Type.Object({
  expectedRevision: Type.String({ minLength: 1, maxLength: 64 }),
}, { additionalProperties: false });
export type AndroidDeviceDeleteInput = Static<typeof AndroidDeviceDeleteInput>;

export type AndroidDeviceConfig = {
  space: string;
  name: string;
  url: string;
  auth: "token" | "oauth";
  scope?: string;
  enabled: boolean;
  revision: string;
  ready: boolean;
};

export type AndroidDeviceView = AndroidDeviceConfig & {
  credentialSet: boolean;
  oauthStatus?: "ok" | "needed" | "error" | "unconfigured";
};

const ARC_SERVER_PREFIX = "cua-android:";
export const arcServerId = (space: string) => ARC_SERVER_PREFIX + space;
export const arcSpaceFromServerId = (id: string) => (id.startsWith(ARC_SERVER_PREFIX) ? id.slice(ARC_SERVER_PREFIX.length) : undefined);

export function arcServerConfig(device: Pick<AndroidDeviceConfig, "space" | "url" | "auth" | "scope" | "enabled" | "revision">, origin: string): McpServerConfig {
  const space = normalizeAndroidSpace(device.space);
  if (!space) throw new Error("android_device_invalid");
  const endpoint = setupUrl(device.url);
  const id = arcServerId(space);
  const accountId = "android-" + space.slice("android:".length);
  return {
    id,
    enabled: device.enabled,
    transport: { kind: "streamable-http", url: endpoint, headers: {}, secretHeaders: {} },
    credential: device.auth === "oauth"
      ? {
        kind: "oauth",
        accountId,
        revision: device.revision,
        registration: "cimd",
        clientMetadataUrl: publicOrigin(origin) + "/oauth/client-metadata.json",
        ...(device.scope ? { scope: device.scope } : {}),
      }
      : { kind: "managed", accountId, revision: device.revision },
    access: { kind: "owner-private", revision: device.revision },
    resourceAllow: [],
    tools: { allow: [], eventAllow: [], readOnly: [] },
    replay: "unsafe",
  };
}

export function arcOAuthServer(device: Pick<AndroidDeviceConfig, "space" | "url" | "auth" | "scope" | "enabled" | "revision">, origin: string): OAuthServer | undefined {
  if (device.auth !== "oauth") return undefined;
  return arcServerConfig(device, origin) as OAuthServer;
}

export const CUA_ANDROID_BASE_TOOLS: Tool[] = [
  {
    name: "list_spaces",
    description: "列出已连接的桌面与 Android 设备。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_tools",
    description: "列出指定设备上的 Driver 工具。",
    inputSchema: {
      type: "object",
      properties: {
        space: { type: "string", minLength: 1, maxLength: 256 },
        service: { type: "string", enum: ["driver"] },
        name: { type: "string", maxLength: 128 },
      },
      required: ["space", "service"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "call_tool",
    description: "在指定设备上调用 Driver 工具。",
    inputSchema: {
      type: "object",
      properties: {
        space: { type: "string", minLength: 1, maxLength: 256 },
        service: { type: "string", enum: ["driver"] },
        tool: { type: "string", minLength: 1, maxLength: 128 },
        arguments: { type: "object", additionalProperties: true },
      },
      required: ["space", "service", "tool"],
      additionalProperties: false,
    },
  },
];

export function virtualCuaServer(revision: string, origin: string): McpServerConfig {
  return {
    id: "cua",
    enabled: true,
    transport: { kind: "streamable-http", url: publicOrigin(origin) + "/cua/virtual", headers: {}, secretHeaders: {} },
    credential: { kind: "none" },
    access: { kind: "owner-private", revision },
    resourceAllow: [],
    tools: { allow: ["list_spaces", "list_tools", "call_tool"], readOnly: ["list_spaces", "list_tools"], eventAllow: [] },
    replay: "unsafe",
  };
}
