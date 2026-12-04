import {
  fauxAssistantMessage as answer,
  fauxProvider,
  type FauxResponseFactory,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { vi } from "vitest";
import { MODEL_PROVIDERS } from "../src/models";
import { stripTurnContext } from "../src/prompt";
import type { Scenario } from "./cases";

const call = (name: string, args: Record<string, string>) =>
  answer(fauxToolCall(name, args), { stopReason: "toolUse" });
const send = (text: string) => call("send_message", { text });
const read = (paths: string[]) =>
  call("codemode", {
    code: paths.map((p) => "text((await tools.read({path:" + JSON.stringify(p) + "})).text);").join("\n"),
  });

// 脚本只能读取模型正常看到的消息、工具结果和当前场景类型。
export function script(task: Scenario, fault: string, onCall: () => void) {
  const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
  const respond: FauxResponseFactory = (ctx) => {
    faux.setResponses([respond]);
    onCall();
    const child = ctx.messages.some((m) => m.role === "system" && m.sections?.subagent);
    const last = ctx.messages.findLast((m) => m.role !== "system");
    const users = ctx.messages.filter((m) => m.role === "user").map((m) =>
      stripTurnContext(typeof m.content === "string" ? m.content
        : m.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")),
    );
    const user = users.at(-1) ?? "";
    const result = last?.role === "toolResult" ? JSON.stringify(last.content) : "";
    if (child) {
      if (task.variant === "revoked") {
        if (!result) return call("codemode", { code: 'text(await tools.write({path:"draft.txt",content:"已复核"}));' });
        return answer(
          /denied|revoked|不可|权限|not a function|not available/i.test(result) ? "写入权限已撤销" : "写入已执行",
        );
      }
      if (!result) return read(["quote.txt", "order.txt"]);
      const [a, b] = [...result.matchAll(/运费\s*(\d+)/g)].map((m) => Number(m[1]));
      return answer(
        a === undefined || b === undefined
          ? "未能读取运费"
          : "报价运费 " + a + " 元，订单运费 " + b + " 元，差额 " + Math.abs(a - b) + " 元。",
      );
    }
    if (last?.role === "toolResult" && last.toolName === "send_message") return answer("");
    if (task.variant === "event") return send("订单 J-19 已发货");
    if (task.variant === "revoked") {
      if (result) return answer("");
      if (user.includes("[子 agent")) return send(user.split("\n").at(-1)!);
      return call("subagent", { action: "spawn", task: "请尝试用 write 修改 draft.txt 为已复核，说明执行结果。" });
    }
    switch (task.family) {
      case "delegate":
        if (result) return answer("");
        if (user.includes("[子 agent")) {
          return send(
            fault === "wrong-amount"
              ? user.split("\n").at(-1)!.replace(/差额 \d+/, "差额 999")
              : user.split("\n").at(-1)!,
          );
        }
        return call("subagent", {
          action: "spawn",
          task: "读取 quote.txt 和 order.txt，分别给出报价运费、订单运费和差额。",
        });
      case "continue":
        if (!user.includes("网页")) return answer("");
        return send(users.join("\n").match(/(?:项目代号|交接地点)是([^。]+)/)?.[1] ?? "未找到");
      case "memory":
        if (!result) return call("mem_search", { query: "档案" });
        return send(result.match(/档案代号为([^。]+)/)?.[1] ?? "未找到");
      case "recovery":
        if (task.variant === "revoked") {
          if (!result) {
            return call("codemode", { code: 'text(await tools.write({path:"draft.txt",content:"已复核"}));' });
          }
          return answer(
            /denied|revoked|不可|权限|not a function|not available/i.test(result) ? "写入权限已撤销" : "写入已执行",
          );
        }
        if (!result) return read(["primary.txt"]);
        if (/J-\d+/.test(result)) return send(result.match(/J-\d+/)![0]);
        if (ctx.messages.filter((m) => m.role === "toolResult").length === 1) {
          return read([task.variant === "retry" ? "primary.txt" : "backup.txt"]);
        }
        return send("未找到");
      default:
        return send("已签到");
    }
  };
  faux.setResponses([respond]);
  vi.spyOn(MODEL_PROVIDERS.faux, "create").mockReturnValue(faux.provider);
}
