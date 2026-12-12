import type { Provider } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import type { ProviderSpec } from "../src/models";
import { stripTurnContext } from "../src/prompt";

function createMockFauxProvider(): Provider {
  const faux = fauxProvider({
    models: [
      { id: "gpt-5.3-codex" },
      { id: "gpt-5.2-codex" },
      { id: "claude-sonnet-4.5" },
      { id: "deepseek-chat" },
      { id: "deepseek-flash" },
      { id: "test" },
    ],
    tokensPerSecond: Infinity,
  });

  const respond: FauxResponseFactory = (transcript) => {
    faux.setResponses([respond]);
    if (transcript.messages.at(-1)?.role === "toolResult") {
      return fauxAssistantMessage("done");
    }
    const user = transcript.messages.findLast((m) => m.role === "user");
    const rawText =
      typeof user?.content === "string"
        ? user.content
        : user?.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("") ?? "";
    if (
      rawText.includes("下面是一段主人与助手的对话") ||
      rawText.includes("输出 JSON 数组") ||
      rawText.includes("请将以上对话压缩为摘要")
    ) {
      return fauxAssistantMessage("[]");
    }
    const text = stripTurnContext(rawText).trim();
    const reply =
      `已收到指令：「${text || "..."}」\n\n` +
      `本地 Wrangler Dev (faux) 回合执行完毕，模型推理计数、Token 用量与全链路 Span 已实时写入 RequestsDO 并通过 /admin/live 广播。`;
    return fauxAssistantMessage(
      fauxToolCall("send_message", { text: reply, final: true }),
      { stopReason: "toolUse" },
    );
  };

  faux.setResponses([respond]);
  return faux.provider;
}

export const FAUX_PROVIDER: ProviderSpec = {
  name: "Faux（本地 Mock）",
  listed: (env) => env.MODEL_PROVIDER === "faux",
  create: createMockFauxProvider,
  unavailable: "unavailable",
};
