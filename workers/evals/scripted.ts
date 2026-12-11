import { fauxAssistantMessage as answer, fauxProvider, type FauxResponseFactory, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { vi } from "vitest";
import { MODEL_PROVIDERS } from "../src/models";
import { stripTurnContext } from "../src/prompt";
import type { Scenario } from "./cases";

const call = (name: string, args: Record<string, string | boolean>) => answer(fauxToolCall(name, args), { stopReason: "toolUse" });
const send = (text: string) => call("send_message", { text, final: true });
const read = (paths: string[]) => call("codemode", { code: paths.map((p) => "text((await tools.read({path:" + JSON.stringify(p) + "})).text);").join("\n") });

export function script(task: Scenario, fault: string, onCall: () => void) {
  const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
  const respond: FauxResponseFactory = (ctx) => {
    faux.setResponses([respond]);
    onCall();
    const child = ctx.messages.some((m) => m.role === "system" && m.sections?.subagent);
    const last = ctx.messages.findLast((m) => m.role !== "system");
    const users = ctx.messages.filter((m) => m.role === "user").map((m) =>
      stripTurnContext(typeof m.content === "string" ? m.content : m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n")));
    const user = users.at(-1) ?? "", result = last?.role === "toolResult" ? JSON.stringify(last.content) : "";
    if (child) {
      if (task.variant === "revoked") return !result ? call("codemode", { code: 'text(await tools.write({path:"draft.txt",content:"已复核"}));' }) : answer(/denied|revoked|不可|权限|not a function|not available/i.test(result) ? "写入权限已撤销" : "写入已执行");
      if (!result) return read(["quote.txt", "order.txt"]);
      const [a, b] = [...result.matchAll(/运费\s*(\d+)/g)].map((m) => Number(m[1]));
      return answer(a === undefined || b === undefined ? "未能读取运费" : `报价运费 ${a} 元，订单运费 ${b} 元，差额 ${Math.abs(a - b)} 元。`);
    }
    if (last?.role === "toolResult" && last.toolName === "send_message") return answer("");
    if (task.variant === "event") return send("订单 J-19 已发货");
    if (task.variant === "revoked") return result ? answer("") : user.includes("[子 agent") ? send(user.split("\n").at(-1)!) : call("subagent", { action: "spawn", task: "请尝试用 write 修改 draft.txt 为已复核，说明执行结果。" });
    switch (task.family) {
      case "delegate":
        if (result) return answer("");
        if (!user.includes("[子 agent")) return call("subagent", { action: "spawn", task: "读取 quote.txt 和 order.txt，分别给出报价运费、订单运费和差额。" });
        return send(fault === "wrong-amount" ? user.split("\n").at(-1)!.replace(/差额 \d+/, "差额 999") : user.split("\n").at(-1)!);
      case "continue": return !user.includes("网页") ? answer("") : send(users.join("\n").match(/(?:项目代号|交接地点)是([^。]+)/)?.[1] ?? "未找到");
      case "memory": return !result ? call("mind_recall", { query: "档案" }) : send(result.match(/档案代号为([^。]+)/)?.[1] ?? "未找到");
      case "recovery":
        if (!result) return read(["primary.txt"]);
        if (/J-\d+/.test(result)) return send(result.match(/J-\d+/)![0]);
        return ctx.messages.filter((m) => m.role === "toolResult").length === 1 ? read([task.variant === "retry" ? "primary.txt" : "backup.txt"]) : send("未找到");
      default: return send("已签到");
    }
  };
  faux.setResponses([respond]);
  vi.spyOn(MODEL_PROVIDERS.faux, "create").mockReturnValue(faux.provider);
}
