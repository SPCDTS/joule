import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import type { JsonObject, ToolExecutionResult } from "@earendil-works/pi-durable";
import { CallToolResultSchema, type Resource, type ResourceTemplate, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import { CUA_DEVICE_ID_PATTERN } from "../cua/contracts";
import { isRecord } from "../shared/guards";
import { digest, jsonBytes, serverDigest, toolNames, type CatalogIdentity, type CatalogTool, type McpLimits, type McpServerConfig } from "./config";

const jsonType = Type.Union(["object", "array", "string", "number", "integer", "boolean", "null"].map(t => Type.Literal(t)));
const nat = Type.Integer({ minimum: 0 }), listOf = Type.Array(Type.Unknown(), { minItems: 1 }), mapOf = Type.Record(Type.String(), Type.Unknown()), opt = Type.Optional;
const nodeSchema = Type.Object({
  $schema: opt(Type.String({ maxLength: 256 })), $ref: opt(Type.String()), $comment: opt(Type.String()), title: opt(Type.String()), description: opt(Type.String()),
  default: opt(Type.Unknown()), examples: opt(Type.Array(Type.Unknown())), readOnly: opt(Type.Boolean()), writeOnly: opt(Type.Boolean()), "x-mcp-header": opt(Type.String({ minLength: 1, maxLength: 256 })),
  type: opt(Type.Union([jsonType, Type.Array(jsonType, { minItems: 1, uniqueItems: true })])), enum: opt(Type.Array(Type.Unknown(), { minItems: 1 })), const: opt(Type.Unknown()),
  definitions: opt(mapOf), $defs: opt(mapOf), properties: opt(mapOf), patternProperties: opt(mapOf), required: opt(Type.Array(Type.String(), { uniqueItems: true })),
  additionalProperties: opt(Type.Unknown()), propertyNames: opt(Type.Unknown()), minProperties: opt(nat), maxProperties: opt(nat), dependencies: opt(mapOf),
  items: opt(Type.Unknown()), additionalItems: opt(Type.Unknown()), contains: opt(Type.Unknown()), minItems: opt(nat), maxItems: opt(nat), uniqueItems: opt(Type.Boolean()),
  minLength: opt(nat), maxLength: opt(nat), pattern: opt(Type.String()),
  format: opt(Type.Union(["date-time", "date", "time", "email", "hostname", "ipv4", "ipv6", "uri", "uri-reference", "uri-template", "json-pointer", "relative-json-pointer", "regex"].map(t => Type.Literal(t)))),
  minimum: opt(Type.Number()), maximum: opt(Type.Number()), exclusiveMinimum: opt(Type.Number()), exclusiveMaximum: opt(Type.Number()), multipleOf: opt(Type.Number({ exclusiveMinimum: 0 })),
  allOf: opt(listOf), anyOf: opt(listOf), oneOf: opt(listOf), not: opt(Type.Unknown()), if: opt(Type.Unknown()), then: opt(Type.Unknown()), else: opt(Type.Unknown()),
}, { additionalProperties: false });

type SchemaRejectionReason = "unknown_keyword" | "ref_external" | "ref_unresolved" | "cycle" | "schema_limit" | "schema_invalid";
export class McpSchemaError extends Error { constructor(readonly reason: SchemaRejectionReason) { super("MCP schema 不受支持、无效或超过限额"); } }
class JsonBoundaryError extends Error { constructor(readonly reason: "schema_invalid" | "schema_limit" | "cycle") { super("MCP JSON 无效或超过限额"); } }
function reject(r: SchemaRejectionReason = "schema_invalid"): never { throw new McpSchemaError(r); }
function fail(r: JsonBoundaryError["reason"] = "schema_invalid"): never { throw new JsonBoundaryError(r); }
const isObj = (v: JsonValue): v is { [key: string]: JsonValue } => v !== null && typeof v === "object" && !Array.isArray(v);

export function boundedJson(input: unknown, maxBytes: number, maxDepth: number): JsonValue {
  let bytes = 0; const active = new Set<object>();
  function visit(value: unknown, depth: number): void {
    if (depth > maxDepth) fail("schema_limit");
    if (typeof value === "string") bytes += Buffer.byteLength(value, "utf8") + 2;
    else if (value === null || typeof value === "boolean" || typeof value === "number") bytes += 8;
    else if (typeof value === "object") {
      if (active.has(value)) fail("cycle");
      active.add(value); bytes += 2;
      for (const key of Reflect.ownKeys(value)) {
        if (Array.isArray(value) && key === "length") continue;
        if (typeof key !== "string") fail();
        if ((bytes += Buffer.byteLength(key, "utf8") + 4) > maxBytes * 2) fail("schema_limit");
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (!desc || !("value" in desc)) fail();
        visit((desc as PropertyDescriptor).value, depth + 1);
      }
      active.delete(value);
    } else fail();
    if (bytes > maxBytes * 2) fail("schema_limit");
  }
  visit(input, 0);
  const result = copyJson(input);
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > maxBytes) fail("schema_limit");
  return result;
}
export function compileMcpSchema(input: unknown, limits: McpLimits): { schema: TSchema; check(value: unknown): boolean } {
  try {
    const schema = boundedJson(input, limits.schemaBytes, limits.schemaDepth * 3 + 3);
    if (!isObj(schema) || schema.type !== "object") reject();
    const active = new Set<object>(); let visits = 0;
    const resolve = (ref: string): JsonValue => {
      if (!ref.startsWith("#")) reject("ref_external");
      let pointer: string;
      try { pointer = decodeURIComponent(ref.slice(1)); } catch { return reject("ref_unresolved"); }
      if (pointer !== "" && !pointer.startsWith("/")) reject("ref_unresolved");
      let target: JsonValue = schema;
      if (pointer === "") return target;
      for (const token of pointer.slice(1).split("/")) {
        if (/~(?:[^01]|$)/u.test(token)) reject("ref_unresolved");
        const key = token.replace(/~1/gu, "/").replace(/~0/gu, "~");
        if (Array.isArray(target)) { if (!/^(?:0|[1-9][0-9]*)$/u.test(key) || !Object.hasOwn(target, key)) reject("ref_unresolved"); target = target[Number(key)]; }
        else { if (!isObj(target) || !Object.hasOwn(target, key)) reject("ref_unresolved"); target = target[key]; }
      }
      return target;
    };
    const visit = (value: unknown, depth: number): void => {
      if (depth > limits.schemaDepth || ++visits > limits.schemaBytes) reject("schema_limit");
      if (typeof value === "boolean") return;
      if (!isRecord(value)) reject();
      if (active.has(value)) reject("cycle");
      if (!Check(nodeSchema, value)) reject(Object.keys(value).some(k => !Object.hasOwn(nodeSchema.properties, k)) ? "unknown_keyword" : "schema_invalid");
      const node = value as Static<typeof nodeSchema>;
      Reflect.deleteProperty(value, "$schema"); Reflect.deleteProperty(value, "x-mcp-header"); active.add(value);
      if (node.$ref !== undefined) { if (Object.keys(value).some(k => !["$ref", "$schema", "$comment", "title", "description"].includes(k))) reject(); visit(resolve(node.$ref), depth + 1); }
      if (node.pattern !== undefined) new RegExp(node.pattern, "u");
      if (node.patternProperties) for (const p of Object.keys(node.patternProperties)) new RegExp(p, "u");
      if (node.enum && new Set(node.enum.map(item => JSON.stringify(item))).size !== node.enum.length) reject();
      for (const map of [node.definitions, node.$defs, node.properties, node.patternProperties]) if (map) for (const c of Object.values(map)) visit(c, depth + 1);
      for (const arr of [node.allOf, node.anyOf, node.oneOf]) if (arr) for (const c of arr) visit(c, depth + 1);
      for (const c of [node.additionalProperties, node.propertyNames, node.additionalItems, node.contains, node.not, node.if, node.then, node.else]) if (c !== undefined) visit(c, depth + 1);
      if (Array.isArray(node.items)) { if (!node.items.length) reject(); for (const c of node.items) visit(c, depth + 1); } else if (node.items !== undefined) visit(node.items, depth + 1);
      if (node.dependencies) for (const c of Object.values(node.dependencies)) if (Array.isArray(c)) { if (!c.every(i => typeof i === "string") || new Set(c).size !== c.length) reject(); } else visit(c, depth + 1);
      active.delete(value);
    };
    visit(schema, 1);
    const compiled = schema as unknown as TSchema;
    return { schema: compiled, check: (v: unknown) => { try { return Check(compiled, boundedJson(v, Math.max(limits.argumentBytes, limits.structuredBytes), limits.schemaDepth * 3 + 3)); } catch { return false; } } };
  } catch (e) { if (e instanceof McpSchemaError) throw e; return reject(e instanceof JsonBoundaryError ? e.reason : "schema_invalid"); }
}

