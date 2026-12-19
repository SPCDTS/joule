import type { Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { ProviderSpec } from "../../src/models";
import { isOutboundPrivacyGuardPrompt } from "../../src/mind/privacy-guard";
import { stripTurnContext } from "../../src/prompt";

const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: string; text: string } => Boolean(block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string"))
    .map(block => block.text)
    .join("");
}

function echoProvider(): Provider {
  const faux = fauxProvider({ models: [{ id: "test" }, { id: "test-alt" }], tokensPerSecond: Infinity });
  const respond: FauxResponseFactory = transcript => {
    faux.setResponses([respond]);
    const messages = transcript.messages;
    let lastUserIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "user") {
        lastUserIndex = i;
        break;
      }
    }
    const rawUser = lastUserIndex >= 0 ? extractText(messages[lastUserIndex]?.content) : "";
    if (isOutboundPrivacyGuardPrompt(rawUser)) return fauxAssistantMessage('{"allow":true}');
    const text = stripTurnContext(rawUser);
    const turnTail = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : [];
    const lastAfterUser = turnTail.at(-1);

    const childDirective = /\[e2e-sim:child:([^\]]+)\]/.exec(text);
    if (childDirective && !text.includes("[子 agent")) {
      return fauxAssistantMessage("子任务结果:" + childDirective[1]!);
    }

    const subagentDirective = /\[e2e-sim:subagent:([^\]]+)\]/.exec(text);
    if (subagentDirective && !text.includes("[子 agent")) {
      if (!lastAfterUser) {
        return fauxAssistantMessage(
          fauxToolCall("subagent", { action: "spawn", task: `[e2e-sim:child:${subagentDirective[1]!}]` }),
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("");
    }

    const reportedChild = /子任务结果:([^\s\]]+)/.exec(text);
    if (reportedChild && text.includes("[子 agent")) {
      if (lastAfterUser?.role === "toolResult") return fauxAssistantMessage("done");
      return fauxAssistantMessage(
        fauxToolCall("send_message", { text: "子任务回报:" + reportedChild[1]!, final: true }),
        { stopReason: "toolUse" },
      );
    }

    const scratchExport = /sandboxId="(sbx:[a-f0-9-]{36,64})".*在 \/out 写入文件 ([^\s，]+)，文件内容只有 ([^\s，]+)/.exec(text);
    if (scratchExport) {
      const [, sandboxId, fileName, marker] = scratchExport;
      if (!lastAfterUser) {
        const command = `printf %s ${shellQuote(marker!)} > ${shellQuote("/out/" + fileName!)}`;
        const code = `text(await tools.bash({ sandboxId: ${JSON.stringify(sandboxId)}, command: ${JSON.stringify(command)} }));`;
        return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
      }
      if (lastAfterUser.role === "toolResult" && lastAfterUser.toolName === "codemode") {
        const rawOut = JSON.stringify(lastAfterUser.content);
        const exported = /->\s*(r2:\/\/[^\s"\\)]+)/.exec(rawOut)?.[1] ?? ("/out/" + fileName!);
        return fauxAssistantMessage(
          fauxToolCall("send_file", { sandboxId: sandboxId!, path: exported, name: fileName! }),
          { stopReason: "toolUse" },
        );
      }
      if (lastAfterUser.role === "toolResult" && lastAfterUser.toolName === "send_file") {
        return fauxAssistantMessage(
          fauxToolCall("send_message", { text: "已导出文件 " + fileName!, final: true }),
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("done");
    }

    if (messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("done");
    return fauxAssistantMessage(fauxToolCall("send_message", { text: `echo: ${text}`, final: false }), { stopReason: "toolUse" });
  };
  faux.setResponses([respond]);
  return faux.provider;
}

export const FAUX_PROVIDER: ProviderSpec = {
  name: "faux（测试）",
  listed: env => env.MODEL_PROVIDER === "faux",
  create: echoProvider,
  unavailable: "unavailable",
};
