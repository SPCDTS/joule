import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { HttpError } from "../shared/http";
import { buildPairingPayload, type IssuedPairing } from "../cua/pairing";
import { temporaryFileRef } from "../sandbox/object-files";
import { renderQrPng } from "../shared/qrcode-png";

interface CuaPairingDeps {
  allowed(api: ToolExecutionApi, context: Context): Promise<boolean>;
  issue(): Promise<IssuedPairing>;
  saveAsset(path: string, bytes: Uint8Array): Promise<void>;
  audit(detail: object): Promise<unknown>;
}
const Parameters = Type.Object({ platform: Type.Union([Type.Literal("mac"), Type.Literal("windows")]) }, { additionalProperties: false });
const FAILURE_MESSAGES: Record<string, string> = {
  pairing_full: "VPS 的设备配对名额已用完，请先扩容或退役旧槽位。",
  pairing_unavailable: "VPS 配对服务不可用，请检查 Cua 反向桥连接与配对配置。",
  conflict: "Cua 配置已更新，请稍后重试。",
};

export function createCuaPairingExtension(deps: CuaPairingDeps) {
  const audit = (detail: object) => deps.audit(detail).catch(() => { console.error({ event: "cua_pairing_audit_failed" }); });
  return defineExtension({
    name: "cs.cua.pairing",
    namespace: { name: "cua", description: "Issue Cua device pairing tickets and QR assets" },
    tools: [defineTool({
      name: "cua_pair_device", replay: "unsafe", callers: ["tools"], parameters: Parameters,
      description: "Owner private chat or authenticated owner web only. Issue a one-time 10-minute Cua desktop pairing command and QR PNG (saved as a 7-day private r2://.tmp/... image returned in send.attachments) for mac or windows. Register Android devices directly via ARC URL in the admin Cua settings. Immediately send the QR via sendIM(attachments) and warn the owner not to forward it; do not retry automatically if interrupted.",
      execute: async ({ platform }, api, context): Promise<ToolExecutionResult> => {
        if (!await deps.allowed(api, context)) return { isError: true, output: [{ type: "text", text: "此工具仅限 owner 私聊交互回合或鉴权的 owner 网页；本轮请勿重试。" }] };
        try {
          const issued = await deps.issue(), payload = buildPairingPayload(platform, issued);
          const bytes = renderQrPng(payload.qrText);
          const path = temporaryFileRef(`cua-pair-${platform}-${crypto.randomUUID().slice(0, 8)}.png`);
          await deps.saveAsset(path, bytes);
          await audit({ result: "ok", platform, expires: issued.expires, path });
          return { output: [{ type: "text", text: JSON.stringify({ platform, qrFormat: payload.qrFormat, claimUrl: payload.claimUrl, expiresAt: new Date(issued.expires).toISOString(), expiresInMinutes: 10, path, bytes: bytes.byteLength, mime: "image/png", send: { attachments: [{ path }] }, command: payload.command }) }] };
        } catch (error) {
          const code = error instanceof HttpError ? error.code : "pairing_failed";
          await audit({ result: code, platform });
          return { isError: true, output: [{ type: "text", text: `${code}：${FAILURE_MESSAGES[code] ?? "生成设备接入二维码失败，请稍后在管理台重试。"}` }] };
        }
      },
    })],
  });
}