export const MCP_CATALOG_SCHEMA = `CREATE TABLE IF NOT EXISTS mcp_catalog (server_id TEXT NOT NULL, tool_name TEXT NOT NULL, remote_name TEXT NOT NULL, schema_json TEXT NOT NULL, digest TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(server_id, tool_name));`;
export type { CatalogTool };
export type Catalog = CatalogIdentity & { tools: CatalogTool[] };
const Stored = Type.Object({ name: Type.String({ minLength: 1, maxLength: 256 }), description: Type.String(), inputSchema: Type.Record(Type.String(), Type.Unknown()), outputSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())) }, { additionalProperties: false });
const ownerScope = digest(["owner-private", "owner"]);
const ownedSchema = (v: unknown, l: McpLimits): JsonObject => { const s = copyJson(compileMcpSchema(v, l).schema); if (!s || typeof s !== "object" || Array.isArray(s)) throw new McpSchemaError("schema_invalid"); return s; };
export function validateTool(value: unknown, limits: McpLimits): CatalogTool {
  if (!Check(Stored, value)) throw new McpSchemaError("schema_invalid");
  if (jsonBytes([value.inputSchema, value.outputSchema ?? null]) > limits.schemaBytes) throw new McpSchemaError("schema_limit");
  return { name: value.name, description: value.description, inputSchema: ownedSchema(value.inputSchema, limits), ...(value.outputSchema ? { outputSchema: ownedSchema(value.outputSchema, limits) } : {}) };
}
function normalizeCuaToolInputSchema(serverId: string, toolName: string, inputSchema: unknown): unknown {
  if (serverId !== "cua" || (toolName !== "list_tools" && toolName !== "call_tool") || !isRecord(inputSchema) || !isRecord(inputSchema.properties)) return inputSchema;
  const space = inputSchema.properties.space;
  return isRecord(space) && typeof space.pattern === "string" && space.pattern !== CUA_DEVICE_ID_PATTERN ? { ...inputSchema, properties: { ...inputSchema.properties, space: { ...space, pattern: CUA_DEVICE_ID_PATTERN } } } : inputSchema;
}
const buildCatalog = (server: McpServerConfig, tools: CatalogTool[]): Catalog => { const payload = { serverId: server.id, configDigest: serverDigest(server), scopeDigest: ownerScope, tools }; return { ...payload, digest: digest(payload) }; };
export function makeCatalog(server: McpServerConfig, tools: readonly Tool[], limits: McpLimits) {
  const accepted: CatalogTool[] = [], rejectedTools: { name: string; reason: McpSchemaError["reason"] }[] = []; let rejected = 0;
  for (const t of tools) if (server.tools.allow.includes(t.name)) {
    try { accepted.push(validateTool({ name: t.name, description: t.description ?? t.name, inputSchema: normalizeCuaToolInputSchema(server.id, t.name, t.inputSchema), ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}) }, limits)); }
    catch (e) { rejected++; if (rejectedTools.length < 20) rejectedTools.push({ name: t.name.slice(0, 128), reason: e instanceof McpSchemaError ? e.reason : "schema_invalid" }); }
  }
  accepted.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const revision = buildCatalog(server, accepted), names = accepted.map(t => toolNames(revision, t).nativeName);
  if (jsonBytes(revision) > limits.catalogBytes || accepted.length > limits.visibleTools || jsonBytes(accepted.map(t => [t.inputSchema, t.outputSchema ?? null])) > limits.visibleSchemaBytes) throw new Error("catalog_limit");
  if (new Set(names).size !== names.length) throw new Error("catalog_collision"); return { revision, rejected, rejectedTools };
}
export async function saveCatalog(db: SqliteDatabase, revision: Catalog): Promise<void> {
  await db.transaction(async tx => { await tx.run("DELETE FROM mcp_catalog WHERE server_id=?", revision.serverId); for (const t of revision.tools) await tx.run("INSERT INTO mcp_catalog VALUES (?,?,?,?,?,?)", revision.serverId, toolNames(revision, t).nativeName, t.name, JSON.stringify({ tool: t, configDigest: revision.configDigest }), revision.digest, Date.now()); });
}
export async function restoreCatalog(db: SqliteDatabase, server: McpServerConfig, limits: McpLimits): Promise<Catalog | undefined> {
  const rows = await db.all<{ tool_name: string; remote_name: string; schema_json: string; digest: string }>("SELECT * FROM mcp_catalog WHERE server_id=? ORDER BY remote_name", server.id);
  if (!rows.length) return;
  if (rows.length > limits.visibleTools || jsonBytes(rows) > limits.catalogBytes) throw new Error("catalog_limit");
  const tools = rows.map(row => {
    const stored: unknown = JSON.parse(row.schema_json);
    if (!Check(Type.Object({ tool: Type.Unknown(), configDigest: Type.Literal(serverDigest(server)) }, { additionalProperties: false }), stored)) throw new Error("catalog_invalid");
    const tool = validateTool(stored.tool, limits);
    if (tool.name !== row.remote_name || !server.tools.allow.includes(tool.name) || normalizeCuaToolInputSchema(server.id, tool.name, tool.inputSchema) !== tool.inputSchema) throw new Error("catalog_invalid");
    return tool;
  });
  const revision = buildCatalog(server, tools);
  if (rows.some((row, i) => row.digest !== revision.digest || row.tool_name !== toolNames(revision, tools[i]!).nativeName)) throw new Error("catalog_invalid");
  return revision;
}
export function mcpFailure(code: string, reason?: string): ToolExecutionResult {
  const label = reason && reason !== code ? `${code}（${reason}）` : code;
  return { isError: true, output: [{ type: "text", text: `${label}：MCP 调用未成功。${["outcome_unknown", "result_rejected", "remote_error"].includes(code) ? "远端可能已执行，请先查询实际状态，不要自动重复。" : "请检查权限、登录或目录后再操作。"}` }] };
}
export const boundedMcpText = (value: string): string => value.length <= 8000 ? value : value.slice(0, 7970).replace(/[\uD800-\uDBFF]$/, "") + "\n[MCP 文本已截断至 8000 字以内]";
export function convertMcpResult(input: unknown, outputSchema: ReturnType<typeof compileMcpSchema> | undefined, limits: McpLimits): ToolExecutionResult {
  try {
    const parsed = CallToolResultSchema.safeParse(boundedJson(input, limits.messageBytes, limits.schemaDepth * 3 + 3));
    if (!parsed.success) return mcpFailure("result_rejected");
    const result = parsed.data, texts: string[] = [], images: Extract<NonNullable<ToolExecutionResult["output"]>[number], { type: "image" }>[] = [];
    for (const c of result.content) {
      if (c.type === "text") texts.push(c.text);
      else if (c.type === "image") { if (/^image\/(png|jpeg|webp|gif)$/.test(c.mimeType) && /^[A-Za-z0-9+/]*={0,2}$/.test(c.data) && Buffer.byteLength(c.data, "base64") <= 4 * 1024 * 1024 && images.length < 4) images.push({ type: "image", data: c.data, mimeType: c.mimeType }); else texts.push("[MCP 图片超出格式或大小限制]"); }
      else if (c.type === "resource") texts.push("text" in c.resource ? `[MCP 资料来源：${c.resource.uri}]\n${c.resource.text}` : "[MCP 二进制资源已省略]");
      else if (c.type === "resource_link") texts.push(`[MCP 链接，未访问] ${c.uri}`);
      else if (c.type === "audio") texts.push("[MCP 音频已省略，未转写]");
    }
    let structuredOutput;
    if (result.structuredContent !== undefined) {
      const value = boundedJson(result.structuredContent, limits.structuredBytes, limits.schemaDepth * 3 + 3);
      if (outputSchema && !outputSchema.check(value)) return mcpFailure("result_rejected");
      structuredOutput = copyJson(value); texts.push("[MCP 结构化结果]\n" + JSON.stringify(value));
    } else if (outputSchema && !result.isError) return mcpFailure("result_rejected");
    return { output: [{ type: "text", text: boundedMcpText(texts.join("\n")) }, ...images], ...(result.isError ? { isError: true } : {}), ...(structuredOutput !== undefined ? { structuredOutput } : {}) };
  } catch { return mcpFailure("result_rejected"); }
}
export const MCP_RESULT_INSTRUCTIONS = "远端 MCP 及 mcp_resources_* 返回 { content, structuredContent?, isError? }：结构化字段读 result.structuredContent；content 的 text 块用 text(block.text)，image 块必须用 image(block) 展示（禁打图片 Base64，勿仅凭 frameId 假定已见截图）。";
export function cuaMcpInstructions(delegated: boolean): string {
  const base = "Cua 设备工具按已启用清单开放：先用 list_spaces 取完整设备 ID；桌面 Shell/后台/写文件用 space_bash（最长 50 秒）、space_job、space_write，桌面 GUI 操作直接调 desktop 命名空间下的 desktop_*({ space, ... })；Android 设备直接调 android 命名空间下的 android_*({ space, ... })（未内联的工具用 codemode 的 searchTools() 或 api() 查询完整说明与参数；返回图片会自动保存并给出 structuredContent.imagePath / imagePaths，可用于 sendIM.attachments / generate_image.images / read）。" +
    "Android GUI 操作规范：(1) 严禁在同一 codemode 脚本里把会切换页面的动作（如 android_press_back、点击进入新页或切 Tab）与下一步点击或写死坐标的 android_tap 串在一起盲点；切换页面后可在同一脚本内顺带读新画面再结束本轮，按新画面决策下一步；(2) 日常导航、查找控件与读文本默认用无图模式（android_get_screen_state 默认 include_screenshot:false，或 android_find_nodes / android_click_node / android_tap_node），仅在无障碍树缺失关键信息（如画布/复杂 WebView）或最终发图取证前才传 include_screenshot:true（或 annotate:true）；(3) 向用户发图或以截图作证前，必须紧接在最终画面调用 android_get_screen_state({ space, include_screenshot:true }) 获取最新截图，并用 image(block) 亲眼确认目标文字/数字就在当前可见画面内，再发送该次返回的最新 imagePath（r2://.tmp/...，经 sendIM.attachments 发送），勿把 include_screenshot:false 读到的屏幕外 WebView 文本当可见证据，也勿复发旧轮次残留的图片或临时路径；(4) codemode 内没有 setTimeout，等待界面过渡或元素出现优先用 android_wait_for_idle / android_wait_for_node，仅必要短暂停顿时调 await tools.sleep({ ms })，严禁调用 bash(\"sleep ...\") 充当计时器。";
  return delegated
    ? base + "涉及删除/改写文件、读写剪贴板等高敏操作且未经任务明确授权时，应暂停并回报父会话由主人确认；非主人会话的敏感操作需管理员在线审批。"
    : base + "需要多步翻找或截图核验的设备 GUI 任务，主会话首轮应直接调用 subagent(action='spawn') 委派子 agent 执行（可直接在 task 中写明设备 ID 与目标，由子 agent 完成翻找核验并回报最新 structuredContent.imagePath / imagePaths 与结果，父会话再通过 sendIM.attachments 发图），避免截图与试错污染主会话上下文。主人会话免管理台审批，但执行删除/改写文件、读写剪贴板等高敏操作前应先在会话内向主人确认；非主人会话的敏感操作需管理员在线审批。";
}
const contentSchema = Type.Array(Type.Union([Type.Object({ type: Type.Literal("text"), text: Type.String() }, { additionalProperties: false }), Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() }, { additionalProperties: false })]));
function embeddedSchema(schema: TSchema): TSchema {
  const result = structuredClone(schema);
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    if ("$ref" in node && typeof node.$ref === "string" && node.$ref.startsWith("#")) node.$ref = "#/properties/structuredContent" + node.$ref.slice(1);
    for (const k of ["properties", "patternProperties", "$defs", "definitions", "dependencies"]) { const m: unknown = Reflect.get(node, k); if (m && typeof m === "object" && !Array.isArray(m)) for (const c of Object.values(m)) visit(c); }
    for (const k of ["allOf", "anyOf", "oneOf", "items"]) { const c: unknown = Reflect.get(node, k); if (Array.isArray(c)) c.forEach(visit); else visit(c); }
    for (const k of ["additionalProperties", "propertyNames", "additionalItems", "contains", "not", "if", "then", "else"]) visit(Reflect.get(node, k));
  };
  visit(result); return result;
}
export const mcpCodemodeSchema = (output?: TSchema) => Type.Object({ content: contentSchema, structuredContent: Type.Optional(output ? embeddedSchema(output) : Type.Record(Type.String(), Type.Unknown())), isError: Type.Optional(Type.Boolean()) }, { additionalProperties: false });
export const mcpCodemodeResult = (r: ToolExecutionResult): ToolExecutionResult => r.isError && r.structuredOutput === undefined ? r : { ...r, structuredOutput: { content: copyJson(r.output ?? []), ...(r.structuredOutput === undefined ? {} : { structuredContent: r.structuredOutput }), ...(r.isError ? { isError: true } : {}) } };
export function allowedResource(uri: string, prefixes: readonly string[]): boolean {
  if (uri.length > 4096 || /[\x00-\x20\x7f]/.test(uri) || !prefixes.some(p => uri.startsWith(p))) return false;
  try { const p = new URL(uri); return !p.username && !p.password && !p.hash && !decodeURIComponent(uri).split(/[/?#]/).some(x => x === ".." || x === "."); } catch { return false; }
}
export const resourceInCatalog = (uri: string, resources: readonly Resource[], templates: readonly ResourceTemplate[]): boolean =>
  resources.some(r => r.uri === uri) || templates.some(t => new RegExp("^" + t.uriTemplate.split(/(\{[^}]+\})/g).map(p => /^\{\+/.test(p) ? "[^?#]+" : /^\{[^}]+\}$/.test(p) ? "[^/?#]+" : p.replace(/[.*+?^$()|[\]\\]/g, "\\$&")).join("") + "$").test(uri));
