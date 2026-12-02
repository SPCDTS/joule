import { describe, it, expect } from "vitest";
import {
  ANDROID_CAPABILITIES,
  CUA_ANDROID_BASE_TOOLS,
  androidCapability,
  arcServerConfig,
  arcServerId,
  arcSpaceFromServerId,
  normalizeAndroidSpace,
  virtualCuaServer,
} from "../src/cua/android";

describe("cua android pure helpers", () => {
  it("classifies reviewed ARC tools into screen/interaction/sensitive and denies restricted/unknown names", () => {
    expect(ANDROID_CAPABILITIES).toEqual(["screen", "interaction", "sensitive"]);
    expect(androidCapability("android_get_screen_state")).toBe("screen");
    expect(androidCapability("android_wait_for_idle")).toBe("screen");
    expect(androidCapability("android_tap")).toBe("interaction");
    expect(androidCapability("android_tap_node")).toBe("interaction");
    expect(androidCapability("android_get_clipboard")).toBe("sensitive");
    expect(androidCapability("android_read_file")).toBe("sensitive");
    expect(androidCapability("android_open_app")).toBe("sensitive");

    for (const denied of [
      "android_download_from_url",
      "android_send_intent",
      "android_open_uri",
      "android_get_shared_content",
      "android_share_file_via_web",
      "android_unknown",
      "space_bash",
    ]) {
      expect(androidCapability(denied)).toBeUndefined();
    }
  });

  it("normalizes Android space slugs and rejects invalid IDs", () => {
    expect(normalizeAndroidSpace("Phone-1")).toBe("android:phone-1");
    expect(normalizeAndroidSpace("android:xiaomi15")).toBe("android:xiaomi15");
    expect(normalizeAndroidSpace("-bad")).toBeUndefined();
    expect(normalizeAndroidSpace("android:-bad")).toBeUndefined();
    expect(normalizeAndroidSpace("a".repeat(49))).toBeUndefined();
    expect(arcServerId("android:phone-1")).toBe("cua-android:android:phone-1");
    expect(arcSpaceFromServerId("cua-android:android:phone-1")).toBe("android:phone-1");
    expect(arcSpaceFromServerId("cua")).toBeUndefined();
  });

  it("validates public HTTPS ARC URLs and constructs token/oauth server configs", () => {
    const origin = "https://agent.example.test";
    for (const badUrl of [
      "http://phone.example.test/mcp",
      "https://localhost/mcp",
      "https://phone.local/mcp",
      "https://127.0.0.1/mcp",
      "https://[::1]/mcp",
      "https://user:pass@phone.example.test/mcp",
      "https://phone.example.test/mcp#frag",
    ]) {
      expect(() => arcServerConfig({
        space: "android:phone-1",
        url: badUrl,
        auth: "token",
        enabled: true,
        revision: "rev-1",
      }, origin)).toThrow("mcp_setup:invalid");
    }

    const tokenCfg = arcServerConfig({
      space: "android:phone-1",
      url: "https://phone1.d.arc-tunnel.io/mcp",
      auth: "token",
      enabled: true,
      revision: "rev-1",
    }, origin);
    expect(tokenCfg).toMatchObject({
      id: "cua-android:android:phone-1",
      transport: { kind: "streamable-http", url: "https://phone1.d.arc-tunnel.io/mcp" },
      credential: { kind: "managed", accountId: "android-phone-1", revision: "rev-1" },
    });

    const oauthCfg = arcServerConfig({
      space: "android:phone-2",
      url: "https://phone2.example.test/mcp",
      auth: "oauth",
      scope: "mcp:tools",
      enabled: true,
      revision: "rev-2",
    }, origin);
    expect(oauthCfg.credential).toEqual({
      kind: "oauth",
      accountId: "android-phone-2",
      revision: "rev-2",
      registration: "cimd",
      clientMetadataUrl: "https://agent.example.test/oauth/client-metadata.json",
      scope: "mcp:tools",
    });
  });

  it("exposes unified CUA_ANDROID_BASE_TOOLS and virtualCuaServer", () => {
    expect(CUA_ANDROID_BASE_TOOLS.map(t => t.name)).toEqual(["list_spaces", "list_tools", "call_tool"]);
    const virtual = virtualCuaServer("android", "https://agent.example.test");
    expect(virtual).toMatchObject({
      id: "cua",
      enabled: true,
      tools: { allow: ["list_spaces", "list_tools", "call_tool"], readOnly: ["list_spaces", "list_tools"], eventAllow: [] },
    });
  });
});
