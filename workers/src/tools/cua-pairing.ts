import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { HttpError } from "../shared/http";
import { buildPairingPayload, type IssuedPairing } from "../cua/pairing";
import type { MediaRepository } from "../media/repository";
import { renderQrPng } from "../shared/qrcode-png";

interface CuaPairingDeps {
  allowed(api: ToolExecutionApi, context: Context): Promise<boolean>;
  issue(): Promise<IssuedPairing>;
  repository: Pick<MediaRepository, "put">;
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
      description: "Owner private chat or authenticated owner web only. Issue a one-time 10-minute Cua desktop pairing command and QR PNG (saved as a private image asset returned in send.images) for mac or windows. Register Android devices directly via ARC URL in the admin Cua settings. Immediately send the QR via send_message(images) and warn the owner not to forward it; do not retry automatically if interrupted.",
      execute: async ({ platform }, api, context): Promise<ToolExecutionResult> => {
        if (!await deps.allowed(api, context)) return { isError: true, output: [{ type: "text", text: "此工具仅限 owner 私聊交互回合或鉴权的 owner 网页；本轮请勿重试。" }] };
        try {
          const issued = await deps.issue(), payload = buildPairingPayload(platform, issued);
          const ref = await deps.repository.put({ bytes: renderQrPng(payload.qrText), kind: "image", mime: "image/png", name: `cua-pair-${platform}.png` });
          await audit({ result: "ok", platform, expires: issued.expires, asset: ref.id });
          return { output: [{ type: "text", text: JSON.stringify({ platform, qrFormat: payload.qrFormat, claimUrl: payload.claimUrl, expiresAt: new Date(issued.expires).toISOString(), expiresInMinutes: 10, image: ref, send: { images: [ref.id] }, command: payload.command }) }] };
        } catch (error) {
          const code = error instanceof HttpError ? error.code : "pairing_failed";
          await audit({ result: code, platform });
          return { isError: true, output: [{ type: "text", text: `${code}：${FAILURE_MESSAGES[code] ?? "生成设备接入二维码失败，请稍后在管理台重试。"}` }] };
        }
      },
    })],
  });
}
