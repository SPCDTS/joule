import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { HttpError } from "../admin/http";
import { buildPairingPayload, type IssuedPairing } from "../cua/pairing";
import type { MediaRepository } from "../media/repository";
import { renderQrPng } from "../shared/qrcode-png";

export interface CuaPairingDeps {
  allowed(api: ToolExecutionApi, context: Context): Promise<boolean>;
  issue(platform: "android" | "mac" | "windows"): Promise<IssuedPairing>;
  repository: Pick<MediaRepository, "put">;
  audit(detail: object): Promise<unknown>;
}

const Parameters = Type.Object(
  {
    platform: Type.Union([Type.Literal("android"), Type.Literal("mac"), Type.Literal("windows")]),
  },
  { additionalProperties: false },
);

const FAILURE_MESSAGES: Record<string, string> = {
  pairing_full: "VPS 的设备配对名额已用完，请先扩容或退役旧槽位。",
  pairing_unavailable: "VPS 配对服务不可用，请检查 Cua 反向桥连接与配对配置。",
  conflict: "Cua 配置已更新，请稍后重试。",
};

/** 仅限 owner 交互回合调用；签发一次性 10 分钟设备接入票据并渲染为私有 R2 二维码图片。 */
export function createCuaPairingExtension(deps: CuaPairingDeps) {
  // 审计异常不应覆盖已经签发的接入二维码资产。
  const audit = (detail: object) => deps.audit(detail).catch(() => { console.error({ event: "cua_pairing_audit_failed" }); });

  return defineExtension({
    name: "cs.cua.pairing",
    tools: [
      defineTool({
        name: "cua_pair_device",
        replay: "unsafe",
        callers: ["model", "tools"],
        parameters: Parameters,
        description:
          "仅限 owner 私聊或鉴权 owner 网页调用：为新设备签发一次性（10 分钟有效）Cua 接入二维码 PNG（存为本会话私有媒体资产并返回 send.images）。platform='android' 编码供 Termux/ARC 解析的结构化 JSON（v、origin、claimUrl、ticket、expires）；'mac'/'windows' 编码桌面接入命令并返回 command。生成后请立即通过 send_message 的 images 发送二维码并提醒主人不要转发给他人；中断后不要自动重试。",
        execute: async ({ platform }, api, context): Promise<ToolExecutionResult> => {
          if (!await deps.allowed(api, context)) {
            return { isError: true, output: [{ type: "text", text: "此工具仅限 owner 私聊交互回合或鉴权的 owner 网页；本轮请勿重试。" }] };
          }
          try {
            const issued = await deps.issue(platform);
            const payload = buildPairingPayload(platform, issued);
            const png = renderQrPng(payload.qrText);
            const ref = await deps.repository.put({
              bytes: png,
              kind: "image",
              mime: "image/png",
              name: `cua-pair-${platform}.png`,
            });
            await audit({ result: "ok", platform, expires: issued.expires, asset: ref.id });
            const body = {
              platform,
              qrFormat: payload.qrFormat,
              claimUrl: payload.claimUrl,
              expiresAt: new Date(issued.expires).toISOString(),
              expiresInMinutes: 10,
              image: ref,
              send: { images: [ref.id] },
              ...(payload.command
                ? { command: payload.command }
                : { qrSchema: ["v", "origin", "claimUrl", "ticket", "expires"] }),
            };
            return { output: [{ type: "text", text: JSON.stringify(body) }] };
          } catch (error) {
            const code = error instanceof HttpError ? error.code : "pairing_failed";
            await audit({ result: code, platform });
            const text = FAILURE_MESSAGES[code] ?? "生成设备接入二维码失败，请稍后在管理台重试。";
            return { isError: true, output: [{ type: "text", text: `${code}：${text}` }] };
          }
        },
      }),
    ],
  });
}
