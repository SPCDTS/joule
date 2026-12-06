import { Type } from "typebox";
import { Check } from "typebox/value";
import { el } from "./dom";
import * as C from "./request-contracts";
import { statuses } from "./ui-utils";

const ToolCallArguments = Type.Object({ arguments: Type.Unknown() });
export const cacheRate = (r: Pick<C.RequestRecord, "cacheRead" | "inputTokens">) =>
  typeof r.cacheRead === "number" && typeof r.inputTokens === "number" && r.inputTokens > 0 ? r.cacheRead / r.inputTokens : null;
export const percent = (n: number | null | undefined) => typeof n === "number" ? (n * 100).toFixed(1) + "%" : "—";

export function lazyBlock(label: string, build: () => Node, open = false, className = "") {
  const body = el("div", { className: "message-block-content" });
  const details = el("details", { className: "message-block " + className }, [el("summary", { text: label }), body]);
  let built = false;
  const fill = () => { if (details.open && !built) { built = true; body.append(build()); } };
  details.addEventListener("toggle", fill);
  if (open) { details.open = true; fill(); }
  return details;
}

function textPart(part: C.TextPart | undefined) {
  return el("div", {}, [part?.truncated ? el("p", { className: "muted small", text: "内容已截断" }) : null, el("pre", { text: part?.text || "（未保留正文）" })]);
}

function jsonValue(value: unknown): HTMLElement {
  if (value === null || typeof value !== "object") return el("span", { text: value === null ? "null" : String(value) });
  return el("dl", { className: "json-fields" }, Object.entries(value).map(([key, item]) => el("div", {}, [
    el("dt", { text: key }),
    el("dd", {}, [item !== null && typeof item === "object" ? lazyBlock(Array.isArray(item) ? item.length + " 项" : "展开字段", () => jsonValue(item)) : jsonValue(item)]),
  ])));
}

export function structuredPart(part: C.TextPart | undefined) {
  if (!part) return textPart(part);
  const container = el("div");
  let data: unknown;
  try { data = JSON.parse(part.text); } catch {}
  container.append(data !== undefined ? jsonValue(data) : el("p", { className: "message-text", text: part.text || "（空）" }));
  if (part.truncated) container.append(el("p", { className: "muted small", text: "内容已截断" }));
  return container;
}

export function toolPayload(tool: C.ToolDetail) {
  let args = structuredPart(tool.arguments);
  if (tool.name === "codemode" && tool.arguments && !tool.arguments.truncated) {
    try {
      const value: unknown = JSON.parse(tool.arguments.text);
      if (value && typeof value === "object" && "code" in value && typeof value.code === "string")
        args = el("div", {}, [el("pre", { className: "tool-source", text: value.code }), lazyBlock("完整调用参数", () => structuredPart(tool.arguments))]);
    } catch { /* 已脱敏的参数按保存的文本展示。 */ }
  }
  return el("div", {}, [
    el("div", { className: "tool-pair" }, [
      el("div", {}, [el("h4", { text: "调用参数" }), args]),
      el("div", {}, [
        el("h4", { text: "返回结果 · " + (statuses[tool.status] || tool.status) }),
        tool.detailAvailable === false
          ? el("p", { text: "结果正文已清理，执行状态仍可查看。" })
          : tool.result ? structuredPart(tool.result) : el("p", { className: "muted small", text: tool.status === "running" ? "工具执行中…" : "未采集到结果正文" }),
      ]),
    ]),
    tool.structuredResult ? el("section", {}, [el("h4", { text: "结构化结果 · 返回给脚本" }), structuredPart(tool.structuredResult)]) : null,
    lazyBlock("原始字段", () => el("pre", { text: JSON.stringify({ arguments: tool.arguments, result: tool.result, structuredResult: tool.structuredResult }, null, 2) })),
    el("p", { className: "muted small", text: "工具执行发生在模型返回之后，不计入本次模型输出 token。" }),
  ]);
}

export function messageContent(part: C.MessagePart, paired?: ReadonlyMap<string, C.MessagePart>): HTMLElement {
  if (!part.blocks?.length) return structuredPart(part);
  return el("div", {}, part.blocks.map(block => {
    const text = part.text.slice(block.start, block.end);
    if (block.kind === "image") return el("div", { className: "result-image", text: "图片内容已传给模型；快照不保存图片二进制。" });
    if (block.kind === "thinking") return el("p", { className: "muted small", text: "推理内容未保留" });
    if (block.kind !== "toolCall") return el("p", { className: "message-text", text });
    let call: unknown;
    try { call = JSON.parse(text); } catch {}
    const result = block.id ? paired?.get(block.id) : undefined;
    return lazyBlock((block.name || "工具调用") + (result ? " · 调用与结果" : " · 调用参数"), () => el("div", {}, [
      el("div", { className: "tool-pair" }, [
        el("div", {}, [el("h4", { text: "assistant / tool call" }), Check(ToolCallArguments, call) ? jsonValue(call.arguments) : textPart({ text })]),
        el("div", {}, [el("h4", { text: "tool / result" }), result ? messageContent(result) : el("p", { className: "muted small", text: "本次输入中尚无配对结果" })]),
      ]),
    ]), true);
  }));
}
